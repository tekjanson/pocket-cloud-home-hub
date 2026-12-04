"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const HOME = process.env.HOME || os.homedir() || "/tmp";
const CLUSTER_DIR = path.join(HOME, ".cluster");
const MAX_SAMPLES = 1500;
const DEFAULT_CALIBRATION = {
  northOffsetDeg: 0,
  strideFt: 2.3,
  unitsPerFoot: 10,
};

function getRfMapFilePath(opts = {}) {
  return opts.rfMapPath || process.env.HOME_HUB_RF_MAP_FILE || path.join(CLUSTER_DIR, "home-hub-rf-map.json");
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
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function numOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeCalibration(raw = {}) {
  const c = raw && typeof raw === "object" ? raw : {};
  const north = numOrNull(c.northOffsetDeg);
  const stride = numOrNull(c.strideFt);
  const upf = numOrNull(c.unitsPerFoot);
  return {
    northOffsetDeg: north !== null ? ((north % 360) + 360) % 360 : DEFAULT_CALIBRATION.northOffsetDeg,
    strideFt: stride !== null ? clamp(stride, 0.8, 5.0) : DEFAULT_CALIBRATION.strideFt,
    unitsPerFoot: upf !== null ? clamp(upf, 2, 50) : DEFAULT_CALIBRATION.unitsPerFoot,
  };
}

function normalizeRfState(raw = {}) {
  const base = raw && typeof raw === "object" ? raw : {};
  return {
    version: Number(base.version || 1) || 1,
    updatedAt: base.updatedAt || new Date().toISOString(),
    calibration: normalizeCalibration(base.calibration),
    samples: Array.isArray(base.samples) ? base.samples.slice(-MAX_SAMPLES) : [],
    networkMap: base.networkMap && typeof base.networkMap === "object" ? base.networkMap : null,
    lastUsbRadio: base.lastUsbRadio && typeof base.lastUsbRadio === "object" ? base.lastUsbRadio : null,
    lastTracker: base.lastTracker && typeof base.lastTracker === "object" ? base.lastTracker : null,
  };
}

function loadRfMap(opts = {}) {
  return normalizeRfState(readJsonSafe(getRfMapFilePath(opts), {}));
}

function saveRfMap(nextState, opts = {}) {
  const normalized = normalizeRfState({
    ...nextState,
    updatedAt: new Date().toISOString(),
  });
  writeJsonAtomic(getRfMapFilePath(opts), normalized);
  return normalized;
}

function findRoomAtPoint(floor, x, y, floorplan) {
  const items = (floorplan && Array.isArray(floorplan.items) ? floorplan.items : []) || [];
  const f = Math.max(1, parseInt(floor || "1", 10) || 1);
  let best = null;
  let bestArea = Infinity;
  for (const it of items) {
    if (!it) continue;
    const isRoom = it.kind === "room" || String(it.type || "").toLowerCase() === "room";
    if (!isRoom) continue;
    if ((Number(it.floor) || 1) !== f) continue;
    const rx = Number(it.x) || 0;
    const ry = Number(it.y) || 0;
    const rw = Number(it.width) || 0;
    const rh = Number(it.height) || 0;
    if (rw <= 0 || rh <= 0) continue;
    if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) {
      const area = rw * rh;
      if (area < bestArea) {
        bestArea = area;
        best = it;
      }
    }
  }
  if (!best) return { roomLabel: null, roomId: null };
  const roomId =
    (best.roomTelemetry && best.roomTelemetry.primaryRoomId) ||
    String(best.label || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "") ||
    null;
  return { roomLabel: best.label || null, roomId };
}

function buildZigbeeLqiSnapshot(overview) {
  const out = {};
  const floors = (overview && overview.house && Array.isArray(overview.house.floors) ? overview.house.floors : []) || [];
  for (const fl of floors) {
    for (const r of fl.rooms || []) {
      for (const d of r.devices || []) {
        if (d && d.source === "z2m" && d.state && typeof d.state.linkquality === "number") {
          out[d.name] = clamp(Math.round(d.state.linkquality), 0, 255);
        }
      }
    }
  }
  return out;
}

function normalizeUsbRadio(raw) {
  if (!raw || typeof raw !== "object") return null;
  const beacons = Array.isArray(raw.beacons)
    ? raw.beacons
        .filter((b) => b && typeof b === "object")
        .slice(0, 40)
        .map((b) => ({
          panId: b.panId ? String(b.panId).toLowerCase() : null,
          channel: numOrNull(b.channel),
          shortAddr: b.shortAddr ? String(b.shortAddr).toLowerCase() : null,
          ieee: b.ieee ? String(b.ieee).toLowerCase() : null,
          lqi: numOrNull(b.lqi),
          rssiDbm: numOrNull(b.rssiDbm ?? b.rssi),
        }))
    : [];
  return {
    ts: raw.ts || new Date().toISOString(),
    connected: raw.connected !== false,
    portLabel: raw.portLabel ? String(raw.portLabel).slice(0, 80) : "ZBDongle-E",
    panId: raw.panId ? String(raw.panId).toLowerCase() : null,
    channel: numOrNull(raw.channel),
    lqi: numOrNull(raw.lqi),
    rssiDbm: numOrNull(raw.rssiDbm ?? raw.rssi),
    beaconCount: numOrNull(raw.beaconCount) ?? beacons.length,
    beacons,
  };
}

function normalizeSignalMap(rawMap, minVal, maxVal) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object") return out;
  for (const [k, v] of Object.entries(rawMap)) {
    const n = numOrNull(v);
    if (n !== null && k) {
      out[String(k).slice(0, 80)] = clamp(n, minVal, maxVal);
    }
  }
  return out;
}

function normalizeBeaconList(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((b) => b && typeof b === "object" && (b.id || b.name || b.address))
    .slice(0, 40)
    .map((b) => ({
      id: String(b.id || b.address || b.name).slice(0, 80),
      name: b.name ? String(b.name).slice(0, 60) : "",
      rssi: numOrNull(b.rssi),
    }));
}

function normalizeSample(input, { overview, floorplan, lastUsbRadio } = {}) {
  const s = input && typeof input === "object" ? input : {};
  const floor = Math.max(1, parseInt(s.floor || "1", 10) || 1);
  const x = Number(s.x ?? 400);
  const y = Number(s.y ?? 300);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw Object.assign(new Error("Sample must provide finite numeric x and y coordinates"), { statusCode: 400 });
  }
  let usbRadio = normalizeUsbRadio(s.usbRadio);
  if (!usbRadio && lastUsbRadio && lastUsbRadio.ts) {
    const ageMs = Date.now() - Date.parse(lastUsbRadio.ts);
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= 10000) {
      usbRadio = lastUsbRadio;
    }
  }
  const zigbeeLqi =
    s.zigbeeLqi && typeof s.zigbeeLqi === "object" && Object.keys(s.zigbeeLqi).length
      ? normalizeSignalMap(s.zigbeeLqi, 0, 255)
      : buildZigbeeLqiSnapshot(overview);
  const room = findRoomAtPoint(floor, x, y, floorplan);
  return {
    id: s.id ? String(s.id).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) : `rf-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
    ts: s.ts || new Date().toISOString(),
    floor,
    x: Number(x.toFixed(1)),
    y: Number(y.toFixed(1)),
    source: ["tap", "pdr", "anchor", "auto"].includes(s.source) ? s.source : "tap",
    roomLabel: s.roomLabel ? String(s.roomLabel).slice(0, 80) : room.roomLabel,
    roomId: s.roomId ? String(s.roomId).slice(0, 80) : room.roomId,
    headingDeg: numOrNull(s.headingDeg),
    pitchDeg: numOrNull(s.pitchDeg),
    rollDeg: numOrNull(s.rollDeg),
    stepCount: numOrNull(s.stepCount),
    strideFt: numOrNull(s.strideFt),
    pressureHpa: numOrNull(s.pressureHpa),
    usbRadio,
    zigbeeLqi,
    bleBeacons: normalizeBeaconList(s.bleBeacons),
    wifiRssi: normalizeSignalMap(s.wifiRssi, -110, 0),
    photoRef: s.photoRef ? String(s.photoRef).slice(0, 180) : null,
    tourSessionId: s.tourSessionId ? String(s.tourSessionId).slice(0, 80) : null,
  };
}

/**
 * Parse Zigbee2MQTT bridge/response/networkmap raw JSON into normalized nodes & links.
 */
function parseZigbeeNetworkMap(rawMsg, devicesByIeee = null) {
  if (!rawMsg || typeof rawMsg !== "object") return null;
  const val = rawMsg.data && rawMsg.data.value ? rawMsg.data.value : rawMsg.value || rawMsg;
  const rawNodes = Array.isArray(val.nodes) ? val.nodes : [];
  const rawLinks = Array.isArray(val.links) ? val.links : [];
  if (!rawNodes.length && !rawLinks.length) return null;

  const ieeeNameMap = new Map();
  if (devicesByIeee && typeof devicesByIeee.get === "function") {
    for (const [ieee, dev] of devicesByIeee.entries()) {
      ieeeNameMap.set(String(ieee).toLowerCase(), dev.friendlyName || dev.name || ieee);
    }
  }

  const nodes = rawNodes.map((n) => {
    const ieee = String(n.ieeeAddr || n.ieee_address || "").toLowerCase();
    const friendlyName = n.friendlyName || n.friendly_name || ieeeNameMap.get(ieee) || ieee;
    if (ieee && friendlyName) ieeeNameMap.set(ieee, friendlyName);
    return {
      ieee,
      friendlyName,
      type: n.type || "Unknown",
      networkAddress: n.networkAddress ?? n.nwkAddress ?? null,
      failed: Array.isArray(n.failed) ? n.failed : [],
    };
  });

  let lqiSum = 0;
  let lqiCount = 0;
  const weakLinks = [];
  const links = rawLinks
    .map((l) => {
      const sourceIeee = String((l.source && l.source.ieeeAddr) || l.sourceIeeeAddr || l.source || "").toLowerCase();
      const targetIeee = String((l.target && l.target.ieeeAddr) || l.targetIeeeAddr || l.target || "").toLowerCase();
      const lqi = Number(l.linkquality ?? l.lqi ?? 0);
      if (!sourceIeee || !targetIeee || !Number.isFinite(lqi)) return null;
      const sourceName = ieeeNameMap.get(sourceIeee) || sourceIeee;
      const targetName = ieeeNameMap.get(targetIeee) || targetIeee;
      lqiSum += lqi;
      lqiCount += 1;
      const entry = {
        sourceIeee,
        targetIeee,
        sourceName,
        targetName,
        lqi: clamp(Math.round(lqi), 0, 255),
        depth: numOrNull(l.depth),
        relationship: l.relationship !== undefined ? l.relationship : null,
      };
      if (entry.lqi < 60) weakLinks.push(entry);
      return entry;
    })
    .filter(Boolean);

  return {
    capturedAt: new Date().toISOString(),
    nodeCount: nodes.length,
    routerCount: nodes.filter((n) => n.type === "Router").length,
    linkCount: links.length,
    avgLqi: lqiCount ? Math.round(lqiSum / lqiCount) : null,
    weakLinks: weakLinks.slice(0, 40),
    nodes,
    links,
  };
}

function rssiToLqiScore(rssiDbm) {
  if (typeof rssiDbm !== "number" || !Number.isFinite(rssiDbm)) return null;
  return clamp(Math.round(((rssiDbm + 100) / 65) * 255), 0, 255);
}

function lqiToApproxRssi(lqi) {
  return Math.round(-100 + (clamp(lqi, 0, 255) / 255) * 65);
}

function extractSampleCompositeLqi(sample) {
  if (!sample) return null;
  if (sample.usbRadio) {
    if (typeof sample.usbRadio.lqi === "number") return clamp(sample.usbRadio.lqi, 0, 255);
    if (typeof sample.usbRadio.rssiDbm === "number") return rssiToLqiScore(sample.usbRadio.rssiDbm);
    const bs = (sample.usbRadio.beacons || [])
      .map((b) => (typeof b.lqi === "number" ? b.lqi : rssiToLqiScore(b.rssiDbm)))
      .filter((v) => typeof v === "number")
      .sort((a, b) => b - a)
      .slice(0, 5);
    if (bs.length) return Math.round(bs.reduce((a, b) => a + b, 0) / bs.length);
  }
  if (sample.zigbeeLqi && typeof sample.zigbeeLqi === "object") {
    const vals = Object.values(sample.zigbeeLqi).filter((v) => typeof v === "number");
    if (vals.length) {
      vals.sort((a, b) => b - a);
      const top = vals.slice(0, 8);
      return Math.round(top.reduce((a, b) => a + b, 0) / top.length);
    }
  }
  return null;
}

function gradeLqi(lqi) {
  if (lqi >= 140) return "strong";
  if (lqi >= 90) return "good";
  if (lqi >= 50) return "weak";
  return "dead";
}

/**
 * Compute an IDW spatial RF heatmap grid for one floor from walk samples and pinned devices.
 */
function computeFloorHeatmap(floor, samples = [], floorplan = null, _overview = null) {
  const f = Math.max(1, parseInt(floor || "1", 10) || 1);
  const fpItems = ((floorplan && floorplan.items) || []).filter((it) => it && (Number(it.floor) || 1) === f);
  const floorSamples = (samples || []).filter((s) => s && (Number(s.floor) || 1) === f);

  const points = [];
  for (const s of floorSamples) {
    const lqi = extractSampleCompositeLqi(s);
    if (lqi !== null) points.push({ x: Number(s.x), y: Number(s.y), lqi, weightBoost: 1.5 });
  }
  for (const it of fpItems) {
    const lqi = it.liveDevice && it.liveDevice.state && typeof it.liveDevice.state.linkquality === "number"
      ? clamp(it.liveDevice.state.linkquality, 0, 255)
      : null;
    if (lqi !== null) points.push({ x: Number(it.x) || 0, y: Number(it.y) || 0, lqi, weightBoost: 1.0 });
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const it of fpItems) {
    const x1 = Number(it.x) || 0;
    const y1 = Number(it.y) || 0;
    const x2 = it.x2 !== undefined ? Number(it.x2) : x1 + (Number(it.width) || 30);
    const y2 = it.y2 !== undefined ? Number(it.y2) : y1 + (Number(it.height) || 30);
    minX = Math.min(minX, x1, x2);
    minY = Math.min(minY, y1, y2);
    maxX = Math.max(maxX, x1, x2);
    maxY = Math.max(maxY, y1, y2);
  }
  for (const p of floorSamples) {
    minX = Math.min(minX, Number(p.x) || 0);
    minY = Math.min(minY, Number(p.y) || 0);
    maxX = Math.max(maxX, Number(p.x) || 0);
    maxY = Math.max(maxY, Number(p.y) || 0);
  }
  if (!Number.isFinite(minX)) {
    minX = 180;
    minY = 40;
    maxX = 880;
    maxY = 640;
  }

  const spanX = Math.max(120, maxX - minX + 40);
  const spanY = Math.max(120, maxY - minY + 40);
  let cellSize = 40;
  while ((Math.ceil(spanX / cellSize) * Math.ceil(spanY / cellSize)) > 400) {
    cellSize += 10;
  }

  const radius = 190;
  const r2 = radius * radius;
  const cells = [];
  if (!points.length) return { floor: f, cellSize, pointCount: 0, cells };

  for (let gx = Math.floor((minX - 20) / cellSize) * cellSize; gx <= maxX + 20; gx += cellSize) {
    for (let gy = Math.floor((minY - 20) / cellSize) * cellSize; gy <= maxY + 20; gy += cellSize) {
      const cx = gx + cellSize / 2;
      const cy = gy + cellSize / 2;
      let wSum = 0;
      let valSum = 0;
      let nearCount = 0;
      for (const pt of points) {
        const dx = cx - pt.x;
        const dy = cy - pt.y;
        const d2 = dx * dx + dy * dy;
        if (d2 > r2) continue;
        nearCount += 1;
        const w = pt.weightBoost / Math.max(25, d2);
        wSum += w;
        valSum += w * pt.lqi;
      }
      if (!nearCount || wSum <= 0) continue;
      const lqi = Math.round(clamp(valSum / wSum, 0, 255));
      cells.push({
        x: gx,
        y: gy,
        lqi,
        rssiDbm: lqiToApproxRssi(lqi),
        samples: nearCount,
        grade: gradeLqi(lqi),
      });
    }
  }

  return { floor: f, cellSize, pointCount: points.length, cells };
}

function buildFeatureVector(reading) {
  const vec = new Map();
  if (!reading || typeof reading !== "object") return vec;

  if (reading.zigbeeLqi && typeof reading.zigbeeLqi === "object") {
    for (const [name, lqi] of Object.entries(reading.zigbeeLqi)) {
      const n = numOrNull(lqi);
      if (n !== null) vec.set(`z2m:${name}`, clamp(n / 255, 0, 1));
    }
  }
  if (reading.usbRadio && typeof reading.usbRadio === "object") {
    for (const b of reading.usbRadio.beacons || []) {
      const score = typeof b.lqi === "number" ? b.lqi / 255 : (rssiToLqiScore(b.rssiDbm) ?? 120) / 255;
      const key = `usb:${b.ieee || b.shortAddr || b.panId || "beacon"}:${b.channel ?? "0"}`;
      vec.set(key, clamp(score, 0, 1));
    }
    const baseScore = typeof reading.usbRadio.lqi === "number"
      ? reading.usbRadio.lqi / 255
      : typeof reading.usbRadio.rssiDbm === "number"
        ? (rssiToLqiScore(reading.usbRadio.rssiDbm) ?? 0) / 255
        : null;
    if (baseScore !== null) vec.set("usb:primary", clamp(baseScore, 0, 1));
  }
  for (const b of reading.bleBeacons || []) {
    const rssi = numOrNull(b.rssi);
    if (rssi !== null && b.id) vec.set(`ble:${b.id}`, clamp((rssi + 100) / 70, 0, 1));
  }
  if (reading.wifiRssi && typeof reading.wifiRssi === "object") {
    for (const [ap, rssi] of Object.entries(reading.wifiRssi)) {
      const n = numOrNull(rssi);
      if (n !== null) vec.set(`wifi:${ap}`, clamp((n + 100) / 70, 0, 1));
    }
  }
  return vec;
}

/**
 * Weighted k-NN RF fingerprint localizer across stored walk samples.
 */
function localizeReading(reading, samples = [], floorplan = null) {
  const queryVec = buildFeatureVector(reading);
  if (!queryVec.size) {
    return { ok: false, error: "No RF features (zigbeeLqi, usbRadio, bleBeacons, or wifiRssi) in reading", sampleCount: samples.length };
  }
  if (!samples.length) {
    return { ok: false, error: "No walk samples recorded yet", sampleCount: 0 };
  }

  const floorHint = numOrNull(reading && reading.floorHint);
  const scored = [];
  for (const s of samples) {
    const sv = buildFeatureVector(s);
    if (!sv.size) continue;
    let sqErr = 0;
    let shared = 0;
    for (const [k, qv] of queryVec.entries()) {
      if (sv.has(k)) {
        const diff = qv - sv.get(k);
        sqErr += diff * diff;
        shared += 1;
      }
    }
    if (!shared) continue;
    const unionCount = queryVec.size + sv.size - shared;
    const jaccard = shared / Math.max(1, unionCount);
    const rms = Math.sqrt(sqErr / shared);
    let dist = rms + (1 - jaccard) * 0.35;
    if (floorHint !== null && Number(s.floor) !== floorHint) dist *= 1.12;
    scored.push({ sample: s, dist, shared });
  }

  if (!scored.length) {
    return { ok: false, error: "No overlapping RF beacons/devices with stored samples", sampleCount: samples.length };
  }

  scored.sort((a, b) => a.dist - b.dist);
  const kMatches = scored.slice(0, 5);

  const floorVotes = new Map();
  for (const m of kMatches) {
    const fl = Number(m.sample.floor) || 1;
    const w = 1 / (m.dist * m.dist + 0.01);
    floorVotes.set(fl, (floorVotes.get(fl) || 0) + w);
  }
  let bestFloor = 1;
  let bestVote = -1;
  for (const [fl, v] of floorVotes.entries()) {
    if (v > bestVote) {
      bestVote = v;
      bestFloor = fl;
    }
  }

  const onFloor = kMatches.filter((m) => (Number(m.sample.floor) || 1) === bestFloor);
  let wSum = 0;
  let xSum = 0;
  let ySum = 0;
  for (const m of onFloor) {
    const w = 1 / (m.dist * m.dist + 0.01);
    wSum += w;
    xSum += w * Number(m.sample.x);
    ySum += w * Number(m.sample.y);
  }

  const x = Number((xSum / wSum).toFixed(1));
  const y = Number((ySum / wSum).toFixed(1));
  const room = findRoomAtPoint(bestFloor, x, y, floorplan);
  const bestDist = kMatches[0].dist;
  const confidence = Number(clamp(1 - bestDist / 0.85, 0.05, 0.99).toFixed(2));

  const tracker = {
    ok: true,
    ts: new Date().toISOString(),
    floor: bestFloor,
    x,
    y,
    roomLabel: room.roomLabel || onFloor[0].sample.roomLabel || null,
    roomId: room.roomId || onFloor[0].sample.roomId || null,
    confidence,
    sampleCount: samples.length,
    topMatches: kMatches.map((m) => ({
      id: m.sample.id,
      floor: m.sample.floor,
      x: m.sample.x,
      y: m.sample.y,
      roomLabel: m.sample.roomLabel,
      dist: Number(m.dist.toFixed(3)),
      shared: m.shared,
    })),
  };
  return tracker;
}

function deterministicJitter(key, radius = 18) {
  let h = 2166136261;
  const str = String(key || "");
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const angle = ((h >>> 0) % 360) * (Math.PI / 180);
  const mag = 8 + (((h >>> 8) % 100) / 100) * radius;
  return { dx: Math.round(Math.cos(angle) * mag), dy: Math.round(Math.sin(angle) * mag) };
}

/**
 * Estimate floorplan coordinates for unplaced Zigbee devices from mesh neighbor LQI + room boxes.
 */
function estimateUnplacedDevices(floorplan, overview, networkMap, _samples = []) {
  const items = (floorplan && Array.isArray(floorplan.items) ? floorplan.items : []) || [];
  const unplaced = (floorplan && Array.isArray(floorplan.unplacedDevices) ? floorplan.unplacedDevices : []) || [];

  const pinnedByName = new Map();
  const pinnedByIeee = new Map();
  const roomBoxesByRoomId = new Map();

  for (const it of items) {
    if (!it) continue;
    const isRoom = it.kind === "room" || String(it.type || "").toLowerCase() === "room";
    if (isRoom) {
      const cx = Math.round((Number(it.x) || 0) + (Number(it.width) || 100) / 2);
      const cy = Math.round((Number(it.y) || 0) + (Number(it.height) || 80) / 2);
      const box = { floor: Number(it.floor) || 1, x: cx, y: cy, label: it.label };
      const mappedIds = (it.roomTelemetry && it.roomTelemetry.mappedRoomIds) || [];
      for (const rid of mappedIds) {
        if (!roomBoxesByRoomId.has(rid)) roomBoxesByRoomId.set(rid, box);
      }
      const slug = String(it.label || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
      if (slug && !roomBoxesByRoomId.has(slug)) roomBoxesByRoomId.set(slug, box);
      continue;
    }
    const name = (it.liveDevice && it.liveDevice.name) || (it.deviceRef && it.deviceRef.source === "z2m" && it.deviceRef.id) || null;
    if (name) {
      const pos = { floor: Number(it.floor) || 1, x: Number(it.x) || 0, y: Number(it.y) || 0, name };
      pinnedByName.set(name, pos);
      const ieee = it.liveDevice && it.liveDevice.ieee ? String(it.liveDevice.ieee).toLowerCase() : null;
      if (ieee) pinnedByIeee.set(ieee, pos);
    }
  }

  // Index overview z2m devices by name -> ieee
  const ieeeByName = new Map();
  const floors = (overview && overview.house && Array.isArray(overview.house.floors) ? overview.house.floors : []) || [];
  for (const fl of floors) {
    for (const r of fl.rooms || []) {
      for (const d of r.devices || []) {
        if (d && d.source === "z2m" && d.ieee) {
          ieeeByName.set(d.name, String(d.ieee).toLowerCase());
          const pinned = pinnedByName.get(d.name);
          if (pinned) pinnedByIeee.set(String(d.ieee).toLowerCase(), pinned);
        }
      }
    }
  }

  const links = (networkMap && Array.isArray(networkMap.links) ? networkMap.links : []) || [];
  const estimates = [];

  for (const dev of unplaced) {
    if (!dev || dev.source !== "z2m") continue;
    const ieee = String(dev.ieee || ieeeByName.get(dev.name) || "").toLowerCase();
    const neighborHits = [];
    if (links.length) {
      for (const l of links) {
        let otherIeee = null;
        let otherName = null;
        if (ieee && l.sourceIeee === ieee) {
          otherIeee = l.targetIeee;
          otherName = l.targetName;
        } else if (ieee && l.targetIeee === ieee) {
          otherIeee = l.sourceIeee;
          otherName = l.sourceName;
        } else if (l.sourceName === dev.name) {
          otherIeee = l.targetIeee;
          otherName = l.targetName;
        } else if (l.targetName === dev.name) {
          otherIeee = l.sourceIeee;
          otherName = l.sourceName;
        }
        if (!otherIeee && !otherName) continue;
        const pos = (otherIeee && pinnedByIeee.get(otherIeee)) || (otherName && pinnedByName.get(otherName));
        if (pos && l.lqi > 0) {
          neighborHits.push({ pos, lqi: l.lqi });
        }
      }
    }

    const jitter = deterministicJitter(dev.name || dev.id, 18);
    if (neighborHits.length) {
      let wSum = 0;
      let xSum = 0;
      let ySum = 0;
      let lqiSum = 0;
      const floorVotes = new Map();
      for (const h of neighborHits) {
        const w = h.lqi * h.lqi;
        wSum += w;
        xSum += w * h.pos.x;
        ySum += w * h.pos.y;
        lqiSum += h.lqi;
        floorVotes.set(h.pos.floor, (floorVotes.get(h.pos.floor) || 0) + w);
      }
      let floor = 1;
      let bestVote = -1;
      for (const [fl, v] of floorVotes.entries()) {
        if (v > bestVote) { bestVote = v; floor = fl; }
      }
      const avgLqi = Math.round(lqiSum / neighborHits.length);
      const confidence = Number(clamp(0.42 + Math.min(0.4, neighborHits.length * 0.12) + (avgLqi / 255) * 0.15, 0.35, 0.94).toFixed(2));
      estimates.push({
        id: dev.id,
        source: "z2m",
        name: dev.name,
        category: dev.category,
        roomId: dev.roomId,
        floor,
        x: Math.round(xSum / wSum + jitter.dx),
        y: Math.round(ySum / wSum + jitter.dy),
        confidence,
        basis: "mesh_lqi",
        neighborCount: neighborHits.length,
        avgLqi,
      });
      continue;
    }

    const roomBox = dev.roomId ? roomBoxesByRoomId.get(dev.roomId) : null;
    if (roomBox) {
      estimates.push({
        id: dev.id,
        source: "z2m",
        name: dev.name,
        category: dev.category,
        roomId: dev.roomId,
        floor: roomBox.floor,
        x: roomBox.x + jitter.dx,
        y: roomBox.y + jitter.dy,
        confidence: 0.45,
        basis: "room_box",
        neighborCount: 0,
        avgLqi: null,
      });
    }
  }

  return { count: estimates.length, estimates };
}

function readPeersList(clusterDir = CLUSTER_DIR) {
  const raw = readJsonSafe(path.join(clusterDir, "peers.json"), []);
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.nodes)) return raw.nodes;
  return [];
}

async function replicateRfMapToPeers(rfState, cfg, opts = {}) {
  const clusterToken = (opts.clusterToken !== undefined ? opts.clusterToken : process.env.CLUSTER_TOKEN || "").trim();
  const selfNodeId = (opts.nodeId || process.env.NODE_ID || "").trim();
  const clusterDir = opts.clusterDir || CLUSTER_DIR;
  const peers = readPeersList(clusterDir);
  if (!clusterToken || !peers.length) return { replicated: 0, skipped: true };

  const basePath = (cfg && cfg.basePath) || "";
  const port = (cfg && cfg.port) || 3100;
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
      const res = await fetch(`http://${host}:${port}${basePath}/api/rf-map/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Cluster-Token": clusterToken,
        },
        body: JSON.stringify(rfState),
        signal: AbortSignal.timeout(4000),
      });
      return { nodeId: peer.nodeId || peer.id, ok: res.ok };
    })
  );

  return {
    replicated: results.filter((r) => r.status === "fulfilled" && r.value.ok).length,
    totalTargets: targets.length,
  };
}

function createRfMapper(opts = {}) {
  let state = loadRfMap(opts);

  function save() {
    state = saveRfMap(state, opts);
    return state;
  }

  function getState() {
    return state;
  }

  function getFullView({ floorplan, overview } = {}) {
    const floors = (floorplan && Array.isArray(floorplan.floors) && floorplan.floors.length ? floorplan.floors : [1]).slice();
    for (const s of state.samples) {
      if (s && s.floor && !floors.includes(s.floor)) floors.push(s.floor);
    }
    floors.sort((a, b) => a - b);

    const heatmaps = {};
    for (const f of floors) {
      heatmaps[String(f)] = computeFloorHeatmap(f, state.samples, floorplan, overview);
    }
    const deviceEstimates = estimateUnplacedDevices(floorplan, overview, state.networkMap, state.samples);
    return {
      ...state,
      floors,
      heatmaps,
      deviceEstimates,
      stats: {
        sampleCount: state.samples.length,
        hasNetworkMap: Boolean(state.networkMap),
        nodeCount: state.networkMap ? state.networkMap.nodeCount : 0,
        linkCount: state.networkMap ? state.networkMap.linkCount : 0,
        weakLinkCount: state.networkMap && Array.isArray(state.networkMap.weakLinks) ? state.networkMap.weakLinks.length : 0,
        estimatedDeviceCount: deviceEstimates.count,
      },
    };
  }

  function addSamples(input, ctx = {}) {
    const rawList = Array.isArray(input)
      ? input
      : input && Array.isArray(input.samples)
        ? input.samples
        : [input];
    if (!rawList.length) {
      throw Object.assign(new Error("No samples provided"), { statusCode: 400 });
    }
    const added = [];
    for (const raw of rawList) {
      const s = normalizeSample(raw, {
        overview: ctx.overview,
        floorplan: ctx.floorplan,
        lastUsbRadio: state.lastUsbRadio,
      });
      state.samples.push(s);
      added.push(s);
    }
    if (state.samples.length > MAX_SAMPLES) {
      state.samples = state.samples.slice(-MAX_SAMPLES);
    }
    save();
    return { added, state };
  }

  function deleteSample(id) {
    const before = state.samples.length;
    state.samples = state.samples.filter((s) => s && s.id !== id);
    if (state.samples.length === before) {
      throw Object.assign(new Error(`RF sample '${id}' not found`), { statusCode: 404 });
    }
    return save();
  }

  function clearSamples({ floor = null } = {}) {
    if (floor !== null && floor !== undefined && floor !== "") {
      const f = Math.max(1, parseInt(floor, 10) || 1);
      state.samples = state.samples.filter((s) => (Number(s.floor) || 1) !== f);
    } else {
      state.samples = [];
    }
    return save();
  }

  function updateCalibration(patch = {}) {
    state.calibration = normalizeCalibration({ ...state.calibration, ...patch });
    return save();
  }

  function recordUsbTelemetry(payload = {}) {
    const norm = normalizeUsbRadio(payload);
    if (!norm) {
      throw Object.assign(new Error("Invalid USB radio telemetry payload"), { statusCode: 400 });
    }
    state.lastUsbRadio = norm;
    save();
    return norm;
  }

  function updateNetworkMap(rawMsg, mqttSnap = null) {
    const mapByIeee = new Map();
    if (mqttSnap && Array.isArray(mqttSnap.devices)) {
      for (const d of mqttSnap.devices) {
        if (d && d.ieee) mapByIeee.set(String(d.ieee).toLowerCase(), d);
      }
    }
    const parsed = parseZigbeeNetworkMap(rawMsg, mapByIeee);
    if (!parsed) return null;
    state.networkMap = parsed;
    save();
    return parsed;
  }

  function localize(reading = {}, { floorplan, overview } = {}) {
    const merged = {
      ...reading,
      usbRadio: reading.usbRadio || (state.lastUsbRadio && Date.now() - Date.parse(state.lastUsbRadio.ts) <= 10000 ? state.lastUsbRadio : undefined),
      zigbeeLqi:
        reading.zigbeeLqi && Object.keys(reading.zigbeeLqi).length
          ? reading.zigbeeLqi
          : buildZigbeeLqiSnapshot(overview),
    };
    const res = localizeReading(merged, state.samples, floorplan);
    if (res.ok) {
      state.lastTracker = {
        ...res,
        headingDeg: numOrNull(reading.headingDeg),
        stepCount: numOrNull(reading.stepCount),
      };
      save();
    }
    return res;
  }

  function applySyncedState(raw) {
    state = saveRfMap(raw, opts);
    return state;
  }

  return {
    getState,
    getFullView,
    addSamples,
    deleteSample,
    clearSamples,
    updateCalibration,
    recordUsbTelemetry,
    updateNetworkMap,
    localize,
    applySyncedState,
    save,
  };
}

module.exports = {
  getRfMapFilePath,
  loadRfMap,
  saveRfMap,
  findRoomAtPoint,
  parseZigbeeNetworkMap,
  computeFloorHeatmap,
  localizeReading,
  estimateUnplacedDevices,
  replicateRfMapToPeers,
  createRfMapper,
};
