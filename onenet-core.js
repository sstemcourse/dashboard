/**
 * ============================================================================
 * onenet-core.js
 * 資料抓取、OneNET v2022-05-01 (SHA1) 簽名、憑證儲存與定時刷新排程。
 * ============================================================================
 */
const MonitorCore = (() => {
  const CONFIG = {
    SCRIPT_URL: "https://script.google.com/macros/s/AKfycbwhrGokNTkypnlzYt5Cp1DwEDFMN1IT53PxTH25hOkOMAlxA_OxWYsZEw8rq-hiLXBC/exec",
    ONENET_BASE_URL: "https://www.onenet.hk.chinamobile.com:2616",
    TOTAL_GROUPS: 10,
    MAX_HISTORY_DAYS: 7,
    STORAGE_KEYS: {
      PRODUCT_ID: "onenet_hk_product_id",
      ACCESS_KEY: "onenet_hk_access_key"
    },
    SENSOR_META: {
      temp: { label: "溫度", unit: "°C" },
      temperature: { label: "溫度", unit: "°C" },
      humi: { label: "濕度", unit: "%" },
      humidity: { label: "濕度", unit: "%" },
      lux: { label: "光照", unit: "lx" },
      illuminance: { label: "光照", unit: "lx" },
      light: { label: "光照", unit: "lx" },
      soil_temp: { label: "土溫", unit: "°C" },
      soil_humi: { label: "土濕", unit: "%" },
      co2: { label: "CO2", unit: "ppm" },
      battery: { label: "電量", unit: "%" },
      rssi: { label: "RSSI", unit: "dBm" }
    }
  };

  const state = {
    groups: {},
    isRefreshing: false,
    autoEnabled: false,
    intervalSec: 60,
    countdownSec: 0,
    timerId: null
  };

  let uiCallbacks = {};

  for (let i = 1; i <= CONFIG.TOTAL_GROUPS; i++) {
    state.groups[i] = {
      camId: i,
      deviceName: `group${i}`,
      latestCam: null,
      camHistory: [],
      camStatus: "idle",
      camError: "",
      sensors: [],
      latestSensorTime: 0,
      sensorStatus: "idle",
      sensorError: ""
    };
  }

  function registerUI(callbacks) {
    uiCallbacks = callbacks || {};
  }

  function notifyUI(eventName, payload) {
    if (typeof uiCallbacks[eventName] === "function") {
      uiCallbacks[eventName](payload);
    }
  }

  function getCredentials() {
    return {
      productId: localStorage.getItem(CONFIG.STORAGE_KEYS.PRODUCT_ID) || "",
      accessKey: localStorage.getItem(CONFIG.STORAGE_KEYS.ACCESS_KEY) || ""
    };
  }

  function saveCredentials(productId, accessKey) {
    const pid = (productId || "").trim();
    const key = (accessKey || "").trim();
    localStorage.setItem(CONFIG.STORAGE_KEYS.PRODUCT_ID, pid);
    localStorage.setItem(CONFIG.STORAGE_KEYS.ACCESS_KEY, key);
    return { productId: pid, accessKey: key };
  }

  function clearCredentials() {
    localStorage.removeItem(CONFIG.STORAGE_KEYS.PRODUCT_ID);
    localStorage.removeItem(CONFIG.STORAGE_KEYS.ACCESS_KEY);
    return { productId: "", accessKey: "" };
  }

  async function generateOneNetToken(productId, accessKey) {
    const version = "2022-05-01";
    const res = `products/${productId}`;
    const et = String(Math.floor(Date.now() / 1000) + 3600);
    const method = "sha1";
    const stringForSign = `${et}\n${method}\n${res}\n${version}`;

    const keyBytes = decodeAccessKeyBytes(accessKey);
    const msgBytes = new TextEncoder().encode(stringForSign);

    const cryptoKey = await window.crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: { name: "SHA-1" } },
      false,
      ["sign"]
    );

    const sigBuffer = await window.crypto.subtle.sign("HMAC", cryptoKey, msgBytes);
    const signBase64 = arrayBufferToBase64(sigBuffer);

    return (
      `version=${encodeURIComponent(version)}` +
      `&res=${encodeURIComponent(res)}` +
      `&et=${encodeURIComponent(et)}` +
      `&method=${encodeURIComponent(method)}` +
      `&sign=${encodeURIComponent(signBase64)}`
    );
  }

  function decodeAccessKeyBytes(keyStr) {
    const trimmed = keyStr.trim();
    try {
      const bin = atob(trimmed);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    } catch (_) {
      return new TextEncoder().encode(trimmed);
    }
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  /**
   * 查詢單組鏡頭最新照片與歷史清單（供主頁最新畫面與控制臺歷史切換使用）
   */
  async function fetchCameraLogs(camId) {
    const group = state.groups[camId];
    group.camStatus = "loading";
    group.camError = "";
    notifyUI("onGroupUpdate", group);

    try {
      const url = `${CONFIG.SCRIPT_URL}?action=getLogs&camId=${camId}`;
      const res = await fetch(url, { method: "GET" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      group.latestCam = data.latest || null;
      group.camHistory = Array.isArray(data.history) ? data.history : [];

      if (group.latestCam && group.latestCam.message) {
        group.camStatus = "ok";
      } else {
        group.camStatus = "empty";
        group.camError = "尚無最新畫面";
      }
    } catch (err) {
      group.camStatus = "error";
      group.camError = `影像失敗: ${err.message}`;
    }

    notifyUI("onGroupUpdate", group);
    notifyUI("onSummaryUpdate", getSummary());
  }

  async function fetchCameraLogByRow(camId, row) {
    const group = state.groups[camId];
    const matched = group.camHistory.find(h => Number(h.row) === Number(row));
    if (matched && matched.message) {
      return { row, time: matched.time, message: matched.message };
    }

    const url = `${CONFIG.SCRIPT_URL}?action=getLogByRow&camId=${camId}&row=${row}`;
    const res = await fetch(url, { method: "GET" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const detail = await res.json();

    return {
      row,
      time: detail.time || (detail.data && detail.data.time) || (matched ? matched.time : ""),
      message: detail.message || (detail.data && detail.data.message) || ""
    };
  }

  async function fetchOneNetLatestProperties(camId) {
    const group = state.groups[camId];
    const { productId, accessKey } = getCredentials();

    if (!productId || !accessKey) {
      group.sensorStatus = "no_creds";
      group.sensorError = "請於控制臺設定憑證";
      notifyUI("onGroupUpdate", group);
      notifyUI("onSummaryUpdate", getSummary());
      return;
    }

    group.sensorStatus = "loading";
    group.sensorError = "";
    notifyUI("onGroupUpdate", group);

    try {
      const token = await generateOneNetToken(productId, accessKey);
      const url =
        `${CONFIG.ONENET_BASE_URL}/thingmodel/query-device-property` +
        `?product_id=${encodeURIComponent(productId)}` +
        `&device_name=${encodeURIComponent(group.deviceName)}`;

      const res = await fetch(url, {
        method: "GET",
        headers: {
          "authorization": token,
          "Accept": "application/json"
        }
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.code !== 0) {
        throw new Error(`OneNET (${json.code}): ${json.msg || "查詢失敗"}`);
      }

      const rawList = Array.isArray(json.data) ? json.data : [];
      let latestTs = 0;

      group.sensors = rawList.map(prop => {
        const meta = CONFIG.SENSOR_META[prop.identifier] || {};
        const ts = prop.time ? Number(prop.time) : 0;
        if (ts > latestTs) latestTs = ts;
        return {
          identifier: prop.identifier,
          name: prop.name || meta.label || prop.identifier,
          unit: meta.unit || "",
          value: prop.value,
          time: prop.time
        };
      });
      group.latestSensorTime = latestTs;
      group.sensorStatus = group.sensors.length > 0 ? "ok" : "empty";
    } catch (err) {
      group.sensorStatus = "error";
      group.sensorError = err.message;
    }

    notifyUI("onGroupUpdate", group);
    notifyUI("onSummaryUpdate", getSummary());
  }

  async function fetchPropertyHistory(camId, identifier, hours = 6, limit = 100) {
    const group = state.groups[camId];
    const { productId, accessKey } = getCredentials();

    if (!productId || !accessKey) {
      throw new Error("請先於控制臺輸入 Product ID 與 AccessKey");
    }

    const token = await generateOneNetToken(productId, accessKey);
    const endTime = Date.now();
    const maxRangeMs = CONFIG.MAX_HISTORY_DAYS * 24 * 3600 * 1000;
    const clampedHours = Math.min(Number(hours) || 6, CONFIG.MAX_HISTORY_DAYS * 24);
    const startTime = Math.max(endTime - clampedHours * 3600 * 1000, endTime - maxRangeMs);

    const url =
      `${CONFIG.ONENET_BASE_URL}/thingmodel/query-device-property-history` +
      `?product_id=${encodeURIComponent(productId)}` +
      `&device_name=${encodeURIComponent(group.deviceName)}` +
      `&identifier=${encodeURIComponent(identifier)}` +
      `&start_time=${encodeURIComponent(String(startTime))}` +
      `&end_time=${encodeURIComponent(String(endTime))}` +
      `&limit=${encodeURIComponent(String(limit))}`;

    const res = await fetch(url, {
      method: "GET",
      headers: {
        "authorization": token,
        "Accept": "application/json"
      }
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (json.code !== 0) {
      throw new Error(`OneNET (${json.code}): ${json.msg || "歷史查詢失敗"}`);
    }

    return (json.data && Array.isArray(json.data.list)) ? json.data.list : [];
  }

  async function refreshGroup(camId) {
    await Promise.allSettled([
      fetchCameraLogs(camId),
      fetchOneNetLatestProperties(camId)
    ]);
  }

  async function refreshAll() {
    if (state.isRefreshing) return;
    state.isRefreshing = true;
    notifyUI("onRefreshStateChange", true);

    const tasks = [];
    for (let i = 1; i <= CONFIG.TOTAL_GROUPS; i++) {
      tasks.push(refreshGroup(i));
    }
    await Promise.allSettled(tasks);

    state.isRefreshing = false;
    notifyUI("onRefreshStateChange", false);
    notifyUI("onSummaryUpdate", getSummary());
    notifyUI("onLastUpdated", Date.now());
  }

  function configureAutoRefresh(enabled, intervalSec) {
    state.autoEnabled = Boolean(enabled);
    state.intervalSec = parseInt(intervalSec, 10) || 60;

    if (state.timerId) {
      clearInterval(state.timerId);
      state.timerId = null;
    }

    if (!state.autoEnabled) {
      state.countdownSec = 0;
      notifyUI("onCountdownTick", null);
      return;
    }

    state.countdownSec = state.intervalSec;
    notifyUI("onCountdownTick", state.countdownSec);

    state.timerId = setInterval(() => {
      state.countdownSec -= 1;
      if (state.countdownSec <= 0) {
        refreshAll();
        state.countdownSec = state.intervalSec;
      }
      notifyUI("onCountdownTick", state.countdownSec);
    }, 1000);
  }

  function getSummary() {
    let camOk = 0;
    let sensorOk = 0;
    for (let i = 1; i <= CONFIG.TOTAL_GROUPS; i++) {
      if (state.groups[i].camStatus === "ok") camOk++;
      if (state.groups[i].sensorStatus === "ok") sensorOk++;
    }
    return { total: CONFIG.TOTAL_GROUPS, camOk, sensorOk };
  }

  function getGroupState(camId) {
    return state.groups[camId];
  }

  return {
    CONFIG,
    registerUI,
    getCredentials,
    saveCredentials,
    clearCredentials,
    generateOneNetToken,
    fetchCameraLogs,
    fetchCameraLogByRow,
    fetchOneNetLatestProperties,
    fetchPropertyHistory,
    refreshGroup,
    refreshAll,
    configureAutoRefresh,
    getSummary,
    getGroupState
  };
})();