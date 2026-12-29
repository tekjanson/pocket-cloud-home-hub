"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const os = require("os");
process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const mqttMod = require("../lib/mqtt-client");
const houseMod = require("../lib/house-model");
const lightsMod = require("../lib/lights-model");
const fpStore = require("../lib/floorplan-store");
const rfMapperMod = require("../lib/rf-mapper");
const bimEngineMod = require("../lib/bim-engine");
const meshPokerMod = require("../lib/mesh-poker");
const googleWifiMod = require("../lib/google-wifi-client");
const configMod = require("../lib/config");
const haClientMod = require("../lib/ha-client");
const { createTourManager } = require("../lib/tour-manager");
const { createFrigateClient } = require("../lib/frigate-client");
const { createCameraPtzClient, extractHostFromProducer } = require("../lib/camera-ptz");
const { createHomeHubApp, parseColorInput } = require("../server");

function runSyntaxChecks() {
  const appRoot = path.resolve(__dirname, "..");
  const files = [
    path.join(appRoot, "server.js"),
    path.join(appRoot, "lib/config.js"),
    path.join(appRoot, "lib/mqtt-client.js"),
    path.join(appRoot, "lib/ha-client.js"),
    path.join(appRoot, "lib/frigate-client.js"),
    path.join(appRoot, "lib/camera-ptz.js"),
    path.join(appRoot, "lib/cluster-client.js"),
    path.join(appRoot, "lib/google-wifi-client.js"),
    path.join(appRoot, "lib/house-model.js"),
    path.join(appRoot, "lib/lights-model.js"),
    path.join(appRoot, "lib/floorplan-store.js"),
    path.join(appRoot, "lib/rf-mapper.js"),
    path.join(appRoot, "lib/bim-engine.js"),
    path.join(appRoot, "lib/zigbee-mesh-bim.js"),
    path.join(appRoot, "lib/mesh-poker.js"),
    path.join(appRoot, "lib/tour-manager.js"),
    path.join(appRoot, "public/rf-scanner.js"),
    path.join(appRoot, "public/lights.js"),
    path.join(appRoot, "public/app.js"),
  ];
  for (const f of files) {
    execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
  }
  const lightsJsSrc = fs.readFileSync(path.join(appRoot, "public/lights.js"), "utf8");
  for (const forbidden of [/\?\./, /\?\?/, /\bcatch\s*\{/, /=>/, /\basync\s+/]) {
    assert(!forbidden.test(lightsJsSrc), `public/lights.js must stay ES5-safe (matched ${forbidden})`);
  }
  const esmViewer = fs.readFileSync(path.join(appRoot, "public/bim-viewer.js"), "utf8");
  execFileSync(process.execPath, ["--input-type=module", "--check"], { input: esmViewer, stdio: ["pipe", "pipe", "pipe"] });
  console.log(`[PASS] Syntax check passed for ${files.length + 1} JS files (incl. ESM bim-viewer.js)`);
}

function runMqttPacketTests() {
  const bigPayload = JSON.stringify(
    Array.from({ length: 1200 }, (_, i) => ({
      friendly_name: `dev_${i}`,
      ieee_address: `0x00${i}`,
      type: "Router",
    }))
  );
  assert(bigPayload.length > 80000, "Payload should exceed 80KB");

  const topic = "zigbee2mqtt/bridge/devices";
  const tb = mqttMod.encodeMqttString(topic);
  const mb = Buffer.from(bigPayload, "utf8");
  const pid = Buffer.from([0x00, 0x2a]);
  const pl = Buffer.concat([tb, pid, mb]);
  const rem = mqttMod.encodeRemainingLength(pl.length);
  const fullPkt = Buffer.concat([Buffer.from([0x32]), rem, pl]);

  const c1 = fullPkt.subarray(0, 1200);
  const c2 = fullPkt.subarray(1200, 45000);
  const c3 = fullPkt.subarray(45000);

  let buf = Buffer.alloc(0);
  buf = Buffer.concat([buf, c1]);
  let res = mqttMod.parsePacketsFromBuffer(buf);
  assert.strictEqual(res.packets.length, 0);
  buf = Buffer.concat([res.remainder, c2]);
  res = mqttMod.parsePacketsFromBuffer(buf);
  assert.strictEqual(res.packets.length, 0);
  buf = Buffer.concat([res.remainder, c3]);
  res = mqttMod.parsePacketsFromBuffer(buf);
  assert.strictEqual(res.packets.length, 1);
  assert.strictEqual(res.packets[0].topic, topic);
  assert.strictEqual(res.packets[0].qos, 1);
  assert.strictEqual(res.packets[0].packetId, 42);
  assert.strictEqual(res.packets[0].message, bigPayload);
  assert.strictEqual(res.remainder.length, 0);

  const puback = mqttMod.buildPubackPacket(42);
  assert.deepStrictEqual(Array.from(puback), [0x40, 0x02, 0x00, 0x2a]);

  // Normalized pocketcloud/v1 media session & event ingestion
  const mq = mqttMod.createMqttClient({ nodeId: "test-hh" });
  mq.handlePublish(
    "pocketcloud/v1/media/sessions/sess_test_1",
    JSON.stringify({
      sessionId: "sess_test_1",
      provider: "disc-caster",
      targetId: "media-box-1",
      targetLabel: "Samsung 32\" TV",
      roomId: "sitting_room",
      state: "playing",
      positionSec: 120,
      durationSec: 4000,
      media: { mediaId: "dvd:test:t1", title: "Test DVD", mediaKind: "video" },
    })
  );
  mq.handlePublish(
    "pocketcloud/v1/events/media/disc-caster/playback_started",
    JSON.stringify({
      v: 1,
      app: "disc-caster",
      domain: "media",
      type: "playback_started",
      actor: "user",
      targetId: "media-box-1",
      summary: "Started Test DVD on Samsung 32\" TV",
    })
  );
  let snap = mq.getSnapshot();
  assert.strictEqual(snap.media.sessions.length, 1);
  assert.strictEqual(snap.media.sessions[0].sessionId, "sess_test_1");
  assert(snap.activity.some((a) => a.source === "disc-caster" && a.summary.includes("Test DVD")));
  // Empty retained payload deletes session
  mq.handlePublish("pocketcloud/v1/media/sessions/sess_test_1", "");
  snap = mq.getSnapshot();
  assert.strictEqual(snap.media.sessions.length, 0);

  // Gamepad node & route MQTT ingestion
  mq.handlePublish(
    "pocketcloud/v1/gamepad/nodes/game-host-1",
    JSON.stringify({ nodeId: "game-host-1", sunshineHost: true, activeTargetId: "game-host-1", receiver: { connected: false } })
  );
  mq.handlePublish(
    "pocketcloud/v1/gamepad/route",
    JSON.stringify({ activeTargetId: "game-host-1", actor: "default" })
  );
  mq.handlePublish(
    "pocketcloud/v1/gamepad/mode",
    JSON.stringify({ mode: "manual", actor: "test" })
  );
  snap = mq.getSnapshot();
  assert.strictEqual(snap.gamepad.nodes.length, 1);
  assert.strictEqual(snap.gamepad.route.activeTargetId, "game-host-1");
  assert.strictEqual(snap.gamepad.mode, "manual");

  console.log("[PASS] MQTT large multi-chunk packet & QoS 1 PUBACK tests passed");
}

function runHouseModelTests() {
  assert.strictEqual(houseMod.resolveRoomIdForName("Bedroom 2 lamp"), "bedroom_2");
  assert.strictEqual(houseMod.resolveRoomIdForName("Garage door plug"), "garage");
  assert.strictEqual(houseMod.resolveRoomIdForName("Kitchen fan light "), "kitchen");
  assert(houseMod.isCriticalDevice("cluster-power"));
  assert(houseMod.isCriticalDevice("freezer-power"));
  assert.strictEqual(houseMod.isCriticalDevice("Foyer light"), null);

  assert.strictEqual(houseMod.computeGarageDoorState(250), "motor_running");
  assert.strictEqual(houseMod.computeGarageDoorState(85), "light_on");
  assert.strictEqual(houseMod.computeGarageDoorState(3.2), "idle");

  const ov = houseMod.buildUnifiedOverview({
    mqtt: {
      connected: true,
      activeHost: "192.0.2.47",
      bridgeState: "online",
      bridgeInfo: { channel: 11 },
      noderedStatus: "online",
      devices: [
        {
          friendlyName: "cluster-power",
          ieee: "0x1",
          type: "Router",
          capabilities: { hasSwitch: true, hasPower: true },
          state: { state: "ON", power: 12.1, energy: 21.4 },
          availability: "online",
        },
        {
          friendlyName: "Remote-1",
          ieee: "0x2",
          type: "EndDevice",
          capabilities: { hasAction: true, hasBattery: true },
          state: { battery: 1, linkquality: 25 },
          availability: "online",
        },
        {
          friendlyName: "Back door lock",
          ieee: "0x3",
          type: "EndDevice",
          capabilities: { hasLock: true },
          state: { lock_state: "unlocked", battery: 90 },
          availability: "online",
        },
        {
          friendlyName: "Garage door lock",
          ieee: "0x4",
          type: "EndDevice",
          capabilities: { hasLock: true },
          state: {},
          availability: "online",
        },
      ],
      groups: [],
      activity: [],
    },
    ha: { reachable: true, authenticated: false, hasToken: false, primaryUrl: "http://192.0.2.26:8123", entityCount: 0, entities: [] },
    frigate: {
      reachable: true,
      version: "0.17.2",
      cameras: [{ name: "bedroom2_cam", cameraFps: 5.1, detectEnabled: false }],
      mqttConfig: { host: "mqtt", port: 1883 },
      detectors: [],
      events: [],
    },
    cluster: { reachable: true, summary: { onlineNodes: 8, totalNodes: 8, powerWatts: 12.1 }, endpoints: {}, nodes: [] },
    config: { energyRateKwh: 0.16, mqttHost: "192.0.2.47", mqttPort: 1883 },
  });

  assert.strictEqual(ov.summary.locksTotal, 2);
  assert.strictEqual(ov.summary.locksLocked, 0);
  assert.strictEqual(ov.summary.locksUnknown, 1);
  assert(ov.diagnostics.some((d) => d.id === "lock-Back door lock"));
  assert(!ov.diagnostics.some((d) => d.id === "lock-Garage door lock"), "Unknown/sleeping lock must not emit false UNLOCKED alert");
  assert.strictEqual(ov.summary.z2mLowBattery, 1);
  assert(ov.diagnostics.some((d) => d.id === "frigate-mqtt-mismatch"));
  assert(ov.diagnostics.some((d) => d.id === "z2m-low-battery"));
  assert(ov.diagnostics.some((d) => d.id === "lock-Back door lock"));
  console.log("[PASS] House model classification & diagnostics tests passed");
}

function runFloorplanStoreTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-fp-test-"));
  const fpPath = path.join(tmpDir, "fp.json");
  try {
    const seed = fpStore.loadFloorplan({ floorplanPath: fpPath });
    assert.strictEqual(seed.items.length, 13);
    assert.strictEqual(seed.items.filter((x) => x.kind === "room").length, 13);
    assert.strictEqual(seed.spreadsheetId, "example-floorplan");
    assert.strictEqual(seed.sheetTitle, "Example Home Floor Plan");

    const builtSeedBim = bimEngineMod.buildBimFromWaymark(seed, { sheetId: seed.spreadsheetId, sheetTitle: seed.sheetTitle });
    assert.strictEqual(builtSeedBim.spaces.filter((s) => s.level === 1).length, 9);
    assert.strictEqual(builtSeedBim.spaces.filter((s) => s.level === 2).length, 4);
    assert.strictEqual(builtSeedBim.spaces.filter((s) => s.level === 0).length, 0);
    assert.strictEqual(builtSeedBim.spaces.filter((s) => s.needsLabel || /^bim_room_/i.test(s.roomId || "")).length, 0);
    assert.strictEqual(builtSeedBim.levels.length, 2);

    const syntheticFp = {
      spreadsheetId: "synthetic-bim-fp",
      sheetTitle: "Synthetic Multi-Floor Plan",
      items: [
        { id: "r1", floor: 1, kind: "room", label: "Sitting Room", roomId: "sitting_room", x: 100, y: 100, width: 200, height: 150 },
        { id: "r2", floor: 2, kind: "room", label: "Bedroom", roomId: "bedroom", x: 100, y: 100, width: 200, height: 150 },
        { id: "w1", floor: 1, kind: "wall", x: 100, y: 100, x2: 300, y2: 100 },
        { id: "w2", floor: 1, kind: "wall", x: 100, y: 100, x2: 100, y2: 100 }, // degenerate zero-length wall
        { id: "win1", floor: 1, kind: "fixture", type: "Window", x: 160, y: 100, width: 30, height: 6, angle: 0 },
        { id: "door1", floor: 1, kind: "fixture", type: "Door", x: 220, y: 100, width: 30, height: 6, angle: 0 },
      ],
    };
    const builtSyntheticBim = bimEngineMod.buildBimFromWaymark(syntheticFp, { sheetId: syntheticFp.spreadsheetId, sheetTitle: syntheticFp.sheetTitle });
    assert.strictEqual(builtSyntheticBim.openings.filter((o) => o.kind === "window").length, 1);
    assert.strictEqual(builtSyntheticBim.openings.filter((o) => o.kind === "door").length, 1);
    assert(
      builtSyntheticBim.walls.every((w) => Math.hypot(w.x2Ft - w.x1Ft, w.y2Ft - w.y1Ft) >= 0.25),
      "Degenerate zero-length walls must be filtered from BIM"
    );

    assert.deepStrictEqual(fpStore.parseDeviceTagFromNotes("Floor:1 | z2m:Foyer light"), { source: "z2m", id: "Foyer light" });
    assert.deepStrictEqual(fpStore.parseDeviceTagFromNotes("Floor:2; frigate:bedroom2_cam"), { source: "frigate", id: "bedroom2_cam" });

    const up = fpStore.upsertDeviceMarker(
      {
        floor: 1,
        kind: "electrical",
        type: "Light",
        label: "Foyer Ceiling",
        x: 615,
        y: 115,
        deviceRef: { source: "z2m", id: "Foyer light" },
      },
      { floorplanPath: fpPath }
    );
    assert.strictEqual(up.created, true);
    assert.strictEqual(up.floorplan.items.length, 14);
    assert(up.item.notes.includes("z2m:Foyer light"));

    const payload = fpStore.buildWaymarkSheetPayload(up.floorplan);
    assert.strictEqual(payload.stateRows[0][0], "Waymark Floor Plan State v1");
    assert(payload.stateRows.length >= 2);
    assert.strictEqual(payload.sheet1Rows[0][0], "Type");
    assert.strictEqual(payload.sheet1Rows.length, 15);

    console.log("[PASS] Floorplan store & Waymark payload tests passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runHttpIntegrationTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-int-test-"));
  const tmpCfg = path.join(tmpDir, "cfg.json");
  const tmpFp = path.join(tmpDir, "fp.json");
  const tmpTours = path.join(tmpDir, "tours");
  const tmpStorage = path.join(tmpDir, "storage");

  let sentMediaCmds = [];
  let sentGamepadCmds = [];
  const fakeMqtt = {
    start() {},
    stop() {},
    on() {},
    off() {},
    updateHost() {},
    setZ2m(t, p) {
      return { ok: true, topic: `zigbee2mqtt/${t}/set`, payload: JSON.stringify(p) };
    },
    bridgeRequest(e, p) {
      return { ok: true, endpoint: e, payload: p };
    },
    requestNetworkMap() {
      return { ok: true };
    },
    sendMediaCommand(cmd) {
      sentMediaCmds.push(cmd);
      return { ok: true, topic: `pocketcloud/v1/cmd/media/${cmd.scope}/${cmd.action}`, payload: JSON.stringify(cmd.params || {}) };
    },
    sendGamepadCommand(cmd) {
      sentGamepadCmds.push(cmd);
      return { ok: true, topic: `pocketcloud/v1/cmd/gamepad/${cmd.action}`, payload: JSON.stringify(cmd.params || {}) };
    },
    getSnapshot() {
      return {
        connected: true,
        activeHost: "192.0.2.47",
        port: 1883,
        bridgeState: "online",
        bridgeInfo: { channel: 11 },
        noderedStatus: "online",
        messageCount: 10,
        devices: [
          {
            friendlyName: "cluster-power",
            ieee: "0x1",
            type: "Router",
            capabilities: { hasSwitch: true, hasPower: true },
            state: { state: "ON", power: 12.0 },
            availability: "online",
          },
          {
            friendlyName: "Foyer light",
            ieee: "0x2",
            type: "EndDevice",
            capabilities: { hasLight: true, hasBrightness: true },
            state: { state: "OFF", brightness: 200 },
            availability: "online",
          },
        ],
        groups: [],
        gamepad: {
          route: { activeTargetId: "game-host-1", actor: "default" },
          nodes: [{ nodeId: "game-host-1", sunshineHost: true, activeTargetId: "game-host-1" }],
        },
        activity: [],
      };
    },
  };
  const noopClient = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() {
      return { reachable: false, authenticated: false, hasToken: false, entityCount: 0, entities: [], cameras: [], summary: { onlineNodes: 8, totalNodes: 8 }, nodes: [] };
    },
  };

  const { saveConfig } = require("../lib/config");
  saveConfig({ haToken: "super-secret-ha-token-9999" }, tmpCfg);

  const appWithSecret = createHomeHubApp({
    port: 0,
    configPath: tmpCfg,
    floorplanPath: tmpFp,
    toursDir: tmpTours,
    localTourStorageDir: tmpStorage,
    rfMapPath: path.join(tmpDir, "rf-map.json"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    mqttClient: fakeMqtt,
    haClient: noopClient,
    frigateClient: noopClient,
    clusterClient: noopClient,
  });

  const addr = await appWithSecret.start();
  const base = `http://127.0.0.1:${addr.port}/home-hub`;

  try {
    const hRes = await fetch(`${base}/api/health`);
    assert.strictEqual(hRes.status, 200);
    const hData = await hRes.json();
    assert.strictEqual(hData.ok, true);
    const expectedPkgVer = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;
    assert.strictEqual(hData.version, expectedPkgVer);
    assert.strictEqual(hData.mqtt.devices, 2);

    const idxRes = await fetch(`${base}/`);
    assert.strictEqual(idxRes.status, 200);
    const idxHtml = await idxRes.text();
    assert(idxHtml.includes("btnWallMode"), "index.html should include Wall mode button");
    assert(idxHtml.includes("wallDimOverlay"), "index.html should include wall dim overlay");

    const manRes = await fetch(`${base}/manifest.json`);
    assert.strictEqual(manRes.status, 200);
    const manJson = await manRes.json();
    assert.strictEqual(manJson.display, "standalone");

    const iconRes = await fetch(`${base}/icon.svg`);
    assert.strictEqual(iconRes.status, 200);

    const cfgRes = await fetch(`${base}/api/config`);
    assert.strictEqual(cfgRes.status, 200);
    const cfgRaw = await cfgRes.text();
    assert(!cfgRaw.includes("super-secret-ha-token-9999"), "HA token must never leak in /api/config");

    // Changing haUrl with testHa must NOT forward the saved haToken to an external URL
    let capturedAuthHeader = null;
    const probeSrv = require("http").createServer((req, res) => {
      capturedAuthHeader = req.headers.authorization || "";
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end("{}");
    });
    await new Promise((r) => probeSrv.listen(0, "127.0.0.1", r));
    try {
      const probePort = probeSrv.address().port;
      await fetch(`${base}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ testHa: true, testOnly: true, haUrl: `http://127.0.0.1:${probePort}` }),
      });
      assert.ok(!String(capturedAuthHeader || "").includes("super-secret-ha-token-9999"), "Changing haUrl must not forward saved haToken");
    } finally {
      await new Promise((r) => probeSrv.close(r));
    }

    // Floorplan endpoints
    const fpRes = await fetch(`${base}/api/floorplan`);
    assert.strictEqual(fpRes.status, 200);
    const fpData = await fpRes.json();
    assert.strictEqual(fpData.floorplan.items.length, 13);
    assert.strictEqual(fpData.floorplan.unplacedDevices.length, 2);

    // Tour session lifecycle + multi-chunk binary video upload + extraction + apply
    const createRes = await fetch(`${base}/api/tour/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "First Floor Test Tour", floor: 1, recordMqtt: true }),
    });
    assert.strictEqual(createRes.status, 201);
    const { session } = await createRes.json();
    assert.strictEqual(session.mqttRecording, true);

    appWithSecret.tourManager.recordMqttEvent({
      device: "Foyer light",
      state: { state: "ON" },
      topic: "zigbee2mqtt/Foyer light",
    });

    // Multi-chunk binary upload (2 chunks)
    const part1 = Buffer.from("VIDEO_PART_1_HEADER_");
    const part2 = Buffer.from("VIDEO_PART_2_PAYLOAD");
    const c1Res = await fetch(`${base}/api/tour/sessions/${session.id}/upload-chunk?uploadId=up1&filename=tour.mp4&kind=video&chunkIndex=0&totalChunks=2`, {
      method: "POST",
      body: part1,
    });
    assert.strictEqual(c1Res.status, 200);
    const c2Res = await fetch(`${base}/api/tour/sessions/${session.id}/upload-chunk?uploadId=up1&filename=tour.mp4&kind=video&chunkIndex=1&totalChunks=2`, {
      method: "POST",
      body: part2,
    });
    assert.strictEqual(c2Res.status, 200);

    const compRes = await fetch(`${base}/api/tour/sessions/${session.id}/upload-complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uploadId: "up1", filename: "tour.mp4", kind: "video", totalChunks: 2 }),
    });
    assert.strictEqual(compRes.status, 200);
    const compJson = await compRes.json();
    assert.strictEqual(compJson.entry.sizeBytes, part1.length + part2.length);
    const reassembled = fs.readFileSync(compJson.entry.remoteAbsPath, "utf8");
    assert.strictEqual(reassembled, "VIDEO_PART_1_HEADER_VIDEO_PART_2_PAYLOAD");

    // Keyframe single-chunk upload
    const frRes = await fetch(`${base}/api/tour/sessions/${session.id}/upload-chunk?uploadId=fr1&filename=f1.jpg&kind=frame&chunkIndex=0&totalChunks=1&frameTimeSec=3.5`, {
      method: "POST",
      body: Buffer.from("FAKEJPEG"),
    });
    assert.strictEqual(frRes.status, 200);

    // Extraction save + apply
    const extRes = await fetch(`${base}/api/tour/sessions/${session.id}/extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        summary: "Mapped Foyer light from video tour",
        floor: 1,
        rooms: [],
        placements: [
          {
            id: "fp-foyer-light-1",
            floor: 1,
            kind: "electrical",
            type: "Light",
            label: "Foyer light",
            x: 615,
            y: 110,
            deviceRef: { source: "z2m", id: "Foyer light" },
            confidence: 0.98,
            timestampSec: 3.5,
            evidence: "Turned on Foyer light at +3.5s",
          },
        ],
      }),
    });
    assert.strictEqual(extRes.status, 200);

    const applyRes = await fetch(`${base}/api/tour/sessions/${session.id}/apply`, { method: "POST" });
    assert.strictEqual(applyRes.status, 200);
    const applyJson = await applyRes.json();
    assert.strictEqual(applyJson.floorplan.items.length, 14);
    assert.strictEqual(applyJson.floorplan.placedCount, 1);
    assert.strictEqual(applyJson.floorplan.unplacedDevices.length, 1);

    // Verify critical device protection still works
    const critRes = await fetch(`${base}/api/z2m/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "cluster-power", payload: { state: "OFF" } }),
    });
    assert.strictEqual(critRes.status, 409);

    // Verify generic MQTT-backed media control endpoint
    const medRes = await fetch(`${base}/api/media/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "sess_1", action: "pause" }),
    });
    assert.strictEqual(medRes.status, 200);
    assert.strictEqual(sentMediaCmds.length, 1);
    assert.strictEqual(sentMediaCmds[0].scope, "session/sess_1");
    assert.strictEqual(sentMediaCmds[0].action, "pause");

    // Verify gamepad GET & POST /api/gamepad/route
    const gpGetRes = await fetch(`${base}/api/gamepad`);
    assert.strictEqual(gpGetRes.status, 200);
    const gpGetJson = await gpGetRes.json();
    assert.strictEqual(gpGetJson.gamepad.route.activeTargetId, "game-host-1");

    const gpPostRes = await fetch(`${base}/api/gamepad/route`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: "media-box-2" }),
    });
    assert.strictEqual(gpPostRes.status, 200);
    assert.strictEqual(sentGamepadCmds.length, 1);
    assert.strictEqual(sentGamepadCmds[0].params.targetId, "media-box-2");

    const gpModeRes = await fetch(`${base}/api/gamepad/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "manual" }),
    });
    assert.strictEqual(gpModeRes.status, 200);
    assert.strictEqual(sentGamepadCmds.length, 2);
    assert.strictEqual(sentGamepadCmds[1].action, "mode");
    assert.strictEqual(sentGamepadCmds[1].params.mode, "manual");

    console.log("[PASS] HTTP integration, floorplan & multi-chunk tour upload tests passed");
  } finally {
    await appWithSecret.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runRfMapperTests() {
  const parsed = rfMapperMod.parseZigbeeNetworkMap({
    data: {
      value: {
        nodes: [
          { ieeeAddr: "0x0011223344556601", friendlyName: "Coordinator", type: "Coordinator", networkAddress: 0 },
          { ieeeAddr: "0x0011223344556602", friendlyName: "Foyer light", type: "Router", networkAddress: 1001 },
          { ieeeAddr: "0x0011223344556603", friendlyName: "Hallway sensor", type: "EndDevice", networkAddress: 1002 },
        ],
        links: [
          { source: { ieeeAddr: "0x0011223344556601" }, target: { ieeeAddr: "0x0011223344556602" }, linkquality: 185 },
          { source: { ieeeAddr: "0x0011223344556602" }, target: { ieeeAddr: "0x0011223344556603" }, linkquality: 152 },
          { source: { ieeeAddr: "0x0011223344556602" }, target: { ieeeAddr: "0x0011223344556601" }, linkquality: 42 },
        ],
      },
    },
  });
  assert(parsed && parsed.nodeCount === 3);
  assert.strictEqual(parsed.routerCount, 1);
  assert.strictEqual(parsed.linkCount, 3);
  assert.strictEqual(parsed.weakLinks.length, 1);

  const floorplan = {
    items: [
      { id: "r1", floor: 1, kind: "room", label: "Foyer", x: 100, y: 100, width: 200, height: 150 },
      {
        id: "d1",
        floor: 1,
        kind: "device",
        label: "Foyer light",
        x: 150,
        y: 140,
        liveDevice: { name: "Foyer light", ieee: "0x0011223344556602", state: { linkquality: 190 } },
      },
    ],
    unplacedDevices: [
      { id: "Hallway sensor", source: "z2m", name: "Hallway sensor", ieee: "0x0011223344556603", category: "sensor" },
    ],
  };

  const samples = [
    {
      id: "s1",
      floor: 1,
      x: 140,
      y: 145,
      roomLabel: "Foyer",
      roomId: "foyer",
      usbRadio: { lqi: 195, rssiDbm: -48, beacons: [{ panId: "0x1a62", channel: 15, lqi: 195, rssiDbm: -48 }] },
      zigbeeLqi: { "Foyer light": 195, "Kitchen plug": 90 },
    },
    {
      id: "s2",
      floor: 1,
      x: 420,
      y: 340,
      roomLabel: "Kitchen",
      roomId: "kitchen",
      usbRadio: { lqi: 82, rssiDbm: -78, beacons: [{ panId: "0x1a62", channel: 15, lqi: 82, rssiDbm: -78 }] },
      zigbeeLqi: { "Foyer light": 70, "Kitchen plug": 210 },
    },
  ];

  const hm = rfMapperMod.computeFloorHeatmap(1, samples, floorplan, null);
  assert.strictEqual(hm.floor, 1);
  assert(hm.cells.length > 0);
  assert(hm.pointCount >= 2);

  const loc = rfMapperMod.localizeReading(
    {
      floorHint: 1,
      usbRadio: { lqi: 190, rssiDbm: -50, beacons: [{ panId: "0x1a62", channel: 15, lqi: 190, rssiDbm: -50 }] },
      zigbeeLqi: { "Foyer light": 192, "Kitchen plug": 88 },
    },
    samples,
    floorplan
  );
  assert.strictEqual(loc.ok, true);
  assert.strictEqual(loc.floor, 1);
  assert(Math.hypot(loc.x - 140, loc.y - 145) < 40, `Expected localized near (140,145), got (${loc.x},${loc.y})`);
  assert(loc.confidence > 0.5);

  const est = rfMapperMod.estimateUnplacedDevices(floorplan, { house: { floors: [] } }, parsed, samples);
  assert.strictEqual(est.count, 1);
  assert.strictEqual(est.estimates[0].name, "Hallway sensor");
  assert.strictEqual(est.estimates[0].neighborCount, 1);
  assert(Math.hypot(est.estimates[0].x - 150, est.estimates[0].y - 140) <= 35);

  console.log("[PASS] RF Mapper unit tests (networkmap, heatmap, k-NN localizer, unplaced estimate) passed");
}

async function runRfHttpIntegrationTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-rf-int-"));
  const tmpCfg = path.join(tmpDir, "cfg.json");
  const tmpFp = path.join(tmpDir, "fp.json");
  const tmpTours = path.join(tmpDir, "tours");
  const tmpStorage = path.join(tmpDir, "storage");
  const tmpRfMap = path.join(tmpDir, "rf-map.json");
  fs.writeFileSync(tmpCfg, JSON.stringify({ energyRateKwh: 0.16, mqttHost: "127.0.0.1", mqttPort: 1883 }));

  const noop = {
    start() {},
    stop() {},
    on() {},
    off() {},
    updateHost() {},
    updateUrl() {},
    updateConfig() {},
    getSnapshot() {
      return {
        reachable: true,
        authenticated: false,
        devices: {
          "Foyer light": { name: "Foyer light", source: "z2m", ieee: "0x0011223344556602", state: { linkquality: 188 } },
        },
        groups: {},
        entities: [],
        cameras: [],
        events: [],
        nodes: [],
        endpoints: {},
        summary: { onlineNodes: 1, totalNodes: 1, powerWatts: 0 },
        networkMap: null,
      };
    },
    requestNetworkMap() {
      return { ok: true };
    },
  };

  const rfApp = createHomeHubApp({
    port: 0,
    configPath: tmpCfg,
    floorplanPath: tmpFp,
    toursDir: tmpTours,
    localTourStorageDir: tmpStorage,
    rfMapPath: tmpRfMap,
    bimPath: path.join(tmpDir, "bim.json"),
    keyframesDir: path.join(tmpDir, "kf"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    mqttClient: noop,
    haClient: noop,
    frigateClient: noop,
    clusterClient: noop,
  });

  try {
    const info = await rfApp.start();
    const port = typeof info === "number" ? info : (info && info.port) || rfApp.server.address().port;
    const base = `http://127.0.0.1:${port}/home-hub`;

    // Create a tour session to attach an RF sample to
    const tRes = await fetch(`${base}/api/tour/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "RF Walk Tour", floor: 1 }),
    });
    assert.strictEqual(tRes.status, 201);
    const tData = await tRes.json();
    const tourSessionId = tData.session.id;

    // 1. USB telemetry ingest
    const usbRes = await fetch(`${base}/api/rf-map/usb-telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        portLabel: "ZBDongle-E (/dev/ttyACM0)",
        panId: "0x1a62",
        channel: 15,
        lqi: 182,
        rssiDbm: -53,
        beacons: [{ panId: "0x1a62", channel: 15, lqi: 182, rssiDbm: -53 }],
      }),
    });
    assert.strictEqual(usbRes.status, 200);
    const usbBody = await usbRes.json();
    assert.strictEqual(usbBody.ok, true);

    // 2. Record RF walk sample linked to tourSessionId
    const sRes = await fetch(`${base}/api/rf-map/sample`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        floor: 1,
        x: 615,
        y: 115,
        headingDeg: 90,
        steps: 12,
        tourSessionId,
        zigbeeLqi: { "Foyer light": 190 },
      }),
    });
    assert.strictEqual(sRes.status, 201);
    const sBody = await sRes.json();
    assert.strictEqual(sBody.ok, true);
    assert.strictEqual(sBody.added[0].tourSessionId, tourSessionId);

    // 3. Read RF map state
    const mapRes = await fetch(`${base}/api/rf-map?floor=1`);
    assert.strictEqual(mapRes.status, 200);
    const mapBody = await mapRes.json();
    assert.strictEqual(mapBody.rfMap.stats.sampleCount, 1);
    assert(mapBody.rfMap.heatmaps && mapBody.rfMap.heatmaps["1"] && Array.isArray(mapBody.rfMap.heatmaps["1"].cells));

    // 4. Localize live reading
    const locRes = await fetch(`${base}/api/rf-map/localize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        floorHint: 1,
        zigbeeLqi: { "Foyer light": 188 },
        usbRadio: { lqi: 180, rssiDbm: -54 },
      }),
    });
    assert.strictEqual(locRes.status, 200);
    const locBody = await locRes.json();
    assert.strictEqual(locBody.ok, true);
    assert.strictEqual(locBody.floor, 1);

    // 5. Estimate unplaced devices
    const estRes = await fetch(`${base}/api/rf-map/estimate-devices`);
    assert.strictEqual(estRes.status, 200);
    const estBody = await estRes.json();
    assert(typeof estBody.count === "number");

    // 6. Clear walk samples
    const delRes = await fetch(`${base}/api/rf-map/samples`, { method: "DELETE" });
    assert.strictEqual(delRes.status, 200);
    const mapAfter = await (await fetch(`${base}/api/rf-map`)).json();
    assert.strictEqual(mapAfter.rfMap.stats.sampleCount, 0);

    console.log("[PASS] RF Mapper HTTP API integration tests passed");
  } finally {
    await rfApp.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runMeshPokerTests() {
  const snap = {
    bridgeInfo: { coordinator: { ieee_address: "0x00124b0000000001" } },
    devices: [
      { friendlyName: "Foyer light", ieee: "0x0011223344550011", networkAddress: 0x1234, type: "Router", category: "light", availability: "online" },
      { friendlyName: "cluster-power", ieee: "0x0011223344550012", networkAddress: 0x2222, type: "Router", category: "switch", availability: "online" },
      { friendlyName: "freezer-power", ieee: "0x0011223344550013", networkAddress: 0x3333, type: "Router", category: "switch", availability: "online" },
      { friendlyName: "workstation-power", ieee: "0x0011223344550015", networkAddress: 0x5555, type: "Router", category: "switch", availability: "online" },
    ],
  };
  const dir = meshPokerMod.buildAddressDirectory(snap, null);
  const resolved = meshPokerMod.resolveRadioFrame({ t: "rx", pan: "0x1a62", src: "0x1234", dst: "0x0000", rssi: -55, lqi: 210, ch: 11 }, dir);
  assert.strictEqual(resolved.resolvedName, "Foyer light");
  assert.strictEqual(resolved.resolvedDstName, "Coordinator");

  const targets = meshPokerMod.selectSafePokeTargets({ mqttSnapshot: snap });
  const targetNames = targets.map((t) => t.name);
  assert(targetNames.includes("Foyer light"));
  assert(!targetNames.includes("cluster-power"));
  assert(!targetNames.includes("freezer-power"));
  assert(!targetNames.includes("workstation-power"));

  const sentGets = [];
  const sentSets = [];
  const fakeMqtt = {
    getSnapshot: () => snap,
    getZ2m(name, pl) { sentGets.push({ name, pl }); return { ok: true }; },
    setZ2m(name, pl) { sentSets.push({ name, pl }); return { ok: true }; },
  };
  const pokeOut = await meshPokerMod.pokeNetwork({ mode: "z2m", mqttClient: fakeMqtt });
  assert.strictEqual(pokeOut.z2mPoked.length, 1);
  assert.strictEqual(pokeOut.z2mPoked[0].name, "Foyer light");
  assert.strictEqual(sentGets.length, 1);
  assert.strictEqual(sentSets.length, 0);
  console.log("[PASS] Mesh Poker resolution & critical-plug safety tests passed");
}

function runBimEngineTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-bim-test-"));
  try {
    const bimPath = path.join(tmpDir, "bim.json");
    const keyframesDir = path.join(tmpDir, "kf");
    const mapsDir = path.join(tmpDir, "maps");
    const seedFp = {
      spreadsheetId: "sheet-main",
      sheetTitle: "Main House",
      items: [
        { id: "r1", floor: 1, kind: "room", label: "Living", x: 100, y: 100, width: 300, height: 200 },
        { id: "d-known", floor: 1, kind: "electrical", label: "Living Lamp", x: 250, y: 200, deviceRef: { source: "z2m", id: "Living Lamp" } },
      ],
    };
    const eng = bimEngineMod.createBimEngine({ bimPath, keyframesDir, mapsDir, seedFloorplan: seedFp });
    let view = eng.getFullView();
    assert.strictEqual(view.spaces.length, 1);
    assert.strictEqual(view.walls.length, 4);
    assert.strictEqual(view.devices.length, 1);

    // Merge extra room from a 2nd Waymark sheet
    eng.importWaymarkState({
      spreadsheetId: "sheet-2",
      sheetTitle: "Sitting Room Floorplan",
      items: [{ id: "r2", floor: 1, kind: "room", label: "Sitting Room", x: 400, y: 100, width: 200, height: 200 }],
    }, { mergeMode: "merge" });
    view = eng.getFullView();
    assert.strictEqual(view.spaces.length, 2);
    assert.strictEqual(view.sheets.length, 2);

    // Simulate 3 walk samples around an unplaced device truly located at (48 ft, 18 ft) + blocked readings across wall for known Living Lamp at (25, 20)
    const dir = meshPokerMod.buildAddressDirectory({
      devices: [
        { friendlyName: "Living Lamp", networkAddress: 0x1010, type: "Router" },
        { friendlyName: "Sitting Bulb", networkAddress: 0x2020, type: "Router" },
      ],
    });
    const walkPoints = [
      { xFt: 48, yFt: 15, sittingRssi: -46, livingRssi: -74 }, // crosses wall to Living Lamp at (25, 20)
      { xFt: 45, yFt: 20, sittingRssi: -47, livingRssi: -73 },
      { xFt: 52, yFt: 19, sittingRssi: -49, livingRssi: -76 },
    ];
    for (const wp of walkPoints) {
      eng.ingestWalkPacket({
        xFt: wp.xFt,
        yFt: wp.yFt,
        pdr: { floor: 1, x: wp.xFt * 10, y: wp.yFt * 10 },
        radioFrames: [
          { t: "rx", ch: 11, rssi: wp.sittingRssi, lqi: 210, src: "0x2020" },
          { t: "rx", ch: 11, rssi: wp.livingRssi, lqi: 130, src: "0x1010" },
        ],
      }, { directory: dir });
    }

    const rec = eng.recompute(null);
    const sittingDev = rec.devices.find((d) => d.name === "Sitting Bulb");
    assert(sittingDev, "Sitting Bulb should be localized into BIM devices");
    assert(Math.hypot(sittingDev.xFt - 48, sittingDev.yFt - 18) < 8.0, `Expected Sitting Bulb near (48,18), got (${sittingDev.xFt},${sittingDev.yFt})`);
    assert(rec.diffs.some((d) => d.deviceName === "Sitting Bulb" && d.kind === "device_add"));

    // Cross-wall attenuation should have been measured for wall x=40 separating (48,18) and (25,20)
    const middleWall = rec.walls.find((w) => Math.abs(w.x1Ft - 40) < 0.5 && Math.abs(w.x2Ft - 40) < 0.5);
    assert(middleWall && middleWall.rfSamples > 0, "Shared/crossing wall should record cross-wall RF samples");

    const ifc = eng.exportIfc4();
    assert(ifc.startsWith("ISO-10303-21;"));
    assert(ifc.includes("FILE_SCHEMA(('IFC4'));"));
    assert(ifc.includes("IFCWALLSTANDARDCASE("));
    assert(ifc.includes("IFCSPACE("));
    assert(ifc.includes("IFCDISTRIBUTIONELEMENT("));
    assert(ifc.trim().endsWith("END-ISO-10303-21;"));

    const wmOut = eng.exportWaymarkPayload();
    assert(wmOut.floorplan && Array.isArray(wmOut.floorplan.items));
    assert(wmOut.sheetPayload && Array.isArray(wmOut.sheetPayload.stateRows));

    // L-shaped polygon room round-trip in BIM engine
    const polyBim = bimEngineMod.buildBimFromWaymark({
      spreadsheetId: "sheet-poly",
      sheetTitle: "Polygon House",
      items: [
        {
          id: "poly-1",
          floor: 1,
          kind: "room",
          type: "Room",
          label: "L Living",
          points: [
            { x: 100, y: 100 },
            { x: 300, y: 100 },
            { x: 300, y: 200 },
            { x: 200, y: 200 },
            { x: 200, y: 300 },
            { x: 100, y: 300 },
          ],
        },
      ],
    });
    assert.strictEqual(polyBim.spaces.length, 1);
    assert.strictEqual(polyBim.spaces[0].areaSqFt, 300);
    assert.strictEqual(polyBim.spaces[0].polygon.length, 6);
    assert.strictEqual(polyBim.walls.length, 6);
    const polyExport = bimEngineMod.exportBimToWaymarkPayload(polyBim);
    const exportedPolyRoom = polyExport.floorplan.items.find((it) => it.id === "poly-1");
    assert(exportedPolyRoom && Array.isArray(exportedPolyRoom.points) && exportedPolyRoom.points.length === 6);

    // Verify false-positive RF & cross-floor alignment gates on a fresh ground-truth sheet replace
    const gtSeed = fpStore.loadFloorplan({ floorplanPath: path.join(tmpDir, "missing-gt.json") });
    eng.importVacuumMap({
      floor: 1,
      provider: "roborock",
      label: "Legacy Stale",
      mapImageBase64: Buffer.from("FAKEPNG").toString("base64"),
      rooms: [{ xFt: 0, yFt: 0, widthFt: 20, heightFt: 20 }],
      walls: [],
    }, { mergeMode: "merge" });
    assert.strictEqual(Object.keys(eng.getFullView().floorMaps || {}).length, 1);
    const gtReplaced = eng.importWaymarkState(gtSeed, { sheetId: gtSeed.spreadsheetId, sheetTitle: gtSeed.sheetTitle, mergeMode: "replace" });
    assert.strictEqual(gtReplaced.coordFrameSheetId, gtSeed.spreadsheetId, "Replace sets active coordFrameSheetId");
    assert.strictEqual(Object.keys(gtReplaced.floorMaps || {}).length, 0, "Replace purges legacy unaligned floorMaps");
    assert.strictEqual(gtReplaced.observations.length, 0, "Replace purges stale single-point observations");
    assert.strictEqual(gtReplaced.alignment.status, "aligned", "Clean ground-truth import passes alignment gate");
    assert(gtReplaced.walls.some((w) => w.level === 1 && w.isExterior === true), "Ground-truth outer walls classified as exterior");
    assert(gtReplaced.walls.some((w) => w.level === 1 && w.isExterior === false), "Ground-truth shared interior walls classified as interior");

    // Single-point stationary RF samples must be rejected rather than pinning false locations
    const dir2 = meshPokerMod.buildAddressDirectory({
      devices: [
        { friendlyName: "Stationary Bulb", networkAddress: 0x3030, type: "Router" },
        { friendlyName: "Master bedroom bedside", networkAddress: 0x4040, type: "Router" },
      ],
    });
    for (let k = 0; k < 4; k++) {
      eng.ingestWalkPacket({
        xFt: 20,
        yFt: 20,
        pdr: { floor: 1, x: 200, y: 200 },
        radioFrames: [{ t: "rx", ch: 11, rssi: -55, lqi: 180, src: "0x3030" }],
      }, { directory: dir2 });
    }
    const stationaryRec = eng.recompute(null);
    assert(!stationaryRec.devices.some((d) => d.name === "Stationary Bulb"), "Stationary single-point RF must not invent 3D coordinates");
    assert(stationaryRec.rejectedPlacements.some((r) => r.deviceName === "Stationary Bulb" && r.reason === "insufficient_rf_baseline"));

    // Cross-floor house-model gate: upstairs Master bedroom bedside heard on Floor 1 across 3 points must be rejected from Floor 1
    for (const pt of [[18, 18], [30, 22], [44, 30]]) {
      eng.ingestWalkPacket({
        xFt: pt[0],
        yFt: pt[1],
        pdr: { floor: 1, x: pt[0] * 10, y: pt[1] * 10 },
        radioFrames: [{ t: "rx", ch: 11, rssi: -68, lqi: 140, src: "0x4040" }],
      }, { directory: dir2 });
    }
    const crossFloorRec = eng.recompute(null);
    assert(!crossFloorRec.devices.some((d) => d.name === "Master bedroom bedside" && d.level === 1), "Upstairs device must never be pinned to Floor 1");
    assert(crossFloorRec.rejectedPlacements.some((r) => r.deviceName === "Master bedroom bedside" && r.reason === "floor_mismatch"));

    console.log("[PASS] BIM Engine unit tests (Waymark fusion, trilateration, wall RF loss, alignment gates, IFC 4) passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runBimHttpIntegrationTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-bim-int-"));
  const tmpCfg = path.join(tmpDir, "cfg.json");
  const tmpFp = path.join(tmpDir, "fp.json");
  const tmpTours = path.join(tmpDir, "tours");
  const tmpStorage = path.join(tmpDir, "storage");
  const tmpRfMap = path.join(tmpDir, "rf-map.json");
  const tmpBim = path.join(tmpDir, "bim.json");
  const tmpKf = path.join(tmpDir, "kf");
  const tmpMaps = path.join(tmpDir, "maps");
  fs.writeFileSync(tmpCfg, JSON.stringify({ energyRateKwh: 0.16, mqttHost: "127.0.0.1", mqttPort: 1883 }));

  const getCalls = [];
  const noop = {
    start() {}, stop() {}, on() {}, off() {}, updateHost() {}, updateUrl() {}, updateConfig() {},
    getSnapshot() {
      return {
        reachable: true,
        authenticated: false,
        devices: [
          { friendlyName: "Foyer light", ieee: "0x0011223344556602", networkAddress: 0x3344, type: "Router", availability: "online" },
        ],
        groups: [], entities: [], cameras: [], events: [], nodes: [], endpoints: {},
        summary: { onlineNodes: 1, totalNodes: 1, powerWatts: 0 },
        networkMap: null,
      };
    },
    getZ2m(name, pl) { getCalls.push({ name, pl }); return { ok: true }; },
    requestNetworkMap() { return { ok: true }; },
  };

  const bimApp = createHomeHubApp({
    port: 0,
    configPath: tmpCfg,
    floorplanPath: tmpFp,
    toursDir: tmpTours,
    localTourStorageDir: tmpStorage,
    rfMapPath: tmpRfMap,
    bimPath: tmpBim,
    keyframesDir: tmpKf,
    mapsDir: tmpMaps,
    basePath: "/home-hub",
    disableWifiPolling: true,
    skipReplication: true,
    mqttClient: noop,
    haClient: noop,
    frigateClient: noop,
    clusterClient: noop,
  });

  try {
    const info = await bimApp.start();
    const port = typeof info === "number" ? info : (info && info.port) || bimApp.server.address().port;
    const base = `http://127.0.0.1:${port}/home-hub`;

    const b1 = await fetch(`${base}/api/bim`);
    assert.strictEqual(b1.status, 200);
    const b1j = await b1.json();
    assert(b1j.bim.stats.spaceCount >= 1);

    const ingRes = await fetch(`${base}/api/bim/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nodeId: "node-android-2",
        pdr: { floor: 1, x: 615, y: 115, walkSteps: 5 },
        edSpectrum: { "11": -71, "15": -84 },
        radioFrames: [{ t: "rx", ch: 11, rssi: -49, lqi: 220, src: "0x3344" }],
      }),
    });
    assert.strictEqual(ingRes.status, 200);
    const ingJson = await ingRes.json();
    assert.strictEqual(ingJson.resolvedFrames[0].resolvedName, "Foyer light");

    const kfRes = await fetch(`${base}/api/bim/keyframe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nodeId: "node-android-2",
        tag: "wall",
        pose: { headingDeg: 90, pitchDeg: 0 },
        pdr: { floor: 1, x: 615, y: 115 },
        jpegBase64: Buffer.from("fake-jpeg-data").toString("base64"),
      }),
    });
    assert.strictEqual(kfRes.status, 201);
    const kfJson = await kfRes.json();
    const imgRes = await fetch(`${base}/${kfJson.keyframe.imageUrl}`);
    assert.strictEqual(imgRes.status, 200);

    const pokeRes = await fetch(`${base}/api/bim/poke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "z2m", targetDevices: ["Foyer light"] }),
    });
    assert.strictEqual(pokeRes.status, 200);
    assert.strictEqual(getCalls.length, 1);

    const recRes = await fetch(`${base}/api/bim/recompute`, { method: "POST" });
    assert.strictEqual(recRes.status, 200);

    const syncRes = await fetch(`${base}/api/bim/sync-waymark`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.strictEqual(syncRes.status, 200);

    // Import Floor 1 Roborock map with PNG raster underlay + walls + rooms + dock
    const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const f1Res = await fetch(`${base}/api/bim/import-vacuum`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        floor: 1,
        provider: "roborock",
        mode: "replace_vacuum",
        mapName: "First Floor LiDAR",
        ftPerPx: 0.164042,
        imageBase64: tinyPngB64,
        imageMeta: { widthPx: 100, heightPx: 80, ftPerPx: 0.25, offsetXFt: 0, offsetYFt: 0 },
        walls: [
          { x1: 0, y1: 0, x2: 25, y2: 0 },
          { x1: 25, y1: 0, x2: 25, y2: 20 },
        ],
        rooms: [{ id: "rr-1", name: "Downstairs Hall", xFt: 0, yFt: 0, wFt: 12, hFt: 10 }],
        dock: { xFt: 2, yFt: 2, label: "Roborock Dock" },
      }),
    });
    assert.strictEqual(f1Res.status, 200);
    const f1Body = await f1Res.json();
    assert.strictEqual(f1Body.ok, true);
    assert(f1Body.bim.floorMaps && f1Body.bim.floorMaps["1"], "Floor 1 raster underlay should be registered");

    const pngRes = await fetch(`${base}/api/bim/floor-map/1.png`);
    assert.strictEqual(pngRes.status, 200);
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    assert.deepStrictEqual([...pngBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    // Import Floor 2 iRobot map and align it
    const f2Res = await fetch(`${base}/api/bim/import-vacuum`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        floor: 2,
        provider: "irobot",
        mode: "replace_vacuum",
        mapName: "Second Floor Roomba",
        ftPerPx: 0.25,
        walls: [{ x1: 0, y1: 0, x2: 20, y2: 0 }],
        rooms: [{ id: "ir-1", name: "Primary Suite", xFt: 0, yFt: 0, wFt: 16, hFt: 14 }],
      }),
    });
    assert.strictEqual(f2Res.status, 200);

    const alignRes = await fetch(`${base}/api/bim/align-floor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ floor: 2, dxFt: 2, dyFt: 3, rotationDeg: 90, scope: "vacuum" }),
    });
    assert.strictEqual(alignRes.status, 200);
    const alignBody = await alignRes.json();
    assert.strictEqual(alignBody.ok, true);
    const f2Space = alignBody.bim.spaces.find((s) => s.level === 2 && s.id === "ir-1");
    assert(f2Space && f2Space.source === "vacuum_irobot", "Floor 2 iRobot space must survive align-floor");
    assert.strictEqual(f2Space.widthFt, 14, "90-degree align should swap 16x14 room to 14x16");
    assert.strictEqual(f2Space.heightFt, 16);

    const fineRes = await fetch(`${base}/api/bim/align-floor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ floor: 2, rotationDeg: 5, scaleFactor: 1.02, centerOnFloor: 1, scope: "vacuum" }),
    });
    assert.strictEqual(fineRes.status, 200);
    const fineBody = await fineRes.json();
    const f2Aligned = fineBody.bim.spaces.find((s) => s.level === 2 && s.id === "ir-1");
    assert(f2Aligned && Math.abs(f2Aligned.widthFt - 14.28) < 0.2, "Fine rotation must not distort room width");

    // Polygon room preservation, opening angleDeg rotation, autoAlignFloor, fuseWaymarkRoom, syncOverviewDevices & floorMapImages sync
    const polyAppDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-bim-poly-"));
    try {
      const polyEng = bimEngineMod.createBimEngine({
        bimPath: path.join(polyAppDir, "bim.json"),
        keyframesDir: path.join(polyAppDir, "kf"),
        mapsDir: path.join(polyAppDir, "maps"),
        seedFloorplan: { spreadsheetId: "seed", sheetTitle: "Seed", items: [] },
      });
      polyEng.importVacuumMap({
        floor: 1,
        provider: "roborock",
        mapImageBase64: tinyPngB64,
        rooms: [{ id: "f1-r1", label: "Sitting Room", polygon: [[0, 0], [30, 0], [30, 20], [0, 20]] }],
        walls: [
          { x1Ft: 0, y1Ft: 0, x2Ft: 30, y2Ft: 0 },
          { x1Ft: 30, y1Ft: 0, x2Ft: 30, y2Ft: 20 },
          { x1Ft: 30, y1Ft: 20, x2Ft: 0, y2Ft: 20 },
          { x1Ft: 0, y1Ft: 20, x2Ft: 0, y2Ft: 0 },
        ],
      });
      // Floor 2 is 20x30 (rotated 90 deg relative to 30x20 Floor 1)
      polyEng.importVacuumMap({
        floor: 2,
        provider: "irobot",
        mapImageBase64: tinyPngB64,
        rooms: [{ id: "f2-den", label: "Den", polygon: [[0, 0], [18, 0], [18, 28], [0, 28]] }],
        walls: [
          { x1Ft: 0, y1Ft: 0, x2Ft: 18, y2Ft: 0 },
          { x1Ft: 18, y1Ft: 0, x2Ft: 18, y2Ft: 28 },
        ],
        openings: [{ kind: "door", x1Ft: 9, y1Ft: 0, x2Ft: 12, y2Ft: 0, angleDeg: 0 }],
      });
      const autoRes = polyEng.autoAlignFloor(2, 1);
      assert(autoRes.applied.rotationDeg === 90 || autoRes.applied.rotationDeg === 270, `Expected 90/270 rot, got ${autoRes.applied.rotationDeg}`);
      const f2Den = autoRes.state.spaces.find((s) => s.id === "f2-den");
      assert(Array.isArray(f2Den.polygon) && f2Den.polygon.length === 4, "Polygon must survive autoAlignFloor");
      assert(f2Den.widthFt > f2Den.heightFt, "Den should now be wider than tall matching Floor 1");
      const f2Door = autoRes.state.openings.find((o) => o.level === 2);
      assert(Math.abs((f2Door.angleDeg % 180) - 90) < 5, `Rotated door angleDeg should be ~90/270, got ${f2Door.angleDeg}`);

      const fuseRes = polyEng.fuseWaymarkRoom({
        spreadsheetId: "bedroom2-sheet",
        sheetTitle: "Bedroom 2 Layout",
        level: 2,
        spaceId: "f2-den",
        newLabel: "Bedroom 2",
        roomId: "bedroom_2",
        items: [
          { kind: "wall", x: 0, y: 0, x2: 100, y2: 0 },
          { kind: "wall", x: 100, y: 0, x2: 100, y2: 100 },
          { kind: "wall", x: 100, y: 100, x2: 0, y2: 100 },
          { kind: "wall", x: 0, y: 100, x2: 0, y2: 0 },
          { kind: "fixture", type: "Window", x: 50, y: 0, width: 20, height: 8, angle: 0 },
          { kind: "fixture", type: "Bed", label: "Bed", x: 75, y: 50, width: 28, height: 46, angle: 0 },
        ],
      });
      assert.strictEqual(fuseRes.addedOpenings, 1);
      assert.strictEqual(fuseRes.addedFurniture, 1);
      assert.strictEqual(fuseRes.targetSpace.label, "Bedroom 2");

      const devSyncRes = polyEng.syncOverviewDevices({
        house: {
          floors: [
            {
              level: 1,
              rooms: [{ id: "sitting_room", devices: [{ name: "Living light 1", category: "light", source: "z2m", state: { state: "ON" } }], locks: [], cameras: [], climate: [] }],
            },
            {
              level: 2,
              rooms: [{ id: "bedroom_2", devices: [], locks: [], cameras: [{ name: "bedroom2_cam", source: "ha", state: "idle" }], climate: [] }],
            },
          ],
        },
      });
      assert.strictEqual(devSyncRes.placed, 2);
      assert(devSyncRes.state.devices.some((d) => d.name === "bedroom2_cam" && d.level === 2));

      // Verify floorMapImages PNG sync in applySyncedState
      const peerDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-bim-peer-"));
      try {
        const peerEng = bimEngineMod.createBimEngine({
          bimPath: path.join(peerDir, "bim.json"),
          keyframesDir: path.join(peerDir, "kf"),
          mapsDir: path.join(peerDir, "maps"),
          seedFloorplan: { spreadsheetId: "seed", sheetTitle: "Seed", items: [] },
        });
        const synced = peerEng.applySyncedState({
          ...polyEng.getState(),
          floorMapImages: { "1": tinyPngB64, "2": tinyPngB64 },
        });
        assert(fs.existsSync(peerEng.getFloorMapFile(1)), "Synced peer must write floor-1.png locally");
        assert(fs.existsSync(peerEng.getFloorMapFile(2)), "Synced peer must write floor-2.png locally");
        assert.strictEqual(synced.floorMapImages, undefined, "floorMapImages transient field must be stripped before saving JSON");
      } finally {
        fs.rmSync(peerDir, { recursive: true, force: true });
      }

      // Non-uniform alignFloor (scope: waymark) + fuseWaymarkRoom notched polygon clamping
      polyEng.importWaymarkState({
        spreadsheetId: "wm-scale-test",
        sheetTitle: "Scale Test",
        items: [{ id: "wm-r1", kind: "room", label: "Kitchen", x: 0, y: 0, width: 100, height: 200, roomId: "kitchen" }],
      }, { mergeMode: "merge" });
      const wmBefore = polyEng.getState().spaces.find((s) => s.id === "wm-r1");
      const robBefore = polyEng.getState().spaces.find((s) => s.id === "f1-r1");
      const origW = wmBefore.widthFt;
      const origH = wmBefore.heightFt;
      const origRobX = robBefore.xFt;
      const scaledWm = polyEng.alignFloor(1, { scope: "waymark", scaleX: 1.05, scaleY: 0.72, dxFt: 1.0, dyFt: -0.5 });
      const wmAfter = scaledWm.spaces.find((s) => s.id === "wm-r1");
      const robAfter = scaledWm.spaces.find((s) => s.id === "f1-r1");
      assert.strictEqual(wmAfter.widthFt, Number((origW * 1.05).toFixed(2)), "scaleX must apply to waymark space");
      assert.strictEqual(wmAfter.heightFt, Number((origH * 0.72).toFixed(2)), "scaleY must apply to waymark space");
      assert.strictEqual(robAfter.xFt, origRobX, "Vacuum space must not move during scope:waymark alignFloor");

      polyEng.importVacuumMap({
        floor: 2,
        provider: "irobot",
        rooms: [{ id: "f2-notched", label: "Notched Bedroom 2", polygon: [[31, 27], [32.7, 27], [32.7, 36], [40.7, 36], [40.7, 25], [32.7, 25]] }],
      });
      const clampedFuse = polyEng.fuseWaymarkRoom({
        spreadsheetId: "notched-clamp",
        sheetTitle: "Notched Bedroom 2 Layout",
        level: 2,
        spaceId: "f2-notched",
        rotationDeg: 180,
        items: [
          { kind: "wall", x: 0, y: 0, x2: 100, y2: 0 },
          { kind: "wall", x: 100, y: 0, x2: 100, y2: 100 },
          { kind: "wall", x: 100, y: 100, x2: 0, y2: 100 },
          { kind: "wall", x: 0, y: 100, x2: 0, y2: 0 },
          { kind: "fixture", type: "Dresser", label: "Edge Dresser", x: 4, y: 50, width: 32, height: 22, angle: 0 },
        ],
      });
      const dresser = clampedFuse.state.furniture.find((f) => f.label === "Edge Dresser");
      assert(dresser && dresser.xFt + dresser.widthFt / 2 <= 40.7, `Clamped dresser must stay inside east wall <=40.7, got x=${dresser && dresser.xFt} w=${dresser && dresser.widthFt}`);
    } finally {
      fs.rmSync(polyAppDir, { recursive: true, force: true });
    }

    const ifcRes = await fetch(`${base}/api/bim/export.ifc`);
    assert.strictEqual(ifcRes.status, 200);
    const ifcTxt = await ifcRes.text();
    assert(ifcTxt.includes("ISO-10303-21;") && ifcTxt.includes("FILE_SCHEMA(('IFC4'));"));
    const storeyCount = (ifcTxt.match(/IFCBUILDINGSTOREY\(/g) || []).length;
    assert(storeyCount >= 2, `Expected >=2 IFCBUILDINGSTOREY rows for Floor 1 & 2, got ${storeyCount}`);
    assert(ifcTxt.includes("IFCCOVERING(") && ifcTxt.includes(".CEILING."), "IFC4 export must emit IFCCOVERING ceiling geometry");
    assert(ifcTxt.includes("Pset_PocketCloudSpace"), "IFC4 export must include Pset_PocketCloudSpace ceiling & facing properties");

    // Verify full Waymark BIM metadata round-trip (northAngle, ceilingHeight, mountSurface, kgNodeId)
    const bimSeedRes = await fetch(`${base}/api/bim/import-waymark`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        spreadsheetId: "bim-seed-meta",
        sheetTitle: "BIM Metadata Test",
        mergeMode: "replace",
        floorplan: {
          northAngle: 90,
          defaultWallHeight: 10,
          floorElevations: { 1: 0, 2: 11 },
          items: [
            { id: "rm-office", kind: "room", type: "Room", label: "Office", x: 100, y: 100, width: 120, height: 100, floor: 1, ceilingHeight: 11, ceilingStyle: "vaulted", kgNodeId: "room:office" },
            { id: "dev-pc", kind: "fixture", type: "Computer", symbolKey: "computer", label: "Workstation PC", x: 160, y: 150, width: 28, height: 22, floor: 1, mountSurface: "floor", elevationFt: 2.5, kgNodeId: "host:workstation-1" },
            { id: "dev-ceil-lamp", kind: "electrical", type: "Ceiling Light", symbolKey: "light-ceiling", label: "Office Overhead", x: 150, y: 140, width: 18, height: 18, floor: 1, mountSurface: "ceiling" },
          ],
        },
      }),
    });
    assert.strictEqual(bimSeedRes.status, 200);
    const bimSeedJson = await bimSeedRes.json();
    assert.strictEqual(bimSeedJson.bim.northAngle, 90);
    const officeSp = bimSeedJson.bim.spaces.find((s) => s.id === "rm-office");
    assert.strictEqual(officeSp.ceilingHeightFt, 11);
    assert.strictEqual(officeSp.ceilingStyle, "vaulted");
    assert(Array.isArray(officeSp.facings) && officeSp.facings.length === 4);
    const ceilDev = bimSeedJson.bim.devices.find((d) => d.id === "dev-ceil-lamp");
    assert.strictEqual(ceilDev.mountSurface, "ceiling");
    assert.strictEqual(ceilDev.roomId, "office");
    assert(ceilDev.zFt >= 10, `Ceiling fixture zFt should follow 11ft room ceiling, got ${ceilDev.zFt}`);

    console.log("[PASS] BIM HTTP API integration tests passed");
  } finally {
    await bimApp.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runZ2mControlAndRoomLightsTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-z2m-test-"));
  const sentZ2mCmds = [];
  const nowIso = new Date().toISOString();

  const fakeMqtt = {
    start() {},
    stop() {},
    on() {},
    off() {},
    updateHost() {},
    setZ2m(t, p) {
      sentZ2mCmds.push({ target: t, payload: p });
      return { ok: true, topic: `zigbee2mqtt/${t}/set`, payload: JSON.stringify(p) };
    },
    bridgeRequest(e, p) {
      return { ok: true, endpoint: e, payload: p };
    },
    requestNetworkMap() {
      return { ok: true };
    },
    sendMediaCommand() {
      return { ok: true };
    },
    sendGamepadCommand() {
      return { ok: true };
    },
    getSnapshot() {
      return {
        connected: true,
        activeHost: "192.0.2.47",
        port: 1883,
        bridgeState: "online",
        bridgeInfo: { channel: 11 },
        noderedStatus: "online",
        messageCount: 10,
        devices: [
          {
            friendlyName: "Master bedroom bedside",
            ieee: "0x11",
            type: "EndDevice",
            capabilities: { hasLight: true, hasBrightness: true },
            state: { state: "OFF", last_seen: nowIso },
            availability: "online",
          },
          {
            friendlyName: "Master bedroom under-bed",
            ieee: "0x12",
            type: "Router",
            capabilities: { hasLight: true, hasBrightness: true },
            state: { state: "OFF", last_seen: nowIso },
            availability: "online",
          },
          {
            friendlyName: "Master bedroom overhead 1",
            ieee: "0x13",
            type: "EndDevice",
            capabilities: { hasLight: true, hasBrightness: true },
            state: { state: "OFF", last_seen: new Date(Date.now() - 10 * 86400000).toISOString() },
            availability: "online",
          },
          {
            friendlyName: "Dining light 1",
            ieee: "0x14",
            type: "EndDevice",
            capabilities: { hasLight: true, hasBrightness: true },
            state: { state: "OFF", last_seen: nowIso },
            availability: "online",
          },
          {
            friendlyName: "Living light 1",
            ieee: "0x15",
            type: "EndDevice",
            capabilities: { hasLight: true, hasBrightness: true },
            state: { state: "OFF", last_seen: nowIso },
            availability: "online",
          },
        ],
        groups: [
          {
            id: 15,
            friendlyName: "Downstairs lights ",
            members: ["Dining light 1", "Living light 1"],
            memberCount: 2,
            scenes: [],
          },
          {
            id: 1,
            friendlyName: "bedroom lights",
            members: ["Master bedroom bedside", "Master bedroom lamp 2"],
            memberCount: 2,
            scenes: [],
          },
        ],
        gamepad: { route: null, nodes: [] },
        activity: [],
      };
    },
  };
  const noopClient = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() {
      return { reachable: false, authenticated: false, hasToken: false, entityCount: 0, entities: [], cameras: [], summary: { onlineNodes: 8, totalNodes: 8 }, nodes: [] };
    },
  };

  const app = createHomeHubApp({
    port: 0,
    configPath: path.join(tmpDir, "cfg.json"),
    floorplanPath: path.join(tmpDir, "fp.json"),
    toursDir: path.join(tmpDir, "tours"),
    localTourStorageDir: path.join(tmpDir, "storage"),
    rfMapPath: path.join(tmpDir, "rf-map.json"),
    bimPath: path.join(tmpDir, "bim.json"),
    keyframesDir: path.join(tmpDir, "keyframes"),
    mapsDir: path.join(tmpDir, "maps"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    mqttClient: fakeMqtt,
    haClient: noopClient,
    frigateClient: noopClient,
    clusterClient: noopClient,
  });

  const addr = await app.start();
  const base = `http://127.0.0.1:${addr.port}/home-hub`;

  try {
    // 1. Exact and trimmed target resolution preserve trailing spaces on canonical Z2M group name
    const exactRes = await fetch(`${base}/api/z2m/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "Downstairs lights ", payload: { state: "OFF" } }),
    });
    assert.strictEqual(exactRes.status, 200);
    const exactJson = await exactRes.json();
    assert.strictEqual(exactJson.topic, "zigbee2mqtt/Downstairs lights /set");

    const trimmedRes = await fetch(`${base}/api/z2m/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "Downstairs lights", payload: { state: "OFF" } }),
    });
    assert.strictEqual(trimmedRes.status, 200);
    const trimmedJson = await trimmedRes.json();
    assert.strictEqual(trimmedJson.topic, "zigbee2mqtt/Downstairs lights /set");

    // 2. Room-lights uses Z2M group multicast + skips >7d stale bulbs + unicasts remaining fresh bulbs
    sentZ2mCmds.length = 0;
    const roomRes = await fetch(`${base}/api/z2m/room-lights`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: "bedroom", state: "ON" }),
    });
    assert.strictEqual(roomRes.status, 200);
    const roomJson = await roomRes.json();
    assert.strictEqual(sentZ2mCmds.length, 2, `Expected 2 Z2M publishes (group + Master bedroom under-bed), got ${JSON.stringify(sentZ2mCmds)}`);
    assert.deepStrictEqual(
      sentZ2mCmds.map((c) => c.target),
      ["bedroom lights", "Master bedroom under-bed"]
    );
    const skippedEntry = roomJson.results.find((r) => r.name === "Master bedroom overhead 1");
    assert(skippedEntry && skippedEntry.skipped === "stale", "Master bedroom overhead 1 should be skipped as stale");

    console.log("[PASS] Z2M control target resolution & room-lights group/stale tests passed");
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runZigbeeMeshBimTests() {
  const zigbeeMeshBim = require("../lib/zigbee-mesh-bim");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-zmesh-bim-"));

  try {
    // 1. Unit test: 3D mesh solve with pinned anchors, wall loss, cross-floor inference, & alignment gate
    const seedFp = {
      spreadsheetId: "mesh-test-sheet",
      sheetTitle: "Mesh Test House",
      items: [
        { id: "rm-sit", floor: 1, kind: "room", label: "Sitting Room", roomId: "sitting_room", x: 100, y: 100, width: 200, height: 200 },
        { id: "rm-kit", floor: 1, kind: "room", label: "Kitchen", roomId: "kitchen", x: 300, y: 100, width: 200, height: 200 },
        { id: "anchor-sit", floor: 1, kind: "electrical", label: "living-plug-2", x: 180, y: 200, deviceRef: { source: "z2m", id: "living-plug-2" } },
        { id: "anchor-kit", floor: 1, kind: "electrical", label: "kitchen-plug-2", x: 420, y: 200, deviceRef: { source: "z2m", id: "kitchen-plug-2" } },
      ],
    };

    const eng = bimEngineMod.createBimEngine({
      bimPath: path.join(tmpDir, "bim.json"),
      keyframesDir: path.join(tmpDir, "kf"),
      mapsDir: path.join(tmpDir, "maps"),
      seedFloorplan: seedFp,
    });

    const ov1 = {
      zigbee: {
        devices: [
          { name: "living-plug-2", ieee: "0x01", type: "Router", category: "switch", roomId: "sitting_room", availability: "online", state: { linkquality: 200 } },
          { name: "kitchen-plug-2", ieee: "0x02", type: "Router", category: "switch", roomId: "kitchen", availability: "online", state: { linkquality: 185 } },
          { name: "Master bedroom bedside", ieee: "0x03", type: "Router", category: "light", roomId: "bedroom", availability: "online", state: { linkquality: 120 } },
          { name: "plug-99", ieee: "0x04", type: "Router", category: "switch", roomId: "utility", availability: "online", state: { linkquality: 210 } },
          { name: "Remote-1", ieee: "0x05", type: "EndDevice", category: "remote", roomId: "utility", powerSource: "Battery", availability: "online", state: { linkquality: 195 } },
        ],
      },
    };

    const nm1 = {
      capturedAt: "2026-11-26T20:00:00Z",
      nodes: [
        { ieee: "0x00", friendlyName: "Coordinator", type: "Coordinator", networkAddress: 0 },
        { ieee: "0x01", friendlyName: "living-plug-2", type: "Router", networkAddress: 101 },
        { ieee: "0x02", friendlyName: "kitchen-plug-2", type: "Router", networkAddress: 102 },
        { ieee: "0x03", friendlyName: "Master bedroom bedside", type: "Router", networkAddress: 103 },
        { ieee: "0x04", friendlyName: "plug-99", type: "Router", networkAddress: 104 },
        { ieee: "0x05", friendlyName: "Remote-1", type: "EndDevice", networkAddress: 105 },
      ],
      links: [
        { sourceIeee: "0x04", targetIeee: "0x03", sourceName: "plug-99", targetName: "Master bedroom bedside", lqi: 220 },
        { sourceIeee: "0x04", targetIeee: "0x01", sourceName: "plug-99", targetName: "living-plug-2", lqi: 75 },
        { sourceIeee: "0x05", targetIeee: "0x01", sourceName: "Remote-1", targetName: "living-plug-2", lqi: 215 },
        { sourceIeee: "0x05", targetIeee: "0x02", sourceName: "Remote-1", targetName: "kitchen-plug-2", lqi: 65 },
        { sourceIeee: "0x00", targetIeee: "0x02", sourceName: "Coordinator", targetName: "kitchen-plug-2", lqi: 205 },
      ],
    };

    const res1 = eng.solveZigbeeMesh({ networkMap: nm1, overview: ov1 });
    assert.strictEqual(res1.state.alignment.status, "aligned", `Alignment must stay aligned, got ${JSON.stringify(res1.state.alignment.issues)}`);
    const plug99 = res1.state.devices.find((d) => d.name === "plug-99");
    assert(plug99 && plug99.level === 2, `Un-roomed plug-99 strongly linked to upstairs Master bedroom bedside must infer Floor 2, got F${plug99 && plug99.level}`);
    const rem1 = res1.state.devices.find((d) => d.name === "Remote-1");
    assert(rem1 && rem1.level === 1 && rem1.xFt < 32, `Remote-1 strongly linked to Sitting Room anchor (18,20) should solve in Sitting Room side, got (${rem1 && rem1.xFt}, ${rem1 && rem1.yFt})`);
    assert.strictEqual(rem1.mobilityClass, "portable");

    // 2. Relocation detection across two networkmap snapshots (Remote-1 moved upstairs to Master Bedroom)
    const nm2 = {
      capturedAt: "2026-11-26T20:05:00Z",
      nodes: nm1.nodes,
      links: [
        { sourceIeee: "0x04", targetIeee: "0x03", sourceName: "plug-99", targetName: "Master bedroom bedside", lqi: 220 },
        { sourceIeee: "0x05", targetIeee: "0x03", sourceName: "Remote-1", targetName: "Master bedroom bedside", lqi: 225 },
        { sourceIeee: "0x05", targetIeee: "0x04", sourceName: "Remote-1", targetName: "plug-99", lqi: 205 },
        { sourceIeee: "0x00", targetIeee: "0x02", sourceName: "Coordinator", targetName: "kitchen-plug-2", lqi: 205 },
      ],
    };
    const res2 = eng.solveZigbeeMesh({ networkMap: nm2, overview: ov1 });
    const remMoved = res2.movements.find((m) => m.deviceName === "Remote-1");
    assert(remMoved, "Remote-1 relocation from Floor 1 to Floor 2 must emit a movement event");
    assert.strictEqual(remMoved.to.level, 2);
    assert(Array.isArray(res2.mesh.trails["Remote-1"]) && res2.mesh.trails["Remote-1"].length >= 2, "Trail must record both positions");

    // 3. Live EWMA LQI shift & motion pulse tracker
    for (let i = 0; i < 4; i++) {
      eng.recordLiveZigbeeTelemetry("Remote-1", { linkquality: 200 });
    }
    const p1 = eng.recordLiveZigbeeTelemetry("Remote-1", { linkquality: 95, action: "single" });
    assert(p1.pulse && p1.pulse.kind === "action:single", "Action payload must trigger live pulse");
    const p2 = eng.recordLiveZigbeeTelemetry("Remote-1", { linkquality: 85 });
    assert(p2.event && p2.event.kind === "lqi_shift", `Sustained LQI drop must emit lqi_shift, got ${JSON.stringify(p2)}`);
    assert(p2.liveMotion && p2.liveMotion.deviceName === "Remote-1", "Live motion centroid should track pulsed device");

    // 4. HTTP endpoints + MQTT z2m_networkmap auto-solve
    const EventEmitter = require("events");
    const emitter = new EventEmitter();
    const fakeMqtt = {
      start() {}, stop() {},
      on: (ev, fn) => emitter.on(ev, fn),
      off: (ev, fn) => emitter.off(ev, fn),
      updateHost() {},
      requestNetworkMap() { return { ok: true, topic: "zigbee2mqtt/bridge/request/networkmap" }; },
      getSnapshot() {
        return {
          connected: true,
          activeHost: "192.0.2.47",
          port: 1883,
          bridgeState: "online",
          devices: [
            { friendlyName: "living-plug-2", ieee: "0x01", type: "Router", networkAddress: 101, state: { linkquality: 200 }, availability: "online" },
            { friendlyName: "kitchen-plug-2", ieee: "0x02", type: "Router", networkAddress: 102, state: { linkquality: 185 }, availability: "online" },
            { friendlyName: "Remote-1", ieee: "0x05", type: "EndDevice", networkAddress: 105, powerSource: "Battery", state: { linkquality: 190 }, availability: "online" },
          ],
          groups: [],
          activity: [],
        };
      },
    };
    const noop = {
      start() {}, stop() {}, updateConfig() {},
      getSnapshot() { return { reachable: false, authenticated: false, entityCount: 0, entities: [], cameras: [], summary: { onlineNodes: 1, totalNodes: 1 }, nodes: [] }; },
    };

    const app = createHomeHubApp({
      port: 0,
      configPath: path.join(tmpDir, "cfg.json"),
      floorplanPath: path.join(tmpDir, "fp.json"),
      toursDir: path.join(tmpDir, "tours"),
      localTourStorageDir: path.join(tmpDir, "storage"),
      rfMapPath: path.join(tmpDir, "rf.json"),
      bimPath: path.join(tmpDir, "http-bim.json"),
      keyframesDir: path.join(tmpDir, "http-kf"),
      mapsDir: path.join(tmpDir, "http-maps"),
      basePath: "/home-hub",
      disableWifiPolling: true,
      skipReplication: true,
      mqttClient: fakeMqtt,
      haClient: noop,
      frigateClient: noop,
      clusterClient: noop,
    });

    const addr = await app.start();
    const base = `http://127.0.0.1:${addr.port}/home-hub`;
    try {
      // Simulate MQTT bridge/response/networkmap update triggering auto-solve
      emitter.emit("update", {
        kind: "z2m_networkmap",
        detail: {
          data: {
            value: {
              nodes: [
                { ieeeAddr: "0x00", friendlyName: "Coordinator", type: "Coordinator", networkAddress: 0 },
                { ieeeAddr: "0x01", friendlyName: "living-plug-2", type: "Router", networkAddress: 101 },
                { ieeeAddr: "0x02", friendlyName: "kitchen-plug-2", type: "Router", networkAddress: 102 },
                { ieeeAddr: "0x05", friendlyName: "Remote-1", type: "EndDevice", networkAddress: 105 },
              ],
              links: [
                { source: { ieeeAddr: "0x01" }, target: { ieeeAddr: "0x05" }, linkquality: 210 },
                { source: { ieeeAddr: "0x00" }, target: { ieeeAddr: "0x02" }, linkquality: 195 },
              ],
            },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 80));

      const meshGet = await fetch(`${base}/api/bim/mesh`);
      assert.strictEqual(meshGet.status, 200);
      const meshJson = await meshGet.json();
      assert(meshJson.mesh.nodeCount >= 4, `Expected >=4 mesh nodes auto-solved via MQTT, got ${meshJson.mesh.nodeCount}`);

      const pinRes = await fetch(`${base}/api/bim/device/pin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "living-plug-2", level: 1, xFt: 22, yFt: 24, zFt: 2.0, resolve: true }),
      });
      assert.strictEqual(pinRes.status, 200);
      const pinJson = await pinRes.json();
      assert.strictEqual(pinJson.device.basis, "user_pinned");
      assert.strictEqual(pinJson.device.xFt, 22);

      const unpinRes = await fetch(`${base}/api/bim/device/pin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "living-plug-2", unpin: true, resolve: true }),
      });
      assert.strictEqual(unpinRes.status, 200);
      const unpinJson = await unpinRes.json();
      assert.notStrictEqual(unpinJson.device.basis, "user_pinned");

      const solvePost = await fetch(`${base}/api/bim/mesh/solve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.strictEqual(solvePost.status, 200);
      const solveJson = await solvePost.json();
      assert.strictEqual(solveJson.ok, true);
      assert(solveJson.bim.zigbeeMesh.linkCount >= 2);

      const resetRes = await fetch(`${base}/api/bim/reset-layout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.strictEqual(resetRes.status, 200);
      const resetJson = await resetRes.json();
      assert.strictEqual(resetJson.ok, true);
      assert(resetJson.bim.spaces.some((s) => s.level === 2 && s.roomId === "bedroom"));
    } finally {
      await app.stop();
    }

    // 5. Grounded 2-floor house floorplan test: Coordinator & cluster-power stay in Office F1 even with strong F2 bedroom links,
    // utility RF localization works, zero-LQI dead links are filtered, and legacy unlabeled BIM auto-upgrades cleanly.
    const realSeed = {
      spreadsheetId: "example-floorplan",
      sheetTitle: "Example Home Floor Plan",
      items: [
        { id: "rm-office", floor: 1, kind: "room", label: "Office", roomId: "office", x: 100, y: 100, width: 160, height: 140 },
        { id: "rm-kit", floor: 1, kind: "room", label: "Kitchen", roomId: "kitchen", x: 260, y: 100, width: 180, height: 140 },
        { id: "rm-gar", floor: 1, kind: "room", label: "Garage", roomId: "garage", x: 100, y: 240, width: 200, height: 160 },
        { id: "rm-bed", floor: 2, kind: "room", label: "Master Bedroom", roomId: "bedroom", x: 100, y: 100, width: 200, height: 180 },
        { id: "anc-coord", floor: 1, kind: "electrical", label: "Coordinator", x: 160, y: 160, deviceRef: { source: "z2m", id: "Coordinator" } },
        { id: "anc-cpower", floor: 1, kind: "electrical", label: "cluster-power", x: 190, y: 170, deviceRef: { source: "z2m", id: "cluster-power" } },
        { id: "anc-bedplug", floor: 2, kind: "electrical", label: "bedroom-plug", x: 200, y: 180, deviceRef: { source: "z2m", id: "bedroom-plug" } },
      ],
    };
    const groundedEng = bimEngineMod.createBimEngine({
      bimPath: path.join(tmpDir, "grounded-bim.json"),
      keyframesDir: path.join(tmpDir, "gkf"),
      mapsDir: path.join(tmpDir, "gmaps"),
      seedFloorplan: realSeed,
    });
    const groundedSolve = groundedEng.solveZigbeeMesh({
      overview: {
        zigbee: {
          devices: [
            { name: "Coordinator", ieee: "0xcoord", type: "Coordinator", category: "coordinator", roomId: "office" },
            { name: "cluster-power", ieee: "0xcpwr", type: "Router", category: "switch", roomId: "office" },
            { name: "workstation-power", ieee: "0xoffp", type: "Router", category: "switch", roomId: "office" },
            { name: "bedroom-plug", ieee: "0xbedp", type: "Router", category: "switch", roomId: "bedroom" },
            { name: "bedroom-tv-plug", ieee: "0xbrtv", type: "Router", category: "switch", roomId: "bedroom" },
            { name: "ev-charger-plug", ieee: "0xgar", type: "Router", category: "switch", roomId: "garage" },
            { name: "coffee-maker-plug", ieee: "0xkit", type: "Router", category: "switch", roomId: "kitchen" },
            { name: "plug-6", ieee: "0xplug6", type: "Router", category: "switch", roomId: "utility" },
            { name: "Remote-5", ieee: "0xrem5", type: "EndDevice", category: "remote", roomId: "utility" },
            { name: "plug-5", ieee: "0xplug5", type: "Router", category: "switch", roomId: "utility" },
          ],
        },
      },
      networkMap: {
        capturedAt: "2026-11-26T21:40:00Z",
        nodes: [
          { ieee: "0xcoord", friendlyName: "Coordinator", type: "Coordinator" },
          { ieee: "0xcpwr", friendlyName: "cluster-power", type: "Router" },
          { ieee: "0xoffp", friendlyName: "workstation-power", type: "Router" },
          { ieee: "0xbedp", friendlyName: "bedroom-plug", type: "Router" },
          { ieee: "0xbrtv", friendlyName: "bedroom-tv-plug", type: "Router" },
          { ieee: "0xgar", friendlyName: "ev-charger-plug", type: "Router" },
          { ieee: "0xkit", friendlyName: "coffee-maker-plug", type: "Router" },
          { ieee: "0xplug6", friendlyName: "plug-6", type: "Router" },
          { ieee: "0xrem5", friendlyName: "Remote-5", type: "EndDevice" },
          { ieee: "0xplug5", friendlyName: "plug-5", type: "Router" },
        ],
        links: [
          { sourceIeee: "0xcoord", targetIeee: "0xbedp", lqi: 185 },
          { sourceIeee: "0xcoord", targetIeee: "0xbrtv", lqi: 181 },
          { sourceIeee: "0xcpwr", targetIeee: "0xoffp", lqi: 163 },
          { sourceIeee: "0xplug6", targetIeee: "0xgar", lqi: 100 },
          { sourceIeee: "0xplug6", targetIeee: "0xkit", lqi: 85 },
          { sourceIeee: "0xrem5", targetIeee: "0xbedp", lqi: 102 },
          { sourceIeee: "0xoffp", targetIeee: "0xbedp", lqi: 0 }, // Dead LQI=0 link must be filtered
        ],
      },
    });
    const gDevs = groundedSolve.state.devices;
    const coord = gDevs.find((d) => d.name === "Coordinator");
    const cpwr = gDevs.find((d) => d.name === "cluster-power");
    const plug6 = gDevs.find((d) => d.name === "plug-6");
    const rem5 = gDevs.find((d) => d.name === "Remote-5");
    const plug5 = gDevs.find((d) => d.name === "plug-5");
    assert(coord && coord.level === 1 && (coord.inferredRoomId === "office" || coord.roomId === "office"), `Coordinator must stay in Floor 1 office, got F${coord?.level} ${coord?.inferredRoomId}`);
    assert(cpwr && cpwr.level === 1 && cpwr.roomId === "office", "cluster-power must ground to Floor 1 office");
    assert(plug6 && (plug6.inferredRoomId === "garage" || plug6.inferredRoomId === "kitchen") && plug6.locationReason, `plug-6 must infer garage/kitchen, got ${plug6?.inferredRoomId}`);
    assert(rem5 && rem5.level === 2 && rem5.inferredRoomId === "bedroom", `Remote-5 must infer Floor 2 bedroom, got F${rem5?.level} ${rem5?.inferredRoomId}`);
    assert(plug5 && plug5.basis === "unlinked_utility", `Unlinked plug-5 must be flagged unlinked_utility, got ${plug5?.basis}`);
    assert.strictEqual(groundedSolve.mesh.zeroLqiFiltered, 1);
    assert(groundedSolve.mesh.backboneLinkCount >= 1);
    assert(groundedSolve.mesh.links.every((l) => l.lqi > 0), "No zero-LQI links allowed in solved links");
    assert.strictEqual(groundedSolve.state.alignment.status, "aligned", `Grounded BIM alignment failed: ${JSON.stringify(groundedSolve.state.alignment.issues)}`);

    // Legacy unlabeled BIM auto-upgrade must replace bim_room_* ghosts with labeled F1+F2 spaces while keeping user pins
    const upgraded = bimEngineMod.normalizeBimState({
      coordFrameSheetId: "example-floorplan",
      spaces: [{ id: "old1", level: 1, roomId: "bim_room_test1", needsLabel: true, xFt: 15, yFt: 14, widthFt: 20, heightFt: 29 }],
      walls: [],
      devices: [{ id: "pin-1", name: "Custom Pin", basis: "user_pinned", level: 1, xFt: 22, yFt: 22, zFt: 3 }],
    }, realSeed);
    assert(upgraded.spaces.some((s) => s.level === 2 && s.roomId === "bedroom"), "Legacy auto-upgrade must restore Floor 2 rooms");
    assert(!upgraded.spaces.some((s) => /^bim_room_/.test(s.roomId || "")), "Legacy auto-upgrade must purge bim_room_* ghosts");
    assert(upgraded.devices.some((d) => d.name === "Custom Pin" && d.basis === "user_pinned"), "Legacy auto-upgrade must preserve user pins");

    assert(typeof zigbeeMeshBim.lqiToEstDistanceFt === "function");
    console.log("[PASS] Zigbee 3D Mesh BIM solver, movement tracking & HTTP/MQTT integration tests passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runGoogleWifiTests() {
  // 1. Unit tests for helpers & optimization engine
  assert.strictEqual(googleWifiMod.isPrivateIpv4("192.168.4.1"), true);
  assert.strictEqual(googleWifiMod.isPrivateIpv4("172.16.0.5"), true);
  assert.strictEqual(googleWifiMod.isPrivateIpv4("100.64.0.1"), true);
  assert.strictEqual(googleWifiMod.isPrivateIpv4("8.8.8.8"), false);

  const mockPucks = [
    {
      ip: "192.0.2.2",
      name: "Root Router",
      online: true,
      groupRole: "root",
      bssidPrefix: "02:aa:bb:00:01:0",
      chan24: 1,
      chan5: 149,
      lan0Link: false,
      ethernetLink: true,
      wanOnline: true,
      wanLocalIp: "172.16.0.107",
      gatewayIp: "172.16.0.1",
      dnsMode: "automatic",
      dnsServers: ["172.16.0.1"],
      blockingUpdate: 0,
      uptimeSec: 7700000,
    },
    {
      ip: "192.0.2.21",
      name: "Spare Leaf",
      online: true,
      groupRole: "leaf",
      bssidPrefix: "02:aa:bb:00:02:0",
      chan24: 6,
      chan5: 149,
      lan0Link: false,
      ethernetLink: false,
      wanOnline: true,
      blockingUpdate: 0,
      uptimeSec: 7700000,
    },
    {
      ip: "192.0.2.60",
      name: "Wired Bridge Leaf",
      online: true,
      groupRole: "leaf",
      bssidPrefix: "02:aa:bb:00:03:0",
      chan24: 11,
      chan5: 149,
      lan0Link: true,
      ethernetLink: false,
      wanOnline: true,
      blockingUpdate: 1,
      uptimeSec: 7600000,
    },
  ];
  const matched = googleWifiMod.matchPuckByBssid("02:aa:bb:00:01:08", mockPucks);
  assert.strictEqual(matched && matched.ip, "192.0.2.2");

  const parsedDesc = googleWifiMod.parseUpnpRootDesc(
    `<root><device><friendlyName>OnHub</friendlyName><modelName>OnHub</modelName><serviceList>` +
    `<service><serviceType>urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1</serviceType><controlURL>/ctl/CmnIfCfg</controlURL></service>` +
    `<service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:2</serviceType><controlURL>/ctl/IPConn</controlURL></service>` +
    `</serviceList></device></root>`
  );
  assert.strictEqual(parsedDesc.wanCfgControlUrl, "/ctl/CmnIfCfg");
  assert.strictEqual(parsedDesc.wanIpControlUrl, "/ctl/IPConn");

  const report = googleWifiMod.buildWifiOptimizationReport({
    pucks: mockPucks,
    upnp: {
      reachable: true,
      externalIp: "172.16.0.107",
      byteCountersSaturated: true,
      portMappings: [{ externalPort: 41641, protocol: "UDP", internalClient: "192.0.2.35", description: "NAT-PMP 41641 udp" }],
    },
    upstream: { ip: "172.16.0.1", reachable: true, latencyMs: 4, detectedOs: "OpenWrt" },
    clusterNodes: [
      { nodeId: "node-android-1", online: true, lanIp: "192.0.2.38", wifi: { bssid: "02:aa:bb:00:01:08", frequency_mhz: 5745, rssi: -46, link_speed_mbps: 433, ssid: "ClusterMeshTest" } },
      { nodeId: "server-1", online: true, lanIp: "192.0.2.26", wifi: null },
    ],
    z2mBridgeInfo: { channel: 11 },
    z2mDevices: [{ friendlyName: "Test Plug" }],
  });
  assert(report.healthScore < 100 && report.healthScore >= 30);
  assert.strictEqual(report.metrics.doubleNat, true);
  assert.strictEqual(report.metrics.wifiZigbeeCollision, true);
  assert.strictEqual(report.metrics.wirelessBackhaulOnly, true);
  assert.strictEqual(report.fallbackReadiness.safeCanaryPuck.ip, "192.0.2.21");
  assert.strictEqual(report.fallbackReadiness.dualHomedBridgeNode.nodeId, "server-1");
  assert(report.advisories.some((a) => a.id === "wifi-double-nat"));
  assert(report.advisories.some((a) => a.id === "wifi-zigbee-rf-overlap"));
  assert(report.advisories.some((a) => a.id === "wifi-wireless-backhaul"));
  assert.strictEqual(report.clusterAttachments[0].puckIp, "192.0.2.2");
  assert.strictEqual(report.clusterAttachments[0].status, "optimal");

  // 2. Mock HTTP + UPnP IGDv2 integration test through Home Hub API
  const http = require("http");
  const mockWifiServer = http.createServer((req, res) => {
    if (req.url === "/api/v1/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({
        dns: { mode: "automatic", servers: ["172.16.0.1"] },
        software: { softwareVersion: "14150.376.32", blockingUpdate: 0, updateRequired: false },
        system: { groupRole: "root", modelId: "BREEZE", hardwareId: "GALE", lan0Link: false, ledIntensity: 30, uptime: 123456 },
        wan: { online: true, ethernetLink: true, localIpAddress: "172.16.0.107", gatewayIpAddress: "172.16.0.1" },
      }));
    }
    if (req.url === "/rootDesc.xml") {
      res.writeHead(200, { "Content-Type": "text/xml" });
      return res.end(
        `<root><device><friendlyName>OnHub</friendlyName><modelName>OnHub</modelName><serviceList>` +
        `<service><serviceType>urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1</serviceType><controlURL>/ctl/CmnIfCfg</controlURL></service>` +
        `<service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:2</serviceType><controlURL>/ctl/IPConn</controlURL></service>` +
        `</serviceList></device></root>`
      );
    }
    if (req.method === "POST" && req.url === "/ctl/CmnIfCfg") {
      const sa = String(req.headers.soapaction || "");
      res.writeHead(200, { "Content-Type": "text/xml" });
      if (sa.includes("GetCommonLinkProperties")) return res.end(`<r><NewWANAccessType>Cable</NewWANAccessType><NewLayer1UpstreamMaxBitRate>1000000000</NewLayer1UpstreamMaxBitRate><NewLayer1DownstreamMaxBitRate>1000000000</NewLayer1DownstreamMaxBitRate><NewPhysicalLinkStatus>Up</NewPhysicalLinkStatus></r>`);
      if (sa.includes("GetTotalBytesSent")) return res.end(`<r><NewTotalBytesSent>4294967295</NewTotalBytesSent></r>`);
      if (sa.includes("GetTotalBytesReceived")) return res.end(`<r><NewTotalBytesReceived>4294967295</NewTotalBytesReceived></r>`);
      if (sa.includes("GetTotalPacketsSent")) return res.end(`<r><NewTotalPacketsSent>1000</NewTotalPacketsSent></r>`);
      if (sa.includes("GetTotalPacketsReceived")) return res.end(`<r><NewTotalPacketsReceived>2000</NewTotalPacketsReceived></r>`);
    }
    if (req.method === "POST" && req.url === "/ctl/IPConn") {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        const sa = String(req.headers.soapaction || "");
        if (sa.includes("GetStatusInfo")) {
          res.writeHead(200, { "Content-Type": "text/xml" });
          return res.end(`<r><NewConnectionStatus>Connected</NewConnectionStatus><NewUptime>99999</NewUptime></r>`);
        }
        if (sa.includes("GetExternalIPAddress")) {
          res.writeHead(200, { "Content-Type": "text/xml" });
          return res.end(`<r><NewExternalIPAddress>172.16.0.107</NewExternalIPAddress></r>`);
        }
        if (sa.includes("GetGenericPortMappingEntry")) {
          if (b.includes("<NewPortMappingIndex>0</NewPortMappingIndex>")) {
            res.writeHead(200, { "Content-Type": "text/xml" });
            return res.end(`<r><NewExternalPort>41641</NewExternalPort><NewProtocol>UDP</NewProtocol><NewInternalPort>41641</NewInternalPort><NewInternalClient>192.0.2.35</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>NAT-PMP 41641 udp</NewPortMappingDescription><NewLeaseDuration>3600</NewLeaseDuration></r>`);
          }
          res.writeHead(500);
          return res.end("NoMoreEntries");
        }
        res.writeHead(404);
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockWifiServer.listen(0, "127.0.0.1", resolve));
  const mockPort = mockWifiServer.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-wifi-test-"));
  const cfgPath = path.join(tmpDir, "cfg.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ wifiRootIp: "127.0.0.1", wifiPuckIps: ["127.0.0.1"] }));
  const noopClient = { start() {}, stop() {}, getSnapshot: () => ({ reachable: false, nodes: [], summary: {} }), on() {} };

  const app = createHomeHubApp({
    port: 0,
    configPath: cfgPath,
    floorplanPath: path.join(tmpDir, "fp.json"),
    toursDir: path.join(tmpDir, "tours"),
    localTourStorageDir: path.join(tmpDir, "storage"),
    rfMapPath: path.join(tmpDir, "rf.json"),
    bimPath: path.join(tmpDir, "bim.json"),
    keyframesDir: path.join(tmpDir, "kf"),
    mapsDir: path.join(tmpDir, "maps"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    probeUpstream: false,
    wifiPort: mockPort,
    wifiUpnpPort: mockPort,
    mqttClient: { start() {}, stop() {}, getSnapshot: () => ({ connected: true, devices: [], groups: [], activity: [], bridgeInfo: { channel: 11 } }), on() {} },
    haClient: { start() {}, stop() {}, getSnapshot: () => ({ reachable: false, authenticated: false, entities: [], byDomain: {}, logbook: [] }), updateConfig() {} },
    frigateClient: { start() {}, stop() {}, getSnapshot: () => ({ reachable: false, cameras: [], detectors: [], events: [], reviews: [] }), updateConfig() {} },
    clusterClient: noopClient,
  });

  try {
    const addr = await app.start();
    const base = `http://127.0.0.1:${addr.port}/home-hub`;

    const refRes = await fetch(`${base}/api/wifi/refresh`, { method: "POST" });
    assert.strictEqual(refRes.status, 200);
    const refJson = await refRes.json();
    assert.strictEqual(refJson.ok, true);
    assert.strictEqual(refJson.wifi.pucks.length, 1);
    assert.strictEqual(refJson.wifi.pucks[0].online, true);
    assert.strictEqual(refJson.wifi.upnp.externalIp, "172.16.0.107");
    assert.strictEqual(refJson.wifi.upnp.byteCountersSaturated, true);
    assert.strictEqual(refJson.wifi.upnp.portMappings.length, 1);

    const metaRes = await fetch(`${base}/api/wifi/puck-meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip: "127.0.0.1", name: "Office Root Puck", roomId: "office" }),
    });
    assert.strictEqual(metaRes.status, 200);
    const metaJson = await metaRes.json();
    assert.strictEqual(metaJson.wifi.pucks[0].name, "Office Root Puck");
    assert.strictEqual(metaJson.wifi.pucks[0].roomId, "office");

    const cloudRes = await fetch(`${base}/api/wifi/cloud/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "speed_test" }),
    });
    assert.strictEqual(cloudRes.status, 412);

    const ovRes = await fetch(`${base}/api/overview`);
    const ovJson = await ovRes.json();
    assert.strictEqual(ovJson.summary.wifiPucksOnline, 1);
    assert.strictEqual(ovJson.summary.wifiDoubleNat, true);
    assert(ovJson.ecosystem.pillars.some((p) => p.id === "wifi" && p.online === true));
  } finally {
    await app.stop();
    mockWifiServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log("[PASS] Google Mesh WiFi client, UPnP IGDv2, RF optimizer & Home Hub API tests passed");
}

function runLightsModelTests() {
  const mqSnap = {
    connected: true,
    devices: [
      { friendlyName: "Kitchen fan light ", ieee: "0x10", type: "Router", capabilities: { hasLight: true, hasBrightness: true }, state: { state: "ON", brightness: 127 }, availability: "online" },
      { friendlyName: "Kitchen sink light", ieee: "0x11", type: "Router", capabilities: { hasLight: true, hasBrightness: true }, state: { state: "OFF", brightness: 200 }, availability: "online" },
      { friendlyName: "Bedroom 2 lamp", ieee: "0x12", type: "Router", capabilities: { hasLight: true, hasBrightness: true }, state: { state: "ON", brightness: 254 }, availability: "online" },
      { friendlyName: "Bedroom 2 moon plug", ieee: "0x13", type: "Router", capabilities: { hasSwitch: true }, state: { state: "OFF" }, availability: "online" },
      { friendlyName: "Shed light plug", ieee: "0x14", type: "Router", capabilities: { hasSwitch: true }, state: { state: "ON" }, availability: "offline" },
      { friendlyName: "Master bedroom bedside", ieee: "0x19", type: "Router", capabilities: { hasLight: true, hasBrightness: true }, state: { state: "OFF", brightness: 254 }, availability: "online" },
      { friendlyName: "Master bedroom overhead 1", ieee: "0x1a", type: "Router", capabilities: { hasLight: true, hasBrightness: true }, state: { state: "ON", brightness: 254 }, availability: "offline" },
      { friendlyName: "Bedroom Outlet 18", ieee: "0x1b", type: "Router", capabilities: { hasSwitch: true }, state: { state: "ON" }, availability: "offline" },
      { friendlyName: "cluster-power", ieee: "0x15", type: "Router", capabilities: { hasSwitch: true, hasPower: true }, state: { state: "ON", power: 12 }, availability: "online" },
      { friendlyName: "freezer-power", ieee: "0x16", type: "Router", capabilities: { hasSwitch: true, hasPower: true }, state: { state: "ON", power: 80 }, availability: "online" },
      { friendlyName: "workstation-power", ieee: "0x18", type: "Router", capabilities: { hasSwitch: true }, state: { state: "ON" }, availability: "online" },
    ],
    groups: [
      { friendlyName: "kitchen", members: ["Kitchen fan light ", "Kitchen sink light"] },
    ],
  };

  const haSnap = {
    reachable: true,
    authenticated: true,
    entities: [
      { entityId: "light.0x00112233", domain: "light", friendlyName: "Kitchen sink light", state: "off", attributes: { supported_color_modes: ["brightness"] } },
      { entityId: "light.kitchen", domain: "light", friendlyName: "kitchen", state: "off", attributes: {} },
      { entityId: "light.office_lights", domain: "light", friendlyName: "office lights", state: "on", attributes: { entity_id: ["light.office_1"] } },
      { entityId: "light.bathroom_fan", domain: "light", friendlyName: "bathroom fan", state: "off", attributes: {} },
      { entityId: "light.esp32_camera_light", domain: "light", friendlyName: "Esp32-Camera ESP32 Camera Light", state: "unavailable", attributes: {} },
      { entityId: "light.media_room_light", domain: "light", friendlyName: "media room light", state: "on", attributes: { brightness: 191, supported_color_modes: ["brightness"] } },
      { entityId: "switch.voice_listen_light", domain: "switch", friendlyName: "Voice Assistant listen light", state: "off", attributes: {} },
      { entityId: "switch.media_room_light_led", domain: "switch", friendlyName: "media room light LED", state: "off", attributes: {} },
      { entityId: "switch.bedroom_outlet_18_2", domain: "switch", friendlyName: "Master bedroom accent lamp", state: "on", attributes: {} },
    ],
  };

  const ov = houseMod.buildUnifiedOverview({
    mqtt: mqSnap,
    ha: haSnap,
    frigate: { reachable: false, cameras: [] },
    cluster: { reachable: false, summary: {}, nodes: [] },
    config: {},
  });
  const payload = lightsMod.buildLightsPayload(ov, mqSnap);
  assert.strictEqual(payload.ok, true);
  assert.strictEqual(payload.connected, true);

  const allLights = [];
  for (const fl of payload.floors) {
    assert(fl.rooms.length > 0, "Empty floors must be omitted");
    for (const r of fl.rooms) {
      assert(r.lights.length > 0, "Empty rooms must be omitted");
      for (const l of r.lights) allLights.push(l);
    }
  }

  for (const bad of ["cluster-power", "freezer-power", "workstation-power", "bathroom fan", "office lights", "kitchen", "Esp32-Camera ESP32 Camera Light", "Voice Assistant listen light", "media room light LED"]) {
    assert(!allLights.some((l) => l.name === bad || l.target === bad), `Excluded device leaked into lights payload: ${bad}`);
  }

  const fanLight = allLights.find((l) => l.target === "Kitchen fan light ");
  assert(fanLight, "Z2M light with trailing space must preserve raw target");
  assert.strictEqual(fanLight.name, "Kitchen fan light", "Display name must be trimmed");
  assert.strictEqual(allLights.filter((l) => l.name === "Kitchen sink light").length, 1, "HA mirror of Z2M light must be deduplicated");
  assert(allLights.some((l) => l.target === "Bedroom 2 moon plug" && l.kind === "switch"));
  assert(allLights.some((l) => l.target === "Shed light plug" && l.kind === "switch"));
  assert(allLights.some((l) => l.target === "light.media_room_light" && l.source === "ha"));
  assert.strictEqual(payload.floors[0].id, "downstairs", "Downstairs floor should appear first");

  const bedOverhead = allLights.find((l) => l.target === "Master bedroom overhead 1");
  assert(bedOverhead && bedOverhead.online === false && bedOverhead.on === false && bedOverhead.rawOn === true, "Offline bulb with retained ON must not count as ON");
  const bedAccent = allLights.find((l) => l.target === "switch.bedroom_outlet_18_2");
  assert(bedAccent && bedAccent.online === false && bedAccent.on === false && bedAccent.rawOn === true, "HA switch backed by offline Bedroom Outlet 18 must be offline and not ON");

  const upstairs = payload.floors.find((f) => f.id === "upstairs");
  const bedroom = upstairs && upstairs.rooms.find((r) => r.id === "bedroom");
  assert(bedroom, "Master Bedroom room must exist");
  assert.strictEqual(bedroom.anyOn, false, "Master Bedroom must not stay stuck ON from offline bulbs/plugs");
  assert.strictEqual(bedroom.lightsOn, 0);
  assert.strictEqual(bedroom.lightsTotal, 1);
  assert.strictEqual(bedroom.offlineCount, 2);

  const outdoors = payload.floors.find((f) => f.id === "outdoors");
  const shed = outdoors && outdoors.rooms.find((r) => r.id === "shed");
  assert(shed && shed.allOffline === true && shed.anyOn === false && shed.lightsOn === 0 && shed.lightsTotal === 0 && shed.offlineCount === 1);
  console.log("[PASS] Lights model filtering, dedup & critical plug exclusion tests passed");
}

async function runLightsHttpIntegrationTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-lights-int-"));
  const z2mCalls = [];
  const haCalls = [];

  const mockMqtt = {
    start() {},
    stop() {},
    on() {},
    off() {},
    updateHost() {},
    setZ2m(target, payload) {
      z2mCalls.push({ target, payload });
      return { ok: true, topic: `zigbee2mqtt/${target}/set`, payload: JSON.stringify(payload) };
    },
    getSnapshot() {
      return {
        connected: true,
        activeHost: "192.0.2.47",
        devices: [
          { friendlyName: "Kitchen fan light ", ieee: "0x20", type: "Router", capabilities: { hasLight: true, hasBrightness: true }, state: { state: "OFF", brightness: 127 }, availability: "online" },
          { friendlyName: "Kitchen sink light", ieee: "0x21", type: "Router", capabilities: { hasLight: true, hasBrightness: true }, state: { state: "ON", brightness: 200 }, availability: "online" },
          { friendlyName: "Bedroom 2 moon plug", ieee: "0x22", type: "Router", capabilities: { hasSwitch: true }, state: { state: "OFF" }, availability: "online" },
          { friendlyName: "Master bedroom bedside", ieee: "0x24", type: "Router", capabilities: { hasLight: true, hasBrightness: true }, state: { state: "OFF", brightness: 254 }, availability: "online" },
          { friendlyName: "Master bedroom overhead 1", ieee: "0x25", type: "Router", capabilities: { hasLight: true, hasBrightness: true }, state: { state: "ON", brightness: 254 }, availability: "offline" },
          { friendlyName: "Shed light plug", ieee: "0x26", type: "Router", capabilities: { hasSwitch: true }, state: { state: "ON" }, availability: "offline" },
          { friendlyName: "cluster-power", ieee: "0x23", type: "Router", capabilities: { hasSwitch: true, hasPower: true }, state: { state: "ON", power: 12 }, availability: "online" },
        ],
        groups: [
          { friendlyName: "kitchen", members: ["Kitchen fan light ", "Kitchen sink light"] },
        ],
        activity: [],
      };
    },
  };

  const mockHa = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() {
      return {
        reachable: true,
        authenticated: true,
        hasToken: true,
        entityCount: 1,
        entities: [
          { entityId: "light.media_room_light", domain: "light", friendlyName: "media room light", state: "off", attributes: { supported_color_modes: ["brightness"] } },
        ],
      };
    },
    async callService(domain, service, data) {
      haCalls.push({ domain, service, data });
      return { ok: true, domain, service, data };
    },
  };

  const noop = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() {
      return { reachable: false, cameras: [], summary: { onlineNodes: 1, totalNodes: 1 }, nodes: [] };
    },
  };

  const app = createHomeHubApp({
    port: 0,
    configPath: path.join(tmpDir, "cfg.json"),
    floorplanPath: path.join(tmpDir, "fp.json"),
    toursDir: path.join(tmpDir, "tours"),
    localTourStorageDir: path.join(tmpDir, "storage"),
    rfMapPath: path.join(tmpDir, "rf.json"),
    bimPath: path.join(tmpDir, "bim.json"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    mqttClient: mockMqtt,
    haClient: mockHa,
    frigateClient: noop,
    clusterClient: noop,
  });

  const addr = await app.start();
  const base = `http://127.0.0.1:${addr.port}/home-hub`;
  try {
    const htmlRes = await fetch(`${base}/lights`);
    assert.strictEqual(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert(html.includes("./shared-ui/tokens.css"));
    assert(html.indexOf("./shared-ui/tokens.css") < html.indexOf("./lights.css"));
    assert.strictEqual((html.match(/<h1\b/gi) || []).length, 1);
    assert(html.includes("./lights.js"));
    assert(!/\bstyle\s*=/i.test(html), "lights.html must not contain inline style attributes");

    const slashRes = await fetch(`${base}/lights/`, { redirect: "manual" });
    assert.strictEqual(slashRes.status, 302);
    assert.strictEqual(slashRes.headers.get("location"), "/home-hub/lights");

    const apiRes = await fetch(`${base}/api/lights`);
    assert.strictEqual(apiRes.status, 200);
    const lightsJson = await apiRes.json();
    assert.strictEqual(lightsJson.ok, true);
    assert.strictEqual(lightsJson.lightsTotal, 5);
    assert(!JSON.stringify(lightsJson).includes("cluster-power"));

    // 1. Critical plug rejected with 403
    const critRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "z2m", target: "cluster-power", state: "OFF" }),
    });
    assert.strictEqual(critRes.status, 403);

    // 2. Single Z2M light with brightnessPct
    const z2mRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "z2m", target: "Kitchen fan light", state: "ON", brightnessPct: 50 }),
    });
    assert.strictEqual(z2mRes.status, 200);
    assert.strictEqual(z2mCalls[0].target, "Kitchen fan light ");
    assert.strictEqual(z2mCalls[0].payload.state, "ON");
    assert.strictEqual(z2mCalls[0].payload.brightness, 127);

    // 3. Single lamp switch toggle (must NOT send brightness)
    const swRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "z2m", target: "Bedroom 2 moon plug", kind: "switch", state: "ON", brightnessPct: 80 }),
    });
    assert.strictEqual(swRes.status, 200);
    assert.deepStrictEqual(z2mCalls[1].payload, { state: "ON" });

    // 4. Single HA light toggle
    const haRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "ha", target: "light.media_room_light", state: "ON", brightnessPct: 100 }),
    });
    assert.strictEqual(haRes.status, 200);
    assert.strictEqual(haCalls[0].domain, "light");
    assert.strictEqual(haCalls[0].service, "turn_on");
    assert.strictEqual(haCalls[0].data.entity_id, "light.media_room_light");
    assert.strictEqual(haCalls[0].data.brightness, 254);

    // 5. Room toggle + brightnessPct (kitchen group)
    const rmRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: "kitchen", brightnessPct: 75 }),
    });
    assert.strictEqual(rmRes.status, 200);
    assert(z2mCalls.some((c) => c.target === "kitchen" && c.payload.state === "ON" && c.payload.brightness === 191));

    // 6. Floor toggle + scope=all OFF
    const flRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ floorId: "upstairs", state: "OFF" }),
    });
    assert.strictEqual(flRes.status, 200);

    const allRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "all", state: "OFF" }),
    });
    assert.strictEqual(allRes.status, 200);
    assert(haCalls.some((c) => c.domain === "light" && c.service === "turn_off" && c.data.entity_id === "light.media_room_light"));
    assert(!z2mCalls.some((c) => c.target === "cluster-power"));

    // 7. Room toggle skips offline bulbs, direct single-light control reaches offline bulb, allOffline room returns skippedOffline
    const callsBeforeBed = z2mCalls.length;
    const bedRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: "bedroom", state: "ON" }),
    });
    assert.strictEqual(bedRes.status, 200);
    const bedCalls = z2mCalls.slice(callsBeforeBed);
    assert(bedCalls.some((c) => c.target === "Master bedroom bedside" && c.payload.state === "ON"));
    assert(!bedCalls.some((c) => c.target === "Master bedroom overhead 1"), "Room toggle must skip offline lights");

    const retryOfflineRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "z2m", target: "Master bedroom overhead 1", state: "OFF" }),
    });
    assert.strictEqual(retryOfflineRes.status, 200);
    assert(z2mCalls.some((c) => c.target === "Master bedroom overhead 1" && c.payload.state === "OFF"), "Manual single-light control must still allow offline retry");

    const shedRes = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: "shed", state: "OFF" }),
    });
    assert.strictEqual(shedRes.status, 200);
    const shedJson = await shedRes.json();
    assert.strictEqual(shedJson.skippedOffline, true);
    assert.strictEqual(shedJson.count, 0);

    console.log("[PASS] Lights HTTP API & Kindle UI routes integration tests passed");
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runSseAndMqttSubscriptionTests() {
  const net = require("net");
  const http = require("http");
  const { mqttWire } = require("../lib/shared-loader").loadShared("event-bus");

  // 1. Verify MQTT client subscribes to frigate/events and frigate/available (never frigate/#)
  const subChunks = [];
  let gotSub = false;
  const server = net.createServer((sock) => {
    sock.on("data", (chunk) => {
      if ((chunk[0] & 0xf0) === 0x10) {
        // CONNECT -> send CONNACK returnCode=0
        sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        return;
      }
      subChunks.push(chunk);
      if (Buffer.concat(subChunks).toString("utf8").includes("pocketcloud/v1/events/#")) {
        gotSub = true;
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const mqttPort = server.address().port;
  const mqClient = mqttMod.createMqttClient({ primaryHost: "127.0.0.1", fallbackHost: "127.0.0.1", port: mqttPort, nodeId: "test-sub" });
  mqClient.start();
  try {
    for (let i = 0; i < 40 && !gotSub; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const capturedSubBuf = subChunks.length ? Buffer.concat(subChunks) : null;
    assert(capturedSubBuf, "Expected MQTT SUBSCRIBE packet from mqtt-client");
    const subText = capturedSubBuf.toString("utf8");
    assert(subText.includes("frigate/events"), "Expected frigate/events subscription");
    assert(subText.includes("frigate/available"), "Expected frigate/available subscription");
    assert(!subText.includes("frigate/#"), "Must NOT subscribe to wildcard frigate/#");
  } finally {
    mqClient.stop();
    await new Promise((resolve) => server.close(resolve));
  }

  // 2. Verify SSE /api/stream and /api/lights/stream clean up disconnected clients cleanly
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-sse-"));
  const { EventEmitter } = require("events");
  const mockMqtt = new EventEmitter();
  mockMqtt.start = () => {};
  mockMqtt.stop = () => {};
  mockMqtt.updateHost = () => {};
  mockMqtt.getSnapshot = () => ({ connected: true, devices: [], groups: [], activity: [] });
  const noop = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() {
      return { reachable: false, cameras: [], entities: [], pucks: [], summary: { onlineNodes: 1, totalNodes: 1 }, nodes: [] };
    },
  };
  const app = createHomeHubApp({
    port: 0,
    configPath: path.join(tmpDir, "cfg.json"),
    floorplanPath: path.join(tmpDir, "fp.json"),
    toursDir: path.join(tmpDir, "tours"),
    localTourStorageDir: path.join(tmpDir, "storage"),
    rfMapPath: path.join(tmpDir, "rf.json"),
    bimPath: path.join(tmpDir, "bim.json"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    mqttClient: mockMqtt,
    haClient: noop,
    frigateClient: noop,
    clusterClient: noop,
  });
  const addr = await app.start();
  try {
    for (const streamPath of ["/home-hub/api/stream", "/home-hub/api/lights/stream"]) {
      await new Promise((resolve, reject) => {
        const req = http.get({ host: "127.0.0.1", port: addr.port, path: streamPath }, (res) => {
          assert.strictEqual(res.statusCode, 200);
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        });
        req.on("error", () => {});
        setTimeout(() => reject(new Error(`Timeout waiting for SSE data on ${streamPath}`)), 3000);
      });
    }
    await new Promise((r) => setTimeout(r, 50));
    mockMqtt.emit("update", { kind: "z2m_device_state", detail: { name: "Test", state: {} } });
    await new Promise((r) => setTimeout(r, 250));
    const h = await fetch(`http://127.0.0.1:${addr.port}/home-hub/api/health`);
    assert.strictEqual(h.status, 200);
    console.log("[PASS] SSE cleanup and narrowed Frigate MQTT topic tests passed");
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runConfigSecurityTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "home-hub-cfg-sec-"));
  const cfgPath = path.join(tmpDir, "config.json");
  const noop = {
    start() {}, stop() {}, updateConfig() {},
    getSnapshot() { return { reachable: false, authenticated: false, entityCount: 0, entities: [], cameras: [], summary: { onlineNodes: 1, totalNodes: 1 }, nodes: [] }; },
  };
  const mockMqtt = Object.assign(new (require("events"))(), {
    start() {}, stop() {}, updateHost() {},
    getSnapshot() { return { connected: false, devices: [], groups: [], activity: [] }; },
  });
  const app = createHomeHubApp({
    port: 0,
    configPath: cfgPath,
    floorplanPath: path.join(tmpDir, "fp.json"),
    toursDir: path.join(tmpDir, "tours"),
    localTourStorageDir: path.join(tmpDir, "storage"),
    rfMapPath: path.join(tmpDir, "rf.json"),
    bimPath: path.join(tmpDir, "bim.json"),
    keyframesDir: path.join(tmpDir, "kf"),
    mapsDir: path.join(tmpDir, "maps"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    mqttClient: mockMqtt,
    haClient: noop,
    frigateClient: noop,
    clusterClient: noop,
  });
  const addr = await app.start();
  try {
    const base = `http://127.0.0.1:${addr.port}/home-hub`;
    const r1 = await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ haUrl: "http://192.0.2.50:8123", haToken: "secret-ha-token-123" }),
    });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(configMod.loadConfig(cfgPath).haToken, "secret-ha-token-123");

    // Changing haUrl without supplying haToken must clear the stored credential
    const r2 = await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ haUrl: "http://192.0.2.99:8123" }),
    });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(configMod.loadConfig(cfgPath).haToken, "");

    // Sec-Fetch-Site: cross-site must be rejected
    const r3 = await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ tempUnit: "C" }),
    });
    assert.strictEqual(r3.status, 403);
    console.log("[PASS] Home Hub config credential isolation & CSRF tests passed");
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runHaDeviceSyncAndControlTests() {
  // 1. parseRegistryPayload enriches devices, entityMeta, and device->entity area inheritance
  const reg = haClientMod.parseRegistryPayload({
    floors: [{ id: "downstairs", name: "Downstairs" }],
    areas: [{ id: "office", name: "Office", floor: "downstairs", entities: [] }],
    devices: [
      { id: "dev_govee_1", name: "H610A", manufacturer: "Govee", model: "H610A", areaId: "office", areaName: "Office", integration: "govee_light_local" },
      { id: "dev_govee_2", name: "H6609", manufacturer: "Govee", model: "H6609", areaId: null, areaName: null, integration: "govee_light_local" },
      { id: "dev_aosmith", name: "Basement Heat Pump Water Heater", manufacturer: "A.O. Smith", model: "HPTU-50", areaId: null, areaName: null, integration: "aosmith" },
      { id: "dev_hottub", name: "Hot tub water", manufacturer: "YoLink", model: "YS8004", areaId: "hot_tub", areaName: "Hot Tub", integration: "yolink" },
    ],
    entityMap: [
      ["light.h610a", "dev_govee_1", "govee_light_local"],
      ["light.h6609", "dev_govee_2", "govee_light_local"],
      ["light.h6609_2", "dev_govee_2", "govee_light_local"],
      ["water_heater.ao_smith", "dev_aosmith", "aosmith"],
      ["sensor.temperature_sensor_temperature", "dev_hottub", "yolink"],
      ["sensor.temperature_sensor_battery", "dev_hottub", "yolink"],
    ],
  });
  assert.strictEqual(reg.entityMeta.get("light.h610a").manufacturer, "Govee");
  assert.strictEqual(reg.entityMeta.get("light.h610a").integration, "govee_light_local");
  assert.strictEqual(reg.entityToArea.get("light.h610a").areaName, "Office");
  assert.strictEqual(reg.devicesById.get("dev_govee_2").entityIds.length, 2);

  // 2. parseColorInput supports named colors, hex, and RGB arrays
  assert.deepStrictEqual(parseColorInput({ color: "green" }), [0, 255, 0]);
  assert.deepStrictEqual(parseColorInput({ color: "#112233" }), [17, 34, 51]);
  assert.deepStrictEqual(parseColorInput({ rgbColor: [255, 10, 20] }), [255, 10, 20]);

  // 3. buildUnifiedOverview merges HA controllable entities + grouped sensor devices & deduplicates Z2M
  const haMockSnap = {
    reachable: true,
    authenticated: true,
    hasToken: true,
    activeUrl: "http://127.0.0.1:8123",
    areas: reg.areas,
    integrations: [
      { domain: "govee_light_local", entityCount: 3, deviceCount: 2 },
      { domain: "aosmith", entityCount: 1, deviceCount: 1 },
      { domain: "yolink", entityCount: 2, deviceCount: 1 },
    ],
    devices: [
      { id: "dev_govee_1", name: "H610A", manufacturer: "Govee", model: "H610A", areaId: "office", areaName: "Office", integration: "govee_light_local", entityIds: ["light.h610a"], domains: ["light"], primaryEntityId: "light.h610a", state: "on", online: true },
      { id: "dev_govee_2", name: "H6609", manufacturer: "Govee", model: "H6609", areaId: null, areaName: null, integration: "govee_light_local", entityIds: ["light.h6609", "light.h6609_2"], domains: ["light"], primaryEntityId: "light.h6609", state: "off", online: true },
      { id: "dev_aosmith", name: "Basement Heat Pump Water Heater", manufacturer: "A.O. Smith", model: "HPTU-50", areaId: null, areaName: null, integration: "aosmith", entityIds: ["water_heater.ao_smith"], domains: ["water_heater"], primaryEntityId: "water_heater.ao_smith", state: "heat_pump", online: true },
      { id: "dev_hottub", name: "Hot tub water", manufacturer: "YoLink", model: "YS8004", areaId: "hot_tub", areaName: "Hot Tub", integration: "yolink", entityIds: ["sensor.temperature_sensor_temperature", "sensor.temperature_sensor_battery"], domains: ["sensor"], primaryEntityId: "sensor.temperature_sensor_temperature", state: "59.5", online: true },
    ],
    entities: [
      { entityId: "light.h610a", domain: "light", state: "on", friendlyName: "H610A", attributes: { supported_color_modes: ["color_temp", "rgb"], brightness: 200 }, areaId: "office", areaName: "Office", deviceId: "dev_govee_1", deviceName: "H610A", manufacturer: "Govee", model: "H610A", integration: "govee_light_local" },
      { entityId: "light.h6609", domain: "light", state: "off", friendlyName: "H6609", attributes: { supported_color_modes: ["color_temp", "rgb"] }, areaId: null, areaName: null, deviceId: "dev_govee_2", deviceName: "H6609", manufacturer: "Govee", model: "H6609", integration: "govee_light_local" },
      { entityId: "light.h6609_2", domain: "light", state: "on", friendlyName: "H6609", attributes: { supported_color_modes: ["color_temp", "rgb"] }, areaId: null, areaName: null, deviceId: "dev_govee_2", deviceName: "H6609", manufacturer: "Govee", model: "H6609", integration: "govee_light_local" },
      { entityId: "water_heater.ao_smith", domain: "water_heater", state: "heat_pump", friendlyName: "Basement Heat Pump Water Heater", attributes: { temperature: 120, operation_mode: "heat_pump" }, areaId: null, areaName: null, deviceId: "dev_aosmith", deviceName: "Basement Heat Pump Water Heater", manufacturer: "A.O. Smith", model: "HPTU-50", integration: "aosmith" },
      { entityId: "sensor.temperature_sensor_temperature", domain: "sensor", state: "59.5", friendlyName: "Hot tub water Temperature", attributes: { device_class: "temperature", unit_of_measurement: "°F" }, areaId: "hot_tub", areaName: "Hot Tub", deviceId: "dev_hottub", deviceName: "Hot tub water", manufacturer: "YoLink", model: "YS8004", integration: "yolink" },
      { entityId: "sensor.temperature_sensor_battery", domain: "sensor", state: "100", friendlyName: "Hot tub water Battery", attributes: { device_class: "battery", unit_of_measurement: "%" }, areaId: "hot_tub", areaName: "Hot Tub", deviceId: "dev_hottub", deviceName: "Hot tub water", manufacturer: "YoLink", model: "YS8004", integration: "yolink" },
      { entityId: "light.foyer_light", domain: "light", state: "on", friendlyName: "Foyer light", attributes: { supported_color_modes: ["brightness"] }, areaId: "foyer", areaName: "Foyer", deviceId: "z2m_dup", deviceName: "Foyer light", manufacturer: "Sengled", model: "E11", integration: "mqtt" },
    ],
  };

  const ov = houseMod.buildUnifiedOverview({
    mqtt: {
      connected: true,
      devices: [
        { friendlyName: "Foyer light", ieee: "0xabc", type: "EndDevice", capabilities: { hasLight: true }, state: { state: "ON" } },
      ],
      groups: [],
      activity: [],
    },
    ha: haMockSnap,
    frigate: { reachable: false, cameras: [] },
    cluster: { reachable: false, summary: {}, nodes: [] },
    wifi: { reachable: false, pucks: [] },
    config: { energyRateKwh: 0.16, haUrl: "http://127.0.0.1:8123" },
  });
  assert.strictEqual(ov.homeAssistant.devices.length, 4);
  assert.strictEqual(ov.homeAssistant.sections.waterHeaters.length, 1);
  const allRoomDevices = ov.house.floors.flatMap((fl) => fl.rooms.flatMap((r) => r.devices));
  // Foyer light should NOT be duplicated as ha:light.foyer_light
  assert(!allRoomDevices.some((d) => d.id === "ha:light.foyer_light"), "Z2M device should not be duplicated from HA");
  assert(allRoomDevices.some((d) => d.id === "ha:light.h610a" && d.manufacturer === "Govee"));
  assert(allRoomDevices.some((d) => d.id === "ha:light.h6609_2" && d.displayName === "Govee H6609 #2"));
  assert(allRoomDevices.some((d) => d.id === "ha:water_heater.ao_smith" && d.roomId === "basement"));
  assert(allRoomDevices.some((d) => d.id === "ha-dev:dev_hottub" && d.manufacturer === "YoLink"));

  // 4. Live HTTP endpoints: /api/entities, /api/ha/devices, /api/control
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "home-hub-ha-ctrl-"));
  const haCalls = [];
  const z2mCalls = [];
  const mockHa = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() { return haMockSnap; },
    getState(eid) {
      const found = haMockSnap.entities.find((e) => e.entityId === eid);
      return found ? { entity_id: found.entityId, state: found.state, attributes: { friendly_name: found.friendlyName, ...found.attributes } } : null;
    },
    async callService(domain, service, data) {
      haCalls.push({ domain, service, data });
      return { ok: true, status: 200, data: [] };
    },
  };
  const mockMqtt = Object.assign(new (require("events"))(), {
    start() {},
    stop() {},
    updateHost() {},
    getSnapshot() {
      return {
        connected: true,
        devices: [
          { friendlyName: "Foyer light", ieee: "0xabc", type: "EndDevice", capabilities: { hasLight: true }, state: { state: "ON" } },
          { friendlyName: "cluster-power", ieee: "0xdef", type: "Router", capabilities: { hasSwitch: true }, state: { state: "ON" } },
        ],
        groups: [],
        activity: [],
      };
    },
    setZ2m(target, payload) {
      z2mCalls.push({ target, payload });
      return { ok: true, target, payload };
    },
  });
  const noop = { start() {}, stop() {}, updateConfig() {}, getSnapshot() { return { reachable: false, cameras: [], summary: { onlineNodes: 1, totalNodes: 1 }, nodes: [] }; } };

  const app = createHomeHubApp({
    port: 0,
    configPath: path.join(tmpDir, "cfg.json"),
    floorplanPath: path.join(tmpDir, "fp.json"),
    toursDir: path.join(tmpDir, "tours"),
    localTourStorageDir: path.join(tmpDir, "storage"),
    rfMapPath: path.join(tmpDir, "rf.json"),
    bimPath: path.join(tmpDir, "bim.json"),
    keyframesDir: path.join(tmpDir, "kf"),
    mapsDir: path.join(tmpDir, "maps"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    mqttClient: mockMqtt,
    haClient: mockHa,
    frigateClient: noop,
    clusterClient: noop,
  });
  const addr = await app.start();
  try {
    const base = `http://127.0.0.1:${addr.port}/home-hub`;

    // Search Govee entities across /api/entities & /api/ha/devices
    const entRes = await fetch(`${base}/api/entities?q=govee`);
    assert.strictEqual(entRes.status, 200);
    const entJson = await entRes.json();
    assert(entJson.items.some((i) => i.entityId === "light.h610a"), "Search ?q=govee finds light.h610a via manufacturer");

    const haDevRes = await fetch(`${base}/api/ha/devices?integration=yolink`);
    assert.strictEqual(haDevRes.status, 200);
    const haDevJson = await haDevRes.json();
    assert.strictEqual(haDevJson.deviceCount, 1);
    assert.strictEqual(haDevJson.devices[0].name, "Hot tub water");

    // Control Govee strip in green via /api/control
    const ctrlGreen = await fetch(`${base}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "H610A", state: "ON", color: "green", brightnessPct: 80 }),
    });
    assert.strictEqual(ctrlGreen.status, 200);
    const greenJson = await ctrlGreen.json();
    assert.strictEqual(greenJson.source, "ha");
    assert.strictEqual(greenJson.target, "light.h610a");
    assert.strictEqual(haCalls[0].domain, "light");
    assert.strictEqual(haCalls[0].service, "turn_on");
    assert.deepStrictEqual(haCalls[0].data.rgb_color, [0, 255, 0]);
    assert.strictEqual(haCalls[0].data.brightness, 203);

    // Control A.O. Smith water heater temperature via /api/control
    const ctrlWh = await fetch(`${base}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "water_heater.ao_smith", temperature: 125, operationMode: "heat_pump" }),
    });
    assert.strictEqual(ctrlWh.status, 200);
    assert.strictEqual(haCalls[1].domain, "water_heater");
    assert.strictEqual(haCalls[1].service, "set_temperature");
    assert.strictEqual(haCalls[1].data.temperature, 125);

    // Control Z2M device via unified /api/control + critical plug guard
    const ctrlZ2m = await fetch(`${base}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "Foyer light", state: "OFF" }),
    });
    assert.strictEqual(ctrlZ2m.status, 200);
    assert.strictEqual(z2mCalls[0].target, "Foyer light");

    const ctrlCrit = await fetch(`${base}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "cluster-power", state: "OFF" }),
    });
    assert.strictEqual(ctrlCrit.status, 409);

    console.log("[PASS] Home Hub HA registry sync & unified control tests passed");
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  runSyntaxChecks();
  runMqttPacketTests();
  runHouseModelTests();
  runLightsModelTests();
  runFloorplanStoreTests();
  runRfMapperTests();
  await runMeshPokerTests();
  runBimEngineTests();
  await runZigbeeMeshBimTests();
  await runHttpIntegrationTests();
  await runLightsHttpIntegrationTests();
  await runZ2mControlAndRoomLightsTests();
  await runRfHttpIntegrationTests();
  await runBimHttpIntegrationTests();
  await runGoogleWifiTests();
  await runSseAndMqttSubscriptionTests();
  await runConfigSecurityTests();
  await runHaDeviceSyncAndControlTests();
  await runBleLightBridgeTests();
  await runTuyaLightBridgeTests();
  await runCameraPtzAndStreamTests();
  console.log("ALL HOME HUB TESTS PASSED");
}

async function runTuyaLightBridgeTests() {
  const mq = mqttMod.createMqttClient({ nodeId: "test-tuya" });
  mq.handlePublish(
    "pocketcloud/v1/tuya-lights/star-projector/availability",
    "online"
  );
  mq.handlePublish(
    "pocketcloud/v1/tuya-lights/star-projector/state",
    JSON.stringify({
      id: "star-projector",
      name: "The Universe (Star Projector)",
      roomId: "sitting_room",
      gwId: "ebc6abc47d69e8bdebblhk",
      productKey: "testproductkey01",
      ip: "192.0.2.36",
      version: "3.3",
      state: "ON",
      online: true,
      tuyaConnected: true,
      needsLocalKey: false,
      brightness: 217,
      brightnessPct: 85,
      color: { r: 255, g: 40, b: 80 },
      effect: "candy_cane",
      effectList: ["candy_cane", "christmas_twinkle", "rainbow_wave", "color_warm", "app_show", "solid"],
      laser: true,
      nebula: true,
      laserBrightness: 90,
      rotationSpeed: 45,
      host: "node-hdm",
    })
  );

  const snap = mq.getSnapshot();
  assert.strictEqual(snap.tuyaLights.length, 1);
  assert.strictEqual(snap.tuyaLights[0].id, "star-projector");
  assert.strictEqual(snap.tuyaLights[0].availability, "online");

  const haEntities = [
    {
      entityId: "light.the_universe_star_projector",
      domain: "light",
      state: "on",
      friendlyName: "The Universe (Star Projector)",
      integration: "mqtt",
      areaName: "Sitting Room",
      attributes: { friendly_name: "The Universe (Star Projector)", brightness: 217 },
    },
    {
      entityId: "light.the_universe",
      domain: "light",
      state: "on",
      friendlyName: "the universe",
      integration: "mqtt",
      areaName: "Sitting Room",
      attributes: { friendly_name: "the universe", brightness: 217 },
    },
  ];

  const ov = houseMod.buildUnifiedOverview({
    mqtt: snap,
    ha: { reachable: true, authenticated: true, entities: haEntities },
    frigate: { reachable: false, cameras: [] },
    cluster: { reachable: false, summary: { onlineNodes: 0, totalNodes: 0 }, nodes: [] },
    wifi: { reachable: false },
    config: {},
  });
  const sittingRoom = ov.house.floors
    .flatMap((f) => f.rooms)
    .find((r) => r.id === "sitting_room");
  assert(sittingRoom, "Sitting Room exists in overview");
  const tuyaDev = sittingRoom.devices.find((d) => d.id === "tuya-bridge:star-projector");
  assert(tuyaDev, "Star Projector placed in sitting_room");
  assert.strictEqual(tuyaDev.source, "tuya-bridge");

  const lightsPayload = lightsMod.buildLightsPayload(ov, snap);
  const lightsSr = lightsPayload.floors
    .flatMap((f) => f.rooms)
    .find((r) => r.id === "sitting_room");
  assert(lightsSr, "Sitting Room exists in lights payload");
  const tuyaLightsInSr = lightsSr.lights.filter((l) => l.name.toLowerCase().includes("universe"));
  assert.strictEqual(tuyaLightsInSr.length, 1, "HA MQTT Discovery duplicate suppressed");
  const starProj = tuyaLightsInSr[0];
  assert.strictEqual(starProj.id, "tuya-bridge:star-projector");
  assert.strictEqual(starProj.source, "tuya-bridge");
  assert.strictEqual(starProj.on, true);
  assert.strictEqual(starProj.laser, true);
  assert.strictEqual(starProj.nebula, true);
  assert.strictEqual(starProj.rotationSpeed, 45);
  assert.strictEqual(starProj.hasLaser, true);
  assert.strictEqual(starProj.hasNebula, true);
  assert.strictEqual(starProj.hasRotationSpeed, true);

  // Verify needsLocalKey forces offline status in lights-model cleanly
  const mqKeyWait = mqttMod.createMqttClient({ nodeId: "test-tuya-wait" });
  mqKeyWait.handlePublish(
    "pocketcloud/v1/tuya-lights/star-projector/state",
    JSON.stringify({
      id: "star-projector",
      name: "The Universe (Star Projector)",
      roomId: "sitting_room",
      state: "OFF",
      online: false,
      tuyaConnected: false,
      needsLocalKey: true,
      statusDetail: "Awaiting 16-char Tuya local_key",
    })
  );
  const ovWait = houseMod.buildUnifiedOverview({
    mqtt: mqKeyWait.getSnapshot(),
    ha: { reachable: false, authenticated: false, entities: [] },
    frigate: { reachable: false, cameras: [] },
    cluster: { reachable: false, summary: { onlineNodes: 0, totalNodes: 0 }, nodes: [] },
    wifi: { reachable: false },
    config: {},
  });
  const lightsWait = lightsMod.buildLightsPayload(ovWait, mqKeyWait.getSnapshot());
  const waitLight = lightsWait.floors.flatMap((f) => f.rooms).find((r) => r.id === "sitting_room").lights[0];
  assert.strictEqual(waitLight.online, false);
  assert.strictEqual(waitLight.needsLocalKey, true);
  assert.strictEqual(waitLight.statusDetail, "Awaiting 16-char Tuya local_key");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "home-hub-tuya-"));
  const tuyaPublishes = [];
  const mockMqtt = Object.assign(new (require("events"))(), {
    start() {},
    stop() {},
    updateHost() {},
    getSnapshot() {
      return snap;
    },
    setZ2m(target, payload) {
      return { ok: true, target, payload };
    },
    setBleLight(target, payload) {
      return { ok: true, target, payload };
    },
    setTuyaLight(target, payload) {
      tuyaPublishes.push({ target, payload });
      return { ok: true, topic: `pocketcloud/v1/tuya-lights/${target}/set`, payload };
    },
  });
  const noop = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() {
      return { reachable: false, authenticated: false, entityCount: 0, entities: [], cameras: [], summary: { onlineNodes: 1, totalNodes: 1 }, nodes: [] };
    },
  };
  const app = createHomeHubApp({
    port: 0,
    configPath: path.join(tmpDir, "config.json"),
    floorplanPath: path.join(tmpDir, "fp.json"),
    toursDir: path.join(tmpDir, "tours"),
    localTourStorageDir: path.join(tmpDir, "storage"),
    rfMapPath: path.join(tmpDir, "rf.json"),
    bimPath: path.join(tmpDir, "bim.json"),
    keyframesDir: path.join(tmpDir, "kf"),
    mapsDir: path.join(tmpDir, "maps"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    mqttClient: mockMqtt,
    haClient: noop,
    frigateClient: noop,
    clusterClient: noop,
  });
  const addr = await app.start();
  try {
    const base = `http://127.0.0.1:${addr.port}/home-hub`;
    const rSingle = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "tuya-bridge:star-projector",
        effect: "frozen_aurora",
        laser: false,
        rotationSpeed: 70,
      }),
    });
    assert.strictEqual(rSingle.status, 200);
    assert.strictEqual(tuyaPublishes[0].target, "star-projector");
    assert.strictEqual(tuyaPublishes[0].payload.state, "ON");
    assert.strictEqual(tuyaPublishes[0].payload.effect, "frozen_aurora");
    assert.strictEqual(tuyaPublishes[0].payload.laser, false);
    assert.strictEqual(tuyaPublishes[0].payload.rotationSpeed, 70);

    const rUnified = await fetch(`${base}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "the universe", state: "ON", effect: "candy_cane" }),
    });
    assert.strictEqual(rUnified.status, 200);
    assert.strictEqual(tuyaPublishes[1].target, "star-projector");
    assert.strictEqual(tuyaPublishes[1].payload.effect, "candy_cane");

    const rRoom = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: "sitting_room", state: "OFF" }),
    });
    assert.strictEqual(rRoom.status, 200);
    assert.strictEqual(tuyaPublishes[2].target, "star-projector");
    assert.strictEqual(tuyaPublishes[2].payload.state, "OFF");

    const rGroup = await fetch(`${base}/api/cmd/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actionId: "home.group.control",
        params: {
          group: "holiday_lights",
          state: "ON",
          tuyaTargets: ["star-projector"],
          effect: "christmas_twinkle",
        },
      }),
    });
    assert.strictEqual(rGroup.status, 200);
    assert.strictEqual(tuyaPublishes[3].target, "star-projector");
    assert.strictEqual(tuyaPublishes[3].payload.effect, "christmas_twinkle");

    console.log("[PASS] Home Hub Tuya light bridge & control tests passed");
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runBleLightBridgeTests() {
  const mq = mqttMod.createMqttClient({ nodeId: "test-ble" });
  mq.handlePublish(
    "pocketcloud/v1/ble-lights/christmas-star/availability",
    "online"
  );
  mq.handlePublish(
    "pocketcloud/v1/ble-lights/christmas-star/state",
    JSON.stringify({
      id: "christmas-star",
      name: "Christmas Star",
      roomId: "sitting_room",
      state: "ON",
      online: true,
      bleConnected: true,
      brightness: 204,
      brightnessPct: 80,
      color: { r: 255, g: 200, b: 110 },
      effect: "christmas_twinkle",
      effectList: ["christmas_twinkle", "candy_cane", "rainbow_wave", "solid"],
      host: "media-box-1",
      mac: "02:00:00:00:00:01",
    })
  );

  const snap = mq.getSnapshot();
  assert.strictEqual(snap.bleLights.length, 1);
  assert.strictEqual(snap.bleLights[0].id, "christmas-star");
  assert.strictEqual(snap.bleLights[0].availability, "online");

  const ov = houseMod.buildUnifiedOverview({
    mqtt: snap,
    ha: { reachable: false, authenticated: false, entities: [] },
    frigate: { reachable: false, cameras: [] },
    cluster: { reachable: false, summary: { onlineNodes: 0, totalNodes: 0 }, nodes: [] },
    wifi: { reachable: false },
    config: {},
  });
  const sittingRoom = ov.house.floors
    .flatMap((f) => f.rooms)
    .find((r) => r.id === "sitting_room");
  assert(sittingRoom, "Sitting Room exists in overview");
  const starDev = sittingRoom.devices.find((d) => d.id === "ble-bridge:christmas-star");
  assert(starDev, "Christmas Star placed in sitting_room");
  assert.strictEqual(starDev.source, "ble-bridge");

  const lightsPayload = lightsMod.buildLightsPayload(ov, snap);
  const lightsSr = lightsPayload.floors
    .flatMap((f) => f.rooms)
    .find((r) => r.id === "sitting_room");
  assert(lightsSr, "Sitting Room exists in lights payload");
  const starLight = lightsSr.lights.find((l) => l.id === "ble-bridge:christmas-star");
  assert(starLight, "Christmas Star mapped into lights payload");
  assert.strictEqual(starLight.source, "ble-bridge");
  assert.strictEqual(starLight.on, true);
  assert.strictEqual(starLight.brightnessPct, 80);
  assert.strictEqual(starLight.effect, "christmas_twinkle");
  assert.strictEqual(starLight.hasEffect, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "home-hub-ble-"));
  const blePublishes = [];
  const mockMqtt = Object.assign(new (require("events"))(), {
    start() {},
    stop() {},
    updateHost() {},
    getSnapshot() {
      return snap;
    },
    setZ2m(target, payload) {
      return { ok: true, target, payload };
    },
    setBleLight(target, payload) {
      blePublishes.push({ target, payload });
      return { ok: true, topic: `pocketcloud/v1/ble-lights/${target}/set`, payload };
    },
  });
  const noop = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() {
      return { reachable: false, authenticated: false, entityCount: 0, entities: [], cameras: [], summary: { onlineNodes: 1, totalNodes: 1 }, nodes: [] };
    },
  };
  const app = createHomeHubApp({
    port: 0,
    configPath: path.join(tmpDir, "config.json"),
    floorplanPath: path.join(tmpDir, "fp.json"),
    toursDir: path.join(tmpDir, "tours"),
    localTourStorageDir: path.join(tmpDir, "storage"),
    rfMapPath: path.join(tmpDir, "rf.json"),
    bimPath: path.join(tmpDir, "bim.json"),
    keyframesDir: path.join(tmpDir, "kf"),
    mapsDir: path.join(tmpDir, "maps"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    mqttClient: mockMqtt,
    haClient: noop,
    frigateClient: noop,
    clusterClient: noop,
  });
  const addr = await app.start();
  try {
    const base = `http://127.0.0.1:${addr.port}/home-hub`;
    const rSingle = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "ble-bridge:christmas-star",
        effect: "candy_cane",
        brightnessPct: 65,
      }),
    });
    assert.strictEqual(rSingle.status, 200);
    assert.strictEqual(blePublishes[0].target, "christmas-star");
    assert.strictEqual(blePublishes[0].payload.state, "ON");
    assert.strictEqual(blePublishes[0].payload.effect, "candy_cane");
    assert.strictEqual(blePublishes[0].payload.brightnessPct, 65);

    const rRoom = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: "sitting_room", state: "OFF" }),
    });
    assert.strictEqual(rRoom.status, 200);
    assert.strictEqual(blePublishes[1].target, "christmas-star");
    assert.strictEqual(blePublishes[1].payload.state, "OFF");

    const rUnified = await fetch(`${base}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "Christmas Star", state: "ON", effect: "rainbow_wave" }),
    });
    assert.strictEqual(rUnified.status, 200);
    assert.strictEqual(blePublishes[2].target, "christmas-star");
    assert.strictEqual(blePublishes[2].payload.effect, "rainbow_wave");

    console.log("[PASS] Home Hub BLE light bridge & control tests passed");
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runCameraPtzAndStreamTests() {
  const http = require("http");

  assert.strictEqual(extractHostFromProducer({ remote_addr: "192.0.2.30:554", url: "rtsp://thingino:thingino@192.0.2.30:554/ch0" }), "192.0.2.30");
  assert.strictEqual(extractHostFromProducer({ url: "rtsp://thingino:thingino@192.0.2.40:554/ch0" }), "192.0.2.40");
  assert.strictEqual(extractHostFromProducer({ url: "ffmpeg:mj_wyze_full#video=h264" }), null);
  assert.strictEqual(extractHostFromProducer({ remote_addr: "127.0.0.1:8554" }), null);

  let motorState = { xpos: 1295, ypos: 355, xmax: 2590, ymax: 710, speed: 900, invert: "0", status: "0" };
  let presets = [{ id: 0, description: "Home", x: 1295, y: 355 }];
  let nextPresetId = 1;
  let validCookie = "thingino_session=sess1";
  let forceExpireOnce = false;
  const motorCalls = [];

  const mockThingino = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/x/login.cgi" && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        if (body.username === "root" && body.password === "thingino") {
          validCookie = `thingino_session=sess_${Date.now()}`;
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Set-Cookie": `${validCookie}; Path=/; HttpOnly`,
          });
          res.end(JSON.stringify({ success: true }));
        } else {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: 401, message: "Invalid" } }));
        }
      });
      return;
    }

    if (u.pathname === "/x/json-motor.cgi") {
      const cookie = String(req.headers.cookie || "");
      if (forceExpireOnce || !cookie.includes(validCookie)) {
        forceExpireOnce = false;
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Authentication required" }));
        return;
      }
      const d = u.searchParams.get("d");
      motorCalls.push({ d, x: u.searchParams.get("x"), y: u.searchParams.get("y"), n: u.searchParams.get("n"), description: u.searchParams.get("description") });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (d === "i") {
        return res.end(JSON.stringify({
          code: 200,
          result: "success",
          message: {
            status: "0",
            xpos: String(motorState.xpos),
            ypos: String(motorState.ypos),
            xmax: String(motorState.xmax),
            ymax: String(motorState.ymax),
            speed: String(motorState.speed),
            invert: motorState.invert,
          },
        }));
      }
      if (d === "j") {
        return res.end(JSON.stringify({
          code: 200,
          result: "success",
          message: {
            status: "0",
            xpos: String(motorState.xpos),
            ypos: String(motorState.ypos),
            speed: String(motorState.speed),
            invert: motorState.invert,
          },
        }));
      }
      if (d === "g") {
        motorState.xpos = Math.max(0, Math.min(motorState.xmax, motorState.xpos + Number(u.searchParams.get("x") || 0)));
        motorState.ypos = Math.max(0, Math.min(motorState.ymax, motorState.ypos + Number(u.searchParams.get("y") || 0)));
        return res.end(JSON.stringify({ code: 200, result: "success" }));
      }
      if (d === "h" || d === "x") {
        motorState.xpos = Math.max(0, Math.min(motorState.xmax, Number(u.searchParams.get("x") || 0)));
        motorState.ypos = Math.max(0, Math.min(motorState.ymax, Number(u.searchParams.get("y") || 0)));
        return res.end(JSON.stringify({ code: 200, result: "success" }));
      }
      if (d === "s" || d === "r") {
        return res.end(JSON.stringify({ code: 200, result: "success" }));
      }
      if (d === "pg") {
        return res.end(JSON.stringify({ code: 200, result: "success", message: { presets } }));
      }
      if (d === "ps") {
        const desc = u.searchParams.get("description") || "Saved";
        presets.push({ id: nextPresetId++, description: desc, x: motorState.xpos, y: motorState.ypos });
        return res.end(JSON.stringify({ code: 200, result: "success", message: { status: "saved" } }));
      }
      if (d === "pr") {
        const id = Number(u.searchParams.get("n"));
        const p = presets.find((x) => x.id === id);
        if (p) {
          motorState.xpos = p.x;
          motorState.ypos = p.y;
        }
        return res.end(JSON.stringify({ code: 200, result: "success", message: { status: `preset ${id} run` } }));
      }
      if (d === "pd") {
        const id = Number(u.searchParams.get("n"));
        presets = presets.filter((x) => x.id !== id);
        return res.end(JSON.stringify({ code: 200, result: "success", message: { status: `preset ${id} deleted` } }));
      }
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => mockThingino.listen(0, "127.0.0.1", resolve));
  const thinginoPort = mockThingino.address().port;

  const mockFrigate = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/api/version") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end("0.17.0");
    }
    if (u.pathname === "/api/stats") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({
        cameras: {
          wyze_pan_v1: { camera_fps: 5.0, detection_enabled: true },
          fixed_cam: { camera_fps: 5.0, detection_enabled: true },
        },
        detectors: { coral: { inference_speed: 9.2, pid: 100 } },
      }));
    }
    if (u.pathname === "/api/config") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({
        cameras: {
          wyze_pan_v1: { enabled: true, detect: { enabled: true, width: 768, height: 432 } },
          fixed_cam: { enabled: true, detect: { enabled: true, width: 640, height: 360 } },
        },
      }));
    }
    if (u.pathname === "/api/go2rtc/streams") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({
        wyze_pan_v1: { producers: [{ remote_addr: "127.0.0.1:554", url: "rtsp://thingino:thingino@198.51.100.30:554/ch0" }] },
        wyze_pan_v1_sub: { producers: [{ remote_addr: "198.51.100.30:554", url: "rtsp://thingino:thingino@198.51.100.30:554/ch1" }] },
        fixed_cam: { producers: [{ url: "ffmpeg:fixed_cam_full#video=h264" }] },
      }));
    }
    if (u.pathname === "/api/go2rtc/api/stream.mp4") {
      const src = u.searchParams.get("src");
      res.writeHead(200, { "Content-Type": 'video/mp4; codecs="avc1.4D4029,mp4a.40.2"' });
      return res.end(Buffer.from(`MP4:${src}`));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end("[]");
  });

  await new Promise((resolve) => mockFrigate.listen(0, "127.0.0.1", resolve));
  const frigatePort = mockFrigate.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "home-hub-ptz-"));
  const frClient = createFrigateClient({ url: `http://127.0.0.1:${frigatePort}` });
  const ptzClient = createCameraPtzClient({
    frigateClient: frClient,
    port: thinginoPort,
    probeUpstream: true,
  });

  const noop = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot() {
      return { reachable: false, authenticated: false, entityCount: 0, entities: [], cameras: [], devices: [], summary: { onlineNodes: 1, totalNodes: 1 }, nodes: [] };
    },
  };
  const app = createHomeHubApp({
    port: 0,
    configPath: path.join(tmpDir, "config.json"),
    floorplanPath: path.join(tmpDir, "fp.json"),
    toursDir: path.join(tmpDir, "tours"),
    localTourStorageDir: path.join(tmpDir, "storage"),
    rfMapPath: path.join(tmpDir, "rf.json"),
    bimPath: path.join(tmpDir, "bim.json"),
    keyframesDir: path.join(tmpDir, "kf"),
    mapsDir: path.join(tmpDir, "maps"),
    basePath: "/home-hub",
    skipReplication: true,
    disableWifiPolling: true,
    probeUpstream: true,
    mqttClient: Object.assign(new (require("events"))(), { start() {}, stop() {}, updateHost() {}, getSnapshot: () => ({ connected: false, devices: [] }) }),
    haClient: noop,
    frigateClient: frClient,
    cameraPtzClient: ptzClient,
    clusterClient: noop,
  });

  const addr = await app.start();
  try {
    await frClient.refresh();
    // Point probe at 127.0.0.1 mock Thingino server
    assert.strictEqual(frClient.getCameraSourceHost("wyze_pan_v1"), "198.51.100.30");
    assert.strictEqual(frClient.getCameraSourceHost("fixed_cam"), null);
    const probed = await ptzClient.probeCamera("wyze_pan_v1", "127.0.0.1");
    assert.strictEqual(probed.supported, true);
    assert.strictEqual(probed.xmax, 2590);
    assert.strictEqual(probed.ymax, 710);
    assert.strictEqual(probed.presets.length, 1);

    const frSnap = frClient.getSnapshot();
    const wyzeCam = frSnap.cameras.find((c) => c.name === "wyze_pan_v1");
    assert(wyzeCam && wyzeCam.liveStreams.length === 2, "wyze_pan_v1 exposes HD & Sub liveStreams");
    assert.strictEqual(wyzeCam.streamUrl, "api/frigate/camera/wyze_pan_v1/stream.mp4?src=wyze_pan_v1");

    const base = `http://127.0.0.1:${addr.port}/home-hub`;

    // Overview includes ptz + liveStreams
    const ovRes = await fetch(`${base}/api/overview`);
    assert.strictEqual(ovRes.status, 200);
    const ovJson = await ovRes.json();
    const ovWyze = ovJson.frigate.cameras.find((c) => c.name === "wyze_pan_v1");
    assert(ovWyze && ovWyze.ptz && ovWyze.ptz.supported === true);
    assert.strictEqual(ovWyze.ptz.presets[0].description, "Home");

    // Stream proxy route
    const stRes = await fetch(`${base}/api/frigate/camera/wyze_pan_v1/stream.mp4?src=wyze_pan_v1_sub`);
    assert.strictEqual(stRes.status, 200);
    assert(String(stRes.headers.get("content-type")).includes("video/mp4"));
    assert.strictEqual(await stRes.text(), "MP4:wyze_pan_v1_sub");

    // PTZ GET status + 401 auto-reauth recovery
    forceExpireOnce = true;
    const ptzGetRes = await fetch(`${base}/api/frigate/camera/wyze_pan_v1/ptz`);
    assert.strictEqual(ptzGetRes.status, 200);
    const ptzGetJson = await ptzGetRes.json();
    assert.strictEqual(ptzGetJson.ptz.xpos, 1295);

    // PTZ relative move
    const moveRes = await fetch(`${base}/api/frigate/camera/wyze_pan_v1/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "move", dx: 200, dy: -100 }),
    });
    assert.strictEqual(moveRes.status, 200);
    const moveJson = await moveRes.json();
    assert.strictEqual(moveJson.ptz.xpos, 1495);
    assert.strictEqual(moveJson.ptz.ypos, 255);

    // PTZ goto with xPct / yPct + clamping
    const gotoRes = await fetch(`${base}/api/frigate/camera/wyze_pan_v1/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "goto", xPct: 1.5, yPct: 0.5 }),
    });
    assert.strictEqual(gotoRes.status, 200);
    const gotoJson = await gotoRes.json();
    assert.strictEqual(gotoJson.ptz.xpos, 2590);
    assert.strictEqual(gotoJson.ptz.ypos, 355);

    // Save preset, move home, jump to saved preset, delete preset
    const saveRes = await fetch(`${base}/api/frigate/camera/wyze_pan_v1/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "preset_save", description: "Doorway" }),
    });
    assert.strictEqual(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.strictEqual(saveJson.ptz.presets.length, 2);
    const doorwayId = saveJson.ptz.presets[1].id;

    const homeRes = await fetch(`${base}/api/frigate/camera/wyze_pan_v1/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "home" }),
    });
    assert.strictEqual(homeRes.status, 200);
    assert.strictEqual((await homeRes.json()).ptz.xpos, 1295);

    const goPresetRes = await fetch(`${base}/api/frigate/camera/wyze_pan_v1/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "preset_go", presetId: doorwayId }),
    });
    assert.strictEqual(goPresetRes.status, 200);
    assert.strictEqual((await goPresetRes.json()).ptz.xpos, 2590);

    const delRes = await fetch(`${base}/api/frigate/camera/wyze_pan_v1/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "preset_delete", presetId: doorwayId }),
    });
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual((await delRes.json()).ptz.presets.length, 1);

    // Unsupported camera returns 400
    const badRes = await fetch(`${base}/api/frigate/camera/fixed_cam/ptz`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "home" }),
    });
    assert.strictEqual(badRes.status, 400);

    assert(motorCalls.some((c) => c.d === "g" && c.x === "200" && c.y === "-100"));
    console.log("[PASS] Home Hub Camera PTZ & Live Stream integration tests passed");
  } finally {
    await app.stop();
    await new Promise((r) => mockThingino.close(r));
    await new Promise((r) => mockFrigate.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testWyzeBridgeBulbCamLights() {
  const http = require("http");
  const { createWyzeBridgeClient } = require("../lib/wyze-bridge-client");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-wyze-test-"));
  const stateFile = path.join(tmpDir, "wyze-lights.json");
  const calls = [];
  const mockWyze = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/cameras") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          {
            name: "back_foyer_door",
            nickname: "Back foyer door",
            model: "HL_BC",
            model_name: "Bulb Cam",
            ip: "192.0.2.33",
            mac: "F0C88B290A28",
            state: "streaming",
            stream_ok: true,
          },
          {
            name: "foyer_front_door",
            nickname: "Foyer front door",
            model: "HL_BC",
            model_name: "Bulb Cam",
            ip: "192.0.2.53",
            mac: "F0C88B2900B2",
            state: "streaming",
            stream_ok: true,
          },
          {
            name: "party_camera",
            nickname: "party camera",
            model: "WYZE_CAKP2JFUS",
            model_name: "V3",
            state: "streaming",
            stream_ok: true,
          },
        ])
      );
      return;
    }
    const m = req.url && req.url.match(/^\/api\/cameras\/([^/]+)\/property$/);
    if (req.method === "POST" && m) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        calls.push({ cam: decodeURIComponent(m[1]), ...parsed });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", property: parsed.property, value: parsed.value }));
      });
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise((r) => mockWyze.listen(0, "127.0.0.1", r));
  const wyzeUrl = `http://127.0.0.1:${mockWyze.address().port}`;
  const wyzeBridgeClient = createWyzeBridgeClient({ url: wyzeUrl, stateFile, pollIntervalMs: 0 });
  await wyzeBridgeClient.refresh();

  const mockFrigate = {
    start() {},
    stop() {},
    updateConfig() {},
    getSnapshot: () => ({
      reachable: true,
      version: "0.17.0",
      cameras: [
        { name: "back_foyer_door", cameraFps: 5.1, detectEnabled: true, snapshotUrl: "api/frigate/camera/back_foyer_door/latest.jpg" },
        { name: "foyer_front_door", cameraFps: 5.0, detectEnabled: true, snapshotUrl: "api/frigate/camera/foyer_front_door/latest.jpg" },
      ],
      detectors: [],
      events: [],
      reviews: [],
    }),
  };

  const mockMqtt = {
    on() {},
    start() {},
    stop() {},
    updateHost() {},
    setZ2m: () => ({ ok: true }),
    setBleLight: () => ({ ok: true }),
    setTuyaLight: () => ({ ok: true }),
    getSnapshot: () => ({
      connected: true,
      activeHost: "127.0.0.1",
      devices: [],
      groups: [],
      bleLights: [],
      tuyaLights: [],
      activity: [],
      media: { sessions: [], targets: [], recentProgress: [] },
      gamepad: { route: null, nodes: [] },
      clusterApps: [],
    }),
  };

  const app = createHomeHubApp({
    port: 0,
    configPath: path.join(tmpDir, "config.json"),
    mqttClient: mockMqtt,
    frigateClient: mockFrigate,
    wyzeBridgeClient,
    skipReplication: true,
    disableWifiPolling: true,
    probeUpstream: false,
    disableMqtt: true,
    disablePollers: true,
  });

  try {
    const addr = await app.start();
    const base = `http://127.0.0.1:${addr.port}/home-hub`;

    // 1. Overview includes both Bulb Cams (with spotlight metadata) & both lights in foyer
    const ov = await fetch(`${base}/api/overview`).then((r) => r.json());
    assert.strictEqual(ov.wyzeBridge.reachable, true);
    assert.strictEqual(ov.wyzeLights.length, 2);
    const foyer = ov.house.floors.flatMap((f) => f.rooms).find((r) => r.id === "foyer");
    assert(foyer, "foyer room missing");
    assert.strictEqual(foyer.cameras.length, 2);
    assert(foyer.cameras.every((c) => c.spotlight && c.spotlight.supported === true));
    assert(foyer.devices.some((d) => d.id === "wyze-bridge:back_foyer_door" && d.name === "Back Foyer Door Light"));
    assert(foyer.devices.some((d) => d.id === "wyze-bridge:foyer_front_door" && d.name === "Foyer Front Door Light"));

    // 2. Lights API lists both Bulb Cam lights under Foyer & Entry
    const lightsData = await fetch(`${base}/api/lights`).then((r) => r.json());
    const foyerLightsRoom = lightsData.floors.flatMap((f) => f.rooms).find((r) => r.id === "foyer");
    assert(foyerLightsRoom, "foyer missing from /api/lights");
    assert(foyerLightsRoom.lights.some((l) => l.source === "wyze-bridge" && l.target === "foyer_front_door" && l.online === true));
    assert(foyerLightsRoom.lights.some((l) => l.source === "wyze-bridge" && l.target === "back_foyer_door" && l.online === true));

    // 3. Direct camera spotlight endpoint toggles ON then OFF
    const spOn = await fetch(`${base}/api/frigate/camera/foyer_front_door/spotlight`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: "ON" }),
    }).then((r) => r.json());
    assert.strictEqual(spOn.ok, true);
    assert.strictEqual(spOn.state, "ON");

    // 4. /api/lights/control single-light toggle works for wyze-bridge
    const lOff = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "wyze-bridge", target: "foyer_front_door", state: "OFF" }),
    }).then((r) => r.json());
    assert.strictEqual(lOff.ok, true);

    // 5. /api/control matches friendly alias
    const dOn = await fetch(`${base}/api/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device: "back foyer light", state: "ON" }),
    }).then((r) => r.json());
    assert.strictEqual(dOn.ok, true);
    assert.strictEqual(dOn.source, "wyze-bridge");
    assert.strictEqual(dOn.target, "back_foyer_door");

    // 6. /api/lights/control room batch includes wyze-bridge lights
    const rOff = await fetch(`${base}/api/lights/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: "foyer", state: "OFF" }),
    }).then((r) => r.json());
    assert.strictEqual(rOff.ok, true);
    assert(rOff.results.some((x) => x.source === "wyze-bridge" && x.target === "back_foyer_door"));
    assert(rOff.results.some((x) => x.source === "wyze-bridge" && x.target === "foyer_front_door"));

    assert(calls.some((c) => c.cam === "foyer_front_door" && c.property === "spotlight" && c.value === "on"));
    assert(calls.some((c) => c.cam === "foyer_front_door" && c.property === "spotlight" && c.value === "off"));
    assert(calls.some((c) => c.cam === "back_foyer_door" && c.property === "spotlight" && c.value === "on"));
    assert(calls.some((c) => c.cam === "back_foyer_door" && c.property === "spotlight" && c.value === "off"));

    // State persisted to disk
    const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.strictEqual(persisted.states.foyer_front_door.state, "OFF");
    assert.strictEqual(persisted.states.back_foyer_door.state, "OFF");
    console.log("[PASS] Home Hub Wyze Bridge Bulb Cam spotlight tests passed");
  } finally {
    await app.stop();
    await new Promise((r) => mockWyze.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runAll() {
  await main();
  await testWyzeBridgeBulbCamLights();
}

runAll().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
