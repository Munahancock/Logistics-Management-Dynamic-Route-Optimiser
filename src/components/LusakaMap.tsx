import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import {
  ArrowUp,
  ArrowUpLeft,
  ArrowUpRight,
  CornerUpLeft,
  CornerUpRight,
  Flag,
  MapPin,
  Undo2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { getNextManeuverState } from '../services/osmGraphEngine';
import { ZAMBIA_OVERVIEW_CENTER, ZAMBIA_OVERVIEW_ZOOM } from '../data/zambiaHubs';
import { LUSAKA_CENTER, LUSAKA_DEFAULT_ZOOM } from '../services/overpassService';
import {
  AStarRouteResult,
  CorridorTelemetry,
  DeviceGpsTelemetry,
  FuelStation,
  ManeuverAction,
  MapBounds,
  RoutePickMode,
  SnappedMapPoint,
  TomTomIncident,
  ZambiaHub,
} from '../types/logistics';

maplibregl.setWorkerUrl(maplibreWorkerUrl);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface LusakaMapProps {
  corridors: CorridorTelemetry[];
  backroadSegments: [number, number][][];
  fuelStations: FuelStation[];
  tomtomIncidents?: TomTomIncident[];
  tomtomConfigured?: boolean;
  showTrafficLayer: boolean;
  showBackroadsLayer: boolean;
  showFuelStations: boolean;
  selectedCorridorId: string | null;
  activeHub: ZambiaHub | null;
  hubFlySignal: number;
  focusCoord?: { lat: number; lng: number; zoom?: number; seq: number } | null;
  routePickMode: RoutePickMode;
  originPoint: SnappedMapPoint | null;
  stopPoints: SnappedMapPoint[];
  destinationPoint: SnappedMapPoint | null;
  aStarResult: AStarRouteResult | null;
  isNavigating: boolean;
  simulateMovement: boolean;
  isPanelHidden: boolean;
  gpsTelemetry: DeviceGpsTelemetry | null;
  gpsError: string | null;
  proactiveNotice: string | null;
  recenterSignal: number;
  onSelectCorridor: (corridorId: string) => void;
  onMapClickPoint: (lat: number, lng: number) => void;
  onFinishStops: () => void;
  onViewportChange: (bounds: MapBounds, zoom: number) => void;
  onToggleSimulateMovement: () => void;
}

type GeoJsonData = Parameters<maplibregl.GeoJSONSource['setData']>[0];

const EMPTY_FC = {
  type: 'FeatureCollection' as const,
  features: [],
} as unknown as GeoJsonData;

function formatManeuverDistance(meters: number): string {
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(1)} km`;
  }
  if (meters >= 100) {
    return `${Math.round(meters / 10) * 10} m`;
  }
  return `${Math.max(0, Math.round(meters))} m`;
}

function formatSpokenDistance(meters: number): string {
  if (meters >= 1000) {
    const km = (meters / 1000).toFixed(1);
    return `${km} ${km === '1.0' ? 'kilometer' : 'kilometers'}`;
  }
  const rounded = Math.max(10, Math.round(meters / 10) * 10);
  return `${rounded} meters`;
}

function speakNavigationText(text: string): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  try {
    const synth = window.speechSynthesis;
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.rate = 1.02;
    utterance.pitch = 1.0;

    const voices = synth.getVoices();
    const preferredVoice =
      voices.find((v) => /^en[-_](GB|ZA|US)/i.test(v.lang)) ??
      voices.find((v) => v.lang.toLowerCase().startsWith('en'));
    if (preferredVoice) {
      utterance.voice = preferredVoice;
    }
    synth.speak(utterance);
  } catch {
    // Ignore browser speech synthesis failures
  }
}

function renderManeuverIcon(action: ManeuverAction) {
  const cls = 'w-5 h-5';
  switch (action) {
    case 'left':
    case 'sharp-left':
      return <CornerUpLeft className={cls} />;
    case 'right':
    case 'sharp-right':
      return <CornerUpRight className={cls} />;
    case 'slight-left':
      return <ArrowUpLeft className={cls} />;
    case 'slight-right':
      return <ArrowUpRight className={cls} />;
    case 'uturn':
      return <Undo2 className={cls} />;
    case 'stop':
      return <MapPin className={cls} />;
    case 'arrive':
      return <Flag className={cls} />;
    case 'depart':
    case 'straight':
    default:
      return <ArrowUp className={cls} />;
  }
}

function lerpAngleDeg(from: number, to: number, alpha: number): number {
  const diff = ((((to - from) % 360) + 540) % 360) - 180;
  return (from + diff * alpha + 360) % 360;
}

export const LusakaMap: React.FC<LusakaMapProps> = ({
  corridors,
  backroadSegments,
  fuelStations,
  tomtomIncidents = [],
  tomtomConfigured = false,
  showTrafficLayer,
  showBackroadsLayer,
  showFuelStations,
  selectedCorridorId,
  activeHub,
  hubFlySignal,
  focusCoord,
  routePickMode,
  originPoint,
  stopPoints,
  destinationPoint,
  aStarResult,
  isNavigating,
  simulateMovement,
  isPanelHidden,
  gpsTelemetry,
  gpsError,
  proactiveNotice,
  recenterSignal,
  onSelectCorridor,
  onMapClickPoint,
  onFinishStops,
  onViewportChange,
  onToggleSimulateMovement,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const mapLoadedRef = useRef<boolean>(false);

  const hoverPopupRef = useRef<maplibregl.Popup | null>(null);
  const fuelMarkersRef = useRef<maplibregl.Marker[]>([]);
  const routeMarkersRef = useRef<maplibregl.Marker[]>([]);

  const gpsMarkerRef = useRef<maplibregl.Marker | null>(null);
  const gpsDisplayRef = useRef<{ lat: number; lng: number; headingDeg: number } | null>(null);
  const gpsTargetRef = useRef<DeviceGpsTelemetry | null>(null);
  const lastCameraFollowAtRef = useRef<number>(0);
  const userInteractingRef = useRef<boolean>(false);
  const prevNavigatingRef = useRef<boolean>(false);

  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(true);
  const spokenStagesRef = useRef<Map<string, Set<'approach' | 'imminent'>>>(new Map());

  const onSelectCorridorRef = useRef(onSelectCorridor);
  const onMapClickPointRef = useRef(onMapClickPoint);
  const onViewportChangeRef = useRef(onViewportChange);
  const routePickModeRef = useRef<RoutePickMode>(routePickMode);
  const isNavigatingRef = useRef<boolean>(isNavigating);

  useEffect(() => {
    onSelectCorridorRef.current = onSelectCorridor;
  }, [onSelectCorridor]);

  useEffect(() => {
    onMapClickPointRef.current = onMapClickPoint;
  }, [onMapClickPoint]);

  useEffect(() => {
    onViewportChangeRef.current = onViewportChange;
  }, [onViewportChange]);

  useEffect(() => {
    isNavigatingRef.current = isNavigating;
  }, [isNavigating]);

  useEffect(() => {
    routePickModeRef.current = routePickMode;
    if (mapRef.current) {
      mapRef.current.getCanvas().style.cursor = routePickMode !== 'idle' ? 'crosshair' : '';
    }
  }, [routePickMode]);

  // Initialize MapLibre GL JS with full-color OpenStreetMap tiles & 3D perspective capability
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: {
        version: 8,
        sources: {
          osm: {
            type: 'raster',
            tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
            tileSize: 256,
            minzoom: 0,
            maxzoom: 19,
            attribution: '&copy; OpenStreetMap contributors',
          },
        },
        layers: [
          {
            id: 'osm-tiles',
            type: 'raster',
            source: 'osm',
            minzoom: 0,
            maxzoom: 22,
          },
        ],
      },
      center: [LUSAKA_CENTER[1], LUSAKA_CENTER[0]],
      zoom: LUSAKA_DEFAULT_ZOOM,
      maxZoom: 19,
      pitch: 0,
      bearing: 0,
      maxPitch: 70,
      attributionControl: false,
    });

    map.addControl(
      new maplibregl.AttributionControl({ compact: true }),
      'bottom-right'
    );
    map.addControl(
      new maplibregl.NavigationControl({ showCompass: true, visualizePitch: true }),
      'top-right'
    );

    const popup = new maplibregl.Popup({
      closeButton: false,
      closeOnClick: false,
      className: 'map-popup',
      offset: 10,
    });
    hoverPopupRef.current = popup;

    map.on('load', () => {
      mapLoadedRef.current = true;

      map.addSource('backroads-network', { type: 'geojson', data: EMPTY_FC });
      map.addSource('corridors', { type: 'geojson', data: EMPTY_FC });
      map.addSource('tomtom-incidents', { type: 'geojson', data: EMPTY_FC });
      map.addSource('route-arterial', { type: 'geojson', data: EMPTY_FC });
      map.addSource('route-backroad', { type: 'geojson', data: EMPTY_FC });
      map.addSource('route-backroad-detours', { type: 'geojson', data: EMPTY_FC });
      map.addSource('route-snaps', { type: 'geojson', data: EMPTY_FC });

      map.addLayer({
        id: 'backroads-network-line',
        type: 'line',
        source: 'backroads-network',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#64748B',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.7, 15, 1.8],
          'line-opacity': 0.36,
        },
      });

      map.addLayer({
        id: 'corridors-selected-casing',
        type: 'line',
        source: 'corridors',
        filter: ['==', ['get', 'isSelected'], true],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#000000',
          'line-width': ['+', ['get', 'width'], 4],
          'line-opacity': 0.78,
        },
      });

      map.addLayer({
        id: 'corridors-line',
        type: 'line',
        source: 'corridors',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': ['get', 'width'],
          'line-opacity': ['get', 'opacity'],
        },
      });

      map.addLayer({
        id: 'route-arterial-line',
        type: 'line',
        source: 'route-arterial',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#F43F5E',
          'line-width': 4,
          'line-opacity': 0.85,
          'line-dasharray': [2, 2],
        },
      });

      map.addLayer({
        id: 'route-backroad-casing',
        type: 'line',
        source: 'route-backroad',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#000000',
          'line-width': 9,
          'line-opacity': 0.55,
        },
      });

      map.addLayer({
        id: 'route-backroad-line',
        type: 'line',
        source: 'route-backroad',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#10B981',
          'line-width': 5.5,
          'line-opacity': 0.98,
        },
      });

      map.addLayer({
        id: 'route-backroad-detours-glow',
        type: 'line',
        source: 'route-backroad-detours',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#22D3EE',
          'line-width': 10,
          'line-opacity': 0.34,
        },
      });

      map.addLayer({
        id: 'route-backroad-detours-line',
        type: 'line',
        source: 'route-backroad-detours',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#22D3EE',
          'line-width': 4.8,
          'line-opacity': 1,
        },
      });

      map.addLayer({
        id: 'route-snaps-line',
        type: 'line',
        source: 'route-snaps',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#000000',
          'line-width': 1.5,
          'line-opacity': 0.65,
          'line-dasharray': [2, 3],
        },
      });

      map.addLayer({
        id: 'tomtom-incidents-line',
        type: 'line',
        source: 'tomtom-incidents',
        filter: ['==', ['geometry-type'], 'LineString'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#F97316',
          'line-width': 6,
          'line-opacity': 0.9,
        },
      });

      map.addLayer({
        id: 'tomtom-incidents-point',
        type: 'circle',
        source: 'tomtom-incidents',
        filter: ['==', ['geometry-type'], 'Point'],
        paint: {
          'circle-radius': 6.5,
          'circle-color': '#EF4444',
          'circle-stroke-color': '#FFFFFF',
          'circle-stroke-width': 1.8,
        },
      });

      map.on('mousemove', 'corridors-line', (e: maplibregl.MapLayerMouseEvent) => {
        if (routePickModeRef.current === 'idle') {
          map.getCanvas().style.cursor = 'pointer';
        }
        const feat = e.features?.[0];
        if (!feat?.properties) return;
        const p = feat.properties as Record<string, string | number>;
        const statusLabel =
          p.level === 'free' ? 'Free Flow' : p.level === 'moderate' ? 'Moderate' : 'Gridlock';
        const transitLag = Number(p.transitDelayMin) > 0 ? ` · +${p.transitDelayMin}m lag` : '';
        const liveNote =
          typeof p.liveReason === 'string' && p.liveReason
            ? `<div class="text-[10px] text-neutral-300 mt-0.5">${escapeHtml(p.liveReason)}</div>`
            : '';
        popup
          .setLngLat(e.lngLat)
          .setHTML(
            `<div class="font-sans">
              <div class="font-semibold text-white">${escapeHtml(String(p.name || ''))} <span style="color:#a3a3a3;font-weight:400;">(${escapeHtml(String(p.roadClass || ''))})</span></div>
              <div class="text-[11px] mt-0.5 tabular-nums" style="color:${escapeHtml(String(p.color || '#ffffff'))};">
                ${statusLabel} · ${p.effectiveSpeedKmh} km/h${transitLag}
              </div>
              ${liveNote}
            </div>`
          )
          .addTo(map);
      });

      map.on('mouseleave', 'corridors-line', () => {
        map.getCanvas().style.cursor = routePickModeRef.current !== 'idle' ? 'crosshair' : '';
        popup.remove();
      });

      const showIncidentPopup = (e: maplibregl.MapLayerMouseEvent) => {
        const feat = e.features?.[0];
        if (!feat?.properties) return;
        const p = feat.properties as Record<string, string | number>;
        const delayMin = Number(p.delaySec) > 0 ? Math.max(1, Math.round(Number(p.delaySec) / 60)) : 0;
        const stretch =
          p.from || p.to
            ? `<div class="text-[10px] text-neutral-400 mt-0.5">${escapeHtml(String(p.from || ''))}${p.from && p.to ? ' → ' : ''}${escapeHtml(String(p.to || ''))}</div>`
            : '';
        popup
          .setLngLat(e.lngLat)
          .setHTML(
            `<div class="font-sans">
              <div class="font-semibold text-orange-400">${escapeHtml(String(p.category || 'Traffic Incident'))}${delayMin > 0 ? ` · +${delayMin}m delay` : ''}</div>
              <div class="text-[11px] text-white mt-0.5">${escapeHtml(String(p.description || ''))}</div>
              ${stretch}
            </div>`
          )
          .addTo(map);
      };

      map.on('mousemove', 'tomtom-incidents-point', showIncidentPopup);
      map.on('mousemove', 'tomtom-incidents-line', showIncidentPopup);
      map.on('mouseleave', 'tomtom-incidents-point', () => popup.remove());
      map.on('mouseleave', 'tomtom-incidents-line', () => popup.remove());

      map.on('click', 'corridors-line', (e: maplibregl.MapLayerMouseEvent) => {
        if (routePickModeRef.current !== 'idle' || e.originalEvent.shiftKey) {
          return;
        }
        const corridorId = e.features?.[0]?.properties?.id;
        if (typeof corridorId === 'string') {
          onSelectCorridorRef.current(corridorId);
        }
      });
    });

    map.on('click', (e: maplibregl.MapMouseEvent) => {
      if (routePickModeRef.current !== 'idle' || e.originalEvent.shiftKey) {
        onMapClickPointRef.current(e.lngLat.lat, e.lngLat.lng);
      }
    });

    let moveTimer: number | null = null;
    const emitViewport = () => {
      if (moveTimer) window.clearTimeout(moveTimer);
      moveTimer = window.setTimeout(() => {
        const b = map.getBounds();
        onViewportChangeRef.current(
          {
            south: b.getSouth(),
            west: b.getWest(),
            north: b.getNorth(),
            east: b.getEast(),
          },
          map.getZoom()
        );
      }, 420);
    };

    map.on('moveend', emitViewport);
    map.on('load', emitViewport);

    map.on('dragstart', () => {
      userInteractingRef.current = true;
    });
    map.on('dragend', () => {
      userInteractingRef.current = false;
    });

    const resizeObserver = new ResizeObserver(() => {
      map.resize();
    });
    resizeObserver.observe(containerRef.current);

    mapRef.current = map;

    return () => {
      if (moveTimer) window.clearTimeout(moveTimer);
      resizeObserver.disconnect();
      popup.remove();
      fuelMarkersRef.current.forEach((m) => m.remove());
      routeMarkersRef.current.forEach((m) => m.remove());
      gpsMarkerRef.current?.remove();
      map.remove();
      mapRef.current = null;
      mapLoadedRef.current = false;
    };
  }, []);

  // Fly smoothly to chosen Zambian city hub or National Zambia overview
  useEffect(() => {
    const map = mapRef.current;
    if (!map || hubFlySignal === 0) return;
    userInteractingRef.current = false;

    if (activeHub) {
      map.flyTo({
        center: [activeHub.lng, activeHub.lat],
        zoom: activeHub.zoom,
        pitch: 0,
        bearing: 0,
        duration: 1100,
      });
    } else {
      map.flyTo({
        center: [ZAMBIA_OVERVIEW_CENTER[1], ZAMBIA_OVERVIEW_CENTER[0]],
        zoom: ZAMBIA_OVERVIEW_ZOOM,
        pitch: 0,
        bearing: 0,
        duration: 1100,
      });
    }
  }, [hubFlySignal, activeHub]);

  // Smoothly pan to geocoded landmark when assigned
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focusCoord || isNavigatingRef.current) return;
    userInteractingRef.current = false;
    map.easeTo({
      center: [focusCoord.lng, focusCoord.lat],
      zoom: Math.max(map.getZoom(), focusCoord.zoom ?? 14.2),
      pitch: 0,
      bearing: 0,
      duration: 750,
    });
  }, [focusCoord]);

  // Recenter trigger (re-locks onto real GPS during navigation, or centers on active hub / Zambia overview)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || recenterSignal === 0) return;
    userInteractingRef.current = false;
    if (isNavigatingRef.current && gpsTargetRef.current) {
      map.easeTo({
        center: [gpsTargetRef.current.lng, gpsTargetRef.current.lat],
        bearing: gpsTargetRef.current.headingDeg,
        pitch: 62,
        zoom: 17.6,
        duration: 700,
      });
    } else if (activeHub) {
      map.easeTo({
        center: [activeHub.lng, activeHub.lat],
        zoom: activeHub.zoom,
        pitch: 0,
        bearing: 0,
        duration: 650,
      });
    } else {
      map.easeTo({
        center: [LUSAKA_CENTER[1], LUSAKA_CENTER[0]],
        zoom: LUSAKA_DEFAULT_ZOOM,
        pitch: 0,
        bearing: 0,
        duration: 650,
      });
    }
  }, [recenterSignal, activeHub]);

  // Smoothly pan to corridor selected from the Corridors tab
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !selectedCorridorId || isNavigating) return;
    const match = corridors.find((c) => c.id === selectedCorridorId);
    if (!match) return;
    const isDesktop = window.innerWidth >= 768;
    map.fitBounds(
      [
        [match.bounds[0][1], match.bounds[0][0]],
        [match.bounds[1][1], match.bounds[1][0]],
      ],
      {
        padding: isDesktop
          ? { top: 60, left: 430, bottom: 48, right: 48 }
          : { top: 40, left: 28, bottom: 220, right: 28 },
        maxZoom: 16,
        duration: 700,
      }
    );
  }, [selectedCorridorId, corridors, isNavigating]);

  // Sync OSM Traffic Corridors GeoJSON source
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const updateCorridors = () => {
      const src = map.getSource('corridors') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;
      if (!showTrafficLayer) {
        src.setData(EMPTY_FC);
        return;
      }

      const features = corridors.map((c) => {
        const isSelected = c.id === selectedCorridorId;
        const isMajor =
          c.roadClass === 'motorway' || c.roadClass === 'trunk' || c.roadClass === 'primary';
        const baseWidth = isMajor ? 5 : c.roadClass === 'secondary' ? 3.8 : 2.6;
        return {
          type: 'Feature' as const,
          properties: {
            id: c.id,
            name: c.name,
            roadClass: c.roadClass,
            color: c.color,
            effectiveSpeedKmh: c.effectiveSpeedKmh,
            level: c.level,
            transitDelayMin: c.transitDelayMin,
            liveReason: c.liveReason || '',
            width: isSelected ? baseWidth + 3 : baseWidth,
            opacity: isSelected ? 0.96 : isMajor ? 0.78 : 0.62,
            isSelected,
          },
          geometry: {
            type: 'MultiLineString' as const,
            coordinates: c.segments.map((seg) => seg.map(([lat, lng]) => [lng, lat])),
          },
        };
      });

      src.setData({ type: 'FeatureCollection', features } as unknown as GeoJsonData);
    };

    if (mapLoadedRef.current) {
      updateCorridors();
    } else {
      map.once('load', updateCorridors);
    }
  }, [corridors, showTrafficLayer, selectedCorridorId]);

  // Sync TomTom Live Incidents GeoJSON + optional server-proxied flow tile layer
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const updateTomTomLayers = () => {
      const src = map.getSource('tomtom-incidents') as maplibregl.GeoJSONSource | undefined;
      if (src) {
        if (!showTrafficLayer || tomtomIncidents.length === 0) {
          src.setData(EMPTY_FC);
        } else {
          const features = tomtomIncidents.map((inc) => ({
            type: 'Feature' as const,
            properties: {
              id: inc.id,
              category: inc.category,
              delaySec: inc.delaySec,
              description: inc.description,
              from: inc.from,
              to: inc.to,
            },
            geometry:
              inc.geometryType === 'Point'
                ? {
                    type: 'Point' as const,
                    coordinates: [
                      (inc.coordinates as [number, number])[1],
                      (inc.coordinates as [number, number])[0],
                    ],
                  }
                : {
                    type: 'LineString' as const,
                    coordinates: (inc.coordinates as [number, number][]).map(([lat, lng]) => [
                      lng,
                      lat,
                    ]),
                  },
          }));
          src.setData({ type: 'FeatureCollection', features } as unknown as GeoJsonData);
        }
      }

      if (tomtomConfigured && showTrafficLayer) {
        if (!map.getSource('tomtom-flow')) {
          map.addSource('tomtom-flow', {
            type: 'raster',
            tiles: ['/api/realtime/tomtom-tile/{z}/{x}/{y}.png'],
            tileSize: 256,
            minzoom: 10,
            maxzoom: 18,
          });
          map.addLayer(
            {
              id: 'tomtom-flow-layer',
              type: 'raster',
              source: 'tomtom-flow',
              paint: { 'raster-opacity': 0.85 },
            },
            'corridors-selected-casing'
          );
        } else if (map.getLayer('tomtom-flow-layer')) {
          map.setLayoutProperty('tomtom-flow-layer', 'visibility', 'visible');
        }
      } else if (map.getLayer('tomtom-flow-layer')) {
        map.setLayoutProperty('tomtom-flow-layer', 'visibility', 'none');
      }
    };

    if (mapLoadedRef.current) {
      updateTomTomLayers();
    } else {
      map.once('load', updateTomTomLayers);
    }
  }, [tomtomIncidents, tomtomConfigured, showTrafficLayer]);

  // Sync Toggleable Neighborhood Backroad Hairline Layer
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const updateBackroads = () => {
      const src = map.getSource('backroads-network') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;
      if (!showBackroadsLayer || backroadSegments.length === 0) {
        src.setData(EMPTY_FC);
        return;
      }

      src.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'MultiLineString',
              coordinates: backroadSegments.map((seg) => seg.map(([lat, lng]) => [lng, lat])),
            },
          },
        ],
      } as unknown as GeoJsonData);
    };

    if (mapLoadedRef.current) {
      updateBackroads();
    } else {
      map.once('load', updateBackroads);
    }
  }, [backroadSegments, showBackroadsLayer]);

  // Sync Fuel Station Markers
  useEffect(() => {
    fuelMarkersRef.current.forEach((m) => m.remove());
    fuelMarkersRef.current = [];
    const map = mapRef.current;
    if (!map || !showFuelStations) return;

    fuelStations.forEach((station) => {
      const el = document.createElement('div');
      el.style.cssText =
        'width:26px;height:26px;border-radius:7px;background:#0A0A0A;border:1.5px solid #F59E0B;display:flex;align-items:center;justify-content:center;box-shadow:0 4px 10px rgba(0,0,0,0.45);cursor:pointer;';
      el.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#FBBF24" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
          <line x1="3" x2="15" y1="22" y2="22"></line>
          <line x1="4" x2="14" y1="9" y2="9"></line>
          <path d="M14 22V4a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v18"></path>
          <path d="M14 13h2a2 2 0 0 1 2 2v2a2 2 0 0 0 2 2h0a2 2 0 0 0 2-2V9.83a2 2 0 0 0-.59-1.42L18 5"></path>
        </svg>
      `;

      const popup = new maplibregl.Popup({
        closeButton: false,
        className: 'map-popup',
        offset: 12,
      }).setHTML(
        `<div>
          <div class="font-semibold text-amber-300">${station.name}</div>
          <div class="text-[11px] text-neutral-300">${station.brand}${station.street ? ` · ${station.street}` : ''}</div>
        </div>`
      );

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([station.lng, station.lat])
        .setPopup(popup)
        .addTo(map);
      fuelMarkersRef.current.push(marker);
    });
  }, [fuelStations, showFuelStations]);

  // Sync A* Route Lines + Origin (A) / Stops (1..N) / Destination (B) Pins
  useEffect(() => {
    routeMarkersRef.current.forEach((m) => m.remove());
    routeMarkersRef.current = [];

    const map = mapRef.current;
    if (!map) return;

    const syncRouteLayers = () => {
      const arterialSrc = map.getSource('route-arterial') as maplibregl.GeoJSONSource | undefined;
      const backroadSrc = map.getSource('route-backroad') as maplibregl.GeoJSONSource | undefined;
      const detoursSrc = map.getSource('route-backroad-detours') as maplibregl.GeoJSONSource | undefined;
      const snapsSrc = map.getSource('route-snaps') as maplibregl.GeoJSONSource | undefined;

      if (arterialSrc) {
        if (aStarResult && aStarResult.arterialCoords.length > 1) {
          arterialSrc.setData({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: {},
                geometry: {
                  type: 'LineString',
                  coordinates: aStarResult.arterialCoords.map(([lat, lng]) => [lng, lat]),
                },
              },
            ],
          });
        } else {
          arterialSrc.setData(EMPTY_FC);
        }
      }

      if (backroadSrc) {
        if (aStarResult && aStarResult.backroadCoords.length > 1) {
          backroadSrc.setData({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: {},
                geometry: {
                  type: 'LineString',
                  coordinates: aStarResult.backroadCoords.map(([lat, lng]) => [lng, lat]),
                },
              },
            ],
          });
        } else {
          backroadSrc.setData(EMPTY_FC);
        }
      }

      if (detoursSrc) {
        if (aStarResult && aStarResult.backroadDetourCoords.length > 0) {
          detoursSrc.setData({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: {},
                geometry: {
                  type: 'MultiLineString',
                  coordinates: aStarResult.backroadDetourCoords.map((seg) =>
                    seg.map(([lat, lng]) => [lng, lat])
                  ),
                },
              },
            ],
          } as unknown as GeoJsonData);
        } else {
          detoursSrc.setData(EMPTY_FC);
        }
      }

      const snapPoints = [originPoint, ...stopPoints, destinationPoint].filter(
        (pt): pt is SnappedMapPoint => Boolean(pt && pt.snapDistanceM > 8)
      );
      if (snapsSrc) {
        snapsSrc.setData({
          type: 'FeatureCollection',
          features: snapPoints.map((pt) => ({
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'LineString',
              coordinates: [
                [pt.clickedLng, pt.clickedLat],
                [pt.snappedLng, pt.snappedLat],
              ],
            },
          })),
        });
      }
    };

    if (mapLoadedRef.current) {
      syncRouteLayers();
    } else {
      map.once('load', syncRouteLayers);
    }

    const addPin = (pt: SnappedMapPoint, label: string, accent: string, title: string) => {
      const el = document.createElement('div');
      el.style.cssText = `width:30px;height:30px;border-radius:9999px;background:#0A0A0A;border:2.5px solid ${accent};color:#FFFFFF;font-family:'JetBrains Mono',monospace;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;box-shadow:0 6px 14px rgba(0,0,0,0.65);cursor:pointer;`;
      el.textContent = label;

      const popup = new maplibregl.Popup({
        closeButton: false,
        className: 'map-popup',
        offset: 14,
      }).setHTML(
        `<div class="tabular-nums">
          <div class="font-semibold text-white">${title} · Node #${pt.nodeId}</div>
          <div class="text-[11px] text-neutral-300">Snapped ${pt.snapDistanceM}m to OSM graph</div>
        </div>`
      );

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([pt.snappedLng, pt.snappedLat])
        .setPopup(popup)
        .addTo(map);
      routeMarkersRef.current.push(marker);
    };

    if (originPoint) addPin(originPoint, 'A', '#10B981', 'Origin (A)');
    stopPoints.forEach((sp, idx) =>
      addPin(sp, String(idx + 1), '#F59E0B', `Stop ${idx + 1}`)
    );
    if (destinationPoint) addPin(destinationPoint, 'B', '#FFFFFF', 'Destination (B)');
  }, [originPoint, stopPoints, destinationPoint, aStarResult]);

  // Switch between 3D Navigation View and 2D Overview on navigation start/stop
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const wasNavigating = prevNavigatingRef.current;
    prevNavigatingRef.current = isNavigating;

    if (isNavigating && !wasNavigating) {
      userInteractingRef.current = false;
      const latestGps = gpsTargetRef.current;
      const targetCenter: [number, number] = latestGps
        ? [latestGps.lng, latestGps.lat]
        : originPoint
          ? [originPoint.snappedLng, originPoint.snappedLat]
          : [LUSAKA_CENTER[1], LUSAKA_CENTER[0]];
      const targetBearing = latestGps ? latestGps.headingDeg : 0;

      map.easeTo({
        center: targetCenter,
        zoom: 17.6,
        pitch: 62,
        bearing: targetBearing,
        duration: 950,
      });
    } else if (!isNavigating && wasNavigating) {
      map.easeTo({
        pitch: 0,
        bearing: 0,
        zoom: Math.min(map.getZoom(), 15),
        duration: 750,
      });
    }
  }, [isNavigating, originPoint]);

  // Store latest real device GPS fix & smoothly animate 3D GPS marker + camera follow
  useEffect(() => {
    gpsTargetRef.current = gpsTelemetry;
    const map = mapRef.current;
    if (!map) return;

    if (!isNavigating || !gpsTelemetry) {
      if (!isNavigating && gpsMarkerRef.current) {
        gpsMarkerRef.current.remove();
        gpsMarkerRef.current = null;
        gpsDisplayRef.current = null;
      }
      return;
    }

    if (!gpsMarkerRef.current) {
      const el = document.createElement('div');
      el.style.cssText =
        'width:40px;height:40px;border-radius:9999px;background:#0A0A0A;border:2.5px solid #10B981;display:flex;align-items:center;justify-content:center;box-shadow:0 0 0 6px rgba(16,185,129,0.22), 0 8px 20px rgba(0,0,0,0.75);';
      el.innerHTML = `
        <svg width="20" height="20" viewBox="0 0 24 24" fill="#FFFFFF" stroke="#FFFFFF" stroke-width="1.5" stroke-linejoin="round">
          <polygon points="12 2 19 21 12 17 5 21 12 2"></polygon>
        </svg>
      `;

      gpsDisplayRef.current = {
        lat: gpsTelemetry.lat,
        lng: gpsTelemetry.lng,
        headingDeg: gpsTelemetry.headingDeg,
      };

      gpsMarkerRef.current = new maplibregl.Marker({
        element: el,
        rotationAlignment: 'map',
        pitchAlignment: 'map',
        rotation: gpsTelemetry.headingDeg,
      })
        .setLngLat([gpsTelemetry.lng, gpsTelemetry.lat])
        .addTo(map);
    }

    // Smoothly orient & glide the 3D camera toward the user's real GPS position and heading
    const now = performance.now();
    if (!userInteractingRef.current && now - lastCameraFollowAtRef.current >= 220) {
      lastCameraFollowAtRef.current = now;
      map.easeTo({
        center: [gpsTelemetry.lng, gpsTelemetry.lat],
        bearing: gpsTelemetry.headingDeg,
        pitch: 62,
        zoom: Math.max(map.getZoom(), 17.2),
        duration: 600,
        easing: (t: number) => 1 - Math.pow(1 - t, 3),
      });
    }
  }, [gpsTelemetry, isNavigating]);

  // 60fps smooth interpolation loop for the live GPS navigation marker
  useEffect(() => {
    if (!isNavigating) return;
    let rafId = 0;

    const animateMarker = () => {
      const target = gpsTargetRef.current;
      const current = gpsDisplayRef.current;
      const marker = gpsMarkerRef.current;

      if (target && current && marker) {
        const alpha = 0.18;
        current.lat += (target.lat - current.lat) * alpha;
        current.lng += (target.lng - current.lng) * alpha;
        current.headingDeg = lerpAngleDeg(current.headingDeg, target.headingDeg, 0.22);

        marker.setLngLat([current.lng, current.lat]);
        marker.setRotation(current.headingDeg);
      }
      rafId = requestAnimationFrame(animateMarker);
    };

    rafId = requestAnimationFrame(animateMarker);
    return () => cancelAnimationFrame(rafId);
  }, [isNavigating]);

  const nextManeuver = useMemo(
    () => (isNavigating && aStarResult ? getNextManeuverState(aStarResult, gpsTelemetry) : null),
    [isNavigating, aStarResult, gpsTelemetry]
  );

  // Reset spoken turn history when navigation stops or route recalculates
  useEffect(() => {
    spokenStagesRef.current.clear();
    if (!isNavigating && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }, [isNavigating, aStarResult]);

  // Cancel speech immediately if user mutes voice or unmounts
  useEffect(() => {
    if (!voiceEnabled && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    return () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [voiceEnabled]);

  // Speak next maneuver instructions aloud via Web Speech API
  useEffect(() => {
    if (!isNavigating || !voiceEnabled || routePickMode !== 'idle' || !nextManeuver) return;

    const { maneuver, distanceToTurnM, gpsLocked } = nextManeuver;
    let stages = spokenStagesRef.current.get(maneuver.id);
    if (!stages) {
      stages = new Set<'approach' | 'imminent'>();
      spokenStagesRef.current.set(maneuver.id, stages);
    }

    if (gpsLocked && distanceToTurnM <= 45) {
      if (!stages.has('imminent')) {
        stages.add('imminent');
        stages.add('approach');
        const spokenText =
          maneuver.action === 'arrive'
            ? 'You are arriving at your destination.'
            : maneuver.instruction;
        speakNavigationText(spokenText);
      }
      return;
    }

    if (!stages.has('approach')) {
      stages.add('approach');
      const spokenText =
        distanceToTurnM > 50
          ? `In ${formatSpokenDistance(distanceToTurnM)}, ${maneuver.instruction}`
          : maneuver.instruction;
      speakNavigationText(spokenText);
    }
  }, [isNavigating, voiceEnabled, routePickMode, nextManeuver]);

  return (
    <div className="relative w-full h-full">
      <div ref={containerRef} className="w-full h-full z-0" aria-label="Lusaka OpenStreetMap" />

      {/* Top Interactive Sequence Banner during Route Setup */}
      {routePickMode !== 'idle' && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[950] px-4 py-2 rounded-xl panel-glass text-xs font-medium text-white flex items-center gap-3 max-w-[92vw]">
          <span className="truncate">
            {routePickMode === 'origin'
              ? 'Step 1: Click map to set Origin (A)'
              : routePickMode === 'destination'
                ? 'Step 2: Click map to set Destination (B)'
                : `Step 3: Click map to add Stop ${stopPoints.length + 1} (optional)`}
          </span>
          {routePickMode === 'stops' && (
            <button
              type="button"
              onClick={onFinishStops}
              className="px-2.5 py-1 rounded-lg bg-white text-black font-semibold text-[11px] hover:bg-neutral-200 transition-colors shrink-0"
            >
              Done
            </button>
          )}
        </div>
      )}

      {/* Compact 'Next Maneuver' Overlay during Active 3D GPS Navigation */}
      {isNavigating && routePickMode === 'idle' && nextManeuver && (
        <div
          role="region"
          aria-label="Next Maneuver"
          className={`pointer-events-none fixed top-4 z-[950] w-[calc(100vw-24px)] max-w-[340px] panel-glass rounded-2xl px-3.5 py-2.5 flex items-center gap-3 transition-[left,transform] duration-300 ease-out ${
            isPanelHidden
              ? 'left-1/2 -translate-x-1/2'
              : 'left-1/2 -translate-x-1/2 md:left-[422px] md:translate-x-0'
          }`}
        >
          <div
            className={`w-10 h-10 rounded-xl shrink-0 flex items-center justify-center ${
              nextManeuver.maneuver.action === 'arrive'
                ? 'bg-white text-black'
                : nextManeuver.maneuver.action === 'stop'
                  ? 'bg-amber-400 text-black'
                  : 'bg-emerald-500 text-black'
            }`}
          >
            {renderManeuverIcon(nextManeuver.maneuver.action)}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400">
                Next Maneuver
              </span>
              <div className="flex items-center gap-2">
                <span className="font-mono-tabular text-xs font-bold text-emerald-400">
                  {formatManeuverDistance(nextManeuver.distanceToTurnM)}
                </span>
                <button
                  type="button"
                  onClick={() => setVoiceEnabled((v) => !v)}
                  aria-label={voiceEnabled ? 'Mute voice guidance' : 'Unmute voice guidance'}
                  title={voiceEnabled ? 'Mute voice guidance' : 'Unmute voice guidance'}
                  className="pointer-events-auto p-1 rounded-md bg-white/10 hover:bg-white/20 text-neutral-200 hover:text-white transition-colors"
                >
                  {voiceEnabled ? (
                    <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <VolumeX className="w-3.5 h-3.5 text-neutral-400" />
                  )}
                </button>
              </div>
            </div>

            <div className="text-xs sm:text-[13px] font-semibold text-white leading-snug line-clamp-2 mt-0.5">
              {nextManeuver.maneuver.instruction}
            </div>

            <div className="text-[10px] font-mono-tabular text-neutral-400 mt-0.5 flex items-center justify-between gap-2">
              {gpsError && !simulateMovement ? (
                <>
                  <span className="text-rose-400 truncate">{gpsError}</span>
                  <button
                    type="button"
                    onClick={onToggleSimulateMovement}
                    className="pointer-events-auto shrink-0 px-2 py-0.5 rounded-md bg-white/15 hover:bg-white text-white hover:text-black font-sans font-semibold text-[10px] transition-colors"
                  >
                    Simulate Movement
                  </button>
                </>
              ) : proactiveNotice ? (
                <span className="text-emerald-400 truncate">{proactiveNotice}</span>
              ) : nextManeuver.gpsLocked && gpsTelemetry ? (
                <span className="truncate">
                  {gpsTelemetry.speedKmh} km/h{simulateMovement ? ' · Simulated' : ''}
                </span>
              ) : (
                <span className="truncate">Acquiring device GPS...</span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
