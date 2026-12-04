import * as THREE from "three";
import { OrbitControls } from "./vendor/three/addons/controls/OrbitControls.js";

const COLOR_BY_BASIS = {
  waymark_pinned: 0x38bdf8,
  rf_trilateration: 0xa855f7,
  rf_verified: 0x22c55e,
  default: 0xf59e0b,
};

function wallColorByDb(db, lvl, hasSamples, isExterior) {
  if (hasSamples) {
    const v = Number(db || 3.5);
    if (v >= 9.0) return 0xf43f5e;
    if (v >= 5.5) return 0xf59e0b;
    return 0x60a5fa;
  }
  if (Number(lvl) === 2) return isExterior ? 0xa5b4fc : 0x818cf8;
  return isExterior ? 0x7dd3fc : 0x60a5fa;
}

function spaceTintHex(sp, tel = null) {
  if (tel && tel.activeMotion) return 0x065f46;
  if (tel && Number(tel.lightsOn) > 0) return 0x92400e;
  const lbl = String(sp.label || sp.roomId || "").toLowerCase();
  const lvl = Number(sp.level) || 1;
  if (/shed|outdoor/.test(lbl) || lvl === 0) return 0x14532d;
  if (/garage/.test(lbl)) return 0x334155;
  if (/bath/.test(lbl)) return 0x0e7490;
  if (/kitchen/.test(lbl)) return 0x0f766e;
  if (/living|sitting|dining|den/.test(lbl)) return 0x1e3a5f;
  if (/bedroom|guest/.test(lbl)) return lvl === 2 ? 0x312e81 : 0x1e293b;
  if (/foyer|hall|stair|laundry/.test(lbl)) return 0x334155;
  if (/office|media/.test(lbl)) return 0x1d4ed8;
  return lvl === 2 ? 0x1e1b4b : 0x0f1f3a;
}

function deviceMarkerColor(dev) {
  const st = dev.liveState || {};
  const cat = String(dev.category || "").toLowerCase();
  if (dev.basis === "unlinked_utility" || dev.placementStatus === "unlinked") return 0x475569;
  if (cat === "landmark") return dev.subtype === "media" ? 0x6366f1 : 0x14b8a6;
  if (cat === "coordinator" || String(dev.zigbeeType || "").toLowerCase() === "coordinator") return 0x38bdf8;
  if (cat === "vacuum_dock") return 0x10b981;
  if (cat === "camera") return 0xf472b6;
  if (cat === "lock") return st.locked === false ? 0xef4444 : 0x22c55e;
  if (cat === "light") return st.on === true ? 0xfacc15 : 0x64748b;
  if (cat === "thermostat" || cat === "sensor") return 0x22d3ee;
  if (cat === "remote") return 0xe879f9;
  if (cat === "switch") return st.on === true ? 0x38bdf8 : 0x475569;
  return COLOR_BY_BASIS[dev.basis] || COLOR_BY_BASIS.default;
}

function lqiLinkColorHex(lqi) {
  const v = Number(lqi) || 0;
  if (v >= 140) return 0x10b981;
  if (v >= 90) return 0x38bdf8;
  if (v >= 50) return 0xf59e0b;
  return 0xf43f5e;
}

function parseFloorNum(v, fallback = 1) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function isWaymarkSource(src) {
  return String(src || "").startsWith("waymark");
}

function pointInPoly(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = Number(poly[i][0]);
    const yi = Number(poly[i][1]);
    const xj = Number(poly[j][0]);
    const yj = Number(poly[j][1]);
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function spaceLabelPoint(sp) {
  const poly = Array.isArray(sp.polygon) && sp.polygon.length >= 3 ? sp.polygon : null;
  if (!poly) {
    return {
      cx: Number(sp.xFt) + Number(sp.widthFt) / 2,
      cz: Number(sp.yFt) + Number(sp.heightFt) / 2,
    };
  }
  let a = 0;
  let cx = 0;
  let cz = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i];
    const [x1, y1] = poly[(i + 1) % poly.length];
    const cr = x0 * y1 - x1 * y0;
    a += cr;
    cx += (x0 + x1) * cr;
    cz += (y0 + y1) * cr;
  }
  a *= 0.5;
  if (Math.abs(a) > 0.1) {
    const px = cx / (6 * a);
    const pz = cz / (6 * a);
    if (pointInPoly(px, pz, poly)) return { cx: px, cz: pz };
  }
  return {
    cx: Number(sp.xFt) + Number(sp.widthFt) / 2,
    cz: Number(sp.yFt) + Number(sp.heightFt) / 2,
  };
}

export function mountBimViewer(container, initialBim, opts = {}) {
  if (!container) return null;
  container.innerHTML = "";

  const width = Math.max(320, container.clientWidth || 680);
  const height = Math.max(320, container.clientHeight || 480);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x050914);

  const camera = new THREE.PerspectiveCamera(44, width / height, 0.2, 600);
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  renderer.setSize(width, height);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  container.appendChild(renderer.domElement);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.1;
  controls.screenSpacePanning = true;
  controls.maxPolarAngle = Math.PI * 0.49;
  controls.minDistance = 6;
  controls.maxDistance = 280;

  scene.add(new THREE.HemisphereLight(0xe0f2fe, 0x0f172a, 0.78));
  const sun = new THREE.DirectionalLight(0xffffff, 0.85);
  sun.position.set(70, 95, 50);
  scene.add(sun);
  const fillLight = new THREE.DirectionalLight(0x93c5fd, 0.35);
  fillLight.position.set(-55, 45, -40);
  scene.add(fillLight);

  const grid = new THREE.GridHelper(160, 32, 0x1e293b, 0x0f172a);
  grid.position.set(28, -0.05, 18);
  scene.add(grid);

  const worldGroup = new THREE.Group();
  scene.add(worldGroup);

  // Shared unit geometries (disposed only in destroy())
  const unitBoxGeo = new THREE.BoxGeometry(1, 1, 1);
  unitBoxGeo.userData.shared = true;
  const unitSphereGeo = new THREE.SphereGeometry(0.42, 12, 10);
  unitSphereGeo.userData.shared = true;
  const unitOctaGeo = new THREE.OctahedronGeometry(0.68, 0);
  unitOctaGeo.userData.shared = true;
  const unitRingGeo = new THREE.RingGeometry(0.68, 0.9, 24);
  unitRingGeo.rotateX(-Math.PI / 2);
  unitRingGeo.userData.shared = true;
  const unitUnitRingGeo = new THREE.RingGeometry(0.92, 1.0, 32);
  unitUnitRingGeo.rotateX(-Math.PI / 2);
  unitUnitRingGeo.userData.shared = true;
  const unitDiscGeo = new THREE.CylinderGeometry(0.75, 0.75, 0.28, 16);
  unitDiscGeo.userData.shared = true;
  const unitHexGeo = new THREE.CylinderGeometry(0.55, 0.68, 1.3, 6);
  unitHexGeo.userData.shared = true;
  const unitRugGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 28);
  unitRugGeo.userData.shared = true;
  const kfConeGeo = new THREE.ConeGeometry(0.85, 1.9, 4);
  kfConeGeo.rotateX(Math.PI / 2);
  kfConeGeo.userData.shared = true;

  const pickables = [];
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const dummy = new THREE.Object3D();
  const tmpColor = new THREE.Color();
  const prevCamPos = new THREE.Vector3();
  const prevTarget = new THREE.Vector3();

  let pointerDownXY = null;
  let visibleFloors = new Set(opts.visibleFloors || [1, 2, 0]);
  let showWalkPath = opts.showWalkPath !== false;
  let showKeyframes = opts.showKeyframes !== false;
  let showFloorMaps = opts.showFloorMaps === true;
  let showWaymark = opts.showWaymark !== false;
  let showDevices = opts.showDevices !== false;
  let showMeshLinks = opts.showMeshLinks !== false;
  let meshLinkMode = opts.meshLinkMode || (showMeshLinks ? "backbone" : "off");
  let deviceFilter = opts.deviceFilter || "active";
  let roomTelemetryById = opts.roomTelemetryById || {};
  let showMovementTrails = opts.showMovementTrails !== false;
  let selectedDeviceName = opts.selectedDeviceName || null;
  let cutawayWalls = opts.cutawayWalls !== false;
  let explodeFloors = opts.explodeFloors === true;

  const textureLoader = new THREE.TextureLoader();
  const textureCache = new Map();
  const labelTexCache = new Map();
  const matCache = new Map();
  let lastBim = initialBim || null;
  let rafId = 0;
  let renderPending = false;
  let isInteracting = false;
  let destroyed = false;

  function renderFrame() {
    rafId = 0;
    renderPending = false;
    if (destroyed) return;
    prevCamPos.copy(camera.position);
    prevTarget.copy(controls.target);
    controls.update();
    renderer.render(scene, camera);
    const moved =
      prevCamPos.distanceToSquared(camera.position) > 1e-6 ||
      prevTarget.distanceToSquared(controls.target) > 1e-6;
    if (isInteracting || moved) {
      requestRender();
    }
  }

  function requestRender() {
    if (destroyed || renderPending) return;
    renderPending = true;
    rafId = requestAnimationFrame(renderFrame);
  }

  function getCachedMaterial(key, factory) {
    if (!matCache.has(key)) matCache.set(key, factory());
    return matCache.get(key);
  }

  function getCachedTexture(url) {
    if (!textureCache.has(url)) {
      const tex = textureLoader.load(url, () => requestRender());
      tex.colorSpace = THREE.SRGBColorSpace;
      textureCache.set(url, tex);
    }
    return textureCache.get(url);
  }

  function getLabelTexture(text, lvl, subtitle = "", lit = false) {
    const key = `lbl:${lvl}:${lit ? 1 : 0}:${text}:${subtitle}`;
    if (labelTexCache.has(key)) return labelTexCache.get(key);
    const canvas = document.createElement("canvas");
    canvas.width = 300;
    canvas.height = subtitle ? 76 : 62;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = lit
      ? "rgba(120, 53, 15, 0.90)"
      : Number(lvl) === 2
        ? "rgba(30, 27, 75, 0.88)"
        : Number(lvl) === 0
          ? "rgba(20, 83, 45, 0.88)"
          : "rgba(15, 23, 42, 0.88)";
    ctx.beginPath();
    ctx.roundRect(6, 6, 288, canvas.height - 12, 12);
    ctx.fill();
    ctx.strokeStyle = lit
      ? "rgba(251, 191, 36, 0.88)"
      : Number(lvl) === 2
        ? "rgba(165, 180, 252, 0.8)"
        : Number(lvl) === 0
          ? "rgba(110, 231, 183, 0.8)"
          : "rgba(125, 211, 252, 0.78)";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "#f8fafc";
    ctx.font = "700 20px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (subtitle) {
      ctx.fillText(String(text).slice(0, 22), 150, 26);
      ctx.fillStyle = lit ? "#fde68a" : "#bae6fd";
      ctx.font = "500 15px system-ui, -apple-system, sans-serif";
      ctx.fillText(String(subtitle).slice(0, 28), 150, 52);
    } else {
      ctx.fillText(String(text).slice(0, 22), 150, canvas.height / 2);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    labelTexCache.set(key, tex);
    return tex;
  }

  function getBadgeTexture(text, variant = "landmark") {
    const key = `bdg:${variant}:${text}`;
    if (labelTexCache.has(key)) return labelTexCache.get(key);
    const canvas = document.createElement("canvas");
    canvas.width = 280;
    canvas.height = 50;
    const ctx = canvas.getContext("2d");
    const isSel = variant === "selected";
    ctx.fillStyle = isSel ? "rgba(8, 51, 68, 0.94)" : "rgba(15, 23, 42, 0.86)";
    ctx.beginPath();
    ctx.roundRect(6, 6, 268, 38, 10);
    ctx.fill();
    ctx.strokeStyle = isSel ? "#22d3ee" : "#2dd4bf";
    ctx.lineWidth = isSel ? 2.5 : 1.8;
    ctx.stroke();
    ctx.fillStyle = isSel ? "#ecfeff" : "#ccfbf1";
    ctx.font = "600 18px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(text).slice(0, 23), 140, 25);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    labelTexCache.set(key, tex);
    return tex;
  }

  function clearGroup(grp) {
    while (grp.children.length > 0) {
      const ch = grp.children.pop();
      if (ch.children && ch.children.length) clearGroup(ch);
      if (ch.geometry && !ch.isSprite && !ch.geometry.userData?.shared) {
        ch.geometry.dispose();
      }
      if (typeof ch.dispose === "function") {
        ch.dispose();
      }
    }
  }

  function levelY(lvl, levels) {
    const n = parseFloorNum(lvl, 1);
    const found = (levels || []).find((l) => Number(l.level) === n);
    const base = found ? Number(found.elevationFt) || 0 : (n === 0 ? 0 : n === -1 ? -8.5 : (n - 1) * 9.5);
    if (explodeFloors && n >= 2) {
      return base + 7.5 * (n - 1);
    }
    return base;
  }

  function isFloorMapAligned(fm, bim) {
    if (!fm) return false;
    if (fm.aligned === false) return false;
    if (bim && bim.coordFrameSheetId && fm.alignedToSheetId !== bim.coordFrameSheetId) return false;
    return true;
  }

  function computeSceneBounds(bim) {
    const levels = (bim && bim.levels) || [];
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    if (bim) {
      if (showFloorMaps && bim.floorMaps && typeof bim.floorMaps === "object") {
        for (const fm of Object.values(bim.floorMaps)) {
          if (!fm || !isFloorMapAligned(fm, bim) || !visibleFloors.has(Number(fm.floor) || 1)) continue;
          const y = levelY(fm.floor, levels);
          minX = Math.min(minX, Number(fm.minXFt) || 0);
          minZ = Math.min(minZ, Number(fm.minYFt) || 0);
          maxX = Math.max(maxX, Number(fm.maxXFt) || 50);
          maxZ = Math.max(maxZ, Number(fm.maxYFt) || 40);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y + (cutawayWalls ? 5.2 : 9));
        }
      }
      for (const sp of bim.spaces || []) {
        const lvl = parseFloorNum(sp.level, 1);
        if (!visibleFloors.has(lvl) || (!showWaymark && isWaymarkSource(sp.source))) continue;
        const y = levelY(lvl, levels);
        minX = Math.min(minX, Number(sp.xFt) || 0);
        minZ = Math.min(minZ, Number(sp.yFt) || 0);
        maxX = Math.max(maxX, (Number(sp.xFt) || 0) + (Number(sp.widthFt) || 0));
        maxZ = Math.max(maxZ, (Number(sp.yFt) || 0) + (Number(sp.heightFt) || 0));
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y + (cutawayWalls ? 5.2 : Number(sp.ceilingHeightFt) || 9));
      }
      for (const w of bim.walls || []) {
        const lvl = parseFloorNum(w.level, 1);
        if (!visibleFloors.has(lvl) || (!showWaymark && isWaymarkSource(w.source))) continue;
        const y = levelY(lvl, levels);
        minX = Math.min(minX, Number(w.x1Ft) || 0, Number(w.x2Ft) || 0);
        minZ = Math.min(minZ, Number(w.y1Ft) || 0, Number(w.y2Ft) || 0);
        maxX = Math.max(maxX, Number(w.x1Ft) || 0, Number(w.x2Ft) || 0);
        maxZ = Math.max(maxZ, Number(w.y1Ft) || 0, Number(w.y2Ft) || 0);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y + (cutawayWalls ? 5.2 : Number(w.heightFt) || 9));
      }
    }
    if (!Number.isFinite(minX)) {
      return { cx: 26, cz: 18, span: 54, minY: 0, maxY: 16 };
    }
    const span = Math.max(20, maxX - minX, maxZ - minZ);
    return { cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2, span, minY, maxY };
  }

  function frameIsometric(bim) {
    const b = computeSceneBounds(bim);
    const midY = (b.minY + b.maxY) * 0.42;
    grid.position.set(b.cx, -0.05, b.cz);
    camera.position.set(b.cx + b.span * 0.44, b.maxY + b.span * 0.68, b.cz + b.span * 0.66);
    controls.target.set(b.cx, midY, b.cz);
    controls.update();
    requestRender();
  }

  function frameTopDown(bim) {
    const b = computeSceneBounds(bim);
    const midY = (b.minY + b.maxY) * 0.35;
    grid.position.set(b.cx, -0.05, b.cz);
    camera.position.set(b.cx, b.maxY + Math.max(28, b.span * 1.05), b.cz + 0.01);
    controls.target.set(b.cx, midY, b.cz);
    controls.update();
    requestRender();
  }

  function buildInstancedBoxes(items, matKey, matFactory, configureItem, kind) {
    if (!items.length) return;
    const mat = getCachedMaterial(matKey, matFactory);
    const mesh = new THREE.InstancedMesh(unitBoxGeo, mat, items.length);
    for (let i = 0; i < items.length; i++) {
      configureItem(items[i], dummy, tmpColor);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      mesh.setColorAt(i, tmpColor);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.userData = { kind, items };
    worldGroup.add(mesh);
    pickables.push(mesh);
  }

  function rebuild(bim) {
    lastBim = bim;
    clearGroup(worldGroup);
    pickables.length = 0;
    if (!bim) {
      requestRender();
      return;
    }

    const levels = bim.levels || [];

    // 0. Vacuum / Floor Plan Raster Underlays (using parent group Y-rotation so CW matches 2D)
    if (showFloorMaps && bim.floorMaps && typeof bim.floorMaps === "object") {
      for (const fm of Object.values(bim.floorMaps)) {
        if (!fm || !fm.imageUrl || !isFloorMapAligned(fm, bim)) continue;
        const lvl = Number(fm.floor) || 1;
        if (!visibleFloors.has(lvl)) continue;
        const baseY = levelY(lvl, levels);
        const wFt = Math.max(4, (Number(fm.maxXFt) || 50) - (Number(fm.minXFt) || 0));
        const hFt = Math.max(4, (Number(fm.maxYFt) || 40) - (Number(fm.minYFt) || 0));
        const cx = ((Number(fm.minXFt) || 0) + (Number(fm.maxXFt) || 50)) / 2;
        const cz = ((Number(fm.minYFt) || 0) + (Number(fm.maxYFt) || 40)) / 2;
        const tex = getCachedTexture(fm.imageUrl);
        const geo = new THREE.PlaneGeometry(wFt, hFt);
        const mat = getCachedMaterial(`fm:${fm.imageUrl}`, () => new THREE.MeshBasicMaterial({
          map: tex,
          transparent: true,
          opacity: lvl === 2 ? 0.45 : 0.72,
          side: THREE.DoubleSide,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -1,
        }));
        const plane = new THREE.Mesh(geo, mat);
        plane.rotation.x = -Math.PI / 2;

        const grp = new THREE.Group();
        grp.position.set(cx, baseY + 0.04, cz);
        if (fm.rotationDeg) {
          grp.rotation.y = -(Number(fm.rotationDeg) * Math.PI) / 180;
        }
        grp.add(plane);
        grp.userData = { kind: "floormap", data: fm };
        worldGroup.add(grp);
      }
    }

    // 1. Floor Slabs (Exact Polygon ShapeGeometry when available, InstancedBox fallback for rects)
    const spacesList = (bim.spaces || []).filter((sp) => {
      const lvl = parseFloorNum(sp.level, 1);
      return visibleFloors.has(lvl) && (showWaymark || !isWaymarkSource(sp.source));
    });

    const polySpaces = spacesList.filter((sp) => Array.isArray(sp.polygon) && sp.polygon.length >= 3);
    const rectSpaces = spacesList.filter((sp) => !Array.isArray(sp.polygon) || sp.polygon.length < 3);
    const slabOpacity = showFloorMaps ? 0.34 : 0.62;

    for (const sp of polySpaces) {
      const lvl = parseFloorNum(sp.level, 1);
      const baseY = levelY(lvl, levels);
      const shape = new THREE.Shape();
      sp.polygon.forEach((pt, idx) => {
        const sx = Number(pt[0]) || 0;
        const sy = -(Number(pt[1]) || 0);
        if (idx === 0) shape.moveTo(sx, sy);
        else shape.lineTo(sx, sy);
      });
      shape.closePath();
      const sGeo = new THREE.ShapeGeometry(shape);
      const tint = spaceTintHex(sp, (roomTelemetryById && sp.roomId) ? roomTelemetryById[sp.roomId] : null);
      const mat = getCachedMaterial(`poly:${tint}:${slabOpacity}`, () => new THREE.MeshLambertMaterial({
        color: tint,
        transparent: true,
        opacity: slabOpacity,
        side: THREE.DoubleSide,
        depthWrite: false,
      }));
      const mesh = new THREE.Mesh(sGeo, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.y = baseY + 0.08;
      mesh.userData = { kind: "space", data: sp };
      worldGroup.add(mesh);
      pickables.push(mesh);

      // Crisp room outline
      const pts = sp.polygon.map((p) => new THREE.Vector3(Number(p[0]) || 0, baseY + 0.1, Number(p[1]) || 0));
      const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
      const lineMat = getCachedMaterial(`polyln:${lvl}`, () => new THREE.LineBasicMaterial({
        color: lvl === 2 ? 0xa5b4fc : 0x38bdf8,
        transparent: true,
        opacity: 0.45,
      }));
      worldGroup.add(new THREE.LineLoop(lineGeo, lineMat));
    }

    buildInstancedBoxes(
      rectSpaces,
      `slabInst:${slabOpacity}`,
      () => new THREE.MeshLambertMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: slabOpacity,
        depthWrite: !showFloorMaps,
      }),
      (sp, d, col) => {
        const lvl = parseFloorNum(sp.level, 1);
        const baseY = levelY(lvl, levels);
        d.position.set(Number(sp.xFt) + Number(sp.widthFt) / 2, baseY + 0.06, Number(sp.yFt) + Number(sp.heightFt) / 2);
        d.rotation.set(0, 0, 0);
        d.scale.set(Math.max(1, Number(sp.widthFt)), 0.1, Math.max(1, Number(sp.heightFt)));
        col.setHex(spaceTintHex(sp, (roomTelemetryById && sp.roomId) ? roomTelemetryById[sp.roomId] : null));
      },
      "space",
    );

    // Floating room name sprites with live temp/lights telemetry
    for (const sp of spacesList) {
      const lvl = Number(sp.level) ?? 1;
      const baseY = levelY(lvl, levels);
      const area = Number(sp.areaSqFt || Number(sp.widthFt) * Number(sp.heightFt) || 0);
      if (sp.label && area >= 16 && Number(sp.widthFt) >= 4 && Number(sp.heightFt) >= 3.5) {
        const { cx, cz } = spaceLabelPoint(sp);
        const tel = (roomTelemetryById && sp.roomId) ? roomTelemetryById[sp.roomId] : null;
        const parts = [];
        if (tel && tel.tempF !== null && tel.tempF !== undefined) parts.push(`${tel.tempF}°F`);
        if (tel && Number(tel.lightsOn) > 0) parts.push(`${tel.lightsOn} on`);
        if (tel && tel.activeMotion) parts.push("Motion");
        if (!parts.length && sp.roomId === "office") parts.push("Cluster");
        const sub = parts.join(" • ");
        const lit = Boolean(tel && Number(tel.lightsOn) > 0);
        const ltex = getLabelTexture(sp.label, lvl, sub, lit);
        const smat = getCachedMaterial(`lblmat:${lvl}:${lit ? 1 : 0}:${sp.label}:${sub}`, () => new THREE.SpriteMaterial({
          map: ltex,
          transparent: true,
          depthTest: false,
        }));
        const sprite = new THREE.Sprite(smat);
        sprite.position.set(cx, baseY + (cutawayWalls ? 2.5 : 1.5), cz);
        sprite.scale.set(Math.min(7.5, Math.max(4.4, Number(sp.widthFt) * 0.44)), sub ? 1.85 : 1.5, 1);
        worldGroup.add(sprite);
      }
    }

    // 2. Batched Parametric 3D Walls + Crisp Top-Edge Architectural Caps
    const wallsList = (bim.walls || []).filter((w) => {
      const lvl = parseFloorNum(w.level, 1);
      return visibleFloors.has(lvl) && (showWaymark || !isWaymarkSource(w.source));
    });
    const wallOpacity = cutawayWalls ? 0.78 : 0.56;
    buildInstancedBoxes(
      wallsList,
      `wallInst:${wallOpacity}:${cutawayWalls}`,
      () => new THREE.MeshLambertMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: wallOpacity,
        depthWrite: true,
      }),
      (w, d, col) => {
        const lvl = parseFloorNum(w.level, 1);
        const baseY = levelY(lvl, levels);
        const dx = Number(w.x2Ft) - Number(w.x1Ft);
        const dz = Number(w.y2Ft) - Number(w.y1Ft);
        const len = Math.max(0.4, Math.hypot(dx, dz));
        const thickFt = Math.max(0.24, (Number(w.thicknessIn) || 4.5) / 12);
        const fullH = Number(w.heightFt) || 9.0;
        const hFt = cutawayWalls ? Math.min(w.isExterior ? 5.2 : 4.2, fullH) : fullH;
        d.position.set((Number(w.x1Ft) + Number(w.x2Ft)) / 2, baseY + hFt / 2, (Number(w.y1Ft) + Number(w.y2Ft)) / 2);
        d.rotation.set(0, -Math.atan2(dz, dx), 0);
        d.scale.set(len, hFt, thickFt);
        col.setHex(wallColorByDb(w.rfAttenuationDb, lvl, Number(w.rfSamples) > 0, Boolean(w.isExterior)));
      },
      "wall",
    );

    if (wallsList.length) {
      const capPts = [];
      for (const w of wallsList) {
        const lvl = Number(w.level) || 1;
        const baseY = levelY(lvl, levels);
        const fullH = Number(w.heightFt) || 9.0;
        const hFt = cutawayWalls ? Math.min(w.isExterior ? 5.2 : 4.2, fullH) : fullH;
        capPts.push(new THREE.Vector3(Number(w.x1Ft), baseY + hFt + 0.03, Number(w.y1Ft)));
        capPts.push(new THREE.Vector3(Number(w.x2Ft), baseY + hFt + 0.03, Number(w.y2Ft)));
      }
      const capGeo = new THREE.BufferGeometry().setFromPoints(capPts);
      const capMat = getCachedMaterial("wallcap", () => new THREE.LineBasicMaterial({ color: 0xbae6fd, transparent: true, opacity: 0.65 }));
      worldGroup.add(new THREE.LineSegments(capGeo, capMat));
    }

    // 3. Batched Doors & Windows (Oriented via angleDeg!)
    const openingsList = (bim.openings || []).filter((op) => {
      const lvl = Number(op.level) || 1;
      return visibleFloors.has(lvl) && (showWaymark || !isWaymarkSource(op.source));
    });
    buildInstancedBoxes(
      openingsList,
      `openingInst:${cutawayWalls}`,
      () => new THREE.MeshLambertMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.88,
      }),
      (op, d, col) => {
        const lvl = Number(op.level) || 1;
        const baseY = levelY(lvl, levels);
        const wFt = Number(op.widthFt) || 3.0;
        const rawH = Number(op.heightFt) || 6.8;
        const sillFt = Number(op.sillFt) || 0;
        const hFt = cutawayWalls ? Math.max(1.2, Math.min(rawH, (op.kind === "window" ? 5.2 : 5.0) - sillFt)) : rawH;
        const angRad = ((Number(op.angleDeg) || 0) * Math.PI) / 180;
        d.position.set(Number(op.xFt), baseY + sillFt + hFt / 2, Number(op.yFt));
        d.rotation.set(0, -angRad, 0);
        d.scale.set(wFt, hFt, op.kind === "window" ? 0.55 : 0.45);
        col.setHex(op.kind === "window" ? 0x38bdf8 : 0xf59e0b);
      },
      "opening",
    );

    // 3b. Architectural Furniture & 3D Stepped Staircase
    const furnList = (bim.furniture || []).filter((fu) => {
      const lvl = Number(fu.level) || 1;
      return visibleFloors.has(lvl);
    });
    const boxFurn = [];
    for (const fu of furnList) {
      if (fu.kind === "stairs") {
        const baseY = levelY(fu.level || 1, levels);
        const steps = 10;
        const totalW = Math.max(2.5, Number(fu.widthFt) || 3.2);
        const totalD = Math.max(4.0, Number(fu.depthFt) || 8.0);
        const totalH = Math.max(4.0, Number(fu.heightFt) || 9.2);
        const stepD = totalD / steps;
        const stepH = totalH / steps;
        const grp = new THREE.Group();
        grp.position.set(Number(fu.xFt), baseY, Number(fu.yFt));
        grp.rotation.y = -((Number(fu.angleDeg) || 0) * Math.PI) / 180;
        const stairMat = getCachedMaterial("stairmat", () => new THREE.MeshLambertMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.85 }));
        for (let s = 0; s < steps; s++) {
          const tread = new THREE.Mesh(unitBoxGeo, stairMat);
          tread.scale.set(totalW, stepH * 0.9, stepD * 0.95);
          tread.position.set(0, stepH * (s + 0.5), -totalD / 2 + stepD * (s + 0.5));
          grp.add(tread);
        }
        grp.userData = { kind: "furniture", data: fu };
        worldGroup.add(grp);
        pickables.push(grp);
      } else if (fu.kind === "rug" || fu.kind === "circle") {
        const baseY = levelY(fu.level || 1, levels);
        const hFt = Math.max(0.08, Number(fu.heightFt) || 0.12);
        const rugMat = getCachedMaterial("rugmat", () => new THREE.MeshLambertMaterial({ color: 0x14b8a6, transparent: true, opacity: 0.72 }));
        const rugMesh = new THREE.Mesh(unitRugGeo, rugMat);
        rugMesh.position.set(Number(fu.xFt), baseY + (Number(fu.zFt) || 0) + hFt / 2, Number(fu.yFt));
        rugMesh.scale.set(Math.max(0.5, Number(fu.widthFt) || 3.0), hFt, Math.max(0.5, Number(fu.depthFt) || 3.0));
        rugMesh.userData = { kind: "furniture", data: fu };
        worldGroup.add(rugMesh);
        pickables.push(rugMesh);
      } else {
        boxFurn.push(fu);
      }
    }
    buildInstancedBoxes(
      boxFurn,
      "furnInst",
      () => new THREE.MeshLambertMaterial({ color: 0xffffff, transparent: true, opacity: 0.82 }),
      (fu, d, col) => {
        const baseY = levelY(fu.level || 1, levels);
        const hFt = Math.max(0.1, Number(fu.heightFt) || 2.2);
        d.position.set(Number(fu.xFt), baseY + (Number(fu.zFt) || 0) + hFt / 2, Number(fu.yFt));
        d.rotation.set(0, -((Number(fu.angleDeg) || 0) * Math.PI) / 180, 0);
        d.scale.set(Math.max(0.5, Number(fu.widthFt) || 2.0), hFt, Math.max(0.5, Number(fu.depthFt) || 2.0));
        if (fu.kind === "crib") col.setHex(0xfde68a);
        else if (fu.kind === "rug") col.setHex(0x14b8a6);
        else if (fu.kind === "armchair" || fu.kind === "sofa") col.setHex(0x38bdf8);
        else col.setHex(0xcbd5e1);
      },
      "furniture",
    );

    // 4. Batched Smart Devices, Canonical Landmarks, Coordinator Octahedron & Anchors
    const selLowGlobal = selectedDeviceName ? String(selectedDeviceName).toLowerCase() : null;
    const rawDevicesList = showDevices ? (bim.devices || []).filter((d) => visibleFloors.has(parseFloorNum(d.level, 1))) : [];
    const devicesList = rawDevicesList.filter((dev) => {
      const low = String(dev.name || "").toLowerCase();
      if (selLowGlobal && low === selLowGlobal) return true;
      const cat = String(dev.category || "").toLowerCase();
      const isCoord = cat === "coordinator" || String(dev.zigbeeType || "").toLowerCase() === "coordinator";
      if (cat === "landmark" || isCoord || cat === "vacuum_dock") return true;
      if (dev.basis === "unlinked_utility" || dev.placementStatus === "unlinked") {
        return deviceFilter === "all";
      }
      if (deviceFilter === "routers") {
        const isRouter = String(dev.zigbeeType || "").toLowerCase() === "router";
        return isRouter || ["camera", "lock", "thermostat"].includes(cat);
      }
      return true;
    });

    const devicePosByLower = new Map();
    const coordDevices = [];
    const landmarkDevices = [];
    const sphereDevices = [];
    const anchorDevices = [];

    for (const dev of devicesList) {
      const lvl = parseFloorNum(dev.level, 1);
      const baseY = levelY(lvl, levels);
      const zVal = Math.min(cutawayWalls ? 4.8 : 9.0, Math.max(0.6, Number(dev.zFt) || 3.0));
      const px = Number(dev.xFt);
      const py = baseY + zVal;
      const pz = Number(dev.yFt);
      devicePosByLower.set(String(dev.name || "").toLowerCase(), new THREE.Vector3(px, py, pz));

      const isCoord = dev.category === "coordinator" || String(dev.zigbeeType || "").toLowerCase() === "coordinator";
      if (isCoord) coordDevices.push({ dev, px, py, pz });
      else if (dev.category === "landmark") landmarkDevices.push({ dev, px, py: baseY + 0.75, pz });
      else sphereDevices.push({ dev, px, py, pz });

      if (["waymark_pinned", "rf_verified", "user_pinned"].includes(dev.basis)) {
        anchorDevices.push({ dev, px, py, pz });
      }
    }

    if (landmarkDevices.length) {
      const lMat = getCachedMaterial("landmarkInst", () => new THREE.MeshLambertMaterial({
        color: 0xffffff,
        emissive: 0x0f172a,
      }));
      const lMesh = new THREE.InstancedMesh(unitHexGeo, lMat, landmarkDevices.length);
      for (let i = 0; i < landmarkDevices.length; i++) {
        const { dev, px, py, pz } = landmarkDevices[i];
        dummy.position.set(px, py, pz);
        dummy.rotation.set(0, 0, 0);
        const isSel = selLowGlobal && String(dev.name || "").toLowerCase() === selLowGlobal;
        dummy.scale.set(isSel ? 1.35 : 1.0, isSel ? 1.3 : 1.0, isSel ? 1.35 : 1.0);
        dummy.updateMatrix();
        lMesh.setMatrixAt(i, dummy.matrix);
        tmpColor.setHex(isSel ? 0x22d3ee : deviceMarkerColor(dev));
        lMesh.setColorAt(i, tmpColor);

        const btex = getBadgeTexture(dev.name, isSel ? "selected" : "landmark");
        const bsmat = getCachedMaterial(`bdg:${isSel ? "sel" : "lm"}:${dev.name}`, () => new THREE.SpriteMaterial({
          map: btex,
          transparent: true,
          opacity: 0.92,
          depthTest: false,
        }));
        const bsp = new THREE.Sprite(bsmat);
        bsp.position.set(px, py + 1.4, pz);
        bsp.scale.set(4.5, 0.85, 1);
        worldGroup.add(bsp);
      }
      lMesh.instanceMatrix.needsUpdate = true;
      if (lMesh.instanceColor) lMesh.instanceColor.needsUpdate = true;
      lMesh.computeBoundingSphere();
      lMesh.userData = { kind: "device", items: landmarkDevices.map((x) => x.dev) };
      worldGroup.add(lMesh);
      pickables.push(lMesh);
    }

    if (sphereDevices.length) {
      const mat = getCachedMaterial("devInst", () => new THREE.MeshLambertMaterial({
        color: 0xffffff,
        emissive: 0x0f172a,
      }));
      const mesh = new THREE.InstancedMesh(unitSphereGeo, mat, sphereDevices.length);
      for (let i = 0; i < sphereDevices.length; i++) {
        const { dev, px, py, pz } = sphereDevices[i];
        dummy.position.set(px, py, pz);
        dummy.rotation.set(0, 0, 0);
        const isRouter = String(dev.zigbeeType || "").toLowerCase() === "router";
        const isSel = selLowGlobal && String(dev.name || "").toLowerCase() === selLowGlobal;
        const sc = isSel ? 1.65 : dev.category === "vacuum_dock" ? 1.45 : dev.category === "camera" ? 1.2 : isRouter ? 1.18 : 0.82;
        dummy.scale.set(sc, sc, sc);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        tmpColor.setHex(isSel ? 0x22d3ee : deviceMarkerColor(dev));
        mesh.setColorAt(i, tmpColor);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.userData = { kind: "device", items: sphereDevices.map((x) => x.dev) };
      worldGroup.add(mesh);
      pickables.push(mesh);
    }

    for (const { dev, px, py, pz } of coordDevices) {
      const isSel = selLowGlobal && String(dev.name || "").toLowerCase() === selLowGlobal;
      const cMat = getCachedMaterial("coordMat", () => new THREE.MeshLambertMaterial({
        color: 0x38bdf8,
        emissive: 0x0284c7,
      }));
      const cMesh = new THREE.Mesh(unitOctaGeo, cMat);
      cMesh.position.set(px, py, pz);
      cMesh.scale.setScalar(isSel ? 1.35 : 1.0);
      cMesh.userData = { kind: "device", data: dev };
      worldGroup.add(cMesh);
      pickables.push(cMesh);
    }

    if (selLowGlobal && devicePosByLower.has(selLowGlobal)) {
      const selDevObj = devicesList.find((d) => String(d.name || "").toLowerCase() === selLowGlobal);
      if (selDevObj && selDevObj.category !== "landmark") {
        const pv = devicePosByLower.get(selLowGlobal);
        const btex = getBadgeTexture(selDevObj.name, "selected");
        const bsmat = getCachedMaterial(`bdg:sel:${selDevObj.name}`, () => new THREE.SpriteMaterial({
          map: btex,
          transparent: true,
          depthTest: false,
        }));
        const bsp = new THREE.Sprite(bsmat);
        bsp.position.set(pv.x, pv.y + 1.65, pv.z);
        bsp.scale.set(5.2, 0.95, 1);
        worldGroup.add(bsp);
      }
    }

    if (anchorDevices.length) {
      const ringMat = getCachedMaterial("anchorRing", () => new THREE.MeshBasicMaterial({
        color: 0x22c55e,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.85,
      }));
      const ringInst = new THREE.InstancedMesh(unitRingGeo, ringMat, anchorDevices.length);
      for (let i = 0; i < anchorDevices.length; i++) {
        const { px, py, pz } = anchorDevices[i];
        dummy.position.set(px, py, pz);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        ringInst.setMatrixAt(i, dummy.matrix);
      }
      ringInst.instanceMatrix.needsUpdate = true;
      worldGroup.add(ringInst);
    }

    // 4b. Zigbee 3D Mesh Topology Edges (Backbone / All / Selected filtering + cyan highlight)
    const zMesh = bim.zigbeeMesh || {};
    if (showMeshLinks && meshLinkMode !== "off" && Array.isArray(zMesh.links) && zMesh.links.length) {
      const linkPos = [];
      const linkCol = [];
      const selPos = [];
      const selLow = selLowGlobal;

      for (const l of zMesh.links) {
        if (!l || Number(l.lqi) <= 0) continue;
        const aLow = String(l.sourceName || "").toLowerCase();
        const bLow = String(l.targetName || "").toLowerCase();
        const pa = devicePosByLower.get(aLow);
        const pb = devicePosByLower.get(bLow);
        if (!pa || !pb) continue;

        if (selLow && (aLow === selLow || bLow === selLow)) {
          selPos.push(pa.x, pa.y, pa.z, pb.x, pb.y, pb.z);
        } else if (meshLinkMode === "all" || (meshLinkMode === "backbone" && (l.tier === "backbone" || !l.tier))) {
          linkPos.push(pa.x, pa.y, pa.z, pb.x, pb.y, pb.z);
          tmpColor.setHex(lqiLinkColorHex(l.lqi));
          linkCol.push(tmpColor.r, tmpColor.g, tmpColor.b, tmpColor.r, tmpColor.g, tmpColor.b);
        }
      }

      if (linkPos.length) {
        const lGeo = new THREE.BufferGeometry();
        lGeo.setAttribute("position", new THREE.Float32BufferAttribute(linkPos, 3));
        lGeo.setAttribute("color", new THREE.Float32BufferAttribute(linkCol, 3));
        const opVal = meshLinkMode === "all" ? 0.28 : 0.52;
        const lMat = getCachedMaterial(`meshLinks:${opVal}`, () => new THREE.LineBasicMaterial({
          vertexColors: true,
          transparent: true,
          opacity: opVal,
        }));
        worldGroup.add(new THREE.LineSegments(lGeo, lMat));
      }
      if (selPos.length) {
        const sGeo = new THREE.BufferGeometry();
        sGeo.setAttribute("position", new THREE.Float32BufferAttribute(selPos, 3));
        const sMat = getCachedMaterial("meshLinksSel", () => new THREE.LineBasicMaterial({
          color: 0x22d3ee,
          transparent: true,
          opacity: 0.95,
        }));
        worldGroup.add(new THREE.LineSegments(sGeo, sMat));
      }
    }

    // 4c. Device Movement Trails, Uncertainty Rings & Live RF Motion Pulses
    if (showMovementTrails) {
      const trails = zMesh.trails && typeof zMesh.trails === "object" ? zMesh.trails : {};
      const trailMat = getCachedMaterial("meshTrail", () => new THREE.LineBasicMaterial({
        color: 0xe879f9,
        transparent: true,
        opacity: 0.85,
      }));
      for (const ptsRaw of Object.values(trails)) {
        if (!Array.isArray(ptsRaw) || ptsRaw.length < 2) continue;
        const pts = [];
        for (const p of ptsRaw) {
          const lvl = parseFloorNum(p.level, 1);
          if (!visibleFloors.has(lvl)) continue;
          const baseY = levelY(lvl, levels);
          pts.push(new THREE.Vector3(Number(p.xFt), baseY + Math.min(4.8, Number(p.zFt) || 3.0), Number(p.yFt)));
        }
        if (pts.length > 1) {
          const tGeo = new THREE.BufferGeometry().setFromPoints(pts);
          worldGroup.add(new THREE.Line(tGeo, trailMat));
        }
      }

      // Uncertainty ring on selected device
      if (selectedDeviceName) {
        const selDev = devicesList.find((d) => String(d.name || "").toLowerCase() === String(selectedDeviceName).toLowerCase());
        if (selDev && Number(selDev.uncertaintyFt) > 0.6) {
          const lvl = parseFloorNum(selDev.level, 1);
          const baseY = levelY(lvl, levels);
          const r = Math.min(18, Math.max(1.2, Number(selDev.uncertaintyFt)));
          const uMat = getCachedMaterial("uncertRing", () => new THREE.MeshBasicMaterial({
            color: 0xa855f7,
            transparent: true,
            opacity: 0.45,
            side: THREE.DoubleSide,
          }));
          const uMesh = new THREE.Mesh(unitUnitRingGeo, uMat);
          uMesh.position.set(Number(selDev.xFt), baseY + 0.16, Number(selDev.yFt));
          uMesh.scale.set(r, 1, r);
          worldGroup.add(uMesh);
        }
      }

      // Live occupancy / RF perturbation pulses & centroid
      const live = zMesh.live || {};
      const pulses = Array.isArray(live.activePulses) ? live.activePulses : [];
      const pulseMat = getCachedMaterial("livePulse", () => new THREE.MeshBasicMaterial({
        color: 0xf43f5e,
        transparent: true,
        opacity: 0.65,
        side: THREE.DoubleSide,
      }));
      for (const pl of pulses.slice(0, 12)) {
        const lvl = parseFloorNum(pl.level, 1);
        if (!visibleFloors.has(lvl)) continue;
        let px = Number(pl.xFt);
        let pz = Number(pl.yFt);
        if (!Number.isFinite(px) || !Number.isFinite(pz)) {
          const pVec = devicePosByLower.get(String(pl.deviceName || "").toLowerCase());
          if (!pVec) continue;
          px = pVec.x;
          pz = pVec.z;
        }
        const baseY = levelY(lvl, levels);
        const pRing = new THREE.Mesh(unitUnitRingGeo, pulseMat);
        pRing.position.set(px, baseY + 0.22, pz);
        pRing.scale.set(2.4, 1, 2.4);
        worldGroup.add(pRing);
      }

      if (live.liveMotion && visibleFloors.has(parseFloorNum(live.liveMotion.level, 1))) {
        const lm = live.liveMotion;
        const baseY = levelY(lm.level, levels);
        const mMat = getCachedMaterial("liveMotion", () => new THREE.MeshLambertMaterial({
          color: 0xf43f5e,
          emissive: 0xbe123c,
        }));
        const mCone = new THREE.Mesh(unitDiscGeo, mMat);
        mCone.position.set(Number(lm.xFt), baseY + 0.35, Number(lm.yFt));
        mCone.scale.set(1.4, 1.2, 1.4);
        worldGroup.add(mCone);
      }
    }

    // 5. Walk Path polyline
    if (showWalkPath && Array.isArray(bim.walkPath) && bim.walkPath.length > 1) {
      const pts = [];
      for (const wp of bim.walkPath) {
        const lvl = Number(wp.level) || 1;
        if (!visibleFloors.has(lvl)) continue;
        const baseY = levelY(lvl, levels);
        pts.push(new THREE.Vector3(Number(wp.xFt), baseY + Math.min(3.5, Number(wp.zFt) || 3.0), Number(wp.yFt)));
      }
      if (pts.length > 1) {
        const geo = new THREE.BufferGeometry().setFromPoints(pts);
        const mat = getCachedMaterial("walkline", () => new THREE.LineBasicMaterial({ color: 0x34d399 }));
        worldGroup.add(new THREE.Line(geo, mat));
      }
    }

    // 6. Camera2 Keyframe Frustum Cones
    if (showKeyframes && Array.isArray(bim.keyframes)) {
      for (const kf of bim.keyframes) {
        const lvl = Number(kf.level) || 1;
        if (!visibleFloors.has(lvl)) continue;
        const baseY = levelY(lvl, levels);
        const mat = getCachedMaterial("kfcone", () => new THREE.MeshBasicMaterial({ color: 0xf472b6, wireframe: true }));
        const mesh = new THREE.Mesh(kfConeGeo, mat);
        mesh.position.set(Number(kf.xFt), baseY + Math.min(4.2, Number(kf.zFt) || 4.0), Number(kf.yFt));
        const hdgRad = ((Number(kf.headingDeg) || 0) * Math.PI) / 180;
        mesh.rotation.y = -hdgRad;
        mesh.userData = { kind: "keyframe", data: kf };
        worldGroup.add(mesh);
        pickables.push(mesh);
      }
    }

    // 7. Live Walker Avatar
    if (bim.lastTracker && visibleFloors.has(Number(bim.lastTracker.level) || 1)) {
      const t = bim.lastTracker;
      const baseY = levelY(t.level || 1, levels);
      const geo = new THREE.CylinderGeometry(0.45, 0.85, 4.2, 12);
      const mat = getCachedMaterial("avatar", () => new THREE.MeshLambertMaterial({ color: 0x22d3ee, emissive: 0x06b6d4 }));
      const avatar = new THREE.Mesh(geo, mat);
      avatar.position.set(Number(t.xFt), baseY + 2.1, Number(t.yFt));
      worldGroup.add(avatar);
    }

    requestRender();
  }

  function onPointerDown(ev) {
    pointerDownXY = [ev.clientX, ev.clientY];
  }

  function onPointerClick(ev) {
    if (pointerDownXY) {
      const moved = Math.hypot(ev.clientX - pointerDownXY[0], ev.clientY - pointerDownXY[1]);
      if (moved > 5) return;
    }
    if (typeof opts.onSelect !== "function") return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(pickables, true);
    if (hits.length > 0) {
      const hit = hits[0];
      let obj = hit.object;
      while (obj && !obj.userData?.kind && obj.parent) obj = obj.parent;
      const ud = obj && obj.userData;
      if (hit.object?.isInstancedMesh && hit.instanceId !== undefined && ud && Array.isArray(ud.items)) {
        const item = ud.items[hit.instanceId];
        if (item) opts.onSelect({ kind: ud.kind, data: item });
      } else if (ud && ud.kind) {
        opts.onSelect(ud);
      }
    }
  }

  const onControlStart = () => { isInteracting = true; requestRender(); };
  const onControlChange = () => requestRender();
  const onControlEnd = () => { isInteracting = false; requestRender(); };
  controls.addEventListener("start", onControlStart);
  controls.addEventListener("change", onControlChange);
  controls.addEventListener("end", onControlEnd);

  renderer.domElement.addEventListener("pointerdown", onPointerDown);
  renderer.domElement.addEventListener("click", onPointerClick);

  const onResize = () => {
    const w = Math.max(320, container.clientWidth || 680);
    const h = Math.max(320, container.clientHeight || 480);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    requestRender();
  };
  window.addEventListener("resize", onResize);

  rebuild(initialBim);
  if (opts.initialCameraPose && Array.isArray(opts.initialCameraPose.pos) && Array.isArray(opts.initialCameraPose.target)) {
    camera.position.set(...opts.initialCameraPose.pos);
    controls.target.set(...opts.initialCameraPose.target);
    controls.update();
    requestRender();
  } else {
    frameIsometric(initialBim);
  }

  return {
    update(nextBim, nextOpts = {}) {
      if (nextOpts.visibleFloors) visibleFloors = new Set(nextOpts.visibleFloors);
      if (nextOpts.showWalkPath !== undefined) showWalkPath = Boolean(nextOpts.showWalkPath);
      if (nextOpts.showKeyframes !== undefined) showKeyframes = Boolean(nextOpts.showKeyframes);
      if (nextOpts.showFloorMaps !== undefined) showFloorMaps = Boolean(nextOpts.showFloorMaps);
      if (nextOpts.showWaymark !== undefined) showWaymark = Boolean(nextOpts.showWaymark);
      if (nextOpts.showDevices !== undefined) showDevices = Boolean(nextOpts.showDevices);
      if (nextOpts.showMeshLinks !== undefined) showMeshLinks = Boolean(nextOpts.showMeshLinks);
      if (nextOpts.meshLinkMode !== undefined) meshLinkMode = nextOpts.meshLinkMode;
      if (nextOpts.deviceFilter !== undefined) deviceFilter = nextOpts.deviceFilter;
      if (nextOpts.roomTelemetryById !== undefined) roomTelemetryById = nextOpts.roomTelemetryById || {};
      if (nextOpts.showMovementTrails !== undefined) showMovementTrails = Boolean(nextOpts.showMovementTrails);
      if (nextOpts.selectedDeviceName !== undefined) selectedDeviceName = nextOpts.selectedDeviceName || null;
      if (nextOpts.cutawayWalls !== undefined) cutawayWalls = Boolean(nextOpts.cutawayWalls);
      if (nextOpts.explodeFloors !== undefined) explodeFloors = Boolean(nextOpts.explodeFloors);
      rebuild(nextBim || lastBim);
    },
    resetCamera() {
      frameIsometric(lastBim);
    },
    setTopDownView() {
      frameTopDown(lastBim);
    },
    focusPoint(xFt, yFt, level = 1) {
      if (!lastBim) return;
      const baseY = levelY(level, lastBim.levels || []);
      const px = Number(xFt);
      const pz = Number(yFt);
      if (!Number.isFinite(px) || !Number.isFinite(pz)) return;
      controls.target.set(px, baseY + 2.2, pz);
      camera.position.set(px + 13, baseY + 19, pz + 16);
      controls.update();
      requestRender();
    },
    getCameraPose() {
      return {
        pos: [Number(camera.position.x.toFixed(2)), Number(camera.position.y.toFixed(2)), Number(camera.position.z.toFixed(2))],
        target: [Number(controls.target.x.toFixed(2)), Number(controls.target.y.toFixed(2)), Number(controls.target.z.toFixed(2))],
      };
    },
    destroy() {
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResize);
      controls.removeEventListener("start", onControlStart);
      controls.removeEventListener("change", onControlChange);
      controls.removeEventListener("end", onControlEnd);
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("click", onPointerClick);
      clearGroup(worldGroup);
      unitBoxGeo.dispose();
      unitSphereGeo.dispose();
      unitOctaGeo.dispose();
      unitRingGeo.dispose();
      unitUnitRingGeo.dispose();
      unitDiscGeo.dispose();
      unitHexGeo.dispose();
      unitRugGeo.dispose();
      kfConeGeo.dispose();
      for (const tex of textureCache.values()) { try { tex.dispose(); } catch {} }
      for (const tex of labelTexCache.values()) { try { tex.dispose(); } catch {} }
      for (const mat of matCache.values()) { try { mat.dispose(); } catch {} }
      textureCache.clear();
      labelTexCache.clear();
      matCache.clear();
      controls.dispose();
      renderer.dispose();
    },
  };
}
