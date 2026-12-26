const { invoke } = window.__TAURI__.core;
const $ = (sel) => document.querySelector(sel);

const state = {
  settings: { adbPath: "", scrcpyPath: "", defaultScrcpyArgs: [] },
  bundledTools: null,
  devices: [],
  connected: [],
  pollTimer: null,
};

const DEFAULT_CONNECT_PORT = 5555;

/* ---------------------- Helpers ---------------------- */

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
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

let toastTimer;
function toast(message, kind = "info") {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 4000);
}

/* ---------------------- Tabs ---------------------- */

function switchTab(name) {
  document
    .querySelectorAll(".tab")
    .forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document
    .querySelectorAll(".tab-panel")
    .forEach((p) => p.classList.toggle("active", p.id === `tab-${name}`));
  if (name === "live") refreshLive();
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

/* ---------------------- Settings ---------------------- */

function displayPath(value, name) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  if (trimmed.includes("\\") || trimmed.includes("/")) return trimmed;
  return [name, `${name}.exe`].includes(trimmed.toLowerCase()) ? "" : trimmed;
}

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
  const info = state.bundledTools;
  if (!info) {
    el.textContent = "Bundled tools status unavailable.";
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
  } else {
    el.textContent = `Bundled tools not found (${adbLabel}, ${scrcpyLabel}). Run "npm run tools:fetch" when building, or set custom paths below.`;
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
  state.settings = await invoke("get_settings");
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
  box.textContent = "Checking...";
  try {
    await persistSettings();
    const status = await invoke("check_tools");
    const line = (ok, label, detail) =>
      `${ok ? "[OK]   " : "[FAIL] "}${label}: ${detail}`;
    const sourceSuffix = (source) => (source ? ` (${source})` : "");
    box.textContent = [
      line(status.adbOk, `adb${sourceSuffix(status.adbSource)}`, status.adbMessage),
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

document.querySelectorAll(".browse").forEach((button) => {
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


/* ---------------------- Devices ---------------------- */

async function loadDevices() {
  try {
    state.devices = await invoke("list_devices");
  } catch (err) {
    toast(String(err), "err");
    state.devices = [];
  }
  renderDevices();
}

function findConnected(device) {
  const ep = endpoint(device);
  return state.connected.find((c) => c.serial === ep);
}

function statusBadge(device) {
  const conn = findConnected(device);
  if (!conn) return '<span class="badge off">Offline</span>';
  if (conn.status === "device") return '<span class="badge on">Online</span>';
  return `<span class="badge warn">${escapeHtml(conn.status)}</span>`;
}

function setCardBusy(card, busy) {
  if (!card) return;
  card.querySelectorAll("button, input").forEach((el) => {
    if (busy) {
      if (el.dataset.wasDisabled === undefined) {
        el.dataset.wasDisabled = el.disabled ? "1" : "0";
      }
      el.disabled = true;
    } else {
      el.disabled = el.dataset.wasDisabled === "1";
      delete el.dataset.wasDisabled;
    }
  });
}

function renderDevices() {
  const list = $("#device-list");
  const empty = $("#device-empty");
  list.innerHTML = "";

  const usbDevices = state.connected.filter((conn) => conn.isUsb);
  empty.classList.toggle(
    "hidden",
    state.devices.length + usbDevices.length > 0,
  );

  for (const device of state.devices) {
    const conn = findConnected(device);
    const online = conn && conn.status === "device";
    const pair = pairEndpoint(device);
    const port = Number(device.connectPort) || DEFAULT_CONNECT_PORT;

    const card = document.createElement("div");
    card.className = "device-card";
    card.innerHTML = `
      <div class="device-info">
        <h3>${escapeHtml(device.name || "Unnamed")} ${statusBadge(device)}</h3>
        <p class="muted">${escapeHtml(device.ip)}:<input
          type="number" min="1" max="65535" class="port-input" data-port
          value="${port}"
          title="Connect port — changes each time Wireless debugging is toggled or the phone reboots"
        />${conn && conn.model ? " · " + escapeHtml(conn.model) : ""}</p>
        <p class="muted small">Pairing: ${
          pair ? escapeHtml(pair) : "not configured"
        }</p>
        ${
          conn
            ? ""
            : '<p class="muted small">Saved — check the current port on the phone, then click Connect.</p>'
        }
      </div>
      <div class="device-actions">
        <button class="btn primary" data-act="connect">Connect</button>
        <button class="btn" data-act="scrcpy" ${online ? "" : "disabled"}>Open scrcpy</button>
        <button class="btn" data-act="disconnect" ${conn ? "" : "disabled"}>Disconnect</button>
        <button class="btn" data-act="edit">Edit</button>
        <button class="btn danger" data-act="delete">Delete</button>
      </div>`;

    const portInput = card.querySelector("[data-port]");

    card.querySelectorAll("[data-act]").forEach((btn) => {
      btn.addEventListener("click", () =>
        handleDeviceAction(btn.dataset.act, device, card, portInput),
      );
    });
    list.appendChild(card);
  }

  for (const conn of usbDevices) {
    list.appendChild(renderUsbCard(conn));
  }
}

function renderUsbCard(conn) {
  const online = conn.status === "device";
  const title = conn.model || conn.serial;
  const badge = online
    ? '<span class="badge on">Online</span>'
    : `<span class="badge warn">${escapeHtml(conn.status)}</span>`;

  const card = document.createElement("div");
  card.className = "device-card usb-card";
  card.innerHTML = `
    <div class="device-info">
      <h3>${escapeHtml(title)} ${badge} <span class="badge usb">USB</span></h3>
      <p class="muted">${escapeHtml(conn.serial)}</p>
      <p class="muted small">Plugged in — scrcpy uses the default arguments.</p>
    </div>
    <div class="device-actions">
      <button class="btn" data-usb-act="scrcpy" ${online ? "" : "disabled"}>Open scrcpy</button>
      <button class="btn" data-usb-act="reconnect">Reconnect</button>
    </div>`;

  card.querySelectorAll("[data-usb-act]").forEach((btn) => {
    btn.addEventListener("click", () =>
      handleUsbAction(btn.dataset.usbAct, conn, card),
    );
  });

  return card;
}

async function handleUsbAction(action, conn, card) {
  setCardBusy(card, true);
  try {
    if (action === "scrcpy") {
      await launchScrcpyFor(conn.serial, state.settings.defaultScrcpyArgs || []);
      toast("scrcpy launched", "ok");
    } else if (action === "reconnect") {
      await invoke("adb_reconnect", { serial: conn.serial });
      toast("Reconnect command sent", "ok");
      await refreshLive();
    }
  } catch (err) {
    toast(String(err), "err");
  } finally {
    setCardBusy(card, false);
  }
}

async function handleDeviceAction(action, device, card, portInput) {
  if (action === "edit") return openDeviceDialog(device);

  if (action === "delete") {
    if (!confirm(`Delete device "${device.name}"?`)) return;
    try {
      setCardBusy(card, true);
      await invoke("delete_device", { id: device.id });
      toast("Device deleted", "ok");
      await loadDevices();
    } catch (err) {
      toast(String(err), "err");
      setCardBusy(card, false);
    }
    return;
  }

  setCardBusy(card, true);
  try {
    const nextPort = portInput
      ? Number(portInput.value) || device.connectPort
      : device.connectPort;
    if (portInput && nextPort !== device.connectPort) {
      const saved = await invoke("save_device", {
        device: { ...device, connectPort: nextPort },
      });
      Object.assign(device, saved);
    }

    if (action === "connect") {
      await invoke("adb_connect", { hostPort: endpoint(device) });
      toast("Connect command sent", "ok");
    } else if (action === "disconnect") {
      await invoke("adb_disconnect", { hostPort: endpoint(device) });
      toast("Disconnected", "ok");
    } else if (action === "scrcpy") {
      return launchScrcpy(device);
    }

    await refreshLive();
  } catch (err) {
    toast(String(err), "err");
  } finally {
    setCardBusy(card, false);
  }
}

async function launchScrcpyFor(serial, args) {
  await invoke("launch_scrcpy", { serial, args });
}

async function launchScrcpy(device) {
  const args =
    device.scrcpyArgs && device.scrcpyArgs.length
      ? device.scrcpyArgs
      : state.settings.defaultScrcpyArgs || [];
  try {
    await launchScrcpyFor(endpoint(device), args);
    toast("scrcpy launched", "ok");
  } catch (err) {
    toast(String(err), "err");
  }
}

/* ---------------------- Device dialog ---------------------- */

function openDeviceDialog(device) {
  const isEdit = Boolean(device);
  $("#device-dialog-title").textContent = isEdit ? "Edit device" : "Add device";
  $("#device-id").value = device?.id || "";
  $("#device-name").value = device?.name || "";
  $("#device-ip").value = device?.ip || "";
  $("#device-connect-port").value = device?.connectPort || DEFAULT_CONNECT_PORT;
  $("#device-pair-ip").value = device?.pairIp || "";
  $("#device-pair-port").value = device?.pairPort || "";
  $("#device-pair-code").value = "";
  $("#device-args").value = (device?.scrcpyArgs || []).join(" ");
  $("#device-dialog").showModal();
}

$("#add-device").addEventListener("click", () => openDeviceDialog(null));
$("#device-cancel").addEventListener("click", () => $("#device-dialog").close());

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
        return refreshLive();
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
  }
});

/* ---------------------- Live view ---------------------- */

let liveChain = Promise.resolve();
let liveBusy = false;

function refreshLive() {
  if (liveBusy) return liveChain;
  liveBusy = true;
  liveChain = liveChain
    .then(doRefreshLive)
    .catch(() => {})
    .finally(() => {
      liveBusy = false;
    });
  return liveChain;
}

async function doRefreshLive() {
  try {
    state.connected = await invoke("list_connected");
  } catch (err) {
    state.connected = [];
    toast(String(err), "err");
  }
  renderConnected();
  renderDevices();
}

function renderConnected() {
  const body = $("#live-body");
  body.innerHTML = "";
  $("#live-empty").classList.toggle("hidden", state.connected.length > 0);

  for (const conn of state.connected) {
    const isUsb = conn.isUsb;
    const kind = isUsb ? "USB" : "Wi-Fi";
    const online = conn.status === "device";
    const badge = online
      ? '<span class="badge on">Online</span>'
      : `<span class="badge warn">${escapeHtml(conn.status)}</span>`;
    const scrcpyBtn = `<button class="btn" data-live-act="scrcpy" ${online ? "" : "disabled"}>Open scrcpy</button>`;
    const otherAct = isUsb ? "reconnect" : "disconnect";
    const otherLabel = isUsb ? "Reconnect" : "Disconnect";
    const otherBtn = `<button class="btn" data-live-act="${otherAct}" ${isUsb || online ? "" : "disabled"}>${otherLabel}</button>`;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(conn.serial)}</td>
      <td>${escapeHtml(conn.model || "—")}</td>
      <td>${kind}</td>
      <td>${badge}</td>
      <td class="row-actions">${scrcpyBtn}${otherBtn}</td>`;

    tr.querySelectorAll("[data-live-act]").forEach((btn) => {
      btn.addEventListener("click", () =>
        handleLiveAction(btn.dataset.liveAct, conn, btn),
      );
    });
    body.appendChild(tr);
  }
}

function findSavedDeviceBySerial(serial) {
  return state.devices.find((device) => endpoint(device) === serial);
}

async function handleLiveAction(action, conn, button) {
  button.disabled = true;
  try {
    if (action === "scrcpy") {
      const saved = findSavedDeviceBySerial(conn.serial);
      const args =
        saved && saved.scrcpyArgs && saved.scrcpyArgs.length
          ? saved.scrcpyArgs
          : state.settings.defaultScrcpyArgs || [];
      await launchScrcpyFor(conn.serial, args);
      toast("scrcpy launched", "ok");
    } else if (action === "reconnect") {
      await invoke("adb_reconnect", { serial: conn.serial });
      toast("Reconnect command sent", "ok");
      await refreshLive();
    } else if (action === "disconnect") {
      await invoke("adb_disconnect", { hostPort: conn.serial });
      toast("Disconnected", "ok");
      await refreshLive();
    }
  } catch (err) {
    toast(String(err), "err");
    button.disabled = false;
  }
}

$("#refresh-live").addEventListener("click", refreshLive);
$("#refresh-devices").addEventListener("click", refreshLive);

$("#kill-server").addEventListener("click", async () => {
  try {
    await invoke("adb_kill_server");
    toast("adb server stopped", "ok");
    await refreshLive();
  } catch (err) {
    toast(String(err), "err");
  }
});

$("#auto-refresh").addEventListener("change", (event) => {
  if (event.target.checked) startPolling();
  else stopPolling();
});

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(refreshLive, 3000);
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

/* ---------------------- Init ---------------------- */

async function init() {
  await loadBundledTools();
  await loadSettings();

  const bundledReady = Boolean(
    state.bundledTools &&
      state.bundledTools.adb?.available &&
      state.bundledTools.scrcpy?.available,
  );
  const configured = Boolean(state.settings.adbPath || state.settings.scrcpyPath);
  if (!configured && !bundledReady) {
    const result = await detectTools({ autoSave: true, silent: true });
    if (result && (result.adbFound || result.scrcpyFound)) {
      toast("Auto-detected tool paths — review them in Settings", "ok");
    } else {
      toast("Could not auto-detect adb/scrcpy — set the paths in Settings", "info");
    }
  }

  await loadDevices();
  await refreshLive();
  startPolling();
}

init();
