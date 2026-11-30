import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bike,
  Car,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CloudRain,
  Crosshair,
  Fuel,
  GitBranch,
  Layers,
  MapPin,
  Navigation,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Truck,
  Users,
  X,
} from 'lucide-react';
import { geocodeZambiaPlace } from '../services/geocodingService';
import { getNextManeuverState } from '../services/osmGraphEngine';
import { formatTimeCAT } from '../services/routingEngine';
import {
  AStarRouteResult,
  CorridorTelemetry,
  DeviceGpsTelemetry,
  FuelStation,
  GeocodedPlace,
  OsmRoutingGraph,
  RoutePickMode,
  SnappedMapPoint,
  VehicleType,
  ZambiaHub,
} from '../types/logistics';

interface DispatcherPanelProps {
  graph: OsmRoutingGraph | null;
  corridors: CorridorTelemetry[];
  fuelStations: FuelStation[];
  tomtomIncidentsCount?: number;
  isLoadingOsm: boolean;
  isLoadingViewportMesh: boolean;
  isResolvingOsrm: boolean;
  selectedCorridorId: string | null;
  activeHub: ZambiaHub | null;
  departureMin: number;
  isWeekend: boolean;
  vehicle: VehicleType;
  rainySeason: boolean;
  transitFriction: boolean;
  showTrafficLayer: boolean;
  showBackroadsLayer: boolean;
  showFuelStations: boolean;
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
  onDepartureChange: (min: number) => void;
  onWeekendToggle: () => void;
  onVehicleChange: (v: VehicleType) => void;
  onRainyToggle: () => void;
  onTransitToggle: () => void;
  onTrafficLayerToggle: () => void;
  onBackroadsLayerToggle: () => void;
  onFuelLayerToggle: () => void;
  onSelectCorridor: (corridorId: string) => void;
  onSelectHub: (hub: ZambiaHub | null) => void;
  onStartPickRoute: () => void;
  onStartAddStop: () => void;
  onFinishStops: () => void;
  onRemoveStop: (index: number) => void;
  onClearRoute: () => void;
  onToggleNavigation: () => void;
  onToggleSimulateMovement: () => void;
  onSetPanelHidden: (hidden: boolean) => void;
  onSyncOverpass: () => void;
  onRecenter: () => void;
  onAssignGeocodedPlace: (place: GeocodedPlace, role: 'origin' | 'destination' | 'stop') => void;
}

type PanelTab = 'router' | 'corridors' | 'fleet';
type ClassFilter = 'all' | 'intercity' | 'urban' | 'backroads';

export const DispatcherPanel: React.FC<DispatcherPanelProps> = ({
  graph,
  corridors,
  fuelStations,
  tomtomIncidentsCount = 0,
  isLoadingOsm,
  isLoadingViewportMesh,
  isResolvingOsrm,
  selectedCorridorId,
  activeHub,
  departureMin,
  isWeekend,
  vehicle,
  rainySeason,
  transitFriction,
  showTrafficLayer,
  showBackroadsLayer,
  showFuelStations,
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
  onDepartureChange,
  onWeekendToggle,
  onVehicleChange,
  onRainyToggle,
  onTransitToggle,
  onTrafficLayerToggle,
  onBackroadsLayerToggle,
  onFuelLayerToggle,
  onSelectCorridor,
  onSelectHub,
  onStartPickRoute,
  onStartAddStop,
  onFinishStops,
  onRemoveStop,
  onClearRoute,
  onToggleNavigation,
  onToggleSimulateMovement,
  onSetPanelHidden,
  onSyncOverpass,
  onRecenter,
  onAssignGeocodedPlace,
}) => {
  const [activeTab, setActiveTab] = useState<PanelTab>('router');
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [classFilter, setClassFilter] = useState<ClassFilter>('all');
  const [placeQuery, setPlaceQuery] = useState('');
  const [placeResults, setPlaceResults] = useState<GeocodedPlace[]>([]);
  const [isGeocoding, setIsGeocoding] = useState(false);

  const dragStartYRef = useRef<number | null>(null);

  useEffect(() => {
    const trimmed = placeQuery.trim();
    if (trimmed.length < 2) {
      setPlaceResults([]);
      setIsGeocoding(false);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setIsGeocoding(true);
      geocodeZambiaPlace(trimmed, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setPlaceResults(res.slice(0, 4));
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setPlaceResults([]);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setIsGeocoding(false);
          }
        });
    }, 280);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [placeQuery]);

  const handleTouchStart = (e: React.PointerEvent) => {
    dragStartYRef.current = e.clientY;
  };

  const handleTouchEnd = (e: React.PointerEvent) => {
    if (dragStartYRef.current === null) return;
    const deltaY = e.clientY - dragStartYRef.current;
    dragStartYRef.current = null;
    if (deltaY < -28) {
      setMobileExpanded(true);
    } else if (deltaY > 28) {
      setMobileExpanded(false);
    }
  };

  const peakLabel =
    departureMin >= 420 && departureMin <= 540
      ? isWeekend
        ? 'Weekend Morning'
        : 'Morning Peak'
      : departureMin >= 720 && departureMin <= 840
        ? 'Midday Transit Surge'
        : departureMin >= 990 && departureMin <= 1140
          ? isWeekend
            ? 'Weekend Evening'
            : 'Evening Gridlock'
          : 'Off-Peak Flow';

  const filteredCorridors = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return corridors.filter((c) => {
      const isMajor =
        c.roadClass === 'motorway' || c.roadClass === 'trunk' || c.roadClass === 'primary';
      if (classFilter === 'intercity' && !c.isInterCity) return false;
      if (classFilter === 'urban' && (c.isInterCity || (!isMajor && c.roadClass !== 'secondary'))) {
        return false;
      }
      if (classFilter === 'backroads' && (c.isInterCity || isMajor || c.roadClass === 'secondary')) {
        return false;
      }
      if (
        q &&
        !c.name.toLowerCase().includes(q) &&
        !(c.region ?? '').toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [corridors, searchQuery, classFilter]);

  const liveNavState = useMemo(
    () => (isNavigating && aStarResult ? getNextManeuverState(aStarResult, gpsTelemetry) : null),
    [isNavigating, aStarResult, gpsTelemetry]
  );

  const formatDurationLabel = (mins: number) => {
    if (mins < 60) return `${mins} min`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  };

  const formatRemainingDistLabel = (meters: number) => {
    if (meters < 1000) return `${meters} m`;
    return `${(meters / 1000).toFixed(2)} km`;
  };

  return (
    <>
      {isNavigating && isPanelHidden && (
        <button
          type="button"
          onClick={() => {
            setMobileExpanded(true);
            onSetPanelHidden(false);
          }}
          aria-label="Show navigation panel"
          title="Open navigation panel"
          className="fixed left-0 top-1/2 -translate-y-1/2 z-[1000] panel-glass rounded-r-2xl border-l-0 pl-2 pr-2.5 py-3.5 flex items-center gap-1.5 text-white hover:bg-neutral-900/95 transition-transform duration-200 active:scale-95"
        >
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
          <ChevronRight className="w-4 h-4 text-white" />
        </button>
      )}

      <aside
        aria-label="Lusaka Route Panel"
        aria-hidden={isPanelHidden}
        className={`
          panel-glass z-[1000] fixed flex flex-col text-white
          left-0 right-0 bottom-0 rounded-t-[24px]
          md:left-4 md:top-4 md:bottom-4 md:right-auto md:w-[390px] md:rounded-2xl
          transition-[transform,max-height,opacity] duration-300 ease-out
          ${isPanelHidden ? '-translate-x-[calc(100%+24px)] opacity-0 pointer-events-none' : 'translate-x-0 opacity-100'}
          ${mobileExpanded ? 'max-h-[62vh]' : 'max-h-[144px] md:max-h-none'}
        `}
      >
      {/* Mobile Drag Handle */}
      <div
        onPointerDown={handleTouchStart}
        onPointerUp={handleTouchEnd}
        className="md:hidden flex flex-col items-center pt-2 pb-1 px-4 cursor-grab active:cursor-grabbing shrink-0"
      >
        <button
          type="button"
          onClick={() => setMobileExpanded((prev) => !prev)}
          aria-label={mobileExpanded ? 'Collapse panel' : 'Expand panel'}
          className="w-10 h-1.5 rounded-full bg-white/30 hover:bg-white/50 transition-colors mb-2"
        />
      </div>

      {/* Header Row */}
      <div className="px-4 pt-1 pb-3 md:pt-4 border-b border-white/15 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-lg font-bold tracking-tight text-white">Lusaka</h1>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onSyncOverpass}
              disabled={isLoadingOsm}
              title="Sync visible Lusaka OSM roads from Overpass API"
              className="p-2 rounded-lg bg-neutral-900 hover:bg-neutral-800 border border-white/15 text-neutral-200 hover:text-white transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingOsm || isLoadingViewportMesh ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onRecenter}
              title={activeHub ? `Recenter on ${activeHub.name}` : 'Recenter map'}
              className="p-2 rounded-lg bg-neutral-900 hover:bg-neutral-800 border border-white/15 text-neutral-200 hover:text-white transition-colors"
            >
              <Crosshair className="w-3.5 h-3.5" />
            </button>
            {isNavigating && !isPanelHidden && (
              <button
                type="button"
                onClick={() => onSetPanelHidden(true)}
                title="Hide panel to side"
                aria-label="Hide panel to side"
                className="p-2 rounded-lg bg-neutral-900 hover:bg-neutral-800 border border-white/15 text-neutral-200 hover:text-white transition-colors"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setMobileExpanded((prev) => !prev)}
              className="md:hidden p-2 rounded-lg bg-neutral-900 hover:bg-neutral-800 border border-white/15 text-neutral-200 transition-colors"
              aria-label={mobileExpanded ? 'Collapse sheet' : 'Expand sheet'}
            >
              {mobileExpanded ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronUp className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Scrollable Controls Body */}
      <div
        className={`flex-1 overflow-y-auto panel-scroll px-4 py-3 space-y-4 ${
          mobileExpanded ? 'block' : 'hidden md:block'
        }`}
      >
        {/* Black & White Segmented Tabs */}
        <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-black/70 border border-white/15">
          <button
            type="button"
            onClick={() => setActiveTab('router')}
            className={`py-1.5 px-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'router'
                ? 'bg-white text-black font-semibold'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Route
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('corridors')}
            className={`py-1.5 px-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'corridors'
                ? 'bg-white text-black font-semibold'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Corridors
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('fleet')}
            className={`py-1.5 px-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'fleet'
                ? 'bg-white text-black font-semibold'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Fleet &amp; Layers
          </button>
        </div>

        {/* TAB 1: Interactive Route */}
        {activeTab === 'router' && (
          <div className="space-y-4">
            {/* Landmark / Address Search (Geocoding API + Spatial k-d Tree Snap) */}
            <div className="space-y-1.5">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={placeQuery}
                  onChange={(e) => setPlaceQuery(e.target.value)}
                  disabled={!graph || isNavigating}
                  placeholder="Search Manda Hill, Kanyama, Kabulonga..."
                  aria-label="Search Lusaka landmark or address"
                  className="w-full rounded-xl bg-black/75 border border-white/15 pl-8 pr-8 py-2 text-xs text-white placeholder:text-neutral-500 focus:outline-none focus:border-white/40 disabled:opacity-50"
                />
                {placeQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setPlaceQuery('');
                      setPlaceResults([]);
                    }}
                    aria-label="Clear place search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {isGeocoding && (
                <div className="rounded-xl bg-black/75 border border-white/15 px-3 py-2 text-[11px] text-neutral-400">
                  Locating address &amp; snapping to OSM node...
                </div>
              )}

              {!isGeocoding && placeResults.length > 0 && (
                <div className="divide-y divide-white/10 rounded-xl bg-black/85 border border-white/20 overflow-hidden">
                  {placeResults.map((place, idx) => (
                    <div
                      key={`${place.label}-${idx}`}
                      className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-white truncate">{place.label}</div>
                        <div className="text-[10px] text-neutral-400 truncate">{place.subtitle}</div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            onAssignGeocodedPlace(place, 'origin');
                            setPlaceQuery('');
                            setPlaceResults([]);
                          }}
                          className="px-2 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500 text-emerald-300 hover:text-black border border-emerald-500/40 text-[10px] font-semibold transition-colors"
                        >
                          Set A
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            onAssignGeocodedPlace(place, 'destination');
                            setPlaceQuery('');
                            setPlaceResults([]);
                          }}
                          className="px-2 py-1 rounded-lg bg-white/15 hover:bg-white text-white hover:text-black border border-white/25 text-[10px] font-semibold transition-colors"
                        >
                          Set B
                        </button>
                        {originPoint && destinationPoint && (
                          <button
                            type="button"
                            onClick={() => {
                              onAssignGeocodedPlace(place, 'stop');
                              setPlaceQuery('');
                              setPlaceResults([]);
                            }}
                            className="px-2 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500 text-amber-300 hover:text-black border border-amber-500/40 text-[10px] font-semibold transition-colors"
                          >
                            +Stop
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Step 1: Click Map to Route Sequence Controls */}
            <div className="flex items-center gap-2">
              {routePickMode === 'stops' ? (
                <>
                  <button
                    type="button"
                    onClick={() => setMobileExpanded(false)}
                    className="flex-1 flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-xl text-xs font-semibold border bg-amber-500 border-amber-400 text-black transition-colors"
                  >
                    <MapPin className="w-3.5 h-3.5" />
                    <span>Click Map: Stop {stopPoints.length + 1}</span>
                  </button>
                  <button
                    type="button"
                    onClick={onFinishStops}
                    className="py-2.5 px-3.5 rounded-xl bg-white text-black text-xs font-semibold hover:bg-neutral-200 transition-colors"
                  >
                    Done
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setMobileExpanded(false);
                    onStartPickRoute();
                  }}
                  disabled={!graph || isNavigating}
                  className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-xl text-xs font-semibold border transition-colors disabled:opacity-50 ${
                    routePickMode !== 'idle'
                      ? 'bg-emerald-500 border-emerald-400 text-black'
                      : 'bg-white border-white text-black hover:bg-neutral-200'
                  }`}
                >
                  <MapPin className="w-3.5 h-3.5" />
                  <span>
                    {routePickMode === 'origin'
                      ? 'Click Map: Origin (A)'
                      : routePickMode === 'destination'
                        ? 'Click Map: Dest (B)'
                        : 'Click Map to Route'}
                  </span>
                </button>
              )}

              {(originPoint || destinationPoint || stopPoints.length > 0) && !isNavigating && (
                <button
                  type="button"
                  onClick={onClearRoute}
                  title="Clear route"
                  className="p-2.5 rounded-xl bg-neutral-900 border border-white/15 text-neutral-300 hover:text-white transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Snapped Waypoints: Origin A -> Optional Stops -> Destination B */}
            <div className="divide-y divide-white/10 rounded-xl bg-black/65 border border-white/15 text-xs">
              <div className="flex items-center justify-between px-3 py-2.5">
                <div className="flex items-center gap-2">
                  <span className="w-5 h-5 rounded-full bg-black border-2 border-emerald-400 font-mono-tabular text-[10px] font-bold flex items-center justify-center">
                    A
                  </span>
                  <span className="text-neutral-300">Origin</span>
                </div>
                <span className="font-mono-tabular text-[11px] text-neutral-300">
                  {originPoint
                    ? `#${originPoint.nodeId} (${originPoint.snapDistanceM}m snap)`
                    : 'Not set'}
                </span>
              </div>

              {stopPoints.map((sp, idx) => (
                <div key={`${sp.nodeId}-${idx}`} className="flex items-center justify-between px-3 py-2">
                  <div className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-black border-2 border-amber-400 font-mono-tabular text-[10px] font-bold flex items-center justify-center">
                      {idx + 1}
                    </span>
                    <span className="text-neutral-300">Stop {idx + 1}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono-tabular text-[11px] text-neutral-300">
                      #{sp.nodeId} ({sp.snapDistanceM}m)
                    </span>
                    {!isNavigating && (
                      <button
                        type="button"
                        onClick={() => onRemoveStop(idx)}
                        aria-label={`Remove stop ${idx + 1}`}
                        className="p-1 rounded-md text-neutral-400 hover:text-white hover:bg-white/10 transition-colors"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              ))}

              <div className="flex items-center justify-between px-3 py-2.5">
                <div className="flex items-center gap-2">
                  <span className="w-5 h-5 rounded-full bg-black border-2 border-white font-mono-tabular text-[10px] font-bold flex items-center justify-center">
                    B
                  </span>
                  <span className="text-neutral-300">Destination</span>
                </div>
                <span className="font-mono-tabular text-[11px] text-neutral-300">
                  {destinationPoint
                    ? `#${destinationPoint.nodeId} (${destinationPoint.snapDistanceM}m snap)`
                    : 'Not set'}
                </span>
              </div>
            </div>

            {originPoint && destinationPoint && routePickMode === 'idle' && !isNavigating && (
              <button
                type="button"
                onClick={() => {
                  setMobileExpanded(false);
                  onStartAddStop();
                }}
                className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-neutral-900/90 hover:bg-neutral-800 border border-white/15 text-xs font-medium text-neutral-200 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Stop on Map</span>
              </button>
            )}

            {/* Route Summary & Live Device GPS Readout */}
            {isResolvingOsrm && !aStarResult ? (
              <div className="rounded-xl bg-black/65 border border-white/15 p-3 text-xs text-neutral-300">
                Calculating Lusaka route via OSRM...
              </div>
            ) : aStarResult ? (
              <div className="space-y-2.5">
                <div className="rounded-xl bg-black/65 border border-white/15 p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-neutral-300">
                      {isNavigating && liveNavState?.gpsLocked ? 'Live ETA' : 'Estimated Duration'}
                    </span>
                    <span className="font-mono-tabular font-semibold text-white">
                      {isNavigating && liveNavState?.gpsLocked
                        ? formatDurationLabel(liveNavState.liveEtaMin)
                        : formatDurationLabel(aStarResult.backroadDurationMin)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-neutral-300">
                      {isNavigating && liveNavState?.gpsLocked ? 'Remaining Distance' : 'Distance'}
                    </span>
                    <span className="font-mono-tabular font-semibold text-white">
                      {isNavigating && liveNavState?.gpsLocked
                        ? formatRemainingDistLabel(liveNavState.distanceRemainingM)
                        : `${aStarResult.backroadDistanceKm} km`}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-neutral-300">Time Saved</span>
                    <span className="font-mono-tabular font-semibold text-emerald-400">
                      +{formatDurationLabel(aStarResult.timeSavedMin)}
                    </span>
                  </div>
                  {aStarResult.routingEngine === 'osrm-fallback' && (
                    <div className="pt-1 border-t border-white/10 flex items-center justify-between text-[10px] text-neutral-400">
                      <span>Routing Engine</span>
                      <span className="text-neutral-200 font-medium">OSRM National Highway</span>
                    </div>
                  )}
                </div>

                {isNavigating && (
                  <div className="rounded-xl bg-black/75 border border-emerald-500/40 p-3 space-y-2 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-emerald-400 font-semibold">
                        {simulateMovement ? 'Simulated GPS (Desktop)' : 'Live Device GPS'}
                      </span>
                      <span className="font-mono-tabular text-[11px] text-neutral-300">
                        {simulateMovement
                          ? 'Fallback'
                          : gpsTelemetry
                            ? `±${Math.round(gpsTelemetry.accuracyM)}m`
                            : 'Acquiring...'}
                      </span>
                    </div>
                    {gpsError && !simulateMovement ? (
                      <div className="text-[11px] text-rose-400">{gpsError}</div>
                    ) : gpsTelemetry && liveNavState ? (
                      <div className="flex items-center justify-between text-[11px] text-neutral-300 font-mono-tabular">
                        <span>
                          {gpsTelemetry.speedKmh} km/h · {Math.round(gpsTelemetry.headingDeg)}°
                        </span>
                        <span>
                          {formatRemainingDistLabel(liveNavState.distanceRemainingM)} left
                        </span>
                      </div>
                    ) : (
                      <div className="text-[11px] text-neutral-400">
                        Waiting for device GPS coordinates...
                      </div>
                    )}

                    {(gpsError !== null || simulateMovement || !gpsTelemetry) && (
                      <button
                        type="button"
                        onClick={onToggleSimulateMovement}
                        className={`w-full py-1.5 px-2.5 rounded-lg border text-[11px] font-semibold transition-colors ${
                          simulateMovement
                            ? 'bg-amber-400/20 border-amber-400/50 text-amber-200 hover:bg-amber-400/30'
                            : 'bg-white/10 border-white/20 text-neutral-200 hover:bg-white hover:text-black'
                        }`}
                      >
                        {simulateMovement ? 'Switch Back to Live Device GPS' : 'Simulate Movement (Desktop Fallback)'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-xl bg-black/50 border border-white/10 p-3 text-[11px] text-neutral-400 leading-relaxed">
                Click <strong className="text-white">Click Map to Route</strong> first, then tap
                the map to set Origin (<strong className="text-white">A</strong>), Destination (
                <strong className="text-white">B</strong>), and any optional Stops before starting
                3D GPS navigation.
              </div>
            )}
          </div>
        )}

        {/* TAB 2: Time of Day & Live OSM Corridors */}
        {activeTab === 'corridors' && (
          <div className="space-y-4">
            {/* Departure Time Slider */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-neutral-200">Time of Day (CAT)</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onWeekendToggle}
                    className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border transition-colors ${
                      isWeekend
                        ? 'bg-neutral-900 text-neutral-200 border-white/25'
                        : 'bg-white text-black border-white'
                    }`}
                  >
                    {isWeekend ? 'Weekend' : 'Weekday'}
                  </button>
                  <span className="text-[11px] text-neutral-400">{peakLabel}</span>
                  <span className="font-mono-tabular font-semibold text-white">
                    {formatTimeCAT(departureMin)}
                  </span>
                </div>
              </div>
              <input
                type="range"
                min={0}
                max={1425}
                step={15}
                value={departureMin}
                onChange={(e) => onDepartureChange(Number(e.target.value))}
                aria-label="Time of day in Central Africa Time"
                className="w-full panel-slider"
              />
              <div className="flex justify-between text-[10px] font-mono-tabular text-neutral-500">
                <span>00:00</span>
                <span>06:00</span>
                <span>12:00</span>
                <span>18:00</span>
                <span>23:45</span>
              </div>
            </div>

            {/* Live OSM Corridor Filter & Search */}
            <div className="space-y-2 pt-2 border-t border-white/15">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-neutral-200">Lusaka Road Corridors</span>
                <span className="text-[11px] text-neutral-400 tabular-nums">
                  {tomtomIncidentsCount > 0 ? `${tomtomIncidentsCount} live · ` : ''}
                  {filteredCorridors.length} shown
                </span>
              </div>

              <div className="relative">
                <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter Lusaka streets, T1-T5, M9..."
                  className="w-full rounded-xl bg-black/75 border border-white/15 pl-8 pr-3 py-2 text-xs text-white placeholder:text-neutral-500 focus:outline-none focus:border-white/40"
                />
              </div>

              <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-black/60 border border-white/15">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'intercity', label: 'Inter-City' },
                    { id: 'urban', label: 'Urban' },
                    { id: 'backroads', label: 'Backroads' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setClassFilter(item.id)}
                    className={`py-1 px-1.5 rounded-lg text-[10px] font-medium transition-colors whitespace-nowrap ${
                      classFilter === item.id
                        ? 'bg-white text-black font-semibold'
                        : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {isLoadingOsm && corridors.length === 0 ? (
                <div className="rounded-xl bg-black/60 border border-white/15 p-4 text-center space-y-1.5">
                  <div className="text-xs font-medium text-white">Loading Lusaka OSM Graph...</div>
                  <div className="text-[11px] text-neutral-400">
                    Building highway &amp; urban spatial index
                  </div>
                </div>
              ) : filteredCorridors.length === 0 ? (
                <div className="rounded-xl bg-black/60 border border-white/15 p-4 text-center text-xs text-neutral-400">
                  No matching corridors found
                </div>
              ) : (
                <div className="divide-y divide-white/10 rounded-xl bg-black/65 border border-white/15">
                  {filteredCorridors.map((cor) => {
                    const isSelected = cor.id === selectedCorridorId;
                    const statusText =
                      cor.level === 'free'
                        ? 'Free flow'
                        : cor.level === 'moderate'
                          ? 'Moderate'
                          : 'Gridlock';

                    return (
                      <button
                        key={cor.id}
                        type="button"
                        onClick={() => onSelectCorridor(cor.id)}
                        className={`w-full text-left flex items-center justify-between px-3 py-2.5 text-xs gap-2 transition-colors ${
                          isSelected ? 'bg-white/10' : 'hover:bg-white/5'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span
                            className="w-2 h-6 rounded-full shrink-0"
                            style={{ backgroundColor: cor.color }}
                            aria-hidden="true"
                          />
                          <div className="min-w-0">
                            <div className="font-medium text-white truncate">{cor.name}</div>
                            <div className="text-[10px] text-neutral-400 capitalize truncate">
                              {cor.region ? `${cor.region} · ` : ''}
                              {cor.roadClass.replace('_', ' ')} · {cor.lengthKm} km
                              {cor.transitDelayMin > 0 ? (
                                <span className="text-orange-400">
                                  {' '}
                                  · +{cor.transitDelayMin}m lag
                                </span>
                              ) : null}
                            </div>
                            {cor.liveReason && (
                              <div className="text-[10px] text-neutral-300 truncate mt-0.5">
                                {cor.liveReason}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="text-right font-mono-tabular shrink-0">
                          <div className="text-xs font-semibold" style={{ color: cor.color }}>
                            {cor.effectiveSpeedKmh} km/h
                          </div>
                          <div className="text-[10px] text-neutral-400">{statusText}</div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: Fleet Vehicle, Friction Modifiers & Map Layers */}
        {activeTab === 'fleet' && (
          <div className="space-y-4">
            {/* Vehicle Class Selector */}
            <div className="space-y-2">
              <div className="text-xs font-medium text-neutral-200">Fleet Vehicle Class</div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    {
                      id: 'motorbike',
                      label: 'Motorbike',
                      sub: 'Compound cuts',
                      Icon: Bike,
                    },
                    {
                      id: 'van',
                      label: 'Delivery Van',
                      sub: 'Residential OK',
                      Icon: Car,
                    },
                    {
                      id: 'truck',
                      label: 'Box Truck',
                      sub: 'Wide collectors',
                      Icon: Truck,
                    },
                  ] as const
                ).map(({ id, label, sub, Icon }) => {
                  const active = vehicle === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onVehicleChange(id)}
                      className={`p-2.5 rounded-xl border text-left transition-colors ${
                        active
                          ? 'bg-white border-white text-black'
                          : 'bg-neutral-950/70 border-white/15 text-neutral-300 hover:border-white/35'
                      }`}
                    >
                      <Icon
                        className={`w-4 h-4 mb-1.5 ${active ? 'text-black' : 'text-neutral-400'}`}
                      />
                      <div className="text-xs font-semibold whitespace-nowrap">{label}</div>
                      <div
                        className={`text-[10px] mt-0.5 truncate ${
                          active ? 'text-neutral-700' : 'text-neutral-500'
                        }`}
                      >
                        {sub}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Lusaka Friction Modifiers */}
            <div className="space-y-2 pt-2 border-t border-white/15">
              <div className="text-xs font-medium text-neutral-200">Lusaka Friction Modifiers</div>

              <button
                type="button"
                onClick={onRainyToggle}
                className={`w-full flex items-center justify-between p-3 rounded-xl border text-left transition-colors ${
                  rainySeason
                    ? 'bg-white text-black border-white'
                    : 'bg-neutral-950/70 border-white/15 text-neutral-200 hover:border-white/35'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <CloudRain
                    className={`w-4 h-4 shrink-0 ${
                      rainySeason ? 'text-black' : 'text-neutral-400'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold">Rainy Season Mode</div>
                    <div
                      className={`text-[11px] truncate ${
                        rainySeason ? 'text-neutral-700' : 'text-neutral-400'
                      }`}
                    >
                      -30% secondary, backroad &amp; unpaved speeds
                    </div>
                  </div>
                </div>
                <span
                  className={`font-mono-tabular text-[11px] font-semibold shrink-0 ${
                    rainySeason ? 'text-black' : 'text-neutral-500'
                  }`}
                >
                  {rainySeason ? 'ON' : 'OFF'}
                </span>
              </button>

              <button
                type="button"
                onClick={onTransitToggle}
                className={`w-full flex items-center justify-between p-3 rounded-xl border text-left transition-colors ${
                  transitFriction
                    ? 'bg-white text-black border-white'
                    : 'bg-neutral-950/70 border-white/15 text-neutral-200 hover:border-white/35'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Users
                    className={`w-4 h-4 shrink-0 ${
                      transitFriction ? 'text-black' : 'text-orange-400'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold">Minibus Corridor Friction</div>
                    <div
                      className={`text-[11px] truncate ${
                        transitFriction ? 'text-neutral-700' : 'text-neutral-400'
                      }`}
                    >
                      Minibus boarding delays on trunk &amp; primary roads
                    </div>
                  </div>
                </div>
                <span
                  className={`font-mono-tabular text-[11px] font-semibold shrink-0 ${
                    transitFriction ? 'text-black' : 'text-neutral-500'
                  }`}
                >
                  {transitFriction ? 'ON' : 'OFF'}
                </span>
              </button>
            </div>

            {/* Map Layers */}
            <div className="space-y-2 pt-2 border-t border-white/15">
              <div className="text-xs font-medium text-neutral-200">OpenStreetMap Layers</div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={onTrafficLayerToggle}
                  className={`flex items-center gap-2 p-2.5 rounded-xl border text-left transition-colors ${
                    showTrafficLayer
                      ? 'bg-white text-black border-white'
                      : 'bg-neutral-950/70 border-white/15 text-neutral-300 hover:border-white/35'
                  }`}
                >
                  <Layers
                    className={`w-4 h-4 shrink-0 ${
                      showTrafficLayer ? 'text-emerald-600' : 'text-neutral-400'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold truncate">Corridors</div>
                    <div
                      className={`text-[10px] ${
                        showTrafficLayer ? 'text-neutral-700' : 'text-neutral-500'
                      }`}
                    >
                      {showTrafficLayer ? `${corridors.length} active` : 'Hidden'}
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={onBackroadsLayerToggle}
                  className={`flex items-center gap-2 p-2.5 rounded-xl border text-left transition-colors ${
                    showBackroadsLayer
                      ? 'bg-white text-black border-white'
                      : 'bg-neutral-950/70 border-white/15 text-neutral-300 hover:border-white/35'
                  }`}
                >
                  <GitBranch
                    className={`w-4 h-4 shrink-0 ${
                      showBackroadsLayer ? 'text-cyan-600' : 'text-neutral-400'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold truncate">Backroads</div>
                    <div
                      className={`text-[10px] ${
                        showBackroadsLayer ? 'text-neutral-700' : 'text-neutral-500'
                      }`}
                    >
                      {showBackroadsLayer
                        ? `${graph?.backroadSegments.length ?? 0} links`
                        : 'Hidden'}
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={onFuelLayerToggle}
                  className={`col-span-2 flex items-center gap-2 p-2.5 rounded-xl border text-left transition-colors ${
                    showFuelStations
                      ? 'bg-white text-black border-white'
                      : 'bg-neutral-950/70 border-white/15 text-neutral-300 hover:border-white/35'
                  }`}
                >
                  <Fuel
                    className={`w-4 h-4 shrink-0 ${
                      showFuelStations ? 'text-amber-600' : 'text-neutral-400'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold truncate">Fuel Stations</div>
                    <div
                      className={`text-[10px] ${
                        showFuelStations ? 'text-neutral-700' : 'text-neutral-500'
                      }`}
                    >
                      {showFuelStations ? `${fuelStations.length} OSM POIs` : 'Hidden'}
                    </div>
                  </div>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Start Navigation Footer */}
      <div className="px-4 py-3 border-t border-white/15 shrink-0 bg-black/50 md:rounded-b-2xl">
        <button
          type="button"
          onClick={() => {
            if (!aStarResult) return;
            setMobileExpanded(false);
            onToggleNavigation();
          }}
          disabled={!graph || !aStarResult}
          title={
            !aStarResult
              ? 'Use Click Map to Route to set points A and B first'
              : isNavigating
                ? 'Exit 3D GPS navigation'
                : 'Start 3D GPS navigation'
          }
          className={`w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl text-xs font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
            isNavigating
              ? 'bg-emerald-500 hover:bg-emerald-400 text-black'
              : 'bg-white hover:bg-neutral-200 text-black'
          }`}
        >
          {isNavigating ? (
            <>
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>Stop Navigation</span>
              {gpsTelemetry && (
                <span className="font-mono-tabular text-[11px] font-medium opacity-80">
                  · {gpsTelemetry.speedKmh} km/h
                </span>
              )}
            </>
          ) : (
            <>
              <Navigation className="w-3.5 h-3.5" />
              <span>Start Navigation</span>
            </>
          )}
        </button>
      </div>
    </aside>
    </>
  );
};
