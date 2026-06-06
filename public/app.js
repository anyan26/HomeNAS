const state = {
  local: null,
  servers: loadServers(),
  remote: {
    address: localStorage.getItem("homeNasAddress") || "",
    token: localStorage.getItem("homeNasToken") || ""
  }
};

if (state.remote.address && state.remote.token && !state.servers.some((server) => server.address === state.remote.address)) {
  state.servers.push({
    name: "HomeNAS Server",
    address: state.remote.address,
    token: state.remote.token,
    connectedAt: new Date().toISOString()
  });
  saveServers();
}

const els = {
  machineMeta: document.querySelector("#machineMeta"),
  serverMode: document.querySelector("#serverMode"),
  clientMode: document.querySelector("#clientMode"),
  serverName: document.querySelector("#serverName"),
  saveServer: document.querySelector("#saveServer"),
  saveClient: document.querySelector("#saveClient"),
  serverAddress: document.querySelector("#serverAddress"),
  copyAddress: document.querySelector("#copyAddress"),
  serverPairingPassword: document.querySelector("#serverPairingPassword"),
  pairingState: document.querySelector("#pairingState"),
  newPairingPassword: document.querySelector("#newPairingPassword"),
  setPairingPassword: document.querySelector("#setPairingPassword"),
  filesPath: document.querySelector("#filesPath"),
  allowedCommandSummary: document.querySelector("#allowedCommandSummary"),
  clientHost: document.querySelector("#clientHost"),
  clientPort: document.querySelector("#clientPort"),
  clientAddress: document.querySelector("#clientAddress"),
  pairingPassword: document.querySelector("#pairingPassword"),
  clientToken: document.querySelector("#clientToken"),
  remotePairingPassword: document.querySelector("#remotePairingPassword"),
  setRemotePairingPassword: document.querySelector("#setRemotePairingPassword"),
  pairServer: document.querySelector("#pairServer"),
  testServer: document.querySelector("#testServer"),
  connectedServers: document.querySelector("#connectedServers"),
  filePicker: document.querySelector("#filePicker"),
  remotePath: document.querySelector("#remotePath"),
  uploadFile: document.querySelector("#uploadFile"),
  fileList: document.querySelector("#fileList"),
  commandButtons: document.querySelector("#commandButtons"),
  taskOutput: document.querySelector("#taskOutput"),
  packageName: document.querySelector("#packageName"),
  requestInstall: document.querySelector("#requestInstall"),
  installOutput: document.querySelector("#installOutput"),
  toast: document.querySelector("#toast")
};

function loadServers() {
  try {
    return JSON.parse(localStorage.getItem("homeNasServers") || "[]");
  } catch {
    return [];
  }
}

function saveServers() {
  localStorage.setItem("homeNasServers", JSON.stringify(state.servers));
}

function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.add("show");
  setTimeout(() => els.toast.classList.remove("show"), 2600);
}

function apiBase() {
  if (state.local?.mode === "server") return window.location.origin;
  return (els.clientAddress.value || state.remote.address || window.location.origin).replace(/\/$/, "");
}

function apiHeaders() {
  const token = state.local?.mode === "server" ? state.local.token : els.clientToken.value || state.remote.token || "";
  return { "X-Home-NAS-Token": token };
}

function splitAddress(address) {
  try {
    const url = new URL(address);
    return { host: url.hostname, port: url.port || (url.protocol === "https:" ? "443" : "80") };
  } catch {
    return { host: "", port: "8787" };
  }
}

function addressFromParts() {
  const host = els.clientHost.value.trim();
  const port = els.clientPort.value.trim() || "8787";
  if (!host) return els.clientAddress.value.trim().replace(/\/$/, "");
  return `http://${host.replace(/^https?:\/\//, "").replace(/\/$/, "")}:${port}`;
}

function syncAddressPartsFromFull() {
  const { host, port } = splitAddress(els.clientAddress.value);
  if (host) els.clientHost.value = host;
  if (port) els.clientPort.value = port;
}

function syncFullAddressFromParts() {
  const address = addressFromParts();
  if (address) els.clientAddress.value = address;
}

async function pairWithServer() {
  syncFullAddressFromParts();
  const address = els.clientAddress.value.trim().replace(/\/$/, "");
  const password = els.pairingPassword.value.trim();
  if (!address || !password) {
    toast("Enter the server address and one-time password.");
    return;
  }
  const response = await fetch(`${address}/api/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password })
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || response.statusText);
  els.clientToken.value = body.token;
  state.remote.address = address;
  state.remote.token = body.token;
  rememberServer(body.serverName, false);
  els.pairingPassword.value = "";
  await refreshLocalStatus();
  toast(`Paired with ${body.serverName}.`);
}

async function request(path, options = {}) {
  const response = await fetch(`${apiBase()}${path}`, {
    ...options,
    headers: { ...(options.headers || {}), ...apiHeaders() }
  });
  const contentType = response.headers.get("content-type") || "";
  const body = contentType.includes("application/json") ? await response.json() : await response.text();
  if (!response.ok) {
    throw new Error(body.error || response.statusText);
  }
  return body;
}

async function localRequest(path, options = {}) {
  const response = await fetch(path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || response.statusText);
  return body;
}

function renderStatus() {
  const data = state.local;
  document.body.dataset.mode = data.mode;
  renderModeSections(data.mode);
  els.serverName.value = data.serverName;
  els.machineMeta.textContent = `${data.hostname} on ${data.platform} · mode: ${data.mode}`;
  els.serverAddress.textContent = data.addresses[0] || "No LAN address found";
  els.serverPairingPassword.textContent = data.pairingPassword || "Only shown on the server machine";
  els.pairingState.textContent = data.pairingConsumed ? "Used once; set a new password to pair another client." : "Ready for one client pairing.";
  els.filesPath.textContent = data.filesPath || "Only available on the server machine";
  els.allowedCommandSummary.textContent = data.allowedCommands.length ? data.allowedCommands.join(", ") : "None configured";
  els.serverMode.classList.toggle("active", data.mode === "server");
  els.clientMode.classList.toggle("active", data.mode === "client");

  if (!els.clientAddress.value) {
    els.clientAddress.value = state.remote.address || "";
    syncAddressPartsFromFull();
  }
  if (!els.clientToken.value) els.clientToken.value = state.remote.token || "";

  els.commandButtons.innerHTML = "";
  for (const command of data.allowedCommands) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = command;
    button.addEventListener("click", () => runCommand(command));
    els.commandButtons.append(button);
  }
  renderConnectedServers();
  updateVisibleTabs(data.mode);
}

function renderModeSections(mode) {
  document.querySelectorAll(".server-only").forEach((item) => {
    item.hidden = mode !== "server";
  });
  document.querySelectorAll(".client-only").forEach((item) => {
    item.hidden = mode !== "client";
  });
  document.querySelectorAll(".unset-visible").forEach((item) => {
    item.hidden = mode === "client";
  });
}

function updateVisibleTabs(mode) {
  document.querySelectorAll(".client-tab, .client-view").forEach((item) => {
    item.hidden = mode !== "client";
  });
  document.querySelectorAll(".shared-tab").forEach((item) => {
    item.hidden = mode !== "server" && mode !== "client";
  });

  const activeView = document.querySelector(".view.active:not([hidden])");
  const activeButton = document.querySelector(".tabs button.active:not([hidden])");
  if (activeView && activeButton) return;

  const nextButton = mode === "server"
    ? document.querySelector('[data-view="files"]')
    : document.querySelector('[data-view="connect"]');
  if (nextButton) activateView(nextButton.dataset.view);
}

function activateView(viewId) {
  document.querySelectorAll(".tabs button").forEach((item) => {
    item.classList.toggle("active", item.dataset.view === viewId);
  });
  document.querySelectorAll(".view").forEach((view) => {
    view.classList.toggle("active", view.id === viewId);
  });
  if (viewId === "files") {
    refreshFiles().catch((error) => toast(error.message));
  }
}

async function refreshLocalStatus() {
  state.local = await localRequest("/api/status");
  renderStatus();
}

async function setMode(mode) {
  state.local = await localRequest("/api/mode", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode, serverName: els.serverName.value })
  });
  await refreshLocalStatus();
  toast(mode === "server" ? "This machine is now the server." : "This machine is now a client.");
}

function rememberServer(name = "HomeNAS Server", showToast = true) {
  syncFullAddressFromParts();
  state.remote.address = els.clientAddress.value.trim().replace(/\/$/, "");
  state.remote.token = els.clientToken.value.trim();
  localStorage.setItem("homeNasAddress", state.remote.address);
  localStorage.setItem("homeNasToken", state.remote.token);
  if (state.remote.address && state.remote.token) {
    const existingIndex = state.servers.findIndex((server) => server.address === state.remote.address);
    const serverRecord = {
      name,
      address: state.remote.address,
      token: state.remote.token,
      connectedAt: new Date().toISOString()
    };
    if (existingIndex >= 0) {
      state.servers[existingIndex] = { ...state.servers[existingIndex], ...serverRecord };
    } else {
      state.servers.push(serverRecord);
    }
    saveServers();
    renderConnectedServers();
  }
  if (showToast) toast("Server remembered on this device.");
}

function selectServer(server) {
  state.remote.address = server.address;
  state.remote.token = server.token;
  els.clientAddress.value = server.address;
  syncAddressPartsFromFull();
  els.clientToken.value = server.token;
  localStorage.setItem("homeNasAddress", state.remote.address);
  localStorage.setItem("homeNasToken", state.remote.token);
  renderConnectedServers();
  toast(`Selected ${server.name}.`);
}

function forgetServer(address) {
  state.servers = state.servers.filter((server) => server.address !== address);
  saveServers();
  if (state.remote.address === address) {
    state.remote.address = "";
    state.remote.token = "";
    els.clientAddress.value = "";
    els.clientHost.value = "";
    els.clientPort.value = "";
    els.clientToken.value = "";
    localStorage.removeItem("homeNasAddress");
    localStorage.removeItem("homeNasToken");
  }
  renderConnectedServers();
}

function renderConnectedServers() {
  els.connectedServers.innerHTML = "";
  if (!state.servers.length) {
    els.connectedServers.textContent = "No servers remembered yet.";
    return;
  }
  for (const server of state.servers) {
    const row = document.createElement("div");
    row.className = "server-item";
    row.classList.toggle("selected", server.address === state.remote.address);
    const details = document.createElement("div");
    details.innerHTML = `<strong>${escapeHtml(server.name)}</strong><br><span>${escapeHtml(server.address)}</span>`;
    const select = document.createElement("button");
    select.type = "button";
    select.textContent = server.address === state.remote.address ? "Selected" : "Use";
    select.addEventListener("click", () => selectServer(server));
    const forget = document.createElement("button");
    forget.type = "button";
    forget.textContent = "Forget";
    forget.addEventListener("click", () => forgetServer(server.address));
    row.append(details, select, forget);
    els.connectedServers.append(row);
  }
}

async function testServer() {
  syncFullAddressFromParts();
  if (!els.clientToken.value && els.pairingPassword.value) {
    await pairWithServer();
  } else {
    rememberServer("HomeNAS Server");
  }
  const result = await request("/api/status");
  rememberServer(result.serverName, false);
  toast(`Connected to ${result.serverName}`);
}

async function setPairingPassword() {
  const password = els.newPairingPassword.value.trim();
  const result = await request("/api/password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password })
  });
  els.newPairingPassword.value = "";
  await refreshLocalStatus();
  toast(result.ok ? "Encrypted pairing password saved." : "Password updated.");
}

async function setRemotePairingPassword() {
  syncFullAddressFromParts();
  const password = els.remotePairingPassword.value.trim();
  const result = await request("/api/password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password })
  });
  els.remotePairingPassword.value = "";
  toast(result.ok ? "Remote encrypted pairing password saved." : "Remote password updated.");
}

async function refreshFiles() {
  const { files } = await request("/api/files");
  els.fileList.innerHTML = "";
  if (!files.length) {
    els.fileList.textContent = "No files hosted yet.";
    return;
  }
  for (const file of files) {
    const row = document.createElement("div");
    row.className = "file-item";
    const details = document.createElement("div");
    details.innerHTML = `<strong>${escapeHtml(file.path)}</strong><br><span>${formatBytes(file.size)} · ${new Date(file.modifiedAt).toLocaleString()}</span>`;
    const download = document.createElement("a");
    download.href = `${apiBase()}/api/download?path=${encodeURIComponent(file.path)}`;
    download.textContent = "Download";
    download.addEventListener("click", (event) => {
      event.preventDefault();
      fetch(download.href, { headers: apiHeaders() })
        .then((response) => response.blob())
        .then((blob) => {
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = file.name;
          link.click();
          URL.revokeObjectURL(url);
        });
    });
    row.append(details, document.createElement("span"), download);
    els.fileList.append(row);
  }
}

async function uploadFile() {
  const file = els.filePicker.files[0];
  if (!file) {
    toast("Choose a file first.");
    return;
  }
  const remotePath = els.remotePath.value.trim() || file.name;
  await request(`/api/files?path=${encodeURIComponent(remotePath)}`, {
    method: "POST",
    body: await file.arrayBuffer()
  });
  toast("File uploaded to server.");
  await refreshFiles();
}

async function runCommand(command) {
  els.taskOutput.textContent = `Running ${command}...`;
  const result = await request("/api/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command })
  });
  els.taskOutput.textContent = [
    `exit code: ${result.code}`,
    "",
    result.stdout || "(no stdout)",
    result.stderr ? `\nstderr:\n${result.stderr}` : ""
  ].join("\n");
}

async function requestInstall() {
  const packageName = els.packageName.value.trim();
  if (!packageName) {
    toast("Enter a package name.");
    return;
  }
  const result = await request("/api/install", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ package: packageName })
  });
  els.installOutput.textContent = JSON.stringify(result, null, 2);
}

function formatBytes(bytes) {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, index)).toFixed(index ? 1 : 0)} ${units[index]}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#039;"
  })[char]);
}

document.querySelectorAll(".tabs button").forEach((button) => {
  button.addEventListener("click", async () => {
    activateView(button.dataset.view);
  });
});

els.saveServer.addEventListener("click", () => setMode("server").catch((error) => toast(error.message)));
els.saveClient.addEventListener("click", () => setMode("client").catch((error) => toast(error.message)));
els.pairServer.addEventListener("click", () => pairWithServer().catch((error) => toast(error.message)));
els.testServer.addEventListener("click", () => testServer().catch((error) => toast(error.message)));
els.setPairingPassword.addEventListener("click", () => setPairingPassword().catch((error) => toast(error.message)));
els.setRemotePairingPassword.addEventListener("click", () => setRemotePairingPassword().catch((error) => toast(error.message)));
els.clientAddress.addEventListener("change", syncAddressPartsFromFull);
els.clientHost.addEventListener("input", syncFullAddressFromParts);
els.clientPort.addEventListener("input", syncFullAddressFromParts);
els.copyAddress.addEventListener("click", async () => {
  await navigator.clipboard.writeText(els.serverAddress.textContent);
  toast("Server address copied.");
});
els.uploadFile.addEventListener("click", () => uploadFile().catch((error) => toast(error.message)));
els.requestInstall.addEventListener("click", () => requestInstall().catch((error) => toast(error.message)));

refreshLocalStatus().catch((error) => toast(error.message));
