const { invoke } = window.__TAURI__.core;
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const DEFAULT_CONNECT_PORT = 5555;
const MAX_RENDERED_ENTRIES = 1000;
const PHONE_SHORTCUTS = [
  { label: "Download", path: "/sdcard/Download" },
  { label: "DCIM", path: "/sdcard/DCIM" },
  { label: "Pictures", path: "/sdcard/Pictures" },
  { label: "Documents", path: "/sdcard/Documents" },
  { label: "Movies", path: "/sdcard/Movies" },
  { label: "Music", path: "/sdcard/Music" },
];

const state = {
  currentTab: "devices",
  themeMode: "system",
  settings: { adbPath: "", scrcpyPath: "", defaultScrcpyArgs: [] },
  bundledTools: null,
  devices: [],
  connected: [],
  usbSerialsSeen: new Set(),
  pollTimer: null,
  lastPollError: null,
  lastAutoRescan: 0,
  rescanInProgress: false,
  activeAdbOps: 0,
  // Files
  fileDeviceSerial: null,
  phonePath: "/sdcard",
  phoneEntries: [],
  phoneSelection: new Set(),
  phoneDest: "/sdcard/Download",
  phoneNeedsLoad: true,
  phoneLoading: false,
  phoneError: null,
  phoneLoadToken: 0,
  storageVolumes: [],
  storageVolumesSerial: null,
  storageVolumesToken: 0,
  localItems: [],
  transfers: [],
  transferQueue: [],
  transferRunning: false,
};

/* ---------------------- Helpers ---------------------- */

async function withAdbOperation(fn) {
  state.activeAdbOps += 1;
  try {
    return await fn();
  } finally {
    state.activeAdbOps -= 1;
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function icon(name, cls = "") {
  return `<svg class="icon ${cls}"><use href="#i-${name}"></use></svg>`;
}

function splitArgs(text) {
  return String(text || "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function endpoint(device) {
  const port = Number(device.connectPort) || DEFAULT_CONNECT_PORT;
  return `${device.ip}:${port}`;
}

function pairEndpoint(device) {
  if (!device.pairPort) return null;
  const ip = device.pairIp || device.ip;
  return `${ip}:${device.pairPort}`;
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

function volumeRootForPath(path) {
  if (path.startsWith("/sdcard")) return "/sdcard";
  const match = String(path || "").match(/^\/storage\/([^/]+)/);
  if (match && match[1] !== "emulated" && match[1] !== "self") {
    return `/storage/${match[1]}`;
  }
  if (path.startsWith("/storage")) return "/storage";
  return "/";
}

function newTransferId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function displayPath(value, name) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  if (trimmed.includes("\\") || trimmed.includes("/")) return trimmed;
  return [name, `${name}.exe`].includes(trimmed.toLowerCase()) ? "" : trimmed;
}

let toastTimer;
function toast(message, kind = "info") {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 4000);
}

/* ---------------------- Theme ---------------------- */

const themeMedia = window.matchMedia("(prefers-color-scheme: dark)");

function readThemeMode() {
  try {
    const stored = localStorage.getItem("android-deck-theme");
    if (["system", "light", "dark"].includes(stored)) return stored;
  } catch (_) {}
  return "system";
}

function applyTheme(mode) {
  const nextMode = ["system", "light", "dark"].includes(mode) ? mode : "system";
  state.themeMode = nextMode;
  const resolved =
    nextMode === "system" ? (themeMedia.matches ? "dark" : "light") : nextMode;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themeMode = nextMode;
  try {
    localStorage.setItem("android-deck-theme", nextMode);
  } catch (_) {}
  $$("[data-theme-choice]").forEach((btn) =>
    btn.classList.toggle("active", btn.dataset.themeChoice === nextMode),
  );
}

function initTheme() {
  applyTheme(readThemeMode());
  $$("[data-theme-choice]").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
  });
  themeMedia.addEventListener("change", () => {
    if (state.themeMode === "system") applyTheme("system");
  });
}

/* ---------------------- Tabs ---------------------- */

function switchTab(name) {
  state.currentTab = name;
  $$(".nav-item").forEach((btn) =>
    btn.classList.toggle("active", btn.dataset.tab === name),
  );
  $$(".panel").forEach((panel) =>
    panel.classList.toggle("active", panel.id === `tab-${name}`),
  );
  if (name === "files") {
    onFilesTabOpened().catch((err) => toast(String(err), "err"));
  }
}

$$(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

async function loadVersion() {
  try {
    const version = await window.__TAURI__.app.getVersion();
    if (version) {
      $("#app-version").textContent = `v${version}`;
      $("#about-version").textContent = version;
    }
  } catch (_) {}
}

/* ---------------------- Settings ---------------------- */

function readSettingsForm() {
  return {
    adbPath: $("#adb-path").value.trim(),
    scrcpyPath: $("#scrcpy-path").value.trim(),
    defaultScrcpyArgs: splitArgs($("#default-args").value),
  };
}

async function persistSettings() {
  const settings = readSettingsForm();
  await invoke("save_settings", { settings });
  state.settings = settings;
  return settings;
}

function renderBundledTools() {
  const el = $("#bundled-tools-info");
  const statusEl = $("#sidebar-status");
  const statusText = $("#sidebar-status-text");
  const info = state.bundledTools;

  statusEl.classList.remove("ready", "error");

  if (!info) {
    el.textContent = "Bundled tools status unavailable.";
    statusEl.classList.add("error");
    statusText.textContent = "Tools unavailable";
    return;
  }

  const adb = info.adb || {};
  const scrcpy = info.scrcpy || {};
  const adbLabel = adb.available
    ? `adb ${adb.version || ""}`.trim()
    : "adb missing";
  const scrcpyLabel = scrcpy.available
    ? `scrcpy ${scrcpy.version || ""}`.trim()
    : "scrcpy missing";

  if (adb.available && scrcpy.available) {
    el.textContent = `Included: ${adbLabel} · ${scrcpyLabel}. Used automatically when the paths below are empty. ADB runs on isolated port ${info.adbServerPort}.`;
    $("#adb-path").placeholder = `Bundled adb ${adb.version || ""} (leave empty)`;
    $("#scrcpy-path").placeholder = `Bundled scrcpy ${scrcpy.version || ""} (leave empty)`;
    statusEl.classList.add("ready");
    statusText.textContent = `Tools ready · port ${info.adbServerPort}`;
  } else {
    el.textContent = `Bundled tools not found (${adbLabel}, ${scrcpyLabel}). Run "npm run tools:fetch" when building, or set custom paths below.`;
    statusEl.classList.add("error");
    statusText.textContent = "Bundled tools missing";
  }
}

async function loadBundledTools() {
  try {
    state.bundledTools = await invoke("get_bundled_tools");
  } catch (err) {
    state.bundledTools = null;
    toast(String(err), "err");
  }
  renderBundledTools();
}

async function loadSettings() {
  try {
    state.settings = await invoke("get_settings");
  } catch (err) {
    console.error("Failed to load settings:", err);
    state.settings = { adbPath: "", scrcpyPath: "", defaultScrcpyArgs: [] };
  }
  $("#adb-path").value = displayPath(state.settings.adbPath, "adb");
  $("#scrcpy-path").value = displayPath(state.settings.scrcpyPath, "scrcpy");
  $("#default-args").value = (state.settings.defaultScrcpyArgs || []).join(" ");
}

$("#use-bundled").addEventListener("click", async () => {
  $("#adb-path").value = "";
  $("#scrcpy-path").value = "";
  $("#adb-hint").textContent = "Using bundled adb included with the app.";
  $("#scrcpy-hint").textContent = "Using bundled scrcpy included with the app.";
  try {
    await persistSettings();
    toast("Using bundled tools", "ok");
  } catch (err) {
    toast(String(err), "err");
  }
});

$("#settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await persistSettings();
    toast("Settings saved", "ok");
  } catch (err) {
    toast(String(err), "err");
  }
});

$("#check-tools").addEventListener("click", async () => {
  const box = $("#tool-status");
  box.classList.remove("hidden");
  box.textContent = "Checking…";
  try {
    await persistSettings();
    const status = await invoke("check_tools");
    const line = (ok, label, detail) =>
      `${ok ? "[OK]   " : "[FAIL] "}${label}: ${detail}`;
    const sourceSuffix = (source) => (source ? ` (${source})` : "");
    box.textContent = [
      line(
        status.adbOk,
        `adb${sourceSuffix(status.adbSource)}`,
        status.adbMessage,
      ),
      line(
        status.scrcpyOk,
        `scrcpy${sourceSuffix(status.scrcpySource)}`,
        status.scrcpyMessage,
      ),
    ].join("\n");
  } catch (err) {
    box.textContent = String(err);
  }
});

/* ---------------------- Auto-detect / Browse ---------------------- */

function fillCandidates(kind, list) {
  const select = $(`#${kind}-candidates`);
  select.innerHTML = "";
  if (list.length <= 1) {
    select.classList.add("hidden");
    return;
  }
  for (const item of list) {
    const option = document.createElement("option");
    option.value = item.path;
    option.textContent = `${item.path}  ·  ${item.source}`;
    select.appendChild(option);
  }
  select.classList.remove("hidden");
}

async function detectTools({ autoSave = false, silent = false } = {}) {
  let result;
  try {
    result = await invoke("detect_tools");
  } catch (err) {
    if (!silent) toast(String(err), "err");
    return null;
  }

  fillCandidates("adb", result.adb);
  fillCandidates("scrcpy", result.scrcpy);

  const adbFound = result.adb.length > 0;
  const scrcpyFound = result.scrcpy.length > 0;

  $("#adb-path").value = adbFound ? result.adb[0].path : "";
  $("#adb-hint").textContent = adbFound
    ? `Detected (${result.adb[0].source}).`
    : "Not found — leaving it empty uses the bundled adb (or PATH if unavailable).";

  $("#scrcpy-path").value = scrcpyFound ? result.scrcpy[0].path : "";
  $("#scrcpy-hint").textContent = scrcpyFound
    ? `Detected (${result.scrcpy[0].source}).`
    : "Not found — leaving it empty uses the bundled scrcpy.";

  if (autoSave) {
    try {
      await persistSettings();
    } catch (err) {
      toast(String(err), "err");
    }
  }

  if (!silent) {
    toast(
      `Detected — adb: ${adbFound ? "yes" : "no"}, scrcpy: ${scrcpyFound ? "yes" : "no"}`,
      scrcpyFound ? "ok" : "info",
    );
  }

  return { adbFound, scrcpyFound };
}

$("#detect-tools").addEventListener("click", () => detectTools({ autoSave: true }));

["adb", "scrcpy"].forEach((kind) => {
  $(`#${kind}-candidates`).addEventListener("change", (event) => {
    $(`#${kind}-path`).value = event.target.value;
  });
});

$$(".browse").forEach((button) => {
  button.addEventListener("click", async () => {
    const kind = button.dataset.browse;
    try {
      const path = await invoke("pick_tool_file", { kind });
      if (path) {
        $(`#${kind}-path`).value = path;
        $(`#${kind}-hint`).textContent = "Selected manually.";
      }
    } catch (err) {
      toast(String(err), "err");
    }
  });
});

$("#kill-server").addEventListener("click", async () => {
  try {
    await invoke("adb_kill_server");
    toast("App adb server stopped", "ok");
    await refreshLive();
  } catch (err) {
    toast(String(err), "err");
  }
});

/* ---------------------- Saved devices ---------------------- */

async function loadDevices() {
  try {
    state.devices = await invoke("list_devices");
  } catch (err) {
    toast(String(err), "err");
    state.devices = [];
  }
  renderDevices();
}

function findSavedDeviceBySerial(serial) {
  return state.devices.find((device) => endpoint(device) === serial);
}

/* ---------------------- Device dialog ---------------------- */

function openDeviceDialog(device) {
  const isEdit = Boolean(device);
  const dialog = $("#device-dialog");
  if (dialog.open) return;
  $("#device-dialog-title").textContent = isEdit
    ? "Edit Wi-Fi device"
    : "Add Wi-Fi device";
  $("#device-id").value = device?.id || "";
  $("#device-name").value = device?.name || "";
  $("#device-ip").value = device?.ip || "";
  $("#device-connect-port").value = device?.connectPort || DEFAULT_CONNECT_PORT;
  $("#device-pair-ip").value = device?.pairIp || "";
  $("#device-pair-port").value = device?.pairPort || "";
  $("#device-pair-code").value = "";
  $("#device-args").value = (device?.scrcpyArgs || []).join(" ");
  const adv = $("#device-dialog details.form-advanced");
  if (adv) adv.open = false;
  try {
    dialog.showModal();
  } catch (err) {
    console.error("Could not open device dialog:", err);
  }
}

$("#add-device").addEventListener("click", () => openDeviceDialog(null));
$("#device-cancel").addEventListener("click", () => $("#device-dialog").close());
$("#device-dialog-close").addEventListener("click", () =>
  $("#device-dialog").close(),
);

$("#device-form").addEventListener("submit", async (event) => {
  event.preventDefault();

  const ip = $("#device-ip").value.trim();
  const name = $("#device-name").value.trim();
  if (!name || !ip) {
    toast("Please enter a name and an IP address", "err");
    return;
  }

  const device = {
    id: $("#device-id").value,
    name,
    ip,
    connectPort: Number($("#device-connect-port").value) || DEFAULT_CONNECT_PORT,
    pairIp: $("#device-pair-ip").value.trim() || ip,
    pairPort: $("#device-pair-port").value
      ? Number($("#device-pair-port").value)
      : null,
    scrcpyArgs: splitArgs($("#device-args").value),
  };
  const code = $("#device-pair-code").value.trim();

  state.activeAdbOps += 1;
  try {
    await invoke("save_device", { device });
    $("#device-dialog").close();
    toast("Device saved", "ok");
    await loadDevices();

    const pair = pairEndpoint(device);
    if (code && pair) {
      try {
        await invoke("adb_pair", { hostPort: pair, code });
        toast("Paired successfully", "ok");
      } catch (err) {
        toast(`Pairing failed: ${err}`, "err");
        return await refreshLive();
      }
    }

    try {
      await invoke("adb_connect", { hostPort: endpoint(device) });
      toast("Device connected", "ok");
    } catch (err) {
      toast(`Connect failed: ${err}`, "err");
    }
    await refreshLive();
  } catch (err) {
    toast(String(err), "err");
  } finally {
    state.activeAdbOps -= 1;
  }
});

/* ---------------------- Connected refresh ---------------------- */

let liveChain = Promise.resolve();
let liveBusy = false;

function refreshLive() {
  if (liveBusy) return liveChain;
  liveBusy = true;
  liveChain = liveChain
    .then(async () => {
      try {
        state.connected = await invoke("list_connected");
        for (const conn of state.connected) {
          if (conn.isUsb && conn.serial) state.usbSerialsSeen.add(conn.serial);
        }
        state.lastPollError = null;
      } catch (err) {
        state.connected = [];
        const message = String(err);
        if (message !== state.lastPollError) toast(message, "err");
        state.lastPollError = message;
      }
      renderDevices();
      await syncFilesWithDevices();

      const canAutoRescan =
        state.connected.length === 0 &&
        state.activeAdbOps === 0 &&
        !state.transferRunning &&
        state.transferQueue.length === 0 &&
        !state.rescanInProgress &&
        Date.now() - state.lastAutoRescan >= 5000;
      if (canAutoRescan) {
        state.lastAutoRescan = Date.now();
        state.rescanInProgress = true;
        try {
          await invoke("adb_rescan");
          state.connected = await invoke("list_connected");
          for (const conn of state.connected) {
            if (conn.isUsb && conn.serial) {
              state.usbSerialsSeen.add(conn.serial);
            }
          }
          state.lastPollError = null;
          renderDevices();
          await syncFilesWithDevices();
        } catch (err) {
          console.error("Auto-rescan failed:", err);
        } finally {
          state.rescanInProgress = false;
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      liveBusy = false;
    });
  return liveChain;
}

async function manualRefresh() {
  const beforeUsb = new Set(state.usbSerialsSeen);
  await refreshLive();
  const currentUsb = new Set(
    state.connected.filter((conn) => conn.isUsb).map((conn) => conn.serial),
  );
  const missing = [...beforeUsb].filter((serial) => !currentUsb.has(serial));
  const anyOnline = state.connected.some((conn) => conn.status === "device");
  if (
    (missing.length === 0 && state.connected.length > 0) ||
    anyOnline ||
    state.activeAdbOps > 0 ||
    state.rescanInProgress ||
    state.transferRunning ||
    state.transferQueue.length > 0
  ) {
    return;
  }

  // Nothing is visible on the app's adb server: restart only that isolated
  // server (port 5038) so Windows rescans USB devices, then refresh again.
  // This recovers both unplug/replug hotplug misses and devices that vanished
  // after an adb transport reset.
  state.lastAutoRescan = Date.now();
  state.rescanInProgress = true;
  try {
    await invoke("adb_rescan");
    await refreshLive();
  } catch (err) {
    toast(`Could not rescan USB devices: ${err}`, "err");
  } finally {
    state.rescanInProgress = false;
  }

  const afterUsb = new Set(
    state.connected.filter((conn) => conn.isUsb).map((conn) => conn.serial),
  );
  for (const serial of missing) {
    if (!afterUsb.has(serial)) state.usbSerialsSeen.delete(serial);
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(refreshLive, 3000);
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

$("#refresh-devices").addEventListener("click", () => manualRefresh());

/* ---------------------- Devices tab ---------------------- */

function visibleConnectedDevices() {
  return state.connected.filter((conn) => {
    if (conn.status === "device") return true;
    if (conn.isUsb) return true;
    return !state.devices.some((device) => endpoint(device) === conn.serial);
  });
}

function savedOfflineDevices() {
  const onlineSerials = new Set(
    state.connected
      .filter((conn) => conn.status === "device")
      .map((conn) => conn.serial),
  );
  return state.devices.filter((device) => !onlineSerials.has(endpoint(device)));
}

function statusLabel(status) {
  if (status === "device") return "Online";
  return status ? status.charAt(0).toUpperCase() + status.slice(1) : "Offline";
}

function renderDevices() {
  const connected = visibleConnectedDevices();
  const saved = savedOfflineDevices();

  $("#connected-count").textContent = String(connected.length);
  $("#saved-count").textContent = String(saved.length);
  const navBadge = $("#nav-device-count");
  navBadge.textContent = String(connected.length);
  navBadge.classList.toggle("hidden", connected.length === 0);

  const list = $("#connected-list");
  list.innerHTML = "";
  $("#connected-empty").classList.toggle("hidden", connected.length > 0);

  for (const conn of connected) {
    const savedDevice = findSavedDeviceBySerial(conn.serial);
    const online = conn.status === "device";
    const isWifi = !conn.isUsb;
    const title = conn.model || savedDevice?.name || conn.serial;

    const card = document.createElement("article");
    card.className = `device-card${isWifi ? " is-wifi" : ""}`;
    card.innerHTML = `
      <div class="device-card-top">
        <span class="device-avatar">${icon(isWifi ? "wifi" : "usb")}</span>
        <div class="device-main">
          <h3 class="device-title">${escapeHtml(title)}</h3>
          <p class="device-sub">${escapeHtml(conn.serial)}</p>
        </div>
      </div>
      <div class="device-meta">
        <span class="badge ${online ? "on" : "warn"}"><span class="dot"></span>${escapeHtml(statusLabel(conn.status))}</span>
        <span class="badge ${isWifi ? "wifi" : "usb"}">${icon(isWifi ? "wifi" : "usb")} ${isWifi ? "Wi-Fi" : "USB"}</span>
        ${savedDevice ? `<span class="badge off">${escapeHtml(savedDevice.name)}</span>` : ""}
      </div>
      <div class="device-actions">
        <button type="button" class="btn primary" data-act="screen" ${online ? "" : "disabled"}>${icon("screen")} Open screen</button>
        <button type="button" class="btn" data-act="files" ${online ? "" : "disabled"}>${icon("folder")} Files</button>
        <span class="spacer"></span>
        ${
          conn.isUsb
            ? online
              ? ""
              : `<button type="button" class="btn" data-act="reconnect">${icon("refresh")} Reconnect</button>`
            : `<button type="button" class="btn" data-act="disconnect">${icon("link")} Disconnect</button>`
        }
        ${
          savedDevice && isWifi
            ? `<button type="button" class="icon-btn sm" data-act="edit" title="Edit saved device" aria-label="Edit saved device">${icon("edit")}</button>`
            : ""
        }
      </div>`;

    card.querySelectorAll("[data-act]").forEach((btn) => {
      btn.addEventListener("click", () =>
        handleConnectedAction(btn.dataset.act, conn, savedDevice, btn),
      );
    });
    list.appendChild(card);
  }

  const savedList = $("#saved-list");
  savedList.innerHTML = "";
  $("#saved-empty").classList.toggle("hidden", saved.length > 0);

  for (const device of saved) {
    const row = document.createElement("div");
    row.className = "saved-row";
    row.innerHTML = `
      <span class="saved-icon">${icon("wifi")}</span>
      <div class="saved-main">
        <div class="saved-name">${escapeHtml(device.name || "Unnamed")}</div>
        <div class="saved-sub">${escapeHtml(endpoint(device))}</div>
      </div>
      <div class="saved-actions">
        <button type="button" class="btn primary sm" data-saved-act="connect">Connect</button>
        <button type="button" class="icon-btn sm" data-saved-act="edit" title="Edit" aria-label="Edit">${icon("edit")}</button>
        <button type="button" class="icon-btn sm danger" data-saved-act="delete" title="Delete" aria-label="Delete">${icon("trash")}</button>
      </div>`;

    row.querySelectorAll("[data-saved-act]").forEach((btn) => {
      btn.addEventListener("click", () =>
        handleSavedAction(btn.dataset.savedAct, device, btn),
      );
    });
    savedList.appendChild(row);
  }
}

async function handleConnectedAction(action, conn, savedDevice, button) {
  if (action === "edit") {
    if (savedDevice) openDeviceDialog(savedDevice);
    return;
  }

  if (action === "files") {
    openFilesForDevice(conn.serial);
    return;
  }

  if (action === "screen") {
    const args =
      savedDevice?.scrcpyArgs?.length
        ? savedDevice.scrcpyArgs
        : state.settings.defaultScrcpyArgs || [];
    button.disabled = true;
    try {
      await launchScrcpyFor(conn.serial, args);
      toast("scrcpy launched", "ok");
    } catch (err) {
      toast(String(err), "err");
    } finally {
      button.disabled = false;
    }
    return;
  }

  button.disabled = true;
  try {
    await withAdbOperation(async () => {
      if (action === "reconnect") {
        await invoke("adb_reconnect");
        toast("Reconnect requested for offline devices", "ok");
      } else if (action === "disconnect") {
        await invoke("adb_disconnect", { hostPort: conn.serial });
        toast("Disconnected", "ok");
      }
    });
    await refreshLive();
  } catch (err) {
    toast(String(err), "err");
    button.disabled = false;
  }
}

async function handleSavedAction(action, device, button) {
  if (action === "edit") {
    openDeviceDialog(device);
    return;
  }

  if (action === "delete") {
    if (!confirm(`Delete device "${device.name}"?`)) return;
    button.disabled = true;
    try {
      await invoke("delete_device", { id: device.id });
      toast("Device deleted", "ok");
      await loadDevices();
    } catch (err) {
      toast(String(err), "err");
      button.disabled = false;
    }
    return;
  }

  if (action === "connect") {
    button.disabled = true;
    try {
      await withAdbOperation(async () => {
        await invoke("adb_connect", { hostPort: endpoint(device) });
        toast("Connect command sent", "ok");
      });
      await refreshLive();
    } catch (err) {
      toast(String(err), "err");
      button.disabled = false;
    }
  }
}

async function launchScrcpyFor(serial, args) {
  await invoke("launch_scrcpy", { serial, args });
}

/* ---------------------- Files tab ---------------------- */

function onlineDevices() {
  return state.connected.filter((conn) => conn.status === "device");
}

function openFilesForDevice(serial) {
  state.fileDeviceSerial = serial;
  state.phonePath = "/sdcard";
  state.phoneSelection.clear();
  state.phoneDest = "/sdcard/Download";
  state.phoneNeedsLoad = true;
  switchTab("files");
}

function renderFileDevicePicker() {
  const picker = $("#file-device-picker");
  const online = onlineDevices();
  picker.innerHTML = "";
  if (online.length === 0) {
    picker.innerHTML = '<span class="muted small">No phone online</span>';
    return;
  }
  for (const conn of online) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `picker-chip${conn.serial === state.fileDeviceSerial ? " active" : ""}`;
    btn.title = conn.model || conn.serial;
    btn.innerHTML = `${icon(conn.isUsb ? "usb" : "wifi")} ${escapeHtml(conn.model || conn.serial)}`;
    btn.addEventListener("click", async () => {
      if (state.fileDeviceSerial === conn.serial) return;
      state.fileDeviceSerial = conn.serial;
      state.phonePath = "/sdcard";
      state.phoneSelection.clear();
      state.phoneDest = "/sdcard/Download";
      state.phoneNeedsLoad = true;
      state.storageVolumes = [];
      state.storageVolumesSerial = null;
      state.storageVolumesToken += 1;
      renderFileDevicePicker();
      updateFilesVisibility();
      renderDestOptions();
      await loadStorageVolumes();
      await loadPhoneDir();
    });
    picker.appendChild(btn);
  }
}

function updateFilesVisibility() {
  const online = onlineDevices();
  const selected = online.find(
    (conn) => conn.serial === state.fileDeviceSerial,
  );
  const workspace = $("#files-workspace");
  const empty = $("#files-empty");

  if (!selected) {
    workspace.classList.add("hidden");
    empty.classList.remove("hidden");
    $("#file-phone-name").textContent = "";
    return;
  }

  workspace.classList.remove("hidden");
  empty.classList.add("hidden");
  $("#file-phone-name").textContent = `${selected.model || selected.serial} · ${selected.isUsb ? "USB" : "Wi-Fi"}`;
}

async function loadStorageVolumes(force = false) {
  const serial = state.fileDeviceSerial;
  if (!serial) {
    state.storageVolumes = [];
    state.storageVolumesSerial = null;
    state.storageVolumesToken += 1;
    renderPhoneNav();
    renderDestOptions();
    return;
  }
  if (!force && state.storageVolumesSerial === serial) {
    renderPhoneNav();
    renderDestOptions();
    return;
  }

  const token = ++state.storageVolumesToken;
  state.storageVolumesSerial = serial;
  state.storageVolumes = [];
  try {
    const volumes = await invoke("list_storage_volumes", { serial });
    if (token !== state.storageVolumesToken || serial !== state.fileDeviceSerial) {
      return;
    }
    state.storageVolumes = Array.isArray(volumes) ? volumes : [];
  } catch (err) {
    if (token !== state.storageVolumesToken || serial !== state.fileDeviceSerial) {
      return;
    }
    console.error("Could not list storage volumes:", err);
    state.storageVolumes = [];
  }
  renderPhoneNav();
  renderDestOptions();
}

async function syncFilesWithDevices() {
  const online = onlineDevices();
  const previous = state.fileDeviceSerial;
  const stillOnline =
    previous && online.some((conn) => conn.serial === previous);

  if (!stillOnline) {
    state.fileDeviceSerial = online.length > 0 ? online[0].serial : null;
    if (state.fileDeviceSerial !== previous) {
      state.phonePath = "/sdcard";
      state.phoneEntries = [];
      state.phoneSelection.clear();
      state.phoneDest = "/sdcard/Download";
      state.phoneError = null;
      state.phoneNeedsLoad = Boolean(state.fileDeviceSerial);
      state.storageVolumes = [];
      state.storageVolumesSerial = null;
      state.storageVolumesToken += 1;
    }
  }

  renderFileDevicePicker();
  updateFilesVisibility();

  if (state.currentTab === "files" && state.fileDeviceSerial) {
    if (state.storageVolumesSerial !== state.fileDeviceSerial) {
      await loadStorageVolumes();
    }
    if (state.phoneNeedsLoad) {
      await loadPhoneDir();
    }
  }
}

async function onFilesTabOpened() {
  await syncFilesWithDevices();
  if (
    state.fileDeviceSerial &&
    state.storageVolumesSerial !== state.fileDeviceSerial
  ) {
    await loadStorageVolumes();
  }
  renderPhoneNav();
  renderLocalItems();
  renderDestOptions();
  renderTransfers();
}

function phoneShortcuts() {
  const shortcuts = PHONE_SHORTCUTS.map((shortcut) => ({ ...shortcut }));
  for (const volume of state.storageVolumes) {
    if (!volume.isRemovable) continue;
    if (shortcuts.some((shortcut) => shortcut.path === volume.path)) continue;
    shortcuts.push({
      label: `SD card · ${volume.id}`,
      path: volume.path,
    });
  }
  return shortcuts;
}

function renderPhoneNav() {
  const shortcuts = $("#phone-shortcuts");
  shortcuts.innerHTML = "";
  for (const shortcut of phoneShortcuts()) {
    const btn = document.createElement("button");
    btn.type = "button";
    const active =
      state.phonePath === shortcut.path ||
      state.phonePath.startsWith(`${shortcut.path}/`);
    btn.className = `chip${active ? " active" : ""}`;
    btn.textContent = shortcut.label;
    btn.title = shortcut.path;
    btn.addEventListener("click", () => {
      if (state.phonePath !== shortcut.path) loadPhoneDir(shortcut.path);
    });
    shortcuts.appendChild(btn);
  }

  const crumbs = $("#phone-breadcrumb");
  const parts = state.phonePath.split("/").filter(Boolean);
  let acc = "";
  const pieces = ['<span class="crumb-sep">/</span>'];
  parts.forEach((part, index) => {
    acc += `/${part}`;
    const isLast = index === parts.length - 1;
    if (isLast) {
      pieces.push(`<span class="crumb current">${escapeHtml(part)}</span>`);
    } else {
      pieces.push(
        `<button type="button" class="crumb" data-crumb="${escapeHtml(acc)}">${escapeHtml(part)}</button>`,
      );
    }
    if (!isLast) pieces.push('<span class="crumb-sep">/</span>');
  });
  crumbs.innerHTML = pieces.join("");
  crumbs.querySelectorAll("[data-crumb]").forEach((btn) => {
    btn.addEventListener("click", () => loadPhoneDir(btn.dataset.crumb));
  });

  const root = volumeRootForPath(state.phonePath);
  $("#phone-up").disabled =
    state.phoneLoading || state.phonePath === root || state.phonePath === "/";
}

async function loadPhoneDir(targetPath = state.phonePath) {
  const serial = state.fileDeviceSerial;
  if (!serial) return;

  const token = ++state.phoneLoadToken;
  const previousPath = state.phonePath;
  const previousEntries = state.phoneEntries;
  const navigating = targetPath !== previousPath;

  state.phonePath = targetPath;
  state.phoneNeedsLoad = false;
  state.phoneSelection.clear();
  state.phoneLoading = true;
  state.phoneError = null;
  renderPhoneNav();
  renderPhoneBrowser();
  renderDestOptions();

  try {
    const entries = await invoke("phone_list_dir", { serial, path: targetPath });
    if (token !== state.phoneLoadToken || serial !== state.fileDeviceSerial) {
      return;
    }
    state.phoneEntries = entries;
    state.phoneError = null;
  } catch (err) {
    if (token !== state.phoneLoadToken || serial !== state.fileDeviceSerial) {
      return;
    }
    const message = String(err);
    if (navigating) {
      state.phonePath = previousPath;
      state.phoneEntries = previousEntries;
      toast(`Could not open ${targetPath}: ${message}`, "err");
    } else {
      state.phoneEntries = [];
      state.phoneError = message;
    }
  } finally {
    if (token === state.phoneLoadToken && serial === state.fileDeviceSerial) {
      state.phoneLoading = false;
      state.phoneNeedsLoad = false;
      renderPhoneNav();
      renderPhoneBrowser();
      renderDestOptions();
    }
  }
}

function renderPhoneBrowser() {
  const browser = $("#phone-browser");

  if (state.phoneLoading) {
    browser.innerHTML =
      '<div class="list-empty"><span class="spinner"></span> Loading…</div>';
    syncPhoneSelectionUi();
    return;
  }

  if (state.phoneError) {
    browser.innerHTML = `<p class="empty-inline list-empty">${escapeHtml(state.phoneError)}</p>`;
    syncPhoneSelectionUi();
    return;
  }

  if (state.phoneEntries.length === 0) {
    browser.innerHTML =
      '<p class="empty-inline list-empty">This folder is empty.</p>';
    syncPhoneSelectionUi();
    return;
  }

  const shownEntries = state.phoneEntries.slice(0, MAX_RENDERED_ENTRIES);
  const overflowCount = state.phoneEntries.length - shownEntries.length;
  const rowsHtml = shownEntries
    .map((entry, index) => {
      const selected = state.phoneSelection.has(entry.path);
      const isDir = entry.isDir;
      return `
        <div class="file-row${isDir ? " folder" : ""}${selected ? " selected" : ""}" data-row-index="${index}">
          <input type="checkbox" data-entry-index="${index}" aria-label="Select ${escapeHtml(entry.name)}" ${selected ? "checked" : ""} />
          <span class="file-type-icon">${icon(isDir ? "folder" : "file")}</span>
          <div class="file-main">
            ${
              isDir
                ? `<button type="button" class="file-open" data-open-index="${index}" title="Open ${escapeHtml(entry.name)}"><span class="file-name">${escapeHtml(entry.name)}</span></button>`
                : `<span class="file-name" title="${escapeHtml(entry.name)}">${escapeHtml(entry.name)}</span>`
            }
            <div class="file-meta">${isDir ? "Folder" : formatBytes(entry.size)}</div>
          </div>
        </div>`;
    })
    .join("");
  const noticeHtml =
    overflowCount > 0
      ? `<p class="empty-inline list-empty">Showing first ${MAX_RENDERED_ENTRIES} of ${state.phoneEntries.length} items.</p>`
      : "";
  browser.innerHTML = rowsHtml + noticeHtml;

  browser.querySelectorAll("[data-entry-index]").forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      const entry = state.phoneEntries[Number(checkbox.dataset.entryIndex)];
      if (!entry) return;
      if (checkbox.checked) state.phoneSelection.add(entry.path);
      else state.phoneSelection.delete(entry.path);
      syncPhoneSelectionUi();
    });
  });

  browser.querySelectorAll("[data-open-index]").forEach((button) => {
    button.addEventListener("click", () => {
      const entry = state.phoneEntries[Number(button.dataset.openIndex)];
      if (entry?.isDir) loadPhoneDir(entry.path);
    });
  });

  syncPhoneSelectionUi();
}

function syncPhoneSelectionUi() {
  const entries = state.phoneEntries;
  $$("#phone-browser [data-entry-index]").forEach((checkbox) => {
    const entry = entries[Number(checkbox.dataset.entryIndex)];
    if (!entry) return;
    const checked = state.phoneSelection.has(entry.path);
    checkbox.checked = checked;
    checkbox.closest(".file-row")?.classList.toggle("selected", checked);
  });

  const total = entries.length;
  const selectedCount = entries.filter((entry) =>
    state.phoneSelection.has(entry.path),
  ).length;
  const selectAll = $("#phone-select-all");
  selectAll.disabled = total === 0 || state.phoneLoading;
  selectAll.checked = total > 0 && selectedCount === total;
  selectAll.indeterminate = selectedCount > 0 && selectedCount < total;

  $("#pull-selected").disabled =
    state.phoneSelection.size === 0 || !state.fileDeviceSerial;
}

$("#phone-up").addEventListener("click", () => {
  const root = volumeRootForPath(state.phonePath);
  if (state.phonePath === root || state.phonePath === "/") return;
  let parent = state.phonePath.replace(/\/[^/]+\/?$/, "");
  if (!parent || parent.length < root.length) parent = root;
  loadPhoneDir(parent);
});

$("#phone-select-all").addEventListener("change", (event) => {
  state.phoneSelection.clear();
  if (event.target.checked) {
    for (const entry of state.phoneEntries) {
      state.phoneSelection.add(entry.path);
    }
  }
  syncPhoneSelectionUi();
});

function renderDestOptions() {
  const select = $("#phone-dest");
  const options = [];
  const add = (path, label) => {
    if (!path) return;
    if (!options.some((option) => option.path === path)) {
      options.push({ path, label });
    }
  };

  add(state.phonePath, `Current folder (${state.phonePath})`);
  for (const shortcut of PHONE_SHORTCUTS) add(shortcut.path, shortcut.label);
  for (const volume of state.storageVolumes) {
    if (!volume.isRemovable) continue;
    add(volume.path, `SD card · ${volume.id}`);
  }
  add("/sdcard", "Internal storage (/sdcard)");
  if (state.phoneDest) add(state.phoneDest, state.phoneDest);
  if (!state.phoneDest) state.phoneDest = "/sdcard/Download";

  select.innerHTML = options
    .map(
      (option) =>
        `<option value="${escapeHtml(option.path)}">${escapeHtml(option.label)}</option>`,
    )
    .join("");
  select.value = state.phoneDest;
}

$("#phone-dest").addEventListener("change", (event) => {
  state.phoneDest = event.target.value;
});

/* ---------------------- Local computer pane ---------------------- */

function renderLocalItems() {
  const list = $("#local-list");
  const items = state.localItems;

  if (items.length === 0) {
    list.innerHTML =
      '<p id="local-empty" class="empty-inline list-empty">Choose files or folders, or drag and drop them here.</p>';
  } else {
    list.innerHTML = items
      .map(
        (item, index) => `
        <div class="file-row${item.isDir ? " folder" : ""}" data-local-index="${index}">
          <span class="file-type-icon">${icon(item.isDir ? "folder" : "file")}</span>
          <div class="file-main">
            <span class="file-name" title="${escapeHtml(item.path)}">${escapeHtml(item.name)}</span>
            <div class="file-meta">${item.isDir ? "Folder" : "File"} · ${formatBytes(item.size)}</div>
          </div>
          <button type="button" class="icon-btn sm" data-local-remove="${index}" title="Remove" aria-label="Remove ${escapeHtml(item.name)}">${icon("x")}</button>
        </div>`,
      )
      .join("");

    list.querySelectorAll("[data-local-remove]").forEach((button) => {
      button.addEventListener("click", () => {
        state.localItems.splice(Number(button.dataset.localRemove), 1);
        renderLocalItems();
      });
    });
  }

  $("#clear-local").disabled = items.length === 0;
  $("#send-to-phone").disabled =
    items.length === 0 ||
    !state.fileDeviceSerial ||
    !onlineDevices().some((conn) => conn.serial === state.fileDeviceSerial);
}

async function addLocalPaths(paths) {
  if (!paths || paths.length === 0) return;
  try {
    const items = await invoke("inspect_local_paths", { paths });
    const seen = new Set(state.localItems.map((item) => item.path.toLowerCase()));
    let added = 0;
    for (const item of items) {
      const key = item.path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      state.localItems.push(item);
      added += 1;
    }
    renderLocalItems();
    if (added > 0) {
      toast(`${added} item${added === 1 ? "" : "s"} added`, "ok");
    }
  } catch (err) {
    toast(String(err), "err");
  }
}

$("#pick-files").addEventListener("click", async () => {
  try {
    const paths = await invoke("pick_local_files");
    await addLocalPaths(paths);
  } catch (err) {
    toast(String(err), "err");
  }
});

$("#pick-folder").addEventListener("click", async () => {
  try {
    const path = await invoke("pick_local_folder", {
      title: "Select folder to send",
    });
    if (path) await addLocalPaths([path]);
  } catch (err) {
    toast(String(err), "err");
  }
});

$("#clear-local").addEventListener("click", () => {
  state.localItems = [];
  renderLocalItems();
});

/* ---------------------- Transfers ---------------------- */

function basename(path) {
  const trimmed = String(path || "").replace(/\/+$/, "");
  return trimmed.split("/").pop() || trimmed;
}

function enqueueTransfer(job) {
  const item = {
    id: job.id,
    direction: job.direction,
    title: job.title,
    status: "queued",
    bytesDone: 0,
    bytesTotal: 0,
    filesDone: 0,
    filesTotal: 0,
    currentFile: null,
    message: null,
    speed: 0,
    cancelling: false,
    localDir: job.localDir || null,
    _speedTs: null,
    _speedBytes: 0,
  };
  state.transfers.unshift(item);
  state.transferQueue.push(job);
  renderTransfers();
  runNextTransfer();
}

async function runNextTransfer() {
  if (state.transferRunning) return;
  const job = state.transferQueue.shift();
  if (!job) return;

  const item = state.transfers.find((entry) => entry.id === job.id);
  if (!item) {
    runNextTransfer();
    return;
  }

  state.transferRunning = true;
  item.status = "preparing";
  item.cancelling = false;
  item._speedTs = null;
  item._speedBytes = 0;
  item.speed = 0;
  renderTransfers();

  try {
    let outcome;
    if (job.direction === "push") {
      outcome = await invoke("transfer_push", {
        id: job.id,
        serial: job.serial,
        localPaths: job.localPaths,
        remoteDir: job.remoteDir,
      });
    } else {
      outcome = await invoke("transfer_pull", {
        id: job.id,
        serial: job.serial,
        remotePaths: job.remotePaths,
        localDir: job.localDir,
      });
    }

    const current = state.transfers.find((entry) => entry.id === job.id);
    if (current) {
      current.status = outcome.status;
      current.bytesDone = outcome.bytesDone;
      current.bytesTotal = outcome.bytesTotal;
      current.filesDone = outcome.filesDone;
      current.filesTotal = outcome.filesTotal;
      current.message = outcome.message || null;
      current.speed = 0;
      current.cancelling = false;
      if (outcome.status === "done") current.currentFile = null;
    }
  } catch (err) {
    const current = state.transfers.find((entry) => entry.id === job.id);
    if (current) {
      current.status = "error";
      current.message = String(err);
      current.speed = 0;
      current.cancelling = false;
    }
    toast(`Transfer failed: ${err}`, "err");
  } finally {
    state.transferRunning = false;
    renderTransfers();
    runNextTransfer();
  }
}

function handleTransferProgress(progress) {
  if (
    !progress ||
    typeof progress !== "object" ||
    typeof progress.id !== "string"
  ) {
    return;
  }
  const item = state.transfers.find((entry) => entry.id === progress.id);
  if (!item) return;

  item.status = progress.status;
  item.bytesDone = Number(progress.bytesDone) || 0;
  item.bytesTotal = Number(progress.bytesTotal) || 0;
  item.filesDone = Number(progress.filesDone) || 0;
  item.filesTotal = Number(progress.filesTotal) || 0;
  item.currentFile = progress.currentFile || null;
  if (progress.message) item.message = progress.message;

  if (progress.status === "preparing" || progress.status === "transferring") {
    const now = Date.now();
    if (!item._speedTs) {
      item._speedTs = now;
      item._speedBytes = item.bytesDone;
    } else if (now - item._speedTs >= 400) {
      const seconds = (now - item._speedTs) / 1000;
      const delta = item.bytesDone - item._speedBytes;
      if (delta >= 0 && seconds > 0) item.speed = delta / seconds;
      item._speedTs = now;
      item._speedBytes = item.bytesDone;
    }
    updateTransferRowInPlace(item);
  } else {
    item.speed = 0;
    renderTransfers();
  }
}

function transferStatusLabel(item) {
  if (item.cancelling) return "Cancelling…";
  const labels = {
    queued: "Queued",
    preparing: "Preparing",
    transferring: "Transferring",
    done: "Done",
    error: "Failed",
    cancelled: "Cancelled",
  };
  return labels[item.status] || item.status;
}

function transferBadgeClass(item) {
  if (item.status === "done") return "on";
  if (item.status === "error") return "danger";
  if (item.status === "cancelled") return "off";
  return "usb";
}

function transferView(item) {
  const active =
    item.status === "preparing" || item.status === "transferring";
  const queued = item.status === "queued";

  let subtitle = "";
  if (item.status === "error") {
    subtitle = item.message || "Transfer failed";
  } else if (item.status === "cancelled") {
    subtitle = item.message || "Transfer cancelled";
  } else if (active && item.currentFile) {
    subtitle = item.currentFile;
  } else if (item.status === "done") {
    subtitle = item.direction === "push" ? "Sent to phone" : "Saved to PC";
  } else if (queued) {
    subtitle =
      item.direction === "push"
        ? "Waiting to send to phone"
        : "Waiting to save to PC";
  } else if (item.status === "preparing") {
    subtitle = "Reading folders and files…";
  }

  let percent = 0;
  if (item.bytesTotal > 0) {
    percent = Math.min(
      100,
      Math.floor((item.bytesDone / item.bytesTotal) * 100),
    );
  }
  if (item.status === "done") percent = 100;

  const stats = [
    `${percent}%`,
    `${formatBytes(item.bytesDone)} / ${formatBytes(item.bytesTotal)}`,
  ];
  if (item.filesTotal > 0) {
    stats.push(`${item.filesDone}/${item.filesTotal} files`);
  }
  if (active && item.speed > 0) {
    stats.push(`${formatBytes(item.speed)}/s`);
  }

  const barClass =
    item.status === "done"
      ? " done"
      : item.status === "error"
        ? " error"
        : item.status === "cancelled"
          ? " cancelled"
          : "";

  return { active, queued, subtitle, percent, stats: stats.join(" · "), barClass };
}

function updateTransferRowInPlace(item) {
  const list = $("#transfers-list");
  const row = [...list.querySelectorAll("[data-transfer-row]")].find(
    (candidate) => candidate.dataset.transferRow === item.id,
  );
  if (!row) {
    renderTransfers();
    return;
  }
  const view = transferView(item);
  const badge = row.querySelector('[data-transfer-field="badge"]');
  if (badge) {
    badge.className = `badge ${transferBadgeClass(item)}`;
    badge.textContent = transferStatusLabel(item);
  }
  const sub = row.querySelector('[data-transfer-field="sub"]');
  if (sub) sub.textContent = view.subtitle;
  const bar = row.querySelector('[data-transfer-field="bar"]');
  if (bar) {
    bar.className = `progress-bar${view.barClass}`;
    bar.style.width = `${view.percent}%`;
  }
  const stats = row.querySelector('[data-transfer-field="stats"]');
  if (stats) stats.textContent = view.stats;
}

function renderTransfers() {
  const list = $("#transfers-list");
  const emptyState = $("#transfers-empty");
  const count = state.transfers.length;
  $("#transfer-count").textContent = String(count);
  emptyState.classList.toggle("hidden", count > 0);

  if (count === 0) {
    list.innerHTML = "";
    return;
  }

  list.innerHTML = state.transfers
    .map((item) => {
      const view = transferView(item);
      let iconHtml;
      if (view.active) {
        iconHtml = '<span class="spinner"></span>';
      } else if (view.queued) {
        iconHtml = icon(item.direction === "push" ? "upload" : "download");
      } else if (item.status === "done") {
        iconHtml = icon("check");
      } else if (item.status === "error") {
        iconHtml = icon("alert");
      } else {
        iconHtml = icon("x");
      }

      let actions = "";
      if (view.queued) {
        actions = `<button type="button" class="btn ghost sm" data-transfer-action="remove" data-id="${escapeHtml(item.id)}">Remove</button>`;
      } else if (view.active) {
        actions = `<button type="button" class="btn danger sm" data-transfer-action="cancel" data-id="${escapeHtml(item.id)}" ${item.cancelling ? "disabled" : ""}>${icon("x")} ${item.cancelling ? "Cancelling…" : "Cancel"}</button>`;
      } else {
        if (
          item.status === "done" &&
          item.direction === "pull" &&
          item.localDir
        ) {
          actions += `<button type="button" class="btn sm" data-transfer-action="open" data-id="${escapeHtml(item.id)}">${icon("folder")} Open folder</button>`;
        }
        actions += `<button type="button" class="icon-btn sm" data-transfer-action="remove" data-id="${escapeHtml(item.id)}" title="Remove from list" aria-label="Remove from list">${icon("x")}</button>`;
      }

      return `
        <div class="transfer-row ${item.direction} ${item.status}" data-transfer-row="${escapeHtml(item.id)}">
          <span class="transfer-icon">${iconHtml}</span>
          <div class="transfer-main">
            <div class="transfer-top">
              <span class="transfer-name">${escapeHtml(item.title)}</span>
              <span class="badge ${transferBadgeClass(item)}" data-transfer-field="badge">${escapeHtml(transferStatusLabel(item))}</span>
            </div>
            <div class="transfer-sub" data-transfer-field="sub">${escapeHtml(view.subtitle)}</div>
            <div class="progress"><span class="progress-bar${view.barClass}" data-transfer-field="bar" style="width: ${view.percent}%"></span></div>
            <div class="transfer-stats" data-transfer-field="stats">${escapeHtml(view.stats)}</div>
          </div>
          <div class="transfer-actions">${actions}</div>
        </div>`;
    })
    .join("");

  list.querySelectorAll("[data-transfer-action]").forEach((button) => {
    button.addEventListener("click", () =>
      handleTransferAction(button.dataset.transferAction, button.dataset.id),
    );
  });
}

async function handleTransferAction(action, id) {
  const item = state.transfers.find((entry) => entry.id === id);
  if (!item) return;

  if (action === "remove") {
    state.transfers = state.transfers.filter((entry) => entry.id !== id);
    state.transferQueue = state.transferQueue.filter((job) => job.id !== id);
    renderTransfers();
    return;
  }

  if (action === "cancel") {
    if (item.cancelling) return;
    item.cancelling = true;
    renderTransfers();
    try {
      const found = await invoke("cancel_transfer", { id });
      if (!found) {
        item.cancelling = false;
        renderTransfers();
      }
    } catch (err) {
      item.cancelling = false;
      toast(String(err), "err");
      renderTransfers();
    }
    return;
  }

  if (action === "open" && item.localDir) {
    try {
      await invoke("open_local_folder", { path: item.localDir });
    } catch (err) {
      toast(String(err), "err");
    }
  }
}

$("#send-to-phone").addEventListener("click", () => {
  const conn = onlineDevices().find(
    (entry) => entry.serial === state.fileDeviceSerial,
  );
  if (!conn) {
    toast("Connect a phone first", "err");
    return;
  }
  if (state.localItems.length === 0) {
    toast("Choose files or folders to send", "err");
    return;
  }
  const items = [...state.localItems];
  const dest = $("#phone-dest").value || state.phoneDest;
  state.phoneDest = dest;
  const title =
    items.length === 1
      ? `To phone · ${items[0].name}`
      : `To phone · ${items.length} items`;
  enqueueTransfer({
    id: newTransferId(),
    direction: "push",
    title,
    serial: conn.serial,
    localPaths: items.map((item) => item.path),
    remoteDir: dest,
  });
});

$("#pull-selected").addEventListener("click", async () => {
  const conn = onlineDevices().find(
    (entry) => entry.serial === state.fileDeviceSerial,
  );
  if (!conn) {
    toast("Connect a phone first", "err");
    return;
  }
  const selected = [...state.phoneSelection];
  if (selected.length === 0) {
    toast("Select files or folders on the phone first", "err");
    return;
  }

  let localDir;
  try {
    localDir = await invoke("pick_local_folder", {
      title: "Choose folder to save files",
    });
  } catch (err) {
    toast(String(err), "err");
    return;
  }
  if (!localDir) return;

  const title =
    selected.length === 1
      ? `From phone · ${basename(selected[0])}`
      : `From phone · ${selected.length} items`;
  enqueueTransfer({
    id: newTransferId(),
    direction: "pull",
    title,
    serial: conn.serial,
    remotePaths: selected,
    localDir,
  });
});

$("#refresh-files").addEventListener("click", async () => {
  await manualRefresh();
  state.storageVolumesSerial = null;
  await loadStorageVolumes();
  if (state.fileDeviceSerial) await loadPhoneDir();
});

/* ---------------------- Drag & drop ---------------------- */

async function handleDroppedPaths(paths) {
  if (!paths || paths.length === 0) return;
  if (state.currentTab !== "files") switchTab("files");
  await addLocalPaths(paths);
}

async function setupDragDrop() {
  try {
    const webview = window.__TAURI__?.webview?.getCurrentWebview?.();
    if (!webview?.onDragDropEvent) return;
    await webview.onDragDropEvent((event) => {
      const type = event.payload?.type;
      const overlay = $("#drop-overlay");
      if (type === "enter" || type === "over") {
        overlay.classList.remove("hidden");
      } else if (type === "drop") {
        overlay.classList.add("hidden");
        handleDroppedPaths(event.payload?.paths || []);
      } else if (type === "leave") {
        overlay.classList.add("hidden");
      }
    });
  } catch (err) {
    console.error("Drag and drop unavailable:", err);
  }
}

/* ---------------------- Init ---------------------- */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function setupTransferEvents() {
  try {
    if (window.__TAURI__?.event?.listen) {
      await window.__TAURI__.event.listen("transfer-progress", (event) => {
        handleTransferProgress(event.payload);
      });
    }
  } catch (err) {
    console.error("Could not listen for transfer progress:", err);
  }
}

async function maybeAutoDetectTools() {
  const bundledReady = Boolean(
    state.bundledTools &&
      state.bundledTools.adb?.available &&
      state.bundledTools.scrcpy?.available,
  );
  const configured = Boolean(state.settings.adbPath || state.settings.scrcpyPath);
  if (configured || bundledReady) return;

  const result = await detectTools({ autoSave: true, silent: true });
  if (result && (result.adbFound || result.scrcpyFound)) {
    toast("Auto-detected tool paths — review them in Settings", "ok");
  } else {
    toast("Could not auto-detect adb/scrcpy — set the paths in Settings", "info");
  }
}

async function finishLoading(startedAt) {
  const minDisplay = 450;
  const elapsed = performance.now() - startedAt;
  if (elapsed < minDisplay) await delay(minDisplay - elapsed);
  try {
    await invoke("finish_loading");
  } catch (err) {
    console.error("finish_loading failed:", err);
    setTimeout(() => {
      invoke("finish_loading").catch(() => {});
    }, 600);
  }
}

async function init() {
  const startedAt = performance.now();
  try {
    initTheme();
    loadVersion();
    await setupTransferEvents();
    await setupDragDrop();
    await loadBundledTools();
    await loadSettings();
    await loadDevices();
    state.lastAutoRescan = Date.now();
    await Promise.race([refreshLive(), delay(1500)]);
    startPolling();
    maybeAutoDetectTools().catch((err) =>
      console.error("Auto-detect tools failed:", err),
    );
  } catch (err) {
    console.error("Initialization failed:", err);
  } finally {
    await finishLoading(startedAt);
  }
}

init();
