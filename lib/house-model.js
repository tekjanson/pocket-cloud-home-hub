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
  if (low.includes("sitting") || low.includes("living")) return "sitting_room";
  if (low.includes("office") || low.includes("workstation") || low.includes("pocket cloud")) return "office";
  if (low.includes("media room") || low.includes("theater")) return "media_room";
  if (low.includes("foyer") || low.includes("entry") || low.includes("front door") || low.includes("back door")) return "foyer";
  if (low.includes("downstairs bathroom")) return "downstairs_bathroom";
  if (low.includes("upstairs bathroom") || low.includes("bathroom")) return "upstairs_bathroom";
  if (/\bstairs?\b/.test(low) || low.includes("laundry") || low.includes("washer") || low.includes("dryer")) return "stairs";
  if (low.includes("garage") || low.includes("freezer")) return "garage";
  if (low.includes("basement") || low.includes("water_heater")) return "basement";
  if (low.includes("shed")) return "shed";
  if (low.includes("patio") || low.includes("outdoors")) return "patio";
  if (low.includes("grill")) return rooms.some((r) => r.id === "grill") ? "grill" : "patio";
  return "utility";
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
    vehicles: [],
    printer3d: [],
    appliances: [],
    cameras: [],
    locks: [],
    mediaPlayers: [],
    lights: [],
    switches: [],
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
    const low = eid.toLowerCase();
    const dom = e.domain;
    if (dom === "person") sections.persons.push(e);
    else if (dom === "weather") sections.weather.push(e);
    else if (dom === "climate") sections.climate.push(e);
    else if (dom === "camera") sections.cameras.push(e);
    else if (dom === "lock") sections.locks.push(e);
    else if (dom === "media_player") sections.mediaPlayers.push(e);
    else if (dom === "light") sections.lights.push(e);
    else if (dom === "switch") sections.switches.push(e);
    else if (dom === "automation") sections.automations.push(e);
    else if (dom === "scene") sections.scenes.push(e);
    else if (dom === "script") sections.scripts.push(e);
    else if (dom === "todo") sections.todos.push(e);
    else if (dom === "sensor" || dom === "binary_sensor") sections.sensors.push(e);

    if (vehicleKws.some((kw) => low.includes(String(kw).toLowerCase()))) {
      sections.vehicles.push(e);
    }
    if (printerKws.some((kw) => low.includes(String(kw).toLowerCase()))) {
      sections.printer3d.push(e);
    }
    if (
      low.includes("washer") ||
      low.includes("dryer") ||
      low.includes("water_filter") ||
      low.includes("water_heater") ||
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

function buildUnifiedOverview({ mqtt, ha, frigate, cluster, wifi, config }) {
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
    z2mDevices.map((d) => d.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, ""))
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

  // Merge non-duplicate HA entities into rooms when HA is authenticated
  if (ha && ha.authenticated && Array.isArray(ha.entities)) {
    for (const e of ha.entities) {
      const slug = e.entityId.includes(".") ? e.entityId.split(".")[1] : e.entityId;
      const roomId = resolveRoomIdForName(e.friendlyName || slug, e.areaName);
      const room = roomMap.get(roomId) || roomMap.get("utility");
      room.haEntities.push(e);

      const isZ2mDup = z2mNameNormSet.has(slug);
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
      } else if (!isZ2mDup && (e.domain === "light" || e.domain === "switch")) {
        const dev = {
          id: `ha:${e.entityId}`,
          entityId: e.entityId,
          source: "ha",
          name: e.friendlyName,
          roomId,
          category: e.domain,
          type: "HA",
          manufacturer: "",
          modelId: "",
          description: e.entityId,
          availability: e.state === "unavailable" ? "offline" : "online",
          capabilities: {
            hasLight: e.domain === "light",
            hasSwitch: e.domain === "switch",
            hasBrightness: Boolean(e.attributes && (e.attributes.brightness !== undefined || (e.attributes.supported_color_modes || []).length)),
            hasColor: Boolean(e.attributes && Array.isArray(e.attributes.supported_color_modes) && e.attributes.supported_color_modes.some((m) => ["rgb", "hs", "xy", "rgbw"].includes(m))),
          },
          criticalWarning: isCriticalDevice(e.entityId) || isCriticalDevice(e.friendlyName),
          state: {
            state: String(e.state || "").toUpperCase() === "ON" ? "ON" : "OFF",
            brightness: e.attributes && typeof e.attributes.brightness === "number" ? e.attributes.brightness : undefined,
          },
        };
        room.devices.push(dev);
        if (e.domain === "light") {
          room.lightsTotal += 1;
          if (e.state === "on") room.lightsOn += 1;
        } else {
          room.switchesTotal += 1;
          if (e.state === "on") room.switchesOn += 1;
        }
      }
    }
  }

  // Merge Frigate cameras into rooms
  for (const cam of (frigate && frigate.cameras) || []) {
    const roomId = resolveRoomIdForName(cam.name);
    const room = roomMap.get(roomId) || roomMap.get("utility");
    if (!room.cameras.some((c) => c.name === cam.name)) {
      room.cameras.push({
        name: cam.name,
        source: "frigate",
        state: cam.cameraFps > 0 ? "streaming" : "idle",
        fps: cam.cameraFps,
        detectEnabled: cam.detectEnabled,
        snapshotUrl: cam.snapshotUrl,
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

  // Add non-duplicate HA lights to totals
  for (const r of roomMap.values()) {
    for (const d of r.devices) {
      if (d.source === "ha" && d.category === "light") {
        lightsTotal += 1;
        if (d.state.state === "ON") lightsOn += 1;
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
      entityCount: ha ? ha.entityCount : 0,
      byDomain: ha ? ha.byDomain : {},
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
