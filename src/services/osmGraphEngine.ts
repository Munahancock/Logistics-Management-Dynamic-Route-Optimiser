import {
  AStarRouteResult,
  DeviceGpsTelemetry,
  FuelStation,
  GraphEdge,
  LiveCorridorAdjustment,
  ManeuverAction,
  NextManeuverState,
  OsmHighwayTag,
  OsmNode,
  OsmRoadCorridor,
  OsmRoutingGraph,
  RouteManeuver,
  SnappedMapPoint,
  VehicleType,
} from '../types/logistics';
import { SpatialKdTree } from './spatialKdTree';

export interface GraphRoutingOptions {
  departureMin: number;
  isWeekend: boolean;
  vehicle: VehicleType;
  rainySeason: boolean;
  transitFriction: boolean;
  liveAdjustments?: LiveCorridorAdjustment[];
}

const URBAN_CHOKE_ARTERIES_RE =
  /great east|kafue|lumumba|cairo|independence|president|broadway|kabelenga|obote|mosi-oa-tunya/i;
const INTER_CITY_HIGHWAY_RE =
  /\b(T[1-5]|M1|M3|M9|M13)\b|great north|copperbelt|livingstone|mongu|solwezi|kasama|chembe|chirundu|mumbwa|kaoma/i;

function normalizeStreetKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\broad\b/g, 'rd')
    .replace(/\bavenue\b/g, 'ave')
    .replace(/\bdrive\b/g, 'dr')
    .replace(/\bstreet\b/g, 'st')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function findLiveAdjustment(
  streetName: string,
  adjustments?: LiveCorridorAdjustment[]
): LiveCorridorAdjustment | undefined {
  if (!adjustments || adjustments.length === 0 || !streetName) return undefined;
  const target = normalizeStreetKey(streetName);
  if (!target || /link$/.test(target)) return undefined;

  for (const adj of adjustments) {
    const candidate = normalizeStreetKey(adj.corridorName);
    if (!candidate) continue;
    if (candidate === target || target.includes(candidate) || candidate.includes(target)) {
      return adj;
    }
  }
  return undefined;
}

export interface CompactLusakaGraphJson {
  bbox: [number, number, number, number];
  /** nodeId -> [lat, lng] */
  n: Record<string, [number, number]>;
  /** [wayId, highway, name, maxspeedKmh, surface, oneway(0|1|-1), nodeIds[]] */
  w: [number, string, string, number, string, number, number[]][];
  /** [id, lat, lng, name, brand, street] */
  f: [number, number, number, string, string, string][];
}

const VALID_HIGHWAYS = new Set<OsmHighwayTag>([
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'unclassified',
  'residential',
  'living_street',
  'service',
]);

const BACKROAD_HIGHWAYS = new Set<OsmHighwayTag>([
  'tertiary',
  'unclassified',
  'residential',
  'living_street',
]);

const GRID_STEP = 0.0025; // ~275m spatial bucket

export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function normalizeHighwayTag(hw: string | undefined): OsmHighwayTag | null {
  if (!hw) return null;
  const base = hw.replace(/_link$/, '') as OsmHighwayTag;
  return VALID_HIGHWAYS.has(base) ? base : null;
}

/**
 * Realistic Lusaka baseline speed priors for OSM road classes
 */
export function getLusakaSpeedPriorKmh(
  highway: OsmHighwayTag,
  taggedMaxSpeed?: number,
  streetName = ''
): number {
  if (taggedMaxSpeed && taggedMaxSpeed >= 15 && taggedMaxSpeed <= 120) {
    return taggedMaxSpeed;
  }
  const isInterCity = INTER_CITY_HIGHWAY_RE.test(streetName);
  switch (highway) {
    case 'motorway':
    case 'trunk':
      return isInterCity ? 90 : 62;
    case 'primary':
      return isInterCity ? 82 : 58;
    case 'secondary':
      return isInterCity ? 68 : 46;
    case 'tertiary':
      return 28;
    case 'unclassified':
      return 20;
    case 'residential':
      return 18;
    case 'living_street':
      return 15;
    case 'service':
      return 14;
  }
}

function gridKey(lat: number, lng: number): string {
  return `${Math.floor(lat / GRID_STEP)}:${Math.floor(lng / GRID_STEP)}`;
}

function gaussianPeak(x: number, center: number, sigma: number): number {
  const z = (x - center) / sigma;
  return Math.exp(-0.5 * z * z);
}

/**
 * Computes time-of-day congestion wave intensity [0..1] including t+15 & t+30 predictive lookahead
 */
function computePredictivePeakWave(
  departureMin: number,
  isWeekend: boolean,
  isMajorArterial: boolean,
  isSecondary: boolean,
  isNamedChoke: boolean
): number {
  const waveAt = (minuteRaw: number): number => {
    const m = ((minuteRaw % 1440) + 1440) % 1440;
    // Weekday peak windows: 07:15-08:45, 12:00-13:45, 16:45-18:30
    const morning = gaussianPeak(m, 7 * 60 + 55, 44);
    const midday = gaussianPeak(m, 12 * 60 + 45, 58);
    const evening = gaussianPeak(m, 17 * 60 + 35, 50);

    if (isWeekend) {
      return Math.min(1, morning * 0.34 + midday * 0.62 + evening * 0.38);
    }
    return Math.min(1, morning * 0.98 + midday * 0.72 + evening * 1.0);
  };

  // Predictive lookahead: t (55%), t+15 (30%), t+30 (15%)
  const predictiveWave =
    0.55 * waveAt(departureMin) +
    0.3 * waveAt(departureMin + 15) +
    0.15 * waveAt(departureMin + 30);

  if (isMajorArterial) {
    return Math.min(1, predictiveWave * (isNamedChoke ? 1.12 : 1.0));
  }
  if (isSecondary) {
    return Math.min(1, predictiveWave * 0.66);
  }
  // Neighborhood backroads have low rush-hour sensitivity (10-20% max slowdown)
  return Math.min(1, predictiveWave * 0.22);
}

/**
 * Shared dynamic speed + transit lag model used by both A* routing and Corridor Telemetry
 */
export function computeDynamicRoadTelemetry(
  highway: OsmHighwayTag,
  name: string,
  baseSpeedKmh: number,
  surface: string,
  options: GraphRoutingOptions
): {
  effectiveSpeedKmh: number;
  speedRatio: number;
  transitDelayMin: number;
  liveAdj?: LiveCorridorAdjustment;
} {
  const isMajorArterial = highway === 'motorway' || highway === 'trunk' || highway === 'primary';
  const isSecondary = highway === 'secondary';
  const isBackroad = BACKROAD_HIGHWAYS.has(highway) || highway === 'service';
  const isInterCityHighway = baseSpeedKmh >= 75 || (INTER_CITY_HIGHWAY_RE.test(name) && !/lusaka|cairo|lumumba|independence/i.test(name));
  const isNamedChoke = !isInterCityHighway && URBAN_CHOKE_ARTERIES_RE.test(name);
  const isUnpaved = /unpaved|gravel|dirt|sand|earth|compacted/i.test(surface);

  const wave = computePredictivePeakWave(
    options.departureMin,
    options.isWeekend,
    isMajorArterial,
    isSecondary,
    isNamedChoke
  );

  // Inter-city trunk highways maintain ~75-92 km/h free-flow with mild approach peaks,
  // while urban chokepoints drop sharply during weekday 07:30 / 17:30 peaks to 9-14 km/h.
  // Neighborhood backroads slow down ~10-18% max during peaks.
  let speedRatio: number;
  if (isInterCityHighway) {
    speedRatio = Math.max(0.68, 0.96 - 0.22 * wave);
  } else if (isMajorArterial) {
    const baseNightRatio = 0.96;
    const peakDrop = (isNamedChoke ? 0.78 : 0.73) * wave;
    speedRatio = Math.max(0.16, baseNightRatio - peakDrop);
  } else if (isSecondary) {
    speedRatio = Math.max(0.28, 0.94 - 0.56 * wave);
  } else {
    speedRatio = Math.max(0.8, 0.96 - 0.16 * wave);
  }

  let transitDelayMin = 0;
  const modMin = ((options.departureMin % 1440) + 1440) % 1440;
  const daytimeTransitFactor =
    modMin >= 330 && modMin <= 1260 ? Math.max(0.25, Math.min(1, wave + 0.25)) : 0;

  if (options.transitFriction && daytimeTransitFactor > 0 && (isMajorArterial || isSecondary)) {
    const maxDrop = isInterCityHighway
      ? 0.12
      : isMajorArterial
        ? isNamedChoke
          ? 0.28
          : 0.24
        : 0.16;
    const frictionFactor = 1 - maxDrop * daytimeTransitFactor;
    speedRatio *= frictionFactor;
    transitDelayMin = Math.round(
      (1 - speedRatio) * (isInterCityHighway ? 8 : isMajorArterial ? 12 : 6) * daytimeTransitFactor
    );
  }

  if (options.rainySeason) {
    if (isBackroad || isUnpaved || (isSecondary && isInterCityHighway)) {
      speedRatio *= 0.7;
    } else if (isSecondary) {
      speedRatio *= 0.8;
    } else {
      speedRatio *= 0.88;
    }
  }

  if (options.vehicle === 'motorbike') {
    speedRatio = Math.min(0.98, speedRatio * (isBackroad ? 1.24 : 1.18));
  } else if (options.vehicle === 'truck') {
    if (highway === 'living_street' || highway === 'service') {
      speedRatio *= 0.35;
    } else if (highway === 'residential' || highway === 'unclassified') {
      speedRatio *= 0.58;
    } else {
      speedRatio *= 0.88;
    }
  }

  const liveAdj = findLiveAdjustment(name, options.liveAdjustments);
  if (liveAdj) {
    speedRatio *= liveAdj.speedFactor;
    transitDelayMin += liveAdj.liveDelayMin;
  }

  speedRatio = Math.max(0.14, Math.min(0.98, speedRatio));
  const effectiveSpeedKmh = Math.max(7, baseSpeedKmh * speedRatio);

  return {
    effectiveSpeedKmh,
    speedRatio,
    transitDelayMin,
    liveAdj,
  };
}

/**
 * Iterative Tarjan Strongly Connected Components so snapped points lie on drivable road networks
 */
function findStronglyConnectedComponents(
  adjacencyList: Map<number, GraphEdge[]>
): number[][] {
  let index = 0;
  const indices = new Map<number, number>();
  const lowlink = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const components: number[][] = [];

  for (const startNode of adjacencyList.keys()) {
    if (indices.has(startNode)) continue;

    const callStack: { node: number; edgeIdx: number }[] = [{ node: startNode, edgeIdx: 0 }];
    indices.set(startNode, index);
    lowlink.set(startNode, index);
    index++;
    stack.push(startNode);
    onStack.add(startNode);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const edges = adjacencyList.get(frame.node);

      if (edges && frame.edgeIdx < edges.length) {
        const nextId = edges[frame.edgeIdx].to;
        frame.edgeIdx++;
        if (!indices.has(nextId)) {
          indices.set(nextId, index);
          lowlink.set(nextId, index);
          index++;
          stack.push(nextId);
          onStack.add(nextId);
          callStack.push({ node: nextId, edgeIdx: 0 });
        } else if (onStack.has(nextId)) {
          lowlink.set(frame.node, Math.min(lowlink.get(frame.node)!, indices.get(nextId)!));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].node;
          lowlink.set(parent, Math.min(lowlink.get(parent)!, lowlink.get(frame.node)!));
        }
        if (lowlink.get(frame.node) === indices.get(frame.node)) {
          const comp: number[] = [];
          while (true) {
            const w = stack.pop()!;
            onStack.delete(w);
            comp.push(w);
            if (w === frame.node) break;
          }
          components.push(comp);
        }
      }
    }
  }

  components.sort((a, b) => b.length - a.length);
  return components;
}

function inferCorridorRegion(lat: number, lng: number, isInterCity: boolean): string {
  if (isInterCity) return 'Inter-City';
  if (lat < -15.25 && lat > -15.6 && lng > 28.15 && lng < 28.45) return 'Lusaka';
  if (lat < -12.88 && lat > -13.06 && lng > 28.54 && lng < 28.74) return 'Ndola';
  if (lat < -12.71 && lat > -12.9 && lng > 28.12 && lng < 28.32) return 'Kitwe';
  if (lat < -17.75 && lat > -17.92 && lng > 25.75 && lng < 25.95) return 'Livingstone';
  if (lat < -14.36 && lat > -14.54 && lng > 28.36 && lng < 28.54) return 'Kabwe';
  if (lat < -13.54 && lat > -13.72 && lng > 32.56 && lng < 32.74) return 'Chipata';
  if (lat < -12.1 && lat > -12.26 && lng > 26.31 && lng < 26.49) return 'Solwezi';
  if (lat < -10.12 && lat > -10.3 && lng > 31.09 && lng < 31.27) return 'Kasama';
  if (lat < -15.19 && lat > -15.36 && lng > 23.03 && lng < 23.21) return 'Mongu';
  if (lat < -11.11 && lat > -11.29 && lng > 28.8 && lng < 28.99) return 'Mansa';
  return 'Zambia';
}

/**
 * Merges an incoming compact OSM payload (e.g. Tier 1 backbone or Tier 2 viewport mesh)
 * into a base compact payload without duplicating ways, nodes, or fuel stations.
 */
export function mergeCompactGraphData(
  base: CompactLusakaGraphJson,
  incoming: CompactLusakaGraphJson
): CompactLusakaGraphJson {
  const mergedNodes: Record<string, [number, number]> = { ...base.n };
  for (const [k, coord] of Object.entries(incoming.n)) {
    if (!mergedNodes[k]) {
      mergedNodes[k] = coord;
    }
  }

  const seenWays = new Set<number>(base.w.map((w) => w[0]));
  const mergedWays = [...base.w];
  for (const w of incoming.w) {
    if (!seenWays.has(w[0])) {
      seenWays.add(w[0]);
      mergedWays.push(w);
    }
  }

  const seenFuel = new Set<number>(base.f.map((f) => f[0]));
  const mergedFuel = [...base.f];
  for (const f of incoming.f) {
    if (!seenFuel.has(f[0])) {
      seenFuel.add(f[0]);
      mergedFuel.push(f);
    }
  }

  return {
    bbox: [
      Math.min(base.bbox[0], incoming.bbox[0]),
      Math.min(base.bbox[1], incoming.bbox[1]),
      Math.max(base.bbox[2], incoming.bbox[2]),
      Math.max(base.bbox[3], incoming.bbox[3]),
    ],
    n: mergedNodes,
    w: mergedWays,
    f: mergedFuel,
  };
}

/**
 * Converts compact Overpass / bundled Lusaka JSON into a strongly connected weighted directed graph,
 * spatial grid index, backroad visual segments, named corridors list, and fuel POIs.
 */
export function buildOsmGraphFromCompact(
  data: CompactLusakaGraphJson,
  source: OsmRoutingGraph['source'],
  tier2CellCount = 0
): {
  graph: OsmRoutingGraph;
  corridors: OsmRoadCorridor[];
  fuelStations: FuelStation[];
} {
  const nodes = new Map<number, OsmNode>();
  const adjacencyList = new Map<number, GraphEdge[]>();
  const gridIndex = new Map<string, number[]>();
  const backroadSegments: [number, number][][] = [];

  for (const [idStr, [lat, lng]] of Object.entries(data.n)) {
    const id = Number(idStr);
    nodes.set(id, { id, lat, lng });
  }

  let edgeCount = 0;

  const corridorMap = new Map<
    string,
    {
      name: string;
      roadClass: OsmHighwayTag;
      segments: [number, number][][];
      lengthKm: number;
      surface: string;
      maxSpeedKmh: number;
      minLat: number;
      maxLat: number;
      minLng: number;
      maxLng: number;
      isInterCity: boolean;
    }
  >();

  for (const [wayId, hwRaw, nameRaw, maxspeed, surfaceRaw, oneway, wayNodes] of data.w) {
    const highway = normalizeHighwayTag(hwRaw);
    if (!highway || wayNodes.length < 2) continue;

    const baseSpeedKmh = getLusakaSpeedPriorKmh(highway, maxspeed, nameRaw);
    const streetName = nameRaw?.trim() || `${highway.replace('_', ' ')} link`;
    const isInterCity =
      highway === 'motorway' ||
      highway === 'trunk' ||
      /\b(T[1-6]|M[0-9]+)\b/.test(streetName);
    const surface =
      surfaceRaw || (highway === 'residential' || highway === 'unclassified' ? 'paved' : 'asphalt');

    const coords: [number, number][] = [];
    let wayLenM = 0;
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;

    for (let i = 0; i < wayNodes.length; i++) {
      const node = nodes.get(wayNodes[i]);
      if (!node) continue;
      coords.push([node.lat, node.lng]);
      if (node.lat < minLat) minLat = node.lat;
      if (node.lat > maxLat) maxLat = node.lat;
      if (node.lng < minLng) minLng = node.lng;
      if (node.lng > maxLng) maxLng = node.lng;

      if (i > 0) {
        const prevNode = nodes.get(wayNodes[i - 1]);
        if (prevNode) {
          const distM = haversineMeters(prevNode.lat, prevNode.lng, node.lat, node.lng);
          if (distM > 0.5) {
            wayLenM += distM;

            if (oneway !== -1) {
              let list = adjacencyList.get(prevNode.id);
              if (!list) {
                list = [];
                adjacencyList.set(prevNode.id, list);
              }
              list.push({
                to: node.id,
                wayId,
                highway,
                name: streetName,
                distanceM: distM,
                baseSpeedKmh,
                surface,
              });
              edgeCount++;
            }

            if (oneway !== 1) {
              let list = adjacencyList.get(node.id);
              if (!list) {
                list = [];
                adjacencyList.set(node.id, list);
              }
              list.push({
                to: prevNode.id,
                wayId,
                highway,
                name: streetName,
                distanceM: distM,
                baseSpeedKmh,
                surface,
              });
              edgeCount++;
            }
          }
        }
      }
    }

    if (BACKROAD_HIGHWAYS.has(highway) && coords.length >= 2 && wayLenM > 15) {
      backroadSegments.push(coords);
    }

    if (nameRaw?.trim() && coords.length >= 2 && wayLenM > 0) {
      const key = `${nameRaw.trim().toLowerCase()}::${highway}::${isInterCity ? 'ic' : 'loc'}`;
      const existing = corridorMap.get(key);
      if (!existing) {
        corridorMap.set(key, {
          name: nameRaw.trim(),
          roadClass: highway,
          segments: [coords],
          lengthKm: wayLenM / 1000,
          surface,
          maxSpeedKmh: baseSpeedKmh,
          minLat,
          maxLat,
          minLng,
          maxLng,
          isInterCity,
        });
      } else {
        existing.segments.push(coords);
        existing.lengthKm += wayLenM / 1000;
        if (minLat < existing.minLat) existing.minLat = minLat;
        if (maxLat > existing.maxLat) existing.maxLat = maxLat;
        if (minLng < existing.minLng) existing.minLng = minLng;
        if (maxLng > existing.maxLng) existing.maxLng = maxLng;
      }
    }
  }

  // Index nodes belonging to strong connected road components (>= 8 nodes) so local & national networks stay routable
  const components = findStronglyConnectedComponents(adjacencyList);
  const indexTarget = new Set<number>();
  for (const comp of components) {
    if (comp.length >= 8 || indexTarget.size === 0) {
      for (const nid of comp) indexTarget.add(nid);
    }
  }
  if (indexTarget.size === 0) {
    for (const nid of adjacencyList.keys()) indexTarget.add(nid);
  }

  const indexedNodes: OsmNode[] = [];
  for (const nodeId of indexTarget) {
    const node = nodes.get(nodeId);
    if (!node) continue;
    indexedNodes.push(node);
    const gk = gridKey(node.lat, node.lng);
    let bucket = gridIndex.get(gk);
    if (!bucket) {
      bucket = [];
      gridIndex.set(gk, bucket);
    }
    bucket.push(nodeId);
  }
  const kdTree = new SpatialKdTree(indexedNodes);

  const classPriority: Record<OsmHighwayTag, number> = {
    motorway: 0,
    trunk: 1,
    primary: 2,
    secondary: 3,
    tertiary: 4,
    unclassified: 5,
    residential: 6,
    living_street: 7,
    service: 8,
  };

  const corridors: OsmRoadCorridor[] = Array.from(corridorMap.entries())
    .map(([key, item]) => {
      const center: [number, number] = [
        (item.minLat + item.maxLat) / 2,
        (item.minLng + item.maxLng) / 2,
      ];
      const isInterCity = item.isInterCity || item.lengthKm >= 18;
      return {
        id: key,
        name: item.name,
        roadClass: item.roadClass,
        segments: item.segments,
        lengthKm: Number(item.lengthKm.toFixed(2)),
        surface: item.surface,
        maxSpeedKmh: item.maxSpeedKmh,
        center,
        bounds: [
          [item.minLat, item.minLng],
          [item.maxLat, item.maxLng],
        ] as [[number, number], [number, number]],
        isInterCity,
        region: inferCorridorRegion(center[0], center[1], isInterCity),
      };
    })
    .filter((c) => c.lengthKm >= 0.12)
    .sort((a, b) => {
      if (Boolean(a.isInterCity) !== Boolean(b.isInterCity)) {
        return a.isInterCity ? -1 : 1;
      }
      const diff = classPriority[a.roadClass] - classPriority[b.roadClass];
      if (diff !== 0) return diff;
      return b.lengthKm - a.lengthKm;
    })
    .slice(0, 320);

  const fuelStations: FuelStation[] = (data.f || []).map(([id, lat, lng, name, brand, street]) => ({
    id: `osm-fuel-${id}`,
    lat,
    lng,
    name: name || 'Fuel Station',
    brand: brand || 'Fuel',
    street: street || undefined,
  }));

  return {
    graph: {
      nodes,
      adjacencyList,
      gridIndex,
      kdTree,
      backroadSegments,
      nodeCount: nodes.size,
      edgeCount,
      wayCount: data.w.length,
      tier2CellCount,
      source,
    },
    corridors,
    fuelStations,
  };
}

/**
 * Snaps any coordinate on the map or geocoded landmark to the nearest strongly connected
 * OSM graph node in O(log N) via the Spatial k-d Tree (with grid-index fallback).
 */
export function snapToNearestNode(
  graph: OsmRoutingGraph,
  lat: number,
  lng: number
): SnappedMapPoint | null {
  if (graph.kdTree) {
    const kdMatch = graph.kdTree.nearest(lat, lng);
    if (kdMatch) {
      return {
        clickedLat: lat,
        clickedLng: lng,
        nodeId: kdMatch.nodeId,
        snappedLat: kdMatch.lat,
        snappedLng: kdMatch.lng,
        snapDistanceM: Math.round(kdMatch.distanceM),
      };
    }
  }

  const baseLatIdx = Math.floor(lat / GRID_STEP);
  const baseLngIdx = Math.floor(lng / GRID_STEP);

  let bestNode: OsmNode | null = null;
  let bestDistM = Infinity;

  // Search expanding grid rings up to ~2.5 km
  for (let radius = 0; radius <= 8; radius++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dy = -radius; dy <= radius; dy++) {
        if (radius > 0 && Math.abs(dx) < radius && Math.abs(dy) < radius) continue;
        const bucket = graph.gridIndex.get(`${baseLatIdx + dx}:${baseLngIdx + dy}`);
        if (!bucket) continue;

        for (const nodeId of bucket) {
          const node = graph.nodes.get(nodeId);
          if (!node) continue;
          const d = haversineMeters(lat, lng, node.lat, node.lng);
          if (d < bestDistM) {
            bestDistM = d;
            bestNode = node;
          }
        }
      }
    }
    if (bestNode && bestDistM <= (radius + 1) * 240) {
      break;
    }
  }

  if (!bestNode) {
    for (const bucket of graph.gridIndex.values()) {
      for (const nodeId of bucket) {
        const node = graph.nodes.get(nodeId);
        if (!node) continue;
        const d = haversineMeters(lat, lng, node.lat, node.lng);
        if (d < bestDistM) {
          bestDistM = d;
          bestNode = node;
        }
      }
    }
  }

  if (!bestNode) return null;

  return {
    clickedLat: lat,
    clickedLng: lng,
    nodeId: bestNode.id,
    snappedLat: bestNode.lat,
    snappedLng: bestNode.lng,
    snapDistanceM: Math.round(bestDistM),
  };
}

class MinHeap {
  private heap: { nodeId: number; f: number }[] = [];

  get size(): number {
    return this.heap.length;
  }

  push(nodeId: number, f: number): void {
    this.heap.push({ nodeId, f });
    let idx = this.heap.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.heap[parent].f <= this.heap[idx].f) break;
      const tmp = this.heap[parent];
      this.heap[parent] = this.heap[idx];
      this.heap[idx] = tmp;
      idx = parent;
    }
  }

  pop(): { nodeId: number; f: number } | undefined {
    if (this.heap.length === 0) return undefined;
    const top = this.heap[0];
    const last = this.heap.pop()!;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      let idx = 0;
      const len = this.heap.length;
      while (true) {
        const left = (idx << 1) + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && this.heap[left].f < this.heap[smallest].f) smallest = left;
        if (right < len && this.heap[right].f < this.heap[smallest].f) smallest = right;
        if (smallest === idx) break;
        const tmp = this.heap[idx];
        this.heap[idx] = this.heap[smallest];
        this.heap[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  }
}

interface SingleAStarOutput {
  coords: [number, number][];
  distanceKm: number;
  actualDurationMin: number;
  weightedCostMin: number;
  edges: GraphEdge[];
}

function runSingleAStar(
  graph: OsmRoutingGraph,
  startId: number,
  goalId: number,
  options: GraphRoutingOptions,
  mode: 'backroad' | 'arterial'
): SingleAStarOutput | null {
  const startNode = graph.nodes.get(startId);
  const goalNode = graph.nodes.get(goalId);
  if (!startNode || !goalNode) return null;

  const open = new MinHeap();
  const gScore = new Map<number, number>();
  const actualTimeMin = new Map<number, number>();
  const cameFrom = new Map<number, { prev: number; edge: GraphEdge }>();
  const closed = new Set<number>();

  // Admissible heuristic in minutes assuming max 105 km/h on national trunk highways
  const h = (n: OsmNode) => ((haversineMeters(n.lat, n.lng, goalNode.lat, goalNode.lng) / 1000) / 105) * 60;

  gScore.set(startId, 0);
  actualTimeMin.set(startId, 0);
  open.push(startId, h(startNode));

  let iterations = 0;
  const MAX_ITERATIONS = 140000;

  while (open.size > 0 && iterations < MAX_ITERATIONS) {
    iterations++;
    const current = open.pop()!;
    if (current.nodeId === goalId) {
      const pathNodes: number[] = [goalId];
      const pathEdges: GraphEdge[] = [];
      let curr = goalId;
      while (curr !== startId) {
        const prevInfo = cameFrom.get(curr);
        if (!prevInfo) break;
        pathEdges.push(prevInfo.edge);
        pathNodes.push(prevInfo.prev);
        curr = prevInfo.prev;
      }
      pathNodes.reverse();
      pathEdges.reverse();

      const coords: [number, number][] = pathNodes
        .map((nid) => graph.nodes.get(nid))
        .filter((n): n is OsmNode => Boolean(n))
        .map((n) => [n.lat, n.lng]);

      const distM = pathEdges.reduce((sum, e) => sum + e.distanceM, 0);
      const totalMin = actualTimeMin.get(goalId) || 0;

      return {
        coords,
        distanceKm: Number((distM / 1000).toFixed(2)),
        actualDurationMin: Math.max(1, Math.round(totalMin)),
        weightedCostMin: gScore.get(goalId) ?? totalMin,
        edges: pathEdges,
      };
    }

    if (closed.has(current.nodeId)) continue;
    closed.add(current.nodeId);

    const currG = gScore.get(current.nodeId) ?? Infinity;
    const currActualMin = actualTimeMin.get(current.nodeId) ?? 0;
    const neighbors = graph.adjacencyList.get(current.nodeId);
    if (!neighbors) continue;

    for (const edge of neighbors) {
      if (closed.has(edge.to)) continue;
      const nextNode = graph.nodes.get(edge.to);
      if (!nextNode) continue;

      const { effectiveSpeedKmh, speedRatio, liveAdj } = computeDynamicRoadTelemetry(
        edge.highway,
        edge.name,
        edge.baseSpeedKmh,
        edge.surface,
        options
      );

      const lengthKm = edge.distanceM / 1000;
      const realMin = (lengthKm / effectiveSpeedKmh) * 60;

      let costMin: number;

      if (mode === 'backroad') {
        costMin = realMin;
        const isArterial =
          edge.highway === 'motorway' || edge.highway === 'trunk' || edge.highway === 'primary';
        const isInterCity =
          edge.baseSpeedKmh >= 75 ||
          (INTER_CITY_HIGHWAY_RE.test(edge.name) && !/lusaka|cairo|lumumba|independence/i.test(edge.name));
        const isNamedChoke = !isInterCity && URBAN_CHOKE_ARTERIES_RE.test(edge.name);

        // Non-linear quadratic arterial congestion penalty when speed < 25 km/h or ratio < 0.5
        if (isArterial && !isInterCity && (effectiveSpeedKmh < 25 || speedRatio < 0.5)) {
          const quadPenalty = Math.pow(edge.baseSpeedKmh / Math.max(8, effectiveSpeedKmh), 2);
          costMin *= Math.min(20, 1 + 0.5 * quadPenalty);
          if (isNamedChoke) {
            costMin *= 1.35;
          }
        } else if (edge.highway === 'secondary' && (effectiveSpeedKmh < 22 || speedRatio < 0.5)) {
          const quadPenalty = Math.pow(edge.baseSpeedKmh / Math.max(10, effectiveSpeedKmh), 2);
          costMin *= Math.min(8, 1 + 0.25 * quadPenalty);
        }

        if (liveAdj) {
          costMin *= liveAdj.avoidPenalty;
        }
        if (options.vehicle === 'truck' && (edge.highway === 'living_street' || edge.highway === 'service')) {
          costMin *= 4.5;
        } else if (options.vehicle === 'truck' && (edge.highway === 'residential' || edge.highway === 'unclassified')) {
          costMin *= 2.1;
        }
      } else {
        // Static / unoptimised arterial GPS: routes by free-flow speed & highway class bias,
        // unaware of peak-hour arterial gridlock (though actualTimeMin still records real experienced delay).
        const staticMin = (lengthKm / Math.max(12, edge.baseSpeedKmh)) * 60;
        costMin = staticMin;
        if (
          edge.highway === 'residential' ||
          edge.highway === 'unclassified' ||
          edge.highway === 'living_street' ||
          edge.highway === 'service'
        ) {
          costMin *= 3.4;
        } else if (edge.highway === 'tertiary') {
          costMin *= 1.6;
        }
      }

      const tentativeG = currG + costMin;
      const existingG = gScore.get(edge.to) ?? Infinity;

      if (tentativeG < existingG) {
        gScore.set(edge.to, tentativeG);
        actualTimeMin.set(edge.to, currActualMin + realMin);
        cameFrom.set(edge.to, { prev: current.nodeId, edge });
        open.push(edge.to, tentativeG + h(nextNode));
      }
    }
  }

  return null;
}

function extractBackroadDetourCoords(
  coords: [number, number][],
  edges: GraphEdge[]
): [number, number][][] {
  const detours: [number, number][][] = [];
  let activeSeg: [number, number][] = [];

  for (let i = 0; i < edges.length && i + 1 < coords.length; i++) {
    const isBackroad = BACKROAD_HIGHWAYS.has(edges[i].highway);
    if (isBackroad) {
      if (activeSeg.length === 0) {
        activeSeg.push(coords[i]);
      }
      activeSeg.push(coords[i + 1]);
    } else if (activeSeg.length >= 2) {
      detours.push(activeSeg);
      activeSeg = [];
    } else {
      activeSeg = [];
    }
  }

  if (activeSeg.length >= 2) {
    detours.push(activeSeg);
  }
  return detours;
}

function edgeBearingDeg(a: [number, number], b: [number, number]): number {
  const phi1 = (a[0] * Math.PI) / 180;
  const phi2 = (b[0] * Math.PI) / 180;
  const dLambda = ((b[1] - a[1]) * Math.PI) / 180;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function compassDirectionLabel(bearingDeg: number): string {
  const dirs = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
  return dirs[Math.round((((bearingDeg % 360) + 360) % 360) / 45) % 8];
}

function formatStreetLabel(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed || / link$/i.test(trimmed)) {
    if (/residential/i.test(trimmed)) return 'residential road';
    if (/unclassified/i.test(trimmed)) return 'local connector';
    if (/tertiary/i.test(trimmed)) return 'feeder road';
    if (/service/i.test(trimmed)) return 'service lane';
    return 'local road';
  }
  return trimmed;
}

function isGenericLinkName(rawName: string): boolean {
  return !rawName.trim() || / link$/i.test(rawName.trim());
}

function extractRouteManeuvers(
  coords: [number, number][],
  edges: GraphEdge[],
  stopCoordIndices: Map<number, number> = new Map()
): RouteManeuver[] {
  if (edges.length === 0 || coords.length < 2) return [];

  const maneuvers: RouteManeuver[] = [];
  const cumDistM: number[] = [0];
  for (let i = 0; i < edges.length; i++) {
    cumDistM.push(cumDistM[i] + edges[i].distanceM);
  }

  const firstStreet = formatStreetLabel(edges[0].name);
  const initialBearing = edgeBearingDeg(coords[0], coords[1]);
  maneuvers.push({
    id: 'm-0',
    action: 'depart',
    instruction: `Head ${compassDirectionLabel(initialBearing)} on ${firstStreet}`,
    streetName: firstStreet,
    lat: coords[0][0],
    lng: coords[0][1],
    distanceFromStartM: 0,
    coordIndex: 0,
  });

  let lastEmitDistM = 0;

  for (let i = 1; i < edges.length; i++) {
    const prevEdge = edges[i - 1];
    const nextEdge = edges[i];
    const distFromStart = cumDistM[i];
    const nextStreet = formatStreetLabel(nextEdge.name);

    const stopNum = stopCoordIndices.get(i);
    if (stopNum !== undefined) {
      maneuvers.push({
        id: `m-stop-${stopNum}-${i}`,
        action: 'stop',
        instruction: `Arrive at Stop ${stopNum} · Continue onto ${nextStreet}`,
        streetName: nextStreet,
        lat: coords[i][0],
        lng: coords[i][1],
        distanceFromStartM: distFromStart,
        coordIndex: i,
      });
      lastEmitDistM = distFromStart;
      continue;
    }

    const bIn = edgeBearingDeg(coords[i - 1], coords[i]);
    const bOut = edgeBearingDeg(coords[i], coords[i + 1]);
    const delta = ((((bOut - bIn) % 360) + 540) % 360) - 180;
    const absDelta = Math.abs(delta);

    const prevNamed = !isGenericLinkName(prevEdge.name);
    const nextNamed = !isGenericLinkName(nextEdge.name);
    const streetChanged =
      prevEdge.name.trim().toLowerCase() !== nextEdge.name.trim().toLowerCase() &&
      (prevNamed || nextNamed);

    const meaningfulBend = absDelta >= 36;
    const namedTurn = streetChanged && (absDelta >= 18 || distFromStart - lastEmitDistM >= 30);

    if (!meaningfulBend && !namedTurn) continue;
    if (distFromStart - lastEmitDistM < 18 && !streetChanged) continue;

    let action: ManeuverAction = 'straight';
    let verb = 'Continue onto';

    if (absDelta >= 135) {
      action = 'uturn';
      verb = 'Make a U-turn onto';
    } else if (delta <= -105) {
      action = 'sharp-left';
      verb = 'Sharp left onto';
    } else if (delta <= -36) {
      action = 'left';
      verb = 'Turn left onto';
    } else if (delta <= -18) {
      action = 'slight-left';
      verb = 'Keep left onto';
    } else if (delta >= 105) {
      action = 'sharp-right';
      verb = 'Sharp right onto';
    } else if (delta >= 36) {
      action = 'right';
      verb = 'Turn right onto';
    } else if (delta >= 18) {
      action = 'slight-right';
      verb = 'Keep right onto';
    }

    maneuvers.push({
      id: `m-${i}`,
      action,
      instruction: `${verb} ${nextStreet}`,
      streetName: nextStreet,
      lat: coords[i][0],
      lng: coords[i][1],
      distanceFromStartM: distFromStart,
      coordIndex: i,
    });
    lastEmitDistM = distFromStart;
  }

  const endIdx = coords.length - 1;
  const lastStreet = formatStreetLabel(edges[edges.length - 1].name);
  maneuvers.push({
    id: `m-arrive-${endIdx}`,
    action: 'arrive',
    instruction: `Arrive at Destination (B) on ${lastStreet}`,
    streetName: lastStreet,
    lat: coords[endIdx][0],
    lng: coords[endIdx][1],
    distanceFromStartM: cumDistM[cumDistM.length - 1],
    coordIndex: endIdx,
  });

  return maneuvers;
}

/**
 * Projects a live GPS point onto the active A* polyline and returns the next upcoming maneuver.
 */
export function getNextManeuverState(
  result: AStarRouteResult,
  gps: DeviceGpsTelemetry | null
): NextManeuverState | null {
  const { maneuvers, backroadCoords } = result;
  if (!maneuvers.length || backroadCoords.length < 2) return null;

  if (!gps) {
    const firstTurn = maneuvers[1] ?? maneuvers[0];
    const totalM = maneuvers[maneuvers.length - 1].distanceFromStartM;
    return {
      maneuver: firstTurn,
      distanceToTurnM: Math.round(firstTurn.distanceFromStartM),
      distanceRemainingM: Math.round(totalM),
      offRouteDistanceM: 0,
      liveEtaMin: result.backroadDurationMin,
      isOffRoute: false,
      gpsLocked: false,
    };
  }

  const cosLat = Math.cos((gps.lat * Math.PI) / 180);
  const mPerDegLat = 111132;
  const mPerDegLng = 111320 * cosLat;

  let cumM = 0;
  let bestRouteProgressM = 0;
  let minDistToRouteM = Infinity;

  for (let i = 0; i < backroadCoords.length - 1; i++) {
    const [lat1, lng1] = backroadCoords[i];
    const [lat2, lng2] = backroadCoords[i + 1];

    const dx = (lng2 - lng1) * mPerDegLng;
    const dy = (lat2 - lat1) * mPerDegLat;
    const segLenSq = dx * dx + dy * dy;
    const segLen = Math.sqrt(segLenSq);

    const px = (gps.lng - lng1) * mPerDegLng;
    const py = (gps.lat - lat1) * mPerDegLat;

    const t = segLenSq > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / segLenSq)) : 0;
    const projX = t * dx;
    const projY = t * dy;
    const distM = Math.hypot(px - projX, py - projY);

    if (distM < minDistToRouteM) {
      minDistToRouteM = distM;
      bestRouteProgressM = cumM + t * segLen;
    }

    cumM += segLen;
  }

  const totalRouteM = Math.max(1, cumM);
  const offRouteDistanceM = Math.round(minDistToRouteM);
  const isOffRoute = minDistToRouteM > 50;

  const upcoming =
    maneuvers.find((m, idx) => idx > 0 && m.distanceFromStartM > bestRouteProgressM + 12) ??
    maneuvers[maneuvers.length - 1];

  const distanceToTurnM = isOffRoute
    ? Math.round(haversineMeters(gps.lat, gps.lng, upcoming.lat, upcoming.lng))
    : Math.max(0, Math.round(upcoming.distanceFromStartM - bestRouteProgressM));

  const distanceRemainingM = Math.max(0, Math.round(totalRouteM - bestRouteProgressM));

  const progressFrac = Math.max(0, Math.min(1, bestRouteProgressM / totalRouteM));
  const baselineRemainingMin = Math.max(0, result.backroadDurationMin * (1 - progressFrac));
  let liveEtaMin = distanceRemainingM <= 25 ? 0 : Math.max(1, Math.round(baselineRemainingMin));

  if (gps.speedKmh >= 5 && distanceRemainingM > 25) {
    const speedEtaMin = (distanceRemainingM / 1000 / gps.speedKmh) * 60;
    const clampedSpeedEta = Math.min(baselineRemainingMin * 3 + 5, Math.max(0.5, speedEtaMin));
    liveEtaMin = Math.max(1, Math.round(0.45 * clampedSpeedEta + 0.55 * baselineRemainingMin));
  }

  return {
    maneuver: upcoming,
    distanceToTurnM,
    distanceRemainingM,
    offRouteDistanceM,
    liveEtaMin,
    isOffRoute,
    gpsLocked: true,
  };
}

/**
 * Time-dependent stop sequencer (VRPTW-style nearest/fastest time-aware ordering) when >= 2 intermediate stops exist
 */
function sequenceStopsByCorridorCost(
  graph: OsmRoutingGraph,
  origin: SnappedMapPoint,
  stops: SnappedMapPoint[],
  options: GraphRoutingOptions
): SnappedMapPoint[] {
  if (stops.length <= 1 || stops.length > 8) return stops;

  const remaining = [...stops];
  const ordered: SnappedMapPoint[] = [];
  let current = origin;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      const leg = runSingleAStar(graph, current.nodeId, candidate.nodeId, options, 'backroad');
      const score = leg
        ? leg.weightedCostMin
        : haversineMeters(
            current.snappedLat,
            current.snappedLng,
            candidate.snappedLat,
            candidate.snappedLng
          );
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    const chosen = remaining.splice(bestIdx, 1)[0];
    ordered.push(chosen);
    current = chosen;
  }

  return ordered;
}

export function computeLocalAStarRoutes(
  graph: OsmRoutingGraph,
  origin: SnappedMapPoint,
  destination: SnappedMapPoint,
  options: GraphRoutingOptions
): AStarRouteResult | null {
  const t0 = performance.now();

  const backroadRes = runSingleAStar(graph, origin.nodeId, destination.nodeId, options, 'backroad');
  if (!backroadRes) return null;

  const arterialRes =
    runSingleAStar(graph, origin.nodeId, destination.nodeId, options, 'arterial') || backroadRes;

  const computeTimeMs = Math.max(1, Math.round(performance.now() - t0));

  const highwayBreakdown: Record<string, number> = {};
  const streetSet = new Set<string>();
  let backroadEdgeCount = 0;

  for (const edge of backroadRes.edges) {
    highwayBreakdown[edge.highway] = (highwayBreakdown[edge.highway] || 0) + 1;
    if (BACKROAD_HIGHWAYS.has(edge.highway) || edge.highway === 'service') {
      backroadEdgeCount++;
    }
    if (edge.name && !edge.name.endsWith(' link')) {
      streetSet.add(edge.name);
    }
  }

  const totalEdgeCount = Math.max(1, backroadRes.edges.length);
  const backroadSharePct = Math.round((backroadEdgeCount / totalEdgeCount) * 100);
  const timeSavedMin = Math.max(0, arterialRes.actualDurationMin - backroadRes.actualDurationMin);
  const maneuvers = extractRouteManeuvers(backroadRes.coords, backroadRes.edges);
  const backroadDetourCoords = extractBackroadDetourCoords(backroadRes.coords, backroadRes.edges);
  const liveAdjustedCount = backroadRes.edges.reduce(
    (cnt, e) => (findLiveAdjustment(e.name, options.liveAdjustments) ? cnt + 1 : cnt),
    0
  );

  return {
    backroadCoords: backroadRes.coords,
    backroadDetourCoords,
    arterialCoords: arterialRes.coords,
    backroadDistanceKm: backroadRes.distanceKm,
    arterialDistanceKm: arterialRes.distanceKm,
    backroadDurationMin: backroadRes.actualDurationMin,
    arterialDurationMin: arterialRes.actualDurationMin,
    timeSavedMin,
    backroadEdgeCount,
    totalEdgeCount,
    backroadSharePct,
    traversedStreets: Array.from(streetSet).slice(0, 12),
    highwayBreakdown,
    maneuvers,
    liveAdjustedCount,
    computeTimeMs,
  };
}

/**
 * Computes a multi-leg local OSM A* route across Origin (A) -> sequenced Stops -> Destination (B).
 */
export function computeMultiStopAStarRoutes(
  graph: OsmRoutingGraph,
  origin: SnappedMapPoint,
  stops: SnappedMapPoint[],
  destination: SnappedMapPoint,
  options: GraphRoutingOptions
): AStarRouteResult | null {
  if (stops.length === 0) {
    return computeLocalAStarRoutes(graph, origin, destination, options);
  }

  const t0 = performance.now();
  const orderedStops = sequenceStopsByCorridorCost(graph, origin, stops, options);
  const waypoints = [origin, ...orderedStops, destination];

  const backroadCoords: [number, number][] = [];
  const arterialCoords: [number, number][] = [];
  const combinedEdges: GraphEdge[] = [];
  const stopCoordIndices = new Map<number, number>();
  let backroadDistanceKm = 0;
  let arterialDistanceKm = 0;
  let backroadDurationMin = 0;
  let arterialDurationMin = 0;
  let backroadEdgeCount = 0;
  let totalEdgeCount = 0;
  const streetSet = new Set<string>();
  const highwayBreakdown: Record<string, number> = {};

  for (let i = 0; i < waypoints.length - 1; i++) {
    const legOptions: GraphRoutingOptions = {
      ...options,
      departureMin: options.departureMin + Math.round(backroadDurationMin),
    };

    const backroadLeg = runSingleAStar(
      graph,
      waypoints[i].nodeId,
      waypoints[i + 1].nodeId,
      legOptions,
      'backroad'
    );
    if (!backroadLeg) return null;

    const arterialLeg =
      runSingleAStar(graph, waypoints[i].nodeId, waypoints[i + 1].nodeId, legOptions, 'arterial') ||
      backroadLeg;

    if (backroadCoords.length === 0) {
      backroadCoords.push(...backroadLeg.coords);
    } else {
      stopCoordIndices.set(combinedEdges.length, i);
      backroadCoords.push(...backroadLeg.coords.slice(1));
    }

    if (arterialCoords.length === 0) {
      arterialCoords.push(...arterialLeg.coords);
    } else {
      arterialCoords.push(...arterialLeg.coords.slice(1));
    }

    combinedEdges.push(...backroadLeg.edges);
    backroadDistanceKm += backroadLeg.distanceKm;
    arterialDistanceKm += arterialLeg.distanceKm;
    backroadDurationMin += backroadLeg.actualDurationMin;
    arterialDurationMin += arterialLeg.actualDurationMin;

    for (const edge of backroadLeg.edges) {
      highwayBreakdown[edge.highway] = (highwayBreakdown[edge.highway] || 0) + 1;
      if (BACKROAD_HIGHWAYS.has(edge.highway) || edge.highway === 'service') {
        backroadEdgeCount++;
      }
      if (edge.name && !edge.name.endsWith(' link')) {
        streetSet.add(edge.name);
      }
    }
    totalEdgeCount += backroadLeg.edges.length;
  }

  const computeTimeMs = Math.max(1, Math.round(performance.now() - t0));
  const safeTotal = Math.max(1, totalEdgeCount);
  const maneuvers = extractRouteManeuvers(backroadCoords, combinedEdges, stopCoordIndices);
  const backroadDetourCoords = extractBackroadDetourCoords(backroadCoords, combinedEdges);
  const liveAdjustedCount = combinedEdges.reduce(
    (cnt, e) => (findLiveAdjustment(e.name, options.liveAdjustments) ? cnt + 1 : cnt),
    0
  );

  return {
    backroadCoords,
    backroadDetourCoords,
    arterialCoords,
    backroadDistanceKm: Number(backroadDistanceKm.toFixed(2)),
    arterialDistanceKm: Number(arterialDistanceKm.toFixed(2)),
    backroadDurationMin,
    arterialDurationMin,
    timeSavedMin: Math.max(0, arterialDurationMin - backroadDurationMin),
    backroadEdgeCount,
    totalEdgeCount: safeTotal,
    backroadSharePct: Math.round((backroadEdgeCount / safeTotal) * 100),
    traversedStreets: Array.from(streetSet).slice(0, 12),
    highwayBreakdown,
    maneuvers,
    liveAdjustedCount,
    computeTimeMs,
  };
}
