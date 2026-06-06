const http = require("http");
const os = require("os");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 8787);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "nas-data");
const FILES_DIR = path.join(DATA_DIR, "files");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const LOCAL_KEY_FILE = path.join(DATA_DIR, "local.key");

const DEFAULT_CONFIG = {
  mode: "unset",
  serverName: `${os.hostname()} HomeNAS`,
  token: crypto.randomBytes(18).toString("hex"),
  allowedCommands: ["node --version", "python --version", "git --version"],
  createdAt: new Date().toISOString()
};

let config = { ...DEFAULT_CONFIG };
let pairingPassword = createPairingPassword();
let pairingConsumed = false;
let localEncryptionKey = null;

function createPairingPassword() {
  return crypto.randomBytes(6).toString("base64url").toUpperCase();
}

async function ensureLocalEncryptionKey() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  try {
    localEncryptionKey = await fsp.readFile(LOCAL_KEY_FILE);
  } catch {
    localEncryptionKey = crypto.randomBytes(32);
    await fsp.writeFile(LOCAL_KEY_FILE, localEncryptionKey, { mode: 0o600 });
  }
}

function encryptLocalSecret(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", localEncryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, encrypted].map((part) => part.toString("base64url")).join(".");
}

function decryptLocalSecret(value) {
  const [ivText, tagText, encryptedText] = String(value || "").split(".");
  if (!ivText || !tagText || !encryptedText) return "";
  const decipher = crypto.createDecipheriv("aes-256-gcm", localEncryptionKey, Buffer.from(ivText, "base64url"));
  decipher.setAuthTag(Buffer.from(tagText, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedText, "base64url")),
    decipher.final()
  ]).toString("utf8");
}

async function setPairingPassword(value) {
  pairingPassword = String(value || "").trim();
  config.pairingPasswordEncrypted = encryptLocalSecret(pairingPassword);
  config.pairingPasswordUpdatedAt = new Date().toISOString();
  pairingConsumed = false;
  await saveConfig();
}

async function ensureStorage() {
  await ensureLocalEncryptionKey();
  await fsp.mkdir(FILES_DIR, { recursive: true });
  try {
    const existing = JSON.parse(await fsp.readFile(CONFIG_FILE, "utf8"));
    config = { ...DEFAULT_CONFIG, ...existing };
  } catch {
    await saveConfig();
  }
  if (config.pairingPasswordEncrypted) {
    try {
      pairingPassword = decryptLocalSecret(config.pairingPasswordEncrypted);
    } catch {
      await setPairingPassword(createPairingPassword());
    }
  } else {
    await setPairingPassword(pairingPassword);
  }
}

async function saveConfig() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(CONFIG_FILE, JSON.stringify(config, null, 2));
}

function getLanAddresses() {
  const addresses = [];
  for (const items of Object.values(os.networkInterfaces())) {
    for (const item of items || []) {
      if (item.family === "IPv4" && !item.internal) {
        addresses.push(`http://${item.address}:${PORT}`);
      }
    }
  }
  addresses.push(`http://localhost:${PORT}`);
  return [...new Set(addresses)];
}

function getAddressesForHost(host) {
  if (host === "127.0.0.1") return [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`];
  return getLanAddresses();
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-Home-NAS-Token",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

function isLoopbackRequest(req) {
  const address = req.socket.remoteAddress || "";
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function sanitizeRelativePath(value = "") {
  const normalized = path.normalize(String(value)).replace(/^(\.\.(\/|\\|$))+/, "");
  return normalized.replace(/^[/\\]+/, "");
}

function filePathFor(relativePath) {
  const safe = sanitizeRelativePath(relativePath);
  const target = path.resolve(FILES_DIR, safe);
  if (!target.startsWith(FILES_DIR)) {
    throw new Error("Invalid path");
  }
  return target;
}

function readBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const body = await readBody(req, 1024 * 1024);
  return body.length ? JSON.parse(body.toString("utf8")) : {};
}

function hasServerAccess(req) {
  return config.mode === "server" && req.headers["x-home-nas-token"] === config.token;
}

function requireServerAccess(req, res) {
  if (!hasServerAccess(req)) {
    sendJson(res, 403, { error: "Server mode and saved access token are required." });
    return false;
  }
  return true;
}

async function listFiles(dir = FILES_DIR, prefix = "") {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const absolute = path.join(dir, entry.name);
    const relative = path.join(prefix, entry.name).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      files.push(...await listFiles(absolute, relative));
    } else {
      const stat = await fsp.stat(absolute);
      files.push({ name: entry.name, path: relative, size: stat.size, modifiedAt: stat.mtime.toISOString() });
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function serveStatic(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname;
  const target = path.resolve(PUBLIC_DIR, sanitizeRelativePath(decodeURIComponent(pathname)));
  if (!target.startsWith(PUBLIC_DIR)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }

  try {
    const data = await fsp.readFile(target);
    const ext = path.extname(target);
    const types = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".json": "application/json"
    };
    res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}

async function handleApi(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  const route = requestUrl.pathname;

  if (req.method === "GET" && route === "/api/status") {
    const localRequest = isLoopbackRequest(req);
    const authorized = hasServerAccess(req);
    sendJson(res, 200, {
      mode: config.mode,
      serverName: config.serverName,
      addresses: getLanAddresses(),
      token: localRequest || authorized ? config.token : "",
      pairingRequired: config.mode === "server" && !authorized,
      pairingPassword: localRequest && config.mode === "server" ? pairingPassword : "",
      pairingConsumed,
      platform: process.platform,
      hostname: os.hostname(),
      filesPath: localRequest || authorized ? FILES_DIR : "",
      allowedCommands: localRequest || authorized ? config.allowedCommands : []
    });
    return;
  }

  if (req.method === "POST" && route === "/api/mode") {
    const body = await readJson(req);
    if (!["server", "client", "unset"].includes(body.mode)) {
      sendJson(res, 400, { error: "Mode must be server, client, or unset." });
      return;
    }
    config.mode = body.mode;
    if (body.serverName) config.serverName = String(body.serverName).slice(0, 80);
    if (body.mode === "server") {
      config.token = crypto.randomBytes(18).toString("hex");
      await setPairingPassword(createPairingPassword());
    }
    await saveConfig();
    sendJson(res, 200, {
      ok: true,
      mode: config.mode,
      addresses: getLanAddresses(),
      token: isLoopbackRequest(req) ? config.token : ""
    });
    return;
  }

  if (req.method === "POST" && route === "/api/password") {
    if (config.mode !== "server") {
      sendJson(res, 400, { error: "The target machine must be in server mode before changing the pairing password." });
      return;
    }
    if (!isLoopbackRequest(req) && !hasServerAccess(req)) {
      sendJson(res, 403, { error: "Change the password on the server machine or from an authenticated client." });
      return;
    }
    const body = await readJson(req);
    const password = String(body.password || "").trim();
    if (password.length < 8 || password.length > 64) {
      sendJson(res, 400, { error: "Password must be 8 to 64 characters." });
      return;
    }
    await setPairingPassword(password);
    sendJson(res, 200, { ok: true, pairingPassword, pairingConsumed });
    return;
  }

  if (req.method === "POST" && route === "/api/pair") {
    const body = await readJson(req);
    if (config.mode !== "server") {
      sendJson(res, 400, { error: "This machine is not in server mode." });
      return;
    }
    if (pairingConsumed) {
      sendJson(res, 410, { error: "Pairing password has already been used. Restart or reset server mode to generate a new one." });
      return;
    }
    const submitted = Buffer.from(String(body.password || "").trim());
    const expected = Buffer.from(pairingPassword);
    if (submitted.length !== expected.length || !crypto.timingSafeEqual(submitted, expected)) {
      sendJson(res, 401, { error: "Pairing password is incorrect." });
      return;
    }
    pairingConsumed = true;
    sendJson(res, 200, { ok: true, token: config.token, serverName: config.serverName });
    return;
  }

  if (req.method === "GET" && route === "/api/files") {
    if (!requireServerAccess(req, res)) return;
    sendJson(res, 200, { files: await listFiles() });
    return;
  }

  if (req.method === "POST" && route === "/api/files") {
    if (!requireServerAccess(req, res)) return;
    const filename = sanitizeRelativePath(requestUrl.searchParams.get("path") || `upload-${Date.now()}`);
    const target = filePathFor(filename);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const data = await readBody(req, 200 * 1024 * 1024);
    await fsp.writeFile(target, data);
    sendJson(res, 201, { ok: true, path: filename, size: data.length });
    return;
  }

  if (req.method === "GET" && route === "/api/download") {
    if (!requireServerAccess(req, res)) return;
    const target = filePathFor(requestUrl.searchParams.get("path") || "");
    try {
      const stat = await fsp.stat(target);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, X-Home-NAS-Token",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Content-Length": stat.size,
        "Content-Disposition": `attachment; filename="${path.basename(target).replaceAll('"', "")}"`
      });
      fs.createReadStream(target).pipe(res);
    } catch {
      sendJson(res, 404, { error: "File not found." });
    }
    return;
  }

  if (req.method === "POST" && route === "/api/tasks") {
    if (!requireServerAccess(req, res)) return;
    const body = await readJson(req);
    const command = String(body.command || "").trim();
    if (!config.allowedCommands.includes(command)) {
      sendJson(res, 400, { error: "Command is not in the server allowlist.", allowedCommands: config.allowedCommands });
      return;
    }
    const [cmd, ...args] = command.split(" ");
    const child = spawn(cmd, args, { cwd: FILES_DIR, shell: false });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data.toString(); });
    child.stderr.on("data", (data) => { stderr += data.toString(); });
    child.on("close", (code) => sendJson(res, 200, { code, stdout, stderr }));
    return;
  }

  if (req.method === "POST" && route === "/api/install") {
    if (!requireServerAccess(req, res)) return;
    const body = await readJson(req);
    sendJson(res, 202, {
      ok: true,
      requested: body.package || "",
      message: "Install requests are captured by the server GUI. Native package installation should be enabled per platform with explicit allowlists."
    });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

async function main() {
  await ensureStorage();
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Content-Type, X-Home-NAS-Token",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
        });
        res.end();
        return;
      }
      if (req.url.startsWith("/api/")) {
        await handleApi(req, res);
      } else {
        await serveStatic(req, res);
      }
    } catch (error) {
      sendJson(res, 500, { error: error.message || "Server error" });
    }
  });

  const startListening = (host) => {
    server.listen(PORT, host, () => {
      console.log(`HomeNAS is running on:`);
      for (const address of getAddressesForHost(host)) console.log(`  ${address}`);
    });
  };

  server.on("error", (error) => {
    if (error.code === "EPERM" && server.listenHost !== "127.0.0.1") {
      console.log("LAN bind was blocked; falling back to localhost.");
      server.listenHost = "127.0.0.1";
      startListening("127.0.0.1");
      return;
    }
    throw error;
  });

  server.listenHost = "0.0.0.0";
  startListening("0.0.0.0");
  console.log(`One-time pairing password: ${pairingPassword}`);
}

main();
