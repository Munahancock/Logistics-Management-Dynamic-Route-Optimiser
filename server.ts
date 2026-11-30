import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import type { Request, Response } from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface MapsGroundingLink {
  title: string;
  uri: string;
  snippets: string[];
}

interface CorridorAdjustment {
  corridorName: string;
  severity: 'clear' | 'slow' | 'avoid';
  speedFactor: number;
  avoidPenalty: number;
  liveDelayMin: number;
  reason: string;
}

interface MapsIntelRequestBody {
  lat?: number;
  lng?: number;
  departureLabel?: string;
  vehicle?: string;
  rainySeason?: boolean;
  transitFriction?: boolean;
  corridorNames?: string[];
  routeStreets?: string[];
}

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isQuotaExhausted = /exceeded your current quota|RESOURCE_EXHAUSTED/i.test(msg);
      const isTransient =
        !isQuotaExhausted &&
        /500|502|503|504|UNAVAILABLE|DEADLINE_EXCEEDED|ECONNRESET/i.test(msg);
      if (!isTransient || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }
  throw lastErr;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function sanitizeStringArray(input: unknown, maxItems: number): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const item of input) {
    if (typeof item === 'string') {
      const cleaned = item.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
      if (cleaned) out.push(cleaned);
    }
    if (out.length >= maxItems) break;
  }
  return out;
}

function extractGroundingLinks(response: unknown): MapsGroundingLink[] {
  const candidate = (response as { candidates?: Array<{ groundingMetadata?: { groundingChunks?: Array<{ maps?: { uri?: string; title?: string; placeAnswerSources?: { reviewSnippets?: Array<{ content?: string; text?: string }> } } }> } }> })?.candidates?.[0];
  const chunks = candidate?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];

  const links: MapsGroundingLink[] = [];
  const seenUris = new Set<string>();

  for (const chunk of chunks) {
    const uri = chunk?.maps?.uri;
    const title = chunk?.maps?.title;
    if (!uri || seenUris.has(uri)) continue;
    seenUris.add(uri);

    const rawSnippets = chunk?.maps?.placeAnswerSources?.reviewSnippets;
    const snippets: string[] = Array.isArray(rawSnippets)
      ? rawSnippets
          .map((s) => (typeof s?.content === 'string' ? s.content : typeof s?.text === 'string' ? s.text : ''))
          .filter((s) => s.trim().length > 0)
          .slice(0, 2)
      : [];

    links.push({
      title: title?.trim() || 'Google Maps Reference',
      uri,
      snippets,
    });
  }

  return links;
}

function extractUpstreamReason(msg: string): string {
  try {
    const parsed = JSON.parse(msg);
    const innerMsg = parsed?.error?.message;
    if (typeof innerMsg === 'string' && innerMsg.trim()) {
      return innerMsg.trim().slice(0, 180);
    }
  } catch {
    // not raw JSON
  }
  return msg.replace(/AIza[0-9A-Za-z_-]+/g, '[redacted]').slice(0, 180);
}

function mapGeminiHttpError(err: unknown): { status: number; message: string } {
  const msg = err instanceof Error ? err.message : String(err);
  const detail = extractUpstreamReason(msg);
  if (/PERMISSION_DENIED|API_KEY_INVALID|403|400.*API key/i.test(msg)) {
    return {
      status: 403,
      message: `Gemini API key error (${detail}). Verify GEMINI_API_KEY in Settings > Secrets.`,
    };
  }
  if (/RESOURCE_EXHAUSTED|429/i.test(msg)) {
    return {
      status: 429,
      message: `Gemini API rate limit reached (${detail}). Wait a moment or check quota in Settings > Secrets.`,
    };
  }
  if (/NOT_FOUND|404/i.test(msg)) {
    return {
      status: 502,
      message: `Configured Gemini model was not found (${detail}).`,
    };
  }
  return {
    status: 502,
    message: detail || 'Failed to retrieve live Google Maps intelligence.',
  };
}

const INTEL_CACHE_TTL_MS = 60_000;
const QUOTA_BACKOFF_MS = 10 * 60_000;
const intelCache = new Map<string, { expiresAt: number; payload: unknown }>();
const inFlightIntel = new Map<string, Promise<unknown>>();
let quotaBackoffUntil = 0;

function buildFallbackIntelPayload(lat: number, lng: number) {
  return {
    fallback: true,
    fetchedAt: Date.now(),
    center: { lat, lng },
    briefingMarkdown: '',
    summary: 'Using Lusaka time-dependent corridor speed and friction model.',
    proactiveAdvice: 'Routes weighted dynamically by CAT peak speeds and local road friction.',
    adjustments: [],
    groundingLinks: [],
  };
}

interface GeocodeResultItem {
  label: string;
  subtitle: string;
  lat: number;
  lng: number;
  source: 'google-geocoding' | 'nominatim' | 'zambia-landmarks';
}

const ZAMBIA_LANDMARKS: Array<{
  name: string;
  subtitle: string;
  lat: number;
  lng: number;
  aliases?: string[];
}> = [
  { name: 'Manda Hill Shopping Mall', subtitle: 'Great East Rd, Lusaka', lat: -15.3976, lng: 28.3086, aliases: ['manda hill', 'mandahill'] },
  { name: 'East Park Mall', subtitle: 'Great East Rd, Lusaka', lat: -15.3905, lng: 28.3292, aliases: ['east park', 'eastpark'] },
  { name: 'Arcades Shopping Centre', subtitle: 'Great East Rd, Lusaka', lat: -15.3927, lng: 28.3212, aliases: ['arcades'] },
  { name: 'Kanyama', subtitle: 'Los Angeles Blvd, Lusaka West', lat: -15.4328, lng: 28.2528 },
  { name: 'Kabulonga', subtitle: 'Kabulonga Rd, Lusaka', lat: -15.4242, lng: 28.3324, aliases: ['centro kabulonga', 'kabulonga'] },
  { name: 'Rhodespark', subtitle: 'Addis Ababa Dr, Lusaka', lat: -15.4052, lng: 28.3052, aliases: ['rhodes park', 'rhodespark'] },
  { name: 'Northmead', subtitle: 'Paseli Rd, Lusaka', lat: -15.3982, lng: 28.2948 },
  { name: 'Woodlands', subtitle: 'Independence Ave, Lusaka', lat: -15.4368, lng: 28.3282, aliases: ['woodlands stadium', 'woodlands'] },
  { name: 'Fairview', subtitle: 'Church Rd, Lusaka', lat: -15.4112, lng: 28.2924 },
  { name: 'Emmasdale', subtitle: 'Great North Rd, Lusaka', lat: -15.3924, lng: 28.2738 },
  { name: 'Cairo Road CBD', subtitle: 'Central Business District, Lusaka', lat: -15.4167, lng: 28.2833, aliases: ['cairo road', 'lusaka cbd', 'town'] },
  { name: 'Kamwala Market', subtitle: 'Chilimbulu Rd, Lusaka', lat: -15.4265, lng: 28.2848, aliases: ['kamwala'] },
  { name: 'Chilenje', subtitle: 'Chilimbulu Rd, Lusaka South', lat: -15.4465, lng: 28.3082 },
  { name: 'Levy Junction Mall', subtitle: 'Kabelenga Rd, Lusaka', lat: -15.4141, lng: 28.2856, aliases: ['levy mall', 'levy junction'] },
  { name: 'University of Zambia (UNZA)', subtitle: 'Great East Rd, Lusaka', lat: -15.3935, lng: 28.3322, aliases: ['unza', 'university of zambia'] },
  { name: 'Kenneth Kaunda International Airport', subtitle: 'Airport Rd, Lusaka', lat: -15.3308, lng: 28.4526, aliases: ['kkia', 'airport', 'lusaka airport'] },
  { name: 'Chawama', subtitle: 'Kafue Rd South, Lusaka', lat: -15.4585, lng: 28.2755 },
  { name: 'Chelstone', subtitle: 'Great East Rd East, Lusaka', lat: -15.3748, lng: 28.3742 },
  { name: 'Ndola CBD (President Ave)', subtitle: 'Copperbelt Province', lat: -12.9587, lng: 28.6366, aliases: ['ndola', 'president ave'] },
  { name: 'Kitwe CBD (Independence Ave)', subtitle: 'Copperbelt Province', lat: -12.8024, lng: 28.2132, aliases: ['kitwe', 'independence ave kitwe'] },
  { name: 'Livingstone (Mosi-oa-Tunya Rd)', subtitle: 'Southern Province', lat: -17.8419, lng: 25.8543, aliases: ['livingstone', 'victoria falls'] },
  { name: 'Kabwe Central', subtitle: 'Great North Rd (T2), Central Province', lat: -14.4469, lng: 28.4464, aliases: ['kabwe'] },
  { name: 'Chipata Central', subtitle: 'Great East Rd (T4), Eastern Province', lat: -13.6333, lng: 32.65, aliases: ['chipata'] },
  { name: 'Solwezi Central', subtitle: 'T5 Corridor, North-Western Province', lat: -12.1833, lng: 26.4, aliases: ['solwezi'] },
  { name: 'Kasama Central', subtitle: 'M1 Corridor, Northern Province', lat: -10.2129, lng: 31.1808, aliases: ['kasama'] },
  { name: 'Mongu Central', subtitle: 'M9 Corridor, Western Province', lat: -15.2796, lng: 23.12, aliases: ['mongu'] },
  { name: 'Mansa Central', subtitle: 'M3 Corridor, Luapula Province', lat: -11.1998, lng: 28.8943, aliases: ['mansa'] },
];

const geocodeCache = new Map<string, { expiresAt: number; results: GeocodeResultItem[] }>();

const TOMTOM_CACHE_TTL_MS = 45_000;
const tomtomCache = new Map<string, { expiresAt: number; payload: unknown }>();
const inFlightTomTom = new Map<string, Promise<unknown>>();

function getTomTomApiKey(): string | null {
  const key = process.env.TOMTOM_API_KEY?.trim();
  if (!key || key === 'MY_TOMTOM_API_KEY') return null;
  return key;
}

function mapTomTomIconCategory(code: number): string {
  switch (code) {
    case 1:
      return 'Accident';
    case 2:
      return 'Fog';
    case 3:
      return 'Dangerous Conditions';
    case 4:
      return 'Rain';
    case 5:
      return 'Ice';
    case 6:
      return 'Traffic Jam';
    case 7:
      return 'Lane Closed';
    case 8:
      return 'Road Closed';
    case 9:
      return 'Road Works';
    case 10:
      return 'Wind';
    case 11:
      return 'Flooding';
    case 14:
      return 'Broken Down Vehicle';
    default:
      return 'Traffic Incident';
  }
}

function matchCorridorName(haystack: string, corridorNames: string[]): string | null {
  const cleanHay = haystack.toLowerCase().replace(/\broad\b/g, 'rd').replace(/\bavenue\b/g, 'ave');
  for (const name of corridorNames) {
    const cleanName = name
      .toLowerCase()
      .replace(/\broad\b/g, 'rd')
      .replace(/\bavenue\b/g, 'ave')
      .trim();
    if (cleanName.length >= 4 && cleanHay.includes(cleanName)) {
      return name;
    }
  }
  return null;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.get('/api/realtime/tomtom-tile/:z/:x/:y.png', async (req: Request, res: Response) => {
    const apiKey = getTomTomApiKey();
    if (!apiKey) {
      res.status(204).end();
      return;
    }

    const z = Number.parseInt(req.params.z, 10);
    const x = Number.parseInt(req.params.x, 10);
    const y = Number.parseInt(req.params.y, 10);
    if (!Number.isInteger(z) || z < 0 || z > 22) {
      res.status(400).end();
      return;
    }
    const maxCoord = 1 << Math.min(z, 22);
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= maxCoord || y >= maxCoord) {
      res.status(400).end();
      return;
    }

    try {
      const tileUrl = `https://api.tomtom.com/traffic/map/4/tile/flow/relative/${z}/${x}/${y}.png?tileSize=256&key=${encodeURIComponent(
        apiKey
      )}`;
      const upstream = await fetch(tileUrl, { signal: AbortSignal.timeout(4500) });
      if (!upstream.ok) {
        res.status(204).end();
        return;
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.send(buf);
    } catch {
      res.status(204).end();
    }
  });

  app.post('/api/realtime/tomtom-traffic', async (req: Request, res: Response) => {
    const apiKey = getTomTomApiKey();
    if (!apiKey) {
      res.json({
        configured: false,
        fallback: true,
        fetchedAt: Date.now(),
        incidents: [],
        flowSamples: [],
        adjustments: [],
      });
      return;
    }

    const body = (req.body || {}) as {
      bounds?: { south?: number; west?: number; north?: number; east?: number };
      corridorNames?: unknown;
      corridorPoints?: Array<{ name?: unknown; lat?: unknown; lng?: unknown }>;
    };

    const rawB = body.bounds;
    const rawSouth = typeof rawB?.south === 'number' && Number.isFinite(rawB.south) ? rawB.south : -15.49;
    const rawWest = typeof rawB?.west === 'number' && Number.isFinite(rawB.west) ? rawB.west : 28.18;
    const rawNorth = typeof rawB?.north === 'number' && Number.isFinite(rawB.north) ? rawB.north : -15.33;
    const rawEast = typeof rawB?.east === 'number' && Number.isFinite(rawB.east) ? rawB.east : 28.42;

    const cLat = clamp((rawSouth + rawNorth) / 2, -85, 85);
    const cLng = clamp((rawWest + rawEast) / 2, -180, 180);
    const halfLat = clamp(Math.abs(rawNorth - rawSouth) / 2, 0.04, 0.45);
    const halfLng = clamp(Math.abs(rawEast - rawWest) / 2, 0.04, 0.45);

    const south = Number((cLat - halfLat).toFixed(4));
    const north = Number((cLat + halfLat).toFixed(4));
    const west = Number((cLng - halfLng).toFixed(4));
    const east = Number((cLng + halfLng).toFixed(4));

    const corridorNames = sanitizeStringArray(body.corridorNames, 32);
    const corridorPoints = Array.isArray(body.corridorPoints)
      ? body.corridorPoints
          .filter(
            (p) =>
              typeof p?.name === 'string' &&
              typeof p?.lat === 'number' &&
              Number.isFinite(p.lat) &&
              typeof p?.lng === 'number' &&
              Number.isFinite(p.lng)
          )
          .slice(0, 6)
          .map((p) => ({
            name: String(p.name).trim().slice(0, 80),
            lat: clamp(Number(p.lat), -85, 85),
            lng: clamp(Number(p.lng), -180, 180),
          }))
      : [];

    const cacheKey = `${south},${west},${north},${east}|${corridorPoints.map((p) => p.name).join(',')}`;
    const cached = tomtomCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.payload);
      return;
    }

    try {
      let pending = inFlightTomTom.get(cacheKey);
      if (!pending) {
        pending = (async () => {
          const bboxParam = `${west},${south},${east},${north}`;
          const fieldsParam =
            '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code,iconCategory},from,to,length,delay,roadNumbers}}}';
          const incidentsUrl = `https://api.tomtom.com/traffic/services/5/incidentDetails?bbox=${encodeURIComponent(
            bboxParam
          )}&fields=${encodeURIComponent(fieldsParam)}&language=en-GB&timeValidityFilter=present&key=${encodeURIComponent(
            apiKey
          )}`;

          const incidentPromise = fetch(incidentsUrl, { signal: AbortSignal.timeout(6500) })
            .then(async (r) => (r.ok ? ((await r.json()) as { incidents?: unknown[] }) : { incidents: [] }))
            .catch(() => ({ incidents: [] }));

          const flowPromises = corridorPoints.map(async (cp) => {
            const flowUrl = `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/12/json?point=${cp.lat.toFixed(
              5
            )},${cp.lng.toFixed(5)}&unit=KMPH&openLr=false&key=${encodeURIComponent(apiKey)}`;
            try {
              const r = await fetch(flowUrl, { signal: AbortSignal.timeout(5000) });
              if (!r.ok) return null;
              const j = (await r.json()) as {
                flowSegmentData?: {
                  currentSpeed?: number;
                  freeFlowSpeed?: number;
                  confidence?: number;
                  roadClosure?: boolean;
                };
              };
              const d = j.flowSegmentData;
              if (!d || typeof d.currentSpeed !== 'number' || typeof d.freeFlowSpeed !== 'number') {
                return null;
              }
              return {
                corridorName: cp.name,
                currentSpeedKmh: Math.round(d.currentSpeed),
                freeFlowSpeedKmh: Math.max(1, Math.round(d.freeFlowSpeed)),
                confidence: Number((d.confidence ?? 0.8).toFixed(2)),
                roadClosure: Boolean(d.roadClosure),
              };
            } catch {
              return null;
            }
          });

          const [incidentJson, flowRaw] = await Promise.all([
            incidentPromise,
            Promise.all(flowPromises),
          ]);

          let flowSamples = flowRaw.filter(
            (x): x is NonNullable<typeof x> => x !== null
          );

          // When TomTom single-point Flow Segment probes have no coverage, sample real
          // traffic-aware travel times along primary Lusaka arterial segments via Routing API.
          if (flowSamples.length === 0 && south <= -15.3 && north >= -15.5 && west <= 28.4 && east >= 28.2) {
            const arterialProbes: Array<{ name: string; from: string; to: string }> = [
              { name: 'Great East Road', from: '-15.3982,28.3010', to: '-15.3886,28.3340' },
              { name: 'Kafue Road', from: '-15.4480,28.2740', to: '-15.4248,28.2825' },
              { name: 'Lumumba Road', from: '-15.4255,28.2708', to: '-15.3995,28.2745' },
              { name: 'Cairo Road', from: '-15.4240,28.2828', to: '-15.4090,28.2806' },
            ];
            const routeProbeResults = await Promise.all(
              arterialProbes.map(async (probe) => {
                const matchedCorridor =
                  corridorNames.find((c) => c.toLowerCase().includes(probe.name.toLowerCase())) ??
                  probe.name;
                const routeUrl = `https://api.tomtom.com/routing/1/calculateRoute/${probe.from}:${probe.to}/json?traffic=true&travelMode=car&computeTravelTimeFor=all&key=${encodeURIComponent(
                  apiKey
                )}`;
                try {
                  const r = await fetch(routeUrl, { signal: AbortSignal.timeout(5000) });
                  if (!r.ok) return null;
                  const j = (await r.json()) as {
                    routes?: Array<{
                      summary?: {
                        lengthInMeters?: number;
                        travelTimeInSeconds?: number;
                        noTrafficTravelTimeInSeconds?: number;
                        historicTrafficTravelTimeInSeconds?: number;
                        liveTrafficIncidentsTravelTimeInSeconds?: number;
                      };
                    }>;
                  };
                  const s = j.routes?.[0]?.summary;
                  if (!s || !s.lengthInMeters || !s.travelTimeInSeconds) return null;
                  const liveSec =
                    s.liveTrafficIncidentsTravelTimeInSeconds ??
                    s.historicTrafficTravelTimeInSeconds ??
                    s.travelTimeInSeconds;
                  const freeSec = s.noTrafficTravelTimeInSeconds ?? s.travelTimeInSeconds;
                  const currentSpeedKmh = Math.max(
                    8,
                    Math.round((s.lengthInMeters / 1000) / (Math.max(10, liveSec) / 3600))
                  );
                  const freeFlowSpeedKmh = Math.max(
                    currentSpeedKmh,
                    Math.round((s.lengthInMeters / 1000) / (Math.max(10, freeSec) / 3600))
                  );
                  return {
                    corridorName: matchedCorridor,
                    currentSpeedKmh,
                    freeFlowSpeedKmh,
                    confidence: 0.85,
                    roadClosure: false,
                  };
                } catch {
                  return null;
                }
              })
            );
            flowSamples = routeProbeResults.filter(
              (x): x is NonNullable<typeof x> => x !== null
            );
          }

          const adjustments: CorridorAdjustment[] = [];
          const seenAdjusted = new Set<string>();

          for (const sample of flowSamples) {
            const ratio = sample.currentSpeedKmh / Math.max(1, sample.freeFlowSpeedKmh);
            const severity: CorridorAdjustment['severity'] =
              sample.roadClosure || ratio < 0.45
                ? 'avoid'
                : ratio < 0.78
                  ? 'slow'
                  : 'clear';
            const speedFactor = sample.roadClosure
              ? 0.3
              : Number(clamp(ratio, 0.3, 1.1).toFixed(2));
            const avoidPenalty =
              severity === 'avoid' ? 3.2 : severity === 'slow' ? 1.55 : 0.95;
            const liveDelayMin = sample.roadClosure
              ? 18
              : severity === 'avoid'
                ? 10
                : severity === 'slow'
                  ? 4
                  : 0;

            seenAdjusted.add(sample.corridorName.toLowerCase());
            adjustments.push({
              corridorName: sample.corridorName,
              severity,
              speedFactor,
              avoidPenalty,
              liveDelayMin,
              reason: sample.roadClosure
                ? 'TomTom: Road closure'
                : `TomTom live: ${sample.currentSpeedKmh}/${sample.freeFlowSpeedKmh} km/h`,
            });
          }

          const incidents: Array<{
            id: string;
            category: string;
            iconCategory: number;
            magnitudeOfDelay: number;
            delaySec: number;
            description: string;
            from: string;
            to: string;
            roadNumbers: string[];
            geometryType: 'Point' | 'LineString';
            coordinates: [number, number] | [number, number][];
          }> = [];

          const rawIncidents = Array.isArray(incidentJson.incidents) ? incidentJson.incidents : [];
          for (let idx = 0; idx < rawIncidents.length && incidents.length < 60; idx++) {
            const raw = rawIncidents[idx] as {
              geometry?: { type?: string; coordinates?: unknown };
              properties?: {
                id?: string;
                iconCategory?: number;
                magnitudeOfDelay?: number;
                delay?: number;
                from?: string;
                to?: string;
                roadNumbers?: string[];
                events?: Array<{ description?: string }>;
              };
            };
            const geom = raw?.geometry;
            const props = raw?.properties;
            if (!geom || !props) continue;

            let geometryType: 'Point' | 'LineString' | null = null;
            let coordinates: [number, number] | [number, number][] | null = null;

            if (
              geom.type === 'Point' &&
              Array.isArray(geom.coordinates) &&
              geom.coordinates.length >= 2 &&
              typeof geom.coordinates[0] === 'number' &&
              typeof geom.coordinates[1] === 'number'
            ) {
              geometryType = 'Point';
              coordinates = [geom.coordinates[1], geom.coordinates[0]];
            } else if (
              geom.type === 'LineString' &&
              Array.isArray(geom.coordinates) &&
              geom.coordinates.length >= 2
            ) {
              const pts: [number, number][] = [];
              for (const c of geom.coordinates) {
                if (Array.isArray(c) && typeof c[0] === 'number' && typeof c[1] === 'number') {
                  pts.push([c[1], c[0]]);
                }
              }
              if (pts.length >= 2) {
                geometryType = 'LineString';
                coordinates = pts;
              }
            }

            if (!geometryType || !coordinates) continue;

            const iconCategory = typeof props.iconCategory === 'number' ? props.iconCategory : 0;
            const magnitudeOfDelay =
              typeof props.magnitudeOfDelay === 'number' ? props.magnitudeOfDelay : 1;
            const delaySec = typeof props.delay === 'number' ? props.delay : 0;
            const category = mapTomTomIconCategory(iconCategory);
            const description =
              props.events
                ?.map((e) => e?.description)
                .filter((d): d is string => Boolean(d && d.trim()))
                .slice(0, 2)
                .join(' · ') || category;
            const from = typeof props.from === 'string' ? props.from.trim().slice(0, 80) : '';
            const to = typeof props.to === 'string' ? props.to.trim().slice(0, 80) : '';
            const roadNumbers = Array.isArray(props.roadNumbers)
              ? props.roadNumbers.filter((r): r is string => typeof r === 'string').slice(0, 4)
              : [];

            incidents.push({
              id: typeof props.id === 'string' ? props.id : `tt-${idx}`,
              category,
              iconCategory,
              magnitudeOfDelay,
              delaySec,
              description: description.slice(0, 140),
              from,
              to,
              roadNumbers,
              geometryType,
              coordinates,
            });

            const matchedName = matchCorridorName(
              `${from} ${to} ${roadNumbers.join(' ')} ${description}`,
              corridorNames
            );
            if (matchedName && !seenAdjusted.has(matchedName.toLowerCase())) {
              seenAdjusted.add(matchedName.toLowerCase());
              const isAvoid = iconCategory === 8 || magnitudeOfDelay >= 3 || delaySec >= 300;
              adjustments.push({
                corridorName: matchedName,
                severity: isAvoid ? 'avoid' : 'slow',
                speedFactor: isAvoid ? 0.38 : 0.68,
                avoidPenalty: isAvoid ? 3.0 : 1.6,
                liveDelayMin: Math.max(1, Math.min(20, Math.round(delaySec / 60) || (isAvoid ? 8 : 3))),
                reason: `TomTom ${category}: ${description}`.slice(0, 75),
              });
            }
          }

          return {
            configured: true,
            fallback: false,
            fetchedAt: Date.now(),
            incidents,
            flowSamples,
            adjustments,
          };
        })().finally(() => {
          inFlightTomTom.delete(cacheKey);
        });
        inFlightTomTom.set(cacheKey, pending);
      }

      const payload = await pending;
      tomtomCache.set(cacheKey, {
        expiresAt: Date.now() + TOMTOM_CACHE_TTL_MS,
        payload,
      });
      res.json(payload);
    } catch {
      res.json({
        configured: true,
        fallback: true,
        fetchedAt: Date.now(),
        incidents: [],
        flowSamples: [],
        adjustments: [],
      });
    }
  });

  app.post('/api/geocode', async (req: Request, res: Response) => {
    const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim().slice(0, 120) : '';
    if (!rawQuery || rawQuery.length < 2) {
      res.json({ results: [] });
      return;
    }

    const cacheKey = rawQuery.toLowerCase();
    const cached = geocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json({ results: cached.results });
      return;
    }

    const results: GeocodeResultItem[] = [];
    const seen = new Set<string>();
    const addResult = (item: GeocodeResultItem) => {
      const key = `${item.lat.toFixed(4)}:${item.lng.toFixed(4)}`;
      if (seen.has(key)) return;
      seen.add(key);
      results.push(item);
    };

    // 1. Google Geocoding API (when GOOGLE_MAPS_API_KEY is configured in environment)
    const mapsKey = process.env.GOOGLE_MAPS_API_KEY?.trim();
    if (mapsKey && mapsKey !== 'MY_GOOGLE_MAPS_API_KEY') {
      try {
        const gUrl = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
          `${rawQuery}, Zambia`
        )}&components=country:ZM&key=${encodeURIComponent(mapsKey)}`;
        const gRes = await fetch(gUrl, { signal: AbortSignal.timeout(4500) });
        if (gRes.ok) {
          const gJson = (await gRes.json()) as {
            status?: string;
            results?: Array<{
              formatted_address?: string;
              geometry?: { location?: { lat: number; lng: number } };
            }>;
          };
          if (gJson.status === 'OK' && Array.isArray(gJson.results)) {
            for (const r of gJson.results.slice(0, 4)) {
              const loc = r.geometry?.location;
              if (loc && typeof loc.lat === 'number' && typeof loc.lng === 'number') {
                const addr = r.formatted_address || rawQuery;
                const [first, ...rest] = addr.split(',');
                addResult({
                  label: first.trim(),
                  subtitle: rest.join(',').trim() || 'Zambia',
                  lat: loc.lat,
                  lng: loc.lng,
                  source: 'google-geocoding',
                });
              }
            }
          }
        }
      } catch {
        // Fall through to Nominatim + Zambia landmark index
      }
    }

    // 2. Local Zambia & Lusaka Landmark Gazetteer (fast exact/substring match)
    const qLower = cacheKey;
    for (const lm of ZAMBIA_LANDMARKS) {
      const matchesName = lm.name.toLowerCase().includes(qLower);
      const matchesSub = lm.subtitle.toLowerCase().includes(qLower);
      const matchesAlias = lm.aliases?.some((a) => a.includes(qLower) || qLower.includes(a));
      if (matchesName || matchesSub || matchesAlias) {
        addResult({
          label: lm.name,
          subtitle: lm.subtitle,
          lat: lm.lat,
          lng: lm.lng,
          source: 'zambia-landmarks',
        });
      }
    }

    // 3. OpenStreetMap Nominatim fallback for street addresses & towns across Zambia
    if (results.length < 4) {
      try {
        const nomUrl = `https://nominatim.openstreetmap.org/search?format=json&countrycodes=zm&limit=4&q=${encodeURIComponent(
          rawQuery
        )}`;
        const nomRes = await fetch(nomUrl, {
          headers: { 'User-Agent': 'ZambiaCorridorNavigator/1.0' },
          signal: AbortSignal.timeout(4500),
        });
        if (nomRes.ok) {
          const nomJson = (await nomRes.json()) as Array<{
            display_name?: string;
            lat?: string;
            lon?: string;
          }>;
          if (Array.isArray(nomJson)) {
            for (const item of nomJson.slice(0, 4)) {
              const lat = Number(item.lat);
              const lng = Number(item.lon);
              if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
              const parts = (item.display_name || rawQuery).split(',');
              addResult({
                label: parts[0]?.trim() || rawQuery,
                subtitle: parts.slice(1, 3).join(',').trim() || 'Zambia',
                lat,
                lng,
                source: 'nominatim',
              });
            }
          }
        }
      } catch {
        // Ignore Nominatim timeout safely
      }
    }

    const finalResults = results.slice(0, 5);
    geocodeCache.set(cacheKey, {
      expiresAt: Date.now() + 1000 * 60 * 15,
      results: finalResults,
    });
    res.json({ results: finalResults });
  });

  app.post('/api/realtime/maps-intel', async (req: Request, res: Response) => {
    const ai = getAiClient();

    const body = (req.body || {}) as MapsIntelRequestBody;
    const lat =
      typeof body.lat === 'number' && Number.isFinite(body.lat)
        ? clamp(body.lat, -90, 90)
        : -15.4167;
    const lng =
      typeof body.lng === 'number' && Number.isFinite(body.lng)
        ? clamp(body.lng, -180, 180)
        : 28.2833;

    const departureLabel =
      typeof body.departureLabel === 'string' && body.departureLabel.trim()
        ? body.departureLabel.trim().slice(0, 20)
        : 'Current CAT';
    const vehicle =
      typeof body.vehicle === 'string' && body.vehicle.trim()
        ? body.vehicle.trim().slice(0, 20)
        : 'van';
    const rainySeason = Boolean(body.rainySeason);
    const transitFriction = Boolean(body.transitFriction);
    const corridorNames = sanitizeStringArray(body.corridorNames, 28);
    const routeStreets = sanitizeStringArray(body.routeStreets, 16);

    const cacheKey = JSON.stringify({
      lat: Number(lat.toFixed(2)),
      lng: Number(lng.toFixed(2)),
      departureLabel,
      vehicle,
      rainySeason,
      transitFriction,
      routeStreets: routeStreets.slice(0, 6),
    });

    const cached = intelCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.payload);
      return;
    }

    if (!ai || Date.now() < quotaBackoffUntil) {
      res.json(buildFallbackIntelPayload(lat, lng));
      return;
    }

    try {
      let pending = inFlightIntel.get(cacheKey);
      if (!pending) {
        pending = (async () => {
      // Step 1: Google Maps Grounding via gemini-4-hydrogen (must not use responseMimeType or responseSchema)
      const routeSection =
        routeStreets.length > 0
          ? `Active route corridors to prioritize: ${routeStreets.join(', ')}.`
          : 'No route pins selected yet; assess primary and secondary Lusaka corridors.';

      const groundingPrompt = [
        `Provide real-time urban logistics and road corridor intelligence around Lusaka, Zambia (reference coordinate ${lat.toFixed(4)}, ${lng.toFixed(4)}) at ${departureLabel} for a ${vehicle}.`,
        `Conditions: rainy season=${rainySeason ? 'yes' : 'no'}, minibus transit friction=${transitFriction ? 'active' : 'off'}.`,
        routeSection,
        corridorNames.length > 0
          ? `Key local streets in the road graph: ${corridorNames.join(', ')}.`
          : '',
        'Use Google Maps place and road context to identify congested intersections, minibus/market bottlenecks, major malls/hubs causing peak-hour spillover, fuel/service landmarks, and cleaner parallel residential/collector bypasses (such as Rhodespark, Northmead, Kabulonga, Woodlands connectors).',
        'Keep the response concise in clean Markdown bullet points focused on actionable corridor status and diversion advice.',
      ]
        .filter(Boolean)
        .join('\n');

      const mapsResponse = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: groundingPrompt,
          config: {
            tools: [{ googleMaps: {} }],
            toolConfig: {
              retrievalConfig: {
                latLng: {
                  latitude: lat,
                  longitude: lng,
                },
              },
            },
          },
        })
      );

      const briefingMarkdown = (mapsResponse.text ?? '').trim();
      const groundingLinks = extractGroundingLinks(mapsResponse);

      // Step 2: Convert grounded Maps briefing into structured corridor adjustments for A* routing
      const targetCorridors = Array.from(new Set([...routeStreets, ...corridorNames])).slice(0, 28);

      const synthesisPrompt = [
        'Extract proactive routing adjustments from the Google Maps grounded briefing below.',
        `Only emit adjustments matching road names from this exact Lusaka OSM list when possible: ${targetCorridors.join(', ')}.`,
        'Rules:',
        '- severity: "avoid" for heavy bottlenecks/gridlock/market congestion, "slow" for moderate slowdowns, "clear" for recommended faster bypasses.',
        '- speedFactor: number between 0.30 and 1.15 (lower = slower speed on that road).',
        '- avoidPenalty: number between 1.0 and 3.5 (higher = stronger A* avoidance to divert onto parallel backroads; clear bypasses can use 0.85..1.0).',
        '- liveDelayMin: integer 0..20 estimated corridor delay in minutes.',
        '- reason: short factual explanation <= 65 chars.',
        '',
        'Grounded Google Maps Briefing:',
        briefingMarkdown || 'No extra alerts; standard Lusaka peak corridor conditions apply.',
      ].join('\n');

      const structuredResponse = await withRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: synthesisPrompt,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                summary: {
                  type: Type.STRING,
                  description: 'One concise sentence summarizing live Lusaka corridor conditions.',
                },
                proactiveAdvice: {
                  type: Type.STRING,
                  description: 'One concise sentence explaining how the route is proactively adjusted.',
                },
                adjustments: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      corridorName: { type: Type.STRING },
                      severity: { type: Type.STRING },
                      speedFactor: { type: Type.NUMBER },
                      avoidPenalty: { type: Type.NUMBER },
                      liveDelayMin: { type: Type.INTEGER },
                      reason: { type: Type.STRING },
                    },
                    required: [
                      'corridorName',
                      'severity',
                      'speedFactor',
                      'avoidPenalty',
                      'liveDelayMin',
                      'reason',
                    ],
                  },
                },
              },
              required: ['summary', 'proactiveAdvice', 'adjustments'],
            },
          },
        })
      );

      let parsed: {
        summary?: string;
        proactiveAdvice?: string;
        adjustments?: Array<Partial<CorridorAdjustment>>;
      } = {};

      try {
        parsed = JSON.parse((structuredResponse.text ?? '{}').trim());
      } catch {
        parsed = {};
      }

      const adjustments: CorridorAdjustment[] = Array.isArray(parsed.adjustments)
        ? parsed.adjustments
            .filter((a) => typeof a?.corridorName === 'string' && a.corridorName.trim().length > 0)
            .slice(0, 18)
            .map((a) => {
              const sev =
                a.severity === 'avoid' || a.severity === 'slow' || a.severity === 'clear'
                  ? a.severity
                  : 'slow';
              return {
                corridorName: String(a.corridorName).trim(),
                severity: sev,
                speedFactor: Number(
                  clamp(typeof a.speedFactor === 'number' ? a.speedFactor : 0.85, 0.3, 1.15).toFixed(2)
                ),
                avoidPenalty: Number(
                  clamp(typeof a.avoidPenalty === 'number' ? a.avoidPenalty : 1.2, 0.8, 3.5).toFixed(2)
                ),
                liveDelayMin: Math.round(
                  clamp(typeof a.liveDelayMin === 'number' ? a.liveDelayMin : 0, 0, 20)
                ),
                reason:
                  typeof a.reason === 'string' && a.reason.trim()
                    ? a.reason.trim().slice(0, 80)
                    : 'Live Maps condition',
              };
            })
        : [];

          return {
            fetchedAt: Date.now(),
            center: { lat, lng },
            briefingMarkdown,
            summary:
              typeof parsed.summary === 'string' && parsed.summary.trim()
                ? parsed.summary.trim()
                : 'Live Google Maps corridor context synchronized.',
            proactiveAdvice:
              typeof parsed.proactiveAdvice === 'string' && parsed.proactiveAdvice.trim()
                ? parsed.proactiveAdvice.trim()
                : 'Routes weighted dynamically against grounded bottlenecks.',
            adjustments,
            groundingLinks,
          };
        })().finally(() => {
          inFlightIntel.delete(cacheKey);
        });
        inFlightIntel.set(cacheKey, pending);
      }

      const payload = await pending;
      intelCache.set(cacheKey, {
        expiresAt: Date.now() + INTEL_CACHE_TTL_MS,
        payload,
      });
      res.json(payload);
    } catch (err) {
      const mapped = mapGeminiHttpError(err);
      if (mapped.status === 429 || mapped.status === 403) {
        if (Date.now() >= quotaBackoffUntil) {
          console.warn(`[maps-intel] ${mapped.message} Cooling down background sync for 10m.`);
        }
        quotaBackoffUntil = Date.now() + QUOTA_BACKOFF_MS;
      } else {
        console.warn('[maps-intel] Falling back to local routing model:', mapped.message);
      }
      res.json(buildFallbackIntelPayload(lat, lng));
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
