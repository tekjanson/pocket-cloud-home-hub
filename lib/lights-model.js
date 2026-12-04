"use strict";

const { isCriticalDevice } = require("./house-model");

const FLOOR_ORDER = ["downstairs", "upstairs", "basement", "outdoors"];
const STALE_Z2M_MS = 7 * 86400 * 1000;

function isZ2mDeviceOnline(dev, nowMs = Date.now()) {
  if (!dev) return false;
  if (dev.availability === "offline") return false;
  if (dev.availability !== "online") {
    const ls = dev.state && dev.state.last_seen;
    if (ls) {
      const lsMs = Date.parse(ls);
      if (Number.isFinite(lsMs) && nowMs - lsMs > STALE_Z2M_MS) {
        return false;
      }
    }
  }
  return true;
}

function resolveLightOnline(dev, z2mBySlug, nowMs = Date.now()) {
  if (!dev) return false;
  if (dev.source !== "ha") {
    return isZ2mDeviceOnline(dev, nowMs);
  }
  if (dev.availability === "offline") return false;
  const eid = String(dev.entityId || "");
  const slug = eid.includes(".") ? eid.split(".")[1] : normKey(dev.name);
  const baseSlug = slug.replace(/_\d+$/, "");
  const backed =
    z2mBySlug.get(normKey(slug)) ||
    (baseSlug !== slug ? z2mBySlug.get(normKey(baseSlug)) : null) ||
    z2mBySlug.get(normKey(dev.name));
  if (backed && !isZ2mDeviceOnline(backed, nowMs)) {
    return false;
  }
  return true;
}

function normKey(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function cleanLightName(name) {
  return String(name || "").trim().replace(/\s+/g, " ");
}

function brightnessToPct(bri) {
  const n = Number(bri);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(1, Math.min(100, Math.round((n / 254) * 100)));
}

function pctToBrightness(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return 254;
  return Math.max(1, Math.min(254, Math.round((n / 100) * 254)));
}

function isLightSwitchCandidate(dev) {
  if (!dev || dev.category !== "switch") return false;
  if (dev.criticalWarning || isCriticalDevice(dev.name) || isCriticalDevice(dev.entityId)) return false;
  const clean = cleanLightName(dev.name);
  if (!/\b(?:lamp|lanp|light|moon)\b/i.test(clean)) return false;
  if (/\b(?:listen light|light led|camera light)\b/i.test(clean)) return false;
  return true;
}

function mapDeviceToLight(dev, online) {
  const st = (dev && dev.state) || {};
  const cap = (dev && dev.capabilities) || {};
  const isLight = dev.category === "light";
  const hasBri = isLight && Boolean(cap.hasBrightness || typeof st.brightness === "number");
  const hasCt = isLight && Boolean(cap.hasColorTemp || typeof st.color_temp === "number");
  const target = dev.source === "ha" ? String(dev.entityId || dev.name || "") : String(dev.name || "");
  const isOnline = Boolean(online);
  const rawOn = String(st.state || "").toUpperCase() === "ON";
  return {
    id: String(dev.id || `${dev.source}:${target}`),
    source: dev.source === "ha" ? "ha" : "z2m",
    target,
    kind: dev.category === "switch" ? "switch" : "light",
    name: cleanLightName(dev.name || target),
    on: Boolean(isOnline && rawOn),
    rawOn,
    stale: !isOnline,
    brightnessPct: isOnline && hasBri && typeof st.brightness === "number" ? brightnessToPct(st.brightness) : null,
    hasBrightness: hasBri,
    colorTemp: isOnline && hasCt && typeof st.color_temp === "number" ? Math.round(st.color_temp) : null,
    hasColorTemp: hasCt,
    online: isOnline,
  };
}

function buildLightsPayload(overview, mqttSnapshot) {
  const nowMs = Date.now();
  const ov = overview || {};
  const mq = mqttSnapshot || {};
  const z2mDevices = Array.isArray(mq.devices) ? mq.devices : [];
  const z2mGroups = Array.isArray(mq.groups) ? mq.groups : [];
  const haLights =
    (ov.homeAssistant && ov.homeAssistant.sections && Array.isArray(ov.homeAssistant.sections.lights)
      ? ov.homeAssistant.sections.lights
      : []) || [];

  const z2mNameSet = new Set();
  const z2mBySlug = new Map();
  for (const d of (ov.zigbee && Array.isArray(ov.zigbee.devices) ? ov.zigbee.devices : [])) {
    if (d && d.name) {
      const k = normKey(d.name);
      z2mNameSet.add(k);
      z2mBySlug.set(k, d);
    }
  }
  for (const d of z2mDevices) {
    if (d && d.friendlyName) {
      const k = normKey(d.friendlyName);
      z2mNameSet.add(k);
      z2mBySlug.set(k, d);
    }
  }

  const z2mGroupNameSet = new Set();
  for (const g of z2mGroups) {
    if (g && g.friendlyName) z2mGroupNameSet.add(normKey(g.friendlyName));
  }

  const haGroupEntityIds = new Set();
  for (const e of haLights) {
    if (e && e.entityId && e.attributes && Array.isArray(e.attributes.entity_id)) {
      haGroupEntityIds.add(String(e.entityId));
    }
  }

  const rawFloors = (ov.house && Array.isArray(ov.house.floors) ? ov.house.floors : []) || [];
  const floorBuckets = [];

  for (const fl of rawFloors) {
    const roomsOut = [];
    for (const r of (fl && Array.isArray(fl.rooms) ? fl.rooms : [])) {
      const candidates = [];
      for (const dev of (r && Array.isArray(r.devices) ? r.devices : [])) {
        if (!dev) continue;
        if (dev.category !== "light" && !isLightSwitchCandidate(dev)) continue;
        if (dev.criticalWarning || isCriticalDevice(dev.name) || isCriticalDevice(dev.entityId)) continue;

        const cleanName = cleanLightName(dev.name);
        if (dev.source === "ha") {
          if (dev.entityId && haGroupEntityIds.has(dev.entityId)) continue;
          const nKey = normKey(cleanName);
          if (z2mNameSet.has(nKey) || z2mGroupNameSet.has(nKey)) continue;
          if (dev.entityId === "light.bathroom_fan" || /^bathroom fan$/i.test(cleanName)) continue;
          if (
            dev.availability === "offline" &&
            /camera light|sitting room and dining room overhead/i.test(cleanName)
          ) {
            continue;
          }
        }
        candidates.push(mapDeviceToLight(dev, resolveLightOnline(dev, z2mBySlug, nowMs)));
      }

      // Deduplicate within room: always dedup exact source:target, and prefer z2m over ha on cross-source name collision
      const byTarget = new Map();
      const byZ2mName = new Map();
      for (const item of candidates) {
        const tKey = `${item.source}:${item.target}`;
        if (byTarget.has(tKey)) continue;
        if (item.source === "z2m") {
          byTarget.set(tKey, item);
          byZ2mName.set(normKey(item.name), item);
        }
      }
      for (const item of candidates) {
        const tKey = `${item.source}:${item.target}`;
        if (byTarget.has(tKey)) continue;
        if (byZ2mName.has(normKey(item.name))) continue;
        byTarget.set(tKey, item);
      }

      const lights = Array.from(byTarget.values()).sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      if (!lights.length) continue;

      const onlineLights = lights.filter((l) => l.online);
      const offlineLights = lights.filter((l) => !l.online);

      let roomOn = 0;
      let hasRoomBri = false;
      const onBriValues = [];
      for (const l of onlineLights) {
        if (l.on) roomOn += 1;
        if (l.hasBrightness) {
          hasRoomBri = true;
          if (l.on && typeof l.brightnessPct === "number") {
            onBriValues.push(l.brightnessPct);
          }
        }
      }

      roomsOut.push({
        id: r.id,
        name: r.name,
        floorId: fl.id,
        lightsOn: roomOn,
        lightsTotal: onlineLights.length,
        offlineCount: offlineLights.length,
        allLightsTotal: lights.length,
        anyOn: roomOn > 0,
        allOffline: onlineLights.length === 0 && offlineLights.length > 0,
        hasBrightness: hasRoomBri,
        brightnessPct: onBriValues.length
          ? Math.round(onBriValues.reduce((sum, v) => sum + v, 0) / onBriValues.length)
          : null,
        lights,
      });
    }

    if (roomsOut.length) {
      floorBuckets.push({
        id: fl.id,
        name: fl.name,
        rooms: roomsOut,
      });
    }
  }

  floorBuckets.sort((a, b) => {
    const ia = FLOOR_ORDER.indexOf(a.id);
    const ib = FLOOR_ORDER.indexOf(b.id);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.name.localeCompare(b.name);
  });

  let lightsOn = 0;
  let lightsTotal = 0;
  let offlineTotal = 0;
  for (const fl of floorBuckets) {
    for (const r of fl.rooms) {
      lightsOn += r.lightsOn;
      lightsTotal += r.lightsTotal;
      offlineTotal += r.offlineCount;
    }
  }

  const connected = Boolean(
    (ov.zigbee && ov.zigbee.connected) || (ov.homeAssistant && ov.homeAssistant.authenticated)
  );

  return {
    ok: true,
    ts: Date.now(),
    connected,
    lightsOn,
    lightsTotal,
    offlineTotal,
    floors: floorBuckets,
  };
}

module.exports = {
  buildLightsPayload,
  isLightSwitchCandidate,
  cleanLightName,
  pctToBrightness,
  brightnessToPct,
};
