"use strict";

function createClusterClient({ url = "http://127.0.0.1:8080", onUpdate } = {}) {
  const baseUrl = String(url || "http://127.0.0.1:8080").replace(/\/+$/, "");

  let reachable = false;
  let lastPollAt = null;
  let lastError = null;
  let overview = null;
  let energy = null;
  let guardian = null;
  let pollTimer = null;
  let pollInFlight = false;

  async function refresh() {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const [ovRes, enRes, grdRes] = await Promise.all([
        fetch(`${baseUrl}/api/cluster/overview`, { signal: AbortSignal.timeout(5000) }),
        fetch(`${baseUrl}/api/energy`, { signal: AbortSignal.timeout(4000) }).catch(() => null),
        fetch(`${baseUrl}/api/guardian/status`, { signal: AbortSignal.timeout(4000) }).catch(() => null),
      ]);
      if (!ovRes.ok) throw new Error(`cluster-agent HTTP ${ovRes.status}`);
      overview = await ovRes.json();
      if (enRes && enRes.ok) energy = await enRes.json().catch(() => energy);
      if (grdRes && grdRes.ok) guardian = await grdRes.json().catch(() => guardian);
      reachable = true;
      lastError = null;
      lastPollAt = new Date().toISOString();
      if (typeof onUpdate === "function") onUpdate("cluster_refresh");
    } catch (err) {
      reachable = false;
      lastError = err.message;
    } finally {
      pollInFlight = false;
    }
  }

  function findActiveServiceHost(appNames) {
    const names = Array.isArray(appNames) ? appNames : [appNames];
    const apps = (overview && overview.apps) || [];
    for (const entry of apps) {
      if (!entry || (!names.includes(entry.name) && !names.includes(entry.containerName))) continue;
      if (!Array.isArray(entry.instances)) continue;
      const running = entry.instances.find((i) => i.online && i.state === "run");
      if (running) {
        return {
          nodeId: running.nodeId,
          lanIp: running.lanIp || null,
          tailscaleIp: running.tailscaleIp || null,
          port: entry.port || entry.webPort || null,
          directUrl: running.directUrl || entry.url || null,
          version: entry.version || null,
          runtime: entry.runtime || "hosted",
        };
      }
    }
    return null;
  }

  function getSnapshot() {
    const summary = (overview && overview.summary) || {};
    const nodes = (overview && overview.nodes) || [];
    const apps = (overview && overview.apps) || [];

    const endpoints = {
      mosquitto: findActiveServiceHost(["mosquitto", "mqtt"]),
      zigbee2mqtt: findActiveServiceHost(["zigbee2mqtt", "docker-zigbee2mqtt"]),
      nodeRed: findActiveServiceHost(["node-red", "docker-node-red"]),
      homeassistant: findActiveServiceHost("homeassistant"),
      frigate: findActiveServiceHost("frigate"),
      waymark: findActiveServiceHost("waymark"),
    };

    return {
      reachable,
      lastPollAt,
      lastError,
      haLeader: (overview && overview.ha && overview.ha.leaderNodeId) || null,
      haHostname: (overview && overview.haHostname) || "pocket-cloud.local",
      servedBy: (overview && overview.servedBy) || null,
      summary: {
        totalNodes: summary.totalNodes || 0,
        onlineNodes: summary.onlineNodes || 0,
        totalCores: summary.totalCores || 0,
        availRamMB: summary.availRamMB || 0,
        totalRamMB: summary.totalRamMB || 0,
        lowestBatteryPct: summary.lowestBatteryPct ?? null,
        maxTempC: summary.maxTempC ?? null,
        powerWatts: summary.powerWatts ?? (energy && energy.current ? energy.current.power : null),
        voltageV: summary.voltageV ?? (energy && energy.current ? energy.current.voltage : null),
        energyKwh: summary.energyKwh ?? (energy && energy.current ? energy.current.energy : null),
      },
      guardian: guardian
        ? {
            available: guardian.available !== false,
            mode: guardian.config && guardian.config.mode,
            mood: guardian.state && guardian.state.lastMood,
            lastRunAt: guardian.state && guardian.state.lastRunAt,
            lastSummary: guardian.state && guardian.state.lastSummary,
          }
        : null,
      energy: energy || null,
      endpoints,
      nodes: nodes.map((n) => ({
        nodeId: n.nodeId,
        platform: n.platform || "android",
        online: Boolean(n.online),
        lanIp: n.lanIp || null,
        tailscaleIp: n.tailscaleIp || null,
        roles: Array.isArray(n.roles) ? n.roles : [],
        wifi: n.wifi || null,
        batteryPct: n.battery && n.battery.percentage,
        tempC: n.battery && n.battery.temperature,
        loadPct: n.cpu && n.cpu.loadPct,
        availRamMB: n.mem && n.mem.availableMB,
        singletonServices: n.singletonServices || [],
      })),
      dockerContainers: apps
        .filter((a) => a && a.runtime === "docker")
        .map((a) => ({
          name: a.containerName || a.name,
          displayName: a.displayName || a.name,
          version: a.version || "latest",
          running: a.healthyInstances > 0,
          port: a.webPort || a.port || null,
          url: a.url || null,
        })),
    };
  }

  function start() {
    refresh().catch(() => {});
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      refresh().catch(() => {});
    }, 15000);
  }

  function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    start,
    stop,
    refresh,
    findActiveServiceHost,
    getSnapshot,
  };
}

module.exports = { createClusterClient };
