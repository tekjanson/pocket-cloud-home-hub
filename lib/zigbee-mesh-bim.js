"use strict";

const crypto = require("crypto");
const { resolveRoomIdForName, ROOM_BY_ID, FLOORS } = require("./house-model");

const FLOOR_ID_TO_LEVEL = new Map(FLOORS.map((f) => [f.id, f.level]));
const ANCHOR_BASES = new Set(["waymark_pinned", "rf_verified", "user_pinned"]);

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function numOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function slugify(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function lqiToRssiDbm(lqi) {
  const clean = clamp(Number(lqi) || 0, 0, 255);
  return Number((-100 + (clean / 255) * 65).toFixed(1));
}

/**
 * Estimate physical 3D separation (ft) from Zigbee LQI using indoor log-distance path loss.
 */
function lqiToEstDistanceFt(lqi, wallLossDb = 0, floorDelta = 0) {
  const cleanLqi = clamp(Number(lqi) || 0, 0, 255);
  if (cleanLqi <= 0) return 45.0;
  const rssi = -100 + (cleanLqi / 255) * 65;
  const p0 = -38.0;
  const n = 2.6;
  const floorLoss = Math.abs(Number(floorDelta) || 0) * 9.0;
  const budget = Math.max(0, p0 - rssi - (Number(wallLossDb) || 0) - floorLoss);
  const dist = Math.pow(10, budget / (10 * n));
  return Number(clamp(dist, 2.0, 55.0).toFixed(2));
}

function deterministicJitter(key, radiusFt = 2.0) {
  let h = 2166136261;
  const str = String(key || "");
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const angle = ((h >>> 0) % 360) * (Math.PI / 180);
  const mag = 0.25 * radiusFt + (((h >>> 8) % 100) / 100) * (0.75 * radiusFt);
  return {
    dx: Number((Math.cos(angle) * mag).toFixed(2)),
    dy: Number((Math.sin(angle) * mag).toFixed(2)),
  };
}

/**
 * Symmetrize directed Z2M networkmap links into undirected mesh edges.
 */
function normalizeNetworkMapLinks(networkMap) {
  if (!networkMap || typeof networkMap !== "object") return [];
  const val = networkMap.data && networkMap.data.value
    ? networkMap.data.value
    : (networkMap.value || networkMap);

  const rawNodes = Array.isArray(val.nodes) ? val.nodes : [];
  const rawLinks = Array.isArray(val.links) ? val.links : [];
  const nameByIeee = new Map();
  for (const n of rawNodes) {
    if (!n) continue;
    const ieee = String(n.ieeeAddr || n.ieee_address || n.ieee || "").toLowerCase();
    const fn = n.friendlyName || n.friendly_name || n.name || "";
    if (ieee && fn) nameByIeee.set(ieee, fn);
  }

  const edgeMap = new Map();
  for (const l of rawLinks) {
    if (!l) continue;
    const sIeee = String((l.source && l.source.ieeeAddr) || l.sourceIeeeAddr || l.sourceIeee || l.source || "").toLowerCase();
    const tIeee = String((l.target && l.target.ieeeAddr) || l.targetIeeeAddr || l.targetIeee || l.target || "").toLowerCase();
    const sName = l.sourceName || nameByIeee.get(sIeee) || sIeee;
    const tName = l.targetName || nameByIeee.get(tIeee) || tIeee;
    const keyA = sIeee || String(sName).toLowerCase();
    const keyB = tIeee || String(tName).toLowerCase();
    if (!keyA || !keyB || keyA === keyB) continue;

    const lqiVal = clamp(Math.round(Number(l.linkquality ?? l.lqi ?? 0) || 0), 0, 255);
    const forward = keyA < keyB;
    const pairKey = forward ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;

    if (!edgeMap.has(pairKey)) {
      edgeMap.set(pairKey, {
        aIeee: forward ? sIeee : tIeee,
        bIeee: forward ? tIeee : sIeee,
        aName: forward ? sName : tName,
        bName: forward ? tName : sName,
        lqiAB: null,
        lqiBA: null,
        relationship: l.relationship !== undefined ? l.relationship : null,
        depth: numOrNull(l.depth),
      });
    }
    const edge = edgeMap.get(pairKey);
    if (forward) {
      edge.lqiAB = edge.lqiAB === null ? lqiVal : Math.max(edge.lqiAB, lqiVal);
    } else {
      edge.lqiBA = edge.lqiBA === null ? lqiVal : Math.max(edge.lqiBA, lqiVal);
    }
    if (edge.relationship === null && l.relationship !== undefined) edge.relationship = l.relationship;
    if (edge.depth === null && l.depth !== undefined) edge.depth = numOrNull(l.depth);
  }

  const edges = [];
  for (const e of edgeMap.values()) {
    const ab = e.lqiAB;
    const ba = e.lqiBA;
    let lqi = 0;
    if (typeof ab === "number" && ab > 0 && typeof ba === "number" && ba > 0) {
      lqi = Math.round((ab + ba) / 2);
    } else {
      lqi = Math.max(ab || 0, ba || 0);
    }
    edges.push({
      ...e,
      lqi,
      weak: lqi < 60,
      active: lqi > 0,
      weight: lqi > 0 ? clamp(Math.pow(lqi / 255, 2), 0.05, 1.0) : 0.02,
    });
  }
  return edges;
}

/**
 * Classify how likely a Zigbee device is to physically relocate.
 */
function inferDeviceMobility(dev = {}) {
  const name = String(dev.name || dev.friendlyName || "").trim();
  const low = name.toLowerCase();
  const cat = String(dev.category || "").toLowerCase();
  const type = String(dev.type || "").toLowerCase();
  const pwr = String(dev.powerSource || "").toLowerCase();

  if (
    type === "coordinator" ||
    cat === "coordinator" ||
    cat === "lock" ||
    cat === "camera" ||
    cat === "thermostat" ||
    cat === "stairs" ||
    /overhead|over head|ceiling|fan\s*light|sink\s*light|pantry|foyer\s*light|sconce|recessed|freezer|charger|workstation-power|cluster-power/.test(low)
  ) {
    return { mobilityClass: "fixed", mobilityWeight: 0.15 };
  }

  if (
    cat === "remote" ||
    /remote|button|probe/.test(low) ||
    (type === "enddevice" && (pwr.includes("battery") || cat === "sensor"))
  ) {
    return { mobilityClass: "portable", mobilityWeight: 1.0 };
  }

  return { mobilityClass: "movable", mobilityWeight: 0.65 };
}

function defaultSpaceZFt(category, name, ceilingHeightFt = 9.0) {
  const c = String(category || "").toLowerCase();
  const n = String(name || "").toLowerCase();
  if (c === "light" || /overhead|over head|fan light|ceiling|hanging/.test(n)) {
    return Number(clamp(ceilingHeightFt - 0.6, 4.0, 12.0).toFixed(2));
  }
  if (c === "camera") return 7.2;
  if (c === "lock") return 3.6;
  if (c === "thermostat" || c === "sensor" || /-th\b/.test(n)) return 4.5;
  if (c === "remote" || /remote|button/.test(n)) return 3.2;
  if (c === "switch" || c === "coordinator") return 1.8;
  return 3.0;
}

const ROOM_LABEL_MATCHERS = [
  ["bedroom", (l) => l.includes("master bedroom") || l === "bedroom" || l.includes("rear bedroom")],
  ["bedroom_2", (l) => l.includes("bedroom 2") || l.includes("guest") || l === "den"],
  ["upstairs_bathroom", (l) => l.includes("upstairs bath") || l.includes("master bath")],
  ["kitchen", (l) => l.includes("kitchen")],
  ["dining_room", (l) => l.includes("dining")],
  ["sitting_room", (l) => l.includes("sitting") || l.includes("living")],
  ["office", (l) => l.includes("office") || l.includes("south room")],
  ["media_room", (l) => l.includes("media")],
  ["foyer", (l) => l.includes("foyer")],
  ["downstairs_bathroom", (l) => l.includes("downstairs bath") || l === "bath"],
  ["stairs", (l) => l.includes("stair") || l.includes("laundry")],
  ["garage", (l) => l.includes("garage")],
];

function spaceMatchesRoomId(sp, roomId) {
  if (!sp || !roomId) return false;
  if (sp.roomId === roomId) return true;
  if (Array.isArray(sp.roomIds) && sp.roomIds.includes(roomId)) return true;
  const lbl = String(sp.label || "").trim().toLowerCase();
  for (const [rid, fn] of ROOM_LABEL_MATCHERS) {
    if (rid === roomId && fn(lbl)) return true;
  }
  return false;
}

function defaultExpectedLevel(name, roomId) {
  const rid = roomId || resolveRoomIdForName(name);
  if (!rid || rid === "utility") return null;
  const meta = ROOM_BY_ID.get(rid);
  if (!meta) return null;
  const lvl = FLOOR_ID_TO_LEVEL.get(meta.floorId);
  return Number.isFinite(lvl) ? { level: lvl, roomId: rid, floorId: meta.floorId } : null;
}

function fallbackPointInPolygon(px, py, poly) {
  if (!Array.isArray(poly) || poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = Number(poly[i][0]);
    const yi = Number(poly[i][1]);
    const xj = Number(poly[j][0]);
    const yj = Number(poly[j][1]);
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function fallbackInteriorPoint(sp) {
  return {
    x: Number((Number(sp.xFt || 0) + Number(sp.widthFt || 8) / 2).toFixed(2)),
    y: Number((Number(sp.yFt || 0) + Number(sp.heightFt || 8) / 2).toFixed(2)),
  };
}

function formatRoomTitle(roomId) {
  if (!roomId) return "Unknown";
  const meta = ROOM_BY_ID.get(roomId);
  return meta ? meta.name : String(roomId).replace(/_/g, " ");
}

function semanticRoomPoint(node, sp, openings = [], slotIdx = 0, slotTotal = 1, ceilingFt = 9.0) {
  if (!sp) return { x: 25, y: 25, zFt: defaultSpaceZFt(node.category, node.name, ceilingFt) };
  const x0 = Number(sp.xFt) || 0;
  const y0 = Number(sp.yFt) || 0;
  const w = Math.max(2, Number(sp.widthFt) || 8);
  const h = Math.max(2, Number(sp.heightFt) || 8);
  const low = String(node.name || "").toLowerCase();
  const cat = String(node.category || "").toLowerCase();
  const zFt = defaultSpaceZFt(node.category, node.name, ceilingFt);

  // Snap door locks to matching door opening on the same floor
  if (cat === "lock" || /\block\b/.test(low)) {
    const doors = (openings || []).filter((op) => op && op.kind === "door" && Number(op.level) === Number(sp.level));
    let matchedDoor = null;
    if (low.includes("garage")) {
      matchedDoor = doors.find((d) => String(d.label || "").toLowerCase().includes("garage"));
    } else if (low.includes("front side")) {
      matchedDoor = doors.find((d) => Math.abs(Number(d.yFt) - y0) < 1.5) || doors.find((d) => Number(d.yFt) < 14);
    } else if (low.includes("back door")) {
      matchedDoor = doors.find((d) => Number(d.xFt) >= x0 && Number(d.xFt) <= x0 + w && Number(d.yFt) <= y0 + h + 0.5 && Number(d.yFt) >= y0 - 0.5)
        || doors.find((d) => Number(d.yFt) > 15 && Number(d.xFt) < 20);
    }
    if (matchedDoor) {
      const cx = x0 + w / 2;
      const cy = y0 + h / 2;
      const dx = cx - Number(matchedDoor.xFt);
      const dy = cy - Number(matchedDoor.yFt);
      const len = Math.hypot(dx, dy) || 1;
      return {
        x: Number(clamp(Number(matchedDoor.xFt) + (dx / len) * 0.8, x0 + 0.5, x0 + w - 0.5).toFixed(2)),
        y: Number(clamp(Number(matchedDoor.yFt) + (dy / len) * 0.8, y0 + 0.5, y0 + h - 0.5).toFixed(2)),
        zFt: 3.6,
      };
    }
  }

  // Spread devices cleanly inside a safe interior inset
  const total = Math.max(1, slotTotal);
  const cols = Math.max(1, Math.ceil(Math.sqrt(total)));
  const rows = Math.max(1, Math.ceil(total / cols));
  const col = slotIdx % cols;
  const row = Math.floor(slotIdx / cols);
  let fx = 0.22 + ((col + 0.5) / cols) * 0.56;
  let fy = 0.22 + ((row + 0.5) / rows) * 0.56;

  // Apply architectural directional name cues
  if (/street\s*side|corner\s*street|left\s*side/.test(low)) fx = clamp(0.18 + (col % 2) * 0.14, 0.14, 0.42);
  if (/bathroom|right\s*side/.test(low)) fx = clamp(0.68 + (col % 2) * 0.12, 0.58, 0.86);
  if (/kitchen/.test(low) && sp.roomId === "sitting_room") fx = clamp(0.74 + (col % 2) * 0.08, 0.65, 0.88);
  if (/wood\s*stove/.test(low)) { fx = clamp(fx, 0.16, 0.42); fy = clamp(fy, 0.18, 0.46); }
  if (/sink/.test(low) && sp.roomId === "kitchen") { fx = 0.80; fy = 0.45; }
  if (/pantry/.test(low) && sp.roomId === "kitchen") { fx = 0.18; fy = 0.80; }
  if (/buffet/.test(low)) { fy = 0.22; }
  if (/bed/.test(low)) { fx = 0.50; fy = 0.58; }

  return {
    x: Number((x0 + w * fx).toFixed(2)),
    y: Number((y0 + h * fy).toFixed(2)),
    zFt,
  };
}

function fallbackWallCrossings(x1, y1, x2, y2, level, walls) {
  let hits = 0;
  let totalLossDb = 0;
  const rdx = x2 - x1;
  const rdy = y2 - y1;
  for (const w of walls || []) {
    if (!w || Number(w.level) !== Number(level)) continue;
    const sdx = w.x2Ft - w.x1Ft;
    const sdy = w.y2Ft - w.y1Ft;
    const denom = rdx * sdy - rdy * sdx;
    if (Math.abs(denom) < 1e-6) continue;
    const t = ((w.x1Ft - x1) * sdy - (w.y1Ft - y1) * sdx) / denom;
    const u = ((w.x1Ft - x1) * rdy - (w.y1Ft - y1) * rdx) / denom;
    if (t > 0.02 && t < 0.98 && u > 0.02 && u < 0.98) {
      hits += 1;
      totalLossDb += Number(w.rfAttenuationDb || 3.5);
    }
  }
  return { hits, totalLossDb };
}

function computeLevelBounds(spaces = [], walls = []) {
  const byLevel = new Map();
  const addPt = (lvl, x, y) => {
    const cur = byLevel.get(lvl) || { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    cur.minX = Math.min(cur.minX, x);
    cur.minY = Math.min(cur.minY, y);
    cur.maxX = Math.max(cur.maxX, x);
    cur.maxY = Math.max(cur.maxY, y);
    byLevel.set(lvl, cur);
  };
  for (const sp of spaces) {
    const lvl = Number(sp.level) || 1;
    addPt(lvl, Number(sp.xFt) || 0, Number(sp.yFt) || 0);
    addPt(lvl, (Number(sp.xFt) || 0) + (Number(sp.widthFt) || 4), (Number(sp.yFt) || 0) + (Number(sp.heightFt) || 4));
  }
  for (const w of walls) {
    const lvl = Number(w.level) || 1;
    addPt(lvl, Number(w.x1Ft) || 0, Number(w.y1Ft) || 0);
    addPt(lvl, Number(w.x2Ft) || 0, Number(w.y2Ft) || 0);
  }
  const f1 = byLevel.get(1) || { minX: 15, minY: 2, maxX: 55, maxY: 55 };
  if (!byLevel.has(1)) byLevel.set(1, f1);
  return { byLevel, f1 };
}

function clampToSpaceOrBounds(x, y, space, bounds, level, polyFn, levelSpaces = []) {
  if (level === 0) {
    // Outdoors: allow exterior perimeter band up to 22 ft around Floor 1
    return {
      x: Number(clamp(x, bounds.minX - 22, bounds.maxX + 22).toFixed(2)),
      y: Number(clamp(y, bounds.minY - 22, bounds.maxY + 22).toFixed(2)),
    };
  }
  if (space) {
    const poly = Array.isArray(space.polygon) && space.polygon.length >= 3 ? space.polygon : null;
    if (poly && polyFn(x, y, poly)) {
      return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) };
    }
    const sx = clamp(x, Number(space.xFt) + 0.6, Number(space.xFt) + Math.max(1.2, Number(space.widthFt)) - 0.6);
    const sy = clamp(y, Number(space.yFt) + 0.6, Number(space.yFt) + Math.max(1.2, Number(space.heightFt)) - 0.6);
    if (!poly || polyFn(sx, sy, poly)) {
      return { x: Number(sx.toFixed(2)), y: Number(sy.toFixed(2)) };
    }
  }
  if (Array.isArray(levelSpaces) && levelSpaces.length > 0) {
    // Keep indoor nodes inside the nearest actual room polygon/rect (prevents landing in L/T cutouts)
    let bestPt = null;
    let bestDistSq = Infinity;
    for (const sp of levelSpaces) {
      const poly = Array.isArray(sp.polygon) && sp.polygon.length >= 3 ? sp.polygon : null;
      if (poly && polyFn(x, y, poly)) {
        return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) };
      }
      const x0 = Number(sp.xFt) + 0.5;
      const y0 = Number(sp.yFt) + 0.5;
      const x1 = Number(sp.xFt) + Math.max(1.0, Number(sp.widthFt)) - 0.5;
      const y1 = Number(sp.yFt) + Math.max(1.0, Number(sp.heightFt)) - 0.5;
      const cx = clamp(x, x0, Math.max(x0, x1));
      const cy = clamp(y, y0, Math.max(y0, y1));
      if (!poly && Math.abs(cx - x) < 1e-4 && Math.abs(cy - y) < 1e-4) {
        return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) };
      }
      const dSq = (cx - x) * (cx - x) + (cy - y) * (cy - y);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestPt = { x: Number(cx.toFixed(2)), y: Number(cy.toFixed(2)) };
      }
    }
    if (bestPt) return bestPt;
  }
  return {
    x: Number(clamp(x, bounds.minX + 0.5, bounds.maxX - 0.5).toFixed(2)),
    y: Number(clamp(y, bounds.minY + 0.5, bounds.maxY - 0.5).toFixed(2)),
  };
}

function buildNeighborSignature(nodeKey, adj) {
  const list = (adj.get(nodeKey) || [])
    .filter((e) => e.lqi > 0)
    .slice()
    .sort((a, b) => b.lqi - a.lqi)
    .slice(0, 5);
  return list.map((e) => ({
    key: e.otherKey,
    name: e.otherName,
    lqi: e.lqi,
    estDistFt: e.estDistFt,
  }));
}

function computeNeighborDrift(prevTop = [], nextTop = []) {
  if (!prevTop.length || !nextTop.length) return 0;
  const pMap = new Map(prevTop.map((n) => [String(n.name || n.key || "").toLowerCase(), n.lqi || 0]));
  const nMap = new Map(nextTop.map((n) => [String(n.name || n.key || "").toLowerCase(), n.lqi || 0]));
  const union = new Set([...pMap.keys(), ...nMap.keys()]);
  let shared = 0;
  let lqiDiffSum = 0;
  for (const k of union) {
    if (pMap.has(k) && nMap.has(k)) {
      shared += 1;
      lqiDiffSum += Math.abs(pMap.get(k) - nMap.get(k)) / 255;
    }
  }
  const jaccard = shared / Math.max(1, union.size);
  const avgDiff = shared ? lqiDiffSum / shared : 1;
  return Number(((1 - jaccard) * 0.65 + avgDiff * 0.35).toFixed(2));
}

/**
 * Solve 3D coordinates of the full Zigbee mesh inside the BIM coordinate frame
 * and detect device movement / relocation against the prior solved mesh.
 */
function solveZigbeeMesh3D({
  bimState = {},
  networkMap = null,
  overview = null,
  mqttSnapshot = null,
  previousMesh = null,
  countWallCrossings = fallbackWallCrossings,
  findInteriorPoint = fallbackInteriorPoint,
  pointInPolygon = fallbackPointInPolygon,
  expectedLevelForDeviceName = null,
} = {}) {
  const nowIso = new Date().toISOString();
  const spaces = Array.isArray(bimState.spaces) ? bimState.spaces : [];
  const walls = Array.isArray(bimState.walls) ? bimState.walls : [];
  const existingBimDevs = Array.isArray(bimState.devices) ? bimState.devices : [];
  const levelsArr = Array.isArray(bimState.levels) ? bimState.levels : [];
  const { byLevel: boundsByLevel, f1: f1Bounds } = computeLevelBounds(spaces, walls);

  const getBounds = (lvl) => boundsByLevel.get(Number(lvl)) || f1Bounds;
  const getCeilingFt = (lvl) => {
    const found = levelsArr.find((l) => Number(l.level) === Number(lvl));
    return found ? Number(found.ceilingHeightFt) || 9.0 : 9.0;
  };

  // 1. Index unified Zigbee devices from overview, mqttSnapshot, networkMap, and BIM anchors
  const nodeByKey = new Map();
  const keyByIeee = new Map();
  const keyByName = new Map();

  const registerNode = (raw) => {
    const name = String(raw.name || raw.friendlyName || raw.ieee || "").trim();
    if (!name) return null;
    const ieee = raw.ieee ? String(raw.ieee).toLowerCase() : "";
    const lowName = name.toLowerCase();
    const existingKey = (ieee && keyByIeee.get(ieee)) || keyByName.get(lowName);
    if (existingKey && nodeByKey.has(existingKey)) {
      const cur = nodeByKey.get(existingKey);
      if (ieee && !cur.ieee) { cur.ieee = ieee; keyByIeee.set(ieee, existingKey); }
      if (raw.type && cur.type === "Unknown") cur.type = raw.type;
      if (raw.category && (!cur.category || cur.category === "device")) cur.category = raw.category;
      if (raw.roomId && (!cur.roomId || cur.roomId === "utility")) cur.roomId = raw.roomId;
      if (raw.powerSource && !cur.powerSource) cur.powerSource = raw.powerSource;
      if (raw.availability && cur.availability === "unknown") cur.availability = raw.availability;
      if (numOrNull(raw.liveLqi) !== null) cur.liveLqi = Number(raw.liveLqi);
      if (raw.liveState) cur.liveState = { ...(cur.liveState || {}), ...raw.liveState };
      return cur;
    }

    const key = ieee || `name:${lowName}`;
    const resolvedRoom = raw.roomId || resolveRoomIdForName(name);
    const item = {
      key,
      id: raw.id || `bim-mesh-${slugify(name)}`,
      name,
      ieee: ieee || null,
      shortHex: raw.shortHex || null,
      type: raw.type || (lowName === "coordinator" ? "Coordinator" : "EndDevice"),
      category: raw.category || (lowName === "coordinator" ? "coordinator" : "device"),
      powerSource: raw.powerSource || "",
      roomId: resolvedRoom,
      availability: raw.availability || "unknown",
      liveLqi: numOrNull(raw.liveLqi),
      liveState: raw.liveState || null,
      anchor: false,
      anchorBasis: null,
      level: 1,
      xFt: null,
      yFt: null,
      zFt: null,
      fixedSpace: null,
    };
    nodeByKey.set(key, item);
    if (ieee) keyByIeee.set(ieee, key);
    keyByName.set(lowName, key);
    return item;
  };

  // Seed Coordinator + overview Zigbee devices
  const ovZ2m = (overview && overview.zigbee && Array.isArray(overview.zigbee.devices)) ? overview.zigbee.devices : [];
  for (const d of ovZ2m) {
    if (!d) continue;
    registerNode({
      name: d.name,
      ieee: d.ieee,
      type: d.type,
      category: d.category,
      roomId: d.roomId,
      availability: d.availability,
      liveLqi: d.state && typeof d.state.linkquality === "number" ? d.state.linkquality : null,
      liveState: d.state ? {
        on: d.state.state === "ON" ? true : d.state.state === "OFF" ? false : null,
        powerW: typeof d.state.power === "number" ? Number(d.state.power.toFixed(1)) : null,
        tempC: typeof d.state.temperature === "number" ? Number(d.state.temperature.toFixed(1)) : null,
        battery: typeof d.state.battery === "number" ? d.state.battery : null,
        linkquality: typeof d.state.linkquality === "number" ? d.state.linkquality : null,
        availability: d.availability || "unknown",
      } : null,
    });
  }

  // Supplement from mqttSnapshot.devices (handle array or plain object gracefully)
  const mqRawDevs = mqttSnapshot && mqttSnapshot.devices;
  const mqDevs = Array.isArray(mqRawDevs)
    ? mqRawDevs
    : (mqRawDevs && typeof mqRawDevs === "object" ? Object.values(mqRawDevs) : []);
  for (const d of mqDevs) {
    if (!d) continue;
    const fn = d.friendlyName || d.name;
    if (!fn) continue;
    registerNode({
      name: fn,
      ieee: d.ieee,
      shortHex: d.networkAddress !== undefined && d.networkAddress !== null
        ? `0x${(Number(d.networkAddress) >>> 0).toString(16).padStart(4, "0")}`
        : null,
      type: d.type,
      powerSource: d.powerSource,
      availability: d.availability,
      liveLqi: d.state && typeof d.state.linkquality === "number" ? d.state.linkquality : null,
    });
  }

  // Supplement from networkMap.nodes
  const nmNodes = (networkMap && Array.isArray(networkMap.nodes)) ? networkMap.nodes : [];
  for (const n of nmNodes) {
    if (!n) continue;
    registerNode({
      name: n.friendlyName || n.name || n.ieee,
      ieee: n.ieee || n.ieeeAddr || n.ieee_address,
      shortHex: n.networkAddress !== undefined && n.networkAddress !== null
        ? `0x${(Number(n.networkAddress) >>> 0).toString(16).padStart(4, "0")}`
        : null,
      type: n.type || "Unknown",
    });
  }

  // Register hard anchors from existing BIM devices (exclude canonical non-Zigbee landmarks)
  for (const bd of existingBimDevs) {
    if (!bd || !bd.name) continue;
    if (bd.source === "landmark" || bd.category === "landmark") continue;
    if (bd.source && bd.source !== "z2m" && bd.category !== "coordinator") continue;
    const isAnchor = ANCHOR_BASES.has(bd.basis);
    const node = registerNode({
      id: bd.id,
      name: bd.name,
      ieee: bd.ieee,
      shortHex: bd.shortHex,
      category: bd.category,
      roomId: isAnchor ? bd.roomId : null,
    });
    if (!node) continue;
    if (isAnchor) {
      node.anchor = true;
      node.anchorBasis = bd.basis;
      node.level = Number(bd.level) || 1;
      node.xFt = Number(bd.xFt);
      node.yFt = Number(bd.yFt);
      node.zFt = Number.isFinite(Number(bd.zFt)) ? Number(bd.zFt) : defaultSpaceZFt(node.category, node.name, getCeilingFt(node.level));
    }
  }

  // 2. Build undirected active-only mesh adjacency graph (ignore dead LQI=0 links)
  const rawEdges = normalizeNetworkMapLinks(networkMap);
  const adj = new Map();
  const edges = [];
  let zeroLqiFiltered = 0;

  const resolveEndpoint = (ieee, name) => {
    const cleanIeee = String(ieee || "").toLowerCase();
    const cleanName = String(name || "").trim().toLowerCase();
    return (cleanIeee && keyByIeee.get(cleanIeee)) || (cleanName && keyByName.get(cleanName)) || null;
  };

  for (const e of rawEdges) {
    if (!e.active || e.lqi <= 0) {
      zeroLqiFiltered += 1;
      continue;
    }
    const aKey = resolveEndpoint(e.aIeee, e.aName);
    const bKey = resolveEndpoint(e.bIeee, e.bName);
    if (!aKey || !bKey || aKey === bKey) continue;
    const nodeA = nodeByKey.get(aKey);
    const nodeB = nodeByKey.get(bKey);
    const edgeObj = {
      aKey,
      bKey,
      aName: nodeA.name,
      bName: nodeB.name,
      aIeee: nodeA.ieee,
      bIeee: nodeB.ieee,
      lqi: e.lqi,
      lqiAB: e.lqiAB,
      lqiBA: e.lqiBA,
      weak: e.weak,
      active: e.active,
      weight: e.weight,
      relationship: e.relationship,
      depth: e.depth,
      estDistFt: lqiToEstDistanceFt(e.lqi),
    };
    edges.push(edgeObj);
    if (!adj.has(aKey)) adj.set(aKey, []);
    if (!adj.has(bKey)) adj.set(bKey, []);
    adj.get(aKey).push({ otherKey: bKey, otherName: nodeB.name, lqi: e.lqi, weight: e.weight, active: e.active, estDistFt: edgeObj.estDistFt, edge: edgeObj });
    adj.get(bKey).push({ otherKey: aKey, otherName: nodeA.name, lqi: e.lqi, weight: e.weight, active: e.active, estDistFt: edgeObj.estDistFt, edge: edgeObj });
  }

  // 3. Assign floor levels, ground Coordinator to Office, and match BIM space priors
  const getExpectedLvl = expectedLevelForDeviceName || ((nm) => defaultExpectedLevel(nm));
  const spacesByLevel = new Map();
  for (const sp of spaces) {
    const lvl = Number(sp.level) || 1;
    if (!spacesByLevel.has(lvl)) spacesByLevel.set(lvl, []);
    spacesByLevel.get(lvl).push(sp);
  }

  // First pass: ground Coordinator + known rooms and anchors
  for (const node of nodeByKey.values()) {
    node.mobility = inferDeviceMobility(node);
    const isCoord = node.type === "Coordinator" || node.category === "coordinator" || node.name.toLowerCase() === "coordinator";
    if (isCoord) {
      node.type = "Coordinator";
      node.category = "coordinator";
    }
    if (node.anchor) {
      const spList = spacesByLevel.get(node.level) || [];
      node.fixedSpace = spList.find((sp) => spaceMatchesRoomId(sp, node.roomId)) || null;
      continue;
    }
    if (isCoord) {
      node.roomId = "office";
      node.level = 1;
      node.levelLocked = true;
      node.isKgGrounded = true;
    } else {
      const exp = getExpectedLvl(node.name);
      if (exp) {
        node.level = exp.level;
        node.roomId = exp.roomId || node.roomId;
        node.levelLocked = true;
      } else if (node.roomId && node.roomId !== "utility") {
        const meta = ROOM_BY_ID.get(node.roomId);
        const lvl = meta ? FLOOR_ID_TO_LEVEL.get(meta.floorId) : null;
        node.level = Number.isFinite(lvl) ? lvl : 1;
        node.levelLocked = Number.isFinite(lvl);
      } else {
        node.level = 1;
        node.levelLocked = false;
      }
    }

    const spList = spacesByLevel.get(node.level) || [];
    const matchingSpaces = spList.filter((sp) => spaceMatchesRoomId(sp, node.roomId));
    if (matchingSpaces.length) {
      node.fixedSpace = matchingSpaces[0];
    }
  }

  // Infer floor for unlocked utility nodes from locked neighbors
  const inferLevelFromNeighbors = (node) => {
    const nbrs = adj.get(node.key) || [];
    const votes = new Map();
    for (const nb of nbrs) {
      if (!nb.active) continue;
      const other = nodeByKey.get(nb.otherKey);
      if (!other) continue;
      const confidenceBoost = other.anchor ? 2.2 : (other.isKgGrounded ? 1.8 : (other.levelLocked ? 1.5 : 0.6));
      const v = Math.pow(nb.lqi / 255, 2) * confidenceBoost;
      votes.set(other.level, (votes.get(other.level) || 0) + v);
    }
    let bestLvl = node.level || 1;
    let bestVote = -1;
    for (const [lvl, score] of votes.entries()) {
      if (score > bestVote) {
        bestVote = score;
        bestLvl = lvl;
      }
    }
    return bestLvl;
  };

  // 2-hop RF room voting for unlocked utility devices (ZRP-*, Remote-*, unknown EndDevices)
  const findSpaceByRoom = (roomId, preferLevel = null) => {
    if (!roomId || roomId === "utility") return null;
    if (preferLevel !== null) {
      const spList = spacesByLevel.get(Number(preferLevel)) || [];
      const exact = spList.find((sp) => spaceMatchesRoomId(sp, roomId));
      if (exact) return exact;
    }
    return spaces.find((sp) => spaceMatchesRoomId(sp, roomId)) || null;
  };

  for (const node of nodeByKey.values()) {
    if (node.anchor || node.isKgGrounded) continue;
    if (!node.levelLocked) {
      node.level = inferLevelFromNeighbors(node);
    }
    if (node.roomId === "utility") {
      const nbrs = (adj.get(node.key) || []).filter((nb) => nb.active && nb.lqi > 0);
      if (!nbrs.length) {
        node.unlinkedUtility = true;
        node.placementStatus = "unlinked";
        node.inferredRfRoomId = null;
        node.locationReason = "No active RF links in current Z2M mesh scan (sleeping or unplugged)";
        continue;
      }
      const roomScores = new Map();
      const maxLqiByRoom = new Map();
      const contribList = [];
      for (const nb of nbrs) {
        const other = nodeByKey.get(nb.otherKey);
        if (!other) continue;
        if (other.roomId && other.roomId !== "utility") {
          const w = Math.pow(nb.lqi / 255, 2) * (other.anchor || other.isKgGrounded ? 1.45 : 1.0);
          roomScores.set(other.roomId, (roomScores.get(other.roomId) || 0) + w);
          maxLqiByRoom.set(other.roomId, Math.max(maxLqiByRoom.get(other.roomId) || 0, nb.lqi));
          contribList.push({ lqi: nb.lqi, name: other.name, roomId: other.roomId });
        } else {
          // 2-hop via linked utility router
          for (const nb2 of adj.get(other.key) || []) {
            if (!nb2.active || nb2.otherKey === node.key) continue;
            const hop2 = nodeByKey.get(nb2.otherKey);
            if (!hop2 || !hop2.roomId || hop2.roomId === "utility") continue;
            const effLqi = Math.min(nb.lqi, nb2.lqi);
            const w2 = 0.35 * Math.pow(effLqi / 255, 2);
            roomScores.set(hop2.roomId, (roomScores.get(hop2.roomId) || 0) + w2);
            maxLqiByRoom.set(hop2.roomId, Math.max(maxLqiByRoom.get(hop2.roomId) || 0, effLqi));
          }
        }
      }
      const rankedRooms = Array.from(roomScores.entries()).sort((a, b) => b[1] - a[1]);
      if (rankedRooms.length) {
        const [topRoomId, topScore] = rankedRooms[0];
        const totalScore = rankedRooms.reduce((s, [, v]) => s + v, 0) || 1;
        const runner = rankedRooms[1] && rankedRooms[1][1] >= topScore * 0.68 ? rankedRooms[1][0] : null;
        node.inferredRfRoomId = topRoomId;
        const meta = ROOM_BY_ID.get(topRoomId);
        const topRoomLvl = meta ? FLOOR_ID_TO_LEVEL.get(meta.floorId) : null;
        if (Number.isFinite(topRoomLvl)) {
          node.level = topRoomLvl;
          node.levelLocked = true;
        }
        node.softTargetSpace = findSpaceByRoom(topRoomId, node.level);
        const topMaxLqi = maxLqiByRoom.get(topRoomId) || Math.max(...nbrs.map((x) => x.lqi));
        node.inferredRoomConfidence = Number(clamp(0.42 + (topScore / totalScore) * 0.35 + (topMaxLqi / 255) * 0.2, 0.35, 0.94).toFixed(2));
        const topEv = contribList.sort((a, b) => b.lqi - a.lqi).slice(0, 2);
        const roomLabel = runner ? `${formatRoomTitle(topRoomId)} / ${formatRoomTitle(runner)}` : formatRoomTitle(topRoomId);
        const evText = topEv.length
          ? topEv.map((e) => `LQI ${e.lqi} to ${e.name} (${formatRoomTitle(e.roomId)})`).join(", ")
          : `LQI ${Math.max(...nbrs.map((x) => x.lqi))} via ${nbrs[0].otherName}`;
        node.locationReason = `Near ${roomLabel} — ${evText}`;
      } else {
        node.inferredRoomConfidence = 0.35;
        node.locationReason = `RF neighbor: ${nbrs[0].otherName} (LQI ${nbrs[0].lqi})`;
      }
    }
  }

  // 4. Initialize 3D positions using semantic room slots
  const openings = Array.isArray(bimState.openings) ? bimState.openings : [];
  const prevNodesByName = new Map();
  if (previousMesh && Array.isArray(previousMesh.nodes)) {
    for (const pn of previousMesh.nodes) {
      if (pn && pn.name) prevNodesByName.set(pn.name.toLowerCase(), pn);
    }
  }

  const getSpacesForLevel = (lvl) => {
    const list = spacesByLevel.get(Number(lvl)) || [];
    return list.length ? list : (spacesByLevel.get(1) || []);
  };

  const slotsBySpace = new Map();
  for (const node of nodeByKey.values()) {
    if (node.anchor || !node.fixedSpace) continue;
    const sid = node.fixedSpace.id;
    if (!slotsBySpace.has(sid)) slotsBySpace.set(sid, []);
    slotsBySpace.get(sid).push(node);
  }
  for (const list of slotsBySpace.values()) {
    list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  let unlinkedSeq = 0;
  for (const node of nodeByKey.values()) {
    if (node.anchor) continue;
    const b = getBounds(node.level);
    const lvlSpaces = getSpacesForLevel(node.level);
    const ceilFt = getCeilingFt(node.level);
    const jit = deterministicJitter(node.name, 1.4);

    if (node.fixedSpace) {
      if (node.isKgGrounded) {
        const c = findInteriorPoint(node.fixedSpace);
        const clamped = clampToSpaceOrBounds(c.x - 1.8, c.y + 1.2, node.fixedSpace, b, node.level, pointInPolygon, lvlSpaces);
        node.xFt = clamped.x;
        node.yFt = clamped.y;
        node.zFt = 2.8;
      } else {
        const list = slotsBySpace.get(node.fixedSpace.id) || [node];
        const idx = Math.max(0, list.indexOf(node));
        const sem = semanticRoomPoint(node, node.fixedSpace, openings, idx, list.length, ceilFt);
        const clamped = clampToSpaceOrBounds(sem.x, sem.y, node.fixedSpace, b, node.level, pointInPolygon, lvlSpaces);
        node.xFt = clamped.x;
        node.yFt = clamped.y;
        node.zFt = sem.zFt;
      }
    } else if (node.unlinkedUtility) {
      const officeSp = findSpaceByRoom("office", 1);
      const basePt = officeSp ? { x: officeSp.xFt + 1.5, y: officeSp.yFt + officeSp.heightFt - 1.5 } : { x: f1Bounds.minX + 1.5, y: f1Bounds.maxY - 1.5 };
      const col = unlinkedSeq % 4;
      const row = Math.floor(unlinkedSeq / 4);
      unlinkedSeq += 1;
      const clamped = clampToSpaceOrBounds(basePt.x + col * 1.1, basePt.y - row * 1.1, officeSp, b, node.level, pointInPolygon, lvlSpaces);
      node.xFt = clamped.x;
      node.yFt = clamped.y;
      node.zFt = defaultSpaceZFt(node.category, node.name, ceilFt);
    } else if (node.softTargetSpace) {
      const c = findInteriorPoint(node.softTargetSpace);
      const clamped = clampToSpaceOrBounds(c.x + jit.dx, c.y + jit.dy, node.softTargetSpace, b, node.level, pointInPolygon, lvlSpaces);
      node.xFt = clamped.x;
      node.yFt = clamped.y;
      node.zFt = defaultSpaceZFt(node.category, node.name, ceilFt);
    } else if (node.level === 0) {
      // Outdoors: place outside Floor 1 footprint perimeter
      const cx = (f1Bounds.minX + f1Bounds.maxX) / 2;
      const baseY = node.roomId === "shed" ? f1Bounds.maxY + 8 : f1Bounds.minY - 8;
      node.xFt = Number((cx + jit.dx * 3).toFixed(2));
      node.yFt = Number((baseY + jit.dy).toFixed(2));
      node.zFt = defaultSpaceZFt(node.category, node.name, ceilFt);
    } else {
      const cx = (b.minX + b.maxX) / 2;
      const cy = (b.minY + b.maxY) / 2;
      const clamped = clampToSpaceOrBounds(cx + jit.dx * 2.5, cy + jit.dy * 2.5, null, b, node.level, pointInPolygon, lvlSpaces);
      node.xFt = clamped.x;
      node.yFt = clamped.y;
      node.zFt = defaultSpaceZFt(node.category, node.name, ceilFt);
    }
  }

  // Warm-start un-roomed linked nodes toward weighted centroid of anchored / room-pinned neighbors
  for (let pass = 0; pass < 3; pass++) {
    for (const node of nodeByKey.values()) {
      if (node.anchor || node.fixedSpace || node.unlinkedUtility) continue;
      const nbrs = adj.get(node.key) || [];
      let wSum = 0;
      let xSum = 0;
      let ySum = 0;
      for (const nb of nbrs) {
        if (!nb.active) continue;
        const other = nodeByKey.get(nb.otherKey);
        if (!other) continue;
        const w = nb.weight * (other.anchor ? 2.5 : (other.isKgGrounded ? 2.0 : (other.fixedSpace ? 1.5 : 0.7)));
        wSum += w;
        xSum += w * other.xFt;
        ySum += w * other.yFt;
      }
      if (wSum > 0) {
        const jit = deterministicJitter(node.name, 1.0);
        const clamped = clampToSpaceOrBounds(xSum / wSum + jit.dx * 0.35, ySum / wSum + jit.dy * 0.35, null, getBounds(node.level), node.level, pointInPolygon, getSpacesForLevel(node.level));
        node.xFt = clamped.x;
        node.yFt = clamped.y;
      }
    }
  }

  // 5. Anchor-constrained wall-aware spring relaxation (60 iterations)
  const allNodes = Array.from(nodeByKey.values());
  const ITERS = 60;
  for (let iter = 0; iter < ITERS; iter++) {
    const lr = 0.25 - (0.21 * iter) / (ITERS - 1);
    const forces = new Map();
    for (const n of allNodes) forces.set(n.key, { fx: 0, fy: 0, wTotal: 0 });

    // Edge spring forces
    for (const edge of edges) {
      const a = nodeByKey.get(edge.aKey);
      const b = nodeByKey.get(edge.bKey);
      if (!a || !b) continue;

      const floorDelta = Math.abs(Number(a.level) - Number(b.level));
      let wallLossDb = 0;
      if (floorDelta === 0 && walls.length && iter % 4 === 0) {
        wallLossDb = countWallCrossings(a.xFt, a.yFt, b.xFt, b.yFt, a.level, walls).totalLossDb;
        edge._lastWallLoss = wallLossDb;
      } else {
        wallLossDb = edge._lastWallLoss || 0;
      }

      const targetDist = lqiToEstDistanceFt(edge.lqi, wallLossDb * 0.65, floorDelta);
      const dx = b.xFt - a.xFt;
      const dy = b.yFt - a.yFt;
      const curDist = Math.hypot(dx, dy);
      if (curDist < 1e-4) {
        const jit = deterministicJitter(`${a.name}:${b.name}`, 1.0);
        if (!a.anchor) { forces.get(a.key).fx -= jit.dx * 0.5; forces.get(a.key).fy -= jit.dy * 0.5; }
        if (!b.anchor) { forces.get(b.key).fx += jit.dx * 0.5; forces.get(b.key).fy += jit.dy * 0.5; }
        continue;
      }

      const diff = curDist - targetDist;
      const ux = dx / curDist;
      const uy = dy / curDist;
      const baseW = edge.active ? edge.weight : 0.02;

      if (!a.anchor && !a.unlinkedUtility) {
        const wA = baseW * (b.anchor ? 1.8 : (b.isKgGrounded ? 1.5 : 1.0));
        const fa = forces.get(a.key);
        fa.fx += ux * diff * wA;
        fa.fy += uy * diff * wA;
        fa.wTotal += wA;
      }
      if (!b.anchor && !b.unlinkedUtility) {
        const wB = baseW * (a.anchor ? 1.8 : (a.isKgGrounded ? 1.5 : 1.0));
        const fb = forces.get(b.key);
        fb.fx -= ux * diff * wB;
        fb.fy -= uy * diff * wB;
        fb.wTotal += wB;
      }
    }

    // Soft room prior pull + short-range repulsion
    for (let i = 0; i < allNodes.length; i++) {
      const a = allNodes[i];
      if (a.anchor || a.unlinkedUtility) continue;
      const fa = forces.get(a.key);
      if (a.fixedSpace) {
        const c = findInteriorPoint(a.fixedSpace);
        const rWeight = a.isKgGrounded ? 1.8 : 0.55;
        fa.fx += (c.x - a.xFt) * rWeight;
        fa.fy += (c.y - a.yFt) * rWeight;
        fa.wTotal += rWeight;
      } else if (a.softTargetSpace) {
        const c = findInteriorPoint(a.softTargetSpace);
        const rWeight = 0.24;
        fa.fx += (c.x - a.xFt) * rWeight;
        fa.fy += (c.y - a.yFt) * rWeight;
        fa.wTotal += rWeight;
      }

      for (let j = i + 1; j < allNodes.length; j++) {
        const b = allNodes[j];
        if (b.unlinkedUtility || Number(a.level) !== Number(b.level)) continue;
        const dx = b.xFt - a.xFt;
        const dy = b.yFt - a.yFt;
        const d = Math.hypot(dx, dy);
        if (d > 0.01 && d < 1.8) {
          const push = (1.8 - d) * 0.35;
          const ux = dx / d;
          const uy = dy / d;
          fa.fx -= ux * push;
          fa.fy -= uy * push;
          if (!b.anchor) {
            const fb = forces.get(b.key);
            fb.fx += ux * push;
            fb.fy += uy * push;
          }
        }
      }
    }

    // Integrate positions with bounds & space containment
    for (const n of allNodes) {
      if (n.anchor || n.unlinkedUtility) continue;
      const f = forces.get(n.key);
      const norm = Math.max(1.0, f.wTotal);
      const stepX = clamp((f.fx / norm) * lr, -2.5, 2.5);
      const stepY = clamp((f.fy / norm) * lr, -2.5, 2.5);
      const b = getBounds(n.level);
      const clamped = clampToSpaceOrBounds(n.xFt + stepX, n.yFt + stepY, n.fixedSpace, b, n.level, pointInPolygon, getSpacesForLevel(n.level));
      n.xFt = clamped.x;
      n.yFt = clamped.y;
    }

    // Discrete floor refinement for un-roomed utility nodes at iterations 20 and 40
    if (iter === 20 || iter === 40) {
      for (const n of allNodes) {
        if (!n.anchor && !n.levelLocked) {
          const nextLvl = inferLevelFromNeighbors(n);
          if (nextLvl !== n.level) {
            n.level = nextLvl;
            n.zFt = defaultSpaceZFt(n.category, n.name, getCeilingFt(nextLvl));
            const clamped = clampToSpaceOrBounds(n.xFt, n.yFt, null, getBounds(nextLvl), nextLvl, pointInPolygon, getSpacesForLevel(nextLvl));
            n.xFt = clamped.x;
            n.yFt = clamped.y;
          }
        }
      }
    }
  }

  // 6. Post-solve metrics, inferred room containment, movement detection & trails
  const prevTrails = (previousMesh && previousMesh.trails && typeof previousMesh.trails === "object") ? previousMesh.trails : {};
  const nextTrails = {};
  const movements = [];
  const diffs = [];
  const outNodes = [];

  for (const n of allNodes) {
    const nbrs = adj.get(n.key) || [];
    const activeNbrs = nbrs.filter((x) => x.active);
    const avgLqi = activeNbrs.length
      ? Math.round(activeNbrs.reduce((s, x) => s + x.lqi, 0) / activeNbrs.length)
      : null;

    const spList = spacesByLevel.get(n.level) || [];
    const containing = n.fixedSpace || spList.find((sp) => {
      if (Array.isArray(sp.polygon) && sp.polygon.length >= 3) return pointInPolygon(n.xFt, n.yFt, sp.polygon);
      return n.xFt >= sp.xFt - 0.5 && n.xFt <= sp.xFt + sp.widthFt + 0.5 && n.yFt >= sp.yFt - 0.5 && n.yFt <= sp.yFt + sp.heightFt + 0.5;
    }) || null;

    let uncertaintyFt = 12.0;
    let confidence = 0.45;
    let basis = "mesh_room_prior";
    if (n.anchor) {
      basis = n.anchorBasis || "user_pinned";
      uncertaintyFt = 0.5;
      confidence = 0.99;
    } else if (n.unlinkedUtility) {
      basis = "unlinked_utility";
      uncertaintyFt = 25.0;
      confidence = 0.1;
    } else if (n.isKgGrounded) {
      basis = "kg_grounded";
      uncertaintyFt = 2.0;
      confidence = 0.92;
    } else if (activeNbrs.length > 0) {
      basis = "mesh_solved";
      // Compute residual error against neighbor target distances
      let errSq = 0;
      for (const nb of activeNbrs) {
        const other = nodeByKey.get(nb.otherKey);
        if (!other) continue;
        const d = Math.hypot(other.xFt - n.xFt, other.yFt - n.yFt);
        const target = lqiToEstDistanceFt(nb.lqi, 0, Math.abs(other.level - n.level));
        errSq += Math.pow(d - target, 2);
      }
      const rmse = Math.sqrt(errSq / activeNbrs.length);
      const anchorNbrs = activeNbrs.filter((nb) => nodeByKey.get(nb.otherKey)?.anchor || nodeByKey.get(nb.otherKey)?.isKgGrounded).length;
      uncertaintyFt = Number(clamp(2.2 + rmse * 0.28 - Math.min(1.5, anchorNbrs * 0.5), 1.5, 16.0).toFixed(1));
      confidence = Number(clamp(0.45 + Math.min(0.32, activeNbrs.length * 0.06) + ((avgLqi || 0) / 255) * 0.18 - rmse * 0.01, 0.3, 0.94).toFixed(2));
    } else if (n.fixedSpace) {
      uncertaintyFt = Number(clamp(Math.hypot(n.fixedSpace.widthFt, n.fixedSpace.heightFt) * 0.35, 3.0, 14.0).toFixed(1));
      confidence = 0.62;
    }

    const topNeighbors = buildNeighborSignature(n.key, adj);
    const inferredRoomId = n.unlinkedUtility
      ? null
      : (n.roomId === "utility" && n.inferredRfRoomId)
        ? n.inferredRfRoomId
        : ((containing && containing.roomId) || n.roomId || null);
    const matchedInferredSpace = inferredRoomId ? findSpaceByRoom(inferredRoomId, n.level) : null;
    const inferredSpaceLabel = n.unlinkedUtility
      ? null
      : ((matchedInferredSpace && matchedInferredSpace.label) || (containing && containing.label) || null);
    const locationReason = n.locationReason || (
      n.anchor
        ? `Pinned anchor in ${formatRoomTitle(inferredRoomId)}`
        : n.isKgGrounded
          ? "Zigbee Coordinator dongle on cluster host in Office (Floor 1)"
          : activeNbrs.length
            ? `${formatRoomTitle(inferredRoomId)} · ${topNeighbors.slice(0, 2).map((t) => `LQI ${t.lqi} to ${t.name}`).join(", ")}`
            : `${formatRoomTitle(inferredRoomId)} · room placement prior (no active routing links)`
    );

    // Movement & anchor-drift check vs previousMesh
    const prev = prevNodesByName.get(n.name.toLowerCase()) || null;
    const rawTrail = Array.isArray(prevTrails[n.name]) ? prevTrails[n.name].slice(-19) : [];
    if (!rawTrail.length && prev && Number.isFinite(Number(prev.xFt)) && Number.isFinite(Number(prev.yFt))) {
      rawTrail.push({ ts: prev.solvedAt || nowIso, level: prev.level || 1, xFt: prev.xFt, yFt: prev.yFt, zFt: prev.zFt || 3 });
    }

    if (n.anchor && activeNbrs.length >= 2 && (avgLqi || 0) >= 70) {
      // Unconstrained neighbor-implied shadow coordinate for anchored devices
      let wS = 0;
      let sx = 0;
      let sy = 0;
      for (const nb of activeNbrs) {
        const other = nodeByKey.get(nb.otherKey);
        if (!other) continue;
        wS += nb.weight;
        sx += nb.weight * other.xFt;
        sy += nb.weight * other.yFt;
      }
      if (wS > 0) {
        const shadowX = Number((sx / wS).toFixed(1));
        const shadowY = Number((sy / wS).toFixed(1));
        const driftFt = Number(Math.hypot(shadowX - n.xFt, shadowY - n.yFt).toFixed(1));
        if (driftFt >= 6.0) {
          const mv = {
            id: `mv-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
            ts: nowIso,
            kind: "anchor_drift",
            deviceName: n.name,
            mobilityClass: n.mobility.mobilityClass,
            displacementFt: driftFt,
            from: { level: n.level, xFt: n.xFt, yFt: n.yFt, roomId: inferredRoomId },
            to: { level: n.level, xFt: shadowX, yFt: shadowY, roomId: inferredRoomId },
            detail: `Anchored ${n.name} RF center drifted ${driftFt} ft from (${n.xFt}, ${n.yFt}) toward (${shadowX}, ${shadowY}) across ${activeNbrs.length} mesh links (avg LQI ${avgLqi})`,
            confidence: Number(clamp(0.45 + activeNbrs.length * 0.08, 0.45, 0.9).toFixed(2)),
          };
          movements.push(mv);
          diffs.push({
            id: `diff-mesh-${slugify(n.name)}`,
            kind: "mesh_device_move",
            status: "pending",
            title: `Mesh drift: ${n.name} shifted ~${driftFt} ft`,
            detail: mv.detail,
            deviceName: n.name,
            level: n.level,
            before: { xFt: n.xFt, yFt: n.yFt, zFt: n.zFt },
            after: { xFt: shadowX, yFt: shadowY, zFt: n.zFt },
            confidence: mv.confidence,
          });
        }
      }
    } else if (!n.anchor && !n.unlinkedUtility && prev && prev.basis !== "unlinked_utility" && Number.isFinite(Number(prev.xFt)) && Number.isFinite(Number(prev.yFt))) {
      const dispFt = Number(Math.hypot(n.xFt - prev.xFt, n.yFt - prev.yFt).toFixed(1));
      const levelChanged = Number(prev.level || 1) !== Number(n.level || 1);
      const prevRoom = prev.inferredRoomId || prev.roomId || null;
      const roomChanged = Boolean(prevRoom && inferredRoomId && prevRoom !== inferredRoomId);
      const neighborDrift = computeNeighborDrift(prev.topNeighbors || [], topNeighbors);
      const parentChanged = Boolean(
        prev.topNeighbors && prev.topNeighbors[0] && topNeighbors[0] &&
        prev.topNeighbors[0].name !== topNeighbors[0].name
      );

      if (dispFt >= 4.5 || levelChanged || (roomChanged && dispFt >= 2.5) || (parentChanged && neighborDrift >= 0.28)) {
        const kind = roomChanged || levelChanged ? "room_changed" : (dispFt >= 4.5 ? "relocated" : "parent_changed");
        movements.push({
          id: `mv-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
          ts: nowIso,
          kind,
          deviceName: n.name,
          mobilityClass: n.mobility.mobilityClass,
          displacementFt: dispFt,
          neighborDrift,
          from: { level: prev.level || 1, xFt: prev.xFt, yFt: prev.yFt, roomId: prevRoom },
          to: { level: n.level, xFt: n.xFt, yFt: n.yFt, roomId: inferredRoomId },
          detail: levelChanged
            ? `${n.name} moved Floor ${prev.level} → Floor ${n.level} (${dispFt} ft)`
            : roomChanged
              ? `${n.name} moved ${prevRoom} → ${inferredRoomId} (${dispFt} ft)`
              : `${n.name} shifted ${dispFt} ft (${prev.xFt},${prev.yFt}) → (${n.xFt},${n.yFt})`,
          confidence: Number(clamp(confidence * (0.6 + 0.4 * n.mobility.mobilityWeight), 0.3, 0.95).toFixed(2)),
        });
        rawTrail.push({ ts: nowIso, level: n.level, xFt: n.xFt, yFt: n.yFt, zFt: n.zFt });
      }
    }

    if (!rawTrail.length) {
      rawTrail.push({ ts: nowIso, level: n.level, xFt: n.xFt, yFt: n.yFt, zFt: n.zFt });
    }
    nextTrails[n.name] = rawTrail.slice(-20);

    outNodes.push({
      id: n.id,
      name: n.name,
      ieee: n.ieee,
      shortHex: n.shortHex,
      type: n.type,
      category: n.category,
      roomId: n.roomId,
      inferredRoomId,
      inferredSpaceLabel,
      inferredRoomConfidence: n.inferredRoomConfidence || null,
      locationReason,
      placementStatus: n.placementStatus || (n.anchor ? "pinned" : activeNbrs.length ? "rf_located" : "room_prior"),
      level: n.level,
      xFt: n.xFt,
      yFt: n.yFt,
      zFt: n.zFt,
      basis,
      anchor: n.anchor,
      confidence,
      uncertaintyFt,
      mobilityClass: n.mobility.mobilityClass,
      liveLqi: n.liveLqi,
      avgNeighborLqi: avgLqi,
      neighborCount: activeNbrs.length,
      topNeighbors,
      liveState: n.liveState,
      solvedAt: nowIso,
    });
  }

  // Classify backbone vs secondary mesh links
  const top2EdgesByKey = new Map();
  const top1EdgeByKey = new Map();
  for (const [k, list] of adj.entries()) {
    const sorted = list.filter((nb) => nb.edge && nb.lqi > 0).slice().sort((a, b) => b.lqi - a.lqi);
    if (sorted[0]) top1EdgeByKey.set(k, sorted[0].edge);
    top2EdgesByKey.set(k, new Set(sorted.slice(0, 2).map((nb) => nb.edge)));
  }

  // Format links with resolved endpoints for 3D viewer
  const outByKey = new Map(outNodes.map((n) => [n.ieee || `name:${n.name.toLowerCase()}`, n]));
  const outLinks = edges.slice(0, 400).map((e) => {
    const na = outByKey.get(e.aKey) || nodeByKey.get(e.aKey);
    const nb = outByKey.get(e.bKey) || nodeByKey.get(e.bKey);
    const aType = na ? na.type : "";
    const bType = nb ? nb.type : "";
    const isCoord = aType === "Coordinator" || bType === "Coordinator";
    const isEndParent = (aType === "EndDevice" && top1EdgeByKey.get(e.aKey) === e)
      || (bType === "EndDevice" && top1EdgeByKey.get(e.bKey) === e);
    const isRouterBackbone = e.lqi >= 85 && (
      (top2EdgesByKey.get(e.aKey) && top2EdgesByKey.get(e.aKey).has(e)) ||
      (top2EdgesByKey.get(e.bKey) && top2EdgesByKey.get(e.bKey).has(e))
    );
    const tier = (isCoord || isEndParent || isRouterBackbone) ? "backbone" : "mesh";
    return {
      sourceName: na ? na.name : e.aName,
      targetName: nb ? nb.name : e.bName,
      sourceIeee: e.aIeee,
      targetIeee: e.bIeee,
      lqi: e.lqi,
      tier,
      weak: e.weak,
      relationship: e.relationship,
      depth: e.depth,
      estDistFt: e.estDistFt,
    };
  });

  return {
    solvedAt: nowIso,
    networkMapCapturedAt: (networkMap && networkMap.capturedAt) || nowIso,
    stats: {
      nodeCount: outNodes.length,
      linkCount: outLinks.length,
      backboneLinkCount: outLinks.filter((l) => l.tier === "backbone").length,
      zeroLqiFiltered,
      anchorCount: outNodes.filter((n) => n.anchor).length,
      solvedCount: outNodes.filter((n) => n.basis === "mesh_solved").length,
      roomPriorCount: outNodes.filter((n) => n.basis === "mesh_room_prior").length,
      unlinkedCount: outNodes.filter((n) => n.basis === "unlinked_utility").length,
      movedCount: movements.length,
    },
    nodes: outNodes,
    links: outLinks,
    movements,
    diffs,
    trails: nextTrails,
  };
}

/**
 * In-memory EWMA LQI baseline & live motion/RF perturbation tracker for Zigbee telemetry.
 */
function createLiveMovementTracker() {
  const baselines = new Map();
  const activePulses = [];
  const MAX_PULSES = 40;
  const PULSE_TTL_MS = 120 * 1000;
  const SHIFT_COOLDOWN_MS = 60 * 1000;

  function prunePulses(nowMs) {
    while (activePulses.length > 0 && nowMs - activePulses[activePulses.length - 1].tsMs > PULSE_TTL_MS) {
      activePulses.pop();
    }
    if (activePulses.length > MAX_PULSES) activePulses.length = MAX_PULSES;
  }

  function findDeviceInBim(deviceName, bimState) {
    if (!bimState || !Array.isArray(bimState.devices)) return null;
    const low = String(deviceName || "").toLowerCase();
    return bimState.devices.find((d) => d && String(d.name || "").toLowerCase() === low) || null;
  }

  function recordTelemetry(deviceName, payload = {}, { bimState = null } = {}) {
    if (!deviceName || !payload || typeof payload !== "object") {
      return { event: null, pulse: null, liveMotion: getLiveMotion(bimState) };
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    prunePulses(nowMs);

    const key = String(deviceName).toLowerCase();
    const dev = findDeviceInBim(deviceName, bimState);
    const lqi = numOrNull(payload.linkquality);
    let movementEvent = null;

    if (lqi !== null && lqi > 0) {
      let st = baselines.get(key);
      if (!st) {
        st = {
          deviceName,
          slowLqi: lqi,
          fastLqi: lqi,
          varLqi: 16,
          sampleCount: 1,
          consecutiveShift: 0,
          lastLqi: lqi,
          lastShiftAtMs: 0,
          lastTs: nowIso,
        };
        baselines.set(key, st);
      } else {
        st.sampleCount += 1;
        st.lastLqi = lqi;
        st.lastTs = nowIso;
        const deltaSlow = lqi - st.slowLqi;
        const prevThreshold = Math.max(18, 2.2 * Math.sqrt(st.varLqi + 16));
        st.fastLqi = 0.35 * lqi + 0.65 * st.fastLqi;
        st.slowLqi = 0.08 * lqi + 0.92 * st.slowLqi;
        // Winsorize large jumps so sudden relocations don't inflate the noise-floor variance
        const wDelta = clamp(deltaSlow, -25, 25);
        st.varLqi = 0.12 * (wDelta * wDelta) + 0.88 * st.varLqi;

        const diff = st.fastLqi - st.slowLqi;
        if (st.sampleCount >= 3 && Math.abs(diff) >= prevThreshold) {
          st.consecutiveShift += 1;
        } else {
          st.consecutiveShift = 0;
        }

        if (st.consecutiveShift >= 2 && nowMs - st.lastShiftAtMs >= SHIFT_COOLDOWN_MS) {
          st.lastShiftAtMs = nowMs;
          st.consecutiveShift = 0;

          // Estimate directional shift toward/away from strongest neighbor
          let estTo = dev ? { level: dev.level, xFt: dev.xFt, yFt: dev.yFt, roomId: dev.roomId } : null;
          if (dev && Array.isArray(dev.topNeighbors) && dev.topNeighbors.length && bimState && Array.isArray(bimState.devices)) {
            const top = dev.topNeighbors[0];
            const nbr = findDeviceInBim(top.name, bimState);
            if (nbr) {
              const vx = nbr.xFt - dev.xFt;
              const vy = nbr.yFt - dev.yFt;
              const dist = Math.hypot(vx, vy) || 1;
              const step = diff > 0 ? Math.min(4.5, dist * 0.35) : -3.5;
              estTo = {
                level: dev.level,
                xFt: Number((dev.xFt + (vx / dist) * step).toFixed(1)),
                yFt: Number((dev.yFt + (vy / dist) * step).toFixed(1)),
                roomId: dev.roomId,
              };
            }
          }

          movementEvent = {
            id: `lqi-${nowMs.toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
            ts: nowIso,
            kind: "lqi_shift",
            deviceName,
            mobilityClass: dev ? dev.mobilityClass || "movable" : "movable",
            displacementFt: Number((Math.abs(diff) * 0.18).toFixed(1)),
            slowLqi: Math.round(st.slowLqi),
            fastLqi: Math.round(st.fastLqi),
            deltaLqi: Math.round(diff),
            from: dev ? { level: dev.level, xFt: dev.xFt, yFt: dev.yFt, roomId: dev.roomId } : null,
            to: estTo,
            detail: `${deviceName} LQI shifted ${Math.round(st.slowLqi)} → ${Math.round(st.fastLqi)} (${diff > 0 ? "+" : ""}${Math.round(diff)})`,
            confidence: Number(clamp(0.45 + Math.abs(diff) / 85, 0.45, 0.88).toFixed(2)),
          };
        }
      }
    }

    // Detect live motion / occupancy / contact / button / transient RF perturbation pulses
    const st = baselines.get(key);
    const lqiPerturb = lqi !== null && st && st.sampleCount >= 3 && Math.abs(lqi - st.slowLqi) >= 14;
    let pulseKind = null;
    if (payload.occupancy === true || payload.presence === true) pulseKind = "occupancy";
    else if (payload.contact === false) pulseKind = "contact_open";
    else if (payload.action) pulseKind = `action:${String(payload.action).slice(0, 24)}`;
    else if (lqiPerturb) pulseKind = "rf_perturbation";

    let pulse = null;
    if (pulseKind) {
      pulse = {
        id: `p-${nowMs.toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
        ts: nowIso,
        tsMs: nowMs,
        deviceName,
        kind: pulseKind,
        roomId: dev ? dev.roomId : null,
        level: dev ? dev.level : 1,
        xFt: dev ? dev.xFt : null,
        yFt: dev ? dev.yFt : null,
        zFt: dev ? dev.zFt : 3.0,
        lqi,
      };
      activePulses.unshift(pulse);
      if (activePulses.length > MAX_PULSES) activePulses.length = MAX_PULSES;
    }

    return {
      event: movementEvent,
      pulse,
      liveMotion: getLiveMotion(bimState),
    };
  }

  function getLiveMotion(bimState = null) {
    const nowMs = Date.now();
    prunePulses(nowMs);
    const pts = [];
    for (const p of activePulses) {
      let xFt = p.xFt;
      let yFt = p.yFt;
      let zFt = p.zFt;
      let level = p.level;
      if ((xFt === null || yFt === null) && bimState) {
        const dev = findDeviceInBim(p.deviceName, bimState);
        if (dev) {
          xFt = dev.xFt;
          yFt = dev.yFt;
          zFt = dev.zFt;
          level = dev.level;
        }
      }
      if (Number.isFinite(Number(xFt)) && Number.isFinite(Number(yFt))) {
        const ageSec = Math.max(0, (nowMs - p.tsMs) / 1000);
        const weight = p.kind === "occupancy" ? 1.5 : 1.0;
        pts.push({ ...p, xFt: Number(xFt), yFt: Number(yFt), zFt: Number(zFt || 3), level: Number(level || 1), weight: weight / (1 + ageSec / 25) });
      }
    }
    if (!pts.length) return null;

    const lvlVotes = new Map();
    for (const pt of pts) lvlVotes.set(pt.level, (lvlVotes.get(pt.level) || 0) + pt.weight);
    let bestLevel = 1;
    let bestVote = -1;
    for (const [lvl, v] of lvlVotes.entries()) {
      if (v > bestVote) { bestVote = v; bestLevel = lvl; }
    }
    const onLevel = pts.filter((pt) => pt.level === bestLevel);
    let wSum = 0;
    let xSum = 0;
    let ySum = 0;
    for (const pt of onLevel) {
      wSum += pt.weight;
      xSum += pt.weight * pt.xFt;
      ySum += pt.weight * pt.yFt;
    }
    return {
      ts: pts[0].ts,
      level: bestLevel,
      xFt: Number((xSum / Math.max(0.01, wSum)).toFixed(1)),
      yFt: Number((ySum / Math.max(0.01, wSum)).toFixed(1)),
      roomId: pts[0].roomId,
      deviceName: pts[0].deviceName,
      kind: pts[0].kind,
      pulseCount: pts.length,
      trail: pts.slice(0, 10).reverse().map((p) => ({ level: p.level, xFt: p.xFt, yFt: p.yFt, zFt: p.zFt, ts: p.ts })),
    };
  }

  function getSnapshot(bimState = null) {
    const nowMs = Date.now();
    prunePulses(nowMs);
    const lqiBaselines = {};
    const shiftedDevices = [];
    for (const st of baselines.values()) {
      lqiBaselines[st.deviceName] = {
        slowLqi: Math.round(st.slowLqi),
        fastLqi: Math.round(st.fastLqi),
        lastLqi: st.lastLqi,
        samples: st.sampleCount,
        lastTs: st.lastTs,
      };
      if (st.sampleCount >= 3 && Math.abs(st.fastLqi - st.slowLqi) >= 14) {
        shiftedDevices.push({
          deviceName: st.deviceName,
          slowLqi: Math.round(st.slowLqi),
          fastLqi: Math.round(st.fastLqi),
          delta: Math.round(st.fastLqi - st.slowLqi),
        });
      }
    }
    return {
      trackedCount: baselines.size,
      shiftedDevices,
      activePulses: activePulses.slice(0, 20).map(({ tsMs, ...rest }) => rest),
      liveMotion: getLiveMotion(bimState),
      lqiBaselines,
    };
  }

  return {
    recordTelemetry,
    getLiveMotion,
    getSnapshot,
  };
}

module.exports = {
  lqiToRssiDbm,
  lqiToEstDistanceFt,
  normalizeNetworkMapLinks,
  inferDeviceMobility,
  solveZigbeeMesh3D,
  createLiveMovementTracker,
};
