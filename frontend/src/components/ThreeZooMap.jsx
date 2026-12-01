import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls';
import gsap from 'gsap';
import {
  Navigation,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  RotateCw,
  ChevronUp,
  ChevronDown,
  Tv,
  Crosshair,
  Orbit,
  Landmark,
} from 'lucide-react';
import { INITIAL_ANIMALS } from '../data/mockData';
import { DIORAMA_SIZE, lonLatToWorld } from '../data/nandankananGeoData';
import * as zoo3D from '../utils/zoo3DGeometry';

const SUN_DIRECTION = new THREE.Vector3(56, 72, 46).normalize();

/**
 * Computes rectangular HUD safe-exclusion zones in canvas screen coordinates
 * so animal pins and landmark badges never sit behind compass, target banner, or docks.
 */
function getHudAvoidRects(maxW, maxH, isFullscreen, hasActiveMarker, hasIsolate) {
  const rects = [];

  // Top-right Compass Rose (plus Close button when in Fullscreen)
  rects.push({
    x1: maxW - (isFullscreen ? 215 : 135),
    y1: 0,
    x2: maxW,
    y2: 112,
    preferPush: 'left',
  });

  if (isFullscreen) {
    // Fullscreen top-left mode bar
    rects.push({
      x1: 0,
      y1: 0,
      x2: Math.min(585, maxW * 0.65),
      y2: 72,
      preferPush: 'down',
    });
  }

  if (hasActiveMarker) {
    const topStart = isFullscreen ? 68 : 0;
    const bannerBottom = isFullscreen
      ? (hasIsolate ? 204 : 172)
      : (hasIsolate ? 148 : 114);
    rects.push({
      x1: 0,
      y1: topStart,
      x2: Math.min(600, maxW * 0.68),
      y2: bannerBottom,
      preferPush: 'down',
    });

    if (isFullscreen) {
      // Fullscreen active animal live stream floating card (top-24 right-4, w-80)
      rects.push({
        x1: maxW - 352,
        y1: 88,
        x2: maxW,
        y2: 375,
        preferPush: 'left',
      });
    }
  }

  if (isFullscreen) {
    // Fullscreen bottom dock + Quick Jump strip
    rects.push({
      x1: 0,
      y1: maxH - 134,
      x2: maxW,
      y2: maxH,
      preferPush: 'up',
    });
  } else {
    // Inline center-bottom navigation dock
    rects.push({
      x1: maxW * 0.5 - 245,
      y1: maxH - 76,
      x2: maxW * 0.5 + 245,
      y2: maxH,
      preferPush: 'up',
    });
    if (maxW >= 1280) {
      rects.push({
        x1: 0,
        y1: maxH - 58,
        x2: 435,
        y2: maxH,
        preferPush: 'up',
      });
    }
  }

  return rects;
}

/**
 * Iterative screen-space label separation + HUD exclusion push
 * Guarantees animal badges never overlap each other or hide behind HUD controls.
 */
function resolvePinOverlaps(items, maxW, maxH, avoidRects = []) {
  const MIN_DX = 128;
  const MIN_DY = 58;
  const PAD_X = 72;
  const PAD_TOP = 64;
  const PAD_BOT = 74;
  const PIN_HALF_W = 64;
  const PIN_H = 56;

  const list = items.map((p) => ({
    ...p,
    drawX: p.screenX,
    drawY: p.screenY,
  }));

  for (let pass = 0; pass < 8; pass++) {
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a.isVisible) continue;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (!b.isVisible) continue;
        const dx = b.drawX - a.drawX;
        const dy = b.drawY - a.drawY;
        const overlapX = MIN_DX - Math.abs(dx);
        const overlapY = MIN_DY - Math.abs(dy);
        if (overlapX > 0 && overlapY > 0) {
          if (overlapY <= overlapX) {
            const sign = dy >= 0 ? 1 : -1;
            const push = overlapY * 0.54;
            a.drawY -= sign * push;
            b.drawY += sign * push;
          } else {
            const sign = dx >= 0 ? 1 : -1;
            const push = overlapX * 0.54;
            a.drawX -= sign * push;
            b.drawX += sign * push;
          }
        }
      }

      // Push pin box [drawX - PIN_HALF_W, drawX + PIN_HALF_W] x [drawY - PIN_H, drawY] clear of HUD rects
      for (let r = 0; r < avoidRects.length; r++) {
        const rect = avoidRects[r];
        const px1 = a.drawX - PIN_HALF_W;
        const px2 = a.drawX + PIN_HALF_W;
        const py1 = a.drawY - PIN_H;
        const py2 = a.drawY;
        if (px2 > rect.x1 && px1 < rect.x2 && py2 > rect.y1 && py1 < rect.y2) {
          if (rect.preferPush === 'down') {
            a.drawY = rect.y2 + PIN_H + 8;
          } else if (rect.preferPush === 'up') {
            a.drawY = rect.y1 - 8;
          } else if (rect.preferPush === 'left') {
            const pushLeft = px2 - rect.x1 + 10;
            const pushDown = rect.y2 - py1 + 8;
            if (pushLeft < pushDown && rect.x1 - PIN_HALF_W - 10 > PAD_X) {
              a.drawX = rect.x1 - PIN_HALF_W - 10;
            } else {
              a.drawY = rect.y2 + PIN_H + 8;
            }
          }
        }
      }

      a.drawX = Math.max(PAD_X, Math.min(maxW - PAD_X, a.drawX));
      a.drawY = Math.max(PAD_TOP, Math.min(maxH - PAD_BOT, a.drawY));
    }
  }
  return list;
}

function filterNonCollidingLandmarks(landmarks, resolvedPins, maxW, maxH, avoidRects = []) {
  const accepted = [];
  for (const lm of landmarks) {
    if (!lm.isVisible) continue;
    if (lm.screenX < 70 || lm.screenX > maxW - 70 || lm.screenY < 50 || lm.screenY > maxH - 72) continue;

    const hitsHud = avoidRects.some(
      (rect) =>
        lm.screenX + 56 > rect.x1 &&
        lm.screenX - 56 < rect.x2 &&
        lm.screenY + 16 > rect.y1 &&
        lm.screenY - 16 < rect.y2
    );
    if (hitsHud) continue;

    const hitsPin = resolvedPins.some((p) => {
      if (!p.isVisible) return false;
      const pinCenterY = p.drawY - 26;
      return Math.abs(lm.screenX - p.drawX) < 118 && Math.abs(lm.screenY - pinCenterY) < 48;
    });
    if (hitsPin) continue;

    const hitsLandmark = accepted.some(
      (prev) => Math.abs(lm.screenX - prev.screenX) < 105 && Math.abs(lm.screenY - prev.screenY) < 28
    );
    if (hitsLandmark) continue;

    accepted.push(lm);
  }
  return accepted;
}

/**
 * Clamps OrbitControls target inside sanctuary bounds and shifts camera by the exact delta
 * so hitting pan boundaries never tilts or jumps the camera angle.
 */
function clampTargetWithCamera(controls, camera) {
  if (!controls || !camera) return;
  const prevX = controls.target.x;
  const prevY = controls.target.y;
  const prevZ = controls.target.z;

  const clampedX = THREE.MathUtils.clamp(prevX, -52, 52);
  const clampedY = THREE.MathUtils.clamp(prevY, -4, 12);
  const clampedZ = THREE.MathUtils.clamp(prevZ, -32, 32);

  const dx = clampedX - prevX;
  const dy = clampedY - prevY;
  const dz = clampedZ - prevZ;

  if (dx !== 0 || dy !== 0 || dz !== 0) {
    controls.target.set(clampedX, clampedY, clampedZ);
    camera.position.x += dx;
    camera.position.y += dy;
    camera.position.z += dz;
    camera.lookAt(controls.target);
  }
}

/**
 * Golden-hour atmospheric sky dome with horizon mist, solar Mie glow, and drifting cirrus wisps.
 */
function createGoldenHourSkyDome(sunDir) {
  const geo = new THREE.SphereGeometry(320, 40, 24);
  const uniforms = {
    uSunDir: { value: sunDir.clone().normalize() },
    uTime: { value: 0 },
  };

  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms,
    vertexShader: /* glsl */ `
      varying vec3 vWorldDir;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldDir = normalize(worldPos.xyz);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      uniform float uTime;
      varying vec3 vWorldDir;

      float hash21(vec2 p) {
        p = fract(p * vec2(234.34, 435.345));
        p += dot(p, p + 34.23);
        return fract(p.x * p.y);
      }

      float noise2D(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      }

      void main() {
        vec3 dir = normalize(vWorldDir);
        float h = dir.y;

        vec3 groundDeep = vec3(0.06, 0.14, 0.10);
        vec3 groundMist = vec3(0.24, 0.36, 0.30);
        vec3 horizonMist = vec3(0.67, 0.76, 0.69);
        vec3 horizonWarm = vec3(0.93, 0.77, 0.55);
        vec3 midSky = vec3(0.32, 0.56, 0.76);
        vec3 zenithSky = vec3(0.11, 0.27, 0.46);

        float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
        vec3 horizonCol = mix(horizonMist, horizonWarm, pow(sunDot, 1.8) * 0.78);

        vec3 col;
        if (h < 0.0) {
          float gT = smoothstep(-0.45, 0.0, h);
          col = mix(groundDeep, groundMist, gT);
          col = mix(col, horizonCol * 0.65, smoothstep(-0.08, 0.0, h));
        } else if (h < 0.16) {
          col = mix(horizonCol, midSky, smoothstep(0.0, 0.16, h));
        } else {
          col = mix(midSky, zenithSky, smoothstep(0.16, 0.85, h));
        }

        // Solar atmospheric scatter & soft sun disc
        col += vec3(1.0, 0.82, 0.54) * pow(sunDot, 8.0) * 0.24;
        col += vec3(1.0, 0.94, 0.80) * pow(sunDot, 140.0) * 0.55;

        // Subtle high-altitude cirrus streaks
        if (h > 0.05) {
          vec2 skyUv = dir.xz / (h + 0.22) * 1.4 + vec2(uTime * 0.004, uTime * 0.002);
          float c1 = noise2D(skyUv * 1.8);
          float c2 = noise2D(skyUv * 3.7 + 4.1);
          float clouds = smoothstep(0.56, 0.84, c1 * 0.65 + c2 * 0.35);
          float cloudMask = smoothstep(0.05, 0.28, h) * (1.0 - smoothstep(0.65, 0.98, h));
          vec3 cloudCol = mix(vec3(0.92, 0.95, 0.98), vec3(1.0, 0.91, 0.77), pow(sunDot, 2.0));
          col = mix(col, cloudCol, clouds * cloudMask * 0.24);
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  return { mesh, geo, mat, uniforms };
}

/**
 * Generates a lightweight PMREM environment map matching the golden-hour sky & forest bounce
 * so water, glasshouse domes, steel towers, and rocks catch realistic ambient reflections.
 */
function createSanctuaryEnvMap(renderer, sunDir) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  const skyGeo = new THREE.SphereGeometry(12, 24, 16);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: { uSunDir: { value: sunDir.clone().normalize() } },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        vec3 sky = mix(vec3(0.86, 0.75, 0.58), vec3(0.35, 0.60, 0.84), smoothstep(0.0, 0.6, max(d.y, 0.0)));
        vec3 ground = vec3(0.10, 0.22, 0.13);
        vec3 col = d.y >= 0.0 ? sky : mix(vec3(0.65, 0.62, 0.50), ground, smoothstep(0.0, -0.4, d.y));
        float sun = pow(max(dot(d, uSunDir), 0.0), 16.0);
        col += vec3(1.0, 0.92, 0.75) * sun * 1.4;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const envSphere = new THREE.Mesh(skyGeo, skyMat);
  envScene.add(envSphere);

  const envRT = pmrem.fromScene(envScene, 0.04);
  skyGeo.dispose();
  skyMat.dispose();
  pmrem.dispose();
  envScene.clear();

  return envRT;
}

/**
 * Upgrades Kanjia Lake to a physical water surface with animated world-space capillary ripples,
 * view-dependent Fresnel sky reflection, and golden solar glints while preserving real shadows.
 */
function createEnhancedLakeMaterial(lake, sunDir) {
  const uniforms = {
    uTime: { value: 0 },
    uSunDir: { value: sunDir.clone().normalize() },
  };

  const mat = new THREE.MeshPhysicalMaterial({
    map: lake.waterTex || null,
    normalMap: lake.waterNormalTex || null,
    normalScale: new THREE.Vector2(0.45, 0.45),
    color: new THREE.Color('#0f7b96'),
    roughness: 0.13,
    metalness: 0.12,
    clearcoat: 0.68,
    clearcoatRoughness: 0.14,
    reflectivity: 0.85,
    envMapIntensity: 1.25,
    transparent: true,
    opacity: 0.84,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uSunDir = uniforms.uSunDir;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
         varying vec3 vWaterWorldPos;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         vWaterWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
         uniform float uTime;
         uniform vec3 uSunDir;
         varying vec3 vWaterWorldPos;`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
         vec2 wp = vWaterWorldPos.xz;
         float wA = sin(wp.x * 2.2 + uTime * 1.15 + cos(wp.y * 1.6 - uTime * 0.75));
         float wB = cos(wp.y * 2.7 - uTime * 0.95 + sin(wp.x * 1.5 + uTime * 0.65));
         float wC = sin((wp.x - wp.y) * 4.1 + uTime * 1.45);
         vec3 rippleWorld = normalize(vec3(wA * 0.07 + wC * 0.035, 1.0, wB * 0.07 - wC * 0.035));
         vec3 rippleView = normalize((viewMatrix * vec4(rippleWorld, 0.0)).xyz);
         normal = normalize(mix(normal, rippleView, 0.58));`
      )
      .replace(
        '#include <opaque_fragment>',
        `vec3 viewDirW = normalize(cameraPosition - vWaterWorldPos);
         vec3 worldRippleN = normalize(vec3(
           sin(vWaterWorldPos.x * 2.2 + uTime * 1.15) * 0.06,
           1.0,
           cos(vWaterWorldPos.z * 2.7 - uTime * 0.95) * 0.06
         ));
         float fresnel = pow(1.0 - clamp(dot(viewDirW, worldRippleN), 0.0, 1.0), 3.4);
         vec3 skyReflect = vec3(0.48, 0.76, 0.92);
         outgoingLight = mix(outgoingLight, skyReflect, fresnel * 0.42);
         vec3 halfVec = normalize(uSunDir + viewDirW);
         float sunSparkle = pow(max(dot(worldRippleN, halfVec), 0.0), 96.0);
         outgoingLight += vec3(1.0, 0.92, 0.72) * sunSparkle * 0.65;
         #include <opaque_fragment>`
      );
  };

  return { mat, uniforms };
}

/**
 * Injects gentle procedural wind sway into instanced or static foliage canopy materials.
 */
function applyFoliageWindShader(forest, windUniform) {
  const candidates = forest.foliageMats?.length
    ? forest.foliageMats
    : (forest.mats || []).filter((m) => m?.userData?.isFoliage);

  candidates.forEach((mat) => {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uWindTime = windUniform;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
           uniform float uWindTime;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           #ifdef USE_INSTANCING
             vec4 instOrigin = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
             float wPhase = instOrigin.x * 0.34 + instOrigin.z * 0.28;
           #else
             float wPhase = position.x * 0.34 + position.z * 0.28;
           #endif
           float swayMask = clamp(position.y * 0.65, 0.0, 1.0);
           transformed.x += sin(uWindTime * 1.3 + wPhase) * 0.048 * swayMask;
           transformed.z += cos(uWindTime * 1.05 + wPhase * 1.25) * 0.036 * swayMask;`
        );
    };
    mat.needsUpdate = true;
  });
}

/**
 * Soft radial-falloff target halo beam + dual concentric ground rings that highlight an enclosure
 * without washing out the sculpted 3D animals or terrain below.
 */
function createTargetBeaconGroup() {
  const group = new THREE.Group();
  group.visible = false;

  const uniforms = { uPulse: { value: 1.0 } };
  const pillarGeo = new THREE.CylinderGeometry(0.18, 0.88, 9.2, 24, 1, true);
  const pillarMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vViewNormal;
      varying vec3 vViewPos;
      void main() {
        vUv = uv;
        vViewNormal = normalize(normalMatrix * normal);
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vViewPos = mvPos.xyz;
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uPulse;
      varying vec2 vUv;
      varying vec3 vViewNormal;
      varying vec3 vViewPos;
      void main() {
        float radial = pow(abs(dot(normalize(vViewNormal), normalize(-vViewPos))), 1.55);
        float vert = smoothstep(0.0, 0.14, vUv.y) * pow(1.0 - vUv.y, 2.1);
        vec3 col = mix(vec3(0.98, 0.78, 0.32), vec3(0.20, 0.84, 0.58), vUv.y);
        gl_FragColor = vec4(col, radial * vert * uPulse * 0.34);
      }
    `,
  });
  const pillar = new THREE.Mesh(pillarGeo, pillarMat);
  pillar.position.y = 4.6;
  group.add(pillar);

  const pulseRingGeo = new THREE.RingGeometry(1.05, 1.38, 32);
  pulseRingGeo.rotateX(-Math.PI / 2);
  const pulseRingMat = new THREE.MeshBasicMaterial({
    color: '#34d399',
    transparent: true,
    opacity: 0.72,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const pulseRing = new THREE.Mesh(pulseRingGeo, pulseRingMat);
  pulseRing.position.y = 0.2;
  group.add(pulseRing);

  const outerRingGeo = new THREE.RingGeometry(1.55, 1.72, 32);
  outerRingGeo.rotateX(-Math.PI / 2);
  const outerRingMat = new THREE.MeshBasicMaterial({
    color: '#fbbf24',
    transparent: true,
    opacity: 0.42,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const outerRing = new THREE.Mesh(outerRingGeo, outerRingMat);
  outerRing.position.y = 0.18;
  group.add(outerRing);

  return {
    group,
    uniforms,
    pulseRing,
    outerRing,
    geos: [pillarGeo, pulseRingGeo, outerRingGeo],
    mats: [pillarMat, pulseRingMat, outerRingMat],
  };
}

/**
 * ThreeZooMap - Real-World GIS-Grounded 3D Architectural Diorama of Nandankanan Zoological Park
 */
export default function ThreeZooMap({
  markers = [],
  activeMarker,
  onSelectMarker,
  selectedCategory = 'all',
  onOpenLiveCam,
  isolateMarkerId = null,
  focusTrigger = 0,
  onResetIsolate,
  isFullscreen = false,
  isExpanded = false,
}) {
  const mountWrapRef = useRef(null);
  const mountRef = useRef(null);
  const sceneRef = useRef(null);
  const cameraRef = useRef(null);
  const rendererRef = useRef(null);
  const controlsRef = useRef(null);
  const islandGroupRef = useRef(null);
  const beaconGroupRef = useRef(null);
  const animFrameRef = useRef(null);
  const pointerDownRef = useRef({ x: 0, y: 0 });
  const forceProjectionRef = useRef(false);
  const onResetIsolateRef = useRef(onResetIsolate);
  onResetIsolateRef.current = onResetIsolate;

  // Build world geo context once (stable reference for terrain elevation & marker projection)
  const geoCtx = useMemo(() => zoo3D.buildWorldGeoContext(), []);

  const [pinPositions, setPinPositions] = useState([]);
  const [landmarkPositions, setLandmarkPositions] = useState([]);
  const [showLandmarks, setShowLandmarks] = useState(true);
  const showLandmarksRef = useRef(true);
  useEffect(() => {
    showLandmarksRef.current = showLandmarks;
    forceProjectionRef.current = true;
  }, [showLandmarks]);

  const [cameraHeading, setCameraHeading] = useState(0);
  const [is3DMode, setIs3DMode] = useState(true);
  const [isAutoRotate, setIsAutoRotate] = useState(false);
  const isAutoRotateRef = useRef(false);
  const [gestureHint, setGestureHint] = useState(null);
  const gestureHintTimerRef = useRef(null);

  const flashGestureHint = useCallback((msg) => {
    setGestureHint(msg);
    if (gestureHintTimerRef.current) clearTimeout(gestureHintTimerRef.current);
    gestureHintTimerRef.current = setTimeout(() => {
      setGestureHint(null);
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (gestureHintTimerRef.current) clearTimeout(gestureHintTimerRef.current);
    };
  }, []);

  useEffect(() => {
    isAutoRotateRef.current = isAutoRotate;
    if (controlsRef.current) {
      controlsRef.current.autoRotate = isAutoRotate;
      controlsRef.current.autoRotateSpeed = 1.4;
    }
  }, [isAutoRotate]);

  const isolateMarkerIdRef = useRef(isolateMarkerId);
  const activeMarkerRef = useRef(activeMarker);
  const isFullscreenRef = useRef(isFullscreen);
  const selectedCategoryRef = useRef(selectedCategory);

  useEffect(() => {
    isolateMarkerIdRef.current = isolateMarkerId;
    activeMarkerRef.current = activeMarker;
    isFullscreenRef.current = isFullscreen;
    selectedCategoryRef.current = selectedCategory;
    forceProjectionRef.current = true;
  }, [isolateMarkerId, activeMarker, isFullscreen, selectedCategory]);

  // Convert real GPS (longitude, latitude) -> Three.js 3D world [x, y, z]
  const get3DCoords = useCallback(
    (marker) => {
      if (!marker) return { x: 0, y: 0, z: 0 };
      const lon = marker.longitude !== undefined ? Number(marker.longitude) : 85.8165;
      const lat = marker.latitude !== undefined ? Number(marker.latitude) : 20.3984;
      const { x, z } = lonLatToWorld(lon, lat);
      const y = geoCtx.getElevation(x, z);
      return { x, y, z };
    },
    [geoCtx]
  );

  // Cinematic 3D "Fly-To" camera swoop to selected animal enclosure
  const flyToAnimal = useCallback(
    (marker, tightZoom = false) => {
      if (!marker || !controlsRef.current || !cameraRef.current) return;
      const { x, y, z } = get3DCoords(marker);
      const controls = controlsRef.current;
      const camera = cameraRef.current;

      const isTight = tightZoom || Boolean(isolateMarkerIdRef.current) || Boolean(marker._isolate);
      const dist = isTight ? 17 : 25;

      let currentHeadingRad = 0;
      const dx = camera.position.x - controls.target.x;
      const dz = camera.position.z - controls.target.z;
      if (Math.hypot(dx, dz) > 0.1) {
        currentHeadingRad = Math.atan2(dx, dz);
      }

      const targetCamX = x + Math.sin(currentHeadingRad) * (dist * 0.72);
      const targetCamY = Math.max(y + (isTight ? 10.5 : 16.5), 6.0);
      const targetCamZ = z + Math.cos(currentHeadingRad) * (dist * 0.72);

      controls.minDistance = 8;
      controls.enabled = false;

      gsap.killTweensOf(camera.position);
      gsap.killTweensOf(controls.target);

      const animState = {
        camX: camera.position.x,
        camY: camera.position.y,
        camZ: camera.position.z,
        tarX: controls.target.x,
        tarY: controls.target.y,
        tarZ: controls.target.z,
      };

      gsap.to(animState, {
        camX: targetCamX,
        camY: targetCamY,
        camZ: targetCamZ,
        tarX: x,
        tarY: y + 0.6,
        tarZ: z,
        duration: 0.85,
        ease: 'power2.inOut',
        onUpdate: () => {
          camera.position.set(animState.camX, animState.camY, animState.camZ);
          controls.target.set(animState.tarX, animState.tarY, animState.tarZ);
          camera.lookAt(controls.target);
          forceProjectionRef.current = true;
        },
        onComplete: () => {
          camera.position.set(targetCamX, targetCamY, targetCamZ);
          controls.target.set(x, y + 0.6, z);
          controls.enabled = true;
          controls.update();
          forceProjectionRef.current = true;
        },
      });
    },
    [get3DCoords]
  );

  const toggleAutoRotate = useCallback(() => {
    setIsAutoRotate((prev) => {
      const next = !prev;
      isAutoRotateRef.current = next;
      if (controlsRef.current) {
        controlsRef.current.autoRotate = next;
        controlsRef.current.autoRotateSpeed = 1.4;
      }
      return next;
    });
  }, []);

  const getOverviewPose = useCallback((aspect = 1.6) => {
    const safeAspect = Math.max(aspect || 1.6, 0.52);
    const portraitScale = safeAspect < 1.15 ? THREE.MathUtils.clamp(1.22 / safeAspect, 1.05, 1.72) : 1;
    return {
      camX: 0,
      camY: 58 * portraitScale,
      camZ: 78 * portraitScale,
      tarX: 0,
      tarY: -1.2,
      tarZ: 0,
      maxDist: Math.max(135, Math.ceil(115 * portraitScale)),
    };
  }, []);

  // Reset camera to full-sanctuary overview framing (zero corner clipping!)
  const resetToFrontView = useCallback((smooth = true) => {
    if (!controlsRef.current || !cameraRef.current) return;
    const controls = controlsRef.current;
    const camera = cameraRef.current;

    const { camX: targetCamX, camY: targetCamY, camZ: targetCamZ, tarX: targetTarX, tarY: targetTarY, tarZ: targetTarZ, maxDist } =
      getOverviewPose(camera.aspect || 1.6);

    setIsAutoRotate(false);
    isAutoRotateRef.current = false;
    controls.autoRotate = false;

    if (!smooth) {
      camera.position.set(targetCamX, targetCamY, targetCamZ);
      controls.target.set(targetTarX, targetTarY, targetTarZ);
      controls.minDistance = 12;
      controls.maxDistance = maxDist;
      controls.update();
      forceProjectionRef.current = true;
      return;
    }

    controls.enabled = false;
    gsap.killTweensOf(camera.position);
    gsap.killTweensOf(controls.target);

    const animState = {
      camX: camera.position.x,
      camY: camera.position.y,
      camZ: camera.position.z,
      tarX: controls.target.x,
      tarY: controls.target.y,
      tarZ: controls.target.z,
    };

    gsap.to(animState, {
      camX: targetCamX,
      camY: targetCamY,
      camZ: targetCamZ,
      tarX: targetTarX,
      tarY: targetTarY,
      tarZ: targetTarZ,
      duration: 0.85,
      ease: 'power2.out',
      onUpdate: () => {
        camera.position.set(animState.camX, animState.camY, animState.camZ);
        controls.target.set(animState.tarX, animState.tarY, animState.tarZ);
        camera.lookAt(controls.target);
        forceProjectionRef.current = true;
      },
      onComplete: () => {
        camera.position.set(targetCamX, targetCamY, targetCamZ);
        controls.target.set(targetTarX, targetTarY, targetTarZ);
        controls.minDistance = 12;
        controls.maxDistance = maxDist;
        controls.enabled = true;
        controls.update();
        forceProjectionRef.current = true;
      },
    });
  }, [getOverviewPose]);

  const handleOverview = useCallback(() => {
    if (onResetIsolateRef.current) onResetIsolateRef.current();
    resetToFrontView(true);
  }, [resetToFrontView]);

  const handleOverviewRef = useRef(handleOverview);
  handleOverviewRef.current = handleOverview;

  const toggle2D3D = useCallback(() => {
    if (!controlsRef.current || !cameraRef.current) return;
    const controls = controlsRef.current;
    const camera = cameraRef.current;
    const tx = controls.target.x;
    const ty = controls.target.y;
    const tz = controls.target.z;

    const currentDist = camera.position.distanceTo(controls.target);
    const clampedDist = Math.max(45, Math.min(currentDist, 105));

    if (is3DMode) {
      gsap.to(camera.position, {
        x: tx,
        y: ty + clampedDist,
        z: tz + 0.1,
        duration: 0.7,
        ease: 'power2.inOut',
        onUpdate: () => {
          controls.update();
          forceProjectionRef.current = true;
        },
      });
      setIs3DMode(false);
    } else {
      gsap.to(camera.position, {
        x: tx,
        y: ty + clampedDist * 0.62,
        z: tz + clampedDist * 0.82,
        duration: 0.7,
        ease: 'power2.inOut',
        onUpdate: () => {
          controls.update();
          forceProjectionRef.current = true;
        },
      });
      setIs3DMode(true);
    }
  }, [is3DMode]);

  const resetNorth = useCallback(() => {
    if (!controlsRef.current || !cameraRef.current) return;
    const controls = controlsRef.current;
    const camera = cameraRef.current;

    const dx = camera.position.x - controls.target.x;
    const dz = camera.position.z - controls.target.z;
    const r = Math.hypot(dx, dz) || 0.1;
    const currentY = camera.position.y;

    gsap.killTweensOf(camera.position);
    gsap.to(camera.position, {
      x: controls.target.x,
      y: currentY,
      z: controls.target.z + r,
      duration: 0.55,
      ease: 'power2.out',
      onUpdate: () => {
        controls.update();
        forceProjectionRef.current = true;
      },
    });
  }, []);

  const handleTilt = useCallback((deltaPhi) => {
    if (!controlsRef.current || !cameraRef.current) return;
    const controls = controlsRef.current;
    const camera = cameraRef.current;
    const tx = controls.target.x;
    const ty = controls.target.y;
    const tz = controls.target.z;

    const dx = camera.position.x - tx;
    const dy = camera.position.y - ty;
    const dz = camera.position.z - tz;
    const r = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const phi = Math.acos(Math.max(-1, Math.min(1, dy / r)));
    const targetPhi = Math.max(0.18, Math.min(phi + deltaPhi, Math.PI * 0.41));
    const theta = Math.atan2(dx, dz);

    gsap.to(camera.position, {
      x: tx + r * Math.sin(targetPhi) * Math.sin(theta),
      y: ty + r * Math.cos(targetPhi),
      z: tz + r * Math.sin(targetPhi) * Math.cos(theta),
      duration: 0.35,
      ease: 'power2.out',
      onUpdate: () => {
        controls.update();
        forceProjectionRef.current = true;
      },
    });
  }, []);

  const handleRotate = useCallback((direction = 1) => {
    if (!controlsRef.current || !cameraRef.current) return;
    const controls = controlsRef.current;
    const camera = cameraRef.current;
    const tx = controls.target.x;
    const tz = controls.target.z;

    const dx = camera.position.x - tx;
    const dz = camera.position.z - tz;
    const r = Math.hypot(dx, dz);
    const currentAngle = Math.atan2(dx, dz);
    const targetAngle = currentAngle + direction * (Math.PI / 4);

    gsap.to(camera.position, {
      x: tx + Math.sin(targetAngle) * r,
      z: tz + Math.cos(targetAngle) * r,
      duration: 0.35,
      ease: 'power2.out',
      onUpdate: () => {
        controls.update();
        forceProjectionRef.current = true;
      },
    });
  }, []);

  const handleZoom = useCallback((factor = 0.8) => {
    if (!controlsRef.current || !cameraRef.current) return;
    const controls = controlsRef.current;
    const camera = cameraRef.current;
    const offset = new THREE.Vector3().subVectors(camera.position, controls.target);
    offset.multiplyScalar(factor);
    const nextDist = offset.length();
    if (nextDist < 16 || nextDist > 135) return;

    const targetPos = new THREE.Vector3().copy(controls.target).add(offset);
    gsap.to(camera.position, {
      x: targetPos.x,
      y: targetPos.y,
      z: targetPos.z,
      duration: 0.35,
      ease: 'power2.out',
      onUpdate: () => {
        controls.update();
        forceProjectionRef.current = true;
      },
    });
  }, []);

  // Update animated 3D Light Beacon whenever activeMarker or focusTrigger changes
  useEffect(() => {
    if (!beaconGroupRef.current) return;
    const beacon = beaconGroupRef.current;

    if (!activeMarker) {
      beacon.visible = false;
      return;
    }

    const { x, y, z } = get3DCoords(activeMarker);
    beacon.position.set(x, y, z);
    beacon.visible = true;

    const isTight = Boolean(isolateMarkerId) || Boolean(activeMarker._isolate);
    flyToAnimal(activeMarker, isTight);
  }, [activeMarker, focusTrigger, isolateMarkerId, get3DCoords, flyToAnimal]);

  // Main Three.js Scene Initialization
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const rect = container.getBoundingClientRect();
    let curW = Math.max(container.clientWidth || rect.width || 800, 320);
    let curH = Math.max(container.clientHeight || rect.height || 580, 400);

    // 1. Scene & Atmospheric Sky Dome + Horizon Fog
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#23423a');
    scene.fog = new THREE.Fog(0xa8baa8, 175, 360);
    sceneRef.current = scene;

    const skyDome = createGoldenHourSkyDome(SUN_DIRECTION);
    scene.add(skyDome.mesh);

    // 2. Camera Setup: Elevated Architectural Panorama framing 100% of the Diorama (responsive on portrait mobile)
    const initPose = getOverviewPose(curW / curH);
    const camera = new THREE.PerspectiveCamera(42, curW / curH, 0.5, 650);
    camera.position.set(initPose.camX, initPose.camY, initPose.camZ);
    cameraRef.current = camera;

    // 3. WebGL Renderer (PCFShadowMap + tuned ACESFilmicToneMapping)
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    renderer.setSize(curW, curH, false);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    rendererRef.current = renderer;

    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.touchAction = 'none';
    container.appendChild(renderer.domElement);

    const envRT = createSanctuaryEnvMap(renderer, SUN_DIRECTION);
    scene.environment = envRT.texture;
    scene.environmentIntensity = 0.52;

    // 4. Orbit Controls (Mouse Drag Orbit/Pan, Touch Pinch/Orbit/Pan, Trackpad Pinch & 2-Finger Pan)
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enableZoom = false; // Enabled dynamically for touch pinch; wheel handled cleanly below
    controls.zoomSpeed = 0.9;
    controls.enableRotate = true;
    controls.rotateSpeed = 0.85;
    controls.enablePan = true;
    controls.screenSpacePanning = true;
    controls.panSpeed = 1.0;
    controls.minDistance = 12;
    controls.maxDistance = initPose.maxDist;
    controls.maxPolarAngle = Math.PI * 0.44;
    controls.minPolarAngle = 0.14;
    controls.target.set(0, -1.2, 0);
    controls.touches = {
      ONE: THREE.TOUCH.ROTATE,
      TWO: THREE.TOUCH.DOLLY_PAN,
    };
    controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.PAN,
    };
    controls.autoRotate = isAutoRotateRef.current;
    controls.autoRotateSpeed = 1.4;
    controls.update();
    controlsRef.current = controls;

    const domEl = renderer.domElement;

    // Enable OrbitControls native two-finger pinch-to-zoom on touchscreens without stealing desktop wheel scroll
    const onCanvasPointerDown = (e) => {
      if (controlsRef.current) {
        controlsRef.current.enableZoom = e.pointerType === 'touch';
      }
    };
    domEl.addEventListener('pointerdown', onCanvasPointerDown, { capture: true });

    const onCanvasWheel = (e) => {
      const ctrl = controlsRef.current;
      const cam = cameraRef.current;
      if (!ctrl || !cam) return;

      // Ensure desktop wheel never triggers OrbitControls' built-in wheel dolly after a touch gesture
      ctrl.enableZoom = false;

      const isPinchOrCtrl = e.ctrlKey || e.metaKey;
      const isShiftPan = e.shiftKey && Math.abs(e.deltaY) > 0;
      const isTrackpadSwipePan = Math.abs(e.deltaX) > 1.5;

      // 1. Pinch-to-Zoom (trackpad), Ctrl+Scroll, or vertical Wheel in Fullscreen mode
      if (isPinchOrCtrl || (isFullscreenRef.current && !isTrackpadSwipePan && !isShiftPan)) {
        e.preventDefault();
        e.stopPropagation();
        const zoomSensitivity = isPinchOrCtrl ? 0.007 : 0.0022;
        const rawFactor = 1 + e.deltaY * zoomSensitivity;
        const factor = Math.min(Math.max(rawFactor, 0.8), 1.25);
        const offset = new THREE.Vector3().subVectors(cam.position, ctrl.target);
        offset.multiplyScalar(factor);
        const clampedDist = THREE.MathUtils.clamp(offset.length(), ctrl.minDistance, ctrl.maxDistance);
        offset.setLength(clampedDist);
        cam.position.copy(ctrl.target).add(offset);
        ctrl.update();
        needsUiUpdate = true;
        return;
      }

      // 2. 2-Finger Trackpad Pan (horizontal + diagonal/vertical delta) or Shift+Scroll Pan
      if (isTrackpadSwipePan || isShiftPan) {
        e.preventDefault();
        e.stopPropagation();
        const currentDist = cam.position.distanceTo(ctrl.target);
        const panSensitivity = Math.max(0.025, (currentDist / 550) * 0.65);

        const vRight = new THREE.Vector3();
        vRight.crossVectors(cam.up, cam.getWorldDirection(new THREE.Vector3()).negate()).normalize();

        const vForward = new THREE.Vector3();
        cam.getWorldDirection(vForward);
        vForward.y = 0;
        if (vForward.lengthSq() > 1e-6) vForward.normalize();

        const moveX = (isShiftPan && Math.abs(e.deltaX) <= 1.5 ? e.deltaY : e.deltaX) * panSensitivity;
        const moveZ = (isShiftPan ? 0 : e.deltaY) * panSensitivity;

        const panOffset = new THREE.Vector3()
          .addScaledVector(vRight, moveX)
          .addScaledVector(vForward, -moveZ);

        ctrl.target.add(panOffset);
        cam.position.add(panOffset);
        clampTargetWithCamera(ctrl, cam);
        ctrl.update();
        needsUiUpdate = true;
        return;
      }

      // 3. Unmodified vertical scroll on inline view -> let page scroll cleanly & flash gesture hint
      flashGestureHint('Hold Ctrl + Scroll (or Pinch) to Zoom • Drag to Rotate • Right-Drag to Pan');
    };

    domEl.addEventListener('wheel', onCanvasWheel, { passive: false, capture: true });

    const onCanvasDblClick = () => handleZoom(0.75);
    domEl.addEventListener('dblclick', onCanvasDblClick);

    const handleResetView = () => {
      setTimeout(() => resetToFrontView(true), 50);
    };
    window.addEventListener('start-zoo-map-orbit', handleResetView);
    window.addEventListener('reset-zoo-map-view', handleResetView);

    // 5. Golden-Hour Sanctuary Key Sunlight + Sky Hemisphere + Cool Rim Fill
    const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x244a2a, 1.05);
    scene.add(hemiLight);

    const sunLight = new THREE.DirectionalLight(0xfff1d6, 2.25);
    sunLight.position.set(56, 72, 46);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.width = 2048;
    sunLight.shadow.mapSize.height = 2048;
    sunLight.shadow.camera.near = 12;
    sunLight.shadow.camera.far = 195;
    sunLight.shadow.camera.left = -64;
    sunLight.shadow.camera.right = 64;
    sunLight.shadow.camera.top = 44;
    sunLight.shadow.camera.bottom = -44;
    sunLight.shadow.bias = -0.0004;
    sunLight.shadow.normalBias = 0.035;
    sunLight.shadow.radius = 2.6;
    scene.add(sunLight);

    const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.58);
    rimLight.position.set(-55, 38, -42);
    scene.add(rimLight);

    // 6. Diorama Group
    const islandGroup = new THREE.Group();
    scene.add(islandGroup);
    islandGroupRef.current = islandGroup;

    // 7. High-Resolution Sculpted Terrain (192x112 + Bump & Roughness Maps)
    const segX = 192;
    const segZ = 112;
    const terrainGeo = new THREE.PlaneGeometry(DIORAMA_SIZE.width, DIORAMA_SIZE.depth, segX, segZ);
    terrainGeo.rotateX(-Math.PI / 2);

    const posAttr = terrainGeo.attributes.position;
    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vz = posAttr.getZ(i);
      posAttr.setY(i, geoCtx.getElevation(vx, vz));
    }
    terrainGeo.computeVertexNormals();

    const terrainMaps =
      typeof zoo3D.createSanctuaryTerrainMaps === 'function'
        ? zoo3D.createSanctuaryTerrainMaps(geoCtx)
        : { map: zoo3D.createSanctuaryTerrainTexture(geoCtx) };

    const terrainMat = new THREE.MeshStandardMaterial({
      map: terrainMaps.map,
      bumpMap: terrainMaps.bumpMap || null,
      bumpScale: 0.35,
      roughnessMap: terrainMaps.roughnessMap || null,
      roughness: terrainMaps.roughnessMap ? 1.0 : 0.94,
      metalness: 0.0,
      envMapIntensity: 0.24,
    });
    const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
    terrainMesh.receiveShadow = true;
    islandGroup.add(terrainMesh);

    // 8. Flush Rectangular Geological Cutaway Plinth (1:1 perimeter edge alignment)
    const plinth = zoo3D.createFlushDioramaPlinth(
      DIORAMA_SIZE.width,
      DIORAMA_SIZE.depth,
      geoCtx.getElevation,
      segX,
      segZ
    );
    islandGroup.add(plinth.group);

    // 9. Soft Under-Diorama Ground Drop Shadow
    const shadowCanvas = document.createElement('canvas');
    shadowCanvas.width = 512;
    shadowCanvas.height = 256;
    const sCtx = shadowCanvas.getContext('2d');
    const sGrad = sCtx.createRadialGradient(256, 128, 20, 256, 128, 240);
    sGrad.addColorStop(0, 'rgba(6, 18, 12, 0.65)');
    sGrad.addColorStop(0.6, 'rgba(6, 18, 12, 0.28)');
    sGrad.addColorStop(1, 'rgba(6, 18, 12, 0)');
    sCtx.fillStyle = sGrad;
    sCtx.fillRect(0, 0, 512, 256);

    const shadowTexture = new THREE.CanvasTexture(shadowCanvas);
    const shadowGeo = new THREE.PlaneGeometry(DIORAMA_SIZE.width * 1.24, DIORAMA_SIZE.depth * 1.24);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.MeshBasicMaterial({
      map: shadowTexture,
      transparent: true,
      opacity: 0.48,
      depthWrite: false,
    });
    const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
    shadowMesh.position.y = -5.95;
    scene.add(shadowMesh);

    // 10. Real 82-pt Carved Kanjia Lake with Fresnel & Ripple Specular Water Shader
    const lake = zoo3D.createShapedKanjiaLake(geoCtx.lakePoly);
    const enhancedWater = createEnhancedLakeMaterial(lake, SUN_DIRECTION);
    lake.waterMesh.material = enhancedWater.mat;
    lake.waterMesh.receiveShadow = true;
    islandGroup.add(lake.waterMesh);

    // 11. Extruded Terrain-Hugging Internal Zoo Roads, Safari Trails & Toy Train Track
    const roads = zoo3D.buildRoadAndRailwayMeshes(geoCtx);
    islandGroup.add(roads.group);

    // 12. Authentic Nandankanan Architecture, Sculpted Habitats & Moving Vehicles
    const arch = zoo3D.buildSanctuaryArchitecture(geoCtx);
    islandGroup.add(arch.group);

    // 13. Tropical Forest Canopy, Palms & Granite Boulders + Subtle Wind Sway
    const forest = zoo3D.buildInstancedForest(geoCtx, DIORAMA_SIZE.width, DIORAMA_SIZE.depth);
    const windUniform = { value: 0 };
    applyFoliageWindShader(forest, windUniform);
    islandGroup.add(forest.group);

    // 14. Subtle Habitat Locator Rings (low-profile bronze-gold so sculpted animals/pools stand out)
    const markerRingGeo = new THREE.RingGeometry(1.05, 1.2, 32);
    markerRingGeo.rotateX(-Math.PI / 2);
    const markerRingMat = new THREE.MeshBasicMaterial({
      color: '#c8a96b',
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
    });
    markers.forEach((m) => {
      const p = get3DCoords(m);
      const ring = new THREE.Mesh(markerRingGeo, markerRingMat);
      ring.position.set(p.x, p.y + 0.08, p.z);
      islandGroup.add(ring);
    });

    // 15. Soft Radial Target Light Beacon
    const beacon = createTargetBeaconGroup();
    islandGroup.add(beacon.group);
    beaconGroupRef.current = beacon.group;

    // 16. Event-Driven Projection + Three.Timer Animation Loop (Zero Deprecation Warnings)
    const timer = new THREE.Timer();
    timer.connect(document);

    let needsUiUpdate = true;
    let isMapVisible = true;
    let lastUiUpdate = 0;

    const onControlsChange = () => {
      needsUiUpdate = true;
    };
    controls.addEventListener('change', onControlsChange);

    const updateProjection = (force = false) => {
      const now = performance.now();
      if (!force && now - lastUiUpdate < 50) return;
      lastUiUpdate = now;
      needsUiUpdate = false;
      forceProjectionRef.current = false;

      const camPos = camera.position;
      const targetPos = controls.target;
      const dx = camPos.x - targetPos.x;
      const dz = camPos.z - targetPos.z;
      const headingRad = Math.atan2(dx, dz);
      const headingDeg = Math.round(((headingRad * 180) / Math.PI + 360) % 360 * 10) / 10;
      setCameraHeading((prev) => (Math.abs(prev - headingDeg) > 0.5 ? headingDeg : prev));

      const w = curW;
      const h = curH;
      const avoidRects = getHudAvoidRects(
        w,
        h,
        isFullscreenRef.current,
        Boolean(activeMarkerRef.current),
        Boolean(isolateMarkerIdRef.current)
      );

      // Project Animal Markers + Resolve Collisions & HUD Avoidance
      const projected = markers
        .filter((m) => {
          if (isolateMarkerIdRef.current !== null && isolateMarkerIdRef.current !== undefined) {
            return m.id === isolateMarkerIdRef.current || m.animal_slug === isolateMarkerIdRef.current;
          }
          return selectedCategoryRef.current === 'all' || m.category === selectedCategoryRef.current;
        })
        .map((m) => {
          const coords = get3DCoords(m);
          const worldVec = new THREE.Vector3(coords.x, coords.y + 1.0, coords.z);
          islandGroup.localToWorld(worldVec);
          const distToCam = worldVec.distanceTo(camera.position);
          const v = worldVec.clone().project(camera);

          const isBehind = v.z > 1;
          const sx = (v.x * 0.5 + 0.5) * w;
          const sy = (-v.y * 0.5 + 0.5) * h;
          const inViewport = !isBehind && sx >= -20 && sx <= w + 20 && sy >= -20 && sy <= h + 20;

          return {
            id: m.id,
            marker: m,
            screenX: sx,
            screenY: sy,
            isVisible: inViewport,
            zIndex: Math.round(500 - distToCam),
          };
        });

      const resolvedPins = resolvePinOverlaps(projected, w, h, avoidRects);
      setPinPositions(resolvedPins);

      // Project Key Architectural Landmarks (suppressed when colliding with pins or HUD)
      if (showLandmarksRef.current) {
        const lmProj = geoCtx.landmarks.map((lm) => {
          const ly = geoCtx.getElevation(lm.world.x, lm.world.z);
          const worldVec = new THREE.Vector3(lm.world.x, ly + 2.2, lm.world.z);
          islandGroup.localToWorld(worldVec);
          const v = worldVec.clone().project(camera);
          const sx = (v.x * 0.5 + 0.5) * w;
          const sy = (-v.y * 0.5 + 0.5) * h;
          const isVisible = v.z <= 1 && sx >= 40 && sx <= w - 40 && sy >= 40 && sy <= h - 65;
          return {
            id: lm.id,
            name: lm.name,
            badge: lm.badge,
            screenX: sx,
            screenY: sy,
            isVisible,
          };
        });
        setLandmarkPositions(filterNonCollidingLandmarks(lmProj, resolvedPins, w, h, avoidRects));
      } else {
        setLandmarkPositions([]);
      }
    };

    const tempVec = new THREE.Vector3();
    const tempTangent = new THREE.Vector3();
    const wrapUnit = (val) => {
      if (!Number.isFinite(val)) return 0;
      const wrapped = ((val % 1) + 1) % 1;
      return Math.min(0.999999, Math.max(0, wrapped));
    };

    const updateVehiclesAtTime = (t) => {
      // Boats gently bobbing on Kanjia Lake
      arch.boats?.forEach((b) => {
        const baseY = b.baseY !== undefined ? b.baseY : -0.24;
        b.mesh.position.y = baseY + Math.sin(t * 1.35 + b.phase) * 0.036;
        b.mesh.rotation.z = Math.sin(t * 1.1 + b.phase) * 0.042;
        b.mesh.rotation.x = Math.cos(t * 0.85 + b.phase) * 0.022;
      });

      // Aerial Ropeway Gondolas gliding continuously over Kanjia Lake
      if (arch.ropewayCurve && arch.gondolas?.length > 0) {
        arch.gondolas.forEach((g, idx) => {
          let u = wrapUnit(t * 0.036 + g.tOffset);
          if (g.dir < 0) u = wrapUnit(1 - u);
          arch.ropewayCurve.getPointAt(u, tempVec);
          g.mesh.position.set(tempVec.x + g.laneX, tempVec.y, tempVec.z);
          g.mesh.rotation.z = Math.sin(t * 1.6 + idx * 1.7) * 0.038;
        });
      }

      // 3-Coach Eco Toy Train cruising along its 1.65 km scenic loop
      if (arch.trainCurve && arch.trainCoaches?.length > 0) {
        arch.trainCoaches.forEach((c) => {
          const u = wrapUnit(t * 0.042 - c.lag);
          arch.trainCurve.getPointAt(u, tempVec);
          arch.trainCurve.getTangentAt(u, tempTangent);
          c.mesh.position.copy(tempVec);
          c.mesh.lookAt(tempVec.x + tempTangent.x, tempVec.y + tempTangent.y, tempVec.z + tempTangent.z);
        });
      }
    };

    const animate = (timestamp) => {
      animFrameRef.current = requestAnimationFrame(animate);
      if (!isMapVisible) return;

      timer.update(timestamp);
      const t = Math.max(0, timer.getElapsed());

      // Atmospheric sky drift, water ripples & wind sway
      skyDome.uniforms.uTime.value = t;
      enhancedWater.uniforms.uTime.value = t;
      windUniform.value = t;
      if (lake.waterTex) {
        lake.waterTex.offset.x = t * 0.011;
        lake.waterTex.offset.y = t * 0.007;
      }
      if (lake.waterNormalTex) {
        lake.waterNormalTex.offset.x = -t * 0.009;
        lake.waterNormalTex.offset.y = t * 0.012;
      }

      updateVehiclesAtTime(t);

      // Rotating Ropeway sheave wheels, bobbing birds & breathing miniature wildlife
      if (typeof arch.updateAnimations === 'function') {
        arch.updateAnimations(t);
      } else if (Array.isArray(arch.wildlifeAnimations)) {
        arch.wildlifeAnimations.forEach((anim) => {
          if (typeof anim?.update === 'function') {
            anim.update(t);
          }
        });
      }

      // Target beacon subtle pulse
      if (beacon.group.visible) {
        const pulse = 0.88 + Math.sin(t * 3.0) * 0.12;
        beacon.uniforms.uPulse.value = pulse;
        const sc = 1 + Math.sin(t * 3.2) * 0.12;
        beacon.pulseRing.scale.set(sc, 1, sc);
        beacon.outerRing.scale.set(1.04 - Math.sin(t * 3.2) * 0.06, 1, 1.04 - Math.sin(t * 3.2) * 0.06);
      }

      if (controls.autoRotate || controls.enableDamping) {
        const moved = controls.update();
        if (moved) needsUiUpdate = true;
      }

      if (forceProjectionRef.current) {
        updateProjection(true);
      } else if (needsUiUpdate) {
        updateProjection(false);
      }

      renderer.render(scene, camera);
    };

    updateVehiclesAtTime(0);
    updateProjection(true);
    renderer.render(scene, camera);
    animFrameRef.current = requestAnimationFrame(animate);

    // Pause WebGL render when off-screen so page scroll stays 60 FPS
    const visibilityObserver = new IntersectionObserver(
      ([entry]) => {
        isMapVisible = entry.isIntersecting;
      },
      { threshold: 0.02 }
    );
    visibilityObserver.observe(container);

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const newW = Math.round(entry.contentRect.width);
        const newH = Math.round(entry.contentRect.height);
        if (newW > 100 && newH > 100) {
          curW = newW;
          curH = newH;
          camera.aspect = newW / newH;
          camera.updateProjectionMatrix();
          renderer.setSize(newW, newH, false);
          controls.maxDistance = getOverviewPose(newW / newH).maxDist;
          forceProjectionRef.current = true;
        }
      }
    });
    resizeObserver.observe(container);

    return () => {
      timer.dispose();
      window.removeEventListener('start-zoo-map-orbit', handleResetView);
      window.removeEventListener('reset-zoo-map-view', handleResetView);
      visibilityObserver.disconnect();
      controls.removeEventListener('change', onControlsChange);
      resizeObserver.disconnect();
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      if (renderer.domElement) {
        renderer.domElement.removeEventListener('pointerdown', onCanvasPointerDown, { capture: true });
        renderer.domElement.removeEventListener('wheel', onCanvasWheel, { capture: true });
        renderer.domElement.removeEventListener('dblclick', onCanvasDblClick);
        if (container.contains(renderer.domElement)) {
          container.removeChild(renderer.domElement);
        }
      }
      envRT.dispose();
      renderer.dispose();
      skyDome.geo.dispose();
      skyDome.mat.dispose();
      terrainGeo.dispose();
      terrainMat.dispose();
      terrainMaps.map?.dispose();
      terrainMaps.bumpMap?.dispose();
      terrainMaps.roughnessMap?.dispose();
      shadowGeo.dispose();
      shadowMat.dispose();
      shadowTexture.dispose();
      lake.waterGeo?.dispose();
      lake.waterMat?.dispose();
      enhancedWater.mat.dispose();
      lake.waterTex?.dispose();
      lake.waterNormalTex?.dispose();
      markerRingGeo.dispose();
      markerRingMat.dispose();
      beacon.geos.forEach((g) => g.dispose());
      beacon.mats.forEach((m) => m.dispose());
      plinth.geometries?.forEach((g) => g.dispose());
      plinth.materials?.forEach((m) => m.dispose());
      plinth.textures?.forEach((t) => t.dispose());
      roads.geos?.forEach((g) => g.dispose());
      roads.mats?.forEach((m) => m.dispose());
      roads.texs?.forEach((t) => t.dispose());
      arch.geos?.forEach((g) => g.dispose());
      arch.mats?.forEach((m) => m.dispose());
      arch.texs?.forEach((t) => t.dispose());
      forest.geos?.forEach((g) => g.dispose());
      forest.mats?.forEach((m) => m.dispose());
      forest.texs?.forEach((t) => t.dispose());
      scene.clear();
    };
  }, [geoCtx, markers, get3DCoords, handleZoom, resetToFrontView, flashGestureHint, getOverviewPose]);

  const animalBio = activeMarker
    ? INITIAL_ANIMALS.find(
        (a) =>
          a.slug === activeMarker.animal_slug ||
          a.name.toLowerCase() === (activeMarker.animal_name || activeMarker.title).toLowerCase()
      )
    : null;

  return (
    <div
      ref={mountWrapRef}
      className={`relative w-full overflow-hidden bg-[#162f26] transition-all duration-300 ${
        isFullscreen
          ? 'h-screen rounded-none border-0 shadow-none'
          : isExpanded
            ? 'h-[600px] sm:h-[680px] md:h-[750px] lg:h-[820px] rounded-2xl border border-gold-500/40 shadow-2xl'
            : 'h-[520px] sm:h-[580px] md:h-[640px] lg:h-[700px] xl:h-[740px] rounded-2xl border border-gold-500/40 shadow-2xl'
      }`}
    >
      {/* 3D WebGL Canvas Mount */}
      <div
        ref={mountRef}
        onPointerDown={(e) => {
          pointerDownRef.current = { x: e.clientX, y: e.clientY };
        }}
        onClick={(e) => {
          e.stopPropagation();
          const dist = Math.hypot(
            e.clientX - pointerDownRef.current.x,
            e.clientY - pointerDownRef.current.y
          );
          if (dist < 6 && (activeMarker || isolateMarkerId)) {
            handleOverview();
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('reset-zoo-map-view'));
            }
          }
        }}
        className="w-full h-full cursor-grab active:cursor-grabbing touch-none"
      />

      {/* TOP SPECIES IDENTIFICATION HUD BANNER */}
      {activeMarker && (
        <div
          className={`absolute ${
            isFullscreen ? 'top-[72px]' : 'top-4'
          } left-4 max-w-[calc(100%-150px)] sm:max-w-[calc(100%-220px)] z-20 pointer-events-none flex flex-col gap-1.5 animate-fadeIn`}
        >
          <div className="inline-flex flex-wrap sm:flex-nowrap items-center gap-2 sm:gap-2.5 px-3.5 sm:px-4 py-2 rounded-2xl bg-[#071D12]/95 backdrop-blur-xl border border-gold-500/40 shadow-2xl pointer-events-auto self-start max-w-full">
            <div className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 text-[10px] font-mono font-bold tracking-widest shrink-0 uppercase">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
              <span>TARGET LOCKED</span>
            </div>

            <div
              onClick={() => onOpenLiveCam && onOpenLiveCam(activeMarker)}
              className="flex items-baseline gap-2 truncate cursor-pointer hover:text-gold-300 transition-colors pointer-events-auto"
              title="Click to view live stream"
            >
              <span className="text-sm sm:text-base font-display font-black text-ivory-50 tracking-wide truncate">
                {activeMarker.animal_name || activeMarker.title}
              </span>
              {(animalBio?.scientific_name || activeMarker.scientific_name) && (
                <span className="text-xs text-gold-300/80 italic font-serif hidden md:inline truncate">
                  ({animalBio?.scientific_name || activeMarker.scientific_name})
                </span>
              )}
            </div>

            {onOpenLiveCam && (
              <button
                onClick={() => onOpenLiveCam(activeMarker)}
                className="ml-auto px-2.5 py-1 rounded-lg bg-red-600/90 hover:bg-red-500 text-white text-[10px] font-bold uppercase tracking-wider flex items-center gap-1 shadow-md transition-all shrink-0 pointer-events-auto cursor-pointer"
                title="Launch Live Observation Modal"
              >
                <Tv className="w-3 h-3 animate-pulse" />
                <span className="hidden sm:inline">Live Cam</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 text-[10px] font-mono text-ivory-200 bg-[#071D12]/90 px-2.5 py-1 rounded-lg border border-gold-500/20 self-start pointer-events-none shadow">
            <Crosshair className="w-3 h-3 text-gold-400" />
            <span>
              GPS: {activeMarker.latitude?.toFixed(4)}°N, {activeMarker.longitude?.toFixed(4)}°E
            </span>
          </div>

          {isolateMarkerId && (
            <div className="flex items-center gap-2 mt-1 self-start pointer-events-auto">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-950/95 border border-emerald-500/60 shadow-xl backdrop-blur-md">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                <span className="text-[10px] font-mono font-bold text-emerald-300 uppercase tracking-wider">
                  Showing {activeMarker?.animal_name || 'Animal'} Only
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onResetIsolate) onResetIsolate();
                    handleOverview();
                  }}
                  className="ml-1 px-2.5 py-0.5 rounded-full bg-gold-500 hover:bg-gold-400 text-forest-950 font-black text-[9px] uppercase tracking-wider transition-colors shadow-sm cursor-pointer"
                >
                  Show Full Park
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUBTLE 3D SANCTUARY LANDMARK CALLOUTS (Kanjia Lake, Ropeway, Toy Train, Gates) */}
      {showLandmarks && (
        <div className="absolute inset-0 pointer-events-none z-[5] overflow-hidden">
          {landmarkPositions.map((lm) => {
            if (!lm.isVisible) return null;
            return (
              <div
                key={lm.id}
                style={{
                  left: `${lm.screenX}px`,
                  top: `${lm.screenY}px`,
                  transform: 'translate(-50%, -50%)',
                }}
                className="absolute px-2 py-0.5 rounded-md bg-[#04120B]/88 border border-[#C8A96B]/45 text-[9.5px] font-mono font-semibold text-[#F5F4EA] whitespace-nowrap shadow-lg backdrop-blur-sm flex items-center gap-1"
              >
                <span>{lm.badge}</span>
                <span>{lm.name}</span>
              </div>
            );
          })}
        </div>
      )}

      {/* SCREEN-PROJECTED 3D ANIMAL PINS WITH COLLISION-AVOIDANCE RELAXATION */}
      <div className="absolute inset-0 pointer-events-none z-10 overflow-hidden">
        {pinPositions.map((pin) => {
          if (!pin.isVisible) return null;
          const isSelected = activeMarker && activeMarker.id === pin.id;
          const animalPhoto = pin.marker.photo_url || '/images/royal_bengal_tiger.jpg';
          const animalName = pin.marker.animal_name || pin.marker.title;
          const animalEmoji = pin.marker.emoji || '🐾';

          const isSafari = pin.marker.category === 'safari_zone';
          const pinBorder = isSafari ? '#F59E0B' : '#34D399';
          const pinGlow = isSafari ? 'rgba(245, 158, 11, 0.7)' : 'rgba(52, 211, 153, 0.65)';

          return (
            <div
              key={pin.id}
              onClick={(e) => {
                e.stopPropagation();
                onSelectMarker(pin.marker);
              }}
              style={{
                left: `${pin.drawX}px`,
                top: `${pin.drawY}px`,
                zIndex: isSelected ? 999 : pin.zIndex,
                transform: `translate(-50%, -100%) scale(${isSelected ? 1.15 : 1})`,
                transition: 'transform 0.25s cubic-bezier(0.34, 1.56, 0.64, 1)',
              }}
              className="absolute pointer-events-auto cursor-pointer group flex flex-col items-center"
            >
              {isSelected && (
                <div
                  className="absolute -top-1 w-12 h-12 rounded-full pointer-events-none animate-ping"
                  style={{ backgroundColor: pinGlow, filter: 'blur(4px)' }}
                />
              )}

              <div
                style={{
                  borderColor: pinBorder,
                  boxShadow: isSelected
                    ? `0 0 20px ${pinGlow}, 0 6px 16px rgba(0,0,0,0.9)`
                    : `0 0 10px ${pinGlow}, 0 4px 12px rgba(0,0,0,0.8)`,
                }}
                className={`relative z-10 w-8 h-8 sm:w-9 sm:h-9 rounded-full border-2 overflow-hidden bg-[#061A12] transition-all duration-300 group-hover:scale-110 ${
                  isSelected ? 'ring-2 ring-white ring-offset-2 ring-offset-[#061A12]' : ''
                }`}
              >
                <img src={animalPhoto} alt={animalName} className="w-full h-full object-cover" />
              </div>

              <div
                style={{
                  borderColor: pinBorder,
                  backgroundColor: isSelected ? 'rgba(6, 26, 18, 0.98)' : 'rgba(6, 26, 18, 0.94)',
                }}
                className={`relative z-20 -mt-1 px-2.5 py-0.5 rounded-full border backdrop-blur-md text-[10px] font-bold text-ivory-100 whitespace-nowrap shadow-xl flex items-center gap-1 transition-all duration-200 group-hover:scale-105 ${
                  isSelected ? 'text-gold-300 font-extrabold border-gold-400' : ''
                }`}
              >
                <span>{animalEmoji}</span>
                <span>{animalName}</span>
                {isSelected && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />}
              </div>

              <div style={{ backgroundColor: pinBorder }} className="w-0.5 h-2 shadow-sm" />
            </div>
          );
        })}
      </div>

      {/* 3D COMPASS ROSE (TOP RIGHT) */}
      <div
        className={`absolute top-4 ${isFullscreen ? 'right-24 sm:right-28' : 'right-4 sm:right-5'} z-20 flex flex-col items-center gap-1.5 select-none pointer-events-auto`}
      >
        <button
          onClick={resetNorth}
          className="relative w-11 h-11 rounded-full bg-[#061A12]/95 hover:bg-[#0D2E20] border border-gold-500/40 p-1 shadow-2xl backdrop-blur-md transition-all duration-200 group flex items-center justify-center cursor-pointer"
          title="3D Compass: Click to Reset North (0°)"
          aria-label="Reset North heading"
        >
          <div className="absolute inset-1 rounded-full border border-forest-700/80" />
          <span className="absolute top-0.5 text-[8px] font-mono font-bold text-red-400 pointer-events-none">N</span>
          <div
            style={{ transform: `rotate(${-cameraHeading}deg)`, transition: 'transform 0.08s linear' }}
            className="w-full h-full relative flex items-center justify-center pointer-events-none"
          >
            <div className="absolute top-1.5 w-0 h-0 border-l-[4px] border-l-transparent border-r-[4px] border-r-transparent border-b-[14px] border-b-red-500 filter drop-shadow" />
            <div className="absolute bottom-1.5 w-0 h-0 border-l-[4px] border-l-transparent border-r-[4px] border-r-transparent border-t-[14px] border-t-ivory-200 filter drop-shadow" />
            <div className="w-2 h-2 rounded-full bg-gold-400 shadow-sm z-10" />
          </div>
        </button>
        <span className="px-1.5 py-0.5 rounded bg-[#061A12]/95 text-[8.5px] font-mono text-gold-300 border border-gold-500/30 shadow">
          {Math.round(cameraHeading)}° N
        </span>
      </div>

      {/* CENTER-BOTTOM NAVIGATION DOCK (Clear of Fullscreen Quick Jump & Bottom-Right AI Assistant) */}
      <div
        className={`absolute ${
          isFullscreen ? 'bottom-[76px]' : 'bottom-3.5'
        } left-1/2 -translate-x-1/2 z-20 flex items-center gap-0.5 sm:gap-1.5 bg-[#061A12]/95 backdrop-blur-xl p-1 sm:p-1.5 rounded-2xl border border-[#C8A96B]/40 shadow-2xl pointer-events-auto max-w-[96%] overflow-x-auto no-scrollbar`}
      >
        <button
          onClick={() => handleTilt(0.18)}
          className="p-1.5 sm:p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 transition-colors shadow-sm cursor-pointer shrink-0"
          title="Tilt Horizon Up"
          aria-label="Tilt Camera Up"
        >
          <ChevronUp className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
        <button
          onClick={() => handleTilt(-0.18)}
          className="p-1.5 sm:p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 transition-colors shadow-sm cursor-pointer shrink-0"
          title="Tilt Overhead Down"
          aria-label="Tilt Camera Down"
        >
          <ChevronDown className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
        <button
          onClick={() => handleRotate(1)}
          className="p-1.5 sm:p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 transition-colors shadow-sm cursor-pointer shrink-0"
          title="Orbit Left 45°"
          aria-label="Orbit Left"
        >
          <RotateCcw className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
        <button
          onClick={() => handleRotate(-1)}
          className="p-1.5 sm:p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 transition-colors shadow-sm cursor-pointer shrink-0"
          title="Orbit Right 45°"
          aria-label="Orbit Right"
        >
          <RotateCw className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
        <button
          onClick={toggleAutoRotate}
          className={`p-1.5 sm:p-2 rounded-xl transition-colors shadow-sm cursor-pointer shrink-0 ${
            isAutoRotate
              ? 'bg-[#C8A96B] text-[#061A12] font-bold'
              : 'bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400'
          }`}
          title="Toggle 360° Turntable Orbit"
          aria-label="Toggle 360 Auto Orbit"
        >
          <Orbit className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
        <button
          onClick={() => handleZoom(0.75)}
          className="p-1.5 sm:p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 transition-colors shadow-sm cursor-pointer shrink-0"
          title="Zoom In"
          aria-label="Zoom In"
        >
          <ZoomIn className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
        <button
          onClick={() => handleZoom(1.35)}
          className="p-1.5 sm:p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 transition-colors shadow-sm cursor-pointer shrink-0"
          title="Zoom Out"
          aria-label="Zoom Out"
        >
          <ZoomOut className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
        <button
          onClick={() => setShowLandmarks((v) => !v)}
          className={`p-1.5 sm:p-2 rounded-xl transition-colors shadow-sm cursor-pointer shrink-0 ${
            showLandmarks
              ? 'bg-emerald-700/80 text-white border border-emerald-400/50'
              : 'bg-forest-900/90 hover:bg-forest-800 text-ivory-300'
          }`}
          title="Toggle Sanctuary Landmarks (Ropeway, Toy Train, Gates, Ghat)"
          aria-label="Toggle Landmarks"
        >
          <Landmark className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
        <button
          onClick={toggle2D3D}
          className="px-2 sm:px-2.5 py-1.5 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-gold-300 text-[10px] font-mono font-bold uppercase cursor-pointer shrink-0"
          title="Switch Top-Down / Oblique 3D"
        >
          {is3DMode ? 'TOP' : '3D'}
        </button>
        <button
          onClick={handleOverview}
          className="p-1.5 sm:p-2 rounded-xl bg-[#C8A96B]/20 hover:bg-[#C8A96B] text-[#C8A96B] hover:text-[#061A12] transition-colors shadow-sm cursor-pointer shrink-0"
          title="Reset to Full Sanctuary Diorama Overview"
          aria-label="Full Sanctuary Overview"
        >
          <Navigation className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
      </div>

      {/* GESTURE HINT TOAST (Appears briefly on unmodified scroll in inline mode) */}
      {gestureHint && (
        <div
          className={`absolute ${
            isFullscreen ? 'bottom-[132px]' : 'bottom-[68px]'
          } left-1/2 -translate-x-1/2 z-30 px-3.5 py-1.5 rounded-full bg-[#061A12]/95 border border-gold-400/50 text-[11px] font-mono text-gold-200 shadow-2xl backdrop-blur-md pointer-events-none select-none whitespace-nowrap max-w-[92%] truncate animate-fadeIn`}
        >
          {gestureHint}
        </div>
      )}

      {/* COMPACT GESTURE PILL ON <1280px LAPTOP/TABLET WHEN TOP-LEFT IS CLEAR */}
      {!isFullscreen && !activeMarker && (
        <div className="hidden sm:flex xl:hidden absolute top-4 left-4 z-20 items-center gap-2 px-3 py-1.5 rounded-xl bg-[#061A12]/95 border border-[#C8A96B]/35 text-[10.5px] font-mono text-[#F5F4EA] shadow-2xl backdrop-blur-md pointer-events-none select-none">
          <span className="text-[#C8A96B] font-bold">3D:</span>
          <span>Drag Rotate</span>
          <span className="text-[#C8A96B]/50">•</span>
          <span>Right-Drag / 2-Finger Pan</span>
          <span className="text-[#C8A96B]/50">•</span>
          <span>Ctrl+Scroll / Pinch Zoom</span>
        </div>
      )}

      {/* HIGH-CONTRAST TOUCHPAD & GIS LEGEND PILL (Bottom Left — hidden in Fullscreen to stay clear of Quick Jump) */}
      {!isFullscreen && (
        <div className="hidden xl:flex absolute bottom-3.5 left-4 z-20 items-center gap-2 px-3 py-1.5 rounded-xl bg-[#061A12]/95 border border-[#C8A96B]/35 text-[10.5px] font-mono text-[#F5F4EA] shadow-2xl backdrop-blur-md pointer-events-none select-none">
          <span className="text-[#C8A96B] font-bold">3D:</span>
          <span>Drag Rotate</span>
          <span className="text-[#C8A96B]/50">•</span>
          <span>Right-Drag / 2-Finger Pan</span>
          <span className="text-[#C8A96B]/50">•</span>
          <span>Ctrl+Scroll / Pinch Zoom</span>
        </div>
      )}
    </div>
  );
}
