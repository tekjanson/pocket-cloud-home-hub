"use strict";

const http = require("http");
const https = require("https");
const { loadShared } = require("./shared-loader");

const { loadSiteConfig } = loadShared("app-kit");

const AREA_TEMPLATE = `{% set ns = namespace(areas=[], floors=[]) %}
{% for f in floors() %}
  {% set ns.floors = ns.floors + [{'id': f, 'name': floor_name(f)}] %}
{% endfor %}
{% for a in areas() %}
  {% set ns.areas = ns.areas + [{'id': a, 'name': area_name(a), 'floor': floor_id(a), 'entities': area_entities(a)}] %}
{% endfor %}
{{ {'floors': ns.floors, 'areas': ns.areas} | to_json }}`;

const REGISTRY_TEMPLATE = `{% set ns = namespace(floors=[], areas=[], seen=[], devices=[], entityMap=[]) %}
{% for f in floors() %}
  {% set ns.floors = ns.floors + [{'id': f, 'name': floor_name(f)}] %}
{% endfor %}
{% for a in areas() %}
  {% set ns.areas = ns.areas + [{'id': a, 'name': area_name(a), 'floor': floor_id(a), 'entities': area_entities(a)}] %}
{% endfor %}
{% for s in states %}
  {% set eid = s.entity_id %}
  {% set did = device_id(eid) %}
  {% set cid = config_entry_id(eid) %}
  {% set dom = config_entry_attr(cid, 'domain') if cid else none %}
  {% if did or dom %}
    {% set ns.entityMap = ns.entityMap + [[eid, did, dom]] %}
  {% endif %}
  {% if did and did not in ns.seen %}
    {% set ns.seen = ns.seen + [did] %}
    {% set ns.devices = ns.devices + [{
      'id': did,
      'name': device_attr(did, 'name_by_user') or device_attr(did, 'name') or '',
      'manufacturer': device_attr(did, 'manufacturer') or '',
      'model': device_attr(did, 'model') or '',
      'areaId': area_id(did) or none,
      'areaName': area_name(did) or none,
      'integration': dom or none
    }] %}
  {% endif %}
{% endfor %}
{{ {'floors': ns.floors, 'areas': ns.areas, 'devices': ns.devices, 'entityMap': ns.entityMap} | to_json }}`;

/**
 * Parse Home Assistant floor/area/device registry payload returned by /api/template.
 */
function parseRegistryPayload(parsed) {
  const safe = parsed && typeof parsed === "object" ? parsed : {};
  const floors = Array.isArray(safe.floors) ? safe.floors : [];
  const areas = Array.isArray(safe.areas) ? safe.areas : [];
  const rawDevices = Array.isArray(safe.devices) ? safe.devices : [];
  const entityMap = Array.isArray(safe.entityMap) ? safe.entityMap : [];

  const areaById = new Map();
  const eMap = new Map();
  for (const a of areas) {
    if (!a || !a.id) continue;
    areaById.set(a.id, a);
    for (const eid of a.entities || []) {
      eMap.set(eid, { areaId: a.id, areaName: a.name || a.id, floorId: a.floor || null });
    }
  }

  const devicesById = new Map();
  const devices = [];
  for (const d of rawDevices) {
    if (!d || !d.id) continue;
    const devArea = d.areaId ? areaById.get(d.areaId) : null;
    const item = {
      id: String(d.id),
      name: String(d.name || "").trim(),
      manufacturer: String(d.manufacturer || "").trim(),
      model: String(d.model || "").trim(),
      areaId: d.areaId || null,
      areaName: d.areaName || (devArea ? devArea.name : null) || null,
      floorId: (devArea && devArea.floor) || null,
      integration: d.integration || null,
      entityIds: [],
    };
    devicesById.set(item.id, item);
    devices.push(item);
  }

  const entityMeta = new Map();
  for (const row of entityMap) {
    if (!Array.isArray(row) || !row[0]) continue;
    const eid = String(row[0]);
    const did = row[1] ? String(row[1]) : null;
    const dom = row[2] ? String(row[2]) : null;
    const dev = did ? devicesById.get(did) : null;
    if (dev) {
      if (!dev.entityIds.includes(eid)) dev.entityIds.push(eid);
      if (!dev.integration && dom) dev.integration = dom;
      if (!eMap.has(eid) && (dev.areaId || dev.areaName)) {
        eMap.set(eid, {
          areaId: dev.areaId,
          areaName: dev.areaName || dev.areaId,
          floorId: dev.floorId || null,
        });
      }
    }
    entityMeta.set(eid, {
      deviceId: did,
      deviceName: dev ? dev.name : "",
      manufacturer: dev ? dev.manufacturer : "",
      model: dev ? dev.model : "",
      integration: dom || (dev ? dev.integration : null) || null,
    });
  }

  return {
    floors,
    areas,
    entityToArea: eMap,
    devices,
    devicesById,
    entityMeta,
  };
}

function createHaClient({ url, fallbackUrl, token = "", onUpdate } = {}) {
  const ep = (loadSiteConfig().endpoints) || {};
  let primaryUrl = String(url || ep.haUrl || "http://127.0.0.1:8123").replace(/\/+$/, "");
  let backupUrl = String(fallbackUrl || ep.haFallbackUrl || "").replace(/\/+$/, "");
  let authToken = String(token || "").trim();
  let activeUrl = primaryUrl;

  let reachable = false;
  let authenticated = false;
  let lastError = null;
  let lastPollAt = null;
  let configInfo = null;
  let states = [];
  let statesById = new Map();
  let areaMeta = {
    floors: [],
    areas: [],
    entityToArea: new Map(),
    devices: [],
    devicesById: new Map(),
    entityMeta: new Map(),
  };
  let logbook = [];
  let lastAreaPollMs = 0;
  let lastLogbookPollMs = 0;
  let pollTimer = null;
  let pollInFlight = false;

  function getBaseCandidates() {
    const out = [];
    for (const u of [primaryUrl, backupUrl]) {
      if (u && !out.includes(u)) out.push(u);
    }
    return out;
  }

  async function haFetch(apiPath, opts = {}, customBase = null, customToken = null) {
    const tok = customToken !== null ? customToken : authToken;
    const bases = customBase ? [customBase] : getBaseCandidates();
    let lastErr = null;
    for (const base of bases) {
      try {
        const headers = { ...(opts.headers || {}) };
        if (tok) headers.Authorization = `Bearer ${tok}`;
        const res = await fetch(`${base}${apiPath}`, {
          ...opts,
          headers,
          signal: AbortSignal.timeout(opts.timeoutMs || 5000),
        });
        activeUrl = base;
        return res;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error("Home Assistant unreachable");
  }

  async function refresh() {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      if (!authToken) {
        try {
          const res = await haFetch("/api/", { method: "GET", timeoutMs: 3500 });
          reachable = res.status === 200 || res.status === 401;
          authenticated = res.status === 200;
          lastError = res.status === 401 ? "HA token not configured (401)" : null;
          lastPollAt = new Date().toISOString();
        } catch (err) {
          reachable = false;
          authenticated = false;
          lastError = err.message;
        }
        return;
      }

      const [cfgRes, stRes] = await Promise.all([
        haFetch("/api/config", { method: "GET", timeoutMs: 5000 }),
        haFetch("/api/states", { method: "GET", timeoutMs: 7000 }),
      ]);

      if (cfgRes.status === 401 || stRes.status === 401) {
        reachable = true;
        authenticated = false;
        lastError = "Invalid or expired Home Assistant token (401)";
        lastPollAt = new Date().toISOString();
        return;
      }

      if (!stRes.ok) {
        reachable = true;
        authenticated = false;
        lastError = `HA HTTP ${stRes.status}`;
        return;
      }

      reachable = true;
      authenticated = true;
      lastError = null;
      lastPollAt = new Date().toISOString();

      if (cfgRes.ok) {
        const cfg = await cfgRes.json();
        configInfo = {
          version: cfg.version || null,
          locationName: cfg.location_name || "Home",
          unitSystem: cfg.unit_system || null,
          timeZone: cfg.time_zone || null,
          componentsCount: Array.isArray(cfg.components) ? cfg.components.length : 0,
          state: cfg.state || "RUNNING",
        };
      }

      const nextStates = await stRes.json();
      if (Array.isArray(nextStates)) {
        states = nextStates;
        const map = new Map();
        for (const s of nextStates) {
          if (s && s.entity_id) map.set(s.entity_id, s);
        }
        statesById = map;
      }

      const now = Date.now();
      if (now - lastAreaPollMs >= 60000) {
        lastAreaPollMs = now;
        let parsedReg = null;
        try {
          const tplRes = await haFetch("/api/template", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ template: REGISTRY_TEMPLATE }),
            timeoutMs: 10000,
          });
          if (tplRes.ok) {
            const raw = await tplRes.text();
            parsedReg = JSON.parse(raw);
          }
        } catch {
          // fall back to lightweight area template
        }
        if (!parsedReg) {
          try {
            const areaRes = await haFetch("/api/template", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ template: AREA_TEMPLATE }),
              timeoutMs: 6000,
            });
            if (areaRes.ok) {
              const raw = await areaRes.text();
              parsedReg = JSON.parse(raw);
            }
          } catch {
            // template lookup optional
          }
        }
        if (parsedReg) {
          areaMeta = parseRegistryPayload(parsedReg);
        }
      }

      if (now - lastLogbookPollMs >= 30000) {
        lastLogbookPollMs = now;
        try {
          const lbRes = await haFetch("/api/logbook?limit=35", { method: "GET", timeoutMs: 5000 });
          if (lbRes.ok) {
            const lb = await lbRes.json();
            if (Array.isArray(lb)) {
              logbook = lb.slice(-35).reverse().map((item) => ({
                when: item.when || null,
                name: item.name || item.entity_id || "",
                entityId: item.entity_id || "",
                state: item.state || "",
                message: item.message || "",
                domain: item.domain || "",
              }));
            }
          }
        } catch {}
      }

      if (typeof onUpdate === "function") onUpdate("ha_refresh");
    } catch (err) {
      reachable = false;
      authenticated = false;
      lastError = err.message;
    } finally {
      pollInFlight = false;
    }
  }

  async function testConnection(testUrl, testToken) {
    const cleanUrl = String(testUrl || primaryUrl).trim().replace(/\/+$/, "");
    const cleanTok = String(testToken || "").trim();
    if (!cleanTok) {
      return { ok: false, error: "Token is required" };
    }
    try {
      const res = await fetch(`${cleanUrl}/api/config`, {
        headers: { Authorization: `Bearer ${cleanTok}` },
        signal: AbortSignal.timeout(5000),
      });
      if (res.status === 401) {
        return { ok: false, status: 401, error: "Unauthorized: token rejected by Home Assistant" };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      }
      const cfg = await res.json();
      return {
        ok: true,
        locationName: cfg.location_name || "Home",
        version: cfg.version || null,
        componentsCount: Array.isArray(cfg.components) ? cfg.components.length : 0,
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async function callService(domain, service, data = {}) {
    if (!authToken) {
      return { ok: false, status: 401, error: "Home Assistant token not configured" };
    }
    const cleanDom = String(domain || "").replace(/[^a-zA-Z0-9_]/g, "");
    const cleanSvc = String(service || "").replace(/[^a-zA-Z0-9_]/g, "");
    if (!cleanDom || !cleanSvc) {
      return { ok: false, status: 400, error: "Invalid domain or service" };
    }
    try {
      const res = await haFetch(`/api/services/${cleanDom}/${cleanSvc}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data || {}),
        timeoutMs: 8000,
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {}
      setTimeout(() => {
        refresh().catch(() => {});
      }, 450);
      return {
        ok: res.ok,
        status: res.status,
        data: parsed || text,
        error: res.ok ? undefined : `HA service ${cleanDom}.${cleanSvc} returned ${res.status}`,
      };
    } catch (err) {
      return { ok: false, status: 502, error: err.message };
    }
  }

  function proxyCamera(entityId, res) {
    if (!authToken) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "HA token not configured" }));
    }
    const base = activeUrl || primaryUrl;
    const target = new URL(`${base}/api/camera_proxy/${encodeURIComponent(entityId)}`);
    const client = target.protocol === "https:" ? https : http;
    const upReq = client.request(
      target,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${authToken}` },
        timeout: 10000,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, {
          "Content-Type": upRes.headers["content-type"] || "image/jpeg",
          "Cache-Control": "no-store",
        });
        upRes.pipe(res);
      }
    );
    upReq.on("timeout", () => upReq.destroy(new Error("Camera proxy timeout")));
    upReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    upReq.end();
  }

  async function getHistory(entityId, hours = 24) {
    if (!authToken) return { ok: false, error: "HA token not configured" };
    const start = new Date(Date.now() - Math.min(Math.max(hours, 1), 168) * 3600 * 1000).toISOString();
    try {
      const res = await haFetch(
        `/api/history/period/${encodeURIComponent(start)}?filter_entity_id=${encodeURIComponent(entityId)}&minimal_response=1&no_attributes=1`,
        { method: "GET", timeoutMs: 8000 }
      );
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const data = await res.json();
      return { ok: true, entityId, series: Array.isArray(data) && Array.isArray(data[0]) ? data[0] : [] };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  function updateConfig({ url: nextUrl, fallbackUrl: nextFb, token: nextTok }) {
    let changed = false;
    if (nextUrl && nextUrl.replace(/\/+$/, "") !== primaryUrl) {
      primaryUrl = nextUrl.replace(/\/+$/, "");
      changed = true;
    }
    if (nextFb && nextFb.replace(/\/+$/, "") !== backupUrl) {
      backupUrl = nextFb.replace(/\/+$/, "");
      changed = true;
    }
    if (nextTok !== undefined && String(nextTok).trim() !== authToken) {
      authToken = String(nextTok).trim();
      lastAreaPollMs = 0;
      lastLogbookPollMs = 0;
      if (!authToken) {
        authenticated = false;
        states = [];
        statesById = new Map();
      }
      changed = true;
    }
    if (changed) {
      refresh().catch(() => {});
    }
  }

  function getSnapshot() {
    const eMap = areaMeta.entityToArea || new Map();
    const eMeta = areaMeta.entityMeta || new Map();
    const enriched = states.map((s) => {
      const a = eMap.get(s.entity_id);
      const m = eMeta.get(s.entity_id);
      return {
        entityId: s.entity_id,
        domain: s.entity_id.split(".")[0],
        state: s.state,
        friendlyName: (s.attributes && s.attributes.friendly_name) || s.entity_id,
        attributes: s.attributes || {},
        lastChanged: s.last_changed || null,
        lastUpdated: s.last_updated || null,
        areaId: a ? a.areaId : null,
        areaName: a ? a.areaName : null,
        floorId: a ? a.floorId : null,
        deviceId: m ? m.deviceId : null,
        deviceName: m ? m.deviceName : "",
        manufacturer: m ? m.manufacturer : "",
        model: m ? m.model : "",
        integration: m ? m.integration : null,
      };
    });

    const entityById = new Map(enriched.map((e) => [e.entityId, e]));
    const byDomain = {};
    const integStats = new Map();
    for (const e of enriched) {
      byDomain[e.domain] = (byDomain[e.domain] || 0) + 1;
      if (e.integration) {
        let entry = integStats.get(e.integration);
        if (!entry) {
          entry = { domain: e.integration, entityCount: 0, deviceIds: new Set() };
          integStats.set(e.integration, entry);
        }
        entry.entityCount += 1;
        if (e.deviceId) entry.deviceIds.add(e.deviceId);
      }
    }

    const controllablePriority = [
      "light",
      "switch",
      "climate",
      "water_heater",
      "lock",
      "media_player",
      "fan",
      "cover",
      "vacuum",
      "humidifier",
      "camera",
      "remote",
      "sensor",
      "binary_sensor",
    ];
    const devices = (areaMeta.devices || []).map((d) => {
      const devEntities = (d.entityIds || []).map((eid) => entityById.get(eid)).filter(Boolean);
      const domains = Array.from(new Set(devEntities.map((e) => e.domain)));
      let primary = null;
      for (const dom of controllablePriority) {
        primary = devEntities.find((e) => e.domain === dom && e.state !== "unavailable");
        if (primary) break;
      }
      if (!primary) primary = devEntities[0] || null;
      const online = devEntities.some((e) => e.state && e.state !== "unavailable" && e.state !== "unknown");
      if (d.integration && !integStats.has(d.integration)) {
        integStats.set(d.integration, { domain: d.integration, entityCount: 0, deviceIds: new Set([d.id]) });
      } else if (d.integration) {
        integStats.get(d.integration).deviceIds.add(d.id);
      }
      return {
        id: d.id,
        name: d.name || (primary ? primary.friendlyName : d.id),
        manufacturer: d.manufacturer || "",
        model: d.model || "",
        areaId: d.areaId || (primary ? primary.areaId : null),
        areaName: d.areaName || (primary ? primary.areaName : null),
        floorId: d.floorId || (primary ? primary.floorId : null),
        integration: d.integration || (primary ? primary.integration : null),
        entityIds: d.entityIds || [],
        domains,
        primaryEntityId: primary ? primary.entityId : null,
        state: primary ? primary.state : "unknown",
        online,
      };
    });

    const integrations = Array.from(integStats.values())
      .map((item) => ({
        domain: item.domain,
        entityCount: item.entityCount,
        deviceCount: item.deviceIds.size,
      }))
      .sort((a, b) => b.entityCount - a.entityCount || a.domain.localeCompare(b.domain));

    return {
      reachable,
      authenticated,
      hasToken: Boolean(authToken),
      activeUrl,
      primaryUrl,
      lastPollAt,
      lastError,
      config: configInfo,
      areas: areaMeta.areas,
      floors: areaMeta.floors,
      entityCount: enriched.length,
      deviceCount: devices.length,
      byDomain,
      integrations,
      devices,
      entities: enriched,
      logbook,
    };
  }

  function start() {
    refresh().catch(() => {});
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      refresh().catch(() => {});
    }, authToken ? 8000 : 25000);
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
    testConnection,
    callService,
    proxyCamera,
    getHistory,
    updateConfig,
    getSnapshot,
    getState: (eid) => statesById.get(eid) || null,
  };
}

module.exports = { createHaClient, parseRegistryPayload, AREA_TEMPLATE, REGISTRY_TEMPLATE };
