import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';

if (typeof window !== 'undefined' && maplibregl.setWorkerUrl) {
  maplibregl.setWorkerUrl(workerUrl);
}
import {
  Compass,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  RotateCw,
  ChevronUp,
  ChevronDown,
  Navigation,
} from 'lucide-react';
import {
  NANDANKANAN_BOUNDS,
  KANJIA_LAKE_GEOJSON,
  ZOO_BOUNDARY_GEOJSON,
  ROADS_GEOJSON,
  ZONES_GEOJSON,
  SANCTUARY_LANDMARKS,
} from '../data/nandankananGeoData';

const SATELLITE_TILE_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const TERRARIUM_DEM_URL =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

export default function Satellite3DMap({
  markers = [],
  activeMarker,
  onSelectMarker,
  selectedCategory = 'all',
  isolateMarkerId = null,
  isFullscreen = false,
  isExpanded = false,
}) {
  const wrapRef = useRef(null);
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const markerInstancesRef = useRef([]);
  const animalItemsRef = useRef([]);
  const landmarkItemsRef = useRef([]);
  const isFullscreenRef = useRef(isFullscreen);
  isFullscreenRef.current = isFullscreen;
  const [bearing, setBearing] = useState(-16);
  const [pitch, setPitch] = useState(56);

  const resetOverview = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const isNarrow = typeof window !== 'undefined' && window.innerWidth < 640;
    map.flyTo({
      center: [NANDANKANAN_BOUNDS.centerLon, 20.3978],
      zoom: isNarrow ? 13.85 : 14.75,
      pitch: 56,
      bearing: -16,
      duration: 950,
      essential: true,
    });
  }, []);

  // Screen-space collision avoidance for Satellite 3D pins & landmarks (keeps Boat Ghat off Gharial, etc.)
  const updateMarkerCollisions = useCallback(() => {
    const map = mapRef.current;
    const el = containerRef.current;
    if (!map || !el) return;
    const w = el.clientWidth || 1000;
    const h = el.clientHeight || 640;
    const fs = isFullscreenRef.current;

    const topPad = fs ? 116 : 62;
    const botPad = fs ? 132 : 74;

    const projectedPins = animalItemsRef.current.map((item) => {
      const pt = map.project([item.lon, item.lat]);
      return {
        ...item,
        sx: pt.x,
        sy: pt.y,
        dx: 0,
        dy: 0,
      };
    });

    // Gentle 4-pass inner-wrapper nudge so dense animal pins never stack on top of each other
    const MIN_DX = 104;
    const MIN_DY = 48;
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 0; i < projectedPins.length; i++) {
        const a = projectedPins[i];
        const ax = a.sx + a.dx;
        const ay = a.sy + a.dy;
        for (let j = i + 1; j < projectedPins.length; j++) {
          const b = projectedPins[j];
          const bx = b.sx + b.dx;
          const by = b.sy + b.dy;
          const ox = MIN_DX - Math.abs(bx - ax);
          const oy = MIN_DY - Math.abs(by - ay);
          if (ox > 0 && oy > 0) {
            if (oy <= ox) {
              const s = by >= ay ? 1 : -1;
              a.dy -= s * oy * 0.5;
              b.dy += s * oy * 0.5;
            } else {
              const s = bx >= ax ? 1 : -1;
              a.dx -= s * ox * 0.5;
              b.dx += s * ox * 0.5;
            }
          }
        }
        // Keep away from top-right compass / close cluster and bottom dock
        const curX = a.sx + a.dx;
        const curY = a.sy + a.dy;
        if (curX > w - 155 && curY < 115) {
          a.dy += 115 - curY;
        }
        if (curY < topPad + 42) {
          a.dy += topPad + 42 - curY;
        } else if (curY > h - botPad) {
          a.dy -= curY - (h - botPad);
        }
      }
    }

    projectedPins.forEach((p) => {
      if (p.innerEl) {
        p.innerEl.style.transform = `translate(${Math.round(p.dx)}px, ${Math.round(p.dy)}px)`;
      }
      if (p.wrapEl) {
        p.wrapEl.style.zIndex = p.isSelected ? '50' : '20';
      }
    });

    // Suppress landmark pills colliding with terrain-elevated animal pins, other landmarks, or HUD edges
    const containerRect = el.getBoundingClientRect();
    const pinRects = projectedPins
      .map((p) => {
        if (!p.innerEl) return null;
        const r = p.innerEl.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return null;
        return {
          left: r.left - containerRect.left,
          right: r.right - containerRect.left,
          top: r.top - containerRect.top,
          bottom: r.bottom - containerRect.top,
        };
      })
      .filter(Boolean);

    const acceptedLandmarks = [];
    landmarkItemsRef.current.forEach((lm) => {
      const lr = lm.el.getBoundingClientRect();
      let lLeft;
      let lRight;
      let lTop;
      let lBottom;
      let lx;
      let ly;
      if (lr.width > 0 && lr.height > 0 && containerRect.width > 0) {
        lLeft = lr.left - containerRect.left;
        lRight = lr.right - containerRect.left;
        lTop = lr.top - containerRect.top;
        lBottom = lr.bottom - containerRect.top;
        lx = (lLeft + lRight) * 0.5;
        ly = (lTop + lBottom) * 0.5;
      } else {
        const pt = map.project([lm.lon, lm.lat]);
        lx = pt.x;
        ly = pt.y;
        lLeft = lx - 48;
        lRight = lx + 48;
        lTop = ly - 12;
        lBottom = ly + 12;
      }

      const inBounds = lLeft >= 16 && lRight <= w - 16 && lTop >= topPad && lBottom <= h - botPad;
      const hitsTopRight = lRight > w - (fs ? 315 : 220) && lTop < 105;

      const hitsAnimalPin =
        pinRects.length > 0
          ? pinRects.some(
              (pr) =>
                lRight + 8 > pr.left &&
                lLeft - 8 < pr.right &&
                lBottom + 8 > pr.top &&
                lTop - 8 < pr.bottom
            )
          : projectedPins.some((p) => {
              const px = p.sx + p.dx;
              const py = p.sy + p.dy - 26;
              return Math.abs(lx - px) < 120 && Math.abs(ly - py) < 58;
            });

      const hitsLandmark = acceptedLandmarks.some(
        (prev) =>
          lRight + 6 > prev.left &&
          lLeft - 6 < prev.right &&
          lBottom + 6 > prev.top &&
          lTop - 6 < prev.bottom
      );

      const visible = inBounds && !hitsTopRight && !hitsAnimalPin && !hitsLandmark;
      if (visible) {
        acceptedLandmarks.push({ left: lLeft, right: lRight, top: lTop, bottom: lBottom });
        lm.el.style.opacity = '1';
      } else {
        lm.el.style.opacity = '0';
      }
    });
  }, []);

  // Initialize MapLibre 3D Satellite + Terrain + OSM Vector Overlays
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const map = new maplibregl.Map({
      container: el,
      center: [NANDANKANAN_BOUNDS.centerLon, 20.3978],
      zoom: (typeof window !== 'undefined' && window.innerWidth < 640) ? 13.85 : 14.75,
      minZoom: 13.0,
      maxZoom: 18.8,
      pitch: 56,
      bearing: -16,
      maxPitch: 75,
      attributionControl: false,
      style: {
        version: 8,
        sky: {
          'sky-color': '#3872a0',
          'horizon-color': '#efd0a1',
          'fog-color': '#b8cbbd',
          'fog-ground-blend': 0.72,
          'horizon-fog-blend': 0.6,
          'sky-horizon-blend': 0.78,
          'atmosphere-blend': 0.92,
        },
        light: {
          anchor: 'viewport',
          color: '#fff6e0',
          intensity: 0.4,
          position: [1.3, 210, 48],
        },
        sources: {
          'esri-satellite': {
            type: 'raster',
            tiles: [SATELLITE_TILE_URL],
            tileSize: 256,
            maxzoom: 19,
          },
          'terrarium-dem': {
            type: 'raster-dem',
            tiles: [TERRARIUM_DEM_URL],
            tileSize: 256,
            encoding: 'terrarium',
            maxzoom: 14,
          },
          'terrarium-dem-hillshade': {
            type: 'raster-dem',
            tiles: [TERRARIUM_DEM_URL],
            tileSize: 256,
            encoding: 'terrarium',
            maxzoom: 14,
          },
          'zoo-boundary': { type: 'geojson', data: ZOO_BOUNDARY_GEOJSON },
          'kanjia-lake': { type: 'geojson', data: KANJIA_LAKE_GEOJSON },
          'zoo-zones': { type: 'geojson', data: ZONES_GEOJSON },
          'zoo-roads': { type: 'geojson', data: ROADS_GEOJSON },
        },
        layers: [
          {
            id: 'satellite-base',
            type: 'raster',
            source: 'esri-satellite',
            paint: {
              'raster-saturation': 0.14,
              'raster-contrast': 0.08,
              'raster-brightness-min': 0.03,
            },
          },
          {
            id: 'terrarium-hillshade',
            type: 'hillshade',
            source: 'terrarium-dem-hillshade',
            paint: {
              'hillshade-method': 'combined',
              'hillshade-exaggeration': 0.38,
              'hillshade-illumination-direction': 315,
              'hillshade-shadow-color': '#051f14',
              'hillshade-highlight-color': '#fde68a',
              'hillshade-accent-color': '#0d4a36',
            },
          },
          {
            id: 'safari-zones-tint',
            type: 'fill',
            source: 'zoo-zones',
            paint: {
              'fill-color': ['get', 'color'],
              'fill-opacity': 0.08,
            },
          },
          {
            id: 'safari-zones-glow',
            type: 'line',
            source: 'zoo-zones',
            paint: {
              'line-color': ['get', 'color'],
              'line-width': 6,
              'line-opacity': 0.22,
              'line-blur': 3,
            },
          },
          {
            id: 'safari-zones-outline',
            type: 'line',
            source: 'zoo-zones',
            paint: {
              'line-color': ['get', 'color'],
              'line-width': 2.0,
              'line-opacity': 0.9,
            },
          },
          {
            id: 'kanjia-lake-fill',
            type: 'fill',
            source: 'kanjia-lake',
            paint: { 'fill-color': '#0284c7', 'fill-opacity': 0.14 },
          },
          {
            id: 'kanjia-lake-glow',
            type: 'line',
            source: 'kanjia-lake',
            paint: { 'line-color': '#38bdf8', 'line-width': 5, 'line-opacity': 0.25, 'line-blur': 2.5 },
          },
          {
            id: 'kanjia-lake-outline',
            type: 'line',
            source: 'kanjia-lake',
            paint: { 'line-color': '#7dd3fc', 'line-width': 2.0, 'line-opacity': 0.92 },
          },
          {
            id: 'zoo-boundary-glow',
            type: 'line',
            source: 'zoo-boundary',
            paint: {
              'line-color': '#fbbf24',
              'line-width': 5.5,
              'line-opacity': 0.2,
              'line-blur': 2.5,
            },
          },
          {
            id: 'zoo-boundary-line',
            type: 'line',
            source: 'zoo-boundary',
            paint: {
              'line-color': '#fbbf24',
              'line-width': 2.5,
              'line-dasharray': [3, 2],
              'line-opacity': 0.92,
            },
          },
          {
            id: 'zoo-roads-casing',
            type: 'line',
            source: 'zoo-roads',
            filter: ['in', ['get', 'kind'], ['literal', ['internal', 'safari', 'botanical']]],
            paint: {
              'line-color': 'rgba(6, 26, 18, 0.72)',
              'line-width': 4,
              'line-opacity': 0.8,
            },
          },
          {
            id: 'zoo-roads-internal',
            type: 'line',
            source: 'zoo-roads',
            filter: ['in', ['get', 'kind'], ['literal', ['internal', 'safari', 'botanical']]],
            paint: {
              'line-color': '#fde68a',
              'line-width': 2.0,
              'line-opacity': 0.88,
            },
          },
          {
            id: 'zoo-toy-train-casing',
            type: 'line',
            source: 'zoo-roads',
            filter: ['==', ['get', 'kind'], 'toy_train'],
            paint: {
              'line-color': 'rgba(6, 26, 18, 0.85)',
              'line-width': 5,
            },
          },
          {
            id: 'zoo-toy-train',
            type: 'line',
            source: 'zoo-roads',
            filter: ['==', ['get', 'kind'], 'toy_train'],
            paint: {
              'line-color': '#f97316',
              'line-width': 3.0,
              'line-dasharray': [2, 1.5],
            },
          },
          {
            id: 'zoo-ropeway',
            type: 'line',
            source: 'zoo-roads',
            filter: ['==', ['get', 'kind'], 'ropeway'],
            paint: {
              'line-color': '#38bdf8',
              'line-width': 3.2,
              'line-dasharray': [1.5, 1],
            },
          },
        ],
      },
    });

    // Keep webpage scrolling uninterrupted; allow intentional zoom via buttons, Ctrl+Scroll/Pinch, or Fullscreen
    map.scrollZoom.disable();
    const onSatWheel = (e) => {
      if (e.ctrlKey || e.metaKey || isFullscreenRef.current) {
        e.preventDefault();
        e.stopPropagation();
        const delta = -e.deltaY * (e.ctrlKey ? 0.008 : 0.003);
        const targetZoom = Math.max(13.0, Math.min(18.8, map.getZoom() + delta));
        map.jumpTo({ zoom: targetZoom });
      }
    };
    el.addEventListener('wheel', onSatWheel, { passive: false });

    // Apply 3D DEM terrain immediately when style parses (without waiting for distant S3 DEM tiles)
    map.once('style.load', () => {
      try {
        map.setTerrain({ source: 'terrarium-dem', exaggeration: 2.35 });
      } catch {
        // Fallback smoothly to flat satellite if DEM terrain is unavailable
      }
      updateMarkerCollisions();
    });

    let collisionRaf = 0;
    const scheduleCollisions = () => {
      if (collisionRaf) cancelAnimationFrame(collisionRaf);
      collisionRaf = requestAnimationFrame(() => {
        collisionRaf = 0;
        updateMarkerCollisions();
      });
    };

    map.on('load', scheduleCollisions);
    map.on('move', scheduleCollisions);
    map.on('resize', scheduleCollisions);
    map.on('idle', scheduleCollisions);
    map.on('sourcedata', (e) => {
      if (e?.sourceId === 'terrarium-dem' && e.isSourceLoaded) {
        scheduleCollisions();
      }
    });
    map.on('rotate', () => setBearing(Math.round(map.getBearing())));
    map.on('pitch', () => setPitch(Math.round(map.getPitch())));
    map.on('error', () => {});

    mapRef.current = map;

    const handleResetEvent = () => resetOverview();
    window.addEventListener('reset-zoo-map-view', handleResetEvent);
    window.addEventListener('start-zoo-map-orbit', handleResetEvent);

    const timer = setTimeout(() => {
      if (mapRef.current) {
        mapRef.current.resize();
        scheduleCollisions();
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      if (collisionRaf) cancelAnimationFrame(collisionRaf);
      el.removeEventListener('wheel', onSatWheel);
      window.removeEventListener('reset-zoo-map-view', handleResetEvent);
      window.removeEventListener('start-zoo-map-orbit', handleResetEvent);
      markerInstancesRef.current.forEach((m) => m.remove());
      markerInstancesRef.current = [];
      animalItemsRef.current = [];
      landmarkItemsRef.current = [];
      map.remove();
      mapRef.current = null;
    };
  }, [resetOverview, updateMarkerCollisions]);

  // Resize cleanly on fullscreen/expand transitions
  useEffect(() => {
    const timer = setTimeout(() => {
      if (mapRef.current) {
        mapRef.current.resize();
        updateMarkerCollisions();
      }
    }, 150);
    return () => clearTimeout(timer);
  }, [isFullscreen, isExpanded, updateMarkerCollisions]);

  // Sync Animal + Landmark Markers
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    markerInstancesRef.current.forEach((m) => m.remove());
    markerInstancesRef.current = [];
    animalItemsRef.current = [];
    landmarkItemsRef.current = [];

    // Landmark Badges
    SANCTUARY_LANDMARKS.forEach((lm) => {
      const node = document.createElement('div');
      node.style.cssText =
        'padding:2px 7px;border-radius:6px;background:rgba(4,18,11,0.88);border:1px solid rgba(200,169,107,0.45);color:#F5F4EA;font-size:9px;font-family:monospace;font-weight:700;white-space:nowrap;box-shadow:0 3px 10px rgba(0,0,0,0.6);pointer-events:none;transition:opacity 0.15s ease;';
      node.textContent = `${lm.badge} ${lm.name}`;
      const m = new maplibregl.Marker({ element: node, anchor: 'center' })
        .setLngLat([lm.lon, lm.lat])
        .addTo(map);
      markerInstancesRef.current.push(m);
      landmarkItemsRef.current.push({ marker: m, el: node, lon: lm.lon, lat: lm.lat });
    });

    // Interactive Animal Pins
    const filtered = markers.filter((m) => {
      if (isolateMarkerId !== null && isolateMarkerId !== undefined) {
        return m.id === isolateMarkerId || m.animal_slug === isolateMarkerId;
      }
      return selectedCategory === 'all' || m.category === selectedCategory;
    });

    filtered.forEach((marker) => {
      if (marker.latitude === undefined || marker.longitude === undefined) return;
      const isSelected = activeMarker && activeMarker.id === marker.id;
      const borderColor = marker.category === 'safari_zone' ? '#F59E0B' : '#34D399';
      const photo = marker.photo_url || '/images/royal_bengal_tiger.jpg';
      const label = marker.animal_name || marker.title;

      // Outer container controlled by MapLibre positioning; inner container handles screen-space relaxation
      const wrap = document.createElement('div');
      wrap.style.cssText = 'cursor:pointer;';

      const inner = document.createElement('div');
      inner.style.cssText = 'display:flex;flex-direction:column;align-items:center;transition:transform 0.14s ease-out;';

      const avatar = document.createElement('div');
      avatar.style.cssText = `width:34px;height:34px;border-radius:9999px;border:2.5px solid ${borderColor};overflow:hidden;background:#061A12;box-shadow:0 4px 12px rgba(0,0,0,0.85);transform:scale(${
        isSelected ? 1.18 : 1
      });transition:transform 0.2s ease;`;
      const img = document.createElement('img');
      img.src = photo;
      img.alt = label;
      img.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';
      avatar.appendChild(img);

      const pill = document.createElement('div');
      pill.style.cssText = `margin-top:-3px;padding:2px 8px;border-radius:9999px;background:${
        isSelected ? 'rgba(6,26,18,0.98)' : 'rgba(6,26,18,0.92)'
      };border:1px solid ${borderColor};color:${
        isSelected ? '#FBBF24' : '#F5F4EA'
      };font-size:10px;font-weight:700;white-space:nowrap;box-shadow:0 4px 10px rgba(0,0,0,0.75);display:flex;align-items:center;gap:4px;`;
      pill.textContent = `${marker.emoji || '🐾'} ${label}`;

      inner.appendChild(avatar);
      inner.appendChild(pill);
      wrap.appendChild(inner);

      wrap.addEventListener('click', (e) => {
        e.stopPropagation();
        if (onSelectMarker) onSelectMarker(marker);
      });

      const mlMarker = new maplibregl.Marker({ element: wrap, anchor: 'bottom' })
        .setLngLat([marker.longitude, marker.latitude])
        .addTo(map);
      markerInstancesRef.current.push(mlMarker);
      animalItemsRef.current.push({
        marker: mlMarker,
        wrapEl: wrap,
        innerEl: inner,
        lon: marker.longitude,
        lat: marker.latitude,
        isSelected: Boolean(isSelected),
      });
    });

    updateMarkerCollisions();
  }, [markers, selectedCategory, activeMarker, isolateMarkerId, onSelectMarker, updateMarkerCollisions]);

  // Smoothly 3D-fly Satellite camera whenever activeMarker changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !activeMarker || activeMarker.longitude === undefined) return;
    map.flyTo({
      center: [activeMarker.longitude, activeMarker.latitude],
      zoom: 16.2,
      pitch: 60,
      duration: 900,
      essential: true,
    });
  }, [activeMarker]);

  return (
    <div
      ref={wrapRef}
      className={`relative w-full overflow-hidden bg-[#061A12] ${
        isFullscreen
          ? 'h-screen'
          : isExpanded
            ? 'h-[600px] sm:h-[680px] md:h-[750px] lg:h-[820px]'
            : 'h-[520px] sm:h-[580px] md:h-[640px] lg:h-[700px] xl:h-[740px]'
      }`}
    >
      <div ref={containerRef} className="w-full h-full" />

      {/* Top-Left Live GIS Satellite Badge */}
      <div className={`absolute ${isFullscreen ? 'top-[72px]' : 'top-4'} left-4 z-20 pointer-events-none flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#061A12]/95 border border-[#C8A96B]/40 text-xs font-mono text-[#F5F4EA] shadow-xl backdrop-blur-md`}>
        <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
        <span className="font-bold text-[#C8A96B]">3D SATELLITE GIS</span>
        <span className="hidden sm:inline text-ivory-300/80">• Esri Imagery + Hillshade ({pitch}° tilt)</span>
      </div>

      {/* Top-Right Compass */}
      <button
        type="button"
        onClick={resetOverview}
        className={`absolute top-4 ${isFullscreen ? 'right-24 sm:right-28' : 'right-4'} z-20 flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-[#061A12]/95 hover:bg-[#0D2E20] border border-[#C8A96B]/40 text-xs font-mono text-[#F5F4EA] shadow-xl backdrop-blur-md cursor-pointer`}
        title="Reset 3D Satellite View"
      >
        <Compass className="w-3.5 h-3.5 text-[#C8A96B]" />
        <span>{bearing}°</span>
      </button>

      {/* Center-Bottom 3D Satellite Navigation Controls (Clear of Quick Jump & AI Chatbot) */}
      <div className={`absolute ${isFullscreen ? 'bottom-[76px]' : 'bottom-3.5'} left-1/2 -translate-x-1/2 z-20 flex items-center gap-1.5 bg-[#061A12]/95 backdrop-blur-xl p-1.5 rounded-2xl border border-[#C8A96B]/40 shadow-2xl`}>
        <button
          type="button"
          onClick={() => mapRef.current?.easeTo({ pitch: Math.min(75, (mapRef.current?.getPitch() || 56) + 12), duration: 300 })}
          className="p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 cursor-pointer"
          title="Tilt Horizon Up"
        >
          <ChevronUp className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => mapRef.current?.easeTo({ pitch: Math.max(0, (mapRef.current?.getPitch() || 56) - 12), duration: 300 })}
          className="p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 cursor-pointer"
          title="Tilt Overhead"
        >
          <ChevronDown className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => mapRef.current?.easeTo({ bearing: (mapRef.current?.getBearing() || 0) - 35, duration: 350 })}
          className="p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 cursor-pointer"
          title="Rotate Left"
        >
          <RotateCcw className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => mapRef.current?.easeTo({ bearing: (mapRef.current?.getBearing() || 0) + 35, duration: 350 })}
          className="p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 cursor-pointer"
          title="Rotate Right"
        >
          <RotateCw className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => mapRef.current?.zoomIn({ duration: 300 })}
          className="p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 cursor-pointer"
          title="Zoom In"
        >
          <ZoomIn className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => mapRef.current?.zoomOut({ duration: 300 })}
          className="p-2 rounded-xl bg-forest-900/90 hover:bg-forest-800 text-ivory-100 hover:text-gold-400 cursor-pointer"
          title="Zoom Out"
        >
          <ZoomOut className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={resetOverview}
          className="p-2 rounded-xl bg-[#C8A96B]/20 hover:bg-[#C8A96B] text-[#C8A96B] hover:text-[#061A12] cursor-pointer"
          title="Reset Full Sanctuary View"
        >
          <Navigation className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
