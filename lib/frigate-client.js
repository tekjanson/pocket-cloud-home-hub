"use strict";

const http = require("http");
const https = require("https");
const { loadShared } = require("./shared-loader");
const { extractHostFromProducer } = require("./camera-ptz");

const { loadSiteConfig } = loadShared("app-kit");

function redactRtspUrl(val) {
  return String(val || "").replace(/(rtsp:\/\/)[^@\s]+@/gi, "$1***:***@");
}

function createFrigateClient({ url, fallbackUrl, onUpdate } = {}) {
  const ep = (loadSiteConfig().endpoints) || {};
  let primaryUrl = String(url || ep.frigateUrl || "http://127.0.0.1:5000").replace(/\/+$/, "");
  let backupUrl = String(fallbackUrl || ep.frigateFallbackUrl || "").replace(/\/+$/, "");
  let activeUrl = primaryUrl;

  let reachable = false;
  let version = null;
  let lastPollAt = null;
  let lastError = null;
  let configData = null;
  let statsData = null;
  let streamsData = null;
  let events = [];
  let eventSummary = [];
  let reviews = [];
  let lastConfigAtMs = 0;
  let pollTimer = null;
  let pollPromise = null;

  function getCandidates() {
    const out = [];
    for (const u of [primaryUrl, backupUrl]) {
      if (u && !out.includes(u)) out.push(u);
    }
    return out;
  }

  async function frigateFetch(apiPath, timeoutMs = 4500) {
    let errLast = null;
    for (const base of getCandidates()) {
      try {
        const res = await fetch(`${base}${apiPath}`, { signal: AbortSignal.timeout(timeoutMs) });
        if (res.ok) {
          activeUrl = base;
          return res;
        }
        errLast = new Error(`HTTP ${res.status}`);
      } catch (err) {
        errLast = err;
      }
    }
    throw errLast || new Error("Frigate unreachable");
  }

  async function refresh() {
    if (pollPromise) return pollPromise;
    pollPromise = (async () => {
      try {
        const now = Date.now();
        const tasks = [
          frigateFetch("/api/version").then((r) => r.text()),
          frigateFetch("/api/stats").then((r) => r.json()),
          frigateFetch("/api/events?limit=30").then((r) => r.json()).catch(() => []),
          frigateFetch("/api/events/summary").then((r) => r.json()).catch(() => []),
          frigateFetch("/api/review?limit=20").then((r) => r.json()).catch(() => []),
          frigateFetch("/api/go2rtc/streams").then((r) => r.json()).catch(() => null),
        ];
        if (!configData || now - lastConfigAtMs >= 60000) {
          tasks.push(
            frigateFetch("/api/config")
              .then((r) => r.json())
              .then((cfg) => {
                configData = cfg;
                lastConfigAtMs = now;
              })
              .catch(() => {})
          );
        }
        const [verRaw, stats, evs, evSum, rev, streams] = await Promise.all(tasks);
        reachable = true;
        lastError = null;
        lastPollAt = new Date().toISOString();
        version = String(verRaw || "").trim() || version;
        statsData = stats || statsData;
        events = Array.isArray(evs) ? evs : [];
        eventSummary = Array.isArray(evSum) ? evSum : [];
        reviews = Array.isArray(rev) ? rev : [];
        if (streams && typeof streams === "object") streamsData = streams;
        if (typeof onUpdate === "function") onUpdate("frigate_refresh");
      } catch (err) {
        reachable = false;
        lastError = err.message;
      } finally {
        pollPromise = null;
      }
    })();
    return pollPromise;
  }

  function proxyBinaryGet(apiPath, res) {
    const base = activeUrl || primaryUrl;
    const target = new URL(`${base}${apiPath}`);
    const client = target.protocol === "https:" ? https : http;
    // Note: Frigate returns 405 on HEAD for latest.jpg; always use GET
    const upReq = client.request(
      target,
      {
        method: "GET",
        timeout: 12000,
      },
      (upRes) => {
        const headers = {
          "Content-Type": upRes.headers["content-type"] || "application/octet-stream",
          "Cache-Control": "no-store",
        };
        if (upRes.headers["content-length"]) headers["Content-Length"] = upRes.headers["content-length"];
        res.writeHead(upRes.statusCode || 502, headers);
        upRes.pipe(res);
      }
    );
    upReq.on("timeout", () => upReq.destroy(new Error("Frigate media timeout")));
    upReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    upReq.end();
  }

  function proxyCameraSnapshot(camName, queryStr, res) {
    const safeCam = encodeURIComponent(String(camName || "").replace(/[^a-zA-Z0-9._-]/g, ""));
    proxyBinaryGet(`/api/${safeCam}/latest.jpg${queryStr || ""}`, res);
  }

  function proxyCameraStream(camName, streamOverride, req, res) {
    const rawStream = String(streamOverride || camName || "").replace(/[^a-zA-Z0-9._-]/g, "");
    if (!rawStream) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Invalid camera stream name" }));
    }
    const base = activeUrl || primaryUrl;
    const target = new URL(`${base}/api/go2rtc/api/stream.mp4?src=${encodeURIComponent(rawStream)}`);
    const client = target.protocol === "https:" ? https : http;
    let settled = false;
    const upReq = client.request(
      target,
      {
        method: "GET",
        timeout: 15000,
      },
      (upRes) => {
        settled = true;
        // Disable socket idle timeout once headers arrive so long-lived streams stay open
        upReq.setTimeout(0);
        if (upRes.socket && typeof upRes.socket.setTimeout === "function") {
          upRes.socket.setTimeout(0);
        }
        const headers = {
          "Content-Type": upRes.headers["content-type"] || "video/mp4",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        };
        res.writeHead(upRes.statusCode || 502, headers);
        upRes.pipe(res);
        upRes.on("error", () => {
          if (!res.writableEnded) res.end();
        });
      }
    );
    const abortUpstream = () => {
      if (!upReq.destroyed) upReq.destroy();
    };
    if (req && typeof req.on === "function") req.on("close", abortUpstream);
    if (res && typeof res.on === "function") res.on("close", abortUpstream);
    upReq.on("timeout", () => {
      if (!settled) upReq.destroy(new Error("Frigate live stream connect timeout"));
    });
    upReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    upReq.end();
  }

  function getCameraSourceHost(camName) {
    const c = (configData && configData.cameras && configData.cameras[camName]) || {};
    const liveVals = c.live && c.live.streams && typeof c.live.streams === "object"
      ? Object.values(c.live.streams).map((v) => String(v || "").trim()).filter(Boolean)
      : [];
    const candidates = Array.from(new Set([camName, `${camName}_full`, `${camName}_sub`, ...liveVals]));
    for (const streamKey of candidates) {
      const info = streamsData && streamsData[streamKey];
      const producers = info && Array.isArray(info.producers) ? info.producers : [];
      for (const p of producers) {
        const host = extractHostFromProducer(p);
        if (host) return host;
      }
    }
    return null;
  }

  function proxyEventAsset(eventId, asset, res) {
    const allowed = new Set(["thumbnail.jpg", "snapshot.jpg", "clip.mp4"]);
    if (!allowed.has(asset)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Unsupported Frigate event asset" }));
    }
    const safeId = encodeURIComponent(String(eventId || "").replace(/[^a-zA-Z0-9._-]/g, ""));
    proxyBinaryGet(`/api/events/${safeId}/${asset}`, res);
  }

  async function toggleCameraSetting(camName, setting, enabled, { haClient, mqttClient } = {}) {
    const allowed = new Set(["detect", "recordings", "snapshots", "motion"]);
    if (!allowed.has(setting)) {
      return { ok: false, error: `Unsupported Frigate setting '${setting}'` };
    }
    const safeCam = String(camName || "").replace(/[^a-zA-Z0-9._-]/g, "");
    const payload = enabled ? "ON" : "OFF";

    // Prefer HA Frigate integration switch when HA is authenticated
    if (haClient) {
      const haSnap = haClient.getSnapshot();
      const entityId = `switch.${safeCam}_${setting}`;
      if (haSnap.authenticated && haClient.getState(entityId)) {
        const res = await haClient.callService("switch", enabled ? "turn_on" : "turn_off", { entity_id: entityId });
        setTimeout(() => refresh().catch(() => {}), 800);
        return { ...res, via: "ha", entityId };
      }
    }

    // Fallback to MQTT command topic (requires Frigate MQTT connected to active broker)
    if (mqttClient) {
      const prefix = (configData && configData.mqtt && configData.mqtt.topic_prefix) || "frigate";
      const pubRes = mqttClient.publish(`${prefix}/${safeCam}/${setting}/set`, payload);
      return {
        ...pubRes,
        via: "mqtt",
        note:
          configData && configData.mqtt && configData.mqtt.host === "mqtt"
            ? "Published via MQTT, but Frigate config mqtt.host is still 'mqtt' — update Frigate config to point to active Mosquitto broker for MQTT commands to reach Frigate."
            : undefined,
      };
    }

    return { ok: false, error: "Neither Home Assistant nor MQTT is available to control Frigate camera" };
  }

  function updateConfig({ url: nextUrl, fallbackUrl: nextFb }) {
    let changed = false;
    if (nextUrl && nextUrl.replace(/\/+$/, "") !== primaryUrl) {
      primaryUrl = nextUrl.replace(/\/+$/, "");
      changed = true;
    }
    if (nextFb && nextFb.replace(/\/+$/, "") !== backupUrl) {
      backupUrl = nextFb.replace(/\/+$/, "");
      changed = true;
    }
    if (changed) refresh().catch(() => {});
  }

  function getSnapshot() {
    const cfgCams = (configData && configData.cameras) || {};
    const statCams = (statsData && statsData.cameras) || {};
    const camNames = Array.from(new Set([...Object.keys(cfgCams), ...Object.keys(statCams)]));

    const cameras = camNames.map((name) => {
      const c = cfgCams[name] || {};
      const st = statCams[name] || {};
      const streamInfo = streamsData && streamsData[name];
      const producers = streamInfo && Array.isArray(streamInfo.producers)
        ? streamInfo.producers.map((p) => ({ url: redactRtspUrl(p.url) }))
        : [];
      const encodedCam = encodeURIComponent(name);
      const liveCfg = c.live && c.live.streams && typeof c.live.streams === "object" ? c.live.streams : null;
      const liveStreams = [];
      if (liveCfg && Object.keys(liveCfg).length > 0) {
        for (const [label, streamId] of Object.entries(liveCfg)) {
          const sName = String(streamId || "").trim();
          if (!sName) continue;
          liveStreams.push({
            label,
            stream: sName,
            url: `api/frigate/camera/${encodedCam}/stream.mp4?src=${encodeURIComponent(sName)}`,
          });
        }
      }
      if (!liveStreams.length) {
        liveStreams.push({
          label: "HD",
          stream: name,
          url: `api/frigate/camera/${encodedCam}/stream.mp4?src=${encodedCam}`,
        });
        if (streamsData && streamsData[`${name}_sub`]) {
          liveStreams.push({
            label: "Sub",
            stream: `${name}_sub`,
            url: `api/frigate/camera/${encodedCam}/stream.mp4?src=${encodeURIComponent(`${name}_sub`)}`,
          });
        }
      }
      return {
        name,
        enabled: c.enabled !== false,
        detectEnabled: typeof st.detection_enabled === "boolean" ? st.detection_enabled : Boolean(c.detect && c.detect.enabled),
        recordEnabled: Boolean(c.record && c.record.enabled),
        snapshotsEnabled: Boolean(c.snapshots && c.snapshots.enabled),
        motionEnabled: Boolean(c.motion && c.motion.enabled),
        faceRecognition: Boolean(c.face_recognition && c.face_recognition.enabled),
        audioEnabled: Boolean(c.audio && c.audio.enabled),
        width: (c.detect && c.detect.width) || null,
        height: (c.detect && c.detect.height) || null,
        cameraFps: st.camera_fps ?? 0,
        processFps: st.process_fps ?? 0,
        detectionFps: st.detection_fps ?? 0,
        skippedFps: st.skipped_fps ?? 0,
        audioRms: st.audio_rms ?? 0,
        zones: c.zones ? Object.keys(c.zones) : [],
        snapshotUrl: `api/frigate/camera/${encodedCam}/latest.jpg`,
        streamUrl: liveStreams[0].url,
        liveStreams,
        producers,
      };
    });

    const detectors = [];
    if (statsData && statsData.detectors) {
      for (const [dName, dVal] of Object.entries(statsData.detectors)) {
        const cfgDet = configData && configData.detectors && configData.detectors[dName];
        detectors.push({
          name: dName,
          type: (cfgDet && cfgDet.type) || dName,
          inferenceSpeedMs: dVal.inference_speed ?? null,
          pid: dVal.pid || null,
        });
      }
    }

    const gpuUsages = [];
    if (statsData && statsData.gpu_usages) {
      for (const [gName, gVal] of Object.entries(statsData.gpu_usages)) {
        gpuUsages.push({ name: gName, gpu: gVal.gpu || "-", mem: gVal.mem || "-" });
      }
    }

    const sysCpu = statsData && statsData.cpu_usages && statsData.cpu_usages["frigate.full_system"];
    const mqttCfg = configData && configData.mqtt
      ? {
          enabled: Boolean(configData.mqtt.enabled),
          host: configData.mqtt.host || "",
          port: configData.mqtt.port || 1883,
          topicPrefix: configData.mqtt.topic_prefix || "frigate",
        }
      : null;

    return {
      reachable,
      activeUrl,
      primaryUrl,
      version,
      lastPollAt,
      lastError,
      cameras,
      detectors,
      gpuUsages,
      systemCpuPct: sysCpu ? parseFloat(sysCpu.cpu) || 0 : null,
      systemMemPct: sysCpu ? parseFloat(sysCpu.mem) || 0 : null,
      mqttConfig: mqttCfg,
      semanticSearch: Boolean(configData && configData.semantic_search && configData.semantic_search.enabled),
      faceRecognition: Boolean(configData && configData.face_recognition && configData.face_recognition.enabled),
      events: events.slice(0, 25).map((e) => ({
        id: e.id,
        camera: e.camera,
        label: e.label,
        subLabel: e.sub_label,
        zones: e.zones || [],
        score: e.top_score || e.data?.top_score || null,
        startTime: e.start_time,
        endTime: e.end_time,
        hasClip: Boolean(e.has_clip),
        hasSnapshot: Boolean(e.has_snapshot),
        thumbnailUrl: `api/frigate/events/${encodeURIComponent(e.id)}/thumbnail.jpg`,
        snapshotUrl: e.has_snapshot ? `api/frigate/events/${encodeURIComponent(e.id)}/snapshot.jpg` : null,
        clipUrl: e.has_clip ? `api/frigate/events/${encodeURIComponent(e.id)}/clip.mp4` : null,
      })),
      eventSummary,
      reviews: reviews.slice(0, 15),
    };
  }

  function start() {
    refresh().catch(() => {});
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      refresh().catch(() => {});
    }, 10000);
  }

  function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    start,
    stop,
    refresh,
    proxyCameraSnapshot,
    proxyCameraStream,
    proxyEventAsset,
    toggleCameraSetting,
    getCameraSourceHost,
    updateConfig,
    getSnapshot,
  };
}

module.exports = { createFrigateClient };
