"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");

const { loadShared } = require("./shared-loader");
const { createAgyClient } = loadShared("app-kit");
const HOME = process.env.HOME || os.homedir() || "/tmp";
const CLUSTER_DIR = path.join(HOME, ".cluster");
const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const REMOTE_TOUR_REL_BASE = process.env.HOME_HUB_REMOTE_TOURS_DIR || "tmp/house-tours";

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
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

function sanitizeId(raw, label = "id") {
  const s = String(raw || "").trim();
  if (!s || !SAFE_ID_RE.test(s) || s.includes("..")) {
    throw Object.assign(new Error(`Invalid ${label}`), { statusCode: 400 });
  }
  return s;
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || "upload.bin")).replace(/[^a-zA-Z0-9._-]/g, "_");
  const clean = base.replace(/^\.+/, "").slice(0, 120);
  return clean || `file-${Date.now()}.bin`;
}

function createTourManager({
  toursDir = process.env.HOME_HUB_TOURS_DIR || path.join(CLUSTER_DIR, "home-hub-tours"),
  clusterAgentUrl = "http://127.0.0.1:8080",
  clusterDir = CLUSTER_DIR,
  localTourStorageDir = null,
  onUpdate = null,
} = {}) {
  const sessionsFile = path.join(toursDir, "sessions.json");
  let sessions = loadSessions();
  const pendingChunks = new Map(); // uploadKey -> Set<chunkIndex>

  function loadSessions() {
    const raw = readJsonSafe(sessionsFile, []);
    return Array.isArray(raw) ? raw : [];
  }

  function saveSessions() {
    if (sessions.length > 40) sessions = sessions.slice(0, 40);
    writeJsonAtomic(sessionsFile, sessions);
    if (typeof onUpdate === "function") onUpdate("tours_updated");
  }

  function findSession(id) {
    const cleanId = sanitizeId(id, "sessionId");
    const sess = sessions.find((s) => s.id === cleanId);
    if (!sess) throw Object.assign(new Error(`Tour session '${cleanId}' not found`), { statusCode: 404 });
    return sess;
  }

  function getClusterToken() {
    return String(process.env.CLUSTER_TOKEN || "").trim();
  }

  async function resolveAgyHost() {
    if (localTourStorageDir) {
      return { localDir: localTourStorageDir, baseUrl: clusterAgentUrl, nodeId: "local-test" };
    }
    try {
      const res = await fetch(`${clusterAgentUrl}/api/agy/info`, { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        const info = await res.json();
        const hosts = Array.isArray(info.hosts) ? info.hosts : [];
        const active = hosts.find((h) => h.nodeId === info.activeHost) || hosts[0];
        if (active) {
          const host = active.lanIp || active.tailscaleIp || active.hostname;
          const port = active.port || 8080;
          if (host) {
            return { nodeId: active.nodeId, baseUrl: `http://${host}:${port}` };
          }
        }
      }
    } catch {
      // fallback to peers.json below
    }

    const peersRaw = readJsonSafe(path.join(clusterDir, "peers.json"), []);
    const peers = Array.isArray(peersRaw) ? peersRaw : (peersRaw && peersRaw.nodes) || [];
    const agyPeer = peers.find(
      (p) =>
        p &&
        ((Array.isArray(p.capabilities) && p.capabilities.includes("agy")) ||
          (Array.isArray(p.roles) && p.roles.includes("agy")))
    );
    if (agyPeer) {
      const host = agyPeer.lanIp || agyPeer.tailscaleIp || agyPeer.mdnsHost;
      if (host) return { nodeId: agyPeer.id || agyPeer.nodeId, baseUrl: `http://${host}:${agyPeer.agentPort || 8080}` };
    }
    throw Object.assign(new Error("AGY workstation host is unreachable"), { statusCode: 503 });
  }

  async function writeRemoteFileBase64(agyHost, relPath, buf) {
    if (agyHost.localDir) {
      const abs = path.join(agyHost.localDir, relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, buf);
      return abs;
    }
    const tok = getClusterToken();
    const headers = { "Content-Type": "application/json" };
    if (tok) headers["X-Cluster-Token"] = tok;
    const res = await fetch(`${agyHost.baseUrl}/api/files?path=${encodeURIComponent(relPath)}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: buf.toString("base64"), encoding: "base64" }),
      signal: AbortSignal.timeout(45000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw Object.assign(new Error(`Failed storing file on ${agyHost.nodeId}: HTTP ${res.status} ${text.slice(0, 160)}`), {
        statusCode: 502,
      });
    }
    return `~/${relPath}`;
  }

  async function readRemoteFileUtf8(agyHost, relPath) {
    if (agyHost.localDir) {
      const abs = path.join(agyHost.localDir, relPath);
      if (!fs.existsSync(abs)) return null;
      return fs.readFileSync(abs, "utf8");
    }
    const tok = getClusterToken();
    const headers = {};
    if (tok) headers["X-Cluster-Token"] = tok;
    const res = await fetch(`${agyHost.baseUrl}/api/files?path=${encodeURIComponent(relPath)}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data && typeof data.content === "string" ? data.content : null;
  }

  async function execRemote(agyHost, command) {
    if (agyHost.localDir) {
      throw new Error("execRemote not used in localDir test mode");
    }
    const tok = getClusterToken();
    const headers = { "Content-Type": "application/json" };
    if (tok) headers["X-Cluster-Token"] = tok;
    const res = await fetch(`${agyHost.baseUrl}/api/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ command, timeoutMs: 120000 }),
      signal: AbortSignal.timeout(125000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.exitCode !== 0) {
      throw Object.assign(new Error(`Remote command failed on ${agyHost.nodeId}: ${data.stderr || res.status}`), {
        statusCode: 502,
      });
    }
    return data;
  }

  function createSession({ title, floor = 1, notes = "", recordMqtt = true } = {}) {
    const now = new Date().toISOString();
    const sess = {
      id: `tour-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      title: String(title || `Floor ${floor} House Tour`).trim().slice(0, 120) || "House Tour",
      floor: Math.max(1, parseInt(floor || "1", 10) || 1),
      notes: String(notes || "").trim().slice(0, 1000),
      status: recordMqtt ? "recording" : "ready",
      mqttRecording: Boolean(recordMqtt),
      startedAt: now,
      stoppedAt: recordMqtt ? null : now,
      mqttEvents: [],
      waypoints: [],
      sensorTrack: [],
      uploads: [],
      frames: [],
      extractionStatus: "idle",
      extractionRunId: null,
      extractionSessionId: null,
      extractionError: null,
      extraction: null,
      appliedAt: null,
      waymarkSyncRunId: null,
    };
    sessions.unshift(sess);
    saveSessions();
    return sess;
  }

  function listSessions() {
    return sessions.map((s) => ({
      id: s.id,
      title: s.title,
      floor: s.floor,
      notes: s.notes,
      status: s.status,
      mqttRecording: s.mqttRecording,
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      mqttEventCount: (s.mqttEvents || []).length,
      waypointCount: (s.waypoints || []).length,
      sensorCount: (s.sensorTrack || []).length,
      uploadCount: (s.uploads || []).length,
      frameCount: (s.frames || []).length,
      extractionStatus: s.extractionStatus,
      extractionRunId: s.extractionRunId,
      hasExtraction: Boolean(s.extraction),
      appliedAt: s.appliedAt,
    }));
  }

  function getSession(id) {
    return findSession(id);
  }

  function deleteSession(id) {
    const cleanId = sanitizeId(id, "sessionId");
    const before = sessions.length;
    sessions = sessions.filter((s) => s.id !== cleanId);
    if (sessions.length === before) {
      throw Object.assign(new Error(`Tour session '${cleanId}' not found`), { statusCode: 404 });
    }
    saveSessions();
    return { ok: true, deletedId: cleanId };
  }

  function startRecording(id) {
    const sess = findSession(id);
    sess.mqttRecording = true;
    sess.status = "recording";
    sess.stoppedAt = null;
    saveSessions();
    return sess;
  }

  function stopRecording(id) {
    const sess = findSession(id);
    sess.mqttRecording = false;
    sess.status = "ready";
    sess.stoppedAt = new Date().toISOString();
    saveSessions();
    return sess;
  }

  function addWaypoint(id, { roomLabel, note = "" } = {}) {
    const sess = findSession(id);
    const startMs = Date.parse(sess.startedAt) || Date.now();
    const wp = {
      id: `wp-${Date.now().toString(36)}`,
      ts: new Date().toISOString(),
      tOffsetSec: Number(((Date.now() - startMs) / 1000).toFixed(1)),
      roomLabel: String(roomLabel || "Room").trim().slice(0, 80),
      note: String(note || "").trim().slice(0, 240),
    };
    sess.waypoints.push(wp);
    saveSessions();
    return { session: sess, waypoint: wp };
  }

  function recordSensorSample(id, sample = {}) {
    const sess = findSession(id);
    if (!Array.isArray(sess.sensorTrack)) sess.sensorTrack = [];
    const startMs = Date.parse(sess.startedAt) || Date.now();
    const entry = {
      ts: sample.ts || new Date().toISOString(),
      tOffsetSec: Number(((Date.now() - startMs) / 1000).toFixed(1)),
      floor: Math.max(1, parseInt(sample.floor || sess.floor || "1", 10) || 1),
      x: sample.x !== undefined ? Number(sample.x) : null,
      y: sample.y !== undefined ? Number(sample.y) : null,
      headingDeg: sample.headingDeg !== undefined ? sample.headingDeg : null,
      stepCount: sample.stepCount !== undefined ? sample.stepCount : null,
      roomLabel: sample.roomLabel || null,
      usbLqi: sample.usbRadio && sample.usbRadio.lqi !== undefined ? sample.usbRadio.lqi : null,
      usbRssi: sample.usbRadio && sample.usbRadio.rssiDbm !== undefined ? sample.usbRadio.rssiDbm : null,
      beaconCount: sample.usbRadio && Array.isArray(sample.usbRadio.beacons) ? sample.usbRadio.beacons.length : 0,
      photoRef: sample.photoRef || null,
    };
    sess.sensorTrack.push(entry);
    if (sess.sensorTrack.length > 2000) sess.sensorTrack = sess.sensorTrack.slice(-2000);
    saveSessions();
    return entry;
  }

  function recordMqttEvent({ device, state, topic = "", source = "z2m", summary = "" } = {}) {
    if (!device) return 0;
    const active = sessions.filter((s) => s.mqttRecording);
    if (!active.length) return 0;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let count = 0;
    for (const sess of active) {
      if (!Array.isArray(sess.mqttEvents)) sess.mqttEvents = [];
      if (sess.mqttEvents.length >= 1000) continue;
      const startMs = Date.parse(sess.startedAt) || nowMs;
      const compactState = {};
      if (state && typeof state === "object") {
        for (const k of ["state", "action", "brightness", "power", "lock_state", "occupancy", "contact", "temperature"]) {
          if (state[k] !== undefined) compactState[k] = state[k];
        }
      }
      sess.mqttEvents.push({
        ts: nowIso,
        tOffsetSec: Number(((nowMs - startMs) / 1000).toFixed(1)),
        source,
        topic,
        device,
        summary: summary || `${device}: ${JSON.stringify(compactState)}`,
        state: compactState,
      });
      count += 1;
    }
    if (count > 0) saveSessions();
    return count;
  }

  async function handleUploadChunk(sessionId, meta = {}, rawBuf) {
    const sess = findSession(sessionId);
    if (!Buffer.isBuffer(rawBuf) || rawBuf.length === 0) {
      throw Object.assign(new Error("Empty chunk body"), { statusCode: 400 });
    }
    if (rawBuf.length > MAX_CHUNK_BYTES) {
      throw Object.assign(new Error("Chunk exceeds 8 MB limit"), { statusCode: 413 });
    }
    const uploadId = sanitizeId(meta.uploadId || `up-${Date.now().toString(36)}`, "uploadId");
    const safeName = sanitizeFilename(meta.filename || "tour-upload.mp4");
    const kind = ["video", "frame", "photo"].includes(meta.kind) ? meta.kind : "video";
    const chunkIndex = Math.max(0, parseInt(meta.chunkIndex || "0", 10) || 0);
    const totalChunks = Math.max(1, parseInt(meta.totalChunks || "1", 10) || 1);
    if (chunkIndex >= totalChunks) {
      throw Object.assign(new Error("chunkIndex must be < totalChunks"), { statusCode: 400 });
    }

    const agyHost = await resolveAgyHost();
    const baseRel = agyHost.localDir ? sess.id : `${REMOTE_TOUR_REL_BASE}/${sess.id}`;
    const subDir = kind === "frame" ? "frames" : kind === "photo" ? "photos" : "";

    if (totalChunks === 1) {
      const relPath = subDir ? `${baseRel}/${subDir}/${safeName}` : `${baseRel}/${safeName}`;
      const absOrHomePath = await writeRemoteFileBase64(agyHost, relPath, rawBuf);
      const entry = {
        uploadId,
        filename: safeName,
        kind,
        mimeType: String(meta.mimeType || "application/octet-stream"),
        sizeBytes: rawBuf.length,
        remoteRelPath: subDir ? `tmp/house-tours/${sess.id}/${subDir}/${safeName}` : `tmp/house-tours/${sess.id}/${safeName}`,
        remoteAbsPath: absOrHomePath,
        frameTimeSec: meta.frameTimeSec !== undefined && meta.frameTimeSec !== "" ? Number(meta.frameTimeSec) : null,
        uploadedAt: new Date().toISOString(),
      };
      if (kind === "frame") {
        sess.frames.push(entry);
      } else {
        sess.uploads.push(entry);
      }
      saveSessions();
      return { ok: true, complete: true, entry, chunkIndex, totalChunks };
    }

    const padIdx = String(chunkIndex).padStart(5, "0");
    const chunkRel = `${baseRel}/.chunk-${uploadId}-${padIdx}`;
    await writeRemoteFileBase64(agyHost, chunkRel, rawBuf);
    const trackKey = `${sess.id}:${uploadId}`;
    let set = pendingChunks.get(trackKey);
    if (!set) {
      set = new Set();
      pendingChunks.set(trackKey, set);
    }
    set.add(chunkIndex);
    return {
      ok: true,
      complete: false,
      uploadId,
      chunkIndex,
      totalChunks,
      receivedCount: set.size,
      bytes: rawBuf.length,
    };
  }

  async function completeChunkedUpload(sessionId, meta = {}) {
    const sess = findSession(sessionId);
    const uploadId = sanitizeId(meta.uploadId, "uploadId");
    const safeName = sanitizeFilename(meta.filename || "tour-video.mp4");
    const kind = ["video", "frame", "photo"].includes(meta.kind) ? meta.kind : "video";
    const totalChunks = Math.max(1, parseInt(meta.totalChunks || "1", 10) || 1);

    const trackKey = `${sess.id}:${uploadId}`;
    const recSet = pendingChunks.get(trackKey);
    if (recSet && recSet.size < totalChunks) {
      throw Object.assign(
        new Error(`Missing chunks for upload '${uploadId}': received ${recSet.size}/${totalChunks}`),
        { statusCode: 400 }
      );
    }

    const agyHost = await resolveAgyHost();
    let finalBytes = 0;
    let absPath = "";
    const subDir = kind === "frame" ? "frames" : kind === "photo" ? "photos" : "";
    const relTarget = subDir ? `${subDir}/${safeName}` : safeName;

    if (agyHost.localDir) {
      const dir = path.join(agyHost.localDir, sess.id);
      const outPath = path.join(dir, relTarget);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const parts = [];
      for (let i = 0; i < totalChunks; i += 1) {
        const p = path.join(dir, `.chunk-${uploadId}-${String(i).padStart(5, "0")}`);
        if (!fs.existsSync(p)) {
          throw Object.assign(new Error(`Missing chunk file index ${i}`), { statusCode: 400 });
        }
        parts.push(fs.readFileSync(p));
        fs.rmSync(p, { force: true });
      }
      const combined = Buffer.concat(parts);
      fs.writeFileSync(outPath, combined);
      finalBytes = combined.length;
      absPath = outPath;
    } else {
      const remoteDir = `$HOME/${REMOTE_TOUR_REL_BASE}/${sess.id}`;
      const subCreate = subDir ? `mkdir -p "${remoteDir}/${subDir}" && ` : "";
      const cmd = [
        "set -e",
        `${subCreate}cd "${remoteDir}"`,
        `COUNT=$(ls -1 .chunk-${uploadId}-* 2>/dev/null | wc -l)`,
        `if [ "$COUNT" -ne "${totalChunks}" ]; then echo "Expected ${totalChunks} chunks, found $COUNT" >&2; exit 1; fi`,
        `cat .chunk-${uploadId}-* > "${relTarget}"`,
        `rm -f .chunk-${uploadId}-*`,
        `stat -c%s "${relTarget}"`,
      ].join(" && ");
      const execRes = await execRemote(agyHost, cmd);
      finalBytes = parseInt(String(execRes.stdout || "").trim().split(/\r?\n/).pop(), 10) || 0;
      absPath = `~/${REMOTE_TOUR_REL_BASE}/${sess.id}/${relTarget}`;
    }

    pendingChunks.delete(trackKey);

    const entry = {
      uploadId,
      filename: safeName,
      kind,
      mimeType: String(meta.mimeType || "video/mp4"),
      sizeBytes: finalBytes,
      durationSec: meta.durationSec ? Number(meta.durationSec) : null,
      width: meta.width ? parseInt(meta.width, 10) : null,
      height: meta.height ? parseInt(meta.height, 10) : null,
      remoteRelPath: `tmp/house-tours/${sess.id}/${relTarget}`,
      remoteAbsPath: absPath,
      uploadedAt: new Date().toISOString(),
    };
    sess.uploads.push(entry);
    saveSessions();
    return { ok: true, entry };
  }

  async function startExtraction(sessionId, { overview, floorplan, model = null } = {}) {
    const sess = findSession(sessionId);
    const agyHost = await resolveAgyHost();
    const tok = getClusterToken();

    const z2mCatalog = ((overview && overview.zigbee && overview.zigbee.devices) || [])
      .filter((d) => d && d.type !== "Coordinator")
      .map((d) => ({
        name: d.name,
        roomId: d.roomId,
        category: d.category,
        type: d.type,
        modelId: d.modelId,
        description: d.description,
      }));
    const z2mGroups = ((overview && overview.zigbee && overview.zigbee.groups) || []).map((g) => ({
      friendlyName: g.friendlyName,
      members: g.members,
    }));
    const frigateCams = ((overview && overview.frigate && overview.frigate.cameras) || []).map((c) => c.name);
    const haBrief =
      overview && overview.homeAssistant && overview.homeAssistant.authenticated
        ? {
            lights: (overview.homeAssistant.sections.lights || []).map((e) => ({ entityId: e.entityId, name: e.friendlyName })),
            switches: (overview.homeAssistant.sections.switches || []).map((e) => ({ entityId: e.entityId, name: e.friendlyName })),
            climate: (overview.homeAssistant.sections.climate || []).map((e) => ({ entityId: e.entityId, name: e.friendlyName })),
            cameras: (overview.homeAssistant.sections.cameras || []).map((e) => ({ entityId: e.entityId, name: e.friendlyName })),
            appliances: (overview.homeAssistant.sections.appliances || []).map((e) => ({ entityId: e.entityId, name: e.friendlyName })),
          }
        : null;

    const manifest = {
      session: {
        id: sess.id,
        title: sess.title,
        floor: sess.floor,
        notes: sess.notes,
        startedAt: sess.startedAt,
        stoppedAt: sess.stoppedAt,
        waypoints: sess.waypoints,
        sensorTrack: sess.sensorTrack || [],
        mqttEvents: sess.mqttEvents,
        uploads: sess.uploads,
        frames: sess.frames,
      },
      currentFloorplan: {
        spreadsheetId: floorplan.spreadsheetId,
        sheetTitle: floorplan.sheetTitle,
        items: (floorplan.items || []).map((it) => ({
          id: it.id,
          floor: it.floor,
          kind: it.kind,
          type: it.type,
          label: it.label,
          layer: it.layer,
          symbol: it.symbol,
          x: it.x,
          y: it.y,
          width: it.width,
          height: it.height,
          notes: it.notes,
          deviceRef: it.deviceRef || null,
        })),
      },
      houseDevices: {
        zigbeeDevices: z2mCatalog,
        zigbeeGroups: z2mGroups,
        frigateCameras: frigateCams,
        homeAssistant: haBrief,
      },
    };

    const baseRel = agyHost.localDir ? sess.id : `${REMOTE_TOUR_REL_BASE}/${sess.id}`;
    const manifestRel = `${baseRel}/manifest.json`;
    await writeRemoteFileBase64(agyHost, manifestRel, Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8"));

    const prompt = [
      `Process the house video tour session '${sess.id}' (Floor ${sess.floor}: ${sess.title}).`,
      `1. Read 'tmp/house-tours/${sess.id}/manifest.json' for the uploaded media paths, extracted timestamped keyframes, live MQTT timestamped events (mqttEvents[]), walk sensor/RF track (sensorTrack[] containing x, y, compass headingDeg, stepCount, usbLqi/usbRssi, and photoRef), current Waymark Floor Plan items (10 SVG units = 1 foot), and full Zigbee/HA/Frigate device inventory.`,
      `2. Inspect the uploaded video(s), timestamped JPEG keyframes (frames[]), and room photos using read_file. Cross-reference spoken room/device cues, visual locations, and sensorTrack[] coordinates/headings against mqttEvents[] timestamps to match physical lights, switches, smart plugs, remotes, locks, sensors, cameras, and appliances to their exact Zigbee2MQTT/HA/Frigate IDs.`,
      `3. Produce a clean Waymark-compatible floor plan update aligned with existing rooms in manifest.json (preserve existing room/wall IDs where appropriate and add/adjust rooms, doors, fixtures, and electrical device markers on Floor ${sess.floor}; embed 'Floor:${sess.floor} | z2m:<friendly_name>' or 'ha:<entity_id>' or 'frigate:<cam>' in notes and set deviceRef: { source, id }).`,
      `4. Write the extraction result JSON to 'tmp/house-tours/${sess.id}/extraction.json' with shape:`,
      `   { "summary": "...", "floor": ${sess.floor}, "rooms": [{"label":"...","x":0,"y":0,"width":160,"height":120}], "placements": [{"id":"...","floor":${sess.floor},"kind":"electrical|fixture","type":"Light|Switch|Outlet|Lock|Thermostat|Camera|Sensor","symbol":"...","label":"...","layer":"electrical|fixture","x":0,"y":0,"width":22,"height":22,"notes":"Floor:${sess.floor} | z2m:...","deviceRef":{"source":"z2m","id":"..."},"confidence":0.95,"timestampSec":12,"evidence":"..."}], "unmatchedFixtures": [], "updatedFloorplan": { "schema": "waymark.floorplan-state", "version": 1, "items": [...], "customLayers": [] } }`,
      `5. POST that exact extraction JSON to http://pocket-cloud.local:8080/home-hub/api/tour/sessions/${sess.id}/extraction via curl so Home Hub UI updates immediately.`,
    ].join("\n");

    let data;
    try {
      const agy = createAgyClient({ clusterAgentUrl, token: tok || "" });
      data = await agy.startChat({
        prompt,
        model: model || undefined,
        mode: "auto",
        source: "home-hub-tour",
      });
    } catch (err) {
      sess.extractionStatus = "error";
      sess.extractionError = err.message;
      saveSessions();
      throw err;
    }

    sess.extractionStatus = "running";
    sess.extractionRunId = data.runId;
    sess.extractionSessionId = data.sessionId || null;
    sess.extractionError = null;
    saveSessions();
    return {
      ok: true,
      sessionId: sess.id,
      runId: data.runId,
      agySessionId: data.sessionId,
      manifestPath: `tmp/house-tours/${sess.id}/manifest.json`,
    };
  }

  function saveExtraction(sessionId, extractionObj) {
    const sess = findSession(sessionId);
    if (!extractionObj || typeof extractionObj !== "object") {
      throw Object.assign(new Error("Invalid extraction payload"), { statusCode: 400 });
    }
    sess.extraction = extractionObj;
    sess.extractionStatus = "completed";
    sess.extractionError = null;
    saveSessions();
    return sess;
  }

  async function loadExtractionFromAgyHost(sessionId) {
    const sess = findSession(sessionId);
    const agyHost = await resolveAgyHost();
    const baseRel = agyHost.localDir ? sess.id : `${REMOTE_TOUR_REL_BASE}/${sess.id}`;
    const raw = await readRemoteFileUtf8(agyHost, `${baseRel}/extraction.json`);
    if (!raw) {
      return { ok: false, found: false, session: sess };
    }
    try {
      const parsed = JSON.parse(raw);
      saveExtraction(sess.id, parsed);
      return { ok: true, found: true, session: sess };
    } catch (err) {
      return { ok: false, found: true, error: `Invalid extraction.json: ${err.message}` };
    }
  }

  function applyExtraction(sessionId, { floorplanStore, floorplanOpts, cfg, clusterDir: cDir } = {}) {
    const sess = findSession(sessionId);
    if (!sess.extraction) {
      throw Object.assign(new Error("No extraction data found for this session yet"), { statusCode: 400 });
    }
    const ext = sess.extraction;
    let savedFp;
    if (ext.updatedFloorplan && Array.isArray(ext.updatedFloorplan.items) && ext.updatedFloorplan.items.length > 0) {
      const current = floorplanStore.loadFloorplan(floorplanOpts);
      savedFp = floorplanStore.saveFloorplan(
        {
          ...current,
          items: ext.updatedFloorplan.items,
          customLayers: ext.updatedFloorplan.customLayers || current.customLayers || [],
        },
        floorplanOpts
      );
    } else if (Array.isArray(ext.placements)) {
      for (const p of ext.placements) {
        savedFp = floorplanStore.upsertDeviceMarker(p, floorplanOpts).floorplan;
      }
      if (!savedFp) savedFp = floorplanStore.loadFloorplan(floorplanOpts);
    } else {
      throw Object.assign(new Error("Extraction has neither updatedFloorplan.items nor placements"), { statusCode: 400 });
    }

    sess.appliedAt = new Date().toISOString();
    saveSessions();
    return { ok: true, floorplan: savedFp, session: sess };
  }

  async function triggerWaymarkSync({ direction = "push", spreadsheetId, floorplan, floorplanStore, model = null } = {}) {
    const sid = String(spreadsheetId || floorplan.spreadsheetId || "").trim();
    if (!sid || sid === "example-floorplan") {
      throw Object.assign(new Error("Waymark spreadsheetId is not configured"), { statusCode: 400 });
    }
    const agyHost = await resolveAgyHost();
    const tok = getClusterToken();
    let prompt = "";

    if (direction === "push") {
      const { stateRows, sheet1Rows } = floorplanStore.buildWaymarkSheetPayload(floorplan);
      const syncObj = {
        spreadsheetId: sid,
        sheetTitle: floorplan.sheetTitle || "Home Floor Plan",
        updatedAt: new Date().toISOString(),
        stateRows,
        sheet1Rows,
      };
      const syncRel = agyHost.localDir ? "waymark-sync-out.json" : `${REMOTE_TOUR_REL_BASE}/waymark-sync-out.json`;
      await writeRemoteFileBase64(agyHost, syncRel, Buffer.from(JSON.stringify(syncObj, null, 2) + "\n", "utf8"));
      prompt = [
        `Push the updated Home Hub floor plan into Waymark Google Spreadsheet '${sid}'.`,
        `1. Read 'tmp/house-tours/waymark-sync-out.json' (contains stateRows for tab 'Waymark Floor Plan' and sheet1Rows for tab 'Sheet1').`,
        `2. Using google-sheets MCP tools: clear 'Waymark Floor Plan'!A1:Z200 and write stateRows starting at 'Waymark Floor Plan'!A1; clear 'Sheet1'!A1:Z500 and write sheet1Rows starting at 'Sheet1'!A1.`,
        `3. Confirm row counts updated cleanly.`,
      ].join("\n");
    } else {
      prompt = [
        `Pull the latest Floor Plan from Waymark Google Spreadsheet '${sid}' into Home Hub.`,
        `1. Using google-sheets MCP tools, read 'Waymark Floor Plan'!A1:A50 from spreadsheet '${sid}'.`,
        `2. Concatenate rows 2..N into JSON, attach spreadsheetId='${sid}', and POST it to http://pocket-cloud.local:8080/home-hub/api/floorplan via curl.`,
      ].join("\n");
    }

    const agy = createAgyClient({ clusterAgentUrl, token: tok || "" });
    const data = await agy.startChat({
      prompt,
      model: model || undefined,
      mode: "auto",
      source: "home-hub-waymark-sync",
    });
    return { ok: true, direction, spreadsheetId: sid, runId: data.runId, agySessionId: data.sessionId };
  }

  function proxyAgyRunStream(runId, req, res) {
    const cleanRunId = sanitizeId(runId, "runId");
    const target = new URL(`${clusterAgentUrl}/api/agy/stream/${encodeURIComponent(cleanRunId)}`);
    const tok = getClusterToken();
    const headers = {};
    if (tok) headers["X-Cluster-Token"] = tok;

    if (res.socket && typeof res.socket.setTimeout === "function") res.socket.setTimeout(0);
    if (req.socket && typeof req.socket.setTimeout === "function") req.socket.setTimeout(0);

    const upReq = http.request(
      target,
      { method: "GET", headers },
      (upRes) => {
        if (upRes.socket && typeof upRes.socket.setTimeout === "function") upRes.socket.setTimeout(0);
        res.writeHead(upRes.statusCode || 200, {
          "Content-Type": upRes.headers["content-type"] || "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        upRes.pipe(res);
      }
    );
    upReq.setTimeout(0);
    upReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    req.on("close", () => {
      try {
        upReq.destroy();
      } catch {}
    });
    upReq.end();
  }

  return {
    createSession,
    listSessions,
    getSession,
    deleteSession,
    startRecording,
    stopRecording,
    addWaypoint,
    recordSensorSample,
    recordMqttEvent,
    handleUploadChunk,
    completeChunkedUpload,
    startExtraction,
    saveExtraction,
    loadExtractionFromAgyHost,
    applyExtraction,
    triggerWaymarkSync,
    proxyAgyRunStream,
  };
}

module.exports = {
  sanitizeId,
  sanitizeFilename,
  createTourManager,
};
