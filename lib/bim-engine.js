"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const floorplanStore = require("./floorplan-store");
const meshPoker = require("./mesh-poker");
const zigbeeMeshBim = require("./zigbee-mesh-bim");
const { resolveRoomIdForName, ROOM_BY_ID, FLOORS, HOUSE_LANDMARKS } = require("./house-model");

const FLOOR_ID_TO_LEVEL = new Map(FLOORS.map((f) => [f.id, f.level]));

const HOME = process.env.HOME || os.homedir() || "/tmp";
const CLUSTER_DIR = path.join(HOME, ".cluster");
const DEFAULT_BIM_FILE = path.join(CLUSTER_DIR, "home-hub-bim.json");
const DEFAULT_KEYFRAMES_DIR = path.join(CLUSTER_DIR, "home-hub-bim-keyframes");
const DEFAULT_MAPS_DIR = path.join(CLUSTER_DIR, "home-hub-bim-maps");
const DEFAULT_UNITS_PER_FOOT = 10;
const MAX_OBSERVATIONS = 2500;
const MAX_WALK_PATH = 1200;
const MAX_KEYFRAMES = 120;

const FLOOR_ELEVATION_FT = {
  "-1": -8.5,
  "0": 0,
  "1": 0,
  "2": 9.5,
  "3": 19.0,
};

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

function slugify(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function ifcGuid() {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$";
  const bytes = crypto.randomBytes(16);
  let out = "";
  for (let i = 0; i < 22; i++) {
    out += chars[bytes[i % 16] % 64];
  }
  return out;
}

function stepStr(v) {
  return `'${String(v || "").replace(/'/g, "''")}'`;
}

function defaultLevels() {
  return [
    { level: 1, id: "level-1", name: "Downstairs (Floor 1)", elevationFt: 0, ceilingHeightFt: 9.0 },
    { level: 2, id: "level-2", name: "Upstairs (Floor 2)", elevationFt: 9.5, ceilingHeightFt: 8.5 },
  ];
}

function normalizeNorthAngle(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return 0;
  return Math.round((((n % 360) + 360) % 360) * 100) / 100;
}

const CARDINALS = [
  { abbr: "N", label: "North" },
  { abbr: "NE", label: "Northeast" },
  { abbr: "E", label: "East" },
  { abbr: "SE", label: "Southeast" },
  { abbr: "S", label: "South" },
  { abbr: "SW", label: "Southwest" },
  { abbr: "W", label: "West" },
  { abbr: "NW", label: "Northwest" },
];

function vectorToCardinal(dx, dy, northAngle = 0) {
  const n = normalizeNorthAngle(northAngle);
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6)) {
    return { bearingDeg: n, cardinal: "N", label: "North" };
  }
  const az = (((Math.atan2(dx, -dy) * 180) / Math.PI) + 360) % 360;
  const bearingDeg = Math.round((((az - n) % 360 + 360) % 360) * 100) / 100;
  const entry = CARDINALS[Math.round(bearingDeg / 45) % 8];
  return { bearingDeg, cardinal: entry.abbr, label: entry.label };
}

function computeRoomFacings(sp, spacesOnLevel = [], northAngle = 0) {
  const tol = 1.6;
  const overlap = (a1, a2, b1, b2) => Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
  const others = (spacesOnLevel || []).filter((o) => o && o.id !== sp.id);
  const blocked = (edge) => others.some((o) => {
    if (edge === "top") return Math.abs((o.yFt + o.heightFt) - sp.yFt) <= tol && overlap(sp.xFt, sp.xFt + sp.widthFt, o.xFt, o.xFt + o.widthFt) >= 1.5;
    if (edge === "bottom") return Math.abs(o.yFt - (sp.yFt + sp.heightFt)) <= tol && overlap(sp.xFt, sp.xFt + sp.widthFt, o.xFt, o.xFt + o.widthFt) >= 1.5;
    if (edge === "left") return Math.abs((o.xFt + o.widthFt) - sp.xFt) <= tol && overlap(sp.yFt, sp.yFt + sp.heightFt, o.yFt, o.yFt + o.heightFt) >= 1.5;
    if (edge === "right") return Math.abs(o.xFt - (sp.xFt + sp.widthFt)) <= tol && overlap(sp.yFt, sp.yFt + sp.heightFt, o.yFt, o.yFt + o.heightFt) >= 1.5;
    return false;
  });
  const dirs = [];
  if (!blocked("top")) dirs.push(vectorToCardinal(0, -1, northAngle).label);
  if (!blocked("right")) dirs.push(vectorToCardinal(1, 0, northAngle).label);
  if (!blocked("bottom")) dirs.push(vectorToCardinal(0, 1, northAngle).label);
  if (!blocked("left")) dirs.push(vectorToCardinal(-1, 0, northAngle).label);
  return Array.from(new Set(dirs));
}

function computeWallFacing(w, spacesOnLevel = [], northAngle = 0) {
  const dx = w.x2Ft - w.x1Ft;
  const dy = w.y2Ft - w.y1Ft;
  const len = Math.hypot(dx, dy) || 1;
  let nx = dy / len;
  let ny = -dx / len;
  const mx = (w.x1Ft + w.x2Ft) / 2;
  const my = (w.y1Ft + w.y2Ft) / 2;
  let nearest = null;
  let bestD = Infinity;
  for (const sp of spacesOnLevel) {
    if (mx >= sp.xFt - 1.5 && mx <= sp.xFt + sp.widthFt + 1.5 && my >= sp.yFt - 1.5 && my <= sp.yFt + sp.heightFt + 1.5) {
      const d = Math.hypot(mx - (sp.xFt + sp.widthFt / 2), my - (sp.yFt + sp.heightFt / 2));
      if (d < bestD) { bestD = d; nearest = sp; }
    }
  }
  if (nearest) {
    const ox = mx - (nearest.xFt + nearest.widthFt / 2);
    const oy = my - (nearest.yFt + nearest.heightFt / 2);
    if ((nx * ox) + (ny * oy) < 0) { nx = -nx; ny = -ny; }
  }
  return vectorToCardinal(nx, ny, northAngle);
}

function inferMountForWaymarkItem(it, defaultCeilingFt = 9.0) {
  const sym = String(it.symbolKey || "").trim().toLowerCase();
  const kind = String(it.kind || "").trim().toLowerCase();
  const low = `${sym} ${kind} ${it.type || ""} ${it.label || ""}`.toLowerCase();
  const explicitMount = ["floor", "wall", "ceiling"].includes(String(it.mountSurface || "").toLowerCase())
    ? String(it.mountSurface).toLowerCase()
    : null;
  let defSurface = "floor";
  let defElevFt = 0;
  let defHFt = 2.5;
  let bimCategory = it.bimCategory || "IfcFurnishingElement";

  if (["light-ceiling", "light-recessed", "pendant-light", "chandelier", "ceiling-fan", "smoke-detector", "strip-light"].includes(sym) || /\b(ceiling\s*(light|fan)|recessed|pendant|chandelier|smoke|strip\s*light)\b/.test(low)) {
    defSurface = "ceiling";
    defHFt = /pendant|chandelier|fan/.test(low) ? 1.5 : 0.35;
    defElevFt = Math.max(4, Number((defaultCeilingFt - defHFt).toFixed(2)));
    bimCategory = it.bimCategory || (/fan/.test(low) ? "IfcFan" : /smoke/.test(low) ? "IfcAlarm" : "IfcLightFixture");
  } else if (["outlet", "outlet-gfci", "outlet-quad", "smart-plug"].includes(sym) || /\b(outlet|gfci|receptacle|smart\s*plug)\b/.test(low)) {
    defSurface = "wall"; defElevFt = 1.5; defHFt = 0.4; bimCategory = it.bimCategory || "IfcOutlet";
  } else if (["switch", "switch-3way", "dimmer"].includes(sym) || /\b(switch|dimmer)\b/.test(low)) {
    defSurface = "wall"; defElevFt = 4.0; defHFt = 0.4; bimCategory = it.bimCategory || "IfcSwitchingDevice";
  } else if (sym === "thermostat" || /thermostat/.test(low)) {
    defSurface = "wall"; defElevFt = 5.0; defHFt = 0.5; bimCategory = it.bimCategory || "IfcSensor";
  } else if (sym === "tv" || /\btv\b|television/.test(low)) {
    defSurface = "wall"; defElevFt = 4.0; defHFt = 2.8; bimCategory = it.bimCategory || "IfcAudioVisualAppliance";
  } else if (sym === "camera" || /\bcamera\b/.test(low)) {
    defSurface = "wall"; defElevFt = 7.5; defHFt = 0.6; bimCategory = it.bimCategory || "IfcSensor";
  } else if (sym === "wall-sconce" || /sconce/.test(low)) {
    defSurface = "wall"; defElevFt = 6.0; defHFt = 1.0; bimCategory = it.bimCategory || "IfcLightFixture";
  } else if (["computer", "laptop", "cluster-node", "router"].includes(sym) || /\b(computer|laptop|cluster|router|server)\b/.test(low)) {
    defSurface = "floor"; defElevFt = 2.5; defHFt = 1.6; bimCategory = it.bimCategory || "IfcCommunicationsAppliance";
  } else if (sym === "floor-lamp" || /floor\s*lamp/.test(low)) {
    defSurface = "floor"; defElevFt = 0; defHFt = 5.5; bimCategory = it.bimCategory || "IfcLightFixture";
  } else if (sym === "lamp" || sym === "table-lamp" || /\blamp\b/.test(low)) {
    defSurface = "floor"; defElevFt = 2.2; defHFt = 1.6; bimCategory = it.bimCategory || "IfcLightFixture";
  } else if (sym === "smart-speaker" || /speaker/.test(low)) {
    defSurface = "floor"; defElevFt = 2.5; defHFt = 0.7; bimCategory = it.bimCategory || "IfcAudioVisualAppliance";
  }

  const mountSurface = explicitMount || defSurface;
  const zFt = Number.isFinite(Number(it.elevationFt)) && it.elevationFt !== "" && it.elevationFt !== null
    ? clamp(Number(it.elevationFt), 0, 40)
    : (mountSurface === "ceiling" ? Math.max(4, Number((defaultCeilingFt - (Number(it.heightFt) || defHFt)).toFixed(2))) : defElevFt);
  const heightFt = Number.isFinite(Number(it.heightFt)) && Number(it.heightFt) > 0 ? clamp(Number(it.heightFt), 0.1, 30) : defHFt;
  return { mountSurface, zFt, heightFt, bimCategory, symbolKey: sym || null };
}

function pointInPolygon(px, py, poly) {
  if (!Array.isArray(poly) || poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = Number(poly[i][0]);
    const yi = Number(poly[i][1]);
    const xj = Number(poly[j][0]);
    const yj = Number(poly[j][1]);
    const intersect = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function polygonAreaAndCentroid(poly) {
  if (!Array.isArray(poly) || poly.length < 3) return { areaSqFt: 0, cx: 0, cy: 0 };
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i];
    const [x1, y1] = poly[(i + 1) % poly.length];
    const cross = x0 * y1 - x1 * y0;
    a += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  a *= 0.5;
  if (Math.abs(a) < 1e-4) {
    const sx = poly.reduce((acc, p) => acc + p[0], 0) / poly.length;
    const sy = poly.reduce((acc, p) => acc + p[1], 0) / poly.length;
    return { areaSqFt: 0, cx: sx, cy: sy };
  }
  return {
    areaSqFt: Number(Math.abs(a).toFixed(1)),
    cx: Number((cx / (6 * a)).toFixed(2)),
    cy: Number((cy / (6 * a)).toFixed(2)),
  };
}

function findInteriorPoint(sp) {
  const poly = Array.isArray(sp.polygon) && sp.polygon.length >= 3 ? sp.polygon : null;
  const bx = Number(sp.xFt) || 0;
  const by = Number(sp.yFt) || 0;
  const bw = Math.max(1, Number(sp.widthFt) || 4);
  const bh = Math.max(1, Number(sp.heightFt) || 4);
  if (!poly) return { x: bx + bw / 2, y: by + bh / 2 };
  const c = polygonAreaAndCentroid(poly);
  if (pointInPolygon(c.cx, c.cy, poly)) return { x: c.cx, y: c.cy };
  // Grid sample inside bbox to pick deepest interior point
  let best = { x: bx + bw / 2, y: by + bh / 2 };
  for (let gy = 0.25; gy <= 0.75; gy += 0.125) {
    for (let gx = 0.25; gx <= 0.75; gx += 0.125) {
      const tx = bx + bw * gx;
      const ty = by + bh * gy;
      if (pointInPolygon(tx, ty, poly)) return { x: Number(tx.toFixed(2)), y: Number(ty.toFixed(2)) };
    }
  }
  return best;
}

function segmentsOverlapOrClose(a, b, tolFt = 0.8) {
  const horizontalA = Math.abs(a.y1Ft - a.y2Ft) < 0.25;
  const horizontalB = Math.abs(b.y1Ft - b.y2Ft) < 0.25;
  if (horizontalA && horizontalB) {
    if (Math.abs(a.y1Ft - b.y1Ft) > tolFt) return false;
    const minA = Math.min(a.x1Ft, a.x2Ft);
    const maxA = Math.max(a.x1Ft, a.x2Ft);
    const minB = Math.min(b.x1Ft, b.x2Ft);
    const maxB = Math.max(b.x1Ft, b.x2Ft);
    return Math.min(maxA, maxB) - Math.max(minA, minB) > 0.5;
  }
  const verticalA = Math.abs(a.x1Ft - a.x2Ft) < 0.25;
  const verticalB = Math.abs(b.x1Ft - b.x2Ft) < 0.25;
  if (verticalA && verticalB) {
    if (Math.abs(a.x1Ft - b.x1Ft) > tolFt) return false;
    const minA = Math.min(a.y1Ft, a.y2Ft);
    const maxA = Math.max(a.y1Ft, a.y2Ft);
    const minB = Math.min(b.y1Ft, b.y2Ft);
    const maxB = Math.max(b.y1Ft, b.y2Ft);
    return Math.min(maxA, maxB) - Math.max(minA, minB) > 0.5;
  }
  return false;
}

function pointInsideSpaceFt(xFt, yFt, sp, marginFt = 0) {
  if (!sp) return false;
  if (marginFt === 0 && Array.isArray(sp.polygon) && sp.polygon.length >= 3) {
    return pointInPolygon(xFt, yFt, sp.polygon);
  }
  const sx = Number(sp.xFt) || 0;
  const sy = Number(sp.yFt) || 0;
  const sw = Math.max(0.5, Number(sp.widthFt) || 0);
  const sh = Math.max(0.5, Number(sp.heightFt) || 0);
  return xFt >= sx - marginFt && xFt <= sx + sw + marginFt && yFt >= sy - marginFt && yFt <= sy + sh + marginFt;
}

function pointToSegmentDistFt(px, py, x1, y1, x2, y2) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
  const t = clamp(((px - x1) * vx + (py - y1) * vy) / lenSq, 0, 1);
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
}

function pointNearLevelGeometry(xFt, yFt, level, state, marginFt = 1.5) {
  const lvl = Number(level) || 0;
  if (lvl === 0) return true;
  const spList = (state.spaces || []).filter((s) => Number(s.level) === lvl);
  const wList = (state.walls || []).filter((w) => Number(w.level) === lvl);
  if (spList.some((sp) => pointInsideSpaceFt(xFt, yFt, sp, marginFt))) return true;
  if (wList.some((w) => pointToSegmentDistFt(xFt, yFt, w.x1Ft, w.y1Ft, w.x2Ft, w.y2Ft) <= marginFt)) return true;
  if (!spList.length) {
    // Inherit Floor 1 footprint when upper/basement rooms have not been drawn yet
    const f1Spaces = (state.spaces || []).filter((s) => Number(s.level) === 1);
    const f1Walls = (state.walls || []).filter((w) => Number(w.level) === 1);
    if (f1Spaces.some((sp) => pointInsideSpaceFt(xFt, yFt, sp, marginFt))) return true;
    if (f1Walls.some((w) => pointToSegmentDistFt(xFt, yFt, w.x1Ft, w.y1Ft, w.x2Ft, w.y2Ft) <= marginFt)) return true;
  }
  return false;
}

function clusterSpatialPoints(obsList = [], minSepFt = 2.0) {
  const distinctPoints = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const o of obsList) {
    if (!o) continue;
    const x = Number(o.xFt);
    const y = Number(o.yFt);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    if (!distinctPoints.some((p) => Math.hypot(p.xFt - x, p.yFt - y) < minSepFt)) {
      distinctPoints.push({ xFt: x, yFt: y });
    }
  }
  const spanFt = Number.isFinite(minX) ? Number(Math.hypot(maxX - minX, maxY - minY).toFixed(2)) : 0;
  return { distinctPoints, spanFt };
}

function expectedLevelForDeviceName(name) {
  const roomId = resolveRoomIdForName(name);
  if (!roomId || roomId === "utility") return null;
  const roomMeta = ROOM_BY_ID.get(roomId);
  if (!roomMeta) return null;
  const lvl = FLOOR_ID_TO_LEVEL.get(roomMeta.floorId);
  return Number.isFinite(lvl) ? { level: lvl, roomId, floorId: roomMeta.floorId } : null;
}

function computeBimAlignmentAudit(state = {}) {
  const activeSheetId = state.coordFrameSheetId || (state.sheets && state.sheets[0] && state.sheets[0].sheetId) || null;
  const spaces = Array.isArray(state.spaces) ? state.spaces : [];
  const walls = Array.isArray(state.walls) ? state.walls : [];
  const openings = Array.isArray(state.openings) ? state.openings : [];
  const devices = Array.isArray(state.devices) ? state.devices : [];
  const observations = Array.isArray(state.observations) ? state.observations : [];
  const keyframes = Array.isArray(state.keyframes) ? state.keyframes : [];
  const floorMaps = state.floorMaps && typeof state.floorMaps === "object" ? Object.values(state.floorMaps) : [];
  const rejectedPlacements = Array.isArray(state.rejectedPlacements) ? state.rejectedPlacements : [];

  const checks = [];

  // 1. Unified Coordinate Frame check
  const mismatchedMaps = floorMaps.filter((fm) => fm && activeSheetId && fm.alignedToSheetId && fm.alignedToSheetId !== activeSheetId);
  const untaggedMaps = floorMaps.filter((fm) => fm && (!fm.alignedToSheetId || fm.aligned === false));
  const mismatchedObs = observations.filter((o) => o && activeSheetId && o.coordFrameSheetId && o.coordFrameSheetId !== activeSheetId);
  const mismatchedKfs = keyframes.filter((k) => k && activeSheetId && k.coordFrameSheetId && k.coordFrameSheetId !== activeSheetId);
  const coordOk = mismatchedMaps.length === 0 && untaggedMaps.length === 0 && mismatchedObs.length === 0 && mismatchedKfs.length === 0;
  checks.push({
    id: "coord_frame",
    label: "Ground-Truth Coordinate Frame",
    ok: coordOk,
    severity: coordOk ? "info" : "error",
    detail: coordOk
      ? `All overlays anchored to ${activeSheetId || "active sheet"}`
      : `Mismatched frame: ${mismatchedMaps.length + untaggedMaps.length} floorMap(s), ${mismatchedObs.length} obs, ${mismatchedKfs.length} keyframes`,
  });

  // 2. Vertical floor alignment (Level 2 footprint vs Level 1 footprint)
  const levelBBox = (lvl) => {
    const pts = [];
    spaces.filter((s) => Number(s.level) === lvl).forEach((s) => {
      pts.push([s.xFt, s.yFt], [s.xFt + s.widthFt, s.yFt + s.heightFt]);
    });
    walls.filter((w) => Number(w.level) === lvl).forEach((w) => {
      pts.push([w.x1Ft, w.y1Ft], [w.x2Ft, w.y2Ft]);
    });
    if (!pts.length) return null;
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
  };
  const b1 = levelBBox(1);
  const b2 = levelBBox(2);
  let vertOk = true;
  let vertDetail = "Single-level or aligned footprint";
  if (b1 && b2) {
    const ix = Math.max(0, Math.min(b1.maxX, b2.maxX) - Math.max(b1.minX, b2.minX));
    const iy = Math.max(0, Math.min(b1.maxY, b2.maxY) - Math.max(b1.minY, b2.minY));
    const inter = ix * iy;
    const a2 = Math.max(1, (b2.maxX - b2.minX) * (b2.maxY - b2.minY));
    const a1 = Math.max(1, (b1.maxX - b1.minX) * (b1.maxY - b1.minY));
    const overlapRatio = Number((inter / Math.min(a1, a2)).toFixed(2));
    vertOk = overlapRatio >= 0.7;
    vertDetail = `Floor 2 overlaps Floor 1 by ${Math.round(overlapRatio * 100)}%`;
  }
  checks.push({
    id: "vertical_floors",
    label: "Vertical Floor Stacking",
    ok: vertOk,
    severity: vertOk ? "info" : "warn",
    detail: vertDetail,
  });

  // 3. Opening-to-wall snap check
  const detachedOpenings = openings.filter((op) => {
    const lvl = Number(op.level) || 1;
    const lvlWalls = walls.filter((w) => Number(w.level) === lvl);
    if (!lvlWalls.length) return true;
    const minDist = Math.min(...lvlWalls.map((w) => pointToSegmentDistFt(op.xFt, op.yFt, w.x1Ft, w.y1Ft, w.x2Ft, w.y2Ft)));
    return minDist > 1.25;
  });
  checks.push({
    id: "opening_wall_snap",
    label: "Doors & Windows Wall Alignment",
    ok: detachedOpenings.length === 0,
    severity: detachedOpenings.length === 0 ? "info" : "warn",
    detail: detachedOpenings.length === 0
      ? `All ${openings.length} openings sit on walls`
      : `${detachedOpenings.length}/${openings.length} openings >1.25ft from nearest wall`,
  });

  // 4. Device bounds check
  const oobDevices = devices.filter((d) => !pointNearLevelGeometry(d.xFt, d.yFt, d.level, state, 1.5));
  checks.push({
    id: "device_bounds",
    label: "Device Footprint Containment",
    ok: oobDevices.length === 0,
    severity: oobDevices.length === 0 ? "info" : "error",
    detail: oobDevices.length === 0
      ? (devices.length ? `All ${devices.length} devices within floorplan bounds` : "No out-of-bounds devices")
      : `${oobDevices.length} device(s) fall outside floorplan bounds: ${oobDevices.slice(0, 3).map((d) => d.name).join(", ")}`,
  });

  // 5. Cross-functional KG floor consistency
  const floorConflicts = [];
  for (const d of devices) {
    const exp = expectedLevelForDeviceName(d.name);
    if (exp && Number(d.level) !== exp.level) {
      floorConflicts.push(`${d.name} (BIM F${d.level} vs house-model F${exp.level} ${exp.roomId})`);
    }
  }
  checks.push({
    id: "kg_floor_consistency",
    label: "KG / House-Model Floor Parity",
    ok: floorConflicts.length === 0,
    severity: floorConflicts.length === 0 ? "info" : "error",
    detail: floorConflicts.length === 0
      ? "Zero cross-floor device contradictions"
      : `${floorConflicts.length} cross-floor conflict(s): ${floorConflicts.slice(0, 3).join("; ")}`,
  });

  // 6. RF baseline spatial diversity check
  const { distinctPoints, spanFt } = clusterSpatialPoints(observations, 2.0);
  const rfLowBaseline = observations.length > 0 && (distinctPoints.length < 3 || spanFt < 6.0);
  checks.push({
    id: "rf_baseline",
    label: "RF Trilateration Spatial Baseline",
    ok: !rfLowBaseline,
    severity: rfLowBaseline ? "warn" : "info",
    detail: observations.length === 0
      ? (rejectedPlacements.length ? `0 raw samples (${rejectedPlacements.length} blocked false positives)` : "Clean baseline (awaiting multi-point walk survey)")
      : `${observations.length} samples across ${distinctPoints.length} points (${spanFt} ft span)${rejectedPlacements.length ? `, ${rejectedPlacements.length} rejected` : ""}`,
  });

  const issues = checks.filter((c) => !c.ok);
  const hasError = issues.some((c) => c.severity === "error");
  let score = 100;
  for (const iss of issues) {
    score -= iss.severity === "error" ? 28 : 10;
  }
  score = clamp(score, 0, 100);
  const status = hasError ? "misaligned" : (issues.length ? "degraded" : "aligned");

  return {
    coordFrameSheetId: activeSheetId,
    auditedAt: new Date().toISOString(),
    status,
    score,
    checks,
    issues,
    rejectedPlacements: rejectedPlacements.slice(0, 40),
  };
}

function segmentIntersection(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2) {
  const rdx = ax2 - ax1;
  const rdy = ay2 - ay1;
  const sdx = bx2 - bx1;
  const sdy = by2 - by1;
  const denom = rdx * sdy - rdy * sdx;
  if (Math.abs(denom) < 1e-6) return false;
  const t = ((bx1 - ax1) * sdy - (by1 - ay1) * sdx) / denom;
  const u = ((bx1 - ax1) * rdy - (by1 - ay1) * rdx) / denom;
  return t > 0.02 && t < 0.98 && u > 0.02 && u < 0.98;
}

function countWallCrossings(x1Ft, y1Ft, x2Ft, y2Ft, level, walls) {
  let hits = 0;
  let totalLossDb = 0;
  for (const w of walls || []) {
    if (!w || Number(w.level) !== Number(level)) continue;
    if (segmentIntersection(x1Ft, y1Ft, x2Ft, y2Ft, w.x1Ft, w.y1Ft, w.x2Ft, w.y2Ft)) {
      hits += 1;
      totalLossDb += Number(w.rfAttenuationDb || 3.5);
    }
  }
  return { hits, totalLossDb };
}

/**
 * Convert Waymark Floor Plan JSON / normalized floorplan items into parametric BIM entities.
 */
function buildBimFromWaymark(waymarkData, opts = {}) {
  const raw = waymarkData && typeof waymarkData === "object" ? waymarkData : {};
  const normalized = {
    spreadsheetId: raw.spreadsheetId || "",
    sheetTitle: raw.sheetTitle || "",
    items: Array.isArray(raw.items) ? raw.items : [],
  };
  const upf = Number(opts.unitsPerFoot || DEFAULT_UNITS_PER_FOOT) || DEFAULT_UNITS_PER_FOOT;
  const floorOffset = parseInt(opts.floorOffset || "0", 10) || 0;
  const sheetId = opts.sheetId || normalized.spreadsheetId || "waymark-seed";
  const sheetTitle = opts.sheetTitle || normalized.sheetTitle || "Waymark Floor Plan";
  const northAngle = normalizeNorthAngle(raw.northAngle || 0);
  const rawElevations = raw.floorElevations && typeof raw.floorElevations === "object" ? raw.floorElevations : {};
  const defaultWallHeightFt = clamp(Number(raw.defaultWallHeight) || 9.0, 4, 40);

  const levelMap = new Map();
  const ensureLevel = (lvlNum) => {
    const parsed = parseInt(lvlNum, 10);
    const lvl = Math.max(-1, Number.isFinite(parsed) ? parsed : 1);
    if (!levelMap.has(lvl)) {
      const explicitElev = numOrNull(rawElevations[lvl] !== undefined ? rawElevations[lvl] : rawElevations[String(lvl)]);
      const elev = explicitElev !== null
        ? explicitElev
        : (FLOOR_ELEVATION_FT[String(lvl)] !== undefined ? FLOOR_ELEVATION_FT[String(lvl)] : (lvl - 1) * 10);
      levelMap.set(lvl, {
        level: lvl,
        id: `level-${lvl}`,
        name: lvl === 1
          ? "Downstairs (Floor 1)"
          : lvl === 2
            ? "Upstairs (Floor 2)"
            : lvl === 0
              ? "Outdoors (Level 0)"
              : lvl === -1
                ? "Basement (Level -1)"
                : `Level ${lvl}`,
        elevationFt: elev,
        ceilingHeightFt: lvl === 1 ? defaultWallHeightFt : 8.5,
      });
    }
    return levelMap.get(lvl);
  };

  const spaces = [];
  const rawWalls = [];
  const openings = [];
  const devices = [];
  const furniture = [];
  let unlabeledRoomSeq = 0;

  for (const it of normalized.items || []) {
    if (!it) continue;
    const rawFloor = it.floor !== undefined && it.floor !== null && it.floor !== "" ? parseInt(it.floor, 10) : 1;
    const lvl = Math.max(-1, (Number.isFinite(rawFloor) ? rawFloor : 1) + floorOffset);
    const lvlObj = ensureLevel(lvl);

    const xFt = Number(((Number(it.x) || 0) / upf).toFixed(2));
    const yFt = Number(((Number(it.y) || 0) / upf).toFixed(2));
    const wFt = Number(((Number(it.width) || 20) / upf).toFixed(2));
    const hFt = Number(((Number(it.height) || 20) / upf).toFixed(2));
    const kind = String(it.kind || "").toLowerCase();
    const type = String(it.type || "").toLowerCase();

    if (kind === "room" || type === "room") {
      const rawPoints = Array.isArray(it.points) && it.points.length >= 3 ? it.points : null;
      const polygon = rawPoints
        ? rawPoints.map((p) => [
            Number(((Number(p.x) || 0) / upf).toFixed(2)),
            Number(((Number(p.y) || 0) / upf).toFixed(2)),
          ])
        : null;
      let polyXFt = xFt;
      let polyYFt = yFt;
      let polyWFt = wFt;
      let polyHFt = hFt;
      let polyAreaSqFt = Number((wFt * hFt).toFixed(1));
      if (polygon) {
        const xs = polygon.map((p) => p[0]);
        const ys = polygon.map((p) => p[1]);
        polyXFt = Number(Math.min(...xs).toFixed(2));
        polyYFt = Number(Math.min(...ys).toFixed(2));
        polyWFt = Number(Math.max(1, Math.max(...xs) - polyXFt).toFixed(2));
        polyHFt = Number(Math.max(1, Math.max(...ys) - polyYFt).toFixed(2));
        polyAreaSqFt = polygonAreaAndCentroid(polygon).areaSqFt || Number((polyWFt * polyHFt).toFixed(1));
      }
      const spaceId = it.id || `space-${lvl}-${slugify(it.label)}`;
      const roomCeilingFt = Number.isFinite(Number(it.ceilingHeight)) && Number(it.ceilingHeight) > 0
        ? clamp(Number(it.ceilingHeight), 4, 40)
        : (lvl === 1 ? defaultWallHeightFt : lvlObj.ceilingHeightFt);
      const rawLabel = String(it.label || "").trim();
      const isLabeled = Boolean(rawLabel) && !/^room$/i.test(rawLabel);
      if (!isLabeled) unlabeledRoomSeq += 1;
      const displayLabel = isLabeled ? rawLabel : `Room ${unlabeledRoomSeq} (${Math.round(polyWFt)}×${Math.round(polyHFt)} ft)`;
      const roomKgId = it.kgNodeId ? String(it.kgNodeId).trim() : null;
      const fallbackRoomId = `bim_room_${slugify(String(spaceId).slice(-8)) || unlabeledRoomSeq}`;
      const resolvedRoomId = it.roomId
        || (roomKgId && roomKgId.replace(/^room:/, ""))
        || (it.roomTelemetry && it.roomTelemetry.primaryRoomId)
        || (isLabeled ? slugify(rawLabel) : fallbackRoomId);
      spaces.push({
        id: spaceId,
        waymarkItemId: it.id || null,
        sheetId,
        level: lvl,
        label: displayLabel,
        labeled: isLabeled,
        needsLabel: !isLabeled,
        roomId: resolvedRoomId,
        kgNodeId: roomKgId || (resolvedRoomId ? `room:${resolvedRoomId}` : null),
        xFt: polyXFt,
        yFt: polyYFt,
        widthFt: polyWFt,
        heightFt: polyHFt,
        ...(polygon ? { polygon } : {}),
        areaSqFt: polyAreaSqFt,
        ceilingHeightFt: roomCeilingFt,
        ceilingStyle: String(it.ceilingStyle || "flat").trim().toLowerCase() || "flat",
        ceilingMaterial: String(it.ceilingMaterial || "drywall").trim() || "drywall",
        facings: [],
        source: "waymark",
      });

      const ch = roomCeilingFt;
      const roomSlug = slugify(isLabeled ? rawLabel : resolvedRoomId || spaceId);
      const openEdges = new Set(Array.isArray(it.openEdges) ? it.openEdges.map((s) => String(s).toUpperCase()) : []);
      const edges = polygon
        ? polygon.map((pt, idx) => {
            const nxt = polygon[(idx + 1) % polygon.length];
            return { side: `E${idx}`, x1Ft: pt[0], y1Ft: pt[1], x2Ft: nxt[0], y2Ft: nxt[1] };
          })
        : [
            { side: "N", x1Ft: polyXFt, y1Ft: polyYFt, x2Ft: polyXFt + polyWFt, y2Ft: polyYFt },
            { side: "S", x1Ft: polyXFt, y1Ft: polyYFt + polyHFt, x2Ft: polyXFt + polyWFt, y2Ft: polyYFt + polyHFt },
            { side: "W", x1Ft: polyXFt, y1Ft: polyYFt, x2Ft: polyXFt, y2Ft: polyYFt + polyHFt },
            { side: "E", x1Ft: polyXFt + polyWFt, y1Ft: polyYFt, x2Ft: polyXFt + polyWFt, y2Ft: polyYFt + polyHFt },
          ];
      for (const e of edges) {
        if (openEdges.has(e.side)) continue;
        rawWalls.push({
          id: `wall-${lvl}-${roomSlug}-${e.side}`,
          level: lvl,
          x1Ft: Number(e.x1Ft.toFixed(2)),
          y1Ft: Number(e.y1Ft.toFixed(2)),
          x2Ft: Number(e.x2Ft.toFixed(2)),
          y2Ft: Number(e.y2Ft.toFixed(2)),
          thicknessIn: 4.5,
          heightFt: ch,
          material: "drywall",
          isExterior: false,
          rfAttenuationDb: 3.5,
          rfSamples: 0,
          source: "waymark_room_edge",
        });
      }
    } else if (kind === "wall" || type === "wall") {
      const x2Ft = it.x2 !== undefined ? Number((Number(it.x2) / upf).toFixed(2)) : Number((xFt + wFt).toFixed(2));
      const y2Ft = it.y2 !== undefined ? Number((Number(it.y2) / upf).toFixed(2)) : Number((yFt + (hFt > 2 ? hFt : 0)).toFixed(2));
      if (Math.hypot(x2Ft - xFt, y2Ft - yFt) < 0.25) continue;
      const wallH = Number.isFinite(Number(it.wallHeight)) && Number(it.wallHeight) > 0
        ? clamp(Number(it.wallHeight), 1, 40)
        : (lvl === 1 ? defaultWallHeightFt : 8.5);
      rawWalls.push({
        id: it.id || `wall-${lvl}-${rawWalls.length}`,
        level: lvl,
        x1Ft: xFt,
        y1Ft: yFt,
        x2Ft,
        y2Ft,
        thicknessIn: 5.5,
        heightFt: wallH,
        material: "structural",
        isExterior: true,
        rfAttenuationDb: 6.5,
        rfSamples: 0,
        source: "waymark_wall",
      });
    } else if (kind === "door" || type === "door" || kind === "window" || type === "window") {
      const isWin = kind === "window" || type === "window";
      const ang = numOrNull(it.angle ?? it.angleDeg) ?? 0;
      const openH = Number.isFinite(Number(it.openingHeight)) && Number(it.openingHeight) > 0 ? clamp(Number(it.openingHeight), 0.5, 30) : (isWin ? 4.0 : 6.8);
      const sillFt = Number.isFinite(Number(it.sillHeight)) && Number(it.sillHeight) >= 0 ? clamp(Number(it.sillHeight), 0, 20) : (isWin ? 3.0 : 0.0);
      const lenFt = Number.isFinite(Number(it.openingLength)) && Number(it.openingLength) > 0 ? clamp(Number(it.openingLength), 0.1, 10) : 0.5;
      openings.push({
        id: it.id || `${isWin ? "win" : "door"}-${lvl}-${openings.length}`,
        level: lvl,
        kind: isWin ? "window" : "door",
        label: it.label || (isWin ? "Window" : "Door"),
        xFt,
        yFt,
        widthFt: clamp(wFt, 1.0, 20.0),
        lengthFt: lenFt,
        heightFt: openH,
        sillFt,
        wallId: it.wallId || null,
        angleDeg: Number(((ang % 360 + 360) % 360).toFixed(1)),
        swingSide: it.swingSide || null,
        swingDir: it.swingDir || null,
        source: "waymark",
      });
    } else if (
      kind === "fixture" &&
      /stair|crib|dresser|nightstand|chair|sofa|table|bed|island|rug|circle/i.test(`${type} ${it.label || ""}`)
    ) {
      const fKind = /stair/i.test(type) ? "stairs" : slugify(type || it.label || "fixture") || "fixture";
      const ang = numOrNull(it.angle ?? it.angleDeg) ?? 0;
      const mountInfo = inferMountForWaymarkItem(it, lvlObj.ceilingHeightFt);
      furniture.push({
        id: it.id || `furn-${lvl}-${furniture.length}`,
        level: lvl,
        kind: fKind,
        label: it.label || it.type || "Fixture",
        xFt,
        yFt,
        zFt: mountInfo.zFt,
        widthFt: clamp(wFt, 1.0, 14.0),
        depthFt: clamp(hFt, 1.0, 14.0),
        heightFt: fKind === "stairs" ? 9.5 : fKind === "crib" ? 3.2 : fKind === "dresser" ? 3.0 : 2.5,
        angleDeg: Number(((ang % 360 + 360) % 360).toFixed(1)),
        source: "waymark",
      });
      if (fKind === "stairs") {
        devices.push({
          id: it.id || `dev-${slugify(it.label || "stairs")}`,
          name: it.label || "Main Stairs",
          waymarkLabel: it.label || "Main Stairs",
          waymarkItemId: it.id || null,
          source: "fixture",
          deviceRef: it.deviceRef || null,
          ieee: null,
          shortHex: null,
          category: "stairs",
          symbolKey: "stairs",
          mountSurface: "floor",
          bimCategory: "IfcStair",
          heightFt: 9.5,
          roomId: it.roomId || null,
          kgNodeId: it.kgNodeId || null,
          level: lvl,
          xFt,
          yFt,
          zFt: 3.0,
          confidence: 0.9,
          basis: "waymark_pinned",
          rfStats: null,
        });
      }
    } else {
      const ref = (it.deviceRef && it.deviceRef.id) || (it.liveDevice && it.liveDevice.name) || it.label || it.id;
      const src = (it.deviceRef && it.deviceRef.source) || (it.liveDevice && it.liveDevice.source) || "fixture";
      const mountInfo = inferMountForWaymarkItem(it, lvlObj.ceilingHeightFt);
      devices.push({
        id: it.id || `dev-${slugify(ref)}`,
        name: (it.liveDevice && it.liveDevice.name) || it.label || ref,
        waymarkLabel: it.label || ref,
        waymarkItemId: it.id || null,
        source: src,
        deviceRef: it.deviceRef || null,
        ieee: (it.liveDevice && it.liveDevice.ieee) || null,
        shortHex: null,
        category: it.symbolKey || type || kind || "device",
        symbolKey: mountInfo.symbolKey,
        mountSurface: mountInfo.mountSurface,
        bimCategory: mountInfo.bimCategory,
        heightFt: mountInfo.heightFt,
        widthFt: clamp(wFt, 0.5, 14.0),
        depthFt: clamp(hFt, 0.5, 14.0),
        roomId: it.roomId || null,
        kgNodeId: it.kgNodeId || null,
        level: lvl,
        xFt,
        yFt,
        zFt: mountInfo.zFt,
        confidence: 0.9,
        basis: "waymark_pinned",
        rfStats: null,
      });
    }
  }

  // Deduplicate shared interior room walls while keeping longer spanning wall
  const walls = [];
  for (const w of rawWalls) {
    const existing = walls.find((ow) => Number(ow.level) === Number(w.level) && segmentsOverlapOrClose(ow, w, 1.2));
    if (existing) {
      existing.x1Ft = Number(Math.min(existing.x1Ft, w.x1Ft, w.x2Ft).toFixed(2));
      existing.y1Ft = Number(Math.min(existing.y1Ft, w.y1Ft, w.y2Ft).toFixed(2));
      existing.x2Ft = Number(Math.max(existing.x2Ft, w.x1Ft, w.x2Ft).toFixed(2));
      existing.y2Ft = Number(Math.max(existing.y2Ft, w.y1Ft, w.y2Ft).toFixed(2));
      existing.isExterior = false;
      existing.material = "drywall_shared";
    } else {
      walls.push(w);
    }
  }

  // Resolve spatial room containment, facings, exterior wall classification, and true ceiling heights
  const spacesByLevel = new Map();
  for (const sp of spaces) {
    if (!spacesByLevel.has(sp.level)) spacesByLevel.set(sp.level, []);
    spacesByLevel.get(sp.level).push(sp);
  }
  for (const sp of spaces) {
    sp.facings = computeRoomFacings(sp, spacesByLevel.get(sp.level) || [], northAngle);
  }
  for (const w of walls) {
    const spList = spacesByLevel.get(w.level) || [];
    if (spList.length > 0) {
      const dx = Number(w.x2Ft) - Number(w.x1Ft);
      const dy = Number(w.y2Ft) - Number(w.y1Ft);
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const mx = (Number(w.x1Ft) + Number(w.x2Ft)) / 2;
      const my = (Number(w.y1Ft) + Number(w.y2Ft)) / 2;
      const inA = spList.some((sp) => pointInsideSpaceFt(mx + nx * 1.0, my + ny * 1.0, sp, 0.25));
      const inB = spList.some((sp) => pointInsideSpaceFt(mx - nx * 1.0, my - ny * 1.0, sp, 0.25));
      const isExt = (inA !== inB) || (!inA && !inB);
      w.isExterior = isExt;
      w.material = isExt ? "structural" : "drywall_shared";
      w.rfAttenuationDb = isExt ? 6.5 : 3.5;
    }
    w.facing = computeWallFacing(w, spList, northAngle).label;
  }
  for (const op of openings) {
    const spList = spacesByLevel.get(op.level) || [];
    const rad = ((Number(op.angleDeg) || 0) * Math.PI) / 180;
    let dx = Math.sin(rad);
    let dy = -Math.cos(rad);
    if (spList.length > 0) {
      const plusIn = spList.some((sp) => pointInsideSpaceFt(op.xFt + dx * 1.5, op.yFt + dy * 1.5, sp, 0.1));
      const minusIn = spList.some((sp) => pointInsideSpaceFt(op.xFt - dx * 1.5, op.yFt - dy * 1.5, sp, 0.1));
      if (plusIn && !minusIn) {
        dx = -dx;
        dy = -dy;
      }
    }
    op.facing = vectorToCardinal(dx, dy, northAngle).label;
  }
  for (const d of devices) {
    const spList = spacesByLevel.get(d.level) || [];
    const containing = spList.find((sp) => pointInsideSpaceFt(d.xFt, d.yFt, sp, 0))
      || spList.find((sp) => pointInsideSpaceFt(d.xFt, d.yFt, sp, 1.2));
    if (containing) {
      if (!d.roomId) d.roomId = containing.roomId;
      d.roomLabel = containing.label;
      if (d.mountSurface === "ceiling" && containing.ceilingHeightFt) {
        d.zFt = Number(Math.max(4, containing.ceilingHeightFt - (Number(d.heightFt) || 0.35)).toFixed(2));
      }
    }
  }

  const levels = Array.from(levelMap.values()).sort((a, b) => a.level - b.level);
  if (!levels.length) levels.push(...defaultLevels());

  return {
    sheets: [{ sheetId, sheetTitle, importedAt: new Date().toISOString(), itemCount: (normalized.items || []).length }],
    coordFrameSheetId: sheetId,
    unitsPerFoot: upf,
    northAngle,
    defaultWallHeightFt,
    levels,
    spaces,
    walls,
    openings,
    furniture,
    devices,
  };
}

function normalizeBimState(raw = {}, seedFloorplan = null) {
  const b = raw && typeof raw === "object" ? raw : {};
  const seedFp = seedFloorplan || floorplanStore.loadFloorplan();
  const existingSpaces = Array.isArray(b.spaces) ? b.spaces : [];
  const isLegacyUnlabeledSheet =
    existingSpaces.length > 0 &&
    (!b.coordFrameSheetId || b.coordFrameSheetId === seedFp.spreadsheetId) &&
    existingSpaces.every((sp) => sp && (sp.needsLabel === true || /^bim_room_/i.test(String(sp.roomId || "")))) &&
    !existingSpaces.some((sp) => Number(sp.level) === 2) &&
    seedFp &&
    Array.isArray(seedFp.items) &&
    seedFp.items.some((it) => it && it.roomId && Number(it.floor) === 2);

  const seeded = (!existingSpaces.length || isLegacyUnlabeledSheet) ? buildBimFromWaymark(seedFp) : null;
  const sheets = isLegacyUnlabeledSheet
    ? seeded.sheets
    : (Array.isArray(b.sheets) && b.sheets.length ? b.sheets : (seeded ? seeded.sheets : []));
  const coordFrameSheetId = b.coordFrameSheetId || (seeded && seeded.coordFrameSheetId) || (sheets[0] && sheets[0].sheetId) || null;
  const rawZm = b.zigbeeMesh && typeof b.zigbeeMesh === "object" ? b.zigbeeMesh : {};
  const preservedLegacyDevices = isLegacyUnlabeledSheet && Array.isArray(b.devices)
    ? b.devices.filter((d) => d && (["user_pinned", "rf_verified", "waymark_pinned"].includes(d.basis) || String(d.basis || "").startsWith("vacuum_")))
    : [];
  const out = {
    version: Number(b.version || 1) || 1,
    updatedAt: b.updatedAt || new Date().toISOString(),
    coordFrameSheetId,
    unitsPerFoot: Number(b.unitsPerFoot || (seeded && seeded.unitsPerFoot) || DEFAULT_UNITS_PER_FOOT) || DEFAULT_UNITS_PER_FOOT,
    northAngle: normalizeNorthAngle(b.northAngle ?? (seeded && seeded.northAngle) ?? 0),
    sheets,
    levels: isLegacyUnlabeledSheet ? seeded.levels : (Array.isArray(b.levels) && b.levels.length ? b.levels : (seeded ? seeded.levels : defaultLevels())),
    spaces: isLegacyUnlabeledSheet ? seeded.spaces : (existingSpaces.length ? existingSpaces : (seeded ? seeded.spaces : [])),
    walls: isLegacyUnlabeledSheet ? seeded.walls : (Array.isArray(b.walls) && b.walls.length ? b.walls : (seeded ? seeded.walls : [])),
    openings: isLegacyUnlabeledSheet ? seeded.openings : (Array.isArray(b.openings) ? b.openings : (seeded ? seeded.openings : [])),
    furniture: isLegacyUnlabeledSheet ? (seeded.furniture || []) : (Array.isArray(b.furniture) ? b.furniture : (seeded ? (seeded.furniture || []) : [])),
    devices: isLegacyUnlabeledSheet
      ? [...(seeded.devices || []), ...preservedLegacyDevices]
      : (Array.isArray(b.devices) && b.devices.length ? b.devices : (seeded ? seeded.devices : [])),
    observations: Array.isArray(b.observations) ? b.observations.slice(-MAX_OBSERVATIONS) : [],
    walkPath: Array.isArray(b.walkPath) ? b.walkPath.slice(-MAX_WALK_PATH) : [],
    keyframes: Array.isArray(b.keyframes) ? b.keyframes.slice(-MAX_KEYFRAMES) : [],
    floorMaps: b.floorMaps && typeof b.floorMaps === "object" ? b.floorMaps : {},
    spectrum: b.spectrum && typeof b.spectrum === "object" ? b.spectrum : { dbm: {}, updatedAt: null },
    diffs: Array.isArray(b.diffs) ? b.diffs : [],
    rejectedPlacements: Array.isArray(b.rejectedPlacements) ? b.rejectedPlacements.slice(0, 40) : [],
    zigbeeMesh: {
      solvedAt: rawZm.solvedAt || null,
      networkMapCapturedAt: rawZm.networkMapCapturedAt || null,
      nodeCount: Number(rawZm.nodeCount) || 0,
      linkCount: Number(rawZm.linkCount) || 0,
      backboneLinkCount: Number(rawZm.backboneLinkCount) || 0,
      zeroLqiFiltered: Number(rawZm.zeroLqiFiltered) || 0,
      anchorCount: Number(rawZm.anchorCount) || 0,
      solvedCount: Number(rawZm.solvedCount) || 0,
      roomPriorCount: Number(rawZm.roomPriorCount) || 0,
      unlinkedCount: Number(rawZm.unlinkedCount) || 0,
      movedCount: Number(rawZm.movedCount) || 0,
      links: Array.isArray(rawZm.links) ? rawZm.links.slice(0, 400) : [],
      movements: Array.isArray(rawZm.movements) ? rawZm.movements.slice(0, 60) : [],
      trails: rawZm.trails && typeof rawZm.trails === "object" ? rawZm.trails : {},
    },
    lastTracker: b.lastTracker || null,
    lastRadioStatus: b.lastRadioStatus || null,
  };
  out.alignment = computeBimAlignmentAudit(out);
  return out;
}

/**
 * Recompute device 3D locations via weighted Log-Distance Path Loss search
 * and estimate wall RF attenuation from cross-wall measurements.
 */
function recomputeFromReality(state, overview = null) {
  const next = JSON.parse(JSON.stringify(state));
  const upf = next.unitsPerFoot || DEFAULT_UNITS_PER_FOOT;
  const activeCoordSheet = next.coordFrameSheetId || (next.sheets && next.sheets[0] && next.sheets[0].sheetId) || null;
  const obsByDevice = new Map();
  const rejectedPlacements = [];

  for (const obs of next.observations || []) {
    if (!obs || !obs.deviceName || typeof obs.rssiDbm !== "number") continue;
    if (activeCoordSheet && obs.coordFrameSheetId && obs.coordFrameSheetId !== activeCoordSheet) continue;
    const key = String(obs.deviceName);
    if (!obsByDevice.has(key)) obsByDevice.set(key, []);
    obsByDevice.get(key).push(obs);
  }

  // Index known/pinned devices for wall attenuation learning
  const pinnedByName = new Map();
  for (const dev of next.devices || []) {
    if (dev && dev.name && dev.basis === "waymark_pinned") {
      pinnedByName.set(dev.name, dev);
    }
  }

  // Update wall RF attenuation estimates from observations to known pinned devices
  const wallLossAccum = new Map();
  for (const [name, list] of obsByDevice.entries()) {
    const pinned = pinnedByName.get(name);
    if (!pinned) continue;
    for (const obs of list) {
      if (Number(obs.level) !== Number(pinned.level)) continue;
      const distFt = Math.max(1.5, Math.hypot(obs.xFt - pinned.xFt, obs.yFt - pinned.yFt));
      const freeSpaceRssi = -38.0 - 20.0 * Math.log10(distFt);
      const excessLoss = Math.max(0, freeSpaceRssi - obs.rssiDbm);
      const crossingIds = [];
      for (const w of next.walls || []) {
        if (Number(w.level) !== Number(obs.level)) continue;
        if (segmentIntersection(obs.xFt, obs.yFt, pinned.xFt, pinned.yFt, w.x1Ft, w.y1Ft, w.x2Ft, w.y2Ft)) {
          crossingIds.push(w.id);
        }
      }
      if (crossingIds.length > 0 && excessLoss > 0.5) {
        const perWall = clamp(excessLoss / crossingIds.length, 1.5, 18.0);
        for (const wid of crossingIds) {
          if (!wallLossAccum.has(wid)) wallLossAccum.set(wid, []);
          wallLossAccum.get(wid).push(perWall);
        }
      }
    }
  }

  for (const w of next.walls || []) {
    const arr = wallLossAccum.get(w.id);
    if (arr && arr.length) {
      const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
      w.rfAttenuationDb = Number(avg.toFixed(1));
      w.rfSamples = arr.length;
      if (avg >= 9.0) w.material = "dense_plumbing_or_masonry";
      else if (avg >= 5.5) w.material = "thick_partition";
    }
  }

  // Compute spatial search bounding box per level
  const boundsByLevel = new Map();
  for (const sp of next.spaces || []) {
    const lvl = Number(sp.level) || 1;
    const cur = boundsByLevel.get(lvl) || { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    cur.minX = Math.min(cur.minX, sp.xFt);
    cur.minY = Math.min(cur.minY, sp.yFt);
    cur.maxX = Math.max(cur.maxX, sp.xFt + sp.widthFt);
    cur.maxY = Math.max(cur.maxY, sp.yFt + sp.heightFt);
    boundsByLevel.set(lvl, cur);
  }
  for (const lvl of next.levels || []) {
    if (!boundsByLevel.has(lvl.level)) {
      boundsByLevel.set(lvl.level, { minX: 10, minY: 5, maxX: 90, maxY: 65 });
    }
  }

  const diffs = [];
  const existingByName = new Map((next.devices || []).map((d) => [String(d.name || "").toLowerCase(), d]));

  for (const [name, list] of obsByDevice.entries()) {
    const avgRssi = Number((list.reduce((a, b) => a + b.rssiDbm, 0) / list.length).toFixed(1));
    const maxRssi = Math.max(...list.map((o) => o.rssiDbm));
    const existing = existingByName.get(name.toLowerCase());

    if (list.length < 2) {
      if (existing) {
        existing.rfStats = { sampleCount: list.length, avgRssiDbm: avgRssi, maxRssiDbm: maxRssi, lastSeen: list[list.length - 1].ts };
      }
      continue;
    }

    // Dominant observation level
    const lvlVotes = new Map();
    for (const o of list) {
      lvlVotes.set(o.level, (lvlVotes.get(o.level) || 0) + Math.max(1, 100 + o.rssiDbm));
    }
    let bestLevel = 1;
    let bestLvlScore = -1;
    for (const [lvl, sc] of lvlVotes.entries()) {
      if (sc > bestLvlScore) {
        bestLvlScore = sc;
        bestLevel = lvl;
      }
    }

    const lvlObs = list.filter((o) => Number(o.level) === Number(bestLevel));
    const { distinctPoints, spanFt } = clusterSpatialPoints(lvlObs, 2.0);

    // Gate 1: Require spatially diverse multi-point baseline (>=3 distinct points & >=6 ft baseline span)
    if (distinctPoints.length < 3 || spanFt < 6.0) {
      rejectedPlacements.push({
        deviceName: name,
        level: bestLevel,
        reason: "insufficient_rf_baseline",
        detail: `${distinctPoints.length} distinct point(s), ${spanFt} ft span (need >=3 points and >=6 ft span)`,
      });
      if (existing) {
        existing.rfStats = { sampleCount: list.length, avgRssiDbm: avgRssi, maxRssiDbm: maxRssi, distinctPoints: distinctPoints.length, spanFt, lastSeen: list[list.length - 1].ts };
      }
      continue;
    }

    // Gate 2: Cross-functional house-model/KG floor check (prevent upstairs devices landing on Floor 1)
    const expectedLoc = expectedLevelForDeviceName(name);
    if (expectedLoc && expectedLoc.level !== Number(bestLevel)) {
      rejectedPlacements.push({
        deviceName: name,
        level: bestLevel,
        expectedLevel: expectedLoc.level,
        expectedRoomId: expectedLoc.roomId,
        reason: "floor_mismatch",
        detail: `${name} belongs to '${expectedLoc.roomId}' on Floor ${expectedLoc.level}, rejected Floor ${bestLevel} placement`,
      });
      if (existing) {
        existing.rfStats = { sampleCount: list.length, avgRssiDbm: avgRssi, maxRssiDbm: maxRssi, lastSeen: list[list.length - 1].ts };
      }
      continue;
    }

    const bounds = boundsByLevel.get(bestLevel) || { minX: 10, minY: 5, maxX: 90, maxY: 65 };
    const step = 2.0;

    let bestX = clamp(lvlObs[0].xFt, bounds.minX, bounds.maxX);
    let bestY = clamp(lvlObs[0].yFt, bounds.minY, bounds.maxY);
    let bestErr = Infinity;

    for (let gx = bounds.minX; gx <= bounds.maxX; gx += step) {
      for (let gy = bounds.minY; gy <= bounds.maxY; gy += step) {
        if ((next.spaces || []).some((s) => Number(s.level) === Number(bestLevel)) && !pointNearLevelGeometry(gx, gy, bestLevel, next, 1.0)) {
          continue;
        }
        let wErr = 0;
        let wSum = 0;
        for (const o of lvlObs) {
          const distFt = Math.max(1.2, Math.hypot(gx - o.xFt, gy - o.yFt));
          const walls = countWallCrossings(o.xFt, o.yFt, gx, gy, bestLevel, next.walls);
          const predRssi = -38.0 - 20.0 * Math.log10(distFt) - walls.totalLossDb * 0.65;
          const e = predRssi - o.rssiDbm;
          const weight = clamp((o.rssiDbm + 100) / 50, 0.2, 2.0);
          wErr += weight * e * e;
          wSum += weight;
        }
        const mse = wErr / Math.max(0.1, wSum);
        if (mse < bestErr) {
          bestErr = mse;
          bestX = gx;
          bestY = gy;
        }
      }
    }

    const residualDb = Number(Math.sqrt(bestErr).toFixed(1));
    const confidence = Number(clamp((1 - residualDb / 22.0) * Math.min(1, distinctPoints.length / 4), 0.2, 0.96).toFixed(2));
    const estX = Number(bestX.toFixed(1));
    const estY = Number(bestY.toFixed(1));
    const estZ = existing ? existing.zFt : 3.5;

    // Gate 3: Reject placements outside actual level footprint
    if (!pointNearLevelGeometry(estX, estY, bestLevel, next, 1.5)) {
      rejectedPlacements.push({
        deviceName: name,
        level: bestLevel,
        reason: "out_of_bounds",
        detail: `Estimated (${estX}, ${estY}) ft is outside Floor ${bestLevel} geometry`,
      });
      continue;
    }

    const containingSp = (next.spaces || []).find((s) => Number(s.level) === Number(bestLevel) && pointInsideSpaceFt(estX, estY, s, 1.2));
    const resolvedRoomId = (containingSp && containingSp.roomId) || (expectedLoc && expectedLoc.roomId) || null;

    if (existing) {
      existing.rfStats = {
        sampleCount: list.length,
        avgRssiDbm: avgRssi,
        maxRssiDbm: maxRssi,
        estimatedXFt: estX,
        estimatedYFt: estY,
        estimatedLevel: bestLevel,
        residualDb,
        confidence,
        lastSeen: list[list.length - 1].ts,
      };
      const driftFt = Math.hypot(estX - existing.xFt, estY - existing.yFt);
      if (driftFt >= 4.0) {
        diffs.push({
          id: `diff-move-${slugify(name)}`,
          kind: "device_move",
          status: "pending",
          title: `Move ${name} by ${driftFt.toFixed(1)} ft to match RF reality`,
          detail: `Waymark has (${existing.xFt}, ${existing.yFt}) ft vs RF trilateration (${estX}, ${estY}) ft (±${residualDb} dB across ${lvlObs.length} sniffer samples)`,
          deviceName: name,
          level: bestLevel,
          before: { xFt: existing.xFt, yFt: existing.yFt, zFt: existing.zFt },
          after: { xFt: estX, yFt: estY, zFt: estZ, xSvg: Math.round(estX * upf), ySvg: Math.round(estY * upf) },
          confidence,
        });
      }
    } else {
      const sample0 = list[0];
      const newDev = {
        id: `bim-dev-${slugify(name)}`,
        name,
        waymarkLabel: name,
        waymarkItemId: null,
        source: "z2m",
        ieee: sample0.ieee || null,
        shortHex: sample0.shortHex || null,
        category: sample0.category || "device",
        roomId: resolvedRoomId,
        level: bestLevel,
        xFt: estX,
        yFt: estY,
        zFt: estZ,
        confidence,
        basis: "rf_trilateration",
        rfStats: { sampleCount: list.length, avgRssiDbm: avgRssi, maxRssiDbm: maxRssi, distinctPoints: distinctPoints.length, spanFt, residualDb, confidence },
      };
      next.devices.push(newDev);
      diffs.push({
        id: `diff-add-${slugify(name)}`,
        kind: "device_add",
        status: "pending",
        title: `Pin unplaced ${name} at (${estX}, ${estY}) ft on Floor ${bestLevel}`,
        detail: `Localized from ${lvlObs.length} direct 802.15.4 frames (peak ${maxRssi} dBm, ±${residualDb} dB residual)`,
        deviceName: name,
        level: bestLevel,
        before: null,
        after: { xFt: estX, yFt: estY, zFt: estZ, xSvg: Math.round(estX * upf), ySvg: Math.round(estY * upf) },
        confidence,
      });
    }
  }

  // Merge pending camera/AI diffs already present
  const existingAcceptedOrDismissed = new Set(
    (state.diffs || []).filter((d) => d && d.status !== "pending").map((d) => d.id)
  );
  const manualOrAiDiffs = (state.diffs || []).filter((d) => d && d.kind && !d.kind.startsWith("device_") && d.status === "pending");
  next.diffs = [
    ...diffs.filter((d) => !existingAcceptedOrDismissed.has(d.id)),
    ...manualOrAiDiffs,
  ];
  next.rejectedPlacements = rejectedPlacements;
  next.alignment = computeBimAlignmentAudit(next);
  return next;
}

/**
 * Generate an ISO-10303-21 STEP IFC 4 document from the current BIM state.
 */
function exportIfc4(bim) {
  const FT_TO_M = 0.3048;
  const IN_TO_M = 0.0254;
  const lines = [];
  let nextId = 1;
  const emit = (body) => {
    const id = nextId++;
    lines.push(`#${id}=${body};`);
    return `#${id}`;
  };

  const ts = new Date().toISOString().replace(/\.\d+Z$/, "");
  const originPt = emit(`IFCCARTESIANPOINT((0.,0.,0.))`);
  const dirZ = emit(`IFCDIRECTION((0.,0.,1.))`);
  const dirX = emit(`IFCDIRECTION((1.,0.,0.))`);
  const dirNegZ = emit(`IFCDIRECTION((0.,0.,-1.))`);
  const northRad = (normalizeNorthAngle(bim.northAngle || 0) * Math.PI) / 180;
  const dirTrueNorth = emit(`IFCDIRECTION((${Math.sin(northRad).toFixed(6)},${Math.cos(northRad).toFixed(6)}))`);
  const worldPlacement3D = emit(`IFCAXIS2PLACEMENT3D(${originPt},${dirZ},${dirX})`);
  const lenUnit = emit(`IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)`);
  const areaUnit = emit(`IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.)`);
  const volUnit = emit(`IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.)`);
  const unitAssign = emit(`IFCUNITASSIGNMENT((${lenUnit},${areaUnit},${volUnit}))`);
  const geomCtx = emit(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,${worldPlacement3D},${dirTrueNorth})`);
  const subCtx = emit(`IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,${geomCtx},$,.MODEL_VIEW.,$)`);
  const ownerHist = emit(`IFCOWNERHISTORY(${emit(`IFCPERSONANDORGANIZATION(${emit(`IFCPERSON($,'PocketCloud','Cluster',$,$,$,$,$)`)},${emit(`IFCORGANIZATION($,'PocketCloud Smart Home',$,$,$)`)},$)`)},${emit(`IFCAPPLICATION(${emit(`IFCORGANIZATION($,'HomeHub BIM Engine',$,$,$)`)},'1.4','HomeHub','HomeHubBIM')`)},$,.NOCHANGE.,$,$,$,0)`);

  const projRef = emit(`IFCPROJECT(${stepStr(ifcGuid())},${ownerHist},'Pocket Cloud House BIM',$,$,$,$,(${geomCtx}),${unitAssign})`);
  const sitePlacement = emit(`IFCLOCALPLACEMENT($,${worldPlacement3D})`);
  const siteRef = emit(`IFCSITE(${stepStr(ifcGuid())},${ownerHist},'House Site',$,$,${sitePlacement},$,$,.ELEMENT.,$,$,$,$,$)`);
  const bldgPlacement = emit(`IFCLOCALPLACEMENT(${sitePlacement},${worldPlacement3D})`);
  const bldgRef = emit(`IFCBUILDING(${stepStr(ifcGuid())},${ownerHist},'Residence',$,$,${bldgPlacement},$,$,.ELEMENT.,$,$,$)`);

  emit(`IFCRELAGGREGATES(${stepStr(ifcGuid())},${ownerHist},$,$,${projRef},(${siteRef}))`);
  emit(`IFCRELAGGREGATES(${stepStr(ifcGuid())},${ownerHist},$,$,${siteRef},(${bldgRef}))`);

  const storeyRefs = [];
  const storeyPlacementByLevel = new Map();
  const storeyRelItems = new Map();

  for (const lvl of bim.levels || defaultLevels()) {
    const elevM = Number(((Number(lvl.elevationFt) || 0) * FT_TO_M).toFixed(4));
    const pt = emit(`IFCCARTESIANPOINT((0.,0.,${elevM}))`);
    const ax = emit(`IFCAXIS2PLACEMENT3D(${pt},${dirZ},${dirX})`);
    const plc = emit(`IFCLOCALPLACEMENT(${bldgPlacement},${ax})`);
    const stRef = emit(`IFCBUILDINGSTOREY(${stepStr(ifcGuid())},${ownerHist},${stepStr(lvl.name)},$,$,${plc},$,$,.ELEMENT.,${elevM})`);
    storeyRefs.push(stRef);
    storeyPlacementByLevel.set(Number(lvl.level), plc);
    storeyRelItems.set(Number(lvl.level), { stRef, elements: [], spaces: [] });
  }
  if (storeyRefs.length) {
    emit(`IFCRELAGGREGATES(${stepStr(ifcGuid())},${ownerHist},$,$,${bldgRef},(${storeyRefs.join(",")}))`);
  }

  const makeBoxShape = (dxM, dyM, dzM) => {
    const rectAx = emit(`IFCAXIS2PLACEMENT2D(${emit(`IFCCARTESIANPOINT((${(dxM / 2).toFixed(4)},${(dyM / 2).toFixed(4)}))`)},${emit(`IFCDIRECTION((1.,0.))`)})`);
    const prof = emit(`IFCRECTANGLEPROFILEDEF(.AREA.,$,${rectAx},${Math.max(0.05, dxM).toFixed(4)},${Math.max(0.05, dyM).toFixed(4)})`);
    const solid = emit(`IFCEXTRUDEDAREASOLID(${prof},${worldPlacement3D},${dirZ},${Math.max(0.05, dzM).toFixed(4)})`);
    const sr = emit(`IFCSHAPEREPRESENTATION(${subCtx},'Body','SweptSolid',(${solid}))`);
    return emit(`IFCPRODUCTDEFINITIONSHAPE($,$,(${sr}))`);
  };

  for (const sp of bim.spaces || []) {
    const lvl = Number(sp.level) || 1;
    const holder = storeyRelItems.get(lvl) || storeyRelItems.values().next().value;
    const plcBase = storeyPlacementByLevel.get(lvl) || bldgPlacement;
    const xM = (Number(sp.xFt) * FT_TO_M).toFixed(4);
    const yM = (Number(sp.yFt) * FT_TO_M).toFixed(4);
    const ceilHFt = Number(sp.ceilingHeightFt) || 9.0;
    const ceilStyle = sp.ceilingStyle || "flat";
    const ax = emit(`IFCAXIS2PLACEMENT3D(${emit(`IFCCARTESIANPOINT((${xM},${yM},0.))`)},${dirZ},${dirX})`);
    const plc = emit(`IFCLOCALPLACEMENT(${plcBase},${ax})`);
    const spRef = emit(`IFCSPACE(${stepStr(ifcGuid())},${ownerHist},${stepStr(sp.label)},$,$,${plc},$,$,.ELEMENT.,.INTERNAL.,$)`);
    if (holder) holder.spaces.push(spRef);

    // Emit Pset_PocketCloudSpace + ceiling covering at ceilingHeightFt
    const spProps = [
      emit(`IFCPROPERTYSINGLEVALUE('CeilingHeightFt',$,IFCREAL(${ceilHFt.toFixed(2)}),$)`),
      emit(`IFCPROPERTYSINGLEVALUE('CeilingStyle',$,IFCLABEL(${stepStr(ceilStyle)}),$)`),
      emit(`IFCPROPERTYSINGLEVALUE('CardinalFacings',$,IFCLABEL(${stepStr((sp.facings || []).join(", "))}),$)`),
      emit(`IFCPROPERTYSINGLEVALUE('KgNodeId',$,IFCLABEL(${stepStr(sp.kgNodeId || "")}),$)`),
    ];
    const spPset = emit(`IFCPROPERTYSET(${stepStr(ifcGuid())},${ownerHist},'Pset_PocketCloudSpace',$,(${spProps.join(",")}))`);
    emit(`IFCRELDEFINESBYPROPERTIES(${stepStr(ifcGuid())},${ownerHist},$,$,(${spRef}),${spPset})`);

    const ceilZM = (ceilHFt * FT_TO_M).toFixed(4);
    const ceilAx = emit(`IFCAXIS2PLACEMENT3D(${emit(`IFCCARTESIANPOINT((${xM},${yM},${ceilZM}))`)},${dirZ},${dirX})`);
    const ceilPlc = emit(`IFCLOCALPLACEMENT(${plcBase},${ceilAx})`);
    const ceilShape = makeBoxShape((Number(sp.widthFt) || 8) * FT_TO_M, (Number(sp.heightFt) || 8) * FT_TO_M, 0.12);
    const covRef = emit(`IFCCOVERING(${stepStr(ifcGuid())},${ownerHist},${stepStr(`${sp.label} Ceiling`)},${stepStr(ceilStyle)},$,${ceilPlc},${ceilShape},$,.CEILING.)`);
    if (holder) holder.elements.push(covRef);
  }

  for (const w of bim.walls || []) {
    const lvl = Number(w.level) || 1;
    const holder = storeyRelItems.get(lvl) || storeyRelItems.values().next().value;
    const plcBase = storeyPlacementByLevel.get(lvl) || bldgPlacement;
    const x1M = Number(w.x1Ft) * FT_TO_M;
    const y1M = Number(w.y1Ft) * FT_TO_M;
    const x2M = Number(w.x2Ft) * FT_TO_M;
    const y2M = Number(w.y2Ft) * FT_TO_M;
    const lenM = Math.max(0.1, Math.hypot(x2M - x1M, y2M - y1M));
    const thickM = (Number(w.thicknessIn) || 4.5) * IN_TO_M;
    const heightM = (Number(w.heightFt) || 9.0) * FT_TO_M;
    const ux = (x2M - x1M) / lenM;
    const uy = (y2M - y1M) / lenM;

    const dirW = emit(`IFCDIRECTION((${ux.toFixed(6)},${uy.toFixed(6)},0.))`);
    const ax = emit(`IFCAXIS2PLACEMENT3D(${emit(`IFCCARTESIANPOINT((${x1M.toFixed(4)},${y1M.toFixed(4)},0.))`)},${dirZ},${dirW})`);
    const plc = emit(`IFCLOCALPLACEMENT(${plcBase},${ax})`);
    const rectAx = emit(`IFCAXIS2PLACEMENT2D(${emit(`IFCCARTESIANPOINT((${(lenM / 2).toFixed(4)},0.))`)},${emit(`IFCDIRECTION((1.,0.))`)})`);
    const prof = emit(`IFCRECTANGLEPROFILEDEF(.AREA.,$,${rectAx},${lenM.toFixed(4)},${thickM.toFixed(4)})`);
    const solid = emit(`IFCEXTRUDEDAREASOLID(${prof},${worldPlacement3D},${dirZ},${heightM.toFixed(4)})`);
    const sr = emit(`IFCSHAPEREPRESENTATION(${subCtx},'Body','SweptSolid',(${solid}))`);
    const shape = emit(`IFCPRODUCTDEFINITIONSHAPE($,$,(${sr}))`);

    const wallRef = emit(`IFCWALLSTANDARDCASE(${stepStr(ifcGuid())},${ownerHist},${stepStr(w.id)},${stepStr(w.material || "drywall")},$,${plc},${shape},$,.STANDARD.)`);
    if (holder) holder.elements.push(wallRef);

    const pAtten = emit(`IFCPROPERTYSINGLEVALUE('RFAttenuationDb',$,IFCREAL(${Number(w.rfAttenuationDb || 3.5).toFixed(2)}),$)`);
    const pMat = emit(`IFCPROPERTYSINGLEVALUE('Material',$,IFCLABEL(${stepStr(w.material || "drywall")}),$)`);
    const pset = emit(`IFCPROPERTYSET(${stepStr(ifcGuid())},${ownerHist},'Pset_PocketCloudRFWall',$,(${pAtten},${pMat}))`);
    emit(`IFCRELDEFINESBYPROPERTIES(${stepStr(ifcGuid())},${ownerHist},$,$,(${wallRef}),${pset})`);
  }

  for (const op of bim.openings || []) {
    const lvl = Number(op.level) || 1;
    const holder = storeyRelItems.get(lvl) || storeyRelItems.values().next().value;
    const plcBase = storeyPlacementByLevel.get(lvl) || bldgPlacement;
    const xM = (Number(op.xFt) * FT_TO_M).toFixed(4);
    const yM = (Number(op.yFt) * FT_TO_M).toFixed(4);
    const zM = ((Number(op.sillFt) || 0) * FT_TO_M).toFixed(4);
    const angRad = ((Number(op.angleDeg) || 0) * Math.PI) / 180;
    const dirOp = emit(`IFCDIRECTION((${Math.cos(angRad).toFixed(6)},${Math.sin(angRad).toFixed(6)},0.))`);
    const ax = emit(`IFCAXIS2PLACEMENT3D(${emit(`IFCCARTESIANPOINT((${xM},${yM},${zM}))`)},${dirZ},${dirOp})`);
    const plc = emit(`IFCLOCALPLACEMENT(${plcBase},${ax})`);
    const wM = (Number(op.widthFt) || 3.0) * FT_TO_M;
    const hM = (Number(op.heightFt) || 6.8) * FT_TO_M;
    const shape = makeBoxShape(wM, 0.12, hM);
    const entity = op.kind === "window"
      ? emit(`IFCWINDOW(${stepStr(ifcGuid())},${ownerHist},${stepStr(op.label)},$,$,${plc},${shape},$,${hM.toFixed(4)},${wM.toFixed(4)},.WINDOW.,$,$)`)
      : emit(`IFCDOOR(${stepStr(ifcGuid())},${ownerHist},${stepStr(op.label)},$,$,${plc},${shape},$,${hM.toFixed(4)},${wM.toFixed(4)},.DOOR.,$,$)`);
    if (holder) holder.elements.push(entity);
  }

  for (const fu of bim.furniture || []) {
    const lvl = Number(fu.level) || 1;
    const holder = storeyRelItems.get(lvl) || storeyRelItems.values().next().value;
    const plcBase = storeyPlacementByLevel.get(lvl) || bldgPlacement;
    const xM = (Number(fu.xFt) * FT_TO_M).toFixed(4);
    const yM = (Number(fu.yFt) * FT_TO_M).toFixed(4);
    const zM = ((Number(fu.zFt) || 0) * FT_TO_M).toFixed(4);
    const angRad = ((Number(fu.angleDeg) || 0) * Math.PI) / 180;
    const dirFu = emit(`IFCDIRECTION((${Math.cos(angRad).toFixed(6)},${Math.sin(angRad).toFixed(6)},0.))`);
    const ax = emit(`IFCAXIS2PLACEMENT3D(${emit(`IFCCARTESIANPOINT((${xM},${yM},${zM}))`)},${dirZ},${dirFu})`);
    const plc = emit(`IFCLOCALPLACEMENT(${plcBase},${ax})`);
    const wM = Math.max(0.25, (Number(fu.widthFt) || 2.5) * FT_TO_M);
    const dM = Math.max(0.25, (Number(fu.depthFt) || 2.0) * FT_TO_M);
    const hM = Math.max(0.1, (Number(fu.heightFt) || 2.5) * FT_TO_M);
    const shape = makeBoxShape(wM, dM, hM);
    const ent = fu.kind === "stairs"
      ? emit(`IFCSTAIR(${stepStr(ifcGuid())},${ownerHist},${stepStr(fu.label || "Stairs")},$,$,${plc},${shape},$,.STRAIGHT_RUN_STAIR.)`)
      : emit(`IFCFURNISHINGELEMENT(${stepStr(ifcGuid())},${ownerHist},${stepStr(fu.label || fu.kind)},${stepStr(fu.kind || "furniture")},$,${plc},${shape},$)`);
    if (holder) holder.elements.push(ent);
  }

  for (const d of bim.devices || []) {
    const lvl = Number(d.level) || 1;
    const holder = storeyRelItems.get(lvl) || storeyRelItems.values().next().value;
    const plcBase = storeyPlacementByLevel.get(lvl) || bldgPlacement;
    const xM = (Number(d.xFt) * FT_TO_M).toFixed(4);
    const yM = (Number(d.yFt) * FT_TO_M).toFixed(4);
    const zM = ((Number(d.zFt) || 3.0) * FT_TO_M).toFixed(4);
    const ax = emit(`IFCAXIS2PLACEMENT3D(${emit(`IFCCARTESIANPOINT((${xM},${yM},${zM}))`)},${dirZ},${dirX})`);
    const plc = emit(`IFCLOCALPLACEMENT(${plcBase},${ax})`);
    const shape = makeBoxShape(0.22, 0.22, 0.14);
    const devRef = emit(`IFCDISTRIBUTIONELEMENT(${stepStr(ifcGuid())},${ownerHist},${stepStr(d.name)},${stepStr(d.category || "device")},$,${plc},${shape},$)`);
    if (holder) holder.elements.push(devRef);

    const props = [
      emit(`IFCPROPERTYSINGLEVALUE('Source',$,IFCLABEL(${stepStr(d.source || "z2m")}),$)`),
      emit(`IFCPROPERTYSINGLEVALUE('IEEE',$,IFCLABEL(${stepStr(d.ieee || "")}),$)`),
      emit(`IFCPROPERTYSINGLEVALUE('MountSurface',$,IFCLABEL(${stepStr(d.mountSurface || "floor")}),$)`),
      emit(`IFCPROPERTYSINGLEVALUE('ElevationFt',$,IFCREAL(${(Number(d.zFt) || 0).toFixed(2)}),$)`),
      emit(`IFCPROPERTYSINGLEVALUE('RoomId',$,IFCLABEL(${stepStr(d.roomId || "")}),$)`),
      emit(`IFCPROPERTYSINGLEVALUE('KgNodeId',$,IFCLABEL(${stepStr(d.kgNodeId || "")}),$)`),
      emit(`IFCPROPERTYSINGLEVALUE('BimCategory',$,IFCLABEL(${stepStr(d.bimCategory || "IfcDistributionElement")}),$)`),
    ];
    if (d.rfStats && typeof d.rfStats.avgRssiDbm === "number") {
      props.push(emit(`IFCPROPERTYSINGLEVALUE('AvgRssiDbm',$,IFCREAL(${Number(d.rfStats.avgRssiDbm).toFixed(1)}),$)`));
    }
    const pset = emit(`IFCPROPERTYSET(${stepStr(ifcGuid())},${ownerHist},'Pset_PocketCloudSmartDevice',$,(${props.join(",")}))`);
    emit(`IFCRELDEFINESBYPROPERTIES(${stepStr(ifcGuid())},${ownerHist},$,$,(${devRef}),${pset})`);
  }

  for (const h of storeyRelItems.values()) {
    if (h.spaces.length) {
      emit(`IFCRELAGGREGATES(${stepStr(ifcGuid())},${ownerHist},$,$,${h.stRef},(${h.spaces.join(",")}))`);
    }
    if (h.elements.length) {
      emit(`IFCRELCONTAINEDINSPATIALSTRUCTURE(${stepStr(ifcGuid())},${ownerHist},$,$,(${h.elements.join(",")}),${h.stRef})`);
    }
  }

  void dirNegZ;
  return [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');",
    `FILE_NAME('pocketcloud-house-bim.ifc','${ts}',('Pocket Cloud'),('HomeHub'),'HomeHub BIM 1.4','HomeHub','');`,
    "FILE_SCHEMA(('IFC4'));",
    "ENDSEC;",
    "DATA;",
    ...lines,
    "ENDSEC;",
    "END-ISO-10303-21;",
    "",
  ].join("\n");
}

function exportBimToWaymarkPayload(bim) {
  const upf = Number(bim.unitsPerFoot || DEFAULT_UNITS_PER_FOOT) || DEFAULT_UNITS_PER_FOOT;
  const items = [];
  const floorElevations = {};
  for (const lvl of bim.levels || []) {
    if (lvl && Number.isFinite(Number(lvl.level)) && Number.isFinite(Number(lvl.elevationFt))) {
      floorElevations[lvl.level] = lvl.elevationFt;
    }
  }

  for (const sp of bim.spaces || []) {
    const roomItem = {
      id: sp.waymarkItemId || sp.id,
      kind: "room",
      type: "Room",
      label: sp.label,
      layer: "room",
      x: Math.round(sp.xFt * upf),
      y: Math.round(sp.yFt * upf),
      width: Math.round(sp.widthFt * upf),
      height: Math.round(sp.heightFt * upf),
      floor: sp.level || 1,
      ceilingHeight: sp.ceilingHeightFt || 9.0,
      ceilingStyle: sp.ceilingStyle || "flat",
      ceilingMaterial: sp.ceilingMaterial || "drywall",
      roomId: sp.roomId || null,
      kgNodeId: sp.kgNodeId || null,
    };
    if (Array.isArray(sp.polygon) && sp.polygon.length >= 3) {
      roomItem.points = sp.polygon.map(([px, py]) => ({
        x: Math.round(px * upf),
        y: Math.round(py * upf),
      }));
    }
    items.push(roomItem);
  }
  for (const op of bim.openings || []) {
    items.push({
      id: op.id,
      kind: "fixture",
      type: op.kind === "window" ? "Window" : "Door",
      label: op.label,
      layer: "fixture",
      x: Math.round(op.xFt * upf),
      y: Math.round(op.yFt * upf),
      width: Math.round((op.widthFt || 3) * upf),
      height: 8,
      openingLength: op.lengthFt || 0.5,
      openingHeight: op.heightFt || (op.kind === "window" ? 4.0 : 7.0),
      sillHeight: op.sillFt ?? (op.kind === "window" ? 3.0 : 0.0),
      angle: op.angleDeg || 0,
      floor: op.level || 1,
    });
  }
  for (const d of bim.devices || []) {
    items.push({
      id: d.waymarkItemId || d.id,
      kind: d.symbolKey && !/outlet|switch|light|dimmer|panel|thermostat/.test(String(d.symbolKey)) ? "fixture" : "electrical",
      type: d.category || "Device",
      symbolKey: d.symbolKey || null,
      label: d.waymarkLabel || d.name,
      x: Math.round(d.xFt * upf),
      y: Math.round(d.yFt * upf),
      width: Math.round((d.widthFt || 2.4) * upf),
      height: Math.round((d.depthFt || 2.4) * upf),
      floor: Number.isFinite(Number(d.level)) ? Number(d.level) : 1,
      mountSurface: d.mountSurface || "floor",
      elevationFt: d.zFt ?? 0,
      heightFt: d.heightFt || 1.5,
      bimCategory: d.bimCategory || null,
      roomId: d.roomId || null,
      kgNodeId: d.kgNodeId || null,
      deviceRef: d.deviceRef || { source: d.source || "z2m", id: d.name },
      notes: `Floor:${Number.isFinite(Number(d.level)) ? Number(d.level) : 1} | ${d.source || "z2m"}:${d.name}`,
    });
  }

  const primarySheet = (bim.sheets && bim.sheets[0]) || { sheetId: "example-floorplan", sheetTitle: "Example Home Floor Plan" };
  const fpObj = {
    spreadsheetId: primarySheet.sheetId,
    sheetTitle: primarySheet.sheetTitle,
    schema: "waymark.floorplan-state",
    version: 1,
    updatedAt: new Date().toISOString(),
    northAngle: normalizeNorthAngle(bim.northAngle || 0),
    floorElevations,
    defaultWallHeight: bim.defaultWallHeightFt || 9.0,
    items,
  };
  return {
    floorplan: fpObj,
    sheetPayload: floorplanStore.buildWaymarkSheetPayload(fpObj),
  };
}

function transformPoint2D(x, y, { cx = 0, cy = 0, scaleFactor = 1, scaleX = null, scaleY = null, rotationDeg = 0, offsetXFt = 0, offsetYFt = 0 } = {}) {
  const s = Number.isFinite(Number(scaleFactor)) && Number(scaleFactor) > 0 ? Number(scaleFactor) : 1;
  const sx = Number.isFinite(Number(scaleX)) && Number(scaleX) > 0 ? Number(scaleX) : s;
  const sy = Number.isFinite(Number(scaleY)) && Number(scaleY) > 0 ? Number(scaleY) : s;
  const rad = ((Number(rotationDeg) || 0) * Math.PI) / 180;
  const dx = (Number(x) - cx) * sx;
  const dy = (Number(y) - cy) * sy;
  const rx = dx * Math.cos(rad) - dy * Math.sin(rad);
  const ry = dx * Math.sin(rad) + dy * Math.cos(rad);
  return {
    x: Number((cx + rx + (Number(offsetXFt) || 0)).toFixed(2)),
    y: Number((cy + ry + (Number(offsetYFt) || 0)).toFixed(2)),
  };
}

function createBimEngine(opts = {}) {
  const bimPath = opts.bimPath || process.env.HOME_HUB_BIM_FILE || DEFAULT_BIM_FILE;
  const keyframesDir = opts.keyframesDir || process.env.HOME_HUB_KEYFRAMES_DIR || DEFAULT_KEYFRAMES_DIR;
  const mapsDir = opts.mapsDir || process.env.HOME_HUB_BIM_MAPS_DIR || DEFAULT_MAPS_DIR;
  const liveMeshTracker = zigbeeMeshBim.createLiveMovementTracker();
  let lastTelemetrySaveMs = 0;
  let state = normalizeBimState(readJsonSafe(bimPath, {}), opts.seedFloorplan || null);

  function save() {
    state = normalizeBimState({ ...state, updatedAt: new Date().toISOString() });
    writeJsonAtomic(bimPath, state);
    return state;
  }

  function getFullView() {
    const liveSnap = liveMeshTracker.getSnapshot(state);
    const zm = state.zigbeeMesh || {};
    return {
      ...state,
      zigbeeMesh: {
        ...zm,
        live: liveSnap,
      },
      stats: {
        levelCount: state.levels.length,
        spaceCount: state.spaces.length,
        wallCount: state.walls.length,
        openingCount: state.openings.length,
        furnitureCount: (state.furniture || []).length,
        deviceCount: state.devices.length,
        observationCount: state.observations.length,
        walkPointCount: state.walkPath.length,
        keyframeCount: state.keyframes.length,
        floorMapCount: Object.keys(state.floorMaps || {}).length,
        pendingDiffCount: (state.diffs || []).filter((d) => d.status === "pending").length,
        sheetCount: state.sheets.length,
        meshNodeCount: zm.nodeCount || 0,
        meshLinkCount: zm.linkCount || 0,
        meshMovedCount: (zm.movements || []).length,
        anchorCount: (state.devices || []).filter((d) => ["waymark_pinned", "rf_verified", "user_pinned"].includes(d.basis)).length,
      },
    };
  }

  function ingestWalkPacket(pkt = {}, { directory = null, overview = null } = {}) {
    const upf = state.unitsPerFoot || DEFAULT_UNITS_PER_FOOT;
    const pdr = pkt.pdr && typeof pkt.pdr === "object" ? pkt.pdr : {};
    const pose = pkt.pose && typeof pkt.pose === "object" ? pkt.pose : {};
    const level = Math.max(1, parseInt(pdr.floor || pkt.floor || "1", 10) || 1);
    const rawX = pdr.x !== undefined ? Number(pdr.x) : Number(pkt.x ?? 560);
    const rawY = pdr.y !== undefined ? Number(pdr.y) : Number(pkt.y ?? 260);
    const xFt = Number.isFinite(Number(pkt.xFt)) ? Number(pkt.xFt) : Number((rawX / upf).toFixed(2));
    const yFt = Number.isFinite(Number(pkt.yFt)) ? Number(pkt.yFt) : Number((rawY / upf).toFixed(2));
    const headingDeg = numOrNull(pose.headingDeg ?? pose.azimuthDeg ?? pkt.headingDeg) ?? 0;
    const altitudeDeltaFt = numOrNull(pose.altitudeDeltaFt ?? (pkt.sensors && pkt.sensors.altitudeDeltaFt)) ?? 0;
    const ts = pkt.ts ? new Date(pkt.ts).toISOString() : new Date().toISOString();

    const activeCoordSheet = state.coordFrameSheetId || (state.sheets && state.sheets[0] && state.sheets[0].sheetId) || null;
    state.walkPath.push({
      ts,
      nodeId: pkt.nodeId || "phone",
      coordFrameSheetId: activeCoordSheet,
      level,
      xFt,
      yFt,
      zFt: Number((altitudeDeltaFt + 3.8).toFixed(2)),
      headingDeg,
      steps: numOrNull(pdr.walkSteps ?? pkt.steps) ?? 0,
    });
    if (state.walkPath.length > MAX_WALK_PATH) {
      state.walkPath = state.walkPath.slice(-MAX_WALK_PATH);
    }

    const radio = pkt.radio && typeof pkt.radio === "object" ? pkt.radio : null;
    if (radio) {
      state.lastRadioStatus = {
        ts,
        nodeId: pkt.nodeId || "phone",
        connected: Boolean(radio.connected),
        firmware: radio.firmware || "",
        channel: numOrNull(radio.channel) || 11,
        pktPerSec: numOrNull(radio.pktPerSec) || 0,
        totalRxFrames: numOrNull(radio.totalRxFrames) || 0,
      };
      if (radio.edSpectrum && Object.keys(radio.edSpectrum).length) {
        state.spectrum = { dbm: radio.edSpectrum, updatedAt: ts };
      }
    }
    if (pkt.edSpectrum && Object.keys(pkt.edSpectrum).length) {
      state.spectrum = { dbm: pkt.edSpectrum, updatedAt: ts };
    }

    const resolvedFrames = [];
    const seenInPacket = new Set();

    const recordObs = (entry) => {
      if (!entry || typeof entry.rssiDbm !== "number" || !entry.deviceName) return;
      state.observations.push({
        ts,
        coordFrameSheetId: activeCoordSheet,
        level,
        xFt,
        yFt,
        zFt: Number((altitudeDeltaFt + 3.8).toFixed(2)),
        deviceName: entry.deviceName,
        ieee: entry.ieee || null,
        shortHex: entry.shortHex || null,
        category: entry.category || "device",
        channel: entry.channel || 11,
        rssiDbm: clamp(Math.round(entry.rssiDbm), -110, 0),
        lqi: numOrNull(entry.lqi),
      });
    };

    const frames = Array.isArray(pkt.radioFrames) ? pkt.radioFrames : [];
    for (const rawF of frames) {
      const f = meshPoker.resolveRadioFrame(rawF, directory);
      resolvedFrames.push(f);
      const devName = f.resolvedName || (f.src ? `zigbee_${f.src}` : null);
      if (devName && typeof f.rssi === "number" && !seenInPacket.has(devName)) {
        seenInPacket.add(devName);
        recordObs({
          deviceName: devName,
          ieee: f.resolvedIeee,
          shortHex: f.src,
          category: f.resolvedCategory,
          channel: f.ch || 11,
          rssiDbm: f.rssi,
          lqi: f.lqi,
        });
      }
    }

    const radioNodes = radio && Array.isArray(radio.nodes) ? radio.nodes : [];
    for (const rn of radioNodes) {
      if (!rn) continue;
      const f = meshPoker.resolveRadioFrame({ src: rn.src, src_ieee: rn.srcIeee, pan: rn.pan, rssi: rn.lastRssi, lqi: rn.lastLqi, ch: rn.channel }, directory);
      const devName = f.resolvedName || (rn.src ? `zigbee_${rn.src}` : null);
      if (devName && typeof rn.lastRssi === "number" && !seenInPacket.has(devName)) {
        seenInPacket.add(devName);
        recordObs({
          deviceName: devName,
          ieee: f.resolvedIeee || rn.srcIeee,
          shortHex: rn.src,
          category: f.resolvedCategory,
          channel: rn.channel || 11,
          rssiDbm: rn.lastRssi,
          lqi: rn.lastLqi,
        });
      }
    }

    if (state.observations.length > MAX_OBSERVATIONS) {
      state.observations = state.observations.slice(-MAX_OBSERVATIONS);
    }

    state.lastTracker = {
      ts,
      nodeId: pkt.nodeId || "phone",
      level,
      xFt,
      yFt,
      headingDeg,
      stepCount: numOrNull(pdr.walkSteps ?? pkt.steps) ?? 0,
      heardNodes: resolvedFrames.length || radioNodes.length,
    };

    void overview;
    save();
    return {
      ok: true,
      tracker: state.lastTracker,
      resolvedFrames,
      observationCount: state.observations.length,
    };
  }

  function addKeyframe(meta = {}, jpegBuf = null) {
    const upf = state.unitsPerFoot || DEFAULT_UNITS_PER_FOOT;
    const pdr = meta.pdr && typeof meta.pdr === "object" ? meta.pdr : {};
    const pose = meta.pose && typeof meta.pose === "object" ? meta.pose : {};
    const level = Math.max(1, parseInt(pdr.floor || meta.floor || "1", 10) || 1);
    const xFt = Number.isFinite(Number(meta.xFt)) ? Number(meta.xFt) : Number(((Number(pdr.x ?? meta.x ?? 560)) / upf).toFixed(2));
    const yFt = Number.isFinite(Number(meta.yFt)) ? Number(meta.yFt) : Number(((Number(pdr.y ?? meta.y ?? 260)) / upf).toFixed(2));
    const zFt = Number(((numOrNull(pose.altitudeDeltaFt) || 0) + 4.5).toFixed(2));
    const id = `kf-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    let filePath = null;
    if (jpegBuf && jpegBuf.length) {
      fs.mkdirSync(keyframesDir, { recursive: true });
      filePath = path.join(keyframesDir, `${id}.jpg`);
      fs.writeFileSync(filePath, jpegBuf, { mode: 0o600 });
    }

    const entry = {
      id,
      ts: meta.ts ? new Date(meta.ts).toISOString() : new Date().toISOString(),
      coordFrameSheetId: state.coordFrameSheetId || (state.sheets && state.sheets[0] && state.sheets[0].sheetId) || null,
      nodeId: meta.nodeId || "phone",
      tag: String(meta.tag || "wall").slice(0, 32),
      note: String(meta.note || "").slice(0, 200),
      level,
      xFt,
      yFt,
      zFt,
      headingDeg: numOrNull(pose.headingDeg ?? pose.azimuthDeg) ?? 0,
      pitchDeg: numOrNull(pose.pitchDeg) ?? 0,
      rollDeg: numOrNull(pose.rollDeg) ?? 0,
      fovHDeg: numOrNull(meta.fovHDeg) ?? 66,
      fovVDeg: numOrNull(meta.fovVDeg) ?? 52,
      focusDistanceFt: numOrNull(meta.focusDistanceFt),
      focalLengthMm: numOrNull(meta.focalLengthMm),
      width: numOrNull(meta.width),
      height: numOrNull(meta.height),
      imageUrl: filePath ? `api/bim/keyframe/${id}.jpg` : null,
      filePath,
    };
    state.keyframes.unshift(entry);
    if (state.keyframes.length > MAX_KEYFRAMES) {
      state.keyframes = state.keyframes.slice(0, MAX_KEYFRAMES);
    }
    save();
    return entry;
  }

  function getKeyframeFile(id) {
    const clean = String(id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const found = state.keyframes.find((k) => k && k.id === clean);
    if (found && found.filePath && fs.existsSync(found.filePath)) return found.filePath;
    const candidate = path.join(keyframesDir, `${clean}.jpg`);
    return fs.existsSync(candidate) ? candidate : null;
  }

  function importWaymarkState(waymarkData, opts = {}) {
    const built = buildBimFromWaymark(waymarkData, { ...opts, unitsPerFoot: state.unitsPerFoot });
    const mode = opts.mergeMode === "replace" ? "replace" : "merge";
    state.northAngle = built.northAngle;
    if (built.defaultWallHeightFt) state.defaultWallHeightFt = built.defaultWallHeightFt;

    if (mode === "replace") {
      state.coordFrameSheetId = built.coordFrameSheetId || opts.sheetId || null;
      state.levels = built.levels;
      state.spaces = built.spaces;
      state.walls = built.walls;
      state.openings = built.openings;
      state.furniture = built.furniture;
      state.devices = built.devices;
      state.sheets = built.sheets;
      if (opts.preserveReality !== true) {
        state.observations = [];
        state.walkPath = [];
        state.keyframes = [];
        state.diffs = [];
        state.rejectedPlacements = [];
        const cleanMaps = {};
        for (const [k, fm] of Object.entries(state.floorMaps || {})) {
          if (fm && state.coordFrameSheetId && fm.alignedToSheetId === state.coordFrameSheetId && fm.aligned !== false) {
            cleanMaps[k] = fm;
          }
        }
        state.floorMaps = cleanMaps;
      }
    } else {
      for (const s of built.sheets) {
        if (!state.sheets.some((x) => x.sheetId === s.sheetId)) state.sheets.push(s);
      }
      for (const l of built.levels) {
        const existingLvl = state.levels.find((x) => Number(x.level) === Number(l.level));
        if (existingLvl) {
          existingLvl.elevationFt = l.elevationFt;
          existingLvl.ceilingHeightFt = l.ceilingHeightFt;
        } else {
          state.levels.push(l);
        }
      }
      state.levels.sort((a, b) => a.level - b.level);

      for (const sp of built.spaces) {
        const existingSp = state.spaces.find((x) => (
          (x.id && sp.id && x.id === sp.id)
          || (x.waymarkItemId && sp.waymarkItemId && x.waymarkItemId === sp.waymarkItemId)
          || (sp.labeled !== false && x.labeled !== false && Number(x.level) === Number(sp.level) && slugify(x.label) === slugify(sp.label))
        ));
        if (existingSp) {
          Object.assign(existingSp, {
            label: sp.label,
            labeled: sp.labeled,
            needsLabel: sp.needsLabel,
            roomId: sp.roomId,
            kgNodeId: sp.kgNodeId,
            xFt: sp.xFt,
            yFt: sp.yFt,
            widthFt: sp.widthFt,
            heightFt: sp.heightFt,
            areaSqFt: sp.areaSqFt,
            ceilingHeightFt: sp.ceilingHeightFt,
            ceilingStyle: sp.ceilingStyle,
            ceilingMaterial: sp.ceilingMaterial,
            facings: sp.facings,
          });
        } else {
          state.spaces.push(sp);
        }
      }
      for (const w of built.walls) {
        const existingW = state.walls.find((ow) => (ow.id && w.id && ow.id === w.id) || (Number(ow.level) === Number(w.level) && segmentsOverlapOrClose(ow, w, 1.0)));
        if (existingW) {
          existingW.heightFt = w.heightFt;
          existingW.facing = w.facing;
        } else {
          state.walls.push(w);
        }
      }
      for (const op of built.openings) {
        const existingOp = state.openings.find((o) => o.id === op.id);
        if (existingOp) Object.assign(existingOp, op);
        else state.openings.push(op);
      }
      for (const dev of built.devices) {
        const existingDev = state.devices.find((d) => (d.waymarkItemId && dev.waymarkItemId && d.waymarkItemId === dev.waymarkItemId) || String(d.name || "").toLowerCase() === String(dev.name || "").toLowerCase());
        if (existingDev) {
          Object.assign(existingDev, {
            mountSurface: dev.mountSurface,
            zFt: dev.zFt,
            heightFt: dev.heightFt,
            widthFt: dev.widthFt,
            depthFt: dev.depthFt,
            symbolKey: dev.symbolKey,
            bimCategory: dev.bimCategory,
            roomId: dev.roomId || existingDev.roomId,
            kgNodeId: dev.kgNodeId || existingDev.kgNodeId,
            xFt: dev.xFt,
            yFt: dev.yFt,
          });
        } else {
          state.devices.push(dev);
        }
      }
    }
    return save();
  }

  function recompute(overview = null) {
    state = recomputeFromReality(state, overview);
    return save();
  }

  function acceptDiff(diffId) {
    const diff = (state.diffs || []).find((d) => d && d.id === diffId);
    if (!diff) {
      throw Object.assign(new Error(`BIM diff '${diffId}' not found`), { statusCode: 404 });
    }
    if (diff.kind === "device_move" || diff.kind === "device_add" || diff.kind === "mesh_device_move") {
      const existing = state.devices.find((x) => String(x.name || "").toLowerCase() === String(diff.deviceName || "").toLowerCase());
      if (existing && diff.after) {
        existing.level = diff.level !== undefined ? diff.level : existing.level;
        existing.xFt = diff.after.xFt;
        existing.yFt = diff.after.yFt;
        if (diff.after.zFt !== undefined) existing.zFt = diff.after.zFt;
        existing.basis = diff.kind === "mesh_device_move" ? "user_pinned" : "rf_verified";
      }
    } else if (diff.kind === "wall_adjust" && diff.wallId && diff.after) {
      const w = state.walls.find((x) => x.id === diff.wallId);
      if (w) Object.assign(w, diff.after);
    }
    diff.status = "accepted";
    diff.resolvedAt = new Date().toISOString();
    return { diff, state: save() };
  }

  function dismissDiff(diffId) {
    const diff = (state.diffs || []).find((d) => d && d.id === diffId);
    if (!diff) {
      throw Object.assign(new Error(`BIM diff '${diffId}' not found`), { statusCode: 404 });
    }
    diff.status = "dismissed";
    diff.resolvedAt = new Date().toISOString();
    return { diff, state: save() };
  }

  function applySyncedState(remoteState) {
    if (!remoteState || typeof remoteState !== "object") return state;
    const next = { ...remoteState };
    const images = next.floorMapImages && typeof next.floorMapImages === "object" ? next.floorMapImages : null;
    delete next.floorMapImages;
    if (images) {
      fs.mkdirSync(mapsDir, { recursive: true });
      for (const [fl, rawB64] of Object.entries(images)) {
        const cleanFl = String(parseInt(fl, 10));
        if (!rawB64 || cleanFl === "NaN") continue;
        const cleanB64 = String(rawB64).replace(/^data:image\/\w+;base64,/, "");
        if (!cleanB64) continue;
        const filePath = path.join(mapsDir, `floor-${cleanFl}.png`);
        const tmp = `${filePath}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, Buffer.from(cleanB64, "base64"), { mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, filePath);
        if (next.floorMaps && next.floorMaps[cleanFl]) {
          next.floorMaps[cleanFl] = { ...next.floorMaps[cleanFl], filePath };
        }
      }
    }
    state = normalizeBimState(next);
    return save();
  }

  function importVacuumMap(payload = {}) {
    const provider = slugify(payload.provider || "roborock") || "roborock";
    const floor = Math.max(-1, parseInt(payload.floor || "1", 10) || 1);
    const label = String(payload.label || payload.mapName || `${provider.toUpperCase()} Floor ${floor}`).slice(0, 80);
    const modeIn = payload.mergeMode || payload.mode;
    const mergeMode = ["replace_floor", "replace_vacuum", "merge"].includes(modeIn) ? modeIn : "replace_vacuum";
    const scaleFactor = Number(payload.scaleFactor || 1) || 1;
    const rotationDeg = Number(payload.rotationDeg || 0) || 0;
    const offsetXFt = Number(payload.offsetXFt || 0) || 0;
    const offsetYFt = Number(payload.offsetYFt || 0) || 0;
    const chFt = Number(payload.ceilingHeightFt) || (floor === 1 ? 9.0 : 8.5);
    const sourceTag = `vacuum_${provider}`;

    if (!state.levels.some((l) => Number(l.level) === floor)) {
      const elev = FLOOR_ELEVATION_FT[String(floor)] !== undefined ? FLOOR_ELEVATION_FT[String(floor)] : (floor - 1) * 9.5;
      state.levels.push({
        level: floor,
        id: `level-${floor}`,
        name: floor === 1 ? "Downstairs (Floor 1)" : floor === 2 ? "Upstairs (Floor 2)" : `Level ${floor}`,
        elevationFt: elev,
        ceilingHeightFt: chFt,
      });
      state.levels.sort((a, b) => a.level - b.level);
    }

    const rawRooms = Array.isArray(payload.rooms) ? payload.rooms : [];
    const rawWalls = Array.isArray(payload.walls) ? payload.walls : [];
    const rawOpenings = Array.isArray(payload.openings) ? payload.openings : [];
    const b = payload.boundsFt && typeof payload.boundsFt === "object" ? payload.boundsFt : null;

    let minX = b && Number.isFinite(Number(b.minXFt)) ? Number(b.minXFt) : Infinity;
    let minY = b && Number.isFinite(Number(b.minYFt)) ? Number(b.minYFt) : Infinity;
    let maxX = b && Number.isFinite(Number(b.maxXFt)) ? Number(b.maxXFt) : -Infinity;
    let maxY = b && Number.isFinite(Number(b.maxYFt)) ? Number(b.maxYFt) : -Infinity;

    for (const r of rawRooms) {
      if (!r) continue;
      const rx = Number(r.xFt) || 0;
      const ry = Number(r.yFt) || 0;
      const rw = Number(r.widthFt !== undefined ? r.widthFt : r.wFt) || 0;
      const rh = Number(r.heightFt !== undefined ? r.heightFt : r.hFt) || 0;
      minX = Math.min(minX, rx);
      minY = Math.min(minY, ry);
      maxX = Math.max(maxX, rx + rw);
      maxY = Math.max(maxY, ry + rh);
    }
    for (const w of rawWalls) {
      if (!w) continue;
      const wx1 = Number(w.x1Ft !== undefined ? w.x1Ft : w.x1) || 0;
      const wy1 = Number(w.y1Ft !== undefined ? w.y1Ft : w.y1) || 0;
      const wx2 = Number(w.x2Ft !== undefined ? w.x2Ft : w.x2) || 0;
      const wy2 = Number(w.y2Ft !== undefined ? w.y2Ft : w.y2) || 0;
      minX = Math.min(minX, wx1, wx2);
      minY = Math.min(minY, wy1, wy2);
      maxX = Math.max(maxX, wx1, wx2);
      maxY = Math.max(maxY, wy1, wy2);
    }
    if (payload.imageMeta && Number(payload.imageMeta.widthPx) > 0 && Number(payload.imageMeta.ftPerPx) > 0) {
      const im = payload.imageMeta;
      const ox = Number(im.offsetXFt || 0) || 0;
      const oy = Number(im.offsetYFt || 0) || 0;
      const iwFt = Number(im.widthPx) * Number(im.ftPerPx);
      const ihFt = Number(im.heightPx || im.widthPx) * Number(im.ftPerPx);
      minX = Math.min(minX, ox);
      minY = Math.min(minY, oy);
      maxX = Math.max(maxX, ox + iwFt);
      maxY = Math.max(maxY, oy + ihFt);
    }
    if (!Number.isFinite(minX)) {
      minX = 0; minY = 0; maxX = 45; maxY = 35;
    }

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const txOpts = { cx, cy, scaleFactor, rotationDeg, offsetXFt, offsetYFt };

    if (mergeMode === "replace_floor") {
      state.spaces = state.spaces.filter((s) => Number(s.level) !== floor);
      state.walls = state.walls.filter((w) => Number(w.level) !== floor);
      state.openings = state.openings.filter((o) => Number(o.level) !== floor);
    } else if (mergeMode === "replace_vacuum") {
      state.spaces = state.spaces.filter((s) => !(Number(s.level) === floor && String(s.source || "").startsWith("vacuum_")));
      state.walls = state.walls.filter((w) => !(Number(w.level) === floor && String(w.source || "").startsWith("vacuum_")));
      state.openings = state.openings.filter((o) => !(Number(o.level) === floor && String(o.source || "").startsWith("vacuum_")));
      state.devices = state.devices.filter((d) => !(Number(d.level) === floor && d.category === "vacuum_dock"));
    }

    rawRooms.forEach((r, idx) => {
      if (!r) return;
      const rx = Number(r.xFt) || 0;
      const ry = Number(r.yFt) || 0;
      const rw = Math.max(1, Number(r.widthFt !== undefined ? r.widthFt : r.wFt) || 6);
      const rh = Math.max(1, Number(r.heightFt !== undefined ? r.heightFt : r.hFt) || 6);
      let poly = null;
      let xFt; let yFt; let widthFt; let heightFt; let areaSqFt;
      if (Array.isArray(r.polygon) && r.polygon.length >= 3) {
        poly = r.polygon.map((pt) => {
          const tp = transformPoint2D(Number(pt[0]) || 0, Number(pt[1]) || 0, txOpts);
          return [tp.x, tp.y];
        });
        const pxs = poly.map((p) => p[0]);
        const pys = poly.map((p) => p[1]);
        xFt = Math.min(...pxs);
        yFt = Math.min(...pys);
        widthFt = Number(Math.max(1, Math.max(...pxs) - xFt).toFixed(2));
        heightFt = Number(Math.max(1, Math.max(...pys) - yFt).toFixed(2));
        areaSqFt = polygonAreaAndCentroid(poly).areaSqFt || Number((widthFt * heightFt).toFixed(1));
      } else {
        const p1 = transformPoint2D(rx, ry, txOpts);
        const p2 = transformPoint2D(rx + rw, ry + rh, txOpts);
        xFt = Math.min(p1.x, p2.x);
        yFt = Math.min(p1.y, p2.y);
        widthFt = Number(Math.max(1, Math.abs(p2.x - p1.x)).toFixed(2));
        heightFt = Number(Math.max(1, Math.abs(p2.y - p1.y)).toFixed(2));
        areaSqFt = Number((r.areaSqFt || widthFt * heightFt).toFixed(1));
      }
      const rLabel = String(r.label || r.name || `Room ${idx + 1}`).slice(0, 64);
      state.spaces.push({
        id: r.id || `vac-${provider}-f${floor}-${slugify(rLabel) || idx}`,
        waymarkItemId: null,
        sheetId: `vacuum-${provider}-f${floor}`,
        level: floor,
        label: rLabel,
        roomId: r.roomId || slugify(rLabel) || `room_${idx}`,
        ...(Array.isArray(r.roomIds) && r.roomIds.length ? { roomIds: r.roomIds.slice() } : {}),
        xFt,
        yFt,
        widthFt,
        heightFt,
        areaSqFt,
        ...(poly ? { polygon: poly } : {}),
        ceilingHeightFt: chFt,
        source: sourceTag,
      });
    });

    rawWalls.forEach((w, idx) => {
      if (!w) return;
      const wx1 = Number(w.x1Ft !== undefined ? w.x1Ft : w.x1) || 0;
      const wy1 = Number(w.y1Ft !== undefined ? w.y1Ft : w.y1) || 0;
      const wx2 = Number(w.x2Ft !== undefined ? w.x2Ft : w.x2) || 0;
      const wy2 = Number(w.y2Ft !== undefined ? w.y2Ft : w.y2) || 0;
      const p1 = transformPoint2D(wx1, wy1, txOpts);
      const p2 = transformPoint2D(wx2, wy2, txOpts);
      if (Math.hypot(p2.x - p1.x, p2.y - p1.y) < 0.3) return;
      state.walls.push({
        id: w.id || `vacwall-${provider}-f${floor}-${idx}`,
        level: floor,
        x1Ft: p1.x,
        y1Ft: p1.y,
        x2Ft: p2.x,
        y2Ft: p2.y,
        thicknessIn: Number(w.thicknessIn) || (Number(w.thicknessFt) ? Number((Number(w.thicknessFt) * 12).toFixed(1)) : 4.5),
        heightFt: Number(w.heightFt) || chFt,
        material: String(w.material || "lidar_wall"),
        isExterior: Boolean(w.isExterior),
        rfAttenuationDb: Number(w.rfAttenuationDb) || 3.8,
        rfSamples: 0,
        source: sourceTag,
      });
    });

    rawOpenings.forEach((op, idx) => {
      if (!op) return;
      const hasEndpoints = op.x1Ft !== undefined || op.x1 !== undefined;
      const ox = Number(op.xFt !== undefined ? op.xFt : ((Number(op.x1Ft ?? op.x1 ?? 0) + Number(op.x2Ft ?? op.x2 ?? 0)) / 2)) || 0;
      const oy = Number(op.yFt !== undefined ? op.yFt : ((Number(op.y1Ft ?? op.y1 ?? 0) + Number(op.y2Ft ?? op.y2 ?? 0)) / 2)) || 0;
      const pt = transformPoint2D(ox, oy, txOpts);
      let ep1 = null;
      let ep2 = null;
      let angDeg = numOrNull(op.angleDeg ?? op.angle);
      if (hasEndpoints) {
        ep1 = transformPoint2D(Number(op.x1Ft ?? op.x1 ?? ox), Number(op.y1Ft ?? op.y1 ?? oy), txOpts);
        ep2 = transformPoint2D(Number(op.x2Ft ?? op.x2 ?? ox), Number(op.y2Ft ?? op.y2 ?? oy), txOpts);
        angDeg = Number(((Math.atan2(ep2.y - ep1.y, ep2.x - ep1.x) * 180) / Math.PI).toFixed(1));
      } else {
        angDeg = Number((((angDeg || 0) + rotationDeg) % 360 + 360) % 360);
      }
      const isWin = (op.kind || op.type) === "window";
      const oWid = Number(op.widthFt) || (ep1 && ep2 ? Math.max(2.3, Math.hypot(ep2.x - ep1.x, ep2.y - ep1.y)) : 3.0);
      state.openings.push({
        id: op.id || `vacop-${provider}-f${floor}-${idx}`,
        level: floor,
        kind: isWin ? "window" : "door",
        label: String(op.label || (isWin ? "Window" : "Doorway")),
        xFt: pt.x,
        yFt: pt.y,
        ...(ep1 && ep2 ? { x1Ft: ep1.x, y1Ft: ep1.y, x2Ft: ep2.x, y2Ft: ep2.y } : {}),
        angleDeg: Number(((angDeg % 360 + 360) % 360).toFixed(1)),
        widthFt: Number(oWid.toFixed(2)),
        heightFt: isWin ? 4.0 : 6.8,
        sillFt: isWin ? 3.0 : 0.0,
        source: sourceTag,
      });
    });

    if (payload.dock && Number.isFinite(Number(payload.dock.xFt)) && Number.isFinite(Number(payload.dock.yFt))) {
      const dp = transformPoint2D(payload.dock.xFt, payload.dock.yFt, txOpts);
      state.devices.push({
        id: `vacdock-${provider}-f${floor}`,
        name: String(payload.dock.name || payload.dock.label || `${provider.toUpperCase()} Dock (F${floor})`),
        waymarkLabel: `${provider} Dock`,
        waymarkItemId: null,
        source: provider,
        category: "vacuum_dock",
        level: floor,
        xFt: dp.x,
        yFt: dp.y,
        zFt: 0.5,
        confidence: 0.98,
        basis: sourceTag,
        rfStats: null,
      });
    }

    const pMin = transformPoint2D(minX, minY, txOpts);
    const pMax = transformPoint2D(maxX, maxY, txOpts);
    const tMinX = Math.min(pMin.x, pMax.x);
    const tMinY = Math.min(pMin.y, pMax.y);
    const tMaxX = Math.max(pMin.x, pMax.x);
    const tMaxY = Math.max(pMin.y, pMax.y);

    let floorMapEntry = state.floorMaps[String(floor)] || null;
    const rawImg = String(payload.mapImageBase64 || payload.imageBase64 || "").replace(/^data:image\/\w+;base64,/, "");
    const activeCoordSheet = state.coordFrameSheetId || (state.sheets && state.sheets[0] && state.sheets[0].sheetId) || null;
    if (rawImg) {
      fs.mkdirSync(mapsDir, { recursive: true });
      const filePath = path.join(mapsDir, `floor-${floor}.png`);
      fs.writeFileSync(filePath, Buffer.from(rawImg, "base64"), { mode: 0o600 });
      floorMapEntry = {
        floor,
        provider,
        label,
        imageUrl: `api/bim/floor-map/${floor}.png?v=${Date.now()}`,
        filePath,
        minXFt: tMinX,
        minYFt: tMinY,
        maxXFt: tMaxX,
        maxYFt: tMaxY,
        rotationDeg: 0,
        alignedToSheetId: activeCoordSheet,
        aligned: Boolean(activeCoordSheet),
        importedAt: new Date().toISOString(),
      };
      state.floorMaps[String(floor)] = floorMapEntry;
    } else if (floorMapEntry) {
      floorMapEntry.minXFt = tMinX;
      floorMapEntry.minYFt = tMinY;
      floorMapEntry.maxXFt = tMaxX;
      floorMapEntry.maxYFt = tMaxY;
      floorMapEntry.provider = provider;
      floorMapEntry.label = label;
      floorMapEntry.alignedToSheetId = activeCoordSheet;
      floorMapEntry.aligned = Boolean(activeCoordSheet);
    }

    const sheetId = `vacuum-${provider}-f${floor}`;
    const existingSheet = state.sheets.find((s) => s.sheetId === sheetId);
    const sheetMeta = {
      sheetId,
      sheetTitle: `${label} (${rawRooms.length} rooms, ${rawWalls.length} walls)`,
      importedAt: new Date().toISOString(),
      itemCount: rawRooms.length + rawWalls.length,
    };
    if (existingSheet) Object.assign(existingSheet, sheetMeta);
    else state.sheets.push(sheetMeta);

    const saved = save();
    return { floorMap: saved.floorMaps[String(floor)] || null, state: saved };
  }

  function alignFloor(floorInput, optsAlign = {}) {
    const floor = Math.max(-1, parseInt(floorInput || "1", 10) || 1);
    let dxFt = Number(optsAlign.dxFt || 0) || 0;
    let dyFt = Number(optsAlign.dyFt || 0) || 0;
    const rotationDeg = Number(optsAlign.rotationDeg || 0) || 0;
    const scaleFactor = Number(optsAlign.scaleFactor || 1) || 1;
    const scaleX = Number(optsAlign.scaleX || scaleFactor) || scaleFactor;
    const scaleY = Number(optsAlign.scaleY || scaleFactor) || scaleFactor;
    const hasVac = state.walls.some((w) => Number(w.level) === floor && String(w.source || "").startsWith("vacuum_")) ||
      state.spaces.some((s) => Number(s.level) === floor && String(s.source || "").startsWith("vacuum_"));
    const scope = ["vacuum", "waymark", "all"].includes(optsAlign.scope)
      ? optsAlign.scope
      : (hasVac ? "vacuum" : "all");
    const matchSource = (src) => {
      const s = String(src || "");
      if (scope === "all") return true;
      if (scope === "waymark") return s.startsWith("waymark");
      return s.startsWith("vacuum_");
    };

    function computeFloorCenter(targetLvl, preferVacuum = true) {
      const hasV = state.walls.some((w) => Number(w.level) === targetLvl && String(w.source || "").startsWith("vacuum_")) ||
        state.spaces.some((s) => Number(s.level) === targetLvl && String(s.source || "").startsWith("vacuum_"));
      const filterSrc = (src) => {
        if (preferVacuum && hasV) return String(src || "").startsWith("vacuum_");
        if (!preferVacuum) return matchSource(src);
        return true;
      };
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const s of state.spaces) {
        if (Number(s.level) !== targetLvl || !filterSrc(s.source)) continue;
        minX = Math.min(minX, Number(s.xFt) || 0);
        minY = Math.min(minY, Number(s.yFt) || 0);
        maxX = Math.max(maxX, (Number(s.xFt) || 0) + (Number(s.widthFt) || 0));
        maxY = Math.max(maxY, (Number(s.yFt) || 0) + (Number(s.heightFt) || 0));
      }
      for (const w of state.walls) {
        if (Number(w.level) !== targetLvl || !filterSrc(w.source)) continue;
        minX = Math.min(minX, Number(w.x1Ft) || 0, Number(w.x2Ft) || 0);
        minY = Math.min(minY, Number(w.y1Ft) || 0, Number(w.y2Ft) || 0);
        maxX = Math.max(maxX, Number(w.x1Ft) || 0, Number(w.x2Ft) || 0);
        maxY = Math.max(maxY, Number(w.y1Ft) || 0, Number(w.y2Ft) || 0);
      }
      const fMap = state.floorMaps && state.floorMaps[String(targetLvl)];
      if (!Number.isFinite(minX) && fMap && (scope !== "waymark" || preferVacuum)) {
        minX = Number(fMap.minXFt) || 0;
        minY = Number(fMap.minYFt) || 0;
        maxX = Number(fMap.maxXFt) || 50;
        maxY = Number(fMap.maxYFt) || 40;
      }
      if (!Number.isFinite(minX)) return { cx: 25, cy: 20 };
      return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
    }

    const fm = state.floorMaps[String(floor)];
    const { cx, cy } = (fm && scope !== "waymark")
      ? { cx: ((Number(fm.minXFt) || 0) + (Number(fm.maxXFt) || 50)) / 2, cy: ((Number(fm.minYFt) || 0) + (Number(fm.maxYFt) || 40)) / 2 }
      : computeFloorCenter(floor, false);

    if (optsAlign.centerOnFloor !== undefined && optsAlign.centerOnFloor !== null) {
      const refLvl = Math.max(-1, parseInt(optsAlign.centerOnFloor, 10) || 1);
      const refCenter = computeFloorCenter(refLvl, true);
      dxFt = Number((refCenter.cx - cx).toFixed(2));
      dyFt = Number((refCenter.cy - cy).toFixed(2));
    }

    const txOpts = { cx, cy, scaleFactor, scaleX, scaleY, rotationDeg, offsetXFt: dxFt, offsetYFt: dyFt };
    const rotAbsMod = Math.abs(Math.round(rotationDeg)) % 180;
    const swapDims = rotAbsMod >= 45 && rotAbsMod <= 135;

    for (const sp of state.spaces) {
      if (Number(sp.level) !== floor || !matchSource(sp.source)) continue;
      if (Array.isArray(sp.polygon) && sp.polygon.length >= 3) {
        sp.polygon = sp.polygon.map((pt) => {
          const tp = transformPoint2D(Number(pt[0]) || 0, Number(pt[1]) || 0, txOpts);
          return [tp.x, tp.y];
        });
        const pxs = sp.polygon.map((p) => p[0]);
        const pys = sp.polygon.map((p) => p[1]);
        sp.xFt = Math.min(...pxs);
        sp.yFt = Math.min(...pys);
        sp.widthFt = Number(Math.max(1, Math.max(...pxs) - sp.xFt).toFixed(2));
        sp.heightFt = Number(Math.max(1, Math.max(...pys) - sp.yFt).toFixed(2));
        sp.areaSqFt = polygonAreaAndCentroid(sp.polygon).areaSqFt || Number((sp.widthFt * sp.heightFt).toFixed(1));
      } else {
        const scx = (Number(sp.xFt) || 0) + (Number(sp.widthFt) || 0) / 2;
        const scy = (Number(sp.yFt) || 0) + (Number(sp.heightFt) || 0) / 2;
        const cp = transformPoint2D(scx, scy, txOpts);
        let newW = Number((Math.max(1, (Number(sp.widthFt) || 1) * scaleX)).toFixed(2));
        let newH = Number((Math.max(1, (Number(sp.heightFt) || 1) * scaleY)).toFixed(2));
        if (swapDims) [newW, newH] = [newH, newW];
        sp.widthFt = newW;
        sp.heightFt = newH;
        sp.xFt = Number((cp.x - newW / 2).toFixed(2));
        sp.yFt = Number((cp.y - newH / 2).toFixed(2));
        sp.areaSqFt = Number((sp.widthFt * sp.heightFt).toFixed(1));
      }
    }
    for (const w of state.walls) {
      if (Number(w.level) !== floor || !matchSource(w.source)) continue;
      const p1 = transformPoint2D(w.x1Ft, w.y1Ft, txOpts);
      const p2 = transformPoint2D(w.x2Ft, w.y2Ft, txOpts);
      w.x1Ft = p1.x;
      w.y1Ft = p1.y;
      w.x2Ft = p2.x;
      w.y2Ft = p2.y;
    }
    for (const op of state.openings) {
      if (Number(op.level) !== floor || !matchSource(op.source)) continue;
      const pt = transformPoint2D(op.xFt, op.yFt, txOpts);
      op.xFt = pt.x;
      op.yFt = pt.y;
      if (op.x1Ft !== undefined && op.y1Ft !== undefined && op.x2Ft !== undefined && op.y2Ft !== undefined) {
        const ep1 = transformPoint2D(op.x1Ft, op.y1Ft, txOpts);
        const ep2 = transformPoint2D(op.x2Ft, op.y2Ft, txOpts);
        op.x1Ft = ep1.x;
        op.y1Ft = ep1.y;
        op.x2Ft = ep2.x;
        op.y2Ft = ep2.y;
        op.angleDeg = Number((((Math.atan2(ep2.y - ep1.y, ep2.x - ep1.x) * 180) / Math.PI % 360) + 360) % 360).toFixed(1);
        op.angleDeg = Number(op.angleDeg);
      } else {
        op.angleDeg = Number((((Number(op.angleDeg || 0) + rotationDeg) % 360) + 360) % 360);
      }
      if (scaleFactor !== 1) op.widthFt = Number(((Number(op.widthFt) || 3) * scaleFactor).toFixed(2));
    }
    for (const fu of state.furniture || []) {
      if (Number(fu.level) !== floor || !matchSource(fu.source)) continue;
      const pt = transformPoint2D(fu.xFt, fu.yFt, txOpts);
      fu.xFt = pt.x;
      fu.yFt = pt.y;
      fu.angleDeg = Number((((Number(fu.angleDeg || 0) + rotationDeg) % 360 + 360) % 360).toFixed(1));
      if (scaleFactor !== 1 || scaleX !== 1 || scaleY !== 1) {
        fu.widthFt = Number(((Number(fu.widthFt) || 2) * scaleX).toFixed(2));
        fu.depthFt = Number(((Number(fu.depthFt) || 2) * scaleY).toFixed(2));
      }
    }
    for (const d of state.devices) {
      if (Number(d.level) !== floor || !matchSource(d.basis)) continue;
      const pt = transformPoint2D(d.xFt, d.yFt, txOpts);
      d.xFt = pt.x;
      d.yFt = pt.y;
    }
    if (optsAlign.includeSurvey === true) {
      for (const wp of state.walkPath || []) {
        if (Number(wp.level) !== floor) continue;
        const pt = transformPoint2D(wp.xFt, wp.yFt, txOpts);
        wp.xFt = pt.x;
        wp.yFt = pt.y;
        wp.headingDeg = Number((((Number(wp.headingDeg || 0) + rotationDeg) % 360 + 360) % 360).toFixed(1));
      }
      for (const kf of state.keyframes || []) {
        if (Number(kf.level) !== floor) continue;
        const pt = transformPoint2D(kf.xFt, kf.yFt, txOpts);
        kf.xFt = pt.x;
        kf.yFt = pt.y;
        kf.headingDeg = Number((((Number(kf.headingDeg || 0) + rotationDeg) % 360 + 360) % 360).toFixed(1));
      }
      for (const obs of state.observations || []) {
        if (Number(obs.level) !== floor) continue;
        const pt = transformPoint2D(obs.xFt, obs.yFt, txOpts);
        obs.xFt = pt.x;
        obs.yFt = pt.y;
      }
      if (state.lastTracker && Number(state.lastTracker.level) === floor) {
        const pt = transformPoint2D(state.lastTracker.xFt, state.lastTracker.yFt, txOpts);
        state.lastTracker.xFt = pt.x;
        state.lastTracker.yFt = pt.y;
        state.lastTracker.headingDeg = Number((((Number(state.lastTracker.headingDeg || 0) + rotationDeg) % 360 + 360) % 360).toFixed(1));
      }
    }
    if (fm && scope !== "waymark") {
      const fmCx = ((Number(fm.minXFt) || 0) + (Number(fm.maxXFt) || 50)) / 2;
      const fmCy = ((Number(fm.minYFt) || 0) + (Number(fm.maxYFt) || 40)) / 2;
      const fmHalfW = (Math.max(1, (Number(fm.maxXFt) || 50) - (Number(fm.minXFt) || 0)) * scaleFactor) / 2;
      const fmHalfH = (Math.max(1, (Number(fm.maxYFt) || 40) - (Number(fm.minYFt) || 0)) * scaleFactor) / 2;
      const newFmCenter = transformPoint2D(fmCx, fmCy, txOpts);
      fm.minXFt = Number((newFmCenter.x - fmHalfW).toFixed(2));
      fm.maxXFt = Number((newFmCenter.x + fmHalfW).toFixed(2));
      fm.minYFt = Number((newFmCenter.y - fmHalfH).toFixed(2));
      fm.maxYFt = Number((newFmCenter.y + fmHalfH).toFixed(2));
      fm.rotationDeg = ((Number(fm.rotationDeg || 0) + rotationDeg) % 360 + 360) % 360;
    }
    const lvlObj = state.levels.find((l) => Number(l.level) === floor);
    if (lvlObj) {
      if (numOrNull(optsAlign.elevationFt) !== null) lvlObj.elevationFt = Number(optsAlign.elevationFt);
      if (numOrNull(optsAlign.ceilingHeightFt) !== null) lvlObj.ceilingHeightFt = Number(optsAlign.ceilingHeightFt);
    }
    return save();
  }

  function autoAlignFloor(floorInput = 2, refFloorInput = 1, optsAuto = {}) {
    const floor = Math.max(-1, parseInt(floorInput || "2", 10) || 2);
    const refFloor = Math.max(-1, parseInt(refFloorInput || "1", 10) || 1);
    const scope = optsAuto.scope || "vacuum";
    const matchSrc = (src) => (scope === "all" ? true : String(src || "").startsWith("vacuum_"));

    const buildGrid = (lvl) => {
      const hasVacOnLvl = state.spaces.some((s) => Number(s.level) === lvl && String(s.source || "").startsWith("vacuum_")) ||
        state.walls.some((w) => Number(w.level) === lvl && String(w.source || "").startsWith("vacuum_"));
      const filterLvl = (src) => {
        if (scope === "all") return true;
        if (hasVacOnLvl) return String(src || "").startsWith("vacuum_");
        return true;
      };
      const sps = state.spaces.filter((s) => Number(s.level) === lvl && filterLvl(s.source));
      const ws = state.walls.filter((w) => Number(w.level) === lvl && filterLvl(w.source));
      let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
      for (const s of sps) {
        minX = Math.min(minX, Number(s.xFt) || 0);
        minY = Math.min(minY, Number(s.yFt) || 0);
        maxX = Math.max(maxX, (Number(s.xFt) || 0) + (Number(s.widthFt) || 0));
        maxY = Math.max(maxY, (Number(s.yFt) || 0) + (Number(s.heightFt) || 0));
      }
      for (const w of ws) {
        minX = Math.min(minX, Number(w.x1Ft) || 0, Number(w.x2Ft) || 0);
        minY = Math.min(minY, Number(w.y1Ft) || 0, Number(w.y2Ft) || 0);
        maxX = Math.max(maxX, Number(w.x1Ft) || 0, Number(w.x2Ft) || 0);
        maxY = Math.max(maxY, Number(w.y1Ft) || 0, Number(w.y2Ft) || 0);
      }
      if (!Number.isFinite(minX)) return null;
      const x0 = Math.floor(minX);
      const y0 = Math.floor(minY);
      const gw = Math.max(4, Math.ceil(maxX) - x0 + 1);
      const gh = Math.max(4, Math.ceil(maxY) - y0 + 1);
      const grid = new Uint8Array(gw * gh);
      let area = 0;
      for (let gy = 0; gy < gh; gy++) {
        const py = y0 + gy + 0.5;
        for (let gx = 0; gx < gw; gx++) {
          const px = x0 + gx + 0.5;
          let hit = false;
          for (const s of sps) {
            if (Array.isArray(s.polygon) && s.polygon.length >= 3) {
              if (pointInPolygon(px, py, s.polygon)) { hit = true; break; }
            } else if (px >= s.xFt && px <= s.xFt + s.widthFt && py >= s.yFt && py <= s.yFt + s.heightFt) {
              hit = true; break;
            }
          }
          if (hit) { grid[gy * gw + gx] = 1; area++; }
        }
      }
      // Also stamp wall footprints (1ft thickness) if space polygons are sparse
      for (const w of ws) {
        const steps = Math.max(1, Math.ceil(Math.hypot(w.x2Ft - w.x1Ft, w.y2Ft - w.y1Ft)));
        for (let k = 0; k <= steps; k++) {
          const wx = w.x1Ft + ((w.x2Ft - w.x1Ft) * k) / steps;
          const wy = w.y1Ft + ((w.y2Ft - w.y1Ft) * k) / steps;
          const gx = Math.floor(wx) - x0;
          const gy = Math.floor(wy) - y0;
          if (gx >= 0 && gx < gw && gy >= 0 && gy < gh && !grid[gy * gw + gx]) {
            grid[gy * gw + gx] = 1;
            area++;
          }
        }
      }
      return { x0, y0, gw, gh, grid, area, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
    };

    const gRef = buildGrid(refFloor);
    const gTgt = buildGrid(floor);
    if (!gRef || !gTgt || gRef.area === 0 || gTgt.area === 0) {
      return { applied: { rotationDeg: 0, dxFt: 0, dyFt: 0, containment: 0, iou: 0, score: 0 }, state };
    }

    let best = { score: -1, rot: 0, dx: 0, dy: 0, contain: 0, iou: 0 };
    const fmTgt = state.floorMaps && state.floorMaps[String(floor)];
    const pivot = fmTgt
      ? { cx: ((Number(fmTgt.minXFt) || 0) + (Number(fmTgt.maxXFt) || 50)) / 2, cy: ((Number(fmTgt.minYFt) || 0) + (Number(fmTgt.maxYFt) || 40)) / 2 }
      : { cx: gTgt.cx, cy: gTgt.cy };

    for (const rot of [0, 90, 180, 270]) {
      const rad = (rot * Math.PI) / 180;
      const cosA = Math.round(Math.cos(rad));
      const sinA = Math.round(Math.sin(rad));
      const pts = [];
      let tMinX = Infinity; let tMinY = Infinity; let tMaxX = -Infinity; let tMaxY = -Infinity;
      for (let gy = 0; gy < gTgt.gh; gy++) {
        for (let gx = 0; gx < gTgt.gw; gx++) {
          if (!gTgt.grid[gy * gTgt.gw + gx]) continue;
          const wx = gTgt.x0 + gx + 0.5 - pivot.cx;
          const wy = gTgt.y0 + gy + 0.5 - pivot.cy;
          const rx = Math.round(pivot.cx + wx * cosA - wy * sinA);
          const ry = Math.round(pivot.cy + wx * sinA + wy * cosA);
          pts.push([rx, ry]);
          tMinX = Math.min(tMinX, rx); tMinY = Math.min(tMinY, ry);
          tMaxX = Math.max(tMaxX, rx); tMaxY = Math.max(tMaxY, ry);
        }
      }
      const dxLo = Math.floor(gRef.x0 - tMaxX + 4);
      const dxHi = Math.ceil(gRef.x0 + gRef.gw - tMinX - 4);
      const dyLo = Math.floor(gRef.y0 - tMaxY + 4);
      const dyHi = Math.ceil(gRef.y0 + gRef.gh - tMinY - 4);
      for (let dy = dyLo; dy <= dyHi; dy++) {
        for (let dx = dxLo; dx <= dxHi; dx++) {
          let inter = 0;
          for (let i = 0; i < pts.length; i++) {
            const rx = pts[i][0] + dx - gRef.x0;
            const ry = pts[i][1] + dy - gRef.y0;
            if (rx >= 0 && rx < gRef.gw && ry >= 0 && ry < gRef.gh && gRef.grid[ry * gRef.gw + rx]) {
              inter++;
            }
          }
          const contain = inter / Math.max(1, pts.length);
          const iou = inter / Math.max(1, gRef.area + pts.length - inter);
          const score = 0.55 * contain + 0.45 * iou;
          if (score > best.score) {
            best = { score, rot, dx, dy, contain, iou };
          }
        }
      }
    }

    const nextState = alignFloor(floor, {
      rotationDeg: best.rot,
      dxFt: best.dx,
      dyFt: best.dy,
      scope,
    });
    return {
      applied: {
        rotationDeg: best.rot,
        dxFt: best.dx,
        dyFt: best.dy,
        containment: Number(best.contain.toFixed(3)),
        iou: Number(best.iou.toFixed(3)),
        score: Number(best.score.toFixed(3)),
      },
      state: nextState,
    };
  }

  function updateSpace(spaceId, patch = {}) {
    const sp = state.spaces.find((s) => s && (s.id === spaceId || slugify(s.label) === slugify(spaceId)));
    if (!sp) throw Object.assign(new Error(`BIM space '${spaceId}' not found`), { statusCode: 404 });
    if (patch.label !== undefined) sp.label = String(patch.label).slice(0, 64);
    if (patch.roomId !== undefined) sp.roomId = String(patch.roomId).trim();
    if (Array.isArray(patch.roomIds)) sp.roomIds = patch.roomIds.map((r) => String(r).trim()).filter(Boolean);
    return save();
  }

  function upsertFurniture(items = [], optsFurn = {}) {
    if (optsFurn.replaceSource) {
      state.furniture = (state.furniture || []).filter((f) => f && f.source !== optsFurn.replaceSource);
    }
    const existingIds = new Set((state.furniture || []).map((f) => f.id));
    for (const rawF of items || []) {
      if (!rawF) continue;
      const item = {
        id: rawF.id || `furn-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
        level: Math.max(-1, parseInt(rawF.level || "1", 10) || 1),
        kind: String(rawF.kind || "fixture"),
        label: String(rawF.label || rawF.kind || "Fixture"),
        xFt: Number(Number(rawF.xFt || 0).toFixed(2)),
        yFt: Number(Number(rawF.yFt || 0).toFixed(2)),
        zFt: Number(Number(rawF.zFt || 0).toFixed(2)),
        widthFt: Number(Math.max(0.5, Number(rawF.widthFt) || 2.5).toFixed(2)),
        depthFt: Number(Math.max(0.5, Number(rawF.depthFt) || 2.0).toFixed(2)),
        heightFt: Number(Math.max(0.1, Number(rawF.heightFt) || 2.5).toFixed(2)),
        angleDeg: Number((((Number(rawF.angleDeg || 0) % 360) + 360) % 360).toFixed(1)),
        source: String(rawF.source || optsFurn.replaceSource || "manual"),
      };
      if (existingIds.has(item.id)) {
        const idx = state.furniture.findIndex((f) => f.id === item.id);
        if (idx >= 0) state.furniture[idx] = item;
      } else {
        state.furniture.push(item);
        existingIds.add(item.id);
      }
    }
    return save();
  }

  function syncOverviewDevices(overview = null) {
    if (!overview || !overview.house || !Array.isArray(overview.house.floors)) {
      return { placed: 0, updated: 0, state };
    }
    const upf = state.unitsPerFoot || DEFAULT_UNITS_PER_FOOT;
    const roomDevicesByRoomId = new Map();
    for (const fl of overview.house.floors) {
      for (const r of fl.rooms || []) {
        if (!r || !r.id) continue;
        const list = [];
        for (const d of r.devices || []) {
          if (!d || d.type === "Coordinator") continue;
          list.push({
            name: d.name,
            source: d.source || "z2m",
            ieee: d.ieee || null,
            category: d.category || "device",
            roomId: r.id,
            levelHint: Number(fl.level) || 1,
            liveState: {
              on: d.state && d.state.state === "ON" ? true : d.state && d.state.state === "OFF" ? false : null,
              powerW: d.state && typeof d.state.power === "number" ? Number(d.state.power.toFixed(1)) : null,
              tempC: d.state && typeof d.state.temperature === "number" ? Number(d.state.temperature.toFixed(1)) : null,
              battery: d.state && typeof d.state.battery === "number" ? d.state.battery : null,
              availability: d.availability || "unknown",
            },
          });
        }
        for (const lk of r.locks || []) {
          if (!lk || !lk.name || list.some((x) => x.name === lk.name)) continue;
          list.push({
            name: lk.name,
            source: lk.source || "z2m",
            ieee: null,
            category: "lock",
            roomId: r.id,
            levelHint: Number(fl.level) || 1,
            liveState: { locked: Boolean(lk.locked), battery: lk.battery ?? null },
          });
        }
        for (const cam of r.cameras || []) {
          if (!cam || !cam.name || list.some((x) => x.name === cam.name)) continue;
          list.push({
            name: cam.name,
            source: cam.source || "frigate",
            ieee: null,
            category: "camera",
            roomId: r.id,
            levelHint: Number(fl.level) || 1,
            liveState: { state: cam.state || "streaming", fps: cam.fps ?? null },
          });
        }
        for (const cl of r.climate || []) {
          const nm = cl.friendlyName || cl.entityId;
          if (!nm || list.some((x) => x.name === nm)) continue;
          list.push({
            name: nm,
            source: "ha",
            ieee: null,
            category: "thermostat",
            roomId: r.id,
            levelHint: Number(fl.level) || 1,
            liveState: { tempC: r.tempC ?? null, state: cl.state || null },
          });
        }
        roomDevicesByRoomId.set(r.id, list);
      }
    }

    // Update liveState on pinned/verified devices and clear stale room_inferred markers
    const liveByLower = new Map();
    for (const list of roomDevicesByRoomId.values()) {
      for (const item of list) liveByLower.set(item.name.toLowerCase(), item);
    }
    const keptDevices = [];
    const existingPinnedNames = new Set();
    let updated = 0;
    for (const d of state.devices || []) {
      if (!d) continue;
      if (d.basis === "room_inferred") continue;
      const live = liveByLower.get(String(d.name || "").toLowerCase());
      if (live) {
        d.liveState = live.liveState;
        if (!d.ieee && live.ieee) d.ieee = live.ieee;
        updated++;
      }
      keptDevices.push(d);
      existingPinnedNames.add(String(d.name || "").toLowerCase());
    }
    state.devices = keptDevices;

    const categoryZ = (cat, name) => {
      const c = String(cat || "").toLowerCase();
      const n = String(name || "").toLowerCase();
      if (c === "light" || /overhead|fan light|ceiling|hanging/.test(n)) return 7.8;
      if (c === "camera") return 7.2;
      if (c === "lock") return 3.6;
      if (c === "thermostat" || c === "sensor") return 4.5;
      if (c === "switch") return 1.6;
      return 3.2;
    };

    const aliasToRoomIds = (sp) => {
      if (Array.isArray(sp.roomIds) && sp.roomIds.length) return sp.roomIds;
      const out = [];
      if (sp.roomId) out.push(sp.roomId);
      const low = String(sp.label || "").trim().toLowerCase();
      if (low.includes("master bedroom") || low === "bedroom") out.push("bedroom");
      if (low.includes("bedroom 2") || low.includes("guest") || low === "den") out.push("bedroom_2");
      if (low.includes("upstairs bath") || low.includes("master bath")) out.push("upstairs_bathroom");
      if (low.includes("kitchen")) out.push("kitchen");
      if (low.includes("dining")) out.push("dining_room");
      if (low.includes("sitting") || low.includes("living")) out.push("sitting_room");
      if (low.includes("office")) out.push("office");
      if (low.includes("media")) out.push("media_room");
      if (low.includes("foyer")) out.push("foyer");
      if (low.includes("downstairs bath") || low === "bath") out.push("downstairs_bathroom");
      if (low.includes("stair")) out.push("stairs");
      return [...new Set(out)];
    };

    // Prefer vacuum spaces when available on a floor so devices sit inside true LiDAR geometry
    const spacesByFloor = new Map();
    for (const sp of state.spaces || []) {
      const fl = Number(sp.level) || 1;
      if (!spacesByFloor.has(fl)) spacesByFloor.set(fl, []);
      spacesByFloor.get(fl).push(sp);
    }

    let placed = 0;
    const placedRoomIds = new Set();
    for (const sp of state.spaces || []) {
      const lvl = Number(sp.level) || 1;
      const floorHasVac = (spacesByFloor.get(lvl) || []).some((x) => String(x.source || "").startsWith("vacuum_"));
      if (floorHasVac && String(sp.source || "") === "waymark") continue;

      const rIds = aliasToRoomIds(sp);
      const toPlace = [];
      for (const rid of rIds) {
        if (placedRoomIds.has(`${lvl}:${rid}`)) continue;
        const list = roomDevicesByRoomId.get(rid) || [];
        if (list.length) {
          placedRoomIds.add(`${lvl}:${rid}`);
          for (const item of list) {
            if (!existingPinnedNames.has(item.name.toLowerCase())) {
              toPlace.push(item);
              existingPinnedNames.add(item.name.toLowerCase());
            }
          }
        }
      }
      if (!toPlace.length) continue;

      const center = findInteriorPoint(sp);
      const poly = Array.isArray(sp.polygon) && sp.polygon.length >= 3 ? sp.polygon : null;
      const n = toPlace.length;
      const cols = Math.max(1, Math.ceil(Math.sqrt(n)));
      const stepX = Math.min(3.2, Math.max(1.4, (sp.widthFt * 0.55) / Math.max(1, cols)));
      const stepY = Math.min(3.2, Math.max(1.4, (sp.heightFt * 0.55) / Math.max(1, Math.ceil(n / cols))));

      toPlace.forEach((item, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const rows = Math.ceil(n / cols);
        let px = Number((center.x + (col - (cols - 1) / 2) * stepX).toFixed(2));
        let py = Number((center.y + (row - (rows - 1) / 2) * stepY).toFixed(2));
        if (poly && !pointInPolygon(px, py, poly)) {
          const angle = (idx * 2.39996); // golden angle spiral fallback inside polygon
          for (let rad = 0.8; rad <= Math.max(sp.widthFt, sp.heightFt) * 0.45; rad += 0.8) {
            const tx = Number((center.x + Math.cos(angle) * rad).toFixed(2));
            const ty = Number((center.y + Math.sin(angle) * rad).toFixed(2));
            if (pointInPolygon(tx, ty, poly)) { px = tx; py = ty; break; }
          }
          if (poly && !pointInPolygon(px, py, poly)) { px = center.x; py = center.y; }
        } else if (!poly) {
          px = clamp(px, sp.xFt + 0.8, sp.xFt + sp.widthFt - 0.8);
          py = clamp(py, sp.yFt + 0.8, sp.yFt + sp.heightFt - 0.8);
        }
        state.devices.push({
          id: `bim-room-${slugify(item.name)}`,
          name: item.name,
          waymarkLabel: item.name,
          waymarkItemId: null,
          source: item.source,
          ieee: item.ieee,
          shortHex: null,
          category: item.category,
          roomId: item.roomId,
          level: lvl,
          xFt: px,
          yFt: py,
          zFt: categoryZ(item.category, item.name),
          confidence: 0.72,
          basis: "room_inferred",
          liveState: item.liveState,
          rfStats: null,
        });
        placed++;
      });
    }
    void upf;
    return { placed, updated, state: save() };
  }

  function fuseWaymarkRoom(payload = {}) {
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (!items.length) {
      throw Object.assign(new Error("fuseWaymarkRoom requires a non-empty items array"), { statusCode: 400 });
    }
    const level = Math.max(-1, parseInt(payload.level || "2", 10) || 2);
    const upf = Number(payload.unitsPerFoot || state.unitsPerFoot || DEFAULT_UNITS_PER_FOOT) || DEFAULT_UNITS_PER_FOOT;
    const sheetId = String(payload.spreadsheetId || payload.sheetId || "waymark-room-fusion");
    const sheetTitle = String(payload.sheetTitle || "Waymark Room Layout");
    const rotDeg = Number(payload.rotationDeg || 0) || 0;

    // Find target BIM space
    const targetSpace = state.spaces.find((s) =>
      Number(s.level) === level &&
      ((payload.spaceId && s.id === payload.spaceId) ||
        (payload.targetLabel && String(s.label || "").toLowerCase() === String(payload.targetLabel).toLowerCase()))
    );
    if (!targetSpace) {
      throw Object.assign(new Error(`Target BIM space not found on Floor ${level}`), { statusCode: 404 });
    }

    if (payload.newLabel) targetSpace.label = String(payload.newLabel).slice(0, 64);
    if (payload.roomId) targetSpace.roomId = String(payload.roomId);
    if (Array.isArray(payload.roomIds)) targetSpace.roomIds = payload.roomIds.slice();

    // Compute source room bounding box in feet from walls or room item
    let sMinX = Infinity; let sMinY = Infinity; let sMaxX = -Infinity; let sMaxY = -Infinity;
    for (const it of items) {
      if (!it) continue;
      const k = String(it.kind || "").toLowerCase();
      if (k === "wall" || k === "room") {
        const x1 = Number(it.x || 0) / upf;
        const y1 = Number(it.y || 0) / upf;
        const x2 = it.x2 !== undefined ? Number(it.x2) / upf : x1 + (Number(it.width || 0) / upf);
        const y2 = it.y2 !== undefined ? Number(it.y2) / upf : y1 + (Number(it.height || 0) / upf);
        sMinX = Math.min(sMinX, x1, x2);
        sMinY = Math.min(sMinY, y1, y2);
        sMaxX = Math.max(sMaxX, x1, x2);
        sMaxY = Math.max(sMaxY, y1, y2);
      }
    }
    if (!Number.isFinite(sMinX)) {
      throw Object.assign(new Error("Waymark room payload lacks wall or room bounds"), { statusCode: 400 });
    }
    const sCx = (sMinX + sMaxX) / 2;
    const sCy = (sMinY + sMaxY) / 2;
    const sW = Math.max(2, sMaxX - sMinX);
    const sH = Math.max(2, sMaxY - sMinY);
    const swapDims = (Math.abs(Math.round(rotDeg)) % 180) >= 45 && (Math.abs(Math.round(rotDeg)) % 180) <= 135;
    const rotW = swapDims ? sH : sW;
    const rotH = swapDims ? sW : sH;

    const tCx = targetSpace.xFt + targetSpace.widthFt / 2;
    const tCy = targetSpace.yFt + targetSpace.heightFt / 2;
    const scaleX = targetSpace.widthFt / rotW;
    const scaleY = targetSpace.heightFt / rotH;
    const rad = (rotDeg * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);

    const mapPoint = (xRaw, yRaw) => {
      const dx = xRaw / upf - sCx;
      const dy = yRaw / upf - sCy;
      const rx = dx * cosA - dy * sinA;
      const ry = dx * sinA + dy * cosA;
      return {
        xFt: Number((tCx + rx * scaleX).toFixed(2)),
        yFt: Number((tCy + ry * scaleY).toFixed(2)),
      };
    };

    const sourceTag = `waymark_room:${sheetId}`;
    state.openings = (state.openings || []).filter((o) => o && o.source !== sourceTag);
    state.furniture = (state.furniture || []).filter((f) => f && f.source !== sourceTag);

    let addedOpenings = 0;
    let addedFurniture = 0;
    for (const it of items) {
      if (!it) continue;
      const k = String(it.kind || "").toLowerCase();
      const t = String(it.type || "").toLowerCase();
      if (k === "wall" || k === "room") continue;
      const pt = mapPoint(Number(it.x || 0), Number(it.y || 0));
      const itemAng = Number(it.angle || 0) + rotDeg;
      const normAng = Number((((itemAng % 360) + 360) % 360).toFixed(1));
      const wFt = Number(((Number(it.width || 24) / upf) * ((scaleX + scaleY) / 2)).toFixed(2));
      const dFt = Number(((Number(it.height || 24) / upf) * ((scaleX + scaleY) / 2)).toFixed(2));

      if (t === "window" || t === "door" || k === "window" || k === "door") {
        const isWin = t === "window" || k === "window";
        // Avoid duplicating an already-present vacuum door within 3.2ft on the same level
        if (!isWin) {
          const dupDoor = (state.openings || []).some(
            (o) => Number(o.level) === level && o.kind === "door" && Math.hypot(o.xFt - pt.xFt, o.yFt - pt.yFt) < 3.2
          );
          if (dupDoor) continue;
        }
        state.openings.push({
          id: `wmop-${slugify(sheetId).slice(0, 8)}-${addedOpenings}`,
          level,
          kind: isWin ? "window" : "door",
          label: it.label || (isWin ? `${targetSpace.label} Window` : `${targetSpace.label} Door`),
          xFt: pt.xFt,
          yFt: pt.yFt,
          angleDeg: normAng,
          widthFt: clamp(wFt, 1.8, 6.0),
          heightFt: isWin ? 4.0 : 6.8,
          sillFt: isWin ? 3.0 : 0.0,
          source: sourceTag,
        });
        addedOpenings++;
      } else {
        const fKind = k === "circle" || t === "circle" ? "rug" : slugify(t || it.label || "fixture") || "fixture";
        const rPx = Number(it.radius || 0);
        const fw = fKind === "rug" && rPx > 0 ? Number(((rPx * 2) / upf * ((scaleX + scaleY) / 2)).toFixed(2)) : clamp(wFt, 0.8, 9.0);
        const fd = fKind === "rug" && rPx > 0 ? fw : clamp(dFt, 0.8, 9.0);
        const fh = fKind === "rug" ? 0.12 : fKind === "crib" ? 3.2 : fKind === "dresser" ? 3.0 : fKind === "armchair" ? 2.8 : 2.1;
        let fx = pt.xFt;
        let fy = pt.yFt;
        if (fKind !== "rug" && Array.isArray(targetSpace.polygon) && targetSpace.polygon.length >= 3) {
          const cent = polygonAreaAndCentroid(targetSpace.polygon);
          const anchorX = Number.isFinite(cent.cx) && pointInPolygon(cent.cx, cent.cy, targetSpace.polygon) ? cent.cx : tCx;
          const anchorY = Number.isFinite(cent.cy) && pointInPolygon(cent.cx, cent.cy, targetSpace.polygon) ? cent.cy : tCy;
          const fRad = (normAng * Math.PI) / 180;
          const fc = Math.cos(fRad);
          const fs = Math.sin(fRad);
          const hw = fw / 2;
          const hd = fd / 2;
          const allInside = (cxP, cyP) => [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]].every(([lx, ly]) =>
            pointInPolygon(cxP + lx * fc - ly * fs, cyP + lx * fs + ly * fc, targetSpace.polygon)
          );
          for (let step = 0; step < 16 && !allInside(fx, fy); step++) {
            fx = Number((fx + (anchorX - fx) * 0.06).toFixed(2));
            fy = Number((fy + (anchorY - fy) * 0.06).toFixed(2));
          }
        }
        state.furniture.push({
          id: `wmfurn-${slugify(sheetId).slice(0, 8)}-${addedFurniture}`,
          level,
          kind: fKind,
          label: it.label || it.type || fKind,
          xFt: fx,
          yFt: fy,
          zFt: 0,
          widthFt: fw,
          depthFt: fd,
          heightFt: fh,
          angleDeg: normAng,
          source: sourceTag,
        });
        addedFurniture++;
      }
    }

    const existingSheet = state.sheets.find((s) => s.sheetId === sheetId);
    const meta = { sheetId, sheetTitle, importedAt: new Date().toISOString(), itemCount: items.length };
    if (existingSheet) Object.assign(existingSheet, meta);
    else state.sheets.push(meta);

    return { addedOpenings, addedFurniture, targetSpace, state: save() };
  }

  function getFloorMapFile(floorInput) {
    const clean = String(parseInt(floorInput || "1", 10) || 1);
    const entry = state.floorMaps && state.floorMaps[clean];
    if (entry && entry.filePath && fs.existsSync(entry.filePath)) return entry.filePath;
    const fallback = path.join(mapsDir, `floor-${clean}.png`);
    return fs.existsSync(fallback) ? fallback : null;
  }

  function solveZigbeeMesh({ networkMap = null, overview = null, mqttSnapshot = null } = {}) {
    const previousMesh = {
      nodes: state.devices || [],
      trails: (state.zigbeeMesh && state.zigbeeMesh.trails) || {},
    };
    const solved = zigbeeMeshBim.solveZigbeeMesh3D({
      bimState: state,
      networkMap,
      overview,
      mqttSnapshot,
      previousMesh,
      countWallCrossings,
      findInteriorPoint,
      pointInPolygon,
      expectedLevelForDeviceName,
    });

    const solvedByLower = new Map(solved.nodes.map((n) => [String(n.name || "").toLowerCase(), n]));
    const PRESERVED_BASES = new Set(["waymark_pinned", "rf_verified", "user_pinned", "rf_trilateration"]);
    const nextDevices = [];
    const seenLower = new Set();

    for (const d of state.devices || []) {
      if (!d || !d.name) continue;
      const low = String(d.name).toLowerCase();
      const sNode = solvedByLower.get(low);
      const isPreserved =
        PRESERVED_BASES.has(d.basis) ||
        String(d.basis || "").startsWith("vacuum_") ||
        (d.source && d.source !== "z2m" && d.category !== "coordinator");

      if (isPreserved) {
        if (sNode) {
          d.ieee = d.ieee || sNode.ieee;
          d.shortHex = d.shortHex || sNode.shortHex;
          d.zigbeeType = sNode.type;
          d.mobilityClass = sNode.mobilityClass;
          d.liveLqi = sNode.liveLqi;
          d.avgNeighborLqi = sNode.avgNeighborLqi;
          d.neighborCount = sNode.neighborCount;
          d.topNeighbors = sNode.topNeighbors;
          d.inferredRoomId = d.roomId || sNode.inferredRoomId;
          d.locationReason = sNode.locationReason || d.locationReason || null;
          if (sNode.liveState) d.liveState = sNode.liveState;
          if (d.uncertaintyFt === undefined) d.uncertaintyFt = 0.5;
        }
        nextDevices.push(d);
        seenLower.add(low);
      } else if (!sNode && d.source !== "landmark") {
        // Keep non-mesh z2m device only if not replaced by solved node or landmark
        nextDevices.push(d);
        seenLower.add(low);
      }
    }

    for (const sn of solved.nodes) {
      const low = String(sn.name || "").toLowerCase();
      if (seenLower.has(low)) continue;
      seenLower.add(low);
      nextDevices.push({
        id: sn.id,
        name: sn.name,
        waymarkLabel: sn.name,
        waymarkItemId: null,
        source: "z2m",
        ieee: sn.ieee,
        shortHex: sn.shortHex,
        zigbeeType: sn.type,
        category: sn.category,
        roomId: sn.roomId,
        inferredRoomId: sn.inferredRoomId,
        inferredSpaceLabel: sn.inferredSpaceLabel,
        inferredRoomConfidence: sn.inferredRoomConfidence || null,
        locationReason: sn.locationReason || null,
        placementStatus: sn.placementStatus || null,
        level: sn.level,
        xFt: sn.xFt,
        yFt: sn.yFt,
        zFt: sn.zFt,
        confidence: sn.confidence,
        uncertaintyFt: sn.uncertaintyFt,
        basis: sn.basis,
        mobilityClass: sn.mobilityClass,
        liveLqi: sn.liveLqi,
        avgNeighborLqi: sn.avgNeighborLqi,
        neighborCount: sn.neighborCount,
        topNeighbors: sn.topNeighbors,
        liveState: sn.liveState,
        solvedAt: sn.solvedAt,
        rfStats: null,
      });
    }

    // Inject canonical house landmarks (cluster nodes, servers, printers, TVs, displays) into matching rooms
    for (const lm of HOUSE_LANDMARKS || []) {
      const low = String(lm.name || "").toLowerCase();
      if (!low || seenLower.has(low)) continue;
      const sp = (state.spaces || []).find((s) => Number(s.level) === Number(lm.level) && s.roomId === lm.roomId)
        || (state.spaces || []).find((s) => s.roomId === lm.roomId);
      if (!sp) continue;
      const cent = findInteriorPoint(sp);
      const px = Number(clamp(cent.x + (Number(lm.offsetX) || 0), sp.xFt + 0.8, sp.xFt + sp.widthFt - 0.8).toFixed(2));
      const py = Number(clamp(cent.y + (Number(lm.offsetY) || 0), sp.yFt + 0.8, sp.yFt + sp.heightFt - 0.8).toFixed(2));
      seenLower.add(low);
      nextDevices.push({
        id: lm.id,
        name: lm.name,
        waymarkLabel: lm.name,
        waymarkItemId: null,
        source: "landmark",
        ieee: null,
        shortHex: null,
        zigbeeType: null,
        category: "landmark",
        subtype: lm.subtype || "hub",
        roomId: lm.roomId,
        inferredRoomId: lm.roomId,
        inferredSpaceLabel: sp.label,
        locationReason: lm.detail || `Canonical house landmark in ${sp.label}`,
        level: Number(sp.level) || Number(lm.level) || 1,
        xFt: px,
        yFt: py,
        zFt: Number(lm.zFt) || 3.0,
        confidence: 0.96,
        uncertaintyFt: 1.0,
        basis: "kg_grounded",
        mobilityClass: "fixed",
        rfStats: null,
      });
    }

    state.devices = nextDevices;

    const prevMovements = (state.zigbeeMesh && Array.isArray(state.zigbeeMesh.movements)) ? state.zigbeeMesh.movements : [];
    const mergedMovements = [...solved.movements, ...prevMovements].slice(0, 60);
    state.zigbeeMesh = {
      solvedAt: solved.solvedAt,
      networkMapCapturedAt: solved.networkMapCapturedAt,
      nodeCount: solved.stats.nodeCount,
      linkCount: solved.stats.linkCount,
      backboneLinkCount: solved.stats.backboneLinkCount || 0,
      zeroLqiFiltered: solved.stats.zeroLqiFiltered || 0,
      anchorCount: solved.stats.anchorCount,
      solvedCount: solved.stats.solvedCount,
      roomPriorCount: solved.stats.roomPriorCount,
      unlinkedCount: solved.stats.unlinkedCount || 0,
      movedCount: solved.movements.length,
      links: solved.links,
      movements: mergedMovements,
      trails: solved.trails,
    };

    const existingResolvedIds = new Set(
      (state.diffs || []).filter((d) => d && d.status !== "pending").map((d) => d.id)
    );
    const nonMeshDiffs = (state.diffs || []).filter((d) => d && d.kind !== "mesh_device_move");
    const newMeshDiffs = (solved.diffs || []).filter((d) => !existingResolvedIds.has(d.id));
    state.diffs = [...newMeshDiffs, ...nonMeshDiffs];

    const savedState = save();
    return { mesh: savedState.zigbeeMesh, movements: solved.movements, state: savedState };
  }

  function pinDeviceAnchor(payload = {}) {
    const idQuery = payload.id ? String(payload.id).trim() : null;
    const nameQuery = payload.name ? String(payload.name).trim().toLowerCase() : null;
    if (!idQuery && !nameQuery) {
      throw Object.assign(new Error("Device id or name is required"), { statusCode: 400 });
    }
    let dev = (state.devices || []).find((d) =>
      d && ((idQuery && d.id === idQuery) || (nameQuery && String(d.name || "").toLowerCase() === nameQuery))
    );

    if (payload.unpin === true) {
      if (!dev) throw Object.assign(new Error(`BIM device '${payload.name || payload.id}' not found`), { statusCode: 404 });
      dev.basis = "mesh_room_prior";
      dev.confidence = 0.6;
      dev.uncertaintyFt = 6.0;
      const saved = save();
      return { device: dev, state: saved };
    }

    const lvl = numOrNull(payload.level) !== null ? clamp(Math.round(Number(payload.level)), -1, 5) : (dev ? dev.level : 1);
    const xFt = numOrNull(payload.xFt);
    const yFt = numOrNull(payload.yFt);
    const zFt = numOrNull(payload.zFt);

    if (!dev) {
      if (xFt === null || yFt === null) {
        throw Object.assign(new Error("New device pin requires xFt and yFt coordinates"), { statusCode: 400 });
      }
      const cleanName = String(payload.name || payload.id);
      dev = {
        id: payload.id || `bim-pin-${slugify(cleanName)}`,
        name: cleanName,
        waymarkLabel: cleanName,
        waymarkItemId: null,
        source: payload.source || "z2m",
        ieee: payload.ieee || null,
        shortHex: payload.shortHex || null,
        category: payload.category || "device",
        roomId: payload.roomId || resolveRoomIdForName(cleanName) || null,
        level: lvl,
        xFt: Number(xFt.toFixed(2)),
        yFt: Number(yFt.toFixed(2)),
        zFt: zFt !== null ? Number(clamp(zFt, 0, 30).toFixed(2)) : 3.0,
        confidence: 0.99,
        uncertaintyFt: 0.5,
        basis: "user_pinned",
        rfStats: null,
      };
      state.devices.push(dev);
    } else {
      dev.level = lvl;
      if (xFt !== null) dev.xFt = Number(xFt.toFixed(2));
      if (yFt !== null) dev.yFt = Number(yFt.toFixed(2));
      if (zFt !== null) dev.zFt = Number(clamp(zFt, 0, 30).toFixed(2));
      if (payload.roomId !== undefined) dev.roomId = payload.roomId ? String(payload.roomId) : dev.roomId;
      dev.basis = "user_pinned";
      dev.confidence = 0.99;
      dev.uncertaintyFt = 0.5;
    }

    const saved = save();
    return { device: dev, state: saved };
  }

  function recordLiveZigbeeTelemetry(deviceName, payload = {}) {
    if (!deviceName || !payload || typeof payload !== "object") {
      return { event: null, pulse: null, liveMotion: liveMeshTracker.getLiveMotion(state) };
    }
    const low = String(deviceName).toLowerCase();
    const dev = (state.devices || []).find((d) => d && String(d.name || "").toLowerCase() === low);
    if (dev) {
      if (typeof payload.linkquality === "number") dev.liveLqi = Math.round(payload.linkquality);
      dev.liveState = {
        ...(dev.liveState || {}),
        ...(payload.state !== undefined ? { on: payload.state === "ON" ? true : payload.state === "OFF" ? false : null } : {}),
        ...(typeof payload.power === "number" ? { powerW: Number(payload.power.toFixed(1)) } : {}),
        ...(typeof payload.temperature === "number" ? { tempC: Number(payload.temperature.toFixed(1)) } : {}),
        ...(typeof payload.battery === "number" ? { battery: payload.battery } : {}),
        ...(typeof payload.linkquality === "number" ? { linkquality: Math.round(payload.linkquality) } : {}),
      };
    }

    const res = liveMeshTracker.recordTelemetry(deviceName, payload, { bimState: state });
    if (res.event) {
      if (!state.zigbeeMesh) {
        state.zigbeeMesh = { solvedAt: null, networkMapCapturedAt: null, nodeCount: 0, linkCount: 0, anchorCount: 0, solvedCount: 0, roomPriorCount: 0, movedCount: 0, links: [], movements: [], trails: {} };
      }
      state.zigbeeMesh.movements = [res.event, ...(state.zigbeeMesh.movements || [])].slice(0, 60);
      state.zigbeeMesh.movedCount = state.zigbeeMesh.movements.length;
      const nowMs = Date.now();
      if (nowMs - lastTelemetrySaveMs >= 30000) {
        lastTelemetrySaveMs = nowMs;
        save();
      }
    }
    return res;
  }

  function resetLayoutFromSeed({ overview = null, networkMap = null, mqttSnapshot = null } = {}) {
    const seedFp = floorplanStore.loadSeedFloorplan();
    const rebuilt = buildBimFromWaymark(seedFp, { sheetId: seedFp.spreadsheetId, sheetTitle: seedFp.sheetTitle });
    const preservedDevices = (state.devices || []).filter(
      (d) => d && (["user_pinned", "rf_verified", "waymark_pinned"].includes(d.basis) || String(d.basis || "").startsWith("vacuum_"))
    );
    state.levels = rebuilt.levels;
    state.spaces = rebuilt.spaces;
    state.walls = rebuilt.walls;
    state.openings = rebuilt.openings;
    state.furniture = rebuilt.furniture || [];
    state.sheets = rebuilt.sheets;
    state.coordFrameSheetId = rebuilt.coordFrameSheetId;
    const seen = new Set();
    const mergedDevs = [];
    for (const d of [...preservedDevices, ...(rebuilt.devices || [])]) {
      const k = String(d.name || "").toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      mergedDevs.push(d);
    }
    state.devices = mergedDevs;
    if (networkMap || overview) {
      return solveZigbeeMesh({ overview, networkMap, mqttSnapshot });
    }
    const savedState = save();
    return { mesh: savedState.zigbeeMesh, movements: [], state: savedState };
  }

  return {
    getState: () => state,
    getFullView,
    ingestWalkPacket,
    addKeyframe,
    getKeyframeFile,
    importWaymarkState,
    importVacuumMap,
    alignFloor,
    autoAlignFloor,
    updateSpace,
    upsertFurniture,
    syncOverviewDevices,
    fuseWaymarkRoom,
    resetLayoutFromSeed,
    getFloorMapFile,
    solveZigbeeMesh,
    pinDeviceAnchor,
    recordLiveZigbeeTelemetry,
    getLiveMeshSnapshot: () => liveMeshTracker.getSnapshot(state),
    recompute,
    acceptDiff,
    dismissDiff,
    applySyncedState,
    exportIfc4: () => exportIfc4(state),
    exportWaymarkPayload: () => exportBimToWaymarkPayload(state),
  };
}

function getClusterToken(clusterDir = CLUSTER_DIR) {
  if (process.env.CLUSTER_TOKEN) return String(process.env.CLUSTER_TOKEN).trim();
  try {
    const p = path.join(clusterDir, "token");
    if (fs.existsSync(p)) return fs.readFileSync(p, "utf8").trim();
  } catch {}
  return "";
}

function readPeersList(clusterDir = CLUSTER_DIR) {
  const raw = readJsonSafe(path.join(clusterDir, "peers.json"), []);
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.nodes)) return raw.nodes;
  return [];
}

async function replicateBimToPeers(bimState, cfg, opts = {}) {
  const clusterToken = (opts.clusterToken !== undefined ? opts.clusterToken : getClusterToken()).trim();
  const selfNodeId = (opts.nodeId || process.env.NODE_ID || "").trim();
  const peers = readPeersList(opts.clusterDir || CLUSTER_DIR);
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

  const mapsDir = opts.mapsDir || process.env.HOME_HUB_BIM_MAPS_DIR || DEFAULT_MAPS_DIR;
  const floorMapImages = {};
  for (const [fl, fm] of Object.entries((bimState && bimState.floorMaps) || {})) {
    const cand = (fm && fm.filePath && fs.existsSync(fm.filePath))
      ? fm.filePath
      : path.join(mapsDir, `floor-${fl}.png`);
    if (fs.existsSync(cand)) {
      try {
        floorMapImages[fl] = fs.readFileSync(cand).toString("base64");
      } catch {}
    }
  }

  const payload = {
    ...bimState,
    observations: (bimState.observations || []).slice(-300),
    walkPath: (bimState.walkPath || []).slice(-300),
    ...(Object.keys(floorMapImages).length ? { floorMapImages } : {}),
  };
  const results = await Promise.allSettled(
    targets.map(async (peer) => {
      const host = peer.lanIp && peer.lanIp !== "unknown" ? peer.lanIp : peer.tailscaleIp;
      const res = await fetch(`http://${host}:${port}${basePath}/api/bim/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Cluster-Token": clusterToken },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(4000),
      });
      return { nodeId: peer.nodeId || peer.id, ok: res.ok };
    })
  );
  return { replicated: results.filter((r) => r.status === "fulfilled" && r.value.ok).length, totalTargets: targets.length };
}

async function analyzeKeyframesWithAgy(bimState, opts = {}) {
  const keyframes = (bimState && Array.isArray(bimState.keyframes) ? bimState.keyframes : []).slice(0, 12);
  if (!keyframes.length) {
    throw Object.assign(new Error("Capture at least one Camera2 keyframe before running AI BIM extraction"), { statusCode: 400 });
  }
  const clusterAgentUrl = (opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const tok = (opts.clusterToken !== undefined ? opts.clusterToken : getClusterToken()).trim();
  const summaryLines = keyframes.map((k) =>
    `- ${k.id} [tag=${k.tag}] F${k.level} (${k.xFt},${k.yFt},${k.zFt})ft hdg=${k.headingDeg}° pitch=${k.pitchDeg}° fov=${k.fovHDeg}x${k.fovVDeg}° focus=${k.focusDistanceFt ?? "?"}ft file=${k.filePath || k.imageUrl}`
  );
  const prompt = [
    "Analyze these Camera2 BIM survey keyframes captured across the house and refine wall segments, ceiling heights, doors, windows, and smart devices in Home Hub BIM.",
    `Existing rooms: ${(bimState.spaces || []).map((s) => `${s.label}@F${s.level}(${s.xFt},${s.yFt},${s.widthFt}x${s.heightFt}ft)`).join(", ")}`,
    "Keyframes:",
    ...summaryLines,
    "Compare visual features, doorway gaps, wall depths, and camera focus distances against the Waymark baseline and output JSON diffs for Home Hub /api/bim/ingest.",
  ].join("\n");

  const { createAgyClient } = loadShared("app-kit");
  const agy = createAgyClient({ clusterAgentUrl, token: tok || "" });
  const data = await agy.startChat({
    prompt,
    model: opts.model || undefined,
    mode: "auto",
    source: "home-hub-bim-vision",
    timeoutMs: 12000,
  });
  return { ok: true, keyframeCount: keyframes.length, runId: data.runId || null, sessionId: data.sessionId || null, status: "queued" };
}

module.exports = {
  buildBimFromWaymark,
  normalizeBimState,
  recomputeFromReality,
  exportIfc4,
  exportBimToWaymarkPayload,
  replicateBimToPeers,
  analyzeKeyframesWithAgy,
  createBimEngine,
};
