"use strict";

/**
 * Google Mesh WiFi (GALE / BREEZE / Nest) + UPnP IGDv2 + Home RF Optimization Engine.
 * Zero-dependency CommonJS module for Home Hub & Pocket Cloud.
 */

const { loadShared } = require("./shared-loader");
const { loadSiteConfig } = loadShared("app-kit");

const DEFAULT_PUCK_HINTS = Object.freeze({});

function getSitePuckHints() {
  const site = loadSiteConfig();
  return (site && site.wifiPuckHints && typeof site.wifiPuckHints === "object") ? site.wifiPuckHints : {};
}

const DEFAULT_GOOGLE_OAUTH_CLIENT_ID = "936475272427.apps.googleusercontent.com";
const UINT32_MAX = 4294967295;

function isPrivateIpv4(ip) {
  const s = String(ip || "").trim();
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true;
  return false;
}

function normalizeBssid(bssid) {
  const s = String(bssid || "").trim().toLowerCase();
  if (!s || s === "02:00:00:00:00:00" || s === "00:00:00:00:00:00") return null;
  return s;
}

function matchPuckByBssid(bssid, pucks = []) {
  const norm = normalizeBssid(bssid);
  if (!norm) return null;
  const prefix16 = norm.slice(0, 16); // e.g. "02:00:00:00:01:0"
  const prefix14 = norm.slice(0, 14); // first 5 octets e.g. "02:00:00:00:01"

  for (const p of pucks) {
    if (!p) continue;
    const hint = (p.bssidPrefix || "").trim().toLowerCase();
    if (hint && (norm.startsWith(hint) || prefix16 === hint.slice(0, 16))) {
      return p;
    }
  }
  for (const p of pucks) {
    if (!p) continue;
    const hint = (p.bssidPrefix || "").trim().toLowerCase();
    if (hint && hint.length >= 14 && prefix14 === hint.slice(0, 14)) {
      return p;
    }
  }
  return null;
}

function parseUpnpTag(xml, tagName) {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`, "i");
  const m = String(xml || "").match(re);
  return m ? m[1].trim() : null;
}

function parseUpnpRootDesc(xml) {
  const text = String(xml || "");
  if (!text) return null;
  const friendlyName = parseUpnpTag(text, "friendlyName");
  const modelName = parseUpnpTag(text, "modelName");

  const extractControl = (svcPattern) => {
    const re = new RegExp(`<serviceType>([^<]*${svcPattern}[^<]*)<\\/serviceType>[\\s\\S]*?<controlURL>([^<]+)<\\/controlURL>`, "i");
    const m = text.match(re);
    return m ? { serviceType: m[1].trim(), controlUrl: m[2].trim() } : null;
  };

  const wanCfg = extractControl("WANCommonInterfaceConfig:1");
  const wanIp = extractControl("WANIPConnection:2") || extractControl("WANIPConnection:1");

  return {
    friendlyName: friendlyName || "Google Wifi",
    modelName: modelName || "OnHub",
    wanCfgControlUrl: wanCfg ? wanCfg.controlUrl : null,
    wanCfgServiceType: wanCfg ? wanCfg.serviceType : "urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1",
    wanIpControlUrl: wanIp ? wanIp.controlUrl : null,
    wanIpServiceType: wanIp ? wanIp.serviceType : "urn:schemas-upnp-org:service:WANIPConnection:2",
  };
}

function freqMhzToBand(freq) {
  const f = Number(freq);
  if (!Number.isFinite(f) || f <= 0) return "wired/unknown";
  if (f >= 4900) return "5GHz";
  if (f >= 2400 && f <= 2500) return "2.4GHz";
  return "other";
}

function zigbeeToOverlappingWifiChannels(zbChan) {
  const ch = Number(zbChan);
  if (!Number.isFinite(ch)) return [];
  if (ch >= 11 && ch <= 14) return [1];
  if (ch === 15) return [1, 6];
  if (ch >= 16 && ch <= 19) return [6];
  if (ch === 20) return [6, 11];
  if (ch >= 21 && ch <= 24) return [11];
  return []; // 25, 26 are largely clear of US WiFi 1/6/11
}

function buildWifiOptimizationReport({
  pucks = [],
  upnp = null,
  upstream = null,
  cloud = null,
  clusterNodes = [],
  z2mBridgeInfo = null,
  z2mDevices = [],
} = {}) {
  const list = Array.isArray(pucks) ? pucks : [];
  const onlinePucks = list.filter((p) => p && p.online);
  const rootPuck = onlinePucks.find((p) => p.groupRole === "root") || list.find((p) => p && p.groupRole === "root") || list[0] || null;
  const leafPucks = list.filter((p) => p && p.groupRole === "leaf");
  const wiredLeafPucks = leafPucks.filter((p) => p.ethernetLink === true);
  const offlinePucks = list.filter((p) => p && !p.online);
  const blockingUpdatePucks = onlinePucks.filter((p) => Number(p.blockingUpdate || 0) > 0);
  const longUptimePucks = onlinePucks.filter((p) => Number(p.uptimeSec || 0) > 60 * 86400);

  const wanIp =
    (upnp && upnp.externalIp) ||
    (rootPuck && rootPuck.wanLocalIp) ||
    null;
  const upstreamGateway = (rootPuck && rootPuck.gatewayIp) || null;
  const dnsServers = (rootPuck && Array.isArray(rootPuck.dnsServers) ? rootPuck.dnsServers : []);
  const dnsMode = (rootPuck && rootPuck.dnsMode) || null;
  const wanOnline = rootPuck ? rootPuck.wanOnline !== false : Boolean(upnp && upnp.connectionStatus === "Connected");

  const doubleNat = Boolean(wanIp && isPrivateIpv4(wanIp));
  const dnsExtraHop = Boolean(
    dnsMode === "automatic" &&
    dnsServers.length > 0 &&
    dnsServers.every((d) => isPrivateIpv4(d)) &&
    (!upstreamGateway || dnsServers.includes(upstreamGateway))
  );
  const wirelessBackhaulOnly = leafPucks.length > 0 && wiredLeafPucks.length === 0;

  const portMappings = (upnp && Array.isArray(upnp.portMappings)) ? upnp.portMappings : [];
  const tailscaleMappingsCount = portMappings.filter((m) => /nat-pmp|tailscale/i.test(String(m.description || ""))).length;

  const zbChannel = z2mBridgeInfo && z2mBridgeInfo.channel ? Number(z2mBridgeInfo.channel) : 11;
  const overlappingWifiChans = zigbeeToOverlappingWifiChannels(zbChannel);
  const rootChan24 = rootPuck && rootPuck.chan24 ? Number(rootPuck.chan24) : null;
  const pucksOnOverlapping24 = onlinePucks.filter((p) => p.chan24 && overlappingWifiChans.includes(Number(p.chan24)));
  const wifiZigbeeCollision = Boolean(
    overlappingWifiChans.length > 0 &&
    ((rootChan24 && overlappingWifiChans.includes(rootChan24)) || pucksOnOverlapping24.length > 0)
  );

  const clusterAttachments = (Array.isArray(clusterNodes) ? clusterNodes : []).map((n) => {
    const w = n && n.wifi && typeof n.wifi === "object" ? n.wifi : null;
    const bssid = w && w.bssid ? normalizeBssid(w.bssid) : null;
    const freq = w && Number.isFinite(Number(w.frequency_mhz)) ? Number(w.frequency_mhz) : null;
    const band = freqMhzToBand(freq);
    const rssi = w && Number.isFinite(Number(w.rssi)) ? Number(w.rssi) : null;
    const linkSpeedMbps = w && Number.isFinite(Number(w.link_speed_mbps)) ? Number(w.link_speed_mbps) : null;
    const matchedPuck = bssid ? matchPuckByBssid(bssid, list) : null;

    let status = "unknown";
    if (!n.online) status = "offline";
    else if (rssi !== null && rssi < -72) status = "weak";
    else if (band === "2.4GHz") status = "suboptimal";
    else if (band === "5GHz" && (rssi === null || rssi >= -70)) status = "optimal";
    else if (n.lanIp) status = "wired_or_hidden";

    return {
      nodeId: n.nodeId,
      platform: n.platform || "android",
      lanIp: n.lanIp || null,
      online: Boolean(n.online),
      ssid: w && w.ssid && w.ssid !== "<unknown ssid>" ? w.ssid : null,
      bssid,
      frequencyMhz: freq,
      band,
      rssi,
      linkSpeedMbps,
      puckIp: matchedPuck ? matchedPuck.ip : null,
      puckName: matchedPuck ? matchedPuck.name : null,
      status,
    };
  });

  const wifiNodes = clusterAttachments.filter((a) => a.online && a.rssi !== null);
  const nodesOn5Ghz = wifiNodes.filter((a) => a.band === "5GHz");
  const nodesOn24Ghz = wifiNodes.filter((a) => a.band === "2.4GHz");
  const weakClusterNodes = wifiNodes.filter((a) => a.rssi < -70);
  const avgClusterRssi = wifiNodes.length
    ? Number((wifiNodes.reduce((sum, a) => sum + a.rssi, 0) / wifiNodes.length).toFixed(1))
    : null;

  // Check if all WiFi-reporting cluster nodes crowd onto one puck while leaves exist
  const puckAttachmentCounts = new Map();
  for (const a of wifiNodes) {
    if (a.puckIp) puckAttachmentCounts.set(a.puckIp, (puckAttachmentCounts.get(a.puckIp) || 0) + 1);
  }
  const maxPuckCount = puckAttachmentCounts.size ? Math.max(...puckAttachmentCounts.values()) : 0;
  const crowdedSinglePuck = wifiNodes.length >= 4 && leafPucks.length > 0 && maxPuckCount >= Math.ceil(wifiNodes.length * 0.8);

  // Scoring
  let score = 100;
  const advisories = [];

  if (offlinePucks.length > 0) {
    score -= offlinePucks.length * 18;
    advisories.push({
      id: "wifi-pucks-offline",
      severity: "critical",
      category: "Availability",
      title: `${offlinePucks.length} Google WiFi puck(s) unreachable`,
      impact: "Loss of mesh coverage & wired leaf bridges",
      detail: `Offline puck IP(s): ${offlinePucks.map((p) => `${p.name} (${p.ip})`).join(", ")}.`,
      steps: [
        "Verify USB-C power on the offline puck(s) and check LED color (pulsing orange = lost mesh link).",
        "Click 'Scan LAN for Pucks' in case DHCP reassigned the leaf IP.",
      ],
    });
  }

  if (list.length > 0 && !wanOnline) {
    score -= 25;
    advisories.push({
      id: "wifi-wan-down",
      severity: "critical",
      category: "WAN",
      title: "Google WiFi root reports WAN offline",
      impact: "No internet / cloud / remote Tailscale connectivity",
      detail: "Root puck reports wan.online = false.",
      steps: [
        `Check Ethernet link between Root (${rootPuck ? rootPuck.ip : "root puck"}) WAN port and upstream gateway (${upstreamGateway || "upstream gateway"}).`,
      ],
    });
  }

  if (wifiZigbeeCollision) {
    score -= 10;
    const overlapDesc = pucksOnOverlapping24.map((p) => `${p.name} (${p.ip}, 2.4GHz Ch ${p.chan24})`).join(", ");
    const site = loadSiteConfig();
    const z2mHost = (site.nodes && site.nodes.z2mNode) || "Zigbee coordinator node";
    const ssidLabel = (site && site.wifiSsid) ? `'${site.wifiSsid}'` : "your 5 GHz SSID";
    advisories.push({
      id: "wifi-zigbee-rf-overlap",
      severity: "warn",
      category: "RF Coexistence",
      title: `2.4 GHz Wi-Fi overlaps Zigbee2MQTT Channel ${zbChannel}`,
      impact: "Elevated Zigbee packet retries, delayed motion/switch triggers & LQI noise",
      detail: `Zigbee Channel ${zbChannel} overlaps 2.4 GHz Wi-Fi channel(s) ${overlappingWifiChans.join(", ")}. Active pucks on those channels: ${overlapDesc || "root puck"}. Mesh pucks overlap 2.4 GHz Ch 1, 6 & 11.`,
      steps: [
        `Keep the ZStack3x0 Zigbee coordinator & ${z2mHost} at least 6 ft (2 m) away from the Google WiFi Root puck.`,
        `Ensure Smart Plugs / Android nodes use 5 GHz (${ssidLabel}) rather than a 2.4 GHz IoT SSID where possible.`,
        "Long-term cleanest RF fix: migrate Zigbee2MQTT to Channel 25 (between Wi-Fi 11 and upper band edge) — requires re-pairing Zigbee devices, so only schedule during maintenance.",
      ],
    });
  }

  if (doubleNat) {
    score -= 12;
    advisories.push({
      id: "wifi-double-nat",
      severity: "warn",
      category: "Routing & NAT",
      title: `Double NAT detected (${wanIp} behind ${upstreamGateway || "upstream router"})`,
      impact: `Extra NAT hop, split subnets (upstream vs mesh LAN), & indirect Tailscale NAT-PMP (${tailscaleMappingsCount} active mappings)`,
      detail: `Root puck WAN IP is private (${wanIp}) behind upstream gateway (${upstreamGateway || "gateway"}). Google WiFi cannot run Bridge Mode without disabling mesh.`,
      steps: [
        "Do NOT put Google WiFi into Bridge Mode — Google WiFi disables mesh routing in Bridge Mode.",
        `On upstream gateway (${upstreamGateway || "gateway"}), assign a DHCP reservation for ${wanIp} and enable DMZ (or forward UDP 41641 + Tailscale ports) to ${wanIp} so Tailscale nodes achieve direct connections.`,
        "Or place upstream/ISP gateway into IP Passthrough / Bridge mode so Google WiFi receives the public IP directly.",
      ],
    });
  }

  if (wirelessBackhaulOnly) {
    score -= 10;
    const bridgingLeaves = leafPucks.filter((p) => p.lan0Link === true).map((p) => `${p.name} (${p.ip})`);
    advisories.push({
      id: "wifi-wireless-backhaul",
      severity: "warn",
      category: "Mesh Backhaul",
      title: `All ${leafPucks.length} mesh leaves rely on wireless 5 GHz backhaul (Ch 149)`,
      impact: "5 GHz airtime is halved per hop; Root lan0 port is unused",
      detail: `Root (${rootPuck ? rootPuck.ip : "root puck"}) lan0Link is false.${bridgingLeaves.length ? ` Leaves ${bridgingLeaves.join(", ")} have active wired clients on lan0 riding wireless mesh backhaul.` : ""}`,
      steps: [
        `Connect an unmanaged Gigabit switch to Root (${rootPuck ? rootPuck.ip : "root puck"}) LAN port (lan0).`,
        "Run Cat5e/Cat6 (or MoCA 2.5 coax) from that switch to leaf WAN ports — Google WiFi auto-detects wired backhaul and frees 5 GHz Ch 149 strictly for client traffic.",
      ],
    });
  }

  if (dnsExtraHop) {
    score -= 5;
    advisories.push({
      id: "wifi-dns-extra-hop",
      severity: "info",
      category: "DNS Latency",
      title: `Automatic DNS chains through upstream gateway (${dnsServers.join(", ")})`,
      impact: "Adds extra DNS hop across Double NAT",
      detail: `Google WiFi DNS mode is 'automatic' pointing to ${dnsServers.join(", ")}.`,
      steps: [
        "In Google Home App → Wi-Fi → Settings → Advanced Networking → DNS, switch from Automatic to Custom (e.g., 1.1.1.1 / 9.9.9.9, or a local AdGuard/Pi-hole on Pocket Cloud).",
      ],
    });
  }

  if (weakClusterNodes.length > 0) {
    score -= Math.min(12, weakClusterNodes.length * 4);
    advisories.push({
      id: "wifi-weak-cluster-rssi",
      severity: "warn",
      category: "Cluster Wi-Fi",
      title: `${weakClusterNodes.length} cluster node(s) have weak Wi-Fi signal (< -70 dBm)`,
      impact: "Higher SSH/MQTT/mDNS latency and dropped WebSocket streams",
      detail: weakClusterNodes.map((n) => `${n.nodeId}: ${n.rssi} dBm (${n.band})`).join(", "),
      steps: [
        "Move affected node closer to a Google WiFi puck or place a leaf puck nearer that room.",
      ],
    });
  }

  if (nodesOn24Ghz.length > 0) {
    score -= Math.min(8, nodesOn24Ghz.length * 3);
    advisories.push({
      id: "wifi-cluster-24ghz",
      severity: "warn",
      category: "Cluster Wi-Fi",
      title: `${nodesOn24Ghz.length} cluster node(s) are on 2.4 GHz instead of 5 GHz`,
      impact: "Lower throughput and higher interference with Zigbee / BLE",
      detail: nodesOn24Ghz.map((n) => `${n.nodeId} (${n.frequencyMhz} MHz, ${n.rssi} dBm)`).join(", "),
      steps: [
        "Forget the 2.4 GHz IoT SSID on cluster compute nodes and keep them on the main 5 GHz mesh SSID.",
      ],
    });
  }

  if (crowdedSinglePuck) {
    advisories.push({
      id: "wifi-single-puck-concentration",
      severity: "info",
      category: "Cluster Wi-Fi",
      title: `${maxPuckCount}/${wifiNodes.length} Wi-Fi cluster nodes share one puck`,
      impact: "Concentrated airtime contention on a single AP radio",
      detail: "All reporting Pocket Cloud phones are clustered near the same Google WiFi puck (expected if racked together; wire Root lan0 -> switch if moving heavy host traffic).",
      steps: [
        "Keep heavy host traffic on wired Ethernet into the switch off Root lan0.",
      ],
    });
  }

  if (blockingUpdatePucks.length > 0 || longUptimePucks.length > 0) {
    score -= 3;
    const parts = [];
    if (blockingUpdatePucks.length) {
      parts.push(`blockingUpdate=1 on ${blockingUpdatePucks.map((p) => `${p.name} (${p.ip})`).join(", ")}`);
    }
    if (longUptimePucks.length) {
      parts.push(`uptime > 60d (${longUptimePucks.map((p) => `${p.name}: ${Math.round(p.uptimeSec / 86400)}d`).join(", ")})`);
    }
    advisories.push({
      id: "wifi-puck-maintenance",
      severity: "info",
      category: "Maintenance",
      title: "Mesh puck firmware / uptime maintenance notice",
      impact: "Stale NAT states or pending firmware sync across mesh",
      detail: parts.join(" • "),
      steps: [
        "During a low-usage window, run a mesh restart from the Google Home app (or link Google Cloud token to trigger from Home Hub).",
      ],
    });
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = score >= 90 ? "A" : score >= 78 ? "B" : score >= 65 ? "C" : score >= 50 ? "D" : "F";

  // 100% Pipeline Fallback Readiness (Safe Canary Puck, dual-homed bridge, upstream probe, rollout stages)
  const sortedLeavesForCanary = leafPucks
    .filter((p) => p.online && p.lan0Link === false && p.ethernetLink === false)
    .map((p) => ({
      puck: p,
      attachedCount: puckAttachmentCounts.get(p.ip) || 0,
    }))
    .sort((a, b) => a.attachedCount - b.attachedCount);
  const site = loadSiteConfig();
  const serverNodeId = (site.nodes && site.nodes.server) || "server-1";
  const safeCanary = sortedLeavesForCanary.length ? sortedLeavesForCanary[0].puck : null;
  const dualHomedNode = (Array.isArray(clusterNodes) ? clusterNodes : []).find(
    (n) => n && n.online && (n.nodeId === serverNodeId || n.upstreamIp)
  ) || null;
  const upstreamReachable = Boolean(upstream && upstream.reachable);

  const fallbackReadiness = {
    safeCanaryPuck: safeCanary
      ? {
          ip: safeCanary.ip,
          name: safeCanary.name,
          attachedClusterNodes: puckAttachmentCounts.get(safeCanary.ip) || 0,
          lan0Link: Boolean(safeCanary.lan0Link),
          reason: "Online leaf with unused Ethernet port (lan0=false) and minimal/zero cluster attachment",
        }
      : null,
    dualHomedBridgeNode: dualHomedNode
      ? {
          nodeId: dualHomedNode.nodeId,
          lanIp: dualHomedNode.lanIp || null,
          upstreamIp: dualHomedNode.upstreamIp || (site.endpoints && site.endpoints.upstreamIp) || null,
          tailscaleIp: dualHomedNode.tailscaleIp || null,
        }
      : null,
    upstreamReachable,
    upstreamIp: (upstream && upstream.ip) || upstreamGateway || null,
    upstreamLatencyMs: upstream && typeof upstream.latencyMs === "number" ? upstream.latencyMs : null,
    upstreamDetectedOs: (upstream && upstream.detectedOs) || null,
    stages: [
      {
        stage: 1,
        name: "Telemetry & Baseline Harness",
        status: list.length > 0 && onlinePucks.length > 0 ? "ready" : "pending",
        detail: "Live puck status, UPnP IGDv2 NAT-PMP, cluster RF audit & ./scripts/wifi-pipeline-ctl.sh baseline/verify.",
      },
      {
        stage: 2,
        name: "FriendlyWrt SQM/DNS/NAT Optimization (120s Auto-Revert)",
        status: upstreamReachable ? "ready" : "blocked",
        detail: "Backup via sysupgrade, arm 120s dead-man's switch, optimize FriendlyWrt DNS/SQM/DMZ for Tailscale & verify.",
      },
      {
        stage: 3,
        name: "Canary OpenWrt / Flat Mesh",
        status: safeCanary ? "ready" : "hold",
        detail: safeCanary
          ? `Spare canary leaf ${safeCanary.ip} (${safeCanary.name}) can be tested independently without touching root ${rootPuck ? rootPuck.ip : "root puck"}.`
          : "No idle leaf without lan0 link currently detected.",
      },
    ],
  };

  return {
    healthScore: score,
    grade,
    metrics: {
      pucksOnline: onlinePucks.length,
      pucksTotal: list.length,
      leafCount: leafPucks.length,
      wiredLeafCount: wiredLeafPucks.length,
      wirelessBackhaulOnly,
      doubleNat,
      wanOnline,
      wanIp,
      upstreamGateway,
      upstreamReachable,
      upstreamLatencyMs: fallbackReadiness.upstreamLatencyMs,
      dnsServers,
      dnsMode,
      dnsExtraHop,
      portMappingsCount: portMappings.length,
      tailscaleMappingsCount,
      zigbeeChannel: zbChannel,
      z2mDeviceCount: Array.isArray(z2mDevices) ? z2mDevices.length : 0,
      overlappingWifiChans,
      wifiZigbeeCollision,
      clusterNodesOnWifi: wifiNodes.length,
      clusterNodesOn5Ghz: nodesOn5Ghz.length,
      clusterNodesOn24Ghz: nodesOn24Ghz.length,
      weakClusterNodes: weakClusterNodes.length,
      avgClusterRssi,
      blockingUpdatePucks: blockingUpdatePucks.length,
    },
    upstream: upstream ? { ...upstream } : null,
    fallbackReadiness,
    clusterAttachments,
    advisories,
  };
}

function createGoogleWifiClient({
  rootIp = (loadSiteConfig().endpoints && loadSiteConfig().endpoints.wifiRootIp) || "",
  puckIps = Object.keys(getSitePuckHints()),
  puckMeta = {},
  refreshToken = "",
  pollIntervalMs = 30000,
  upnpPort = 5000,
  statusPort = 80,
  probeUpstream = true,
  cloudApiBase = "https://googlehomefoyer-pa.googleapis.com",
  oauthTokenUrl = "https://oauth2.googleapis.com/token",
  oauthClientId = DEFAULT_GOOGLE_OAUTH_CLIENT_ID,
  fetchImpl = null,
  onUpdate = null,
} = {}) {
  const doFetch = (...args) => {
    const fn = fetchImpl || global.fetch;
    if (typeof fn !== "function") {
      return Promise.reject(new Error("fetch is not available"));
    }
    return fn(...args);
  };

  let cfgRootIp = String(rootIp || "").trim();
  let cfgPuckIps = normalizePuckIpList(puckIps, cfgRootIp);
  let cfgPuckMeta = puckMeta && typeof puckMeta === "object" ? { ...puckMeta } : {};
  let cfgRefreshToken = String(refreshToken || "").trim();

  let reachable = false;
  let lastPollAt = null;
  let lastError = null;
  let pucks = [];
  let upnp = null;
  let upstream = null;
  let prevPacketSample = null;
  let cloud = {
    linked: Boolean(cfgRefreshToken),
    reachable: false,
    lastPollAt: null,
    lastError: null,
    groupId: null,
    groupName: null,
    stations: [],
    wanSpeedResult: null,
    meshSpeedResults: [],
  };
  let cachedAccessToken = null;
  let cachedAccessTokenExpMs = 0;

  let pollTimer = null;
  let pollInFlight = false;

  function normalizePuckIpList(list, root) {
    const out = [];
    if (root && !out.includes(root)) out.push(root);
    for (const ip of Array.isArray(list) ? list : []) {
      const s = String(ip || "").trim();
      if (s && !out.includes(s)) out.push(s);
    }
    return out;
  }

  async function fetchPuckStatus(ip, timeoutMs = 2500) {
    const hint = DEFAULT_PUCK_HINTS[ip] || {};
    const meta = (cfgPuckMeta && cfgPuckMeta[ip]) || {};
    const url = `http://${ip}:${statusPort}/api/v1/status`;
    try {
      const res = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const sys = data.system || {};
      const sw = data.software || {};
      const wan = data.wan || {};
      const dns = data.dns || {};
      return {
        ip,
        online: true,
        name: meta.name || hint.name || (sys.groupRole === "root" ? "Root Router" : `Mesh Leaf (${ip})`),
        roomId: meta.roomId !== undefined ? meta.roomId : null,
        bssidPrefix: meta.bssidPrefix || hint.bssidPrefix || null,
        chan24: meta.chan24 || hint.chan24 || null,
        chan5: meta.chan5 || hint.chan5 || null,
        groupRole: sys.groupRole || (ip === cfgRootIp ? "root" : "leaf"),
        modelId: sys.modelId || "BREEZE",
        hardwareId: sys.hardwareId || null,
        softwareVersion: sw.softwareVersion || null,
        updateChannel: sw.updateChannel || null,
        updateRequired: Boolean(sw.updateRequired),
        blockingUpdate: Number(sw.blockingUpdate || 0),
        uptimeSec: Number(sys.uptime || 0),
        lan0Link: Boolean(sys.lan0Link),
        ethernetLink: Boolean(wan.ethernetLink),
        ledAnimation: sys.ledAnimation || null,
        ledIntensity: typeof sys.ledIntensity === "number" ? sys.ledIntensity : null,
        wanOnline: wan.online !== false,
        wanLocalIp: wan.localIpAddress || null,
        gatewayIp: wan.gatewayIpAddress || null,
        dnsMode: dns.mode || null,
        dnsServers: Array.isArray(dns.servers) ? dns.servers : [],
        lastError: null,
      };
    } catch (err) {
      return {
        ip,
        online: false,
        name: meta.name || hint.name || (ip === cfgRootIp ? "Root Router" : `Mesh Leaf (${ip})`),
        roomId: meta.roomId !== undefined ? meta.roomId : null,
        bssidPrefix: meta.bssidPrefix || hint.bssidPrefix || null,
        chan24: meta.chan24 || hint.chan24 || null,
        chan5: meta.chan5 || hint.chan5 || null,
        groupRole: ip === cfgRootIp ? "root" : "leaf",
        modelId: null,
        hardwareId: null,
        softwareVersion: null,
        updateChannel: null,
        updateRequired: false,
        blockingUpdate: 0,
        uptimeSec: 0,
        lan0Link: false,
        ethernetLink: false,
        ledAnimation: null,
        ledIntensity: null,
        wanOnline: false,
        wanLocalIp: null,
        gatewayIp: null,
        dnsMode: null,
        dnsServers: [],
        lastError: err.message,
      };
    }
  }

  async function soapCall(controlUrl, serviceType, action, innerXml = "", timeoutMs = 2500) {
    const cleanCtrl = controlUrl.startsWith("/") ? controlUrl : `/${controlUrl}`;
    const envelope =
      `<?xml version="1.0"?>` +
      `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
      `<s:Body><u:${action} xmlns:u="${serviceType}">${innerXml}</u:${action}></s:Body></s:Envelope>`;
    const res = await doFetch(`http://${cfgRootIp}:${upnpPort}${cleanCtrl}`, {
      method: "POST",
      headers: {
        "Content-Type": 'text/xml; charset="utf-8"',
        SOAPAction: `"${serviceType}#${action}"`,
      },
      body: envelope,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  }

  async function fetchUpnpIgd() {
    try {
      const descRes = await doFetch(`http://${cfgRootIp}:${upnpPort}/rootDesc.xml`, {
        signal: AbortSignal.timeout(2500),
      });
      if (!descRes.ok) throw new Error(`UPnP HTTP ${descRes.status}`);
      const descXml = await descRes.text();
      const desc = parseUpnpRootDesc(descXml);
      if (!desc || (!desc.wanCfgControlUrl && !desc.wanIpControlUrl)) {
        throw new Error("UPnP IGD services missing");
      }

      const out = {
        reachable: true,
        friendlyName: desc.friendlyName,
        modelName: desc.modelName,
        wanAccessType: null,
        maxUpBps: null,
        maxDownBps: null,
        physicalLinkStatus: null,
        connectionStatus: null,
        uptimeSec: null,
        externalIp: null,
        totalBytesSent: null,
        totalBytesReceived: null,
        byteCountersSaturated: false,
        totalPacketsSent: null,
        totalPacketsReceived: null,
        txPps: null,
        rxPps: null,
        portMappings: [],
      };

      if (desc.wanCfgControlUrl) {
        const [linkR, bSentR, bRecvR, pSentR, pRecvR] = await Promise.all([
          soapCall(desc.wanCfgControlUrl, desc.wanCfgServiceType, "GetCommonLinkProperties").catch(() => null),
          soapCall(desc.wanCfgControlUrl, desc.wanCfgServiceType, "GetTotalBytesSent").catch(() => null),
          soapCall(desc.wanCfgControlUrl, desc.wanCfgServiceType, "GetTotalBytesReceived").catch(() => null),
          soapCall(desc.wanCfgControlUrl, desc.wanCfgServiceType, "GetTotalPacketsSent").catch(() => null),
          soapCall(desc.wanCfgControlUrl, desc.wanCfgServiceType, "GetTotalPacketsReceived").catch(() => null),
        ]);
        if (linkR && linkR.ok) {
          out.wanAccessType = parseUpnpTag(linkR.text, "NewWANAccessType");
          out.maxUpBps = Number(parseUpnpTag(linkR.text, "NewLayer1UpstreamMaxBitRate")) || null;
          out.maxDownBps = Number(parseUpnpTag(linkR.text, "NewLayer1DownstreamMaxBitRate")) || null;
          out.physicalLinkStatus = parseUpnpTag(linkR.text, "NewPhysicalLinkStatus");
        }
        if (bSentR && bSentR.ok) out.totalBytesSent = Number(parseUpnpTag(bSentR.text, "NewTotalBytesSent"));
        if (bRecvR && bRecvR.ok) out.totalBytesReceived = Number(parseUpnpTag(bRecvR.text, "NewTotalBytesReceived"));
        if (
          (Number.isFinite(out.totalBytesSent) && out.totalBytesSent >= UINT32_MAX) ||
          (Number.isFinite(out.totalBytesReceived) && out.totalBytesReceived >= UINT32_MAX)
        ) {
          out.byteCountersSaturated = true;
        }
        if (pSentR && pSentR.ok) out.totalPacketsSent = Number(parseUpnpTag(pSentR.text, "NewTotalPacketsSent"));
        if (pRecvR && pRecvR.ok) out.totalPacketsReceived = Number(parseUpnpTag(pRecvR.text, "NewTotalPacketsReceived"));

        const nowMs = Date.now();
        if (
          prevPacketSample &&
          Number.isFinite(out.totalPacketsSent) &&
          Number.isFinite(out.totalPacketsReceived)
        ) {
          const dtSec = (nowMs - prevPacketSample.atMs) / 1000;
          if (dtSec >= 1) {
            const dTx = out.totalPacketsSent - prevPacketSample.tx;
            const dRx = out.totalPacketsReceived - prevPacketSample.rx;
            if (dTx >= 0) out.txPps = Number((dTx / dtSec).toFixed(1));
            if (dRx >= 0) out.rxPps = Number((dRx / dtSec).toFixed(1));
          }
        }
        if (Number.isFinite(out.totalPacketsSent) && Number.isFinite(out.totalPacketsReceived)) {
          prevPacketSample = { atMs: nowMs, tx: out.totalPacketsSent, rx: out.totalPacketsReceived };
        }
      }

      if (desc.wanIpControlUrl) {
        const [stR, ipR] = await Promise.all([
          soapCall(desc.wanIpControlUrl, desc.wanIpServiceType, "GetStatusInfo").catch(() => null),
          soapCall(desc.wanIpControlUrl, desc.wanIpServiceType, "GetExternalIPAddress").catch(() => null),
        ]);
        if (stR && stR.ok) {
          out.connectionStatus = parseUpnpTag(stR.text, "NewConnectionStatus");
          out.uptimeSec = Number(parseUpnpTag(stR.text, "NewUptime")) || null;
        }
        if (ipR && ipR.ok) {
          out.externalIp = parseUpnpTag(ipR.text, "NewExternalIPAddress");
        }

        for (let idx = 0; idx < 64; idx++) {
          const pmR = await soapCall(
            desc.wanIpControlUrl,
            desc.wanIpServiceType,
            "GetGenericPortMappingEntry",
            `<NewPortMappingIndex>${idx}</NewPortMappingIndex>`
          ).catch(() => null);
          if (!pmR || !pmR.ok) break;
          out.portMappings.push({
            externalPort: Number(parseUpnpTag(pmR.text, "NewExternalPort")) || null,
            protocol: parseUpnpTag(pmR.text, "NewProtocol"),
            internalPort: Number(parseUpnpTag(pmR.text, "NewInternalPort")) || null,
            internalClient: parseUpnpTag(pmR.text, "NewInternalClient"),
            enabled: parseUpnpTag(pmR.text, "NewEnabled") === "1",
            description: parseUpnpTag(pmR.text, "NewPortMappingDescription"),
            leaseDurationSec: Number(parseUpnpTag(pmR.text, "NewLeaseDuration")) || 0,
          });
        }
      }

      return out;
    } catch (err) {
      return {
        reachable: false,
        lastError: err.message,
        portMappings: [],
      };
    }
  }

  async function getCloudAccessToken() {
    if (!cfgRefreshToken) return null;
    if (cachedAccessToken && Date.now() < cachedAccessTokenExpMs - 60000) {
      return cachedAccessToken;
    }
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: cfgRefreshToken,
      client_id: oauthClientId,
    });
    const res = await doFetch(oauthTokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: AbortSignal.timeout(5000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      throw new Error(json.error_description || json.error || `OAuth HTTP ${res.status}`);
    }
    cachedAccessToken = json.access_token;
    cachedAccessTokenExpMs = Date.now() + (Number(json.expires_in || 3600) * 1000);
    return cachedAccessToken;
  }

  async function refreshCloud() {
    if (!cfgRefreshToken) {
      cloud = {
        linked: false,
        reachable: false,
        lastPollAt: null,
        lastError: null,
        groupId: null,
        groupName: null,
        stations: [],
        wanSpeedResult: null,
        meshSpeedResults: [],
      };
      return;
    }
    try {
      const tok = await getCloudAccessToken();
      const res = await doFetch(`${cloudApiBase}/v2/groups`, {
        headers: { Authorization: `Bearer ${tok}` },
        signal: AbortSignal.timeout(6000),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error((json.error && json.error.message) || `Google Home Foyer HTTP ${res.status}`);
      }
      const groups = Array.isArray(json.groups) ? json.groups : [];
      const grp = groups[0] || null;
      const stations = grp && Array.isArray(grp.stations) ? grp.stations : [];
      cloud = {
        linked: true,
        reachable: Boolean(grp),
        lastPollAt: new Date().toISOString(),
        lastError: null,
        groupId: grp ? grp.id : null,
        groupName: (grp && grp.groupSettings && grp.groupSettings.homeControlSettings && grp.groupSettings.homeControlSettings.name) || (grp && grp.id) || null,
        stations: stations.map((s) => ({
          id: s.id,
          name: s.friendlyName || s.curatedFriendlyName || s.hostname || s.macAddress || s.id,
          mac: s.macAddress || null,
          ip: s.ipAddress || null,
          connected: Boolean(s.connected),
          apId: s.apId || null,
          wirelessBand: s.wirelessBand || null,
          connectionType: s.connectionType || null,
          paused: Boolean(s.paused),
        })),
        wanSpeedResult: (grp && grp.wanSpeedTestResult) || null,
        meshSpeedResults: (grp && Array.isArray(grp.meshSpeedTestResults)) ? grp.meshSpeedTestResults : [],
      };
    } catch (err) {
      cloud = {
        ...cloud,
        linked: true,
        reachable: false,
        lastPollAt: new Date().toISOString(),
        lastError: err.message,
      };
    }
  }

  async function probeUpstreamGateway(gatewayIp) {
    const ip = String(gatewayIp || "").trim();
    if (!ip || !probeUpstream) return null;
    const t0 = Date.now();
    try {
      const res = await doFetch(`http://${ip}/`, { signal: AbortSignal.timeout(1500) });
      const latencyMs = Date.now() - t0;
      const body = await res.text().catch(() => "");
      const detectedOs = /friendlywrt/i.test(body)
        ? "FriendlyWrt (OpenWrt)"
        : /openwrt|luci/i.test(body)
          ? "OpenWrt (LuCI)"
          : "Upstream Router";
      return {
        ip,
        reachable: res.ok || res.status < 500,
        status: res.status,
        latencyMs,
        detectedOs,
      };
    } catch (err) {
      return {
        ip,
        reachable: false,
        status: null,
        latencyMs: null,
        detectedOs: null,
        lastError: err.message,
      };
    }
  }

  async function refresh() {
    if (pollInFlight) return getSnapshot();
    pollInFlight = true;
    try {
      const targetIps = normalizePuckIpList(cfgPuckIps, cfgRootIp);
      const [puckResults, upnpResult] = await Promise.all([
        Promise.all(targetIps.map((ip) => fetchPuckStatus(ip))),
        fetchUpnpIgd(),
      ]);
      pucks = puckResults;
      upnp = upnpResult;
      const rootHit = pucks.find((p) => p.online && p.groupRole === "root") || pucks.find((p) => p.online);
      const gwIp = (rootHit && rootHit.gatewayIp) || null;
      upstream = gwIp ? await probeUpstreamGateway(gwIp) : null;
      if (cfgRefreshToken) {
        await refreshCloud();
      } else {
        cloud.linked = false;
      }
      reachable = pucks.some((p) => p.online);
      lastPollAt = new Date().toISOString();
      lastError = reachable ? null : "All configured Google WiFi pucks unreachable";
      if (typeof onUpdate === "function") onUpdate("wifi_refresh");
    } catch (err) {
      reachable = false;
      lastError = err.message;
    } finally {
      pollInFlight = false;
    }
    return getSnapshot();
  }

  async function discoverPucks({ subnetPrefix = null, rangeStart = 1, rangeEnd = 254 } = {}) {
    const prefix = subnetPrefix || cfgRootIp.split(".").slice(0, 3).join(".");
    const foundIps = [];
    const batchSize = 32;

    for (let start = rangeStart; start <= rangeEnd; start += batchSize) {
      const batch = [];
      for (let i = start; i < start + batchSize && i <= rangeEnd; i++) {
        const ip = `${prefix}.${i}`;
        batch.push(
          doFetch(`http://${ip}:${statusPort}/api/v1/status`, { signal: AbortSignal.timeout(900) })
            .then(async (r) => {
              if (!r.ok) return null;
              const j = await r.json().catch(() => null);
              if (j && j.software && j.software.softwareVersion && j.system && j.system.groupRole) {
                return { ip, role: j.system.groupRole };
              }
              return null;
            })
            .catch(() => null)
        );
      }
      const res = await Promise.all(batch);
      for (const hit of res) {
        if (hit) {
          foundIps.push(hit.ip);
          if (hit.role === "root") cfgRootIp = hit.ip;
        }
      }
    }

    cfgPuckIps = normalizePuckIpList([...cfgPuckIps, ...foundIps], cfgRootIp);
    await refresh();
    return { discoveredIps: foundIps, puckIps: [...cfgPuckIps], pucks };
  }

  async function runCloudAction({ action, stationId = null, apId = null, brightness = null, durationHours = 2, confirm = false } = {}) {
    if (!cfgRefreshToken) {
      return {
        ok: false,
        status: 412,
        error: "Google WiFi Cloud refresh token not linked. Add it in Home Hub Settings (⚙) to enable Cloud actions.",
      };
    }
    const act = String(action || "").trim();
    if ((act === "restart_puck" || act === "restart_network") && confirm !== true) {
      return {
        ok: false,
        status: 409,
        requiresConfirmation: true,
        warning: `Confirm ${act === "restart_network" ? "restarting the entire Google Mesh WiFi network" : `restarting puck ${apId || ""}`}? Active connections will drop briefly.`,
      };
    }

    if (!cloud.groupId) await refreshCloud();
    if (!cloud.groupId) {
      return { ok: false, status: 502, error: cloud.lastError || "No Google WiFi group found for linked account" };
    }

    const tok = await getCloudAccessToken();
    const gUrl = `${cloudApiBase}/v2/groups/${encodeURIComponent(cloud.groupId)}`;
    let method = "POST";
    let targetPath = "";
    let bodyObj = {};

    if (act === "speed_test") {
      targetPath = "/speedTest";
    } else if (act === "mesh_test") {
      targetPath = "/meshSpeedTest";
    } else if (act === "priority_device") {
      if (!stationId) return { ok: false, status: 400, error: "stationId is required for priority_device" };
      method = "PUT";
      targetPath = "/prioritizedStation";
      const endIso = new Date(Date.now() + (Math.max(1, Number(durationHours) || 2) * 3600 * 1000)).toISOString();
      bodyObj = { prioritizedStation: { stationId, blockingEndTime: endIso } };
    } else if (act === "pause_device") {
      if (!stationId) return { ok: false, status: 400, error: "stationId is required for pause_device" };
      method = "PUT";
      targetPath = "/stationBlocking";
      bodyObj = { blocked: true, stationIds: [stationId] };
    } else if (act === "unpause_device") {
      if (!stationId) return { ok: false, status: 400, error: "stationId is required for unpause_device" };
      method = "PUT";
      targetPath = "/stationBlocking";
      bodyObj = { blocked: false, stationIds: [stationId] };
    } else if (act === "led") {
      if (!apId) return { ok: false, status: 400, error: "apId is required for led" };
      method = "PUT";
      targetPath = `/accessPoints/${encodeURIComponent(apId)}/lighting`;
      bodyObj = { intensity: Math.max(0, Math.min(100, Number(brightness ?? 30))) };
    } else if (act === "restart_puck") {
      if (!apId) return { ok: false, status: 400, error: "apId is required for restart_puck" };
      targetPath = `/accessPoints/${encodeURIComponent(apId)}/reboot`;
    } else if (act === "restart_network") {
      targetPath = "/reboot";
    } else {
      return { ok: false, status: 400, error: `Unsupported Google WiFi Cloud action '${act}'` };
    }

    const res = await doFetch(`${gUrl}${targetPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${tok}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, status: res.status, error: (data.error && data.error.message) || `Cloud API HTTP ${res.status}` };
    }
    await refreshCloud();
    return { ok: true, action: act, result: data, cloud };
  }

  function updateConfig({ rootIp: nextRoot, puckIps: nextPucks, puckMeta: nextMeta, refreshToken: nextTok } = {}) {
    if (typeof nextRoot === "string" && nextRoot.trim()) cfgRootIp = nextRoot.trim();
    if (Array.isArray(nextPucks)) cfgPuckIps = normalizePuckIpList(nextPucks, cfgRootIp);
    if (nextMeta && typeof nextMeta === "object") cfgPuckMeta = { ...nextMeta };
    if (typeof nextTok === "string") {
      const trimmed = nextTok.trim();
      if (trimmed !== cfgRefreshToken) {
        cfgRefreshToken = trimmed;
        cachedAccessToken = null;
        cachedAccessTokenExpMs = 0;
        cloud.linked = Boolean(cfgRefreshToken);
      }
    }
    // Apply metadata immediately onto current puck list
    const siteHints = getSitePuckHints();
    pucks = pucks.map((p) => {
      const m = cfgPuckMeta[p.ip] || {};
      const h = siteHints[p.ip] || DEFAULT_PUCK_HINTS[p.ip] || {};
      return {
        ...p,
        name: m.name || h.name || p.name,
        roomId: m.roomId !== undefined ? m.roomId : p.roomId,
        bssidPrefix: m.bssidPrefix || h.bssidPrefix || p.bssidPrefix,
        chan24: m.chan24 || h.chan24 || p.chan24,
        chan5: m.chan5 || h.chan5 || p.chan5,
      };
    });
    if (pollTimer) {
      refresh().catch(() => {});
    }
  }

  function getSnapshot() {
    return {
      reachable,
      lastPollAt,
      lastError,
      rootIp: cfgRootIp,
      puckIps: [...cfgPuckIps],
      pucks: pucks.map((p) => ({ ...p })),
      upnp: upnp ? { ...upnp, portMappings: [...(upnp.portMappings || [])] } : null,
      upstream: upstream ? { ...upstream } : null,
      cloud: { ...cloud },
    };
  }

  function start() {
    refresh().catch(() => {});
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      refresh().catch(() => {});
    }, pollIntervalMs);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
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
    discoverPucks,
    runCloudAction,
    updateConfig,
    getSnapshot,
  };
}

module.exports = {
  DEFAULT_PUCK_HINTS,
  isPrivateIpv4,
  normalizeBssid,
  matchPuckByBssid,
  parseUpnpTag,
  parseUpnpRootDesc,
  freqMhzToBand,
  zigbeeToOverlappingWifiChannels,
  buildWifiOptimizationReport,
  createGoogleWifiClient,
};
