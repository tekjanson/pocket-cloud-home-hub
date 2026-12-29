"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadShared } = require("./shared-loader");

const { loadSiteConfig, resolveAppDataDir } = loadShared("app-kit");

const HOME = process.env.HOME || os.homedir() || "/tmp";
const CLUSTER_DIR = path.join(HOME, ".cluster");
const DEFAULT_CONFIG_PATH =
  process.env.HOME_HUB_CONFIG_FILE ||
  (process.env.POCKET_CLOUD_DATA_DIR
    ? path.join(resolveAppDataDir("home-hub"), "config.json")
    : path.join(CLUSTER_DIR, "home-hub.json"));

function normalizeBasePath(val) {
  const s = String(val || "/home-hub").trim();
  if (!s || s === "/") return "";
  return "/" + s.replace(/^\/+|\/+$/g, "");
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

function getDefaultWifiPuckIps() {
  const site = loadSiteConfig();
  const hints = site.wifiPuckHints && typeof site.wifiPuckHints === "object" ? Object.keys(site.wifiPuckHints) : [];
  if (hints.length) return hints;
  const rootIp = site.endpoints && site.endpoints.wifiRootIp ? String(site.endpoints.wifiRootIp).trim() : "";
  return rootIp ? [rootIp] : [];
}

function parseWifiPuckIps(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : getDefaultWifiPuckIps();
  const out = [];
  for (const item of arr) {
    const s = String(item || "").trim();
    if (!s || !/^[a-zA-Z0-9._-]+$/.test(s)) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= 32) break;
  }
  return out;
}

function sanitizeWifiPuckMeta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawIp, meta] of Object.entries(raw)) {
    const ip = String(rawIp || "").trim();
    if (!ip || !/^[a-zA-Z0-9._-]+$/.test(ip) || !meta || typeof meta !== "object") continue;
    const entry = {};
    if (typeof meta.name === "string" && meta.name.trim()) entry.name = meta.name.trim().slice(0, 64);
    if (typeof meta.roomId === "string" && meta.roomId.trim()) entry.roomId = meta.roomId.trim().slice(0, 64);
    else if (meta.roomId === "" || meta.roomId === null) entry.roomId = null;
    if (typeof meta.bssidPrefix === "string" && meta.bssidPrefix.trim()) {
      entry.bssidPrefix = meta.bssidPrefix.trim().toLowerCase().slice(0, 17);
    }
    if (meta.chan24 !== undefined && meta.chan24 !== null && meta.chan24 !== "") {
      const c24 = parseInt(meta.chan24, 10);
      if (c24 >= 1 && c24 <= 14) entry.chan24 = c24;
    }
    if (meta.chan5 !== undefined && meta.chan5 !== null && meta.chan5 !== "") {
      const c5 = parseInt(meta.chan5, 10);
      if (c5 >= 36 && c5 <= 177) entry.chan5 = c5;
    }
    if (Object.keys(entry).length) out[ip] = entry;
  }
  return out;
}

function deriveWyzeBridgeUrl(frigateUrl) {
  const s = String(frigateUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    u.port = "5080";
    u.pathname = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function getDefaults() {
  const site = loadSiteConfig();
  const ep = site.endpoints || {};
  const envPucks = (process.env.WIFI_PUCK_IPS || "").trim();
  const defaultPucks = getDefaultWifiPuckIps();
  const frigateUrl = (process.env.FRIGATE_URL || ep.frigateUrl || "http://127.0.0.1:5000").trim().replace(/\/+$/, "");
  const frigateFallbackUrl = (process.env.FRIGATE_FALLBACK_URL || ep.frigateFallbackUrl || "").trim().replace(/\/+$/, "");
  const wyzeBridgeUrl = (
    process.env.WYZE_BRIDGE_URL ||
    ep.wyzeBridgeUrl ||
    deriveWyzeBridgeUrl(frigateUrl)
  ).trim().replace(/\/+$/, "");
  const wyzeBridgeFallbackUrl = (
    process.env.WYZE_BRIDGE_FALLBACK_URL ||
    ep.wyzeBridgeFallbackUrl ||
    deriveWyzeBridgeUrl(frigateFallbackUrl)
  ).trim().replace(/\/+$/, "");
  return {
    port: parseInt(process.env.PORT || "3100", 10) || 3100,
    basePath: normalizeBasePath(process.env.BASE_PATH || "/home-hub"),
    haUrl: (process.env.HA_URL || ep.haUrl || "http://127.0.0.1:8123").trim().replace(/\/+$/, ""),
    haFallbackUrl: (process.env.HA_FALLBACK_URL || ep.haFallbackUrl || "").trim().replace(/\/+$/, ""),
    haToken: (process.env.HA_TOKEN || "").trim(),
    frigateUrl,
    frigateFallbackUrl,
    wyzeBridgeUrl,
    wyzeBridgeFallbackUrl,
    mqttHost: (process.env.MQTT_HOST || ep.mqttPrimaryHost || "127.0.0.1").trim(),
    mqttFallbackHost: (process.env.MQTT_FALLBACK_HOST || ep.mqttFallbackHost || "").trim(),
    mqttPort: parseInt(process.env.MQTT_PORT || String(ep.mqttPort || 1883), 10) || 1883,
    z2mUrl: (process.env.Z2M_URL || ep.z2mUrl || "http://127.0.0.1:8081").trim().replace(/\/+$/, ""),
    noderedUrl: (process.env.NODERED_URL || ep.noderedUrl || "http://127.0.0.1:1880").trim().replace(/\/+$/, ""),
    clusterAgentUrl: (process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080").trim().replace(/\/+$/, ""),
    energyRateKwh: parseFloat(process.env.ENERGY_RATE_KWH || "0.16") || 0.16,
    tempUnit: String(process.env.TEMP_UNIT || "F").toUpperCase() === "C" ? "C" : "F",
    wifiRootIp: (process.env.WIFI_ROOT_IP || ep.wifiRootIp || "").trim(),
    wifiPuckIps: envPucks ? parseWifiPuckIps(envPucks) : defaultPucks,
    wifiPuckMeta: {},
    googleWifiRefreshToken: (process.env.GOOGLE_WIFI_REFRESH_TOKEN || "").trim(),
  };
}

function sanitizePatch(patch = {}) {
  const out = {};
  if (typeof patch.haUrl === "string" && patch.haUrl.trim()) {
    out.haUrl = patch.haUrl.trim().replace(/\/+$/, "");
  }
  if (typeof patch.haFallbackUrl === "string" && patch.haFallbackUrl.trim()) {
    out.haFallbackUrl = patch.haFallbackUrl.trim().replace(/\/+$/, "");
  }
  if (patch.clearHaToken === true) {
    out.haToken = "";
  } else if (typeof patch.haToken === "string" && patch.haToken.trim()) {
    out.haToken = patch.haToken.trim();
  }
  if (typeof patch.frigateUrl === "string" && patch.frigateUrl.trim()) {
    out.frigateUrl = patch.frigateUrl.trim().replace(/\/+$/, "");
  }
  if (typeof patch.frigateFallbackUrl === "string" && patch.frigateFallbackUrl.trim()) {
    out.frigateFallbackUrl = patch.frigateFallbackUrl.trim().replace(/\/+$/, "");
  }
  if (typeof patch.wyzeBridgeUrl === "string" && patch.wyzeBridgeUrl.trim()) {
    out.wyzeBridgeUrl = patch.wyzeBridgeUrl.trim().replace(/\/+$/, "");
  }
  if (typeof patch.wyzeBridgeFallbackUrl === "string" && patch.wyzeBridgeFallbackUrl.trim()) {
    out.wyzeBridgeFallbackUrl = patch.wyzeBridgeFallbackUrl.trim().replace(/\/+$/, "");
  }
  if (typeof patch.mqttHost === "string" && patch.mqttHost.trim()) {
    out.mqttHost = patch.mqttHost.trim();
  }
  if (typeof patch.mqttFallbackHost === "string" && patch.mqttFallbackHost.trim()) {
    out.mqttFallbackHost = patch.mqttFallbackHost.trim();
  }
  if (patch.mqttPort !== undefined) {
    const p = parseInt(patch.mqttPort, 10);
    if (p > 0 && p < 65536) out.mqttPort = p;
  }
  if (typeof patch.z2mUrl === "string" && patch.z2mUrl.trim()) {
    out.z2mUrl = patch.z2mUrl.trim().replace(/\/+$/, "");
  }
  if (typeof patch.noderedUrl === "string" && patch.noderedUrl.trim()) {
    out.noderedUrl = patch.noderedUrl.trim().replace(/\/+$/, "");
  }
  if (patch.energyRateKwh !== undefined) {
    const r = parseFloat(patch.energyRateKwh);
    if (Number.isFinite(r) && r >= 0 && r < 10) out.energyRateKwh = r;
  }
  if (patch.tempUnit === "C" || patch.tempUnit === "F") {
    out.tempUnit = patch.tempUnit;
  }
  if (typeof patch.wifiRootIp === "string" && patch.wifiRootIp.trim()) {
    const root = patch.wifiRootIp.trim();
    if (/^[a-zA-Z0-9._-]+$/.test(root)) out.wifiRootIp = root;
  }
  if (Array.isArray(patch.wifiPuckIps) || typeof patch.wifiPuckIps === "string") {
    const list = parseWifiPuckIps(patch.wifiPuckIps);
    if (list.length) out.wifiPuckIps = list;
  }
  if (patch.wifiPuckMeta && typeof patch.wifiPuckMeta === "object" && !Array.isArray(patch.wifiPuckMeta)) {
    out.wifiPuckMeta = sanitizeWifiPuckMeta(patch.wifiPuckMeta);
  }
  if (patch.clearGoogleWifiToken === true) {
    out.googleWifiRefreshToken = "";
  } else if (typeof patch.googleWifiRefreshToken === "string" && patch.googleWifiRefreshToken.trim()) {
    out.googleWifiRefreshToken = patch.googleWifiRefreshToken.trim();
  }
  return out;
}

function mergePuckMeta(baseMeta = {}, patchMeta = {}) {
  const merged = { ...(baseMeta || {}) };
  for (const [ip, m] of Object.entries(patchMeta || {})) {
    merged[ip] = { ...(merged[ip] || {}), ...m };
  }
  return merged;
}

function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
  const def = getDefaults();
  const saved = readJsonSafe(configPath, {});
  const merged = { ...def };
  if (saved && typeof saved === "object") {
    const clean = sanitizePatch(saved);
    Object.assign(merged, clean);
    merged.wifiPuckMeta = mergePuckMeta(def.wifiPuckMeta, clean.wifiPuckMeta);
    if (saved.clearHaToken !== true && !clean.haToken && def.haToken) {
      merged.haToken = def.haToken;
    }
    if (saved.clearGoogleWifiToken !== true && !clean.googleWifiRefreshToken && def.googleWifiRefreshToken) {
      merged.googleWifiRefreshToken = def.googleWifiRefreshToken;
    }
  }
  return merged;
}

function saveConfig(patch, configPath = DEFAULT_CONFIG_PATH) {
  const existing = readJsonSafe(configPath, {});
  const clean = sanitizePatch(patch);
  const existingObj = existing && typeof existing === "object" ? existing : {};
  const defaults = getDefaults();
  const prevHaUrl = String(existingObj.haUrl || defaults.haUrl || "").trim().replace(/\/+$/, "");
  const prevHaFallbackUrl = String(existingObj.haFallbackUrl || defaults.haFallbackUrl || "").trim().replace(/\/+$/, "");
  const haUrlChanged = Boolean(clean.haUrl && prevHaUrl && clean.haUrl !== prevHaUrl);
  const haFallbackChanged = Boolean(clean.haFallbackUrl && prevHaFallbackUrl && clean.haFallbackUrl !== prevHaFallbackUrl);
  const nextSaved = {
    ...existingObj,
    ...clean,
    updatedAt: new Date().toISOString(),
  };
  if (clean.wifiPuckMeta) {
    nextSaved.wifiPuckMeta = mergePuckMeta(sanitizeWifiPuckMeta(existingObj.wifiPuckMeta), clean.wifiPuckMeta);
  }
  if (clean.haToken) {
    delete nextSaved.clearHaToken;
  } else if ((patch && patch.clearHaToken === true) || haUrlChanged || haFallbackChanged) {
    // Clear stored HA bearer credential whenever haUrl/haFallbackUrl changes without supplying a new token
    nextSaved.haToken = "";
    nextSaved.clearHaToken = true;
  }
  if (clean.googleWifiRefreshToken) {
    delete nextSaved.clearGoogleWifiToken;
  } else if (patch && patch.clearGoogleWifiToken === true) {
    nextSaved.googleWifiRefreshToken = "";
    nextSaved.clearGoogleWifiToken = true;
  }
  writeJsonAtomic(configPath, nextSaved);
  return loadConfig(configPath);
}

function getPublicConfig(cfg) {
  const token = String(cfg.haToken || "");
  const gTok = String(cfg.googleWifiRefreshToken || "");
  return {
    basePath: cfg.basePath,
    haUrl: cfg.haUrl,
    haFallbackUrl: cfg.haFallbackUrl,
    hasHaToken: Boolean(token),
    haTokenHint: token.length >= 12 ? `...${token.slice(-4)}` : "",
    frigateUrl: cfg.frigateUrl,
    frigateFallbackUrl: cfg.frigateFallbackUrl,
    wyzeBridgeUrl: cfg.wyzeBridgeUrl,
    wyzeBridgeFallbackUrl: cfg.wyzeBridgeFallbackUrl,
    mqttHost: cfg.mqttHost,
    mqttFallbackHost: cfg.mqttFallbackHost,
    mqttPort: cfg.mqttPort,
    z2mUrl: cfg.z2mUrl,
    noderedUrl: cfg.noderedUrl,
    clusterAgentUrl: cfg.clusterAgentUrl,
    energyRateKwh: cfg.energyRateKwh,
    tempUnit: cfg.tempUnit,
    wifiRootIp: cfg.wifiRootIp || "",
    wifiPuckIps: Array.isArray(cfg.wifiPuckIps) ? cfg.wifiPuckIps : getDefaultWifiPuckIps(),
    wifiPuckMeta: cfg.wifiPuckMeta && typeof cfg.wifiPuckMeta === "object" ? cfg.wifiPuckMeta : {},
    hasGoogleWifiToken: Boolean(gTok),
    googleWifiTokenHint: gTok.length >= 12 ? `...${gTok.slice(-4)}` : "",
  };
}

function readPeersList(clusterDir = CLUSTER_DIR) {
  const raw = readJsonSafe(path.join(clusterDir, "peers.json"), []);
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.nodes)) return raw.nodes;
  return [];
}

async function replicateConfigToPeers(patch, cfg, opts = {}) {
  const clusterToken = (opts.clusterToken !== undefined ? opts.clusterToken : process.env.CLUSTER_TOKEN || "").trim();
  const selfNodeId = (opts.nodeId || process.env.NODE_ID || "").trim();
  const clusterDir = opts.clusterDir || CLUSTER_DIR;
  const peers = readPeersList(clusterDir);
  if (!clusterToken || !peers.length) return { replicated: 0, skipped: true };

  const cleanPatch = sanitizePatch(patch);
  if (patch && patch.clearHaToken === true) cleanPatch.clearHaToken = true;
  const basePath = cfg.basePath || "";
  const port = cfg.port || 3100;

  const targets = peers.filter((p) => {
    const id = String(p.nodeId || p.id || "").trim();
    if (!id || id === selfNodeId) return false;
    if (p.platform && p.platform !== "android") return false;
    const roles = Array.isArray(p.roles) ? p.roles : [];
    if (roles.length && !roles.includes("web")) return false;
    return Boolean(p.lanIp || p.tailscaleIp);
  });

  const results = await Promise.allSettled(
    targets.map(async (peer) => {
      const host = peer.lanIp && peer.lanIp !== "unknown" ? peer.lanIp : peer.tailscaleIp;
      const res = await fetch(`http://${host}:${port}${basePath}/api/config/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Cluster-Token": clusterToken,
        },
        body: JSON.stringify(cleanPatch),
        signal: AbortSignal.timeout(3000),
      });
      return { nodeId: peer.nodeId || peer.id, ok: res.ok };
    })
  );

  return {
    replicated: results.filter((r) => r.status === "fulfilled" && r.value.ok).length,
    totalTargets: targets.length,
  };
}

module.exports = {
  CLUSTER_DIR,
  DEFAULT_CONFIG_PATH,
  normalizeBasePath,
  sanitizePatch,
  loadConfig,
  saveConfig,
  getPublicConfig,
  replicateConfigToPeers,
};
