"use strict";

const { isCriticalDevice } = require("./house-model");

function toShortHex(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    return `0x${(val >>> 0).toString(16).padStart(4, "0")}`;
  }
  const s = String(val).trim().toLowerCase();
  if (/^0x[0-9a-f]+$/.test(s)) {
    return `0x${parseInt(s, 16).toString(16).padStart(4, "0")}`;
  }
  if (/^\d+$/.test(s)) {
    return `0x${parseInt(s, 10).toString(16).padStart(4, "0")}`;
  }
  return null;
}

/**
 * Build a fast multi-key lookup directory mapping Zigbee short addresses,
 * IEEE addresses, and friendly names to device metadata.
 */
function buildAddressDirectory(mqttSnapshot = null, overview = null) {
  const byShort = new Map();
  const byIeee = new Map();
  const byName = new Map();

  // Seed Coordinator (short address 0x0000)
  const coordEntry = {
    name: "Coordinator",
    ieee: (mqttSnapshot && mqttSnapshot.bridgeInfo && mqttSnapshot.bridgeInfo.coordinator && mqttSnapshot.bridgeInfo.coordinator.ieee_address) || "",
    shortHex: "0x0000",
    networkAddress: 0,
    type: "Coordinator",
    category: "coordinator",
    roomId: "utility",
    availability: "online",
  };
  byShort.set("0x0000", coordEntry);
  if (coordEntry.ieee) byIeee.set(coordEntry.ieee.toLowerCase(), coordEntry);
  byName.set("coordinator", coordEntry);

  const devicesList = (mqttSnapshot && Array.isArray(mqttSnapshot.devices) ? mqttSnapshot.devices : []) || [];
  for (const d of devicesList) {
    if (!d || !d.friendlyName) continue;
    const ieee = String(d.ieee || "").toLowerCase();
    const shortHex = toShortHex(d.networkAddress !== undefined ? d.networkAddress : d.network_address);
    const entry = {
      name: d.friendlyName,
      ieee,
      shortHex,
      networkAddress: d.networkAddress !== undefined && d.networkAddress !== null ? Number(d.networkAddress) : null,
      type: d.type || "EndDevice",
      category: d.category || "sensor",
      manufacturer: d.manufacturer || "",
      modelId: d.modelId || "",
      powerSource: d.powerSource || "",
      roomId: null,
      availability: d.availability || "unknown",
    };
    byName.set(entry.name.toLowerCase(), entry);
    if (ieee) byIeee.set(ieee, entry);
    if (shortHex) byShort.set(shortHex, entry);
  }

  // Supplement roomId, category, and IEEE from unified overview
  const floors = (overview && overview.house && Array.isArray(overview.house.floors) ? overview.house.floors : []) || [];
  for (const fl of floors) {
    for (const r of fl.rooms || []) {
      for (const dev of r.devices || []) {
        if (!dev || dev.source !== "z2m") continue;
        const lower = String(dev.name || "").toLowerCase();
        const existing = byName.get(lower) || (dev.ieee && byIeee.get(String(dev.ieee).toLowerCase()));
        if (existing) {
          existing.roomId = r.id;
          existing.category = dev.category || existing.category;
          existing.availability = dev.availability || existing.availability;
        } else {
          const ieee = dev.ieee ? String(dev.ieee).toLowerCase() : "";
          const entry = {
            name: dev.name,
            ieee,
            shortHex: null,
            networkAddress: null,
            type: "Unknown",
            category: dev.category || "sensor",
            roomId: r.id,
            availability: dev.availability || "unknown",
          };
          byName.set(lower, entry);
          if (ieee) byIeee.set(ieee, entry);
        }
      }
    }
  }

  // Supplement networkAddress from networkMap nodes if devices list lacked it
  const netNodes = (mqttSnapshot && mqttSnapshot.networkMap && mqttSnapshot.networkMap.raw && mqttSnapshot.networkMap.raw.data &&
    mqttSnapshot.networkMap.raw.data.value && Array.isArray(mqttSnapshot.networkMap.raw.data.value.nodes))
    ? mqttSnapshot.networkMap.raw.data.value.nodes
    : [];
  for (const n of netNodes) {
    if (!n) continue;
    const ieee = String(n.ieeeAddr || n.ieee_address || "").toLowerCase();
    const shortHex = toShortHex(n.networkAddress ?? n.nwkAddress);
    const entry = (ieee && byIeee.get(ieee)) || (n.friendlyName && byName.get(String(n.friendlyName).toLowerCase()));
    if (entry && shortHex) {
      entry.shortHex = shortHex;
      byShort.set(shortHex, entry);
    }
  }

  return { byShort, byIeee, byName };
}

function resolveRadioFrame(frame, directory) {
  if (!frame || typeof frame !== "object") return frame;
  const dir = directory || { byShort: new Map(), byIeee: new Map(), byName: new Map() };
  const srcShort = toShortHex(frame.src);
  const dstShort = toShortHex(frame.dst);
  const srcIeee = frame.src_ieee || frame.srcIeee ? String(frame.src_ieee || frame.srcIeee).toLowerCase() : null;

  const srcMatch = (srcIeee && dir.byIeee.get(srcIeee)) || (srcShort && dir.byShort.get(srcShort)) || null;
  const dstMatch = dstShort && dir.byShort.get(dstShort);

  return {
    ...frame,
    src: srcShort || frame.src || null,
    dst: dstShort || frame.dst || null,
    resolvedName: srcMatch ? srcMatch.name : (frame.resolvedName || null),
    resolvedIeee: (srcMatch && srcMatch.ieee) || srcIeee || null,
    resolvedCategory: srcMatch ? srcMatch.category : null,
    resolvedRoomId: srcMatch ? srcMatch.roomId : null,
    resolvedDstName: dstMatch ? dstMatch.name : null,
    isCoordinator: srcShort === "0x0000",
  };
}

/**
 * Select mains-powered Zigbee devices safe for read-only `/get` status pokes.
 * Never mutates device state and strictly excludes critical plugs/chargers.
 */
function selectSafePokeTargets({ overview = null, mqttSnapshot = null, roomId = null, targetDevices = null, maxTargets = 12 } = {}) {
  const dir = buildAddressDirectory(mqttSnapshot, overview);
  const requested = Array.isArray(targetDevices) && targetDevices.length
    ? new Set(targetDevices.map((x) => String(x).trim().toLowerCase()))
    : null;

  const candidates = [];
  for (const entry of dir.byName.values()) {
    if (!entry || !entry.name || entry.type === "Coordinator") continue;
    if (isCriticalDevice(entry.name)) continue;
    if (requested && !requested.has(entry.name.toLowerCase())) continue;

    // Prefer mains-powered routers/lights/switches because battery end-devices sleep
    const isMainsRouter = entry.type === "Router" || entry.category === "light" || entry.category === "switch";
    if (!requested && !isMainsRouter) continue;

    let score = 10;
    if (roomId && entry.roomId === roomId) score += 50;
    if (entry.availability === "online") score += 20;
    if (entry.category === "light") score += 10;

    candidates.push({ ...entry, score });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, Math.max(1, Math.min(24, maxTargets)));
}

async function pokeNetwork({
  mode = "both",
  phoneUrl = null,
  clusterToken = "",
  channel = 11,
  roomId = null,
  targetDevices = null,
  sweep = false,
  mqttClient = null,
  overview = null,
} = {}) {
  const result = {
    ok: true,
    mode,
    channel,
    hardwarePoke: null,
    z2mPoked: [],
    skippedCritical: [],
  };

  if (phoneUrl && (mode === "hardware" || mode === "both" || mode === "sweep")) {
    try {
      const headers = { "Content-Type": "application/json" };
      if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
      const res = await fetch(`${String(phoneUrl).replace(/\/+$/, "")}/api/android/mapper/poke`, {
        method: "POST",
        headers,
        body: JSON.stringify({ channel, sweep: sweep || mode === "sweep" }),
        signal: AbortSignal.timeout(4000),
      });
      result.hardwarePoke = await res.json().catch(() => ({ ok: res.ok, status: res.status }));
    } catch (err) {
      result.hardwarePoke = { ok: false, error: err.message };
    }
  }

  if (mqttClient && typeof mqttClient.getZ2m === "function" && (mode === "z2m" || mode === "both")) {
    const snap = typeof mqttClient.getSnapshot === "function" ? mqttClient.getSnapshot() : {};
    const targets = selectSafePokeTargets({ overview, mqttSnapshot: snap, roomId, targetDevices, maxTargets: 12 });
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      // Safety double-check: strictly read-only getZ2m, never setZ2m, never touch critical plugs
      if (isCriticalDevice(t.name)) {
        result.skippedCritical.push(t.name);
        continue;
      }
      const pub = mqttClient.getZ2m(t.name, { state: "" });
      result.z2mPoked.push({ name: t.name, roomId: t.roomId, ok: Boolean(pub && pub.ok) });
      if (i + 1 < targets.length) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }

  return result;
}

module.exports = {
  toShortHex,
  buildAddressDirectory,
  resolveRadioFrame,
  selectSafePokeTargets,
  pokeNetwork,
};
