"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { resolveRoomIdForName } = require("./house-model");

const HOME = process.env.HOME || os.homedir() || "/tmp";
const CLUSTER_DIR = path.join(HOME, ".cluster");
const DEFAULT_SEED_PATH = path.join(__dirname, "default-floorplan.json");

function getFloorplanFilePath(opts = {}) {
  return opts.floorplanPath || process.env.HOME_HUB_FLOORPLAN_FILE || path.join(CLUSTER_DIR, "home-hub-floorplan.json");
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

function normalizeFloorplanState(raw, fallback = {}) {
  const base = raw && typeof raw === "object" ? raw : {};
  const fb = fallback && typeof fallback === "object" ? fallback : {};
  const items = Array.isArray(base.items) ? base.items.filter((x) => x && typeof x === "object") : (Array.isArray(fb.items) ? fb.items : []);
  const spreadsheetId = String(base.spreadsheetId || fb.spreadsheetId || "example-floorplan").trim();
  const northRaw = base.northAngle !== undefined ? Number(base.northAngle) : Number(fb.northAngle || 0);
  const northAngle = Number.isFinite(northRaw) ? Math.round((((northRaw % 360) + 360) % 360) * 100) / 100 : 0;
  return {
    spreadsheetId,
    sheetTitle: String(base.sheetTitle || fb.sheetTitle || "Example Home Floor Plan").trim(),
    waymarkUrl: String(base.waymarkUrl || fb.waymarkUrl || (spreadsheetId && spreadsheetId !== "example-floorplan" ? `/waymark/#/sheet/${spreadsheetId}` : "")).trim(),
    schema: "waymark.floorplan-state",
    version: Number(base.version || 1) || 1,
    updatedAt: base.updatedAt || new Date().toISOString(),
    northAngle,
    floorElevations: base.floorElevations && typeof base.floorElevations === "object" ? base.floorElevations : (fb.floorElevations || { 1: 0, 2: 10 }),
    defaultWallHeight: Number.isFinite(Number(base.defaultWallHeight)) ? Number(base.defaultWallHeight) : (Number(fb.defaultWallHeight) || 9),
    showRoomSqft: typeof base.showRoomSqft === "boolean" ? base.showRoomSqft : (typeof fb.showRoomSqft === "boolean" ? fb.showRoomSqft : true),
    showCeilings: typeof base.showCeilings === "boolean" ? base.showCeilings : Boolean(fb.showCeilings),
    items,
    customLayers: Array.isArray(base.customLayers) ? base.customLayers : (Array.isArray(fb.customLayers) ? fb.customLayers : []),
  };
}

function loadSeedFloorplan() {
  const seed = readJsonSafe(DEFAULT_SEED_PATH, null);
  return normalizeFloorplanState(seed || { items: [] });
}

function isLegacyUnlabeledFloorplan(fp, seed) {
  if (!fp || !Array.isArray(fp.items) || !seed || !Array.isArray(seed.items)) return false;
  const fpRooms = fp.items.filter((x) => x && (x.kind === "room" || String(x.type || "").toLowerCase() === "room"));
  const seedHasLabeled = seed.items.some((x) => x && x.roomId && Number(x.floor) === 2);
  if (!fpRooms.length || !seedHasLabeled) return false;
  const allUnlabeled = fpRooms.every((r) => !String(r.label || "").trim() && !r.roomId);
  const hasFloor2Room = fpRooms.some((r) => Number(r.floor) === 2);
  return allUnlabeled && !hasFloor2Room;
}

function loadFloorplan(opts = {}) {
  const fpFile = getFloorplanFilePath(opts);
  const seed = loadSeedFloorplan();
  const saved = readJsonSafe(fpFile, null);
  if (!saved) return seed;
  const norm = normalizeFloorplanState(saved, seed);
  if (isLegacyUnlabeledFloorplan(norm, seed)) {
    const seedIds = new Set(seed.items.map((x) => x.id));
    const userDevices = norm.items.filter((x) => x && !seedIds.has(x.id) && (x.deviceRef || parseDeviceTagFromNotes(x.notes)));
    return normalizeFloorplanState({ ...seed, updatedAt: new Date().toISOString(), items: [...seed.items, ...userDevices] }, seed);
  }
  return norm;
}

function saveFloorplan(nextState, opts = {}) {
  if (!nextState || !Array.isArray(nextState.items)) {
    throw Object.assign(new Error("Floor plan state must include an items array"), { statusCode: 400 });
  }
  const fpFile = getFloorplanFilePath(opts);
  const current = loadFloorplan(opts);
  const normalized = normalizeFloorplanState(
    {
      ...current,
      ...nextState,
      updatedAt: new Date().toISOString(),
    },
    current
  );
  writeJsonAtomic(fpFile, normalized);
  return normalized;
}

function parseDeviceTagFromNotes(notes) {
  const str = String(notes || "");
  if (!str) return null;
  const m = str.match(/(?:^|[|;\n])\s*(z2m|ha|frigate)\s*:\s*([^|;\n]+)/i);
  if (!m) return null;
  const source = m[1].toLowerCase();
  const id = m[2].trim();
  if (!id) return null;
  return { source, id };
}

function embedDeviceTagInNotes(notes, deviceRef, floor = 1) {
  let clean = String(notes || "")
    .replace(/(?:^|[|;\n])\s*(z2m|ha|frigate)\s*:\s*[^|;\n]+/gi, "")
    .replace(/^\s*[|;]+\s*|\s*[|;]+\s*$/g, "")
    .trim();
  if (!/floor\s*[:=-]?\s*\d+/i.test(clean)) {
    clean = clean ? `Floor:${floor} | ${clean}` : `Floor:${floor}`;
  }
  if (deviceRef && deviceRef.source && deviceRef.id) {
    clean = `${clean} | ${String(deviceRef.source).toLowerCase()}:${String(deviceRef.id).trim()}`;
  }
  return clean;
}

function inferKindAndLayer(typeRaw, kindRaw) {
  const k = String(kindRaw || "").trim().toLowerCase();
  const t = String(typeRaw || "").trim().toLowerCase();
  if (k === "room" || t === "room") return { kind: "room", layer: "floor", defaultType: "Room" };
  if (k === "wall" || t === "wall") return { kind: "wall", layer: "structure", defaultType: "Wall" };
  if (
    k === "electrical" ||
    ["light", "lamp", "switch", "outlet", "plug", "dimmer", "thermostat", "electrical", "button", "remote", "sensor"].some((w) =>
      t.includes(w)
    )
  ) {
    return { kind: "electrical", layer: "electrical", defaultType: typeRaw || "Electrical" };
  }
  return { kind: "fixture", layer: "fixture", defaultType: typeRaw || "Fixture" };
}

const BIM_ITEM_PASS_FIELDS = [
  "wallHeight",
  "ceilingHeight",
  "ceilingStyle",
  "ceilingMaterial",
  "openingLength",
  "openingHeight",
  "sillHeight",
  "mountSurface",
  "elevationFt",
  "heightFt",
  "symbolKey",
  "bimCategory",
  "roomId",
  "kgNodeId",
  "circuit",
  "showSqft",
  "points",
  "openEdges",
];

function pickBimFields(src = {}, fallback = {}) {
  const out = {};
  for (const field of BIM_ITEM_PASS_FIELDS) {
    if (src[field] !== undefined) out[field] = src[field];
    else if (fallback && fallback[field] !== undefined) out[field] = fallback[field];
  }
  return out;
}

function upsertDeviceMarker(payload = {}, opts = {}) {
  const current = loadFloorplan(opts);
  const items = current.items.slice();
  const floor = Math.max(1, parseInt(payload.floor || "1", 10) || 1);
  const { kind, layer, defaultType } = inferKindAndLayer(payload.type, payload.kind);
  const deviceRef =
    payload.deviceRef && payload.deviceRef.source && payload.deviceRef.id
      ? { source: String(payload.deviceRef.source).toLowerCase(), id: String(payload.deviceRef.id).trim() }
      : parseDeviceTagFromNotes(payload.notes);

  const notes = embedDeviceTagInNotes(payload.notes, deviceRef, floor);
  const existingIdx = payload.id ? items.findIndex((it) => it && it.id === payload.id) : -1;

  if (existingIdx >= 0) {
    const prev = items[existingIdx];
    const updated = {
      ...prev,
      ...pickBimFields(payload, prev),
      floor,
      kind: payload.kind || prev.kind || kind,
      type: payload.type || prev.type || defaultType,
      layer: payload.layer || prev.layer || layer,
      label: payload.label !== undefined ? String(payload.label) : prev.label,
      symbol: payload.symbol !== undefined ? String(payload.symbol) : prev.symbol,
      x: payload.x !== undefined ? Number(payload.x) : prev.x,
      y: payload.y !== undefined ? Number(payload.y) : prev.y,
      width: payload.width !== undefined ? Number(payload.width) : prev.width,
      height: payload.height !== undefined ? Number(payload.height) : prev.height,
      rotation: payload.rotation !== undefined ? Number(payload.rotation) : prev.rotation,
      notes,
    };
    if (deviceRef) updated.deviceRef = deviceRef;
    else if (payload.clearDeviceRef) delete updated.deviceRef;
    items[existingIdx] = updated;
    const saved = saveFloorplan({ ...current, items }, opts);
    return { floorplan: saved, item: updated, created: false };
  }

  const newItem = {
    id: payload.id || `floorplan-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    floor,
    kind,
    type: payload.type || defaultType,
    label: String(payload.label || (deviceRef && deviceRef.id) || "Device"),
    layer: payload.layer || layer,
    symbol: payload.symbol || "",
    x: Number(payload.x ?? 400) || 400,
    y: Number(payload.y ?? 300) || 300,
    width: Number(payload.width ?? (kind === "room" ? 160 : 22)) || 22,
    height: Number(payload.height ?? (kind === "room" ? 120 : 22)) || 22,
    rotation: Number(payload.rotation ?? 0) || 0,
    notes,
    zIndex: items.length + 1,
    aspectLocked: true,
    ...pickBimFields(payload),
  };
  if (deviceRef) newItem.deviceRef = deviceRef;
  items.push(newItem);
  const saved = saveFloorplan({ ...current, items }, opts);
  return { floorplan: saved, item: newItem, created: true };
}

function updateItem(itemId, patch = {}, opts = {}) {
  const current = loadFloorplan(opts);
  const idx = current.items.findIndex((it) => it && it.id === itemId);
  if (idx < 0) {
    throw Object.assign(new Error(`Floor plan item '${itemId}' not found`), { statusCode: 404 });
  }
  const prev = current.items[idx];
  const nextFloor = patch.floor !== undefined ? Math.max(1, parseInt(patch.floor, 10) || 1) : prev.floor || 1;
  const nextRef =
    patch.clearDeviceRef === true
      ? null
      : patch.deviceRef && patch.deviceRef.source && patch.deviceRef.id
        ? { source: String(patch.deviceRef.source).toLowerCase(), id: String(patch.deviceRef.id).trim() }
        : prev.deviceRef || parseDeviceTagFromNotes(patch.notes !== undefined ? patch.notes : prev.notes);

  const nextNotes =
    patch.notes !== undefined || patch.deviceRef !== undefined || patch.clearDeviceRef
      ? embedDeviceTagInNotes(patch.notes !== undefined ? patch.notes : prev.notes, nextRef, nextFloor)
      : prev.notes;

  const updated = {
    ...prev,
    ...pickBimFields(patch, prev),
    ...(patch.label !== undefined ? { label: String(patch.label) } : {}),
    ...(patch.type !== undefined ? { type: String(patch.type) } : {}),
    ...(patch.kind !== undefined ? { kind: String(patch.kind) } : {}),
    ...(patch.layer !== undefined ? { layer: String(patch.layer) } : {}),
    ...(patch.symbol !== undefined ? { symbol: String(patch.symbol) } : {}),
    ...(patch.x !== undefined ? { x: Number(patch.x) } : {}),
    ...(patch.y !== undefined ? { y: Number(patch.y) } : {}),
    ...(patch.width !== undefined ? { width: Number(patch.width) } : {}),
    ...(patch.height !== undefined ? { height: Number(patch.height) } : {}),
    ...(patch.rotation !== undefined ? { rotation: Number(patch.rotation) } : {}),
    floor: nextFloor,
    notes: nextNotes,
  };
  if (nextRef) updated.deviceRef = nextRef;
  else delete updated.deviceRef;

  const items = current.items.slice();
  items[idx] = updated;
  const saved = saveFloorplan({ ...current, items }, opts);
  return { floorplan: saved, item: updated };
}

function deleteItem(itemId, opts = {}) {
  const current = loadFloorplan(opts);
  const nextItems = current.items.filter((it) => it && it.id !== itemId);
  if (nextItems.length === current.items.length) {
    throw Object.assign(new Error(`Floor plan item '${itemId}' not found`), { statusCode: 404 });
  }
  const saved = saveFloorplan({ ...current, items: nextItems }, opts);
  return { floorplan: saved, deletedId: itemId };
}

const FLOORPLAN_ROOM_ALIASES = {
  foyer: ["foyer"],
  kitchen: ["kitchen"],
  "long living room": ["sitting_room", "dining_room"],
  "living room": ["sitting_room", "dining_room"],
  "sitting room": ["sitting_room"],
  "dining room": ["dining_room"],
  bath: ["downstairs_bathroom"],
  "downstairs bath": ["downstairs_bathroom"],
  "downstairs bathroom": ["downstairs_bathroom"],
  "upstairs bath": ["upstairs_bathroom"],
  "upstairs bathroom": ["upstairs_bathroom"],
  office: ["office"],
  "media room": ["media_room"],
  garage: ["garage"],
  bedroom: ["bedroom"],
  "master bedroom": ["bedroom"],
  "bedroom 2": ["bedroom_2"],
  "guest room": ["bedroom_2"],
  "south room": ["office", "media_room"],
  "rear bedroom": ["bedroom", "office"],
};

function mapFloorplanRoomToHouseRooms(label, houseRoomsById) {
  const low = String(label || "").trim().toLowerCase();
  if (!low) return [];
  if (FLOORPLAN_ROOM_ALIASES[low]) {
    return FLOORPLAN_ROOM_ALIASES[low].filter((id) => houseRoomsById.has(id));
  }
  for (const [id, r] of houseRoomsById.entries()) {
    if (r.name.toLowerCase() === low || id === low.replace(/[^a-z0-9]+/g, "_")) {
      return [id];
    }
  }
  return [];
}

function buildDeviceCatalogFromOverview(overview) {
  const catalog = [];
  const byKey = new Map();
  const z2mByLower = new Map();

  const zDevs = (overview && overview.zigbee && overview.zigbee.devices) || [];
  for (const d of zDevs) {
    if (!d || d.type === "Coordinator") continue;
    const entry = {
      key: `z2m:${d.name}`,
      source: "z2m",
      id: d.name,
      name: d.name,
      category: d.category,
      roomId: d.roomId,
      availability: d.availability || "unknown",
      capabilities: d.capabilities || {},
      criticalWarning: d.criticalWarning || null,
      state: d.state || {},
    };
    catalog.push(entry);
    byKey.set(entry.key, entry);
    z2mByLower.set(d.name.trim().toLowerCase(), entry);
  }

  const frCams = (overview && overview.frigate && overview.frigate.cameras) || [];
  for (const cam of frCams) {
    const entry = {
      key: `frigate:${cam.name}`,
      source: "frigate",
      id: cam.name,
      name: cam.name,
      category: "camera",
      roomId: resolveRoomIdForName(cam.name),
      availability: cam.cameraFps > 0 ? "online" : "idle",
      snapshotUrl: cam.snapshotUrl,
      state: {
        fps: cam.cameraFps,
        detectEnabled: cam.detectEnabled,
        recordEnabled: cam.recordEnabled,
      },
    };
    catalog.push(entry);
    byKey.set(entry.key, entry);
  }

  const ha = overview && overview.homeAssistant;
  if (ha && ha.authenticated && ha.sections) {
    const sec = ha.sections;
    const haGroups = [
      ["climate", sec.climate || []],
      ["camera", sec.cameras || []],
      ["light", sec.lights || []],
      ["switch", sec.switches || []],
      ["lock", sec.locks || []],
      ["media_player", sec.mediaPlayers || []],
      ["appliance", sec.appliances || []],
    ];
    const seenHa = new Set();
    for (const [cat, list] of haGroups) {
      for (const e of list) {
        if (!e || !e.entityId || seenHa.has(e.entityId)) continue;
        seenHa.add(e.entityId);
        // Skip HA mqtt entities already represented by Z2M unless explicitly tagged
        const slug = e.entityId.split(".")[1] || "";
        if (z2mByLower.has((e.friendlyName || "").trim().toLowerCase()) || z2mByLower.has(slug.replace(/_/g, " "))) {
          // Still index by exact HA entityId in case a marker references ha:<entity_id>
          byKey.set(`ha:${e.entityId}`, {
            key: `ha:${e.entityId}`,
            source: "ha",
            id: e.entityId,
            name: e.friendlyName || e.entityId,
            category: cat,
            roomId: e.areaId || "utility",
            availability: e.state === "unavailable" ? "offline" : "online",
            state: { state: e.state, ...(e.attributes || {}) },
          });
          continue;
        }
        const entry = {
          key: `ha:${e.entityId}`,
          source: "ha",
          id: e.entityId,
          name: e.friendlyName || e.entityId,
          category: cat,
          roomId: e.areaId || "utility",
          availability: e.state === "unavailable" ? "offline" : "online",
          snapshotUrl: cat === "camera" ? `api/ha/camera/${encodeURIComponent(e.entityId)}` : null,
          state: { state: e.state, ...(e.attributes || {}) },
        };
        catalog.push(entry);
        byKey.set(entry.key, entry);
      }
    }
  }

  return { catalog, byKey, z2mByLower };
}

function resolveDeviceForItem(item, { byKey, z2mByLower }) {
  const ref =
    (item.deviceRef && item.deviceRef.source && item.deviceRef.id ? item.deviceRef : null) ||
    parseDeviceTagFromNotes(item.notes);

  if (ref) {
    const exact = byKey.get(`${ref.source}:${ref.id}`);
    if (exact) return exact;
    if (ref.source === "z2m") {
      const ci = z2mByLower.get(ref.id.trim().toLowerCase());
      if (ci) return ci;
    }
    return {
      key: `${ref.source}:${ref.id}`,
      source: ref.source,
      id: ref.id,
      name: ref.id,
      category: "unknown",
      availability: "unknown",
      state: {},
    };
  }

  // Fallback: match item label directly to a Z2M device if exact
  const label = String(item.label || "").trim().toLowerCase();
  if (label && z2mByLower.has(label)) {
    return z2mByLower.get(label);
  }
  return null;
}

function mergeLiveStateOntoFloorplan(floorplan, overview) {
  const fp = normalizeFloorplanState(floorplan);
  const devIdx = buildDeviceCatalogFromOverview(overview);

  const houseRoomsById = new Map();
  for (const fl of (overview && overview.house && overview.house.floors) || []) {
    for (const r of fl.rooms || []) {
      houseRoomsById.set(r.id, r);
    }
  }

  const placedKeys = new Set();
  const floorSet = new Set([1]);

  const enrichedItems = fp.items.map((item) => {
    const rawFloor = item.floor !== undefined && item.floor !== null && item.floor !== "" ? parseInt(item.floor, 10) : 1;
    const floor = Number.isFinite(rawFloor) ? Math.max(-1, rawFloor) : 1;
    floorSet.add(floor);
    const explicitKg = String(item.kgNodeId || "").replace(/^room:/, "").trim();
    let liveDevice = item.kind === "room" || item.kind === "wall" ? null : resolveDeviceForItem(item, devIdx);
    if (!liveDevice && item.kind !== "room" && item.kind !== "wall" && explicitKg) {
      const bare = explicitKg.replace(/^(device|host|media_target):/, "");
      liveDevice = devIdx.byKey.get(`z2m:${bare}`) || devIdx.byKey.get(`ha:${bare}`) || devIdx.z2mByLower.get(bare.toLowerCase()) || null;
    }
    if (liveDevice) placedKeys.add(liveDevice.key);

    let roomTelemetry = null;
    if (item.kind === "room" || String(item.type || "").toLowerCase() === "room") {
      const explicitIds = [];
      if (item.roomId && houseRoomsById.has(item.roomId)) explicitIds.push(item.roomId);
      if (explicitKg && houseRoomsById.has(explicitKg) && !explicitIds.includes(explicitKg)) explicitIds.push(explicitKg);
      const mappedIds = explicitIds.length ? explicitIds : mapFloorplanRoomToHouseRooms(item.label, houseRoomsById);
      const matchedRooms = mappedIds.map((id) => houseRoomsById.get(id)).filter(Boolean);
      if (matchedRooms.length) {
        const temps = matchedRooms.map((r) => r.tempC).filter((t) => typeof t === "number");
        const hums = matchedRooms.map((r) => r.humidity).filter((h) => typeof h === "number");
        roomTelemetry = {
          mappedRoomIds: mappedIds,
          primaryRoomId: mappedIds[0],
          lightsOn: matchedRooms.reduce((a, r) => a + (r.lightsOn || 0), 0),
          lightsTotal: matchedRooms.reduce((a, r) => a + (r.lightsTotal || 0), 0),
          powerWatts: Number(matchedRooms.reduce((a, r) => a + (r.powerWatts || 0), 0).toFixed(1)),
          tempC: temps.length ? Number((temps.reduce((a, b) => a + b, 0) / temps.length).toFixed(1)) : null,
          humidity: hums.length ? Math.round(hums.reduce((a, b) => a + b, 0) / hums.length) : null,
          occupancy: matchedRooms.some((r) => r.occupancy === true),
        };
      }
    }

    return {
      ...item,
      floor,
      ...(liveDevice ? { liveDevice } : {}),
      ...(roomTelemetry ? { roomTelemetry } : {}),
    };
  });

  const unplacedDevices = devIdx.catalog.filter((d) => !placedKeys.has(d.key));

  return {
    ...fp,
    floors: Array.from(floorSet).sort((a, b) => a - b),
    items: enrichedItems,
    placedCount: placedKeys.size,
    unplacedDevices,
  };
}

function buildWaymarkSheetPayload(fpState) {
  const fp = normalizeFloorplanState(fpState);
  const stateJson = JSON.stringify({
    schema: "waymark.floorplan-state",
    version: 1,
    updatedAt: fp.updatedAt || new Date().toISOString(),
    northAngle: fp.northAngle || 0,
    floorElevations: fp.floorElevations || { 1: 0, 2: 10 },
    defaultWallHeight: fp.defaultWallHeight || 9,
    showRoomSqft: fp.showRoomSqft !== false,
    showCeilings: Boolean(fp.showCeilings),
    items: fp.items,
    customLayers: fp.customLayers || [],
  });

  const CHUNK_SIZE = 40000;
  const stateRows = [["Waymark Floor Plan State v1"]];
  for (let i = 0; i < stateJson.length; i += CHUNK_SIZE) {
    stateRows.push([stateJson.slice(i, i + CHUNK_SIZE)]);
  }

  const sheet1Rows = [["Type", "Label", "Layer", "X", "Y", "Width", "Height", "Length", "Notes"]];
  for (const it of fp.items) {
    const floorTag = `Floor:${it.floor || 1}`;
    const rawNotes = String(it.notes || "").trim();
    const notes = /floor\s*[:=-]?\s*\d+/i.test(rawNotes) ? rawNotes : rawNotes ? `${floorTag} | ${rawNotes}` : floorTag;
    sheet1Rows.push([
      String(it.type || (it.kind === "room" ? "Room" : it.kind === "wall" ? "Wall" : it.kind === "electrical" ? "Electrical" : "Fixture")),
      String(it.label || ""),
      String(it.layer || (it.kind === "room" ? "floor" : it.kind === "wall" ? "structure" : it.kind === "electrical" ? "electrical" : "fixture")),
      String(it.x ?? 0),
      String(it.y ?? 0),
      it.width !== undefined && it.width !== "" ? String(it.width) : "",
      it.height !== undefined && it.height !== "" ? String(it.height) : "",
      it.length !== undefined && it.length !== "" ? String(it.length) : "",
      notes,
    ]);
  }

  return { stateRows, sheet1Rows };
}

function readPeersList(clusterDir = CLUSTER_DIR) {
  const raw = readJsonSafe(path.join(clusterDir, "peers.json"), []);
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.nodes)) return raw.nodes;
  return [];
}

async function replicateFloorplanToPeers(fpState, cfg, opts = {}) {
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
      const res = await fetch(`http://${host}:${port}${basePath}/api/floorplan/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Cluster-Token": clusterToken,
        },
        body: JSON.stringify(fpState),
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

module.exports = {
  DEFAULT_SEED_PATH,
  getFloorplanFilePath,
  loadSeedFloorplan,
  loadFloorplan,
  saveFloorplan,
  parseDeviceTagFromNotes,
  embedDeviceTagInNotes,
  upsertDeviceMarker,
  updateItem,
  deleteItem,
  mergeLiveStateOntoFloorplan,
  buildWaymarkSheetPayload,
  replicateFloorplanToPeers,
};
