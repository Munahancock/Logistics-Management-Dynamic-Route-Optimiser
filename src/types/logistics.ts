import type { SpatialKdTree } from '../services/spatialKdTree';

export type VehicleType = 'motorbike' | 'van' | 'truck';

export type CongestionLevel = 'free' | 'moderate' | 'gridlock';

export type OsmHighwayTag =
  | 'motorway'
  | 'trunk'
  | 'primary'
  | 'secondary'
  | 'tertiary'
  | 'unclassified'
  | 'residential'
  | 'living_street'
  | 'service';

export interface MapBounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface OsmNode {
  id: number;
  lat: number;
  lng: number;
}

export interface GraphEdge {
  to: number;
  wayId: number;
  highway: OsmHighwayTag;
  name: string;
  distanceM: number;
  baseSpeedKmh: number;
  surface: string;
}

export interface ZambiaHub {
  id: string;
  name: string;
  province: string;
  lat: number;
  lng: number;
  zoom: number;
  subtitle: string;
}

export interface OsmRoutingGraph {
  nodes: Map<number, OsmNode>;
  adjacencyList: Map<number, GraphEdge[]>;
  gridIndex: Map<string, number[]>;
  kdTree?: SpatialKdTree;
  backroadSegments: [number, number][][];
  nodeCount: number;
  edgeCount: number;
  wayCount: number;
  tier2CellCount?: number;
  source: 'overpass-live' | 'localstorage-cache' | 'bundled-fallback' | 'zambia-hybrid';
}

export interface OsmRoadCorridor {
  id: string;
  name: string;
  roadClass: OsmHighwayTag;
  segments: [number, number][][];
  lengthKm: number;
  surface: string;
  maxSpeedKmh: number;
  center: [number, number];
  bounds: [[number, number], [number, number]];
  isInterCity?: boolean;
  region?: string;
}

export interface CorridorTelemetry extends OsmRoadCorridor {
  speedRatio: number; // 0.14..0.98
  effectiveSpeedKmh: number;
  level: CongestionLevel;
  color: string;
  transitDelayMin: number;
  liveReason?: string;
  liveSeverity?: 'clear' | 'slow' | 'avoid';
}

export interface FuelStation {
  id: string;
  brand: string;
  name: string;
  lat: number;
  lng: number;
  street?: string;
}

export interface SnappedMapPoint {
  clickedLat: number;
  clickedLng: number;
  nodeId: number;
  snappedLat: number;
  snappedLng: number;
  snapDistanceM: number;
}

export interface AStarRouteResult {
  backroadCoords: [number, number][];
  backroadDetourCoords: [number, number][][];
  arterialCoords: [number, number][];
  backroadDistanceKm: number;
  arterialDistanceKm: number;
  backroadDurationMin: number;
  arterialDurationMin: number;
  timeSavedMin: number;
  backroadEdgeCount: number;
  totalEdgeCount: number;
  backroadSharePct: number;
  traversedStreets: string[];
  highwayBreakdown: Record<string, number>;
  maneuvers: RouteManeuver[];
  liveAdjustedCount: number;
  computeTimeMs: number;
  routingEngine?: 'local-astar' | 'osrm-fallback';
}

export type ManeuverAction =
  | 'depart'
  | 'straight'
  | 'slight-left'
  | 'left'
  | 'sharp-left'
  | 'slight-right'
  | 'right'
  | 'sharp-right'
  | 'uturn'
  | 'stop'
  | 'arrive';

export interface RouteManeuver {
  id: string;
  action: ManeuverAction;
  instruction: string;
  streetName: string;
  lat: number;
  lng: number;
  distanceFromStartM: number;
  coordIndex: number;
}

export interface NextManeuverState {
  maneuver: RouteManeuver;
  distanceToTurnM: number;
  distanceRemainingM: number;
  offRouteDistanceM: number;
  liveEtaMin: number;
  isOffRoute: boolean;
  gpsLocked: boolean;
}

export type RoutePickMode = 'idle' | 'origin' | 'destination' | 'stops';

export interface DeviceGpsTelemetry {
  lat: number;
  lng: number;
  accuracyM: number;
  headingDeg: number;
  speedKmh: number;
  timestamp: number;
  matchedStreetName?: string;
  isDeadReckoning?: boolean;
  isSimulated?: boolean;
}

export interface GeocodedPlace {
  label: string;
  subtitle: string;
  lat: number;
  lng: number;
  source: 'google-geocoding' | 'nominatim' | 'zambia-landmarks';
}

export interface LiveCorridorAdjustment {
  corridorName: string;
  severity: 'clear' | 'slow' | 'avoid';
  speedFactor: number;
  avoidPenalty: number;
  liveDelayMin: number;
  reason: string;
}

export interface MapsGroundingLink {
  title: string;
  uri: string;
  snippets: string[];
}

export interface RealTimeMapsIntel {
  fallback?: boolean;
  fetchedAt: number;
  center: { lat: number; lng: number };
  briefingMarkdown: string;
  summary: string;
  proactiveAdvice: string;
  adjustments: LiveCorridorAdjustment[];
  groundingLinks: MapsGroundingLink[];
}

export interface TomTomIncident {
  id: string;
  category: string;
  iconCategory: number;
  magnitudeOfDelay: number; // 0=unknown, 1=minor, 2=moderate, 3=major, 4=undefined/closed
  delaySec: number;
  description: string;
  from: string;
  to: string;
  roadNumbers: string[];
  geometryType: 'Point' | 'LineString';
  coordinates: [number, number] | [number, number][]; // [lat, lng] or [lat, lng][]
}

export interface TomTomFlowSample {
  corridorName: string;
  currentSpeedKmh: number;
  freeFlowSpeedKmh: number;
  confidence: number;
  roadClosure: boolean;
}

export interface TomTomTrafficResponse {
  configured: boolean;
  fallback?: boolean;
  fetchedAt: number;
  incidents: TomTomIncident[];
  flowSamples: TomTomFlowSample[];
  adjustments: LiveCorridorAdjustment[];
}
