import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DispatcherPanel } from './components/DispatcherPanel';
import { LusakaMap } from './components/LusakaMap';
import { ZAMBIA_HUBS } from './data/zambiaHubs';
import {
  advanceDeadReckoning,
  GpsKalmanFilter,
  HmmViterbiMapMatcher,
  samplePolylineAtDistance,
  ViterbiMatchedState,
} from './services/gpsTrackingEngine';
import {
  computeMultiStopAStarRoutes,
  getNextManeuverState,
  haversineMeters,
  snapToNearestNode,
} from './services/osmGraphEngine';
import { fetchOsrmFallbackRoute } from './services/osrmService';
import {
  loadLusakaOsmNetwork,
  loadViewportBackroads,
  LUSAKA_CENTER,
  syncLiveOverpassInBackground,
} from './services/overpassService';
import { fetchRealTimeMapsIntel, fetchTomTomTraffic } from './services/realtimeMapsService';
import { computeCorridorTelemetries } from './services/routingEngine';
import {
  AStarRouteResult,
  DeviceGpsTelemetry,
  FuelStation,
  GeocodedPlace,
  LiveCorridorAdjustment,
  MapBounds,
  OsmRoadCorridor,
  OsmRoutingGraph,
  RealTimeMapsIntel,
  RoutePickMode,
  SnappedMapPoint,
  TomTomTrafficResponse,
  VehicleType,
  ZambiaHub,
} from './types/logistics';

function computeBearingDeg(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dLambda = ((lng2 - lng1) * Math.PI) / 180;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function getQuickDeviceCoord(): Promise<{ lat: number; lng: number }> {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) {
      resolve({ lat: LUSAKA_CENTER[0], lng: LUSAKA_CENTER[1] });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => resolve({ lat: LUSAKA_CENTER[0], lng: LUSAKA_CENTER[1] }),
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 2500 }
    );
  });
}

export default function App() {
  // Time of Day State (Default 07:30 CAT weekday morning peak)
  const [departureMin, setDepartureMin] = useState<number>(7 * 60 + 30);
  const [isWeekend, setIsWeekend] = useState<boolean>(false);

  // Lusaka Friction & Fleet State
  const [conditionsSet, setConditionsSet] = useState<boolean>(false);
  const [vehicle, setVehicle] = useState<VehicleType>('van');
  const [rainySeason, setRainySeason] = useState<boolean>(false);
  const [transitFriction, setTransitFriction] = useState<boolean>(true);

  // OpenStreetMap Layers State
  const [showTrafficLayer, setShowTrafficLayer] = useState<boolean>(true);
  const [showBackroadsLayer, setShowBackroadsLayer] = useState<boolean>(true);
  const [showFuelStations, setShowFuelStations] = useState<boolean>(false);
  const [recenterSignal, setRecenterSignal] = useState<number>(0);

  // Country-Wide Zambia OSM Graph State (Tier 1 Backbone + Tier 2 Viewport Meshes)
  const [graph, setGraph] = useState<OsmRoutingGraph | null>(null);
  const [osmCorridors, setOsmCorridors] = useState<OsmRoadCorridor[]>([]);
  const [fuelStations, setFuelStations] = useState<FuelStation[]>([]);
  const [isLoadingOsm, setIsLoadingOsm] = useState<boolean>(true);
  const [isLoadingViewportMesh, setIsLoadingViewportMesh] = useState<boolean>(false);
  const [selectedCorridorId, setSelectedCorridorId] = useState<string | null>(null);
  const [activeHub, setActiveHub] = useState<ZambiaHub | null>(ZAMBIA_HUBS[0]);
  const [hubFlySignal, setHubFlySignal] = useState<number>(0);
  const [focusCoord, setFocusCoord] = useState<{
    lat: number;
    lng: number;
    zoom?: number;
    seq: number;
  } | null>(null);

  // Route Setup Sequence: Click Map to Route -> Origin (A) -> Destination (B) -> Optional Stops
  const [routePickMode, setRoutePickMode] = useState<RoutePickMode>('idle');
  const [originPoint, setOriginPoint] = useState<SnappedMapPoint | null>(null);
  const [stopPoints, setStopPoints] = useState<SnappedMapPoint[]>([]);
  const [destinationPoint, setDestinationPoint] = useState<SnappedMapPoint | null>(null);
  const [osrmFallbackResult, setOsrmFallbackResult] = useState<AStarRouteResult | null>(null);
  const [isResolvingOsrm, setIsResolvingOsrm] = useState<boolean>(false);

  // Live 3D Device GPS Navigation State
  const [isNavigating, setIsNavigating] = useState<boolean>(false);
  const [simulateMovement, setSimulateMovement] = useState<boolean>(false);
  const [isNavPanelHidden, setIsNavPanelHidden] = useState<boolean>(false);
  const [gpsTelemetry, setGpsTelemetry] = useState<DeviceGpsTelemetry | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);

  // Real-Time TomTom Traffic & Maps Intelligence State (feeds background route adjustments)
  const [tomtomTraffic, setTomTomTraffic] = useState<TomTomTrafficResponse | null>(null);
  const [realTimeIntel, setRealTimeIntel] = useState<RealTimeMapsIntel | null>(null);
  const [isSyncingIntel, setIsSyncingIntel] = useState<boolean>(false);
  const [intelError, setIntelError] = useState<string | null>(null);
  const [proactiveNotice, setProactiveNotice] = useState<string | null>(null);

  const graphRef = useRef<OsmRoutingGraph | null>(null);
  const aStarResultRef = useRef<AStarRouteResult | null>(null);
  const kalmanRef = useRef<GpsKalmanFilter>(new GpsKalmanFilter());
  const viterbiRef = useRef<HmmViterbiMapMatcher>(new HmmViterbiMapMatcher());
  const matchedRoadRef = useRef<ViterbiMatchedState | null>(null);
  const lastRawGpsAtRef = useRef<number>(0);
  const lastValidSpeedKmhRef = useRef<number>(0);
  const lastDeadReckonTickRef = useRef<number>(0);
  const lastOffRouteRerouteAtRef = useRef<number>(0);

  const lastGpsPosRef = useRef<{ lat: number; lng: number; headingDeg: number } | null>(null);
  const compassHeadingRef = useRef<number | null>(null);
  const tomtomAbortRef = useRef<AbortController | null>(null);
  const intelAbortRef = useRef<AbortController | null>(null);
  const intelCooldownUntilRef = useRef<number>(0);
  const viewportBoundsRef = useRef<MapBounds | null>(null);
  const viewportZoomRef = useRef<number>(13);
  const viewportAbortRef = useRef<AbortController | null>(null);
  const lastRouteKeyRef = useRef<string>('');
  const prevRouteSummaryRef = useRef<{
    waypointKey: string;
    durationMin: number;
    distanceKm: number;
    streetsKey: string;
  } | null>(null);

  useEffect(() => {
    graphRef.current = graph;
  }, [graph]);

  // Load cached/bundled Lusaka OSM graph immediately, then sync live Overpass in background
  useEffect(() => {
    const controller = new AbortController();
    let mounted = true;

    loadLusakaOsmNetwork({ signal: controller.signal }).then((network) => {
      if (!mounted) return;
      setGraph(network.graph);
      setOsmCorridors(network.corridors);
      setFuelStations(network.fuelStations);
      setIsLoadingOsm(false);

      if (network.graph.source === 'bundled-fallback') {
        syncLiveOverpassInBackground(controller.signal).then((liveNet) => {
          if (!mounted || !liveNet) return;
          setGraph(liveNet.graph);
          setOsmCorridors(liveNet.corridors);
          setFuelStations(liveNet.fuelStations);
        });
      }
    });

    return () => {
      mounted = false;
      controller.abort();
    };
  }, []);

  const handleSyncOverpass = useCallback(async () => {
    setIsLoadingOsm(true);
    const useViewport = viewportZoomRef.current >= 12 && viewportBoundsRef.current;
    const network = await loadLusakaOsmNetwork({
      forceLiveOverpass: true,
      bounds: useViewport ? viewportBoundsRef.current! : undefined,
    });
    setGraph(network.graph);
    setOsmCorridors(network.corridors);
    setFuelStations(network.fuelStations);
    setIsLoadingOsm(false);
  }, []);

  const handleViewportChange = useCallback((bounds: MapBounds, zoom: number) => {
    viewportBoundsRef.current = bounds;
    viewportZoomRef.current = zoom;

    if (zoom >= 11) {
      syncTomTomRef.current();
    }

    if (zoom < 12) return;

    viewportAbortRef.current?.abort();
    const controller = new AbortController();
    viewportAbortRef.current = controller;

    setIsLoadingViewportMesh(true);
    loadViewportBackroads(bounds, zoom, controller.signal)
      .then((updated) => {
        if (!updated || controller.signal.aborted) return;
        setGraph(updated.graph);
        setOsmCorridors(updated.corridors);
        setFuelStations(updated.fuelStations);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingViewportMesh(false);
        }
      });
  }, []);

  const handleSelectHub = useCallback((hub: ZambiaHub | null) => {
    setActiveHub(hub);
    setHubFlySignal((s) => s + 1);
  }, []);

  const handleStartPickRoute = useCallback(() => {
    if (!conditionsSet) return;
    setIsNavigating(false);
    setSimulateMovement(false);
    setProactiveNotice(null);
    setOriginPoint(null);
    setStopPoints([]);
    setDestinationPoint(null);
    setRoutePickMode('origin');
  }, [conditionsSet]);

  const handleStartAddStop = useCallback(() => {
    if (!conditionsSet || !originPoint || !destinationPoint) return;
    setIsNavigating(false);
    setSimulateMovement(false);
    setRoutePickMode('stops');
  }, [conditionsSet, originPoint, destinationPoint]);

  const handleFinishStops = useCallback(() => {
    setRoutePickMode('idle');
  }, []);

  const handleRemoveStop = useCallback((index: number) => {
    setStopPoints((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const handleClearRoute = useCallback(() => {
    setIsNavigating(false);
    setSimulateMovement(false);
    setProactiveNotice(null);
    setOriginPoint(null);
    setStopPoints([]);
    setDestinationPoint(null);
    setRoutePickMode('idle');
  }, []);

  const handleAssignGeocodedPlace = useCallback(
    (place: GeocodedPlace, role: 'origin' | 'destination' | 'stop') => {
      if (!graph || !conditionsSet) return;
      const snapped = snapToNearestNode(graph, place.lat, place.lng);
      if (!snapped) return;

      setIsNavigating(false);
      setSimulateMovement(false);
      setProactiveNotice(null);
      setRoutePickMode('idle');

      if (role === 'origin') {
        setOriginPoint(snapped);
      } else if (role === 'destination') {
        setDestinationPoint(snapped);
      } else {
        setStopPoints((prev) => [...prev, snapped]);
      }

      setFocusCoord((prev) => ({
        lat: snapped.snappedLat,
        lng: snapped.snappedLng,
        zoom: 14.5,
        seq: (prev?.seq ?? 0) + 1,
      }));
    },
    [graph, conditionsSet]
  );

  const handleMapClickPoint = useCallback(
    (lat: number, lng: number) => {
      if (!graph || !conditionsSet) return;
      const snapped = snapToNearestNode(graph, lat, lng);
      if (!snapped) return;

      if (routePickMode === 'origin' || (routePickMode === 'idle' && !originPoint)) {
        setOriginPoint(snapped);
        setStopPoints([]);
        setDestinationPoint(null);
        setRoutePickMode('destination');
      } else if (routePickMode === 'destination' || !destinationPoint) {
        setDestinationPoint(snapped);
        setRoutePickMode('stops');
      } else if (routePickMode === 'stops') {
        setStopPoints((prev) => [...prev, snapped]);
      }
    },
    [graph, conditionsSet, routePickMode, originPoint, destinationPoint]
  );

  const liveAdjustments = useMemo<LiveCorridorAdjustment[] | undefined>(() => {
    const ttAdj = tomtomTraffic?.adjustments ?? [];
    const gmAdj = realTimeIntel?.adjustments ?? [];
    if (ttAdj.length === 0 && gmAdj.length === 0) return undefined;

    const merged: LiveCorridorAdjustment[] = [...ttAdj];
    const seen = new Set(ttAdj.map((a) => a.corridorName.toLowerCase()));
    for (const adj of gmAdj) {
      if (!seen.has(adj.corridorName.toLowerCase())) {
        seen.add(adj.corridorName.toLowerCase());
        merged.push(adj);
      }
    }
    return merged;
  }, [tomtomTraffic, realTimeIntel]);

  const corridors = useMemo(
    () =>
      computeCorridorTelemetries(osmCorridors, {
        departureMin,
        isWeekend,
        vehicle,
        rainySeason,
        transitFriction,
        liveAdjustments,
      }),
    [osmCorridors, departureMin, isWeekend, vehicle, rainySeason, transitFriction, liveAdjustments]
  );

  const localAStarResult = useMemo(() => {
    if (!graph || !originPoint || !destinationPoint) return null;
    return computeMultiStopAStarRoutes(graph, originPoint, stopPoints, destinationPoint, {
      departureMin,
      isWeekend,
      vehicle,
      rainySeason,
      transitFriction,
      liveAdjustments,
    });
  }, [
    graph,
    originPoint,
    stopPoints,
    destinationPoint,
    departureMin,
    isWeekend,
    vehicle,
    rainySeason,
    transitFriction,
    liveAdjustments,
  ]);

  // Inter-city & disconnected-node OSRM fallback (when local A* cannot connect or spans inter-city fallback)
  useEffect(() => {
    if (!originPoint || !destinationPoint) {
      setOsrmFallbackResult(null);
      setIsResolvingOsrm(false);
      return;
    }

    const waypoints = [originPoint, ...stopPoints, destinationPoint];
    let straightSpanKm = 0;
    for (let i = 0; i < waypoints.length - 1; i++) {
      straightSpanKm +=
        haversineMeters(
          waypoints[i].clickedLat,
          waypoints[i].clickedLng,
          waypoints[i + 1].clickedLat,
          waypoints[i + 1].clickedLng
        ) / 1000;
    }

    const needsOsrm =
      !localAStarResult || (straightSpanKm > 30 && graph?.source === 'bundled-fallback');

    if (!needsOsrm) {
      setOsrmFallbackResult(null);
      setIsResolvingOsrm(false);
      return;
    }

    const controller = new AbortController();
    setIsResolvingOsrm(true);

    fetchOsrmFallbackRoute(
      waypoints,
      {
        departureMin,
        isWeekend,
        vehicle,
        rainySeason,
        transitFriction,
        liveAdjustments,
      },
      controller.signal
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setOsrmFallbackResult(res);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsResolvingOsrm(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [
    originPoint,
    stopPoints,
    destinationPoint,
    localAStarResult,
    graph?.source,
    departureMin,
    isWeekend,
    vehicle,
    rainySeason,
    transitFriction,
    liveAdjustments,
  ]);

  const aStarResult = osrmFallbackResult ?? localAStarResult;

  useEffect(() => {
    aStarResultRef.current = aStarResult;
  }, [aStarResult]);

  // Detect proactive route shifts triggered by live Google Maps updates
  const waypointKey = useMemo(() => {
    if (!originPoint || !destinationPoint) return '';
    return [originPoint.nodeId, ...stopPoints.map((s) => s.nodeId), destinationPoint.nodeId].join(
      '-'
    );
  }, [originPoint, stopPoints, destinationPoint]);

  useEffect(() => {
    if (!aStarResult || !waypointKey) {
      prevRouteSummaryRef.current = null;
      return;
    }
    const streetsKey = aStarResult.traversedStreets.slice(0, 5).join('|');
    const prev = prevRouteSummaryRef.current;

    const hasLiveSource =
      Boolean(tomtomTraffic?.configured && tomtomTraffic.adjustments.length > 0) ||
      Boolean(realTimeIntel && !realTimeIntel.fallback);

    if (
      prev &&
      prev.waypointKey === waypointKey &&
      hasLiveSource &&
      (prev.durationMin !== aStarResult.backroadDurationMin ||
        prev.distanceKm !== aStarResult.backroadDistanceKm ||
        prev.streetsKey !== streetsKey)
    ) {
      setProactiveNotice(
        `Route proactively adjusted: ${aStarResult.backroadDurationMin} min (${aStarResult.backroadDistanceKm} km)`
      );
    }

    prevRouteSummaryRef.current = {
      waypointKey,
      durationMin: aStarResult.backroadDurationMin,
      distanceKm: aStarResult.backroadDistanceKm,
      streetsKey,
    };
  }, [aStarResult, waypointKey, tomtomTraffic, realTimeIntel]);

  // Live TomTom Traffic sync (incidents + corridor flow probes)
  const syncTomTomTraffic = useCallback(async () => {
    if (osmCorridors.length === 0) return;

    tomtomAbortRef.current?.abort();
    const controller = new AbortController();
    tomtomAbortRef.current = controller;

    try {
      const corridorNames = osmCorridors.slice(0, 28).map((c) => c.name);
      const corridorPoints = osmCorridors
        .filter((c) => !c.isInterCity && (c.roadClass === 'trunk' || c.roadClass === 'primary'))
        .slice(0, 6)
        .map((c) => ({ name: c.name, lat: c.center[0], lng: c.center[1] }));

      const res = await fetchTomTomTraffic({
        bounds: viewportBoundsRef.current,
        corridorNames,
        corridorPoints,
        signal: controller.signal,
      });

      if (!controller.signal.aborted) {
        setTomTomTraffic(res);
      }
    } catch {
      // Fail quietly if TomTom API is unreachable or aborted
    }
  }, [osmCorridors]);

  const syncTomTomRef = useRef(syncTomTomTraffic);
  useEffect(() => {
    syncTomTomRef.current = syncTomTomTraffic;
  }, [syncTomTomTraffic]);

  useEffect(() => {
    if (osmCorridors.length === 0) return;
    syncTomTomRef.current();
    const timer = window.setInterval(() => {
      syncTomTomRef.current();
    }, 60000);
    return () => {
      tomtomAbortRef.current?.abort();
      window.clearInterval(timer);
    };
  }, [osmCorridors.length]);

  // Core function to pull real-time Google Maps Grounding intelligence
  const syncRealTimeIntel = useCallback(async () => {
    if (osmCorridors.length === 0) return;
    if (Date.now() < intelCooldownUntilRef.current) return;

    intelAbortRef.current?.abort();
    const controller = new AbortController();
    intelAbortRef.current = controller;

    setIsSyncingIntel(true);
    setIntelError(null);

    try {
      const coord = gpsTelemetry
        ? { lat: gpsTelemetry.lat, lng: gpsTelemetry.lng }
        : await getQuickDeviceCoord();

      const topCorridors = osmCorridors.slice(0, 24).map((c) => c.name);
      const routeStreets = aStarResult?.traversedStreets ?? [];

      const intel = await fetchRealTimeMapsIntel({
        lat: coord.lat,
        lng: coord.lng,
        departureMin,
        vehicle,
        rainySeason,
        transitFriction,
        corridorNames: topCorridors,
        routeStreets,
        signal: controller.signal,
      });

      if (!controller.signal.aborted) {
        if (intel.fallback) {
          intelCooldownUntilRef.current = Date.now() + 10 * 60_000;
        }
        setRealTimeIntel(intel);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
      intelCooldownUntilRef.current = Date.now() + 10 * 60_000;
      setIntelError(err instanceof Error ? err.message : 'Unable to sync live Google Maps info.');
    } finally {
      if (!controller.signal.aborted) {
        setIsSyncingIntel(false);
      }
    }
  }, [
    osmCorridors,
    gpsTelemetry,
    aStarResult,
    departureMin,
    vehicle,
    rainySeason,
    transitFriction,
  ]);

  // Initial sync once OSM network is loaded + sync when a new route is created
  const syncIntelRef = useRef(syncRealTimeIntel);
  useEffect(() => {
    syncIntelRef.current = syncRealTimeIntel;
  }, [syncRealTimeIntel]);

  useEffect(() => {
    if (osmCorridors.length === 0) return;
    if (!realTimeIntel && !isSyncingIntel && !intelError) {
      syncIntelRef.current();
    }
  }, [osmCorridors.length, realTimeIntel, isSyncingIntel, intelError]);

  useEffect(() => {
    if (!waypointKey || osmCorridors.length === 0) return;
    if (waypointKey !== lastRouteKeyRef.current) {
      lastRouteKeyRef.current = waypointKey;
      syncIntelRef.current();
    }
  }, [waypointKey, osmCorridors.length]);

  // Periodic live refresh every 90s
  useEffect(() => {
    if (osmCorridors.length === 0) return;
    const timer = window.setInterval(() => {
      syncIntelRef.current();
    }, 90000);
    return () => window.clearInterval(timer);
  }, [osmCorridors.length]);

  // Real-time device GPS tracking (navigator.geolocation.watchPosition) with Kalman filter,
  // HMM Viterbi road-snapping, Dead Reckoning dropout projection, and optional desktop Simulation fallback
  useEffect(() => {
    kalmanRef.current.reset();
    viterbiRef.current.reset();
    matchedRoadRef.current = null;
    lastRawGpsAtRef.current = 0;
    lastValidSpeedKmhRef.current = 0;
    lastDeadReckonTickRef.current = 0;

    if (!isNavigating) {
      setSimulateMovement(false);
      setGpsTelemetry(null);
      setGpsError(null);
      lastGpsPosRef.current = null;
      return;
    }

    if (simulateMovement) {
      setGpsError(null);
      let simDistM = 0;
      const simSpeedKmh = 42;
      const stepMetersPerSec = simSpeedKmh / 3.6;

      const emitSimStep = () => {
        const routeCoords = aStarResultRef.current?.backroadCoords;
        if (!routeCoords || routeCoords.length < 2) return;

        const sample = samplePolylineAtDistance(routeCoords, simDistM);
        if (!sample) return;

        const nowMs = Date.now();
        // Inject tiny +/-2.5m realistic GPS jitter so Kalman + Viterbi pipeline actively smooths & snaps
        const jitterLat = (Math.random() - 0.5) * 0.000045;
        const jitterLng = (Math.random() - 0.5) * 0.000045;
        const rawLat = sample.lat + jitterLat;
        const rawLng = sample.lng + jitterLng;
        const speedMs = sample.reachedEnd ? 0 : stepMetersPerSec;

        const smoothed = kalmanRef.current.update({
          lat: rawLat,
          lng: rawLng,
          accuracyM: 6,
          speedMs,
          headingDeg: sample.headingDeg,
          timestamp: nowMs,
        });

        const matched = viterbiRef.current.match(
          graphRef.current,
          smoothed.lat,
          smoothed.lng,
          smoothed.headingDeg,
          sample.reachedEnd ? 0 : simSpeedKmh,
          routeCoords
        );
        if (matched) {
          matchedRoadRef.current = matched;
        }

        const outLat = matched ? matched.lat : smoothed.lat;
        const outLng = matched ? matched.lng : smoothed.lng;
        const outHeading = matched ? matched.headingDeg : sample.headingDeg;

        lastGpsPosRef.current = { lat: outLat, lng: outLng, headingDeg: outHeading };
        setGpsTelemetry({
          lat: outLat,
          lng: outLng,
          accuracyM: 5,
          headingDeg: outHeading,
          speedKmh: sample.reachedEnd ? 0 : simSpeedKmh,
          timestamp: nowMs,
          matchedStreetName: matched?.streetName,
          isDeadReckoning: false,
          isSimulated: true,
        });

        if (!sample.reachedEnd) {
          simDistM += stepMetersPerSec;
        }
      };

      emitSimStep();
      const simInterval = window.setInterval(emitSimStep, 1000);
      return () => window.clearInterval(simInterval);
    }

    if (!('geolocation' in navigator)) {
      setGpsError('Device GPS is not supported by this browser.');
      return;
    }

    setGpsError(null);

    const handleOrientation = (evt: DeviceOrientationEvent) => {
      const webkitEvt = evt as DeviceOrientationEvent & { webkitCompassHeading?: number };
      let heading: number | null = null;
      if (
        typeof webkitEvt.webkitCompassHeading === 'number' &&
        !Number.isNaN(webkitEvt.webkitCompassHeading)
      ) {
        heading = webkitEvt.webkitCompassHeading;
      } else if (evt.absolute && typeof evt.alpha === 'number' && !Number.isNaN(evt.alpha)) {
        heading = (360 - evt.alpha) % 360;
      }

      if (heading !== null) {
        compassHeadingRef.current = (heading + 360) % 360;
        setGpsTelemetry((prev) =>
          prev && prev.speedKmh < 4
            ? { ...prev, headingDeg: compassHeadingRef.current ?? prev.headingDeg }
            : prev
        );
      }
    };

    window.addEventListener('deviceorientationabsolute', handleOrientation as EventListener, true);
    window.addEventListener('deviceorientation', handleOrientation, true);

    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const nowMs = Date.now();
        lastRawGpsAtRef.current = nowMs;
        lastDeadReckonTickRef.current = nowMs;

        const { latitude: lat, longitude: lng, accuracy, heading, speed } = pos.coords;
        const hasValidHeading = typeof heading === 'number' && Number.isFinite(heading);
        const hasValidSpeed = typeof speed === 'number' && Number.isFinite(speed) && speed >= 0;
        let rawHeading = lastGpsPosRef.current?.headingDeg ?? 0;

        if (hasValidHeading && (!hasValidSpeed || speed > 0.3)) {
          rawHeading = (heading + 360) % 360;
        } else if (lastGpsPosRef.current) {
          const movedM = haversineMeters(
            lastGpsPosRef.current.lat,
            lastGpsPosRef.current.lng,
            lat,
            lng
          );
          if (movedM >= 1.5) {
            rawHeading = computeBearingDeg(
              lastGpsPosRef.current.lat,
              lastGpsPosRef.current.lng,
              lat,
              lng
            );
          } else if (compassHeadingRef.current !== null) {
            rawHeading = compassHeadingRef.current;
          }
        } else if (compassHeadingRef.current !== null) {
          rawHeading = compassHeadingRef.current;
        }

        // 1) Constant-velocity Kalman Filter smoothing
        const smoothed = kalmanRef.current.update({
          lat,
          lng,
          accuracyM: accuracy,
          speedMs: speed,
          headingDeg: rawHeading,
          timestamp: pos.timestamp || nowMs,
        });

        const resolvedSpeedKmh =
          hasValidSpeed && speed < 0.3
            ? 0
            : hasValidSpeed
              ? Math.round(0.5 * (speed * 3.6) + 0.5 * smoothed.speedKmh)
              : smoothed.speedKmh;

        // 2) Hidden Markov Model (HMM) + Viterbi map matching onto OSM centerline
        const matched = viterbiRef.current.match(
          graphRef.current,
          smoothed.lat,
          smoothed.lng,
          smoothed.headingDeg,
          resolvedSpeedKmh,
          aStarResultRef.current?.backroadCoords
        );
        if (matched) {
          matchedRoadRef.current = matched;
        }

        const outLat = matched ? matched.lat : smoothed.lat;
        const outLng = matched ? matched.lng : smoothed.lng;
        const outHeading =
          matched && resolvedSpeedKmh >= 4
            ? matched.headingDeg
            : resolvedSpeedKmh >= 4
              ? smoothed.headingDeg
              : compassHeadingRef.current ?? matched?.headingDeg ?? smoothed.headingDeg;

        lastValidSpeedKmhRef.current = resolvedSpeedKmh;
        lastGpsPosRef.current = { lat: outLat, lng: outLng, headingDeg: outHeading };

        setGpsError(null);
        setGpsTelemetry({
          lat: outLat,
          lng: outLng,
          accuracyM: accuracy,
          headingDeg: outHeading,
          speedKmh: resolvedSpeedKmh,
          timestamp: pos.timestamp || nowMs,
          matchedStreetName: matched?.streetName,
          isDeadReckoning: false,
          isSimulated: false,
        });
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          setGpsError('Location permission denied. Allow GPS access or use Simulate Movement.');
        } else if (err.code === err.POSITION_UNAVAILABLE) {
          setGpsError('Device GPS signal unavailable.');
        } else {
          setGpsError('Timed out acquiring device GPS fix.');
        }
      },
      {
        enableHighAccuracy: true,
        maximumAge: 1000,
        timeout: 10000,
      }
    );

    // 3) Dead Reckoning projection during temporary GPS/cellular dropouts (>4.5s)
    const drInterval = window.setInterval(() => {
      const now = Date.now();
      const lastRawAt = lastRawGpsAtRef.current;
      if (lastRawAt === 0) return;

      const dropoutMs = now - lastRawAt;
      if (dropoutMs < 4500 || dropoutMs > 25000) return;
      if (!matchedRoadRef.current || !graphRef.current || lastValidSpeedKmhRef.current < 3) return;

      const dtSec = Math.min(2.0, Math.max(0.2, (now - lastDeadReckonTickRef.current) / 1000));
      lastDeadReckonTickRef.current = now;

      const { nextState, decayedSpeedKmh } = advanceDeadReckoning({
        graph: graphRef.current,
        state: matchedRoadRef.current,
        lastSpeedKmh: lastValidSpeedKmhRef.current,
        dtSec,
        dropoutSec: dropoutMs / 1000,
        routeResult: aStarResultRef.current,
      });

      matchedRoadRef.current = nextState;
      lastGpsPosRef.current = {
        lat: nextState.lat,
        lng: nextState.lng,
        headingDeg: nextState.headingDeg,
      };

      setGpsTelemetry((prev) =>
        prev
          ? {
              ...prev,
              lat: nextState.lat,
              lng: nextState.lng,
              headingDeg: nextState.headingDeg,
              speedKmh: decayedSpeedKmh,
              timestamp: now,
              matchedStreetName: nextState.streetName,
              isDeadReckoning: true,
              isSimulated: false,
            }
          : prev
      );
    }, 1000);

    return () => {
      window.clearInterval(drInterval);
      navigator.geolocation.clearWatch(watchId);
      window.removeEventListener(
        'deviceorientationabsolute',
        handleOrientation as EventListener,
        true
      );
      window.removeEventListener('deviceorientation', handleOrientation, true);
    };
  }, [isNavigating, simulateMovement]);

  // Automatic route recalculation if live device GPS drifts > 50m off the planned polyline
  useEffect(() => {
    if (
      !isNavigating ||
      simulateMovement ||
      !gpsTelemetry ||
      gpsTelemetry.isSimulated ||
      gpsTelemetry.isDeadReckoning ||
      !aStarResult ||
      !graph ||
      !destinationPoint
    ) {
      return;
    }

    const navState = getNextManeuverState(aStarResult, gpsTelemetry);
    if (!navState || !navState.gpsLocked || navState.offRouteDistanceM <= 50) {
      return;
    }

    const distToDestM = haversineMeters(
      gpsTelemetry.lat,
      gpsTelemetry.lng,
      destinationPoint.snappedLat,
      destinationPoint.snappedLng
    );
    if (distToDestM <= 35) return;

    const now = Date.now();
    if (now - lastOffRouteRerouteAtRef.current < 8000) return;

    const snapped = snapToNearestNode(graph, gpsTelemetry.lat, gpsTelemetry.lng);
    if (!snapped || snapped.snapDistanceM > 1200) return;
    if (
      originPoint &&
      haversineMeters(
        snapped.snappedLat,
        snapped.snappedLng,
        originPoint.snappedLat,
        originPoint.snappedLng
      ) <= 20
    ) {
      return;
    }

    lastOffRouteRerouteAtRef.current = now;
    setStopPoints((prev) =>
      prev.filter(
        (sp) => haversineMeters(gpsTelemetry.lat, gpsTelemetry.lng, sp.snappedLat, sp.snappedLng) > 45
      )
    );
    setOriginPoint(snapped);
    const noticeMsg = 'Off route (>50m) — route recalculated';
    setProactiveNotice(noticeMsg);
    const clearTimer = window.setTimeout(() => {
      setProactiveNotice((curr) => (curr === noticeMsg ? null : curr));
    }, 5000);

    return () => window.clearTimeout(clearTimer);
  }, [
    isNavigating,
    simulateMovement,
    gpsTelemetry,
    aStarResult,
    graph,
    destinationPoint,
    originPoint,
  ]);

  useEffect(() => {
    setIsNavPanelHidden(isNavigating);
  }, [isNavigating]);

  const handleToggleNavigation = useCallback(() => {
    if (!aStarResult) return;
    setRoutePickMode('idle');
    setIsNavigating((prev) => {
      if (prev) {
        setSimulateMovement(false);
      }
      return !prev;
    });
  }, [aStarResult]);

  const panelHidden = isNavigating && isNavPanelHidden;

  return (
    <main className="relative w-screen h-screen overflow-hidden bg-black">
      {/* Full-Viewport Lusaka OpenStreetMap (2D Overview / 3D GPS Follow) */}
      <LusakaMap
        corridors={corridors}
        backroadSegments={graph?.backroadSegments ?? []}
        fuelStations={fuelStations}
        tomtomIncidents={tomtomTraffic?.incidents ?? []}
        tomtomConfigured={Boolean(tomtomTraffic?.configured)}
        showTrafficLayer={showTrafficLayer}
        showBackroadsLayer={showBackroadsLayer}
        showFuelStations={showFuelStations}
        selectedCorridorId={selectedCorridorId}
        activeHub={activeHub}
        hubFlySignal={hubFlySignal}
        focusCoord={focusCoord}
        routePickMode={routePickMode}
        originPoint={originPoint}
        stopPoints={stopPoints}
        destinationPoint={destinationPoint}
        aStarResult={aStarResult}
        isNavigating={isNavigating}
        simulateMovement={simulateMovement}
        isPanelHidden={panelHidden}
        gpsTelemetry={gpsTelemetry}
        gpsError={gpsError}
        proactiveNotice={proactiveNotice}
        recenterSignal={recenterSignal}
        onSelectCorridor={setSelectedCorridorId}
        onMapClickPoint={handleMapClickPoint}
        onFinishStops={handleFinishStops}
        onViewportChange={handleViewportChange}
        onToggleSimulateMovement={() => setSimulateMovement((s) => !s)}
      />

      {/* Colored Semantic Legend (Desktop top-right beside navigation controls) */}
      {(showTrafficLayer || aStarResult) && !isNavigating && (
        <div className="hidden md:flex fixed top-4 right-14 z-[900] panel-glass rounded-xl px-3.5 py-2 items-center gap-3 text-[11px] text-white pointer-events-auto">
          {aStarResult && (
            <>
              <div className="flex items-center gap-1.5">
                <span className="w-4 h-1 rounded-full bg-emerald-500" />
                <span className="text-emerald-400 font-medium">Optimised</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-4 h-1 rounded-full bg-cyan-400" />
                <span className="text-cyan-300 font-medium">Backroad Detour</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-4 h-0 border-t-2 border-dashed border-rose-400" />
                <span className="text-rose-400 font-medium">Arterial GPS</span>
              </div>
              {showTrafficLayer && <span aria-hidden="true" className="text-neutral-600">|</span>}
            </>
          )}
          {showTrafficLayer && (
            <>
              <div className="flex items-center gap-1.5">
                <span className="w-3.5 h-1 rounded-full bg-emerald-500" />
                <span className="text-emerald-400 font-medium">Free</span>
              </div>
              <span aria-hidden="true" className="text-neutral-600">/</span>
              <div className="flex items-center gap-1.5">
                <span className="w-3.5 h-1 rounded-full bg-amber-500" />
                <span className="text-amber-400 font-medium">Moderate</span>
              </div>
              <span aria-hidden="true" className="text-neutral-600">/</span>
              <div className="flex items-center gap-1.5">
                <span className="w-3.5 h-1 rounded-full bg-rose-500" />
                <span className="text-rose-400 font-medium">Gridlock</span>
              </div>
            </>
          )}
        </div>
      )}

      {/* Responsive Black & White Matte Glass Panel */}
      <DispatcherPanel
        graph={graph}
        corridors={corridors}
        fuelStations={fuelStations}
        tomtomIncidentsCount={tomtomTraffic?.incidents.length ?? 0}
        isLoadingOsm={isLoadingOsm}
        isLoadingViewportMesh={isLoadingViewportMesh}
        isResolvingOsrm={isResolvingOsrm}
        selectedCorridorId={selectedCorridorId}
        activeHub={activeHub}
        conditionsSet={conditionsSet}
        departureMin={departureMin}
        isWeekend={isWeekend}
        vehicle={vehicle}
        rainySeason={rainySeason}
        transitFriction={transitFriction}
        showTrafficLayer={showTrafficLayer}
        showBackroadsLayer={showBackroadsLayer}
        showFuelStations={showFuelStations}
        routePickMode={routePickMode}
        originPoint={originPoint}
        stopPoints={stopPoints}
        destinationPoint={destinationPoint}
        aStarResult={aStarResult}
        isNavigating={isNavigating}
        simulateMovement={simulateMovement}
        isPanelHidden={panelHidden}
        gpsTelemetry={gpsTelemetry}
        gpsError={gpsError}
        onConfirmConditions={() => setConditionsSet(true)}
        onDepartureChange={(min) => {
          setConditionsSet(true);
          setDepartureMin(min);
        }}
        onWeekendToggle={() => {
          setConditionsSet(true);
          setIsWeekend((w) => !w);
        }}
        onVehicleChange={(v) => {
          setConditionsSet(true);
          setVehicle(v);
        }}
        onRainyToggle={() => {
          setConditionsSet(true);
          setRainySeason((r) => !r);
        }}
        onTransitToggle={() => {
          setConditionsSet(true);
          setTransitFriction((t) => !t);
        }}
        onTrafficLayerToggle={() => setShowTrafficLayer((t) => !t)}
        onBackroadsLayerToggle={() => setShowBackroadsLayer((b) => !b)}
        onFuelLayerToggle={() => setShowFuelStations((f) => !f)}
        onSelectCorridor={setSelectedCorridorId}
        onSelectHub={handleSelectHub}
        onStartPickRoute={handleStartPickRoute}
        onStartAddStop={handleStartAddStop}
        onFinishStops={handleFinishStops}
        onRemoveStop={handleRemoveStop}
        onClearRoute={handleClearRoute}
        onToggleNavigation={handleToggleNavigation}
        onToggleSimulateMovement={() => setSimulateMovement((s) => !s)}
        onSetPanelHidden={setIsNavPanelHidden}
        onSyncOverpass={handleSyncOverpass}
        onRecenter={() => setRecenterSignal((s) => s + 1)}
        onAssignGeocodedPlace={handleAssignGeocodedPlace}
      />
    </main>
  );
}
