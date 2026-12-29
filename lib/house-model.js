"use strict";

const { loadShared } = require("./shared-loader");
const { loadSiteConfig } = loadShared("app-kit");
const { buildWifiOptimizationReport } = require("./google-wifi-client");

function getHouseCtx() {
  const site = loadSiteConfig();
  const hp = (site && site.houseProfile) || {};
  const floors = Array.isArray(hp.floors) ? hp.floors : [];
  const rooms = Array.isArray(hp.rooms) ? hp.rooms : [];
  const roomById = new Map(rooms.map((r) => [r.id, r]));
  const criticalDevices = new Map(Array.isArray(hp.criticalDevices) ? hp.criticalDevices : []);
  const doorLockNames = Array.isArray(hp.doorLockNames) ? hp.doorLockNames : [];
  const z2mExactRoom = (hp.z2mExactRoom && typeof hp.z2mExactRoom === "object") ? hp.z2mExactRoom : {};
  const houseLandmarks = Array.isArray(hp.houseLandmarks) ? hp.houseLandmarks : [];
  const haIntegrations = Array.isArray(hp.haIntegrations) ? hp.haIntegrations : [];
  const houseAutomations = Array.isArray(hp.houseAutomations) ? hp.houseAutomations : [];
  return {
    site,
    hp,
    floors,
    rooms,
    roomById,
    criticalDevices,
    doorLockNames,
    z2mExactRoom,
    houseLandmarks,
    haIntegrations,
    houseAutomations,
  };
}

const _init = getHouseCtx();
const FLOORS = _init.floors;
const ROOMS = _init.rooms;
const ROOM_BY_ID = _init.roomById;
const CRITICAL_DEVICES = _init.criticalDevices;
const DOOR_LOCK_NAMES = _init.doorLockNames;
const Z2M_EXACT_ROOM = _init.z2mExactRoom;
const HOUSE_LANDMARKS = _init.houseLandmarks;
const HA_INTEGRATIONS_CATALOG = _init.haIntegrations;
const HOUSE_AUTOMATIONS_CATALOG = _init.houseAutomations;

function normalizeKey(s) {
  return String(s || "").trim().toLowerCase();
}

function isCriticalDevice(nameOrId) {
  const key = normalizeKey(nameOrId);
  if (!key) return null;
  const { criticalDevices } = getHouseCtx();
  if (criticalDevices.has(key)) return criticalDevices.get(key);
  for (const [k, msg] of criticalDevices.entries()) {
    if (key.includes(k)) return msg;
  }
  return null;
}

function computeGarageDoorState(watts) {
  if (typeof watts !== "number" || !Number.isFinite(watts)) return "unknown";
  if (watts > 200) return "motor_running";
  if (watts >= 50) return "light_on";
  return "idle";
}

function resolveLockInfo(dev, haLocks = []) {
  const st = (dev && dev.state) || {};
  let locked = null;
  let stateStr = st.lock_state || st.state || "unknown";
  if (st.lock_state === "locked" || st.state === "LOCK") locked = true;
  else if (st.lock_state === "unlocked" || st.state === "UNLOCK") locked = false;

  if (locked === null && Array.isArray(haLocks) && haLocks.length) {
    const devNorm = normalizeKey(dev && dev.name).replace(/[^a-z0-9]+/g, "_");
    const match = haLocks.find((e) => {
      const fn = normalizeKey(e.friendlyName).replace(/[^a-z0-9]+/g, "_");
      const slug = normalizeKey((e.entityId || "").split(".")[1]).replace(/[^a-z0-9]+/g, "_");
      return (fn && fn === devNorm) || (slug && slug === devNorm);
    });
    if (match) {
      const hs = String(match.state || "").toLowerCase();
      if (hs === "locked") {
        locked = true;
        stateStr = "locked";
      } else if (hs === "unlocked") {
        locked = false;
        stateStr = "unlocked";
      }
    }
  }
  return { locked, state: stateStr };
}

function resolveRoomIdForName(name, haAreaName = null) {
  const { z2mExactRoom, rooms, hp } = getHouseCtx();
  if (name && Object.prototype.hasOwnProperty.call(z2mExactRoom, name)) {
    return z2mExactRoom[name];
  }
  const trimmed = String(name || "").trim();
  if (trimmed && Object.prototype.hasOwnProperty.call(z2mExactRoom, trimmed)) {
    return z2mExactRoom[trimmed];
  }

  if (haAreaName) {
    const lowArea = haAreaName.trim().toLowerCase();
    for (const r of rooms) {
      if (r.id === lowArea || r.name.toLowerCase() === lowArea || (Array.isArray(r.aliases) && r.aliases.includes(lowArea))) {
        return r.id;
      }
    }
  }

  const low = trimmed.toLowerCase();
  if (!low) return "utility";
  if (Array.isArray(hp.roomMatchers)) {
    for (const m of hp.roomMatchers) {
      if (m && Array.isArray(m.match) && m.roomId && m.match.some((kw) => low.includes(String(kw).toLowerCase()))) {
        return m.roomId;
      }
    }
  }
  if (low.includes("bedroom 2") || low.includes("guest room")) return rooms.some((r) => r.id === "bedroom_2") ? "bedroom_2" : "bedroom";
  if (low.includes("master bedroom") || low.includes("bedroom")) return "bedroom";
  if (low.includes("kitchen") || low.includes("pantry")) return "kitchen";
  if (low.includes("dining") || low.includes("dinner")) return "dining_room";
  if (low.includes("sitting") || low.includes("living") || low.includes("christmas star") || low.includes("christmas-star") || low.includes("star projector") || low.includes("star-projector") || low.includes("the universe") || low.includes("sk20")) return "sitting_room";
  if (low.includes("office") || low.includes("workstation") || low.includes("pocket cloud")) return "office";
  if (low.includes("media room") || low.includes("theater")) return "media_room";
  if (low.includes("foyer") || low.includes("entry") || low.includes("front door") || low.includes("back door")) return "foyer";
  if (low.includes("downstairs bathroom")) return "downstairs_bathroom";
  if (low.includes("upstairs bathroom") || low.includes("bathroom")) return "upstairs_bathroom";
  if (/\bstairs?\b/.test(low) || low.includes("laundry") || low.includes("washer") || low.includes("dryer")) return "stairs";
  if (low.includes("garage") || low.includes("freezer")) return "garage";
  if (low.includes("basement") || low.includes("water_heater") || low.includes("water heater") || low.includes("aosmith") || low.includes("ao smith") || low.includes("water_filter") || low.includes("water filter")) return "basement";
  if (low.includes("hot_tub") || low.includes("hot tub")) return rooms.some((r) => r.id === "hot_tub") ? "hot_tub" : "patio";
  if (low.includes("meat probe") || low.includes("h5055")) return rooms.some((r) => r.id === "grill") ? "grill" : "patio";
  if (low.includes("shed")) return "shed";
  if (low.includes("patio") || low.includes("outdoors")) return "patio";
  if (low.includes("grill")) return rooms.some((r) => r.id === "grill") ? "grill" : "patio";
  return "utility";
}

function normEntitySlug(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const HA_HOUSEKEEPING_DOMAINS = new Set([
  "update",
  "sun",
  "zone",
  "conversation",
  "stt",
  "tts",
  "weather",
  "person",
  "device_tracker",
  "todo",
  "event",
]);

const HA_SKIP_DEVICE_INTEGRATIONS = new Set([
  "mobile_app",
  "hacs",
  "backup",
  "sun",
  "met",
  "cloud",
  "dwains_dashboard",
  "bluetooth",
  "shopping_list",
  "local_todo",
  "radio_browser",
  "google_translate",
]);

const HA_CONTROLLABLE_DOMAINS = new Set([
  "light",
  "switch",
  "climate",
  "water_heater",
  "fan",
  "cover",
  "vacuum",
  "humidifier",
  "lock",
  "media_player",
  "remote",
]);

function isHousekeepingHaEntity(e) {
  if (!e || !e.entityId) return true;
  if (HA_HOUSEKEEPING_DOMAINS.has(e.domain)) return true;
  if (e.integration === "mobile_app" || e.integration === "hacs") return true;
  const slug = e.entityId.includes(".") ? e.entityId.split(".")[1] : e.entityId;
  if (/^(?:pocket_cloud_android_|zigbee2mqtt_bridge_)/i.test(slug)) return true;
  return false;
}

function isZ2mDuplicateEntity(e, z2mNameNormSet, z2mIeeeSet) {
  if (!e || !e.entityId) return false;
  const slug = e.entityId.includes(".") ? e.entityId.split(".")[1] : e.entityId;
  const normSlug = normEntitySlug(slug);
  if (z2mNameNormSet.has(normSlug)) return true;
  if (e.integration === "mqtt") {
    if (z2mIeeeSet && z2mIeeeSet.has(slug.toLowerCase())) return true;
    if (/^0x[0-9a-f]{12,}$/i.test(slug)) return true;
    if (e.deviceName && z2mNameNormSet.has(normEntitySlug(e.deviceName))) return true;
    if (e.friendlyName && z2mNameNormSet.has(normEntitySlug(e.friendlyName))) return true;
  }
  return false;
}

function formatHaDisplayName(e, duplicateFriendlyCounts) {
  const baseName = String((e && e.friendlyName) || (e && e.deviceName) || (e && e.entityId) || "").trim();
  const mfr = String((e && e.manufacturer) || "").trim();
  let display = baseName;
  if (mfr && baseName && !baseName.toLowerCase().includes(mfr.toLowerCase())) {
    display = `${mfr} ${baseName}`;
  }
  const dupKey = `${e.domain}:${baseName.toLowerCase()}`;
  if (duplicateFriendlyCounts && (duplicateFriendlyCounts.get(dupKey) || 0) > 1 && e.entityId) {
    const m = e.entityId.match(/_(\d+)$/);
    if (m && !display.endsWith(`#${m[1]}`)) {
      display = `${display} #${m[1]}`;
    }
  }
  return display;
}

function buildHaDeviceCapabilities(e) {
  const attrs = (e && e.attributes) || {};
  const colorModes = Array.isArray(attrs.supported_color_modes) ? attrs.supported_color_modes : [];
  const dom = e && e.domain;
  return {
    hasSwitch: dom === "switch" || dom === "input_boolean",
    hasLight: dom === "light",
    hasBrightness: dom === "light" && Boolean(attrs.brightness !== undefined || colorModes.some((m) => m !== "onoff")),
    hasColorTemp: dom === "light" && Boolean(attrs.color_temp !== undefined || colorModes.includes("color_temp")),
    hasColor: dom === "light" && colorModes.some((m) => ["rgb", "rgbw", "rgbww", "hs", "xy"].includes(m)),
    hasLock: dom === "lock",
    hasClimate: dom === "climate",
    hasWaterHeater: dom === "water_heater",
    hasMediaPlayer: dom === "media_player",
    hasFan: dom === "fan",
    hasCover: dom === "cover",
    hasVacuum: dom === "vacuum",
    hasHumidifier: dom === "humidifier",
    hasRemote: dom === "remote",
    supportedColorModes: colorModes,
  };
}

function buildHaEntityStatePayload(e) {
  const attrs = (e && e.attributes) || {};
  const rawState = String(e && e.state !== undefined ? e.state : "unknown");
  const out = {
    raw: rawState,
    state: rawState.toUpperCase() === "ON" ? "ON" : rawState.toUpperCase() === "OFF" ? "OFF" : rawState,
  };
  if (typeof attrs.brightness === "number") out.brightness = attrs.brightness;
  if (typeof attrs.color_temp === "number") out.color_temp = attrs.color_temp;
  if (Array.isArray(attrs.rgb_color)) out.rgb_color = attrs.rgb_color;
  if (typeof attrs.current_temperature === "number") out.current_temperature = attrs.current_temperature;
  if (typeof attrs.temperature === "number") out.temperature = attrs.temperature;
  if (attrs.hvac_action !== undefined) out.hvac_action = attrs.hvac_action;
  if (attrs.operation_mode !== undefined) out.operation_mode = attrs.operation_mode;
  if (attrs.media_title !== undefined) out.media_title = attrs.media_title;
  if (typeof attrs.volume_level === "number") out.volume_level = attrs.volume_level;
  if (attrs.unit_of_measurement !== undefined) out.unit = attrs.unit_of_measurement;
  return out;
}

function inferZ2mCategory(dev) {
  if (!dev) return "other";
  if (dev.type === "Coordinator") return "coordinator";
  const c = dev.capabilities || {};
  const fn = String(dev.friendlyName || "").toLowerCase();
  if (c.hasLock || fn.includes("lock")) return "lock";
  if (c.hasLight) return "light";
  if (c.hasSwitch || c.hasPower || fn.startsWith("zr")) return "switch";
  if (c.hasAction && !c.hasTemp && !c.hasOccupancy) return "remote";
  if (c.hasTemp || c.hasHumidity || c.hasOccupancy || c.hasContact) return "sensor";
  return "other";
}

function extractHaSections(haSnap) {
  const entities = (haSnap && haSnap.entities) || [];
  const sections = {
    persons: [],
    weather: [],
    climate: [],
    waterHeaters: [],
    fans: [],
    covers: [],
    vacuums: [],
    vehicles: [],
    printer3d: [],
    appliances: [],
    cameras: [],
    locks: [],
    mediaPlayers: [],
    lights: [],
    switches: [],
    controls: [],
    automations: [],
    scenes: [],
    scripts: [],
    todos: [],
    sensors: [],
  };

  const { hp } = getHouseCtx();
  const vehicleKws = Array.isArray(hp.vehicleKeywords) ? hp.vehicleKeywords : ["ev_charger", "vehicle"];
  const printerKws = Array.isArray(hp.printerKeywords) ? hp.printerKeywords : ["3d_printer", "printer"];
  const extraApplianceKws = Array.isArray(hp.applianceKeywords) ? hp.applianceKeywords : [];

  for (const e of entities) {
    const eid = e.entityId;
    const low = `${eid} ${e.friendlyName || ""} ${e.deviceName || ""} ${e.areaName || ""} ${e.integration || ""}`.toLowerCase();
    const dom = e.domain;
    if (dom === "person") sections.persons.push(e);
    else if (dom === "weather") sections.weather.push(e);
    else if (dom === "climate") sections.climate.push(e);
    else if (dom === "water_heater") sections.waterHeaters.push(e);
    else if (dom === "fan") sections.fans.push(e);
    else if (dom === "cover") sections.covers.push(e);
    else if (dom === "vacuum") sections.vacuums.push(e);
    else if (dom === "camera") sections.cameras.push(e);
    else if (dom === "lock") sections.locks.push(e);
    else if (dom === "media_player") sections.mediaPlayers.push(e);
    else if (dom === "light") sections.lights.push(e);
    else if (dom === "switch") sections.switches.push(e);
    else if (["select", "number", "button", "input_boolean", "input_number", "input_select", "input_text", "input_button", "remote"].includes(dom)) {
      sections.controls.push(e);
    } else if (dom === "automation") sections.automations.push(e);
    else if (dom === "scene") sections.scenes.push(e);
    else if (dom === "script") sections.scripts.push(e);
    else if (dom === "todo") sections.todos.push(e);
    else if (dom === "sensor" || dom === "binary_sensor") sections.sensors.push(e);

    if (
      e.integration === "kia_uvo" ||
      low.includes("ev_car") ||
      low.includes("suv") ||
      vehicleKws.some((kw) => low.includes(String(kw).toLowerCase()))
    ) {
      sections.vehicles.push(e);
    }
    if (
      e.integration === "bambu_lab" ||
      low.includes("bambu") ||
      low.includes("p1s") ||
      printerKws.some((kw) => low.includes(String(kw).toLowerCase()))
    ) {
      sections.printer3d.push(e);
    }
    if (
      dom === "water_heater" ||
      e.integration === "aosmith" ||
      e.integration === "ge_home" ||
      low.includes("washer") ||
      low.includes("dryer") ||
      low.includes("water_filter") ||
      low.includes("water filter") ||
      low.includes("water_heater") ||
      low.includes("water heater") ||
      low.includes("aosmith") ||
      low.includes("ao smith") ||
      low.includes("hot_tub") ||
      low.includes("hot tub") ||
      low.includes("meat_probe") ||
      low.includes("meat probe") ||
      low.includes("h5055") ||
      low.includes("smart_scale") ||
      low.includes("smart scale") ||
      low.includes("freezer") ||
      low.includes("vacuum") ||
      low.includes("appliance") ||
      extraApplianceKws.some((kw) => low.includes(String(kw).toLowerCase()))
    ) {
      sections.appliances.push(e);
    }
  }
  return sections;
}

function buildUnifiedOverview({ mqtt, ha, frigate, wyzeBridge, cluster, wifi, config }) {
  const { site, hp, floors: ctxFloors, rooms: ctxRooms, haIntegrations, houseAutomations } = getHouseCtx();
  const rate = config && typeof config.energyRateKwh === "number" ? config.energyRateKwh : 0.16;
  const z2mDevices = (mqtt && Array.isArray(mqtt.devices) ? mqtt.devices : []).map((d) => {
    const roomId = resolveRoomIdForName(d.friendlyName);
    const category = inferZ2mCategory(d);
    const st = d.state || {};
    return {
      id: `z2m:${d.friendlyName}`,
      source: "z2m",
      ieee: d.ieee,
      name: d.friendlyName,
      roomId,
      category,
      type: d.type,
      manufacturer: d.manufacturer,
      modelId: d.modelId,
      description: d.description,
      availability: d.availability || "unknown",
      capabilities: d.capabilities || {},
      criticalWarning: isCriticalDevice(d.friendlyName),
      state: st,
    };
  });

  const z2mGroups = (mqtt && Array.isArray(mqtt.groups) ? mqtt.groups : []).map((g) => ({
    ...g,
    roomId: resolveRoomIdForName(g.friendlyName),
  }));

  const haSections = extractHaSections(ha);
  const z2mNameNormSet = new Set(
    z2mDevices.map((d) => normEntitySlug(d.name)).filter(Boolean)
  );
  const z2mIeeeSet = new Set(
    z2mDevices.map((d) => String(d.ieee || "").trim().toLowerCase()).filter(Boolean)
  );

  // Build room buckets
  const roomMap = new Map();
  for (const r of ctxRooms) {
    roomMap.set(r.id, {
      id: r.id,
      name: r.name,
      floorId: r.floorId,
      devices: [],
      haEntities: [],
      lightsOn: 0,
      lightsTotal: 0,
      switchesOn: 0,
      switchesTotal: 0,
      powerWatts: 0,
      tempC: null,
      humidity: null,
      occupancy: null,
      locks: [],
      cameras: [],
      climate: [],
    });
  }

  for (const dev of z2mDevices) {
    if (dev.type === "Coordinator") continue;
    const room = roomMap.get(dev.roomId) || roomMap.get("utility");
    room.devices.push(dev);
    const st = dev.state || {};
    if (dev.category === "light") {
      room.lightsTotal += 1;
      if (st.state === "ON") room.lightsOn += 1;
    } else if (dev.category === "switch") {
      room.switchesTotal += 1;
      if (st.state === "ON") room.switchesOn += 1;
    } else if (dev.category === "lock") {
      const lkInfo = resolveLockInfo(dev, haSections.locks);
      room.locks.push({
        name: dev.name,
        source: "z2m",
        locked: lkInfo.locked,
        state: lkInfo.state,
        battery: st.battery ?? null,
        linkquality: st.linkquality ?? null,
      });
    }
    if (typeof st.power === "number") {
      room.powerWatts = Number((room.powerWatts + st.power).toFixed(2));
    }
    if (typeof st.temperature === "number" && !dev.name.toLowerCase().includes("button")) {
      if (room.tempC === null || dev.name.toLowerCase().includes("-th")) {
        room.tempC = st.temperature;
      }
    }
    if (typeof st.humidity === "number") {
      room.humidity = st.humidity;
    }
    if (typeof st.occupancy === "boolean") {
      room.occupancy = room.occupancy === true || st.occupancy === true;
    }
  }

  // Merge non-duplicate HA entities & physical devices into rooms when HA is authenticated
  const haDevices = [];
  if (ha && ha.authenticated && Array.isArray(ha.entities)) {
    const duplicateFriendlyCounts = new Map();
    for (const e of ha.entities) {
      const base = String(e.friendlyName || e.deviceName || e.entityId || "").trim().toLowerCase();
      const dk = `${e.domain}:${base}`;
      duplicateFriendlyCounts.set(dk, (duplicateFriendlyCounts.get(dk) || 0) + 1);
    }

    const representedHaDeviceIds = new Set();
    const haEntityById = new Map(ha.entities.map((e) => [e.entityId, e]));

    for (const e of ha.entities) {
      const slug = e.entityId.includes(".") ? e.entityId.split(".")[1] : e.entityId;
      const roomId = resolveRoomIdForName(e.friendlyName || e.deviceName || slug, e.areaName);
      const room = roomMap.get(roomId) || roomMap.get("utility");
      room.haEntities.push(e);

      if (isHousekeepingHaEntity(e)) continue;
      const isZ2mDup = isZ2mDuplicateEntity(e, z2mNameNormSet, z2mIeeeSet);

      if (e.domain === "climate") {
        room.climate.push(e);
        const curT = e.attributes && typeof e.attributes.current_temperature === "number" ? e.attributes.current_temperature : null;
        if (curT !== null && room.tempC === null) {
          // HA Nest might report in F or C depending on unit_system; normalize if > 45
          room.tempC = curT > 45 ? Number((((curT - 32) * 5) / 9).toFixed(1)) : curT;
        }
      } else if (e.domain === "camera") {
        room.cameras.push({
          name: e.friendlyName,
          entityId: e.entityId,
          source: "ha",
          state: e.state,
          snapshotUrl: `api/ha/camera/${encodeURIComponent(e.entityId)}`,
        });
      }

      if (!isZ2mDup && HA_CONTROLLABLE_DOMAINS.has(e.domain)) {
        const displayName = formatHaDisplayName(e, duplicateFriendlyCounts);
        const stPayload = buildHaEntityStatePayload(e);
        const dev = {
          id: `ha:${e.entityId}`,
          entityId: e.entityId,
          source: "ha",
          name: e.friendlyName,
          displayName,
          roomId,
          category: e.domain,
          type: "HA",
          deviceId: e.deviceId || null,
          deviceName: e.deviceName || null,
          manufacturer: e.manufacturer || "",
          modelId: e.model || "",
          integration: e.integration || null,
          description: e.entityId,
          availability: e.state === "unavailable" || e.state === "unknown" ? "offline" : "online",
          capabilities: buildHaDeviceCapabilities(e),
          criticalWarning: isCriticalDevice(e.entityId) || isCriticalDevice(e.friendlyName),
          state: stPayload,
        };
        room.devices.push(dev);
        if (e.deviceId) representedHaDeviceIds.add(e.deviceId);
        if (e.domain === "light") {
          room.lightsTotal += 1;
          if (e.state === "on") room.lightsOn += 1;
        } else if (e.domain === "switch") {
          room.switchesTotal += 1;
          if (e.state === "on") room.switchesOn += 1;
        } else if (e.domain === "lock") {
          const hs = String(e.state || "").toLowerCase();
          room.locks.push({
            name: e.friendlyName,
            entityId: e.entityId,
            source: "ha",
            locked: hs === "locked" ? true : hs === "unlocked" ? false : null,
            state: hs || "unknown",
            battery: e.attributes && typeof e.attributes.battery_level === "number" ? e.attributes.battery_level : null,
            linkquality: null,
          });
        }
      }
    }

    // Build summary of non-Z2M physical HA devices and add sensor-only HA devices (e.g., Hot tub water, meat probes, water filter)
    for (const dev of Array.isArray(ha.devices) ? ha.devices : []) {
      if (!dev || !dev.id) continue;
      if (dev.integration && HA_SKIP_DEVICE_INTEGRATIONS.has(dev.integration)) continue;
      if (/^(?:pocket cloud|zigbee2mqtt bridge)/i.test(dev.name || "")) continue;
      const devEntities = (dev.entityIds || []).map((eid) => haEntityById.get(eid)).filter(Boolean);
      const isMqttZ2m =
        dev.integration === "mqtt" &&
        (z2mNameNormSet.has(normEntitySlug(dev.name)) ||
          devEntities.some((e) => isZ2mDuplicateEntity(e, z2mNameNormSet, z2mIeeeSet)));
      if (isMqttZ2m) continue;
      const nonHousekeeping = devEntities.filter((e) => !isHousekeepingHaEntity(e));
      if (devEntities.length > 0 && nonHousekeeping.length === 0) continue;

      const primary =
        nonHousekeeping.find((e) => e.entityId === dev.primaryEntityId) ||
        nonHousekeeping.find((e) => HA_CONTROLLABLE_DOMAINS.has(e.domain)) ||
        nonHousekeeping[0] ||
        null;
      const roomId = resolveRoomIdForName(
        dev.name || (primary && primary.friendlyName) || dev.id,
        dev.areaName || (primary && primary.areaName) || null
      );
      const room = roomMap.get(roomId) || roomMap.get("utility");
      const mfr = String(dev.manufacturer || "").trim();
      const baseDevName = String(dev.name || (primary && primary.friendlyName) || dev.id).trim();
      const displayName =
        mfr && !baseDevName.toLowerCase().includes(mfr.toLowerCase()) ? `${mfr} ${baseDevName}` : baseDevName;

      const sensorState = {};
      for (const se of nonHousekeeping) {
        if (se.domain !== "sensor" && se.domain !== "binary_sensor") continue;
        const dc = se.attributes && se.attributes.device_class;
        const key = dc || normEntitySlug(se.friendlyName || se.entityId.split(".")[1]);
        const num = Number(se.state);
        if (se.state !== "unavailable" && se.state !== "unknown" && se.state !== "") {
          sensorState[key] = Number.isFinite(num) ? num : se.state;
        }
      }
      if (primary && primary.state) {
        sensorState.state = primary.state;
      }

      const devSummary = {
        id: dev.id,
        name: baseDevName,
        displayName,
        manufacturer: mfr,
        model: dev.model || "",
        integration: dev.integration || (primary && primary.integration) || null,
        areaId: dev.areaId || null,
        areaName: dev.areaName || null,
        roomId: room.id,
        primaryEntityId: primary ? primary.entityId : dev.primaryEntityId || null,
        domains: Array.from(new Set(nonHousekeeping.map((e) => e.domain))),
        entityIds: nonHousekeeping.map((e) => e.entityId),
        online: Boolean(dev.online),
        state: sensorState,
      };
      haDevices.push(devSummary);

      if (!representedHaDeviceIds.has(dev.id) && nonHousekeeping.length > 0 && !nonHousekeeping.some((e) => e.domain === "camera")) {
        room.devices.push({
          id: `ha-dev:${dev.id}`,
          entityId: devSummary.primaryEntityId,
          entityIds: devSummary.entityIds,
          source: "ha",
          name: baseDevName,
          displayName,
          roomId: room.id,
          category: "sensor",
          type: "HA",
          deviceId: dev.id,
          deviceName: baseDevName,
          manufacturer: mfr,
          modelId: dev.model || "",
          integration: devSummary.integration,
          description: `${devSummary.integration || "ha"} (${nonHousekeeping.length} entities)`,
          availability: devSummary.online ? "online" : "offline",
          capabilities: { hasSensor: true },
          criticalWarning: isCriticalDevice(baseDevName) || isCriticalDevice(devSummary.primaryEntityId),
          state: sensorState,
        });
      }
    }
  }

  // Merge BLE light bridges (e.g. Surplife Christmas Star on media-box-1)
  const bleLights = (mqtt && Array.isArray(mqtt.bleLights) ? mqtt.bleLights : []).map((ble) => {
    const roomId = ble.roomId || resolveRoomIdForName(ble.name || ble.id);
    const room = roomMap.get(roomId) || roomMap.get("sitting_room") || roomMap.get("utility");
    const isOff = ble.availability === "offline" || ble.online === false;
    const dev = {
      id: `ble-bridge:${ble.id}`,
      source: "ble-bridge",
      target: ble.id,
      name: ble.name || ble.id,
      roomId: room ? room.id : roomId,
      category: "light",
      type: "BLE-Bridge",
      manufacturer: "Surplife/Zengge",
      modelId: "BT SPI LED Controller",
      description: `BLE Bridge via ${ble.host || "cluster"}${ble.mac ? ` (${ble.mac})` : ""}`,
      host: ble.host || null,
      mac: ble.mac || null,
      availability: isOff ? "offline" : "online",
      bleConnected: ble.bleConnected !== false,
      rssi: typeof ble.rssi === "number" ? ble.rssi : null,
      effectList: Array.isArray(ble.effectList) ? ble.effectList : [],
      capabilities: { hasLight: true, hasBrightness: true, hasColor: true, hasEffect: true },
      criticalWarning: null,
      state: {
        state: String(ble.state || "OFF").toUpperCase(),
        brightness: typeof ble.brightness === "number" ? ble.brightness : 255,
        brightnessPct: typeof ble.brightnessPct === "number" ? ble.brightnessPct : null,
        color: ble.color || null,
        effect: ble.effect || null,
        speed: typeof ble.speed === "number" ? ble.speed : null,
      },
    };
    if (room) {
      room.devices.push(dev);
      room.lightsTotal += 1;
      if (dev.state.state === "ON") room.lightsOn += 1;
    }
    return dev;
  });

  // Merge Tuya local Wi-Fi bridges (e.g. SK20 Star Projector on node-hdm)
  const tuyaLights = (mqtt && Array.isArray(mqtt.tuyaLights) ? mqtt.tuyaLights : []).map((tuya) => {
    const roomId = tuya.roomId || resolveRoomIdForName(tuya.name || tuya.id);
    const room = roomMap.get(roomId) || roomMap.get("sitting_room") || roomMap.get("utility");
    const isOff = tuya.availability === "offline" || tuya.tuyaConnected === false || Boolean(tuya.needsLocalKey);
    const dev = {
      id: `tuya-bridge:${tuya.id}`,
      source: "tuya-bridge",
      target: tuya.id,
      name: tuya.name || tuya.id,
      roomId: room ? room.id : roomId,
      category: "light",
      type: "Tuya-Bridge",
      manufacturer: "Tuya",
      modelId: tuya.modelId || "SK20 Smart Star Projector",
      description: `Tuya v${tuya.version || "3.3"} Bridge via ${tuya.host || "cluster"}${tuya.ip ? ` (${tuya.ip})` : ""}`,
      host: tuya.host || null,
      ip: tuya.ip || null,
      gwId: tuya.gwId || null,
      availability: isOff ? "offline" : "online",
      tuyaConnected: tuya.tuyaConnected !== false,
      needsLocalKey: Boolean(tuya.needsLocalKey),
      statusDetail: tuya.statusDetail || null,
      effectList: Array.isArray(tuya.effectList) ? tuya.effectList : [],
      capabilities: {
        hasLight: true,
        hasBrightness: true,
        hasColor: true,
        hasEffect: true,
        hasLaser: true,
        hasNebula: true,
        hasRotationSpeed: true,
      },
      criticalWarning: null,
      state: {
        state: String(tuya.state || "OFF").toUpperCase(),
        brightness: typeof tuya.brightness === "number" ? tuya.brightness : 217,
        brightnessPct: typeof tuya.brightnessPct === "number" ? tuya.brightnessPct : 85,
        color: tuya.color || null,
        effect: tuya.effect || null,
        laser: typeof tuya.laser === "boolean" ? tuya.laser : true,
        nebula: typeof tuya.nebula === "boolean" ? tuya.nebula : true,
        laserBrightness: typeof tuya.laserBrightness === "number" ? tuya.laserBrightness : 65,
        rotationSpeed: typeof tuya.rotationSpeed === "number" ? tuya.rotationSpeed : 40,
      },
    };
    if (room) {
      room.devices.push(dev);
      room.lightsTotal += 1;
      if (dev.state.state === "ON") room.lightsOn += 1;
    }
    return dev;
  });

  // Merge Wyze Bridge Bulb Cam / Floodlight lights into rooms
  const wyzeSpotlightByCam = new Map();
  const wyzeLights = (wyzeBridge && Array.isArray(wyzeBridge.lights) ? wyzeBridge.lights : []).map((wl) => {
    const roomId = wl.roomId || resolveRoomIdForName(wl.name || wl.camera || wl.id);
    const room = roomMap.get(roomId) || roomMap.get("foyer") || roomMap.get("utility");
    const stateStr = String(wl.state || "OFF").toUpperCase() === "ON" ? "ON" : "OFF";
    const dev = {
      id: `wyze-bridge:${wl.id}`,
      source: "wyze-bridge",
      target: wl.id,
      camera: wl.camera || wl.id,
      name: wl.name || wl.id,
      roomId: room ? room.id : roomId,
      category: "light",
      type: "Wyze-Bridge",
      manufacturer: "Wyze",
      modelId: wl.modelName || wl.model || "Bulb Cam",
      description: `Wyze ${wl.modelName || wl.model || "Bulb Cam"} light via Wyze Bridge${wl.ip ? ` (${wl.ip})` : ""}`,
      ip: wl.ip || null,
      mac: wl.mac || null,
      availability: wl.online === false ? "offline" : "online",
      capabilities: {
        hasLight: true,
        hasBrightness: false,
        hasColorTemp: false,
        hasColor: false,
      },
      criticalWarning: null,
      state: {
        state: stateStr,
        lastUpdatedAt: wl.lastUpdatedAt || null,
      },
    };
    if (room) {
      room.devices.push(dev);
      room.lightsTotal += 1;
      if (stateStr === "ON") room.lightsOn += 1;
    }
    wyzeSpotlightByCam.set(String(wl.camera || wl.id).toLowerCase(), {
      supported: true,
      target: wl.id,
      name: dev.name,
      state: stateStr,
      online: wl.online !== false,
    });
    return dev;
  });

  // Merge Frigate cameras into rooms
  for (const cam of (frigate && frigate.cameras) || []) {
    const roomId = resolveRoomIdForName(cam.name);
    const room = roomMap.get(roomId) || roomMap.get("utility");
    const spot = cam.spotlight || wyzeSpotlightByCam.get(String(cam.name || "").toLowerCase()) || null;
    if (!room.cameras.some((c) => c.name === cam.name)) {
      room.cameras.push({
        name: cam.name,
        source: "frigate",
        state: cam.cameraFps > 0 ? "streaming" : "idle",
        fps: cam.cameraFps,
        detectEnabled: cam.detectEnabled,
        snapshotUrl: cam.snapshotUrl,
        streamUrl: cam.streamUrl || null,
        liveStreams: cam.liveStreams || [],
        ptz: cam.ptz || { supported: false, presets: [] },
        spotlight: spot,
      });
    }
  }

  const floorsOut = ctxFloors.map((fl) => ({
    ...fl,
    rooms: ctxRooms.filter((r) => r.floorId === fl.id).map((r) => roomMap.get(r.id)),
  }));

  // Aggregate KPIs
  let lightsOn = 0;
  let lightsTotal = 0;
  let totalPowerWatts = 0;
  let totalKwh = 0;
  const powerMeters = [];
  const indoorTemps = [];
  const indoorHums = [];
  let lowBatteryDevices = [];
  let weakLqiDevices = [];
  const locks = [];

  for (const wl of wyzeLights) {
    lightsTotal += 1;
    if (wl.state && wl.state.state === "ON") lightsOn += 1;
  }

  for (const dev of z2mDevices) {
    const st = dev.state || {};
    if (dev.category === "light") {
      lightsTotal += 1;
      if (st.state === "ON") lightsOn += 1;
    }
    if (dev.category === "lock") {
      const lkInfo = resolveLockInfo(dev, haSections.locks);
      locks.push({
        name: dev.name,
        roomId: dev.roomId,
        locked: lkInfo.locked,
        state: lkInfo.state,
        battery: st.battery ?? null,
        linkquality: st.linkquality ?? null,
      });
    }
    if (typeof st.power === "number") {
      totalPowerWatts += st.power;
      powerMeters.push({
        name: dev.name,
        roomId: dev.roomId,
        category: dev.category,
        state: st.state || "unknown",
        powerW: Number(st.power.toFixed(2)),
        voltageV: typeof st.voltage === "number" ? st.voltage : null,
        currentA: typeof st.current === "number" ? st.current : null,
        energyKwh: typeof st.energy === "number" ? Number(st.energy.toFixed(2)) : null,
        criticalWarning: dev.criticalWarning,
      });
    } else if (typeof st.energy === "number") {
      powerMeters.push({
        name: dev.name,
        roomId: dev.roomId,
        category: dev.category,
        state: st.state || "unknown",
        powerW: 0,
        voltageV: null,
        currentA: null,
        energyKwh: Number(st.energy.toFixed(2)),
        criticalWarning: dev.criticalWarning,
      });
    }
    if (typeof st.energy === "number") totalKwh += st.energy;

    if (typeof st.temperature === "number" && dev.roomId !== "shed" && !dev.name.toLowerCase().includes("button")) {
      indoorTemps.push(st.temperature);
    }
    if (typeof st.humidity === "number" && dev.roomId !== "shed") {
      indoorHums.push(st.humidity);
    }
    if (typeof st.battery === "number" && st.battery <= 20) {
      lowBatteryDevices.push({ name: dev.name, battery: st.battery, roomId: dev.roomId });
    }
    if (typeof st.linkquality === "number" && st.linkquality > 0 && st.linkquality < 40 && dev.type !== "Coordinator") {
      weakLqiDevices.push({ name: dev.name, lqi: st.linkquality, roomId: dev.roomId });
    }
  }

  // Add non-duplicate HA lights, BLE lights & HA locks to totals
  for (const r of roomMap.values()) {
    for (const d of r.devices) {
      if ((d.source === "ha" || d.source === "ble-bridge" || d.source === "tuya-bridge") && d.category === "light") {
        lightsTotal += 1;
        if (d.state.state === "ON") lightsOn += 1;
      } else if (d.source === "ha" && d.category === "lock") {
        const lk = (r.locks || []).find((x) => x.entityId === d.entityId);
        if (lk && !locks.some((x) => x.name === lk.name)) {
          locks.push({ ...lk, roomId: r.id });
        }
      }
    }
  }

  totalPowerWatts = Number(totalPowerWatts.toFixed(1));
  const estDailyKwh = Number(((totalPowerWatts * 24) / 1000).toFixed(2));
  const estMonthlyCostUsd = Number((estDailyKwh * 30 * rate).toFixed(2));

  const garagePlugName = hp.garagePlugName || "garage-door-plug";
  const zrp2Dev = z2mDevices.find((d) => d.name === garagePlugName);
  const zrp2Watts = zrp2Dev && zrp2Dev.state && typeof zrp2Dev.state.power === "number" ? zrp2Dev.state.power : null;
  const garageDoorState = computeGarageDoorState(zrp2Watts);

  const featuredRoomId = hp.featuredRoomId || "bedroom_2";
  const featuredRoomLabel = hp.featuredRoomLabel || "Bedroom 2";
  const featuredRoomCamName = hp.featuredRoomCamera || "";
  const featuredRoom = roomMap.get(featuredRoomId) || roomMap.get("bedroom_2") || null;
  const foyerMotion = z2mDevices.find((d) => d.name === "Foyer motion");
  const srDetection = z2mDevices.find((d) => d.name === (hp.sittingRoomPresenceSensor || "living-room-presence"));
  const freezerDev = z2mDevices.find((d) => d.name === "garage freezer power");
  const clusterPlugName = hp.clusterPowerPlug || "cluster-power";
  const zrp12Dev = z2mDevices.find((d) => d.name === clusterPlugName);

  // Live Diagnostics Engine
  const diagnostics = [];
  for (const lk of locks) {
    if (lk.locked === false) {
      diagnostics.push({
        id: `lock-${lk.name}`,
        severity: "warn",
        category: "Security",
        title: `${lk.name} is UNLOCKED`,
        detail: `Current state: ${lk.state}.`,
        fixHint: "Use Quick Action 'Lock All Doors' if unintended.",
      });
    }
  }

  if (freezerDev && freezerDev.state) {
    const fState = freezerDev.state.state;
    const fW = freezerDev.state.power;
    if (fState === "OFF") {
      diagnostics.push({
        id: "freezer-off",
        severity: "critical",
        category: "Appliances",
        title: "Garage Freezer Power Plug is OFF",
        detail: "garage freezer power outlet is currently switched OFF.",
        fixHint: "Turn garage freezer power back ON immediately.",
      });
    } else if (typeof fW === "number" && fW === 0) {
      diagnostics.push({
        id: "freezer-idle",
        severity: "info",
        category: "Appliances",
        title: "Garage Freezer compressor currently idle (0W)",
        detail: "Switch is ON; compressor is resting between cooling cycles.",
        fixHint: "Normal during defrost/idle cycle, watch if sustained >2h.",
      });
    }
  }

  if (frigate && frigate.reachable && frigate.mqttConfig) {
    const fHost = frigate.mqttConfig.host;
    const activeHost = mqtt && mqtt.activeHost;
    const mqNode = cluster && cluster.endpoints && cluster.endpoints.mosquitto && cluster.endpoints.mosquitto.nodeId;
    const serverNodeId = (site.nodes && site.nodes.server) || "server-1";
    const serverHostsList = Array.isArray(hp.serverHosts) ? hp.serverHosts : ["127.0.0.1", "localhost"];
    const serverActive = mqNode === serverNodeId || serverHostsList.includes(activeHost);
    const serverValidHosts = new Set(serverHostsList);
    const clusterValidHosts = new Set(Array.isArray(hp.clusterBrokerHosts) ? hp.clusterBrokerHosts : ["127.0.0.1", "localhost"]);
    const isMismatch = serverActive
      ? Boolean(fHost && fHost !== activeHost && !serverValidHosts.has(fHost))
      : (fHost === "mqtt" || Boolean(activeHost && fHost && fHost !== activeHost && !clusterValidHosts.has(fHost)));
    if (isMismatch) {
      diagnostics.push({
        id: "frigate-mqtt-mismatch",
        severity: "warn",
        category: "Frigate NVR",
        title: `Frigate MQTT points to '${fHost}' instead of active Mosquitto (${activeHost || "127.0.0.1"})`,
        detail: "Frigate MQTT config does not match the currently active Mosquitto broker, so Frigate MQTT events may not reach the bus.",
        fixHint: `Update frigate_config/config.yml mqtt.host to ${serverActive ? "127.0.0.1" : (activeHost || "127.0.0.1")} and restart Frigate.`,
      });
    }
    for (const cam of frigate.cameras || []) {
      if (!cam.detectEnabled) {
        diagnostics.push({
          id: `frigate-detect-off-${cam.name}`,
          severity: "info",
          category: "Frigate NVR",
          title: `Object detection disabled on '${cam.name}'`,
          detail: `Camera is streaming at ${cam.cameraFps} fps, but Coral object detection is paused.`,
          fixHint: "Enable detection in the Cameras tab if person/motion events are desired.",
        });
      }
      if (cam.cameraFps === 0) {
        diagnostics.push({
          id: `frigate-cam-down-${cam.name}`,
          severity: "warn",
          category: "Frigate NVR",
          title: `Camera '${cam.name}' reporting 0 FPS`,
          detail: "RTSP stream may be timing out or unreachable.",
          fixHint: "Check camera power/Wi-Fi and Frigate ffmpeg logs.",
        });
      }
    }
  }

  if (lowBatteryDevices.length > 0) {
    diagnostics.push({
      id: "z2m-low-battery",
      severity: "warn",
      category: "Zigbee Mesh",
      title: `${lowBatteryDevices.length} Zigbee device(s) have critical/low battery (<=20%)`,
      detail: lowBatteryDevices.map((d) => `${d.name} (${d.battery}%)`).join(", "),
      fixHint: "Replace coin cell batteries in listed remotes/buttons.",
    });
  }

  if (weakLqiDevices.length > 0) {
    diagnostics.push({
      id: "z2m-weak-lqi",
      severity: "info",
      category: "Zigbee Mesh",
      title: `${weakLqiDevices.length} Zigbee device(s) have weak signal (LQI < 40)`,
      detail: weakLqiDevices.map((d) => `${d.name} (LQI ${d.lqi})`).join(", "),
      fixHint: "Consider adding or relocating a Zigbee router plug nearby.",
    });
  }

  for (const r of roomMap.values()) {
    if (typeof r.humidity === "number" && r.humidity >= 62 && r.id !== "shed") {
      diagnostics.push({
        id: `humidity-${r.id}`,
        severity: "info",
        category: "Climate",
        title: `Elevated humidity in ${r.name} (${r.humidity}%)`,
        detail: "Humidity exceeds 62% comfort threshold.",
        fixHint: "Run ventilation fan or dehumidifier if occupied.",
      });
    }
  }

  if (featuredRoom && typeof featuredRoom.tempC === "number" && (featuredRoom.tempC < 18.5 || featuredRoom.tempC > 24)) {
    diagnostics.push({
      id: "featured-room-temp",
      severity: "warn",
      category: featuredRoomLabel,
      title: `${featuredRoomLabel} temperature out of 18.5–24°C comfort band (${featuredRoom.tempC}°C)`,
      detail: "Check HVAC or room heater/fan.",
      fixHint: "Inspect thermostat setpoint.",
    });
  }

  if (ha && !ha.authenticated) {
    diagnostics.push({
      id: "ha-token-needed",
      severity: ha.reachable ? "info" : "warn",
      category: "Home Assistant",
      title: ha.hasToken ? "Home Assistant authentication failed" : "Home Assistant Long-Lived Token not yet linked",
      detail: ha.hasToken
        ? ha.lastError || "Check HA_TOKEN validity."
        : "HA is online at " + ha.primaryUrl + ". Add a Long-Lived Access Token in Settings (⚙) to unlock climate, vehicles, appliances, Cast & HA automations.",
      fixHint: "Open Settings (⚙) -> paste Home Assistant Long-Lived Access Token.",
    });
  }

  if (mqtt && mqtt.noderedStatus && mqtt.noderedStatus !== "online") {
    diagnostics.push({
      id: "nodered-status",
      severity: "warn",
      category: "Automation",
      title: `Node-RED status is '${mqtt.noderedStatus}'`,
      detail: "Physical button toggles and garage door automation depend on Node-RED.",
      fixHint: "Verify Node-RED singleton on Pocket Cloud.",
    });
  }

  if (cluster && cluster.reachable && cluster.summary.onlineNodes < cluster.summary.totalNodes) {
    diagnostics.push({
      id: "cluster-node-offline",
      severity: "warn",
      category: "Pocket Cloud",
      title: `${cluster.summary.totalNodes - cluster.summary.onlineNodes} Pocket Cloud node(s) offline`,
      detail: `${cluster.summary.onlineNodes}/${cluster.summary.totalNodes} nodes online.`,
      fixHint: "Check Pocket Cloud Fleet / Guardian view.",
    });
  }

  const wifiOptimization = buildWifiOptimizationReport({
    pucks: (wifi && wifi.pucks) || [],
    upnp: (wifi && wifi.upnp) || null,
    upstream: (wifi && wifi.upstream) || null,
    cloud: (wifi && wifi.cloud) || null,
    clusterNodes: (cluster && cluster.nodes) || [],
    z2mBridgeInfo: mqtt ? mqtt.bridgeInfo : null,
    z2mDevices,
  });

  for (const adv of wifiOptimization.advisories || []) {
    if (adv.severity === "critical" || adv.severity === "warn") {
      diagnostics.push({
        id: adv.id,
        severity: adv.severity,
        category: "Wi-Fi Mesh",
        title: adv.title,
        detail: adv.detail,
        fixHint: (adv.steps && adv.steps[0]) || adv.impact,
      });
    }
  }

  const avgIndoorTempC = indoorTemps.length
    ? Number((indoorTemps.reduce((a, b) => a + b, 0) / indoorTemps.length).toFixed(1))
    : null;
  const avgIndoorHumidity = indoorHums.length
    ? Number((indoorHums.reduce((a, b) => a + b, 0) / indoorHums.length).toFixed(0))
    : null;

  const routerCount = z2mDevices.filter((d) => d.type === "Router").length;

  return {
    now: new Date().toISOString(),
    summary: {
      lightsOn,
      lightsTotal,
      totalPowerWatts,
      estDailyKwh,
      estMonthlyCostUsd,
      totalKwhRecorded: Number(totalKwh.toFixed(1)),
      locksLocked: locks.filter((l) => l.locked === true).length,
      locksUnknown: locks.filter((l) => l.locked === null).length,
      locksTotal: locks.length,
      avgIndoorTempC,
      avgIndoorHumidity,
      featuredTempC: featuredRoom ? featuredRoom.tempC : null,
      featuredHumidity: featuredRoom ? featuredRoom.humidity : null,
      foyerOccupancy: foyerMotion && foyerMotion.state ? Boolean(foyerMotion.state.occupancy) : null,
      sittingRoomPresence: srDetection && srDetection.state ? Boolean(srDetection.state.presence ?? srDetection.state.occupancy) : null,
      garageDoorState,
      garageDoorWatts: zrp2Watts,
      freezerWatts: freezerDev && freezerDev.state && typeof freezerDev.state.power === "number" ? freezerDev.state.power : null,
      clusterPlugWatts: zrp12Dev && zrp12Dev.state && typeof zrp12Dev.state.power === "number" ? zrp12Dev.state.power : null,
      z2mTotal: z2mDevices.length,
      z2mRouters: routerCount,
      z2mLowBattery: lowBatteryDevices.length,
      z2mWeakLqi: weakLqiDevices.length,
      haConnected: Boolean(ha && ha.authenticated),
      haReachable: Boolean(ha && ha.reachable),
      haEntityCount: ha ? ha.entityCount : 0,
      frigateReachable: Boolean(frigate && frigate.reachable),
      camerasCount: ((frigate && frigate.cameras) || []).length + haSections.cameras.length,
      clusterOnline: cluster ? cluster.summary.onlineNodes : 0,
      clusterTotal: cluster ? cluster.summary.totalNodes : 0,
      clusterPowerW: cluster ? cluster.summary.powerWatts : null,
      wifiReachable: Boolean(wifi && wifi.reachable),
      wifiPucksOnline: wifiOptimization.metrics.pucksOnline,
      wifiPucksTotal: wifiOptimization.metrics.pucksTotal,
      wifiHealthScore: wifiOptimization.healthScore,
      wifiDoubleNat: wifiOptimization.metrics.doubleNat,
      wifiPortMappings: wifiOptimization.metrics.portMappingsCount,
      wifiCloudLinked: Boolean(wifi && wifi.cloud && wifi.cloud.linked),
      alertsCount: diagnostics.filter((d) => d.severity !== "info").length,
      diagnosticsCount: diagnostics.length,
    },
    house: {
      floors: floorsOut,
      locks,
      garage: {
        doorState: garageDoorState,
        garageDoorWatts: zrp2Watts,
        freezerState: freezerDev && freezerDev.state ? freezerDev.state.state : null,
        freezerWatts: freezerDev && freezerDev.state ? freezerDev.state.power : null,
      },
      featuredRoom: {
        roomLabel: featuredRoomLabel,
        tempC: featuredRoom ? featuredRoom.tempC : null,
        humidity: featuredRoom ? featuredRoom.humidity : null,
        devices: featuredRoom ? featuredRoom.devices : [],
        camera: featuredRoomCamName ? (((frigate && frigate.cameras) || []).find((c) => c.name === featuredRoomCamName) || null) : null,
      },
    },
    zigbee: {
      connected: Boolean(mqtt && mqtt.connected),
      bridgeState: mqtt ? mqtt.bridgeState : "unknown",
      bridgeInfo: mqtt ? mqtt.bridgeInfo : null,
      devices: z2mDevices,
      groups: z2mGroups,
    },
    energy: {
      ratePerKwh: rate,
      totalPowerWatts,
      estDailyKwh,
      estMonthlyCostUsd,
      meters: powerMeters.sort((a, b) => b.powerW - a.powerW),
      clusterEnergy: cluster ? cluster.energy : null,
    },
    frigate: {
      ...(frigate || { reachable: false, cameras: [], detectors: [], events: [], reviews: [] }),
      fallbackUrl: config.frigateFallbackUrl || null,
    },
    homeAssistant: {
      reachable: Boolean(ha && ha.reachable),
      authenticated: Boolean(ha && ha.authenticated),
      hasToken: Boolean(ha && ha.hasToken),
      activeUrl: ha ? ha.activeUrl : config.haUrl,
      fallbackUrl: config.haFallbackUrl || null,
      lastError: ha ? ha.lastError : null,
      config: ha ? ha.config : null,
      areas: ha && Array.isArray(ha.areas) ? ha.areas : [],
      entityCount: ha ? ha.entityCount : 0,
      deviceCount: haDevices.length,
      byDomain: ha ? ha.byDomain : {},
      integrations: ha && Array.isArray(ha.integrations) ? ha.integrations : [],
      devices: haDevices,
      sections: haSections,
      logbook: ha ? ha.logbook : [],
    },
    cluster: cluster || { reachable: false, summary: {}, nodes: [] },
    wifi: {
      ...(wifi || { reachable: false, pucks: [], upnp: null, upstream: null, cloud: { linked: false } }),
      optimization: wifiOptimization,
    },
    diagnostics,
    ecosystem: {
      pillars: [
        {
          id: "mqtt",
          name: "Mosquitto MQTT",
          host: (cluster && cluster.endpoints && cluster.endpoints.mosquitto && cluster.endpoints.mosquitto.nodeId) || (site.nodes && site.nodes.mqttNode) || "node-1",
          address: `${mqtt ? mqtt.activeHost : config.mqttHost}:${config.mqttPort}`,
          online: Boolean(mqtt && mqtt.connected),
          detail: `${mqtt ? mqtt.messageCount : 0} msgs rx`,
          url: null,
        },
        {
          id: "z2m",
          name: "Zigbee2MQTT",
          host: (cluster && cluster.endpoints && cluster.endpoints.zigbee2mqtt && cluster.endpoints.zigbee2mqtt.nodeId) || (site.nodes && site.nodes.z2mNode) || "node-2",
          address: config.z2mUrl,
          online: Boolean(mqtt && mqtt.bridgeState === "online"),
          detail: `${z2mDevices.length} devices, ${z2mGroups.length} groups (ZStack3x0 Ch ${mqtt && mqtt.bridgeInfo ? mqtt.bridgeInfo.channel : 11})`,
          url: "/apps/zigbee2mqtt/",
        },
        {
          id: "ha",
          name: "Home Assistant",
          host: `${(site.nodes && site.nodes.server) || "server-1"} (Docker)`,
          address: ha ? ha.activeUrl : config.haUrl,
          online: Boolean(ha && ha.reachable),
          authenticated: Boolean(ha && ha.authenticated),
          detail: ha && ha.authenticated ? `${ha.entityCount} live entities (v${ha.config ? ha.config.version : "?"})` : "Reachable — link token for live entities",
          url: ha ? ha.activeUrl : config.haUrl,
          tailscaleUrl: config.haFallbackUrl || null,
        },
        {
          id: "frigate",
          name: "Frigate NVR",
          host: `${(site.nodes && site.nodes.server) || "server-1"} (Docker + Coral TPU)`,
          address: frigate ? frigate.activeUrl : config.frigateUrl,
          online: Boolean(frigate && frigate.reachable),
          detail: frigate && frigate.reachable ? `v${frigate.version || "?"} • ${((frigate.cameras || []).length)} cam(s)` : "Offline",
          url: frigate ? frigate.activeUrl : config.frigateUrl,
          tailscaleUrl: config.frigateFallbackUrl || null,
        },
        {
          id: "nodered",
          name: "Node-RED",
          host: (cluster && cluster.endpoints && cluster.endpoints.nodeRed && cluster.endpoints.nodeRed.nodeId) || (site.nodes && site.nodes.nodeRedNode) || "node-3",
          address: config.noderedUrl,
          online: mqtt ? mqtt.noderedStatus === "online" : false,
          detail: `LWT status: ${mqtt ? mqtt.noderedStatus : "unknown"} (smartHome project)`,
          url: "/apps/node-red/",
        },
        {
          id: "cluster",
          name: "Pocket Cloud",
          host: (cluster && cluster.haLeader) || "pocket-cloud.local",
          address: "http://pocket-cloud.local:8080/",
          online: Boolean(cluster && cluster.reachable),
          detail: cluster && cluster.reachable ? `${cluster.summary.onlineNodes}/${cluster.summary.totalNodes} nodes • ${cluster.summary.powerWatts ?? "?"}W` : "Offline",
          url: "/",
        },
        {
          id: "wifi",
          name: "Google Mesh WiFi",
          host: (wifi && wifi.rootIp) || (config && config.wifiRootIp) || "",
          address: (wifi && wifi.rootIp) || (config && config.wifiRootIp) ? `http://${(wifi && wifi.rootIp) || (config && config.wifiRootIp)}/` : null,
          online: Boolean(wifi && wifi.reachable),
          detail: wifi && wifi.reachable
            ? `${wifiOptimization.metrics.pucksOnline}/${wifiOptimization.metrics.pucksTotal} pucks • Score ${wifiOptimization.healthScore}/100${wifiOptimization.metrics.doubleNat ? " • Double NAT" : ""}`
            : "Offline",
          url: null,
        },
      ],
      integrations: haIntegrations,
      automations: houseAutomations,
    },
    media: mqtt && mqtt.media ? mqtt.media : { sessions: [], targets: [], recentProgress: [] },
    gamepad: mqtt && mqtt.gamepad ? mqtt.gamepad : { route: null, nodes: [] },
    bleLights,
    tuyaLights,
    wyzeLights,
    wyzeBridge: {
      reachable: Boolean(wyzeBridge && wyzeBridge.reachable),
      activeUrl: (wyzeBridge && wyzeBridge.activeUrl) || (config && config.wyzeBridgeUrl) || null,
      fallbackUrl: (config && config.wyzeBridgeFallbackUrl) || null,
      lightsCount: wyzeLights.length,
    },
    clusterApps: mqtt && Array.isArray(mqtt.clusterApps) ? mqtt.clusterApps : [],
    activity: mqtt ? mqtt.activity : [],
  };
}

module.exports = {
  FLOORS,
  ROOMS,
  ROOM_BY_ID,
  CRITICAL_DEVICES,
  DOOR_LOCK_NAMES,
  Z2M_EXACT_ROOM,
  HOUSE_LANDMARKS,
  HA_INTEGRATIONS_CATALOG,
  HOUSE_AUTOMATIONS_CATALOG,
  isCriticalDevice,
  computeGarageDoorState,
  resolveRoomIdForName,
  extractHaSections,
  buildUnifiedOverview,
};
