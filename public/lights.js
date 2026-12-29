/* Home Hub — Simple Lights UI (Strict ES5 for 2018 Kindle Fire Silk) */
(function () {
  "use strict";

  var STORAGE_FLOOR_KEY = "hh_lights_floor";
  var state = {
    data: null,
    selectedFloor: "all",
    openRoomId: null,
    pendingRooms: {},
    pendingLights: {},
    confirmAllOff: false,
    confirmTimer: null,
    draggingKey: null,
    sliderTimers: {},
    expandedOfflineRooms: {},
    optimisticUntil: 0,
    reconcileTimer: null,
    sse: null,
    sseMode: "connecting",
    pollTimer: null,
    sseRetryTimer: null,
    toastTimer: null
  };

  var dom = {
    connDot: document.getElementById("connDot"),
    lightsSummary: document.getElementById("lightsSummary"),
    btnAllOff: document.getElementById("btnAllOff"),
    floorTabs: document.getElementById("floorTabs"),
    roomsRoot: document.getElementById("roomsRoot"),
    lastUpdated: document.getElementById("lastUpdated"),
    roomDrawerBg: document.getElementById("roomDrawerBg"),
    drawerTitle: document.getElementById("drawerTitle"),
    drawerSub: document.getElementById("drawerSub"),
    drawerClose: document.getElementById("drawerClose"),
    drawerAllOn: document.getElementById("drawerAllOn"),
    drawerAllOff: document.getElementById("drawerAllOff"),
    drawerBriWrap: document.getElementById("drawerBriWrap"),
    drawerBriVal: document.getElementById("drawerBriVal"),
    roomBrightnessSlider: document.getElementById("roomBrightnessSlider"),
    drawerLights: document.getElementById("drawerLights"),
    lightsToast: document.getElementById("lightsToast")
  };

  function el(tag, props, children) {
    if (window.PocketUI && typeof window.PocketUI.el === "function") {
      return window.PocketUI.el(tag, props, children);
    }
    var node = document.createElement(tag);
    if (props) {
      var keys = Object.keys(props);
      for (var i = 0; i < keys.length; i += 1) {
        var k = keys[i];
        var v = props[k];
        if (v == null || v === false) continue;
        if (k === "className") node.className = String(v);
        else if (k === "textContent") node.textContent = String(v);
        else if (v === true) node.setAttribute(k, "");
        else node.setAttribute(k, String(v));
      }
    }
    var list = Array.isArray(children) ? children : children != null ? [children] : [];
    for (var j = 0; j < list.length; j += 1) {
      var ch = list[j];
      if (ch == null || ch === false) continue;
      if (typeof ch === "string" || typeof ch === "number") {
        node.appendChild(document.createTextNode(String(ch)));
      } else {
        node.appendChild(ch);
      }
    }
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function showToast(msg, isError) {
    if (!dom.lightsToast) return;
    dom.lightsToast.textContent = String(msg || "");
    dom.lightsToast.className = "l-toast is-show" + (isError ? " is-error" : "");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      dom.lightsToast.className = "l-toast";
    }, 2600);
  }

  function loadSavedFloor() {
    try {
      var saved = window.localStorage.getItem(STORAGE_FLOOR_KEY);
      if (saved) state.selectedFloor = saved;
    } catch (err) {
      state.selectedFloor = "all";
    }
  }

  function saveFloor(floorId) {
    try {
      window.localStorage.setItem(STORAGE_FLOOR_KEY, floorId);
    } catch (err) {}
  }

  function requestJson(method, url, bodyObj, cb) {
    var xhr = new XMLHttpRequest();
    var done = false;
    xhr.open(method, url, true);
    xhr.timeout = 10000;
    if (bodyObj != null) {
      xhr.setRequestHeader("Content-Type", "application/json");
    }
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || done) return;
      done = true;
      var parsed = null;
      try {
        parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
      } catch (err) {
        parsed = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && parsed) {
        cb(null, parsed);
      } else {
        var msg = (parsed && parsed.error) || ("HTTP " + xhr.status);
        cb(new Error(msg), parsed);
      }
    };
    xhr.ontimeout = function () {
      if (done) return;
      done = true;
      cb(new Error("Request timed out"), null);
    };
    xhr.onerror = function () {
      if (done) return;
      done = true;
      cb(new Error("Network error"), null);
    };
    try {
      xhr.send(bodyObj != null ? JSON.stringify(bodyObj) : null);
    } catch (err) {
      if (!done) {
        done = true;
        cb(err, null);
      }
    }
  }

  function cloneData(obj) {
    try {
      return JSON.parse(JSON.stringify(obj));
    } catch (err) {
      return obj;
    }
  }

  function findRoom(roomId) {
    if (!state.data || !state.data.floors) return null;
    for (var i = 0; i < state.data.floors.length; i += 1) {
      var rooms = state.data.floors[i].rooms || [];
      for (var j = 0; j < rooms.length; j += 1) {
        if (rooms[j].id === roomId) return rooms[j];
      }
    }
    return null;
  }

  function recomputeSummary(data) {
    if (!data || !data.floors) return;
    var totalOn = 0;
    var totalAll = 0;
    var offlineAll = 0;
    for (var i = 0; i < data.floors.length; i += 1) {
      var rooms = data.floors[i].rooms || [];
      for (var j = 0; j < rooms.length; j += 1) {
        var r = rooms[j];
        var rOn = 0;
        var rOnline = 0;
        var rOffline = 0;
        var briSum = 0;
        var briCount = 0;
        var hasBri = false;
        for (var k = 0; k < r.lights.length; k += 1) {
          var l = r.lights[k];
          if (!l.online) {
            l.on = false;
            rOffline += 1;
            continue;
          }
          rOnline += 1;
          if (l.on) rOn += 1;
          if (l.hasBrightness) {
            hasBri = true;
            if (l.on && typeof l.brightnessPct === "number") {
              briSum += l.brightnessPct;
              briCount += 1;
            }
          }
        }
        r.lightsOn = rOn;
        r.lightsTotal = rOnline;
        r.offlineCount = rOffline;
        r.allLightsTotal = r.lights.length;
        r.anyOn = rOn > 0;
        r.allOffline = rOnline === 0 && rOffline > 0;
        r.hasBrightness = hasBri;
        r.brightnessPct = briCount > 0 ? Math.round(briSum / briCount) : null;
        totalOn += rOn;
        totalAll += rOnline;
        offlineAll += rOffline;
      }
    }
    data.lightsOn = totalOn;
    data.lightsTotal = totalAll;
    data.offlineTotal = offlineAll;
  }

  function formatTime(ts) {
    try {
      var d = new Date(ts || Date.now());
      var h = d.getHours();
      var m = d.getMinutes();
      var ampm = h >= 12 ? "PM" : "AM";
      var h12 = h % 12;
      if (h12 === 0) h12 = 12;
      var mm = m < 10 ? "0" + m : String(m);
      return "Updated " + h12 + ":" + mm + " " + ampm;
    } catch (err) {
      return "Updated";
    }
  }

  function renderHeader() {
    var d = state.data;
    if (dom.connDot) {
      var connClass = "l-conn";
      if (!d || !d.connected || state.sseMode === "down") connClass += " is-down";
      else if (state.sseMode === "live") connClass += " is-live";
      else connClass += " is-poll";
      dom.connDot.className = connClass;
    }
    if (!d) {
      dom.lightsSummary.textContent = "Connecting...";
      dom.btnAllOff.disabled = true;
      return;
    }
    dom.lightsSummary.textContent = d.lightsOn + " of " + d.lightsTotal + " on";
    dom.lastUpdated.textContent = formatTime(d.ts);
    if (state.confirmAllOff) {
      dom.btnAllOff.textContent = "Tap to Confirm";
      dom.btnAllOff.className = "l-all-off is-confirm";
      dom.btnAllOff.disabled = false;
    } else {
      dom.btnAllOff.textContent = "All Off";
      dom.btnAllOff.className = "l-all-off";
      dom.btnAllOff.disabled = d.lightsOn <= 0;
    }
  }

  function renderFloorTabs() {
    clearNode(dom.floorTabs);
    var floors = (state.data && state.data.floors) || [];
    if (!floors.length) return;

    var valid = state.selectedFloor === "all";
    for (var i = 0; i < floors.length; i += 1) {
      if (floors[i].id === state.selectedFloor) {
        valid = true;
        break;
      }
    }
    if (!valid) state.selectedFloor = "all";

    var makeTab = function (id, label) {
      var btn = el("button", {
        type: "button",
        className: "l-floor-btn" + (state.selectedFloor === id ? " is-active" : ""),
        textContent: label
      });
      btn.onclick = function () {
        state.selectedFloor = id;
        saveFloor(id);
        renderFloorTabs();
        renderRooms();
      };
      return btn;
    };

    dom.floorTabs.appendChild(makeTab("all", "All"));
    for (var j = 0; j < floors.length; j += 1) {
      dom.floorTabs.appendChild(makeTab(floors[j].id, floors[j].name));
    }
  }

  function buildRoomTile(room) {
    var isPending = Boolean(state.pendingRooms[room.id]);
    var isAllOffline = Boolean(room.allOffline);
    var card = el("article", {
      className: "l-card" + (room.anyOn ? " is-on" : "") + (isAllOffline ? " is-offline" : "") + (isPending ? " is-pending" : "")
    });

    var metaText = isAllOffline
      ? "Offline (" + room.offlineCount + ")"
      : room.anyOn
        ? room.lightsOn + " of " + room.lightsTotal + " on" + (room.brightnessPct != null ? " · " + room.brightnessPct + "%" : "")
        : "All off (" + room.lightsTotal + ")";

    var topRow = el("div", { className: "l-card-top" }, [
      el("span", { className: "l-bulb", "aria-hidden": "true" }),
      el("span", { className: "l-card-state", textContent: isAllOffline ? "OFFLINE" : (room.anyOn ? "ON" : "OFF") })
    ]);

    var toggleBtn = el("button", { type: "button", className: "l-card-toggle" }, [
      topRow,
      el("span", { className: "l-card-name", textContent: room.name }),
      el("span", { className: "l-card-meta", textContent: metaText })
    ]);
    toggleBtn.onclick = function () {
      if (isAllOffline) {
        openRoomDrawer(room.id);
        return;
      }
      toggleRoom(room.id);
    };

    var moreLabel = isAllOffline
      ? "Offline (" + room.offlineCount + ")"
      : room.hasBrightness
        ? "Dim / Lights (" + room.lightsTotal + ")"
        : "Lights (" + room.lightsTotal + ")";
    var moreBtn = el("button", { type: "button", className: "l-card-more" }, [
      el("span", { textContent: moreLabel }),
      el("span", { textContent: "\u25B8" })
    ]);
    moreBtn.onclick = function () {
      openRoomDrawer(room.id);
    };

    card.appendChild(toggleBtn);
    card.appendChild(moreBtn);
    return el("div", { className: "l-tile-wrap" }, card);
  }

  function renderRooms() {
    clearNode(dom.roomsRoot);
    if (!state.data || !state.data.floors || !state.data.floors.length) {
      dom.roomsRoot.appendChild(el("div", { className: "l-empty", textContent: "No controllable lights found." }));
      return;
    }

    var floors = state.data.floors;
    var showHeadings = state.selectedFloor === "all";
    var renderedCount = 0;

    for (var i = 0; i < floors.length; i += 1) {
      var fl = floors[i];
      if (!showHeadings && fl.id !== state.selectedFloor) continue;
      if (!fl.rooms || !fl.rooms.length) continue;

      var sec = el("section", { className: "l-floor-section" });
      if (showHeadings) {
        sec.appendChild(el("h2", { className: "l-floor-heading", textContent: fl.name }));
      }
      var grid = el("div", { className: "l-grid" });
      for (var j = 0; j < fl.rooms.length; j += 1) {
        grid.appendChild(buildRoomTile(fl.rooms[j]));
        renderedCount += 1;
      }
      sec.appendChild(grid);
      dom.roomsRoot.appendChild(sec);
    }

    if (renderedCount === 0) {
      dom.roomsRoot.appendChild(el("div", { className: "l-empty", textContent: "No lights on this floor." }));
    }
  }

  function buildOfflineLightRow(room, light) {
    var row = el("div", { className: "l-light-row is-offline" });
    var metaText = light.needsLocalKey && light.statusDetail
      ? light.statusDetail
      : ("Offline / Unplugged" + (light.rawOn ? " · Last: On" : " · Last: Off"));

    var tryOnBtn = el("button", { type: "button", className: "l-try-btn", textContent: "Try On" });
    tryOnBtn.onclick = function () {
      trySingleLight(room.id, light, "ON");
    };
    var tryOffBtn = el("button", { type: "button", className: "l-try-btn", textContent: "Try Off" });
    tryOffBtn.onclick = function () {
      trySingleLight(room.id, light, "OFF");
    };

    var top = el("div", { className: "l-light-top" }, [
      el("div", { className: "l-light-info" }, [
        el("div", { className: "l-light-name", textContent: light.name }),
        el("div", { className: "l-light-meta", textContent: metaText })
      ]),
      el("div", { className: "l-try-row" }, [tryOnBtn, tryOffBtn])
    ]);
    row.appendChild(top);
    return row;
  }

  function renderDrawer() {
    if (!state.openRoomId) return;
    var room = findRoom(state.openRoomId);
    if (!room) {
      closeRoomDrawer();
      return;
    }

    dom.drawerTitle.textContent = room.name;
    if (room.allOffline) {
      dom.drawerSub.textContent = "All lights offline / unplugged (" + room.offlineCount + ")";
      dom.drawerAllOn.disabled = true;
      dom.drawerAllOff.disabled = true;
    } else {
      dom.drawerSub.textContent = room.lightsOn + " of " + room.lightsTotal + " on";
      dom.drawerAllOn.disabled = false;
      dom.drawerAllOff.disabled = false;
    }

    if (room.hasBrightness) {
      dom.drawerBriWrap.className = "l-room-bri";
      var curBri = room.brightnessPct != null ? room.brightnessPct : 100;
      if (state.draggingKey !== "room:" + room.id) {
        dom.roomBrightnessSlider.value = String(curBri);
        dom.drawerBriVal.textContent = curBri + "%";
      }
    } else {
      dom.drawerBriWrap.className = "l-room-bri is-hidden";
    }

    if (state.draggingKey && state.draggingKey.indexOf("light:") === 0) {
      return;
    }

    clearNode(dom.drawerLights);
    var onlineLights = [];
    var offlineLights = [];
    for (var i = 0; i < room.lights.length; i += 1) {
      if (room.lights[i].online) onlineLights.push(room.lights[i]);
      else offlineLights.push(room.lights[i]);
    }
    for (var j = 0; j < onlineLights.length; j += 1) {
      dom.drawerLights.appendChild(buildLightRow(room, onlineLights[j]));
    }
    if (offlineLights.length > 0) {
      var hasExplicit = Object.prototype.hasOwnProperty.call(state.expandedOfflineRooms, room.id);
      var isExpanded = hasExplicit ? Boolean(state.expandedOfflineRooms[room.id]) : Boolean(room.allOffline);
      var offSec = el("div", { className: "l-offline-section" });
      var offToggle = el("button", { type: "button", className: "l-offline-toggle" }, [
        el("span", { textContent: "Unplugged / Offline (" + offlineLights.length + ")" }),
        el("span", { textContent: isExpanded ? "\u25BE" : "\u25B8" })
      ]);
      offToggle.onclick = function () {
        state.expandedOfflineRooms[room.id] = !isExpanded;
        renderDrawer();
      };
      offSec.appendChild(offToggle);
      if (isExpanded) {
        var offList = el("div", { className: "l-offline-list" });
        for (var k = 0; k < offlineLights.length; k += 1) {
          offList.appendChild(buildOfflineLightRow(room, offlineLights[k]));
        }
        offSec.appendChild(offList);
      }
      dom.drawerLights.appendChild(offSec);
    }
  }

  function buildLightRow(room, light) {
    var rowClass = "l-light-row" + (light.on ? " is-on" : "") + (!light.online ? " is-offline" : "");
    var row = el("div", { className: rowClass });

    var metaParts = [light.on ? "On" : "Off"];
    if (light.hasBrightness && light.on && light.brightnessPct != null) {
      metaParts.push(light.brightnessPct + "%");
    }
    if (light.on && light.effect) {
      metaParts.push(formatEffectLabel(light.effect));
    }
    if (!light.online) {
      metaParts.push(light.needsLocalKey && light.statusDetail ? light.statusDetail : "Offline");
    }

    var toggleBtn = el("button", {
      type: "button",
      className: "l-pill-toggle",
      textContent: light.on ? "ON" : "OFF"
    });
    toggleBtn.onclick = function () {
      toggleSingleLight(room.id, light);
    };

    var top = el("div", { className: "l-light-top" }, [
      el("div", { className: "l-light-info" }, [
        el("div", { className: "l-light-name", textContent: light.name }),
        el("div", { className: "l-light-meta", textContent: metaParts.join(" · ") })
      ]),
      toggleBtn
    ]);
    row.appendChild(top);

    if (light.hasBrightness || light.hasColorTemp || (light.hasEffect && light.effectList && light.effectList.length) || light.hasLaser || light.hasNebula || light.hasRotationSpeed) {
      var ctrl = el("div", { className: "l-light-ctrl" });
      if (light.hasBrightness) {
        var dragId = "light:" + light.id;
        var valLabel = el("div", {
          className: "l-bri-val",
          textContent: (light.brightnessPct != null ? light.brightnessPct : 100) + "%"
        });
        var slider = el("input", {
          type: "range",
          className: "l-slider",
          min: "1",
          max: "100",
          value: String(light.brightnessPct != null ? light.brightnessPct : 100),
          "aria-label": light.name + " brightness"
        });
        slider.oninput = function () {
          state.draggingKey = dragId;
          var pct = parseInt(slider.value, 10) || 100;
          valLabel.textContent = pct + "%";
          scheduleLightSlider(room.id, light, pct);
        };
        slider.onchange = function () {
          var pct = parseInt(slider.value, 10) || 100;
          state.draggingKey = null;
          clearSliderTimer(dragId);
          setLightBrightness(room.id, light, pct);
        };
        ctrl.appendChild(el("div", { className: "l-bri-head" }, [
          el("span", { className: "l-bri-label", textContent: "Brightness" }),
          valLabel
        ]));
        ctrl.appendChild(slider);
      }

      if (light.hasColorTemp) {
        var ctRow = el("div", { className: "l-ct-row" });
        var presets = [
          { label: "Warm", mired: 370 },
          { label: "Neutral", mired: 270 },
          { label: "Cool", mired: 185 }
        ];
        for (var c = 0; c < presets.length; c += 1) {
          (function (p) {
            var btn = el("button", {
              type: "button",
              className: "l-ct-btn",
              textContent: p.label
            });
            btn.onclick = function () {
              setLightColorTemp(room.id, light, p.mired);
            };
            ctRow.appendChild(btn);
          })(presets[c]);
        }
        ctrl.appendChild(ctRow);
      }

      if (light.hasEffect && light.effectList && light.effectList.length) {
        var effWrap = el("div", { className: "l-effect-wrap" });
        var effSel = el("select", {
          className: "l-effect-select",
          "aria-label": light.name + " effect"
        });
        for (var eIdx = 0; eIdx < light.effectList.length; eIdx += 1) {
          var effVal = light.effectList[eIdx];
          var opt = el("option", {
            value: effVal,
            textContent: formatEffectLabel(effVal)
          });
          if (light.effect === effVal) opt.selected = true;
          effSel.appendChild(opt);
        }
        effSel.onchange = function () {
          setLightEffect(room.id, light, effSel.value);
        };
        effWrap.appendChild(el("span", { className: "l-bri-label", textContent: "Effect" }));
        effWrap.appendChild(effSel);
        ctrl.appendChild(effWrap);
      }

      if (light.hasLaser || light.hasNebula) {
        var projRow = el("div", { className: "l-ct-row" });
        if (light.hasLaser) {
          var laserOn = light.laser !== false;
          var laserBtn = el("button", {
            type: "button",
            className: "l-ct-btn" + (laserOn ? " is-active" : ""),
            textContent: laserOn ? "Laser: On" : "Laser: Off"
          });
          laserBtn.onclick = function () {
            setLightProjectorField(room.id, light, { laser: !laserOn });
          };
          projRow.appendChild(laserBtn);
        }
        if (light.hasNebula) {
          var nebulaOn = light.nebula !== false;
          var nebulaBtn = el("button", {
            type: "button",
            className: "l-ct-btn" + (nebulaOn ? " is-active" : ""),
            textContent: nebulaOn ? "Nebula: On" : "Nebula: Off"
          });
          nebulaBtn.onclick = function () {
            setLightProjectorField(room.id, light, { nebula: !nebulaOn });
          };
          projRow.appendChild(nebulaBtn);
        }
        ctrl.appendChild(projRow);
      }

      if (light.hasRotationSpeed) {
        var rotDragId = "rot:" + light.id;
        var curSpeed = light.rotationSpeed != null ? light.rotationSpeed : 40;
        var rotLabel = el("div", {
          className: "l-bri-val",
          textContent: curSpeed + "%"
        });
        var rotSlider = el("input", {
          type: "range",
          className: "l-slider",
          min: "0",
          max: "100",
          value: String(curSpeed),
          "aria-label": light.name + " rotation speed"
        });
        rotSlider.oninput = function () {
          state.draggingKey = rotDragId;
          var spd = parseInt(rotSlider.value, 10) || 0;
          rotLabel.textContent = spd + "%";
          scheduleProjectorSpeedSlider(room.id, light, spd);
        };
        rotSlider.onchange = function () {
          var spd = parseInt(rotSlider.value, 10) || 0;
          state.draggingKey = null;
          clearSliderTimer(rotDragId);
          setLightProjectorField(room.id, light, { rotationSpeed: spd });
        };
        ctrl.appendChild(el("div", { className: "l-bri-head" }, [
          el("span", { className: "l-bri-label", textContent: "Rotation Speed" }),
          rotLabel
        ]));
        ctrl.appendChild(rotSlider);
      }
      row.appendChild(ctrl);
    }

    return row;
  }

  function renderAll() {
    renderHeader();
    renderFloorTabs();
    renderRooms();
    renderDrawer();
  }

  function clearSliderTimer(key) {
    if (state.sliderTimers[key]) {
      clearTimeout(state.sliderTimers[key]);
      delete state.sliderTimers[key];
    }
  }

  function scheduleLightSlider(roomId, light, pct) {
    var key = "light:" + light.id;
    clearSliderTimer(key);
    state.sliderTimers[key] = setTimeout(function () {
      delete state.sliderTimers[key];
      setLightBrightness(roomId, light, pct);
    }, 180);
  }

  function scheduleReconcile() {
    if (state.reconcileTimer) clearTimeout(state.reconcileTimer);
    state.reconcileTimer = setTimeout(function () {
      state.reconcileTimer = null;
      fetchLights({ force: true });
    }, 1200);
  }

  function sendControl(payload, rollbackData, keepOptimistic) {
    if (keepOptimistic) {
      state.optimisticUntil = Date.now() + 1400;
    }
    requestJson("POST", "./api/lights/control", payload, function (err, resp) {
      if (payload.roomId) delete state.pendingRooms[payload.roomId];
      if (payload.id) delete state.pendingLights[payload.id];
      if (err || !resp || resp.ok === false) {
        state.optimisticUntil = 0;
        if (rollbackData) state.data = rollbackData;
        renderAll();
        showToast((err && err.message) || "Light command failed", true);
        return;
      }
      if (!keepOptimistic || resp.skippedOffline) {
        state.optimisticUntil = 0;
        if (resp.lights) state.data = resp.lights;
        renderAll();
        return;
      }
      renderHeader();
      renderRooms();
      scheduleReconcile();
    });
  }

  function toggleRoom(roomId, forceState) {
    var room = findRoom(roomId);
    if (!room || room.allOffline) return;
    var nextState = forceState || (room.anyOn ? "OFF" : "ON");
    var rollback = cloneData(state.data);

    state.pendingRooms[roomId] = true;
    for (var i = 0; i < room.lights.length; i += 1) {
      if (room.lights[i].online) {
        room.lights[i].on = nextState === "ON";
      }
    }
    recomputeSummary(state.data);
    renderAll();

    sendControl({ roomId: roomId, state: nextState }, rollback, true);
  }

  function setRoomBrightness(roomId, pct) {
    var room = findRoom(roomId);
    if (!room || room.allOffline) return;
    var rollback = cloneData(state.data);
    for (var i = 0; i < room.lights.length; i += 1) {
      if (room.lights[i].online && room.lights[i].hasBrightness) {
        room.lights[i].on = true;
        room.lights[i].brightnessPct = pct;
      }
    }
    recomputeSummary(state.data);
    renderHeader();
    renderRooms();
    sendControl({ roomId: roomId, brightnessPct: pct }, rollback, true);
  }

  function toggleSingleLight(roomId, light) {
    var nextState = light.on ? "OFF" : "ON";
    var rollback = cloneData(state.data);
    state.pendingLights[light.id] = true;
    light.on = nextState === "ON";
    recomputeSummary(state.data);
    renderAll();
    sendControl({
      id: light.id,
      source: light.source,
      target: light.target,
      kind: light.kind,
      state: nextState
    }, rollback, true);
  }

  function trySingleLight(roomId, light, desiredState) {
    state.pendingLights[light.id] = true;
    renderHeader();
    sendControl({
      id: light.id,
      source: light.source,
      target: light.target,
      kind: light.kind,
      state: desiredState
    }, null, false);
    showToast("Sent " + desiredState + " to " + light.name, false);
  }

  function setLightBrightness(roomId, light, pct) {
    var rollback = cloneData(state.data);
    light.on = true;
    light.brightnessPct = pct;
    recomputeSummary(state.data);
    renderHeader();
    renderRooms();
    sendControl({
      id: light.id,
      source: light.source,
      target: light.target,
      kind: light.kind,
      state: "ON",
      brightnessPct: pct
    }, rollback, true);
  }

  function formatEffectLabel(eff) {
    var parts = String(eff || "").split("_");
    var out = [];
    for (var i = 0; i < parts.length; i += 1) {
      if (!parts[i]) continue;
      out.push(parts[i].charAt(0).toUpperCase() + parts[i].slice(1));
    }
    return out.join(" ");
  }

  function setLightEffect(roomId, light, effectName) {
    var rollback = cloneData(state.data);
    light.on = true;
    light.effect = effectName;
    recomputeSummary(state.data);
    renderAll();
    sendControl({
      id: light.id,
      source: light.source,
      target: light.target,
      kind: light.kind,
      state: "ON",
      effect: effectName
    }, rollback, true);
  }

  function setLightColorTemp(roomId, light, mired) {
    var rollback = cloneData(state.data);
    light.on = true;
    light.colorTemp = mired;
    recomputeSummary(state.data);
    renderAll();
    sendControl({
      id: light.id,
      source: light.source,
      target: light.target,
      kind: light.kind,
      state: "ON",
      colorTemp: mired
    }, rollback, true);
  }

  function setLightProjectorField(roomId, light, patch) {
    var rollback = cloneData(state.data);
    light.on = true;
    if (typeof patch.laser === "boolean") light.laser = patch.laser;
    if (typeof patch.nebula === "boolean") light.nebula = patch.nebula;
    if (typeof patch.rotationSpeed === "number") light.rotationSpeed = patch.rotationSpeed;
    recomputeSummary(state.data);
    renderAll();
    var payload = {
      id: light.id,
      source: light.source,
      target: light.target,
      kind: light.kind,
      state: "ON"
    };
    if (typeof patch.laser === "boolean") payload.laser = patch.laser;
    if (typeof patch.nebula === "boolean") payload.nebula = patch.nebula;
    if (typeof patch.rotationSpeed === "number") payload.rotationSpeed = patch.rotationSpeed;
    sendControl(payload, rollback, true);
  }

  function scheduleProjectorSpeedSlider(roomId, light, speedPct) {
    var key = "rot:" + light.id;
    clearSliderTimer(key);
    state.sliderTimers[key] = setTimeout(function () {
      delete state.sliderTimers[key];
      setLightProjectorField(roomId, light, { rotationSpeed: speedPct });
    }, 180);
  }

  function handleAllOff() {
    if (!state.data || state.data.lightsOn <= 0) return;
    if (!state.confirmAllOff) {
      state.confirmAllOff = true;
      renderHeader();
      if (state.confirmTimer) clearTimeout(state.confirmTimer);
      state.confirmTimer = setTimeout(function () {
        state.confirmAllOff = false;
        renderHeader();
      }, 3500);
      return;
    }

    state.confirmAllOff = false;
    if (state.confirmTimer) {
      clearTimeout(state.confirmTimer);
      state.confirmTimer = null;
    }

    var rollback = cloneData(state.data);
    for (var i = 0; i < state.data.floors.length; i += 1) {
      var rooms = state.data.floors[i].rooms || [];
      for (var j = 0; j < rooms.length; j += 1) {
        var lights = rooms[j].lights || [];
        for (var k = 0; k < lights.length; k += 1) {
          lights[k].on = false;
        }
      }
    }
    recomputeSummary(state.data);
    renderAll();
    sendControl({ scope: "all", state: "OFF" }, rollback, true);
  }

  function openRoomDrawer(roomId) {
    state.openRoomId = roomId;
    dom.roomDrawerBg.className = "l-drawer-bg is-open";
    dom.roomDrawerBg.setAttribute("aria-hidden", "false");
    renderDrawer();
  }

  function closeRoomDrawer() {
    state.openRoomId = null;
    state.draggingKey = null;
    dom.roomDrawerBg.className = "l-drawer-bg";
    dom.roomDrawerBg.setAttribute("aria-hidden", "true");
  }

  function fetchLights(opts) {
    requestJson("GET", "./api/lights", null, function (err, data) {
      if (err || !data || !data.ok) {
        if (!state.data) {
          dom.lightsSummary.textContent = "Disconnected — retrying...";
        }
        if (state.sseMode !== "live") {
          state.sseMode = "down";
          renderHeader();
        }
        return;
      }
      if (!(opts && opts.force) && Date.now() < state.optimisticUntil) {
        return;
      }
      state.data = data;
      if (state.sseMode === "down") state.sseMode = "poll";
      renderAll();
    });
  }

  function startPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(fetchLights, 6000);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function connectStream() {
    if (typeof window.EventSource !== "function") {
      state.sseMode = "poll";
      startPolling();
      return;
    }
    if (state.sse) {
      try { state.sse.close(); } catch (err) {}
      state.sse = null;
    }
    var es;
    try {
      es = new window.EventSource("./api/lights/stream");
    } catch (err) {
      state.sseMode = "poll";
      startPolling();
      return;
    }
    state.sse = es;
    es.onopen = function () {
      state.sseMode = "live";
      stopPolling();
      renderHeader();
    };
    es.addEventListener("lights", function (ev) {
      try {
        var parsed = JSON.parse(ev.data);
        if (parsed && parsed.ok) {
          state.sseMode = "live";
          if (Date.now() < state.optimisticUntil) return;
          state.data = parsed;
          renderAll();
        }
      } catch (err) {}
    });
    es.onerror = function () {
      state.sseMode = "poll";
      renderHeader();
      try { es.close(); } catch (err) {}
      state.sse = null;
      startPolling();
      if (!state.sseRetryTimer) {
        state.sseRetryTimer = setTimeout(function () {
          state.sseRetryTimer = null;
          connectStream();
        }, 30000);
      }
    };
  }

  function bindEvents() {
    dom.btnAllOff.onclick = handleAllOff;
    dom.drawerClose.onclick = closeRoomDrawer;
    dom.roomDrawerBg.onclick = function (ev) {
      if (ev.target === dom.roomDrawerBg) closeRoomDrawer();
    };
    dom.drawerAllOn.onclick = function () {
      if (state.openRoomId) toggleRoom(state.openRoomId, "ON");
    };
    dom.drawerAllOff.onclick = function () {
      if (state.openRoomId) toggleRoom(state.openRoomId, "OFF");
    };

    dom.roomBrightnessSlider.oninput = function () {
      if (!state.openRoomId) return;
      var roomId = state.openRoomId;
      var key = "room:" + roomId;
      state.draggingKey = key;
      var pct = parseInt(dom.roomBrightnessSlider.value, 10) || 100;
      dom.drawerBriVal.textContent = pct + "%";
      clearSliderTimer(key);
      state.sliderTimers[key] = setTimeout(function () {
        delete state.sliderTimers[key];
        setRoomBrightness(roomId, pct);
      }, 180);
    };
    dom.roomBrightnessSlider.onchange = function () {
      if (!state.openRoomId) return;
      var roomId = state.openRoomId;
      var key = "room:" + roomId;
      var pct = parseInt(dom.roomBrightnessSlider.value, 10) || 100;
      state.draggingKey = null;
      clearSliderTimer(key);
      setRoomBrightness(roomId, pct);
    };

    var presetBtns = document.querySelectorAll("[data-room-bri]");
    for (var i = 0; i < presetBtns.length; i += 1) {
      (function (btn) {
        btn.onclick = function () {
          if (!state.openRoomId) return;
          var pct = parseInt(btn.getAttribute("data-room-bri"), 10) || 100;
          dom.roomBrightnessSlider.value = String(pct);
          dom.drawerBriVal.textContent = pct + "%";
          setRoomBrightness(state.openRoomId, pct);
        };
      })(presetBtns[i]);
    }

    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && state.openRoomId) {
        closeRoomDrawer();
      }
    });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) fetchLights();
    });

    window.addEventListener("focus", fetchLights);
  }

  loadSavedFloor();
  bindEvents();
  fetchLights();
  connectStream();
})();
