"use strict";

const net = require("net");
const EventEmitter = require("events");
const { loadShared } = require("./shared-loader");

const { mqttWire } = loadShared("event-bus");
const { loadSiteConfig } = loadShared("app-kit");
const {
  encodeRemainingLength,
  encodeMqttString,
  buildConnectPacket,
  buildSubscribePacket,
  buildPublishPacket,
  buildPubackPacket,
  parsePacketsFromBuffer,
} = mqttWire;

function extractCapabilities(exposes) {
  const caps = {
    hasSwitch: false,
    hasLight: false,
    hasBrightness: false,
    hasColorTemp: false,
    hasColor: false,
    hasLock: false,
    hasPower: false,
    hasEnergy: false,
    hasTemp: false,
    hasHumidity: false,
    hasOccupancy: false,
    hasContact: false,
    hasBattery: false,
    hasAction: false,
    actions: [],
  };
  if (!Array.isArray(exposes)) return caps;

  const walk = (item) => {
    if (!item || typeof item !== "object") return;
    if (item.type === "light") caps.hasLight = true;
    if (item.type === "switch") caps.hasSwitch = true;
    if (item.type === "lock") caps.hasLock = true;
    if (Array.isArray(item.features)) {
      for (const f of item.features) walk(f);
    }
    const name = String(item.name || item.property || "").toLowerCase();
    if (name === "brightness") caps.hasBrightness = true;
    if (name === "color_temp") caps.hasColorTemp = true;
    if (name === "color_xy" || name === "color_hs" || item.type === "composite") {
      if (name.startsWith("color")) caps.hasColor = true;
    }
    if (name === "power") caps.hasPower = true;
    if (name === "energy") caps.hasEnergy = true;
    if (name === "temperature") caps.hasTemp = true;
    if (name === "humidity") caps.hasHumidity = true;
    if (name === "occupancy") caps.hasOccupancy = true;
    if (name === "contact") caps.hasContact = true;
    if (name === "battery") caps.hasBattery = true;
    if (name === "action") {
      caps.hasAction = true;
      if (Array.isArray(item.values)) {
        caps.actions = item.values.slice(0, 24);
      }
    }
  };
  for (const ex of exposes) walk(ex);
  return caps;
}

function summarizeStateDelta(deviceName, prev, next) {
  const parts = [];
  if (next.action) parts.push(`action=${next.action}`);
  if (next.state !== undefined && (!prev || prev.state !== next.state)) parts.push(`state=${next.state}`);
  if (next.lock_state !== undefined && (!prev || prev.lock_state !== next.lock_state)) parts.push(`lock=${next.lock_state}`);
  if (next.occupancy !== undefined && (!prev || prev.occupancy !== next.occupancy)) parts.push(`occ=${next.occupancy}`);
  if (next.contact !== undefined && (!prev || prev.contact !== next.contact)) parts.push(`contact=${next.contact}`);
  if (typeof next.power === "number" && (!prev || Math.abs((prev.power || 0) - next.power) >= 5)) {
    parts.push(`${next.power}W`);
  }
  if (typeof next.temperature === "number" && (!prev || Math.abs((prev.temperature || 0) - next.temperature) >= 0.3)) {
    parts.push(`${next.temperature}°C`);
  }
  if (!parts.length) return null;
  return `${deviceName}: ${parts.join(", ")}`;
}

function createMqttClient({ primaryHost, fallbackHost, port = 1883, nodeId = "home-hub", onUpdate } = {}) {
  const emitter = new EventEmitter();
  let hosts = buildHostList(primaryHost, fallbackHost);
  let activePort = port;
  let hostIdx = 0;
  let activeHost = hosts[0] || (loadSiteConfig().endpoints && loadSiteConfig().endpoints.mqttPrimaryHost) || "127.0.0.1";

  let socket = null;
  let rxBuf = Buffer.alloc(0);
  let connected = false;
  let stopped = false;
  let nextPacketId = 1;
  let reconnectDelayMs = 2000;
  let reconnectTimer = null;
  let pingTimer = null;
  let lastError = null;
  let connectedAt = null;
  let lastMessageAt = null;
  let messageCount = 0;

  // In-memory smart home stores
  const devicesByName = new Map();
  const devicesByIeee = new Map();
  const statesByName = new Map();
  const availabilityByName = new Map();
  const groupsByName = new Map();
  const haDiscoveryByKey = new Map();
  const clusterAppsByKey = new Map();
  const mediaSessionsById = new Map();
  const mediaTargetsById = new Map();
  const mediaProgressById = new Map();
  const mediaIntercomsById = new Map();
  const gamepadNodesById = new Map();
  const bleLightsById = new Map();
  const bleLightAvailById = new Map();
  const tuyaLightsById = new Map();
  const tuyaLightAvailById = new Map();
  let gamepadRoute = null;
  let gamepadMode = "auto";
  let bridgeInfo = null;
  let bridgeState = "unknown";
  let lastNetworkMap = null;
  let noderedStatus = "unknown";
  let frigateMqttCount = 0;
  let frigateMqttLastAt = null;
  const activityLog = [];

  function buildHostList(p, fb) {
    const out = [];
    for (const h of [p, fb]) {
      const clean = String(h || "").trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
    if (out.length) return out;
    const ep = (loadSiteConfig().endpoints) || {};
    const defList = [];
    for (const h of [ep.mqttPrimaryHost || "127.0.0.1", ep.mqttFallbackHost]) {
      const clean = String(h || "").trim();
      if (clean && !defList.includes(clean)) defList.push(clean);
    }
    return defList.length ? defList : ["127.0.0.1"];
  }

  function pushActivity(entry) {
    activityLog.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ts: new Date().toISOString(),
      ...entry,
    });
    if (activityLog.length > 150) activityLog.length = 150;
    emitter.emit("activity", activityLog[0]);
  }

  function notifyUpdate(kind, detail = null) {
    emitter.emit("update", { kind, detail });
    if (typeof onUpdate === "function") onUpdate(kind, detail);
  }

  function handlePublish(topic, message) {
    lastMessageAt = new Date().toISOString();
    messageCount += 1;

    if (topic === "zigbee2mqtt/bridge/devices") {
      try {
        const list = JSON.parse(message);
        if (Array.isArray(list)) {
          devicesByName.clear();
          devicesByIeee.clear();
          for (const d of list) {
            if (!d || !d.friendly_name) continue;
            const norm = {
              ieee: d.ieee_address || "",
              networkAddress: d.network_address !== undefined && d.network_address !== null ? Number(d.network_address) : null,
              friendlyName: d.friendly_name,
              type: d.type || "EndDevice",
              manufacturer: d.manufacturer || (d.definition && d.definition.vendor) || "",
              modelId: d.model_id || (d.definition && d.definition.model) || "",
              description: (d.definition && d.definition.description) || "",
              powerSource: d.power_source || "",
              disabled: Boolean(d.disabled),
              supported: d.supported !== false,
              capabilities: extractCapabilities(d.definition && d.definition.exposes),
            };
            devicesByName.set(norm.friendlyName, norm);
            if (norm.ieee) devicesByIeee.set(norm.ieee, norm);
          }
          notifyUpdate("z2m_devices", { count: devicesByName.size });
        }
      } catch {
        // ignore malformed json
      }
      return;
    }

    if (topic === "zigbee2mqtt/bridge/groups") {
      try {
        const list = JSON.parse(message);
        if (Array.isArray(list)) {
          groupsByName.clear();
          for (const g of list) {
            if (!g || !g.friendly_name) continue;
            const members = (g.members || []).map((m) => {
              const dev = devicesByIeee.get(m.ieee_address);
              return dev ? dev.friendlyName : m.ieee_address;
            });
            groupsByName.set(g.friendly_name, {
              id: g.id,
              friendlyName: g.friendly_name,
              members,
              memberCount: members.length,
              scenes: Array.isArray(g.scenes) ? g.scenes : [],
            });
          }
          notifyUpdate("z2m_groups", { count: groupsByName.size });
        }
      } catch {}
      return;
    }

    if (topic === "zigbee2mqtt/bridge/info") {
      try {
        const info = JSON.parse(message);
        bridgeInfo = {
          version: info.version || null,
          coordinator: info.coordinator || null,
          channel: info.network ? info.network.channel : null,
          panId: info.network ? info.network.pan_id : null,
          permitJoin: Boolean(info.permit_join),
          permitJoinEnd: info.permit_join_end || null,
          restartRequired: Boolean(info.restart_required),
        };
        notifyUpdate("z2m_info", bridgeInfo);
      } catch {}
      return;
    }

    if (topic === "zigbee2mqtt/bridge/state") {
      try {
        const parsed = JSON.parse(message);
        bridgeState = parsed && parsed.state ? String(parsed.state) : String(message).trim();
      } catch {
        bridgeState = String(message || "").trim() || "unknown";
      }
      notifyUpdate("z2m_state", bridgeState);
      return;
    }

    if (topic === "zigbee2mqtt/bridge/response/networkmap") {
      try {
        const parsed = JSON.parse(message);
        lastNetworkMap = {
          receivedAt: new Date().toISOString(),
          raw: parsed,
        };
        pushActivity({ source: "z2m", topic, device: "Mesh", summary: "Updated Zigbee mesh LQI network map" });
        notifyUpdate("z2m_networkmap", parsed);
      } catch {}
      return;
    }

    if (topic === "nodered/status") {
      noderedStatus = String(message || "").trim() || "unknown";
      pushActivity({ source: "node-red", topic, device: "Node-RED", summary: `Node-RED status: ${noderedStatus}` });
      notifyUpdate("nodered_status", noderedStatus);
      return;
    }

    if (topic.startsWith("frigate/")) {
      frigateMqttCount += 1;
      frigateMqttLastAt = new Date().toISOString();
      const short = topic.slice("frigate/".length);
      if (short === "events") {
        pushActivity({ source: "frigate", topic, device: "Frigate", summary: `Frigate event: ${message.slice(0, 120)}` });
      }
      notifyUpdate("frigate_mqtt", { topic });
      return;
    }

    if (topic.startsWith("pocketcloud/v1/")) {
      const rest = topic.slice("pocketcloud/v1/".length);
      if (rest.startsWith("apps/")) {
        const key = rest.slice("apps/".length);
        if (!message) {
          clusterAppsByKey.delete(key);
        } else {
          try {
            clusterAppsByKey.set(key, JSON.parse(message));
          } catch {}
        }
        notifyUpdate("cluster_app_status", { key });
        return;
      }
      if (rest.startsWith("media/sessions/")) {
        const sid = rest.slice("media/sessions/".length);
        if (!message) {
          mediaSessionsById.delete(sid);
        } else {
          try {
            mediaSessionsById.set(sid, JSON.parse(message));
          } catch {}
        }
        notifyUpdate("media_session", { sessionId: sid });
        return;
      }
      if (rest.startsWith("media/targets/")) {
        const tid = rest.slice("media/targets/".length);
        if (!message) {
          mediaTargetsById.delete(tid);
        } else {
          try {
            mediaTargetsById.set(tid, JSON.parse(message));
          } catch {}
        }
        notifyUpdate("media_target", { targetId: tid });
        return;
      }
      if (rest.startsWith("media/intercoms/")) {
        const cid = rest.slice("media/intercoms/".length);
        if (!message) {
          mediaIntercomsById.delete(cid);
        } else {
          try {
            mediaIntercomsById.set(cid, JSON.parse(message));
          } catch {}
        }
        notifyUpdate("media_intercom", { channelId: cid });
        return;
      }
      if (rest.startsWith("media/progress/")) {
        const hash = rest.slice("media/progress/".length);
        if (!message) {
          mediaProgressById.delete(hash);
        } else {
          try {
            mediaProgressById.set(hash, JSON.parse(message));
          } catch {}
        }
        notifyUpdate("media_progress", { hash });
        return;
      }
      if (rest.startsWith("gamepad/nodes/")) {
        const gid = rest.slice("gamepad/nodes/".length);
        if (!message) {
          gamepadNodesById.delete(gid);
        } else {
          try {
            gamepadNodesById.set(gid, JSON.parse(message));
          } catch {}
        }
        notifyUpdate("gamepad_state", { nodeId: gid });
        return;
      }
      if (rest === "gamepad/route") {
        if (!message) {
          gamepadRoute = null;
        } else {
          try {
            gamepadRoute = JSON.parse(message);
          } catch {}
        }
        notifyUpdate("gamepad_state", { route: gamepadRoute });
        return;
      }
      if (rest === "gamepad/mode") {
        if (message) {
          try {
            const parsed = JSON.parse(message);
            if (parsed && (parsed.mode === "auto" || parsed.mode === "manual")) {
              gamepadMode = parsed.mode;
            }
          } catch {}
        }
        notifyUpdate("gamepad_state", { mode: gamepadMode });
        return;
      }
      if (rest.startsWith("ble-lights/")) {
        const sub = rest.slice("ble-lights/".length);
        const slash = sub.indexOf("/");
        if (slash > 0) {
          const id = sub.slice(0, slash);
          const field = sub.slice(slash + 1);
          if (field === "availability") {
            let av = String(message || "").trim() || "offline";
            try {
              const parsed = JSON.parse(message);
              if (parsed && parsed.state) av = String(parsed.state);
            } catch {}
            bleLightAvailById.set(id, av);
            notifyUpdate("ble_light_state", { id, availability: av });
            return;
          }
          if (field === "state") {
            if (!message) {
              bleLightsById.delete(id);
            } else {
              try {
                const parsed = JSON.parse(message);
                if (parsed && typeof parsed === "object") {
                  const prev = bleLightsById.get(id) || null;
                  bleLightsById.set(id, { ...parsed, id: parsed.id || id, _ts: Date.now() });
                  if (!bleLightAvailById.has(id) && parsed.online !== false) {
                    bleLightAvailById.set(id, "online");
                  }
                  if (!prev || prev.state !== parsed.state || prev.effect !== parsed.effect) {
                    pushActivity({
                      source: "ble-bridge",
                      topic,
                      device: parsed.name || id,
                      summary: `${parsed.name || id}: state=${parsed.state || "?"}${parsed.effect ? `, effect=${parsed.effect}` : ""}`,
                    });
                  }
                }
              } catch {}
            }
            notifyUpdate("ble_light_state", { id });
            return;
          }
        }
        return;
      }
      if (rest.startsWith("tuya-lights/")) {
        const sub = rest.slice("tuya-lights/".length);
        const slash = sub.indexOf("/");
        if (slash > 0) {
          const id = sub.slice(0, slash);
          const field = sub.slice(slash + 1);
          if (field === "availability") {
            let av = String(message || "").trim() || "offline";
            try {
              const parsed = JSON.parse(message);
              if (parsed && parsed.state) av = String(parsed.state);
            } catch {}
            tuyaLightAvailById.set(id, av);
            notifyUpdate("tuya_light_state", { id, availability: av });
            return;
          }
          if (field === "state") {
            if (!message) {
              tuyaLightsById.delete(id);
            } else {
              try {
                const parsed = JSON.parse(message);
                if (parsed && typeof parsed === "object") {
                  const prev = tuyaLightsById.get(id) || null;
                  tuyaLightsById.set(id, { ...parsed, id: parsed.id || id, _ts: Date.now() });
                  if (!tuyaLightAvailById.has(id) && parsed.availability !== "offline") {
                    tuyaLightAvailById.set(id, "online");
                  }
                  if (!prev || prev.state !== parsed.state || prev.effect !== parsed.effect || prev.tuyaConnected !== parsed.tuyaConnected) {
                    pushActivity({
                      source: "tuya-bridge",
                      topic,
                      device: parsed.name || id,
                      summary: `${parsed.name || id}: state=${parsed.state || "?"}${parsed.effect ? `, effect=${parsed.effect}` : ""}`,
                    });
                  }
                }
              } catch {}
            }
            notifyUpdate("tuya_light_state", { id });
            return;
          }
        }
        return;
      }
      if (rest.startsWith("events/")) {
        try {
          const env = JSON.parse(message);
          pushActivity({
            source: env.app || "cluster",
            topic,
            device: env.targetId || env.app || "cluster",
            summary: env.summary || `${env.domain}.${env.type}`,
          });
          notifyUpdate("pocketcloud_event", env);
        } catch {}
        return;
      }
      return;
    }

    if (topic.startsWith("homeassistant/")) {
      const parts = topic.split("/");
      if (parts.length >= 4 && parts[parts.length - 1] === "config") {
        const domain = parts[1];
        const objectId = parts.slice(2, -1).join("/");
        if (!message) {
          haDiscoveryByKey.delete(`${domain}/${objectId}`);
        } else {
          try {
            const cfg = JSON.parse(message);
            haDiscoveryByKey.set(`${domain}/${objectId}`, {
              domain,
              objectId,
              name: cfg.name || cfg.device?.name || objectId,
              deviceName: cfg.device?.name || "",
              stateTopic: cfg.state_topic || cfg.stat_t || "",
            });
          } catch {}
        }
      }
      return;
    }

    if (topic.startsWith("zigbee2mqtt/")) {
      const rest = topic.slice("zigbee2mqtt/".length);
      if (rest.startsWith("bridge/")) return;
      if (rest.endsWith("/availability")) {
        const name = rest.slice(0, -"/availability".length);
        let av = String(message || "").trim();
        try {
          const parsed = JSON.parse(message);
          if (parsed && parsed.state) av = String(parsed.state);
        } catch {}
        availabilityByName.set(name, av);
        return;
      }
      if (rest.endsWith("/get") || rest.endsWith("/set")) return;

      try {
        const payload = JSON.parse(message);
        if (payload && typeof payload === "object") {
          const prev = statesByName.get(rest) || null;
          const merged = { ...(prev || {}), ...payload, _ts: Date.now() };
          statesByName.set(rest, merged);
          if (!availabilityByName.has(rest)) availabilityByName.set(rest, "online");
          const delta = summarizeStateDelta(rest, prev, payload);
          if (delta) {
            pushActivity({
              source: "z2m",
              topic,
              device: rest,
              summary: delta,
            });
          }
          notifyUpdate("z2m_device_state", { name: rest, state: merged });
        }
      } catch {
        // non-json payload
      }
    }
  }

  function clearTimers() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function disconnectSocket() {
    connected = false;
    clearTimers();
    if (socket) {
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {}
      socket = null;
    }
    rxBuf = Buffer.alloc(0);
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    hostIdx = (hostIdx + 1) % hosts.length;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(20000, Math.round(reconnectDelayMs * 1.5));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (stopped) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    disconnectSocket();
    activeHost = hosts[hostIdx] || hosts[0];

    const cid = `home-hub-${String(nodeId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16)}-${Math.floor(Math.random() * 10000)}`;
    const s = net.createConnection({ host: activeHost, port: activePort, timeout: 8000 }, () => {
      try {
        s.setTimeout(0);
        s.write(buildConnectPacket(cid, 30));
        pingTimer = setInterval(() => {
          if (socket && !socket.destroyed && connected) {
            try {
              socket.write(Buffer.from([0xc0, 0x00]));
            } catch {}
          }
        }, 25000);
      } catch (err) {
        lastError = err.message;
      }
    });
    socket = s;

    s.on("data", (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      const parsed = parsePacketsFromBuffer(rxBuf);
      rxBuf = parsed.remainder;
      if (parsed.error) {
        lastError = parsed.error;
        try {
          s.destroy();
        } catch {}
        return;
      }
      for (const pkt of parsed.packets) {
        if (pkt.type === "connack") {
          if (pkt.returnCode === 0) {
            connected = true;
            connectedAt = new Date().toISOString();
            reconnectDelayMs = 2000;
            lastError = null;
            const pid = (nextPacketId++ & 0xffff) || 1;
            try {
              s.write(
                buildSubscribePacket(pid, [
                  "zigbee2mqtt/bridge/devices",
                  "zigbee2mqtt/bridge/groups",
                  "zigbee2mqtt/bridge/info",
                  "zigbee2mqtt/bridge/state",
                  "zigbee2mqtt/bridge/response/networkmap",
                  "zigbee2mqtt/+",
                  "zigbee2mqtt/+/availability",
                  "nodered/status",
                  "frigate/events",
                  "frigate/available",
                  "homeassistant/+/+/config",
                  "homeassistant/+/+/+/config",
                  "pocketcloud/v1/apps/+/+/status",
                  "pocketcloud/v1/media/sessions/+",
                  "pocketcloud/v1/media/targets/+",
                  "pocketcloud/v1/media/intercoms/+",
                  "pocketcloud/v1/media/progress/+",
                  "pocketcloud/v1/gamepad/nodes/+",
                  "pocketcloud/v1/gamepad/route",
                  "pocketcloud/v1/gamepad/mode",
                  "pocketcloud/v1/ble-lights/+/state",
                  "pocketcloud/v1/ble-lights/+/availability",
                  "pocketcloud/v1/tuya-lights/+/state",
                  "pocketcloud/v1/tuya-lights/+/availability",
                  "pocketcloud/v1/events/#",
                ])
              );
            } catch (err) {
              lastError = err.message;
            }
            pushActivity({ source: "mqtt", topic: "$SYS", device: activeHost, summary: `Connected to MQTT ${activeHost}:${activePort}` });
            notifyUpdate("mqtt_connected", { host: activeHost, port: activePort });
          } else {
            lastError = `MQTT CONNACK code ${pkt.returnCode}`;
            try {
              s.destroy();
            } catch {}
          }
        } else if (pkt.type === "publish") {
          if (pkt.qos === 1 && pkt.packetId !== null && socket && !socket.destroyed) {
            try {
              socket.write(buildPubackPacket(pkt.packetId));
            } catch {}
          }
          handlePublish(pkt.topic, pkt.message);
        }
      }
    });

    s.on("timeout", () => {
      lastError = `MQTT connect timeout (${activeHost}:${activePort})`;
      try {
        s.destroy();
      } catch {}
    });

    s.on("error", (err) => {
      lastError = `${activeHost}: ${err.message}`;
    });

    s.on("close", () => {
      const wasConnected = connected;
      connected = false;
      clearTimers();
      if (socket === s) socket = null;
      if (wasConnected) {
        notifyUpdate("mqtt_disconnected", { host: activeHost });
      }
      scheduleReconnect();
    });
  }

  function publish(topic, payload, opts = {}) {
    if (!connected || !socket || socket.destroyed) {
      return { ok: false, error: "MQTT client not connected" };
    }
    try {
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      socket.write(buildPublishPacket(topic, body, opts));
      pushActivity({
        source: "control",
        topic,
        device: topic.split("/")[1] || topic,
        summary: `TX ${topic} -> ${body.slice(0, 140)}`,
      });
      return { ok: true, topic, payload: body };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  function setZ2m(target, payload) {
    return publish(`zigbee2mqtt/${target}/set`, payload);
  }

  function getZ2m(target, payload = { state: "" }) {
    return publish(`zigbee2mqtt/${target}/get`, payload);
  }

  function bridgeRequest(endpoint, payload) {
    return publish(`zigbee2mqtt/bridge/request/${endpoint}`, payload);
  }

  function requestNetworkMap({ type = "raw", routes = false } = {}) {
    return bridgeRequest("networkmap", { type, routes });
  }

  function sendMediaCommand({ scope, action, params = {} }) {
    const cleanScope = String(scope || "").trim();
    const cleanAction = String(action || "").trim();
    if (!cleanScope || !cleanAction) {
      return { ok: false, error: "Missing media command scope or action" };
    }
    return publish(`pocketcloud/v1/cmd/media/${cleanScope}/${cleanAction}`, {
      action: cleanAction,
      params,
      sentAt: new Date().toISOString(),
    });
  }

  function sendGamepadCommand({ action = "route", params = {} }) {
    const cleanAction = String(action || "route").trim();
    if (!cleanAction) {
      return { ok: false, error: "Missing gamepad command action" };
    }
    return publish(`pocketcloud/v1/cmd/gamepad/${cleanAction}`, {
      action: cleanAction,
      params,
      sentAt: new Date().toISOString(),
    });
  }

  function setBleLight(targetId, payload) {
    const cleanId = String(targetId || "").trim();
    if (!cleanId) {
      return { ok: false, error: "Missing BLE light id" };
    }
    return publish(`pocketcloud/v1/ble-lights/${cleanId}/set`, payload);
  }

  function setTuyaLight(targetId, payload) {
    const cleanId = String(targetId || "").trim();
    if (!cleanId) {
      return { ok: false, error: "Missing Tuya light id" };
    }
    return publish(`pocketcloud/v1/tuya-lights/${cleanId}/set`, payload);
  }

  function updateHost(newPrimary, newFallback, newPort) {
    const nextHosts = buildHostList(newPrimary, newFallback);
    const nextPort = newPort || activePort;
    if (nextHosts.join(",") === hosts.join(",") && nextPort === activePort) return;
    hosts = nextHosts;
    activePort = nextPort;
    hostIdx = 0;
    reconnectDelayMs = 2000;
    if (!stopped) connect();
  }

  function getSnapshot() {
    const devices = [];
    for (const dev of devicesByName.values()) {
      devices.push({
        ...dev,
        state: statesByName.get(dev.friendlyName) || {},
        availability: availabilityByName.get(dev.friendlyName) || (dev.type === "Coordinator" ? bridgeState : "unknown"),
      });
    }
    const groups = [];
    for (const grp of groupsByName.values()) {
      groups.push({
        ...grp,
        state: statesByName.get(grp.friendlyName) || {},
        availability: availabilityByName.get(grp.friendlyName) || "unknown",
      });
    }
    const recentProgress = Array.from(mediaProgressById.values())
      .filter((r) => r && !r.completed && (r.positionSec || 0) >= 10)
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
      .slice(0, 16);
    return {
      connected,
      activeHost,
      port: activePort,
      hosts,
      connectedAt,
      lastMessageAt,
      messageCount,
      lastError,
      bridgeState,
      bridgeInfo,
      networkMap: lastNetworkMap,
      noderedStatus,
      frigateMqttCount,
      frigateMqttLastAt,
      haDiscoveryCount: haDiscoveryByKey.size,
      devices,
      groups,
      clusterApps: Array.from(clusterAppsByKey.values()),
      media: {
        sessions: Array.from(mediaSessionsById.values()),
        targets: Array.from(mediaTargetsById.values()),
        intercoms: Array.from(mediaIntercomsById.values()),
        recentProgress,
      },
      gamepad: {
        mode: gamepadMode,
        route: gamepadRoute,
        nodes: Array.from(gamepadNodesById.values()),
      },
      bleLights: Array.from(bleLightsById.values()).map((d) => ({
        ...d,
        availability: bleLightAvailById.get(d.id) || (d.online === false ? "offline" : "online"),
      })),
      tuyaLights: Array.from(tuyaLightsById.values()).map((d) => ({
        ...d,
        availability: tuyaLightAvailById.get(d.id) || d.availability || "online",
      })),
      activity: activityLog.slice(0, 80),
    };
  }

  function start() {
    stopped = false;
    connect();
  }

  function stop() {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    disconnectSocket();
  }

  return {
    start,
    stop,
    publish,
    setZ2m,
    getZ2m,
    bridgeRequest,
    requestNetworkMap,
    sendMediaCommand,
    sendGamepadCommand,
    setBleLight,
    setTuyaLight,
    updateHost,
    getSnapshot,
    handlePublish,
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
  };
}

module.exports = {
  encodeRemainingLength,
  encodeMqttString,
  buildConnectPacket,
  buildSubscribePacket,
  buildPublishPacket,
  buildPubackPacket,
  parsePacketsFromBuffer,
  extractCapabilities,
  createMqttClient,
};
