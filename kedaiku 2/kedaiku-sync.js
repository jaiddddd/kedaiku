(function () {
  // URL Firebase Realtime Database Kedaiku (Asia Southeast 1 - Singapore)
  const FIREBASE_DB_URL = "https://kedaiku-pos-a450d-default-rtdb.asia-southeast1.firebasedatabase.app";

  // Data yang disinkronkan real-time lintas perangkat (keranjang & sesi login tetap lokal per perangkat)
  const SYNC_KEYS = {
    kedaiku_pos_orders: "pos_orders",
    kedaiku_order_history: "order_history",
    kedaiku_menu_items: "menu_items",
    kedaiku_expenses: "expenses"
  };

  const isFirebaseReady =
    typeof FIREBASE_DB_URL === "string" &&
    FIREBASE_DB_URL.startsWith("https://") &&
    !FIREBASE_DB_URL.includes("TEMPEL-URL-FIREBASE");

  const rawSetItem = localStorage.setItem.bind(localStorage);
  const rawGetItem = localStorage.getItem.bind(localStorage);

  let lastLocalWriteAt = 0;
  let isPulling = false;

  function cleanOrderId(id) {
    return String(id || "").replace(/^#/, "").trim();
  }

  function getTodayKey() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  }

  function mapPosToCustomerStatus(posStatus) {
    if (posStatus === "cooking") return "Sedang Dimasak Dapur";
    if (posStatus === "ready") return "Siap Diambil di Kasir";
    if (posStatus === "completed") return "Selesai Diambil";
    return "Menunggu Konfirmasi Kasir";
  }

  // Jembatan otomatis antara transaksi pelanggan & antrean kasir admin
  function bridgeOrdersLocally() {
    let posOrders = [];
    let custHistory = [];
    let activeOrder = null;

    try {
      posOrders = JSON.parse(rawGetItem("kedaiku_pos_orders") || "[]");
      custHistory = JSON.parse(rawGetItem("kedaiku_order_history") || "[]");
      activeOrder = JSON.parse(rawGetItem("kedaiku_active_order") || "null");
    } catch (e) {
      return { posChanged: false, histChanged: false };
    }

    if (!Array.isArray(posOrders)) posOrders = [];
    if (!Array.isArray(custHistory)) custHistory = [];

    let posChanged = false;
    let histChanged = false;

    // 1. Pastikan pesanan aktif pelanggan tercatat di riwayat
    if (activeOrder && (activeOrder.orderNumber || activeOrder.id)) {
      const activeCleanId = cleanOrderId(activeOrder.orderNumber || activeOrder.id);
      if (activeCleanId && !activeCleanId.includes("78759")) {
        const existsHist = custHistory.some(h => cleanOrderId(h.id || h.orderNumber) === activeCleanId);
        if (!existsHist && activeOrder.status && activeOrder.status !== "BELUM_BAYAR") {
          custHistory.unshift({
            id: activeCleanId,
            orderNumber: activeCleanId,
            dateKey: activeOrder.dateKey || getTodayKey(),
            date: activeOrder.createdAt || new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }),
            customerName: activeOrder.customerName || activeOrder.customer || "Pelanggan",
            paymentMethod: activeOrder.method || "QRIS",
            note: activeOrder.specialNote || activeOrder.note || "",
            status: activeOrder.status,
            items: activeOrder.items || [],
            total: activeOrder.total || 0
          });
          histChanged = true;
        }
      }
    }

    // 2. Masukkan pesanan baru pelanggan ke antrean kasir admin (posOrders)
    custHistory.forEach(h => {
      const cid = cleanOrderId(h.id || h.orderNumber);
      if (!cid || cid.includes("78759")) return;

      const existingPos = posOrders.find(p => cleanOrderId(p.id) === cid);
      if (!existingPos) {
        const suffix = cid.replace(/\D/g, "").slice(-2) || "01";
        posOrders.unshift({
          id: "#" + cid,
          queueNumber: h.queueNumber || "KD-" + suffix.padStart(2, "0"),
          customer: h.customerName || h.customer || "Pelanggan Online",
          method: h.paymentMethod || h.method || "QRIS",
          status: "new",
          time: h.date || new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }),
          dateKey: h.dateKey || getTodayKey(),
          note: h.note || "",
          items: Array.isArray(h.items) ? h.items : [],
          total: Number(h.total) || 0
        });
        posChanged = true;
      } else {
        // 3. Sinkronkan perubahan status dari Admin kembali ke Riwayat Pelanggan
        const expectedHistStatus = mapPosToCustomerStatus(existingPos.status);
        if (h.status !== expectedHistStatus) {
          h.status = expectedHistStatus;
          histChanged = true;
        }
      }
    });

    if (posChanged) {
      rawSetItem("kedaiku_pos_orders", JSON.stringify(posOrders));
    }
    if (histChanged) {
      rawSetItem("kedaiku_order_history", JSON.stringify(custHistory));
    }

    return { posChanged, histChanged };
  }

  // Kirim data terbaru ke Firebase Realtime Database
  async function pushKeyToFirebase(storageKey, rawValue) {
    if (!isFirebaseReady) return;
    const node = SYNC_KEYS[storageKey];
    if (!node) return;

    let parsed = null;
    try {
      parsed = JSON.parse(rawValue);
    } catch (e) {
      parsed = rawValue;
    }

    try {
      await fetch(`${FIREBASE_DB_URL}/kedaiku/${node}.json`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed)
      });
    } catch (err) {
      console.warn("[Kedaiku Sync] Gagal kirim ke Firebase:", err);
    }
  }

  // Pantau setiap penyimpanan lokal dan otomatis dorong ke Firebase
  localStorage.setItem = function (key, value) {
    rawSetItem(key, value);

    if (SYNC_KEYS[key] || key === "kedaiku_active_order") {
      lastLocalWriteAt = Date.now();
      const { posChanged, histChanged } = bridgeOrdersLocally();

      if (SYNC_KEYS[key]) {
        pushKeyToFirebase(key, rawGetItem(key));
      }
      if (posChanged && key !== "kedaiku_pos_orders") {
        pushKeyToFirebase("kedaiku_pos_orders", rawGetItem("kedaiku_pos_orders"));
      }
      if (histChanged && key !== "kedaiku_order_history") {
        pushKeyToFirebase("kedaiku_order_history", rawGetItem("kedaiku_order_history"));
      }
    }
  };

  // Tarik pembaruan dari Firebase setiap 1,5 detik
  async function pullFromFirebase() {
    if (!isFirebaseReady || isPulling) return;
    if (Date.now() - lastLocalWriteAt < 1200) return;

    isPulling = true;
    try {
      const res = await fetch(`${FIREBASE_DB_URL}/kedaiku.json?t=${Date.now()}`);
      if (!res.ok) return;
      const cloudData = await res.json();
      if (!cloudData || typeof cloudData !== "object") return;

      let anyUpdated = false;

      Object.entries(SYNC_KEYS).forEach(([storageKey, nodeName]) => {
        if (cloudData[nodeName] !== undefined) {
          const remoteStr = JSON.stringify(cloudData[nodeName]);
          const localStr = rawGetItem(storageKey);

          if (remoteStr !== localStr) {
            rawSetItem(storageKey, remoteStr);
            anyUpdated = true;
          }
        }
      });

      const bridged = bridgeOrdersLocally();
      if (bridged.posChanged) pushKeyToFirebase("kedaiku_pos_orders", rawGetItem("kedaiku_pos_orders"));
      if (bridged.histChanged) pushKeyToFirebase("kedaiku_order_history", rawGetItem("kedaiku_order_history"));

      if (anyUpdated || bridged.posChanged || bridged.histChanged) {
        window.dispatchEvent(new Event("storage"));
        window.dispatchEvent(new CustomEvent("kedaiku:sync"));
      }
    } catch (err) {
      // Abaikan gangguan jaringan sementara
    } finally {
      isPulling = false;
    }
  }

  // Jalankan saat halaman dibuka
  const initialBridge = bridgeOrdersLocally();
  if (isFirebaseReady) {
    if (initialBridge.posChanged) pushKeyToFirebase("kedaiku_pos_orders", rawGetItem("kedaiku_pos_orders"));
    if (initialBridge.histChanged) pushKeyToFirebase("kedaiku_order_history", rawGetItem("kedaiku_order_history"));

    pullFromFirebase();
    setInterval(pullFromFirebase, 1500);
    console.info("[Kedaiku Sync] Terhubung ke Firebase Realtime Database.");
  }

  window.KedaikuSync = {
    forcePull: pullFromFirebase,
    forcePushAll: function () {
      Object.keys(SYNC_KEYS).forEach(k => {
        const val = rawGetItem(k);
        if (val !== null) pushKeyToFirebase(k, val);
      });
    }
  };
})();