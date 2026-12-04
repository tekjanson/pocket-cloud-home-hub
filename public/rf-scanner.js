(() => {
  "use strict";

  const SVG_UNITS_PER_FOOT = 10;
  const STEP_THRESHOLD_MS2 = 1.35;
  const STEP_REFRACTORY_MS = 380;

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function normDeg(deg) {
    return ((deg % 360) + 360) % 360;
  }

  function circularBlendDeg(prev, next, alpha = 0.35) {
    if (prev === null || prev === undefined) return normDeg(next);
    const pr = (prev * Math.PI) / 180;
    const nr = (next * Math.PI) / 180;
    const x = (1 - alpha) * Math.cos(pr) + alpha * Math.cos(nr);
    const y = (1 - alpha) * Math.sin(pr) + alpha * Math.sin(nr);
    return normDeg((Math.atan2(y, x) * 180) / Math.PI);
  }

  function createRfScanner(callbacks = {}) {
    const cb = callbacks || {};
    const calibration = { northOffsetDeg: 0, strideFt: 2.3 };

    // USB state
    let usbMode = null; // "serial" | "webusb"
    let usbDevice = null;
    let serialPort = null;
    let serialReader = null;
    let serialWriter = null;
    let webusbInEp = null;
    let webusbOutEp = null;
    let usbReading = false;
    let usbTextBuf = "";
    let usbRadio = {
      connected: false,
      transport: null,
      portLabel: null,
      panId: null,
      channel: null,
      lqi: null,
      rssiDbm: null,
      beaconCount: 0,
      beacons: [],
      recentLines: [],
      ts: null,
    };

    // Sensor / PDR state
    let sensorsActive = false;
    let headingDeg = null;
    let pitchDeg = null;
    let rollDeg = null;
    let stepCount = 0;
    let anchor = { floor: 1, x: 400, y: 300 };
    let trail = [];
    let gravityMag = 9.81;
    let lastStepAt = 0;

    // Camera state
    let cameraStream = null;

    function emitUsb() {
      if (typeof cb.onRadioUpdate === "function") cb.onRadioUpdate({ ...usbRadio });
    }

    function emitSensor() {
      if (typeof cb.onSensorUpdate === "function") {
        cb.onSensorUpdate({
          active: sensorsActive,
          headingDeg,
          pitchDeg,
          rollDeg,
          stepCount,
          anchor: { ...anchor },
          trail: trail.slice(-120),
        });
      }
    }

    function parseRadioLine(rawLine) {
      const line = String(rawLine || "").replace(/\x1b\[[0-9;]*m/g, "").trim();
      if (!line) return;
      usbRadio.ts = new Date().toISOString();
      usbRadio.recentLines.push(line);
      if (usbRadio.recentLines.length > 25) usbRadio.recentLines.shift();

      const panMatch = line.match(/panId\s*(?:=|:|\s)?\s*(0x[0-9a-fA-F]{4})/i) || line.match(/pan\s*(?:id)?\s*[:=]\s*(0x[0-9a-fA-F]{4})/i);
      const chMatch = line.match(/channel\s*(?:=|:|\s)?\s*(\d{1,2})/i) || line.match(/\bch(?:an)?\s*[:=]\s*(\d{1,2})/i);
      const lqiMatch = line.match(/\blqi\s*[:=]?\s*(\d{1,3})/i);
      const rssiMatch = line.match(/\brssi\s*[:=]?\s*(-?\d{1,3})/i);
      const shortMatch = line.match(/(?:nodeId|short|addr)\s*[:=]?\s*(0x[0-9a-fA-F]{4})/i);
      const beaconCntMatch = line.match(/Beacons heard:\s*(\d+)/i);

      if (panMatch) usbRadio.panId = panMatch[1].toLowerCase();
      if (chMatch) usbRadio.channel = parseInt(chMatch[1], 10);
      if (lqiMatch) usbRadio.lqi = clamp(parseInt(lqiMatch[1], 10), 0, 255);
      if (rssiMatch) usbRadio.rssiDbm = clamp(parseInt(rssiMatch[1], 10), -110, 0);
      if (beaconCntMatch) usbRadio.beaconCount = parseInt(beaconCntMatch[1], 10);

      if (panMatch && (chMatch || lqiMatch || rssiMatch)) {
        const key = `${(panMatch[1] || "").toLowerCase()}:${chMatch ? chMatch[1] : "?"}:${shortMatch ? shortMatch[1].toLowerCase() : "0"}`;
        const existingIdx = usbRadio.beacons.findIndex((b) => `${b.panId}:${b.channel}:${b.shortAddr || "0"}` === key);
        const entry = {
          panId: panMatch[1].toLowerCase(),
          channel: chMatch ? parseInt(chMatch[1], 10) : usbRadio.channel,
          shortAddr: shortMatch ? shortMatch[1].toLowerCase() : null,
          lqi: lqiMatch ? clamp(parseInt(lqiMatch[1], 10), 0, 255) : usbRadio.lqi,
          rssiDbm: rssiMatch ? clamp(parseInt(rssiMatch[1], 10), -110, 0) : usbRadio.rssiDbm,
          ts: usbRadio.ts,
        };
        if (existingIdx >= 0) usbRadio.beacons[existingIdx] = entry;
        else usbRadio.beacons.push(entry);
        if (usbRadio.beacons.length > 30) usbRadio.beacons.shift();
        if (!beaconCntMatch) usbRadio.beaconCount = usbRadio.beacons.length;
      }

      emitUsb();
    }

    function feedText(chunkStr) {
      usbTextBuf += chunkStr;
      const lines = usbTextBuf.split(/\r?\n/);
      usbTextBuf = lines.pop() || "";
      for (const ln of lines) parseRadioLine(ln);
    }

    async function sendUsbCommand(cmd) {
      if (!usbReading) return false;
      const bytes = new TextEncoder().encode(cmd);
      if (usbMode === "serial" && serialWriter) {
        await serialWriter.write(bytes);
        return true;
      }
      if (usbMode === "webusb" && usbDevice && webusbOutEp !== null) {
        await usbDevice.transferOut(webusbOutEp, bytes);
        return true;
      }
      return false;
    }

    async function triggerUsbScan() {
      try {
        await sendUsbCommand("\r\ninfo\r\n");
        await sendUsbCommand("network find joinable\r\n");
      } catch {}
    }

    async function readSerialLoop() {
      const dec = new TextDecoder();
      while (usbReading && serialPort && serialPort.readable) {
        serialReader = serialPort.readable.getReader();
        try {
          while (usbReading) {
            const { value, done } = await serialReader.read();
            if (done) break;
            if (value) feedText(dec.decode(value, { stream: true }));
          }
        } catch {
          break;
        } finally {
          try { serialReader.releaseLock(); } catch {}
          serialReader = null;
        }
      }
    }

    async function readWebUsbLoop() {
      const dec = new TextDecoder();
      while (usbReading && usbDevice && webusbInEp !== null) {
        try {
          const res = await usbDevice.transferIn(webusbInEp, 64);
          if (res && res.data && res.data.byteLength > 0) {
            feedText(dec.decode(res.data, { stream: true }));
          }
        } catch {
          break;
        }
      }
      if (usbReading) {
        usbReading = false;
        usbRadio.connected = false;
        emitUsb();
      }
    }

    async function connectWebUsb() {
      if (!navigator.usb) throw new Error("WebUSB is not supported in this browser");
      const dev = await navigator.usb.requestDevice({
        filters: [{ vendorId: 0x1a86 }, { vendorId: 0x10c4 }],
      });
      await dev.open();
      if (!dev.configuration) await dev.selectConfiguration(1);
      const ifaces = dev.configuration.interfaces || [];
      let ctrlIf = 0;
      let dataIf = null;
      let inEp = null;
      let outEp = null;

      for (const iface of ifaces) {
        const alt = iface.alternate || (iface.alternates && iface.alternates[0]);
        if (!alt) continue;
        if (alt.interfaceClass === 2) ctrlIf = iface.interfaceNumber;
        let candIn = null;
        let candOut = null;
        for (const ep of alt.endpoints || []) {
          if (ep.type === "bulk") {
            if (ep.direction === "in") candIn = ep.endpointNumber;
            if (ep.direction === "out") candOut = ep.endpointNumber;
          }
        }
        if (candIn !== null && candOut !== null) {
          dataIf = iface.interfaceNumber;
          inEp = candIn;
          outEp = candOut;
        }
      }
      if (dataIf === null) throw new Error("No CDC-ACM bulk endpoints found on USB dongle");

      try { await dev.claimInterface(ctrlIf); } catch {}
      if (dataIf !== ctrlIf) await dev.claimInterface(dataIf);

      // CDC-ACM SET_LINE_CODING (115200 8N1) + SET_CONTROL_LINE_STATE (DTR=0, RTS=0)
      const lineCoding = new Uint8Array([0x00, 0xc2, 0x01, 0x00, 0x00, 0x00, 0x08]);
      try {
        await dev.controlTransferOut({ requestType: "class", recipient: "interface", request: 0x20, value: 0, index: ctrlIf }, lineCoding);
        await dev.controlTransferOut({ requestType: "class", recipient: "interface", request: 0x22, value: 0x00, index: ctrlIf });
      } catch {}

      usbMode = "webusb";
      usbDevice = dev;
      webusbInEp = inEp;
      webusbOutEp = outEp;
      usbReading = true;
      usbRadio.connected = true;
      usbRadio.transport = "WebUSB";
      usbRadio.portLabel = dev.productName || "ZBDongle-E (WebUSB)";
      emitUsb();
      readWebUsbLoop();
      // Exit Gecko Bootloader if dongle rebooted into BL > prompt
      setTimeout(() => sendUsbCommand("2\r\ninfo\r\n").catch(() => {}), 300);
      return { ...usbRadio };
    }

    async function connectSerial() {
      if (!navigator.serial) throw new Error("Web Serial not supported");
      const port = await navigator.serial.requestPort({
        filters: [{ usbVendorId: 0x1a86 }, { usbVendorId: 0x10c4 }],
      });
      await port.open({ baudRate: 115200 });
      try { await port.setSignals({ dataTerminalReady: false, requestToSend: false }); } catch {}
      usbMode = "serial";
      serialPort = port;
      serialWriter = port.writable ? port.writable.getWriter() : null;
      usbReading = true;
      usbRadio.connected = true;
      usbRadio.transport = "WebSerial";
      usbRadio.portLabel = "ZBDongle (WebSerial)";
      emitUsb();
      readSerialLoop();
      setTimeout(() => sendUsbCommand("2\r\ninfo\r\n").catch(() => {}), 300);
      return { ...usbRadio };
    }

    async function connectUsb() {
      if (!window.isSecureContext) {
        throw new Error("USB/Sensors/Camera require HTTPS (:8443)");
      }
      if (navigator.serial) return connectSerial();
      if (navigator.usb) return connectWebUsb();
      throw new Error("Neither Web Serial nor WebUSB is supported in this browser (use Chrome on Android/Desktop over HTTPS :8443)");
    }

    async function disconnectUsb() {
      usbReading = false;
      try { if (serialReader) await serialReader.cancel(); } catch {}
      try { if (serialWriter) serialWriter.releaseLock(); } catch {}
      try { if (serialPort) await serialPort.close(); } catch {}
      try { if (usbDevice) await usbDevice.close(); } catch {}
      serialReader = null;
      serialWriter = null;
      serialPort = null;
      usbDevice = null;
      usbMode = null;
      usbRadio.connected = false;
      emitUsb();
    }

    function onOrientation(ev) {
      let rawHeading = null;
      if (typeof ev.webkitCompassHeading === "number" && Number.isFinite(ev.webkitCompassHeading)) {
        rawHeading = ev.webkitCompassHeading;
      } else if (typeof ev.alpha === "number" && Number.isFinite(ev.alpha)) {
        rawHeading = 360 - ev.alpha;
      }
      if (rawHeading !== null) {
        headingDeg = Math.round(circularBlendDeg(headingDeg, rawHeading + calibration.northOffsetDeg, 0.35));
      }
      if (typeof ev.beta === "number" && Number.isFinite(ev.beta)) pitchDeg = Math.round(ev.beta);
      if (typeof ev.gamma === "number" && Number.isFinite(ev.gamma)) rollDeg = Math.round(ev.gamma);
      emitSensor();
    }

    function onMotion(ev) {
      const acc = ev.accelerationIncludingGravity || ev.acceleration;
      if (!acc) return;
      const ax = Number(acc.x) || 0;
      const ay = Number(acc.y) || 0;
      const az = Number(acc.z) || 0;
      const mag = Math.sqrt(ax * ax + ay * ay + az * az);
      if (!Number.isFinite(mag) || mag === 0) return;

      if (ev.accelerationIncludingGravity) {
        gravityMag = gravityMag * 0.9 + mag * 0.1;
      }
      const delta = ev.accelerationIncludingGravity ? mag - gravityMag : mag;
      const now = Date.now();
      if (delta > STEP_THRESHOLD_MS2 && now - lastStepAt > STEP_REFRACTORY_MS) {
        lastStepAt = now;
        stepCount += 1;
        const hd = headingDeg !== null ? headingDeg : 0;
        const rad = (hd * Math.PI) / 180;
        const stepUnits = calibration.strideFt * SVG_UNITS_PER_FOOT;
        anchor = {
          floor: anchor.floor,
          x: Number((anchor.x + Math.sin(rad) * stepUnits).toFixed(1)),
          y: Number((anchor.y - Math.cos(rad) * stepUnits).toFixed(1)),
        };
        trail.push({ ...anchor, stepCount, headingDeg: hd, ts: new Date().toISOString() });
        if (trail.length > 300) trail.shift();
        emitSensor();
        if (typeof cb.onStep === "function") {
          cb.onStep({ ...anchor, stepCount, headingDeg: hd, pitchDeg, rollDeg });
        }
      }
    }

    async function startSensors() {
      if (sensorsActive) return true;
      if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
        const perm = await DeviceOrientationEvent.requestPermission();
        if (perm !== "granted") throw new Error("Compass/Orientation permission denied");
      }
      if (typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") {
        const perm = await DeviceMotionEvent.requestPermission();
        if (perm !== "granted") throw new Error("Motion sensor permission denied");
      }
      window.addEventListener("deviceorientationabsolute", onOrientation, true);
      window.addEventListener("deviceorientation", onOrientation, true);
      window.addEventListener("devicemotion", onMotion, true);
      sensorsActive = true;
      emitSensor();
      return true;
    }

    function stopSensors() {
      window.removeEventListener("deviceorientationabsolute", onOrientation, true);
      window.removeEventListener("deviceorientation", onOrientation, true);
      window.removeEventListener("devicemotion", onMotion, true);
      sensorsActive = false;
      emitSensor();
    }

    function anchorAt(x, y, floor = 1) {
      anchor = {
        floor: Math.max(1, parseInt(floor || "1", 10) || 1),
        x: Number(Number(x).toFixed(1)),
        y: Number(Number(y).toFixed(1)),
      };
      trail.push({ ...anchor, stepCount, headingDeg, ts: new Date().toISOString(), anchored: true });
      if (trail.length > 300) trail.shift();
      emitSensor();
      return { ...anchor };
    }

    function setCalibration(patch = {}) {
      if (typeof patch.northOffsetDeg === "number" && Number.isFinite(patch.northOffsetDeg)) {
        calibration.northOffsetDeg = normDeg(patch.northOffsetDeg);
      }
      if (typeof patch.strideFt === "number" && Number.isFinite(patch.strideFt)) {
        calibration.strideFt = clamp(patch.strideFt, 0.8, 5.0);
      }
    }

    async function startCamera(videoEl) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("Camera access requires HTTPS (:8443) and getUserMedia support");
      }
      if (!cameraStream) {
        cameraStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
      }
      if (videoEl && videoEl.srcObject !== cameraStream) {
        videoEl.srcObject = cameraStream;
        await videoEl.play().catch(() => {});
      }
      return cameraStream;
    }

    function attachCamera(videoEl) {
      if (videoEl && cameraStream && videoEl.srcObject !== cameraStream) {
        videoEl.srcObject = cameraStream;
        videoEl.play().catch(() => {});
      }
    }

    function stopCamera() {
      if (cameraStream) {
        for (const tr of cameraStream.getTracks()) {
          try { tr.stop(); } catch {}
        }
        cameraStream = null;
      }
    }

    async function captureJpegBlob(videoEl, quality = 0.8) {
      if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return null;
      const canvas = document.createElement("canvas");
      const w = Math.min(1280, videoEl.videoWidth);
      const h = Math.round((w / videoEl.videoWidth) * videoEl.videoHeight);
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(videoEl, 0, 0, w, h);
      return await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    }

    async function scanBleOnce() {
      if (!navigator.bluetooth || typeof navigator.bluetooth.requestLEScan !== "function") {
        throw new Error("Web Bluetooth LE Scan not enabled in this browser");
      }
      const found = new Map();
      const onAdv = (ev) => {
        const id = (ev.device && ev.device.id) || ev.name || "ble";
        found.set(id, { id, name: (ev.device && ev.device.name) || ev.name || "", rssi: ev.rssi });
      };
      navigator.bluetooth.addEventListener("advertisementreceived", onAdv);
      const scan = await navigator.bluetooth.requestLEScan({ acceptAllAdvertisements: true });
      await new Promise((r) => setTimeout(r, 3000));
      try { scan.stop(); } catch {}
      navigator.bluetooth.removeEventListener("advertisementreceived", onAdv);
      return Array.from(found.values());
    }

    function getSnapshot() {
      return {
        usb: { ...usbRadio },
        sensors: {
          active: sensorsActive,
          headingDeg,
          pitchDeg,
          rollDeg,
          stepCount,
          anchor: { ...anchor },
          trail: trail.slice(-120),
          calibration: { ...calibration },
        },
        cameraActive: Boolean(cameraStream),
      };
    }

    return {
      connectUsb,
      disconnectUsb,
      triggerUsbScan,
      sendUsbCommand,
      startSensors,
      stopSensors,
      anchorAt,
      setCalibration,
      startCamera,
      attachCamera,
      stopCamera,
      captureJpegBlob,
      scanBleOnce,
      getSnapshot,
    };
  }

  window.HomeHubRfScanner = { createRfScanner };
})();
