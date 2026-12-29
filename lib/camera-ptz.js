"use strict";

function isLoopbackHost(host) {
  const h = String(host || "").trim().toLowerCase();
  return !h || h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0";
}

function extractHostFromProducer(producer) {
  if (!producer || typeof producer !== "object") return null;
  const rawUrl = String(producer.url || "").trim();
  if (/^ffmpeg:/i.test(rawUrl)) return null;

  const remote = String(producer.remote_addr || "").trim();
  if (remote) {
    // Handles "192.0.2.30:554" or "[fe80::1]:554"
    let host = remote;
    if (host.startsWith("[")) {
      const end = host.indexOf("]");
      host = end > 0 ? host.slice(1, end) : host;
    } else {
      const lastColon = host.lastIndexOf(":");
      if (lastColon > 0 && host.indexOf(":") === lastColon) {
        host = host.slice(0, lastColon);
      }
    }
    if (!isLoopbackHost(host)) return host;
  }

  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.hostname && !isLoopbackHost(u.hostname)) return u.hostname;
    } catch {}
  }

  return null;
}

function clampInt(val, min, max, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function extractSessionCookie(headers) {
  if (!headers) return null;
  const list = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (headers.get && headers.get("set-cookie") ? [headers.get("set-cookie")] : []);
  for (const raw of list) {
    const first = String(raw || "").split(";")[0].trim();
    if (first && first.includes("=")) return first;
  }
  return null;
}

function createCameraPtzClient({
  frigateClient,
  password,
  apiKey,
  port = 80,
  probeUpstream = true,
  fetchImpl,
  onUpdate,
} = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  const authPassword = String(password !== undefined ? password : (process.env.THINGINO_PASSWORD || "thingino"));
  const authApiKey = String(apiKey !== undefined ? apiKey : (process.env.THINGINO_API_KEY || "")).trim();
  const targetPort = Number(port) > 0 ? Number(port) : 80;

  const POSITIVE_TTL_MS = 60000;
  const NEGATIVE_TTL_MS = 300000;

  const cache = new Map(); // camName -> entry
  const cookies = new Map(); // host -> cookiePair
  const inFlightProbes = new Map();
  let pollTimer = null;

  function buildBaseUrl(host) {
    const safeHost = String(host || "").includes(":") && !String(host || "").startsWith("[")
      ? `[${host}]`
      : String(host || "");
    return targetPort === 80 ? `http://${safeHost}` : `http://${safeHost}:${targetPort}`;
  }

  async function login(host) {
    const url = `${buildBaseUrl(host)}/x/login.cgi`;
    const res = await doFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ username: "root", password: authPassword }),
      signal: AbortSignal.timeout(4500),
    });
    const cookie = extractSessionCookie(res.headers);
    if (!res.ok || !cookie) {
      throw new Error(`Thingino login failed on ${host} (HTTP ${res.status})`);
    }
    cookies.set(host, cookie);
    return cookie;
  }

  async function thinginoRequest(host, pathWithQuery, retryAuth = true) {
    const headers = { Accept: "application/json" };
    if (authApiKey) {
      headers["X-API-Key"] = authApiKey;
    } else {
      let cookie = cookies.get(host);
      if (!cookie) {
        cookie = await login(host);
      }
      headers.Cookie = cookie;
    }

    const url = `${buildBaseUrl(host)}${pathWithQuery}`;
    const res = await doFetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(4500),
    });

    if ((res.status === 401 || res.status === 302) && retryAuth && !authApiKey) {
      cookies.delete(host);
      await login(host);
      return thinginoRequest(host, pathWithQuery, false);
    }

    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON from ${host} (${res.status})`);
    }

    const errMsg = typeof data?.error === "string"
      ? data.error
      : (data?.error && typeof data.error.message === "string" ? data.error.message : "");
    if (errMsg && /auth/i.test(errMsg) && retryAuth && !authApiKey) {
      cookies.delete(host);
      await login(host);
      return thinginoRequest(host, pathWithQuery, false);
    }

    return { status: res.status, data };
  }

  function normalizePresets(pgRes) {
    const list = pgRes?.data?.message?.presets;
    if (!Array.isArray(list)) return [];
    return list
      .map((p) => ({
        id: Number(p.id),
        description: String(p.description || `Preset ${p.id}`).trim() || `Preset ${p.id}`,
        x: Number(p.x) || 0,
        y: Number(p.y) || 0,
      }))
      .filter((p) => Number.isFinite(p.id));
  }

  async function probeCamera(camName, host) {
    if (!camName || !host) {
      return { supported: false, presets: [] };
    }
    const existing = inFlightProbes.get(camName);
    if (existing) return existing;

    const task = (async () => {
      const prev = cache.get(camName);
      try {
        const infoRes = await thinginoRequest(host, "/x/json-motor.cgi?d=i");
        const msg = infoRes?.data?.message;
        const xmax = Number(msg?.xmax) || 0;
        const ymax = Number(msg?.ymax) || 0;
        const supported = infoRes?.data?.code === 200 && (xmax > 0 || ymax > 0);
        if (!supported) {
          const entry = {
            supported: false,
            host,
            checkedAt: Date.now(),
            xmax: 0,
            ymax: 0,
            xpos: 0,
            ypos: 0,
            speed: 0,
            invert: "0",
            presets: [],
            lastError: null,
          };
          cache.set(camName, entry);
          return entry;
        }

        let presets = prev?.presets || [];
        try {
          const pgRes = await thinginoRequest(host, "/x/json-motor.cgi?d=pg");
          presets = normalizePresets(pgRes);
        } catch {}

        const entry = {
          supported: true,
          host,
          checkedAt: Date.now(),
          xmax,
          ymax,
          xpos: clampInt(msg.xpos, 0, xmax, Math.round(xmax / 2)),
          ypos: clampInt(msg.ypos, 0, ymax, Math.round(ymax / 2)),
          speed: Number(msg.speed) || 900,
          invert: String(msg.invert || "0"),
          presets,
          lastError: null,
        };
        cache.set(camName, entry);
        return entry;
      } catch (err) {
        const entry = {
          supported: false,
          host,
          checkedAt: Date.now(),
          xmax: 0,
          ymax: 0,
          xpos: 0,
          ypos: 0,
          speed: 0,
          invert: "0",
          presets: [],
          lastError: err.message,
        };
        cache.set(camName, entry);
        return entry;
      } finally {
        inFlightProbes.delete(camName);
      }
    })();

    inFlightProbes.set(camName, task);
    return task;
  }

  function sanitizeEntry(entry) {
    if (!entry || !entry.supported) {
      return { supported: false, presets: [] };
    }
    return {
      supported: true,
      xmax: entry.xmax,
      ymax: entry.ymax,
      xpos: entry.xpos,
      ypos: entry.ypos,
      speed: entry.speed,
      presets: Array.isArray(entry.presets) ? entry.presets.map((p) => ({ ...p })) : [],
    };
  }

  function getCameraCapabilities(camName) {
    return sanitizeEntry(cache.get(camName));
  }

  async function syncFromFrigate() {
    if (!probeUpstream || !frigateClient || typeof frigateClient.getSnapshot !== "function") return;
    const snap = frigateClient.getSnapshot();
    const cams = Array.isArray(snap?.cameras) ? snap.cameras : [];
    const now = Date.now();
    let changed = false;

    await Promise.all(
      cams.map(async (cam) => {
        const name = cam?.name;
        if (!name) return;
        const host = typeof frigateClient.getCameraSourceHost === "function"
          ? frigateClient.getCameraSourceHost(name)
          : null;
        if (!host) return;
        const cur = cache.get(name);
        if (cur) {
          const ttl = cur.supported ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
          if (cur.host === host && now - cur.checkedAt < ttl) return;
        }
        const prevSig = cur ? `${cur.supported}:${cur.xpos}:${cur.ypos}:${cur.presets?.length || 0}` : "";
        const next = await probeCamera(name, host);
        const nextSig = `${next.supported}:${next.xpos}:${next.ypos}:${next.presets?.length || 0}`;
        if (prevSig !== nextSig) changed = true;
      })
    );

    if (changed && typeof onUpdate === "function") {
      onUpdate("ptz_refresh");
    }
  }

  async function resolveSupportedCamera(camName) {
    let entry = cache.get(camName);
    if (!entry || !entry.host) {
      const host = typeof frigateClient?.getCameraSourceHost === "function"
        ? frigateClient.getCameraSourceHost(camName)
        : null;
      if (host) {
        entry = await probeCamera(camName, host);
      }
    }
    return entry;
  }

  async function refreshStatus(camName) {
    const entry = await resolveSupportedCamera(camName);
    if (!entry || !entry.supported) {
      return { ok: true, camera: camName, ptz: { supported: false, presets: [] } };
    }
    const [jRes, pgRes] = await Promise.all([
      thinginoRequest(entry.host, "/x/json-motor.cgi?d=j"),
      thinginoRequest(entry.host, "/x/json-motor.cgi?d=pg").catch(() => null),
    ]);
    const msg = jRes?.data?.message;
    if (msg && jRes?.data?.code === 200) {
      entry.xpos = clampInt(msg.xpos, 0, entry.xmax, entry.xpos);
      entry.ypos = clampInt(msg.ypos, 0, entry.ymax, entry.ypos);
      entry.speed = Number(msg.speed) || entry.speed;
      entry.checkedAt = Date.now();
    }
    if (pgRes && pgRes.data?.code === 200) {
      entry.presets = normalizePresets(pgRes);
    }
    cache.set(camName, entry);
    return { ok: true, camera: camName, ptz: sanitizeEntry(entry) };
  }

  async function execute(camName, cmd = {}) {
    const entry = await resolveSupportedCamera(camName);
    if (!entry || !entry.supported) {
      return { ok: false, error: `Camera '${camName}' does not support PTZ` };
    }
    const action = String(cmd.action || "").trim();
    const host = entry.host;
    let shouldRefreshAsync = false;

    if (action === "move") {
      const dx = clampInt(cmd.dx, -2000, 2000, 0);
      const dy = clampInt(cmd.dy, -2000, 2000, 0);
      if (dx === 0 && dy === 0) {
        return { ok: false, error: "Move requires non-zero dx or dy" };
      }
      const res = await thinginoRequest(host, `/x/json-motor.cgi?d=g&x=${dx}&y=${dy}`);
      if (res?.data?.code && res.data.code !== 200) {
        return { ok: false, error: res.data?.error?.message || "PTZ move failed" };
      }
      entry.xpos = clampInt(entry.xpos + dx, 0, entry.xmax, entry.xpos);
      entry.ypos = clampInt(entry.ypos + dy, 0, entry.ymax, entry.ypos);
      shouldRefreshAsync = true;
    } else if (action === "goto") {
      let tx;
      let ty;
      if (cmd.xPct !== undefined || cmd.yPct !== undefined) {
        const xp = Math.max(0, Math.min(1, Number(cmd.xPct)));
        const yp = Math.max(0, Math.min(1, Number(cmd.yPct)));
        if (!Number.isFinite(xp) || !Number.isFinite(yp)) {
          return { ok: false, error: "Invalid xPct/yPct coordinates" };
        }
        tx = clampInt(xp * entry.xmax, 0, entry.xmax, entry.xpos);
        ty = clampInt(yp * entry.ymax, 0, entry.ymax, entry.ypos);
      } else {
        if (!Number.isFinite(Number(cmd.x)) || !Number.isFinite(Number(cmd.y))) {
          return { ok: false, error: "Invalid x/y coordinates" };
        }
        tx = clampInt(cmd.x, 0, entry.xmax, entry.xpos);
        ty = clampInt(cmd.y, 0, entry.ymax, entry.ypos);
      }
      const res = await thinginoRequest(host, `/x/json-motor.cgi?d=h&x=${tx}&y=${ty}`);
      if (res?.data?.code && res.data.code !== 200) {
        return { ok: false, error: res.data?.error?.message || "PTZ goto failed" };
      }
      entry.xpos = tx;
      entry.ypos = ty;
      shouldRefreshAsync = true;
    } else if (action === "home") {
      const homePreset = (entry.presets || []).find((p) => p.id === 0);
      if (homePreset) {
        await thinginoRequest(host, "/x/json-motor.cgi?d=pr&n=0");
        entry.xpos = clampInt(homePreset.x, 0, entry.xmax, Math.round(entry.xmax / 2));
        entry.ypos = clampInt(homePreset.y, 0, entry.ymax, Math.round(entry.ymax / 2));
      } else {
        const cx = Math.round(entry.xmax / 2);
        const cy = Math.round(entry.ymax / 2);
        await thinginoRequest(host, `/x/json-motor.cgi?d=h&x=${cx}&y=${cy}`);
        entry.xpos = cx;
        entry.ypos = cy;
      }
      shouldRefreshAsync = true;
    } else if (action === "calibrate") {
      await thinginoRequest(host, "/x/json-motor.cgi?d=r");
      shouldRefreshAsync = true;
    } else if (action === "stop") {
      await thinginoRequest(host, "/x/json-motor.cgi?d=s");
      shouldRefreshAsync = true;
    } else if (action === "preset_go") {
      const id = Number(cmd.presetId);
      if (!Number.isInteger(id) || id < 0) {
        return { ok: false, error: "Invalid presetId" };
      }
      const res = await thinginoRequest(host, `/x/json-motor.cgi?d=pr&n=${id}`);
      if (res?.data?.error) {
        return { ok: false, error: res.data.error.message || "Preset run failed" };
      }
      const matched = (entry.presets || []).find((p) => p.id === id);
      if (matched) {
        entry.xpos = clampInt(matched.x, 0, entry.xmax, entry.xpos);
        entry.ypos = clampInt(matched.y, 0, entry.ymax, entry.ypos);
      }
      shouldRefreshAsync = true;
    } else if (action === "preset_save") {
      const desc = String(cmd.description || "")
        .replace(/[&=;\r\n\t\x00-\x1f]/g, " ")
        .trim()
        .slice(0, 40);
      if (!desc) {
        return { ok: false, error: "Preset description is required" };
      }
      const res = await thinginoRequest(host, `/x/json-motor.cgi?d=ps&description=${encodeURIComponent(desc)}`);
      if (res?.data?.error) {
        return { ok: false, error: res.data.error.message || "Preset save failed" };
      }
      const pgRes = await thinginoRequest(host, "/x/json-motor.cgi?d=pg");
      if (pgRes?.data?.code === 200) {
        entry.presets = normalizePresets(pgRes);
      }
    } else if (action === "preset_delete") {
      const id = Number(cmd.presetId);
      if (!Number.isInteger(id) || id < 0) {
        return { ok: false, error: "Invalid presetId" };
      }
      const res = await thinginoRequest(host, `/x/json-motor.cgi?d=pd&n=${id}`);
      if (res?.data?.error) {
        return { ok: false, error: res.data.error.message || "Preset delete failed" };
      }
      const pgRes = await thinginoRequest(host, "/x/json-motor.cgi?d=pg");
      if (pgRes?.data?.code === 200) {
        entry.presets = normalizePresets(pgRes);
      }
    } else {
      return { ok: false, error: `Unsupported PTZ action '${action}'` };
    }

    cache.set(camName, entry);
    if (shouldRefreshAsync) {
      const t = setTimeout(() => {
        refreshStatus(camName)
          .then(() => {
            if (typeof onUpdate === "function") onUpdate("ptz_refresh");
          })
          .catch(() => {});
      }, 450);
      if (typeof t.unref === "function") t.unref();
    }

    return { ok: true, action, camera: camName, ptz: sanitizeEntry(entry) };
  }

  function start() {
    if (!probeUpstream) return;
    syncFromFrigate().catch(() => {});
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      syncFromFrigate().catch(() => {});
    }, 60000);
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
    login,
    probeCamera,
    syncFromFrigate,
    refreshStatus,
    execute,
    getCameraCapabilities,
  };
}

module.exports = { createCameraPtzClient, extractHostFromProducer };
