import { ZAMBIA_BBOX } from '../data/zambiaHubs';
import { FuelStation, MapBounds, OsmRoadCorridor, OsmRoutingGraph } from '../types/logistics';
import {
  buildOsmGraphFromCompact,
  CompactLusakaGraphJson,
  mergeCompactGraphData,
  normalizeHighwayTag,
} from './osmGraphEngine';

export const LUSAKA_CENTER: [number, number] = [-15.4167, 28.2833];
export const LUSAKA_DEFAULT_ZOOM = 13;

export const LUSAKA_OVERPASS_BBOX: [number, number, number, number] = [
  -15.465,
  28.235,
  -15.365,
  28.365,
];

const TIER1_STORAGE_KEY = 'zambia_tier1_backbone_v2';
const TIER2_STORAGE_KEY = 'zambia_tier2_cells_v2';
const LEGACY_STORAGE_KEYS = ['zambia_tier1_backbone_v1', 'zambia_tier2_cells_v1'];
const CACHE_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours
const CELL_STEP = 0.06; // ~6.6 km viewport tile cell

const OVERPASS_ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];

interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
  nodes?: number[];
}

export interface LoadedOsmNetwork {
  graph: OsmRoutingGraph;
  corridors: OsmRoadCorridor[];
  fuelStations: FuelStation[];
}

let masterCompact: CompactLusakaGraphJson | null = null;
let memoryNetwork: LoadedOsmNetwork | null = null;
const loadedTier2Cells = new Set<string>();
const inFlightTier2Cells = new Set<string>();

function buildTier1ZambiaQuery(): string {
  return `
[out:json][timeout:30];
area["ISO3166-1"="ZM"]->.zm;
(
  way["highway"~"^(motorway|trunk)$"]["access"!~"^(private|no)$"](area.zm);
  way["highway"="primary"]["ref"~"^(T|M)[0-9]+"]["access"!~"^(private|no)$"](area.zm);
);
out body;
>;
out skel qt;
  `.trim();
}

function buildTier2ViewportQuery(bbox: [number, number, number, number]): string {
  const b = `${bbox[0]},${bbox[1]},${bbox[2]},${bbox[3]}`;
  return `
[out:json][timeout:18];
(
  way["highway"~"^(primary|secondary|tertiary|unclassified|residential|living_street)$"]["access"!~"^(private|no)$"](${b});
  nwr["amenity"="fuel"](${b});
);
out body;
>;
out skel qt;
  `.trim();
}

function convertOverpassToCompact(
  elements: OverpassElement[],
  bbox: [number, number, number, number]
): CompactLusakaGraphJson {
  const rawNodes = new Map<number, [number, number]>();
  const ways: CompactLusakaGraphJson['w'] = [];
  const fuels: CompactLusakaGraphJson['f'] = [];
  const seenFuelIds = new Set<number>();

  for (const el of elements) {
    if (el.type === 'node' && typeof el.lat === 'number' && typeof el.lon === 'number') {
      if (el.tags?.amenity === 'fuel') {
        if (!seenFuelIds.has(el.id)) {
          seenFuelIds.add(el.id);
          fuels.push([
            el.id,
            Number(el.lat.toFixed(5)),
            Number(el.lon.toFixed(5)),
            el.tags.name || el.tags.brand || el.tags.operator || 'Fuel Station',
            el.tags.brand || el.tags.operator || 'Fuel',
            el.tags['addr:street'] || '',
          ]);
        }
      } else {
        rawNodes.set(el.id, [Number(el.lat.toFixed(5)), Number(el.lon.toFixed(5))]);
      }
    } else if (
      (el.type === 'way' || el.type === 'relation') &&
      el.tags?.amenity === 'fuel' &&
      el.center
    ) {
      if (!seenFuelIds.has(el.id)) {
        seenFuelIds.add(el.id);
        fuels.push([
          el.id,
          Number(el.center.lat.toFixed(5)),
          Number(el.center.lon.toFixed(5)),
          el.tags.name || el.tags.brand || el.tags.operator || 'Fuel Station',
          el.tags.brand || el.tags.operator || 'Fuel',
          el.tags['addr:street'] || '',
        ]);
      }
    } else if (
      el.type === 'way' &&
      el.tags?.highway &&
      Array.isArray(el.nodes) &&
      el.nodes.length >= 2
    ) {
      const hw = normalizeHighwayTag(el.tags.highway);
      if (!hw) continue;
      const ms = el.tags.maxspeed ? parseInt(el.tags.maxspeed, 10) || 0 : 0;
      const ow = el.tags.oneway === 'yes' ? 1 : el.tags.oneway === '-1' ? -1 : 0;
      const label =
        el.tags.name && el.tags.ref && !el.tags.name.includes(el.tags.ref)
          ? `${el.tags.name} (${el.tags.ref})`
          : el.tags.name || el.tags.ref || '';
      ways.push([
        el.id,
        hw,
        label,
        ms,
        el.tags.surface || '',
        ow,
        el.nodes,
      ]);
    }
  }

  const usedNodes: Record<string, [number, number]> = {};
  for (const w of ways) {
    for (const nid of w[6]) {
      const coords = rawNodes.get(nid);
      if (coords) {
        usedNodes[nid] = coords;
      }
    }
  }

  return {
    bbox,
    n: usedNodes,
    w: ways,
    f: fuels,
  };
}

function readLocalStorageJson<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAt: number; data: T };
    if (!parsed?.data || Date.now() - parsed.savedAt > CACHE_TTL_MS) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

function writeLocalStorageJson(key: string, data: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data }));
  } catch {
    // Ignore storage quota limits cleanly
  }
}

async function fetchOverpassQuery(
  query: string,
  bbox: [number, number, number, number],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<CompactLusakaGraphJson | null> {
  for (const endpoint of OVERPASS_ENDPOINTS) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort);

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal,
      });
      window.clearTimeout(timer);
      if (!res.ok) continue;
      const json = await res.json();
      if (!Array.isArray(json?.elements) || json.elements.length === 0) continue;

      const compact = convertOverpassToCompact(json.elements as OverpassElement[], bbox);
      if (compact.w.length > 0) {
        return compact;
      }
    } catch {
      window.clearTimeout(timer);
      if (signal?.aborted) break;
    } finally {
      signal?.removeEventListener('abort', onParentAbort);
    }
  }
  return null;
}

async function loadBundledLusakaPlusZambia(): Promise<CompactLusakaGraphJson> {
  const [lusakaMod, zambiaMod] = await Promise.all([
    import('../data/lusakaOsmGraph.json'),
    import('../data/zambiaBackboneOsm.json'),
  ]);
  const lusakaCompact = (lusakaMod.default || lusakaMod) as unknown as CompactLusakaGraphJson;
  const zambiaCompact = (zambiaMod.default || zambiaMod) as unknown as CompactLusakaGraphJson;
  // Lusaka full-detail OSM ways come first so shared corridor geometries keep 100% unsimplified detail
  return mergeCompactGraphData(lusakaCompact, zambiaCompact);
}

/**
 * Tier 1 + Cached Tier 2 Loader:
 * Loads real OSM Zambia National Backbone + Lusaka Dense OSM Graph immediately on startup,
 * then merges any cached Overpass Tier 1 & Tier 2 patches from localStorage.
 */
export async function loadLusakaOsmNetwork(
  options: { forceLiveOverpass?: boolean; bounds?: MapBounds; signal?: AbortSignal } = {}
): Promise<LoadedOsmNetwork> {
  const { forceLiveOverpass = false, bounds, signal } = options;

  if (!forceLiveOverpass && memoryNetwork) {
    return memoryNetwork;
  }

  // Purge legacy v1 caches that contained synthetic straight-line fallback chords
  try {
    for (const k of LEGACY_STORAGE_KEYS) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // Ignore storage access errors
  }

  let base = masterCompact ?? (await loadBundledLusakaPlusZambia());

  const cachedTier1 = readLocalStorageJson<CompactLusakaGraphJson>(TIER1_STORAGE_KEY);
  if (cachedTier1?.w?.length) {
    base = mergeCompactGraphData(base, cachedTier1);
  }

  const cachedTier2Map = readLocalStorageJson<Record<string, CompactLusakaGraphJson>>(TIER2_STORAGE_KEY);
  if (cachedTier2Map) {
    for (const [cellKey, cellData] of Object.entries(cachedTier2Map)) {
      loadedTier2Cells.add(cellKey);
      base = mergeCompactGraphData(base, cellData);
    }
  }

  let source: OsmRoutingGraph['source'] = cachedTier1 ? 'zambia-hybrid' : 'bundled-fallback';

  if (forceLiveOverpass) {
    if (bounds) {
      const clampedBbox: [number, number, number, number] = [
        Math.max(ZAMBIA_BBOX[0], bounds.south),
        Math.max(ZAMBIA_BBOX[1], bounds.west),
        Math.min(ZAMBIA_BBOX[2], bounds.north),
        Math.min(ZAMBIA_BBOX[3], bounds.east),
      ];
      const liveCell = await fetchOverpassQuery(
        buildTier2ViewportQuery(clampedBbox),
        clampedBbox,
        14000,
        signal
      );
      if (liveCell) {
        base = mergeCompactGraphData(base, liveCell);
        source = 'overpass-live';
      }
    } else {
      const liveTier1 = await fetchOverpassQuery(
        buildTier1ZambiaQuery(),
        ZAMBIA_BBOX,
        18000,
        signal
      );
      if (liveTier1) {
        writeLocalStorageJson(TIER1_STORAGE_KEY, liveTier1);
        base = mergeCompactGraphData(base, liveTier1);
        source = 'overpass-live';
      }
    }
  }

  masterCompact = base;
  const built = buildOsmGraphFromCompact(base, source, loadedTier2Cells.size);
  memoryNetwork = built;
  return built;
}

/**
 * Tier 1 Background Overpass Sync:
 * Fetches the full Zambia national trunk/primary/secondary highway backbone without blocking UI startup.
 */
export async function syncLiveOverpassInBackground(
  signal?: AbortSignal
): Promise<LoadedOsmNetwork | null> {
  const liveTier1 = await fetchOverpassQuery(buildTier1ZambiaQuery(), ZAMBIA_BBOX, 22000, signal);
  if (!liveTier1 || !masterCompact) return null;

  writeLocalStorageJson(TIER1_STORAGE_KEY, liveTier1);
  masterCompact = mergeCompactGraphData(masterCompact, liveTier1);
  const built = buildOsmGraphFromCompact(
    masterCompact,
    'overpass-live',
    loadedTier2Cells.size
  );
  memoryNetwork = built;
  return built;
}

function getViewportCellKey(lat: number, lng: number): string {
  return `${Math.floor(lat / CELL_STEP)}:${Math.floor(lng / CELL_STEP)}`;
}

function getCellBbox(latIdx: number, lngIdx: number): [number, number, number, number] {
  const south = Number((latIdx * CELL_STEP).toFixed(4));
  const west = Number((lngIdx * CELL_STEP).toFixed(4));
  const north = Number(((latIdx + 1) * CELL_STEP).toFixed(4));
  const east = Number(((lngIdx + 1) * CELL_STEP).toFixed(4));
  return [
    Math.max(ZAMBIA_BBOX[0], south),
    Math.max(ZAMBIA_BBOX[1], west),
    Math.min(ZAMBIA_BBOX[2], north),
    Math.min(ZAMBIA_BBOX[3], east),
  ];
}

/**
 * Tier 2 Dynamic Viewport Backroad Loader:
 * When the map is zoomed into any Zambian city/town (zoom >= 12), fetches residential,
 * unclassified, tertiary, and living_street backroads for the visible viewport cell(s)
 * and merges them seamlessly into the active routing graph with localStorage caching.
 */
export async function loadViewportBackroads(
  bounds: MapBounds,
  zoom: number,
  signal?: AbortSignal
): Promise<LoadedOsmNetwork | null> {
  if (zoom < 12 || !masterCompact) return null;

  const centerLat = (bounds.south + bounds.north) / 2;
  const centerLng = (bounds.west + bounds.east) / 2;

  // Outside Zambia bounds — skip
  if (
    centerLat < ZAMBIA_BBOX[0] ||
    centerLat > ZAMBIA_BBOX[2] ||
    centerLng < ZAMBIA_BBOX[1] ||
    centerLng > ZAMBIA_BBOX[3]
  ) {
    return null;
  }

  // Clamp query footprint around viewport center so zoom=12 never fetches overly huge bounding boxes
  const halfSpan = zoom >= 13.5 ? 0.055 : 0.045;
  const targetSouth = Math.max(bounds.south, centerLat - halfSpan);
  const targetNorth = Math.min(bounds.north, centerLat + halfSpan);
  const targetWest = Math.max(bounds.west, centerLng - halfSpan);
  const targetEast = Math.min(bounds.east, centerLng + halfSpan);

  const minLatIdx = Math.floor(targetSouth / CELL_STEP);
  const maxLatIdx = Math.floor(targetNorth / CELL_STEP);
  const minLngIdx = Math.floor(targetWest / CELL_STEP);
  const maxLngIdx = Math.floor(targetEast / CELL_STEP);

  const missingCells: { key: string; bbox: [number, number, number, number] }[] = [];
  for (let li = minLatIdx; li <= maxLatIdx; li++) {
    for (let gi = minLngIdx; gi <= maxLngIdx; gi++) {
      const key = `${li}:${gi}`;
      if (!loadedTier2Cells.has(key) && !inFlightTier2Cells.has(key)) {
        missingCells.push({ key, bbox: getCellBbox(li, gi) });
      }
      if (missingCells.length >= 4) break;
    }
    if (missingCells.length >= 4) break;
  }

  if (missingCells.length === 0) return null;

  // Mark cells in-flight
  missingCells.forEach((c) => inFlightTier2Cells.add(c.key));

  try {
    const unionBbox: [number, number, number, number] = [
      Math.min(...missingCells.map((c) => c.bbox[0])),
      Math.min(...missingCells.map((c) => c.bbox[1])),
      Math.max(...missingCells.map((c) => c.bbox[2])),
      Math.max(...missingCells.map((c) => c.bbox[3])),
    ];

    const livePatch = await fetchOverpassQuery(
      buildTier2ViewportQuery(unionBbox),
      unionBbox,
      12000,
      signal
    );

    if (!livePatch || !masterCompact) return null;

    const mergedKey = getViewportCellKey(centerLat, centerLng);
    missingCells.forEach((c) => loadedTier2Cells.add(c.key));

    // Cache compact cell patch in localStorage (cap to 10 most recent viewport cells)
    const existingCache =
      readLocalStorageJson<Record<string, CompactLusakaGraphJson>>(TIER2_STORAGE_KEY) ?? {};
    existingCache[mergedKey] = livePatch;
    const keys = Object.keys(existingCache);
    if (keys.length > 10) {
      delete existingCache[keys[0]];
    }
    writeLocalStorageJson(TIER2_STORAGE_KEY, existingCache);

    masterCompact = mergeCompactGraphData(masterCompact, livePatch);
    const built = buildOsmGraphFromCompact(
      masterCompact,
      'zambia-hybrid',
      loadedTier2Cells.size
    );
    memoryNetwork = built;
    return built;
  } finally {
    missingCells.forEach((c) => inFlightTier2Cells.delete(c.key));
  }
}
