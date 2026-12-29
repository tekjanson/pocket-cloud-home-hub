"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { loadShared } = require("./lib/shared-loader");
const appKit = loadShared("app-kit");
const eventBus = loadShared("event-bus");
const commandBus = loadShared("command-bus");
const acceptsGzip = appKit.acceptsGzip;

const {
  loadConfig,
  saveConfig,
  getPublicConfig,
  replicateConfigToPeers,
  normalizeBasePath,
} = require("./lib/config");
const { createMqttClient } = require("./lib/mqtt-client");
const { createHaClient } = require("./lib/ha-client");
const { createFrigateClient } = require("./lib/frigate-client");
const { createWyzeBridgeClient } = require("./lib/wyze-bridge-client");
const { createCameraPtzClient } = require("./lib/camera-ptz");
const { createClusterClient } = require("./lib/cluster-client");
const { createGoogleWifiClient } = require("./lib/google-wifi-client");
const {
  FLOORS,
  ROOMS,
  DOOR_LOCK_NAMES,
  isCriticalDevice,
  resolveRoomIdForName,
  buildUnifiedOverview,
} = require("./lib/house-model");
const { buildLightsPayload, pctToBrightness } = require("./lib/lights-model");
const floorplanStore = require("./lib/floorplan-store");
const rfMapperMod = require("./lib/rf-mapper");
const bimEngineMod = require("./lib/bim-engine");
const meshPoker = require("./lib/mesh-poker");
const { createTourManager } = require("./lib/tour-manager");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.2.0";
  } catch {
    return "1.2.0";
  }
})();
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CHUNK_BODY_BYTES = 8 * 1024 * 1024;

function sendJson(res, statusCode, payload) {
  return appKit.sendJson(res, statusCode, payload, { req: res._hhReq });
}

function readRawBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const sfs = String((req && req.headers && req.headers["sec-fetch-site"]) || "").trim().toLowerCase();
  if (sfs === "cross-site") {
    throw Object.assign(new Error("Blocked cross-site JSON request"), { statusCode: 403 });
  }
  const raw = await readRawBody(req, maxBytes);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function timingSafeMatch(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const stripBasePath = appKit.stripBasePath;

const STALE_Z2M_DEVICE_MS = 7 * 86400 * 1000;

const ROOM_Z2M_GROUPS = {
  bedroom: ["bedroom lights"],
  kitchen: ["kitchen"],
  office: ["office"],
  stairs: ["stairs"],
  dining_room: ["dining room overhead lights"],
  sitting_room: ["sitting room over head lights"],
};

const NAMED_RGB_COLORS = {
  red: [255, 0, 0],
  green: [0, 255, 0],
  blue: [0, 0, 255],
  white: [255, 255, 255],
  "warm white": [255, 223, 180],
  "cool white": [225, 240, 255],
  yellow: [255, 255, 0],
  gold: [255, 215, 0],
  amber: [255, 191, 0],
  orange: [255, 128, 0],
  purple: [160, 32, 240],
  violet: [148, 0, 211],
  pink: [255, 105, 180],
  magenta: [255, 0, 255],
  cyan: [0, 255, 255],
  teal: [0, 128, 128],
  lime: [50, 205, 50],
  indigo: [75, 0, 130],
  coral: [255, 127, 80],
  aqua: [0, 255, 255],
};

function parseColorInput({ color, rgbColor, colorName } = {}) {
  const candidate = Array.isArray(rgbColor) ? rgbColor : color !== undefined ? color : colorName;
  if (candidate === undefined || candidate === null || candidate === "") return null;
  if (Array.isArray(candidate) && candidate.length >= 3) {
    const rgb = candidate.slice(0, 3).map((n) => Math.max(0, Math.min(255, Math.round(Number(n)))));
    return rgb.every((n) => Number.isFinite(n)) ? rgb : null;
  }
  if (typeof candidate === "object" && candidate !== null) {
    if (Number.isFinite(Number(candidate.r)) && Number.isFinite(Number(candidate.g)) && Number.isFinite(Number(candidate.b))) {
      return [
        Math.max(0, Math.min(255, Math.round(Number(candidate.r)))),
        Math.max(0, Math.min(255, Math.round(Number(candidate.g)))),
        Math.max(0, Math.min(255, Math.round(Number(candidate.b)))),
      ];
    }
  }
  const s = String(candidate).trim().toLowerCase();
  if (!s) return null;
  if (NAMED_RGB_COLORS[s]) return [...NAMED_RGB_COLORS[s]];
  const hex = s.match(/^#?([0-9a-f]{6})$/i);
  if (hex) {
    const v = hex[1];
    return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
  }
  const parts = s.match(/^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})$/);
  if (parts) {
    return [1, 2, 3].map((idx) => Math.max(0, Math.min(255, parseInt(parts[idx], 10))));
  }
  return null;
}

function findWyzeLightMatch(wyzeSnap, rawTarget, requestedSource = "") {
  const looksLikeHaEntityId = /^[a-z0-9_]+\.[a-z0-9_]+$/i.test(String(rawTarget || "").replace(/^ha:/i, ""));
  if (
    requestedSource === "ha" ||
    requestedSource === "z2m" ||
    requestedSource === "ble-bridge" ||
    requestedSource === "tuya-bridge" ||
    String(rawTarget || "").startsWith("ha:") ||
    looksLikeHaEntityId
  ) {
    return null;
  }
  const wyzeList = wyzeSnap && Array.isArray(wyzeSnap.lights) ? wyzeSnap.lights : [];
  if (!wyzeList.length) return null;
  const clean = String(rawTarget || "")
    .replace(/^wyze-bridge:/i, "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  if (!clean) return null;
  const stripLight = (s) => s.replace(/\s+(?:light|bulb|spotlight|floodlight)$/i, "").trim();
  const cleanBase = stripLight(clean);
  return (
    wyzeList.find((w) => {
      if (!w) return false;
      const idNorm = String(w.id || "").toLowerCase().replace(/[_-]+/g, " ").trim();
      const nameNorm = String(w.name || "").toLowerCase().replace(/[_-]+/g, " ").trim();
      const nickNorm = String(w.nickname || "").toLowerCase().replace(/[_-]+/g, " ").trim();
      if (idNorm === clean || nameNorm === clean || nickNorm === clean) return true;
      if (cleanBase && (idNorm === cleanBase || nickNorm === cleanBase || stripLight(nameNorm) === cleanBase)) return true;
      if (clean === "front door light" || clean === "front door bulb" || clean === "foyer front door bulb") {
        return idNorm.includes("front door");
      }
      if (clean === "back door light" || clean === "back foyer light" || clean === "back foyer bulb" || clean === "back door bulb") {
        return idNorm.includes("back foyer");
      }
      return false;
    }) || null
  );
}

function findTuyaLightMatch(mqSnap, rawTarget, requestedSource = "") {
  const looksLikeHaEntityId = /^[a-z0-9_]+\.[a-z0-9_]+$/i.test(String(rawTarget || "").replace(/^ha:/i, ""));
  if (
    requestedSource === "ha" ||
    requestedSource === "z2m" ||
    requestedSource === "ble-bridge" ||
    String(rawTarget || "").startsWith("ha:") ||
    looksLikeHaEntityId
  ) {
    return null;
  }
  const tuyaList = mqSnap && Array.isArray(mqSnap.tuyaLights) ? mqSnap.tuyaLights : [];
  const clean = String(rawTarget || "").replace(/^tuya-bridge:/i, "").trim().toLowerCase();
  if (!clean) return null;
  const isAliasMatch = (t) => {
    const idLow = String(t.id || "").trim().toLowerCase();
    const nameLow = String(t.name || "").trim().toLowerCase();
    if (idLow === clean || nameLow === clean) return true;
    if (idLow === "star-projector" || nameLow.includes("universe")) {
      return clean === "the universe" || clean === "universe" || clean === "star projector" || clean === "sk20";
    }
    return false;
  };
  return tuyaList.find((t) => t && isAliasMatch(t)) || null;
}

function buildTuyaLightPayload(body = {}) {
  const normState = body.state ? String(body.state).toUpperCase() : "";
  const rgb = parseColorInput(body);
  const reqEffect = typeof body.effect === "string" && body.effect.trim() ? body.effect.trim() : null;
  const hasLaser = typeof body.laser === "boolean";
  const hasNebula = typeof body.nebula === "boolean";
  const hasRot = typeof body.rotationSpeed === "number" && Number.isFinite(body.rotationSpeed);
  const hasLaserBri = typeof body.laserBrightness === "number" && Number.isFinite(body.laserBrightness);
  const hasBri = typeof body.brightness === "number" || typeof body.brightnessPct === "number";

  const payload = { source: body.source || "home-hub" };
  if (normState) payload.state = normState;
  else if (rgb || reqEffect || hasBri || hasLaser || hasNebula || hasRot || hasLaserBri) {
    payload.state = "ON";
  }
  if (payload.state !== "OFF") {
    if (typeof body.brightnessPct === "number" && Number.isFinite(body.brightnessPct)) {
      payload.brightnessPct = Math.max(1, Math.min(100, Math.round(body.brightnessPct)));
    } else if (typeof body.brightness === "number" && Number.isFinite(body.brightness)) {
      payload.brightness = Math.max(1, Math.min(255, Math.round(body.brightness)));
    }
    if (rgb) payload.color = { r: rgb[0], g: rgb[1], b: rgb[2] };
    if (reqEffect) payload.effect = reqEffect;
    if (hasLaser) payload.laser = body.laser;
    if (hasNebula) payload.nebula = body.nebula;
    if (hasRot) payload.rotationSpeed = Math.max(0, Math.min(100, Math.round(body.rotationSpeed)));
    if (hasLaserBri) payload.laserBrightness = Math.max(0, Math.min(100, Math.round(body.laserBrightness)));
  }
  return payload;
}

const HA_CONTROL_PRIORITY = [
  "light",
  "switch",
  "climate",
  "water_heater",
  "lock",
  "fan",
  "cover",
  "vacuum",
  "humidifier",
  "media_player",
  "remote",
  "scene",
  "script",
  "button",
  "input_boolean",
  "input_button",
  "select",
  "input_select",
  "number",
  "input_number",
];

function resolveHaEntityTarget(rawTarget, haSnapshot) {
  const entities = (haSnapshot && Array.isArray(haSnapshot.entities) ? haSnapshot.entities : []) || [];
  const raw = String(rawTarget || "").trim().replace(/^ha:/i, "");
  if (!raw) return { match: null, matches: [] };
  const low = raw.toLowerCase();

  const exactId = entities.find((e) => String(e.entityId || "").toLowerCase() === low);
  if (exactId) return { match: exactId, matches: [exactId] };

  const exactName = entities.filter((e) => {
    const fn = String(e.friendlyName || "").trim().toLowerCase();
    const dn = String(e.deviceName || "").trim().toLowerCase();
    const mfrFn = e.manufacturer ? `${e.manufacturer} ${e.friendlyName}`.trim().toLowerCase() : "";
    return fn === low || dn === low || (mfrFn && mfrFn === low);
  });
  if (exactName.length === 1) return { match: exactName[0], matches: exactName };

  const pool = exactName.length > 1
    ? exactName
    : entities.filter((e) => {
        const hay = `${e.entityId || ""} ${e.friendlyName || ""} ${e.deviceName || ""} ${e.manufacturer || ""} ${e.model || ""}`.toLowerCase();
        return hay.includes(low);
      });
  if (!pool.length) return { match: null, matches: [] };

  const controllable = pool.filter((e) => HA_CONTROL_PRIORITY.includes(e.domain));
  const ranked = (controllable.length ? controllable : pool).slice().sort((a, b) => {
    const ia = HA_CONTROL_PRIORITY.indexOf(a.domain);
    const ib = HA_CONTROL_PRIORITY.indexOf(b.domain);
    const ra = ia >= 0 ? ia : 99;
    const rb = ib >= 0 ? ib : 99;
    if (ra !== rb) return ra - rb;
    return String(a.entityId).localeCompare(String(b.entityId));
  });

  if (ranked.length === 1) return { match: ranked[0], matches: ranked };
  return { match: null, matches: ranked.slice(0, 12) };
}

function buildHaServiceInvocation(entity, body = {}) {
  const dom = body.domain ? String(body.domain).trim() : entity.domain;
  if (body.domain && body.service) {
    return {
      domain: dom,
      service: String(body.service).trim(),
      data: { entity_id: entity.entityId, ...(body.serviceData && typeof body.serviceData === "object" ? body.serviceData : {}) },
    };
  }

  const rawState = body.state !== undefined && body.state !== null ? String(body.state).trim() : "";
  const upState = rawState.toUpperCase();
  const rgb = parseColorInput(body);
  const briRaw =
    typeof body.brightness === "number" && Number.isFinite(body.brightness)
      ? Math.max(1, Math.min(254, Math.round(body.brightness)))
      : typeof body.brightnessPct === "number" && Number.isFinite(body.brightnessPct)
        ? pctToBrightness(body.brightnessPct)
        : undefined;
  const ctRaw =
    typeof body.colorTemp === "number" && Number.isFinite(body.colorTemp)
      ? Math.round(body.colorTemp)
      : undefined;

  if (dom === "light") {
    const svc = upState === "OFF" ? "turn_off" : upState === "TOGGLE" ? "toggle" : "turn_on";
    const data = { entity_id: entity.entityId };
    if (svc === "turn_on") {
      if (briRaw !== undefined) data.brightness = briRaw;
      if (ctRaw !== undefined) data.color_temp = ctRaw;
      if (rgb) data.rgb_color = rgb;
    }
    return { domain: "light", service: svc, data };
  }

  if (["switch", "fan", "humidifier", "input_boolean"].includes(dom)) {
    const svc = upState === "OFF" ? "turn_off" : upState === "TOGGLE" ? "toggle" : "turn_on";
    const data = { entity_id: entity.entityId };
    if (dom === "fan" && svc === "turn_on" && typeof body.percentage === "number") {
      data.percentage = Math.max(0, Math.min(100, Math.round(body.percentage)));
    }
    return { domain: dom, service: svc, data };
  }

  if (dom === "lock") {
    return { domain: "lock", service: upState === "UNLOCK" ? "unlock" : "lock", data: { entity_id: entity.entityId } };
  }

  if (dom === "cover") {
    const svc = upState === "CLOSE" || upState === "OFF" ? "close_cover" : upState === "STOP" ? "stop_cover" : "open_cover";
    return { domain: "cover", service: svc, data: { entity_id: entity.entityId } };
  }

  if (dom === "vacuum") {
    const svc =
      upState === "PAUSE"
        ? "pause"
        : upState === "STOP"
          ? "stop"
          : upState === "OFF" || upState === "RETURN" || upState === "DOCK"
            ? "return_to_base"
            : "start";
    return { domain: "vacuum", service: svc, data: { entity_id: entity.entityId } };
  }

  if (dom === "climate") {
    if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
      const data = { entity_id: entity.entityId, temperature: body.temperature };
      if (body.hvacMode) data.hvac_mode = String(body.hvacMode).toLowerCase();
      return { domain: "climate", service: "set_temperature", data };
    }
    if (body.hvacMode || (rawState && !["ON", "OFF", "TOGGLE"].includes(upState))) {
      return {
        domain: "climate",
        service: "set_hvac_mode",
        data: { entity_id: entity.entityId, hvac_mode: String(body.hvacMode || rawState).toLowerCase() },
      };
    }
    return { domain: "climate", service: upState === "OFF" ? "turn_off" : "turn_on", data: { entity_id: entity.entityId } };
  }

  if (dom === "water_heater") {
    if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
      const data = { entity_id: entity.entityId, temperature: body.temperature };
      if (body.operationMode) data.operation_mode = String(body.operationMode);
      return { domain: "water_heater", service: "set_temperature", data };
    }
    if (body.operationMode || (rawState && !["ON", "OFF", "TOGGLE"].includes(upState))) {
      return {
        domain: "water_heater",
        service: "set_operation_mode",
        data: { entity_id: entity.entityId, operation_mode: String(body.operationMode || rawState) },
      };
    }
    return { domain: "water_heater", service: upState === "OFF" ? "turn_off" : "turn_on", data: { entity_id: entity.entityId } };
  }

  if (dom === "media_player") {
    if (typeof body.volumeLevel === "number" && Number.isFinite(body.volumeLevel)) {
      return {
        domain: "media_player",
        service: "volume_set",
        data: { entity_id: entity.entityId, volume_level: Math.max(0, Math.min(1, body.volumeLevel)) },
      };
    }
    const svc =
      upState === "OFF"
        ? "turn_off"
        : upState === "ON"
          ? "turn_on"
          : upState === "PLAY"
            ? "media_play"
            : upState === "PAUSE"
              ? "media_pause"
              : upState === "STOP"
                ? "media_stop"
                : "media_play_pause";
    return { domain: "media_player", service: svc, data: { entity_id: entity.entityId } };
  }

  if (dom === "scene" || dom === "script") {
    return { domain: dom, service: "turn_on", data: { entity_id: entity.entityId } };
  }
  if (dom === "button" || dom === "input_button") {
    return { domain: dom, service: "press", data: { entity_id: entity.entityId } };
  }
  if (dom === "select" || dom === "input_select") {
    return { domain: dom, service: "select_option", data: { entity_id: entity.entityId, option: body.option || rawState } };
  }
  if (dom === "number" || dom === "input_number") {
    return { domain: dom, service: "set_value", data: { entity_id: entity.entityId, value: Number(body.value ?? rawState) } };
  }

  return {
    domain: dom,
    service: upState === "OFF" ? "turn_off" : "turn_on",
    data: { entity_id: entity.entityId },
  };
}

function resolveZ2mTargetName(rawTarget, mqttSnapshot) {
  const raw = String(rawTarget ?? "");
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const names = [];
  for (const d of (mqttSnapshot && mqttSnapshot.devices) || []) {
    if (d && d.friendlyName) names.push(String(d.friendlyName));
  }
  for (const g of (mqttSnapshot && mqttSnapshot.groups) || []) {
    if (g && g.friendlyName) names.push(String(g.friendlyName));
  }

  const rawLower = raw.toLowerCase();
  const trimLower = trimmed.toLowerCase();
  return (
    names.find((n) => n === raw) ||
    names.find((n) => n.toLowerCase() === rawLower) ||
    names.find((n) => n.trim() === trimmed) ||
    names.find((n) => n.trim().toLowerCase() === trimLower) ||
    trimmed
  );
}

function createHomeHubApp(opts = {}) {
  let config = loadConfig(opts.configPath);
  const basePath = opts.basePath !== undefined ? normalizeBasePath(opts.basePath) : config.basePath;
  const nodeId = opts.nodeId || process.env.NODE_ID || "home-hub";
  const fpOpts = opts.floorplanPath ? { floorplanPath: opts.floorplanPath } : {};
  const rfOpts = opts.rfMapPath ? { rfMapPath: opts.rfMapPath } : {};
  const bimOpts = {
    ...(opts.bimPath ? { bimPath: opts.bimPath } : {}),
    ...(opts.keyframesDir ? { keyframesDir: opts.keyframesDir } : {}),
    ...(opts.mapsDir ? { mapsDir: opts.mapsDir } : {}),
    seedFloorplan: floorplanStore.loadFloorplan(fpOpts),
  };

  const sseClients = new Set();
  const lightsSseClients = new Set();
  let broadcastTimer = null;
  let lightsBroadcastTimer = null;
  let lastOverviewBroadcastMs = 0;
  let lastLightsDigest = "";
  let cachedOverview = null;
  let cachedOverviewAtMs = 0;
  let cachedOverviewRawBuf = null;
  let cachedOverviewGzBuf = null;
  let overviewDirty = true;

  function invalidateOverviewCache() {
    overviewDirty = true;
    cachedOverviewRawBuf = null;
    cachedOverviewGzBuf = null;
  }

  const MAX_SSE_BACKPRESSURE_BYTES = 512 * 1024;

  function writeSseClient(clientSet, res, msg) {
    if (
      !res ||
      res.destroyed ||
      res.writableEnded ||
      (typeof res.writableLength === "number" && res.writableLength > MAX_SSE_BACKPRESSURE_BYTES)
    ) {
      clientSet.delete(res);
      try {
        if (res && !res.destroyed) res.destroy();
      } catch {}
      return false;
    }
    try {
      res.write(msg);
      return true;
    } catch {
      clientSet.delete(res);
      try {
        if (!res.destroyed) res.destroy();
      } catch {}
      return false;
    }
  }

  function attachSseClient(clientSet, req, res, initialMessages = []) {
    if (res.socket && typeof res.socket.setTimeout === "function") {
      res.socket.setTimeout(0);
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    clientSet.add(res);
    let cleaned = false;
    let heartbeat = null;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      clientSet.delete(res);
      req.removeListener("close", cleanup);
      res.removeListener("close", cleanup);
      res.removeListener("error", cleanup);
    };
    req.once("close", cleanup);
    res.once("close", cleanup);
    res.once("error", cleanup);

    for (const msg of initialMessages) {
      if (!writeSseClient(clientSet, res, msg)) {
        cleanup();
        return;
      }
    }
    // 15s keepalive stays safely below Pocket Cloud apps-proxy 30s upstream timeout
    heartbeat = setInterval(() => {
      if (!writeSseClient(clientSet, res, ": ping\n\n")) {
        cleanup();
      }
    }, 15000);
    if (typeof heartbeat.unref === "function") heartbeat.unref();
  }

  function broadcastSse(event, dataObj) {
    if (!sseClients.size) return;
    const msg = `event: ${event}\ndata: ${JSON.stringify(dataObj)}\n\n`;
    for (const res of Array.from(sseClients)) {
      writeSseClient(sseClients, res, msg);
    }
  }

  function buildCurrentLights() {
    return buildLightsPayload(buildCurrentOverview(), mqttClient.getSnapshot());
  }

  function broadcastLightsSse(payload) {
    if (!lightsSseClients.size) return;
    const msg = `event: lights\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(lightsSseClients)) {
      writeSseClient(lightsSseClients, res, msg);
    }
  }

  function scheduleLightsBroadcast() {
    if (!lightsSseClients.size || lightsBroadcastTimer) return;
    lightsBroadcastTimer = setTimeout(() => {
      lightsBroadcastTimer = null;
      if (!lightsSseClients.size) return;
      const payload = buildCurrentLights();
      const digest = JSON.stringify({
        connected: payload.connected,
        lightsOn: payload.lightsOn,
        lightsTotal: payload.lightsTotal,
        floors: payload.floors,
      });
      if (digest === lastLightsDigest) return;
      lastLightsDigest = digest;
      broadcastLightsSse(payload);
    }, 200);
  }

  function scheduleOverviewBroadcast() {
    invalidateOverviewCache();
    scheduleLightsBroadcast();
    if (!sseClients.size || broadcastTimer) return;
    const elapsed = Date.now() - lastOverviewBroadcastMs;
    const delayMs = elapsed >= 1000 ? 150 : 1000 - elapsed;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      if (!sseClients.size) return;
      lastOverviewBroadcastMs = Date.now();
      broadcastSse("snapshot", buildCurrentOverview());
    }, delayMs);
  }

  const mqttClient = opts.mqttClient || createMqttClient({
    primaryHost: config.mqttHost,
    fallbackHost: config.mqttFallbackHost,
    port: config.mqttPort,
    nodeId,
    onUpdate: () => {
      scheduleOverviewBroadcast();
    },
  });

  const tourManager = opts.tourManager || createTourManager({
    toursDir: opts.toursDir,
    clusterAgentUrl: config.clusterAgentUrl,
    localTourStorageDir: opts.localTourStorageDir || null,
    onUpdate: () => {
      broadcastSse("tours", { sessions: tourManager.listSessions() });
    },
  });

  const rfMapper = opts.rfMapper || rfMapperMod.createRfMapper(rfOpts);
  const bimEngine = opts.bimEngine || bimEngineMod.createBimEngine(bimOpts);
  let lastMeshPulseBroadcastMs = 0;

  mqttClient.on("update", (ev) => {
    if (ev && ev.kind === "z2m_device_state" && ev.detail && ev.detail.name) {
      tourManager.recordMqttEvent({
        device: ev.detail.name,
        state: ev.detail.state,
        topic: `zigbee2mqtt/${ev.detail.name}`,
        source: "z2m",
      });
      const tRes = bimEngine.recordLiveZigbeeTelemetry(ev.detail.name, ev.detail.state);
      const nowMs = Date.now();
      if ((tRes.event || tRes.pulse) && (tRes.event || nowMs - lastMeshPulseBroadcastMs >= 250)) {
        lastMeshPulseBroadcastMs = nowMs;
        broadcastSse("bim_mesh_pulse", {
          live: bimEngine.getLiveMeshSnapshot(),
          event: tRes.event,
          pulse: tRes.pulse,
        });
      }
    } else if (ev && ev.kind === "z2m_networkmap" && ev.detail) {
      const parsed = rfMapper.updateNetworkMap(ev.detail, mqttClient.getSnapshot());
      if (parsed) {
        broadcastSse("rfmap", { rfMap: buildCurrentRfMap() });
        try {
          bimEngine.solveZigbeeMesh({
            networkMap: parsed,
            overview: buildCurrentOverview(),
            mqttSnapshot: mqttClient.getSnapshot(),
          });
          const bim = buildCurrentBim();
          broadcastSse("bim", { bim });
          if (!opts.skipReplication) {
            bimEngineMod.replicateBimToPeers(bim, config).catch(() => {});
          }
        } catch {}
      }
    }
  });

  mqttClient.on("activity", (entry) => {
    broadcastSse("activity", entry);
  });

  const haClient = opts.haClient || createHaClient({
    url: config.haUrl,
    fallbackUrl: config.haFallbackUrl,
    token: config.haToken,
    onUpdate: () => scheduleOverviewBroadcast(),
  });

  let cameraPtzClient = null;
  const frigateClient = opts.frigateClient || createFrigateClient({
    url: config.frigateUrl,
    fallbackUrl: config.frigateFallbackUrl,
    onUpdate: () => {
      if (cameraPtzClient && opts.probeUpstream !== false) {
        cameraPtzClient.syncFromFrigate().catch(() => {});
      }
      scheduleOverviewBroadcast();
    },
  });
  cameraPtzClient = opts.cameraPtzClient || createCameraPtzClient({
    frigateClient,
    probeUpstream: opts.probeUpstream !== false,
    onUpdate: () => scheduleOverviewBroadcast(),
  });

  const wyzeBridgeClient = opts.wyzeBridgeClient || createWyzeBridgeClient({
    url: config.wyzeBridgeUrl,
    fallbackUrl: config.wyzeBridgeFallbackUrl,
    stateFile: opts.wyzeLightsStateFile,
    ...(opts.wyzeFetchFn ? { fetchFn: opts.wyzeFetchFn } : {}),
    onUpdate: () => {
      invalidateOverviewCache();
      scheduleLightsBroadcast();
      scheduleOverviewBroadcast();
    },
  });

  const clusterClient = opts.clusterClient || createClusterClient({
    url: config.clusterAgentUrl,
    onUpdate: () => {
      const cSnap = clusterClient.getSnapshot();
      const mq = cSnap.endpoints && cSnap.endpoints.mosquitto;
      if (mq && mq.lanIp && mq.lanIp !== config.mqttHost) {
        mqttClient.updateHost(mq.lanIp, mq.tailscaleIp || config.mqttFallbackHost, config.mqttPort);
      }
      scheduleOverviewBroadcast();
    },
  });

  const googleWifiClient = opts.googleWifiClient || createGoogleWifiClient({
    rootIp: config.wifiRootIp,
    puckIps: config.wifiPuckIps,
    puckMeta: config.wifiPuckMeta,
    refreshToken: config.googleWifiRefreshToken,
    probeUpstream: opts.probeUpstream !== false,
    ...(opts.wifiPort !== undefined ? { statusPort: opts.wifiPort } : {}),
    ...(opts.wifiUpnpPort !== undefined ? { upnpPort: opts.wifiUpnpPort } : {}),
    ...(opts.wifiFetchImpl ? { fetchImpl: opts.wifiFetchImpl } : {}),
    onUpdate: () => scheduleOverviewBroadcast(),
  });

  function buildCurrentOverview() {
    const now = Date.now();
    if (!overviewDirty && cachedOverview && now - cachedOverviewAtMs < 5000) {
      return cachedOverview;
    }
    const frigateSnap = frigateClient.getSnapshot();
    const wyzeSnap = wyzeBridgeClient.getSnapshot();
    const wyzeSpotByCam = new Map();
    for (const wl of (wyzeSnap && Array.isArray(wyzeSnap.lights) ? wyzeSnap.lights : [])) {
      wyzeSpotByCam.set(String(wl.camera || wl.id || "").toLowerCase(), {
        supported: true,
        target: wl.id,
        name: wl.name,
        state: wl.state,
        online: wl.online !== false,
      });
    }
    if (frigateSnap && Array.isArray(frigateSnap.cameras)) {
      frigateSnap.cameras = frigateSnap.cameras.map((cam) => ({
        ...cam,
        ptz: cameraPtzClient.getCameraCapabilities(cam.name),
        spotlight: wyzeSpotByCam.get(String(cam.name || "").toLowerCase()) || cam.spotlight || null,
      }));
    }
    cachedOverview = buildUnifiedOverview({
      mqtt: mqttClient.getSnapshot(),
      ha: haClient.getSnapshot(),
      frigate: frigateSnap,
      wyzeBridge: wyzeSnap,
      cluster: clusterClient.getSnapshot(),
      wifi: googleWifiClient.getSnapshot(),
      config,
    });
    cachedOverviewAtMs = now;
    cachedOverviewRawBuf = null;
    cachedOverviewGzBuf = null;
    overviewDirty = false;
    return cachedOverview;
  }

  function sendCachedOverview(req, res) {
    const ov = buildCurrentOverview();
    if (!cachedOverviewRawBuf) {
      cachedOverviewRawBuf = Buffer.from(JSON.stringify(ov), "utf8");
      cachedOverviewGzBuf = null;
    }
    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    };
    let outBuf = cachedOverviewRawBuf;
    if (outBuf.length >= 1024 && acceptsGzip(req)) {
      if (!cachedOverviewGzBuf) {
        cachedOverviewGzBuf = zlib.gzipSync(cachedOverviewRawBuf, { level: 3 });
      }
      outBuf = cachedOverviewGzBuf;
      headers["Content-Encoding"] = "gzip";
      headers.Vary = "Accept-Encoding";
    }
    headers["Content-Length"] = String(outBuf.length);
    res.writeHead(200, headers);
    res.end(req && req.method === "HEAD" ? undefined : outBuf);
  }

  function buildCurrentFloorplan() {
    const rawFp = floorplanStore.loadFloorplan(fpOpts);
    return floorplanStore.mergeLiveStateOntoFloorplan(rawFp, buildCurrentOverview());
  }

  function buildCurrentRfMap() {
    return rfMapper.getFullView({
      floorplan: buildCurrentFloorplan(),
      overview: buildCurrentOverview(),
    });
  }

  function buildCurrentBim() {
    return bimEngine.getFullView();
  }

  function getClusterTokenSafe() {
    if (process.env.CLUSTER_TOKEN) return String(process.env.CLUSTER_TOKEN).trim();
    try {
      const p = path.join(process.env.HOME || "/tmp", ".cluster", "token");
      if (fs.existsSync(p)) return fs.readFileSync(p, "utf8").trim();
    } catch {}
    return "";
  }

  async function executeSingleDeviceControl(body = {}, { confirmCritical = false } = {}) {
    const rawTarget = String(body.target || body.entityId || body.name || body.device || "").trim();
    if (!rawTarget) {
      return { statusCode: 400, ok: false, error: "Missing target device or entity" };
    }
    const requestedSource = body.source ? String(body.source).trim().toLowerCase() : "";
    const mqSnap = mqttClient.getSnapshot();
    const haSnap = haClient.getSnapshot();
    const looksLikeHaEntityId = /^[a-z0-9_]+\.[a-z0-9_]+$/i.test(rawTarget.replace(/^ha:/i, ""));

    const z2mNames = [
      ...((mqSnap && mqSnap.devices) || []).map((d) => d && d.friendlyName).filter(Boolean),
      ...((mqSnap && mqSnap.groups) || []).map((g) => g && g.friendlyName).filter(Boolean),
    ];
    const exactZ2m =
      requestedSource !== "ha" && requestedSource !== "ble-bridge" && requestedSource !== "tuya-bridge" && requestedSource !== "wyze-bridge" && !rawTarget.startsWith("ha:") && !looksLikeHaEntityId
        ? z2mNames.find((n) => n.trim().toLowerCase() === rawTarget.toLowerCase()) || null
        : null;

    const exactWyze = findWyzeLightMatch(wyzeBridgeClient.getSnapshot(), rawTarget, requestedSource);
    if (exactWyze && (requestedSource === "wyze-bridge" || !exactZ2m)) {
      const nextState = body.state ? String(body.state).toUpperCase() : "TOGGLE";
      const out = await wyzeBridgeClient.setSpotlight(exactWyze.camera || exactWyze.id, nextState);
      if (out.ok) {
        invalidateOverviewCache();
        scheduleLightsBroadcast();
      }
      return { statusCode: out.ok ? 200 : out.status || 503, ...out, source: "wyze-bridge", target: exactWyze.id, name: exactWyze.name };
    }

    const exactTuya = findTuyaLightMatch(mqSnap, rawTarget, requestedSource);
    if (exactTuya && (requestedSource === "tuya-bridge" || !exactZ2m)) {
      const payload = buildTuyaLightPayload({ ...body, source: "home-hub" });
      if (!payload.state) {
        return { statusCode: 400, ok: false, error: "Missing control state or payload" };
      }
      const pub = mqttClient.setTuyaLight(exactTuya.id, payload);
      if (pub.ok) {
        invalidateOverviewCache();
        scheduleLightsBroadcast();
      }
      return { statusCode: pub.ok ? 200 : 503, ...pub, source: "tuya-bridge", target: exactTuya.id, payload };
    }

    const bleList = mqSnap && Array.isArray(mqSnap.bleLights) ? mqSnap.bleLights : [];
    const cleanBleTarget = rawTarget.replace(/^ble-bridge:/i, "").trim().toLowerCase();
    const exactBle =
      requestedSource !== "ha" && requestedSource !== "z2m" && !rawTarget.startsWith("ha:") && !looksLikeHaEntityId
        ? bleList.find(
            (b) =>
              b &&
              (String(b.id || "").toLowerCase() === cleanBleTarget ||
                String(b.name || "").trim().toLowerCase() === cleanBleTarget)
          ) || null
        : null;

    if (exactBle && (requestedSource === "ble-bridge" || !exactZ2m)) {
      const normState = body.state ? String(body.state).toUpperCase() : "";
      const rgb = parseColorInput(body);
      const reqEffect = typeof body.effect === "string" && body.effect.trim() ? body.effect.trim() : null;
      const payload = { source: "home-hub" };
      if (normState) payload.state = normState;
      else if (rgb || reqEffect || typeof body.brightness === "number" || typeof body.brightnessPct === "number") {
        payload.state = "ON";
      }
      if (typeof body.brightnessPct === "number" && Number.isFinite(body.brightnessPct)) {
        payload.brightnessPct = Math.max(1, Math.min(100, Math.round(body.brightnessPct)));
      } else if (typeof body.brightness === "number" && Number.isFinite(body.brightness)) {
        payload.brightness = Math.max(1, Math.min(255, Math.round(body.brightness)));
      }
      if (rgb) payload.color = { r: rgb[0], g: rgb[1], b: rgb[2] };
      if (reqEffect) payload.effect = reqEffect;
      if (!payload.state) {
        return { statusCode: 400, ok: false, error: "Missing control state or payload" };
      }
      const pub = mqttClient.setBleLight(exactBle.id, payload);
      if (pub.ok) {
        invalidateOverviewCache();
        scheduleLightsBroadcast();
      }
      return { statusCode: pub.ok ? 200 : 503, ...pub, source: "ble-bridge", target: exactBle.id, payload };
    }

    let haResolved = null;
    if (requestedSource === "ha" || rawTarget.startsWith("ha:") || looksLikeHaEntityId || !exactZ2m) {
      if (haSnap && haSnap.authenticated) {
        haResolved = resolveHaEntityTarget(rawTarget, haSnap);
      }
    }

    if (requestedSource !== "z2m" && haResolved && haResolved.match && (requestedSource === "ha" || rawTarget.startsWith("ha:") || looksLikeHaEntityId || !exactZ2m)) {
      const entity = haResolved.match;
      const inv = buildHaServiceInvocation(entity, body);
      const critMsg = isCriticalDevice(entity.entityId) || isCriticalDevice(entity.friendlyName);
      const isPowerOff =
        ["turn_off", "toggle"].includes(String(inv.service || "").toLowerCase()) ||
        String(inv.domain || "").toLowerCase() === "switch";
      if (critMsg && isPowerOff && !confirmCritical) {
        return {
          statusCode: 409,
          ok: false,
          requiresConfirmation: true,
          source: "ha",
          target: entity.entityId,
          warning: critMsg,
        };
      }
      const result = await haClient.callService(inv.domain, inv.service, inv.data);
      if (result.ok) invalidateOverviewCache();
      return {
        statusCode: result.ok ? 200 : result.status || 502,
        ...result,
        source: "ha",
        target: entity.entityId,
        friendlyName: entity.friendlyName,
        domain: inv.domain,
        service: inv.service,
        data: inv.data,
      };
    }

    if (exactZ2m && requestedSource !== "ha") {
      const critMsg = isCriticalDevice(exactZ2m.trim());
      const normState = body.state ? String(body.state).toUpperCase() : "";
      const rgb = parseColorInput(body);
      const payload = body.payload && typeof body.payload === "object" ? { ...body.payload } : {};
      if (normState) payload.state = normState;
      else if (!payload.state && (rgb || typeof body.brightness === "number" || typeof body.brightnessPct === "number" || typeof body.colorTemp === "number")) {
        payload.state = "ON";
      }
      if (typeof body.brightness === "number" && Number.isFinite(body.brightness)) {
        payload.brightness = Math.max(1, Math.min(254, Math.round(body.brightness)));
      } else if (typeof body.brightnessPct === "number" && Number.isFinite(body.brightnessPct)) {
        payload.brightness = pctToBrightness(body.brightnessPct);
      }
      if (typeof body.colorTemp === "number" && Number.isFinite(body.colorTemp)) {
        payload.color_temp = Math.round(body.colorTemp);
      }
      if (rgb) payload.color = { r: rgb[0], g: rgb[1], b: rgb[2] };

      if (!Object.keys(payload).length) {
        return { statusCode: 400, ok: false, error: "Missing control state or payload" };
      }
      const isTurningOff =
        String(payload.state || "").toUpperCase() === "OFF" ||
        String(payload.state || "").toUpperCase() === "TOGGLE";
      if (critMsg && isTurningOff && !confirmCritical) {
        return {
          statusCode: 409,
          ok: false,
          requiresConfirmation: true,
          source: "z2m",
          target: exactZ2m,
          warning: critMsg,
        };
      }
      const pub = mqttClient.setZ2m(exactZ2m, payload);
      if (pub.ok) invalidateOverviewCache();
      return { statusCode: pub.ok ? 200 : 503, ...pub, source: "z2m", target: exactZ2m, payload };
    }

    if (haResolved && haResolved.matches && haResolved.matches.length > 1) {
      return {
        statusCode: 400,
        ok: false,
        error: `Ambiguous target '${rawTarget}' matched ${haResolved.matches.length} Home Assistant entities`,
      };
    }

    return { statusCode: 404, ok: false, error: `Device or entity '${rawTarget}' not found` };
  }

  async function executeGroupControl(params = {}, { confirmCritical = false } = {}) {
    const groupKey = String(params.group || params.groupId || params.target || "").trim();
    const reqState = params.state ? String(params.state).toUpperCase() : "ON";
    const briPct = typeof params.brightnessPct === "number" && Number.isFinite(params.brightnessPct)
      ? Math.max(1, Math.min(100, Math.round(params.brightnessPct)))
      : null;
    const briRaw = typeof params.brightness === "number" && Number.isFinite(params.brightness)
      ? Math.max(1, Math.min(254, Math.round(params.brightness)))
      : briPct !== null
        ? pctToBrightness(briPct)
        : undefined;
    const rgb = parseColorInput(params);
    const reqEffect = typeof params.effect === "string" && params.effect.trim() ? params.effect.trim() : null;

    const z2mList = Array.isArray(params.z2mTargets) ? [...params.z2mTargets] : [];
    const haList = Array.isArray(params.haEntities) ? [...params.haEntities] : [];
    const bleList = Array.isArray(params.bleTargets) ? [...params.bleTargets] : [];
    const tuyaList = Array.isArray(params.tuyaTargets) ? [...params.tuyaTargets] : [];
    const memberList = Array.isArray(params.members) ? [...params.members] : [];

    // Also inspect live Z2M groups if no explicit member lists were supplied
    if (!z2mList.length && !haList.length && !bleList.length && !tuyaList.length && !memberList.length && groupKey) {
      const mqSnap = mqttClient.getSnapshot();
      const liveGroups = (mqSnap && Array.isArray(mqSnap.groups) ? mqSnap.groups : []) || [];
      const lowKey = groupKey.toLowerCase().replace(/^device_group:/, "").replace(/_/g, " ");
      const matchedGroup = liveGroups.find((g) => g && g.friendlyName && g.friendlyName.trim().toLowerCase() === lowKey);
      if (matchedGroup) {
        z2mList.push(matchedGroup.friendlyName);
      } else {
        memberList.push(groupKey);
      }
    }

    const tasks = [];
    for (const t of z2mList) {
      if (isCriticalDevice(t) && !confirmCritical) {
        return { statusCode: 409, ok: false, requiresConfirmation: true, warning: isCriticalDevice(t), target: t };
      }
      const pl = { state: reqState };
      if (reqState !== "OFF") {
        if (briRaw !== undefined) pl.brightness = briRaw;
        if (typeof params.colorTemp === "number") pl.color_temp = Math.round(params.colorTemp);
        if (rgb) pl.color = { r: rgb[0], g: rgb[1], b: rgb[2] };
      }
      tasks.push(Promise.resolve({ target: t, source: "z2m", ...mqttClient.setZ2m(t, pl) }));
    }
    for (const ent of haList) {
      if (isCriticalDevice(ent) && !confirmCritical) {
        return { statusCode: 409, ok: false, requiresConfirmation: true, warning: isCriticalDevice(ent), target: ent };
      }
      const domain = String(ent).startsWith("switch.") ? "switch" : "light";
      const svc = reqState === "ON" ? "turn_on" : reqState === "OFF" ? "turn_off" : "toggle";
      const data = { entity_id: ent };
      if (domain === "light" && svc === "turn_on") {
        if (briRaw !== undefined) data.brightness = briRaw;
        if (typeof params.colorTemp === "number") data.color_temp = Math.round(params.colorTemp);
        if (rgb) data.rgb_color = rgb;
      }
      tasks.push(haClient.callService(domain, svc, data).then((r) => ({ target: ent, source: "ha", ...r })));
    }
    for (const bleId of bleList) {
      const pl = { state: reqState, source: "home-hub" };
      if (reqState !== "OFF") {
        if (briPct !== null) pl.brightnessPct = briPct;
        else if (briRaw !== undefined) pl.brightness = briRaw;
        if (rgb) pl.color = { r: rgb[0], g: rgb[1], b: rgb[2] };
        if (reqEffect) pl.effect = reqEffect;
      }
      tasks.push(Promise.resolve({ target: bleId, source: "ble-bridge", ...mqttClient.setBleLight(bleId, pl) }));
    }
    for (const tuyaId of tuyaList) {
      const pl = buildTuyaLightPayload({ ...params, state: reqState, source: "home-hub" });
      tasks.push(Promise.resolve({ target: tuyaId, source: "tuya-bridge", ...mqttClient.setTuyaLight(tuyaId, pl) }));
    }
    const wyzeList = Array.isArray(params.wyzeTargets) ? params.wyzeTargets : [];
    for (const wyzeId of wyzeList) {
      tasks.push(wyzeBridgeClient.setSpotlight(wyzeId, reqState).then((r) => ({ target: wyzeId, source: "wyze-bridge", ...r })));
    }
    for (const m of memberList) {
      tasks.push(executeSingleDeviceControl({ ...params, target: m, state: reqState }, { confirmCritical }));
    }

    const settled = await Promise.allSettled(tasks);
    const results = settled.map((s) => (s.status === "fulfilled" ? s.value : { ok: false, error: s.reason && s.reason.message }));
    const okCount = results.filter((r) => r && r.ok).length;
    if (okCount > 0) {
      invalidateOverviewCache();
      scheduleLightsBroadcast();
    }
    return {
      statusCode: results.length && okCount === 0 ? 503 : 200,
      ok: results.length > 0 && okCount > 0,
      count: results.length,
      succeeded: okCount,
      group: groupKey,
      results,
      summary: `Group '${params.label || groupKey || "group"}' (${okCount}/${results.length} targets) -> ${reqState}`,
    };
  }

  const bus = opts.bus || (!opts.mqttClient && process.env.DISABLE_MQTT !== "1"
    ? eventBus.createBusClient({
        app: "home-hub",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        primaryHost: config.mqttHost,
        fallbackHost: config.mqttFallbackHost,
        port: config.mqttPort,
        clusterAgentUrl: config.clusterAgentUrl,
        clusterToken: getClusterTokenSafe(),
        capabilities: ["command-bus", "smart-home"],
      })
    : null);

  const commandClient = opts.commandClient || (!opts.mqttClient
    ? commandBus.createCommandClient({
        clusterAgentUrl: config.clusterAgentUrl || "http://127.0.0.1:8080",
        clusterToken: getClusterTokenSafe(),
        surface: "home-hub",
        actor: "home-hub",
        bus,
      })
    : null);

  const listenPort = opts.port !== undefined ? opts.port : config.port;
  const cmdProvider = commandBus.createCommandProvider({
    bus,
    app: "home-hub",
    instanceId: nodeId,
    version: PKG_VERSION,
    httpBaseUrl: `http://127.0.0.1:${listenPort}${basePath}`,
    log: (msg) => console.log(msg),
    actions: [
      {
        id: "home.device.control",
        domain: "home",
        scope: "device",
        action: "control",
        title: "Control smart-home device",
        description: "Turn on/off, dim, or set color on a Zigbee2MQTT, Home Assistant, or BLE device",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["control device", "toggle device"],
        paramsSchema: {
          type: "object",
          required: ["target"],
          properties: {
            target: { type: "string", minLength: 1 },
            source: { type: "string" },
            state: { type: "string" },
            brightness: { type: "number" },
            brightnessPct: { type: "number" },
          },
        },
        handler: async (params, ctx) => {
          const confirmCritical = Boolean(ctx && ctx.options && ctx.options.confirmCritical);
          return executeSingleDeviceControl(params, { confirmCritical });
        },
      },
      {
        id: "home.room.lights",
        domain: "home",
        scope: "room",
        action: "lights",
        title: "Control room or floor lights",
        description: "Set lights on/off or brightness across a room, floor, or whole house",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["room lights", "floor lights"],
        paramsSchema: {
          type: "object",
          properties: {
            roomId: { type: "string" },
            floorId: { type: "string" },
            state: { type: "string", default: "ON" },
            brightnessPct: { type: "number" },
          },
        },
        handler: async (params) => {
          const reqState = String(params.state || "ON").toUpperCase();
          const lightsSnap = buildCurrentLights();
          const roomsToControl = [];
          for (const fl of lightsSnap.floors) {
            if (params.floorId && fl.id !== params.floorId) continue;
            for (const r of fl.rooms) {
              if (params.roomId && r.id !== params.roomId) continue;
              roomsToControl.push(r);
            }
          }
          if (!roomsToControl.length) {
            return { statusCode: 404, ok: false, error: "No matching rooms with lights found" };
          }
          const jobs = [];
          for (const r of roomsToControl) {
            for (const l of r.lights) {
              if (isCriticalDevice(l.target)) continue;
              jobs.push(
                executeSingleDeviceControl(
                  { ...params, source: l.source, target: l.target, state: reqState },
                  { confirmCritical: false }
                )
              );
            }
          }
          const settled = await Promise.allSettled(jobs);
          const results = settled.map((s) => (s.status === "fulfilled" ? s.value : { ok: false, error: s.reason && s.reason.message }));
          const okCount = results.filter((r) => r && r.ok).length;
          if (okCount > 0) {
            invalidateOverviewCache();
            scheduleLightsBroadcast();
          }
          return {
            ok: okCount > 0 || results.length === 0,
            count: results.length,
            results,
            summary: `Set ${okCount}/${results.length} light(s) -> ${reqState}`,
          };
        },
      },
      {
        id: "home.group.control",
        domain: "home",
        scope: "group",
        action: "control",
        title: "Control cross-protocol device group",
        description: "Control a multi-protocol device group (Z2M + HA + BLE) in parallel",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["control group", "holiday lights", "sitting room holiday lights"],
        paramsSchema: {
          type: "object",
          required: ["group"],
          properties: {
            group: { type: "string", minLength: 1 },
            state: { type: "string", default: "ON" },
            brightnessPct: { type: "number" },
          },
        },
        handler: async (params, ctx) => {
          const confirmCritical = Boolean(ctx && ctx.options && ctx.options.confirmCritical);
          return executeGroupControl(params, { confirmCritical });
        },
      },
      {
        id: "home.lock.all",
        domain: "home",
        scope: "lock",
        action: "all",
        title: "Lock all doors",
        description: "Lock all configured Kwikset / Z2M door locks",
        safetyLevel: "confirm",
        privacyMin: "household",
        aliases: ["lock all doors", "lock the house"],
        paramsSchema: { type: "object", properties: {} },
        handler: async () => {
          const results = DOOR_LOCK_NAMES.map((name) => ({
            name,
            ...mqttClient.setZ2m(name, { state: "LOCK" }),
          }));
          const ok = results.every((r) => r.ok);
          return { ok, results, summary: ok ? `Locked ${results.length} door(s).` : "One or more door locks failed." };
        },
      },
      {
        id: "home.ha.service",
        domain: "home",
        scope: "ha",
        action: "service",
        title: "Call Home Assistant service",
        description: "Invoke a Home Assistant domain.service call",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["home assistant service"],
        paramsSchema: {
          type: "object",
          required: ["domain", "service"],
          properties: {
            domain: { type: "string" },
            service: { type: "string" },
            data: { type: "object" },
          },
        },
        handler: async (params) => {
          const res = await haClient.callService(params.domain, params.service, params.data || {});
          if (res.ok) invalidateOverviewCache();
          return { ...res, summary: `Called HA ${params.domain}.${params.service}` };
        },
      },
      {
        id: "home.overview.get",
        domain: "home",
        scope: "overview",
        action: "get",
        title: "Get Home Hub overview",
        description: "Return live house overview snapshot",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["home overview", "house status"],
        paramsSchema: { type: "object", properties: {} },
        handler: async () => ({ ok: true, summary: "Fetched Home Hub overview", result: buildCurrentOverview() }),
      },
      {
        id: "home.room.get",
        domain: "home",
        scope: "room",
        action: "get",
        title: "Get room status",
        description: "Return live devices and telemetry for a single room",
        safetyLevel: "safe",
        privacyMin: "household",
        aliases: ["room status"],
        paramsSchema: {
          type: "object",
          required: ["roomId"],
          properties: { roomId: { type: "string" } },
        },
        handler: async (params) => {
          const ov = buildCurrentOverview();
          for (const fl of ov.house.floors || []) {
            const room = (fl.rooms || []).find((r) => r.id === params.roomId || r.name.toLowerCase() === String(params.roomId).toLowerCase());
            if (room) return { ok: true, summary: `Room ${room.name}`, result: room };
          }
          return { statusCode: 404, ok: false, error: `Room '${params.roomId}' not found` };
        },
      },
    ],
  });

  const serveStatic = (relPath, res, req) => {
    if (String(relPath || "").startsWith("/shared-ui/")) {
      return appKit.serveSharedUiAsset(__dirname, relPath.slice("/shared-ui/".length), res, req);
    }
    return appKit.serveStaticFile(PUBLIC_DIR, relPath === "/" || !relPath ? "index.html" : relPath, res, {
      req,
      cacheControl: "no-cache",
    });
  };

  const server = http.createServer(async (req, res) => {
    try {
      res._hhReq = req;
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${config.port}`);
      const rawPath = urlObj.pathname;

      if (basePath && rawPath === "/") {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }
      if (basePath && rawPath === basePath) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = stripBasePath(rawPath, basePath);

      if (p === "/lights/" && req.method === "GET") {
        res.writeHead(302, { Location: `${basePath || ""}/lights` });
        return res.end();
      }

      if (p === "/lights" && req.method === "GET") {
        return serveStatic("/lights.html", res, req);
      }

      if (p === "/api/lights" && req.method === "GET") {
        return sendJson(res, 200, buildCurrentLights());
      }

      if (p === "/api/lights/stream" && req.method === "GET") {
        const initialLights = buildCurrentLights();
        lastLightsDigest = JSON.stringify({
          connected: initialLights.connected,
          lightsOn: initialLights.lightsOn,
          lightsTotal: initialLights.lightsTotal,
          floors: initialLights.floors,
        });
        attachSseClient(lightsSseClients, req, res, [
          `event: lights\ndata: ${JSON.stringify(initialLights)}\n\n`,
        ]);
        return;
      }

      if (p === "/api/lights/control" && req.method === "POST") {
        const body = await readJsonBody(req);
        const hasBrightness = typeof body.brightnessPct === "number" && Number.isFinite(body.brightnessPct);
        const briPct = hasBrightness ? Math.max(1, Math.min(100, Math.round(body.brightnessPct))) : null;
        const briRaw = briPct !== null ? pctToBrightness(briPct) : undefined;
        const hasColorTemp = typeof body.colorTemp === "number" && Number.isFinite(body.colorTemp);
        const ctRaw = hasColorTemp ? Math.round(body.colorTemp) : undefined;
        const rgbColor = parseColorInput(body);
        const hasColor = Boolean(rgbColor);
        const reqEffect = typeof body.effect === "string" && body.effect.trim() ? body.effect.trim() : null;
        const reqSpeed =
          typeof body.speed === "number" && Number.isFinite(body.speed)
            ? Math.max(1, Math.min(100, Math.round(body.speed)))
            : undefined;
        const hasProjectorCtrl =
          typeof body.laser === "boolean" ||
          typeof body.nebula === "boolean" ||
          (typeof body.rotationSpeed === "number" && Number.isFinite(body.rotationSpeed)) ||
          (typeof body.laserBrightness === "number" && Number.isFinite(body.laserBrightness));
        const hasExplicitState = Boolean(body.state);
        let reqState = hasExplicitState ? String(body.state).toUpperCase() : "";
        if (!reqState && (hasBrightness || hasColorTemp || hasColor || reqEffect || hasProjectorCtrl)) reqState = "ON";

        const lightsSnapshot = buildCurrentLights();
        const findLightById = (id) => {
          for (const fl of lightsSnapshot.floors) {
            for (const r of fl.rooms) {
              const found = r.lights.find((l) => l.id === id);
              if (found) return found;
            }
          }
          return null;
        };

        const results = [];
        if (body.source || body.target || body.id) {
          let source = body.source ? String(body.source).toLowerCase() : "";
          let target = body.target ? String(body.target) : "";
          let kind = body.kind ? String(body.kind).toLowerCase() : "";
          if ((!source || !target) && body.id) {
            const match = findLightById(String(body.id));
            if (!match) return sendJson(res, 404, { ok: false, error: "Light not found" });
            source = match.source;
            target = match.target;
            kind = match.kind;
          }
          if (!source || !target) {
            return sendJson(res, 400, { ok: false, error: "Missing light source or target" });
          }
          if (!["ON", "OFF", "TOGGLE"].includes(reqState)) {
            return sendJson(res, 400, { ok: false, error: "State must be ON, OFF, or TOGGLE" });
          }
          if (isCriticalDevice(target)) {
            return sendJson(res, 403, { ok: false, error: "Critical power device cannot be controlled from Lights UI" });
          }
          if (!kind) {
            for (const fl of lightsSnapshot.floors) {
              for (const r of fl.rooms) {
                const match = r.lights.find((l) => l.source === source && l.target === target);
                if (match) {
                  kind = match.kind;
                  break;
                }
              }
              if (kind) break;
            }
          }
          const isSwitch = kind === "switch";
          if (source === "z2m") {
            const resolved = resolveZ2mTargetName(target, mqttClient.getSnapshot());
            if (isCriticalDevice(resolved)) {
              return sendJson(res, 403, { ok: false, error: "Critical power device cannot be controlled from Lights UI" });
            }
            const pl = { state: reqState };
            if (!isSwitch && reqState !== "OFF") {
              if (briRaw !== undefined) pl.brightness = briRaw;
              if (ctRaw !== undefined) pl.color_temp = ctRaw;
              if (rgbColor) pl.color = { r: rgbColor[0], g: rgbColor[1], b: rgbColor[2] };
            }
            results.push({ target: resolved, source: "z2m", ...mqttClient.setZ2m(resolved, pl) });
          } else if (source === "ha") {
            const domain = isSwitch ? "switch" : "light";
            const svc = reqState === "ON" ? "turn_on" : reqState === "OFF" ? "turn_off" : "toggle";
            const data = { entity_id: target };
            if (!isSwitch && svc === "turn_on") {
              if (briRaw !== undefined) data.brightness = briRaw;
              if (ctRaw !== undefined) data.color_temp = ctRaw;
              if (rgbColor) data.rgb_color = rgbColor;
            }
            results.push({ target, source: "ha", ...(await haClient.callService(domain, svc, data)) });
          } else if (source === "ble-bridge") {
            const pl = { state: reqState, source: "home-hub" };
            if (reqState !== "OFF") {
              if (briPct !== null) pl.brightnessPct = briPct;
              if (rgbColor) pl.color = { r: rgbColor[0], g: rgbColor[1], b: rgbColor[2] };
              if (reqEffect) pl.effect = reqEffect;
              if (reqSpeed !== undefined) pl.speed = reqSpeed;
            }
            results.push({ target, source: "ble-bridge", ...mqttClient.setBleLight(target, pl) });
          } else if (source === "tuya-bridge") {
            const pl = buildTuyaLightPayload({ ...body, state: reqState, source: "home-hub" });
            results.push({ target, source: "tuya-bridge", ...mqttClient.setTuyaLight(target, pl) });
          } else if (source === "wyze-bridge") {
            results.push({ target, source: "wyze-bridge", ...(await wyzeBridgeClient.setSpotlight(target, reqState)) });
          } else {
            return sendJson(res, 400, { ok: false, error: `Unsupported light source '${source}'` });
          }
        } else if (body.roomId || body.floorId || body.scope === "all") {
          if (reqState !== "ON" && reqState !== "OFF") {
            return sendJson(res, 400, { ok: false, error: "Room/floor state must be ON or OFF" });
          }
          const roomId = body.roomId ? String(body.roomId) : null;
          const floorId = body.floorId ? String(body.floorId) : null;
          const roomsToControl = [];
          for (const fl of lightsSnapshot.floors) {
            if (floorId && fl.id !== floorId) continue;
            for (const r of fl.rooms) {
              if (roomId && r.id !== roomId) continue;
              roomsToControl.push(r);
            }
          }
          if (!roomsToControl.length) {
            return sendJson(res, 404, { ok: false, error: "No matching rooms with lights found" });
          }

          const ov = buildCurrentOverview();
          const lastSeenByZ2m = new Map();
          for (const fl of ov.house.floors) {
            for (const r of fl.rooms) {
              for (const d of r.devices) {
                if (d && d.source === "z2m" && d.state && d.state.last_seen) {
                  lastSeenByZ2m.set(d.name, d.state.last_seen);
                }
              }
            }
          }

          const mqSnap = mqttClient.getSnapshot();
          const liveGroups = (mqSnap && Array.isArray(mqSnap.groups) ? mqSnap.groups : []) || [];
          const coveredNames = new Set();
          const brightnessOnly = (hasBrightness || hasColorTemp) && !hasExplicitState;
          const z2mLightPl = { state: reqState };
          if (reqState !== "OFF") {
            if (briRaw !== undefined) z2mLightPl.brightness = briRaw;
            if (ctRaw !== undefined) z2mLightPl.color_temp = ctRaw;
          }

          const includeOffline = body.includeOffline === true;
          const targets = [];
          for (const r of roomsToControl) {
            if (!r.allOffline || includeOffline) {
              const roomGroupNames = ROOM_Z2M_GROUPS[r.id] || [];
              for (const gHint of roomGroupNames) {
                const matched = liveGroups.find(
                  (g) => g && g.friendlyName && g.friendlyName.trim().toLowerCase() === gHint.trim().toLowerCase()
                );
                if (matched && Array.isArray(matched.members) && matched.members.length > 0) {
                  results.push({ target: matched.friendlyName, group: true, source: "z2m", ...mqttClient.setZ2m(matched.friendlyName, z2mLightPl) });
                  for (const m of matched.members) {
                    coveredNames.add(String(m));
                    coveredNames.add(String(m).trim().toLowerCase());
                  }
                }
              }
            }
            for (const l of r.lights) {
              targets.push(l);
            }
          }

          let unicastCount = 0;
          const nowMs = Date.now();
          for (const l of targets) {
            if (isCriticalDevice(l.target)) continue;
            if (!l.online && !includeOffline) continue;
            if (brightnessOnly && (l.kind === "switch" || !l.hasBrightness)) continue;

            if (l.source === "z2m") {
              if (coveredNames.has(l.target) || coveredNames.has(String(l.target).trim().toLowerCase())) {
                continue;
              }
              const ls = lastSeenByZ2m.get(l.target);
              if (ls && !includeOffline) {
                const lsMs = Date.parse(ls);
                if (Number.isFinite(lsMs) && nowMs - lsMs > STALE_Z2M_DEVICE_MS) {
                  results.push({ target: l.target, source: "z2m", ok: true, skipped: "stale" });
                  continue;
                }
              }
              if (unicastCount > 0) {
                await new Promise((resolve) => setTimeout(resolve, 80));
              }
              unicastCount += 1;
              const pl = l.kind === "switch" ? { state: reqState } : z2mLightPl;
              results.push({ target: l.target, source: "z2m", ...mqttClient.setZ2m(l.target, pl) });
            } else if (l.source === "ha") {
              const domain = l.kind === "switch" ? "switch" : "light";
              const svc = reqState === "ON" ? "turn_on" : "turn_off";
              const data = { entity_id: l.target };
              if (domain === "light" && svc === "turn_on") {
                if (briRaw !== undefined && l.hasBrightness) data.brightness = briRaw;
                if (ctRaw !== undefined && l.hasColorTemp) data.color_temp = ctRaw;
              }
              results.push({ target: l.target, source: "ha", ...(await haClient.callService(domain, svc, data)) });
            } else if (l.source === "ble-bridge") {
              const pl = { state: reqState, source: "home-hub" };
              if (reqState !== "OFF") {
                if (briPct !== null && l.hasBrightness) pl.brightnessPct = briPct;
                if (rgbColor) pl.color = { r: rgbColor[0], g: rgbColor[1], b: rgbColor[2] };
                if (reqEffect) pl.effect = reqEffect;
              }
              results.push({ target: l.target, source: "ble-bridge", ...mqttClient.setBleLight(l.target, pl) });
            } else if (l.source === "tuya-bridge") {
              const pl = buildTuyaLightPayload({ ...body, state: reqState, source: "home-hub" });
              results.push({ target: l.target, source: "tuya-bridge", ...mqttClient.setTuyaLight(l.target, pl) });
            } else if (l.source === "wyze-bridge") {
              results.push({ target: l.target, source: "wyze-bridge", ...(await wyzeBridgeClient.setSpotlight(l.target, reqState)) });
            }
          }
          if (results.length === 0 && roomsToControl.every((r) => r.allOffline) && !includeOffline) {
            return sendJson(res, 200, {
              ok: true,
              count: 0,
              skippedOffline: true,
              results: [],
              lights: buildCurrentLights(),
            });
          }
        } else {
          return sendJson(res, 400, { ok: false, error: "Specify source/target, id, roomId, floorId, or scope='all'" });
        }

        if (results.length > 0 && results.every((r) => r.ok === false)) {
          return sendJson(res, 503, { ok: false, error: results[0].error || "Light control failed", results });
        }
        invalidateOverviewCache();
        scheduleLightsBroadcast();
        return sendJson(res, 200, {
          ok: true,
          count: results.length,
          results,
          lights: buildCurrentLights(),
        });
      }

      if (p === "/api/health" && req.method === "GET") {
        const mq = mqttClient.getSnapshot();
        const ha = haClient.getSnapshot();
        const fr = frigateClient.getSnapshot();
        const cl = clusterClient.getSnapshot();
        const wf = googleWifiClient.getSnapshot();
        return sendJson(res, 200, {
          ok: true,
          app: "home-hub",
          version: PKG_VERSION,
          nodeId,
          mqtt: {
            connected: mq.connected,
            host: mq.activeHost,
            devices: mq.devices.length,
            groups: mq.groups.length,
          },
          ha: {
            reachable: ha.reachable,
            authenticated: ha.authenticated,
            entities: ha.entityCount,
          },
          frigate: {
            reachable: fr.reachable,
            version: fr.version,
            cameras: fr.cameras.length,
          },
          cluster: {
            reachable: cl.reachable,
            onlineNodes: cl.summary.onlineNodes,
            totalNodes: cl.summary.totalNodes,
          },
          wifi: {
            reachable: wf.reachable,
            pucksOnline: wf.pucks.filter((x) => x.online).length,
            pucksTotal: wf.pucks.length,
            cloudLinked: Boolean(wf.cloud && wf.cloud.linked),
          },
        });
      }

      if (p === "/api/overview" && req.method === "GET") {
        return sendCachedOverview(req, res);
      }

      if (p === "/api/house-map" && req.method === "GET") {
        const ov = buildCurrentOverview();
        return sendJson(res, 200, {
          floors: FLOORS,
          rooms: ROOMS,
          house: ov.house,
          ecosystem: ov.ecosystem,
          diagnostics: ov.diagnostics,
        });
      }

      // ---------------- Waymark-Synced Floor Plan API ----------------

      if (p === "/api/floorplan" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, floorplan: buildCurrentFloorplan() });
      }

      if (p === "/api/floorplan" && req.method === "POST") {
        const body = await readJsonBody(req);
        const saved = floorplanStore.saveFloorplan(body, fpOpts);
        const rep = opts.skipReplication ? { replicated: 0 } : await floorplanStore.replicateFloorplanToPeers(saved, config);
        const merged = floorplanStore.mergeLiveStateOntoFloorplan(saved, buildCurrentOverview());
        broadcastSse("floorplan", { floorplan: merged });
        return sendJson(res, 200, { ok: true, floorplan: merged, replication: rep });
      }

      if (p === "/api/floorplan/item" && req.method === "POST") {
        const body = await readJsonBody(req);
        const resUp = floorplanStore.upsertDeviceMarker(body, fpOpts);
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await floorplanStore.replicateFloorplanToPeers(resUp.floorplan, config);
        const merged = floorplanStore.mergeLiveStateOntoFloorplan(resUp.floorplan, buildCurrentOverview());
        broadcastSse("floorplan", { floorplan: merged });
        return sendJson(res, resUp.created ? 201 : 200, {
          ok: true,
          created: resUp.created,
          item: resUp.item,
          floorplan: merged,
          replication: rep,
        });
      }

      const fpItemMatch = p.match(/^\/api\/floorplan\/item\/([^/]+)$/);
      if (fpItemMatch) {
        const itemId = decodeURIComponent(fpItemMatch[1]);
        if (req.method === "PATCH") {
          const body = await readJsonBody(req);
          const resUp = floorplanStore.updateItem(itemId, body, fpOpts);
          const rep = opts.skipReplication
            ? { replicated: 0 }
            : await floorplanStore.replicateFloorplanToPeers(resUp.floorplan, config);
          const merged = floorplanStore.mergeLiveStateOntoFloorplan(resUp.floorplan, buildCurrentOverview());
          broadcastSse("floorplan", { floorplan: merged });
          return sendJson(res, 200, { ok: true, item: resUp.item, floorplan: merged, replication: rep });
        }
        if (req.method === "DELETE") {
          const resDel = floorplanStore.deleteItem(itemId, fpOpts);
          const rep = opts.skipReplication
            ? { replicated: 0 }
            : await floorplanStore.replicateFloorplanToPeers(resDel.floorplan, config);
          const merged = floorplanStore.mergeLiveStateOntoFloorplan(resDel.floorplan, buildCurrentOverview());
          broadcastSse("floorplan", { floorplan: merged });
          return sendJson(res, 200, { ok: true, deletedId: resDel.deletedId, floorplan: merged, replication: rep });
        }
      }

      if (p === "/api/floorplan/sync" && req.method === "POST") {
        const expectedTok = (process.env.CLUSTER_TOKEN || "").trim();
        const providedTok = String(req.headers["x-cluster-token"] || "").trim();
        if (!expectedTok || !providedTok || !timingSafeMatch(providedTok, expectedTok)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized floorplan sync" });
        }
        const body = await readJsonBody(req);
        const saved = floorplanStore.saveFloorplan(body, fpOpts);
        const merged = floorplanStore.mergeLiveStateOntoFloorplan(saved, buildCurrentOverview());
        broadcastSse("floorplan", { floorplan: merged });
        return sendJson(res, 200, { ok: true, synced: true, nodeId });
      }

      if (p === "/api/floorplan/waymark-sync" && req.method === "POST") {
        const body = await readJsonBody(req);
        const direction = body.direction === "pull" ? "pull" : "push";
        const currentFp = floorplanStore.loadFloorplan(fpOpts);
        const syncRes = await tourManager.triggerWaymarkSync({
          direction,
          spreadsheetId: body.spreadsheetId || currentFp.spreadsheetId,
          floorplan: currentFp,
          floorplanStore,
          model: body.model || null,
        });
        return sendJson(res, 202, syncRes);
      }

      // ---------------- RF & Sensor Mapping / Localization API ----------------

      if (p === "/api/rf-map" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, rfMap: buildCurrentRfMap() });
      }

      if (p === "/api/rf-map/sample" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ov = buildCurrentOverview();
        const fp = floorplanStore.mergeLiveStateOntoFloorplan(floorplanStore.loadFloorplan(fpOpts), ov);
        const resAdd = rfMapper.addSamples(body, { overview: ov, floorplan: fp });
        for (const s of resAdd.added) {
          if (s.tourSessionId) {
            try {
              tourManager.recordSensorSample(s.tourSessionId, s);
            } catch {}
          }
        }
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await rfMapperMod.replicateRfMapToPeers(resAdd.state, config);
        const rfMap = rfMapper.getFullView({ floorplan: fp, overview: ov });
        broadcastSse("rfmap", { rfMap });
        return sendJson(res, 201, { ok: true, added: resAdd.added, rfMap, replication: rep });
      }

      if (p === "/api/rf-map/samples" && req.method === "DELETE") {
        const floor = urlObj.searchParams.get("floor");
        const nextState = rfMapper.clearSamples({ floor });
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await rfMapperMod.replicateRfMapToPeers(nextState, config);
        const rfMap = buildCurrentRfMap();
        broadcastSse("rfmap", { rfMap });
        return sendJson(res, 200, { ok: true, rfMap, replication: rep });
      }

      const rfSampleDelMatch = p.match(/^\/api\/rf-map\/sample\/([^/]+)$/);
      if (rfSampleDelMatch && req.method === "DELETE") {
        const sampleId = decodeURIComponent(rfSampleDelMatch[1]);
        const nextState = rfMapper.deleteSample(sampleId);
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await rfMapperMod.replicateRfMapToPeers(nextState, config);
        const rfMap = buildCurrentRfMap();
        broadcastSse("rfmap", { rfMap });
        return sendJson(res, 200, { ok: true, deletedId: sampleId, rfMap, replication: rep });
      }

      if (p === "/api/rf-map/calibration" && req.method === "POST") {
        const body = await readJsonBody(req);
        const nextState = rfMapper.updateCalibration(body);
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await rfMapperMod.replicateRfMapToPeers(nextState, config);
        const rfMap = buildCurrentRfMap();
        broadcastSse("rfmap", { rfMap });
        return sendJson(res, 200, { ok: true, calibration: nextState.calibration, rfMap, replication: rep });
      }

      if (p === "/api/rf-map/localize" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ov = buildCurrentOverview();
        const fp = floorplanStore.mergeLiveStateOntoFloorplan(floorplanStore.loadFloorplan(fpOpts), ov);
        const tracker = rfMapper.localize(body, { floorplan: fp, overview: ov });
        if (tracker.ok) broadcastSse("tracker", { tracker });
        return sendJson(res, 200, { ...tracker, tracker });
      }

      if (p === "/api/rf-map/networkmap/refresh" && req.method === "POST") {
        const pub = mqttClient.requestNetworkMap({ type: "raw", routes: false });
        return sendJson(res, pub.ok ? 202 : 503, pub);
      }

      if (p === "/api/rf-map/usb-telemetry" && req.method === "POST") {
        const body = await readJsonBody(req);
        const usbRadio = rfMapper.recordUsbTelemetry(body);
        broadcastSse("rfusb", { usbRadio });
        let tracker = null;
        if (body.localize === true) {
          const ov = buildCurrentOverview();
          const fp = floorplanStore.mergeLiveStateOntoFloorplan(floorplanStore.loadFloorplan(fpOpts), ov);
          tracker = rfMapper.localize({ ...body, usbRadio }, { floorplan: fp, overview: ov });
          if (tracker.ok) broadcastSse("tracker", { tracker });
        }
        return sendJson(res, 200, { ok: true, usbRadio, ...(tracker ? { tracker } : {}) });
      }

      if (p === "/api/rf-map/estimate-devices" && req.method === "GET") {
        const rfMap = buildCurrentRfMap();
        return sendJson(res, 200, { ok: true, ...rfMap.deviceEstimates });
      }

      if (p === "/api/rf-map/sync" && req.method === "POST") {
        const expectedTok = (process.env.CLUSTER_TOKEN || "").trim();
        const providedTok = String(req.headers["x-cluster-token"] || "").trim();
        if (!expectedTok || !providedTok || !timingSafeMatch(providedTok, expectedTok)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized RF map sync" });
        }
        const body = await readJsonBody(req);
        rfMapper.applySyncedState(body);
        const rfMap = buildCurrentRfMap();
        broadcastSse("rfmap", { rfMap });
        return sendJson(res, 200, { ok: true, synced: true, nodeId });
      }

      // ---------------- 3D House BIM & Active RF Poker API ----------------

      if (p === "/api/bim" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, bim: buildCurrentBim() });
      }

      if (p === "/api/bim/mapper-nodes" && req.method === "GET") {
        const cSnap = clusterClient.getSnapshot();
        const tok = getClusterTokenSafe();
        const androidNodes = (cSnap.nodes || []).filter((n) => n && (!n.platform || n.platform === "android") && (n.lanIp || n.tailscaleIp));
        const headers = tok ? { "X-Cluster-Token": tok } : {};
        const probed = await Promise.all(
          androidNodes.map(async (n) => {
            const host = n.lanIp && n.lanIp !== "unknown" ? n.lanIp : n.tailscaleIp;
            const agentUrl = `http://${host}:8080`;
            let radio = null;
            let mapper = null;
            try {
              const r1 = await fetch(`${agentUrl}/api/android/radio/status`, { headers, signal: AbortSignal.timeout(1200) });
              if (r1.ok) radio = await r1.json().catch(() => null);
            } catch {}
            try {
              const r2 = await fetch(`${agentUrl}/api/android/mapper/status`, { headers, signal: AbortSignal.timeout(1200) });
              if (r2.ok) mapper = await r2.json().catch(() => null);
            } catch {}
            return {
              nodeId: n.nodeId || n.id,
              model: n.model || "",
              lanIp: n.lanIp || "",
              agentUrl,
              radio,
              mapper,
            };
          })
        );
        return sendJson(res, 200, { ok: true, nodes: probed });
      }

      if (p === "/api/bim/phone-action" && req.method === "POST") {
        const body = await readJsonBody(req);
        const targetNodeId = String(body.nodeId || "").trim();
        const sub = String(body.action || "").replace(/^\/+/, "");
        const allowed = new Set(["radio/connect", "mapper/start", "mapper/stop", "mapper/poke", "mapper/anchor", "camera/capture", "radio/cmd"]);
        if (!targetNodeId || !allowed.has(sub)) {
          return sendJson(res, 400, { ok: false, error: "Invalid phone nodeId or action" });
        }
        const cSnap = clusterClient.getSnapshot();
        const match = (cSnap.nodes || []).find((n) => (n.nodeId || n.id) === targetNodeId);
        if (!match || !(match.lanIp || match.tailscaleIp)) {
          return sendJson(res, 404, { ok: false, error: `Phone '${targetNodeId}' offline or not found` });
        }
        const host = match.lanIp && match.lanIp !== "unknown" ? match.lanIp : match.tailscaleIp;
        const tok = getClusterTokenSafe();
        const headers = { "Content-Type": "application/json" };
        if (tok) headers["X-Cluster-Token"] = tok;
        const upRes = await fetch(`http://${host}:8080/api/android/${sub}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body.payload && typeof body.payload === "object" ? body.payload : {}),
          signal: AbortSignal.timeout(8000),
        });
        const data = await upRes.json().catch(() => ({ ok: upRes.ok }));
        return sendJson(res, upRes.ok ? 200 : upRes.status, data);
      }

      if (p === "/api/bim/ingest" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ov = buildCurrentOverview();
        const dir = meshPoker.buildAddressDirectory(mqttClient.getSnapshot(), ov);
        const out = bimEngine.ingestWalkPacket(body, { directory: dir, overview: ov });
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim_radio", {
          tracker: out.tracker,
          resolvedFrames: (out.resolvedFrames || []).slice(-12),
          spectrum: bim.spectrum,
          lastRadioStatus: bim.lastRadioStatus,
        });
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, ...out, bim, replication: rep });
      }

      if (p === "/api/bim/keyframe" && req.method === "POST") {
        const body = await readJsonBody(req, MAX_CHUNK_BODY_BYTES);
        const rawB64 = String(body.jpegBase64 || "").replace(/^data:image\/\w+;base64,/, "");
        const jpegBuf = rawB64 ? Buffer.from(rawB64, "base64") : null;
        const keyframe = bimEngine.addKeyframe(body, jpegBuf);
        const bim = buildCurrentBim();
        broadcastSse("bim", { bim });
        return sendJson(res, 201, { ok: true, keyframe, bim });
      }

      const bimKfMatch = p.match(/^\/api\/bim\/keyframe\/([^/]+)\.jpg$/);
      if (bimKfMatch && req.method === "GET") {
        const filePath = bimEngine.getKeyframeFile(decodeURIComponent(bimKfMatch[1]));
        if (!filePath) return sendJson(res, 404, { ok: false, error: "Keyframe image not found" });
        res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=300" });
        return fs.createReadStream(filePath).pipe(res);
      }

      if (p === "/api/bim/import-vacuum" && req.method === "POST") {
        const body = await readJsonBody(req, MAX_CHUNK_BODY_BYTES);
        const out = bimEngine.importVacuumMap(body);
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, floorMap: out.floorMap, bim, replication: rep });
      }

      const bimFloorMapMatch = p.match(/^\/api\/bim\/floor-map\/(-?\d+)\.png$/);
      if (bimFloorMapMatch && req.method === "GET") {
        const filePath = bimEngine.getFloorMapFile(bimFloorMapMatch[1]);
        if (!filePath) return sendJson(res, 404, { ok: false, error: "Floor map image not found" });
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-cache" });
        return fs.createReadStream(filePath).pipe(res);
      }

      if (p === "/api/bim/align-floor" && req.method === "POST") {
        const body = await readJsonBody(req);
        bimEngine.alignFloor(body.floor, body);
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, bim, replication: rep });
      }

      if (p === "/api/bim/auto-align" && req.method === "POST") {
        const body = await readJsonBody(req);
        const resAuto = bimEngine.autoAlignFloor(body.floor || 2, body.refFloor || 1, body);
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, applied: resAuto.applied, bim, replication: rep });
      }

      if (p === "/api/bim/sync-devices" && req.method === "POST") {
        const resSync = bimEngine.syncOverviewDevices(buildCurrentOverview());
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, placed: resSync.placed, updated: resSync.updated, bim, replication: rep });
      }

      if (p === "/api/bim/fuse-room" && req.method === "POST") {
        const body = await readJsonBody(req);
        const resFuse = bimEngine.fuseWaymarkRoom(body);
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, addedOpenings: resFuse.addedOpenings, addedFurniture: resFuse.addedFurniture, bim, replication: rep });
      }

      if (p === "/api/bim/reset-layout" && req.method === "POST") {
        await readJsonBody(req).catch(() => ({}));
        const rfState = rfMapper.getState();
        bimEngine.resetLayoutFromSeed({
          overview: buildCurrentOverview(),
          networkMap: (rfState && rfState.networkMap) || null,
          mqttSnapshot: mqttClient.getSnapshot(),
        });
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, bim, replication: rep });
      }

      if (p === "/api/bim/space" && req.method === "PATCH") {
        const body = await readJsonBody(req);
        bimEngine.updateSpace(body.spaceId, body);
        if (body.resolve === true) {
          const rfState = rfMapper.getState();
          bimEngine.solveZigbeeMesh({
            networkMap: (rfState && rfState.networkMap) || null,
            overview: buildCurrentOverview(),
            mqttSnapshot: mqttClient.getSnapshot(),
          });
        }
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, bim, replication: rep });
      }

      if (p === "/api/bim/mesh" && req.method === "GET") {
        const bim = buildCurrentBim();
        const z2mBimDevices = (bim.devices || []).filter((d) => d && (d.source === "z2m" || d.category === "coordinator"));
        return sendJson(res, 200, { ok: true, mesh: bim.zigbeeMesh, devices: z2mBimDevices });
      }

      if (p === "/api/bim/mesh/solve" && req.method === "POST") {
        const body = await readJsonBody(req);
        const rfState = rfMapper.getState();
        const nm = body.networkMap || (rfState && rfState.networkMap) || null;
        const solveOut = bimEngine.solveZigbeeMesh({
          networkMap: nm,
          overview: buildCurrentOverview(),
          mqttSnapshot: mqttClient.getSnapshot(),
        });
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, mesh: solveOut.mesh, movements: solveOut.movements, bim, replication: rep });
      }

      if (p === "/api/bim/mesh/refresh" && req.method === "POST") {
        const pub = mqttClient.requestNetworkMap({ type: "raw", routes: false });
        return sendJson(res, pub && pub.ok ? 202 : 503, pub);
      }

      if (p === "/api/bim/device/pin" && req.method === "POST") {
        const body = await readJsonBody(req);
        const pinRes = bimEngine.pinDeviceAnchor(body);
        if (body.resolve !== false) {
          const rfState = rfMapper.getState();
          const nm = (rfState && rfState.networkMap) || null;
          if (nm) {
            bimEngine.solveZigbeeMesh({
              networkMap: nm,
              overview: buildCurrentOverview(),
              mqttSnapshot: mqttClient.getSnapshot(),
            });
          }
        }
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, device: pinRes.device, bim, replication: rep });
      }

      if (p === "/api/bim/furniture" && req.method === "POST") {
        const body = await readJsonBody(req);
        bimEngine.upsertFurniture(body.items || [], body);
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, bim, replication: rep });
      }

      if (p === "/api/bim/poke" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ov = buildCurrentOverview();
        let phoneUrl = body.phoneUrl ? String(body.phoneUrl).trim() : null;
        if (!phoneUrl && body.nodeId) {
          const cSnap = clusterClient.getSnapshot();
          const match = (cSnap.nodes || []).find((n) => (n.nodeId || n.id) === body.nodeId);
          if (match && (match.lanIp || match.tailscaleIp)) {
            phoneUrl = `http://${match.lanIp && match.lanIp !== "unknown" ? match.lanIp : match.tailscaleIp}:8080`;
          }
        }
        const pokeRes = await meshPoker.pokeNetwork({
          mode: body.mode || "both",
          phoneUrl,
          clusterToken: getClusterTokenSafe(),
          channel: Number(body.channel || 11) || 11,
          roomId: body.roomId || null,
          targetDevices: body.targetDevices || null,
          sweep: Boolean(body.sweep),
          mqttClient,
          overview: ov,
        });
        return sendJson(res, 200, pokeRes);
      }

      if (p === "/api/bim/recompute" && req.method === "POST") {
        bimEngine.recompute(buildCurrentOverview());
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, bim, replication: rep });
      }

      const bimDiffAcceptMatch = p.match(/^\/api\/bim\/diff\/([^/]+)\/accept$/);
      if (bimDiffAcceptMatch && req.method === "POST") {
        const diffRes = bimEngine.acceptDiff(decodeURIComponent(bimDiffAcceptMatch[1]));
        const bim = buildCurrentBim();
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, diff: diffRes.diff, bim });
      }

      const bimDiffDismissMatch = p.match(/^\/api\/bim\/diff\/([^/]+)\/dismiss$/);
      if (bimDiffDismissMatch && req.method === "POST") {
        const diffRes = bimEngine.dismissDiff(decodeURIComponent(bimDiffDismissMatch[1]));
        const bim = buildCurrentBim();
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, diff: diffRes.diff, bim });
      }

      if (p === "/api/bim/import-waymark" && req.method === "POST") {
        const body = await readJsonBody(req);
        const fpData = body.floorplan || (Array.isArray(body.items) ? body : floorplanStore.loadFloorplan(fpOpts));
        bimEngine.importWaymarkState(fpData, {
          sheetId: body.spreadsheetId || body.sheetId || fpData.spreadsheetId || "waymark-import",
          sheetTitle: body.sheetTitle || fpData.sheetTitle || "Waymark Import",
          floorOffset: body.floorOffset || 0,
          mergeMode: body.mergeMode || "merge",
        });
        const bim = buildCurrentBim();
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await bimEngineMod.replicateBimToPeers(bim, config);
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, bim, replication: rep });
      }

      if (p === "/api/bim/sync-waymark" && req.method === "POST") {
        const body = await readJsonBody(req);
        const exported = bimEngine.exportWaymarkPayload();
        const savedFp = floorplanStore.saveFloorplan(
          { ...floorplanStore.loadFloorplan(fpOpts), items: exported.floorplan.items },
          fpOpts
        );
        const merged = floorplanStore.mergeLiveStateOntoFloorplan(savedFp, buildCurrentOverview());
        broadcastSse("floorplan", { floorplan: merged });
        let sheetSync = null;
        if (body.pushSheet === true) {
          sheetSync = await tourManager.triggerWaymarkSync({
            direction: "push",
            spreadsheetId: body.spreadsheetId || savedFp.spreadsheetId,
            floorplan: savedFp,
            floorplanStore,
            model: body.model || null,
          });
        }
        return sendJson(res, sheetSync ? 202 : 200, {
          ok: true,
          floorplan: merged,
          sheetPayload: exported.sheetPayload,
          ...(sheetSync ? { sync: sheetSync } : {}),
        });
      }

      if (p === "/api/bim/analyze-keyframes" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await bimEngineMod.analyzeKeyframesWithAgy(buildCurrentBim(), {
          clusterAgentUrl: config.clusterAgentUrl,
          clusterToken: getClusterTokenSafe(),
          model: body.model || null,
        });
        return sendJson(res, 202, out);
      }

      if (p === "/api/bim/export.ifc" && req.method === "GET") {
        const ifcText = bimEngine.exportIfc4();
        res.writeHead(200, {
          "Content-Type": "application/x-step; charset=utf-8",
          "Content-Disposition": 'attachment; filename="pocketcloud-house-bim.ifc"',
          "Cache-Control": "no-store",
        });
        return res.end(ifcText);
      }

      if (p === "/api/bim/export.json" && req.method === "GET") {
        const jsonText = JSON.stringify(buildCurrentBim(), null, 2);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": 'attachment; filename="pocketcloud-house-bim.json"',
          "Cache-Control": "no-store",
        });
        return res.end(jsonText);
      }

      if (p === "/api/bim/sync" && req.method === "POST") {
        const expectedTok = (process.env.CLUSTER_TOKEN || "").trim();
        const providedTok = String(req.headers["x-cluster-token"] || "").trim();
        if (!expectedTok || !providedTok || !timingSafeMatch(providedTok, expectedTok)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized BIM sync" });
        }
        const body = await readJsonBody(req, MAX_CHUNK_BODY_BYTES);
        bimEngine.applySyncedState(body);
        const bim = buildCurrentBim();
        broadcastSse("bim", { bim });
        return sendJson(res, 200, { ok: true, synced: true, nodeId });
      }

      // ---------------- Video Tour Studio API ----------------

      if (p === "/api/tour/sessions" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, sessions: tourManager.listSessions() });
      }

      if (p === "/api/tour/sessions" && req.method === "POST") {
        const body = await readJsonBody(req);
        const sess = tourManager.createSession(body);
        return sendJson(res, 201, { ok: true, session: sess });
      }

      const tourRunStreamMatch = p.match(/^\/api\/tour\/run-stream\/([^/]+)$/);
      if (tourRunStreamMatch && req.method === "GET") {
        return tourManager.proxyAgyRunStream(decodeURIComponent(tourRunStreamMatch[1]), req, res);
      }

      const tourUploadChunkMatch = p.match(/^\/api\/tour\/sessions\/([^/]+)\/upload-chunk$/);
      if (tourUploadChunkMatch && req.method === "POST") {
        const sessId = decodeURIComponent(tourUploadChunkMatch[1]);
        const rawBuf = await readRawBody(req, MAX_CHUNK_BODY_BYTES);
        const meta = {
          uploadId: urlObj.searchParams.get("uploadId") || req.headers["x-upload-id"],
          filename: urlObj.searchParams.get("filename") || req.headers["x-filename"],
          mimeType: urlObj.searchParams.get("mimeType") || req.headers["content-type"],
          kind: urlObj.searchParams.get("kind") || req.headers["x-upload-kind"] || "video",
          chunkIndex: urlObj.searchParams.get("chunkIndex") || req.headers["x-chunk-index"] || "0",
          totalChunks: urlObj.searchParams.get("totalChunks") || req.headers["x-total-chunks"] || "1",
          totalSize: urlObj.searchParams.get("totalSize") || req.headers["x-total-size"],
          frameTimeSec: urlObj.searchParams.get("frameTimeSec") || req.headers["x-frame-time"],
        };
        const out = await tourManager.handleUploadChunk(sessId, meta, rawBuf);
        return sendJson(res, 200, out);
      }

      const tourUploadCompleteMatch = p.match(/^\/api\/tour\/sessions\/([^/]+)\/upload-complete$/);
      if (tourUploadCompleteMatch && req.method === "POST") {
        const sessId = decodeURIComponent(tourUploadCompleteMatch[1]);
        const body = await readJsonBody(req);
        const out = await tourManager.completeChunkedUpload(sessId, body);
        return sendJson(res, 200, out);
      }

      const tourRecMatch = p.match(/^\/api\/tour\/sessions\/([^/]+)\/recording$/);
      if (tourRecMatch && req.method === "POST") {
        const sessId = decodeURIComponent(tourRecMatch[1]);
        const body = await readJsonBody(req);
        if (body.action === "stop") {
          return sendJson(res, 200, { ok: true, session: tourManager.stopRecording(sessId) });
        }
        if (body.action === "waypoint") {
          const wpOut = tourManager.addWaypoint(sessId, body);
          return sendJson(res, 200, { ok: true, ...wpOut });
        }
        return sendJson(res, 200, { ok: true, session: tourManager.startRecording(sessId) });
      }

      const tourExtractMatch = p.match(/^\/api\/tour\/sessions\/([^/]+)\/extract$/);
      if (tourExtractMatch && req.method === "POST") {
        const sessId = decodeURIComponent(tourExtractMatch[1]);
        const body = await readJsonBody(req).catch(() => ({}));
        const out = await tourManager.startExtraction(sessId, {
          overview: buildCurrentOverview(),
          floorplan: floorplanStore.loadFloorplan(fpOpts),
          model: body.model || null,
        });
        return sendJson(res, 202, out);
      }

      const tourExtractionMatch = p.match(/^\/api\/tour\/sessions\/([^/]+)\/extraction$/);
      if (tourExtractionMatch && req.method === "POST") {
        const sessId = decodeURIComponent(tourExtractionMatch[1]);
        const body = await readJsonBody(req);
        const sess = tourManager.saveExtraction(sessId, body);
        broadcastSse("tours", { sessions: tourManager.listSessions(), updatedSessionId: sess.id });
        return sendJson(res, 200, { ok: true, session: sess });
      }

      const tourFetchExtMatch = p.match(/^\/api\/tour\/sessions\/([^/]+)\/fetch-extraction$/);
      if (tourFetchExtMatch && req.method === "POST") {
        const sessId = decodeURIComponent(tourFetchExtMatch[1]);
        const out = await tourManager.loadExtractionFromAgyHost(sessId);
        if (out.ok) broadcastSse("tours", { sessions: tourManager.listSessions(), updatedSessionId: sessId });
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      const tourApplyMatch = p.match(/^\/api\/tour\/sessions\/([^/]+)\/apply$/);
      if (tourApplyMatch && req.method === "POST") {
        const sessId = decodeURIComponent(tourApplyMatch[1]);
        const out = tourManager.applyExtraction(sessId, {
          floorplanStore,
          floorplanOpts: fpOpts,
          cfg: config,
        });
        const rep = opts.skipReplication
          ? { replicated: 0 }
          : await floorplanStore.replicateFloorplanToPeers(out.floorplan, config);
        const merged = floorplanStore.mergeLiveStateOntoFloorplan(out.floorplan, buildCurrentOverview());
        broadcastSse("floorplan", { floorplan: merged });
        return sendJson(res, 200, { ok: true, floorplan: merged, session: out.session, replication: rep });
      }

      const tourItemMatch = p.match(/^\/api\/tour\/sessions\/([^/]+)$/);
      if (tourItemMatch) {
        const sessId = decodeURIComponent(tourItemMatch[1]);
        if (req.method === "GET") {
          return sendJson(res, 200, { ok: true, session: tourManager.getSession(sessId) });
        }
        if (req.method === "DELETE") {
          return sendJson(res, 200, tourManager.deleteSession(sessId));
        }
      }

      // ---------------- Entities & Streams ----------------

      if (p === "/api/entities" && req.method === "GET") {
        const ov = buildCurrentOverview();
        const q = (urlObj.searchParams.get("q") || "").trim().toLowerCase();
        const domain = (urlObj.searchParams.get("domain") || "").trim().toLowerCase();
        const room = (urlObj.searchParams.get("room") || "").trim().toLowerCase();
        const source = (urlObj.searchParams.get("source") || "").trim().toLowerCase();
        const integration = (urlObj.searchParams.get("integration") || "").trim().toLowerCase();

        const items = [];
        for (const fl of ov.house.floors) {
          for (const r of fl.rooms) {
            for (const d of r.devices) {
              items.push({
                id: d.id,
                source: d.source,
                name: d.displayName || d.name,
                friendlyName: d.name,
                entityId: d.entityId || null,
                deviceId: d.deviceId || null,
                deviceName: d.deviceName || null,
                manufacturer: d.manufacturer || "",
                model: d.modelId || "",
                integration: d.integration || null,
                roomId: r.id,
                roomName: r.name,
                floorName: fl.name,
                domain: d.category,
                state: d.state,
                availability: d.availability,
                criticalWarning: d.criticalWarning,
              });
            }
          }
        }
        if (ov.homeAssistant.authenticated) {
          const haSnap = haClient.getSnapshot();
          for (const e of haSnap.entities) {
            const mappedRoomId = resolveRoomIdForName(e.friendlyName || e.deviceName || e.entityId, e.areaName);
            items.push({
              id: e.entityId,
              source: "ha",
              name: e.friendlyName,
              entityId: e.entityId,
              deviceId: e.deviceId || null,
              deviceName: e.deviceName || "",
              manufacturer: e.manufacturer || "",
              model: e.model || "",
              integration: e.integration || null,
              haAreaId: e.areaId || null,
              roomId: mappedRoomId,
              roomName: e.areaName || mappedRoomId,
              domain: e.domain,
              state: e.state,
              attributes: e.attributes,
            });
          }
        }

        const filtered = items.filter((item) => {
          if (source && item.source !== source) return false;
          if (domain && String(item.domain || "").toLowerCase() !== domain) return false;
          if (room && String(item.roomId || "").toLowerCase() !== room) return false;
          if (integration && String(item.integration || "").toLowerCase() !== integration) return false;
          if (q) {
            const hay = `${item.name || ""} ${item.friendlyName || ""} ${item.id || ""} ${item.entityId || ""} ${item.deviceName || ""} ${item.manufacturer || ""} ${item.model || ""} ${item.integration || ""} ${item.roomName || ""} ${item.domain || ""}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        return sendJson(res, 200, { total: filtered.length, items: filtered.slice(0, 400) });
      }

      if (p === "/api/ha/devices" && req.method === "GET") {
        const ov = buildCurrentOverview();
        const ha = ov.homeAssistant || {};
        const q = (urlObj.searchParams.get("q") || "").trim().toLowerCase();
        const room = (urlObj.searchParams.get("room") || "").trim().toLowerCase();
        const integration = (urlObj.searchParams.get("integration") || "").trim().toLowerCase();
        const domain = (urlObj.searchParams.get("domain") || "").trim().toLowerCase();

        const allDevices = Array.isArray(ha.devices) ? ha.devices : [];
        const filtered = allDevices.filter((d) => {
          if (room && String(d.roomId || "").toLowerCase() !== room) return false;
          if (integration && String(d.integration || "").toLowerCase() !== integration) return false;
          if (domain && !(Array.isArray(d.domains) && d.domains.some((dm) => String(dm).toLowerCase() === domain))) {
            return false;
          }
          if (q) {
            const hay = `${d.displayName || ""} ${d.name || ""} ${d.manufacturer || ""} ${d.model || ""} ${d.integration || ""} ${d.areaName || ""} ${d.roomId || ""} ${(d.entityIds || []).join(" ")}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        return sendJson(res, 200, {
          ok: true,
          reachable: Boolean(ha.reachable),
          authenticated: Boolean(ha.authenticated),
          entityCount: ha.entityCount || 0,
          totalDevices: allDevices.length,
          deviceCount: filtered.length,
          integrations: ha.integrations || [],
          areas: ha.areas || [],
          devices: filtered.slice(0, 400),
        });
      }

      if (p === "/api/control" && req.method === "POST") {
        const body = await readJsonBody(req);
        const rawTarget = String(body.target || body.entityId || body.name || body.device || "").trim();
        if (!rawTarget) {
          return sendJson(res, 400, { ok: false, error: "Missing target device or entity" });
        }

        const requestedSource = body.source ? String(body.source).trim().toLowerCase() : "";
        const mqSnap = mqttClient.getSnapshot();
        const haSnap = haClient.getSnapshot();
        const looksLikeHaEntityId = /^[a-z0-9_]+\.[a-z0-9_]+$/i.test(rawTarget.replace(/^ha:/i, ""));

        const z2mNames = [
          ...((mqSnap && mqSnap.devices) || []).map((d) => d && d.friendlyName).filter(Boolean),
          ...((mqSnap && mqSnap.groups) || []).map((g) => g && g.friendlyName).filter(Boolean),
        ];
        const exactZ2m =
          requestedSource !== "ha" && requestedSource !== "ble-bridge" && requestedSource !== "tuya-bridge" && requestedSource !== "wyze-bridge" && !rawTarget.startsWith("ha:") && !looksLikeHaEntityId
            ? z2mNames.find((n) => n.trim().toLowerCase() === rawTarget.toLowerCase()) || null
            : null;

        const exactWyze = findWyzeLightMatch(wyzeBridgeClient.getSnapshot(), rawTarget, requestedSource);
        if (exactWyze && (requestedSource === "wyze-bridge" || !exactZ2m)) {
          const nextState = body.state ? String(body.state).toUpperCase() : "TOGGLE";
          const out = await wyzeBridgeClient.setSpotlight(exactWyze.camera || exactWyze.id, nextState);
          if (out.ok) {
            invalidateOverviewCache();
            scheduleLightsBroadcast();
          }
          return sendJson(res, out.ok ? 200 : out.status || 503, { ...out, source: "wyze-bridge", target: exactWyze.id, name: exactWyze.name });
        }

        const exactTuya = findTuyaLightMatch(mqSnap, rawTarget, requestedSource);
        if (exactTuya && (requestedSource === "tuya-bridge" || !exactZ2m)) {
          const payload = buildTuyaLightPayload({ ...body, source: "home-hub" });
          if (!payload.state) {
            return sendJson(res, 400, { ok: false, error: "Missing control state or payload" });
          }
          const pub = mqttClient.setTuyaLight(exactTuya.id, payload);
          if (pub.ok) {
            invalidateOverviewCache();
            scheduleLightsBroadcast();
          }
          return sendJson(res, pub.ok ? 200 : 503, { ...pub, source: "tuya-bridge", target: exactTuya.id, payload });
        }

        const bleList = (mqSnap && Array.isArray(mqSnap.bleLights)) ? mqSnap.bleLights : [];
        const cleanBleTarget = rawTarget.replace(/^ble-bridge:/i, "").trim().toLowerCase();
        const exactBle =
          requestedSource !== "ha" && requestedSource !== "z2m" && !rawTarget.startsWith("ha:") && !looksLikeHaEntityId
            ? bleList.find(
                (b) =>
                  b &&
                  (String(b.id || "").toLowerCase() === cleanBleTarget ||
                    String(b.name || "").trim().toLowerCase() === cleanBleTarget)
              ) || null
            : null;

        if (exactBle && (requestedSource === "ble-bridge" || !exactZ2m)) {
          const normState = body.state ? String(body.state).toUpperCase() : "";
          const rgb = parseColorInput(body);
          const reqEffect = typeof body.effect === "string" && body.effect.trim() ? body.effect.trim() : null;
          const payload = { source: "home-hub" };
          if (normState) payload.state = normState;
          else if (rgb || reqEffect || typeof body.brightness === "number" || typeof body.brightnessPct === "number") {
            payload.state = "ON";
          }
          if (typeof body.brightnessPct === "number" && Number.isFinite(body.brightnessPct)) {
            payload.brightnessPct = Math.max(1, Math.min(100, Math.round(body.brightnessPct)));
          } else if (typeof body.brightness === "number" && Number.isFinite(body.brightness)) {
            payload.brightness = Math.max(1, Math.min(255, Math.round(body.brightness)));
          }
          if (rgb) payload.color = { r: rgb[0], g: rgb[1], b: rgb[2] };
          if (reqEffect) payload.effect = reqEffect;
          if (!payload.state) {
            return sendJson(res, 400, { ok: false, error: "Missing control state or payload" });
          }
          const pub = mqttClient.setBleLight(exactBle.id, payload);
          if (pub.ok) {
            invalidateOverviewCache();
            scheduleLightsBroadcast();
          }
          return sendJson(res, pub.ok ? 200 : 503, { ...pub, source: "ble-bridge", target: exactBle.id, payload });
        }

        let haResolved = null;
        if (requestedSource === "ha" || rawTarget.startsWith("ha:") || looksLikeHaEntityId || !exactZ2m) {
          if (haSnap && haSnap.authenticated) {
            haResolved = resolveHaEntityTarget(rawTarget, haSnap);
          }
        }

        if (requestedSource !== "z2m" && haResolved && haResolved.match && (requestedSource === "ha" || rawTarget.startsWith("ha:") || looksLikeHaEntityId || !exactZ2m)) {
          const entity = haResolved.match;
          const inv = buildHaServiceInvocation(entity, body);
          const critMsg = isCriticalDevice(entity.entityId) || isCriticalDevice(entity.friendlyName);
          const isPowerOff =
            ["turn_off", "toggle"].includes(String(inv.service || "").toLowerCase()) ||
            String(inv.domain || "").toLowerCase() === "switch";
          if (critMsg && isPowerOff && body.confirmCritical !== true) {
            return sendJson(res, 409, {
              ok: false,
              requiresConfirmation: true,
              source: "ha",
              target: entity.entityId,
              warning: critMsg,
            });
          }
          const result = await haClient.callService(inv.domain, inv.service, inv.data);
          if (result.ok) invalidateOverviewCache();
          return sendJson(res, result.ok ? 200 : result.status || 502, {
            ...result,
            source: "ha",
            target: entity.entityId,
            friendlyName: entity.friendlyName,
            domain: inv.domain,
            service: inv.service,
            data: inv.data,
          });
        }

        if (exactZ2m && requestedSource !== "ha") {
          const critMsg = isCriticalDevice(exactZ2m.trim());
          const normState = body.state ? String(body.state).toUpperCase() : "";
          const rgb = parseColorInput(body);
          const payload = body.payload && typeof body.payload === "object" ? { ...body.payload } : {};
          if (normState) payload.state = normState;
          else if (!payload.state && (rgb || typeof body.brightness === "number" || typeof body.brightnessPct === "number" || typeof body.colorTemp === "number")) {
            payload.state = "ON";
          }
          if (typeof body.brightness === "number" && Number.isFinite(body.brightness)) {
            payload.brightness = Math.max(1, Math.min(254, Math.round(body.brightness)));
          } else if (typeof body.brightnessPct === "number" && Number.isFinite(body.brightnessPct)) {
            payload.brightness = pctToBrightness(body.brightnessPct);
          }
          if (typeof body.colorTemp === "number" && Number.isFinite(body.colorTemp)) {
            payload.color_temp = Math.round(body.colorTemp);
          }
          if (rgb) payload.color = { r: rgb[0], g: rgb[1], b: rgb[2] };

          if (!Object.keys(payload).length) {
            return sendJson(res, 400, { ok: false, error: "Missing control state or payload" });
          }
          const isTurningOff =
            String(payload.state || "").toUpperCase() === "OFF" ||
            String(payload.state || "").toUpperCase() === "TOGGLE";
          if (critMsg && isTurningOff && body.confirmCritical !== true) {
            return sendJson(res, 409, {
              ok: false,
              requiresConfirmation: true,
              source: "z2m",
              target: exactZ2m,
              warning: critMsg,
            });
          }
          const pub = mqttClient.setZ2m(exactZ2m, payload);
          if (pub.ok) invalidateOverviewCache();
          return sendJson(res, pub.ok ? 200 : 503, { ...pub, source: "z2m", target: exactZ2m, payload });
        }

        if (haResolved && haResolved.matches && haResolved.matches.length > 1) {
          return sendJson(res, 400, {
            ok: false,
            error: `Ambiguous target '${rawTarget}' matched ${haResolved.matches.length} Home Assistant entities`,
            matches: haResolved.matches.map((e) => ({
              entityId: e.entityId,
              friendlyName: e.friendlyName,
              domain: e.domain,
              manufacturer: e.manufacturer || "",
              areaName: e.areaName || null,
            })),
          });
        }

        return sendJson(res, 404, {
          ok: false,
          error: `Device or entity '${rawTarget}' not found in Zigbee2MQTT or Home Assistant`,
        });
      }

      if (p === "/api/stream" && req.method === "GET") {
        attachSseClient(sseClients, req, res, [
          `event: snapshot\ndata: ${JSON.stringify(buildCurrentOverview())}\n\n`,
          `event: floorplan\ndata: ${JSON.stringify({ floorplan: buildCurrentFloorplan() })}\n\n`,
          `event: rfmap\ndata: ${JSON.stringify({ rfMap: buildCurrentRfMap() })}\n\n`,
        ]);
        return;
      }

      if (p === "/api/z2m/control" && req.method === "POST") {
        const body = await readJsonBody(req);
        const target = resolveZ2mTargetName(body.target || body.name || "", mqttClient.getSnapshot());
        const payload = body.payload && typeof body.payload === "object" ? { ...body.payload } : {};
        if (!target) return sendJson(res, 400, { ok: false, error: "Missing target device or group name" });
        if (!Object.keys(payload).length) return sendJson(res, 400, { ok: false, error: "Missing payload object" });

        const critMsg = isCriticalDevice(target.trim());
        const isTurningOff =
          String(payload.state || "").toUpperCase() === "OFF" ||
          String(payload.state || "").toUpperCase() === "TOGGLE";
        if (critMsg && isTurningOff && body.confirmCritical !== true) {
          return sendJson(res, 409, {
            ok: false,
            requiresConfirmation: true,
            target,
            warning: critMsg,
          });
        }

        const pub = mqttClient.setZ2m(target, payload);
        return sendJson(res, pub.ok ? 200 : 503, pub);
      }

      if (p === "/api/media" && req.method === "GET") {
        const mq = mqttClient.getSnapshot();
        return sendJson(res, 200, {
          ok: true,
          media: mq.media || { sessions: [], targets: [], recentProgress: [] },
          clusterApps: mq.clusterApps || [],
        });
      }

      if (p === "/api/cmd/execute" && req.method === "POST") {
        const body = await readJsonBody(req);
        return cmdProvider.handleHttpExecute(req, res, body);
      }

      if (p === "/api/cmd/catalog" && req.method === "GET") {
        if (commandClient) {
          try {
            const cat = await commandClient.getCatalog({
              domain: urlObj.searchParams.get("domain") || "",
              surface: urlObj.searchParams.get("surface") || "home-hub",
              q: urlObj.searchParams.get("q") || "",
            });
            if (cat && cat.ok) return sendJson(res, 200, cat);
          } catch {}
        }
        return sendJson(res, 200, {
          ok: true,
          providers: [cmdProvider.manifest],
          actions: cmdProvider.manifest.actions,
          groups: [],
        });
      }

      if (p === "/api/cmd/dispatch" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (commandClient) {
          try {
            const disp = await commandClient.dispatch(body);
            if (disp && typeof disp === "object") {
              return sendJson(res, disp.httpStatus || (disp.requiresConfirmation ? 409 : disp.policyDenied ? 403 : disp.ok ? 200 : 502), disp);
            }
          } catch {}
        }
        const localRes = await cmdProvider.execute({ ...body, source: { surface: "home-hub", ...(body.source || {}) } });
        return sendJson(res, localRes.statusCode || 200, localRes.reply);
      }

      if (p === "/api/media/control" && req.method === "POST") {
        const body = await readJsonBody(req);
        const action = String(body.action || "").trim();
        const ALLOWED_ACTIONS = new Set([
          "play",
          "pause",
          "resume",
          "toggle",
          "stop",
          "stop-all",
          "seek",
          "chapter",
          "volume",
          "mute",
          "switch-target",
        ]);
        if (!ALLOWED_ACTIONS.has(action)) {
          return sendJson(res, 400, { ok: false, error: `Unsupported media action '${action}'` });
        }
        let scope = null;
        if (body.sessionId) scope = `session/${body.sessionId}`;
        else if (body.targetId && action !== "play") scope = `target/${body.targetId}`;
        else if (body.provider) scope = String(body.provider);
        if (!scope) {
          return sendJson(res, 400, { ok: false, error: "Missing sessionId, targetId, or provider" });
        }
        const params = {
          ...(body.params && typeof body.params === "object" ? body.params : {}),
          targetId: body.targetId || (body.params && body.params.targetId) || undefined,
          actor: "user",
        };
        if (commandClient) {
          try {
            const busActionId = action === "play" ? "media.play" : action === "switch-target" ? "media.switch_target" : "media.control";
            const disp = await commandClient.dispatch({
              actionId: busActionId,
              params: { ...params, action, scope, sessionId: body.sessionId, provider: body.provider },
              source: { surface: "home-hub" },
            });
            if (disp && disp.ok) return sendJson(res, 200, disp);
          } catch {}
        }
        const pub = mqttClient.sendMediaCommand({ scope, action, params });
        return sendJson(res, pub.ok ? 200 : 503, pub);
      }

      if (p === "/api/gamepad" && req.method === "GET") {
        const mq = mqttClient.getSnapshot();
        return sendJson(res, 200, {
          ok: true,
          gamepad: mq.gamepad || { route: null, nodes: [] },
        });
      }

      if (p === "/api/gamepad/route" && req.method === "POST") {
        const body = await readJsonBody(req);
        const targetId = String(body.targetId || "").trim();
        if (!targetId) {
          return sendJson(res, 400, { ok: false, error: "Missing targetId" });
        }
        if (commandClient) {
          try {
            const disp = await commandClient.dispatch({
              actionId: "gamepad.route",
              params: { targetId, actor: body.actor || "home-hub" },
              source: { surface: "home-hub" },
            });
            if (disp && disp.ok) return sendJson(res, 200, { ...disp, targetId });
          } catch {}
        }
        const pub = mqttClient.sendGamepadCommand({
          action: "route",
          params: { targetId, actor: body.actor || "home-hub" },
        });
        return sendJson(res, pub.ok ? 200 : 503, { ...pub, targetId });
      }

      if (p === "/api/gamepad/mode" && req.method === "POST") {
        const body = await readJsonBody(req);
        const mode = String(body.mode || "").trim().toLowerCase();
        if (mode !== "auto" && mode !== "manual") {
          return sendJson(res, 400, { ok: false, error: "Invalid mode (must be 'auto' or 'manual')" });
        }
        if (commandClient) {
          try {
            const disp = await commandClient.dispatch({
              actionId: "gamepad.mode",
              params: { mode, actor: body.actor || "home-hub" },
              source: { surface: "home-hub" },
            });
            if (disp && disp.ok) return sendJson(res, 200, { ...disp, mode });
          } catch {}
        }
        const pub = mqttClient.sendGamepadCommand({
          action: "mode",
          params: { mode, actor: body.actor || "home-hub" },
        });
        return sendJson(res, pub.ok ? 200 : 503, { ...pub, mode });
      }

      if (p === "/api/z2m/room-lights" && req.method === "POST") {
        const body = await readJsonBody(req);
        const roomId = body.roomId ? String(body.roomId) : null;
        const floorId = body.floorId ? String(body.floorId) : null;
        const state = String(body.state || "OFF").toUpperCase() === "ON" ? "ON" : "OFF";
        const brightness = typeof body.brightness === "number" ? Math.min(254, Math.max(1, Math.round(body.brightness))) : undefined;
        const colorTemp = typeof body.colorTemp === "number" && Number.isFinite(body.colorTemp) ? Math.round(body.colorTemp) : undefined;
        const rgbColor = parseColorInput(body);
        const includeStale = body.includeStale === true;
        const pl = { state };
        if (state === "ON") {
          if (brightness !== undefined) pl.brightness = brightness;
          if (colorTemp !== undefined) pl.color_temp = colorTemp;
          if (rgbColor) pl.color = { r: rgbColor[0], g: rgbColor[1], b: rgbColor[2] };
        }

        const ov = buildCurrentOverview();
        const mqSnap = mqttClient.getSnapshot();
        const liveGroups = (mqSnap && mqSnap.groups) || [];
        const coveredNames = new Set();
        const results = [];
        const targets = [];

        for (const fl of ov.house.floors) {
          if (floorId && fl.id !== floorId) continue;
          for (const r of fl.rooms) {
            if (roomId && r.id !== roomId) continue;
            const roomGroupNames = ROOM_Z2M_GROUPS[r.id] || [];
            for (const gHint of roomGroupNames) {
              const matched = liveGroups.find(
                (g) => g && g.friendlyName && g.friendlyName.trim().toLowerCase() === gHint.trim().toLowerCase()
              );
              if (matched && Array.isArray(matched.members) && matched.members.length > 0) {
                results.push({ name: matched.friendlyName, group: true, ...mqttClient.setZ2m(matched.friendlyName, pl) });
                for (const m of matched.members) {
                  coveredNames.add(String(m));
                  coveredNames.add(String(m).trim().toLowerCase());
                }
              }
            }
            for (const d of r.devices) {
              if (d.category === "light") targets.push(d);
            }
          }
        }

        let unicastCount = 0;
        const nowMs = Date.now();
        for (const d of targets) {
          if (d.source === "z2m") {
            if (coveredNames.has(d.name) || coveredNames.has(String(d.name || "").trim().toLowerCase())) {
              continue;
            }
            if (!includeStale && d.state && d.state.last_seen) {
              const lsMs = Date.parse(d.state.last_seen);
              if (Number.isFinite(lsMs) && nowMs - lsMs > STALE_Z2M_DEVICE_MS) {
                results.push({ name: d.name, ok: true, skipped: "stale" });
                continue;
              }
            }
            if (unicastCount > 0) {
              await new Promise((resolve) => setTimeout(resolve, 120));
            }
            unicastCount += 1;
            results.push({ name: d.name, ...mqttClient.setZ2m(d.name, pl) });
          } else if (d.source === "ha" && d.entityId) {
            const svc = state === "ON" ? "turn_on" : "turn_off";
            const data = { entity_id: d.entityId };
            if (state === "ON") {
              if (brightness !== undefined) data.brightness = brightness;
              if (colorTemp !== undefined) data.color_temp = colorTemp;
              if (rgbColor) data.rgb_color = rgbColor;
            }
            results.push({ name: d.name, ...(await haClient.callService("light", svc, data)) });
          }
        }
        return sendJson(res, 200, { ok: true, count: results.length, state, results });
      }

      if (p === "/api/z2m/lock-all" && req.method === "POST") {
        const results = DOOR_LOCK_NAMES.map((name) => ({
          name,
          ...mqttClient.setZ2m(name, { state: "LOCK" }),
        }));
        return sendJson(res, results.every((r) => r.ok) ? 200 : 503, {
          ok: results.every((r) => r.ok),
          results,
        });
      }

      if (p === "/api/z2m/permit-join" && req.method === "POST") {
        const body = await readJsonBody(req);
        const enabled = body.enabled !== false;
        const time = enabled ? Math.min(Math.max(parseInt(body.time || "60", 10) || 60, 10), 254) : 0;
        const pub = mqttClient.bridgeRequest("permit_join", { value: enabled, time });
        return sendJson(res, pub.ok ? 200 : 503, { ...pub, enabled, time });
      }

      if (p === "/api/ha/service" && req.method === "POST") {
        const body = await readJsonBody(req);
        const { domain, service, data = {}, confirmCritical = false } = body;
        const entityId = String(data.entity_id || "");
        const st = entityId ? haClient.getState(entityId) : null;
        const critMsg =
          isCriticalDevice(entityId) ||
          (st && st.attributes && st.attributes.friendly_name ? isCriticalDevice(st.attributes.friendly_name) : null);
        const isPowerOff =
          ["turn_off", "toggle"].includes(String(service || "").toLowerCase()) ||
          String(domain || "").toLowerCase() === "switch";
        if (critMsg && isPowerOff && !confirmCritical) {
          return sendJson(res, 409, {
            ok: false,
            requiresConfirmation: true,
            target: entityId,
            warning: critMsg,
          });
        }
        const result = await haClient.callService(domain, service, data);
        if (result.ok) invalidateOverviewCache();
        return sendJson(res, result.ok ? 200 : result.status || 500, result);
      }

      const haCamMatch = p.match(/^\/api\/ha\/camera\/([^/]+)$/);
      if (haCamMatch && req.method === "GET") {
        return haClient.proxyCamera(decodeURIComponent(haCamMatch[1]), res);
      }

      const haHistMatch = p.match(/^\/api\/ha\/history\/([^/]+)$/);
      if (haHistMatch && req.method === "GET") {
        const hrs = parseInt(urlObj.searchParams.get("hours") || "24", 10) || 24;
        const out = await haClient.getHistory(decodeURIComponent(haHistMatch[1]), hrs);
        return sendJson(res, out.ok ? 200 : 502, out);
      }

      const frSnapMatch = p.match(/^\/api\/frigate\/camera\/([^/]+)\/latest\.jpg$/);
      if (frSnapMatch && req.method === "GET") {
        return frigateClient.proxyCameraSnapshot(decodeURIComponent(frSnapMatch[1]), urlObj.search, res);
      }

      const frStreamMatch = p.match(/^\/api\/frigate\/camera\/([^/]+)\/stream\.mp4$/);
      if (frStreamMatch && req.method === "GET") {
        return frigateClient.proxyCameraStream(
          decodeURIComponent(frStreamMatch[1]),
          urlObj.searchParams.get("src"),
          req,
          res
        );
      }

      const frPtzMatch = p.match(/^\/api\/frigate\/camera\/([^/]+)\/ptz$/);
      if (frPtzMatch && req.method === "GET") {
        const out = await cameraPtzClient.refreshStatus(decodeURIComponent(frPtzMatch[1]));
        return sendJson(res, out.ok ? 200 : 502, out);
      }
      if (frPtzMatch && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await cameraPtzClient.execute(decodeURIComponent(frPtzMatch[1]), body || {});
        if (out.ok) scheduleOverviewBroadcast();
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      const frEventAssetMatch = p.match(/^\/api\/frigate\/events\/([^/]+)\/(thumbnail\.jpg|snapshot\.jpg|clip\.mp4)$/);
      if (frEventAssetMatch && req.method === "GET") {
        return frigateClient.proxyEventAsset(decodeURIComponent(frEventAssetMatch[1]), frEventAssetMatch[2], res);
      }

      if (p === "/api/frigate/events" && req.method === "GET") {
        const snap = frigateClient.getSnapshot();
        return sendJson(res, 200, {
          ok: snap.reachable,
          events: snap.events,
          summary: snap.eventSummary,
          reviews: snap.reviews,
        });
      }

      const frCamSetMatch = p.match(/^\/api\/frigate\/camera\/([^/]+)\/setting$/);
      if (frCamSetMatch && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await frigateClient.toggleCameraSetting(
          decodeURIComponent(frCamSetMatch[1]),
          body.setting,
          Boolean(body.enabled),
          { haClient, mqttClient }
        );
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      const frCamSpotMatch = p.match(/^\/api\/frigate\/camera\/([^/]+)\/spotlight$/);
      if (frCamSpotMatch && req.method === "POST") {
        const camName = decodeURIComponent(frCamSpotMatch[1]);
        const body = await readJsonBody(req).catch(() => ({}));
        const desired = body && body.state !== undefined ? body.state : "TOGGLE";
        const out = await wyzeBridgeClient.setSpotlight(camName, desired);
        if (out.ok) {
          invalidateOverviewCache();
          scheduleLightsBroadcast();
          scheduleOverviewBroadcast();
        }
        return sendJson(res, out.ok ? 200 : out.status || 502, out);
      }

      // ---------------- Google Mesh WiFi & Pipeline Optimization API ----------------

      if (p === "/api/wifi" && req.method === "GET") {
        const ov = buildCurrentOverview();
        return sendJson(res, 200, {
          ok: true,
          wifi: ov.wifi,
          config: {
            wifiRootIp: config.wifiRootIp,
            wifiPuckIps: config.wifiPuckIps,
            wifiPuckMeta: config.wifiPuckMeta,
            hasGoogleWifiToken: Boolean(config.googleWifiRefreshToken),
          },
        });
      }

      if (p === "/api/wifi/refresh" && req.method === "POST") {
        await googleWifiClient.refresh();
        invalidateOverviewCache();
        scheduleOverviewBroadcast();
        return sendJson(res, 200, { ok: true, wifi: buildCurrentOverview().wifi });
      }

      if (p === "/api/wifi/discover" && req.method === "POST") {
        const body = await readJsonBody(req);
        const disc = await googleWifiClient.discoverPucks({
          subnetPrefix: body.subnetPrefix || null,
          rangeStart: body.rangeStart || 1,
          rangeEnd: body.rangeEnd || 254,
        });
        const rootFound = (disc.pucks || []).find((x) => x.online && x.groupRole === "root");
        const patch = {
          wifiPuckIps: disc.puckIps,
          ...(rootFound ? { wifiRootIp: rootFound.ip } : {}),
        };
        config = saveConfig(patch, opts.configPath);
        if (!opts.skipReplication) await replicateConfigToPeers(patch, config);
        invalidateOverviewCache();
        scheduleOverviewBroadcast();
        return sendJson(res, 200, {
          ok: true,
          discoveredIps: disc.discoveredIps,
          wifi: buildCurrentOverview().wifi,
        });
      }

      if (p === "/api/wifi/puck-meta" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ip = String(body.ip || "").trim();
        if (!ip || !/^[a-zA-Z0-9._-]+$/.test(ip)) {
          return sendJson(res, 400, { ok: false, error: "Valid puck ip is required" });
        }
        const entry = {};
        if (typeof body.name === "string" && body.name.trim()) entry.name = body.name.trim().slice(0, 64);
        if (body.roomId !== undefined) entry.roomId = body.roomId ? String(body.roomId).trim() : null;
        if (typeof body.bssidPrefix === "string" && body.bssidPrefix.trim()) entry.bssidPrefix = body.bssidPrefix.trim().toLowerCase();
        if (body.chan24 !== undefined) entry.chan24 = body.chan24;
        if (body.chan5 !== undefined) entry.chan5 = body.chan5;
        const patch = { wifiPuckMeta: { [ip]: entry } };
        config = saveConfig(patch, opts.configPath);
        googleWifiClient.updateConfig({
          rootIp: config.wifiRootIp,
          puckIps: config.wifiPuckIps,
          puckMeta: config.wifiPuckMeta,
          refreshToken: config.googleWifiRefreshToken,
        });
        if (!opts.skipReplication) await replicateConfigToPeers(patch, config);
        invalidateOverviewCache();
        scheduleOverviewBroadcast();
        return sendJson(res, 200, { ok: true, wifi: buildCurrentOverview().wifi });
      }

      if (p === "/api/wifi/cloud/action" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await googleWifiClient.runCloudAction(body);
        if (out.ok) {
          invalidateOverviewCache();
          scheduleOverviewBroadcast();
        }
        return sendJson(res, out.ok ? 200 : out.status || 400, out);
      }

      if (p === "/api/config" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, config: getPublicConfig(config) });
      }

      if (p === "/api/config" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (body.testHa) {
          const targetHaUrl = String(body.haUrl || config.haUrl || "").trim();
          const urlChanged = Boolean(body.haUrl && targetHaUrl !== String(config.haUrl || "").trim());
          const candidateToken = body.haToken || (urlChanged ? "" : config.haToken);
          const testRes = await haClient.testConnection(targetHaUrl, candidateToken);
          if (!testRes.ok) {
            return sendJson(res, 400, { ok: false, testResult: testRes, error: testRes.error });
          }
          if (body.testOnly) {
            return sendJson(res, 200, { ok: true, testResult: testRes });
          }
        }
        config = saveConfig(body, opts.configPath);
        haClient.updateConfig({ url: config.haUrl, fallbackUrl: config.haFallbackUrl, token: config.haToken });
        frigateClient.updateConfig({ url: config.frigateUrl, fallbackUrl: config.frigateFallbackUrl });
        wyzeBridgeClient.updateConfig({ url: config.wyzeBridgeUrl, fallbackUrl: config.wyzeBridgeFallbackUrl });
        mqttClient.updateHost(config.mqttHost, config.mqttFallbackHost, config.mqttPort);
        googleWifiClient.updateConfig({
          rootIp: config.wifiRootIp,
          puckIps: config.wifiPuckIps,
          puckMeta: config.wifiPuckMeta,
          refreshToken: config.googleWifiRefreshToken,
        });
        const rep = opts.skipReplication ? { replicated: 0 } : await replicateConfigToPeers(body, config);
        scheduleOverviewBroadcast();
        return sendJson(res, 200, {
          ok: true,
          config: getPublicConfig(config),
          replication: rep,
        });
      }

      if (p === "/api/config/sync" && req.method === "POST") {
        const expectedTok = (process.env.CLUSTER_TOKEN || "").trim();
        const providedTok = String(req.headers["x-cluster-token"] || "").trim();
        if (!expectedTok || !providedTok || !timingSafeMatch(providedTok, expectedTok)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized config sync" });
        }
        const body = await readJsonBody(req);
        config = saveConfig(body, opts.configPath);
        haClient.updateConfig({ url: config.haUrl, fallbackUrl: config.haFallbackUrl, token: config.haToken });
        frigateClient.updateConfig({ url: config.frigateUrl, fallbackUrl: config.frigateFallbackUrl });
        wyzeBridgeClient.updateConfig({ url: config.wyzeBridgeUrl, fallbackUrl: config.wyzeBridgeFallbackUrl });
        mqttClient.updateHost(config.mqttHost, config.mqttFallbackHost, config.mqttPort);
        googleWifiClient.updateConfig({
          rootIp: config.wifiRootIp,
          puckIps: config.wifiPuckIps,
          puckMeta: config.wifiPuckMeta,
          refreshToken: config.googleWifiRefreshToken,
        });
        scheduleOverviewBroadcast();
        return sendJson(res, 200, { ok: true, synced: true, nodeId });
      }

      if (req.method === "GET") {
        return serveStatic(p, res, req);
      }

      return sendJson(res, 404, { error: `Not found: ${req.method} ${p}` });
    } catch (err) {
      const status = err.statusCode || 500;
      return sendJson(res, status, { ok: false, error: err.message || "Internal error" });
    }
  });

  function start() {
    mqttClient.start();
    if (bus && typeof bus.start === "function") bus.start();
    cmdProvider.start();
    haClient.start();
    frigateClient.start();
    if (!opts.disablePollers && (config.wyzeBridgeUrl || config.wyzeBridgeFallbackUrl)) {
      wyzeBridgeClient.start();
    }
    cameraPtzClient.start();
    clusterClient.start();
    if (!opts.disableWifiPolling) googleWifiClient.start();
    const port = opts.port !== undefined ? opts.port : config.port;
    return new Promise((resolve) => {
      server.listen(port, "0.0.0.0", () => {
        const addr = server.address();
        console.log(`[home-hub] listening on http://0.0.0.0:${addr.port}${basePath}/ (node=${nodeId})`);
        resolve(addr);
      });
    });
  }

  function stop() {
    if (broadcastTimer) clearTimeout(broadcastTimer);
    if (lightsBroadcastTimer) clearTimeout(lightsBroadcastTimer);
    for (const r of sseClients) {
      try {
        r.end();
      } catch {}
    }
    sseClients.clear();
    for (const r of lightsSseClients) {
      try {
        r.end();
      } catch {}
    }
    lightsSseClients.clear();
    cmdProvider.stop();
    if (bus && typeof bus.stop === "function") bus.stop();
    mqttClient.stop();
    haClient.stop();
    frigateClient.stop();
    wyzeBridgeClient.stop();
    cameraPtzClient.stop();
    clusterClient.stop();
    googleWifiClient.stop();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    start,
    stop,
    cmdProvider,
    getConfig: () => getPublicConfig(config),
    buildCurrentOverview,
    buildCurrentFloorplan,
    buildCurrentRfMap,
    buildCurrentBim,
    tourManager,
    rfMapper,
    bimEngine,
    googleWifiClient,
  };
}

if (require.main === module) {
  const app = createHomeHubApp();
  app.start().catch((err) => {
    console.error("[home-hub] fatal:", err);
    process.exit(1);
  });
}

module.exports = { createHomeHubApp, parseColorInput, resolveHaEntityTarget, buildHaServiceInvocation };
