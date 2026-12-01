import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  DIORAMA_SIZE,
  KANJIA_LAKE_COORDS,
  INTERNAL_ROADS_COORDS,
  SAFARI_ROADS_COORDS,
  BOTANICAL_ROADS_COORDS,
  MAIN_HIGHWAY_COORDS,
  ROPEWAY_COORDS,
  TOY_TRAIN_LOOP_COORDS,
  SANCTUARY_ZONES,
  SANCTUARY_LANDMARKS,
  ARCHITECTURAL_SITES,
  ENCLOSURE_HABITATS,
  lonLatToWorld,
} from '../data/nandankananGeoData.js';

// ---------------------------------------------------------------------------
// Deterministic Noise, Spatial & Geometry Utilities
// ---------------------------------------------------------------------------

function hash2D(x, z) {
  const n = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function noise2D(x, z) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2D(ix, iz);
  const b = hash2D(ix + 1, iz);
  const c = hash2D(ix, iz + 1);
  const d = hash2D(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm2D(x, z, octaves = 3) {
  let value = 0;
  let amp = 0.5;
  let freq = 1.0;
  for (let i = 0; i < octaves; i++) {
    value += amp * (noise2D(x * freq, z * freq) * 2 - 1);
    freq *= 2.04;
    amp *= 0.5;
  }
  return value;
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function isPointInPolygon(x, z, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const zi = poly[i].z;
    const xj = poly[j].x;
    const zj = poly[j].z;
    const intersect = (zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function distToSegmentSq(px, pz, ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq === 0) return (px - ax) * (px - ax) + (pz - az) * (pz - az);
  let t = ((px - ax) * dx + (pz - az) * dz) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cz = az + t * dz;
  return (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
}

export function minDistToPolygonEdge(x, z, poly) {
  let minSq = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const dSq = distToSegmentSq(x, z, a.x, a.z, b.x, b.z);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

export function minDistToPolyline(x, z, lines) {
  let minSq = Infinity;
  for (let l = 0; l < lines.length; l++) {
    const line = lines[l];
    for (let i = 0; i < line.length - 1; i++) {
      const a = line[i];
      const b = line[i + 1];
      const dSq = distToSegmentSq(x, z, a.x, a.z, b.x, b.z);
      if (dSq < minSq) minSq = dSq;
    }
  }
  return Math.sqrt(minSq);
}

function clipPolylineToRect(pts, maxX, maxZ) {
  const outLines = [];
  let current = [];

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;

    let t0 = 0;
    let t1 = 1;
    const p = [-dx, dx, -dz, dz];
    const q = [a.x + maxX, maxX - a.x, a.z + maxZ, maxZ - a.z];

    let accept = true;
    for (let k = 0; k < 4; k++) {
      if (Math.abs(p[k]) < 1e-9) {
        if (q[k] < 0) {
          accept = false;
          break;
        }
      } else {
        const r = q[k] / p[k];
        if (p[k] < 0) {
          if (r > t1) { accept = false; break; }
          if (r > t0) t0 = r;
        } else {
          if (r < t0) { accept = false; break; }
          if (r < t1) t1 = r;
        }
      }
    }

    if (accept && t1 >= t0) {
      const ca = { x: a.x + t0 * dx, z: a.z + t0 * dz };
      const cb = { x: a.x + t1 * dx, z: a.z + t1 * dz };
      if (current.length === 0) current.push(ca);
      current.push(cb);
      if (t1 < 1) {
        if (current.length >= 2) outLines.push(current);
        current = [];
      }
    } else if (current.length > 0) {
      if (current.length >= 2) outLines.push(current);
      current = [];
    }
  }
  if (current.length >= 2) outLines.push(current);
  return outLines;
}

function clipLinesArray(lines, maxX, maxZ) {
  const res = [];
  lines.forEach((l) => res.push(...clipPolylineToRect(l, maxX, maxZ)));
  return res;
}

/**
 * Subdivides long polyline segments so terrain-hugging road ribbons never slice
 * through curved terrain triangles or produce jagged shadow Z-fighting creases.
 */
function subdividePolyline(pts, maxStep = 1.05) {
  if (pts.length < 2) return pts;
  const out = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dist = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.max(1, Math.ceil(dist / maxStep));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    }
  }
  return out;
}

/**
 * Safely merges transformed non-indexed BufferGeometry parts and optionally
 * bakes per-part vertex colors. Disposes temporary intermediate clones cleanly.
 */
function mergePartGeometries(parts, disposeInputs = true) {
  const usesColor = parts.some((p) => p.color !== undefined);
  const prepared = [];
  const tmpColor = new THREE.Color();

  for (const part of parts) {
    const g = part.geo.index ? part.geo.toNonIndexed() : part.geo.clone();
    if (part.matrix) {
      g.applyMatrix4(part.matrix);
    } else {
      if (part.scale) g.scale(part.scale[0], part.scale[1], part.scale[2]);
      if (part.rx) g.rotateX(part.rx);
      if (part.ry) g.rotateY(part.ry);
      if (part.rz) g.rotateZ(part.rz);
      if (part.pos) g.translate(part.pos[0], part.pos[1], part.pos[2]);
    }
    if (!g.attributes.normal) g.computeVertexNormals();
    const count = g.attributes.position.count;
    if (!g.attributes.uv) {
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
    }
    if (usesColor) {
      const cArr = new Float32Array(count * 3);
      tmpColor.set(part.color || '#ffffff');
      const existingColor = g.attributes.color;
      for (let i = 0; i < count; i++) {
        if (existingColor) {
          cArr[i * 3] = existingColor.getX(i) * tmpColor.r;
          cArr[i * 3 + 1] = existingColor.getY(i) * tmpColor.g;
          cArr[i * 3 + 2] = existingColor.getZ(i) * tmpColor.b;
        } else {
          cArr[i * 3] = tmpColor.r;
          cArr[i * 3 + 1] = tmpColor.g;
          cArr[i * 3 + 2] = tmpColor.b;
        }
      }
      g.setAttribute('color', new THREE.BufferAttribute(cArr, 3));
    }
    for (const key of Object.keys(g.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv' && key !== 'color') {
        g.deleteAttribute(key);
      }
    }
    prepared.push(g);
    if (disposeInputs) part.geo.dispose();
  }

  const merged = mergeGeometries(prepared, false);
  prepared.forEach((g) => g.dispose());
  return merged;
}

// ---------------------------------------------------------------------------
// Precompute World-Space GIS Context Once per Scene Initialization
// ---------------------------------------------------------------------------

export function buildWorldGeoContext() {
  const maxX = DIORAMA_SIZE.width * 0.488;
  const maxZ = DIORAMA_SIZE.depth * 0.488;
  const clampPt = (p) => ({
    x: Math.max(-maxX, Math.min(maxX, p.x)),
    z: Math.max(-maxZ, Math.min(maxZ, p.z)),
  });
  const toWorldPts = (coords) => coords.map(([lon, lat]) => lonLatToWorld(lon, lat));

  const lakePoly = toWorldPts(KANJIA_LAKE_COORDS).map(clampPt);
  let lakeMinX = Infinity, lakeMaxX = -Infinity, lakeMinZ = Infinity, lakeMaxZ = -Infinity;
  lakePoly.forEach((p) => {
    if (p.x < lakeMinX) lakeMinX = p.x;
    if (p.x > lakeMaxX) lakeMaxX = p.x;
    if (p.z < lakeMinZ) lakeMinZ = p.z;
    if (p.z > lakeMaxZ) lakeMaxZ = p.z;
  });

  const internalRoads = clipLinesArray(INTERNAL_ROADS_COORDS.map(toWorldPts), maxX, maxZ);
  const safariRoads = clipLinesArray(SAFARI_ROADS_COORDS.map(toWorldPts), maxX, maxZ);
  const botanicalRoads = clipLinesArray(BOTANICAL_ROADS_COORDS.map(toWorldPts), maxX, maxZ);
  const highwayRoads = clipLinesArray(MAIN_HIGHWAY_COORDS.map(toWorldPts), maxX, maxZ);
  const trainLoop = toWorldPts(TOY_TRAIN_LOOP_COORDS).map(clampPt);
  const ropewayPts = toWorldPts(ROPEWAY_COORDS).map(clampPt);

  const zones = SANCTUARY_ZONES.map((z) => ({
    ...z,
    worldPoly: toWorldPts(z.coords).map(clampPt),
  }));

  const landmarks = SANCTUARY_LANDMARKS.map((lm) => ({
    ...lm,
    world: clampPt(lonLatToWorld(lm.lon, lm.lat)),
  }));

  const habitatAnchors = ENCLOSURE_HABITATS.map((h) => ({
    ...h,
    world: clampPt(lonLatToWorld(h.lon, h.lat)),
  }));

  const openbillIslet = habitatAnchors.find((h) => h.slug === 'asian-openbill')?.world || { x: 3.76, z: -12.01 };
  const turtleSandbar = habitatAnchors.find((h) => h.slug === 'indian-flapshell-turtle')?.world || { x: 38.29, z: -0.71 };
  const ropewayMid = ropewayPts[1] || { x: 11.73, z: -8.24 };

  // Level building pads so structures never tilt or clip into steep slopes
  const levelPads = [
    { ...lonLatToWorld(ARCHITECTURAL_SITES.mainGate.lon, ARCHITECTURAL_SITES.mainGate.lat), r: 4.5, targetY: 0.45 },
    { ...lonLatToWorld(ARCHITECTURAL_SITES.interpretationCentre.lon, ARCHITECTURAL_SITES.interpretationCentre.lat), r: 3.4, targetY: 0.48 },
    { ...lonLatToWorld(ARCHITECTURAL_SITES.aquarium.lon, ARCHITECTURAL_SITES.aquarium.lat), r: 3.0, targetY: 0.50 },
    { ...lonLatToWorld(ARCHITECTURAL_SITES.aviary.lon, ARCHITECTURAL_SITES.aviary.lat), r: 3.6, targetY: 0.48 },
    { ...lonLatToWorld(ARCHITECTURAL_SITES.toyTrainStation.lon, ARCHITECTURAL_SITES.toyTrainStation.lat), r: 3.4, targetY: 0.92 },
    { ...lonLatToWorld(ARCHITECTURAL_SITES.botanicalGlasshouse.lon, ARCHITECTURAL_SITES.botanicalGlasshouse.lat), r: 4.4, targetY: 1.48 },
  ];

  const allRoadLines = [...internalRoads, ...safariRoads, ...botanicalRoads, ...highwayRoads];

  // Unified exclusion zones shared with forest instancing so trees never overlap pools, tracks, buildings, or animals
  const exclusionZones = [];
  Object.entries(ARCHITECTURAL_SITES).forEach(([key, val]) => {
    if (key === 'watchtowers') {
      val.forEach((wt) => {
        const p = lonLatToWorld(wt.lon, wt.lat);
        exclusionZones.push({ x: p.x, z: p.z, r: wt.clearRadius });
      });
    } else {
      const p = lonLatToWorld(val.lon, val.lat);
      exclusionZones.push({ x: p.x, z: p.z, r: val.clearRadius });
    }
  });
  habitatAnchors.forEach((h) => {
    exclusionZones.push({ x: h.world.x, z: h.world.z, r: h.clearRadius });
  });
  landmarks.forEach((lm) => {
    exclusionZones.push({ x: lm.world.x, z: lm.world.z, r: 2.0 });
  });
  ropewayPts.forEach((rp) => {
    exclusionZones.push({ x: rp.x, z: rp.z, r: 2.5 });
  });

  // Deterministic topographic height function anchored to Kanjia Lake + Chandaka hills + wetland islets
  const getElevation = (x, z) => {
    const nearLake = x >= lakeMinX - 5.5 && x <= lakeMaxX + 5.5 && z >= lakeMinZ - 5.5 && z <= lakeMaxZ + 5.5;
    const inLake = nearLake ? isPointInPolygon(x, z, lakePoly) : false;
    const edgeDist = nearLake ? minDistToPolygonEdge(x, z, lakePoly) : 10.0;

    if (inLake) {
      const depth = Math.min(edgeDist / 4.2, 1.0);
      let bedY = -0.22 - depth * 1.68 + fbm2D(x * 0.16, z * 0.16, 2) * 0.14;

      // Sculpt natural emergent marsh islet for Asian Openbill Heronry
      const dOpenbill = Math.hypot(x - openbillIslet.x, z - openbillIslet.z);
      if (dOpenbill < 3.4) {
        const w = 1 - smoothstep(0.6, 3.4, dOpenbill);
        bedY = bedY * (1 - w) + 0.08 * w;
      }

      // Sculpt shallow lotus sandbar for Indian Flapshell Turtles
      const dTurtle = Math.hypot(x - turtleSandbar.x, z - turtleSandbar.z);
      if (dTurtle < 2.9) {
        const w = 1 - smoothstep(0.5, 2.9, dTurtle);
        bedY = bedY * (1 - w) + (-0.24) * w;
      }

      // Mid-lake ropeway pylon shoal footing
      const dMid = Math.hypot(x - ropewayMid.x, z - ropewayMid.z);
      if (dMid < 2.2) {
        const w = 1 - smoothstep(0.5, 2.2, dMid);
        bedY = bedY * (1 - w) + (-0.22) * w;
      }
      return bedY;
    }

    const shoreBlend = Math.min(edgeDist / 4.4, 1.0);

    // Multi-octave Chandaka-Dampara forest undulations & micro-relief
    const rolling =
      Math.sin(x * 0.082 + 0.4) * Math.cos(z * 0.105 - 0.3) * 0.72 +
      Math.sin(x * 0.18 - z * 0.14) * 0.25 +
      fbm2D(x * 0.11, z * 0.11, 3) * 0.36 +
      0.82;

    // West Safari Escarpment (Bear & Lion Safari higher laterite ridges)
    let safariBoost = 0;
    if (x < -9) {
      const westFactor = smoothstep(-9, -46, x);
      const ridgeWave =
        1.55 +
        Math.sin(x * 0.13 + z * 0.11) * 0.68 +
        Math.cos(z * 0.18) * 0.48 +
        fbm2D(x * 0.18 + 4.1, z * 0.18 - 2.3, 2) * 0.45;
      safariBoost = westFactor * ridgeWave;
    }

    // Northern State Botanical Garden terraced hillside across Kanjia Lake
    let botanicalBoost = 0;
    if (z < -9 && x > -6) {
      const northFactor = smoothstep(-9, -28, z);
      botanicalBoost = northFactor * (1.35 + Math.cos(x * 0.14) * 0.38 + fbm2D(x * 0.15, z * 0.15, 2) * 0.22);
    }

    // Gentle flattening around East Visitor Entrance & Highway
    let eastFlatten = 1.0;
    if (x > 25 && z > 1) {
      const tEast = smoothstep(25, 44, x) * smoothstep(1, 14, z);
      eastFlatten = 1.0 - tEast * 0.56;
    }

    let rawY = Math.max(0.16, (rolling + safariBoost + botanicalBoost) * eastFlatten * (0.28 + 0.72 * shoreBlend));

    // Smoothly grade building courtyard pads so landmarks sit level
    for (let i = 0; i < levelPads.length; i++) {
      const pad = levelPads[i];
      const d = Math.hypot(x - pad.x, z - pad.z);
      if (d < pad.r) {
        const w = (1 - smoothstep(pad.r * 0.42, pad.r, d)) * 0.88;
        rawY = rawY * (1 - w) + pad.targetY * w;
      }
    }
    return rawY;
  };

  const getTerrainNormal = (x, z, eps = 0.25) => {
    const hL = getElevation(x - eps, z);
    const hR = getElevation(x + eps, z);
    const hD = getElevation(x, z - eps);
    const hU = getElevation(x, z + eps);
    return new THREE.Vector3(hL - hR, 2 * eps, hD - hU).normalize();
  };

  return {
    lakePoly,
    internalRoads,
    safariRoads,
    botanicalRoads,
    highwayRoads,
    allRoadLines,
    trainLoop,
    ropewayPts,
    zones,
    landmarks,
    habitatAnchors,
    exclusionZones,
    getElevation,
    getTerrainNormal,
  };
}

// ---------------------------------------------------------------------------
// High-Resolution Photorealistic Terrain Albedo, Bump & Roughness Maps
// ---------------------------------------------------------------------------

function createCanvasAndCtx(W, H) {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  return { canvas, ctx: canvas.getContext('2d') };
}

export function createSanctuaryTerrainMaps(geoCtx) {
  const W = 2048;
  const H = 1180;
  const worldToPx = (x, z) => ({
    px: (x / DIORAMA_SIZE.width + 0.5) * W,
    py: (z / DIORAMA_SIZE.depth + 0.5) * H,
  });

  // 1. ALBEDO MAP
  const { canvas: albedoCan, ctx } = createCanvasAndCtx(W, H);

  // Rich Chandaka Sal forest base gradient
  const baseGrad = ctx.createLinearGradient(0, 0, W, H);
  baseGrad.addColorStop(0, '#234a28');
  baseGrad.addColorStop(0.45, '#2b5931');
  baseGrad.addColorStop(1, '#1e4223');
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, W, H);

  // Feathered organic biome zones drawn onto downsampled blurred buffer to eliminate straight seams
  const ZW = 512;
  const ZH = 295;
  const { canvas: zoneCan, ctx: zCtx } = createCanvasAndCtx(ZW, ZH);
  const worldToZPx = (x, z) => ({
    px: (x / DIORAMA_SIZE.width + 0.5) * ZW,
    py: (z / DIORAMA_SIZE.depth + 0.5) * ZH,
  });

  const zonePalette = {
    'lion-safari': '#9b8741',
    'herbivore-safari': '#5d9136',
    'bear-safari': '#786240',
    'tiger-safari': '#346a31',
    'botanical-garden': '#2d7d46',
    'reptile-heritage': '#3c7352',
  };

  zCtx.save();
  if ('filter' in zCtx) zCtx.filter = 'blur(12px)';
  geoCtx.zones.forEach((zone) => {
    const pts = zone.worldPoly.map((p) => worldToZPx(p.x, p.z));
    if (pts.length < 3) return;
    zCtx.beginPath();
    pts.forEach((pt, idx) => (idx === 0 ? zCtx.moveTo(pt.px, pt.py) : zCtx.lineTo(pt.px, pt.py)));
    zCtx.closePath();
    zCtx.fillStyle = zonePalette[zone.id] || '#3d744a';
    zCtx.globalAlpha = 0.62;
    zCtx.fill();
  });
  zCtx.restore();

  // Composite soft feathered biomes onto main terrain texture
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(zoneCan, 0, 0, W, H);
  ctx.restore();

  // Multi-scale organic canopy dapple, soil leaf-litter & meadow variation
  for (let i = 0; i < 1100; i++) {
    const cx = hash2D(i * 1.37, 9.1) * W;
    const cy = hash2D(3.9, i * 2.13) * H;
    const r = 10 + (i % 11) * 10;
    const g = ctx.createRadialGradient(cx, cy, 1, cx, cy, r);
    const mod = i % 5;
    const tone =
      mod === 0
        ? 'rgba(58, 110, 48, 0.20)'
        : mod === 1
          ? 'rgba(22, 54, 27, 0.24)'
          : mod === 2
            ? 'rgba(104, 134, 62, 0.14)'
            : mod === 3
              ? 'rgba(92, 68, 42, 0.12)'
              : 'rgba(34, 78, 40, 0.18)';
    g.addColorStop(0, tone);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Odisha reddish-laterite soil accents in West Safari & Bear Ridge
  for (let i = 0; i < 140; i++) {
    const cx = hash2D(i * 4.7, 17.3) * (W * 0.44);
    const cy = (0.12 + hash2D(21.1, i * 3.1) * 0.76) * H;
    const r = 14 + (i % 6) * 9;
    const g = ctx.createRadialGradient(cx, cy, 1, cx, cy, r);
    g.addColorStop(0, 'rgba(138, 84, 52, 0.22)');
    g.addColorStop(1, 'rgba(138, 84, 52, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Manicured Botanical Garden floral parterre rings & radial lawn strips
  {
    const bw = lonLatToWorld(ARCHITECTURAL_SITES.botanicalGlasshouse.lon, ARCHITECTURAL_SITES.botanicalGlasshouse.lat);
    const bc = worldToPx(bw.x, bw.z);
    ctx.save();
    for (let ring = 1; ring <= 3; ring++) {
      ctx.beginPath();
      ctx.arc(bc.px, bc.py, ring * 26, 0, Math.PI * 2);
      ctx.strokeStyle = ring === 2 ? 'rgba(218, 198, 152, 0.48)' : 'rgba(52, 168, 96, 0.42)';
      ctx.lineWidth = ring === 2 ? 6 : 10;
      ctx.stroke();
    }
    ctx.restore();
  }

  // Subtle baked Topographic Hillshade & Ambient Occlusion from real elevation slope
  const hsW = 256;
  const hsH = 148;
  const { canvas: hsCan, ctx: hsCtx } = createCanvasAndCtx(hsW, hsH);
  const imgData = hsCtx.createImageData(hsW, hsH);
  const sunDir = new THREE.Vector3(0.45, 0.78, 0.42).normalize();
  for (let py = 0; py < hsH; py++) {
    const wz = (py / hsH - 0.5) * DIORAMA_SIZE.depth;
    for (let px = 0; px < hsW; px++) {
      const wx = (px / hsW - 0.5) * DIORAMA_SIZE.width;
      const n = geoCtx.getTerrainNormal(wx, wz, 0.55);
      const shade = Math.max(0.58, Math.min(1.22, 0.68 + n.dot(sunDir) * 0.56));
      const idx = (py * hsW + px) * 4;
      const val = Math.round(Math.max(0, Math.min(255, shade * 212)));
      imgData.data[idx] = val;
      imgData.data[idx + 1] = val;
      imgData.data[idx + 2] = Math.round(val * 0.96);
      imgData.data[idx + 3] = 255;
    }
  }
  hsCtx.putImageData(imgData, 0, 0);
  ctx.save();
  ctx.globalCompositeOperation = 'multiply';
  ctx.globalAlpha = 0.52;
  ctx.drawImage(hsCan, 0, 0, W, H);
  ctx.restore();

  // Natural feathered Kanjia Lake shoreline (mossy bank -> wet sand/pebbles -> marsh shelf -> deep silt)
  const lakePts = geoCtx.lakePoly.map((p) => worldToPx(p.x, p.z));
  if (lakePts.length > 3) {
    ctx.save();
    ctx.beginPath();
    lakePts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.px, pt.py) : ctx.lineTo(pt.px, pt.py)));
    ctx.closePath();
    ctx.lineJoin = 'round';

    ctx.lineWidth = 42;
    ctx.strokeStyle = 'rgba(54, 88, 52, 0.45)'; // Damp riparian bank transition
    ctx.stroke();

    ctx.lineWidth = 26;
    ctx.strokeStyle = 'rgba(162, 138, 94, 0.68)'; // Warm sandy/pebble beach
    ctx.stroke();

    ctx.lineWidth = 14;
    ctx.strokeStyle = 'rgba(110, 94, 66, 0.72)'; // Wet darkened shoreline mud
    ctx.stroke();

    ctx.lineWidth = 7;
    ctx.strokeStyle = '#1e545c'; // Shallow teal-olive marsh shelf
    ctx.stroke();

    ctx.fillStyle = '#0a3342'; // Deep Kanjia Lake silt bed
    ctx.fill();

    // Soft teal-emerald shallow coves near Openbill Heronry & Turtle Lotus Bay
    const shoals = [
      { ...lonLatToWorld(85.8170, 20.4012), r: 44, col: 'rgba(42, 102, 74, 0.72)' },
      { ...lonLatToWorld(85.8248, 20.3988), r: 38, col: 'rgba(54, 114, 86, 0.65)' },
    ];
    shoals.forEach((s) => {
      const sp = worldToPx(s.x, s.z);
      const sg = ctx.createRadialGradient(sp.px, sp.py, 4, sp.px, sp.py, s.r);
      sg.addColorStop(0, s.col);
      sg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = sg;
      ctx.beginPath();
      ctx.arc(sp.px, sp.py, s.r, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();
  }

  // Sandstone Visitor Plazas under Gate 2, Boat Ghat & Toy Train Station
  const plazas = [
    { ...lonLatToWorld(85.8258, 20.3956), rx: 48, ry: 52, col: 'rgba(196, 174, 136, 0.74)' },
    { ...lonLatToWorld(85.8202, 20.3986), rx: 32, ry: 22, col: 'rgba(174, 152, 118, 0.78)' },
    { ...lonLatToWorld(85.8164, 20.3974), rx: 34, ry: 20, col: 'rgba(176, 158, 124, 0.62)' },
  ];
  plazas.forEach((plaza) => {
    const c = worldToPx(plaza.x, plaza.z);
    const pg = ctx.createRadialGradient(c.px, c.py, plaza.rx * 0.45, c.px, c.py, Math.max(plaza.rx, plaza.ry));
    pg.addColorStop(0, plaza.col);
    pg.addColorStop(1, 'rgba(176, 158, 124, 0)');
    ctx.fillStyle = pg;
    ctx.beginPath();
    ctx.ellipse(c.px, c.py, plaza.rx, plaza.ry, 0, 0, Math.PI * 2);
    ctx.fill();
  });

  // Soft earth shoulder underlays along roads (complements 3D extruded road meshes)
  const drawRoadHalo = (lines, color, lw) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    lines.forEach((line) => {
      if (line.length < 2) return;
      ctx.beginPath();
      line.forEach((p, idx) => {
        const pt = worldToPx(p.x, p.z);
        if (idx === 0) ctx.moveTo(pt.px, pt.py);
        else ctx.lineTo(pt.px, pt.py);
      });
      ctx.stroke();
    });
    ctx.restore();
  };
  drawRoadHalo(geoCtx.safariRoads, 'rgba(134, 96, 58, 0.55)', 11);
  drawRoadHalo(geoCtx.botanicalRoads, 'rgba(168, 152, 120, 0.5)', 9);
  drawRoadHalo(geoCtx.internalRoads, 'rgba(172, 156, 124, 0.58)', 12);
  drawRoadHalo(geoCtx.highwayRoads, 'rgba(64, 72, 82, 0.72)', 20);

  // Subtle fine organic grass/soil grain stipple across land
  for (let i = 0; i < 3800; i++) {
    const gx = hash2D(i * 7.13, 2.7) * W;
    const gy = hash2D(5.3, i * 11.17) * H;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255, 248, 220, 0.045)' : 'rgba(8, 22, 10, 0.07)';
    ctx.fillRect(gx, gy, 2, 2);
  }

  const map = new THREE.CanvasTexture(albedoCan);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  map.needsUpdate = true;

  // 2. BUMP MAP (1024x590 micro-relief for grass tuft, laterite scree & gravel grain)
  const BW = 1024;
  const BH = 590;
  const { canvas: bumpCan, ctx: bCtx } = createCanvasAndCtx(BW, BH);
  bCtx.fillStyle = '#808080';
  bCtx.fillRect(0, 0, BW, BH);
  for (let i = 0; i < 4200; i++) {
    const bx = hash2D(i * 3.71, 13.9) * BW;
    const by = hash2D(19.3, i * 5.29) * BH;
    const r = 1.5 + (i % 4) * 1.4;
    bCtx.fillStyle = i % 2 === 0 ? 'rgba(215, 215, 215, 0.16)' : 'rgba(55, 55, 55, 0.16)';
    bCtx.beginPath();
    bCtx.arc(bx, by, r, 0, Math.PI * 2);
    bCtx.fill();
  }
  const bumpMap = new THREE.CanvasTexture(bumpCan);
  bumpMap.anisotropy = 4;
  bumpMap.needsUpdate = true;

  // 3. ROUGHNESS MAP (matte foliage/soil vs slightly smoother paved plazas & wet lakeshore)
  const { canvas: roughCan, ctx: rCtx } = createCanvasAndCtx(BW, BH);
  rCtx.fillStyle = '#f0f0f0'; // High matte ~0.94 across grass/soil
  rCtx.fillRect(0, 0, BW, BH);
  if (lakePts.length > 3) {
    rCtx.save();
    rCtx.scale(BW / W, BH / H);
    rCtx.beginPath();
    lakePts.forEach((pt, idx) => (idx === 0 ? rCtx.moveTo(pt.px, pt.py) : rCtx.lineTo(pt.px, pt.py)));
    rCtx.closePath();
    rCtx.lineWidth = 28;
    rCtx.strokeStyle = '#a8a8a8'; // Wet shore sheen
    rCtx.stroke();
    rCtx.restore();
  }
  plazas.forEach((plaza) => {
    const c = worldToPx(plaza.x, plaza.z);
    rCtx.fillStyle = '#c8c8c8';
    rCtx.beginPath();
    rCtx.ellipse((c.px / W) * BW, (c.py / H) * BH, (plaza.rx / W) * BW, (plaza.ry / H) * BH, 0, 0, Math.PI * 2);
    rCtx.fill();
  });
  const roughnessMap = new THREE.CanvasTexture(roughCan);
  roughnessMap.needsUpdate = true;

  return { map, bumpMap, roughnessMap };
}

export function createSanctuaryTerrainTexture(geoCtx) {
  const { map, bumpMap, roughnessMap } = createSanctuaryTerrainMaps(geoCtx);
  bumpMap.dispose();
  roughnessMap.dispose();
  return map;
}

// ---------------------------------------------------------------------------
// Multi-Strata Odisha Laterite & Sandstone Cutaway Diorama Plinth
// ---------------------------------------------------------------------------

export function createFlushDioramaPlinth(width, depth, getElevation, segX = 96, segZ = 56) {
  const group = new THREE.Group();
  const hw = width * 0.5;
  const hd = depth * 0.5;
  const bottomY = -5.5;

  // Walk perimeter clockwise matching exact PlaneGeometry(width, depth, segX, segZ) boundary vertices
  const rim = [];
  for (let i = 0; i < segX; i++) rim.push({ x: -hw + (i / segX) * width, z: -hd });
  for (let i = 0; i < segZ; i++) rim.push({ x: hw, z: -hd + (i / segZ) * depth });
  for (let i = 0; i < segX; i++) rim.push({ x: hw - (i / segX) * width, z: hd });
  for (let i = 0; i < segZ; i++) rim.push({ x: -hw, z: hd - (i / segZ) * depth });

  const n = rim.length;
  const vertices = [];
  const uvs = [];
  const colors = [];
  const indices = [];

  const cTurf = new THREE.Color('#2c562f');
  const cHumus = new THREE.Color('#3f2d20');
  const cLaterite = new THREE.Color('#7f482c'); // Characteristic Bhubaneswar red-ochre laterite
  const cSandstone = new THREE.Color('#94714e'); // Khondalite sandstone stratum
  const cBedrock = new THREE.Color('#1d2722'); // Deep Chandaka granite bedrock

  const pushRow = (scaleXZ, yFn, col, vCoord) => {
    for (let i = 0; i < n; i++) {
      const rx = rim[i].x * scaleXZ;
      const rz = rim[i].z * scaleXZ;
      const y = yFn(rim[i], i);
      vertices.push(rx, y, rz);
      uvs.push((i / n) * 14, vCoord);
      colors.push(col.r, col.g, col.b);
    }
  };

  // Row 0: exact top terrain edge (1:1 flush, zero gap)
  pushRow(1.0, (p) => getElevation(p.x, p.z), cTurf, 1.0);
  // Row 1: topsoil/humus edge
  pushRow(0.998, (p) => getElevation(p.x, p.z) - 0.42, cHumus, 0.84);
  // Row 2: undulating Odisha laterite stratum
  pushRow(0.992, (p) => -1.55 + Math.sin(p.x * 0.19 + p.z * 0.21) * 0.24, cLaterite, 0.58);
  // Row 3: Khondalite sandstone shelf
  pushRow(0.978, (p) => -3.35 + Math.cos(p.x * 0.14 - p.z * 0.17) * 0.22, cSandstone, 0.30);
  // Row 4: tapered granite base
  pushRow(0.955, () => bottomY, cBedrock, 0.0);

  const rowCount = 5;
  for (let row = 0; row < rowCount - 1; row++) {
    const r0 = row * n;
    const r1 = (row + 1) * n;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const a = r0 + i;
      const b = r1 + i;
      const c = r1 + next;
      const d = r0 + next;
      indices.push(a, d, b);
      indices.push(b, d, c);
    }
  }

  // Solid bottom cap
  const baseCapIdx = vertices.length / 3;
  vertices.push(0, bottomY, 0);
  uvs.push(0.5, 0);
  colors.push(cBedrock.r, cBedrock.g, cBedrock.b);
  const lastRowStart = (rowCount - 1) * n;
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    indices.push(lastRowStart + i, lastRowStart + next, baseCapIdx);
  }

  const skirtGeo = new THREE.BufferGeometry();
  skirtGeo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  skirtGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  skirtGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  skirtGeo.setIndex(indices);
  skirtGeo.computeVertexNormals();

  // Procedural geological rock-strata grain texture
  const { canvas: stCan, ctx: stCtx } = createCanvasAndCtx(512, 256);
  stCtx.fillStyle = '#dcdcdc';
  stCtx.fillRect(0, 0, 512, 256);
  for (let y = 0; y < 256; y += 3) {
    const band = 185 + Math.sin(y * 0.16) * 28 + (hash2D(y, 3.1) - 0.5) * 32;
    stCtx.fillStyle = `rgb(${band},${band},${band})`;
    stCtx.fillRect(0, y, 512, 3);
  }
  for (let i = 0; i < 650; i++) {
    const sx = hash2D(i * 3.1, 7.2) * 512;
    const sy = hash2D(2.9, i * 5.4) * 256;
    stCtx.fillStyle = i % 2 === 0 ? 'rgba(40,30,20,0.16)' : 'rgba(255,245,230,0.14)';
    stCtx.fillRect(sx, sy, 2 + (i % 5), 2);
  }
  const strataTex = new THREE.CanvasTexture(stCan);
  strataTex.wrapS = THREE.RepeatWrapping;
  strataTex.wrapT = THREE.ClampToEdgeWrapping;
  strataTex.colorSpace = THREE.SRGBColorSpace;

  const skirtMat = new THREE.MeshStandardMaterial({
    map: strataTex,
    vertexColors: true,
    roughness: 0.90,
    metalness: 0.04,
    flatShading: true,
  });

  const skirtMesh = new THREE.Mesh(skirtGeo, skirtMat);
  skirtMesh.castShadow = true;
  skirtMesh.receiveShadow = true;
  group.add(skirtMesh);

  // Stepped museum bronze-gold display plinth frame at base
  const frameGeo = new THREE.BoxGeometry(width * 0.964, 0.34, depth * 0.964);
  const frameMat = new THREE.MeshStandardMaterial({
    color: '#9c7b3e',
    roughness: 0.38,
    metalness: 0.72,
  });
  const frameMesh = new THREE.Mesh(frameGeo, frameMat);
  frameMesh.position.y = bottomY - 0.17;
  group.add(frameMesh);

  const basePlinthGeo = new THREE.BoxGeometry(width * 0.976, 0.22, depth * 0.976);
  const basePlinthMat = new THREE.MeshStandardMaterial({
    color: '#18241d',
    roughness: 0.55,
    metalness: 0.35,
  });
  const basePlinth = new THREE.Mesh(basePlinthGeo, basePlinthMat);
  basePlinth.position.y = bottomY - 0.44;
  group.add(basePlinth);

  return {
    group,
    geometries: [skirtGeo, frameGeo, basePlinthGeo],
    materials: [skirtMat, frameMat, basePlinthMat],
    textures: [strataTex],
  };
}

// ---------------------------------------------------------------------------
// Carved 82-pt Real Kanjia Lake Water Surface + Tileable Normal Ripples
// ---------------------------------------------------------------------------

export function createShapedKanjiaLake(lakePoly) {
  const shape = new THREE.Shape();
  lakePoly.forEach((pt, idx) => {
    const sx = pt.x;
    const sy = -pt.z;
    if (idx === 0) shape.moveTo(sx, sy);
    else shape.lineTo(sx, sy);
  });
  shape.closePath();

  const waterGeo = new THREE.ShapeGeometry(shape, 32);
  waterGeo.rotateX(-Math.PI / 2);

  // Subtle tileable water color & sun caustic ripple map
  const W = 512;
  const { canvas: wCan, ctx: wCtx } = createCanvasAndCtx(W, W);
  wCtx.fillStyle = '#0d6b82';
  wCtx.fillRect(0, 0, W, W);

  for (let i = 0; i < 420; i++) {
    const wx = hash2D(i * 19.3, 1.7) * W;
    const wy = hash2D(7.1, i * 31.7) * W;
    const rx = 12 + (i % 6) * 5;
    const ry = 3 + (i % 3) * 1.5;
    wCtx.fillStyle = i % 3 === 0 ? 'rgba(94, 212, 240, 0.16)' : i % 3 === 1 ? 'rgba(18, 128, 146, 0.22)' : 'rgba(6, 68, 86, 0.20)';
    for (const ox of [-W, 0, W]) {
      for (const oy of [-W, 0, W]) {
        if (wx + ox < -rx || wx + ox > W + rx || wy + oy < -ry || wy + oy > W + ry) continue;
        wCtx.beginPath();
        wCtx.ellipse(wx + ox, wy + oy, rx, ry, 0.18, 0, Math.PI * 2);
        wCtx.fill();
      }
    }
  }
  const waterTex = new THREE.CanvasTexture(wCan);
  waterTex.wrapS = THREE.RepeatWrapping;
  waterTex.wrapT = THREE.RepeatWrapping;
  waterTex.repeat.set(6, 4);
  waterTex.colorSpace = THREE.SRGBColorSpace;

  // Seamless tileable tangent-space normal map from multi-wave height field
  const N = 256;
  const { canvas: nCan, ctx: nCtx } = createCanvasAndCtx(N, N);
  const nImg = nCtx.createImageData(N, N);
  const waveHeight = (u, v) => {
    const a = u * Math.PI * 2;
    const b = v * Math.PI * 2;
    return (
      Math.sin(a * 4 + b * 2) * 0.45 +
      Math.cos(a * 7 - b * 5 + 1.2) * 0.28 +
      Math.sin(a * 11 + b * 9) * 0.16 +
      Math.cos(a * 15 - b * 13) * 0.10
    );
  };
  const eps = 1 / N;
  const strength = 2.6;
  for (let py = 0; py < N; py++) {
    const v = py / N;
    for (let px = 0; px < N; px++) {
      const u = px / N;
      const dx = (waveHeight(u + eps, v) - waveHeight(u - eps, v)) * strength;
      const dy = (waveHeight(u, v + eps) - waveHeight(u, v - eps)) * strength;
      const nx = -dx;
      const ny = -dy;
      const nz = 1.0;
      const len = Math.hypot(nx, ny, nz) || 1;
      const idx = (py * N + px) * 4;
      nImg.data[idx] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
      nImg.data[idx + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
      nImg.data[idx + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
      nImg.data[idx + 3] = 255;
    }
  }
  nCtx.putImageData(nImg, 0, 0);
  const waterNormalTex = new THREE.CanvasTexture(nCan);
  waterNormalTex.wrapS = THREE.RepeatWrapping;
  waterNormalTex.wrapT = THREE.RepeatWrapping;
  waterNormalTex.repeat.set(8, 5);

  const waterMat = new THREE.MeshPhysicalMaterial({
    map: waterTex,
    normalMap: waterNormalTex,
    normalScale: new THREE.Vector2(0.45, 0.45),
    color: '#118ab2',
    roughness: 0.14,
    metalness: 0.16,
    clearcoat: 0.85,
    clearcoatRoughness: 0.12,
    transparent: true,
    opacity: 0.84,
  });

  const waterMesh = new THREE.Mesh(waterGeo, waterMat);
  waterMesh.position.y = -0.34;
  waterMesh.receiveShadow = true;

  return {
    waterMesh,
    lakeMesh: waterMesh,
    waterGeo,
    waterMat,
    waterTex,
    waterNormalTex,
  };
}

// ---------------------------------------------------------------------------
// Subdivided Anti-Z-Fighting Roads & Eco Toy Train Track with Wooden Sleepers
// ---------------------------------------------------------------------------

function buildRibbonMesh(rawPts, width, yOffset, getElevation, maxStep = 1.05) {
  const pts = subdividePolyline(rawPts, maxStep);
  if (pts.length < 2) return null;

  const vertices = [];
  const uvs = [];
  const indices = [];
  let accumDist = 0;

  for (let i = 0; i < pts.length; i++) {
    const curr = pts[i];
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];

    if (i > 0) accumDist += Math.hypot(curr.x - prev.x, curr.z - prev.z);

    let tx = next.x - prev.x;
    let tz = next.z - prev.z;
    const len = Math.hypot(tx, tz) || 1;
    tx /= len;
    tz /= len;

    const nx = -tz * (width * 0.5);
    const nz = tx * (width * 0.5);

    const lx = curr.x - nx;
    const lz = curr.z - nz;
    const rx = curr.x + nx;
    const rz = curr.z + nz;

    const cy = getElevation(curr.x, curr.z);
    const ly = Math.max(getElevation(lx, lz), cy - 0.05) + yOffset;
    const ry = Math.max(getElevation(rx, rz), cy - 0.05) + yOffset;

    vertices.push(lx, ly, lz, rx, ry, rz);
    uvs.push(0, accumDist * 0.5, 1, accumDist * 0.5);

    if (i < pts.length - 1) {
      const base = i * 2;
      indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function createRoadSurfaceTexture(kind) {
  const { canvas, ctx } = createCanvasAndCtx(128, 256);
  if (kind === 'highway') {
    ctx.fillStyle = '#3b424c';
    ctx.fillRect(0, 0, 128, 256);
    ctx.fillStyle = '#d1d5db';
    ctx.fillRect(4, 0, 5, 256);
    ctx.fillRect(119, 0, 5, 256);
    ctx.fillStyle = '#facc15';
    for (let y = 12; y < 256; y += 64) ctx.fillRect(61, y, 6, 36);
  } else if (kind === 'internal') {
    ctx.fillStyle = '#c8b48e';
    ctx.fillRect(0, 0, 128, 256);
    ctx.fillStyle = '#9a8460';
    ctx.fillRect(0, 0, 10, 256);
    ctx.fillRect(118, 0, 10, 256);
    for (let y = 0; y < 256; y += 24) {
      ctx.fillStyle = 'rgba(85, 68, 46, 0.14)';
      ctx.fillRect(10, y, 108, 2);
    }
  } else if (kind === 'safari') {
    ctx.fillStyle = '#a47849';
    ctx.fillRect(0, 0, 128, 256);
    ctx.fillStyle = 'rgba(72, 46, 24, 0.24)';
    ctx.fillRect(26, 0, 20, 256);
    ctx.fillRect(82, 0, 20, 256);
  } else if (kind === 'ballast') {
    ctx.fillStyle = '#6c665d';
    ctx.fillRect(0, 0, 128, 256);
    for (let i = 0; i < 400; i++) {
      const gx = hash2D(i * 2.1, 4.3) * 128;
      const gy = hash2D(8.7, i * 3.9) * 256;
      ctx.fillStyle = i % 2 === 0 ? 'rgba(220,215,205,0.22)' : 'rgba(35,32,28,0.28)';
      ctx.fillRect(gx, gy, 3, 3);
    }
  } else {
    ctx.fillStyle = '#c2b08b';
    ctx.fillRect(0, 0, 128, 256);
  }

  for (let i = 0; i < 320; i++) {
    const gx = hash2D(i * 5.7, 1.1) * 128;
    const gy = hash2D(9.2, i * 4.3) * 256;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.08)';
    ctx.fillRect(gx, gy, 2, 2);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function getCleanClosedTrainLoop(trainLoopPts, getElevation, yOffset = 0.17) {
  const pts = [...trainLoopPts];
  if (pts.length > 2) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.hypot(first.x - last.x, first.z - last.z) < 0.05) {
      pts.pop();
    }
  }
  const vecs = pts.map((p) => new THREE.Vector3(p.x, getElevation(p.x, p.z) + yOffset, p.z));
  return new THREE.CatmullRomCurve3(vecs, true, 'catmullrom', 0.35);
}

export function buildRoadAndRailwayMeshes(geoCtx) {
  const group = new THREE.Group();
  const geos = [];
  const mats = [];
  const texs = [];

  const makeRoadMat = (kind, roughness, polyFactor) => {
    const tex = createRoadSurfaceTexture(kind);
    texs.push(tex);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness,
      metalness: 0.04,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: polyFactor,
      polygonOffsetUnits: polyFactor,
    });
    mats.push(mat);
    return mat;
  };

  const mainRoadMat = makeRoadMat('internal', 0.88, -2);
  const safariTrackMat = makeRoadMat('safari', 0.94, -1);
  const botanicalPathMat = makeRoadMat('botanical', 0.90, -1);
  const highwayMat = makeRoadMat('highway', 0.82, -3);
  const ballastMat = makeRoadMat('ballast', 0.95, -2);

  const addRoadSet = (lines, width, yOffset, mat, castReceive = true) => {
    lines.forEach((line) => {
      const g = buildRibbonMesh(line, width, yOffset, geoCtx.getElevation, 1.0);
      if (!g) return;
      geos.push(g);
      const m = new THREE.Mesh(g, mat);
      if (castReceive) m.receiveShadow = true;
      group.add(m);
    });
  };

  addRoadSet(geoCtx.botanicalRoads, 0.56, 0.078, botanicalPathMat, false);
  addRoadSet(geoCtx.safariRoads, 0.62, 0.088, safariTrackMat, true);
  addRoadSet(geoCtx.internalRoads, 0.78, 0.102, mainRoadMat, true);
  addRoadSet(geoCtx.highwayRoads, 1.45, 0.115, highwayMat, true);

  // Eco Toy Train Ballast Embankment + Instanced Wooden Sleepers + Twin Steel Rails
  const ballastGeo = buildRibbonMesh(geoCtx.trainLoop, 0.66, 0.118, geoCtx.getElevation, 0.85);
  if (ballastGeo) {
    geos.push(ballastGeo);
    const bMesh = new THREE.Mesh(ballastGeo, ballastMat);
    bMesh.receiveShadow = true;
    group.add(bMesh);
  }

  if (geoCtx.trainLoop.length >= 4) {
    const railCurve = getCleanClosedTrainLoop(geoCtx.trainLoop, geoCtx.getElevation, 0.175);
    const totalLen = railCurve.getLength();
    const sleeperCount = Math.min(260, Math.max(40, Math.floor(totalLen / 0.36)));

    const sleeperGeo = new THREE.BoxGeometry(0.46, 0.045, 0.11);
    const sleeperMat = new THREE.MeshStandardMaterial({ color: '#5c3419', roughness: 0.9 });
    geos.push(sleeperGeo);
    mats.push(sleeperMat);

    const sleeperInst = new THREE.InstancedMesh(sleeperGeo, sleeperMat, sleeperCount);
    sleeperInst.receiveShadow = true;

    const dummy = new THREE.Object3D();
    const up = new THREE.Vector3(0, 1, 0);
    const pt = new THREE.Vector3();
    const tan = new THREE.Vector3();
    const side = new THREE.Vector3();

    const leftRailPts = [];
    const rightRailPts = [];
    const sampleCount = 140;

    for (let i = 0; i < sleeperCount; i++) {
      const u = i / sleeperCount;
      railCurve.getPointAt(u, pt);
      railCurve.getTangentAt(u, tan);
      dummy.position.set(pt.x, pt.y - 0.025, pt.z);
      dummy.lookAt(pt.x + tan.x, pt.y + tan.y - 0.025, pt.z + tan.z);
      dummy.updateMatrix();
      sleeperInst.setMatrixAt(i, dummy.matrix);
    }
    sleeperInst.instanceMatrix.needsUpdate = true;
    group.add(sleeperInst);

    for (let i = 0; i < sampleCount; i++) {
      const u = i / sampleCount;
      railCurve.getPointAt(u, pt);
      railCurve.getTangentAt(u, tan);
      side.crossVectors(up, tan).normalize().multiplyScalar(0.145);
      leftRailPts.push(new THREE.Vector3(pt.x + side.x, pt.y, pt.z + side.z));
      rightRailPts.push(new THREE.Vector3(pt.x - side.x, pt.y, pt.z - side.z));
    }

    const steelRailMat = new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      roughness: 0.28,
      metalness: 0.85,
    });
    mats.push(steelRailMat);

    [leftRailPts, rightRailPts].forEach((rPts) => {
      const c = new THREE.CatmullRomCurve3(rPts, true);
      const rGeo = new THREE.TubeGeometry(c, sampleCount, 0.024, 5, true);
      geos.push(rGeo);
      const rMesh = new THREE.Mesh(rGeo, steelRailMat);
      rMesh.castShadow = true;
      group.add(rMesh);
    });
  }

  return { group, geos, mats, texs };
}

// ---------------------------------------------------------------------------
// Realistic Articulated 3D Tigers (Canvas2D Tapered-Stripe Fur PBR + 4-Leg Rig)
// ---------------------------------------------------------------------------

function createTigerCoatTextures(kind) {
  const isWhite = kind === 'white-tiger';
  const W = 512;
  const H = 512;

  const { canvas: albedoCan, ctx } = createCanvasAndCtx(W, H);
  const { canvas: bumpCan, ctx: bCtx } = createCanvasAndCtx(W, H);
  const { canvas: roughCan, ctx: rCtx } = createCanvasAndCtx(W, H);

  // Horizontal U layout for LatheGeometry rotated +90deg around X:
  // u=0 / u=1 (x=0, 512) = cream/white underbelly
  // u=0.25 / u=0.75 (x=128, 384) = flanks
  // u=0.5 (x=256) = dorsal spine
  const coatGrad = ctx.createLinearGradient(0, 0, W, 0);
  if (isWhite) {
    coatGrad.addColorStop(0.0, '#ffffff');
    coatGrad.addColorStop(0.16, '#f8fafc');
    coatGrad.addColorStop(0.32, '#efede8');
    coatGrad.addColorStop(0.5, '#e2dfd7');
    coatGrad.addColorStop(0.68, '#efede8');
    coatGrad.addColorStop(0.84, '#f8fafc');
    coatGrad.addColorStop(1.0, '#ffffff');
  } else {
    coatGrad.addColorStop(0.0, '#fef3c7');
    coatGrad.addColorStop(0.15, '#fde68a');
    coatGrad.addColorStop(0.30, '#e5861e');
    coatGrad.addColorStop(0.5, '#c4580b');
    coatGrad.addColorStop(0.70, '#e5861e');
    coatGrad.addColorStop(0.85, '#fde68a');
    coatGrad.addColorStop(1.0, '#fef3c7');
  }
  ctx.fillStyle = coatGrad;
  ctx.fillRect(0, 0, W, H);

  // Base bump & roughness
  bCtx.fillStyle = '#808080';
  bCtx.fillRect(0, 0, W, H);
  rCtx.fillStyle = '#dcdcdc'; // ~0.86 roughness
  rCtx.fillRect(0, 0, W, H);

  // Deterministic PRNG for organic fur & stripe variation
  let seed = isWhite ? 4219 : 7331;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const stripeColor = isWhite ? '#2c3748' : '#191310';
  const stripeEdge = isWhite ? 'rgba(51, 65, 85, 0.55)' : 'rgba(41, 26, 18, 0.6)';

  // Draw organic tapered tiger stripes sweeping from dorsal spine (x=256) toward flanks
  const drawTaperedStripe = (yCenter, dir, reach, baseWidth, curveBow) => {
    const startX = 256 + (rand() - 0.5) * 14;
    const endX = 256 + dir * reach;
    const midX = (startX + endX) * 0.5;
    const midY = yCenter + curveBow;

    ctx.beginPath();
    ctx.moveTo(startX, yCenter - baseWidth * 0.5);
    ctx.quadraticCurveTo(midX, midY - baseWidth * 0.32, endX, yCenter + curveBow * 0.65);
    ctx.quadraticCurveTo(midX, midY + baseWidth * 0.32, startX, yCenter + baseWidth * 0.5);
    ctx.closePath();

    ctx.fillStyle = stripeColor;
    ctx.fill();
    ctx.strokeStyle = stripeEdge;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Subtle Y-fork on some flank stripes
    if (rand() > 0.58) {
      const forkStartX = midX + dir * 12;
      const forkEndX = endX - dir * (10 + rand() * 18);
      const forkOffset = (rand() > 0.5 ? 1 : -1) * (12 + rand() * 10);
      ctx.beginPath();
      ctx.moveTo(forkStartX, midY - baseWidth * 0.14);
      ctx.quadraticCurveTo((forkStartX + forkEndX) * 0.5, midY + forkOffset * 0.6, forkEndX, midY + forkOffset);
      ctx.quadraticCurveTo((forkStartX + forkEndX) * 0.5, midY + forkOffset * 0.3 + baseWidth * 0.18, forkStartX, midY + baseWidth * 0.16);
      ctx.closePath();
      ctx.fillStyle = stripeColor;
      ctx.fill();
    }
  };

  const stripeRows = 13;
  for (let i = 0; i < stripeRows; i++) {
    const y = 36 + (i / (stripeRows - 1)) * (H - 72);
    const width = 14 + rand() * 11;
    const reachL = 135 + rand() * 62;
    const reachR = 135 + rand() * 62;
    const bowL = (rand() - 0.45) * 26;
    const bowR = (rand() - 0.45) * 26;
    drawTaperedStripe(y, -1, reachL, width, bowL);
    drawTaperedStripe(y + (rand() - 0.5) * 14, 1, reachR, width, bowR);
  }

  // Directional fur-grain strokes for realistic coat sheen & micro-bump
  for (let i = 0; i < 2400; i++) {
    const fx = rand() * W;
    const fy = rand() * H;
    const len = 5 + rand() * 9;
    const bright = rand() > 0.5;
    ctx.strokeStyle = bright ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(fx, fy);
    ctx.lineTo(fx + (rand() - 0.5) * 3, fy + len);
    ctx.stroke();

    bCtx.strokeStyle = bright ? 'rgba(215,215,215,0.22)' : 'rgba(60,60,60,0.22)';
    bCtx.lineWidth = 1;
    bCtx.beginPath();
    bCtx.moveTo(fx, fy);
    bCtx.lineTo(fx + (rand() - 0.5) * 3, fy + len);
    bCtx.stroke();

    rCtx.strokeStyle = bright ? 'rgba(240,240,240,0.16)' : 'rgba(185,185,185,0.16)';
    rCtx.lineWidth = 1;
    rCtx.beginPath();
    rCtx.moveTo(fx, fy);
    rCtx.lineTo(fx + (rand() - 0.5) * 3, fy + len);
    rCtx.stroke();
  }

  const map = new THREE.CanvasTexture(albedoCan);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.ClampToEdgeWrapping;

  const bumpMap = new THREE.CanvasTexture(bumpCan);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.ClampToEdgeWrapping;

  const roughnessMap = new THREE.CanvasTexture(roughCan);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.ClampToEdgeWrapping;

  return { map, bumpMap, roughnessMap };
}

function createTigerFaceTexture(kind) {
  const isWhite = kind === 'white-tiger';
  const W = 256;
  const H = 256;
  const { canvas, ctx } = createCanvasAndCtx(W, H);

  // Base face coat (u=0.5 -> x=128 is front of face when SphereGeometry rotated -PI/2 around Y)
  ctx.fillStyle = isWhite ? '#f1efe9' : '#df7c18';
  ctx.fillRect(0, 0, W, H);

  // Pale cheek ruffs & chin area
  const cheekGrad = ctx.createRadialGradient(128, 168, 12, 128, 168, 86);
  cheekGrad.addColorStop(0, isWhite ? '#ffffff' : '#fef3c7');
  cheekGrad.addColorStop(0.65, isWhite ? 'rgba(255,255,255,0.75)' : 'rgba(254,243,199,0.72)');
  cheekGrad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = cheekGrad;
  ctx.fillRect(32, 84, 192, 160);

  // Signature forehead "王" / brow stripes & temple cheek markings
  ctx.strokeStyle = isWhite ? '#2c3748' : '#181210';
  ctx.lineCap = 'round';
  ctx.lineWidth = 4.5;

  // Vertical forehead center line + 3 horizontal brow bars
  ctx.beginPath();
  ctx.moveTo(128, 46);
  ctx.lineTo(128, 86);
  ctx.stroke();

  for (const [y, halfW] of [[54, 24], [67, 30], [80, 20]]) {
    ctx.beginPath();
    ctx.moveTo(128 - halfW, y - 3);
    ctx.quadraticCurveTo(128, y + 3, 128 + halfW, y - 3);
    ctx.stroke();
  }

  // Sweeping cheek & temple stripes
  for (const dir of [-1, 1]) {
    for (const [y0, y1, r] of [[92, 108, 46], [114, 134, 52], [138, 158, 44]]) {
      ctx.beginPath();
      ctx.moveTo(128 + dir * 24, y0);
      ctx.quadraticCurveTo(128 + dir * (r * 0.72), (y0 + y1) * 0.5, 128 + dir * r, y1);
      ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createTigerLimbTexture(kind) {
  const isWhite = kind === 'white-tiger';
  const W = 256;
  const H = 256;
  const { canvas, ctx } = createCanvasAndCtx(W, H);

  ctx.fillStyle = isWhite ? '#efede8' : '#e07d19';
  ctx.fillRect(0, 0, W, H);

  const stripeColor = isWhite ? '#2c3748' : '#191310';
  let seed = isWhite ? 911 : 1777;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  for (let i = 0; i < 6; i++) {
    const y = 26 + (i / 5) * (H - 52);
    const w = 10 + rand() * 8;
    ctx.beginPath();
    ctx.moveTo(0, y - w * 0.45);
    ctx.quadraticCurveTo(W * 0.5, y + (rand() - 0.5) * 18, W, y - w * 0.25);
    ctx.lineTo(W, y + w * 0.25);
    ctx.quadraticCurveTo(W * 0.5, y + (rand() - 0.5) * 18 + w * 0.5, 0, y + w * 0.45);
    ctx.closePath();
    ctx.fillStyle = stripeColor;
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

function buildTigerSharedAssets(kind, trackGeo, trackMat, trackTex) {
  const isWhite = kind === 'white-tiger';
  const coatTex = createTigerCoatTextures(kind);
  const faceTex = createTigerFaceTexture(kind);
  const limbTex = createTigerLimbTexture(kind);
  trackTex(coatTex.map);
  trackTex(coatTex.bumpMap);
  trackTex(coatTex.roughnessMap);
  trackTex(faceTex);
  trackTex(limbTex);

  const matCoat = trackMat(new THREE.MeshStandardMaterial({
    map: coatTex.map,
    bumpMap: coatTex.bumpMap,
    bumpScale: 0.015,
    roughnessMap: coatTex.roughnessMap,
    roughness: 0.86,
    metalness: 0.02,
  }));

  const matLimbCoat = trackMat(new THREE.MeshStandardMaterial({
    map: limbTex,
    bumpMap: coatTex.bumpMap,
    bumpScale: 0.012,
    roughness: 0.86,
    metalness: 0.02,
  }));

  const matFace = trackMat(new THREE.MeshStandardMaterial({
    map: faceTex,
    bumpMap: coatTex.bumpMap,
    bumpScale: 0.01,
    roughness: 0.84,
    metalness: 0.02,
  }));

  const matBelly = trackMat(new THREE.MeshStandardMaterial({
    color: isWhite ? '#ffffff' : '#fef3c7',
    roughness: 0.88,
    metalness: 0.01,
  }));

  const matDark = trackMat(new THREE.MeshStandardMaterial({
    color: isWhite ? '#2c3748' : '#181210',
    roughness: 0.78,
    metalness: 0.02,
  }));

  const matNose = trackMat(new THREE.MeshStandardMaterial({
    color: isWhite ? '#9f5b64' : '#6b3339',
    roughness: 0.42,
    metalness: 0.04,
  }));

  const matEye = trackMat(new THREE.MeshStandardMaterial({
    color: isWhite ? '#38bdf8' : '#f59e0b',
    roughness: 0.18,
    metalness: 0.08,
  }));

  // Sculpted Lathe torso: rump (-0.30) -> haunches -> tucked waist -> deep chest -> shoulders (+0.29)
  const torsoPts = [
    new THREE.Vector2(0.001, -0.31),
    new THREE.Vector2(0.085, -0.28),
    new THREE.Vector2(0.132, -0.20),
    new THREE.Vector2(0.128, -0.11),
    new THREE.Vector2(0.108, -0.02),
    new THREE.Vector2(0.126, 0.08),
    new THREE.Vector2(0.148, 0.17),
    new THREE.Vector2(0.138, 0.25),
    new THREE.Vector2(0.095, 0.30),
    new THREE.Vector2(0.001, 0.32),
  ];
  const torsoGeo = trackGeo(new THREE.LatheGeometry(torsoPts, 18));
  torsoGeo.rotateX(Math.PI / 2);

  const shoulderGeo = trackGeo(new THREE.SphereGeometry(0.105, 12, 10));
  const neckGeo = trackGeo(new THREE.CylinderGeometry(0.072, 0.098, 0.17, 12));
  const headGeo = trackGeo(new THREE.SphereGeometry(0.114, 16, 12));
  headGeo.rotateY(-Math.PI / 2);

  const muzzleGeo = trackGeo(new THREE.CapsuleGeometry(0.042, 0.052, 6, 10));
  muzzleGeo.rotateX(Math.PI / 2);

  const whiskerPadGeo = trackGeo(new THREE.SphereGeometry(0.035, 10, 8));
  const chinGeo = trackGeo(new THREE.SphereGeometry(0.032, 8, 6));
  const cheekRuffGeo = trackGeo(new THREE.SphereGeometry(0.052, 10, 8));
  const noseGeo = trackGeo(new THREE.SphereGeometry(0.022, 8, 6));
  const eyeGeo = trackGeo(new THREE.SphereGeometry(0.015, 8, 6));
  const pupilGeo = trackGeo(new THREE.SphereGeometry(0.008, 6, 6));
  const earGeo = trackGeo(new THREE.SphereGeometry(0.036, 10, 8));
  const ocellusGeo = trackGeo(new THREE.SphereGeometry(0.016, 8, 6));

  const upperFrontGeo = trackGeo(new THREE.CylinderGeometry(0.046, 0.035, 0.145, 10));
  const lowerFrontGeo = trackGeo(new THREE.CylinderGeometry(0.034, 0.025, 0.135, 10));
  const thighGeo = trackGeo(new THREE.SphereGeometry(0.062, 10, 8));
  const upperHindGeo = trackGeo(new THREE.CylinderGeometry(0.048, 0.035, 0.145, 10));
  const lowerHindGeo = trackGeo(new THREE.CylinderGeometry(0.034, 0.025, 0.14, 10));
  const pawGeo = trackGeo(new THREE.SphereGeometry(0.034, 10, 8));

  const tailSeg1Geo = trackGeo(new THREE.CylinderGeometry(0.022, 0.028, 0.16, 8));
  tailSeg1Geo.rotateX(Math.PI / 2);
  const tailSeg2Geo = trackGeo(new THREE.CylinderGeometry(0.018, 0.022, 0.15, 8));
  tailSeg2Geo.rotateX(Math.PI / 2);
  const tailSeg3Geo = trackGeo(new THREE.CylinderGeometry(0.013, 0.018, 0.14, 8));
  tailSeg3Geo.rotateX(Math.PI / 2);
  const tailTipGeo = trackGeo(new THREE.SphereGeometry(0.016, 8, 6));

  return {
    matCoat, matLimbCoat, matFace, matBelly, matDark, matNose, matEye,
    torsoGeo, shoulderGeo, neckGeo, headGeo, muzzleGeo,
    whiskerPadGeo, chinGeo, cheekRuffGeo, noseGeo, eyeGeo, pupilGeo,
    earGeo, ocellusGeo,
    upperFrontGeo, lowerFrontGeo, thighGeo, upperHindGeo, lowerHindGeo, pawGeo,
    tailSeg1Geo, tailSeg2Geo, tailSeg3Geo, tailTipGeo,
  };
}

function createArticulatedTiger(assets) {
  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  const enableShadows = (m) => {
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  };

  // Torso (laterally compressed feline ribcage)
  const torso = enableShadows(new THREE.Mesh(assets.torsoGeo, assets.matCoat));
  torso.position.set(0, 0.275, 0);
  torso.scale.set(0.88, 1.04, 1.0);
  bodyGroup.add(torso);

  // Muscular shoulder scruff
  const shoulders = enableShadows(new THREE.Mesh(assets.shoulderGeo, assets.matLimbCoat));
  shoulders.position.set(0, 0.34, 0.16);
  shoulders.scale.set(1.05, 0.72, 0.95);
  bodyGroup.add(shoulders);

  // Neck -> Head pivot hierarchy
  const neckPivot = new THREE.Group();
  neckPivot.position.set(0, 0.31, 0.23);
  bodyGroup.add(neckPivot);

  const neck = enableShadows(new THREE.Mesh(assets.neckGeo, assets.matLimbCoat));
  neck.position.set(0, 0.04, 0.055);
  neck.rotation.x = 0.78;
  neckPivot.add(neck);

  const headPivot = new THREE.Group();
  headPivot.position.set(0, 0.085, 0.125);
  neckPivot.add(headPivot);

  const head = enableShadows(new THREE.Mesh(assets.headGeo, assets.matFace));
  head.scale.set(1.06, 0.90, 1.04);
  headPivot.add(head);

  // Rounded muzzle bridge + twin whisker pads + chin + nose
  const muzzle = enableShadows(new THREE.Mesh(assets.muzzleGeo, assets.matCoat));
  muzzle.position.set(0, -0.022, 0.092);
  muzzle.rotation.x = 0.18;
  headPivot.add(muzzle);

  for (const side of [-1, 1]) {
    const pad = new THREE.Mesh(assets.whiskerPadGeo, assets.matBelly);
    pad.position.set(side * 0.026, -0.036, 0.118);
    pad.scale.set(0.95, 0.85, 1.05);
    headPivot.add(pad);

    const ruff = new THREE.Mesh(assets.cheekRuffGeo, assets.matBelly);
    ruff.position.set(side * 0.088, -0.035, 0.015);
    ruff.scale.set(0.65, 0.82, 0.92);
    headPivot.add(ruff);

    const eye = new THREE.Mesh(assets.eyeGeo, assets.matEye);
    eye.position.set(side * 0.048, 0.025, 0.095);
    headPivot.add(eye);

    const pupil = new THREE.Mesh(assets.pupilGeo, assets.matDark);
    pupil.position.set(side * 0.050, 0.025, 0.108);
    headPivot.add(pupil);
  }

  const chin = new THREE.Mesh(assets.chinGeo, assets.matBelly);
  chin.position.set(0, -0.056, 0.102);
  chin.scale.set(1.05, 0.72, 1.05);
  headPivot.add(chin);

  const nose = new THREE.Mesh(assets.noseGeo, assets.matNose);
  nose.position.set(0, -0.015, 0.145);
  nose.scale.set(1.12, 0.72, 0.8);
  headPivot.add(nose);

  // Rounded feline ears with pale rear ocelli spots
  const earL = new THREE.Group();
  earL.position.set(-0.076, 0.088, -0.008);
  earL.rotation.set(-0.15, 0, 0.35);
  const earLMesh = new THREE.Mesh(assets.earGeo, assets.matDark);
  earLMesh.scale.set(0.85, 1.05, 0.44);
  const ocellusL = new THREE.Mesh(assets.ocellusGeo, assets.matBelly);
  ocellusL.position.set(0, 0.004, -0.014);
  ocellusL.scale.set(0.9, 0.9, 0.5);
  earL.add(earLMesh, ocellusL);
  headPivot.add(earL);

  const earR = new THREE.Group();
  earR.position.set(0.076, 0.088, -0.008);
  earR.rotation.set(-0.15, 0, -0.35);
  const earRMesh = new THREE.Mesh(assets.earGeo, assets.matDark);
  earRMesh.scale.set(0.85, 1.05, 0.44);
  const ocellusR = new THREE.Mesh(assets.ocellusGeo, assets.matBelly);
  ocellusR.position.set(0, 0.004, -0.014);
  ocellusR.scale.set(0.9, 0.9, 0.5);
  earR.add(earRMesh, ocellusR);
  headPivot.add(earR);

  // 4 Articulated Legs (upperPivot -> lowerPivot -> paw)
  const buildFrontLeg = (side) => {
    const upperPivot = new THREE.Group();
    upperPivot.position.set(side * 0.086, 0.275, 0.165);
    bodyGroup.add(upperPivot);

    const upper = enableShadows(new THREE.Mesh(assets.upperFrontGeo, assets.matLimbCoat));
    upper.position.set(0, -0.068, 0);
    upperPivot.add(upper);

    const lowerPivot = new THREE.Group();
    lowerPivot.position.set(0, -0.132, 0);
    upperPivot.add(lowerPivot);

    const lower = enableShadows(new THREE.Mesh(assets.lowerFrontGeo, assets.matLimbCoat));
    lower.position.set(0, -0.065, 0);
    lowerPivot.add(lower);

    const paw = enableShadows(new THREE.Mesh(assets.pawGeo, assets.matBelly));
    paw.position.set(0, -0.128, 0.015);
    paw.scale.set(0.95, 0.55, 1.25);
    lowerPivot.add(paw);

    return { upperPivot, lowerPivot };
  };

  const buildHindLeg = (side) => {
    const upperPivot = new THREE.Group();
    upperPivot.position.set(side * 0.084, 0.28, -0.185);
    bodyGroup.add(upperPivot);

    const thigh = enableShadows(new THREE.Mesh(assets.thighGeo, assets.matLimbCoat));
    thigh.position.set(0, -0.048, -0.008);
    thigh.scale.set(0.78, 1.22, 1.05);
    upperPivot.add(thigh);

    const upper = enableShadows(new THREE.Mesh(assets.upperHindGeo, assets.matLimbCoat));
    upper.position.set(0, -0.068, -0.005);
    upperPivot.add(upper);

    const lowerPivot = new THREE.Group();
    lowerPivot.position.set(0, -0.134, -0.012);
    upperPivot.add(lowerPivot);

    const lower = enableShadows(new THREE.Mesh(assets.lowerHindGeo, assets.matLimbCoat));
    lower.position.set(0, -0.068, 0.005);
    lowerPivot.add(lower);

    const paw = enableShadows(new THREE.Mesh(assets.pawGeo, assets.matBelly));
    paw.position.set(0, -0.132, 0.02);
    paw.scale.set(0.95, 0.55, 1.25);
    lowerPivot.add(paw);

    return { upperPivot, lowerPivot };
  };

  const legFL = buildFrontLeg(-1);
  const legFR = buildFrontLeg(1);
  const legHL = buildHindLeg(-1);
  const legHR = buildHindLeg(1);

  // Chained 3-Segment S-Tail
  const tail1 = new THREE.Group();
  tail1.position.set(0, 0.295, -0.28);
  bodyGroup.add(tail1);
  const tail1Mesh = enableShadows(new THREE.Mesh(assets.tailSeg1Geo, assets.matCoat));
  tail1Mesh.position.set(0, 0, -0.075);
  tail1.add(tail1Mesh);

  const tail2 = new THREE.Group();
  tail2.position.set(0, 0, -0.145);
  tail1.add(tail2);
  const tail2Mesh = enableShadows(new THREE.Mesh(assets.tailSeg2Geo, assets.matCoat));
  tail2Mesh.position.set(0, 0, -0.07);
  tail2.add(tail2Mesh);

  const tail3 = new THREE.Group();
  tail3.position.set(0, 0, -0.135);
  tail2.add(tail3);
  const tail3Mesh = enableShadows(new THREE.Mesh(assets.tailSeg3Geo, assets.matCoat));
  tail3Mesh.position.set(0, 0, -0.065);
  const tailTip = new THREE.Mesh(assets.tailTipGeo, assets.matDark);
  tailTip.position.set(0, 0, -0.135);
  tail3.add(tail3Mesh, tailTip);

  return {
    root,
    rig: {
      bodyGroup,
      neckPivot,
      headPivot,
      earL,
      earR,
      legFL,
      legFR,
      legHL,
      legHR,
      tail1,
      tail2,
      tail3,
    },
  };
}

// ---------------------------------------------------------------------------
// Sculpted Low-Poly Wildlife Miniatures (Vertex-Colored Single-Mesh Animals)
// ---------------------------------------------------------------------------

function createAnimalGeometry(kind) {
  const parts = [];
  const add = (geo, color, pos = [0, 0, 0], scale = [1, 1, 1], rot = [0, 0, 0]) => {
    parts.push({ geo, color, pos, scale, rx: rot[0], ry: rot[1], rz: rot[2] });
  };

  if (kind === 'lion' || kind === 'lioness') {
    const coat = '#cf9942';
    const mane = '#583016';
    add(new THREE.CapsuleGeometry(0.135, 0.40, 4, 8), coat, [0, 0.26, 0], [1, 1, 1], [Math.PI / 2, 0, 0]);
    for (const [lx, lz] of [[-0.08, 0.17], [0.08, 0.17], [-0.08, -0.17], [0.08, -0.17]]) {
      add(new THREE.CylinderGeometry(0.042, 0.034, 0.22, 6), coat, [lx, 0.11, lz]);
    }
    if (kind === 'lion') {
      add(new THREE.DodecahedronGeometry(0.185, 0), mane, [0, 0.36, 0.23], [0.95, 1.05, 0.9]);
    }
    add(new THREE.SphereGeometry(0.115, 8, 6), coat, [0, 0.36, 0.31]);
    add(new THREE.BoxGeometry(0.08, 0.065, 0.09), '#e7cba0', [0, 0.33, 0.41]);
    add(new THREE.CylinderGeometry(0.02, 0.018, 0.34, 5), coat, [0, 0.26, -0.37], [1, 1, 1], [1.2, 0, 0]);
    add(new THREE.SphereGeometry(0.04, 5, 5), mane, [0, 0.20, -0.52]);
  } else if (kind === 'elephant' || kind === 'elephant-calf') {
    const hide = kind === 'elephant-calf' ? '#6b7280' : '#57606b';
    add(new THREE.SphereGeometry(0.28, 10, 8), hide, [0, 0.42, 0], [0.92, 0.95, 1.32]);
    for (const [lx, lz] of [[-0.14, 0.18], [0.14, 0.18], [-0.14, -0.18], [0.14, -0.18]]) {
      add(new THREE.CylinderGeometry(0.072, 0.068, 0.34, 7), hide, [lx, 0.17, lz]);
    }
    add(new THREE.SphereGeometry(0.18, 9, 7), hide, [0, 0.52, 0.34]);
    // Broad Asian Elephant ears
    add(new THREE.BoxGeometry(0.04, 0.24, 0.20), hide, [-0.20, 0.52, 0.27], [1, 1, 1], [0, -0.3, 0.15]);
    add(new THREE.BoxGeometry(0.04, 0.24, 0.20), hide, [0.20, 0.52, 0.27], [1, 1, 1], [0, 0.3, -0.15]);
    // Articulated curved trunk
    add(new THREE.CylinderGeometry(0.052, 0.036, 0.24, 6), hide, [0, 0.38, 0.50], [1, 1, 1], [0.45, 0, 0]);
    add(new THREE.CylinderGeometry(0.035, 0.025, 0.22, 6), hide, [0, 0.21, 0.55], [1, 1, 1], [-0.25, 0, 0]);
    if (kind === 'elephant') {
      add(new THREE.ConeGeometry(0.024, 0.19, 5), '#fef9c3', [-0.075, 0.38, 0.48], [1, 1, 1], [1.1, 0, 0]);
      add(new THREE.ConeGeometry(0.024, 0.19, 5), '#fef9c3', [0.075, 0.38, 0.48], [1, 1, 1], [1.1, 0, 0]);
    }
  } else if (kind === 'deer-stag' || kind === 'deer-doe') {
    const coat = '#b96e35';
    add(new THREE.CapsuleGeometry(0.09, 0.28, 4, 8), coat, [0, 0.25, 0], [0.9, 1.0, 1], [Math.PI / 2, 0, 0]);
    for (const [lx, lz] of [[-0.055, 0.12], [0.055, 0.12], [-0.055, -0.12], [0.055, -0.12]]) {
      add(new THREE.CylinderGeometry(0.022, 0.016, 0.24, 5), coat, [lx, 0.12, lz]);
    }
    // White Chital spots
    for (const [sx, sy, sz] of [[-0.08, 0.28, 0.05], [-0.08, 0.27, -0.06], [0.08, 0.28, 0.04], [0.08, 0.27, -0.07]]) {
      add(new THREE.SphereGeometry(0.018, 4, 4), '#fefce8', [sx, sy, sz]);
    }
    add(new THREE.CylinderGeometry(0.042, 0.055, 0.20, 6), coat, [0, 0.36, 0.17], [1, 1, 1], [0.35, 0, 0]);
    add(new THREE.SphereGeometry(0.062, 6, 5), coat, [0, 0.45, 0.23], [0.85, 0.85, 1.3]);
    if (kind === 'deer-stag') {
      add(new THREE.CylinderGeometry(0.01, 0.012, 0.18, 4), '#e7d5b5', [-0.045, 0.56, 0.20], [1, 1, 1], [-0.25, 0, 0.35]);
      add(new THREE.CylinderGeometry(0.01, 0.012, 0.18, 4), '#e7d5b5', [0.045, 0.56, 0.20], [1, 1, 1], [-0.25, 0, -0.35]);
    }
  } else if (kind === 'bear') {
    const fur = '#1e293b';
    add(new THREE.SphereGeometry(0.18, 8, 7), fur, [0, 0.26, 0], [0.95, 0.92, 1.35]);
    for (const [lx, lz] of [[-0.10, 0.15], [0.10, 0.15], [-0.10, -0.15], [0.10, -0.15]]) {
      add(new THREE.CylinderGeometry(0.05, 0.045, 0.20, 6), fur, [lx, 0.10, lz]);
    }
    add(new THREE.SphereGeometry(0.125, 7, 6), fur, [0, 0.33, 0.25]);
    add(new THREE.CylinderGeometry(0.045, 0.065, 0.12, 6), '#d6d3d1', [0, 0.30, 0.36], [1, 1, 1], [Math.PI / 2, 0, 0]);
    add(new THREE.TorusGeometry(0.085, 0.022, 4, 8, Math.PI), '#f1f5f9', [0, 0.24, 0.18], [1, 1, 1], [0.3, 0, Math.PI]);
  } else if (kind === 'peacock') {
    add(new THREE.SphereGeometry(0.09, 7, 6), '#1d4ed8', [0, 0.20, 0], [0.85, 0.95, 1.25]);
    add(new THREE.CylinderGeometry(0.025, 0.036, 0.20, 6), '#1e40af', [0, 0.31, 0.08], [1, 1, 1], [0.22, 0, 0]);
    add(new THREE.SphereGeometry(0.04, 6, 5), '#1d4ed8', [0, 0.42, 0.11]);
    add(new THREE.ConeGeometry(0.015, 0.05, 4), '#fbbf24', [0, 0.42, 0.16], [1, 1, 1], [Math.PI / 2, 0, 0]);
    // Fanned iridescent emerald-gold tail train
    add(new THREE.CylinderGeometry(0.36, 0.06, 0.025, 10, 1, false, -Math.PI * 0.45, Math.PI * 0.9), '#059669', [0, 0.34, -0.12], [1, 1, 1], [Math.PI / 2 - 0.25, 0, 0]);
    for (const ang of [-0.7, -0.35, 0, 0.35, 0.7]) {
      add(new THREE.SphereGeometry(0.026, 5, 5), '#eab308', [Math.sin(ang) * 0.24, 0.34 + Math.cos(ang) * 0.24, -0.14]);
    }
  } else if (kind === 'pangolin') {
    add(new THREE.SphereGeometry(0.12, 8, 6, 0, Math.PI * 2, 0, Math.PI * 0.65), '#78533a', [0, 0.10, 0], [0.95, 0.85, 1.55]);
    add(new THREE.ConeGeometry(0.06, 0.16, 6), '#92684c', [0, 0.09, 0.21], [1, 1, 1], [Math.PI / 2 + 0.18, 0, 0]);
    add(new THREE.ConeGeometry(0.075, 0.24, 5), '#6b4730', [0, 0.07, -0.24], [1, 0.45, 1], [-Math.PI / 2, 0, 0]);
  } else if (kind === 'gharial') {
    const scaleCol = '#3f6212';
    add(new THREE.BoxGeometry(0.22, 0.11, 0.72), scaleCol, [0, 0.08, 0]);
    add(new THREE.ConeGeometry(0.09, 0.68, 5), '#365314', [0, 0.07, -0.68], [1, 0.55, 1], [-Math.PI / 2, 0, 0]);
    // Signature narrow elongated Gharial snout + bulbous Ghara tip
    add(new THREE.CylinderGeometry(0.025, 0.055, 0.42, 6), '#4d7c0f', [0, 0.09, 0.54], [1, 1, 1], [Math.PI / 2, 0, 0]);
    add(new THREE.SphereGeometry(0.042, 6, 5), '#65a30d', [0, 0.10, 0.75]);
    for (const [lx, lz] of [[-0.14, 0.20], [0.14, 0.20], [-0.14, -0.20], [0.14, -0.20]]) {
      add(new THREE.BoxGeometry(0.11, 0.05, 0.08), scaleCol, [lx, 0.03, lz]);
    }
  } else if (kind === 'cobra') {
    add(new THREE.TorusGeometry(0.24, 0.055, 6, 14), '#4d5d2b', [0, 0.06, 0], [1, 1, 1], [Math.PI / 2, 0, 0]);
    add(new THREE.TorusGeometry(0.14, 0.048, 6, 12), '#657537', [0, 0.13, 0], [1, 1, 1], [Math.PI / 2, 0, 0]);
    add(new THREE.CylinderGeometry(0.04, 0.048, 0.34, 6), '#5c6b32', [0, 0.28, 0.04], [1, 1, 1], [-0.15, 0, 0]);
    // Flared Cobra Hood + golden throat band
    add(new THREE.SphereGeometry(0.12, 8, 6), '#3f4d20', [0, 0.45, 0.04], [1.15, 1.35, 0.35]);
    add(new THREE.SphereGeometry(0.095, 6, 5), '#eab308', [0, 0.44, 0.06], [0.95, 1.15, 0.25]);
    add(new THREE.ConeGeometry(0.045, 0.12, 5), '#36451a', [0, 0.55, 0.11], [1, 1, 1], [Math.PI / 2, 0, 0]);
  } else if (kind === 'turtle') {
    add(new THREE.SphereGeometry(0.14, 8, 6, 0, Math.PI * 2, 0, Math.PI * 0.55), '#4d6636', [0, 0.04, 0], [1.0, 0.72, 1.25]);
    add(new THREE.TorusGeometry(0.13, 0.022, 5, 10), '#a16207', [0, 0.04, 0], [1.0, 1.25, 1], [Math.PI / 2, 0, 0]);
    add(new THREE.SphereGeometry(0.045, 5, 5), '#65a30d', [0, 0.07, 0.18]);
    for (const [fx, fz] of [[-0.12, 0.09], [0.12, 0.09], [-0.11, -0.09], [0.11, -0.09]]) {
      add(new THREE.BoxGeometry(0.07, 0.02, 0.05), '#4d7c0f', [fx, 0.03, fz]);
    }
  } else if (kind === 'openbill') {
    add(new THREE.SphereGeometry(0.10, 7, 6), '#f8fafc', [0, 0.28, 0], [0.85, 0.9, 1.35]);
    add(new THREE.BoxGeometry(0.19, 0.06, 0.16), '#1e293b', [0, 0.29, -0.04]); // Black wingtips
    add(new THREE.CylinderGeometry(0.015, 0.012, 0.24, 5), '#c28870', [-0.04, 0.12, 0]);
    add(new THREE.CylinderGeometry(0.015, 0.012, 0.24, 5), '#c28870', [0.04, 0.12, 0]);
    add(new THREE.CylinderGeometry(0.024, 0.034, 0.18, 5), '#f8fafc', [0, 0.40, 0.09], [1, 1, 1], [0.3, 0, 0]);
    add(new THREE.SphereGeometry(0.042, 6, 5), '#f8fafc', [0, 0.49, 0.13]);
    add(new THREE.ConeGeometry(0.02, 0.16, 4), '#78716c', [0, 0.48, 0.22], [1, 1, 1], [Math.PI / 2 + 0.12, 0, 0]);
  }

  return mergePartGeometries(parts, true);
}

// ---------------------------------------------------------------------------
// Authentic 3D Landmarks, Moving Vehicles & All 12 Wildlife Habitat Enclosures
// ---------------------------------------------------------------------------

function makeArchTexture(kind) {
  const { canvas, ctx } = createCanvasAndCtx(128, 128);
  if (kind === 'sandstone') {
    ctx.fillStyle = '#d4a373';
    ctx.fillRect(0, 0, 128, 128);
    ctx.strokeStyle = 'rgba(110, 68, 36, 0.25)';
    ctx.lineWidth = 2;
    for (let y = 0; y < 128; y += 24) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(128, y); ctx.stroke();
      const off = (y / 24) % 2 === 0 ? 0 : 24;
      for (let x = off; x < 128; x += 48) {
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y + 24); ctx.stroke();
      }
    }
  } else if (kind === 'terracotta') {
    ctx.fillStyle = '#b45309';
    ctx.fillRect(0, 0, 128, 128);
    for (let y = 0; y < 128; y += 16) {
      ctx.fillStyle = y % 32 === 0 ? 'rgba(69, 26, 3, 0.26)' : 'rgba(251, 191, 36, 0.10)';
      ctx.fillRect(0, y, 128, 4);
    }
  } else if (kind === 'timber') {
    ctx.fillStyle = '#7c4420';
    ctx.fillRect(0, 0, 128, 128);
    for (let x = 0; x < 128; x += 16) {
      ctx.fillStyle = 'rgba(42, 20, 8, 0.35)';
      ctx.fillRect(x, 0, 2, 128);
    }
  } else {
    ctx.fillStyle = '#1e3a4c';
    ctx.fillRect(0, 0, 128, 128);
    ctx.fillStyle = 'rgba(125, 211, 252, 0.35)';
    for (let y = 8; y < 128; y += 32) {
      for (let x = 8; x < 128; x += 32) ctx.fillRect(x, y, 20, 22);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function buildSanctuaryArchitecture(geoCtx) {
  const group = new THREE.Group();
  const geos = [];
  const mats = [];
  const texs = [];
  const wildlifeAnimations = [];
  const birds = [];

  const trackGeo = (g) => { geos.push(g); return g; };
  const trackMat = (m) => { mats.push(m); return m; };
  const trackTex = (t) => { texs.push(t); return t; };

  const texSandstone = trackTex(makeArchTexture('sandstone'));
  const texTerracotta = trackTex(makeArchTexture('terracotta'));
  const texTimber = trackTex(makeArchTexture('timber'));
  const texWindow = trackTex(makeArchTexture('window'));

  const matSandstone = trackMat(new THREE.MeshStandardMaterial({ map: texSandstone, roughness: 0.78 }));
  const matTerracotta = trackMat(new THREE.MeshStandardMaterial({ map: texTerracotta, roughness: 0.68 }));
  const matEmeraldRoof = trackMat(new THREE.MeshStandardMaterial({ color: '#065f46', roughness: 0.58 }));
  const matGoldTrim = trackMat(new THREE.MeshStandardMaterial({ color: '#d97706', roughness: 0.32, metalness: 0.62 }));
  const matSteel = trackMat(new THREE.MeshStandardMaterial({ color: '#334155', roughness: 0.38, metalness: 0.74 }));
  const matTimber = trackMat(new THREE.MeshStandardMaterial({ map: texTimber, roughness: 0.85 }));
  const matWindow = trackMat(new THREE.MeshStandardMaterial({ map: texWindow, roughness: 0.22, metalness: 0.35 }));
  const matGlass = trackMat(new THREE.MeshPhysicalMaterial({
    color: '#bbf7d0',
    roughness: 0.14,
    metalness: 0.08,
    transmission: 0.35,
    transparent: true,
    opacity: 0.62,
  }));
  const matAviaryNet = trackMat(new THREE.MeshStandardMaterial({
    color: '#e2e8f0',
    roughness: 0.45,
    metalness: 0.4,
    transparent: true,
    opacity: 0.20,
    side: THREE.DoubleSide,
  }));
  const matLaterite = trackMat(new THREE.MeshStandardMaterial({ color: '#8a5236', roughness: 0.92, flatShading: true }));
  const matBoulder = trackMat(new THREE.MeshStandardMaterial({ color: '#64748b', roughness: 0.90, flatShading: true }));
  const matWhiteStone = trackMat(new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.76 }));
  const matPoolWater = trackMat(new THREE.MeshPhysicalMaterial({
    color: '#0e7490',
    roughness: 0.14,
    metalness: 0.15,
    clearcoat: 0.8,
    transparent: true,
    opacity: 0.88,
  }));
  const matAnimal = trackMat(new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.72,
    metalness: 0.04,
  }));

  const posOnTerrain = (lon, lat, yOffset = 0) => {
    const p = lonLatToWorld(lon, lat);
    return new THREE.Vector3(p.x, geoCtx.getElevation(p.x, p.z) + yOffset, p.z);
  };

  // Shared helper for sculpted boulder clusters & natural rimmed water pools
  const rockUnitGeo = trackGeo(new THREE.DodecahedronGeometry(0.55, 0));
  const addRockCluster = (cx, cz, rocks, mat = matBoulder) => {
    const baseY = geoCtx.getElevation(cx, cz);
    rocks.forEach(([dx, dy, dz, sx, sy, sz, ry = 0]) => {
      const m = new THREE.Mesh(rockUnitGeo, mat);
      m.position.set(cx + dx, baseY + dy, cz + dz);
      m.scale.set(sx, sy, sz);
      m.rotation.set(ry * 0.3, ry, ry * 0.2);
      m.castShadow = true;
      m.receiveShadow = true;
      group.add(m);
    });
  };

  const addNaturalPool = (cx, cz, rx = 1.45, rz = 1.15) => {
    const py = geoCtx.getElevation(cx, cz);
    const rimGeo = trackGeo(new THREE.TorusGeometry(1.0, 0.16, 6, 16));
    rimGeo.rotateX(Math.PI / 2);
    const rim = new THREE.Mesh(rimGeo, matBoulder);
    rim.position.set(cx, py + 0.08, cz);
    rim.scale.set(rx, 0.65, rz);
    rim.receiveShadow = true;

    const discGeo = trackGeo(new THREE.CircleGeometry(0.96, 16));
    discGeo.rotateX(-Math.PI / 2);
    const disc = new THREE.Mesh(discGeo, matPoolWater);
    disc.position.set(cx, py + 0.12, cz);
    disc.scale.set(rx, 1, rz);
    disc.receiveShadow = true;
    group.add(rim, disc);
  };

  const fencePostGeo = trackGeo(new THREE.CylinderGeometry(0.045, 0.055, 0.55, 5));
  const fenceRailGeo = trackGeo(new THREE.BoxGeometry(0.04, 0.04, 1.0));
  const addTimberFenceArc = (cx, cz, radius, startAngle, endAngle, posts = 7) => {
    for (let i = 0; i < posts; i++) {
      const a = startAngle + (i / (posts - 1)) * (endAngle - startAngle);
      const px = cx + Math.cos(a) * radius;
      const pz = cz + Math.sin(a) * radius;
      const py = geoCtx.getElevation(px, pz);
      const post = new THREE.Mesh(fencePostGeo, matTimber);
      post.position.set(px, py + 0.24, pz);
      post.castShadow = true;
      group.add(post);
      if (i < posts - 1) {
        const na = startAngle + ((i + 1) / (posts - 1)) * (endAngle - startAngle);
        const nx = cx + Math.cos(na) * radius;
        const nz = cz + Math.sin(na) * radius;
        const ny = geoCtx.getElevation(nx, nz);
        const segLen = Math.hypot(nx - px, nz - pz);
        const rail = new THREE.Mesh(fenceRailGeo, matTimber);
        rail.scale.set(1, 1, segLen);
        rail.position.set((px + nx) * 0.5, (py + ny) * 0.5 + 0.38, (pz + nz) * 0.5);
        rail.lookAt(nx, ny + 0.38, nz);
        group.add(rail);
      }
    }
  };

  // 1. KALINGA-STYLE MAIN ENTRANCE GATE 2 & TICKET COLONNADE (East Entrance)
  {
    const gateGroup = new THREE.Group();
    const p = posOnTerrain(ARCHITECTURAL_SITES.mainGate.lon, ARCHITECTURAL_SITES.mainGate.lat, 0);
    gateGroup.position.copy(p);

    const pillarBaseGeo = trackGeo(new THREE.BoxGeometry(0.95, 0.45, 0.95));
    const pillarGeo = trackGeo(new THREE.BoxGeometry(0.68, 2.25, 0.68));
    const capGeo = trackGeo(new THREE.ConeGeometry(0.62, 0.55, 4));
    for (const pz of [-1.45, 1.45]) {
      const pb = new THREE.Mesh(pillarBaseGeo, matLaterite); pb.position.set(0, 0.22, pz); pb.castShadow = true;
      const pl = new THREE.Mesh(pillarGeo, matSandstone); pl.position.set(0, 1.35, pz); pl.castShadow = true;
      const pc = new THREE.Mesh(capGeo, matTerracotta); pc.position.set(0, 2.75, pz); pc.rotation.y = Math.PI / 4;
      gateGroup.add(pb, pl, pc);
    }

    // Stepped Kalinga Pidha Gate Archway & Kalash Finial
    const archBeamGeo = trackGeo(new THREE.BoxGeometry(0.95, 0.52, 3.8));
    const archBeam = new THREE.Mesh(archBeamGeo, matSandstone); archBeam.position.set(0, 2.48, 0); archBeam.castShadow = true;
    const pidha1Geo = trackGeo(new THREE.BoxGeometry(1.15, 0.28, 3.2));
    const pidha1 = new THREE.Mesh(pidha1Geo, matTerracotta); pidha1.position.set(0, 2.86, 0);
    const pidha2Geo = trackGeo(new THREE.BoxGeometry(0.82, 0.26, 2.2));
    const pidha2 = new THREE.Mesh(pidha2Geo, matTerracotta); pidha2.position.set(0, 3.12, 0);
    const kalashGeo = trackGeo(new THREE.ConeGeometry(0.28, 0.65, 8));
    const kalash = new THREE.Mesh(kalashGeo, matGoldTrim); kalash.position.set(0, 3.55, 0);
    gateGroup.add(archBeam, pidha1, pidha2, kalash);

    // Ticket Booking Counter Pavilion with Colonnade & Window Bays
    const tp = posOnTerrain(ARCHITECTURAL_SITES.ticketCounter.lon, ARCHITECTURAL_SITES.ticketCounter.lat, 0);
    const tx = tp.x - p.x;
    const tz = tp.z - p.z;
    const ty = tp.y - p.y;
    const plinthGeo = trackGeo(new THREE.BoxGeometry(2.8, 0.26, 1.9));
    const tPlinth = new THREE.Mesh(plinthGeo, matLaterite); tPlinth.position.set(tx, ty + 0.13, tz);
    const bodyGeo = trackGeo(new THREE.BoxGeometry(2.4, 1.05, 1.45));
    const tBody = new THREE.Mesh(bodyGeo, matSandstone); tBody.position.set(tx, ty + 0.78, tz); tBody.castShadow = true;
    const winGeo = trackGeo(new THREE.BoxGeometry(2.44, 0.48, 0.95));
    const tWin = new THREE.Mesh(winGeo, matWindow); tWin.position.set(tx, ty + 0.82, tz);
    const roofGeo = trackGeo(new THREE.ConeGeometry(2.05, 0.85, 4));
    const tRoof = new THREE.Mesh(roofGeo, matTerracotta); tRoof.position.set(tx, ty + 1.72, tz); tRoof.rotation.y = Math.PI / 4; tRoof.castShadow = true;
    gateGroup.add(tPlinth, tBody, tWin, tRoof);

    group.add(gateGroup);
  }

  // 2. NATURE INTERPRETATION CENTRE & RIBBED AQUARIUM ROTUNDA
  {
    const icPos = posOnTerrain(ARCHITECTURAL_SITES.interpretationCentre.lon, ARCHITECTURAL_SITES.interpretationCentre.lat, 0);
    const icBaseGeo = trackGeo(new THREE.BoxGeometry(3.1, 0.3, 2.2));
    const icBase = new THREE.Mesh(icBaseGeo, matLaterite); icBase.position.set(icPos.x, icPos.y + 0.15, icPos.z);
    const icBodyGeo = trackGeo(new THREE.BoxGeometry(2.7, 1.25, 1.8));
    const icBody = new THREE.Mesh(icBodyGeo, matSandstone); icBody.position.set(icPos.x, icPos.y + 0.92, icPos.z); icBody.castShadow = true;
    const icWinGeo = trackGeo(new THREE.BoxGeometry(2.74, 0.56, 1.45));
    const icWin = new THREE.Mesh(icWinGeo, matWindow); icWin.position.set(icPos.x, icPos.y + 0.98, icPos.z);
    const icEaveGeo = trackGeo(new THREE.BoxGeometry(3.25, 0.16, 2.3));
    const icEave = new THREE.Mesh(icEaveGeo, matTimber); icEave.position.set(icPos.x, icPos.y + 1.60, icPos.z);
    const icRoofGeo = trackGeo(new THREE.ConeGeometry(2.25, 0.95, 4));
    const icRoof = new THREE.Mesh(icRoofGeo, matEmeraldRoof); icRoof.position.set(icPos.x, icPos.y + 2.12, icPos.z); icRoof.rotation.y = Math.PI / 4; icRoof.castShadow = true;
    group.add(icBase, icBody, icWin, icEave, icRoof);

    const aqPos = posOnTerrain(ARCHITECTURAL_SITES.aquarium.lon, ARCHITECTURAL_SITES.aquarium.lat, 0);
    const aqBaseGeo = trackGeo(new THREE.CylinderGeometry(1.38, 1.48, 0.32, 16));
    const aqBase = new THREE.Mesh(aqBaseGeo, matLaterite); aqBase.position.set(aqPos.x, aqPos.y + 0.16, aqPos.z);
    const aqWallGeo = trackGeo(new THREE.CylinderGeometry(1.18, 1.24, 0.85, 16));
    const aqWall = new THREE.Mesh(aqWallGeo, matWhiteStone); aqWall.position.set(aqPos.x, aqPos.y + 0.72, aqPos.z); aqWall.castShadow = true;
    const aqGlassBandGeo = trackGeo(new THREE.CylinderGeometry(1.20, 1.20, 0.38, 16));
    const aqGlassBand = new THREE.Mesh(aqGlassBandGeo, matWindow); aqGlassBand.position.set(aqPos.x, aqPos.y + 0.74, aqPos.z);
    const aqDomeGeo = trackGeo(new THREE.SphereGeometry(1.16, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.5));
    const aqDomeMat = trackMat(new THREE.MeshPhysicalMaterial({ color: '#0284c7', roughness: 0.18, metalness: 0.25, clearcoat: 0.8 }));
    const aqDome = new THREE.Mesh(aqDomeGeo, aqDomeMat); aqDome.position.set(aqPos.x, aqPos.y + 1.14, aqPos.z);
    const aqRibGeo = trackGeo(new THREE.TorusGeometry(1.17, 0.04, 5, 18, Math.PI));
    for (let r = 0; r < 3; r++) {
      const rib = new THREE.Mesh(aqRibGeo, matWhiteStone);
      rib.position.set(aqPos.x, aqPos.y + 1.14, aqPos.z);
      rib.rotation.y = (r * Math.PI) / 3;
      group.add(rib);
    }
    group.add(aqBase, aqWall, aqGlassBand, aqDome);
  }

  // 3. WALK-THROUGH GEODESIC WATER BIRD AVIARY + PERCHED BIRDS
  {
    const avPos = posOnTerrain(ARCHITECTURAL_SITES.aviary.lon, ARCHITECTURAL_SITES.aviary.lat, 0);
    const ringGeo = trackGeo(new THREE.CylinderGeometry(2.18, 2.32, 0.36, 20));
    const ring = new THREE.Mesh(ringGeo, matSandstone); ring.position.set(avPos.x, avPos.y + 0.18, avPos.z); ring.receiveShadow = true;

    const domeMeshGeo = trackGeo(new THREE.SphereGeometry(2.12, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.52));
    const domeMesh = new THREE.Mesh(domeMeshGeo, matAviaryNet); domeMesh.position.set(avPos.x, avPos.y + 0.34, avPos.z);

    // Structural arched steel ribs + horizontal tension rings
    const ribArchGeo = trackGeo(new THREE.TorusGeometry(2.14, 0.045, 5, 22, Math.PI));
    for (let r = 0; r < 4; r++) {
      const rib = new THREE.Mesh(ribArchGeo, matSteel);
      rib.position.set(avPos.x, avPos.y + 0.34, avPos.z);
      rib.rotation.y = (r * Math.PI) / 4;
      rib.castShadow = true;
      group.add(rib);
    }
    const tensionRingGeo = trackGeo(new THREE.TorusGeometry(1.52, 0.035, 5, 24));
    tensionRingGeo.rotateX(Math.PI / 2);
    const tensionRing = new THREE.Mesh(tensionRingGeo, matGoldTrim);
    tensionRing.position.set(avPos.x, avPos.y + 1.82, avPos.z);

    const mastGeo = trackGeo(new THREE.CylinderGeometry(0.06, 0.09, 2.55, 8));
    const mast = new THREE.Mesh(mastGeo, matTimber); mast.position.set(avPos.x, avPos.y + 1.35, avPos.z);

    // Interior bird wading pool
    const avPoolGeo = trackGeo(new THREE.CircleGeometry(1.15, 14));
    avPoolGeo.rotateX(-Math.PI / 2);
    const avPool = new THREE.Mesh(avPoolGeo, matPoolWater);
    avPool.position.set(avPos.x, avPos.y + 0.37, avPos.z);

    group.add(ring, domeMesh, tensionRing, mast, avPool);
  }

  // 4. KANJIA LAKE BOATING GHAT PIER, GAZEBO & COVERED TOURIST BOATS
  const boats = [];
  {
    const ghatPos = lonLatToWorld(ARCHITECTURAL_SITES.boatGhat.lon, ARCHITECTURAL_SITES.boatGhat.lat);
    const shoreY = -0.14;

    // Stepped stone landing + planked timber main deck + pilings
    const stoneStepGeo = trackGeo(new THREE.BoxGeometry(3.8, 0.36, 1.4));
    const stoneStep = new THREE.Mesh(stoneStepGeo, matSandstone);
    stoneStep.position.set(ghatPos.x, shoreY + 0.05, ghatPos.z + 0.9);
    stoneStep.receiveShadow = true;

    const deckGeo = trackGeo(new THREE.BoxGeometry(3.6, 0.18, 2.1));
    const deck = new THREE.Mesh(deckGeo, matTimber);
    deck.position.set(ghatPos.x, shoreY + 0.24, ghatPos.z - 0.15);
    deck.castShadow = true;

    // Octagonal shaded Boat Ticket Gazebo on pier bank
    const gazBaseGeo = trackGeo(new THREE.CylinderGeometry(0.95, 1.05, 0.2, 8));
    const gazBase = new THREE.Mesh(gazBaseGeo, matSandstone);
    gazBase.position.set(ghatPos.x - 1.15, shoreY + 0.35, ghatPos.z + 0.7);
    const gazPostGeo = trackGeo(new THREE.CylinderGeometry(0.05, 0.05, 1.0, 6));
    for (let a = 0; a < 4; a++) {
      const ang = (a * Math.PI) / 2 + Math.PI / 4;
      const gp = new THREE.Mesh(gazPostGeo, matTimber);
      gp.position.set(ghatPos.x - 1.15 + Math.cos(ang) * 0.72, shoreY + 0.85, ghatPos.z + 0.7 + Math.sin(ang) * 0.72);
      group.add(gp);
    }
    const gazRoofGeo = trackGeo(new THREE.ConeGeometry(1.18, 0.68, 8));
    const gazRoof = new THREE.Mesh(gazRoofGeo, matTerracotta);
    gazRoof.position.set(ghatPos.x - 1.15, shoreY + 1.65, ghatPos.z + 0.7);
    gazRoof.castShadow = true;

    // Twin Timber Finger Jetties + Pilings extending into Kanjia Lake
    const fingerGeo = trackGeo(new THREE.BoxGeometry(0.68, 0.14, 2.7));
    const pilingGeo = trackGeo(new THREE.CylinderGeometry(0.06, 0.06, 0.75, 6));
    [-0.95, 0.95].forEach((ox) => {
      const j = new THREE.Mesh(fingerGeo, matTimber);
      j.position.set(ghatPos.x + ox, shoreY + 0.14, ghatPos.z - 1.9);
      j.castShadow = true;
      group.add(j);
      for (const pz of [-1.2, -2.9]) {
        const pil = new THREE.Mesh(pilingGeo, matTimber);
        pil.position.set(ghatPos.x + ox, shoreY - 0.12, ghatPos.z + pz);
        group.add(pil);
      }
    });
    group.add(stoneStep, deck, gazBase, gazRoof);

    // 4 Realistic Covered Tourist / Pedal Boats strictly inside Kanjia Lake
    const hullGeo = trackGeo(new THREE.BoxGeometry(0.56, 0.24, 1.35));
    const bowGeo = trackGeo(new THREE.ConeGeometry(0.28, 0.45, 4));
    bowGeo.rotateX(Math.PI / 2);
    bowGeo.rotateZ(Math.PI / 4);
    const canopyPostGeo = trackGeo(new THREE.CylinderGeometry(0.02, 0.02, 0.34, 4));
    const canopyTopGeo = trackGeo(new THREE.BoxGeometry(0.60, 0.06, 0.92));
    const canopyColors = ['#f59e0b', '#10b981', '#ef4444', '#0ea5e9'];
    const boatCandidates = [
      { dx: 3.4, dz: -4.1, rot: 0.45 },
      { dx: 8.8, dz: -3.2, rot: -0.65 },
      { dx: -4.6, dz: -5.2, rot: 1.05 },
      { dx: 12.6, dz: -5.5, rot: -0.25 },
    ];
    boatCandidates.forEach((b, idx) => {
      const bx = ghatPos.x + b.dx;
      const bz = ghatPos.z + b.dz;
      if (!isPointInPolygon(bx, bz, geoCtx.lakePoly)) return;
      const boat = new THREE.Group();
      const boatMat = trackMat(new THREE.MeshStandardMaterial({ color: canopyColors[idx % canopyColors.length], roughness: 0.42 }));
      const hull = new THREE.Mesh(hullGeo, matWhiteStone);
      hull.position.y = -0.08;
      hull.castShadow = true;
      const bow = new THREE.Mesh(bowGeo, matTimber);
      bow.position.set(0, -0.07, 0.86);
      const canopy = new THREE.Mesh(canopyTopGeo, boatMat);
      canopy.position.set(0, 0.32, -0.05);
      canopy.castShadow = true;
      for (const [px, pz] of [[-0.24, -0.42], [0.24, -0.42], [-0.24, 0.32], [0.24, 0.32]]) {
        const cp = new THREE.Mesh(canopyPostGeo, matSteel);
        cp.position.set(px, 0.14, pz);
        boat.add(cp);
      }
      boat.add(hull, bow, canopy);
      boat.position.set(bx, -0.24, bz);
      boat.rotation.y = b.rot;
      boats.push({ mesh: boat, baseX: bx, baseZ: bz, phase: idx * 1.9 });
      group.add(boat);
    });
  }

  // 5. 600M AERIAL MONOCABLE ROPEWAY (Open Steel Lattice Pylons, Sheave Wheels, Catenary Sag & Panoramic Gondolas)
  const gondolas = [];
  let ropewayCurve = null;
  {
    const startP = geoCtx.ropewayPts[0];
    const midP = geoCtx.ropewayPts[1];
    const endP = geoCtx.ropewayPts[2];
    const sy = geoCtx.getElevation(startP.x, startP.z);
    const midGroundY = geoCtx.getElevation(midP.x, midP.z);
    const ey = geoCtx.getElevation(endP.x, endP.z);
    const towerH = 6.2;

    // Build open 4-leg lattice steel truss tower geometry (centered at bottom Y = 0)
    const legGeo = new THREE.CylinderGeometry(0.05, 0.08, towerH, 5);
    const braceGeo = new THREE.BoxGeometry(0.04, 0.04, 1.0);
    const latticeParts = [];
    const baseHalf = 0.48;
    const topHalf = 0.18;
    const legTilt = Math.atan2(baseHalf - topHalf, towerH);
    const cornerOffsets = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ];
    cornerOffsets.forEach(([sx, sz]) => {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(sx * (baseHalf + topHalf) * 0.5, towerH * 0.5, sz * (baseHalf + topHalf) * 0.5),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(sz * legTilt, 0, -sx * legTilt)),
        new THREE.Vector3(1, 1, 1)
      );
      latticeParts.push({ geo: legGeo, matrix: m });
    });
    // Horizontal cross-ties & X-diagonal lattice bracing on 4 tiers
    for (let tier = 1; tier <= 4; tier++) {
      const ty = (tier / 4.3) * towerH;
      const w = THREE.MathUtils.lerp(baseHalf, topHalf, tier / 4.3) * 2;
      const diagLen = Math.hypot(w, towerH / 4.3);
      const diagTilt = Math.atan2(towerH / 4.3, w);
      for (let side = 0; side < 4; side++) {
        const ang = (side * Math.PI) / 2;
        const pos = new THREE.Vector3(Math.sin(ang) * w * 0.5, ty, Math.cos(ang) * w * 0.5);
        const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, ang + Math.PI / 2, 0));
        latticeParts.push({
          geo: braceGeo,
          matrix: new THREE.Matrix4().compose(pos, q, new THREE.Vector3(1, 1, w)),
        });
        const diagPos = new THREE.Vector3(Math.sin(ang) * w * 0.5, ty - (towerH / 8.6), Math.cos(ang) * w * 0.5);
        const qDiag = new THREE.Quaternion().setFromEuler(new THREE.Euler(diagTilt * (tier % 2 === 0 ? 1 : -1), ang + Math.PI / 2, 0, 'YXZ'));
        latticeParts.push({
          geo: braceGeo,
          matrix: new THREE.Matrix4().compose(diagPos, qDiag, new THREE.Vector3(0.7, 0.7, diagLen)),
        });
      }
    }
    const latticeGeo = trackGeo(mergePartGeometries(latticeParts, false));
    legGeo.dispose();
    braceGeo.dispose();

    const crossArmGeo = trackGeo(new THREE.BoxGeometry(1.75, 0.16, 0.24));
    const sheaveWheelGeo = trackGeo(new THREE.CylinderGeometry(0.32, 0.32, 0.08, 14));
    sheaveWheelGeo.rotateZ(Math.PI / 2);

    const addLatticeTower = (px, py, pz, withStation = false) => {
      const tMesh = new THREE.Mesh(latticeGeo, matSteel);
      tMesh.position.set(px, py, pz);
      tMesh.castShadow = true;
      const arm = new THREE.Mesh(crossArmGeo, matGoldTrim);
      arm.position.set(px, py + towerH - 0.05, pz);
      group.add(tMesh, arm);

      [-0.65, 0.65].forEach((ox) => {
        const wheel = new THREE.Mesh(sheaveWheelGeo, matGoldTrim);
        wheel.position.set(px + ox, py + towerH + 0.04, pz);
        group.add(wheel);
        wildlifeAnimations.push({
          update: (t) => { wheel.rotation.x = t * 1.1; },
        });
      });

      if (withStation) {
        const platGeo = trackGeo(new THREE.BoxGeometry(2.9, 0.26, 2.2));
        const plat = new THREE.Mesh(platGeo, matSandstone);
        plat.position.set(px, py + 0.13, pz);
        const shedGeo = trackGeo(new THREE.BoxGeometry(2.7, 0.14, 1.9));
        const shed = new THREE.Mesh(shedGeo, matTerracotta);
        shed.position.set(px, py + 1.45, pz);
        shed.castShadow = true;
        const postG = trackGeo(new THREE.CylinderGeometry(0.04, 0.04, 1.25, 5));
        for (const [cx, cz] of [[-1.1, -0.8], [1.1, -0.8], [-1.1, 0.8], [1.1, 0.8]]) {
          const post = new THREE.Mesh(postG, matSteel);
          post.position.set(px + cx, py + 0.82, pz + cz);
          group.add(post);
        }
        group.add(plat, shed);
      }
    };

    // South Terminal, Mid-Lake Caisson Island Footing & North Terminal
    addLatticeTower(startP.x, sy, startP.z, true);
    const caissonGeo = trackGeo(new THREE.CylinderGeometry(0.85, 1.12, 1.15, 10));
    const caisson = new THREE.Mesh(caissonGeo, matSandstone);
    caisson.position.set(midP.x, midGroundY + 0.35, midP.z);
    group.add(caisson);
    addLatticeTower(midP.x, midGroundY + 0.65, midP.z, false);
    addLatticeTower(endP.x, ey, endP.z, true);

    // Catenary sagged curve across South -> Mid -> North spans
    const pStartTop = new THREE.Vector3(startP.x, sy + towerH + 0.15, startP.z);
    const pMidTop = new THREE.Vector3(midP.x, midGroundY + 0.65 + towerH + 0.15, midP.z);
    const pEndTop = new THREE.Vector3(endP.x, ey + towerH + 0.15, endP.z);
    const sag1 = new THREE.Vector3().lerpVectors(pStartTop, pMidTop, 0.5); sag1.y -= 0.42;
    const sag2 = new THREE.Vector3().lerpVectors(pMidTop, pEndTop, 0.5); sag2.y -= 0.42;

    ropewayCurve = new THREE.CatmullRomCurve3([pStartTop, sag1, pMidTop, sag2, pEndTop]);

    const cableMat = trackMat(new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.45, metalness: 0.8 }));
    [-0.65, 0.65].forEach((offsetX) => {
      const shiftedCurve = new THREE.CatmullRomCurve3(
        ropewayCurve.getPoints(32).map((pt) => new THREE.Vector3(pt.x + offsetX, pt.y, pt.z))
      );
      const cableGeo = trackGeo(new THREE.TubeGeometry(shiftedCurve, 48, 0.042, 6, false));
      group.add(new THREE.Mesh(cableGeo, cableMat));
    });

    // 4 Rounded Panoramic Gondolas (cable clamp at local origin y = 0)
    const clampGeo = trackGeo(new THREE.BoxGeometry(0.14, 0.12, 0.18));
    const armVertGeo = trackGeo(new THREE.CylinderGeometry(0.025, 0.025, 0.55, 5));
    const cabinRoofGeo = trackGeo(new THREE.SphereGeometry(0.38, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.5));
    const cabinGlassGeo = trackGeo(new THREE.CylinderGeometry(0.34, 0.36, 0.34, 10));
    const cabinBodyGeo = trackGeo(new THREE.CylinderGeometry(0.36, 0.28, 0.32, 10));
    const cabinColors = ['#f59e0b', '#10b981', '#ef4444', '#0ea5e9'];
    const ropeYaw = Math.atan2(endP.x - startP.x, endP.z - startP.z);

    cabinColors.forEach((col, i) => {
      const gondola = new THREE.Group();
      const clamp = new THREE.Mesh(clampGeo, matSteel);
      const hanger = new THREE.Mesh(armVertGeo, matSteel); hanger.position.y = -0.28;
      const cMat = trackMat(new THREE.MeshStandardMaterial({ color: col, roughness: 0.32, metalness: 0.15 }));
      const roof = new THREE.Mesh(cabinRoofGeo, cMat); roof.position.y = -0.58;
      const glass = new THREE.Mesh(cabinGlassGeo, matWindow); glass.position.y = -0.74;
      const body = new THREE.Mesh(cabinBodyGeo, cMat); body.position.y = -1.04; body.castShadow = true;
      gondola.add(clamp, hanger, roof, glass, body);
      gondola.rotation.y = ropeYaw;
      group.add(gondola);
      gondolas.push({
        mesh: gondola,
        tOffset: (i % 2) * 0.48 + 0.08,
        laneX: i < 2 ? -0.65 : 0.65,
        dir: i < 2 ? 1 : -1,
      });
    });
  }

  // 6. ECO TOY TRAIN STATION + SCULPTED MINIATURE LOCOMOTIVE & CANOPY PASSENGER COACHES
  let trainCurve = null;
  const trainCoaches = [];
  {
    const stPos = posOnTerrain(ARCHITECTURAL_SITES.toyTrainStation.lon, ARCHITECTURAL_SITES.toyTrainStation.lat, 0);
    const stationGroup = new THREE.Group();
    stationGroup.position.copy(stPos);
    stationGroup.rotation.y = -0.118;

    const stPlatGeo = trackGeo(new THREE.BoxGeometry(3.2, 0.24, 1.45));
    const stPlat = new THREE.Mesh(stPlatGeo, matSandstone);
    stPlat.position.set(0, 0.12, 0);
    stPlat.receiveShadow = true;

    const stColGeo = trackGeo(new THREE.CylinderGeometry(0.05, 0.05, 1.05, 6));
    for (const [cx, cz] of [[-1.3, -0.5], [0, -0.5], [1.3, -0.5], [-1.3, 0.5], [0, 0.5], [1.3, 0.5]]) {
      const col = new THREE.Mesh(stColGeo, matTimber);
      col.position.set(cx, 0.72, cz);
      col.castShadow = true;
      stationGroup.add(col);
    }
    const stRoofGeo = trackGeo(new THREE.ConeGeometry(2.2, 0.68, 4));
    const stRoof = new THREE.Mesh(stRoofGeo, matTerracotta);
    stRoof.position.set(0, 1.54, 0);
    stRoof.scale.set(1.25, 1, 0.68);
    stRoof.rotation.y = Math.PI / 4;
    stRoof.castShadow = true;
    stationGroup.add(stPlat, stRoof);
    group.add(stationGroup);

    // Closed rail curve aligned with steel rails
    trainCurve = getCleanClosedTrainLoop(geoCtx.trainLoop, geoCtx.getElevation, 0.185);
    const locoRedMat = trackMat(new THREE.MeshStandardMaterial({ color: '#b91c1c', roughness: 0.36, metalness: 0.2 }));
    const coachYellowMat = trackMat(new THREE.MeshStandardMaterial({ color: '#eab308', roughness: 0.4 }));
    const coachGreenMat = trackMat(new THREE.MeshStandardMaterial({ color: '#15803d', roughness: 0.42 }));
    const wheelGeo = trackGeo(new THREE.CylinderGeometry(0.09, 0.09, 0.38, 10));
    wheelGeo.rotateZ(Math.PI / 2);

    // Coach 0: Heritage Steam/Eco Locomotive (oriented along +Z for Object3D.lookAt)
    const locoGroup = new THREE.Group();
    const chassisGeo = trackGeo(new THREE.BoxGeometry(0.42, 0.12, 1.18));
    const chassis = new THREE.Mesh(chassisGeo, matSteel); chassis.position.set(0, 0.12, 0);
    const boilerGeo = trackGeo(new THREE.CylinderGeometry(0.17, 0.17, 0.58, 12));
    boilerGeo.rotateX(Math.PI / 2);
    const boiler = new THREE.Mesh(boilerGeo, locoRedMat); boiler.position.set(0, 0.33, 0.18); boiler.castShadow = true;
    const stackGeo = trackGeo(new THREE.CylinderGeometry(0.055, 0.038, 0.24, 8));
    const stack = new THREE.Mesh(stackGeo, matGoldTrim); stack.position.set(0, 0.54, 0.36);
    const domeGeo = trackGeo(new THREE.SphereGeometry(0.08, 8, 6));
    const steamDome = new THREE.Mesh(domeGeo, matGoldTrim); steamDome.position.set(0, 0.48, 0.14);
    const cabGeo = trackGeo(new THREE.BoxGeometry(0.42, 0.38, 0.42));
    const cab = new THREE.Mesh(cabGeo, locoRedMat); cab.position.set(0, 0.36, -0.30); cab.castShadow = true;
    const cabRoofGeo = trackGeo(new THREE.BoxGeometry(0.48, 0.06, 0.48));
    const cabRoof = new THREE.Mesh(cabRoofGeo, matGoldTrim); cabRoof.position.set(0, 0.58, -0.30);
    const headLightGeo = trackGeo(new THREE.SphereGeometry(0.05, 6, 6));
    const headLightMat = trackMat(new THREE.MeshBasicMaterial({ color: '#fef08a' }));
    const headLight = new THREE.Mesh(headLightGeo, headLightMat); headLight.position.set(0, 0.34, 0.50);
    locoGroup.add(chassis, boiler, stack, steamDome, cab, cabRoof, headLight);
    for (const wz of [-0.36, 0, 0.36]) {
      const w = new THREE.Mesh(wheelGeo, matSteel); w.position.set(0, 0.09, wz); locoGroup.add(w);
    }
    group.add(locoGroup);
    trainCoaches.push({ mesh: locoGroup, lag: 0 });

    // Coaches 1 & 2: Open-Air Safari Passenger Carriages
    const cBodyGeo = trackGeo(new THREE.BoxGeometry(0.40, 0.18, 0.96));
    const cCanopyGeo = trackGeo(new THREE.BoxGeometry(0.44, 0.055, 0.98));
    const cPostGeo = trackGeo(new THREE.CylinderGeometry(0.018, 0.018, 0.26, 4));
    [coachYellowMat, coachGreenMat].forEach((cMat, idx) => {
      const cGroup = new THREE.Group();
      const body = new THREE.Mesh(cBodyGeo, cMat); body.position.set(0, 0.18, 0); body.castShadow = true;
      const canopy = new THREE.Mesh(cCanopyGeo, idx === 0 ? matTerracotta : matGoldTrim); canopy.position.set(0, 0.50, 0);
      cGroup.add(body, canopy);
      for (const [px, pz] of [[-0.17, -0.40], [0.17, -0.40], [-0.17, 0.40], [0.17, 0.40]]) {
        const post = new THREE.Mesh(cPostGeo, matWhiteStone); post.position.set(px, 0.36, pz); cGroup.add(post);
      }
      for (const wz of [-0.30, 0.30]) {
        const w = new THREE.Mesh(wheelGeo, matSteel); w.position.set(0, 0.08, wz); cGroup.add(w);
      }
      group.add(cGroup);
      trainCoaches.push({ mesh: cGroup, lag: (idx + 1) * 0.032 });
    });
  }

  // 7. BOTANICAL GARDEN RIBBED ORCHID GLASSHOUSE CONSERVATORY & FLORAL PARTERRES
  {
    const botPos = posOnTerrain(ARCHITECTURAL_SITES.botanicalGlasshouse.lon, ARCHITECTURAL_SITES.botanicalGlasshouse.lat, 0);
    const domeBaseGeo = trackGeo(new THREE.CylinderGeometry(2.15, 2.35, 0.48, 16));
    const domeBase = new THREE.Mesh(domeBaseGeo, matWhiteStone);
    domeBase.position.set(botPos.x, botPos.y + 0.24, botPos.z);
    domeBase.receiveShadow = true;

    const glassGeo = trackGeo(new THREE.SphereGeometry(2.05, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.5));
    const glassDome = new THREE.Mesh(glassGeo, matGlass);
    glassDome.position.set(botPos.x, botPos.y + 0.46, botPos.z);

    // Crisp white steel geodesic ribs + crown lantern cupola
    const meridianGeo = trackGeo(new THREE.TorusGeometry(2.07, 0.04, 5, 24, Math.PI));
    for (let r = 0; r < 6; r++) {
      const m = new THREE.Mesh(meridianGeo, matWhiteStone);
      m.position.set(botPos.x, botPos.y + 0.46, botPos.z);
      m.rotation.y = (r * Math.PI) / 6;
      group.add(m);
    }
    const latRingGeo = trackGeo(new THREE.TorusGeometry(1.48, 0.035, 5, 24));
    latRingGeo.rotateX(Math.PI / 2);
    const latRing = new THREE.Mesh(latRingGeo, matWhiteStone);
    latRing.position.set(botPos.x, botPos.y + 1.88, botPos.z);
    const cupolaGeo = trackGeo(new THREE.CylinderGeometry(0.42, 0.52, 0.45, 10));
    const cupola = new THREE.Mesh(cupolaGeo, matEmeraldRoof);
    cupola.position.set(botPos.x, botPos.y + 2.58, botPos.z);

    // Entrance glazed portico facing South toward Kanjia Lake
    const portGeo = trackGeo(new THREE.BoxGeometry(1.15, 0.85, 1.05));
    const portico = new THREE.Mesh(portGeo, matWhiteStone);
    portico.position.set(botPos.x, botPos.y + 0.42, botPos.z + 2.15);

    group.add(domeBase, glassDome, latRing, cupola, portico);

    // Colorful Botanical Flowerbed Patches around the conservatory
    const flowerGeo = trackGeo(new THREE.DodecahedronGeometry(0.24, 0));
    const flowerCols = ['#ec4899', '#f59e0b', '#e11d48', '#a855f7'];
    const flowerMats = flowerCols.map((c) => trackMat(new THREE.MeshStandardMaterial({ color: c, roughness: 0.7 })));
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      const dist = 3.05 + (i % 2) * 0.45;
      const fx = botPos.x + Math.cos(a) * dist;
      const fz = botPos.z + Math.sin(a) * dist;
      const fy = geoCtx.getElevation(fx, fz);
      const fl = new THREE.Mesh(flowerGeo, flowerMats[i % flowerMats.length]);
      fl.position.set(fx, fy + 0.12, fz);
      fl.scale.set(1.25, 0.65, 1.25);
      group.add(fl);
    }
  }

  // 8. SAFARI GATE 1 & PERIMETER WOODEN MACHAN WATCHTOWERS
  {
    const g1 = posOnTerrain(ARCHITECTURAL_SITES.safariGate1.lon, ARCHITECTURAL_SITES.safariGate1.lat, 0);
    const g1Col = trackGeo(new THREE.BoxGeometry(0.52, 1.85, 0.52));
    const g1Top = trackGeo(new THREE.BoxGeometry(0.75, 0.34, 2.7));
    const g1Roof = trackGeo(new THREE.ConeGeometry(1.65, 0.55, 4));
    const cL = new THREE.Mesh(g1Col, matSandstone); cL.position.set(g1.x, g1.y + 0.92, g1.z - 0.98); cL.castShadow = true;
    const cR = new THREE.Mesh(g1Col, matSandstone); cR.position.set(g1.x, g1.y + 0.92, g1.z + 0.98); cR.castShadow = true;
    const cTop = new THREE.Mesh(g1Top, matTimber); cTop.position.set(g1.x, g1.y + 1.92, g1.z);
    const cRoof = new THREE.Mesh(g1Roof, matTerracotta); cRoof.position.set(g1.x, g1.y + 2.32, g1.z); cRoof.scale.set(0.5, 1, 1.3); cRoof.rotation.y = Math.PI / 4;
    group.add(cL, cR, cTop, cRoof);

    // 3 Stilted Timber Safari Watchtowers
    const stiltGeo = trackGeo(new THREE.CylinderGeometry(0.055, 0.07, 2.15, 5));
    const deckPlatGeo = trackGeo(new THREE.BoxGeometry(1.05, 0.12, 1.05));
    const wtRoofGeo = trackGeo(new THREE.ConeGeometry(0.88, 0.72, 4));
    ARCHITECTURAL_SITES.watchtowers.forEach(({ lon, lat }) => {
      const wp = posOnTerrain(lon, lat, 0);
      for (const [sx, sz] of [[-0.38, -0.38], [0.38, -0.38], [-0.38, 0.38], [0.38, 0.38]]) {
        const stilt = new THREE.Mesh(stiltGeo, matTimber);
        stilt.position.set(wp.x + sx, wp.y + 1.05, wp.z + sz);
        stilt.castShadow = true;
        group.add(stilt);
      }
      const deckPlat = new THREE.Mesh(deckPlatGeo, matTimber);
      deckPlat.position.set(wp.x, wp.y + 2.1, wp.z);
      const cap = new THREE.Mesh(wtRoofGeo, matTerracotta);
      cap.position.set(wp.x, wp.y + 2.95, wp.z);
      cap.rotation.y = Math.PI / 4;
      cap.castShadow = true;
      group.add(deckPlat, cap);
    });
  }

  // 9. ALL 12 WILDLIFE HABITAT ENCLOSURES & SCULPTED 3D MINIATURE ANIMALS
  const tigerAssets = {
    tiger: buildTigerSharedAssets('tiger', trackGeo, trackMat, trackTex),
    'white-tiger': buildTigerSharedAssets('white-tiger', trackGeo, trackMat, trackTex),
  };

  const spawnArticulatedTiger = (kind, config) => {
    const { root, rig } = createArticulatedTiger(tigerAssets[kind]);
    const scale = config.scale ?? 1.4;
    root.scale.setScalar(scale);
    group.add(root);

    const phase = config.phase ?? 0;
    if (config.mode === 'prowl') {
      const { cx, cz, rx, rz, speed = 0.36, walkFreq = 4.2 } = config;
      wildlifeAnimations.push({
        update: (t) => {
          const theta = t * speed + phase;
          const px = cx + Math.cos(theta) * rx;
          const pz = cz + Math.sin(theta) * rz;
          const dx = -Math.sin(theta) * rx;
          const dz = Math.cos(theta) * rz;

          root.position.set(px, geoCtx.getElevation(px, pz), pz);
          root.rotation.y = Math.atan2(dx, dz);

          const g = t * walkFreq + phase;
          const pHL = g;
          const pFL = g + Math.PI * 0.5;
          const pHR = g + Math.PI;
          const pFR = g + Math.PI * 1.5;

          rig.legFL.upperPivot.rotation.x = Math.sin(pFL) * 0.42;
          rig.legFL.lowerPivot.rotation.x = Math.max(0, Math.cos(pFL)) * 0.50;
          rig.legFR.upperPivot.rotation.x = Math.sin(pFR) * 0.42;
          rig.legFR.lowerPivot.rotation.x = Math.max(0, Math.cos(pFR)) * 0.50;

          rig.legHL.upperPivot.rotation.x = Math.sin(pHL) * 0.42;
          rig.legHL.lowerPivot.rotation.x = -Math.max(0, Math.cos(pHL)) * 0.46;
          rig.legHR.upperPivot.rotation.x = Math.sin(pHR) * 0.42;
          rig.legHR.lowerPivot.rotation.x = -Math.max(0, Math.cos(pHR)) * 0.46;

          rig.bodyGroup.position.y = Math.abs(Math.sin(g)) * 0.012;
          rig.bodyGroup.rotation.z = Math.sin(g) * 0.032;
          rig.bodyGroup.rotation.x = Math.cos(g * 2) * 0.018;

          rig.neckPivot.rotation.x = 0.06 + Math.sin(g * 2) * 0.035;
          rig.headPivot.rotation.y = Math.sin(t * 0.85 + phase) * 0.14;
          rig.headPivot.rotation.x = -0.04;

          rig.tail1.rotation.x = -0.32 + Math.sin(t * 1.8 + phase) * 0.05;
          rig.tail1.rotation.y = Math.sin(t * 2.4 + phase) * 0.22;
          rig.tail2.rotation.x = 0.24;
          rig.tail2.rotation.y = Math.sin(t * 2.4 + phase - 0.8) * 0.28;
          rig.tail3.rotation.x = 0.32;
          rig.tail3.rotation.y = Math.sin(t * 2.4 + phase - 1.6) * 0.34;
        },
      });
    } else {
      const { x: tx, z: tz, rotY = 0 } = config;
      root.position.set(tx, geoCtx.getElevation(tx, tz), tz);
      root.rotation.y = rotY;
      // Subtle grounded stance
      rig.legFL.upperPivot.rotation.x = -0.06;
      rig.legFR.upperPivot.rotation.x = 0.05;
      rig.legHL.upperPivot.rotation.x = 0.05;
      rig.legHR.upperPivot.rotation.x = -0.04;

      wildlifeAnimations.push({
        update: (t) => {
          rig.bodyGroup.scale.y = 1 + Math.sin(t * 1.6 + phase) * 0.024;
          const dip = Math.pow(Math.max(0, Math.sin(t * 0.42 + phase)), 2);
          rig.neckPivot.rotation.x = 0.06 + dip * 0.46;
          rig.headPivot.rotation.x = dip * 0.20;
          rig.headPivot.rotation.y = (1 - dip) * Math.sin(t * 0.68 + phase) * 0.32;

          const earFlick = Math.pow(Math.max(0, Math.sin(t * 2.9 + phase)), 10) * 0.18;
          rig.earL.rotation.z = 0.35 + earFlick;

          rig.tail1.rotation.x = -0.38 + Math.sin(t * 1.1 + phase) * 0.04;
          rig.tail1.rotation.y = Math.sin(t * 1.3 + phase) * 0.16;
          rig.tail2.rotation.x = 0.26;
          rig.tail2.rotation.y = Math.sin(t * 1.3 + phase - 0.7) * 0.22;
          rig.tail3.rotation.x = 0.30;
          rig.tail3.rotation.y = Math.sin(t * 1.3 + phase - 1.4) * 0.26;
        },
      });
    }
    return root;
  };

  const animalGeos = {
    lion: trackGeo(createAnimalGeometry('lion')),
    lioness: trackGeo(createAnimalGeometry('lioness')),
    elephant: trackGeo(createAnimalGeometry('elephant')),
    'elephant-calf': trackGeo(createAnimalGeometry('elephant-calf')),
    'deer-stag': trackGeo(createAnimalGeometry('deer-stag')),
    'deer-doe': trackGeo(createAnimalGeometry('deer-doe')),
    bear: trackGeo(createAnimalGeometry('bear')),
    peacock: trackGeo(createAnimalGeometry('peacock')),
    pangolin: trackGeo(createAnimalGeometry('pangolin')),
    gharial: trackGeo(createAnimalGeometry('gharial')),
    cobra: trackGeo(createAnimalGeometry('cobra')),
    turtle: trackGeo(createAnimalGeometry('turtle')),
    openbill: trackGeo(createAnimalGeometry('openbill')),
  };

  const spawnAnimal = (geoKey, x, z, rotY = 0, scale = 1.0, yOffset = 0, animateKind = null) => {
    const y = geoCtx.getElevation(x, z) + yOffset;
    const mesh = new THREE.Mesh(animalGeos[geoKey], matAnimal);
    mesh.position.set(x, y, z);
    mesh.rotation.y = rotY;
    mesh.scale.setScalar(scale);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);

    if (animateKind === 'bird-bob') {
      const phase = (x * 0.7 + z * 1.1) % (Math.PI * 2);
      const baseY = y;
      birds.push(mesh);
      wildlifeAnimations.push({
        update: (t) => {
          mesh.position.y = baseY + Math.sin(t * 2.1 + phase) * 0.025;
          mesh.rotation.y = rotY + Math.sin(t * 0.9 + phase) * 0.16;
        },
      });
    } else if (animateKind === 'breathe') {
      const phase = (x * 0.5 + z * 0.9) % (Math.PI * 2);
      wildlifeAnimations.push({
        update: (t) => {
          const s = scale * (1 + Math.sin(t * 1.8 + phase) * 0.028);
          mesh.scale.set(scale, s, scale);
        },
      });
    }
    return mesh;
  };

  geoCtx.habitatAnchors.forEach((hab) => {
    const { x, z } = hab.world;
    const y = geoCtx.getElevation(x, z);

    if (hab.biome === 'tiger') {
      // Royal Bengal Tiger Glade: natural rocky stream pool + timber viewing rail + 2 Articulated Tigers
      addNaturalPool(x + 1.35, z + 0.9, 1.3, 0.95);
      addRockCluster(x - 1.1, z - 0.95, [[0, 0.25, 0, 1.1, 0.65, 0.95, 0.6], [0.8, 0.18, 0.4, 0.75, 0.48, 0.7, 1.4]], matLaterite);
      addTimberFenceArc(x, z, 2.55, Math.PI * 0.15, Math.PI * 0.85, 6);
      spawnArticulatedTiger('tiger', {
        mode: 'prowl',
        cx: x - 0.95,
        cz: z + 0.95,
        rx: 0.34,
        rz: 0.28,
        speed: 0.36,
        walkFreq: 4.4,
        scale: 1.48,
        phase: 0.4,
      });
      spawnArticulatedTiger('tiger', {
        mode: 'drink-scan',
        x: x + 0.05,
        z: z - 0.15,
        rotY: Math.atan2(1.30, 1.05),
        scale: 1.32,
        phase: 1.2,
      });
    } else if (hab.biome === 'white-tiger') {
      // White Bengal Tiger Heritage Glade: stone-rimmed plunge pool + timber pergola + 2 Articulated White Tigers
      addNaturalPool(x - 0.55, z + 0.35, 1.5, 1.15);
      const pPos = geoCtx.getElevation(x + 1.75, z - 0.55);
      const pgPostG = trackGeo(new THREE.CylinderGeometry(0.05, 0.05, 1.15, 5));
      for (const [px, pz] of [[-0.55, -0.45], [0.55, -0.45], [-0.55, 0.45], [0.55, 0.45]]) {
        const post = new THREE.Mesh(pgPostG, matTimber);
        post.position.set(x + 1.75 + px, pPos + 0.55, z - 0.55 + pz);
        group.add(post);
      }
      const pgRoof = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(1.1, 0.62, 6)), matTerracotta);
      pgRoof.position.set(x + 1.75, pPos + 1.42, z - 0.55);
      pgRoof.castShadow = true;
      group.add(pgRoof);
      spawnArticulatedTiger('white-tiger', {
        mode: 'prowl',
        cx: x + 1.48,
        cz: z + 0.95,
        rx: 0.38,
        rz: 0.32,
        speed: 0.34,
        walkFreq: 4.2,
        scale: 1.50,
        phase: 2.1,
      });
      spawnArticulatedTiger('white-tiger', {
        mode: 'drink-scan',
        x: x - 0.15,
        z: z - 1.15,
        rotY: Math.atan2(-0.40, 1.50),
        scale: 1.34,
        phase: 0.8,
      });
    } else if (hab.biome === 'lion') {
      // Asiatic Lion Safari Kopje: layered sandstone rock outcrop + pride (male + 2 lionesses)
      addRockCluster(x, z, [
        [0, 0.38, 0, 2.2, 0.92, 1.65, 0.4],
        [-1.1, 0.22, 0.6, 1.35, 0.6, 1.15, 1.2],
        [1.15, 0.24, -0.5, 1.25, 0.55, 1.05, 2.1],
      ], matLaterite);
      addTimberFenceArc(x, z, 2.75, -Math.PI * 0.2, Math.PI * 0.55, 6);
      spawnAnimal('lion', x + 0.1, z + 0.1, 0.7, 1.5, 0.44, 'breathe');
      spawnAnimal('lioness', x - 1.35, z + 1.25, 1.4, 1.3, 0);
      spawnAnimal('lioness', x + 1.45, z + 0.95, -0.7, 1.25, 0);
    } else if (hab.biome === 'elephant') {
      // Asian Elephant Bathing Yard: stone-lined mud wallow + bamboo feeder shed + adult & calf
      addNaturalPool(x - 0.65, z + 0.2, 1.65, 1.25);
      addTimberFenceArc(x, z, 2.75, Math.PI * 0.1, Math.PI * 0.9, 7);
      spawnAnimal('elephant', x + 1.05, z - 0.2, -1.25, 1.55, 0, 'breathe');
      spawnAnimal('elephant-calf', x + 0.45, z + 1.15, -0.6, 1.05, 0);
    } else if (hab.biome === 'deer') {
      // Herbivore Deer Plains: meadow pond + grazing herd of 4 Spotted Chital
      addNaturalPool(x - 1.1, z + 0.65, 1.15, 0.9);
      spawnAnimal('deer-stag', x + 0.35, z + 0.15, 0.9, 1.45, 0, 'breathe');
      spawnAnimal('deer-doe', x + 1.15, z - 0.45, -1.2, 1.3, 0);
      spawnAnimal('deer-doe', x - 0.35, z - 0.85, 2.2, 1.3, 0);
      spawnAnimal('deer-stag', x + 0.85, z + 1.05, -0.4, 1.35, 0);
    } else if (hab.biome === 'bear') {
      // Sloth Bear Cavern Ridge: granite boulders + earthen termite mound + 2 Sloth Bears
      addRockCluster(x, z, [
        [0, 0.52, -0.2, 2.1, 1.25, 1.7, 0.3],
        [-1.3, 0.34, 0.6, 1.25, 0.8, 1.1, 1.5],
        [1.2, 0.38, -0.6, 1.3, 0.82, 1.15, 2.2],
      ], matBoulder);
      const moundGeo = trackGeo(new THREE.ConeGeometry(0.42, 0.82, 7));
      const mound = new THREE.Mesh(moundGeo, matLaterite);
      mound.position.set(x + 1.55, y + 0.38, z + 0.75);
      mound.castShadow = true;
      group.add(mound);
      spawnAnimal('bear', x - 0.55, z + 1.15, 0.45, 1.45, 0, 'breathe');
      spawnAnimal('bear', x + 0.95, z + 1.05, -1.1, 1.3, 0);
    } else if (hab.biome === 'peacock') {
      // Peacocks both inside the geodesic Aviary dome terrace & on the landscaped Aviary forecourt
      const avP = lonLatToWorld(ARCHITECTURAL_SITES.aviary.lon, ARCHITECTURAL_SITES.aviary.lat);
      const avBaseY = geoCtx.getElevation(avP.x, avP.z);
      const spawnOnSurface = (geoKey, sx, sz, sy, rotY, sc) => {
        const m = new THREE.Mesh(animalGeos[geoKey], matAnimal);
        m.position.set(sx, sy, sz);
        m.rotation.y = rotY;
        m.scale.setScalar(sc);
        m.castShadow = true;
        group.add(m);
        const phase = (sx * 0.7 + sz * 1.1) % (Math.PI * 2);
        birds.push(m);
        wildlifeAnimations.push({
          update: (t) => {
            m.position.y = sy + Math.sin(t * 2.1 + phase) * 0.02;
            m.rotation.y = rotY + Math.sin(t * 0.9 + phase) * 0.16;
          },
        });
      };
      // Inside geodesic aviary on stone ring terrace (outside wading pool radius 1.15, inside dome 2.12)
      spawnOnSurface('peacock', avP.x + 1.38, avP.z + 0.42, avBaseY + 0.36, -0.9, 1.35);
      spawnOnSurface('openbill', avP.x - 1.25, avP.z + 0.65, avBaseY + 0.36, 0.75, 1.3);
      // Outside on the landscaped Peacock garden lawn
      spawnAnimal('peacock', avP.x + 2.55, avP.z + 0.72, 0.35, 1.55, 0, 'bird-bob');
      spawnAnimal('peacock', avP.x + 1.75, avP.z + 2.05, -0.65, 1.45, 0, 'bird-bob');
    } else if (hab.biome === 'pangolin') {
      // Earth-sheltered Nocturnal House Dome + stone burrow entrance + 2 Indian Pangolins
      const nocGeo = trackGeo(new THREE.SphereGeometry(1.42, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.5));
      const nocDome = new THREE.Mesh(nocGeo, matEmeraldRoof);
      nocDome.position.set(x, y + 0.04, z);
      nocDome.castShadow = true;
      const tunnelGeo = trackGeo(new THREE.BoxGeometry(0.72, 0.65, 0.85));
      const tunnel = new THREE.Mesh(tunnelGeo, matLaterite);
      tunnel.position.set(x, y + 0.32, z + 1.25);
      group.add(nocDome, tunnel);
      spawnAnimal('pangolin', x - 0.85, z + 1.45, 0.5, 1.55, 0);
      spawnAnimal('pangolin', x + 0.75, z + 1.35, -0.9, 1.4, 0);
    } else if (hab.biome === 'gharial') {
      // Gharial Breeding River Pool & Sandy Basking Bank + 2 Gharials
      addNaturalPool(x, z, 1.75, 1.2);
      const sandBankGeo = trackGeo(new THREE.CylinderGeometry(0.95, 1.25, 0.22, 12));
      const sandBank = new THREE.Mesh(sandBankGeo, matSandstone);
      sandBank.position.set(x + 0.55, y + 0.14, z - 0.35);
      sandBank.scale.set(1.2, 1, 0.75);
      group.add(sandBank);
      spawnAnimal('gharial', x + 0.45, z - 0.32, -0.65, 1.45, 0.22);
      spawnAnimal('gharial', x - 0.75, z + 0.65, 1.4, 1.25, 0.08);
    } else if (hab.biome === 'cobra') {
      // Hexagonal Glass-Walled Serpentarium Pavilion with Skylight Dome + Sun-Basking King Cobra
      const baseGeo = trackGeo(new THREE.CylinderGeometry(1.32, 1.44, 0.28, 6));
      const base = new THREE.Mesh(baseGeo, matLaterite); base.position.set(x, y + 0.14, z);
      const glassWallGeo = trackGeo(new THREE.CylinderGeometry(1.16, 1.16, 0.68, 6));
      const glassWall = new THREE.Mesh(glassWallGeo, matGlass); glassWall.position.set(x, y + 0.62, z);
      const glassTopGeo = trackGeo(new THREE.ConeGeometry(1.38, 0.56, 6));
      const glassTop = new THREE.Mesh(glassTopGeo, matGlass); glassTop.position.set(x, y + 1.24, z);
      group.add(base, glassWall, glassTop);
      spawnAnimal('cobra', x, z, 0.4, 1.35, 0.28);
      addRockCluster(x + 1.48, z + 0.78, [[0, 0.14, 0, 0.95, 0.42, 0.85, 0.6]], matBoulder);
      spawnAnimal('cobra', x + 1.48, z + 0.78, -0.75, 1.48, 0.32, 'breathe');
    } else if (hab.biome === 'turtle') {
      // Kanjia Wetland Lotus Cove + Floating Basking Logs + 3 Flapshell Turtles
      const logGeo = trackGeo(new THREE.CylinderGeometry(0.14, 0.16, 1.45, 7));
      logGeo.rotateZ(Math.PI / 2);
      const log1Y = geoCtx.getElevation(x, z) + 0.04;
      const log1 = new THREE.Mesh(logGeo, matTimber);
      log1.position.set(x, log1Y, z);
      log1.rotation.y = 0.4;
      const log2Y = geoCtx.getElevation(x + 0.9, z + 0.65) + 0.04;
      const log2 = new THREE.Mesh(logGeo, matTimber);
      log2.position.set(x + 0.9, log2Y, z + 0.65);
      log2.rotation.y = -0.6;
      group.add(log1, log2);
      addRockCluster(x - 0.75, z - 0.45, [[0, 0.05, 0, 0.95, 0.48, 0.9, 0.5]], matBoulder);

      const spawnTurtleAt = (tx, ty, tz, rotY, sc) => {
        const tMesh = new THREE.Mesh(animalGeos.turtle, matAnimal);
        tMesh.position.set(tx, ty, tz);
        tMesh.rotation.y = rotY;
        tMesh.scale.setScalar(sc);
        tMesh.castShadow = true;
        group.add(tMesh);
      };
      spawnTurtleAt(x, log1Y + 0.12, z, 0.8, 1.5);
      spawnTurtleAt(x + 0.9, log2Y + 0.12, z + 0.65, -1.1, 1.35);
      spawnTurtleAt(x - 0.75, geoCtx.getElevation(x - 0.75, z - 0.45) + 0.24, z - 0.45, 0.2, 1.4);
    } else if (hab.biome === 'openbill') {
      // Kanjia Lake Heronry Wetland Islet + Deadwood Nesting Snag + 5 Asian Openbill Storks
      const snagGeo = trackGeo(new THREE.CylinderGeometry(0.08, 0.15, 1.65, 6));
      const snag = new THREE.Mesh(snagGeo, matTimber);
      snag.position.set(x - 0.35, y + 0.75, z - 0.2);
      snag.rotation.z = 0.18;
      const branchGeo = trackGeo(new THREE.CylinderGeometry(0.035, 0.055, 0.95, 5));
      const branch = new THREE.Mesh(branchGeo, matTimber);
      branch.position.set(x - 0.05, y + 1.25, z - 0.15);
      branch.rotation.z = -0.85;
      group.add(snag, branch);
      spawnAnimal('openbill', x + 0.45, z + 0.35, 0.4, 1.45, 0, 'bird-bob');
      spawnAnimal('openbill', x - 0.85, z + 0.55, -0.9, 1.35, 0, 'bird-bob');
      spawnAnimal('openbill', x + 0.95, z - 0.5, 1.8, 1.35, 0, 'bird-bob');
      spawnAnimal('openbill', x - 0.1, z + 0.9, 2.4, 1.25, 0, 'bird-bob');
      spawnAnimal('openbill', x + 0.1, z - 0.12, 0.3, 1.3, 1.25, 'bird-bob');
    }
  });

  return {
    group,
    geos,
    mats,
    texs,
    boats,
    gondolas,
    ropewayCurve,
    trainCurve,
    trainCoaches,
    wildlifeAnimations,
    birds,
  };
}

// ---------------------------------------------------------------------------
// Authentic Odisha Tropical Forest, Palms, Shrubs, Reeds, Lotus & Laterite Rocks
// (Zero pine cones! Multi-lobe deciduous crowns + strict building/pool exclusion)
// ---------------------------------------------------------------------------

function buildBroadleafTrunkGeometry() {
  const parts = [];
  parts.push({ geo: new THREE.CylinderGeometry(0.09, 0.19, 1.25, 7), pos: [0, 0.62, 0] });
  parts.push({ geo: new THREE.CylinderGeometry(0.045, 0.08, 0.65, 5), pos: [-0.16, 1.25, 0.08], rz: 0.48, rx: 0.2 });
  parts.push({ geo: new THREE.CylinderGeometry(0.045, 0.08, 0.65, 5), pos: [0.16, 1.25, -0.08], rz: -0.46, rx: -0.2 });
  return mergePartGeometries(parts, true);
}

function buildBroadleafCanopyGeometry() {
  const parts = [
    { geo: new THREE.IcosahedronGeometry(0.68, 1), pos: [0, 1.75, 0], scale: [1.08, 0.82, 1.05], color: '#ffffff' },
    { geo: new THREE.IcosahedronGeometry(0.50, 1), pos: [-0.46, 1.56, 0.25], scale: [1.05, 0.78, 0.98], color: '#dce8da' },
    { geo: new THREE.IcosahedronGeometry(0.48, 1), pos: [0.46, 1.60, -0.22], scale: [1.02, 0.80, 1.02], color: '#e6f0e4' },
    { geo: new THREE.IcosahedronGeometry(0.46, 1), pos: [0.14, 1.62, 0.44], scale: [0.98, 0.76, 1.04], color: '#d6e4d4' },
    { geo: new THREE.IcosahedronGeometry(0.44, 1), pos: [-0.15, 2.08, -0.10], scale: [1.0, 0.82, 0.96], color: '#ffffff' },
  ];
  return mergePartGeometries(parts, true);
}

function buildAcaciaTrunkGeometry() {
  const parts = [
    { geo: new THREE.CylinderGeometry(0.08, 0.16, 1.15, 6), pos: [0, 0.56, 0], rz: 0.06 },
    { geo: new THREE.CylinderGeometry(0.04, 0.075, 0.75, 5), pos: [-0.26, 1.24, 0], rz: 0.68 },
    { geo: new THREE.CylinderGeometry(0.04, 0.075, 0.72, 5), pos: [0.24, 1.22, 0.14], rz: -0.64, rx: 0.35 },
  ];
  return mergePartGeometries(parts, true);
}

function buildAcaciaCanopyGeometry() {
  const parts = [
    { geo: new THREE.IcosahedronGeometry(0.86, 1), pos: [0, 1.64, 0], scale: [1.32, 0.48, 1.25], color: '#ffffff' },
    { geo: new THREE.IcosahedronGeometry(0.58, 1), pos: [-0.58, 1.54, 0.18], scale: [1.22, 0.44, 1.15], color: '#e2eadc' },
    { geo: new THREE.IcosahedronGeometry(0.56, 1), pos: [0.55, 1.56, -0.22], scale: [1.25, 0.46, 1.18], color: '#e8efe2' },
  ];
  return mergePartGeometries(parts, true);
}

function buildPalmTrunkGeometry() {
  const parts = [];
  const segs = 5;
  for (let i = 0; i < segs; i++) {
    const t = i / (segs - 1);
    const rBot = THREE.MathUtils.lerp(0.11, 0.055, t);
    const rTop = THREE.MathUtils.lerp(0.095, 0.048, t);
    parts.push({
      geo: new THREE.CylinderGeometry(rTop, rBot, 0.48, 6),
      pos: [Math.sin(t * 1.1) * 0.22, 0.22 + i * 0.42, 0],
      rz: -0.14 * (1 - t * 0.4),
    });
  }
  return mergePartGeometries(parts, true);
}

function buildPalmCrownGeometry() {
  const parts = [];
  const topX = Math.sin(1.1) * 0.22;
  const topY = 2.02;
  const frondCount = 7;
  for (let i = 0; i < frondCount; i++) {
    const a = (i / frondCount) * Math.PI * 2;
    const frondGeo = new THREE.BoxGeometry(0.22, 0.03, 1.05);
    const frond2Geo = new THREE.ConeGeometry(0.12, 0.65, 4);
    frond2Geo.rotateX(Math.PI / 2 + 0.35);
    const m1 = new THREE.Matrix4().compose(
      new THREE.Vector3(topX + Math.sin(a) * 0.48, topY + 0.05, Math.cos(a) * 0.48),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0.28, a, 0, 'YXZ')),
      new THREE.Vector3(1, 1, 1)
    );
    const m2 = new THREE.Matrix4().compose(
      new THREE.Vector3(topX + Math.sin(a) * 0.96, topY - 0.16, Math.cos(a) * 0.96),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0.45, a, 0, 'YXZ')),
      new THREE.Vector3(1, 1, 1)
    );
    parts.push({ geo: frondGeo, matrix: m1, color: i % 2 === 0 ? '#ffffff' : '#dcebd6' });
    parts.push({ geo: frond2Geo, matrix: m2, color: '#cfe0c8' });
  }
  return mergePartGeometries(parts, true);
}

function buildShrubGeometry() {
  const parts = [
    { geo: new THREE.IcosahedronGeometry(0.32, 1), pos: [0, 0.26, 0], scale: [1.15, 0.85, 1.1], color: '#ffffff' },
    { geo: new THREE.IcosahedronGeometry(0.24, 1), pos: [0.20, 0.20, 0.12], scale: [1.0, 0.82, 1.0], color: '#dce6d8' },
    { geo: new THREE.IcosahedronGeometry(0.22, 1), pos: [-0.18, 0.21, -0.10], scale: [1.0, 0.82, 1.0], color: '#e5eee2' },
  ];
  return mergePartGeometries(parts, true);
}

function buildReedClumpGeometry() {
  const parts = [];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    const h = 0.45 + (i % 3) * 0.14;
    parts.push({
      geo: new THREE.ConeGeometry(0.032, h, 4),
      pos: [Math.cos(a) * 0.12, h * 0.45, Math.sin(a) * 0.12],
      rx: Math.sin(a) * 0.18,
      rz: -Math.cos(a) * 0.18,
      color: i % 2 === 0 ? '#ffffff' : '#d6e8c8',
    });
  }
  return mergePartGeometries(parts, true);
}

export function buildInstancedForest(geoCtx, width, depth) {
  const group = new THREE.Group();
  const halfW = width * 0.484;
  const halfD = depth * 0.484;
  const dummy = new THREE.Object3D();

  const isInsideExclusion = (x, z, extraPad = 0) => {
    for (let i = 0; i < geoCtx.exclusionZones.length; i++) {
      const ez = geoCtx.exclusionZones[i];
      if (Math.hypot(x - ez.x, z - ez.z) < ez.r + extraPad) return true;
    }
    return false;
  };

  const isNearRopewayCorridor = (x, z) => {
    return minDistToPolyline(x, z, [geoCtx.ropewayPts]) < 2.2;
  };

  const isInZone = (x, z, zoneId) => {
    const zObj = geoCtx.zones.find((zn) => zn.id === zoneId);
    return zObj ? isPointInPolygon(x, z, zObj.worldPoly) : false;
  };

  // Partition deterministic candidate points into ecological tree groups
  const broadleafPlacements = [];
  const acaciaPlacements = [];
  const palmPlacements = [];
  const shrubPlacements = [];

  for (let i = 0; i < 1850; i++) {
    const u = ((i * 0.61803398875) % 1) * 2 - 1;
    const v = hash2D(i * 41.329, 9.71) * 2 - 1;
    const x = u * halfW;
    const z = v * halfD;

    if (isPointInPolygon(x, z, geoCtx.lakePoly)) continue;
    const lakeEdgeD = minDistToPolygonEdge(x, z, geoCtx.lakePoly);
    if (lakeEdgeD < 1.35) continue;
    if (minDistToPolyline(x, z, geoCtx.allRoadLines) < 1.50) continue;
    if (minDistToPolyline(x, z, [geoCtx.trainLoop]) < 1.70) continue;
    if (isNearRopewayCorridor(x, z)) continue;
    if (isInsideExclusion(x, z, 0.25)) continue;

    const y = geoCtx.getElevation(x, z);
    const inLion = isInZone(x, z, 'lion-safari');
    const inHerb = isInZone(x, z, 'herbivore-safari');
    const inBot = isInZone(x, z, 'botanical-garden');

    // Preserve open sunny grassland vistas in Herbivore & Lion Safaris
    if ((inLion || inHerb) && (i % 3 !== 0)) continue;

    if (lakeEdgeD < 6.2 && i % 4 === 0 && palmPlacements.length < 88) {
      palmPlacements.push({ x, y, z, scale: 0.78 + (i % 7) * 0.06, variant: i % 3 });
    } else if (inBot && i % 3 === 0 && palmPlacements.length < 88) {
      palmPlacements.push({ x, y, z, scale: 0.85 + (i % 5) * 0.06, variant: i % 3 });
    } else if ((inLion || inHerb || x < -14) && i % 3 === 0 && acaciaPlacements.length < 115) {
      acaciaPlacements.push({ x, y, z, scale: 0.75 + (i % 6) * 0.06, variant: i % 4 });
    } else if (i % 5 === 1 && shrubPlacements.length < 180) {
      shrubPlacements.push({ x, y, z, scale: 0.70 + (i % 5) * 0.12, variant: inBot ? 4 + (i % 3) : i % 4 });
    } else if (broadleafPlacements.length < 340) {
      broadleafPlacements.push({ x, y, z, scale: 0.76 + (i % 8) * 0.062, variant: i % 5 });
    }
  }

  const geos = [];
  const mats = [];
  const texs = [];
  const foliageMats = [];

  const barkMat = new THREE.MeshStandardMaterial({ color: '#4d301d', roughness: 0.92 });
  const palmBarkMat = new THREE.MeshStandardMaterial({ color: '#6b472b', roughness: 0.88 });
  const broadleafMat = new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 0.80 });
  broadleafMat.userData.isFoliage = true;
  const acaciaMat = new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 0.82 });
  acaciaMat.userData.isFoliage = true;
  const palmCrownMat = new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 0.74 });
  palmCrownMat.userData.isFoliage = true;
  const shrubMat = new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 0.82 });
  shrubMat.userData.isFoliage = true;

  mats.push(barkMat, palmBarkMat, broadleafMat, acaciaMat, palmCrownMat, shrubMat);
  foliageMats.push(broadleafMat, acaciaMat, palmCrownMat, shrubMat);

  const populateTreePair = (list, trunkGeo, crownGeo, tMat, cMat, palette) => {
    if (list.length === 0) return;
    geos.push(trunkGeo, crownGeo);
    const tInst = new THREE.InstancedMesh(trunkGeo, tMat, list.length);
    const cInst = new THREE.InstancedMesh(crownGeo, cMat, list.length);
    tInst.castShadow = true;
    cInst.castShadow = true;
    cInst.receiveShadow = true;
    list.forEach((p, idx) => {
      dummy.position.set(p.x, p.y - 0.04, p.z);
      dummy.scale.set(p.scale, p.scale * (0.92 + (idx % 3) * 0.08), p.scale);
      dummy.rotation.set(((idx % 5) - 2) * 0.025, idx * 1.15, ((idx % 3) - 1) * 0.025);
      dummy.updateMatrix();
      tInst.setMatrixAt(idx, dummy.matrix);
      cInst.setMatrixAt(idx, dummy.matrix);
      cInst.setColorAt(idx, palette[p.variant % palette.length]);
    });
    tInst.instanceMatrix.needsUpdate = true;
    cInst.instanceMatrix.needsUpdate = true;
    if (cInst.instanceColor) cInst.instanceColor.needsUpdate = true;
    group.add(tInst, cInst);
  };

  const salPalette = [
    new THREE.Color('#225c30'),
    new THREE.Color('#2d7238'),
    new THREE.Color('#3b823f'),
    new THREE.Color('#4a8f41'),
    new THREE.Color('#649136'),
  ];
  const acaciaPalette = [
    new THREE.Color('#4c782d'),
    new THREE.Color('#628432'),
    new THREE.Color('#39692f'),
    new THREE.Color('#778735'),
  ];
  const palmPalette = [
    new THREE.Color('#2c7a36'),
    new THREE.Color('#3a8d3e'),
    new THREE.Color('#4d9942'),
  ];
  const shrubPalette = [
    new THREE.Color('#2d6b34'),
    new THREE.Color('#3d803e'),
    new THREE.Color('#538e42'),
    new THREE.Color('#6b9540'),
    new THREE.Color('#be185d'), // Bougainvillea / Botanical flowering accent
    new THREE.Color('#d97706'), // Golden shower / Cassia blossom
    new THREE.Color('#e11d48'), // Hibiscus red
  ];

  populateTreePair(broadleafPlacements, buildBroadleafTrunkGeometry(), buildBroadleafCanopyGeometry(), barkMat, broadleafMat, salPalette);
  populateTreePair(acaciaPlacements, buildAcaciaTrunkGeometry(), buildAcaciaCanopyGeometry(), barkMat, acaciaMat, acaciaPalette);
  populateTreePair(palmPlacements, buildPalmTrunkGeometry(), buildPalmCrownGeometry(), palmBarkMat, palmCrownMat, palmPalette);

  if (shrubPlacements.length > 0) {
    const shGeo = buildShrubGeometry();
    geos.push(shGeo);
    const shInst = new THREE.InstancedMesh(shGeo, shrubMat, shrubPlacements.length);
    shInst.castShadow = true;
    shInst.receiveShadow = true;
    shrubPlacements.forEach((p, idx) => {
      dummy.position.set(p.x, p.y - 0.03, p.z);
      dummy.scale.setScalar(p.scale);
      dummy.rotation.set(0, idx * 0.9, 0);
      dummy.updateMatrix();
      shInst.setMatrixAt(idx, dummy.matrix);
      shInst.setColorAt(idx, shrubPalette[p.variant % shrubPalette.length]);
    });
    shInst.instanceMatrix.needsUpdate = true;
    if (shInst.instanceColor) shInst.instanceColor.needsUpdate = true;
    group.add(shInst);
  }

  // Shoreline Reeds / Cattails & Kanjia Lake Lotus Lily Pads
  const reedGeo = buildReedClumpGeometry();
  const reedMat = new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 0.85 });
  reedMat.userData.isFoliage = true;
  geos.push(reedGeo);
  mats.push(reedMat);
  foliageMats.push(reedMat);

  const reedSpots = [];
  const lilySpots = [];
  for (let i = 0; i < geoCtx.lakePoly.length; i++) {
    const a = geoCtx.lakePoly[i];
    const b = geoCtx.lakePoly[(i + 1) % geoCtx.lakePoly.length];
    const mx = (a.x + b.x) * 0.5;
    const mz = (a.z + b.z) * 0.5;
    // Skip right at Boat Ghat pier
    if (isInsideExclusion(mx, mz, 0.5)) continue;
    reedSpots.push({ x: mx, z: mz, scale: 0.85 + (i % 4) * 0.16 });
  }

  // Extra reeds around Asian Openbill Heronry & Turtle Cove
  const openbill = geoCtx.habitatAnchors.find((h) => h.slug === 'asian-openbill')?.world;
  const turtle = geoCtx.habitatAnchors.find((h) => h.slug === 'indian-flapshell-turtle')?.world;
  if (openbill) {
    for (let k = 0; k < 22; k++) {
      const ang = (k / 22) * Math.PI * 2;
      const dist = 1.3 + (k % 3) * 0.55;
      reedSpots.push({ x: openbill.x + Math.cos(ang) * dist, z: openbill.z + Math.sin(ang) * dist, scale: 1.05 });
    }
  }
  if (turtle) {
    for (let k = 0; k < 34; k++) {
      const ang = k * 2.39996;
      const dist = 0.8 + Math.sqrt(k / 34) * 3.1;
      const lx = turtle.x + Math.cos(ang) * dist;
      const lz = turtle.z + Math.sin(ang) * dist;
      if (isPointInPolygon(lx, lz, geoCtx.lakePoly) && Math.hypot(lx - turtle.x, lz - turtle.z) > 0.75) {
        lilySpots.push({ x: lx, z: lz, scale: 0.7 + (k % 4) * 0.2, isLotus: k % 4 === 0 });
      }
    }
  }

  if (reedSpots.length > 0) {
    const reedInst = new THREE.InstancedMesh(reedGeo, reedMat, reedSpots.length);
    const rPalette = [new THREE.Color('#3b7d3b'), new THREE.Color('#4d8e41'), new THREE.Color('#65943c')];
    reedSpots.forEach((p, idx) => {
      const ry = Math.max(-0.34, geoCtx.getElevation(p.x, p.z) - 0.04);
      dummy.position.set(p.x, ry, p.z);
      dummy.scale.setScalar(p.scale);
      dummy.rotation.set(0, idx * 0.8, 0);
      dummy.updateMatrix();
      reedInst.setMatrixAt(idx, dummy.matrix);
      reedInst.setColorAt(idx, rPalette[idx % rPalette.length]);
    });
    reedInst.instanceMatrix.needsUpdate = true;
    if (reedInst.instanceColor) reedInst.instanceColor.needsUpdate = true;
    group.add(reedInst);
  }

  if (lilySpots.length > 0) {
    const lilyGeo = new THREE.CylinderGeometry(0.24, 0.24, 0.025, 10, 1, false, 0.25, Math.PI * 1.82);
    const lilyMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.55 });
    const lotusGeo = new THREE.ConeGeometry(0.085, 0.11, 6);
    const lotusMat = new THREE.MeshStandardMaterial({ color: '#f472b6', roughness: 0.5 });
    geos.push(lilyGeo, lotusGeo);
    mats.push(lilyMat, lotusMat);

    const lilyInst = new THREE.InstancedMesh(lilyGeo, lilyMat, lilySpots.length);
    const lColors = [new THREE.Color('#228b3b'), new THREE.Color('#2f9e44'), new THREE.Color('#3ca64e')];
    const lotusSpots = lilySpots.filter((l) => l.isLotus);
    const lotusInst = lotusSpots.length > 0 ? new THREE.InstancedMesh(lotusGeo, lotusMat, lotusSpots.length) : null;

    let lotIdx = 0;
    lilySpots.forEach((p, idx) => {
      dummy.position.set(p.x, -0.325, p.z);
      dummy.scale.setScalar(p.scale);
      dummy.rotation.set(0, idx * 1.3, 0);
      dummy.updateMatrix();
      lilyInst.setMatrixAt(idx, dummy.matrix);
      lilyInst.setColorAt(idx, lColors[idx % lColors.length]);
      if (p.isLotus && lotusInst) {
        dummy.position.set(p.x, -0.27, p.z);
        dummy.rotation.set(Math.PI, idx * 0.7, 0);
        dummy.updateMatrix();
        lotusInst.setMatrixAt(lotIdx++, dummy.matrix);
      }
    });
    lilyInst.instanceMatrix.needsUpdate = true;
    if (lilyInst.instanceColor) lilyInst.instanceColor.needsUpdate = true;
    group.add(lilyInst);
    if (lotusInst) {
      lotusInst.instanceMatrix.needsUpdate = true;
      group.add(lotusInst);
    }
  }

  // Multi-Toned Odisha Laterite & Granite Boulders in West Safari & Lakeshores
  const maxRocks = 105;
  const rockGeo = new THREE.DodecahedronGeometry(0.46, 0);
  const rockMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.90, flatShading: true });
  geos.push(rockGeo);
  mats.push(rockMat);
  const rockInst = new THREE.InstancedMesh(rockGeo, rockMat, maxRocks);
  rockInst.castShadow = true;
  rockInst.receiveShadow = true;

  const rockColors = [
    new THREE.Color('#64748b'),
    new THREE.Color('#57606f'),
    new THREE.Color('#7f4d35'), // Odisha reddish-brown laterite rock
    new THREE.Color('#8c6348'),
  ];

  let rockCount = 0;
  for (let i = 0; i < 360 && rockCount < maxRocks; i++) {
    const rx = -halfW * 0.94 + (((i * 0.3819) % 1) * halfW * 1.45);
    const rz = (hash2D(i * 93.1, 4.7) * 2 - 1) * halfD * 0.88;
    if (isPointInPolygon(rx, rz, geoCtx.lakePoly)) continue;
    if (minDistToPolyline(rx, rz, geoCtx.allRoadLines) < 1.25) continue;
    if (minDistToPolyline(rx, rz, [geoCtx.trainLoop]) < 1.45) continue;
    if (isInsideExclusion(rx, rz, 0)) continue;
    const ry = geoCtx.getElevation(rx, rz);
    const sc = 0.55 + (i % 5) * 0.22;
    dummy.position.set(rx, ry + 0.1 * sc, rz);
    dummy.scale.set(sc * 1.35, sc * 0.68, sc * 1.05);
    dummy.rotation.set(i * 0.4, i * 1.1, i * 0.25);
    dummy.updateMatrix();
    rockInst.setMatrixAt(rockCount, dummy.matrix);
    rockInst.setColorAt(rockCount, rockColors[rx < -12 && rockCount % 2 === 0 ? 2 : rockCount % 4]);
    rockCount++;
  }
  rockInst.count = rockCount;
  rockInst.instanceMatrix.needsUpdate = true;
  if (rockInst.instanceColor) rockInst.instanceColor.needsUpdate = true;
  group.add(rockInst);

  return {
    group,
    geos,
    mats,
    texs,
    foliageMats,
  };
}
