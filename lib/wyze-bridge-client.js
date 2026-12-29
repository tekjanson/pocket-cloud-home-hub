"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const LIGHT_CAPABLE_MODELS = new Set(["HL_BC", "HL_CFL2", "LD_CFP"]);
const LIGHT_MODEL_RE = /\b(?:bulb|floodlight)\b/i;

function isLightCapableCamera(cam) {
  if (!cam || typeof cam !== "object") return false;
  const model = String(cam.model || "").trim().toUpperCase();
  if (LIGHT_CAPABLE_MODELS.has(model)) return true;
  return LIGHT_MODEL_RE.test(String(cam.model_name || cam.modelName || ""));
}

function titleCaseWords(raw) {
  return String(raw || "")
    .trim()
    .replace(/[_-]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

function formatLightName(cam) {
  const base = titleCaseWords((cam && (cam.nickname || cam.name)) || "");
  if (!base) return "Wyze Light";
  return /\blight$/i.test(base) ? base : `${base} Light`;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch {}
}

function defaultStatePath() {
  const home = process.env.HOME || os.homedir() || "/tmp";
  return path.join(home, ".cluster", "home-hub-wyze-lights.json");
}

function createWyzeBridgeClient({
  url = "",
  fallbackUrl = "",
  stateFile = undefined,
  fetchFn = null,
  pollIntervalMs = 20000,
  onUpdate = null,
} = {}) {
  const doFetch = fetchFn || global.fetch;
  let urls = normalizeUrls(url, fallbackUrl);
  let activeUrl = urls[0] || "";
  let timer = null;
  let stopped = false;
  let reachable = false;
  let lastFetchAt = null;
  let lastError = null;
  let cameras = [];
  let inFlight = false;

  const resolvedStateFile = stateFile === undefined ? defaultStatePath() : stateFile;
  const persisted = readJsonSafe(resolvedStateFile, {});
  const lightStates = new Map();
  if (persisted && typeof persisted === "object" && persisted.states && typeof persisted.states === "object") {
    for (const [k, v] of Object.entries(persisted.states)) {
      if (v && (v.state === "ON" || v.state === "OFF")) {
        lightStates.set(k, { state: v.state, updatedAt: v.updatedAt || null });
      }
    }
  }

  function normalizeUrls(primary, fb) {
    const out = [];
    for (const u of [primary, fb]) {
      const clean = String(u || "").trim().replace(/\/+$/, "");
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out;
  }

  function persistStates() {
    if (!resolvedStateFile) return;
    const statesObj = {};
    for (const [k, v] of lightStates.entries()) {
      statesObj[k] = v;
    }
    writeJsonAtomic(resolvedStateFile, { states: statesObj, updatedAt: new Date().toISOString() });
  }

  function notify(kind, detail = null) {
    if (typeof onUpdate === "function") onUpdate(kind, detail);
  }

  function buildLights() {
    return cameras.filter(isLightCapableCamera).map((cam) => {
      const camName = String(cam.name || "").trim();
      const saved = lightStates.get(camName);
      const isOnline =
        reachable &&
        cam.stream_ok !== false &&
        String(cam.state || "").toLowerCase() !== "offline";
      return {
        id: camName,
        camera: camName,
        name: formatLightName(cam),
        nickname: String(cam.nickname || camName).trim(),
        model: String(cam.model || ""),
        modelName: String(cam.model_name || cam.model || "Bulb Cam"),
        ip: cam.ip || null,
        mac: cam.mac || null,
        online: Boolean(isOnline),
        state: saved ? saved.state : "OFF",
        lastUpdatedAt: saved ? saved.updatedAt : null,
      };
    });
  }

  async function requestWithFallback(endpoint, opts = {}, timeoutMs = 4000) {
    if (typeof doFetch !== "function") {
      throw new Error("fetch unavailable");
    }
    if (!urls.length) {
      throw new Error("Wyze Bridge URL not configured");
    }
    let lastErr = null;
    const ordered = activeUrl && urls.includes(activeUrl)
      ? [activeUrl, ...urls.filter((u) => u !== activeUrl)]
      : urls.slice();

    for (const base of ordered) {
      try {
        const res = await doFetch(`${base}${endpoint}`, {
          ...opts,
          signal: AbortSignal.timeout(timeoutMs),
        });
        activeUrl = base;
        return { res, base };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error("Wyze Bridge unreachable");
  }

  async function refresh() {
    if (stopped || inFlight || !urls.length) return getSnapshot();
    inFlight = true;
    try {
      const { res } = await requestWithFallback("/api/cameras", { method: "GET" }, 4000);
      if (!res || !res.ok) {
        reachable = false;
        lastError = `HTTP ${res ? res.status : 0}`;
        return getSnapshot();
      }
      const data = await res.json().catch(() => null);
      if (!Array.isArray(data)) {
        reachable = false;
        lastError = "Invalid /api/cameras payload";
        return getSnapshot();
      }
      const prevSig = JSON.stringify(cameras.map((c) => [c.name, c.model, c.nickname, c.state, c.stream_ok]));
      cameras = data;
      reachable = true;
      lastError = null;
      lastFetchAt = new Date().toISOString();
      const nextSig = JSON.stringify(cameras.map((c) => [c.name, c.model, c.nickname, c.state, c.stream_ok]));
      if (prevSig !== nextSig) {
        notify("wyze_bridge_cameras", { count: cameras.length });
      }
    } catch (err) {
      reachable = false;
      lastError = err && err.message ? err.message : String(err);
    } finally {
      inFlight = false;
    }
    return getSnapshot();
  }

  async function setSpotlight(camName, desiredState = "TOGGLE") {
    const cleanName = String(camName || "").trim();
    if (!cleanName) {
      return { ok: false, status: 400, error: "Camera name is required" };
    }
    const prev = lightStates.get(cleanName);
    const curState = prev ? prev.state : "OFF";
    const norm = String(desiredState || "TOGGLE").trim().toUpperCase();
    let nextState;
    if (norm === "ON" || norm === "TRUE" || norm === "1") nextState = "ON";
    else if (norm === "OFF" || norm === "FALSE" || norm === "0") nextState = "OFF";
    else nextState = curState === "ON" ? "OFF" : "ON";

    const value = nextState.toLowerCase();
    try {
      const { res } = await requestWithFallback(
        `/api/cameras/${encodeURIComponent(cleanName)}/property`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ property: "spotlight", value }),
        },
        28000
      );
      const raw = await res.json().catch(() => ({}));
      if (!res || !res.ok) {
        return {
          ok: false,
          status: res ? res.status : 502,
          source: "wyze-bridge",
          target: cleanName,
          camera: cleanName,
          error: (raw && raw.error) || `Wyze Bridge HTTP ${res ? res.status : 0}`,
        };
      }
      const updatedAt = new Date().toISOString();
      const confirmedState = raw && String(raw.value || "").toLowerCase() === "off"
        ? "OFF"
        : raw && String(raw.value || "").toLowerCase() === "on"
          ? "ON"
          : nextState;
      lightStates.set(cleanName, { state: confirmedState, updatedAt });
      persistStates();
      notify("wyze_light_state", { camera: cleanName, state: confirmedState });
      return {
        ok: true,
        source: "wyze-bridge",
        target: cleanName,
        camera: cleanName,
        state: confirmedState,
        value: confirmedState.toLowerCase(),
        raw,
      };
    } catch (err) {
      return {
        ok: false,
        status: 503,
        source: "wyze-bridge",
        target: cleanName,
        camera: cleanName,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  function updateConfig({ url: nextUrl, fallbackUrl: nextFb } = {}) {
    urls = normalizeUrls(nextUrl, nextFb);
    if (!urls.includes(activeUrl)) activeUrl = urls[0] || "";
    if (!stopped && urls.length) {
      refresh().catch(() => {});
    }
  }

  function getSnapshot() {
    return {
      reachable,
      activeUrl: activeUrl || urls[0] || "",
      lastFetchAt,
      lastError,
      cameras: cameras.slice(),
      lights: buildLights(),
    };
  }

  function start() {
    stopped = false;
    if (!urls.length) return;
    refresh().catch(() => {});
    if (timer) clearInterval(timer);
    if (pollIntervalMs > 0) {
      timer = setInterval(() => {
        refresh().catch(() => {});
      }, pollIntervalMs);
      if (typeof timer.unref === "function") timer.unref();
    }
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    refresh,
    updateConfig,
    setSpotlight,
    getSnapshot,
  };
}

module.exports = {
  createWyzeBridgeClient,
  isLightCapableCamera,
  formatLightName,
};
