"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { loadShared } = require("./lib/shared-loader");
const appKit = loadShared("app-kit");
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
const { createClusterClient } = require("./lib/cluster-client");
const { createGoogleWifiClient } = require("./lib/google-wifi-client");
const {
  FLOORS,
  ROOMS,
  DOOR_LOCK_NAMES,
  isCriticalDevice,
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

  const frigateClient = opts.frigateClient || createFrigateClient({
    url: config.frigateUrl,
    fallbackUrl: config.frigateFallbackUrl,
    onUpdate: () => scheduleOverviewBroadcast(),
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
    cachedOverview = buildUnifiedOverview({
      mqtt: mqttClient.getSnapshot(),
      ha: haClient.getSnapshot(),
      frigate: frigateClient.getSnapshot(),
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
        const hasExplicitState = Boolean(body.state);
        let reqState = hasExplicitState ? String(body.state).toUpperCase() : "";
        if (!reqState && (hasBrightness || hasColorTemp)) reqState = "ON";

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
            }
            results.push({ target: resolved, source: "z2m", ...mqttClient.setZ2m(resolved, pl) });
          } else if (source === "ha") {
            const domain = isSwitch ? "switch" : "light";
            const svc = reqState === "ON" ? "turn_on" : reqState === "OFF" ? "turn_off" : "toggle";
            const data = { entity_id: target };
            if (!isSwitch && svc === "turn_on") {
              if (briRaw !== undefined) data.brightness = briRaw;
              if (ctRaw !== undefined) data.color_temp = ctRaw;
            }
            results.push({ target, source: "ha", ...(await haClient.callService(domain, svc, data)) });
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

        const items = [];
        for (const fl of ov.house.floors) {
          for (const r of fl.rooms) {
            for (const d of r.devices) {
              items.push({
                id: d.id,
                source: d.source,
                name: d.name,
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
            items.push({
              id: e.entityId,
              source: "ha",
              name: e.friendlyName,
              entityId: e.entityId,
              roomId: e.areaId || "unassigned",
              roomName: e.areaName || "Unassigned",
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
          if (q) {
            const hay = `${item.name || ""} ${item.id || ""} ${item.roomName || ""} ${item.domain || ""}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        return sendJson(res, 200, { total: filtered.length, items: filtered.slice(0, 400) });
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
        const includeStale = body.includeStale === true;
        const pl = brightness !== undefined && state === "ON" ? { state, brightness } : { state };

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
            if (brightness !== undefined && state === "ON") data.brightness = brightness;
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
        const critMsg = isCriticalDevice(entityId);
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
    haClient.start();
    frigateClient.start();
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
    mqttClient.stop();
    haClient.stop();
    frigateClient.stop();
    clusterClient.stop();
    googleWifiClient.stop();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    start,
    stop,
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

module.exports = { createHomeHubApp };
