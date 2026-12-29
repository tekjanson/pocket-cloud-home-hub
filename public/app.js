(() => {
  "use strict";

  const urlParams = new URLSearchParams(window.location.search);
  const initialKiosk = urlParams.get("kiosk") === "1";
  const initialTab = urlParams.get("view") === "wall" || initialKiosk ? "wall" : "overview";
  const initialWallPanel = ["rooms", "floorplan", "climate"].includes(urlParams.get("panel"))
    ? urlParams.get("panel")
    : localStorage.getItem("hh_wall_panel") || "rooms";
  const initialDimMode = ["auto", "day", "dusk", "night"].includes(urlParams.get("dim"))
    ? urlParams.get("dim")
    : localStorage.getItem("hh_wall_dim") || "auto";

  const state = {
    overview: null,
    floorplan: null,
    tab: initialTab,
    kiosk: initialKiosk,
    wallPanel: initialWallPanel,
    wallDimMode: initialDimMode,
    wallWakeUntil: 0,
    lastInteractionAt: Date.now(),
    wakeLockActive: false,
    wakeLockSentinel: null,
    camLastUrls: {},
    sseRetryMs: 3000,
    tempUnit: localStorage.getItem("hh_temp_unit") || "F",
    roomFloorFilter: "all",
    roomCatFilter: "all",
    roomSearch: "",
    z2mFilter: "all",
    z2mSearch: "",
    haDomainFilter: "climate",
    haSearch: "",
    feedSearch: "",
    feedPaused: false,
    feedItems: [],
    selectedRoomId: null,
    camModalCam: null,
    camModalMode: "live",
    camLayout: localStorage.getItem("hh_cam_layout") || "grid",
    camPlayMode: localStorage.getItem("hh_cam_play_mode") || "live",
    camSelectedStream: {},
    camMuted: {},
    camSpotlightCam: null,
    camPtzStep: localStorage.getItem("hh_ptz_step") || "med",
    camEventFilter: "all",
    ptzHoldTimer: null,
    ptzHoldActive: false,
    isInteracting: false,
    pendingConfirm: null,
    sseConnected: false,
    config: null,
    cmdCatalog: null,

    // Floor Plan state
    fpFloor: 1,
    fpEditMode: false,
    fpZoom: 1,
    fpSelectedItemId: null,
    fpDropCoords: null,
    fpUnplacedSearch: "",
    fpSyncLog: "",
    fpSyncRunning: false,

    // Tour Studio state
    tourSessions: [],
    activeTourId: null,
    activeTourDetail: null,
    tourUploadProgress: null,
    tourLocalFrames: [],
    tourExtractLog: "",
    tourExtractTools: [],
    tourExtracting: false,
    tourStreamEs: null,

    // RF & Sensor Mapper state
    rfMap: null,
    rfShowHeatmap: true,
    rfShowMeshLinks: false,
    rfShowSuggested: true,
    rfTracker: null,
    mapperMode: "survey", // "survey" | "locate"
    mapperAutoSampleSteps: true,
    mapperAutoPhotoSteps: 5,
    mapperTourId: "",
    mapperAnchor: { floor: 1, x: 400, y: 300 },
    mapperTrail: [],
    mapperUsb: { connected: false, beacons: [], recentLines: [] },
    mapperSensors: { active: false, headingDeg: null, pitchDeg: null, rollDeg: null, stepCount: 0 },
    mapperCameraActive: false,
    mapperBleBeacons: [],
    mapperLastAutoPhotoStep: 0,

    // 3D House BIM state
    bim: null,
    bimMapperNodes: [],
    bimSelectedPhone: "",
    bimVisibleFloors: [1, 2, 0],
    bimShowWalkPath: true,
    bimShowKeyframes: true,
    bimShowFloorMaps: false,
    bimShowWaymark: true,
    bimShowDevices: true,
    bimShowMeshLinks: true,
    bimMeshLinkMode: "backbone",
    bimDeviceFilter: "active",
    bimShowMovementTrails: true,
    bimCutawayWalls: true,
    bimExplodeFloors: false,
    bimAlignFloor: 2,
    bimAlignStepFt: 1,
    bimAlignScope: "vacuum",
    bimCameraPose: null,
    bimSelectedEntity: null,
    bimAdvancedOpen: false,
    bimWaymarkJsonOpen: false,
    bimWaymarkJsonText: "",
    bimWaymarkFloorOffset: 0,
    bimViewer: null,
    bimLastFrames: [],
  };

  const QUICK_SCENES = [
    { label: "Downstairs Lights", target: "Downstairs lights ", icon: "💡" },
    { label: "Kitchen", target: "kitchen", icon: "🍳" },
    { label: "Sitting & Dining Lamps", target: "sitting and dining lamps", icon: "🛋️" },
    { label: "Bedroom Lights", target: "bedroom lights", icon: "🛏️" },
    { label: "Office", target: "office", icon: "🖥️" },
    { label: "Bedroom 2", target: "bedroom 2", icon: "🛋️" },
    { label: "Stairs", target: "stairs", icon: "🪜" },
    { label: "Foyer", target: "foyer", icon: "🚪" },
    { label: "Night Mode", target: "Downstairs nightmode", icon: "🌙" },
  ];

  const WALL_SCENES = [
    { label: "Downstairs Lights", target: "Downstairs lights ", icon: "💡" },
    { label: "Kitchen", target: "kitchen", icon: "🍳" },
    { label: "Sitting & Dining", target: "sitting and dining lamps", icon: "🛋️" },
    { label: "Bedroom", target: "bedroom lights", icon: "🛏️" },
    { label: "Office", target: "office", icon: "🖥️" },
    { label: "Bedroom 2", target: "bedroom 2", icon: "🛋️" },
    { label: "Stairs", target: "stairs", icon: "🪜" },
    { label: "Night Mode", target: "Downstairs nightmode", icon: "🌙" },
  ];

  const WALL_ROOM_ORDER = [
    "sitting_room",
    "kitchen",
    "dining_room",
    "office",
    "bedroom",
    "bedroom_2",
    "foyer",
    "stairs",
    "garage",
  ];

  function esc(v) {
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtTemp(c) {
    if (typeof c !== "number" || !Number.isFinite(c)) return "—";
    if (state.tempUnit === "C") return `${c.toFixed(1)}°C`;
    return `${((c * 9) / 5 + 32).toFixed(1)}°F`;
  }

  function fmtAgo(isoOrMs) {
    if (!isoOrMs) return "—";
    const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
    if (!Number.isFinite(ms)) return "—";
    const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (sec < 60) return `${sec}s ago`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
    return `${Math.floor(sec / 86400)}d ago`;
  }

  function fmtBytes(bytes) {
    const b = Number(bytes || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1073741824) return `${(b / 1048576).toFixed(1)} MB`;
    return `${(b / 1073741824).toFixed(2)} GB`;
  }

  function fmtMediaSec(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const p = (n) => String(n).padStart(2, "0");
    return `${p(h)}:${p(m)}:${p(r)}`;
  }

  function fmtUptimeSec(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (!s) return "—";
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  async function sendMediaCmd({ sessionId, targetId, provider, action, params = {} }) {
    const res = await apiJson("api/media/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, targetId, provider, action, params }),
    });
    if (res.ok) {
      toast(`Media ${action} sent`, "ok");
    } else {
      toast(res.data.error || `Media ${action} failed`, "err");
    }
  }

  async function sendGamepadRoute(targetId) {
    const res = await apiJson("api/gamepad/route", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId, actor: "home-hub" }),
    });
    if (res.ok) {
      toast(`Stadia controller routed to ${targetId}`, "ok");
    } else {
      toast(res.data.error || `Gamepad route to ${targetId} failed`, "err");
    }
  }

  async function sendGamepadMode(mode) {
    const res = await apiJson("api/gamepad/mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode, actor: "home-hub" }),
    });
    if (res.ok) {
      toast(`Gamepad Auto-Follow ${mode === "auto" ? "enabled" : "paused (manual)"}`, "ok");
    } else {
      toast(res.data.error || `Gamepad mode update failed`, "err");
    }
  }

  function toast(msg, kind = "info") {
    const stack = document.getElementById("toastStack");
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3800);
  }

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  async function sendZ2mControl(target, payload, confirmCritical = false) {
    const res = await apiJson("api/z2m/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target, payload, confirmCritical }),
    });
    if (res.status === 409 && res.data && res.data.requiresConfirmation) {
      openConfirmModal(res.data.warning, () => sendZ2mControl(target, payload, true));
      const modalCard = document.querySelector("#confirmModal .modal-card, #confirmModal .modal");
      if (modalCard && window.PocketUI && window.PocketUI.motion) {
        window.PocketUI.motion.pulse(modalCard, "pc-shake-error");
      }
      return;
    }
    if (res.ok) {
      toast(`Sent to ${target}: ${JSON.stringify(payload)}`, "ok");
    } else {
      toast(res.data.error || `Failed controlling ${target}`, "err");
    }
  }

  async function sendHaService(domain, service, data = {}, confirmCritical = false) {
    const res = await apiJson("api/ha/service", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ domain, service, data, confirmCritical }),
    });
    if (res.status === 409 && res.data && res.data.requiresConfirmation) {
      openConfirmModal(res.data.warning, () => sendHaService(domain, service, data, true));
      return;
    }
    if (res.ok) {
      toast(`HA ${domain}.${service} executed`, "ok");
    } else {
      toast(res.data.error || `HA ${domain}.${service} failed`, "err");
    }
  }

  function openConfirmModal(text, onProceed) {
    state.pendingConfirm = onProceed;
    document.getElementById("confirmModalText").textContent = text;
    document.getElementById("confirmModal").classList.add("open");
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove("open");
    if (id === "roomModal") state.selectedRoomId = null;
    if (id === "camModal") {
      stopCameraVideos(document.getElementById("camModalBody"));
      el.querySelector(".modal-box")?.classList.remove("cam-modal-box");
      state.camModalCam = null;
      state.camModalMode = "live";
    }
  }

  const MORE_TABS = new Set(["zigbee", "wifi", "energy", "ha", "floorplan", "tour", "mapper", "ecosystem", "feed", "wall"]);

  function setTab(tab) {
    if (state.tab === "cameras" && tab !== "cameras") {
      stopCameraVideos(document.getElementById("appRoot"));
    }
    if (state.tab === "bim" && tab !== "bim" && state.bimViewer) {
      try {
        if (typeof state.bimViewer.getCameraPose === "function") {
          state.bimCameraPose = state.bimViewer.getCameraPose();
        }
        state.bimViewer.destroy();
      } catch {}
      state.bimViewer = null;
    }
    state.tab = tab;
    document.body.classList.toggle("wall-mode", tab === "wall");
    document.querySelectorAll("[data-tab]").forEach((el) => {
      el.classList.toggle("active", el.getAttribute("data-tab") === tab);
    });
    document.querySelectorAll("[data-more-tab]").forEach((el) => {
      el.classList.toggle("active", el.getAttribute("data-more-tab") === tab);
    });
    const deskMore = document.getElementById("deskTabMore");
    if (deskMore) {
      deskMore.classList.toggle("active", new Set(["floorplan", "tour", "mapper", "feed", "wall"]).has(tab));
    }
    const moreBtn = document.getElementById("mobTabMore");
    if (moreBtn) moreBtn.classList.toggle("active", MORE_TABS.has(tab));
    closeModal("moreSheet");
    if (tab === "floorplan" && !state.floorplan) refreshFloorplan();
    if (tab === "floorplan" && !state.rfMap) refreshRfMap();
    if (tab === "bim") {
      refreshBim();
      refreshBimMapperNodes();
    }
    if (tab === "tour") refreshTourSessions();
    if (tab === "mapper") {
      if (!state.floorplan) refreshFloorplan();
      if (!state.rfMap) refreshRfMap();
      if (!state.tourSessions.length) refreshTourSessions();
    }
    render(true);
  }

  function renderHeader() {
    const ov = state.overview;
    if (!ov) return;
    const pillars = (ov.ecosystem && ov.ecosystem.pillars) || [];
    const pillsHtml = pillars
      .map((p) => {
        let cls = "pill-rose";
        let label = p.name
          .replace("Home Assistant", "HA")
          .replace("Frigate NVR", "Frigate")
          .replace("Zigbee2MQTT", "Z2M")
          .replace("Mosquitto MQTT", "MQTT")
          .replace("Google Mesh WiFi", "Wi-Fi")
          .replace("Pocket Cloud", "Cluster");
        if (p.id === "ha") {
          cls = p.authenticated ? "pill-green" : p.online ? "pill-amber" : "pill-rose";
          label += p.authenticated ? "" : p.online ? " (Token)" : " (Off)";
        } else {
          cls = p.online ? "pill-green" : "pill-rose";
        }
        return `<span class="pill ${cls}" title="${esc(p.detail || "")}"><span class="pill-dot"></span>${esc(label)}</span>`;
      })
      .join("");
    document.getElementById("statusPills").innerHTML = pillsHtml;

    const s = ov.summary || {};
    const lockTxt = s.locksTotal > 0 && s.locksUnknown === s.locksTotal
      ? `${s.locksTotal} locks standby`
      : s.locksLocked === s.locksTotal
        ? "All locked"
        : `${s.locksLocked}/${s.locksTotal} locked`;
    const subText = `${s.lightsOn}/${s.lightsTotal} lights • ${s.totalPowerWatts}W • ${lockTxt} • ${state.sseConnected ? "Live SSE" : "Polling"}`;
    document.getElementById("topSubtitle").textContent = subText;
    const mobSub = document.getElementById("mobSubtitle");
    if (mobSub) mobSub.textContent = `${s.lightsOn}/${s.lightsTotal} 💡 • ${s.totalPowerWatts}W • ${fmtTemp(s.avgIndoorTempC)}`;
    const mobDot = document.getElementById("mobSseDot");
    if (mobDot) mobDot.classList.toggle("offline", !state.sseConnected);
    document.getElementById("btnTempUnit").textContent = `°${state.tempUnit}`;

    const setEl = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };
    setEl("moreZigbeeMeta", `${s.z2mTotal ?? 0} devs`);
    setEl("moreWifiMeta", s.wifiPucksTotal ? `${s.wifiPucksOnline}/${s.wifiPucksTotal} • ${s.wifiHealthScore ?? "—"}/100` : "—");
    setEl("moreEnergyMeta", `${s.totalPowerWatts ?? 0} W`);
    const ha = ov.homeAssistant || {};
    setEl("moreHaMeta", ha.authenticated ? `${ha.entityCount} entities` : ha.reachable ? "Token needed" : "Offline");
    setEl("moreLocksMeta", lockTxt);
    setEl("moreTempMeta", `°${state.tempUnit}`);
    const ecoBadge = document.getElementById("moreEcoBadge");
    if (ecoBadge) {
      const n = Number(s.alertsCount || 0);
      ecoBadge.style.display = n > 0 ? "inline-flex" : "none";
      ecoBadge.textContent = `${n} alert${n === 1 ? "" : "s"}`;
    }
    const moreDot = document.getElementById("mobMoreDot");
    if (moreDot) {
      const explicitlyUnlocked = Math.max(0, (s.locksTotal || 0) - (s.locksLocked || 0) - (s.locksUnknown || 0));
      const hasAlert = (s.alertsCount || 0) > 0 || explicitlyUnlocked > 0;
      moreDot.style.display = hasAlert ? "block" : "none";
    }
  }

  function renderDeviceRow(d) {
    const st = d.state || {};
    const isOn = st.state === "ON" || st.lock_state === "unlocked" || st.state === "UNLOCK";
    const bri = typeof st.brightness === "number" ? st.brightness : 254;
    const briPct = Math.round((bri / 254) * 100);
    const watts = typeof st.power === "number" ? `${st.power}W` : null;
    const temp = typeof st.temperature === "number" ? fmtTemp(st.temperature) : null;
    const hum = typeof st.humidity === "number" ? `${st.humidity}%` : null;
    const bat = typeof st.battery === "number" ? `${st.battery}%` : null;
    const lqi = typeof st.linkquality === "number" ? st.linkquality : null;

    let ctrlHtml = "";
    if (d.category === "light" || d.category === "switch") {
      ctrlHtml += `<button class="btn btn-sm ${st.state === "ON" ? "btn-amber" : "btn-teal"}" data-action="toggle-dev" data-source="${esc(d.source)}" data-target="${esc(d.name)}" data-entity="${esc(d.entityId || "")}" data-state="${esc(st.state || "OFF")}">${st.state === "ON" ? "Turn OFF" : "Turn ON"}</button>`;
    } else if (d.category === "lock") {
      const locked = st.lock_state === "locked" || st.state === "LOCK";
      ctrlHtml += `<button class="btn btn-sm ${locked ? "btn-amber" : "btn-teal"}" data-action="toggle-lock" data-target="${esc(d.name)}" data-locked="${locked ? "1" : "0"}">${locked ? "Unlock" : "Lock"}</button>`;
    }

    let sliderHtml = "";
    if (d.category === "light" && d.capabilities && d.capabilities.hasBrightness) {
      sliderHtml = `<div class="row" style="margin-top:6px"><span class="xs num" style="min-width:44px">Bri ${briPct}%</span><input type="range" min="1" max="254" value="${bri}" data-action="bri-slider" data-source="${esc(d.source)}" data-target="${esc(d.name)}" data-entity="${esc(d.entityId || "")}" /></div>`;
    }

    return `<div class="dev-row ${isOn ? "on" : ""}">
      <div class="between">
        <div>
          <strong>${esc(d.name)}</strong>
          ${d.criticalWarning ? '<span class="pill pill-rose" title="' + esc(d.criticalWarning) + '">CRITICAL</span>' : ""}
          ${d.source === "ha" ? '<span class="pill pill-indigo">HA</span>' : ""}
          <div class="xs">
            ${d.availability === "offline" ? '<span style="color:#fb7185">offline</span> • ' : ""}
            ${watts ? `<span class="num">${watts}</span> • ` : ""}
            ${temp ? `<span class="num">${temp}</span> • ` : ""}
            ${hum ? `<span class="num">${hum}</span> • ` : ""}
            ${st.occupancy === true ? '<span style="color:#4ade80">Motion</span> • ' : ""}
            ${st.lock_state ? `${esc(st.lock_state)} • ` : ""}
            ${bat ? `🔋 ${bat} • ` : ""}
            ${lqi !== null ? `LQI ${lqi}` : esc(d.description || d.category)}
          </div>
        </div>
        <div class="row">${ctrlHtml}</div>
      </div>
      ${sliderHtml}
    </div>`;
  }

  function renderRoomCard(r) {
    const anyLit = r.lightsOn > 0;
    const meta = [];
    if (r.tempC !== null) meta.push(fmtTemp(r.tempC));
    if (r.humidity !== null) meta.push(`${r.humidity}% RH`);
    if (r.powerWatts > 0) meta.push(`${r.powerWatts}W`);

    const badges = [];
    if (r.occupancy === true) badges.push('<span class="pill pill-green">Occupied</span>');
    if (r.locks.length) {
      const anyUnlocked = r.locks.some((l) => l.locked === false);
      const allLocked = r.locks.every((l) => l.locked === true);
      if (anyUnlocked) badges.push('<span class="pill pill-rose">🔓 Unlocked</span>');
      else if (allLocked) badges.push('<span class="pill pill-green">🔒 Locked</span>');
      else badges.push('<span class="pill">🔒 Standby</span>');
    }
    if (r.cameras.length) badges.push(`<span class="pill pill-sky">📷 ${r.cameras.length}</span>`);

    return `<div class="room-card ${anyLit ? "lit" : ""}">
      <div class="between" style="cursor:pointer" data-action="open-room" data-room="${esc(r.id)}">
        <div>
          <strong style="font-size:0.98rem">${esc(r.name)}</strong>
          <div class="small num">${meta.join(" • ") || `${r.devices.length} devices`}</div>
        </div>
        <span class="pill ${anyLit ? "pill-amber" : ""}">${r.lightsOn}/${r.lightsTotal} 💡</span>
      </div>
      ${badges.length ? `<div class="row" style="margin-top:8px">${badges.join("")}</div>` : ""}
      <div class="between" style="margin-top:10px">
        <div class="row">
          ${r.lightsTotal > 0 ? `<button class="btn btn-sm btn-teal" data-action="room-lights" data-room="${esc(r.id)}" data-state="ON">On</button><button class="btn btn-sm" data-action="room-lights" data-room="${esc(r.id)}" data-state="OFF">Off</button>` : ""}
        </div>
        <button class="btn btn-sm btn-ghost" data-action="open-room" data-room="${esc(r.id)}">Open (${r.devices.length}) &rarr;</button>
      </div>
    </div>`;
  }

  function renderOverview() {
    const ov = state.overview;
    const s = ov.summary;
    const zGroups = new Map(((ov.zigbee && ov.zigbee.groups) || []).map((g) => [g.friendlyName, g]));
    const zDevs = new Map(((ov.zigbee && ov.zigbee.devices) || []).map((d) => [d.name, d]));
    const ha = ov.homeAssistant || {};
    const climList = (ha.authenticated && ha.sections && ha.sections.climate) || [];
    const mainTherm = climList[0];

    const locksStandby = s.locksTotal > 0 && s.locksUnknown === s.locksTotal;
    const locksUnlockedCount = Math.max(0, (s.locksTotal || 0) - (s.locksLocked || 0) - (s.locksUnknown || 0));
    const lockHeroVal = locksStandby
      ? `${s.locksTotal} Standby`
      : s.locksLocked === s.locksTotal
        ? "All Locked"
        : `${locksUnlockedCount} Unlocked`;
    const lockHeroColor = locksUnlockedCount > 0 ? "#fb7185" : s.locksLocked === s.locksTotal ? "#4ade80" : "#94a3b8";
    const lockHeroSub = locksStandby
      ? "Battery locks sleeping • tap to lock"
      : `${s.locksLocked}/${s.locksTotal} doors secured`;

    const kpis = `<div class="kpi-grid kpi-grid-4 hero-grid">
      <div class="kpi-card" data-jump="rooms">
        <div class="kpi-label">Lights</div>
        <div class="kpi-val num" style="color:${s.lightsOn > 0 ? "#fbbf24" : "#94a3b8"}">${s.lightsOn} / ${s.lightsTotal}</div>
        <div class="kpi-sub">${s.lightsOn > 0 ? "Active across rooms" : "All lights off"}</div>
      </div>
      <div class="kpi-card" data-jump="rooms">
        <div class="kpi-label">Climate</div>
        <div class="kpi-val num" style="color:#38bdf8">${fmtTemp(s.avgIndoorTempC)}</div>
        <div class="kpi-sub">${s.avgIndoorHumidity ?? "—"}% RH${mainTherm && mainTherm.attributes ? ` • Set ${esc(mainTherm.attributes.temperature ?? "—")}°` : ""}</div>
      </div>
      <div class="kpi-card" data-jump="energy">
        <div class="kpi-label">Power</div>
        <div class="kpi-val num" style="color:#10b981">${s.totalPowerWatts} W</div>
        <div class="kpi-sub">~$${s.estMonthlyCostUsd}/mo (${s.estDailyKwh} kWh/d)</div>
      </div>
      <div class="kpi-card" data-jump="rooms">
        <div class="kpi-label">Doors</div>
        <div class="kpi-val num" style="color:${lockHeroColor}">${esc(lockHeroVal)}</div>
        <div class="kpi-sub">${esc(lockHeroSub)}</div>
      </div>
    </div>`;

    const scenesHtml = `<div class="scenes-bar">
      ${QUICK_SCENES.map((sc) => {
        const g = zGroups.get(sc.target) || zDevs.get(sc.target);
        const on = g && g.state && g.state.state === "ON";
        return `<button class="scene-chip ${on ? "on" : ""}" data-action="toggle-dev" data-source="z2m" data-target="${esc(sc.target)}" data-state="${on ? "ON" : "OFF"}">${sc.icon} ${esc(sc.label)}</button>`;
      }).join("")}
      <button class="scene-chip" data-action="lock-all">&#x1F512; Lock All Doors</button>
    </div>`;

    // Active-first room cards right below scenes for instant phone control
    const allRooms = [];
    for (const fl of ov.house.floors || []) {
      for (const r of fl.rooms || []) {
        if (r.devices.length > 0 || r.cameras.length > 0 || r.climate.length > 0) {
          allRooms.push({ ...r, _floorName: fl.name });
        }
      }
    }
    allRooms.sort((a, b) => {
      const score = (x) => (x.lightsOn > 0 ? 100 : 0) + (x.occupancy ? 40 : 0) + (x.locks.some((l) => l.locked === false) ? 200 : 0) + (x.lightsTotal > 0 ? 10 : 0) + Math.min(9, x.devices.length);
      return score(b) - score(a);
    });
    const topRoomsHtml = `<div class="mob-section-head">
      <div class="floor-heading" style="margin:6px 0">Your Rooms <span class="xs">(${allRooms.length} zones)</span></div>
      <div class="row" style="gap:6px">
        <button class="btn btn-sm" data-jump="bim">3D Map &rarr;</button>
        <button class="btn btn-sm btn-primary" data-jump="rooms">All Rooms &rarr;</button>
      </div>
    </div>
    <div class="rooms-grid" style="margin-bottom:16px">${allRooms.slice(0, 6).map(renderRoomCard).join("")}</div>`;

    const mediaState = ov.media || { sessions: [], targets: [], recentProgress: [] };
    const sessions = Array.isArray(mediaState.sessions) ? mediaState.sessions : [];
    const mediaTargets = Array.isArray(mediaState.targets) ? mediaState.targets : [];
    const recentMedia = Array.isArray(mediaState.recentProgress) ? mediaState.recentProgress : [];
    const castSpeakers = mediaTargets.filter((t) => t && (t.kind === "cast" || String(t.id || "").startsWith("cast:")));
    const castIntercoms = Array.isArray(mediaState.intercoms) ? mediaState.intercoms : [];
    const anyCastPlaying = castSpeakers.some((sp) => sp.playing);

    let mediaHtml = "";
    if (sessions.length || recentMedia.length || castSpeakers.length) {
      const sessHtml = sessions.map((sess) => {
        const m = sess.media || {};
        const isPaused = sess.state === "paused";
        const pct = typeof sess.progressPct === "number" ? Math.min(100, sess.progressPct) : 0;
        const otherTargets = mediaTargets.filter((t) => t.online && t.id !== sess.targetId);
        return `<div class="dev-row on" style="margin-bottom:8px">
          <div class="between">
            <div>
              <strong>${esc(m.title || "Media Stream")}</strong>
              <span class="pill pill-sky">${esc(sess.provider || "media")}</span>
              <span class="pill ${isPaused ? "pill-amber" : "pill-green"}">${isPaused ? "PAUSED" : "PLAYING"}</span>
              <div class="xs" style="margin-top:3px">
                ${esc(sess.targetLabel || sess.targetId)}${sess.roomId ? ` (${esc(sess.roomId)})` : ""} •
                <span class="num">${fmtMediaSec(sess.positionSec || 0)}${sess.durationSec ? ` / ${fmtMediaSec(sess.durationSec)}` : ""}</span>
                ${sess.chapter !== null && sess.chapter !== undefined ? ` • Ch ${sess.chapter + 1}` : ""}
              </div>
            </div>
            <div class="row">
              <button class="btn btn-sm" data-action="media-cmd" data-session="${esc(sess.sessionId)}" data-cmd="seek" data-sec="-30">&laquo; -30s</button>
              <button class="btn btn-sm ${isPaused ? "btn-teal" : "btn-amber"}" data-action="media-cmd" data-session="${esc(sess.sessionId)}" data-cmd="${isPaused ? "resume" : "pause"}">${isPaused ? "&#9654; Resume" : "&#9208; Pause"}</button>
              <button class="btn btn-sm" data-action="media-cmd" data-session="${esc(sess.sessionId)}" data-cmd="seek" data-sec="30">+30s &raquo;</button>
              <button class="btn btn-sm btn-danger" data-action="media-cmd" data-session="${esc(sess.sessionId)}" data-cmd="stop">&#9209; Stop</button>
            </div>
          </div>
          ${sess.durationSec > 0 ? `<div class="bar-track" style="margin-top:8px"><div class="bar-fill" style="width:${pct}%"></div></div>` : ""}
          <div class="between" style="margin-top:8px">
            <div class="row" style="flex:1;min-width:160px">
              <span class="xs num" style="min-width:46px">Vol ${sess.volume ?? 75}%</span>
              <input type="range" min="0" max="100" value="${sess.volume ?? 75}" data-action="media-vol" data-session="${esc(sess.sessionId)}" style="max-width:180px" />
            </div>
            ${otherTargets.length ? `<div class="row">
              <select class="media-move-sel" data-session="${esc(sess.sessionId)}" style="width:auto;padding:4px 8px;font-size:0.78rem">
                <option value="">Move playback to...</option>
                ${otherTargets.map((t) => `<option value="${esc(t.id)}">${esc(t.label)}</option>`).join("")}
              </select>
            </div>` : ""}
          </div>
        </div>`;
      }).join("");

      const recHtml = !sessions.length && recentMedia.length ? `<div class="media-continue-grid" style="margin-bottom:8px">
        ${recentMedia.slice(0, 4).map((r) => `<div class="dev-row">
          <div class="between">
            <div>
              <strong>${esc(r.title)}</strong>
              <div class="xs">${esc(r.provider)} • ${fmtMediaSec(r.positionSec)}${r.durationSec ? ` / ${fmtMediaSec(r.durationSec)} (${r.progressPct || 0}%)` : ""}</div>
            </div>
            ${r.sourceKind === "file" ? `<button class="btn btn-sm btn-teal" data-action="media-resume" data-provider="${esc(r.provider)}" data-media="${esc(r.mediaId)}" data-target="${esc(r.lastTargetId || "")}">Resume</button>` : '<span class="pill">Disc</span>'}
          </div>
          <div class="bar-track" style="margin-top:6px"><div class="bar-fill" style="width:${Math.min(100, r.progressPct || 0)}%"></div></div>
        </div>`).join("")}
      </div>` : "";

      const intercomStripHtml = castIntercoms.length ? `<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <span class="xs" style="font-weight:700">Intercoms:</span>
        ${castIntercoms.map((ic) => `<span class="pill" style="gap:6px">
          <span>${esc(ic.name || `${ic.labelA} <-> ${ic.labelB}`)}</span>
          <a href="/sound-caster/?intercom=${encodeURIComponent(ic.id)}&station=A" style="color:var(--sky);text-decoration:none;font-weight:700">A</a>
          <a href="/sound-caster/?intercom=${encodeURIComponent(ic.id)}&station=B" style="color:var(--sky);text-decoration:none;font-weight:700">B</a>
        </span>`).join("")}
      </div>` : "";

      const castHtml = castSpeakers.length ? `<div style="margin-top:8px">
        <div class="between" style="margin-bottom:6px">
          <span class="xs" style="font-weight:700">Google Cast Speakers &amp; Groups (${castSpeakers.length})</span>
          <a class="xs" href="/sound-caster/" style="color:var(--sky);text-decoration:none;font-weight:600">Open Sound Caster &rarr;</a>
        </div>
        <div class="media-continue-grid">
          ${castSpeakers.map((sp) => `<div class="dev-row ${sp.playing ? "on" : ""}">
            <div class="between">
              <div>
                <strong>${sp.isGroup ? "&#x1F3E0;" : "&#x1F508;"} ${esc(sp.label || sp.id)}</strong>
                <div class="xs">${esc(sp.title || (sp.app && sp.app.displayName) || (sp.roomId || "Cast"))}</div>
              </div>
              <div class="row">
                <button class="btn btn-sm" data-action="cast-mute" data-target="${esc(sp.id)}" data-muted="${sp.muted ? "1" : "0"}">${sp.muted ? "&#x1F507;" : "&#x1F50A;"}</button>
                ${sp.playing ? `<button class="btn btn-sm btn-danger" data-action="cast-stop" data-target="${esc(sp.id)}">&#9209;</button>` : ""}
              </div>
            </div>
            <div class="row" style="margin-top:6px">
              <span class="xs num" style="min-width:46px">Vol ${sp.volume ?? 50}%</span>
              <input type="range" min="0" max="100" value="${sp.volume ?? 50}" data-action="cast-vol" data-target="${esc(sp.id)}" style="flex:1" />
            </div>
          </div>`).join("")}
        </div>
        ${intercomStripHtml}
      </div>` : "";

      const mediaOpen = sessions.length > 0 || anyCastPlaying;
      mediaHtml = `<details class="card bim-advanced-details" style="margin-bottom:14px" ${mediaOpen ? "open" : ""}>
        <summary>
          <span>&#x1F3AC; Media, Speakers &amp; Intercoms</span>
          <span class="pill ${sessions.length || anyCastPlaying ? "pill-green" : "pill-sky"}">${sessions.length ? `${sessions.length} playing` : `${castSpeakers.length} speakers`}</span>
        </summary>
        <div class="bim-advanced-body">${sessHtml}${recHtml}${castHtml}</div>
      </details>`;
    }

    const gpState = ov.gamepad || { mode: "auto", route: null, nodes: [] };
    const gpNodes = Array.isArray(gpState.nodes) ? gpState.nodes : [];
    let gamepadHtml = "";
    if (gpNodes.length || gpState.route) {
      const rxNode = gpNodes.find((n) => n.receiver && n.receiver.connected) || null;
      const activeTarget = (gpState.route && gpState.route.activeTargetId) || (rxNode && rxNode.activeTargetId) || (gpNodes[0] && gpNodes[0].activeTargetId) || "game-host-1";
      const gpMode = gpState.mode || (rxNode && rxNode.routingMode) || (gpNodes[0] && gpNodes[0].routingMode) || "auto";
      const nextMode = gpMode === "auto" ? "manual" : "auto";
      const targetChoices = gpNodes.length
        ? gpNodes.slice().sort((a, b) => (a.sunshineHost === b.sunshineHost ? a.nodeId.localeCompare(b.nodeId) : a.sunshineHost ? -1 : 1))
        : (gpState.route && Array.isArray(gpState.route.targets) ? gpState.route.targets : []);
      const buttonsHtml = targetChoices.map((n) => {
        const tid = n.nodeId || n.id;
        const isActive = tid === activeTarget;
        const actDetail = n.activity && n.activity.kind && n.activity.kind !== "idle" ? n.activity.detail : null;
        const lbl = n.sunshineHost ? `${tid} (Sunshine Host)` : tid;
        const suffix = actDetail ? ` · ${actDetail}` : "";
        return `<button class="btn btn-sm ${isActive ? "btn-teal" : ""}" data-action="gamepad-route" data-target="${esc(tid)}">${isActive ? "&#x2713; " : ""}${esc(lbl + suffix)}</button>`;
      }).join("");
      gamepadHtml = `<details class="card bim-advanced-details" style="margin-bottom:14px" ${rxNode ? "open" : ""}>
        <summary>
          <span>&#x1F3AE; Stadia Gamepad Router</span>
          <span class="row" style="gap:6px">
            <span class="pill ${rxNode ? "pill-green" : "pill-sky"}">${rxNode ? `On ${esc(rxNode.nodeId)}` : `Target: ${esc(activeTarget)}`}</span>
          </span>
        </summary>
        <div class="bim-advanced-body">
          <div class="between" style="margin-bottom:8px">
            <span class="xs">${rxNode ? `Connected on ${esc(rxNode.nodeId)}` : "Controller standby"}</span>
            <button class="btn btn-sm ${gpMode === "auto" ? "btn-teal" : ""}" data-action="gamepad-mode" data-mode="${esc(nextMode)}">Auto-Follow: ${gpMode === "auto" ? "ON" : "OFF"}</button>
          </div>
          <div class="row" style="flex-wrap:wrap;gap:8px">${buttonsHtml}</div>
        </div>
      </details>`;
    }

    const featuredRoom = ov.house.featuredRoom || {};
    const featuredCam = featuredRoom.camera;
    const featuredSnapUrl = featuredCam ? `${featuredCam.snapshotUrl}?t=${Math.floor(Date.now() / 4000)}` : "";
    const featuredDevs = (featuredRoom.devices || []).filter((d) => d.category === "light" || d.category === "switch");

    const featuredCard = `<div class="card">
      <div class="card-title">
        <span>&#x1F319; ${esc(featuredRoom.roomLabel || "Bedroom 2")}</span>
        <span class="pill pill-sky num">${fmtTemp(featuredRoom.tempC)} • ${featuredRoom.humidity ?? "—"}% RH</span>
      </div>
      ${featuredCam && ov.frigate && ov.frigate.reachable ? `<div class="cam-frame" style="margin-bottom:10px">
        <img src="${esc(featuredSnapUrl)}" alt="Room Cam" data-live-cam="${esc(featuredCam.name)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" />
        <div class="cam-fallback" style="display:none">Camera stream unavailable</div>
        <div class="cam-overlay">
          <span class="pill pill-green">${esc(featuredCam.cameraFps)} fps</span>
          <div class="cam-overlay-chips">
            ${featuredCam.ptz && featuredCam.ptz.supported ? '<span class="pill pill-sky">PTZ</span>' : ""}
            <button type="button" class="btn btn-sm" data-action="open-cam" data-cam="${esc(featuredCam.name)}">Live &amp; Controls</button>
          </div>
        </div>
      </div>` : '<div class="xs" style="margin-bottom:10px">Climate &amp; lighting active (Frigate video stream offline)</div>'}
      <div class="row">
        ${featuredDevs.map((d) => {
          const on = d.state && d.state.state === "ON";
          return `<button class="btn btn-sm ${on ? "btn-amber" : ""}" data-action="toggle-dev" data-source="z2m" data-target="${esc(d.name)}" data-state="${on ? "ON" : "OFF"}">${esc(d.name)}: ${on ? "ON" : "OFF"}</button>`;
        }).join("")}
      </div>
    </div>`;

    const gar = ov.house.garage || {};
    const secCard = `<div class="card">
      <div class="card-title">
        <span>&#x1F6E1; Doors, Presence &amp; Garage</span>
        <span class="pill ${gar.doorState === "motor_running" ? "pill-amber" : "pill-green"}">${esc(gar.doorState)}</span>
      </div>
      <div class="dev-list">
        ${(ov.house.locks || []).map((l) => {
          const badgeTxt = l.locked === true ? "🔒 Locked" : l.locked === false ? "🔓 Unlocked" : "Standby";
          const btnCls = l.locked === true ? "btn-teal" : l.locked === false ? "btn-danger" : "";
          return `<div class="dev-row">
            <div class="between">
              <span><strong>${esc(l.name)}</strong>${l.battery !== null && l.battery !== undefined ? ` <span class="xs">🔋 ${l.battery}%</span>` : ""}</span>
              <button class="btn btn-sm ${btnCls}" data-action="toggle-lock" data-target="${esc(l.name)}" data-locked="${l.locked === true ? "1" : "0"}">${badgeTxt}</button>
            </div>
          </div>`;
        }).join("")}
        <div class="dev-row">
          <div class="between">
            <span>Presence: Foyer <strong>${s.foyerOccupancy ? "Motion" : "Clear"}</strong> • Sitting <strong>${s.sittingRoomPresence ? "Occupied" : "Clear"}</strong></span>
            <span class="xs">Freezer: ${gar.freezerWatts ?? "—"}W</span>
          </div>
        </div>
        <div class="dev-row">
          <div class="between">
            <span>Garage Door Sensor</span>
            <span class="pill num">${gar.garageDoorWatts ?? gar.zrp2Watts ?? "—"}W (${esc(gar.doorState)})</span>
          </div>
        </div>
      </div>
    </div>`;

    let smartCard = "";
    if (ha.authenticated) {
      const isUsefulHa = (e) => {
        if (!e || !e.entityId) return false;
        const dom = e.domain || e.entityId.split(".")[0];
        if (["update", "button", "number", "select"].includes(dom)) return false;
        const st = String(e.state || "").toLowerCase();
        if (!st || st === "unknown" || st === "unavailable") return false;
        return true;
      };
      const clim = climList;
      const veh = ((ha.sections && ha.sections.vehicles) || [])
        .filter((v) => isUsefulHa(v) && (v.entityId.includes("battery_level") || v.entityId.includes("range") || v.entityId.includes("power") || v.domain === "switch" || v.domain === "lock"))
        .slice(0, 4);
      const prn = ((ha.sections && ha.sections.printer3d) || [])
        .filter((p) => isUsefulHa(p) && (p.entityId.includes("print_status") || p.entityId.includes("print_progress") || p.entityId.includes("nozzle_temperature")))
        .slice(0, 3);
      smartCard = `<div class="card">
        <div class="card-title">
          <span>&#x1F3E0; Climate &amp; Home Systems</span>
          <span class="pill pill-green">${ha.entityCount} entities</span>
        </div>
        <div class="dev-list">
          ${clim.map((c) => `<div class="dev-row"><div class="between"><strong>${esc(c.friendlyName)}</strong><span class="pill pill-sky">${esc(c.state)} • ${esc(c.attributes?.current_temperature ?? "?")}° → ${esc(c.attributes?.temperature ?? "?")}°</span></div></div>`).join("")}
          ${veh.map((v) => `<div class="dev-row"><div class="between"><span>${esc(v.friendlyName)}</span><strong class="num">${esc(v.state)} ${esc(v.attributes?.unit_of_measurement || "")}</strong></div></div>`).join("")}
          ${prn.map((p) => `<div class="dev-row"><div class="between"><span>${esc(p.friendlyName)}</span><strong class="num">${esc(p.state)} ${esc(p.attributes?.unit_of_measurement || "")}</strong></div></div>`).join("")}
        </div>
        <div class="row" style="margin-top:10px">
          <button class="btn btn-sm btn-primary" data-jump="ha">Explore HA</button>
          <button class="btn btn-sm" data-jump="bim">3D Map</button>
          <button class="btn btn-sm" data-jump="energy">Energy</button>
        </div>
      </div>`;
    } else {
      smartCard = `<div class="card">
        <div class="card-title">
          <span>&#x1F5FA; 3D House Map &amp; Setup</span>
          <span class="pill pill-sky">Waymark Synced</span>
        </div>
        <p class="small" style="margin:0 0 10px">View your 3D house &amp; Zigbee mesh in <strong>3D Map</strong>, or link a Home Assistant token to unlock climate, vehicles, and appliances.</p>
        <div class="row">
          <button class="btn btn-sm btn-primary" data-jump="bim">Open 3D Map</button>
          <button class="btn btn-sm" id="btnQuickLinkHa">&#x1F511; Link HA Token</button>
        </div>
      </div>`;
    }

    const cmdCatalog = state.cmdCatalog || {};
    const catalogGroups = Array.isArray(cmdCatalog.groups) ? cmdCatalog.groups : [];
    const catalogActions = Array.isArray(cmdCatalog.actions) ? cmdCatalog.actions : [];
    const quickChips = [];
    for (const g of catalogGroups.slice(0, 4)) {
      quickChips.push(
        `<button class="scene-chip" type="button" data-action="cmd-dispatch" data-cmd="home.group.control" data-group="${esc(g.slug || g.id)}" data-state="ON">${esc(g.label || g.id)} ON</button>`,
        `<button class="scene-chip" type="button" data-action="cmd-dispatch" data-cmd="home.group.control" data-group="${esc(g.slug || g.id)}" data-state="OFF">${esc(g.label || g.id)} OFF</button>`
      );
    }
    for (const act of catalogActions.filter((a) => a && ["sound.speakers.list", "hud.dashboard", "media.status"].includes(a.id)).slice(0, 4)) {
      quickChips.push(
        `<button class="scene-chip" type="button" data-action="cmd-dispatch" data-cmd="${esc(act.id)}">${esc(act.title || act.id)}</button>`
      );
    }
    const quickActionsHtml = quickChips.length
      ? `<div class="card cmd-quick-card">
          <div class="card-title">
            <span>&#x26A1; Command Bus Quick Actions</span>
            <span class="cmd-quick-meta">${esc(String(catalogActions.length))} capabilities</span>
          </div>
          <div class="cmd-quick-grid">${quickChips.join("")}</div>
        </div>`
      : "";

    return `${kpis}${scenesHtml}${quickActionsHtml}${topRoomsHtml}<div class="featured-grid">${featuredCard}${secCard}${smartCard}</div>${mediaHtml}${gamepadHtml}`;
  }

  // ---------------- Floor Plan Tab ----------------

  function fpRoomPoints(r) {
    if (r && Array.isArray(r.points) && r.points.length >= 3) {
      return r.points.map((p) => ({ x: Number(p.x) || 0, y: Number(p.y) || 0 }));
    }
    const x = Number(r?.x) || 0;
    const y = Number(r?.y) || 0;
    const w = Number(r?.width) || 120;
    const h = Number(r?.height) || 100;
    return [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
    ];
  }

  function fpPointInPoly(px, py, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i].x, yi = pts[i].y;
      const xj = pts[j].x, yj = pts[j].y;
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-12) + xi) {
        inside = !inside;
      }
    }
    return inside;
  }

  function fpRoomLabelPoint(r) {
    if (!r || !Array.isArray(r.points) || r.points.length < 3) {
      return { x: (Number(r?.x) || 0) + (Number(r?.width) || 120) / 2, y: (Number(r?.y) || 0) + (Number(r?.height) || 100) / 2 };
    }
    const pts = fpRoomPoints(r);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let a = 0, cx = 0, cy = 0;
    for (let i = 0; i < pts.length; i++) {
      const p0 = pts[i];
      const p1 = pts[(i + 1) % pts.length];
      minX = Math.min(minX, p0.x); minY = Math.min(minY, p0.y);
      maxX = Math.max(maxX, p0.x); maxY = Math.max(maxY, p0.y);
      const cross = p0.x * p1.y - p1.x * p0.y;
      a += cross; cx += (p0.x + p1.x) * cross; cy += (p0.y + p1.y) * cross;
    }
    a *= 0.5;
    if (Math.abs(a) > 1e-4) {
      const px = cx / (6 * a), py = cy / (6 * a);
      if (fpPointInPoly(px, py, pts)) return { x: px, y: py };
    }
    for (let gy = 2; gy <= 8; gy += 2) {
      for (let gx = 2; gx <= 8; gx += 2) {
        const tx = minX + ((maxX - minX) * gx) / 10;
        const ty = minY + ((maxY - minY) * gy) / 10;
        if (fpPointInPoly(tx, ty, pts)) return { x: tx, y: ty };
      }
    }
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  }

  function renderFloorplan() {
    const fp = state.floorplan;
    if (!fp) return '<div class="card">Loading Waymark Floor Plan...</div>';

    const floors = Array.isArray(fp.floors) && fp.floors.length ? fp.floors : [1];
    if (!floors.includes(state.fpFloor)) state.fpFloor = floors[0];

    const floorItems = (fp.items || []).filter((it) => (it.floor || 1) === state.fpFloor);
    const rooms = floorItems.filter((it) => it.kind === "room" || String(it.type || "").toLowerCase() === "room");
    const walls = floorItems.filter((it) => it.kind === "wall" || String(it.type || "").toLowerCase() === "wall");
    const fixtures = floorItems.filter(
      (it) => it.kind !== "room" && it.kind !== "wall" && String(it.type || "").toLowerCase() !== "room" && String(it.type || "").toLowerCase() !== "wall"
    );

    // Compute bounding viewBox
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const it of floorItems) {
      if ((it.kind === "room" || String(it.type || "").toLowerCase() === "room") && Array.isArray(it.points) && it.points.length >= 3) {
        for (const p of it.points) {
          minX = Math.min(minX, Number(p.x) || 0);
          minY = Math.min(minY, Number(p.y) || 0);
          maxX = Math.max(maxX, Number(p.x) || 0);
          maxY = Math.max(maxY, Number(p.y) || 0);
        }
        continue;
      }
      const x1 = Number(it.x) || 0;
      const y1 = Number(it.y) || 0;
      const x2 = it.x2 !== undefined ? Number(it.x2) : x1 + (Number(it.width) || 30);
      const y2 = it.y2 !== undefined ? Number(it.y2) : y1 + (Number(it.height) || 30);
      minX = Math.min(minX, x1, x2);
      minY = Math.min(minY, y1, y2);
      maxX = Math.max(maxX, x1, x2);
      maxY = Math.max(maxY, y1, y2);
    }
    if (!Number.isFinite(minX)) { minX = 180; minY = 40; maxX = 880; maxY = 640; }
    const pad = 55;
    const baseW = Math.max(300, maxX - minX + pad * 2);
    const baseH = Math.max(240, maxY - minY + pad * 2);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const vw = baseW / state.fpZoom;
    const vh = baseH / state.fpZoom;
    const vx = cx - vw / 2;
    const vy = cy - vh / 2;

    const svgGrid = `<defs>
      <pattern id="fpGrid" width="40" height="40" patternUnits="userSpaceOnUse">
        <path d="M 40 0 L 0 0 0 40" fill="none" stroke="rgba(148,163,184,0.08)" stroke-width="1"/>
      </pattern>
    </defs>
    <rect x="${vx - 500}" y="${vy - 500}" width="${vw + 1000}" height="${vh + 1000}" fill="url(#fpGrid)" />`;

    const roomsSvg = rooms.map((r) => {
      const x = Number(r.x) || 0, y = Number(r.y) || 0;
      const w = Number(r.width) || 120, h = Number(r.height) || 100;
      const isPoly = Array.isArray(r.points) && r.points.length >= 3;
      const lp = fpRoomLabelPoint(r);
      const rt = r.roomTelemetry;
      const anyOn = rt && rt.lightsOn > 0;
      const occ = rt && rt.occupancy;
      const fill = anyOn ? "rgba(245, 158, 11, 0.12)" : occ ? "rgba(16, 185, 129, 0.10)" : "rgba(30, 41, 59, 0.42)";
      const stroke = occ ? "rgba(16, 185, 129, 0.65)" : anyOn ? "rgba(251, 191, 36, 0.55)" : "rgba(148, 163, 184, 0.35)";
      const subParts = [];
      if (rt && rt.tempC !== null) subParts.push(fmtTemp(rt.tempC));
      if (rt && rt.lightsTotal > 0) subParts.push(`${rt.lightsOn}/${rt.lightsTotal}💡`);
      if (rt && rt.powerWatts > 0) subParts.push(`${rt.powerWatts}W`);
      const primaryRoomId = rt && rt.primaryRoomId ? rt.primaryRoomId : "";
      const shapeSvg = isPoly
        ? `<polygon points="${fpRoomPoints(r).map((p) => `${p.x},${p.y}`).join(" ")}" stroke-linejoin="round" fill="${fill}" stroke="${stroke}" stroke-width="1.5" />`
        : `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="${fill}" stroke="${stroke}" stroke-width="1.5" />`;
      return `<g data-fp-room="${esc(r.id)}" data-house-room="${esc(primaryRoomId)}" style="cursor:pointer">
        ${shapeSvg}
        <text x="${lp.x}" y="${lp.y - 4}" text-anchor="middle" fill="#e8eeff" font-size="13" font-weight="700">${esc(r.label)}</text>
        ${subParts.length ? `<text x="${lp.x}" y="${lp.y + 13}" text-anchor="middle" fill="#94a3b8" font-size="11">${esc(subParts.join(" • "))}</text>` : ""}
      </g>`;
    }).join("");

    const wallsSvg = walls.map((w) => {
      const x1 = Number(w.x) || 0;
      const y1 = Number(w.y) || 0;
      let x2 = w.x2 !== undefined ? Number(w.x2) : x1;
      let y2 = w.y2 !== undefined ? Number(w.y2) : y1;
      if (w.x2 === undefined && w.y2 === undefined) {
        if (Number(w.length) > 0) x2 = x1 + Number(w.length);
        else if (Number(w.height) > 0) y2 = y1 + Number(w.height);
        else if (Number(w.width) > 0) x2 = x1 + Number(w.width);
      }
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#cbd5e1" stroke-width="5" stroke-linecap="round" opacity="0.72" />`;
    }).join("");

    const fixturesSvg = fixtures.map((it) => {
      const x = Number(it.x) || 0, y = Number(it.y) || 0;
      const w = Number(it.width) || 24, h = Number(it.height) || 24;
      const typeLow = String(it.type || "").toLowerCase();
      const ld = it.liveDevice;
      const isSelected = state.fpSelectedItemId === it.id;

      if (ld) {
        const st = ld.state || {};
        const isOn = st.state === "ON" || st.lock_state === "unlocked";
        const cat = ld.category;
        let fill = isOn ? "#fbbf24" : "#1e293b";
        let stroke = isOn ? "#fef08a" : "#38bdf8";
        let iconTxt = "💡";
        if (cat === "switch") {
          fill = isOn ? "#0ea5e9" : "#1e293b";
          stroke = "#38bdf8";
          iconTxt = typeof st.power === "number" ? `${Math.round(st.power)}W` : "🔌";
        } else if (cat === "lock") {
          const locked = st.lock_state === "locked" || st.state === "LOCK";
          fill = locked ? "#10b981" : "#f43f5e";
          stroke = "#fff";
          iconTxt = locked ? "🔒" : "🔓";
        } else if (cat === "camera") {
          fill = "#6366f1";
          stroke = "#c7d2fe";
          iconTxt = "📷";
        } else if (cat === "sensor" || cat === "climate") {
          fill = "#0f172a";
          stroke = "#38bdf8";
          iconTxt = typeof st.temperature === "number" ? fmtTemp(st.temperature) : "🌡";
        }
        return `<g data-fp-item="${esc(it.id)}" style="cursor:pointer">
          ${isOn && cat === "light" ? `<circle cx="${x}" cy="${y}" r="22" fill="rgba(251,191,36,0.22)" />` : ""}
          <circle cx="${x}" cy="${y}" r="14" fill="${fill}" stroke="${isSelected ? "#ffffff" : stroke}" stroke-width="${isSelected ? 3 : 2}" />
          <text x="${x}" y="${y + 4}" text-anchor="middle" fill="#fff" font-size="${iconTxt.length > 2 ? "9" : "12"}" font-weight="700">${esc(iconTxt)}</text>
          <text x="${x}" y="${y + 25}" text-anchor="middle" fill="#cbd5e1" font-size="10">${esc(it.label || ld.name)}</text>
        </g>`;
      }

      if (typeLow === "door") {
        return `<g data-fp-item="${esc(it.id)}" style="cursor:pointer">
          <rect x="${x}" y="${y - 4}" width="${w}" height="8" rx="2" fill="#38bdf8" opacity="0.85" stroke="${isSelected ? "#fff" : "none"}" stroke-width="2" />
          <text x="${x + w / 2}" y="${y - 8}" text-anchor="middle" fill="#7dd3fc" font-size="9">${esc(it.label)}</text>
        </g>`;
      }
      if (typeLow === "window") {
        return `<g data-fp-item="${esc(it.id)}" style="cursor:pointer">
          <rect x="${x - 3}" y="${y}" width="6" height="${Math.max(w, 16)}" rx="2" fill="#60a5fa" opacity="0.8" />
        </g>`;
      }
      return `<g data-fp-item="${esc(it.id)}" style="cursor:pointer">
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="rgba(148,163,184,0.16)" stroke="${isSelected ? "#38bdf8" : "#64748b"}" stroke-width="1.5" />
        <text x="${x + w / 2}" y="${y + h / 2 + 4}" text-anchor="middle" fill="#94a3b8" font-size="10">${esc(it.symbol || "")} ${esc(it.label)}</text>
      </g>`;
    }).join("");

    const dropCrosshair = state.fpEditMode && state.fpDropCoords
      ? `<g pointer-events="none">
          <circle cx="${state.fpDropCoords.x}" cy="${state.fpDropCoords.y}" r="14" fill="rgba(56,189,248,0.18)" stroke="#38bdf8" stroke-width="2" stroke-dasharray="4 2" />
          <line x1="${state.fpDropCoords.x - 18}" y1="${state.fpDropCoords.y}" x2="${state.fpDropCoords.x + 18}" y2="${state.fpDropCoords.y}" stroke="#38bdf8" stroke-width="1.5" />
          <line x1="${state.fpDropCoords.x}" y1="${state.fpDropCoords.y - 18}" x2="${state.fpDropCoords.x}" y2="${state.fpDropCoords.y + 18}" stroke="#38bdf8" stroke-width="1.5" />
        </g>`
      : "";

    const rfOverlaySvg = buildRfOverlaySvg(state.fpFloor, fp, {
      showHeatmap: state.rfShowHeatmap,
      showMeshLinks: state.rfShowMeshLinks,
      showSuggested: state.rfShowSuggested,
      showSamples: false,
    });

    const toolbar = `<div class="card" style="margin-bottom:14px">
      <div class="between">
        <div class="row h-scroll-row">
          ${floors.map((f) => `<button class="btn btn-sm ${state.fpFloor === f ? "btn-primary" : ""}" data-fp-floor="${f}">Floor ${f}</button>`).join("")}
          <button class="btn btn-sm" id="btnFpAddFloor">+ Floor</button>
          <button class="btn btn-sm ${state.fpEditMode ? "btn-amber" : "btn-teal"}" id="btnFpToggleEdit">${state.fpEditMode ? "Editing & Placing" : "Control Mode"}</button>
          <button class="btn btn-sm ${state.rfShowHeatmap ? "btn-teal" : ""}" id="btnFpToggleHeat">RF Heatmap</button>
          <button class="btn btn-sm ${state.rfShowMeshLinks ? "btn-primary" : ""}" id="btnFpToggleLinks">Mesh Links</button>
          <button class="btn btn-sm ${state.rfShowSuggested ? "btn-amber" : ""}" id="btnFpToggleSuggest">Suggested Pins</button>
        </div>
        <div class="row h-scroll-row">
          <button class="btn btn-sm" id="btnFpZoomOut">-</button>
          <button class="btn btn-sm" id="btnFpZoomReset">${Math.round(state.fpZoom * 100)}%</button>
          <button class="btn btn-sm" id="btnFpZoomIn">+</button>
          <button class="btn btn-sm" data-action="rf-scan-mesh">Scan Mesh</button>
          <button class="btn btn-sm" data-action="waymark-sync" data-dir="pull" ${state.fpSyncRunning ? "disabled" : ""}>Pull Waymark</button>
          <button class="btn btn-sm btn-primary" data-action="waymark-sync" data-dir="push" ${state.fpSyncRunning ? "disabled" : ""}>Push Waymark</button>
          <a class="btn btn-sm" href="${esc(fp.waymarkUrl || "/waymark/")}" target="_blank" rel="noopener">Open in Waymark &nearr;</a>
        </div>
      </div>
      ${state.fpSyncLog ? `<div class="stream-log" style="margin-top:10px;max-height:110px">${esc(state.fpSyncLog)}</div>` : ""}
    </div>`;

    const selectedItem = state.fpSelectedItemId ? (fp.items || []).find((x) => x.id === state.fpSelectedItemId) : null;
    const uq = state.fpUnplacedSearch.trim().toLowerCase();
    const unplaced = (fp.unplacedDevices || []).filter(
      (d) => !uq || `${d.name} ${d.category} ${d.roomId} ${d.source}`.toLowerCase().includes(uq)
    );

    const sideHtml = `<div class="fp-side">
      ${selectedItem ? `<div class="card">
        <div class="between" style="margin-bottom:8px">
          <strong>${esc(selectedItem.label || selectedItem.id)}</strong>
          <button class="btn btn-sm" id="btnFpDeselect">Close</button>
        </div>
        <div class="xs mono">Floor ${selectedItem.floor} • (${Math.round(selectedItem.x)}, ${Math.round(selectedItem.y)}) • ${esc(selectedItem.type || selectedItem.kind)}</div>
        ${selectedItem.liveDevice ? `<div style="margin-top:8px">${renderDeviceRow({
          ...selectedItem.liveDevice,
          entityId: selectedItem.liveDevice.source === "ha" ? selectedItem.liveDevice.id : "",
        })}</div>` : ""}
        ${state.fpEditMode ? `<div class="row" style="margin-top:8px">
          ${state.fpDropCoords ? `<button class="btn btn-sm btn-primary" id="btnFpMoveSelected">Move to (${state.fpDropCoords.x}, ${state.fpDropCoords.y})</button>` : '<span class="xs">Click map to set new (x, y)</span>'}
          <button class="btn btn-sm btn-danger" id="btnFpDeleteSelected">Remove Pin</button>
        </div>` : ""}
      </div>` : ""}

      <div class="card">
        <div class="card-title">
          <span>Unplaced Devices (${(fp.unplacedDevices || []).length})</span>
          <span class="xs">${state.fpDropCoords ? `Drop @ (${state.fpDropCoords.x}, ${state.fpDropCoords.y})` : state.fpEditMode ? "Tap map first" : "Switch to Edit Mode"}</span>
        </div>
        <input type="text" id="fpUnplacedSearchInput" placeholder="Filter Zigbee / HA / Frigate..." value="${esc(state.fpUnplacedSearch)}" style="margin-bottom:8px" />
        <div class="dev-list">
          ${unplaced.slice(0, 60).map((d) => `<div class="dev-row">
            <div class="between">
              <div>
                <strong>${esc(d.name)}</strong>
                <div class="xs">${esc(d.source)} • ${esc(d.category)} • ${esc(d.roomId || "")}</div>
              </div>
              <button class="btn btn-sm btn-teal" data-action="fp-place-device" data-source="${esc(d.source)}" data-id="${esc(d.id)}" data-name="${esc(d.name)}" data-cat="${esc(d.category)}">Place</button>
            </div>
          </div>`).join("") || '<div class="small">All devices placed!</div>'}
        </div>
      </div>
    </div>`;

    return `${toolbar}<div class="fp-layout">
      <div class="fp-canvas-wrap">
        <svg id="fpSvg" class="fp-svg" viewBox="${vx} ${vy} ${vw} ${vh}" preserveAspectRatio="xMidYMid meet">
          ${svgGrid}${rfOverlaySvg.heatSvg}${roomsSvg}${wallsSvg}${rfOverlaySvg.linksSvg}${fixturesSvg}${rfOverlaySvg.suggestSvg}${rfOverlaySvg.trackerSvg}${dropCrosshair}
        </svg>
      </div>
      ${sideHtml}
    </div>`;
  }

  // ---------------- RF & Sensor Mapper Helpers & Tab ----------------

  let rfScannerInstance = null;
  let lastUsbPostAt = 0;

  function getScanner() {
    if (rfScannerInstance) return rfScannerInstance;
    if (!window.HomeHubRfScanner) return null;
    rfScannerInstance = window.HomeHubRfScanner.createRfScanner({
      onRadioUpdate(usb) {
        state.mapperUsb = usb;
        const now = Date.now();
        if (usb.connected && now - lastUsbPostAt >= 2000) {
          lastUsbPostAt = now;
          apiJson("api/rf-map/usb-telemetry", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...usb, localize: state.mapperMode === "locate" }),
          }).then((res) => {
            if (res.ok && res.data && res.data.tracker && res.data.tracker.ok) {
              state.rfTracker = res.data.tracker;
              updateMapperHudDom();
            }
          }).catch(() => {});
        }
        updateMapperHudDom();
      },
      onSensorUpdate(sens) {
        state.mapperSensors = sens;
        updateMapperHudDom();
      },
      async onStep(stepInfo) {
        state.mapperAnchor = { floor: stepInfo.floor, x: stepInfo.x, y: stepInfo.y };
        state.mapperTrail = (state.mapperSensors.trail || []).slice(-120);
        if (state.mapperMode === "survey" && state.mapperAutoSampleSteps) {
          let photoRef = null;
          if (
            state.mapperCameraActive &&
            state.mapperTourId &&
            state.mapperAutoPhotoSteps > 0 &&
            stepInfo.stepCount - state.mapperLastAutoPhotoStep >= state.mapperAutoPhotoSteps
          ) {
            state.mapperLastAutoPhotoStep = stepInfo.stepCount;
            photoRef = await captureAndUploadMapperPhoto(stepInfo).catch(() => null);
          }
          await recordWalkSample({
            floor: stepInfo.floor,
            x: stepInfo.x,
            y: stepInfo.y,
            source: "pdr",
            headingDeg: stepInfo.headingDeg,
            pitchDeg: stepInfo.pitchDeg,
            rollDeg: stepInfo.rollDeg,
            stepCount: stepInfo.stepCount,
            photoRef,
          });
        } else if (state.mapperMode === "locate") {
          await runLocalizeOnce(stepInfo);
        }
        updateMapperHudDom();
      },
    });
    return rfScannerInstance;
  }

  function buildRfOverlaySvg(floor, fp, opts = {}) {
    const rf = state.rfMap;
    const f = Math.max(1, parseInt(floor || "1", 10) || 1);
    let heatSvg = "";
    let linksSvg = "";
    let suggestSvg = "";
    let samplesSvg = "";
    let trackerSvg = "";

    const colorForGrade = (g) => (g === "strong" ? "#10b981" : g === "good" ? "#38bdf8" : g === "weak" ? "#f59e0b" : "#f43f5e");

    if (opts.showHeatmap && rf && rf.heatmaps && rf.heatmaps[String(f)]) {
      const hm = rf.heatmaps[String(f)];
      const sz = Number(hm.cellSize) || 40;
      heatSvg = (hm.cells || [])
        .map((c) => `<rect x="${c.x}" y="${c.y}" width="${sz}" height="${sz}" fill="${colorForGrade(c.grade)}" fill-opacity="0.24" pointer-events="none"><title>LQI ${c.lqi} (~${c.rssiDbm} dBm)</title></rect>`)
        .join("");
    }

    if (opts.showMeshLinks && rf && rf.networkMap && Array.isArray(rf.networkMap.links)) {
      const posByName = new Map();
      const posByIeee = new Map();
      for (const it of (fp && fp.items) || []) {
        if (!it || (Number(it.floor) || 1) !== f) continue;
        const name = (it.liveDevice && it.liveDevice.name) || (it.deviceRef && it.deviceRef.source === "z2m" && it.deviceRef.id);
        if (name) posByName.set(name, { x: Number(it.x) || 0, y: Number(it.y) || 0 });
        if (it.liveDevice && it.liveDevice.ieee) posByIeee.set(String(it.liveDevice.ieee).toLowerCase(), { x: Number(it.x) || 0, y: Number(it.y) || 0 });
      }
      linksSvg = rf.networkMap.links
        .map((l) => {
          const p1 = posByIeee.get(l.sourceIeee) || posByName.get(l.sourceName);
          const p2 = posByIeee.get(l.targetIeee) || posByName.get(l.targetName);
          if (!p1 || !p2) return "";
          const col = l.lqi >= 130 ? "#10b981" : l.lqi >= 75 ? "#38bdf8" : "#f43f5e";
          return `<line x1="${p1.x}" y1="${p1.y}" x2="${p2.x}" y2="${p2.y}" stroke="${col}" stroke-width="1.6" stroke-dasharray="4 3" opacity="0.55" pointer-events="none"><title>${esc(l.sourceName)} <-> ${esc(l.targetName)} (LQI ${l.lqi})</title></line>`;
        })
        .join("");
    }

    if (opts.showSuggested && rf && rf.deviceEstimates && Array.isArray(rf.deviceEstimates.estimates)) {
      suggestSvg = rf.deviceEstimates.estimates
        .filter((e) => (Number(e.floor) || 1) === f)
        .map((e) => `<g data-action="rf-pin-estimate" data-name="${esc(e.name)}" data-cat="${esc(e.category)}" data-floor="${f}" data-x="${e.x}" data-y="${e.y}" style="cursor:pointer">
          <circle cx="${e.x}" cy="${e.y}" r="11" fill="rgba(245,158,11,0.18)" stroke="#f59e0b" stroke-width="1.8" stroke-dasharray="3 2" />
          <text x="${e.x}" y="${e.y + 3}" text-anchor="middle" fill="#fde68a" font-size="9" font-weight="700">?</text>
          <text x="${e.x}" y="${e.y + 21}" text-anchor="middle" fill="#fbbf24" font-size="9">${esc(e.name)}</text>
        </g>`)
        .join("");
    }

    if (opts.showSamples && rf && Array.isArray(rf.samples)) {
      const flSamples = rf.samples.filter((s) => (Number(s.floor) || 1) === f);
      samplesSvg = flSamples
        .map((s) => `<circle cx="${s.x}" cy="${s.y}" r="4" fill="${s.photoRef ? "#f59e0b" : "#38bdf8"}" stroke="#0f172a" stroke-width="1" opacity="0.85"><title>${esc(s.roomLabel || "Sample")} (${s.source})</title></circle>`)
        .join("");
      const trailPts = (state.mapperTrail || []).filter((t) => (Number(t.floor) || 1) === f);
      if (trailPts.length > 1) {
        const ptsStr = trailPts.map((t) => `${t.x},${t.y}`).join(" ");
        samplesSvg += `<polyline points="${ptsStr}" fill="none" stroke="#38bdf8" stroke-width="2" stroke-dasharray="4 3" opacity="0.8" pointer-events="none" />`;
      }
    }

    const tr = state.rfTracker && state.rfTracker.ok && (Number(state.rfTracker.floor) || 1) === f
      ? state.rfTracker
      : opts.showAnchor && state.mapperAnchor && (Number(state.mapperAnchor.floor) || 1) === f
        ? { x: state.mapperAnchor.x, y: state.mapperAnchor.y, headingDeg: state.mapperSensors.headingDeg, label: "You" }
        : null;
    if (tr) {
      const hd = typeof tr.headingDeg === "number" ? tr.headingDeg : state.mapperSensors.headingDeg;
      const cone = typeof hd === "number"
        ? (() => {
            const r1 = ((hd - 24) * Math.PI) / 180;
            const r2 = ((hd + 24) * Math.PI) / 180;
            const x1 = (tr.x + Math.sin(r1) * 34).toFixed(1);
            const y1 = (tr.y - Math.cos(r1) * 34).toFixed(1);
            const x2 = (tr.x + Math.sin(r2) * 34).toFixed(1);
            const y2 = (tr.y - Math.cos(r2) * 34).toFixed(1);
            return `<polygon points="${tr.x},${tr.y} ${x1},${y1} ${x2},${y2}" fill="rgba(56,189,248,0.28)" pointer-events="none" />`;
          })()
        : "";
      trackerSvg = `<g pointer-events="none">
        ${cone}
        <circle class="tracker-pulse" cx="${tr.x}" cy="${tr.y}" r="14" fill="rgba(56,189,248,0.35)" />
        <circle cx="${tr.x}" cy="${tr.y}" r="7" fill="#38bdf8" stroke="#ffffff" stroke-width="2" />
      </g>`;
    }

    return { heatSvg, linksSvg, suggestSvg, samplesSvg, trackerSvg };
  }

  function updateMapperHudDom() {
    if (state.tab !== "mapper") return;
    const setTxt = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.textContent = v;
    };
    const s = state.mapperSensors;
    const u = state.mapperUsb;
    setTxt("hudHeading", s.headingDeg !== null ? `${s.headingDeg}°` : "—");
    setTxt("hudSteps", String(s.stepCount || 0));
    setTxt("hudPos", `F${state.mapperAnchor.floor} (${Math.round(state.mapperAnchor.x)}, ${Math.round(state.mapperAnchor.y)})`);
    setTxt("hudUsb", u.connected ? `Connected (${u.transport || "USB"})` : "Disconnected");
    setTxt("hudRadioMetrics", u.connected ? `PAN ${u.panId || "?"} • Ch ${u.channel ?? "?"} • LQI ${u.lqi ?? "—"} • ${u.beaconCount || 0} beacons` : "Plug ZBDongle-E via USB-OTG or use phone Z2M LQI");
    if (state.rfTracker && state.rfTracker.ok) {
      setTxt("hudLocate", `${state.rfTracker.roomLabel || `Floor ${state.rfTracker.floor}`} (${Math.round((state.rfTracker.confidence || 0) * 100)}%)`);
    }
    const logEl = document.getElementById("mapperUsbLog");
    if (logEl && Array.isArray(u.recentLines)) {
      logEl.textContent = u.recentLines.slice(-8).join("\n") || "Waiting for dongle serial output...";
    }
  }

  async function recordWalkSample(payload) {
    const res = await apiJson("api/rf-map/sample", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...payload,
        usbRadio: state.mapperUsb.connected ? state.mapperUsb : undefined,
        bleBeacons: state.mapperBleBeacons,
        tourSessionId: state.mapperTourId || undefined,
      }),
    });
    if (res.ok && res.data && res.data.rfMap) {
      state.rfMap = res.data.rfMap;
    }
    return res;
  }

  async function runLocalizeOnce(extra = {}) {
    const res = await apiJson("api/rf-map/localize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        floorHint: state.fpFloor,
        headingDeg: state.mapperSensors.headingDeg,
        stepCount: state.mapperSensors.stepCount,
        usbRadio: state.mapperUsb.connected ? state.mapperUsb : undefined,
        bleBeacons: state.mapperBleBeacons,
        ...extra,
      }),
    });
    if (res.ok && res.data && res.data.ok) {
      state.rfTracker = res.data.tracker || res.data;
    }
    return res;
  }

  async function captureAndUploadMapperPhoto(posOverride = null) {
    const vid = document.getElementById("mapperVideo");
    const sc = getScanner();
    if (!sc || !vid) return null;
    const blob = await sc.captureJpegBlob(vid, 0.82);
    if (!blob) return null;
    const sessId = state.mapperTourId || state.activeTourId;
    if (!sessId) return null;
    const pos = posOverride || state.mapperAnchor;
    const upId = `rfp-${Date.now().toString(36)}`;
    const fname = `mapper-f${pos.floor}-${Math.round(pos.x)}_${Math.round(pos.y)}-${Date.now()}.jpg`;
    const url = `api/tour/sessions/${encodeURIComponent(sessId)}/upload-chunk?uploadId=${encodeURIComponent(upId)}&filename=${encodeURIComponent(fname)}&kind=photo&chunkIndex=0&totalChunks=1&mimeType=image/jpeg`;
    const up = await uploadSingleChunkWithRetry(url, blob);
    return up && up.entry ? up.entry.remoteRelPath : fname;
  }

  function renderBim() {
    const bim = state.bim || { stats: {}, levels: [], spaces: [], walls: [], openings: [], devices: [], keyframes: [], diffs: [], spectrum: { dbm: {} }, sheets: [] };
    const st = bim.stats || {};
    const diffs = (bim.diffs || []).filter((d) => d && d.status === "pending");
    const dbmMap = (bim.spectrum && bim.spectrum.dbm) || {};
    const nodes = state.bimMapperNodes || [];
    if (!state.bimSelectedPhone && nodes.length) {
      const usbNode =
        nodes.find((n) => n.radio && n.radio.connected) ||
        nodes.find((n) => n.radio && Array.isArray(n.radio.usbDevices) && n.radio.usbDevices.length > 0) ||
        nodes.find((n) => n.radio) ||
        nodes[0];
      if (usbNode) state.bimSelectedPhone = usbNode.nodeId;
    }
    const selNode = nodes.find((n) => n.nodeId === state.bimSelectedPhone) || null;
    const selRadio = selNode && selNode.radio;
    const selMapper = selNode && selNode.mapper;

    const edBars = Array.from({ length: 16 }, (_, idx) => {
      const ch = 11 + idx;
      const val = Number(dbmMap[String(ch)]);
      const hasVal = Number.isFinite(val);
      const pct = hasVal ? Math.max(8, Math.min(100, Math.round(((val + 100) / 70) * 100))) : 8;
      return `<div class="bim-ed-col" title="Ch ${ch}: ${hasVal ? val + " dBm" : "n/a"}">
        <div class="bim-ed-bar ${ch === 11 ? "ch11" : ""}" style="height:${pct}%;opacity:${hasVal ? 0.95 : 0.25}"></div>
        <div class="xs" style="font-size:0.62rem;margin-top:2px">${ch}</div>
      </div>`;
    }).join("");

    const inspectHtml = buildBimInspectHtml();

    const phoneCard = `<div class="card" style="margin-bottom:12px">
      <div class="card-title">
        <span>&#x1F4F1; Cluster Mapper Phone &amp; Custom Dongle</span>
        <button class="btn btn-sm" id="btnBimRefreshPhones">Refresh Phones</button>
      </div>
      <div class="row" style="gap:8px;margin-bottom:8px;flex-wrap:wrap">
        <select id="selBimPhone" style="flex:1;min-width:170px">
          ${nodes.length ? nodes.map((n) => {
            const badge = n.radio ? (n.radio.connected ? `USB ${n.radio.firmware || "OK"} Ch${n.radio.channel}` : "Bridge v1.2+ (no USB)") : "Legacy Bridge";
            return `<option value="${esc(n.nodeId)}" ${n.nodeId === state.bimSelectedPhone ? "selected" : ""}>${esc(n.nodeId)} (${esc(badge)})</option>`;
          }).join("") : '<option value="">No cluster phones probed yet</option>'}
        </select>
        <button class="btn btn-sm btn-primary" id="btnBimPhoneConnect">Connect USB</button>
        <button class="btn btn-sm ${selMapper && selMapper.active ? "btn-danger" : "btn-teal"}" id="btnBimPhoneWalk">${selMapper && selMapper.active ? "Stop Walk" : "Start Walk"}</button>
        <button class="btn btn-sm" id="btnBimPhoneSnap">Snap Keyframe</button>
      </div>
      <div id="bimPhoneStatus" class="xs mono" style="opacity:0.85">${selRadio ? `USB: ${selRadio.connected ? "CONNECTED (" + esc(selRadio.firmware) + " Ch " + selRadio.channel + ", " + selRadio.pktPerSec + " pkt/s)" : esc(selRadio.lastError || "waiting for ZBDongle-E OTG") + (!(selRadio.usbDevices && selRadio.usbDevices.length) ? " — Ensure Android USB OTG is enabled in System Settings, then tap Connect USB." : "")}` : "Plug flashed ZBDongle-E via OTG into any cluster phone running ClusterBridge v1.2.0."}</div>
    </div>`;

    const bi = (ov.zigbee && ov.zigbee.bridgeInfo) || {};
    const chLabel = bi.channel ? `Ch ${esc(bi.channel)}` : "Zigbee 2.4 GHz";
    const panLabel = bi.panId ? ` • ${esc(bi.panId)}` : "";
    const pokerCard = `<div class="card" style="margin-bottom:12px">
      <div class="card-title"><span>&#x1F4E1; Active RF Network Poker &amp; 2.4 GHz ED</span><span class="pill pill-sky">${chLabel}${panLabel}</span></div>
      <div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:8px">
        <button class="btn btn-sm btn-amber" id="btnBimPokeAll">Poke Mesh (Beacon + Read-Only Get)</button>
        <button class="btn btn-sm" id="btnBimSweep">ED Spectrum Sweep (Ch 11-26)</button>
        <button class="btn btn-sm btn-teal" id="btnBimRecompute">Recompute Reality BIM</button>
      </div>
      <div class="bim-ed-bars">${edBars}</div>
      <div class="xs" style="margin-top:6px;opacity:0.78">Green bar = Ch 11 active Zigbee network. Only read-only <code>/get</code> + 802.15.4 Beacon Requests are ever sent (critical plugs untouched).</div>
    </div>`;

    const diffsCard = `<div class="card" style="margin-bottom:12px">
      <div class="card-title"><span>&#x1F50D; Reality Reconciliation Diffs (${diffs.length})</span></div>
      ${diffs.length ? diffs.slice(0, 12).map((d) => `<div class="bim-diff-card">
        <div class="between" style="gap:6px">
          <div>
            <strong>${esc(d.title)}</strong>
            <div class="xs" style="margin-top:2px">${esc(d.detail)}</div>
          </div>
          <div class="row" style="gap:4px">
            <button class="btn btn-sm btn-teal" data-action="bim-accept-diff" data-diff="${esc(d.id)}">Accept</button>
            <button class="btn btn-sm" data-action="bim-dismiss-diff" data-diff="${esc(d.id)}">Dismiss</button>
          </div>
        </div>
      </div>`).join("") : '<div class="xs">No pending diffs. Walk with the ZBDongle-E + Camera2 or click Recompute Reality BIM to compare sensor reality against Waymark.</div>'}
    </div>`;

    const ioCard = `<div class="card">
      <div class="card-title"><span>&#x1F4D0; Waymark Fusion &amp; Standard IFC 4 BIM Export</span></div>
      <div class="xs" style="margin-bottom:8px">Sheets merged: ${(bim.sheets || []).map((s) => esc(s.sheetTitle || s.sheetId)).join(", ") || "Home Floor Plan"}</div>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <button class="btn btn-sm btn-primary" id="btnBimSyncDevices">Sync Smart Devices</button>
        <button class="btn btn-sm" id="btnBimSyncFloorplan">Sync BIM &rarr; Floor Plan</button>
        <button class="btn btn-sm btn-amber" id="btnBimResetLayout">Rebuild Default Layout</button>
        <button class="btn btn-sm" id="btnBimToggleImport">Import Extra Waymark Floor Plan</button>
        <button class="btn btn-sm" id="btnBimAnalyzeKeyframes">AI Vision Extract Keyframes (${st.keyframeCount || 0})</button>
        <a class="btn btn-sm btn-teal" href="api/bim/export.ifc" download="pocketcloud-house-bim.ifc">Download IFC 4 (.ifc)</a>
        <a class="btn btn-sm" href="api/bim/export.json" download="pocketcloud-house-bim.json">Download BIM JSON</a>
      </div>
      ${state.bimWaymarkJsonOpen ? `<div style="margin-top:10px">
        <div class="row" style="gap:8px;margin-bottom:6px">
          <label class="xs">Floor Offset: <input type="number" id="inpBimFloorOffset" value="${esc(state.bimWaymarkFloorOffset)}" style="width:65px" /></label>
        </div>
        <textarea id="txtBimWaymarkJson" rows="4" style="width:100%" placeholder='Paste Waymark Floor Plan State JSON'>${esc(state.bimWaymarkJsonText)}</textarea>
        <div class="row" style="gap:8px;margin-top:6px">
          <button class="btn btn-sm btn-primary" id="btnBimDoImport">Merge Into 3D BIM</button>
          <button class="btn btn-sm" id="btnBimImportSeed">Re-Seed From Active Floor Plan</button>
        </div>
      </div>` : ""}
    </div>`;

    const floorMapsObj = (bim.floorMaps && typeof bim.floorMaps === "object") ? bim.floorMaps : {};
    const fmEntries = Object.values(floorMapsObj);
    const hasLevel0 = (bim.devices || []).some((d) => Number(d.level) === 0) || (bim.spaces || []).some((s) => Number(s.level) === 0);
    const hasLevelNeg1 = (bim.devices || []).some((d) => Number(d.level) === -1) || (bim.spaces || []).some((s) => Number(s.level) === -1);
    const roomTelemetryById = buildRoomTelemetryById();
    const rfUtilityCard = `<div id="bimRfUtilityCard" class="card" style="margin-bottom:12px">${buildBimRfUtilityCardHtml(bim)}</div>`;
    const roomsOverviewCard = `<div id="bimRoomsOverviewCard" class="card" style="margin-bottom:12px">${buildBimRoomsOverviewHtml(bim, roomTelemetryById)}</div>`;
    const meshCard = `<div id="bimMeshCard" class="card" style="margin-bottom:12px">${buildBimMeshCardHtml(bim)}</div>`;
    const quickJumpHtml = buildBimQuickJumpHtml(bim);
    const layerTogglesCard = `<div class="card" style="margin-bottom:12px">
      <div class="card-title"><span>&#x1F9E9; Display &amp; Layer Toggles</span></div>
      <div class="row" style="gap:6px;flex-wrap:wrap">
        <button class="btn btn-sm ${state.bimCutawayWalls ? "btn-teal" : ""}" id="btnBimToggleCutaway">Cutaway Walls</button>
        <button class="btn btn-sm ${state.bimShowMovementTrails ? "btn-teal" : ""}" id="btnBimToggleTrails">Motion Trails</button>
        <button class="btn btn-sm ${state.bimShowFloorMaps ? "btn-teal" : ""}" id="btnBimToggleMaps">LiDAR Underlay</button>
        <button class="btn btn-sm ${state.bimShowWaymark ? "btn-teal" : ""}" id="btnBimToggleWaymark">Room Sketch</button>
        <button class="btn btn-sm ${state.bimShowWalkPath ? "btn-teal" : ""}" id="btnBimToggleWalk">Walk Path</button>
        <button class="btn btn-sm ${state.bimShowKeyframes ? "btn-teal" : ""}" id="btnBimToggleKf">Keyframes</button>
        <button class="btn btn-sm ${state.bimShowDevices ? "btn-teal" : ""}" id="btnBimToggleDevices">Device Dots</button>
      </div>
    </div>`;
    const vacuumCard = `<div class="card" style="margin-bottom:12px">
      <div class="card-title">
        <span>&#x1F916; Vacuum Floor Maps &amp; Smooth Alignment</span>
        <span class="pill pill-sky">${fmEntries.length} overlay${fmEntries.length === 1 ? "" : "s"}</span>
      </div>
      <div id="bimVacuumSummary" style="margin-bottom:8px">${buildBimVacSummaryHtml(bim)}</div>
      <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:6px">
        <label class="xs">Floor:
          <select id="selBimAlignFloor">
            <option value="1" ${state.bimAlignFloor === 1 ? "selected" : ""}>Floor 1</option>
            <option value="2" ${state.bimAlignFloor === 2 ? "selected" : ""}>Floor 2</option>
          </select>
        </label>
        <label class="xs">Layer:
          <select id="selBimAlignScope">
            <option value="vacuum" ${state.bimAlignScope === "vacuum" ? "selected" : ""}>Vacuum Map</option>
            <option value="waymark" ${state.bimAlignScope === "waymark" ? "selected" : ""}>Waymark Sketch</option>
            <option value="all" ${state.bimAlignScope === "all" ? "selected" : ""}>Whole Floor</option>
          </select>
        </label>
        <label class="xs">Step:
          <select id="selBimAlignStep">
            <option value="0.5" ${state.bimAlignStepFt === 0.5 ? "selected" : ""}>0.5 ft</option>
            <option value="1" ${state.bimAlignStepFt === 1 ? "selected" : ""}>1 ft</option>
            <option value="2" ${state.bimAlignStepFt === 2 ? "selected" : ""}>2 ft</option>
            <option value="5" ${state.bimAlignStepFt === 5 ? "selected" : ""}>5 ft</option>
          </select>
        </label>
      </div>
      <div class="row" style="gap:5px;flex-wrap:wrap;margin-bottom:8px">
        <button class="btn btn-sm" data-bim-align="left">&larr; X</button>
        <button class="btn btn-sm" data-bim-align="right">X &rarr;</button>
        <button class="btn btn-sm" data-bim-align="up">&uarr; Y</button>
        <button class="btn btn-sm" data-bim-align="down">Y &darr;</button>
        <button class="btn btn-sm" data-bim-align="rot-90">-90&deg;</button>
        <button class="btn btn-sm" data-bim-align="rot-5">-5&deg;</button>
        <button class="btn btn-sm" data-bim-align="rot5">+5&deg;</button>
        <button class="btn btn-sm" data-bim-align="rot90">+90&deg;</button>
        <button class="btn btn-sm" data-bim-align="scale-down">-2%</button>
        <button class="btn btn-sm" data-bim-align="scale-up">+2%</button>
        <button class="btn btn-sm btn-teal" data-bim-align="center-f1">Center F2 on F1</button>
        <button class="btn btn-sm btn-primary" id="btnBimAutoAlign">Auto-Align F2 &rarr; F1</button>
      </div>
      <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:6px">
        <input type="file" id="inpBimVacScreenshot" accept="image/png,image/jpeg,image/webp" style="max-width:205px" />
        <label class="xs">Width (ft): <input type="number" id="inpBimVacWidthFt" value="40" min="5" max="150" style="width:58px" /></label>
        <button class="btn btn-sm btn-primary" id="btnBimUploadVacImg">Vectorize Image</button>
      </div>
      <div class="xs mono" style="opacity:0.78">Tip: Switch to Top-Down Plan to align Floor 2 over Floor 1 smoothly without losing camera position.</div>
    </div>`;

    const allFloorsSelected = [1, 2, ...(hasLevel0 ? [0] : []), ...(hasLevelNeg1 ? [-1] : [])].every((f) => state.bimVisibleFloors.includes(f));
    const roomMapHref = `<span class="pill pill-sky">${esc(st.meshNodeCount || st.deviceCount || 0)} nodes &bull; ${esc(zMeshBackboneCount(bim))} backbone links</span>`;

    return `
      <div class="card" style="margin-bottom:12px">
        <div class="between" style="gap:6px">
          <div>
            <strong>3D House &amp; Zigbee Mesh</strong>
            <div class="xs">Named rooms across Floor 1, Floor 2 &amp; Shed with cluster landmarks (Coordinator &amp; Pocket Cloud in Office), live light/temp status, and RF localization.</div>
          </div>
          ${roomMapHref}
        </div>
      </div>
      <div id="bimStatsRow" class="mapper-hud">${buildBimStatsHtml(bim)}</div>
      <div class="bim-layout">
        <div>
          <div class="card" style="margin-bottom:12px">
            <div class="bim-toolbar-row">
              <div class="bim-pill-group">
                <button class="btn btn-sm ${allFloorsSelected ? "btn-primary" : ""}" data-bim-floor="all">All</button>
                <button class="btn btn-sm ${state.bimVisibleFloors.includes(1) ? "btn-primary" : ""}" data-bim-floor="1">F1</button>
                <button class="btn btn-sm ${state.bimVisibleFloors.includes(2) ? "btn-primary" : ""}" data-bim-floor="2">F2</button>
                ${hasLevel0 ? `<button class="btn btn-sm ${state.bimVisibleFloors.includes(0) ? "btn-primary" : ""}" data-bim-floor="0">Outdoors</button>` : ""}
                ${hasLevelNeg1 ? `<button class="btn btn-sm ${state.bimVisibleFloors.includes(-1) ? "btn-primary" : ""}" data-bim-floor="-1">Basement</button>` : ""}
              </div>
              <div class="bim-pill-group">
                <button class="btn btn-sm" id="btnBimResetCam">3D</button>
                <button class="btn btn-sm" id="btnBimTopDown">Top-Down</button>
                <button class="btn btn-sm ${state.bimExplodeFloors ? "btn-teal" : ""}" id="btnBimToggleExplode">Split Floors</button>
              </div>
            </div>
            <div class="bim-toolbar-row">
              <div class="bim-pill-group" title="Zigbee mesh link density">
                <span class="xs" style="padding:0 4px;opacity:0.75">Mesh:</span>
                <button class="btn btn-sm ${state.bimMeshLinkMode === "backbone" ? "btn-teal" : ""}" data-bim-mesh-mode="backbone">Backbone</button>
                <button class="btn btn-sm ${state.bimMeshLinkMode === "all" ? "btn-teal" : ""}" data-bim-mesh-mode="all">All</button>
                <button class="btn btn-sm ${state.bimMeshLinkMode === "selected" ? "btn-teal" : ""}" data-bim-mesh-mode="selected">Selected</button>
                <button class="btn btn-sm ${state.bimMeshLinkMode === "off" ? "btn-teal" : ""}" data-bim-mesh-mode="off">Off</button>
              </div>
              <div class="bim-pill-group" title="Visible devices">
                <span class="xs" style="padding:0 4px;opacity:0.75">Dots:</span>
                <button class="btn btn-sm ${state.bimDeviceFilter === "active" ? "btn-teal" : ""}" data-bim-dev-filter="active">Active</button>
                <button class="btn btn-sm ${state.bimDeviceFilter === "routers" ? "btn-teal" : ""}" data-bim-dev-filter="routers">Routers</button>
                <button class="btn btn-sm ${state.bimDeviceFilter === "all" ? "btn-teal" : ""}" data-bim-dev-filter="all">All</button>
              </div>
              <select id="selBimFindEntity" style="flex:1;min-width:190px;max-width:300px">
                ${quickJumpHtml}
              </select>
            </div>
            <div id="bimCanvasWrap" class="bim-canvas-wrap"></div>
            <div class="rf-legend">
              <span><span class="rf-swatch" style="background:#14b8a6"></span>Cluster / Host Landmark</span>
              <span><span class="rf-swatch" style="background:#10b981"></span>Strong Link</span>
              <span><span class="rf-swatch" style="background:#f59e0b"></span>Weak Link</span>
              <span><span class="rf-swatch" style="background:#22c55e"></span>Pinned Anchor</span>
              <span><span class="rf-swatch" style="background:#f43f5e"></span>Live Motion</span>
            </div>
          </div>
          <div id="bimInspectCard" class="card">${inspectHtml}</div>
        </div>
        <div>
          ${rfUtilityCard}
          ${roomsOverviewCard}
          ${meshCard}
          <details id="bimAdvancedDetails" class="card bim-advanced-details" ${state.bimAdvancedOpen ? "open" : ""}>
            <summary>
              <span>&#x2699;&#xFE0F; Advanced Survey, Alignment &amp; Export Tools</span>
              <span class="pill">${diffs.length ? `${diffs.length} diffs` : "Layers / USB / LiDAR / IFC"}</span>
            </summary>
            <div class="bim-advanced-body">
              ${layerTogglesCard}
              ${phoneCard}
              ${vacuumCard}
              ${pokerCard}
              ${diffsCard}
              ${ioCard}
            </div>
          </details>
        </div>
      </div>`;
  }

  function zMeshBackboneCount(bim) {
    const zm = (bim && bim.zigbeeMesh) || {};
    if (Number.isFinite(Number(zm.backboneLinkCount)) && Number(zm.backboneLinkCount) > 0) return zm.backboneLinkCount;
    const links = Array.isArray(zm.links) ? zm.links : [];
    return links.filter((l) => l && (l.tier === "backbone" || Number(l.lqi) >= 90)).length;
  }

  function buildRoomTelemetryById() {
    const out = {};
    const floors = (state.overview && state.overview.house && state.overview.house.floors) || [];
    for (const fl of floors) {
      for (const r of fl.rooms || []) {
        out[r.id] = {
          name: r.name,
          tempF: typeof r.tempC === "number" ? Math.round((r.tempC * 9) / 5 + 32) : null,
          lightsOn: r.lightsOn || 0,
          lightsTotal: r.lightsTotal || 0,
          activeMotion: r.occupancy === true,
        };
      }
    }
    return out;
  }

  function buildBimQuickJumpHtml(bim) {
    const spaces = (bim && Array.isArray(bim.spaces) ? bim.spaces : []).slice().sort((a, b) => (Number(a.level) - Number(b.level)) || String(a.label).localeCompare(String(b.label)));
    const devs = (bim && Array.isArray(bim.devices) ? bim.devices : []).slice();
    const landmarks = devs.filter((d) => d && d.category === "landmark");
    const byRoom = new Map();
    for (const d of devs) {
      if (!d || d.category === "landmark" || d.basis === "unlinked_utility") continue;
      const rk = d.inferredRoomId || d.roomId || "other";
      if (!byRoom.has(rk)) byRoom.set(rk, []);
      byRoom.get(rk).push(d);
    }
    const selKey = state.bimSelectedEntity
      ? (state.bimSelectedEntity.kind === "space"
        ? `space:${state.bimSelectedEntity.data?.id}`
        : state.bimSelectedEntity.kind === "device"
          ? `device:${state.bimSelectedEntity.data?.name}`
          : "")
      : "";
    let opts = `<option value="">Jump to Room, Host, or Device...</option>`;
    if (spaces.length) {
      opts += `<optgroup label="Rooms (Floors 1, 2 &amp; Outdoors)">` + spaces.map((sp) => {
        const val = `space:${sp.id}`;
        return `<option value="${esc(val)}" ${selKey === val ? "selected" : ""}>F${esc(sp.level)} · ${esc(sp.label || sp.roomId)}</option>`;
      }).join("") + `</optgroup>`;
    }
    if (landmarks.length) {
      opts += `<optgroup label="Cluster Hosts &amp; Landmarks">` + landmarks.map((lm) => {
        const val = `device:${lm.name}`;
        return `<option value="${esc(val)}" ${selKey === val ? "selected" : ""}>${esc(lm.name)} (${esc(lm.roomId || "")})</option>`;
      }).join("") + `</optgroup>`;
    }
    for (const [rk, list] of Array.from(byRoom.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
      const rName = (BIM_HOUSE_ROOM_OPTIONS.find(([id]) => id === rk) || [, rk])[1];
      opts += `<optgroup label="${esc(rName)}">` + list.sort((a, b) => a.name.localeCompare(b.name)).map((d) => {
        const val = `device:${d.name}`;
        const badge = d.zigbeeType === "Coordinator" ? " [Coord]" : d.roomId === "utility" ? " [RF]" : "";
        return `<option value="${esc(val)}" ${selKey === val ? "selected" : ""}>${esc(d.name)}${esc(badge)}</option>`;
      }).join("") + `</optgroup>`;
    }
    return opts;
  }

  function buildBimRfUtilityCardHtml(bim) {
    const devs = (bim && Array.isArray(bim.devices) ? bim.devices : []).filter((d) => d && d.source === "z2m" && d.roomId === "utility");
    const located = devs.filter((d) => d.basis !== "unlinked_utility" && d.placementStatus !== "unlinked")
      .sort((a, b) => (b.inferredRoomConfidence || b.confidence || 0) - (a.inferredRoomConfidence || a.confidence || 0));
    const unlinked = devs.filter((d) => d.basis === "unlinked_utility" || d.placementStatus === "unlinked")
      .sort((a, b) => a.name.localeCompare(b.name));

    const locHtml = located.length
      ? located.map((d) => {
          const roomName = (BIM_HOUSE_ROOM_OPTIONS.find(([id]) => id === d.inferredRoomId) || [, d.inferredRoomId || "Unknown"])[1];
          const confPct = Math.round((d.inferredRoomConfidence || d.confidence || 0.5) * 100);
          return `<div class="bim-mesh-item" data-action="bim-select-device" data-device="${esc(d.name)}">
            <div class="between" style="gap:6px">
              <strong>${esc(d.name)}</strong>
              <span class="pill pill-teal">${esc(roomName)} (${confPct}%)</span>
            </div>
            <div class="xs" style="margin-top:2px">${esc(d.locationReason || `F${d.level} · RF solved`)}</div>
            <div class="row" style="gap:6px;margin-top:5px">
              <button class="btn btn-sm" data-action="bim-select-device" data-device="${esc(d.name)}">Focus 3D</button>
              ${d.inferredRoomId ? `<button class="btn btn-sm btn-teal" data-action="bim-confirm-utility-room" data-device="${esc(d.name)}" data-room="${esc(d.inferredRoomId)}">Pin to ${esc(roomName.replace(/\s*\(F[-0-9a-zA-Z]+\)/, ""))}</button>` : ""}
            </div>
          </div>`;
        }).join("")
      : '<div class="xs" style="opacity:0.75">Click Map Mesh to 3D BIM or wait for live Z2M scan to localize utility plugs &amp; remotes.</div>';

    const unlinkedHtml = unlinked.length
      ? `<details style="margin-top:8px">
          <summary class="xs" style="cursor:pointer;opacity:0.8">Unlinked / Sleeping (${unlinked.length}): ${unlinked.slice(0, 4).map((d) => esc(d.name)).join(", ")}${unlinked.length > 4 ? "…" : ""}</summary>
          <div style="margin-top:6px">${unlinked.map((d) => `<div class="bim-mesh-item" data-action="bim-select-device" data-device="${esc(d.name)}"><div class="between"><strong>${esc(d.name)}</strong><span class="pill">Offline / Sleeping</span></div><div class="xs">${esc(d.locationReason || "No active RF links in scan")}</div></div>`).join("")}</div>
        </details>`
      : "";

    return `
      <div class="card-title">
        <span>&#x1F4CD; RF-Located Plugs &amp; Remotes</span>
        <span class="pill pill-teal">${located.length} located</span>
      </div>
      <div class="xs" style="margin-bottom:8px;opacity:0.82">Unlabeled ZRP-* plugs &amp; remotes localized from live Zigbee neighbor signal strengths.</div>
      <div class="bim-mesh-feed" style="max-height:250px">${locHtml}</div>
      ${unlinkedHtml}
    `;
  }

  function buildBimRoomsOverviewHtml(bim, telMap = {}) {
    const spaces = (bim && Array.isArray(bim.spaces) ? bim.spaces : []).slice();
    const devs = (bim && Array.isArray(bim.devices) ? bim.devices : []).slice();
    const seenByFloor = new Map();
    for (const sp of spaces) {
      const fl = Number(sp.level) ?? 1;
      if (!seenByFloor.has(fl)) seenByFloor.set(fl, []);
      seenByFloor.get(fl).push(sp);
    }
    const floorsOrder = [1, 2, 0, -1].filter((fl) => seenByFloor.has(fl));
    if (!floorsOrder.length) return '<div class="card-title"><span>Rooms</span></div><div class="xs">No spaces loaded.</div>';

    const html = floorsOrder.map((fl) => {
      const flName = fl === 1 ? "Floor 1 · Downstairs" : fl === 2 ? "Floor 2 · Upstairs" : fl === 0 ? "Outdoors" : "Basement";
      const rows = seenByFloor.get(fl).map((sp) => {
        const roomDevs = devs.filter((d) => d && d.basis !== "unlinked_utility" && (d.inferredRoomId || d.roomId) === sp.roomId && Number(d.level) === fl);
        const tel = sp.roomId ? telMap[sp.roomId] : null;
        const badges = [];
        if (tel && tel.tempF !== null) badges.push(`${tel.tempF}°F`);
        if (tel && tel.lightsTotal > 0) badges.push(`${tel.lightsOn}/${tel.lightsTotal}💡`);
        const lmNames = roomDevs.filter((d) => d.category === "landmark" || d.zigbeeType === "Coordinator").map((d) => d.name);
        return `<div class="bim-room-chip" data-action="bim-focus-space" data-space="${esc(sp.id)}">
          <div>
            <strong>${esc(sp.label || sp.roomId)}</strong>
            <div class="xs" style="opacity:0.78">${roomDevs.length} devices${lmNames.length ? ` · ${esc(lmNames.slice(0, 2).join(", "))}` : ""}</div>
          </div>
          <span class="pill ${tel && tel.lightsOn > 0 ? "pill-amber" : "pill-sky"}">${esc(badges.join(" · ") || `${Math.round(sp.areaSqFt || 0)} ft²`)}</span>
        </div>`;
      }).join("");
      return `<div class="xs" style="font-weight:700;margin:8px 0 4px;opacity:0.85">${esc(flName)}</div>${rows}`;
    }).join("");

    return `
      <div class="card-title">
        <span>&#x1F3E0; Rooms &amp; Hosts Overview</span>
        <span class="pill pill-sky">${spaces.length} spaces</span>
      </div>
      <div class="bim-mesh-feed" style="max-height:240px">${html}</div>
    `;
  }

  const BIM_HOUSE_ROOM_OPTIONS = [
    ["sitting_room", "Sitting Room (F1)"],
    ["kitchen", "Kitchen (F1)"],
    ["dining_room", "Dining Room (F1)"],
    ["office", "Office (F1)"],
    ["media_room", "Media Room (F1)"],
    ["foyer", "Foyer & Entry (F1)"],
    ["downstairs_bathroom", "Downstairs Bathroom (F1)"],
    ["stairs", "Stairs & Laundry (F1)"],
    ["garage", "Garage (F1)"],
    ["bedroom", "Master Bedroom (F2)"],
    ["bedroom_2", "Bedroom 2 (F2)"],
    ["upstairs_bathroom", "Upstairs Bathroom (F2)"],
    ["basement", "Basement (F-1)"],
    ["shed", "Shed (Outdoors)"],
    ["patio", "Patio (Outdoors)"],
  ];

  function buildBimMeshCardHtml(bim) {
    const zm = (bim && bim.zigbeeMesh) || {};
    const live = zm.live || {};
    const movements = Array.isArray(zm.movements) ? zm.movements : [];
    const pulses = Array.isArray(live.activePulses) ? live.activePulses : [];
    const lm = live.liveMotion;

    const mvHtml = movements.length
      ? movements.slice(0, 6).map((m) => `
        <div class="bim-mesh-item" data-action="bim-select-device" data-device="${esc(m.deviceName)}">
          <div class="between" style="gap:6px">
            <strong>${esc(m.deviceName)}</strong>
            <span class="pill ${m.kind === "lqi_shift" ? "pill-amber" : "pill-sky"}">${esc(m.kind)}</span>
          </div>
          <div class="xs" style="margin-top:2px">${esc(m.detail || "")}</div>
          <div class="xs mono" style="opacity:0.7">${esc(fmtAgo(m.ts))} • ${esc(m.mobilityClass || "movable")} • ${Math.round((m.confidence || 0.5) * 100)}%</div>
        </div>`).join("")
      : '<div class="xs" style="opacity:0.75">No relocations or LQI shifts detected yet. Movements appear automatically when Zigbee neighbor LQI shifts or devices move between rooms.</div>';

    const pulseHtml = pulses.length
      ? pulses.slice(0, 5).map((p) => `
        <div class="bim-mesh-item" data-action="bim-select-device" data-device="${esc(p.deviceName)}">
          <div class="between" style="gap:6px">
            <span><strong>${esc(p.deviceName)}</strong> <span class="xs">(${esc(p.kind)})</span></span>
            <span class="xs mono">${p.lqi ? `LQI ${esc(p.lqi)}` : ""} • ${esc(fmtAgo(p.ts))}</span>
          </div>
        </div>`).join("")
      : '<div class="xs" style="opacity:0.75">Listening passively to Zigbee MQTT telemetry for occupancy, contact &amp; RF perturbation pulses.</div>';

    return `
      <div class="card-title">
        <span>&#x1F578;&#xFE0F; Zigbee Mesh 3D Map &amp; Movement</span>
        <span class="pill pill-sky">${esc(zm.nodeCount || 0)} nodes • ${esc(zm.linkCount || 0)} links</span>
      </div>
      <div class="xs mono" style="margin-bottom:8px;opacity:0.85">
        Solved: ${esc(zm.solvedCount || 0)} • Anchors: ${esc(zm.anchorCount || 0)} • Movements: ${esc(movements.length)} • Pulses: ${esc(pulses.length)}
        ${zm.solvedAt ? ` • ${esc(fmtAgo(zm.solvedAt))}` : ""}
      </div>
      <div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:8px">
        <button class="btn btn-sm btn-primary" id="btnBimSolveMesh">Map Mesh to 3D BIM</button>
        <button class="btn btn-sm btn-teal" id="btnBimRefreshMesh">Scan Live Z2M Mesh</button>
      </div>
      ${lm ? `<div class="bim-diff-card" style="border-color:rgba(244,63,94,0.45);margin-bottom:8px">
        <div class="xs"><strong>Live Motion Centroid:</strong> F${esc(lm.level)} (${esc(lm.xFt)}, ${esc(lm.yFt)}) ft • near <strong>${esc(lm.deviceName)}</strong> (${esc(lm.kind)}, ${esc(lm.pulseCount)} pulses)</div>
      </div>` : ""}
      <div class="xs" style="font-weight:700;margin-top:4px">Detected Movements &amp; Drift</div>
      <div class="bim-mesh-feed">${mvHtml}</div>
      <div class="xs" style="font-weight:700;margin-top:8px">Live Motion / RF Perturbation</div>
      <div class="bim-mesh-feed">${pulseHtml}</div>
    `;
  }

  function buildBimStatsHtml(bim) {
    const st = (bim && bim.stats) || {};
    const al = (bim && bim.alignment) || { status: "unknown", score: 0, issues: [] };
    const statusCls = al.status === "aligned" ? "pill-green" : (al.status === "degraded" ? "pill-amber" : "pill-rose");
    const issueCount = Array.isArray(al.issues) ? al.issues.length : 0;
    return `
      <div class="stat-card"><div class="xs">Rooms / Walls</div><div class="stat-val">${esc(st.spaceCount || 0)} / ${esc(st.wallCount || 0)}</div></div>
      <div class="stat-card"><div class="xs">3D Devices</div><div class="stat-val">${esc(st.deviceCount || 0)}</div></div>
      <div class="stat-card"><div class="xs">Alignment Gate</div><div class="stat-val"><span class="pill ${statusCls}">${esc((al.status || "unknown").toUpperCase())} ${esc(al.score ?? 0)}%</span></div><div class="xs">${issueCount ? `${issueCount} issue(s)` : "Verified frame"}</div></div>
      <div class="stat-card"><div class="xs">RF / Keyframes</div><div class="stat-val">${esc(st.observationCount || 0)} / ${esc(st.keyframeCount || 0)}</div></div>
    `;
  }

  function buildBimInspectHtml() {
    const sel = state.bimSelectedEntity;
    if (!sel) return '<div class="xs">Click any 3D room, wall, device sphere, or pink camera cone to inspect measurements.</div>';
    const d = sel.data || {};
    if (sel.kind === "wall") {
      return `<div><strong>Wall ${esc(d.id)}</strong> (Floor ${esc(d.level)})</div>
        <div class="xs">Length: ${Math.hypot((d.x2Ft || 0) - (d.x1Ft || 0), (d.y2Ft || 0) - (d.y1Ft || 0)).toFixed(1)} ft • Height: ${esc(d.heightFt)} ft • Thickness: ${esc(d.thicknessIn)}"</div>
        <div class="xs">Material: <strong>${esc(d.material)}</strong> • RF Loss: <strong>${esc(d.rfAttenuationDb)} dB</strong> (${esc(d.rfSamples || 0)} samples)</div>`;
    }
    if (sel.kind === "device") {
      const rs = d.rfStats || {};
      const zm = (state.bim && state.bim.zigbeeMesh) || {};
      const baseMap = (zm.live && zm.live.lqiBaselines) || {};
      const baseEntry = baseMap[d.name] || null;
      const isPinned = ["waymark_pinned", "rf_verified", "user_pinned"].includes(d.basis);
      const topNbrs = Array.isArray(d.topNeighbors) ? d.topNeighbors : [];
      const devMovements = (zm.movements || []).filter((m) => m && m.deviceName === d.name).slice(0, 4);
      const nbrHtml = topNbrs.length
        ? `<div class="row" style="gap:4px;flex-wrap:wrap;margin-top:6px">${topNbrs.map((nb) => `<button class="btn btn-sm" data-action="bim-select-device" data-device="${esc(nb.name)}">${esc(nb.name)} (LQI ${esc(nb.lqi)}, ~${esc(nb.estDistFt)}ft)</button>`).join("")}</div>`
        : "";
      const mvHtml = devMovements.length
        ? `<div class="xs" style="margin-top:6px"><strong>Recent Movements:</strong> ${devMovements.map((m) => `${esc(m.detail)} (${esc(fmtAgo(m.ts))})`).join(" • ")}</div>`
        : "";
      const roomOpts = BIM_HOUSE_ROOM_OPTIONS.map(([rid, rlbl]) => `<option value="${esc(rid)}" ${(d.inferredRoomId || d.roomId) === rid ? "selected" : ""}>${esc(rlbl)}</option>`).join("");
      return `<div class="between" style="gap:6px;flex-wrap:wrap">
          <strong>${esc(d.name)}</strong>
          <span class="pill pill-sky">${esc(d.inferredSpaceLabel || d.inferredRoomId || d.roomId || "unassigned")}</span>
        </div>
        ${d.locationReason ? `<div class="xs" style="margin-top:4px;color:#bae6fd">${esc(d.locationReason)}</div>` : ""}
        <div class="xs" style="margin-top:4px">Floor ${esc(d.level)} • (${esc(d.xFt)}, ${esc(d.yFt)}, ${esc(d.zFt)}) ft • Basis: <strong>${esc(d.basis)}</strong> ${d.uncertaintyFt !== undefined ? `• ±${esc(d.uncertaintyFt)} ft` : ""} ${d.confidence !== undefined ? `(${Math.round(d.confidence * 100)}%)` : ""}</div>
        <div class="xs mono">${esc(d.ieee || "—")} ${d.shortHex ? `(${esc(d.shortHex)})` : ""} • Mobility: ${esc(d.mobilityClass || "—")}</div>
        <div class="xs mono">${d.liveLqi !== null && d.liveLqi !== undefined ? `Live LQI: ${esc(d.liveLqi)}` : ""}${baseEntry ? ` • EWMA Slow: ${esc(baseEntry.slowLqi)} / Fast: ${esc(baseEntry.fastLqi)}` : ""}${rs.avgRssiDbm !== undefined ? ` • Avg RSSI ${rs.avgRssiDbm} dBm (${rs.sampleCount} pkts)` : ""}</div>
        ${nbrHtml}
        ${mvHtml}
        <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:8px">
          <select id="selBimDevRoom" style="flex:1;min-width:165px">${roomOpts}</select>
          <button class="btn btn-sm btn-primary" id="btnBimPinToRoom" data-device="${esc(d.name)}">Move &amp; Pin to Room</button>
        </div>
        <div class="bim-pin-grid">
          <label class="xs">Floor <input type="number" id="inpPinFloor" value="${esc(d.level ?? 1)}" min="-1" max="5" /></label>
          <label class="xs">X (ft) <input type="number" id="inpPinX" value="${esc(d.xFt ?? 20)}" step="0.5" /></label>
          <label class="xs">Y (ft) <input type="number" id="inpPinY" value="${esc(d.yFt ?? 20)}" step="0.5" /></label>
          <label class="xs">Z (ft) <input type="number" id="inpPinZ" value="${esc(d.zFt ?? 3)}" step="0.5" /></label>
        </div>
        <div class="row" style="gap:6px;margin-top:6px">
          <button class="btn btn-sm btn-teal" id="btnBimPinDevice" data-device="${esc(d.name)}">Pin Exact (X,Y,Z) &amp; Re-Solve</button>
          ${isPinned ? `<button class="btn btn-sm" id="btnBimUnpinDevice" data-device="${esc(d.name)}">Unpin</button>` : ""}
        </div>`;
    }
    if (sel.kind === "keyframe") {
      return `<div><strong>Keyframe ${esc(d.id)} [${esc(d.tag)}]</strong></div>
        <div class="xs">F${esc(d.level)} (${esc(d.xFt)}, ${esc(d.yFt)}, ${esc(d.zFt)}) ft • Hdg ${esc(d.headingDeg)}° • Focus ${esc(d.focusDistanceFt ?? "?")} ft</div>
        ${d.imageUrl ? `<img src="${esc(d.imageUrl)}" alt="Keyframe" style="width:100%;max-height:180px;object-fit:cover;border-radius:8px;margin-top:6px" />` : ""}`;
    }
    const roomOpts = BIM_HOUSE_ROOM_OPTIONS.map(([rid, rlbl]) => `<option value="${esc(rid)}" ${d.roomId === rid ? "selected" : ""}>${esc(rlbl)}</option>`).join("");
    return `<div><strong>${esc(d.label || d.id || "Space")}</strong></div>
      <div class="xs">Floor ${esc(d.level)} • ${esc(d.widthFt)} ft × ${esc(d.heightFt)} ft (${esc(d.areaSqFt)} sq ft) • Room ID: <strong>${esc(d.roomId || "unassigned")}</strong> • Source: ${esc(d.source || "bim")}</div>
      <div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap">
        <select id="selBimSpaceRoom" style="flex:1;min-width:170px">
          <option value="">Assign House Room...</option>
          ${roomOpts}
        </select>
        <button class="btn btn-sm btn-teal" id="btnBimAssignSpaceRoom" data-space="${esc(d.id)}">Assign &amp; Re-Solve Mesh</button>
      </div>`;
  }

  function buildBimVacSummaryHtml(bim) {
    const floorMapsObj = (bim && bim.floorMaps && typeof bim.floorMaps === "object") ? bim.floorMaps : {};
    const fmEntries = Object.values(floorMapsObj);
    if (!fmEntries.length) {
      return '<div class="xs">No Roborock/iRobot map imported yet. Pull raw LiDAR via CLI or upload a screenshot below.</div>';
    }
    return fmEntries.map((fm) => {
      const wFt = Math.max(0, (Number(fm.maxXFt) || 0) - (Number(fm.minXFt) || 0)).toFixed(1);
      const hFt = Math.max(0, (Number(fm.maxYFt) || 0) - (Number(fm.minYFt) || 0)).toFixed(1);
      return `<div class="xs mono">F${esc(fm.floor)} [${esc(fm.provider)}] — ${esc(fm.label)} (${wFt}&times;${hFt}ft @ (${Number(fm.minXFt || 0).toFixed(1)}, ${Number(fm.minYFt || 0).toFixed(1)}), rot ${esc(fm.rotationDeg || 0)}&deg;)</div>`;
    }).join("");
  }

  function getBimViewerOpts(includeCamera = false) {
    const opts = {
      visibleFloors: state.bimVisibleFloors,
      showWalkPath: state.bimShowWalkPath,
      showKeyframes: state.bimShowKeyframes,
      showFloorMaps: state.bimShowFloorMaps,
      showWaymark: state.bimShowWaymark,
      showDevices: state.bimShowDevices,
      showMeshLinks: state.bimMeshLinkMode !== "off" && state.bimShowMeshLinks,
      meshLinkMode: state.bimMeshLinkMode,
      deviceFilter: state.bimDeviceFilter,
      roomTelemetryById: buildRoomTelemetryById(),
      showMovementTrails: state.bimShowMovementTrails,
      selectedDeviceName: state.bimSelectedEntity && state.bimSelectedEntity.kind === "device" ? (state.bimSelectedEntity.data && state.bimSelectedEntity.data.name) : null,
      cutawayWalls: state.bimCutawayWalls,
      explodeFloors: state.bimExplodeFloors,
      onSelect: (sel) => {
        state.bimSelectedEntity = sel;
        updateBimInPlace();
      },
    };
    if (includeCamera && state.bimCameraPose) {
      opts.initialCameraPose = state.bimCameraPose;
    }
    return opts;
  }

  function updateBimInPlace() {
    if (state.tab !== "bim") return;
    const telMap = buildRoomTelemetryById();
    if (state.bimViewer && document.getElementById("bimCanvasWrap")?.querySelector("canvas")) {
      state.bimViewer.update(state.bim, getBimViewerOpts(false));
    }
    const statsEl = document.getElementById("bimStatsRow");
    if (statsEl) statsEl.innerHTML = buildBimStatsHtml(state.bim);
    const inspectEl = document.getElementById("bimInspectCard");
    if (inspectEl) inspectEl.innerHTML = buildBimInspectHtml();
    const utilEl = document.getElementById("bimRfUtilityCard");
    if (utilEl) utilEl.innerHTML = buildBimRfUtilityCardHtml(state.bim);
    const roomsEl = document.getElementById("bimRoomsOverviewCard");
    if (roomsEl) roomsEl.innerHTML = buildBimRoomsOverviewHtml(state.bim, telMap);
    const meshEl = document.getElementById("bimMeshCard");
    if (meshEl) meshEl.innerHTML = buildBimMeshCardHtml(state.bim);
    const jumpEl = document.getElementById("selBimFindEntity");
    if (jumpEl) jumpEl.innerHTML = buildBimQuickJumpHtml(state.bim);
    const vacEl = document.getElementById("bimVacuumSummary");
    if (vacEl) vacEl.innerHTML = buildBimVacSummaryHtml(state.bim);
    const availLevels = Array.from(new Set((state.bim?.spaces || []).map((s) => Number(s.level)))).filter(Number.isFinite);
    const allSel = availLevels.length && availLevels.every((f) => state.bimVisibleFloors.includes(f));
    document.querySelectorAll("[data-bim-floor]").forEach((btn) => {
      const attr = btn.getAttribute("data-bim-floor");
      if (attr === "all") btn.classList.toggle("btn-primary", Boolean(allSel));
      else btn.classList.toggle("btn-primary", state.bimVisibleFloors.includes(parseInt(attr, 10)));
    });
    document.querySelectorAll("[data-bim-mesh-mode]").forEach((btn) => {
      btn.classList.toggle("btn-teal", btn.getAttribute("data-bim-mesh-mode") === state.bimMeshLinkMode);
    });
    document.querySelectorAll("[data-bim-dev-filter]").forEach((btn) => {
      btn.classList.toggle("btn-teal", btn.getAttribute("data-bim-dev-filter") === state.bimDeviceFilter);
    });
    const togglePairs = [
      ["btnBimToggleWalk", state.bimShowWalkPath],
      ["btnBimToggleKf", state.bimShowKeyframes],
      ["btnBimToggleMaps", state.bimShowFloorMaps],
      ["btnBimToggleWaymark", state.bimShowWaymark],
      ["btnBimToggleDevices", state.bimShowDevices],
      ["btnBimToggleTrails", state.bimShowMovementTrails],
      ["btnBimToggleCutaway", state.bimCutawayWalls],
      ["btnBimToggleExplode", state.bimExplodeFloors],
    ];
    for (const [id, active] of togglePairs) {
      const el = document.getElementById(id);
      if (el) el.classList.toggle("btn-teal", Boolean(active));
    }
  }

  let bimViewerMounting = false;
  let bimViewerPendingUpdate = false;

  async function mountOrUpdateBimViewer() {
    const wrap = document.getElementById("bimCanvasWrap");
    if (!wrap) return;
    if (state.bimViewer && wrap.querySelector("canvas")) {
      state.bimViewer.update(state.bim, getBimViewerOpts(false));
      return;
    }
    if (bimViewerMounting) {
      bimViewerPendingUpdate = true;
      return;
    }
    bimViewerMounting = true;
    try {
      const mod = await import("./bim-viewer.js");
      const liveWrap = document.getElementById("bimCanvasWrap");
      if (state.tab !== "bim" || !liveWrap) return;
      if (state.bimViewer && liveWrap.querySelector("canvas")) {
        state.bimViewer.update(state.bim, getBimViewerOpts(false));
        return;
      }
      if (state.bimViewer) {
        try { state.bimViewer.destroy(); } catch {}
      }
      state.bimViewer = mod.mountBimViewer(liveWrap, state.bim, getBimViewerOpts(true));
      if (bimViewerPendingUpdate && state.bimViewer) {
        bimViewerPendingUpdate = false;
        state.bimViewer.update(state.bim, getBimViewerOpts(false));
      }
    } catch (err) {
      const liveWrap = document.getElementById("bimCanvasWrap");
      if (liveWrap) liveWrap.innerHTML = `<div class="card" style="margin:12px">3D Viewer error: ${esc(err.message)}</div>`;
    } finally {
      bimViewerMounting = false;
      bimViewerPendingUpdate = false;
    }
  }

  function renderMapper() {
    const fp = state.floorplan;
    const rf = state.rfMap || { samples: [], calibration: { northOffsetDeg: 0, strideFt: 2.3 }, deviceEstimates: { estimates: [] }, stats: {} };
    const floors = fp && Array.isArray(fp.floors) && fp.floors.length ? fp.floors : [1];
    if (!floors.includes(state.fpFloor)) state.fpFloor = floors[0];

    const floorItems = ((fp && fp.items) || []).filter((it) => (it.floor || 1) === state.fpFloor);
    const rooms = floorItems.filter((it) => it.kind === "room" || String(it.type || "").toLowerCase() === "room");
    const walls = floorItems.filter((it) => it.kind === "wall" || String(it.type || "").toLowerCase() === "wall");
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const it of floorItems) {
      if ((it.kind === "room" || String(it.type || "").toLowerCase() === "room") && Array.isArray(it.points) && it.points.length >= 3) {
        for (const p of it.points) {
          minX = Math.min(minX, Number(p.x) || 0); minY = Math.min(minY, Number(p.y) || 0);
          maxX = Math.max(maxX, Number(p.x) || 0); maxY = Math.max(maxY, Number(p.y) || 0);
        }
        continue;
      }
      const x1 = Number(it.x) || 0, y1 = Number(it.y) || 0;
      const x2 = it.x2 !== undefined ? Number(it.x2) : x1 + (Number(it.width) || 30);
      const y2 = it.y2 !== undefined ? Number(it.y2) : y1 + (Number(it.height) || 30);
      minX = Math.min(minX, x1, x2); minY = Math.min(minY, y1, y2);
      maxX = Math.max(maxX, x1, x2); maxY = Math.max(maxY, y1, y2);
    }
    if (!Number.isFinite(minX)) { minX = 180; minY = 40; maxX = 880; maxY = 640; }
    const pad = 55;
    const vx = minX - pad, vy = minY - pad, vw = Math.max(300, maxX - minX + pad * 2), vh = Math.max(240, maxY - minY + pad * 2);

    const roomsSvg = rooms.map((r) => {
      const lp = fpRoomLabelPoint(r);
      const shape = Array.isArray(r.points) && r.points.length >= 3
        ? `<polygon points="${fpRoomPoints(r).map((p) => `${p.x},${p.y}`).join(" ")}" stroke-linejoin="round" fill="rgba(30,41,59,0.42)" stroke="rgba(148,163,184,0.35)" stroke-width="1.5" />`
        : `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="4" fill="rgba(30,41,59,0.42)" stroke="rgba(148,163,184,0.35)" stroke-width="1.5" />`;
      return `<g pointer-events="none">${shape}<text x="${lp.x}" y="${lp.y}" text-anchor="middle" fill="#cbd5e1" font-size="12" font-weight="700">${esc(r.label)}</text></g>`;
    }).join("");
    const wallsSvg = walls.map((w) => {
      const x1 = Number(w.x) || 0, y1 = Number(w.y) || 0;
      const x2 = w.x2 !== undefined ? Number(w.x2) : x1 + (Number(w.length || w.width) || 0);
      const y2 = w.y2 !== undefined ? Number(w.y2) : y1 + (Number(w.height) || 0);
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#cbd5e1" stroke-width="5" stroke-linecap="round" opacity="0.7" />`;
    }).join("");

    const rfSvg = buildRfOverlaySvg(state.fpFloor, fp, {
      showHeatmap: true,
      showMeshLinks: state.rfShowMeshLinks,
      showSuggested: true,
      showSamples: true,
      showAnchor: true,
    });

    const httpsUrl = `https://${location.hostname}:8443${location.pathname}${location.search}`;
    const secureBanner = !window.isSecureContext
      ? `<div class="card" style="margin-bottom:14px;border-color:rgba(245,158,11,0.55);background:rgba(245,158,11,0.10)">
          <div class="between">
            <div><strong>HTTPS Required for Phone Camera, Compass &amp; USB-OTG</strong><div class="small">Browser security blocks WebUSB, Camera, and Motion sensors on plain HTTP. Switch to Pocket Cloud HTTPS (<code>:8443</code>).</div></div>
            <a class="btn btn-sm btn-amber" href="${esc(httpsUrl)}">Switch to HTTPS (:8443) &nearr;</a>
          </div>
        </div>`
      : "";

    const sessOpts = [`<option value="">(Optional) Link Tour Session for Photos</option>`]
      .concat((state.tourSessions || []).map((s) => `<option value="${esc(s.id)}" ${state.mapperTourId === s.id ? "selected" : ""}>${esc(s.title)} (F${s.floor})</option>`))
      .join("");

    const controlsCard = `<div class="card" style="margin-bottom:14px">
      <div class="between" style="margin-bottom:10px">
        <div>
          <strong>&#x1F4E1; Phone Sensor + Camera + USB-OTG Zigbee Mapper</strong>
          <div class="xs">Walk rooms with ZBDongle-E on USB-OTG + phone compass, step detector &amp; camera to build a live RF heatmap and localize indoors.</div>
        </div>
        <div class="row">
          <button class="btn btn-sm ${state.mapperMode === "survey" ? "btn-primary" : ""}" data-action="mapper-mode" data-mode="survey">Survey Mode</button>
          <button class="btn btn-sm ${state.mapperMode === "locate" ? "btn-teal" : ""}" data-action="mapper-mode" data-mode="locate">Live Locate</button>
        </div>
      </div>
      <div class="row h-scroll-row" style="margin-bottom:10px">
        <button class="btn btn-sm ${state.mapperUsb.connected ? "btn-teal" : "btn-primary"}" id="btnMapperUsb">${state.mapperUsb.connected ? "Disconnect USB Dongle" : "Connect USB Dongle (OTG)"}</button>
        <button class="btn btn-sm ${state.mapperSensors.active ? "btn-teal" : "btn-primary"}" id="btnMapperSensors">${state.mapperSensors.active ? "Stop Phone Sensors" : "Start Phone Sensors"}</button>
        <button class="btn btn-sm ${state.mapperCameraActive ? "btn-teal" : "btn-primary"}" id="btnMapperCamera">${state.mapperCameraActive ? "Stop Rear Camera" : "Start Rear Camera"}</button>
        <button class="btn btn-sm" data-action="rf-scan-mesh">Scan 36-Router Mesh</button>
        <button class="btn btn-sm" id="btnMapperBle">Scan BLE</button>
        <button class="btn btn-sm" id="btnMapperLocalizeNow">Locate Now</button>
      </div>
      <div class="row">
        <select id="mapperTourSelect" style="flex:1;min-width:200px">${sessOpts}</select>
        ${floors.map((f) => `<button class="btn btn-sm ${state.fpFloor === f ? "btn-primary" : ""}" data-fp-floor="${f}">F${f}</button>`).join("")}
        <button class="btn btn-sm" id="btnMapperAlignNorth">Align North</button>
        <label class="xs row" style="gap:4px">Stride ft <input type="number" id="mapperStrideInput" step="0.1" min="0.8" max="5" value="${esc((rf.calibration && rf.calibration.strideFt) || 2.3)}" style="width:68px;padding:4px 6px" /></label>
      </div>
    </div>`;

    const hud = `<div class="mapper-hud">
      <div class="kpi-card"><div class="kpi-lbl">Compass</div><div class="kpi-val num" id="hudHeading">${state.mapperSensors.headingDeg !== null ? `${state.mapperSensors.headingDeg}°` : "—"}</div><div class="kpi-sub">P:${state.mapperSensors.pitchDeg ?? "—"}° R:${state.mapperSensors.rollDeg ?? "—"}°</div></div>
      <div class="kpi-card"><div class="kpi-lbl">Steps &amp; Anchor</div><div class="kpi-val num" id="hudSteps">${state.mapperSensors.stepCount || 0}</div><div class="kpi-sub" id="hudPos">F${state.mapperAnchor.floor} (${Math.round(state.mapperAnchor.x)}, ${Math.round(state.mapperAnchor.y)})</div></div>
      <div class="kpi-card"><div class="kpi-lbl">USB Dongle</div><div class="kpi-val" style="font-size:1rem" id="hudUsb">${state.mapperUsb.connected ? `Connected (${esc(state.mapperUsb.transport || "USB")})` : "Disconnected"}</div><div class="kpi-sub" id="hudRadioMetrics">${state.mapperUsb.connected ? `PAN ${esc(state.mapperUsb.panId || "?")} • Ch ${state.mapperUsb.channel ?? "?"} • LQI ${state.mapperUsb.lqi ?? "—"}` : "USB-OTG or Z2M LQI"}</div></div>
      <div class="kpi-card"><div class="kpi-lbl">Samples &amp; Location</div><div class="kpi-val num" style="font-size:1rem" id="hudLocate">${state.rfTracker && state.rfTracker.ok ? `${esc(state.rfTracker.roomLabel || `Floor ${state.rfTracker.floor}`)} (${Math.round((state.rfTracker.confidence || 0) * 100)}%)` : `${(rf.samples || []).length} pts`}</div><div class="kpi-sub">${rf.stats ? `${rf.stats.sampleCount || 0} samples • ${rf.stats.linkCount || 0} mesh links` : ""}</div></div>
    </div>`;

    const estimates = (rf.deviceEstimates && rf.deviceEstimates.estimates) || [];
    const mapPane = `<div class="card">
      <div class="between" style="margin-bottom:8px">
        <strong>Tap Floor Plan to Anchor &amp; Record RF Sample</strong>
        <div class="row">
          <button class="btn btn-sm ${state.rfShowMeshLinks ? "btn-primary" : ""}" id="btnFpToggleLinks">Mesh Links</button>
          <button class="btn btn-sm btn-danger" id="btnMapperClearFloor">Clear F${state.fpFloor} Samples</button>
        </div>
      </div>
      <div class="fp-canvas-wrap">
        <svg id="mapperSvg" class="fp-svg" viewBox="${vx} ${vy} ${vw} ${vh}" preserveAspectRatio="xMidYMid meet">
          ${rfSvg.heatSvg}${roomsSvg}${wallsSvg}${rfSvg.linksSvg}${rfSvg.samplesSvg}${rfSvg.suggestSvg}${rfSvg.trackerSvg}
        </svg>
      </div>
      <div class="rf-legend">
        <span><i class="rf-swatch" style="background:#10b981"></i>Strong (140+)</span>
        <span><i class="rf-swatch" style="background:#38bdf8"></i>Good (90-139)</span>
        <span><i class="rf-swatch" style="background:#f59e0b"></i>Weak (50-89)</span>
        <span><i class="rf-swatch" style="background:#f43f5e"></i>Dead (&lt;50)</span>
        <span><i class="rf-swatch" style="background:#fde68a;border:1px dashed #f59e0b"></i>Suggested Device</span>
      </div>
    </div>`;

    const rightPane = `<div class="fp-side">
      <div class="card">
        <div class="between" style="margin-bottom:8px">
          <strong>Rear Camera &amp; Capture</strong>
          <button class="btn btn-sm btn-primary" id="btnMapperSnap">Snap Photo + RF Sample</button>
        </div>
        <div class="mapper-cam-box">
          <video id="mapperVideo" autoplay playsinline muted style="${state.mapperCameraActive ? "" : "display:none"}"></video>
          ${state.mapperCameraActive ? "" : '<div class="small">Tap <strong>Start Rear Camera</strong> above to stream live camera view for room mapping.</div>'}
        </div>
        <div class="row" style="margin-top:8px">
          <label class="xs row" style="cursor:pointer"><input type="checkbox" id="chkMapperAutoSample" ${state.mapperAutoSampleSteps ? "checked" : ""} style="width:auto" /> Auto-sample every step</label>
          <label class="xs row">Auto-photo every <input type="number" id="inpMapperPhotoSteps" min="0" max="50" value="${state.mapperAutoPhotoSteps}" style="width:52px;padding:3px 6px" /> steps</label>
        </div>
      </div>

      <div class="card">
        <div class="between" style="margin-bottom:6px">
          <strong>USB Dongle Serial Stream</strong>
          <button class="btn btn-sm" id="btnMapperUsbScan" ${state.mapperUsb.connected ? "" : "disabled"}>Trigger Scan</button>
        </div>
        <div class="stream-log" id="mapperUsbLog" style="max-height:110px">${esc((state.mapperUsb.recentLines || []).slice(-8).join("\n") || "Connect ZBDongle-E via USB-OTG to stream live channel/PAN/LQI/RSSI.")}</div>
      </div>

      <div class="card">
        <div class="card-title"><span>Auto-Located Unplaced Devices (${estimates.length})</span></div>
        <div class="dev-list" style="max-height:220px;overflow-y:auto">
          ${estimates.slice(0, 30).map((e) => `<div class="dev-row"><div class="between"><div><strong>${esc(e.name)}</strong><div class="xs">F${e.floor} (${e.x}, ${e.y}) • ${esc(e.basis)} • ${Math.round(e.confidence * 100)}%</div></div><button class="btn btn-sm btn-teal" data-action="rf-pin-estimate" data-name="${esc(e.name)}" data-cat="${esc(e.category)}" data-floor="${e.floor}" data-x="${e.x}" data-y="${e.y}">Pin</button></div></div>`).join("") || '<div class="small">Run <strong>Scan 36-Router Mesh</strong> to estimate positions of unplaced Zigbee devices.</div>'}
        </div>
      </div>
    </div>`;

    return `${secureBanner}${controlsCard}${hud}<div class="mapper-grid">${mapPane}${rightPane}</div>`;
  }

  // ---------------- Video Tour Studio Tab ----------------

  function renderTour() {
    const sessList = state.tourSessions || [];
    const sess = state.activeTourDetail;

    const createCard = `<div class="card" style="margin-bottom:14px">
      <div class="card-title"><span>&#x1F3A5; House Video Tour &amp; AI Floor-Plan Extraction Studio</span></div>
      <div class="two-col">
        <div>
          <label class="xs">Tour Title</label>
          <input type="text" id="tourTitleInput" placeholder="Downstairs Living + Kitchen Tour" />
        </div>
        <div class="two-col">
          <div>
            <label class="xs">Floor</label>
            <select id="tourFloorSelect">
              <option value="1">Floor 1 (Downstairs)</option>
              <option value="2">Floor 2 (Upstairs)</option>
              <option value="3">Floor 3 / Basement</option>
              <option value="4">Garage &amp; Outdoors</option>
            </select>
          </div>
          <div style="display:flex;align-items:flex-end">
            <button class="btn btn-primary" id="btnCreateTour" style="width:100%;justify-content:center">Start New Tour (+ MQTT Sync)</button>
          </div>
        </div>
      </div>
      ${sessList.length ? `<div class="row" style="margin-top:12px">
        <span class="xs">Sessions:</span>
        ${sessList.map((s) => `<button class="btn btn-sm ${state.activeTourId === s.id ? "btn-primary" : ""}" data-tour-select="${esc(s.id)}">${s.mqttRecording ? "🔴 " : ""}${esc(s.title)} (F${s.floor})</button>`).join("")}
      </div>` : ""}
    </div>`;

    if (!sess) {
      return `${createCard}<div class="card">
        <h3 style="margin:0 0 8px">How the Tour Studio Works</h3>
        <ol class="small" style="margin:0;padding-left:18px">
          <li><strong>Start a Tour Session</strong> above so Home Hub records live Zigbee/MQTT timestamps whenever you flip a light, press a button, or toggle a plug.</li>
          <li><strong>Walk &amp; Film</strong> on your iPhone (name rooms and point out lights, switches, <code>ZRP-*</code> plugs, locks, and remotes).</li>
          <li><strong>Upload right here in the browser</strong> — large videos stream in resilient 4 MB chunks directly to your AGY workstation while extracting timestamped JPEG keyframes automatically.</li>
          <li><strong>Run AGY Extraction</strong> to match everything to your Zigbee/HA devices and update your Waymark-synced Floor Plan in one click.</li>
        </ol>
      </div>`;
    }

    const mqttEvents = (sess.mqttEvents || []).slice().reverse();
    const waypoints = (sess.waypoints || []).slice().reverse();
    const uploads = sess.uploads || [];
    const frames = sess.frames || [];
    const ext = sess.extraction;

    const mqttCard = `<div class="card" style="margin-bottom:14px">
      <div class="between" style="margin-bottom:10px">
        <div class="row">
          ${sess.mqttRecording ? '<span class="rec-dot"></span><strong>Live MQTT Sync Recording</strong>' : '<strong>MQTT Sync Stopped</strong>'}
          <span class="pill num">${mqttEvents.length} events • ${waypoints.length} waypoints</span>
        </div>
        <div class="row">
          <button class="btn btn-sm ${sess.mqttRecording ? "btn-amber" : "btn-teal"}" id="btnTourToggleRec">${sess.mqttRecording ? "Stop Recording" : "Resume Recording"}</button>
          <button class="btn btn-sm btn-danger" id="btnTourDelete">Delete Session</button>
        </div>
      </div>
      <div class="row" style="margin-bottom:10px">
        <input type="text" id="tourWaypointInput" placeholder="Mark room waypoint while walking (e.g. Entering Sitting Room)..." style="flex:1;min-width:200px" />
        <button class="btn btn-sm btn-primary" id="btnTourAddWaypoint">+ Mark Waypoint</button>
      </div>
      <div class="dev-list" style="max-height:170px;overflow-y:auto">
        ${mqttEvents.slice(0, 30).map((ev) => `<div class="dev-row"><div class="between"><span><span class="pill pill-sky num">+${ev.tOffsetSec}s</span> <strong>${esc(ev.summary)}</strong></span><span class="xs">${esc(ev.source)}</span></div></div>`).join("") || '<div class="small">Flip any light, switch, or Zigbee button while recording to capture exact timestamps.</div>'}
      </div>
    </div>`;

    const uploadCard = `<div class="card" style="margin-bottom:14px">
      <div class="between" style="margin-bottom:10px">
        <strong>Upload Video Tour &amp; Room Photos</strong>
        <label class="row small" style="cursor:pointer">
          <input type="checkbox" id="tourExtractFramesChk" checked style="width:auto" />
          Extract JPEG Keyframes every
          <select id="tourFrameIntervalSel" style="width:auto;padding:3px 6px">
            <option value="4">4s</option>
            <option value="6" selected>6s</option>
            <option value="10">10s</option>
          </select>
        </label>
      </div>
      <label class="dropzone" id="tourDropzone">
        <input type="file" id="tourFileInput" accept="video/*,image/*" multiple style="display:none" />
        <div style="font-size:1rem;font-weight:700">&#x1F4F9; Tap to Select Tour Video(s) or Photos (or Drop Files Here)</div>
        <div class="small" style="margin-top:4px">Streams in resilient 4 MB chunks directly to the AGY workstation</div>
      </label>
      ${state.tourUploadProgress ? `<div class="dev-row" style="margin-top:10px">
        <div class="between"><strong>${esc(state.tourUploadProgress.filename)}</strong><span class="num">${state.tourUploadProgress.percent}%</span></div>
        <div class="xs">${esc(state.tourUploadProgress.detail)}</div>
        <div class="bar-track" style="margin-top:6px"><div class="bar-fill" style="width:${state.tourUploadProgress.percent}%"></div></div>
      </div>` : ""}
      ${state.tourLocalFrames.length ? `<div class="frame-strip">${state.tourLocalFrames.slice(0, 20).map((f) => `<div class="frame-thumb"><img src="${f.dataUrl}" alt="frame" /><div class="xs" style="padding:2px 4px">+${f.timeSec}s</div></div>`).join("")}</div>` : ""}
      <div class="dev-list" style="margin-top:10px">
        ${uploads.map((u) => `<div class="dev-row"><div class="between"><span><strong>${esc(u.filename)}</strong> <span class="pill">${esc(u.kind)}</span></span><span class="xs num">${fmtBytes(u.sizeBytes)}${u.durationSec ? ` • ${Math.round(u.durationSec)}s` : ""}</span></div><div class="xs mono">${esc(u.remoteRelPath)}</div></div>`).join("")}
        ${frames.length ? `<div class="dev-row"><span class="small"><strong>${frames.length}</strong> extracted JPEG keyframes stored on AGY host</span></div>` : ""}
      </div>
    </div>`;

    const extCard = `<div class="card">
      <div class="between" style="margin-bottom:10px">
        <div>
          <strong>AGY Multimodal Extraction &amp; Apply</strong>
          <span class="pill ${sess.extractionStatus === "completed" ? "pill-green" : sess.extractionStatus === "running" ? "pill-sky" : ""}">${esc(sess.extractionStatus)}</span>
        </div>
        <div class="row">
          <button class="btn btn-sm btn-primary" id="btnTourRunExtract" ${state.tourExtracting ? "disabled" : ""}>Run AGY Video &amp; Data Extraction</button>
          <button class="btn btn-sm" id="btnTourFetchExtract">Fetch Extraction</button>
        </div>
      </div>
      ${state.tourExtractTools.length ? `<div class="row" style="margin-bottom:8px">${state.tourExtractTools.map((t) => `<span class="pill pill-indigo">${esc(t.name)}: ${esc(t.state)}</span>`).join("")}</div>` : ""}
      ${state.tourExtractLog ? `<div class="stream-log" style="margin-bottom:10px">${esc(state.tourExtractLog)}</div>` : ""}
      ${ext ? `<div class="dev-row" style="border-color:rgba(16,185,129,0.45)">
        <div class="between" style="margin-bottom:8px">
          <strong>Extraction Ready: ${esc(ext.summary || "Parsed floor plan & devices")}</strong>
          <div class="row">
            <button class="btn btn-sm btn-teal" id="btnTourApply">Apply to Home Hub Floor Plan</button>
            <button class="btn btn-sm btn-primary" data-action="waymark-sync" data-dir="push">Push to Waymark Sheet</button>
          </div>
        </div>
        <div class="small">Matched Placements: <strong>${(ext.placements || []).length}</strong> • Rooms: <strong>${(ext.rooms || []).length}</strong> • Updated Items: <strong>${ext.updatedFloorplan && ext.updatedFloorplan.items ? ext.updatedFloorplan.items.length : 0}</strong></div>
        <div class="dev-list" style="margin-top:8px;max-height:220px;overflow-y:auto">
          ${(ext.placements || []).map((p) => `<div class="dev-row"><div class="between"><span><strong>${esc(p.label)}</strong> <span class="xs mono">(${p.x}, ${p.y})</span></span><span class="pill pill-sky">${esc(p.deviceRef ? `${p.deviceRef.source}:${p.deviceRef.id}` : p.type)}</span></div><div class="xs">${p.timestampSec != null ? `t=+${p.timestampSec}s • ` : ""}${esc(p.evidence || "")}</div></div>`).join("")}
        </div>
      </div>` : '<div class="small">Upload your tour video or photos, then run AGY Extraction to generate device coordinates and match them automatically.</div>'}
    </div>`;

    return `${createCard}${mqttCard}${uploadCard}${extCard}`;
  }

  function buildRoomsListHtml(ov) {
    const floors = (ov && ov.house && ov.house.floors) || [];
    const q = state.roomSearch.trim().toLowerCase();
    const sections = [];
    for (const fl of floors) {
      if (state.roomFloorFilter !== "all" && fl.id !== state.roomFloorFilter) continue;
      for (const r of fl.rooms) {
        const filteredDevs = r.devices.filter((d) => {
          if (state.roomCatFilter !== "all" && d.category !== state.roomCatFilter) return false;
          if (q && !`${d.name} ${r.name} ${d.description || ""}`.toLowerCase().includes(q)) return false;
          return true;
        });
        if (!filteredDevs.length && !r.climate.length) continue;
        sections.push(`<div class="card" style="margin-bottom:14px">
          <div class="between" style="margin-bottom:10px">
            <div>
              <strong style="font-size:1.02rem">${esc(r.name)}</strong>
              <span class="pill" style="margin-left:6px">${esc(fl.name)}</span>
              ${r.tempC !== null ? `<span class="pill pill-sky num">${fmtTemp(r.tempC)}</span>` : ""}
              ${r.humidity !== null ? `<span class="pill num">${r.humidity}% RH</span>` : ""}
              ${r.powerWatts > 0 ? `<span class="pill pill-teal num">${r.powerWatts}W</span>` : ""}
            </div>
            <div class="row">
              ${r.lightsTotal > 0 ? `<button class="btn btn-sm btn-teal" data-action="room-lights" data-room="${esc(r.id)}" data-state="ON">All ON</button><button class="btn btn-sm" data-action="room-lights" data-room="${esc(r.id)}" data-state="OFF">All OFF</button>` : ""}
            </div>
          </div>
          <div class="dev-list">${filteredDevs.map(renderDeviceRow).join("")}</div>
        </div>`);
      }
    }
    return sections.join("") || '<div class="card">No matching devices in selected floor/category.</div>';
  }

  function renderRooms() {
    const ov = state.overview;
    const floors = ov.house.floors || [];
    const filterBar = `<div class="card" style="margin-bottom:14px">
      <div class="between">
        <div class="row h-scroll-row">
          <button class="btn btn-sm ${state.roomFloorFilter === "all" ? "btn-primary" : ""}" data-floor-filter="all">All Floors</button>
          ${floors.map((f) => `<button class="btn btn-sm ${state.roomFloorFilter === f.id ? "btn-primary" : ""}" data-floor-filter="${esc(f.id)}">${esc(f.name)}</button>`).join("")}
        </div>
        <div class="row" style="flex:1;justify-content:flex-end">
          <select id="roomCatSelect" style="width:auto">
            <option value="all" ${state.roomCatFilter === "all" ? "selected" : ""}>All Categories</option>
            <option value="light" ${state.roomCatFilter === "light" ? "selected" : ""}>Lights</option>
            <option value="switch" ${state.roomCatFilter === "switch" ? "selected" : ""}>Plugs &amp; Switches</option>
            <option value="lock" ${state.roomCatFilter === "lock" ? "selected" : ""}>Locks</option>
            <option value="sensor" ${state.roomCatFilter === "sensor" ? "selected" : ""}>Sensors</option>
            <option value="remote" ${state.roomCatFilter === "remote" ? "selected" : ""}>Remotes &amp; Buttons</option>
          </select>
          <input type="text" id="roomSearchInput" class="filter-search" placeholder="Filter devices..." value="${esc(state.roomSearch)}" />
        </div>
      </div>
    </div>`;

    return `${filterBar}<div id="roomsListWrap">${buildRoomsListHtml(ov)}</div>`;
  }

  function getFrigateCamera(camName) {
    const cams = state.overview && state.overview.frigate && state.overview.frigate.cameras;
    if (!Array.isArray(cams)) return null;
    return cams.find((c) => c.name === camName) || null;
  }

  function getPtzStepValues() {
    if (state.camPtzStep === "fine") return { x: 90, y: 50 };
    if (state.camPtzStep === "wide") return { x: 520, y: 240 };
    return { x: 240, y: 120 };
  }

  function stopCameraVideos(container) {
    if (!container) return;
    container.querySelectorAll("video[data-cam-video]").forEach((vid) => {
      try {
        vid.pause();
        vid.removeAttribute("src");
        vid.load();
      } catch {}
    });
  }

  function syncPtzVisuals(container) {
    const root = container || document;
    root.querySelectorAll(".ptz-deck[data-ptz-cam]").forEach((deck) => {
      const camName = deck.getAttribute("data-ptz-cam");
      const cam = getFrigateCamera(camName);
      const ptz = cam && cam.ptz;
      if (!ptz || !ptz.supported) return;
      const xmax = Number(ptz.xmax) || 1;
      const ymax = Number(ptz.ymax) || 1;
      const xpos = Number(ptz.xpos) || 0;
      const ypos = Number(ptz.ypos) || 0;
      const xPct = Math.max(0, Math.min(100, (xpos / xmax) * 100));
      const yPct = Math.max(0, Math.min(100, (1 - ypos / ymax) * 100));
      const dot = deck.querySelector(".ptz-dot");
      if (dot) {
        dot.style.left = `${xPct.toFixed(1)}%`;
        dot.style.top = `${yPct.toFixed(1)}%`;
      }
      const readout = deck.querySelector("[data-ptz-readout]");
      if (readout) {
        const panPct = Math.round(xPct);
        const tiltPct = Math.round(100 - yPct);
        readout.textContent = `Pan ${panPct}% • Tilt ${tiltPct}% (${xpos}/${xmax}, ${ypos}/${ymax})`;
      }
    });
  }

  function bindCameraMediaHandlers(container) {
    if (!container) return;
    container.querySelectorAll("video[data-cam-video]").forEach((vid) => {
      const camName = vid.getAttribute("data-cam-video");
      vid.muted = state.camMuted[camName] !== false;
      if (vid.dataset.bound === "1") return;
      vid.dataset.bound = "1";
      vid.addEventListener("error", () => {
        const frame = vid.closest(".cam-frame");
        if (!frame || frame.querySelector("img[data-live-cam]")) return;
        const cam = getFrigateCamera(camName);
        const snapSrc = `${(cam && cam.snapshotUrl) || `api/frigate/camera/${encodeURIComponent(camName)}/latest.jpg`}?t=${Date.now()}`;
        const img = document.createElement("img");
        img.src = snapSrc;
        img.alt = camName;
        img.setAttribute("data-live-cam", camName);
        vid.style.display = "none";
        frame.insertBefore(img, frame.firstChild);
        const badge = frame.querySelector(".cam-live-badge");
        if (badge) {
          badge.classList.add("snap");
          badge.innerHTML = '<span class="cam-live-dot"></span><span>SNAP</span>';
        }
      });
    });
    syncPtzVisuals(container);
  }

  function applyOptimisticPtzState(camName, ptzObj) {
    if (!ptzObj) return;
    const cam = getFrigateCamera(camName);
    if (cam) {
      cam.ptz = { ...(cam.ptz || {}), ...ptzObj };
    }
    syncPtzVisuals(document);
  }

  async function refreshPtzFromCamera(camName) {
    const res = await apiJson(`api/frigate/camera/${encodeURIComponent(camName)}/ptz`);
    if (res.ok && res.data && res.data.ptz) {
      applyOptimisticPtzState(camName, res.data.ptz);
      if (state.camModalCam === camName && state.camModalMode === "live") {
        const deckWrap = document.querySelector("#camModalBody .ptz-deck");
        if (deckWrap) {
          const cam = getFrigateCamera(camName);
          if (cam) {
            deckWrap.outerHTML = renderPtzDeckHtml(cam, { compact: false });
            syncPtzVisuals(document.getElementById("camModalBody"));
          }
        }
      } else if (state.tab === "cameras") {
        updateCamerasInPlace();
      }
    }
  }

  async function sendPtzCommand(camName, payload, { quiet = false, refreshPresets = false } = {}) {
    const res = await apiJson(`api/frigate/camera/${encodeURIComponent(camName)}/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok && res.data && res.data.ptz) {
      applyOptimisticPtzState(camName, res.data.ptz);
      if (refreshPresets) {
        const cam = getFrigateCamera(camName);
        if (cam) {
          document.querySelectorAll(`.ptz-deck[data-ptz-cam="${CSS.escape(camName)}"] .ptz-presets-row`).forEach((row) => {
            row.outerHTML = renderPtzPresetsRowHtml(cam);
          });
        }
      }
      if (!quiet) {
        const actionLabel = payload.action === "preset_save"
          ? `Saved preset '${payload.description}'`
          : payload.action === "preset_delete"
            ? "Preset deleted"
            : payload.action === "calibrate"
              ? "Calibrating pan/tilt endstops..."
              : `PTZ ${payload.action}`;
        toast(actionLabel, "ok");
      }
    } else if (!quiet) {
      toast((res.data && res.data.error) || "PTZ command failed", "err");
    }
    return res;
  }

  function renderPtzPresetsRowHtml(cam) {
    const ptz = (cam && cam.ptz) || {};
    const presets = Array.isArray(ptz.presets) ? ptz.presets : [];
    return `<div class="ptz-presets-row">
      ${presets.map((p) => `<span class="ptz-preset-chip">
        <button type="button" class="ptz-preset-go" data-action="ptz-preset-go" data-cam="${esc(cam.name)}" data-preset-id="${esc(p.id)}">${esc(p.description)}</button>
        ${Number(p.id) !== 0 ? `<button type="button" class="ptz-preset-del" title="Delete preset" aria-label="Delete preset ${esc(p.description)}" data-action="ptz-preset-del" data-cam="${esc(cam.name)}" data-preset-id="${esc(p.id)}">&times;</button>` : ""}
      </span>`).join("")}
      ${!presets.length ? '<span class="xs">No presets saved yet</span>' : ""}
    </div>`;
  }

  function renderPtzDeckHtml(cam, { compact = false } = {}) {
    const ptz = cam && cam.ptz;
    if (!ptz || !ptz.supported) return "";
    const xmax = Number(ptz.xmax) || 2590;
    const ymax = Number(ptz.ymax) || 710;
    const xpos = Number(ptz.xpos) || 0;
    const ypos = Number(ptz.ypos) || 0;
    const panPct = Math.round((xpos / xmax) * 100);
    const tiltPct = Math.round((ypos / ymax) * 100);
    const step = state.camPtzStep;

    return `<div class="ptz-deck ${compact ? "ptz-deck-compact" : ""}" data-ptz-cam="${esc(cam.name)}">
      <div class="ptz-head">
        <div>
          <strong>Pan &amp; Tilt</strong>
          <div class="xs mono" data-ptz-readout>Pan ${panPct}% &bull; Tilt ${tiltPct}% (${xpos}/${xmax}, ${ypos}/${ymax})</div>
        </div>
        <div class="cam-studio-group">
          <div class="cam-seg" role="group" aria-label="PTZ step size">
            <button type="button" class="cam-seg-btn ${step === "fine" ? "active" : ""}" data-action="ptz-step" data-step="fine">Fine</button>
            <button type="button" class="cam-seg-btn ${step === "med" ? "active" : ""}" data-action="ptz-step" data-step="med">Med</button>
            <button type="button" class="cam-seg-btn ${step === "wide" ? "active" : ""}" data-action="ptz-step" data-step="wide">Wide</button>
          </div>
          ${compact ? "" : `<button type="button" class="btn btn-sm" data-action="ptz-cmd" data-cam="${esc(cam.name)}" data-ptz-action="calibrate" title="Home &amp; calibrate motor endstops">Calibrate</button>`}
        </div>
      </div>
      <div class="ptz-controls-split">
        <div class="ptz-dpad" role="group" aria-label="Directional pan and tilt controls for ${esc(cam.name)}">
          <span class="ptz-spacer" aria-hidden="true"></span>
          <button type="button" class="ptz-btn" data-ptz-jog="${esc(cam.name)}" data-dx="0" data-dy="1" aria-label="Tilt up">&#x25B2;</button>
          <span class="ptz-spacer" aria-hidden="true"></span>
          <button type="button" class="ptz-btn" data-ptz-jog="${esc(cam.name)}" data-dx="-1" data-dy="0" aria-label="Pan left">&#x25C0;</button>
          <button type="button" class="ptz-btn ptz-home" data-action="ptz-cmd" data-cam="${esc(cam.name)}" data-ptz-action="home" aria-label="Go to Home position" title="Home / Center">&#x2302;</button>
          <button type="button" class="ptz-btn" data-ptz-jog="${esc(cam.name)}" data-dx="1" data-dy="0" aria-label="Pan right">&#x25B6;</button>
          <button type="button" class="ptz-btn ptz-stop" data-action="ptz-cmd" data-cam="${esc(cam.name)}" data-ptz-action="stop" aria-label="Stop motors" title="Stop">&#x25A0;</button>
          <button type="button" class="ptz-btn" data-ptz-jog="${esc(cam.name)}" data-dx="0" data-dy="-1" aria-label="Tilt down">&#x25BC;</button>
          <span class="ptz-spacer" aria-hidden="true"></span>
        </div>
        <div class="ptz-pad-wrap">
          <div class="ptz-pad" data-ptz-pad="${esc(cam.name)}" role="button" tabindex="0" aria-label="Click anywhere to aim ${esc(cam.name)} camera">
            <div class="ptz-dot"></div>
          </div>
          <div class="xs">Click radar to aim &bull; Hold arrows to pan/tilt</div>
        </div>
      </div>
      ${renderPtzPresetsRowHtml(cam)}
      <form class="ptz-save-form" data-ptz-save-form="${esc(cam.name)}">
        <input type="text" maxlength="40" placeholder="Save current view as preset..." aria-label="Preset view name for ${esc(cam.name)}" />
        <button type="submit" class="btn btn-sm btn-teal">Save</button>
      </form>
    </div>`;
  }

  function renderCameraStageHtml(cam, { isModal = false } = {}) {
    const streams = Array.isArray(cam.liveStreams) && cam.liveStreams.length
      ? cam.liveStreams
      : [{ label: "HD", stream: cam.name, url: `api/frigate/camera/${encodeURIComponent(cam.name)}/stream.mp4?src=${encodeURIComponent(cam.name)}` }];
    const selKey = state.camSelectedStream[cam.name];
    const activeStream = streams.find((s) => s.stream === selKey) || streams[0];
    const useVideo = isModal || (state.camPlayMode === "live" && cam.cameraFps > 0);
    const muted = state.camMuted[cam.name] !== false;
    const snapUrl = `${cam.snapshotUrl}?t=${Math.floor(Date.now() / 3000)}`;
    const statusClass = cam.cameraFps <= 0 ? "offline" : useVideo ? "" : "snap";
    const statusText = cam.cameraFps <= 0 ? "OFFLINE" : useVideo ? "LIVE" : "SNAP";

    return `<div class="cam-frame" data-cam-stage="${esc(cam.name)}">
      ${useVideo
        ? `<video data-cam-video="${esc(cam.name)}" data-cam-stream="${esc(activeStream.stream)}" autoplay playsinline ${muted ? "muted" : ""} src="${esc(activeStream.url)}"></video>`
        : `<img src="${esc(snapUrl)}" alt="${esc(cam.name)}" data-live-cam="${esc(cam.name)}" />`}
      <div class="cam-fallback" style="display:none">
        <span>Camera stream unavailable</span>
        <button type="button" class="btn btn-sm" data-action="cam-retry-live" data-cam="${esc(cam.name)}">Retry Live</button>
      </div>
      <div class="cam-top-overlay">
        <div class="cam-overlay-chips">
          <span class="cam-live-badge ${statusClass}" data-cam-live-badge><span class="cam-live-dot"></span><span>${statusText}</span></span>
          <span class="pill ${cam.cameraFps > 0 ? "pill-green" : "pill-rose"} num" data-cam-fps>${cam.cameraFps} fps</span>
        </div>
        <div class="cam-overlay-chips">
          ${streams.length > 1 ? streams.map((s) => `<button type="button" class="cam-icon-btn ${s.stream === activeStream.stream ? "active" : ""}" data-action="cam-select-stream" data-cam="${esc(cam.name)}" data-stream="${esc(s.stream)}">${esc(s.label)}</button>`).join("") : ""}
          ${useVideo ? `<button type="button" class="cam-icon-btn ${muted ? "" : "active"}" data-action="cam-mute" data-cam="${esc(cam.name)}" aria-label="${muted ? "Unmute" : "Mute"} ${esc(cam.name)}">${muted ? "&#x1F507;" : "&#x1F50A;"}</button>` : ""}
          <a class="cam-icon-btn" href="${esc(cam.snapshotUrl)}?download=1" download="${esc(cam.name)}.jpg" title="Download Snapshot" aria-label="Download snapshot for ${esc(cam.name)}">&#x1F4F7;</a>
          ${isModal ? "" : `<button type="button" class="cam-icon-btn" data-action="open-cam" data-cam="${esc(cam.name)}">${cam.ptz && cam.ptz.supported ? "Theater &amp; PTZ" : "Theater"}</button>`}
        </div>
      </div>
      <div class="cam-overlay">
        <span class="pill">${cam.width || "?"}x${cam.height || "?"}</span>
        <div class="cam-overlay-chips">
          ${cam.spotlight && cam.spotlight.supported && cam.spotlight.state === "ON" ? '<span class="pill pill-amber" data-cam-light-pill>Light ON</span>' : ""}
          ${cam.ptz && cam.ptz.supported ? '<span class="pill pill-sky">PTZ Ready</span>' : ""}
          <span class="pill ${cam.detectEnabled ? "pill-green" : "pill-amber"}" data-cam-detect-pill>Detect: ${cam.detectEnabled ? "ON" : "OFF"}</span>
        </div>
      </div>
    </div>`;
  }

  function renderCameraControlsBarHtml(cam) {
    const spot = cam.spotlight && cam.spotlight.supported ? cam.spotlight : null;
    const spotOn = Boolean(spot && spot.state === "ON");
    return `<div class="cam-controls-row" data-cam-ctrls="${esc(cam.name)}">
      <div class="row">
        ${spot ? `<button type="button" class="btn btn-sm ${spotOn ? "btn-amber" : ""}" data-action="cam-spotlight-toggle" data-cam="${esc(cam.name)}" data-state="${spotOn ? "OFF" : "ON"}">Light: ${spotOn ? "ON" : "OFF"}</button>` : ""}
        <button type="button" class="btn btn-sm ${cam.detectEnabled ? "btn-teal" : ""}" data-action="frigate-setting" data-cam="${esc(cam.name)}" data-setting="detect" data-enabled="${cam.detectEnabled ? "0" : "1"}">Detect: ${cam.detectEnabled ? "ON" : "OFF"}</button>
        <button type="button" class="btn btn-sm ${cam.recordEnabled ? "btn-teal" : ""}" data-action="frigate-setting" data-cam="${esc(cam.name)}" data-setting="recordings" data-enabled="${cam.recordEnabled ? "0" : "1"}">Record: ${cam.recordEnabled ? "ON" : "OFF"}</button>
        <button type="button" class="btn btn-sm ${cam.snapshotsEnabled ? "btn-teal" : ""}" data-action="frigate-setting" data-cam="${esc(cam.name)}" data-setting="snapshots" data-enabled="${cam.snapshotsEnabled ? "0" : "1"}">Snapshots: ${cam.snapshotsEnabled ? "ON" : "OFF"}</button>
      </div>
    </div>`;
  }

  function buildCameraEventsSectionHtml(fr) {
    if (!fr || !fr.reachable) return "";
    const allEvents = fr.events || [];
    const cams = fr.cameras || [];
    const filtered = state.camEventFilter === "all"
      ? allEvents
      : allEvents.filter((e) => e.camera === state.camEventFilter);

    return `<div class="card" id="camEventsCard" style="margin-top:14px">
      <div class="card-title">
        <span>Recent Detections &amp; Clips (${filtered.length})</span>
        <div class="cam-studio-group">
          <button type="button" class="btn btn-sm ${state.camEventFilter === "all" ? "btn-teal" : ""}" data-action="cam-event-filter" data-cam="all">All</button>
          ${cams.map((c) => `<button type="button" class="btn btn-sm ${state.camEventFilter === c.name ? "btn-teal" : ""}" data-action="cam-event-filter" data-cam="${esc(c.name)}">${esc(c.name)}</button>`).join("")}
          <a class="btn btn-sm" href="${esc(fr.activeUrl || "#")}" target="_blank" rel="noopener">Open Frigate UI &nearr;</a>
        </div>
      </div>
      ${filtered.length ? `<div class="rooms-grid">${filtered.map((e) => `<div class="dev-row event-card" data-action="open-event-clip" data-event-id="${esc(e.id)}" role="button" tabindex="0">
        <div class="between"><strong>${esc(e.label)}${e.subLabel ? ` (${esc(e.subLabel)})` : ""}</strong><span class="xs">${fmtAgo(e.startTime * 1000)}</span></div>
        <div class="small">${esc(e.camera)} &bull; score ${e.score ? Math.round(e.score * 100) + "%" : "—"}</div>
        <div class="event-thumb-wrap">
          <img src="${esc(e.thumbnailUrl)}" alt="event" />
          <span class="event-play-pill">${e.hasClip ? "&#x25B6; Clip" : "&#x1F50D; View"}</span>
        </div>
      </div>`).join("")}</div>` : '<div class="small">No recorded Frigate detection events for this filter yet.</div>'}
    </div>`;
  }

  function buildCameraHwCardHtml(fr) {
    if (!fr || !fr.reachable) return "";
    return `<div class="card" id="camHwCard" style="margin-top:14px">
      <div class="card-title">
        <span>Frigate NVR Engine &amp; Hardware</span>
        <span class="pill pill-green">v${esc(fr.version)}</span>
      </div>
      <div class="row" style="margin-bottom:8px">
        ${(fr.detectors || []).map((d) => `<span class="pill pill-sky">Detector ${esc(d.name)} (${esc(d.type)}): ${d.inferenceSpeedMs ?? "?"}ms</span>`).join("")}
        ${(fr.gpuUsages || []).map((g) => `<span class="pill pill-indigo">GPU ${esc(g.name)}: ${esc(g.gpu)}</span>`).join("")}
        ${fr.systemCpuPct !== null ? `<span class="pill">CPU ${fr.systemCpuPct}% &bull; RAM ${fr.systemMemPct}%</span>` : ""}
      </div>
      ${fr.mqttConfig && fr.mqttConfig.host === "mqtt" ? '<div class="diag-item warn"><strong>Frigate MQTT Broker Notice:</strong> Frigate is configured with <code>mqtt.host: "mqtt"</code>, which may point to an inactive Docker container rather than the active Mosquitto broker.</div>' : ""}
    </div>`;
  }

  function renderCamModalLive(camName) {
    const cam = getFrigateCamera(camName);
    const body = document.getElementById("camModalBody");
    const box = document.querySelector("#camModal .modal-box");
    if (!body) return;
    stopCameraVideos(body);
    state.camModalCam = camName;
    state.camModalMode = "live";
    if (box) box.classList.add("cam-modal-box");

    if (!cam) {
      body.innerHTML = `
        <div class="sheet-handle mobile-only"></div>
        <div class="between" style="margin-bottom:10px"><strong>${esc(camName)} — Live View</strong><button type="button" class="btn btn-sm" data-close-modal="camModal">Close</button></div>
        <div class="cam-frame"><img id="camModalImg" src="api/frigate/camera/${encodeURIComponent(camName)}/latest.jpg?t=${Date.now()}" alt="${esc(camName)}" /></div>`;
      return;
    }

    const hasPtz = Boolean(cam.ptz && cam.ptz.supported);
    const renderPtzBadgeHtml = (supported) => (supported ? '<span class="pill pill-sky">PTZ + Presets</span>' : "");
    body.innerHTML = `
      <div class="sheet-handle mobile-only"></div>
      <div class="between" style="margin-bottom:10px">
        <div class="cam-studio-group">
          <strong>${esc(cam.name)} — Theater View</strong>
          ${renderPtzBadgeHtml(hasPtz)}
          <span class="pill ${cam.cameraFps > 0 ? "pill-green" : "pill-rose"} num" data-cam-fps>${Number(cam.cameraFps) || 0} fps</span>
        </div>
        <button type="button" class="btn btn-sm" data-close-modal="camModal">Close</button>
      </div>
      <div class="cam-theater-grid ${hasPtz ? "" : "no-ptz"}">
        <div class="cam-card">
          ${renderCameraStageHtml(cam, { isModal: true })}
          ${renderCameraControlsBarHtml(cam)}
        </div>
        ${hasPtz ? renderPtzDeckHtml(cam, { compact: false }) : ""}
      </div>`;
    bindCameraMediaHandlers(body);
    if (hasPtz) {
      refreshPtzFromCamera(camName).catch(() => {});
    }
  }

  function renderCamModalEvent(eventId) {
    const fr = state.overview && state.overview.frigate;
    const ev = fr && Array.isArray(fr.events) ? fr.events.find((x) => x.id === eventId) : null;
    const body = document.getElementById("camModalBody");
    const box = document.querySelector("#camModal .modal-box");
    if (!body || !ev) return;
    stopCameraVideos(body);
    state.camModalCam = ev.camera;
    state.camModalMode = "event";
    if (box) box.classList.add("cam-modal-box");

    body.innerHTML = `
      <div class="sheet-handle mobile-only"></div>
      <div class="between" style="margin-bottom:10px">
        <div class="cam-studio-group">
          <strong>${esc(ev.camera)} — ${esc(ev.label)}</strong>
          <span class="pill pill-sky">${fmtAgo(ev.startTime * 1000)}</span>
          ${ev.score ? `<span class="pill pill-green">${Math.round(ev.score * 100)}%</span>` : ""}
        </div>
        <div class="cam-studio-group">
          <button type="button" class="btn btn-sm btn-teal" data-action="open-cam" data-cam="${esc(ev.camera)}">Back to Live</button>
          <button type="button" class="btn btn-sm" data-close-modal="camModal">Close</button>
        </div>
      </div>
      <div class="cam-frame">
        ${ev.hasClip && ev.clipUrl
          ? `<video controls autoplay playsinline src="${esc(ev.clipUrl)}" poster="${esc(ev.snapshotUrl || ev.thumbnailUrl)}"></video>`
          : `<img src="${esc(ev.snapshotUrl || ev.thumbnailUrl)}" alt="${esc(ev.label)}" />`}
      </div>`;
  }

  function camerasDeckSignature(fr) {
    const cams = (fr && fr.cameras) || [];
    return `${state.camLayout}:${state.camPlayMode}:${state.camSpotlightCam || ""}:${cams.map((c) => c.name).join(",")}:${fr && fr.reachable ? 1 : 0}`;
  }

  function updateCamerasInPlace() {
    const ov = state.overview;
    const fr = (ov && ov.frigate) || {};
    const deck = document.getElementById("camerasDeck");
    if (!deck) return false;
    if (deck.getAttribute("data-cam-sig") !== camerasDeckSignature(fr)) return false;

    for (const cam of fr.cameras || []) {
      const card = deck.querySelector(`[data-cam-card="${CSS.escape(cam.name)}"]`);
      if (card) {
        const fpsEl = card.querySelector("[data-cam-fps]");
        if (fpsEl) {
          fpsEl.textContent = `${cam.cameraFps} fps`;
          fpsEl.className = `pill ${cam.cameraFps > 0 ? "pill-green" : "pill-rose"} num`;
        }
        const detPill = card.querySelector("[data-cam-detect-pill]");
        if (detPill) {
          detPill.textContent = `Detect: ${cam.detectEnabled ? "ON" : "OFF"}`;
          detPill.className = `pill ${cam.detectEnabled ? "pill-green" : "pill-amber"}`;
        }
        const ctrls = card.querySelector("[data-cam-ctrls]");
        if (ctrls) {
          ctrls.outerHTML = renderCameraControlsBarHtml(cam);
        }
      }
    }
    syncPtzVisuals(deck);
    const hw = document.getElementById("camHwCard");
    if (hw) hw.outerHTML = buildCameraHwCardHtml(fr);
    const ev = document.getElementById("camEventsCard");
    if (ev) ev.outerHTML = buildCameraEventsSectionHtml(fr);
    return true;
  }

  function renderCameras() {
    const ov = state.overview;
    const fr = ov.frigate || {};
    const frCams = fr.cameras || [];
    const haCams = (ov.homeAssistant && ov.homeAssistant.sections && ov.homeAssistant.sections.cameras) || [];

    if (!state.camSpotlightCam || !frCams.some((c) => c.name === state.camSpotlightCam)) {
      const ptzFirst = frCams.find((c) => c.ptz && c.ptz.supported);
      state.camSpotlightCam = (ptzFirst && ptzFirst.name) || (frCams[0] && frCams[0].name) || null;
    }

    const ptzCount = frCams.filter((c) => c.ptz && c.ptz.supported).length;
    const toolbar = `<div class="cam-studio-bar">
      <div class="cam-studio-group">
        <strong>Camera Studio</strong>
        <span class="pill ${fr.reachable ? "pill-green" : "pill-rose"}">${frCams.length} Frigate</span>
        ${ptzCount ? `<span class="pill pill-sky">${ptzCount} PTZ</span>` : ""}
      </div>
      <div class="cam-studio-group">
        <div class="cam-seg" role="group" aria-label="Camera layout mode">
          <button type="button" class="cam-seg-btn ${state.camLayout === "grid" ? "active" : ""}" data-action="cam-layout" data-layout="grid">Grid</button>
          <button type="button" class="cam-seg-btn ${state.camLayout === "spotlight" ? "active" : ""}" data-action="cam-layout" data-layout="spotlight">Spotlight</button>
        </div>
        <div class="cam-seg" role="group" aria-label="Camera stream mode">
          <button type="button" class="cam-seg-btn ${state.camPlayMode === "live" ? "active" : ""}" data-action="cam-play-mode" data-mode="live">Live Video</button>
          <button type="button" class="cam-seg-btn ${state.camPlayMode === "snap" ? "active" : ""}" data-action="cam-play-mode" data-mode="snap">Snapshots</button>
        </div>
        ${fr.reachable ? `<a class="btn btn-sm" href="${esc(fr.activeUrl || "#")}" target="_blank" rel="noopener">Frigate &nearr;</a>` : ""}
      </div>
    </div>`;

    let frHtml = "";
    if (fr.reachable && frCams.length) {
      if (state.camLayout === "spotlight") {
        const spotCam = frCams.find((c) => c.name === state.camSpotlightCam) || frCams[0];
        const hasPtz = Boolean(spotCam.ptz && spotCam.ptz.supported);
        const stripHtml = frCams.length > 1
          ? `<div class="cam-filmstrip">${frCams.map((c) => `<button type="button" class="cam-thumb-card ${c.name === spotCam.name ? "active" : ""}" data-action="cam-spotlight" data-cam="${esc(c.name)}">
              <div class="between" style="margin-bottom:6px">
                <strong>${esc(c.name)}</strong>
                <span class="pill ${c.cameraFps > 0 ? "pill-green" : "pill-rose"} num">${c.cameraFps} fps</span>
              </div>
              <div class="cam-frame">
                <img src="${esc(c.snapshotUrl)}?t=${Math.floor(Date.now() / 4000)}" alt="${esc(c.name)}" data-live-cam="${esc(c.name)}" />
                ${c.ptz && c.ptz.supported ? '<div class="cam-overlay"><span class="pill pill-sky">PTZ</span></div>' : ""}
              </div>
            </button>`).join("")}</div>`
          : "";

        frHtml = `<div class="card" data-cam-card="${esc(spotCam.name)}">
          <div class="between" style="margin-bottom:10px">
            <div class="cam-studio-group">
              <strong>${esc(spotCam.name)}</strong>
              <span class="pill pill-sky">Spotlight</span>
              ${hasPtz ? '<span class="pill pill-green">Pan &amp; Tilt</span>' : ""}
            </div>
            <button type="button" class="btn btn-sm" data-action="open-cam" data-cam="${esc(spotCam.name)}">Theater Mode</button>
          </div>
          <div class="cam-spotlight-stage ${hasPtz ? "" : "no-ptz"}">
            <div class="cam-card">
              ${renderCameraStageHtml(spotCam)}
              ${renderCameraControlsBarHtml(spotCam)}
            </div>
            ${hasPtz ? renderPtzDeckHtml(spotCam, { compact: false }) : ""}
          </div>
          ${stripHtml}
        </div>`;
      } else {
        const cards = frCams.map((cam) => `<div class="card cam-card" data-cam-card="${esc(cam.name)}">
          <div class="between">
            <div class="cam-studio-group">
              <strong>${esc(cam.name)}</strong>
              <span class="pill pill-sky">Frigate</span>
              ${cam.ptz && cam.ptz.supported ? '<span class="pill pill-green">PTZ</span>' : ""}
            </div>
            <button type="button" class="btn btn-sm" data-action="open-cam" data-cam="${esc(cam.name)}">${cam.ptz && cam.ptz.supported ? "Theater &amp; PTZ" : "Expand"}</button>
          </div>
          ${renderCameraStageHtml(cam)}
          ${renderCameraControlsBarHtml(cam)}
          ${renderPtzDeckHtml(cam, { compact: true })}
        </div>`);
        frHtml = `<div class="cam-grid">${cards.join("")}</div>`;
      }
    }

    const frCamNames = frCams.map((c) => String(c.name || "").toLowerCase()).filter(Boolean);
    const haCards = [];
    for (const hc of haCams) {
      if (fr.reachable && frCamNames.some((n) => hc.entityId.toLowerCase().includes(n))) continue;
      const isAvail = String(hc.state || "").toLowerCase() !== "unavailable";
      haCards.push(`<div class="card">
        <div class="between" style="margin-bottom:8px">
          <div><strong>${esc(hc.friendlyName)}</strong> <span class="pill pill-indigo">Home Assistant</span></div>
          <span class="pill ${isAvail ? "pill-green" : "pill-rose"}">${esc(hc.state)}</span>
        </div>
        <div class="cam-frame">
          ${isAvail
            ? `<img src="api/ha/camera/${encodeURIComponent(hc.entityId)}?t=${Math.floor(Date.now() / 5000)}" alt="${esc(hc.friendlyName)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" /><div class="cam-fallback" style="display:none">Camera snapshot unavailable right now</div>`
            : '<div class="cam-fallback">Camera currently unavailable</div>'}
        </div>
      </div>`);
    }

    const offlineNotice = !fr.reachable
      ? `<div class="card" style="margin-bottom:14px;border-color:rgba(245,158,11,0.45)"><div class="between"><div><strong>Frigate NVR is Offline</strong><div class="xs">Local Coral NVR streams at <code>${esc(fr.activeUrl || "127.0.0.1:5000")}</code> are currently unreachable. Home Assistant cameras are shown below.</div></div><span class="pill pill-amber">Offline</span></div></div>`
      : "";

    const haGrid = haCards.length ? `<div class="two-col" style="margin-top:14px">${haCards.join("")}</div>` : "";
    const emptyState = !frHtml && !haCards.length ? '<div class="card">No cameras online.</div>' : "";

    return `<div id="camerasDeck" data-cam-sig="${esc(camerasDeckSignature(fr))}">${toolbar}${offlineNotice}${frHtml}${haGrid}${emptyState}${buildCameraHwCardHtml(fr)}${buildCameraEventsSectionHtml(fr)}</div>`;
  }

  function buildZigbeeRowsHtml(ov) {
    const z = (ov && ov.zigbee) || {};
    const devs = (z.devices || []).filter((d) => {
      if (state.z2mFilter === "routers" && d.type !== "Router") return false;
      if (state.z2mFilter === "end" && d.type !== "EndDevice") return false;
      if (state.z2mFilter === "lowbat" && !(typeof d.state?.battery === "number" && d.state.battery <= 20)) return false;
      if (state.z2mFilter === "weak" && !(typeof d.state?.linkquality === "number" && d.state.linkquality < 40)) return false;
      if (state.z2mSearch) {
        const q = state.z2mSearch.toLowerCase();
        if (!`${d.name} ${d.modelId} ${d.manufacturer} ${d.roomId}`.toLowerCase().includes(q)) return false;
      }
      return true;
    });
    const rows = devs.map((d) => {
      const s = d.state || {};
      const lqi = typeof s.linkquality === "number" ? s.linkquality : null;
      const lqiColor = lqi === null ? "#64748b" : lqi >= 80 ? "#4ade80" : lqi >= 40 ? "#fbbf24" : "#fb7185";
      const metrics = [];
      if (s.state) metrics.push(s.state);
      if (typeof s.brightness === "number") metrics.push(`bri:${Math.round((s.brightness / 254) * 100)}%`);
      if (typeof s.power === "number") metrics.push(`${s.power}W`);
      if (typeof s.temperature === "number") metrics.push(fmtTemp(s.temperature));
      if (typeof s.humidity === "number") metrics.push(`${s.humidity}%`);
      if (s.lock_state) metrics.push(s.lock_state);
      return `<tr>
        <td data-label="Device"><strong>${esc(d.name)}</strong>${d.criticalWarning ? ' <span class="pill pill-rose">CRIT</span>' : ""}<div class="xs">${esc(d.manufacturer)} ${esc(d.modelId)}</div></td>
        <td data-label="Room">${esc(d.roomId)}</td>
        <td data-label="Role"><span class="pill">${esc(d.type)}</span></td>
        <td data-label="State" class="num small">${esc(metrics.join(" • ") || "—")}</td>
        <td data-label="LQI" class="num" style="color:${lqiColor}">${lqi !== null ? lqi : "—"}</td>
        <td data-label="Battery" class="num">${typeof s.battery === "number" ? s.battery + "%" : "AC"}</td>
        <td data-label="Control">${d.category === "light" || d.category === "switch" ? `<button class="btn btn-sm" data-action="toggle-dev" data-source="z2m" data-target="${esc(d.name)}" data-state="${esc(s.state || "OFF")}">${s.state === "ON" ? "OFF" : "ON"}</button>` : "—"}</td>
      </tr>`;
    }).join("");
    return `<div class="table-wrap"><table><thead><tr><th>Device</th><th>Room</th><th>Role</th><th>Telemetry / State</th><th>LQI</th><th>Bat</th><th>Ctrl</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function renderZigbee() {
    const ov = state.overview;
    const z = ov.zigbee || {};
    const bi = z.bridgeInfo || {};
    const groups = z.groups || [];

    const headerCard = `<div class="card" style="margin-bottom:14px">
      <div class="between">
        <div>
          <strong style="font-size:1.05rem">Zigbee2MQTT Coordinator &amp; Mesh</strong>
          <div class="small">Version ${esc(bi.version || "?")} • Channel ${esc(bi.channel || 11)} • PAN ${esc(bi.panId || "?")} • State: <strong>${esc(z.bridgeState)}</strong></div>
        </div>
        <div class="row">
          <button class="btn btn-sm btn-primary" data-jump="bim">View 3D Mesh &rarr;</button>
          <button class="btn btn-sm ${bi.permitJoin ? "btn-amber" : "btn-teal"}" data-action="permit-join" data-enabled="${bi.permitJoin ? "0" : "1"}">${bi.permitJoin ? "Disable Permit Join" : "Permit Join (60s)"}</button>
          <a class="btn btn-sm" href="/apps/zigbee2mqtt/" target="_blank" rel="noopener">Open Z2M UI &nearr;</a>
        </div>
      </div>
    </div>`;

    const groupsHtml = `<details class="card bim-advanced-details" style="margin-bottom:14px">
      <summary><span>Zigbee Groups (${groups.length})</span><span class="pill">Multicast</span></summary>
      <div class="bim-advanced-body">
        <div class="rooms-grid">${groups.map((g) => {
          const on = g.state && g.state.state === "ON";
          return `<div class="dev-row ${on ? "on" : ""}">
            <div class="between">
              <div><strong>${esc(g.friendlyName)}</strong><div class="xs">${g.memberCount} members • ID ${g.id}</div></div>
              <div class="row">
                <button class="btn btn-sm btn-teal" data-action="z2m-on" data-target="${esc(g.friendlyName)}">ON</button>
                <button class="btn btn-sm" data-action="z2m-off" data-target="${esc(g.friendlyName)}">OFF</button>
              </div>
            </div>
          </div>`;
        }).join("")}</div>
      </div>
    </details>`;

    const filterRow = `<div class="card" style="margin-bottom:10px">
      <div class="between">
        <div class="row h-scroll-row">
          <button class="btn btn-sm ${state.z2mFilter === "all" ? "btn-primary" : ""}" data-z2m-filter="all">All (${(z.devices || []).length})</button>
          <button class="btn btn-sm ${state.z2mFilter === "routers" ? "btn-primary" : ""}" data-z2m-filter="routers">Routers</button>
          <button class="btn btn-sm ${state.z2mFilter === "end" ? "btn-primary" : ""}" data-z2m-filter="end">End Devices</button>
          <button class="btn btn-sm ${state.z2mFilter === "lowbat" ? "btn-primary" : ""}" data-z2m-filter="lowbat">Low Battery</button>
          <button class="btn btn-sm ${state.z2mFilter === "weak" ? "btn-primary" : ""}" data-z2m-filter="weak">Weak LQI (&lt;40)</button>
        </div>
        <input type="text" id="z2mSearchInput" class="filter-search" placeholder="Search ${(z.devices || []).length} devices..." value="${esc(state.z2mSearch)}" />
      </div>
    </div>`;

    return `${headerCard}${groupsHtml}${filterRow}<div id="z2mListWrap">${buildZigbeeRowsHtml(ov)}</div>`;
  }

  function renderWifi() {
    const ov = state.overview;
    const wf = ov.wifi || {};
    const opt = wf.optimization || {};
    const m = opt.metrics || {};
    const pucks = Array.isArray(wf.pucks) ? wf.pucks : [];
    const upnp = wf.upnp || {};
    const upstream = wf.upstream || opt.upstream || {};
    const cloud = wf.cloud || {};
    const fb = opt.fallbackReadiness || {};
    const attachments = Array.isArray(opt.clusterAttachments) ? opt.clusterAttachments : [];
    const advisories = Array.isArray(opt.advisories) ? opt.advisories : [];
    const portMappings = Array.isArray(upnp.portMappings) ? upnp.portMappings : [];

    const allRooms = [];
    for (const fl of (ov.house && ov.house.floors) || []) {
      for (const r of fl.rooms || []) {
        allRooms.push({ id: r.id, name: r.name, floorName: fl.name });
      }
    }

    const nodeByIp = new Map(
      ((ov.cluster && ov.cluster.nodes) || []).filter((n) => n && n.lanIp).map((n) => [n.lanIp, n])
    );

    const score = opt.healthScore ?? 100;
    const grade = opt.grade || "A";
    const gradeCls = score >= 85 ? "pill-green" : score >= 70 ? "pill-amber" : "pill-rose";

    const toolbar = `<div class="card" style="margin-bottom:14px">
      <div class="between" style="flex-wrap:wrap;gap:10px">
        <div>
          <strong style="font-size:1.08rem">Google Mesh WiFi &amp; Internet Pipeline Optimizer</strong>
          <div class="xs">Root: <span class="mono">${esc(wf.rootIp || "—")}</span> • Upstream: <span class="mono">${esc(m.upstreamGateway || upstream.ip || "—")}</span> • Polled ${fmtAgo(wf.lastPollAt)}</div>
        </div>
        <div class="row" style="flex-wrap:wrap">
          <button class="btn btn-sm btn-teal" id="btnWifiRefresh">&#x21BB; Refresh Mesh</button>
          <button class="btn btn-sm btn-primary" id="btnWifiDiscover">&#x1F50D; Scan LAN for Pucks</button>
          <button class="btn btn-sm" id="btnWifiOpenSettings">&#x2699; Wi-Fi / Cloud Setup</button>
        </div>
      </div>
    </div>`;

    const kpis = `<div class="kpi-grid" style="margin-bottom:14px">
      <div class="kpi-card">
        <div class="kpi-label">Mesh Health</div>
        <div class="kpi-value num">${esc(score)}/100 <span class="pill ${gradeCls}">${esc(grade)}</span></div>
        <div class="kpi-sub">${advisories.length} optimization item(s)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Google WiFi Pucks</div>
        <div class="kpi-value num">${m.pucksOnline ?? 0}/${m.pucksTotal ?? pucks.length}</div>
        <div class="kpi-sub">${pucks[0]?.softwareVersion ? `fw ${esc(pucks[0].softwareVersion)}` : "Probing..."}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Upstream &amp; NAT</div>
        <div class="kpi-value">${m.doubleNat ? '<span class="pill pill-amber">Double NAT</span>' : '<span class="pill pill-green">Direct WAN</span>'}</div>
        <div class="kpi-sub mono">${esc(m.wanIp || "—")}${upstream.latencyMs !== null && upstream.latencyMs !== undefined ? ` • ${upstream.latencyMs}ms` : ""}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Mesh Backhaul</div>
        <div class="kpi-value num">${m.wiredLeafCount ?? 0}/${m.leafCount ?? 0} wired</div>
        <div class="kpi-sub">${m.wirelessBackhaulOnly ? "5 GHz Ch 149 shared" : "Ethernet backhaul active"}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">UPnP Port Maps</div>
        <div class="kpi-value num">${m.portMappingsCount ?? 0}</div>
        <div class="kpi-sub">${m.tailscaleMappingsCount ?? 0} Tailscale NAT-PMP</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Zigbee Coexistence</div>
        <div class="kpi-value">${m.wifiZigbeeCollision ? '<span class="pill pill-amber">Ch Overlap</span>' : '<span class="pill pill-green">Clean</span>'}</div>
        <div class="kpi-sub">Z2M Ch ${esc(m.zigbeeChannel ?? 11)} vs 2.4GHz</div>
      </div>
    </div>`;

    const pipelineCard = `<div class="card" style="margin-bottom:14px">
      <div class="card-title"><span>Internet Pipeline &amp; 100% Fallback Readiness</span><span class="pill ${fb.upstreamReachable ? "pill-green" : "pill-amber"}">${fb.upstreamReachable ? "Pipeline Verified" : "Probing Upstream"}</span></div>
      <div class="small" style="margin-bottom:10px">
        <span class="mono">ISP</span> &rarr;
        <span class="pill ${fb.upstreamReachable ? "pill-green" : "pill-rose"}">${esc(fb.upstreamDetectedOs || "FriendlyWrt")} (${esc(fb.upstreamIp || "192.168.1.1")}${fb.upstreamLatencyMs != null ? `, ${fb.upstreamLatencyMs}ms` : ""})</span> &rarr;
        <span class="pill ${wf.reachable ? "pill-green" : "pill-rose"}">Google WiFi Root (${esc(wf.rootIp || "root")})</span> &rarr;
        <span class="pill pill-sky">${m.leafCount ?? 0} Mesh Leaves</span> &rarr;
        <span class="pill pill-indigo">${m.clusterNodesOnWifi ?? 0} Cluster Wi-Fi Nodes</span>
      </div>
      <div class="two-col" style="margin-bottom:10px">
        <div class="dev-row">
          <div class="between"><strong>Safe Canary Puck</strong><span class="pill pill-teal">${fb.safeCanaryPuck ? esc(fb.safeCanaryPuck.ip) : "None"}</span></div>
          <div class="xs" style="margin-top:4px">${fb.safeCanaryPuck ? `${esc(fb.safeCanaryPuck.name)} • ${esc(fb.safeCanaryPuck.reason)}` : "No idle wireless leaf detected."}</div>
        </div>
        <div class="dev-row">
          <div class="between"><strong>Dual-Homed Bridge Fallback</strong><span class="pill ${fb.dualHomedBridgeNode ? "pill-green" : "pill-amber"}">${fb.dualHomedBridgeNode ? esc(fb.dualHomedBridgeNode.nodeId) : "Offline"}</span></div>
          <div class="xs mono" style="margin-top:4px">${fb.dualHomedBridgeNode ? `LAN ${esc(fb.dualHomedBridgeNode.lanIp)} + Upstream ${esc(fb.dualHomedBridgeNode.upstreamIp)} + TS ${esc(fb.dualHomedBridgeNode.tailscaleIp)}` : "dual-homed bridge unavailable"}</div>
        </div>
      </div>
      <div class="dev-list">
        ${(fb.stages || []).map((st) => `<div class="dev-row">
          <div class="between"><strong>Stage ${st.stage}: ${esc(st.name)}</strong><span class="pill ${st.status === "ready" ? "pill-green" : "pill-amber"}">${esc(String(st.status || "").toUpperCase())}</span></div>
          <div class="xs" style="margin-top:3px">${esc(st.detail)}</div>
        </div>`).join("")}
      </div>
      <div class="xs mono" style="margin-top:8px;opacity:0.85">CLI Safety Harness: ./scripts/wifi-pipeline-ctl.sh baseline | verify | friendlywrt-backup | friendlywrt-rollback-arm 120</div>
    </div>`;

    const playbookCard = `<div class="card" style="margin-bottom:14px">
      <div class="card-title"><span>Home Network &amp; RF Optimization Playbook (${advisories.length})</span></div>
      ${advisories.map((a) => `<div class="diag-item ${esc(a.severity)}">
        <div class="between"><strong>[${esc(a.category)}] ${esc(a.title)}</strong><span class="pill">${esc(a.severity.toUpperCase())}</span></div>
        <div class="xs" style="margin-top:3px;color:#fbbf24">Impact: ${esc(a.impact)}</div>
        <div class="small" style="margin-top:3px">${esc(a.detail)}</div>
        ${(a.steps || []).length ? `<ul style="margin:6px 0 0 18px;padding:0;font-size:0.82rem;color:#cbd5e1">${a.steps.map((st) => `<li style="margin-top:2px">${esc(st)}</li>`).join("")}</ul>` : ""}
      </div>`).join("") || '<div class="small">No Wi-Fi or RF bottlenecks detected!</div>'}
    </div>`;

    const pucksCard = `<div class="card" style="margin-bottom:14px">
      <div class="card-title"><span>Google Mesh WiFi Pucks (${pucks.length})</span></div>
      <div class="arch-grid">
        ${pucks.map((p) => {
          const attached = attachments.filter((a) => a.puckIp === p.ip);
          const isCanary = fb.safeCanaryPuck && fb.safeCanaryPuck.ip === p.ip;
          return `<div class="dev-row">
            <div class="between">
              <div>
                <strong>${esc(p.name || p.ip)}</strong>
                <span class="pill ${p.groupRole === "root" ? "pill-indigo" : "pill-sky"}">${esc(String(p.groupRole || "leaf").toUpperCase())}</span>
                ${isCanary ? '<span class="pill pill-teal" title="Safe Canary Puck">CANARY</span>' : ""}
              </div>
              <span class="pill ${p.online ? "pill-green" : "pill-rose"}">${p.online ? "ONLINE" : "OFFLINE"}</span>
            </div>
            <div class="xs mono" style="margin-top:4px">${esc(p.ip)} • ${esc(p.modelId || "GALE")} • fw ${esc(p.softwareVersion || "?")} • up ${esc(fmtUptimeSec(p.uptimeSec))}</div>
            <div class="row" style="margin-top:6px;flex-wrap:wrap">
              <span class="pill ${p.lan0Link ? "pill-green" : ""}">lan0: ${p.lan0Link ? "UP" : "unplugged"}</span>
              <span class="pill ${p.ethernetLink ? "pill-green" : ""}">wan: ${p.ethernetLink ? "ETH" : "mesh"}</span>
              ${p.ledIntensity !== null && p.ledIntensity !== undefined ? `<span class="pill">LED ${p.ledIntensity}%</span>` : ""}
              ${p.blockingUpdate > 0 ? '<span class="pill pill-amber">blockingUpdate=1</span>' : ""}
              <span class="pill pill-sky">${attached.length} cluster node(s)</span>
            </div>
            <div class="row" style="margin-top:8px;gap:6px">
              <input type="text" class="filter-search" style="flex:1;min-width:110px" data-puck-name="${esc(p.ip)}" value="${esc(p.name || "")}" placeholder="Puck label..." />
              <select class="filter-search" style="flex:1;min-width:110px" data-puck-room="${esc(p.ip)}">
                <option value="">Room...</option>
                ${allRooms.map((r) => `<option value="${esc(r.id)}" ${p.roomId === r.id ? "selected" : ""}>${esc(r.name)}</option>`).join("")}
              </select>
              <button class="btn btn-sm btn-primary" data-action="save-puck-meta" data-ip="${esc(p.ip)}">Save</button>
            </div>
          </div>`;
        }).join("") || '<div class="small">No Google WiFi pucks polled yet. Click Scan LAN for Pucks.</div>'}
      </div>
    </div>`;

    const clusterWifiCard = `<div class="card" style="margin-bottom:14px">
      <div class="card-title"><span>Cluster Fleet Wi-Fi Attachments (${attachments.length} nodes)</span></div>
      <div class="dev-list">
        ${attachments.map((a) => {
          const stCls = a.status === "optimal" ? "pill-green" : a.status === "weak" || a.status === "offline" ? "pill-rose" : a.status === "suboptimal" ? "pill-amber" : "pill";
          return `<div class="dev-row between" style="flex-wrap:wrap;gap:8px">
            <div>
              <strong>${esc(a.nodeId)}</strong> <span class="xs mono">${esc(a.lanIp || "—")}</span>
              <div class="xs">${a.puckName ? `Puck: <strong>${esc(a.puckName)}</strong> (${esc(a.puckIp)})` : (a.bssid ? `BSSID ${esc(a.bssid)}` : "Wired / BSSID hidden")}${a.ssid ? ` • ${esc(a.ssid)}` : ""}</div>
            </div>
            <div class="row">
              ${a.band && a.band !== "wired/unknown" ? `<span class="pill ${a.band === "5GHz" ? "pill-teal" : "pill-amber"}">${esc(a.band)}</span>` : ""}
              ${a.rssi !== null ? `<span class="pill num">${a.rssi} dBm</span>` : ""}
              ${a.linkSpeedMbps !== null ? `<span class="pill num">${a.linkSpeedMbps} Mbps</span>` : ""}
              <span class="pill ${stCls}">${esc(a.status)}</span>
            </div>
          </div>`;
        }).join("")}
      </div>
    </div>`;

    const upnpCard = `<div class="card" style="margin-bottom:14px">
      <div class="card-title"><span>UPnP IGDv2 WAN &amp; Active Port Mappings (${portMappings.length})</span><span class="pill ${upnp.reachable ? "pill-green" : "pill-rose"}">${upnp.reachable ? "IGDv2 Live" : "Offline"}</span></div>
      <div class="xs" style="margin-bottom:8px">
        External IP: <strong class="mono">${esc(upnp.externalIp || "—")}</strong> •
        Link: <strong class="num">${upnp.maxDownBps ? `${Math.round(upnp.maxDownBps / 1e6)} Mbps` : "—"}</strong> •
        Packet Rate: <strong class="num">${upnp.txPps !== null && upnp.txPps !== undefined ? `↑${upnp.txPps} / ↓${upnp.rxPps} pps` : "sampling..."}</strong>
        ${upnp.byteCountersSaturated ? ' • <span class="pill">32-bit byte counter saturated (using pps)</span>' : ""}
      </div>
      <div class="dev-list">
        ${portMappings.map((pm) => {
          const matchedNode = nodeByIp.get(pm.internalClient);
          return `<div class="dev-row between">
            <div>
              <strong class="mono">${esc(pm.protocol)} :${esc(pm.externalPort)} &rarr; ${esc(pm.internalClient)}:${esc(pm.internalPort)}</strong>
              ${matchedNode ? `<span class="pill pill-sky">${esc(matchedNode.nodeId)}</span>` : ""}
              <div class="xs">${esc(pm.description || "UPnP mapping")}</div>
            </div>
            <span class="pill num">TTL ${esc(pm.leaseDurationSec)}s</span>
          </div>`;
        }).join("") || '<div class="small">No active UPnP / NAT-PMP port mappings reported.</div>'}
      </div>
    </div>`;

    const cloudCard = `<div class="card">
      <div class="card-title"><span>Google WiFi Cloud API</span><span class="pill ${cloud.linked ? (cloud.reachable ? "pill-green" : "pill-amber") : ""}">${cloud.linked ? (cloud.reachable ? "Linked" : "Auth Error") : "Optional"}</span></div>
      ${cloud.linked ? `
        ${cloud.lastError ? `<div class="diag-item warn" style="margin-bottom:10px">${esc(cloud.lastError)}</div>` : ""}
        <div class="row" style="margin-bottom:10px;flex-wrap:wrap">
          <button class="btn btn-sm btn-teal" data-action="wifi-cloud-action" data-wifi-action="speed_test">Run ISP Speed Test</button>
          <button class="btn btn-sm btn-primary" data-action="wifi-cloud-action" data-wifi-action="mesh_test">Run Mesh Test</button>
          <button class="btn btn-sm btn-danger" data-action="wifi-cloud-action" data-wifi-action="restart_network">Restart Mesh</button>
        </div>
        <div class="dev-list">
          ${(cloud.stations || []).slice(0, 40).map((st) => `<div class="dev-row between">
            <div><strong>${esc(st.name)}</strong> <span class="xs mono">${esc(st.ip || st.mac || "")}</span><div class="xs">${esc(st.wirelessBand || st.connectionType || "")}${st.paused ? " • PAUSED" : ""}</div></div>
            <div class="row">
              <button class="btn btn-sm" data-action="wifi-cloud-action" data-wifi-action="priority_device" data-station="${esc(st.id)}">Prioritize 2h</button>
              <button class="btn btn-sm ${st.paused ? "btn-teal" : "btn-amber"}" data-action="wifi-cloud-action" data-wifi-action="${st.paused ? "unpause_device" : "pause_device"}" data-station="${esc(st.id)}">${st.paused ? "Unpause" : "Pause"}</button>
            </div>
          </div>`).join("") || '<div class="small">No Cloud stations returned yet.</div>'}
        </div>
      ` : `
        <div class="small">Local puck APIs, UPnP IGDv2 NAT-PMP mappings, FriendlyWrt probes, and 13-node Wi-Fi/RF optimization run <strong>100% locally without a token</strong>.</div>
        <div class="xs" style="margin-top:6px">To also unlock full household client lists, ISP/Mesh speed tests, Priority Device QoS, Pause/Unpause, and LED dimming, paste a Google WiFi OAuth refresh token in Setup (&x2699;).</div>
      `}
    </div>`;

    return `${toolbar}${kpis}${pipelineCard}${playbookCard}${pucksCard}${clusterWifiCard}${upnpCard}${cloudCard}`;
  }

  function renderEnergy() {
    const ov = state.overview;
    const en = ov.energy || {};
    const meters = en.meters || [];
    const maxW = Math.max(10, ...meters.map((m) => m.powerW || 0));
    const ce = en.clusterEnergy;

    const summary = `<div class="kpi-grid kpi-grid-4">
      <div class="kpi-card"><div class="kpi-label">Live Zigbee Power</div><div class="kpi-val num" style="color:#38bdf8">${en.totalPowerWatts} W</div><div class="kpi-sub">Active metered plugs/bulbs</div></div>
      <div class="kpi-card"><div class="kpi-label">Est Daily / Monthly</div><div class="kpi-val num">${en.estDailyKwh} kWh</div><div class="kpi-sub">$${en.estMonthlyCostUsd}/mo @ $${en.ratePerKwh}/kWh</div></div>
      <div class="kpi-card"><div class="kpi-label">Cluster Power</div><div class="kpi-val num" style="color:#10b981">${ce && ce.current ? ce.current.power : ov.summary.clusterPlugWatts ?? "—"} W</div><div class="kpi-sub">${ce && ce.current ? `${ce.current.voltage}V • ${ce.current.energy} kWh` : "Cluster compute load"}</div></div>
      <div class="kpi-card"><div class="kpi-label">Garage Freezer</div><div class="kpi-val num" style="color:${ov.summary.freezerWatts === null ? "#94a3b8" : "#4ade80"}">${ov.summary.freezerWatts ?? "—"} W</div><div class="kpi-sub">Critical appliance watchdog</div></div>
    </div>`;

    const barsHtml = `<div class="card">
      <div class="card-title"><span>Live Power Draw Breakdown</span><span class="xs">${meters.length} metering devices</span></div>
      <div class="dev-list">
        ${meters.map((m) => `<div class="dev-row">
          <div class="between" style="margin-bottom:4px">
            <span><strong>${esc(m.name)}</strong> <span class="xs">(${esc(m.roomId)})</span> ${m.criticalWarning ? '<span class="pill pill-rose">CRITICAL</span>' : ""}</span>
            <span class="num"><strong>${m.powerW} W</strong> ${m.energyKwh !== null ? `<span class="xs">• ${m.energyKwh} kWh</span>` : ""}</span>
          </div>
          <div class="row">
            <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, Math.round((m.powerW / maxW) * 100))}%"></div></div>
            <button class="btn btn-sm" data-action="toggle-dev" data-source="z2m" data-target="${esc(m.name)}" data-state="${esc(m.state)}">${m.state === "ON" ? "OFF" : "ON"}</button>
          </div>
        </div>`).join("")}
      </div>
    </div>`;

    return summary + barsHtml;
  }

  function renderHomeAssistant() {
    const ov = state.overview;
    const ha = ov.homeAssistant || {};
    if (!ha.authenticated) {
      return `<div class="card" style="max-width:720px;margin:0 auto">
        <h2 style="margin:0 0 8px">Connect Home Assistant</h2>
        <p class="small">Home Assistant is <strong>${ha.reachable ? "online and reachable" : "currently unreachable"}</strong> at <code>${esc(ha.activeUrl)}</code>. Linking a Long-Lived Access Token unlocks Home Assistant integrations &amp; entities across your home:</p>
        <ul class="small">
          <li><strong>Climate &amp; Comfort:</strong> Thermostats, room temp/humidity sensors, IR/mini-split climate controls</li>
          <li><strong>Vehicles:</strong> EV &amp; vehicle integrations (battery %, range, locks, charging status)</li>
          <li><strong>3D Printers &amp; Appliances:</strong> Networked 3D printers, water filters, laundry appliances, water heaters &amp; outdoor sensors</li>
          <li><strong>Lights, Media &amp; Automation:</strong> Smart bulbs &amp; switches, Wi-Fi plugs, vacuums, multi-room speakers, HA Automations &amp; Scenes</li>
        </ul>
        <div style="margin-top:14px">
          <label class="small" style="display:block;margin-bottom:4px">Home Assistant Long-Lived Access Token (Profile &rarr; Security &rarr; Long-Lived Access Tokens)</label>
          <input type="password" id="inlineHaToken" placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..." />
          <div class="row" style="margin-top:10px">
            <button class="btn btn-primary" id="btnInlineSaveHa">Test &amp; Save Token Across Cluster</button>
          </div>
        </div>
      </div>`;
    }

    const sec = ha.sections || {};
    const devicesList = Array.isArray(ha.devices) ? ha.devices : [];
    const tabs = [
      ["devices", `Devices (${devicesList.length})`],
      ["climate", `Climate (${(sec.climate || []).length})`],
      ["waterHeaters", `Water Heaters (${(sec.waterHeaters || []).length})`],
      ["vehicles", `Vehicles (${(sec.vehicles || []).length})`],
      ["printer3d", `3D Printer (${(sec.printer3d || []).length})`],
      ["appliances", `Appliances (${(sec.appliances || []).length})`],
      ["mediaPlayers", `Media (${(sec.mediaPlayers || []).length})`],
      ["lights", `Lights (${(sec.lights || []).length})`],
      ["switches", `Switches (${(sec.switches || []).length})`],
      ["fans", `Fans (${(sec.fans || []).length})`],
      ["covers", `Covers (${(sec.covers || []).length})`],
      ["vacuums", `Vacuums (${(sec.vacuums || []).length})`],
      ["automations", `Automations (${(sec.automations || []).length})`],
      ["scenes", `Scenes/Scripts (${(sec.scenes || []).length + (sec.scripts || []).length})`],
      ["todos", `Lists (${(sec.todos || []).length})`],
      ["sensors", `Sensors (${(sec.sensors || []).length})`],
    ];

    const filterHtml = `<div class="card" style="margin-bottom:14px">
      <div class="between">
        <div class="row h-scroll-row">${tabs.map(([k, lbl]) => `<button type="button" class="btn btn-sm ${state.haDomainFilter === k ? "btn-primary" : ""}" data-ha-dom="${esc(k)}">${esc(lbl)}</button>`).join("")}</div>
        <input type="text" id="haSearchInput" class="filter-search" aria-label="Search Home Assistant entities and devices" placeholder="Search HA devices, brands, entities..." value="${esc(state.haSearch)}" />
      </div>
    </div>`;

    return `${filterHtml}<div id="haListWrap" class="dev-list">${buildHaListHtml(ov)}</div>`;
  }

  function buildHaListHtml(ov) {
    const ha = (ov && ov.homeAssistant) || {};
    const sec = ha.sections || {};
    const q = state.haSearch.trim().toLowerCase();

    if (state.haDomainFilter === "devices") {
      let devList = Array.isArray(ha.devices) ? ha.devices : [];
      if (q) {
        devList = devList.filter((d) => `${d.displayName || ""} ${d.name || ""} ${d.manufacturer || ""} ${d.model || ""} ${d.integration || ""} ${d.areaName || ""} ${(d.entityIds || []).join(" ")}`.toLowerCase().includes(q));
      }
      return devList.slice(0, 150).map((d) => {
        const meta = [d.manufacturer, d.model, d.integration ? `ha:${d.integration}` : "", d.areaName || d.roomId].filter(Boolean).join(" • ");
        const eid = d.primaryEntityId || "";
        const dom = eid.includes(".") ? eid.split(".")[0] : "";
        let actionBtn = "";
        if (["light", "switch", "fan", "humidifier", "water_heater"].includes(dom)) {
          const isOn = String(d.state && d.state.state || "").toLowerCase() === "on";
          actionBtn = `<button type="button" class="btn btn-sm ${isOn ? "btn-amber" : "btn-teal"}" data-action="ha-toggle" data-domain="${esc(dom)}" data-entity="${esc(eid)}" data-state="${esc(isOn ? "on" : "off")}">${isOn ? "Turn OFF" : "Turn ON"}</button>`;
        } else if (dom === "media_player") {
          actionBtn = `<button type="button" class="btn btn-sm" data-action="ha-media" data-entity="${esc(eid)}">Play/Pause</button>`;
        }
        return `<div class="dev-row">
          <div class="between">
            <div>
              <strong>${esc(d.displayName || d.name)}</strong>
              <div class="xs mono">${esc(meta || eid)}</div>
            </div>
            <div class="row">
              <span class="pill ${d.online ? "pill-green" : "pill-amber"}">${esc(d.state && d.state.state ? String(d.state.state) : (d.online ? "online" : "offline"))}</span>
              ${actionBtn}
            </div>
          </div>
        </div>`;
      }).join("") || '<div class="card">No matching Home Assistant devices.</div>';
    }

    let list = sec[state.haDomainFilter] || [];
    if (state.haDomainFilter === "scenes") {
      list = [...(sec.scenes || []), ...(sec.scripts || [])];
    }
    if (q) {
      list = list.filter((e) => `${e.friendlyName || ""} ${e.entityId || ""} ${e.deviceName || ""} ${e.manufacturer || ""} ${e.model || ""} ${e.integration || ""} ${e.areaName || ""} ${e.state || ""}`.toLowerCase().includes(q));
    }
    return list.slice(0, 150).map((e) => {
      let actionBtn = "";
      if (["light", "switch", "automation", "fan", "humidifier", "water_heater", "input_boolean"].includes(e.domain)) {
        const isOn = e.state === "on";
        actionBtn = `<button type="button" class="btn btn-sm ${isOn ? "btn-amber" : "btn-teal"}" data-action="ha-toggle" data-domain="${esc(e.domain)}" data-entity="${esc(e.entityId)}" data-state="${esc(e.state)}">${isOn ? "Turn OFF" : "Turn ON"}</button>`;
      } else if (e.domain === "scene" || e.domain === "script") {
        actionBtn = `<button type="button" class="btn btn-sm btn-primary" data-action="ha-activate" data-domain="${esc(e.domain)}" data-entity="${esc(e.entityId)}">Run</button>`;
      } else if (e.domain === "media_player") {
        actionBtn = `<button type="button" class="btn btn-sm" data-action="ha-media" data-entity="${esc(e.entityId)}">Play/Pause</button>`;
      } else if (e.domain === "lock") {
        const isLocked = String(e.state || "").toLowerCase() === "locked";
        actionBtn = `<button type="button" class="btn btn-sm ${isLocked ? "btn-amber" : "btn-teal"}" data-action="ha-lock" data-entity="${esc(e.entityId)}" data-locked="${isLocked ? "1" : "0"}">${isLocked ? "Unlock" : "Lock"}</button>`;
      } else if (e.domain === "cover") {
        const isOpen = String(e.state || "").toLowerCase() === "open";
        actionBtn = `<button type="button" class="btn btn-sm" data-action="ha-cover" data-entity="${esc(e.entityId)}" data-open="${isOpen ? "1" : "0"}">${isOpen ? "Close" : "Open"}</button>`;
      }
      const subParts = [e.entityId, e.manufacturer, e.model, e.integration ? `ha:${e.integration}` : "", e.areaName].filter(Boolean);
      return `<div class="dev-row">
        <div class="between">
          <div>
            <strong>${esc(e.friendlyName)}</strong>
            <div class="xs mono">${esc(subParts.join(" • "))}</div>
          </div>
          <div class="row">
            <span class="pill num">${esc(e.state)} ${esc(e.attributes?.unit_of_measurement || "")}</span>
            ${actionBtn}
          </div>
        </div>
      </div>`;
    }).join("") || '<div class="card">No matching entities.</div>';
  }

  function renderEcosystem() {
    const ov = state.overview;
    const eco = ov.ecosystem || {};
    const diags = ov.diagnostics || [];

    const pillarsHtml = `<div class="card" style="margin-bottom:14px">
      <div class="card-title"><span>Live Ecosystem Infrastructure (${(eco.pillars || []).length} Pillars)</span></div>
      <div class="arch-grid">
        ${(eco.pillars || []).map((p) => `<div class="dev-row">
          <div class="between">
            <strong>${esc(p.name)}</strong>
            <span class="pill ${p.online ? "pill-green" : "pill-rose"}">${p.online ? "ONLINE" : "OFFLINE"}</span>
          </div>
          <div class="xs" style="margin-top:4px">Host: <strong>${esc(p.host)}</strong></div>
          <div class="xs mono">${esc(p.address)}</div>
          <div class="small" style="margin-top:4px">${esc(p.detail)}</div>
          ${p.url ? `<div style="margin-top:6px"><a class="btn btn-sm" href="${esc(p.url)}" target="_blank" rel="noopener">Open UI &nearr;</a></div>` : ""}
        </div>`).join("")}
      </div>
    </div>`;

    const diagHtml = `<div class="card" style="margin-bottom:14px">
      <div class="card-title"><span>Automated House Diagnostics &amp; Advisories (${diags.length})</span></div>
      ${diags.map((d) => `<div class="diag-item ${esc(d.severity)}">
        <div class="between"><strong>[${esc(d.category)}] ${esc(d.title)}</strong><span class="pill">${esc(d.severity.toUpperCase())}</span></div>
        <div class="small" style="margin-top:3px">${esc(d.detail)}</div>
        <div class="xs" style="margin-top:4px;color:#38bdf8">Recommended: ${esc(d.fixHint)}</div>
      </div>`).join("") || '<div class="small">No active issues detected across the house!</div>'}
    </div>`;

    const autoHtml = `<div class="two-col">
      <div class="card">
        <div class="card-title"><span>Key Automations (Node-RED &amp; HA)</span></div>
        <div class="dev-list">
          ${(eco.automations || []).map((a) => `<div class="dev-row">
            <div class="between"><strong>${esc(a.name)}</strong><span class="pill pill-sky">${esc(a.source)}</span></div>
            <div class="xs">Trigger: ${esc(a.trigger)}</div>
            <div class="small" style="margin-top:3px">${esc(a.detail)}</div>
          </div>`).join("")}
        </div>
      </div>
      <div class="card">
        <div class="card-title"><span>House Integrations Inventory</span></div>
        <div class="dev-list">
          ${(eco.integrations || []).map((i) => `<div class="dev-row">
            <div class="between"><strong>${esc(i.name)}</strong><span class="pill">${esc(i.host)}</span></div>
            <div class="small">${esc(i.summary)}</div>
          </div>`).join("")}
        </div>
      </div>
    </div>`;

    return pillarsHtml + diagHtml + autoHtml;
  }

  function buildFeedListHtml() {
    const q = state.feedSearch.trim().toLowerCase();
    const items = state.feedItems.filter((it) => !q || `${it.source} ${it.device} ${it.summary} ${it.topic}`.toLowerCase().includes(q));
    return items.slice(0, 120).map((it) => `<div class="dev-row">
      <div class="between">
        <div><span class="pill pill-sky">${esc(it.source)}</span> <strong>${esc(it.summary)}</strong></div>
        <span class="xs mono">${fmtAgo(it.ts)}</span>
      </div>
      <div class="xs mono">${esc(it.topic)}</div>
    </div>`).join("") || '<div class="small">Waiting for live MQTT / HA events...</div>';
  }

  function renderFeed() {
    return `<div class="card" style="margin-bottom:12px">
      <div class="between">
        <strong>Live MQTT &amp; Smart Home Event Stream (${state.feedItems.length})</strong>
        <div class="row">
          <input type="text" id="feedSearchInput" class="filter-search" placeholder="Filter events..." value="${esc(state.feedSearch)}" />
          <button class="btn btn-sm ${state.feedPaused ? "btn-amber" : "btn-teal"}" id="btnToggleFeedPause">${state.feedPaused ? "Resume" : "Pause"}</button>
        </div>
      </div>
    </div>
    <div class="card"><div id="feedListWrap" class="dev-list">${buildFeedListHtml()}</div></div>`;
  }

  function renderWall() {
    const ov = state.overview;
    const s = ov.summary || {};
    const now = new Date();
    const timeStr = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const dateStr = now.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
    const zGroups = new Map(((ov.zigbee && ov.zigbee.groups) || []).map((g) => [g.friendlyName, g]));
    const zDevs = new Map(((ov.zigbee && ov.zigbee.devices) || []).map((d) => [d.name, d]));
    const allRooms = [];
    for (const fl of ov.house.floors || []) {
      for (const r of fl.rooms || []) {
        if (r.devices.length > 0 || r.climate.length > 0) allRooms.push(r);
      }
    }
    const clim = (ov.homeAssistant && ov.homeAssistant.sections && ov.homeAssistant.sections.climate) || [];

    return `<div class="wall-shell">
      <div class="wall-topbar">
        <div class="wall-clock">
          <div class="wall-clock-time num">${esc(timeStr)}</div>
          <div class="wall-clock-meta">
            <div class="wall-clock-date">${esc(dateStr)}</div>
            <div class="wall-clock-live"><span class="dot ${state.sseConnected ? "" : "offline"}"></span>${state.sseConnected ? "Live Mesh" : "Polling"}</div>
          </div>
        </div>
        <div class="wall-vitals">
          <button class="wall-vital ${s.lightsOn > 0 ? "lit" : ""}" data-jump="rooms">&#x1F4A1; ${s.lightsOn}/${s.lightsTotal}</button>
          <button class="wall-vital" data-jump="energy">&#x26A1; ${s.totalPowerWatts}W</button>
          <button class="wall-vital" data-jump="rooms">&#x1F321; ${fmtTemp(s.avgIndoorTempC)}</button>
          <button class="wall-vital ${s.locksLocked === s.locksTotal ? "ok" : ""}" data-action="lock-all">&#x1F512; Lock All</button>
        </div>
        <div class="wall-actions">
          <button class="btn btn-sm" id="btnExitWall">Exit Wall</button>
        </div>
      </div>
      <div class="wall-grid">
        <div class="wall-col">
          <div class="wall-card" style="flex:1">
            <div class="wall-card-head"><span class="wall-card-title">Scenes &amp; Locks</span></div>
            <div class="wall-scroll">
              <div class="wall-scenes-grid">
                ${WALL_SCENES.map((sc) => {
                  const g = zGroups.get(sc.target) || zDevs.get(sc.target);
                  const on = g && g.state && g.state.state === "ON";
                  return `<button class="wall-scene-tile ${on ? "on" : ""}" data-action="toggle-dev" data-source="z2m" data-target="${esc(sc.target)}" data-state="${on ? "ON" : "OFF"}"><span>${sc.icon} ${esc(sc.label)}</span><span class="wall-scene-state">${on ? "ON" : "OFF"}</span></button>`;
                }).join("")}
              </div>
              <div style="margin-top:10px">
                ${(ov.house.locks || []).map((l) => `<div class="wall-lock-row ${l.locked === false ? "unlocked" : ""}">
                  <strong class="small">${esc(l.name)}</strong>
                  <button class="btn btn-sm ${l.locked === true ? "btn-teal" : l.locked === false ? "btn-danger" : ""}" data-action="toggle-lock" data-target="${esc(l.name)}" data-locked="${l.locked === true ? "1" : "0"}">${l.locked === true ? "Locked" : l.locked === false ? "Unlocked" : "Standby"}</button>
                </div>`).join("")}
              </div>
            </div>
          </div>
        </div>
        <div class="wall-col">
          <div class="wall-card" style="flex:1">
            <div class="wall-card-head"><span class="wall-card-title">Rooms</span><button class="btn btn-sm" data-jump="bim">3D Map</button></div>
            <div class="wall-scroll">
              <div class="wall-rooms-grid">
                ${allRooms.slice(0, 10).map((r) => `<div class="wall-room-tile ${r.lightsOn > 0 ? "lit" : ""} ${r.occupancy ? "occ" : ""}" data-action="open-room" data-room="${esc(r.id)}">
                  <div class="wall-room-name">${esc(r.name)}</div>
                  <div class="wall-room-meta num">${r.lightsOn}/${r.lightsTotal} 💡${r.tempC !== null ? ` • ${fmtTemp(r.tempC)}` : ""}</div>
                </div>`).join("")}
              </div>
            </div>
          </div>
        </div>
        <div class="wall-col">
          <div class="wall-card" style="flex:1">
            <div class="wall-card-head"><span class="wall-card-title">Climate &amp; Activity</span></div>
            <div class="wall-scroll">
              <div class="wall-climate-grid" style="margin-bottom:10px">
                ${clim.map((c) => `<div class="wall-climate-tile"><div class="xs">${esc(c.friendlyName)}</div><div class="wall-climate-temp num">${esc(c.attributes?.current_temperature ?? "?")}°</div><div class="xs">Target ${esc(c.attributes?.temperature ?? "?")}° (${esc(c.state)})</div></div>`).join("")}
              </div>
              ${state.feedItems.slice(0, 10).map((it) => `<div class="wall-act-row"><span>${esc(it.summary)}</span><span class="xs num">${fmtAgo(it.ts)}</span></div>`).join("")}
            </div>
          </div>
        </div>
      </div>
    </div>`;
  }

  function renderRoomModal() {
    const modal = document.getElementById("roomModal");
    if (!state.selectedRoomId || !state.overview) {
      modal.classList.remove("open");
      return;
    }
    let room = null;
    let floorName = "";
    for (const fl of state.overview.house.floors || []) {
      const found = fl.rooms.find((r) => r.id === state.selectedRoomId);
      if (found) {
        room = found;
        floorName = fl.name;
        break;
      }
    }
    if (!room) {
      modal.classList.remove("open");
      return;
    }

    document.getElementById("roomModalBody").innerHTML = `
      <div class="sheet-handle mobile-only"></div>
      <div class="between" style="margin-bottom:12px">
        <div>
          <strong style="font-size:1.15rem">${esc(room.name)}</strong>
          <span class="pill">${esc(floorName)}</span>
          ${room.tempC !== null ? `<span class="pill pill-sky num">${fmtTemp(room.tempC)}</span>` : ""}
          ${room.humidity !== null ? `<span class="pill num">${room.humidity}% RH</span>` : ""}
        </div>
        <button class="btn btn-sm" data-close-modal="roomModal">Close</button>
      </div>
      ${room.lightsTotal > 0 ? `<div class="row" style="margin-bottom:12px">
        <button class="btn btn-sm btn-teal" data-action="room-lights" data-room="${esc(room.id)}" data-state="ON">All Room Lights ON</button>
        <button class="btn btn-sm" data-action="room-lights" data-room="${esc(room.id)}" data-state="OFF">All Room Lights OFF</button>
      </div>` : ""}
      <div class="dev-list">${room.devices.map(renderDeviceRow).join("") || '<div class="small">No controllable devices mapped in this room.</div>'}</div>
    `;
    modal.classList.add("open");
  }

  function renderSettingsModal() {
    const cfg = state.config || {};
    const ov = state.overview;
    const ha = (ov && ov.homeAssistant) || {};
    document.getElementById("settingsBody").innerHTML = `
      <div class="dev-list">
        <div class="dev-row">
          <div class="between">
            <strong>Home Assistant Status</strong>
            <span class="pill ${ha.authenticated ? "pill-green" : ha.reachable ? "pill-amber" : "pill-rose"}">${ha.authenticated ? "Authenticated" : ha.reachable ? "Token Required" : "Unreachable"}</span>
          </div>
          <div class="xs" style="margin-top:4px">${cfg.hasHaToken ? `Token saved (${esc(cfg.haTokenHint || "linked")})` : "No token saved yet."}</div>
        </div>
        <div>
          <label class="xs">Home Assistant URL</label>
          <input type="text" id="cfgHaUrl" value="${esc(cfg.haUrl || "http://127.0.0.1:8123")}" />
        </div>
        <div>
          <label class="xs">Home Assistant Long-Lived Access Token (leave blank to keep existing)</label>
          <input type="password" id="cfgHaToken" placeholder="${cfg.hasHaToken ? "Token linked — paste new token to replace" : "Paste HA Long-Lived Access Token..."}" />
        </div>
        <div class="two-col">
          <div><label class="xs">Frigate NVR URL</label><input type="text" id="cfgFrigateUrl" value="${esc(cfg.frigateUrl || "http://127.0.0.1:5000")}" /></div>
          <div><label class="xs">MQTT Broker Host</label><input type="text" id="cfgMqttHost" value="${esc(cfg.mqttHost || "127.0.0.1")}" /></div>
        </div>
        <div class="two-col">
          <div><label class="xs">Google WiFi Root IP</label><input type="text" id="cfgWifiRootIp" value="${esc(cfg.wifiRootIp || "")}" /></div>
          <div><label class="xs">Google WiFi Cloud Refresh Token (optional)</label><input type="password" id="cfgGoogleWifiToken" placeholder="${cfg.hasGoogleWifiToken ? `Linked (${esc(cfg.googleWifiTokenHint || "saved")}) — paste to replace` : "Optional OAuth refresh token..."}" /></div>
        </div>
        <div class="two-col">
          <div><label class="xs">Energy Rate ($/kWh)</label><input type="number" step="0.01" id="cfgRate" value="${esc(cfg.energyRateKwh ?? 0.16)}" /></div>
          <div><label class="xs">Temperature Unit</label><select id="cfgTempUnit"><option value="F" ${state.tempUnit === "F" ? "selected" : ""}>Fahrenheit (&deg;F)</option><option value="C" ${state.tempUnit === "C" ? "selected" : ""}>Celsius (&deg;C)</option></select></div>
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:8px">
          <button class="btn" id="btnTestHaCfg">Test HA Token</button>
          <button class="btn btn-primary" id="btnSaveCfg">Save &amp; Sync Cluster</button>
        </div>
      </div>
    `;
  }

  function render(force = false) {
    if (!state.overview || state.isInteracting) return;
    if (!force) {
      const ae = document.activeElement;
      if (ae && ["INPUT", "TEXTAREA", "SELECT"].includes(ae.tagName) && ae.closest("#appRoot")) {
        renderHeader();
        return;
      }
    }
    renderHeader();
    document.body.classList.toggle("wall-mode", state.tab === "wall");
    const root = document.getElementById("appRoot");
    if (state.tab === "overview") root.innerHTML = renderOverview();
    else if (state.tab === "wall") root.innerHTML = renderWall();
    else if (state.tab === "floorplan") root.innerHTML = renderFloorplan();
    else if (state.tab === "bim") {
      if (state.bimViewer && document.getElementById("bimCanvasWrap")?.querySelector("canvas")) {
        updateBimInPlace();
      } else {
        root.innerHTML = renderBim();
        mountOrUpdateBimViewer();
      }
    }
    else if (state.tab === "tour") root.innerHTML = renderTour();
    else if (state.tab === "mapper") {
      root.innerHTML = renderMapper();
      if (state.mapperCameraActive) {
        const sc = getScanner();
        if (sc) sc.attachCamera(document.getElementById("mapperVideo"));
      }
    }
    else if (state.tab === "rooms") root.innerHTML = renderRooms();
    else if (state.tab === "cameras") {
      if (force || !updateCamerasInPlace()) {
        stopCameraVideos(root);
        root.innerHTML = renderCameras();
        bindCameraMediaHandlers(root);
      }
    }
    else if (state.tab === "zigbee") root.innerHTML = renderZigbee();
    else if (state.tab === "wifi") root.innerHTML = renderWifi();
    else if (state.tab === "energy") root.innerHTML = renderEnergy();
    else if (state.tab === "ha") root.innerHTML = renderHomeAssistant();
    else if (state.tab === "ecosystem") root.innerHTML = renderEcosystem();
    else if (state.tab === "feed") root.innerHTML = renderFeed();

    if (state.selectedRoomId) renderRoomModal();
  }

  function runGlobalSearch(q) {
    const box = document.getElementById("globalSearchResults");
    if (!state.overview || !q.trim()) {
      box.innerHTML = '<div class="small">Type to search Zigbee devices, rooms, cameras, or Home Assistant entities...</div>';
      return;
    }
    const low = q.trim().toLowerCase();
    const matches = [];
    for (const fl of state.overview.house.floors || []) {
      for (const r of fl.rooms) {
        if (r.name.toLowerCase().includes(low)) {
          matches.push(`<div class="dev-row between" style="cursor:pointer" data-action="jump-room" data-room="${esc(r.id)}"><strong>Room: ${esc(r.name)}</strong><span class="pill">${esc(fl.name)}</span></div>`);
        }
        for (const d of r.devices) {
          if (`${d.name} ${d.description || ""}`.toLowerCase().includes(low)) {
            matches.push(renderDeviceRow(d));
          }
        }
      }
    }
    const haSec = (state.overview.homeAssistant && state.overview.homeAssistant.sections) || {};
    const seenHaIds = new Set();
    for (const list of Object.values(haSec)) {
      if (!Array.isArray(list)) continue;
      for (const e of list) {
        if (!e || !e.entityId || seenHaIds.has(e.entityId)) continue;
        if (`${e.friendlyName || ""} ${e.entityId} ${e.areaName || ""}`.toLowerCase().includes(low)) {
          seenHaIds.add(e.entityId);
          matches.push(`<div class="dev-row between"><div><strong>${esc(e.friendlyName || e.entityId)}</strong> <span class="pill pill-indigo">HA</span><div class="xs mono">${esc(e.entityId)}</div></div><span class="pill num">${esc(e.state)}</span></div>`);
        }
      }
    }
    for (const puck of (state.overview.wifi && state.overview.wifi.pucks) || []) {
      if (`${puck.name || ""} ${puck.ip} ${puck.groupRole || ""} wifi puck`.toLowerCase().includes(low)) {
        matches.push(`<div class="dev-row between" style="cursor:pointer" data-action="jump-wifi"><div><strong>Wi-Fi Puck: ${esc(puck.name || puck.ip)}</strong> <span class="pill pill-sky">${esc(String(puck.groupRole || "leaf").toUpperCase())}</span><div class="xs mono">${esc(puck.ip)}</div></div><span class="pill ${puck.online ? "pill-green" : "pill-rose"}">${puck.online ? "ONLINE" : "OFFLINE"}</span></div>`);
      }
    }
    box.innerHTML = `<div class="dev-list">${matches.slice(0, 35).join("") || '<div class="small">No matches found.</div>'}</div>`;
  }

  async function refreshCmdCatalog() {
    const res = await apiJson("api/cmd/catalog");
    if (res.ok && res.data && res.data.ok) {
      state.cmdCatalog = res.data;
      if (state.tab === "overview") render();
    }
  }

  async function refreshOverview() {
    const res = await apiJson("api/overview");
    if (res.ok && res.data) {
      state.overview = res.data;
      if (Array.isArray(res.data.activity) && !state.feedItems.length) {
        state.feedItems = res.data.activity;
      }
      render();
    }
  }

  async function refreshFloorplan() {
    const res = await apiJson("api/floorplan");
    if (res.ok && res.data && res.data.floorplan) {
      state.floorplan = res.data.floorplan;
      if (state.tab === "floorplan" || state.tab === "mapper" || state.tab === "overview") render();
    }
  }

  async function refreshRfMap() {
    const res = await apiJson("api/rf-map");
    if (res.ok && res.data && res.data.rfMap) {
      state.rfMap = res.data.rfMap;
      if (res.data.rfMap.lastTracker) state.rfTracker = res.data.rfMap.lastTracker;
      if (state.tab === "floorplan" || state.tab === "mapper") render();
    }
  }

  async function refreshBim() {
    const res = await apiJson("api/bim");
    if (res.ok && res.data && res.data.bim) {
      state.bim = res.data.bim;
      if (state.tab === "bim") {
        if (state.bimViewer && document.getElementById("bimCanvasWrap")?.querySelector("canvas")) {
          updateBimInPlace();
        } else {
          render();
        }
      }
    }
  }

  async function refreshBimMapperNodes() {
    const res = await apiJson("api/bim/mapper-nodes");
    if (res.ok && res.data && Array.isArray(res.data.nodes)) {
      state.bimMapperNodes = res.data.nodes;
      if (state.tab === "bim") {
        const selEl = document.getElementById("selBimPhone");
        if (selEl) {
          const nodes = state.bimMapperNodes;
          if (!state.bimSelectedPhone && nodes.length) {
            const usbNode =
              nodes.find((n) => n.radio && n.radio.connected) ||
              nodes.find((n) => n.radio && Array.isArray(n.radio.usbDevices) && n.radio.usbDevices.length > 0) ||
              nodes.find((n) => n.radio) ||
              nodes[0];
            if (usbNode) state.bimSelectedPhone = usbNode.nodeId;
          }
          selEl.innerHTML = nodes.length
            ? nodes.map((n) => {
                const badge = n.radio ? (n.radio.connected ? `USB ${n.radio.firmware || "OK"} Ch${n.radio.channel}` : "Bridge v1.2+ (no USB)") : "Legacy Bridge";
                return `<option value="${esc(n.nodeId)}" ${n.nodeId === state.bimSelectedPhone ? "selected" : ""}>${esc(n.nodeId)} (${esc(badge)})</option>`;
              }).join("")
            : '<option value="">No cluster phones probed yet</option>';
          const selNode = nodes.find((n) => n.nodeId === state.bimSelectedPhone) || null;
          const selRadio = selNode && selNode.radio;
          const stEl = document.getElementById("bimPhoneStatus");
          if (stEl) {
            stEl.textContent = selRadio
              ? `USB: ${selRadio.connected ? `CONNECTED (${selRadio.firmware} Ch ${selRadio.channel}, ${selRadio.pktPerSec} pkt/s)` : (selRadio.lastError || "waiting for ZBDongle-E OTG")}`
              : "Plug flashed ZBDongle-E via OTG into any cluster phone running ClusterBridge v1.2.0.";
          }
        } else {
          render(true);
        }
      }
    }
  }

  async function refreshTourSessions() {
    const res = await apiJson("api/tour/sessions");
    if (res.ok && res.data) {
      state.tourSessions = res.data.sessions || [];
      if (!state.activeTourId && state.tourSessions.length) {
        state.activeTourId = state.tourSessions[0].id;
      }
      if (state.activeTourId) {
        await loadTourDetail(state.activeTourId);
      } else if (state.tab === "tour") {
        render();
      }
    }
  }

  async function loadTourDetail(id) {
    const res = await apiJson(`api/tour/sessions/${encodeURIComponent(id)}`);
    if (res.ok && res.data && res.data.session) {
      state.activeTourId = id;
      state.activeTourDetail = res.data.session;
      if (state.tab === "tour") render();
    }
  }

  function attachRunStream(runId, mode) {
    if (state.tourStreamEs) {
      try { state.tourStreamEs.close(); } catch {}
      state.tourStreamEs = null;
    }
    const es = new EventSource(`api/tour/run-stream/${encodeURIComponent(runId)}`);
    state.tourStreamEs = es;
    if (mode === "waymark") {
      state.fpSyncRunning = true;
      state.fpSyncLog = `[sync] Streaming AGY Waymark sync run ${runId}...\n`;
    } else {
      state.tourExtracting = true;
      state.tourExtractTools = [];
      state.tourExtractLog = `[extract] Streaming AGY extraction run ${runId}...\n`;
    }
    render(true);

    const onEvent = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.type === "delta" && data.text) {
          if (mode === "waymark") state.fpSyncLog += data.text;
          else state.tourExtractLog += data.text;
        } else if (data.type === "tool" && data.tool) {
          if (mode === "extract") {
            const idx = state.tourExtractTools.findIndex((t) =>
              data.tool.stepIndex != null ? t.stepIndex === data.tool.stepIndex : t.name === data.tool.name
            );
            if (idx >= 0) state.tourExtractTools[idx] = data.tool;
            else state.tourExtractTools.push(data.tool);
          } else {
            state.fpSyncLog += `\n[${data.tool.name}: ${data.tool.state}]`;
          }
        } else if (data.type === "done" || data.type === "error" || data.type === "cancelled") {
          es.close();
          state.tourStreamEs = null;
          if (mode === "waymark") {
            state.fpSyncRunning = false;
            toast(data.type === "done" ? "Waymark sync finished!" : `Waymark sync ${data.type}: ${data.error || ""}`, data.type === "done" ? "ok" : "err");
            refreshFloorplan();
          } else {
            state.tourExtracting = false;
            toast(data.type === "done" ? "AGY extraction finished!" : `Extraction ${data.type}: ${data.error || ""}`, data.type === "done" ? "ok" : "err");
            if (state.activeTourId) {
              apiJson(`api/tour/sessions/${encodeURIComponent(state.activeTourId)}/fetch-extraction`, { method: "POST" }).finally(() =>
                loadTourDetail(state.activeTourId)
              );
            }
          }
        }
        render();
      } catch {}
    };

    for (const t of ["init", "delta", "tool", "notice", "done", "error", "cancelled"]) {
      es.addEventListener(t, onEvent);
    }
    es.onerror = () => {
      es.close();
      state.tourStreamEs = null;
      state.fpSyncRunning = false;
      state.tourExtracting = false;
      render();
    };
  }

  async function extractKeyframesFromVideo(file, intervalSec = 6) {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = url;
    try {
      await new Promise((resolve, reject) => {
        const tm = setTimeout(() => reject(new Error("Video metadata timeout")), 8000);
        video.onloadedmetadata = () => { clearTimeout(tm); resolve(); };
        video.onerror = () => { clearTimeout(tm); reject(new Error("Browser cannot decode video preview")); };
      });
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const vw = video.videoWidth || 1280;
      const vh = video.videoHeight || 720;
      if (!dur) return { durationSec: null, width: vw, height: vh, frames: [] };

      const step = Math.max(intervalSec, Math.ceil(dur / 36));
      const scale = Math.min(1, 960 / Math.max(vw, 1));
      const cw = Math.max(160, Math.round(vw * scale));
      const ch = Math.max(90, Math.round(vh * scale));
      const canvas = document.createElement("canvas");
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext("2d");

      const frames = [];
      for (let t = 0.5; t < dur; t += step) {
        video.currentTime = Math.min(dur - 0.1, t);
        await new Promise((resolve) => {
          const tm = setTimeout(resolve, 3500);
          video.onseeked = () => { clearTimeout(tm); resolve(); };
        });
        ctx.drawImage(video, 0, 0, cw, ch);
        const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.82));
        if (blob) {
          frames.push({ timeSec: Number(t.toFixed(1)), blob, dataUrl: canvas.toDataURL("image/jpeg", 0.6) });
        }
      }
      return { durationSec: dur, width: vw, height: vh, frames };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function uploadSingleChunkWithRetry(url, bodyBlob) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: bodyBlob,
        });
        if (res.ok) return await res.json();
        const errData = await res.json().catch(() => ({}));
        lastErr = new Error(errData.error || `HTTP ${res.status}`);
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
    throw lastErr || new Error("Upload chunk failed");
  }

  async function uploadTourFiles(files) {
    const sessId = state.activeTourId;
    if (!sessId) return toast("Create or select a tour session first", "err");
    const extractFrames = document.getElementById("tourExtractFramesChk")?.checked !== false;
    const intervalSec = parseInt(document.getElementById("tourFrameIntervalSel")?.value || "6", 10) || 6;

    for (const file of Array.from(files)) {
      const isVideo = file.type.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name);
      const kind = isVideo ? "video" : "photo";
      const uploadId = `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      let metaExtra = { durationSec: null, width: null, height: null };

      if (isVideo && extractFrames) {
        state.tourUploadProgress = { filename: file.name, percent: 2, detail: "Extracting browser JPEG keyframes..." };
        render(true);
        try {
          const ex = await extractKeyframesFromVideo(file, intervalSec);
          metaExtra = { durationSec: ex.durationSec, width: ex.width, height: ex.height };
          state.tourLocalFrames = ex.frames.map((f) => ({ timeSec: f.timeSec, dataUrl: f.dataUrl }));
          for (let i = 0; i < ex.frames.length; i += 1) {
            const f = ex.frames[i];
            const fName = `${file.name.replace(/\.[^.]+$/, "")}-f${String(i + 1).padStart(3, "0")}-${Math.round(f.timeSec)}s.jpg`;
            const fUrl = `api/tour/sessions/${encodeURIComponent(sessId)}/upload-chunk?uploadId=${encodeURIComponent(uploadId + "-f" + i)}&filename=${encodeURIComponent(fName)}&kind=frame&chunkIndex=0&totalChunks=1&frameTimeSec=${f.timeSec}&mimeType=image/jpeg`;
            await uploadSingleChunkWithRetry(fUrl, f.blob);
            state.tourUploadProgress = {
              filename: file.name,
              percent: Math.round(((i + 1) / Math.max(1, ex.frames.length)) * 20),
              detail: `Uploaded keyframe ${i + 1}/${ex.frames.length}`,
            };
            render(true);
          }
        } catch (err) {
          toast(`Keyframe preview skipped (${err.message}); uploading full video`, "info");
        }
      }

      const CHUNK_SIZE = 4 * 1024 * 1024;
      const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
      for (let idx = 0; idx < totalChunks; idx += 1) {
        const slice = file.slice(idx * CHUNK_SIZE, Math.min(file.size, (idx + 1) * CHUNK_SIZE));
        const q = new URLSearchParams({
          uploadId,
          filename: file.name,
          kind,
          chunkIndex: String(idx),
          totalChunks: String(totalChunks),
          totalSize: String(file.size),
          mimeType: file.type || "application/octet-stream",
        });
        await uploadSingleChunkWithRetry(`api/tour/sessions/${encodeURIComponent(sessId)}/upload-chunk?${q}`, slice);
        const pct = isVideo && extractFrames
          ? 20 + Math.round(((idx + 1) / totalChunks) * 80)
          : Math.round(((idx + 1) / totalChunks) * 100);
        state.tourUploadProgress = {
          filename: file.name,
          percent: pct,
          detail: `Uploading chunk ${idx + 1}/${totalChunks} (${fmtBytes((idx + 1) * CHUNK_SIZE)} / ${fmtBytes(file.size)})`,
        };
        render(true);
      }

      if (totalChunks > 1) {
        state.tourUploadProgress = { filename: file.name, percent: 99, detail: "Reassembling chunks on AGY workstation..." };
        render(true);
        const compRes = await apiJson(`api/tour/sessions/${encodeURIComponent(sessId)}/upload-complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ uploadId, filename: file.name, mimeType: file.type, kind, totalChunks, ...metaExtra }),
        });
        if (!compRes.ok) throw new Error(compRes.data.error || "Chunk reassembly failed");
      }
      toast(`Uploaded ${file.name}`, "ok");
    }

    state.tourUploadProgress = null;
    await loadTourDetail(sessId);
  }

  function connectSse() {
    const es = new EventSource("api/stream");
    es.addEventListener("open", () => {
      state.sseConnected = true;
      renderHeader();
    });
    es.addEventListener("snapshot", (ev) => {
      try {
        state.overview = JSON.parse(ev.data);
        if (Array.isArray(state.overview.activity) && !state.feedItems.length) {
          state.feedItems = state.overview.activity;
        }
        if (state.tab === "bim") {
          renderHeader();
          return;
        }
        render();
      } catch {}
    });
    es.addEventListener("floorplan", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d && d.floorplan) {
          state.floorplan = d.floorplan;
          if (state.tab === "floorplan" || state.tab === "mapper") render();
        }
      } catch {}
    });
    es.addEventListener("rfmap", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d && d.rfMap) {
          state.rfMap = d.rfMap;
          if (state.tab === "floorplan" || state.tab === "mapper") render();
        }
      } catch {}
    });
    es.addEventListener("tracker", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d && d.tracker) {
          state.rfTracker = d.tracker;
          if (state.tab === "mapper") updateMapperHudDom();
          if (state.tab === "floorplan") render();
        }
      } catch {}
    });
    es.addEventListener("rfusb", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d && d.usbRadio && !state.mapperUsb.connected) {
          state.mapperUsb = { ...state.mapperUsb, ...d.usbRadio };
          if (state.tab === "mapper") updateMapperHudDom();
        }
      } catch {}
    });
    es.addEventListener("bim", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d && d.bim) {
          state.bim = d.bim;
          if (state.tab === "bim") updateBimInPlace();
        }
      } catch {}
    });
    es.addEventListener("bim_radio", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d && Array.isArray(d.resolvedFrames)) state.bimLastFrames = d.resolvedFrames;
      } catch {}
    });
    es.addEventListener("bim_mesh_pulse", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d && state.bim) {
          if (!state.bim.zigbeeMesh) state.bim.zigbeeMesh = {};
          if (d.live) state.bim.zigbeeMesh.live = d.live;
          if (d.event) {
            const mvs = Array.isArray(state.bim.zigbeeMesh.movements) ? state.bim.zigbeeMesh.movements : [];
            if (!mvs.some((m) => m && m.id === d.event.id)) {
              state.bim.zigbeeMesh.movements = [d.event, ...mvs].slice(0, 60);
            }
          }
          if (state.tab === "bim") updateBimInPlace();
        }
      } catch {}
    });
    es.addEventListener("tours", () => {
      if (state.tab === "tour") refreshTourSessions();
    });
    es.addEventListener("activity", (ev) => {
      if (state.feedPaused) return;
      try {
        const entry = JSON.parse(ev.data);
        state.feedItems.unshift(entry);
        if (state.feedItems.length > 150) state.feedItems.length = 150;
        if (state.tab === "feed") {
          const wrap = document.getElementById("feedListWrap");
          if (wrap) wrap.innerHTML = buildFeedListHtml();
          else render();
        }
      } catch {}
    });
    es.addEventListener("error", () => {
      state.sseConnected = false;
      renderHeader();
    });
  }

  // Event Delegation
  document.addEventListener("click", async (e) => {
    if (e.target.closest("#mobTabMore") || e.target.closest("#deskTabMore")) {
      document.getElementById("moreSheet")?.classList.add("open");
      return;
    }
    if (e.target.closest("#btnWallMode")) {
      setTab(state.tab === "wall" ? "overview" : "wall");
      return;
    }
    if (e.target.closest("#btnExitWall")) {
      setTab("overview");
      return;
    }
    const moreTabEl = e.target.closest("[data-more-tab]");
    if (moreTabEl) {
      setTab(moreTabEl.getAttribute("data-more-tab"));
      return;
    }
    if (e.target.closest("#moreLockAll")) {
      closeModal("moreSheet");
      document.getElementById("btnLockAll")?.click();
      return;
    }
    if (e.target.closest("#moreTempToggle")) {
      document.getElementById("btnTempUnit")?.click();
      return;
    }
    if (e.target.closest("#moreSettingsBtn")) {
      closeModal("moreSheet");
      document.getElementById("btnSettings")?.click();
      return;
    }
    const tabEl = e.target.closest("[data-tab]");
    if (tabEl) {
      setTab(tabEl.getAttribute("data-tab"));
      return;
    }
    const jumpEl = e.target.closest("[data-jump]");
    if (jumpEl) {
      setTab(jumpEl.getAttribute("data-jump"));
      return;
    }
    const closeEl = e.target.closest("[data-close-modal]");
    if (closeEl) {
      closeModal(closeEl.getAttribute("data-close-modal"));
      return;
    }
    if (e.target.classList.contains("modal-backdrop")) {
      closeModal(e.target.id);
      return;
    }

    const floorBtn = e.target.closest("[data-floor-filter]");
    if (floorBtn) {
      state.roomFloorFilter = floorBtn.getAttribute("data-floor-filter");
      render(true);
      return;
    }
    const zFilterBtn = e.target.closest("[data-z2m-filter]");
    if (zFilterBtn) {
      state.z2mFilter = zFilterBtn.getAttribute("data-z2m-filter");
      render(true);
      return;
    }
    const haDomBtn = e.target.closest("[data-ha-dom]");
    if (haDomBtn) {
      state.haDomainFilter = haDomBtn.getAttribute("data-ha-dom");
      render(true);
      return;
    }

    // Floorplan controls
    const fpFloorBtn = e.target.closest("[data-fp-floor]");
    if (fpFloorBtn) {
      state.fpFloor = parseInt(fpFloorBtn.getAttribute("data-fp-floor"), 10) || 1;
      state.fpSelectedItemId = null;
      state.fpDropCoords = null;
      render(true);
      return;
    }

    const fpItemEl = e.target.closest("[data-fp-item]");
    if (fpItemEl) {
      const itemId = fpItemEl.getAttribute("data-fp-item");
      state.fpSelectedItemId = itemId;
      const item = (state.floorplan?.items || []).find((x) => x.id === itemId);
      if (!state.fpEditMode && item && item.liveDevice) {
        const ld = item.liveDevice;
        const st = ld.state || {};
        if (ld.category === "light" || ld.category === "switch") {
          const next = st.state === "ON" ? "OFF" : "ON";
          if (ld.source === "ha") {
            await sendHaService(ld.id.split(".")[0], next === "ON" ? "turn_on" : "turn_off", { entity_id: ld.id });
          } else {
            await sendZ2mControl(ld.id, { state: next });
          }
        } else if (ld.category === "lock") {
          const locked = st.lock_state === "locked" || st.state === "LOCK";
          if (locked) {
            openConfirmModal(`Unlock '${ld.name}'?`, () => sendZ2mControl(ld.id, { state: "UNLOCK" }, true));
          } else {
            await sendZ2mControl(ld.id, { state: "LOCK" });
          }
        } else if (ld.category === "camera" && ld.source === "frigate") {
          renderCamModalLive(ld.id);
          document.getElementById("camModal").classList.add("open");
        }
      }
      render(true);
      return;
    }

    const fpRoomEl = e.target.closest("[data-fp-room]");
    if (fpRoomEl && !state.fpEditMode) {
      const hr = fpRoomEl.getAttribute("data-house-room");
      if (hr) {
        state.selectedRoomId = hr;
        renderRoomModal();
        return;
      }
    }

    // Click empty SVG area in Edit Mode -> set drop coordinates
    const svgEl = e.target.closest("#fpSvg");
    if (svgEl && state.fpEditMode && !e.target.closest("[data-fp-item]")) {
      const pt = svgEl.createSVGPoint();
      pt.x = e.clientX;
      pt.y = e.clientY;
      const ctm = svgEl.getScreenCTM();
      const loc = ctm ? pt.matrixTransform(ctm.inverse()) : { x: 400, y: 300 };
      state.fpDropCoords = { x: Math.round(loc.x), y: Math.round(loc.y) };
      render(true);
      return;
    }

    // Tour session selector
    const tourSelBtn = e.target.closest("[data-tour-select]");
    if (tourSelBtn) {
      await loadTourDetail(tourSelBtn.getAttribute("data-tour-select"));
      return;
    }

    // Button IDs
    const bimFloorBtn = e.target.closest("[data-bim-floor]");
    if (bimFloorBtn) {
      const attr = bimFloorBtn.getAttribute("data-bim-floor");
      if (attr === "all") {
        const avail = Array.from(new Set((state.bim?.spaces || []).map((s) => Number(s.level)))).filter(Number.isFinite);
        state.bimVisibleFloors = avail.length ? avail : [1, 2, 0];
      } else {
        const fl = parseInt(attr, 10);
        if (!Number.isFinite(fl)) return;
        if (state.bimVisibleFloors.includes(fl)) {
          state.bimVisibleFloors = state.bimVisibleFloors.filter((x) => x !== fl);
        } else {
          state.bimVisibleFloors = [...state.bimVisibleFloors, fl];
        }
      }
      updateBimInPlace();
      return;
    }
    const bimMeshModeBtn = e.target.closest("[data-bim-mesh-mode]");
    if (bimMeshModeBtn) {
      state.bimMeshLinkMode = bimMeshModeBtn.getAttribute("data-bim-mesh-mode") || "backbone";
      state.bimShowMeshLinks = state.bimMeshLinkMode !== "off";
      updateBimInPlace();
      return;
    }
    const bimDevFilterBtn = e.target.closest("[data-bim-dev-filter]");
    if (bimDevFilterBtn) {
      state.bimDeviceFilter = bimDevFilterBtn.getAttribute("data-bim-dev-filter") || "active";
      updateBimInPlace();
      return;
    }
    if (e.target.id === "btnBimToggleWalk") { state.bimShowWalkPath = !state.bimShowWalkPath; updateBimInPlace(); return; }
    if (e.target.id === "btnBimToggleKf") { state.bimShowKeyframes = !state.bimShowKeyframes; updateBimInPlace(); return; }
    if (e.target.id === "btnBimToggleMaps") { state.bimShowFloorMaps = !state.bimShowFloorMaps; updateBimInPlace(); return; }
    if (e.target.id === "btnBimToggleWaymark") { state.bimShowWaymark = !state.bimShowWaymark; updateBimInPlace(); return; }
    if (e.target.id === "btnBimToggleDevices") { state.bimShowDevices = !state.bimShowDevices; updateBimInPlace(); return; }
    if (e.target.id === "btnBimToggleTrails") { state.bimShowMovementTrails = !state.bimShowMovementTrails; updateBimInPlace(); return; }
    if (e.target.id === "btnBimToggleCutaway") { state.bimCutawayWalls = !state.bimCutawayWalls; updateBimInPlace(); return; }
    if (e.target.id === "btnBimToggleExplode") { state.bimExplodeFloors = !state.bimExplodeFloors; updateBimInPlace(); return; }
    if (e.target.id === "btnBimTopDown" && state.bimViewer) { state.bimViewer.setTopDownView(); return; }
    if (e.target.id === "btnBimResetLayout") {
      const res = await apiJson("api/bim/reset-layout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      if (res.ok && res.data.bim) {
        state.bim = res.data.bim;
        state.bimSelectedEntity = null;
        toast("Rebuilt 3D layout from grounded house & Floor 2 rooms!", "ok");
        render(true);
      } else {
        toast(res.data?.error || "Layout reset failed", "err");
      }
      return;
    }
    if (e.target.id === "btnBimPinToRoom") {
      const devName = e.target.getAttribute("data-device");
      const roomId = document.getElementById("selBimDevRoom")?.value;
      if (!devName || !roomId) return toast("Choose a room first", "err");
      const sp = (state.bim?.spaces || []).find((s) => s.roomId === roomId);
      const lvl = sp ? Number(sp.level) : 1;
      const xFt = sp ? Number((sp.xFt + sp.widthFt / 2).toFixed(2)) : 25;
      const yFt = sp ? Number((sp.yFt + sp.heightFt / 2).toFixed(2)) : 25;
      const zFt = Number(document.getElementById("inpPinZ")?.value) || 3;
      const res = await apiJson("api/bim/device/pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: devName, roomId, level: lvl, xFt, yFt, zFt, resolve: true }),
      });
      if (res.ok && res.data.bim) {
        state.bim = res.data.bim;
        const updatedDev = (state.bim.devices || []).find((x) => x.name === devName);
        if (updatedDev) state.bimSelectedEntity = { kind: "device", data: updatedDev };
        if (!state.bimVisibleFloors.includes(lvl)) state.bimVisibleFloors = [...state.bimVisibleFloors, lvl];
        toast(`Pinned ${devName} to ${sp ? sp.label : roomId} & re-solved mesh`, "ok");
        updateBimInPlace();
        if (updatedDev && state.bimViewer?.focusPoint) state.bimViewer.focusPoint(updatedDev.xFt, updatedDev.yFt, updatedDev.level);
      } else {
        toast(res.data?.error || "Room pin failed", "err");
      }
      return;
    }
    if (e.target.id === "btnBimSolveMesh") {
      const res = await apiJson("api/bim/mesh/solve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (res.ok && res.data.bim) {
        state.bim = res.data.bim;
        const m = res.data.mesh || {};
        toast(`Mapped ${m.nodeCount || 0} Zigbee nodes & ${m.linkCount || 0} links into 3D BIM (${(res.data.movements || []).length} movements)`, "ok");
        render(true);
      } else {
        toast(res.data?.error || "3D Zigbee mesh solve failed", "err");
      }
      return;
    }
    if (e.target.id === "btnBimRefreshMesh") {
      const res = await apiJson("api/bim/mesh/refresh", { method: "POST" });
      toast(res.ok ? "Requested live Zigbee2MQTT mesh scan — 3D BIM will auto-update when complete" : (res.data?.error || "Mesh scan request failed"), res.ok ? "ok" : "err");
      return;
    }
    if (e.target.id === "btnBimPinDevice" || e.target.id === "btnBimUnpinDevice") {
      const devName = e.target.getAttribute("data-device");
      const unpin = e.target.id === "btnBimUnpinDevice";
      const payload = unpin
        ? { name: devName, unpin: true, resolve: true }
        : {
            name: devName,
            level: parseInt(document.getElementById("inpPinFloor")?.value || "1", 10),
            xFt: Number(document.getElementById("inpPinX")?.value),
            yFt: Number(document.getElementById("inpPinY")?.value),
            zFt: Number(document.getElementById("inpPinZ")?.value),
            resolve: true,
          };
      const res = await apiJson("api/bim/device/pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.ok && res.data.bim) {
        state.bim = res.data.bim;
        const updatedDev = (state.bim.devices || []).find((x) => x.name === devName);
        if (updatedDev) state.bimSelectedEntity = { kind: "device", data: updatedDev };
        toast(unpin ? `Unpinned ${devName} & re-solved mesh` : `Pinned ${devName} anchor & re-solved mesh`, "ok");
        updateBimInPlace();
      } else {
        toast(res.data?.error || "Pin update failed", "err");
      }
      return;
    }
    if (e.target.id === "btnBimAssignSpaceRoom") {
      const spaceId = e.target.getAttribute("data-space");
      const selEl = document.getElementById("selBimSpaceRoom");
      const roomId = selEl ? selEl.value : "";
      if (!roomId) return toast("Select a house room first", "err");
      const selOpt = selEl.options[selEl.selectedIndex];
      const label = selOpt ? selOpt.textContent.replace(/\s*\(F[-0-9a-zA-Z]+\)\s*$/, "") : roomId;
      const res = await apiJson("api/bim/space", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ spaceId, roomId, label, resolve: true }),
      });
      if (res.ok && res.data.bim) {
        state.bim = res.data.bim;
        const updatedSp = (state.bim.spaces || []).find((x) => x.id === spaceId);
        if (updatedSp) state.bimSelectedEntity = { kind: "space", data: updatedSp };
        toast(`Assigned room '${label}' & updated 3D mesh`, "ok");
        updateBimInPlace();
      } else {
        toast(res.data?.error || "Room assign failed", "err");
      }
      return;
    }
    if (e.target.id === "btnBimAutoAlign") {
      const fl = state.bimAlignFloor || 2;
      const res = await apiJson("api/bim/auto-align", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ floor: fl, refFloor: 1 }),
      });
      if (res.ok && res.data.bim) {
        state.bim = res.data.bim;
        updateBimInPlace();
        const a = res.data.applied || {};
        toast(`Auto-aligned F${fl} (rot ${a.rotationDeg || 0}°, dx=${a.dxFt || 0}ft, dy=${a.dyFt || 0}ft, IoU ${Math.round((a.iou || 0) * 100)}%)`, "ok");
      } else {
        toast("Auto-align failed", "err");
      }
      return;
    }
    if (e.target.id === "btnBimSyncDevices") {
      const res = await apiJson("api/bim/sync-devices", { method: "POST" });
      if (res.ok && res.data.bim) {
        state.bim = res.data.bim;
        updateBimInPlace();
        toast(`Synced ${res.data.placed || 0} smart home devices into 3D BIM rooms`, "ok");
      } else {
        toast("Device sync failed", "err");
      }
      return;
    }
    const bimAlignBtn = e.target.closest("[data-bim-align]");
    if (bimAlignBtn) {
      const act = bimAlignBtn.getAttribute("data-bim-align");
      const fl = state.bimAlignFloor || 2;
      const step = Number(state.bimAlignStepFt) || 1;
      const body = { floor: fl, scope: state.bimAlignScope || "vacuum" };
      if (act === "rot90") body.rotationDeg = 90;
      else if (act === "rot-90") body.rotationDeg = -90;
      else if (act === "rot5") body.rotationDeg = 5;
      else if (act === "rot-5") body.rotationDeg = -5;
      else if (act === "left") body.dxFt = -step;
      else if (act === "right") body.dxFt = step;
      else if (act === "up") body.dyFt = -step;
      else if (act === "down") body.dyFt = step;
      else if (act === "scale-down") body.scaleFactor = 0.98;
      else if (act === "scale-up") body.scaleFactor = 1.02;
      else if (act === "center-f1") body.centerOnFloor = 1;
      const res = await apiJson("api/bim/align-floor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok && res.data.bim) {
        state.bim = res.data.bim;
        updateBimInPlace();
        toast(act === "center-f1" ? `Centered Floor ${fl} over Floor 1` : `Aligned Floor ${fl}`, "ok");
      }
      return;
    }
    if (e.target.id === "btnBimUploadVacImg") {
      const inp = document.getElementById("inpBimVacScreenshot");
      const file = inp && inp.files && inp.files[0];
      if (!file) return toast("Choose a Roborock/iRobot PNG or JPG screenshot first", "err");
      const fl = state.bimAlignFloor || 2;
      const widthFt = Math.max(5, Math.min(200, Number(document.getElementById("inpBimVacWidthFt")?.value || 40)));
      try {
        const imgUrl = URL.createObjectURL(file);
        const img = await new Promise((resolve, reject) => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = reject;
          im.src = imgUrl;
        });
        const maxW = 240;
        const scale = Math.min(1, maxW / img.width);
        const cw = Math.max(40, Math.round(img.width * scale));
        const ch = Math.max(40, Math.round(img.height * scale));
        const cvs = document.createElement("canvas");
        cvs.width = cw; cvs.height = ch;
        const ctx = cvs.getContext("2d");
        ctx.drawImage(img, 0, 0, cw, ch);
        const data = ctx.getImageData(0, 0, cw, ch).data;
        const pngBase64 = cvs.toDataURL("image/png");
        URL.revokeObjectURL(imgUrl);

        // Extract crisp horizontal & vertical wall runs via luminance edge contrast
        const ftPerPx = widthFt / cw;
        const heightFt = Number((ch * ftPerPx).toFixed(2));
        const lum = new Uint8Array(cw * ch);
        for (let i = 0; i < cw * ch; i++) {
          lum[i] = Math.round(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
        }
        const edge = new Uint8Array(cw * ch);
        for (let y = 1; y < ch - 1; y++) {
          for (let x = 1; x < cw - 1; x++) {
            const gx = Math.abs(lum[y * cw + x + 1] - lum[y * cw + x - 1]);
            const gy = Math.abs(lum[(y + 1) * cw + x] - lum[(y - 1) * cw + x]);
            if (gx + gy > 65) edge[y * cw + x] = 1;
          }
        }
        const walls = [];
        for (let y = 2; y < ch - 2; y += 2) {
          let runStart = -1;
          for (let x = 1; x < cw; x++) {
            const isW = edge[y * cw + x] || edge[(y + 1) * cw + x];
            if (isW && runStart < 0) runStart = x;
            else if ((!isW || x === cw - 1) && runStart >= 0) {
              const runLen = x - runStart;
              if (runLen * ftPerPx >= 2.0 && walls.length < 180) {
                walls.push({ x1Ft: Number((runStart * ftPerPx).toFixed(2)), y1Ft: Number((y * ftPerPx).toFixed(2)), x2Ft: Number((x * ftPerPx).toFixed(2)), y2Ft: Number((y * ftPerPx).toFixed(2)) });
              }
              runStart = -1;
            }
          }
        }
        for (let x = 2; x < cw - 2; x += 2) {
          let runStart = -1;
          for (let y = 1; y < ch; y++) {
            const isW = edge[y * cw + x] || edge[y * cw + x + 1];
            if (isW && runStart < 0) runStart = y;
            else if ((!isW || y === ch - 1) && runStart >= 0) {
              const runLen = y - runStart;
              if (runLen * ftPerPx >= 2.0 && walls.length < 280) {
                walls.push({ x1Ft: Number((x * ftPerPx).toFixed(2)), y1Ft: Number((runStart * ftPerPx).toFixed(2)), x2Ft: Number((x * ftPerPx).toFixed(2)), y2Ft: Number((y * ftPerPx).toFixed(2)) });
              }
              runStart = -1;
            }
          }
        }
        const res = await apiJson("api/bim/import-vacuum", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider: fl === 1 ? "roborock_img" : "irobot_img",
            floor: fl,
            label: `${file.name} (Floor ${fl})`,
            rooms: [{ label: `Floor ${fl} Vacuum Bounds`, xFt: 0, yFt: 0, widthFt, heightFt }],
            walls,
            boundsFt: { minXFt: 0, minYFt: 0, maxXFt: widthFt, maxYFt: heightFt },
            mapImageBase64: pngBase64,
            mergeMode: "replace_vacuum",
          }),
        });
        if (res.ok && res.data.bim) {
          state.bim = res.data.bim;
          toast(`Imported Floor ${fl} map image (${walls.length} wall segments)!`, "ok");
          render(true);
        } else {
          toast(res.data?.error || "Image import failed", "err");
        }
      } catch (err) { toast(`Image parse failed: ${err.message}`, "err"); }
      return;
    }
    if (e.target.id === "btnBimResetCam" && state.bimViewer) { state.bimViewer.resetCamera(); return; }
    if (e.target.id === "btnBimRefreshPhones") { await refreshBimMapperNodes(); toast("Refreshed Android cluster phones", "info"); return; }
    if (e.target.id === "btnBimPhoneConnect") {
      if (!state.bimSelectedPhone) return toast("Select a cluster phone first", "err");
      const res = await apiJson("api/bim/phone-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: state.bimSelectedPhone, action: "radio/connect", payload: { requestPermission: true } }),
      });
      toast(res.data?.connected ? "USB Zigbee radio connected!" : (res.data?.lastError || "Check phone USB prompt"), res.data?.connected ? "ok" : "info");
      await refreshBimMapperNodes();
      return;
    }
    if (e.target.id === "btnBimPhoneWalk") {
      if (!state.bimSelectedPhone) return toast("Select a cluster phone first", "err");
      const selNode = (state.bimMapperNodes || []).find((n) => n.nodeId === state.bimSelectedPhone);
      const isWalk = selNode && selNode.mapper && selNode.mapper.active;
      const res = await apiJson("api/bim/phone-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nodeId: state.bimSelectedPhone,
          action: isWalk ? "mapper/stop" : "mapper/start",
          payload: isWalk ? {} : { homeHubUrl: `${window.location.origin}/home-hub`, floor: 1, intervalMs: 1000 },
        }),
      });
      toast(res.ok ? (isWalk ? "Stopped walk telemetry" : "Walking BIM survey active!") : "Phone walk command failed", res.ok ? "ok" : "err");
      await refreshBimMapperNodes();
      return;
    }
    if (e.target.id === "btnBimPhoneSnap") {
      if (!state.bimSelectedPhone) return toast("Select a cluster phone first", "err");
      const res = await apiJson("api/bim/phone-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: state.bimSelectedPhone, action: "camera/capture", payload: { tag: "wall", upload: true } }),
      });
      toast(res.ok && res.data?.ok ? "Captured & uploaded Camera2 keyframe!" : (res.data?.error || "Camera2 capture failed"), res.ok && res.data?.ok ? "ok" : "err");
      await refreshBim();
      return;
    }
    if (e.target.id === "btnBimPokeAll" || e.target.id === "btnBimSweep") {
      const isSweep = e.target.id === "btnBimSweep";
      const res = await apiJson("api/bim/poke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: isSweep ? "sweep" : "both",
          sweep: isSweep,
          nodeId: state.bimSelectedPhone || null,
          channel: 11,
        }),
      });
      toast(res.ok ? (isSweep ? "Triggered 16-ch ED sweep on dongle" : `Poked ${(res.data?.z2mPoked || []).length} Zigbee devices + hardware beacon`) : "Poke failed", res.ok ? "ok" : "err");
      return;
    }
    if (e.target.id === "btnBimRecompute") {
      const res = await apiJson("api/bim/recompute", { method: "POST" });
      if (res.ok && res.data.bim) {
        state.bim = res.data.bim;
        toast(`Recomputed reality BIM (${res.data.bim.stats?.pendingDiffCount || 0} diffs)`, "ok");
        render(true);
      } else {
        toast("BIM recompute failed", "err");
      }
      return;
    }
    if (e.target.id === "btnBimSyncFloorplan") {
      const res = await apiJson("api/bim/sync-waymark", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      if (res.ok && res.data.floorplan) {
        state.floorplan = res.data.floorplan;
        toast("Synced 3D BIM back into Home Hub Floor Plan!", "ok");
      } else {
        toast("Sync failed", "err");
      }
      return;
    }
    if (e.target.id === "btnBimToggleImport") { state.bimWaymarkJsonOpen = !state.bimWaymarkJsonOpen; render(true); return; }
    if (e.target.id === "btnBimImportSeed") {
      const res = await apiJson("api/bim/import-waymark", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mergeMode: "merge" }) });
      if (res.ok && res.data.bim) { state.bim = res.data.bim; toast("Merged Floor Plan items into BIM", "ok"); render(true); }
      return;
    }
    if (e.target.id === "btnBimDoImport") {
      const txt = document.getElementById("txtBimWaymarkJson")?.value.trim();
      const offset = parseInt(document.getElementById("inpBimFloorOffset")?.value || "0", 10) || 0;
      if (!txt) return toast("Paste Waymark Floor Plan JSON first", "err");
      try {
        const parsed = JSON.parse(txt);
        const res = await apiJson("api/bim/import-waymark", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ floorplan: parsed, floorOffset: offset, mergeMode: "merge" }),
        });
        if (res.ok && res.data.bim) {
          state.bim = res.data.bim;
          state.bimWaymarkJsonOpen = false;
          toast("Merged Waymark sheet into 3D BIM!", "ok");
          render(true);
        }
      } catch (err) { toast(`Invalid JSON: ${err.message}`, "err"); }
      return;
    }
    if (e.target.id === "btnBimAnalyzeKeyframes") {
      const res = await apiJson("api/bim/analyze-keyframes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      toast(res.ok ? `Queued AGY vision BIM extraction (${res.data.keyframeCount} keyframes)` : (res.data?.error || "Analyze failed"), res.ok ? "ok" : "err");
      return;
    }

    if (e.target.id === "btnFpToggleEdit") {
      state.fpEditMode = !state.fpEditMode;
      render(true);
      return;
    }
    if (e.target.id === "btnFpToggleHeat") { state.rfShowHeatmap = !state.rfShowHeatmap; render(true); return; }
    if (e.target.id === "btnFpToggleLinks") { state.rfShowMeshLinks = !state.rfShowMeshLinks; render(true); return; }
    if (e.target.id === "btnFpToggleSuggest") { state.rfShowSuggested = !state.rfShowSuggested; render(true); return; }

    // RF Mapper interactions
    const mapperSvgEl = e.target.closest("#mapperSvg");
    if (mapperSvgEl && !e.target.closest("[data-action]")) {
      const pt = mapperSvgEl.createSVGPoint();
      pt.x = e.clientX; pt.y = e.clientY;
      const ctm = mapperSvgEl.getScreenCTM();
      const loc = ctm ? pt.matrixTransform(ctm.inverse()) : { x: 400, y: 300 };
      const sx = Math.round(loc.x), sy = Math.round(loc.y);
      state.mapperAnchor = { floor: state.fpFloor, x: sx, y: sy };
      state.mapperTrail.push({ floor: state.fpFloor, x: sx, y: sy });
      const sc = getScanner();
      if (sc) sc.anchorAt(sx, sy, state.fpFloor);
      const res = await recordWalkSample({
        floor: state.fpFloor,
        x: sx,
        y: sy,
        source: "tap",
        headingDeg: state.mapperSensors.headingDeg,
        pitchDeg: state.mapperSensors.pitchDeg,
        rollDeg: state.mapperSensors.rollDeg,
        stepCount: state.mapperSensors.stepCount,
      });
      toast(res.ok ? `Recorded RF sample @ F${state.fpFloor} (${sx}, ${sy})` : res.data.error || "Sample failed", res.ok ? "ok" : "err");
      render(true);
      return;
    }
    if (e.target.id === "btnMapperUsb") {
      const sc = getScanner();
      if (!sc) return toast("RF Scanner module not loaded", "err");
      try {
        if (state.mapperUsb.connected) {
          await sc.disconnectUsb();
          toast("USB Dongle disconnected", "info");
        } else {
          await sc.connectUsb();
          toast("USB Dongle connected!", "ok");
        }
      } catch (err) { toast(err.message, "err"); }
      render(true);
      return;
    }
    if (e.target.id === "btnMapperUsbScan") {
      const sc = getScanner();
      if (sc) await sc.triggerUsbScan();
      toast("Triggered USB Zigbee beacon scan", "info");
      return;
    }
    if (e.target.id === "btnMapperSensors") {
      const sc = getScanner();
      if (!sc) return;
      try {
        if (state.mapperSensors.active) {
          sc.stopSensors();
          toast("Phone sensors stopped", "info");
        } else {
          await sc.startSensors();
          toast("Compass & step detector active!", "ok");
        }
      } catch (err) { toast(err.message, "err"); }
      render(true);
      return;
    }
    if (e.target.id === "btnMapperCamera") {
      const sc = getScanner();
      if (!sc) return;
      try {
        if (state.mapperCameraActive) {
          sc.stopCamera();
          state.mapperCameraActive = false;
        } else {
          state.mapperCameraActive = true;
          render(true);
          await sc.startCamera(document.getElementById("mapperVideo"));
          toast("Rear camera active", "ok");
        }
      } catch (err) {
        state.mapperCameraActive = false;
        toast(err.message, "err");
      }
      render(true);
      return;
    }
    if (e.target.id === "btnMapperBle") {
      const sc = getScanner();
      if (!sc) return;
      try {
        toast("Scanning BLE beacons for 3s...", "info");
        state.mapperBleBeacons = await sc.scanBleOnce();
        toast(`Found ${state.mapperBleBeacons.length} BLE beacons`, "ok");
      } catch (err) { toast(err.message, "err"); }
      return;
    }
    if (e.target.id === "btnMapperLocalizeNow") {
      const res = await runLocalizeOnce();
      if (res.ok && res.data && res.data.ok) {
        toast(`Located: ${res.data.roomLabel || `Floor ${res.data.floor}`} (${Math.round(res.data.confidence * 100)}%)`, "ok");
      } else {
        toast((res.data && res.data.error) || "Need walk samples first", "err");
      }
      render(true);
      return;
    }
    if (e.target.id === "btnMapperSnap") {
      let photoRef = null;
      if (state.mapperCameraActive) {
        photoRef = await captureAndUploadMapperPhoto().catch((err) => { toast(err.message, "err"); return null; });
      }
      const res = await recordWalkSample({
        floor: state.fpFloor,
        x: state.mapperAnchor.x,
        y: state.mapperAnchor.y,
        source: "anchor",
        headingDeg: state.mapperSensors.headingDeg,
        stepCount: state.mapperSensors.stepCount,
        photoRef,
      });
      toast(res.ok ? `Saved ${photoRef ? "photo + " : ""}RF sample` : "Failed saving sample", res.ok ? "ok" : "err");
      render(true);
      return;
    }
    if (e.target.id === "btnMapperAlignNorth") {
      const cur = state.mapperSensors.headingDeg;
      if (cur === null) return toast("Start phone sensors first to read compass", "err");
      const prevOff = (state.rfMap && state.rfMap.calibration && state.rfMap.calibration.northOffsetDeg) || 0;
      const nextOff = ((prevOff - cur) % 360 + 360) % 360;
      const sc = getScanner();
      if (sc) sc.setCalibration({ northOffsetDeg: nextOff });
      const res = await apiJson("api/rf-map/calibration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ northOffsetDeg: nextOff }),
      });
      if (res.ok && res.data.rfMap) state.rfMap = res.data.rfMap;
      toast(`Aligned floorplan North (offset ${Math.round(nextOff)}°)`, "ok");
      render(true);
      return;
    }
    if (e.target.id === "btnMapperClearFloor") {
      const res = await apiJson(`api/rf-map/samples?floor=${encodeURIComponent(state.fpFloor)}`, { method: "DELETE" });
      if (res.ok && res.data.rfMap) {
        state.rfMap = res.data.rfMap;
        state.mapperTrail = [];
        toast(`Cleared Floor ${state.fpFloor} RF samples`, "info");
      }
      render(true);
      return;
    }
    if (e.target.id === "btnFpAddFloor") {
      const nextF = Math.max(1, ...(state.floorplan?.floors || [1])) + 1;
      state.fpFloor = nextF;
      if (state.floorplan && !state.floorplan.floors.includes(nextF)) state.floorplan.floors.push(nextF);
      state.fpEditMode = true;
      render(true);
      return;
    }
    if (e.target.id === "btnFpZoomIn") { state.fpZoom = Math.min(2.5, Number((state.fpZoom + 0.25).toFixed(2))); render(true); return; }
    if (e.target.id === "btnFpZoomOut") { state.fpZoom = Math.max(0.5, Number((state.fpZoom - 0.25).toFixed(2))); render(true); return; }
    if (e.target.id === "btnFpZoomReset") { state.fpZoom = 1; render(true); return; }
    if (e.target.id === "btnFpDeselect") { state.fpSelectedItemId = null; render(true); return; }
    if (e.target.id === "btnFpMoveSelected" && state.fpSelectedItemId && state.fpDropCoords) {
      const res = await apiJson(`api/floorplan/item/${encodeURIComponent(state.fpSelectedItemId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ x: state.fpDropCoords.x, y: state.fpDropCoords.y }),
      });
      if (res.ok) { state.floorplan = res.data.floorplan; toast("Moved device pin", "ok"); }
      render(true);
      return;
    }
    if (e.target.id === "btnFpDeleteSelected" && state.fpSelectedItemId) {
      const res = await apiJson(`api/floorplan/item/${encodeURIComponent(state.fpSelectedItemId)}`, { method: "DELETE" });
      if (res.ok) { state.floorplan = res.data.floorplan; state.fpSelectedItemId = null; toast("Removed pin", "ok"); }
      render(true);
      return;
    }

    if (e.target.id === "btnCreateTour") {
      const title = document.getElementById("tourTitleInput")?.value.trim() || "";
      const floor = parseInt(document.getElementById("tourFloorSelect")?.value || "1", 10) || 1;
      const res = await apiJson("api/tour/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, floor, recordMqtt: true }),
      });
      if (res.ok && res.data.session) {
        state.activeTourId = res.data.session.id;
        state.activeTourDetail = res.data.session;
        state.tourLocalFrames = [];
        toast("Tour started — live MQTT sync is recording!", "ok");
        await refreshTourSessions();
      } else {
        toast(res.data.error || "Failed creating tour session", "err");
      }
      return;
    }
    if (e.target.id === "btnTourToggleRec" && state.activeTourDetail) {
      const action = state.activeTourDetail.mqttRecording ? "stop" : "start";
      const res = await apiJson(`api/tour/sessions/${encodeURIComponent(state.activeTourDetail.id)}/recording`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (res.ok) { state.activeTourDetail = res.data.session; render(true); }
      return;
    }
    if (e.target.id === "btnTourAddWaypoint" && state.activeTourDetail) {
      const roomLabel = document.getElementById("tourWaypointInput")?.value.trim();
      if (!roomLabel) return;
      const res = await apiJson(`api/tour/sessions/${encodeURIComponent(state.activeTourDetail.id)}/recording`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "waypoint", roomLabel }),
      });
      if (res.ok) { state.activeTourDetail = res.data.session; toast(`Marked waypoint: ${roomLabel}`, "ok"); render(true); }
      return;
    }
    if (e.target.id === "btnTourDelete" && state.activeTourDetail) {
      const res = await apiJson(`api/tour/sessions/${encodeURIComponent(state.activeTourDetail.id)}`, { method: "DELETE" });
      if (res.ok) {
        state.activeTourId = null;
        state.activeTourDetail = null;
        toast("Tour session deleted", "ok");
        await refreshTourSessions();
      }
      return;
    }
    if (e.target.id === "btnTourRunExtract" && state.activeTourDetail) {
      const res = await apiJson(`api/tour/sessions/${encodeURIComponent(state.activeTourDetail.id)}/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (res.ok && res.data.runId) {
        attachRunStream(res.data.runId, "extract");
      } else {
        toast(res.data.error || "Failed starting AGY extraction", "err");
      }
      return;
    }
    if (e.target.id === "btnTourFetchExtract" && state.activeTourDetail) {
      const res = await apiJson(`api/tour/sessions/${encodeURIComponent(state.activeTourDetail.id)}/fetch-extraction`, { method: "POST" });
      if (res.ok && res.data.session) {
        state.activeTourDetail = res.data.session;
        toast("Loaded extraction JSON!", "ok");
        render(true);
      } else {
        toast("Extraction file not written yet — still running or not started", "info");
      }
      return;
    }
    if (e.target.id === "btnTourApply" && state.activeTourDetail) {
      const res = await apiJson(`api/tour/sessions/${encodeURIComponent(state.activeTourDetail.id)}/apply`, { method: "POST" });
      if (res.ok) {
        state.floorplan = res.data.floorplan;
        state.activeTourDetail = res.data.session;
        toast("Applied extracted model to Home Hub Floor Plan!", "ok");
        setTab("floorplan");
      } else {
        toast(res.data.error || "Failed applying extraction", "err");
      }
      return;
    }

    const actEl = e.target.closest("[data-action]");
    if (!actEl) return;
    const action = actEl.getAttribute("data-action");

    if (action === "rf-scan-mesh") {
      const res = await apiJson("api/rf-map/networkmap/refresh", { method: "POST" });
      toast(res.ok ? "Requested 36-router Zigbee LQI mesh scan (~10s)..." : res.data.error || "Mesh scan failed", res.ok ? "ok" : "err");
    } else if (action === "mapper-mode") {
      state.mapperMode = actEl.getAttribute("data-mode") === "locate" ? "locate" : "survey";
      render(true);
    } else if (action === "rf-pin-estimate") {
      const name = actEl.getAttribute("data-name");
      const cat = actEl.getAttribute("data-cat");
      const floor = parseInt(actEl.getAttribute("data-floor") || "1", 10) || 1;
      const x = parseInt(actEl.getAttribute("data-x") || "400", 10) || 400;
      const y = parseInt(actEl.getAttribute("data-y") || "300", 10) || 300;
      const typeMap = { light: "Light", switch: "Outlet", lock: "Lock", camera: "Camera", climate: "Thermostat", sensor: "Sensor", remote: "Remote" };
      const res = await apiJson("api/floorplan/item", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          floor,
          kind: cat === "camera" || cat === "lock" ? "fixture" : "electrical",
          type: typeMap[cat] || "Electrical",
          label: name,
          x,
          y,
          deviceRef: { source: "z2m", id: name },
        }),
      });
      if (res.ok) {
        state.floorplan = res.data.floorplan;
        await refreshRfMap();
        toast(`Pinned '${name}' @ F${floor} (${x}, ${y})`, "ok");
      } else {
        toast(res.data.error || "Failed pinning device", "err");
      }
    } else if (action === "fp-place-device") {
      const source = actEl.getAttribute("data-source");
      const id = actEl.getAttribute("data-id");
      const name = actEl.getAttribute("data-name");
      const cat = actEl.getAttribute("data-cat");
      const coords = state.fpDropCoords || { x: 400, y: 300 };
      const typeMap = { light: "Light", switch: "Outlet", lock: "Lock", camera: "Camera", climate: "Thermostat", sensor: "Sensor" };
      const res = await apiJson("api/floorplan/item", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          floor: state.fpFloor,
          kind: cat === "camera" || cat === "lock" ? "fixture" : "electrical",
          type: typeMap[cat] || "Electrical",
          label: name,
          x: coords.x,
          y: coords.y,
          deviceRef: { source, id },
        }),
      });
      if (res.ok) {
        state.floorplan = res.data.floorplan;
        state.fpSelectedItemId = res.data.item.id;
        toast(`Placed '${name}' on Floor ${state.fpFloor} (${coords.x}, ${coords.y})`, "ok");
        render(true);
      } else {
        toast(res.data.error || "Failed placing device", "err");
      }
    } else if (action === "bim-accept-diff") {
      const diffId = actEl.getAttribute("data-diff");
      const res = await apiJson(`api/bim/diff/${encodeURIComponent(diffId)}/accept`, { method: "POST" });
      if (res.ok && res.data.bim) { state.bim = res.data.bim; toast("Accepted reality diff into BIM!", "ok"); render(true); }
      else toast(res.data?.error || "Failed accepting diff", "err");
    } else if (action === "bim-dismiss-diff") {
      const diffId = actEl.getAttribute("data-diff");
      const res = await apiJson(`api/bim/diff/${encodeURIComponent(diffId)}/dismiss`, { method: "POST" });
      if (res.ok && res.data.bim) { state.bim = res.data.bim; toast("Dismissed diff", "info"); render(true); }
    } else if (action === "bim-select-device") {
      const devName = actEl.getAttribute("data-device");
      const dev = ((state.bim && state.bim.devices) || []).find((d) => d && String(d.name || "").toLowerCase() === String(devName || "").toLowerCase());
      if (dev) {
        const fl = Number.isFinite(Number(dev.level)) ? Number(dev.level) : 1;
        if (!state.bimVisibleFloors.includes(fl)) state.bimVisibleFloors = [...state.bimVisibleFloors, fl];
        if (dev.basis === "unlinked_utility") state.bimDeviceFilter = "all";
        state.bimSelectedEntity = { kind: "device", data: dev };
        updateBimInPlace();
        if (state.bimViewer && typeof state.bimViewer.focusPoint === "function") {
          state.bimViewer.focusPoint(dev.xFt, dev.yFt, fl);
        }
      } else {
        toast(`Device '${devName}' not in 3D BIM yet`, "info");
      }
    } else if (action === "bim-focus-space") {
      const spId = actEl.getAttribute("data-space");
      const sp = ((state.bim && state.bim.spaces) || []).find((s) => s && s.id === spId);
      if (sp) {
        const fl = Number.isFinite(Number(sp.level)) ? Number(sp.level) : 1;
        if (!state.bimVisibleFloors.includes(fl)) state.bimVisibleFloors = [...state.bimVisibleFloors, fl];
        state.bimSelectedEntity = { kind: "space", data: sp };
        updateBimInPlace();
        if (state.bimViewer && typeof state.bimViewer.focusPoint === "function") {
          state.bimViewer.focusPoint(Number(sp.xFt) + Number(sp.widthFt) / 2, Number(sp.yFt) + Number(sp.heightFt) / 2, fl);
        }
      }
    } else if (action === "bim-confirm-utility-room") {
      const devName = actEl.getAttribute("data-device");
      const roomId = actEl.getAttribute("data-room");
      const sp = ((state.bim && state.bim.spaces) || []).find((s) => s && s.roomId === roomId);
      if (devName && sp) {
        const fl = Number.isFinite(Number(sp.level)) ? Number(sp.level) : 1;
        const res = await apiJson("api/bim/device/pin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: devName,
            roomId,
            level: fl,
            xFt: Number((sp.xFt + sp.widthFt / 2).toFixed(2)),
            yFt: Number((sp.yFt + sp.heightFt / 2).toFixed(2)),
            zFt: 2.2,
            resolve: true,
          }),
        });
        if (res.ok && res.data.bim) {
          state.bim = res.data.bim;
          const updatedDev = (state.bim.devices || []).find((d) => d && d.name === devName);
          if (updatedDev) state.bimSelectedEntity = { kind: "device", data: updatedDev };
          if (!state.bimVisibleFloors.includes(fl)) state.bimVisibleFloors = [...state.bimVisibleFloors, fl];
          toast(`Pinned ${devName} to ${sp.label}`, "ok");
          updateBimInPlace();
        }
      }
    } else if (action === "waymark-sync") {
      const dir = actEl.getAttribute("data-dir") || "push";
      const res = await apiJson("api/floorplan/waymark-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ direction: dir }),
      });
      if (res.ok && res.data.runId) {
        attachRunStream(res.data.runId, "waymark");
      } else {
        toast(res.data.error || "Waymark sync failed to start", "err");
      }
    } else if (action === "open-room" || action === "jump-room") {
      if (action === "jump-room") closeModal("searchModal");
      state.selectedRoomId = actEl.getAttribute("data-room");
      renderRoomModal();
    } else if (action === "jump-wifi") {
      closeModal("searchModal");
      setTab("wifi");
    } else if (action === "save-puck-meta") {
      const ip = actEl.getAttribute("data-ip");
      const nameEl = document.querySelector(`[data-puck-name="${CSS.escape(ip)}"]`);
      const roomEl = document.querySelector(`[data-puck-room="${CSS.escape(ip)}"]`);
      const res = await apiJson("api/wifi/puck-meta", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ip,
          name: nameEl ? nameEl.value : "",
          roomId: roomEl ? roomEl.value || null : null,
        }),
      });
      if (res.ok) {
        if (state.overview && res.data.wifi) state.overview.wifi = res.data.wifi;
        toast(`Saved Wi-Fi puck ${ip}`, "ok");
        render(true);
      } else {
        toast(res.data?.error || `Failed saving puck ${ip}`, "err");
      }
    } else if (action === "wifi-cloud-action") {
      const wifiAction = actEl.getAttribute("data-wifi-action");
      const stationId = actEl.getAttribute("data-station") || null;
      const apId = actEl.getAttribute("data-ap") || null;
      const execCloud = async (confirm = false) => {
        const res = await apiJson("api/wifi/cloud/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: wifiAction, stationId, apId, confirm }),
        });
        if (res.status === 409 && res.data && res.data.requiresConfirmation) {
          openConfirmModal(res.data.warning, () => execCloud(true));
          return;
        }
        if (res.ok) {
          toast(`Google WiFi action '${wifiAction}' sent`, "ok");
          refreshOverview();
  refreshCmdCatalog();
        } else {
          toast(res.data?.error || `Cloud action '${wifiAction}' failed`, "err");
        }
      };
      await execCloud(false);
    } else if (action === "toggle-dev") {
      const source = actEl.getAttribute("data-source");
      const target = actEl.getAttribute("data-target");
      const entity = actEl.getAttribute("data-entity");
      const curState = actEl.getAttribute("data-state");
      const next = curState === "ON" ? "OFF" : "ON";
      const row = actEl.closest(".dev-row, .scene-chip");
      if (row) row.classList.add("is-optimistic");
      try {
        if (source === "ha" && entity) {
          const dom = entity.split(".")[0];
          await sendHaService(dom, next === "ON" ? "turn_on" : "turn_off", { entity_id: entity });
        } else {
          await sendZ2mControl(target, { state: next });
        }
      } finally {
        if (row) row.classList.remove("is-optimistic");
      }
    } else if (action === "z2m-on" || action === "z2m-off") {
      const target = actEl.getAttribute("data-target");
      await sendZ2mControl(target, { state: action === "z2m-on" ? "ON" : "OFF" });
    } else if (action === "toggle-lock") {
      const target = actEl.getAttribute("data-target");
      const locked = actEl.getAttribute("data-locked") === "1";
      const next = locked ? "UNLOCK" : "LOCK";
      if (locked) {
        openConfirmModal(`Unlock '${target}'?`, () => sendZ2mControl(target, { state: "UNLOCK" }, true));
      } else {
        await sendZ2mControl(target, { state: next });
      }
    } else if (action === "room-lights") {
      const roomId = actEl.getAttribute("data-room");
      const st = actEl.getAttribute("data-state");
      const res = await apiJson("api/z2m/room-lights", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId, state: st }),
      });
      toast(res.ok ? `Room lights ${st} (${res.data.count})` : "Failed updating room lights", res.ok ? "ok" : "err");
    } else if (action === "lock-all") {
      const res = await apiJson("api/z2m/lock-all", { method: "POST" });
      toast(res.ok ? "Lock command sent to all 3 doors" : "Failed locking doors", res.ok ? "ok" : "err");
    } else if (action === "cmd-dispatch") {
      const actionId = actEl.getAttribute("data-cmd");
      const group = actEl.getAttribute("data-group");
      const cmdState = actEl.getAttribute("data-state");
      const params = {};
      if (group) params.group = group;
      if (cmdState) params.state = cmdState;
      const runCmd = async (confirmCritical = false) => {
        const res = await apiJson("api/cmd/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ actionId, params, options: { confirmCritical } }),
        });
        if (res.status === 409 && res.data && res.data.requiresConfirmation) {
          openConfirmModal(res.data.warning || "Confirm critical command?", () => runCmd(true));
          return;
        }
        toast(res.ok ? (res.data?.summary || `${actionId} completed`) : (res.data?.error || `${actionId} failed`), res.ok ? "ok" : "err");
      };
      await runCmd(false);
    } else if (action === "permit-join") {
      const enabled = actEl.getAttribute("data-enabled") === "1";
      const res = await apiJson("api/z2m/permit-join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled, time: 60 }),
      });
      toast(res.ok ? `Permit join ${enabled ? "enabled (60s)" : "disabled"}` : "Failed permit join", res.ok ? "ok" : "err");
    } else if (action === "open-cam") {
      const cam = actEl.getAttribute("data-cam");
      renderCamModalLive(cam);
      document.getElementById("camModal").classList.add("open");
    } else if (action === "open-event-clip") {
      const eventId = actEl.getAttribute("data-event-id");
      renderCamModalEvent(eventId);
      document.getElementById("camModal").classList.add("open");
    } else if (action === "cam-layout") {
      state.camLayout = actEl.getAttribute("data-layout") || "grid";
      localStorage.setItem("hh_cam_layout", state.camLayout);
      render(true);
    } else if (action === "cam-play-mode") {
      state.camPlayMode = actEl.getAttribute("data-mode") || "live";
      localStorage.setItem("hh_cam_play_mode", state.camPlayMode);
      render(true);
    } else if (action === "cam-spotlight") {
      state.camSpotlightCam = actEl.getAttribute("data-cam");
      render(true);
    } else if (action === "cam-select-stream") {
      const cam = actEl.getAttribute("data-cam");
      const stream = actEl.getAttribute("data-stream");
      if (cam && stream) {
        state.camSelectedStream[cam] = stream;
        if (state.camModalCam === cam && state.camModalMode === "live" && document.getElementById("camModal")?.classList.contains("open")) {
          renderCamModalLive(cam);
        } else {
          render(true);
        }
      }
    } else if (action === "cam-mute") {
      const cam = actEl.getAttribute("data-cam");
      const nextMuted = !(state.camMuted[cam] !== false);
      state.camMuted[cam] = nextMuted;
      document.querySelectorAll(`video[data-cam-video="${CSS.escape(cam)}"]`).forEach((v) => {
        v.muted = nextMuted;
        if (!nextMuted && v.paused) v.play().catch(() => {});
      });
      document.querySelectorAll(`button[data-action="cam-mute"][data-cam="${CSS.escape(cam)}"]`).forEach((b) => {
        b.classList.toggle("active", !nextMuted);
        b.innerHTML = nextMuted ? "&#x1F507;" : "&#x1F50A;";
        b.setAttribute("aria-label", `${nextMuted ? "Unmute" : "Mute"} ${cam}`);
      });
    } else if (action === "cam-retry-live") {
      const cam = actEl.getAttribute("data-cam");
      if (state.camModalCam === cam && state.camModalMode === "live" && document.getElementById("camModal")?.classList.contains("open")) {
        renderCamModalLive(cam);
      } else {
        render(true);
      }
    } else if (action === "cam-event-filter") {
      state.camEventFilter = actEl.getAttribute("data-cam") || "all";
      const evEl = document.getElementById("camEventsCard");
      if (evEl && state.overview && state.overview.frigate) {
        evEl.outerHTML = buildCameraEventsSectionHtml(state.overview.frigate);
      } else {
        render(true);
      }
    } else if (action === "ptz-step") {
      state.camPtzStep = actEl.getAttribute("data-step") || "med";
      localStorage.setItem("hh_ptz_step", state.camPtzStep);
      document.querySelectorAll('[data-action="ptz-step"]').forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-step") === state.camPtzStep);
      });
    } else if (action === "ptz-cmd") {
      const cam = actEl.getAttribute("data-cam");
      const ptzAction = actEl.getAttribute("data-ptz-action");
      await sendPtzCommand(cam, { action: ptzAction });
    } else if (action === "ptz-preset-go") {
      const cam = actEl.getAttribute("data-cam");
      const presetId = parseInt(actEl.getAttribute("data-preset-id"), 10);
      await sendPtzCommand(cam, { action: "preset_go", presetId });
    } else if (action === "ptz-preset-del") {
      const cam = actEl.getAttribute("data-cam");
      const presetId = parseInt(actEl.getAttribute("data-preset-id"), 10);
      await sendPtzCommand(cam, { action: "preset_delete", presetId }, { refreshPresets: true });
    } else if (action === "cam-spotlight-toggle") {
      const cam = actEl.getAttribute("data-cam");
      const nextState = actEl.getAttribute("data-state") || "TOGGLE";
      const prevText = actEl.textContent;
      actEl.disabled = true;
      actEl.textContent = "Light: ...";
      try {
        const res = await apiJson(`api/frigate/camera/${encodeURIComponent(cam)}/spotlight`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ state: nextState }),
        });
        if (res.ok && res.data && res.data.state) {
          const isOn = res.data.state === "ON";
          const cObj = getFrigateCamera(cam);
          if (cObj && cObj.spotlight) cObj.spotlight.state = res.data.state;
          actEl.setAttribute("data-state", isOn ? "OFF" : "ON");
          actEl.textContent = `Light: ${res.data.state}`;
          actEl.classList.toggle("btn-amber", isOn);
          document.querySelectorAll(`[data-cam-ctrls="${CSS.escape(cam)}"]`).forEach((ctrlRow) => {
            const card = ctrlRow.closest(".cam-card, .cam-spotlight-stage, .modal-body, .card");
            if (!card) return;
            const chips = card.querySelector(".cam-overlay-chips");
            if (!chips) return;
            const existing = chips.querySelector("[data-cam-light-pill]");
            if (isOn && !existing) {
              const pill = document.createElement("span");
              pill.className = "pill pill-amber";
              pill.setAttribute("data-cam-light-pill", "");
              pill.textContent = "Light ON";
              chips.prepend(pill);
            } else if (!isOn && existing) {
              existing.remove();
            }
          });
          toast(`${cam} light -> ${res.data.state}`, "ok");
        } else {
          actEl.textContent = prevText;
          toast((res.data && res.data.error) || "Failed to toggle camera light", "err");
        }
      } catch (err) {
        actEl.textContent = prevText;
        toast((err && err.message) || "Failed to toggle camera light", "err");
      } finally {
        actEl.disabled = false;
      }
    } else if (action === "frigate-setting") {
      const cam = actEl.getAttribute("data-cam");
      const setting = actEl.getAttribute("data-setting");
      const enabled = actEl.getAttribute("data-enabled") === "1";
      const res = await apiJson(`api/frigate/camera/${encodeURIComponent(cam)}/setting`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setting, enabled }),
      });
      toast(res.ok ? `${cam} ${setting} -> ${enabled ? "ON" : "OFF"}${res.data.note ? " (" + res.data.note + ")" : ""}` : res.data.error || "Failed", res.ok ? "ok" : "err");
    } else if (action === "ha-toggle") {
      await sendHaService(actEl.getAttribute("data-domain"), actEl.getAttribute("data-state") === "on" ? "turn_off" : "turn_on", {
        entity_id: actEl.getAttribute("data-entity"),
      });
    } else if (action === "ha-activate") {
      await sendHaService(actEl.getAttribute("data-domain"), "turn_on", {
        entity_id: actEl.getAttribute("data-entity"),
      });
    } else if (action === "ha-media") {
      await sendHaService("media_player", "media_play_pause", {
        entity_id: actEl.getAttribute("data-entity"),
      });
    } else if (action === "ha-lock") {
      const isLocked = actEl.getAttribute("data-locked") === "1";
      await sendHaService("lock", isLocked ? "unlock" : "lock", {
        entity_id: actEl.getAttribute("data-entity"),
      });
    } else if (action === "ha-cover") {
      const isOpen = actEl.getAttribute("data-open") === "1";
      await sendHaService("cover", isOpen ? "close_cover" : "open_cover", {
        entity_id: actEl.getAttribute("data-entity"),
      });
    } else if (action === "media-cmd") {
      const sessionId = actEl.getAttribute("data-session");
      const cmd = actEl.getAttribute("data-cmd");
      const sec = actEl.getAttribute("data-sec");
      const params = sec !== null ? { seconds: parseInt(sec, 10) } : {};
      await sendMediaCmd({ sessionId, action: cmd, params });
    } else if (action === "cast-mute") {
      const targetId = actEl.getAttribute("data-target");
      const curMuted = actEl.getAttribute("data-muted") === "1";
      await sendMediaCmd({ targetId, action: "mute", params: { muted: !curMuted } });
    } else if (action === "cast-stop") {
      const targetId = actEl.getAttribute("data-target");
      await sendMediaCmd({ targetId, action: "stop", params: {} });
    } else if (action === "gamepad-route") {
      const targetId = actEl.getAttribute("data-target");
      if (targetId) await sendGamepadRoute(targetId);
    } else if (action === "gamepad-mode") {
      const mode = actEl.getAttribute("data-mode");
      if (mode) await sendGamepadMode(mode);
    } else if (action === "media-resume") {
      const provider = actEl.getAttribute("data-provider");
      const mediaId = actEl.getAttribute("data-media");
      const targetId = actEl.getAttribute("data-target");
      await sendMediaCmd({
        provider,
        targetId,
        action: "play",
        params: {
          media: {
            mediaId,
            provider,
            sourceKind: "file",
            timelineOwner: "target",
            metadata: { fileRel: mediaId.startsWith("file:") ? mediaId.slice(5) : mediaId },
          },
          resume: "auto",
        },
      });
    }
  });

  document.addEventListener("pointerdown", (e) => {
    if (e.target.matches('input[type="range"]')) state.isInteracting = true;
  });
  document.addEventListener("pointerup", () => {
    if (state.isInteracting) state.isInteracting = false;
  });

  document.addEventListener("change", async (e) => {
    if (e.target.id === "tourFileInput" && e.target.files && e.target.files.length) {
      try {
        await uploadTourFiles(e.target.files);
      } catch (err) {
        state.tourUploadProgress = null;
        toast(`Upload failed: ${err.message}`, "err");
        render(true);
      }
      e.target.value = "";
      return;
    }
    if (e.target.matches('[data-action="bri-slider"]')) {
      state.isInteracting = false;
      const bri = parseInt(e.target.value, 10) || 254;
      const source = e.target.getAttribute("data-source");
      const target = e.target.getAttribute("data-target");
      const entity = e.target.getAttribute("data-entity");
      if (source === "ha" && entity) {
        await sendHaService("light", "turn_on", { entity_id: entity, brightness: bri });
      } else {
        await sendZ2mControl(target, { state: "ON", brightness: bri });
      }
    } else if (e.target.matches('[data-action="media-vol"]')) {
      state.isInteracting = false;
      const sessionId = e.target.getAttribute("data-session");
      const vol = parseInt(e.target.value, 10) || 75;
      await sendMediaCmd({ sessionId, action: "volume", params: { volume: vol } });
    } else if (e.target.matches('[data-action="cast-vol"]')) {
      state.isInteracting = false;
      const targetId = e.target.getAttribute("data-target");
      const vol = parseInt(e.target.value, 10) || 50;
      await sendMediaCmd({ targetId, action: "volume", params: { value: vol } });
    } else if (e.target.classList.contains("media-move-sel") && e.target.value) {
      const sessionId = e.target.getAttribute("data-session");
      const newTargetId = e.target.value;
      await sendMediaCmd({ sessionId, action: "switch-target", params: { newTargetId } });
      e.target.value = "";
    } else if (e.target.id === "roomCatSelect") {
      state.roomCatFilter = e.target.value;
      render(true);
    } else if (e.target.id === "mapperTourSelect") {
      state.mapperTourId = e.target.value;
    } else if (e.target.id === "chkMapperAutoSample") {
      state.mapperAutoSampleSteps = e.target.checked;
    } else if (e.target.id === "inpMapperPhotoSteps") {
      state.mapperAutoPhotoSteps = Math.max(0, parseInt(e.target.value || "0", 10) || 0);
    } else if (e.target.id === "mapperStrideInput") {
      const strideFt = Math.max(0.8, Math.min(5.0, parseFloat(e.target.value) || 2.3));
      const sc = getScanner();
      if (sc) sc.setCalibration({ strideFt });
      const res = await apiJson("api/rf-map/calibration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ strideFt }),
      });
      if (res.ok && res.data.rfMap) state.rfMap = res.data.rfMap;
    }
  });

  document.addEventListener("dragover", (e) => {
    const dz = e.target.closest("#tourDropzone");
    if (dz) {
      e.preventDefault();
      dz.classList.add("drag");
    }
  });
  document.addEventListener("dragleave", (e) => {
    const dz = e.target.closest("#tourDropzone");
    if (dz) dz.classList.remove("drag");
  });
  document.addEventListener("drop", async (e) => {
    const dz = e.target.closest("#tourDropzone");
    if (dz) {
      e.preventDefault();
      dz.classList.remove("drag");
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        try {
          await uploadTourFiles(e.dataTransfer.files);
        } catch (err) {
          state.tourUploadProgress = null;
          toast(`Upload failed: ${err.message}`, "err");
          render(true);
        }
      }
    }
  });

  document.addEventListener("input", (e) => {
    if (e.target.id === "selBimFindEntity") {
      const val = String(e.target.value || "");
      if (val.startsWith("space:")) {
        const spId = val.slice(6);
        const sp = ((state.bim && state.bim.spaces) || []).find((s) => s && s.id === spId);
        if (sp) {
          const fl = Number.isFinite(Number(sp.level)) ? Number(sp.level) : 1;
          if (!state.bimVisibleFloors.includes(fl)) state.bimVisibleFloors = [...state.bimVisibleFloors, fl];
          state.bimSelectedEntity = { kind: "space", data: sp };
          updateBimInPlace();
          if (state.bimViewer?.focusPoint) state.bimViewer.focusPoint(Number(sp.xFt) + Number(sp.widthFt) / 2, Number(sp.yFt) + Number(sp.heightFt) / 2, fl);
        }
      } else if (val.startsWith("device:")) {
        const devName = val.slice(7);
        const dev = ((state.bim && state.bim.devices) || []).find((d) => d && String(d.name || "").toLowerCase() === devName.toLowerCase());
        if (dev) {
          const fl = Number.isFinite(Number(dev.level)) ? Number(dev.level) : 1;
          if (!state.bimVisibleFloors.includes(fl)) state.bimVisibleFloors = [...state.bimVisibleFloors, fl];
          state.bimSelectedEntity = { kind: "device", data: dev };
          updateBimInPlace();
          if (state.bimViewer?.focusPoint) state.bimViewer.focusPoint(dev.xFt, dev.yFt, fl);
        }
      }
      return;
    }
    if (e.target.id === "selBimPhone") {
      state.bimSelectedPhone = e.target.value;
      render(true);
    } else if (e.target.id === "selBimAlignFloor") {
      state.bimAlignFloor = parseInt(e.target.value, 10) || 1;
    } else if (e.target.id === "selBimAlignScope") {
      state.bimAlignScope = e.target.value || "vacuum";
    } else if (e.target.id === "selBimAlignStep") {
      state.bimAlignStepFt = Number(e.target.value) || 1;
    } else if (e.target.id === "roomSearchInput") {
      state.roomSearch = e.target.value;
      const wrap = document.getElementById("roomsListWrap");
      if (wrap && state.overview) wrap.innerHTML = buildRoomsListHtml(state.overview);
    } else if (e.target.id === "z2mSearchInput") {
      state.z2mSearch = e.target.value;
      const wrap = document.getElementById("z2mListWrap");
      if (wrap && state.overview) wrap.innerHTML = buildZigbeeRowsHtml(state.overview);
    } else if (e.target.id === "haSearchInput") {
      state.haSearch = e.target.value;
      const wrap = document.getElementById("haListWrap");
      if (wrap && state.overview) wrap.innerHTML = buildHaListHtml(state.overview);
    } else if (e.target.id === "feedSearchInput") {
      state.feedSearch = e.target.value;
      const wrap = document.getElementById("feedListWrap");
      if (wrap) wrap.innerHTML = buildFeedListHtml();
    } else if (e.target.id === "fpUnplacedSearchInput") {
      state.fpUnplacedSearch = e.target.value;
    } else if (e.target.id === "globalSearchInput") {
      runGlobalSearch(e.target.value);
      return;
    }
  });

  document.addEventListener("toggle", (e) => {
    if (e.target && e.target.id === "bimAdvancedDetails") {
      state.bimAdvancedOpen = e.target.open;
    }
  }, true);

  document.getElementById("btnTempUnit").addEventListener("click", () => {
    state.tempUnit = state.tempUnit === "F" ? "C" : "F";
    localStorage.setItem("hh_temp_unit", state.tempUnit);
    render(true);
  });

  document.getElementById("btnLockAll").addEventListener("click", async () => {
    const res = await apiJson("api/z2m/lock-all", { method: "POST" });
    toast(res.ok ? "Locked all 3 doors" : "Failed locking doors", res.ok ? "ok" : "err");
  });

  document.getElementById("btnSearch").addEventListener("click", () => {
    document.getElementById("searchModal").classList.add("open");
    const inp = document.getElementById("globalSearchInput");
    inp.value = "";
    runGlobalSearch("");
    setTimeout(() => inp.focus(), 50);
  });

  document.getElementById("btnSettings").addEventListener("click", async () => {
    const res = await apiJson("api/config");
    if (res.ok && res.data) state.config = res.data.config;
    renderSettingsModal();
    document.getElementById("settingsModal").classList.add("open");
  });

  document.getElementById("confirmCancelBtn").addEventListener("click", () => closeModal("confirmModal"));
  document.getElementById("confirmProceedBtn").addEventListener("click", async () => {
    const fn = state.pendingConfirm;
    state.pendingConfirm = null;
    closeModal("confirmModal");
    if (typeof fn === "function") await fn();
  });

  document.addEventListener("click", async (e) => {
    if (e.target.id === "btnQuickLinkHa" || e.target.id === "btnWifiOpenSettings") {
      document.getElementById("btnSettings").click();
    } else if (e.target.id === "btnWifiRefresh") {
      toast("Polling Google WiFi mesh & UPnP...", "info");
      const res = await apiJson("api/wifi/refresh", { method: "POST" });
      if (res.ok) {
        if (state.overview && res.data.wifi) state.overview.wifi = res.data.wifi;
        toast("Google WiFi telemetry refreshed", "ok");
        render(true);
      } else {
        toast(res.data?.error || "Wi-Fi refresh failed", "err");
      }
    } else if (e.target.id === "btnWifiDiscover") {
      toast("Scanning LAN for Google WiFi pucks...", "info");
      const res = await apiJson("api/wifi/discover", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (res.ok) {
        if (state.overview && res.data.wifi) state.overview.wifi = res.data.wifi;
        toast(`Found ${(res.data.discoveredIps || []).length} Google WiFi puck(s)`, "ok");
        render(true);
      } else {
        toast(res.data?.error || "LAN puck scan failed", "err");
      }
    } else if (e.target.id === "btnToggleFeedPause") {
      state.feedPaused = !state.feedPaused;
      render(true);
    } else if (e.target.id === "btnTestHaCfg") {
      const haUrl = document.getElementById("cfgHaUrl").value;
      const haToken = document.getElementById("cfgHaToken").value;
      const res = await apiJson("api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ testHa: true, testOnly: true, haUrl, haToken }),
      });
      toast(res.ok ? `Connected to HA (${res.data.testResult.locationName} v${res.data.testResult.version})` : res.data.error || "HA test failed", res.ok ? "ok" : "err");
    } else if (e.target.id === "btnSaveCfg") {
      const payload = {
        haUrl: document.getElementById("cfgHaUrl").value,
        frigateUrl: document.getElementById("cfgFrigateUrl").value,
        mqttHost: document.getElementById("cfgMqttHost").value,
        wifiRootIp: document.getElementById("cfgWifiRootIp")?.value || "",
        energyRateKwh: parseFloat(document.getElementById("cfgRate").value) || 0.16,
        tempUnit: document.getElementById("cfgTempUnit").value,
      };
      const gTok = document.getElementById("cfgGoogleWifiToken")?.value.trim();
      if (gTok) payload.googleWifiRefreshToken = gTok;
      const tok = document.getElementById("cfgHaToken").value.trim();
      if (tok) {
        payload.haToken = tok;
        payload.testHa = true;
      }
      const res = await apiJson("api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        state.config = res.data.config;
        state.tempUnit = state.config.tempUnit;
        closeModal("settingsModal");
        toast("Settings saved & synced across cluster!", "ok");
        refreshOverview();
  refreshCmdCatalog();
      } else {
        toast(res.data.error || "Failed saving config", "err");
      }
    } else if (e.target.id === "btnInlineSaveHa") {
      const tok = document.getElementById("inlineHaToken").value.trim();
      if (!tok) return toast("Please paste a Home Assistant token first", "err");
      const res = await apiJson("api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ haToken: tok, testHa: true }),
      });
      if (res.ok) {
        toast("Home Assistant linked & synced across cluster!", "ok");
        refreshOverview();
  refreshCmdCatalog();
      } else {
        toast(res.data.error || "Token rejected by Home Assistant", "err");
      }
    }
  });

  // PTZ Hold-to-Pan/Tilt, Radar Aim Pad, and Preset Save
  function stopPtzHold(camName, sendStopCmd = false) {
    if (state.ptzHoldTimer) {
      clearInterval(state.ptzHoldTimer);
      state.ptzHoldTimer = null;
    }
    document.querySelectorAll(".ptz-btn.pressing").forEach((b) => b.classList.remove("pressing"));
    const wasHeld = state.ptzHoldActive;
    state.ptzHoldActive = false;
    if (wasHeld && sendStopCmd && camName) {
      sendPtzCommand(camName, { action: "stop" }, { quiet: true }).catch(() => {});
    }
  }

  document.addEventListener("pointerdown", (e) => {
    const jogBtn = e.target.closest("[data-ptz-jog]");
    if (!jogBtn) return;
    e.preventDefault();
    const camName = jogBtn.getAttribute("data-ptz-jog");
    const dxSign = parseInt(jogBtn.getAttribute("data-dx") || "0", 10);
    const dySign = parseInt(jogBtn.getAttribute("data-dy") || "0", 10);
    const step = getPtzStepValues();
    const dx = dxSign * step.x;
    const dy = dySign * step.y;
    stopPtzHold(null, false);
    jogBtn.classList.add("pressing");
    let holdTicks = 0;
    sendPtzCommand(camName, { action: "move", dx, dy }, { quiet: true }).catch(() => {});
    state.ptzHoldTimer = setInterval(() => {
      holdTicks++;
      state.ptzHoldActive = true;
      sendPtzCommand(camName, { action: "move", dx, dy }, { quiet: true }).catch(() => {});
      if (holdTicks >= 15) stopPtzHold(camName, true);
    }, 320);
  });

  ["pointerup", "pointercancel", "pointerleave"].forEach((evName) => {
    document.addEventListener(evName, (e) => {
      if (!state.ptzHoldTimer) return;
      if (evName === "pointerleave" && !e.target.closest?.("[data-ptz-jog]")) return;
      const pressing = document.querySelector(".ptz-btn.pressing");
      const camName = pressing ? pressing.getAttribute("data-ptz-jog") : null;
      stopPtzHold(camName, true);
    });
  });

  document.addEventListener("click", (e) => {
    const pad = e.target.closest("[data-ptz-pad]");
    if (!pad) return;
    const camName = pad.getAttribute("data-ptz-pad");
    const rect = pad.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const xPct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const yPct = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / rect.height));
    sendPtzCommand(camName, { action: "goto", xPct, yPct }, { quiet: true }).catch(() => {});
  });

  document.addEventListener("submit", async (e) => {
    const form = e.target.closest("[data-ptz-save-form]");
    if (!form) return;
    e.preventDefault();
    const camName = form.getAttribute("data-ptz-save-form");
    const input = form.querySelector("input");
    const desc = input ? input.value.trim() : "";
    if (!desc) return toast("Enter a preset name first", "err");
    const res = await sendPtzCommand(camName, { action: "preset_save", description: desc }, { refreshPresets: true });
    if (res.ok && input) input.value = "";
  });

  document.addEventListener("keydown", (e) => {
    const activeTag = document.activeElement && document.activeElement.tagName;
    const isTyping = ["INPUT", "TEXTAREA", "SELECT"].includes(activeTag);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      document.getElementById("btnSearch").click();
    } else if (e.key === "Escape") {
      ["moreSheet", "roomModal", "searchModal", "camModal", "confirmModal", "settingsModal"].forEach(closeModal);
    } else if (e.key === "Enter" && document.activeElement) {
      if (["roomSearchInput", "z2mSearchInput", "haSearchInput", "feedSearchInput", "fpUnplacedSearchInput"].includes(document.activeElement.id)) {
        render(true);
      }
    } else if (!isTyping && (document.getElementById("camModal")?.classList.contains("open") && state.camModalMode === "live" && state.camModalCam || (state.tab === "cameras" && state.camLayout === "spotlight" && state.camSpotlightCam))) {
      const activeCamName = (document.getElementById("camModal")?.classList.contains("open") && state.camModalCam) || state.camSpotlightCam;
      const activeCam = getFrigateCamera(activeCamName);
      if (activeCam && activeCam.ptz && activeCam.ptz.supported) {
        const step = getPtzStepValues();
        const k = e.key.toLowerCase();
        if (k === "arrowleft" || k === "a") {
          e.preventDefault();
          sendPtzCommand(activeCamName, { action: "move", dx: -step.x, dy: 0 }, { quiet: true });
        } else if (k === "arrowright" || k === "d") {
          e.preventDefault();
          sendPtzCommand(activeCamName, { action: "move", dx: step.x, dy: 0 }, { quiet: true });
        } else if (k === "arrowup" || k === "w") {
          e.preventDefault();
          sendPtzCommand(activeCamName, { action: "move", dx: 0, dy: step.y }, { quiet: true });
        } else if (k === "arrowdown" || k === "s") {
          e.preventDefault();
          sendPtzCommand(activeCamName, { action: "move", dx: 0, dy: -step.y }, { quiet: true });
        } else if (k === "h") {
          e.preventDefault();
          sendPtzCommand(activeCamName, { action: "home" });
        } else if (e.key === " ") {
          e.preventDefault();
          sendPtzCommand(activeCamName, { action: "stop" }, { quiet: true });
        }
      }
    }
  });

  setInterval(() => {
    if (document.hidden) return;
    if (state.camModalCam) {
      const img = document.getElementById("camModalImg");
      if (img) img.src = `api/frigate/camera/${encodeURIComponent(state.camModalCam)}/latest.jpg?t=${Date.now()}`;
    }
    if (state.tab === "overview" || state.tab === "cameras") {
      document.querySelectorAll("img[data-live-cam]").forEach((img) => {
        const cam = img.getAttribute("data-live-cam");
        img.src = `api/frigate/camera/${encodeURIComponent(cam)}/latest.jpg?t=${Date.now()}`;
      });
    }
  }, 3000);

  setInterval(() => {
    if (!document.hidden && !state.sseConnected) refreshOverview();
  }, 12000);

  refreshOverview();
  refreshCmdCatalog();
  refreshFloorplan();
  refreshRfMap();
  refreshBim();
  connectSse();
})();
