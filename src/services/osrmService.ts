import {
  AStarRouteResult,
  ManeuverAction,
  RouteManeuver,
  SnappedMapPoint,
} from '../types/logistics';
import { computeDynamicRoadTelemetry, GraphRoutingOptions, haversineMeters } from './osmGraphEngine';

interface OsrmStep {
  distance: number;
  duration: number;
  name?: string;
  ref?: string;
  maneuver?: {
    type?: string;
    modifier?: string;
    location?: [number, number]; // [lng, lat]
  };
}

interface OsrmRouteResponse {
  code?: string;
  routes?: Array<{
    distance: number;
    duration: number;
    geometry?: {
      coordinates?: [number, number][]; // [lng, lat]
    };
    legs?: Array<{
      steps?: OsrmStep[];
    }>;
  }>;
}

function mapOsrmManeuverAction(type?: string, modifier?: string): ManeuverAction {
  if (type === 'depart') return 'depart';
  if (type === 'arrive') return 'arrive';
  switch (modifier) {
    case 'uturn':
      return 'uturn';
    case 'sharp left':
      return 'sharp-left';
    case 'left':
      return 'left';
    case 'slight left':
      return 'slight-left';
    case 'sharp right':
      return 'sharp-right';
    case 'right':
      return 'right';
    case 'slight right':
      return 'slight-right';
    default:
      return 'straight';
  }
}

function formatOsrmInstruction(step: OsrmStep, isLastStep: boolean): string {
  const street = step.name?.trim() || step.ref?.trim() || 'national corridor';
  const type = step.maneuver?.type || 'continue';
  const mod = step.maneuver?.modifier || '';

  if (type === 'depart') return `Head ${mod || 'out'} on ${street}`;
  if (isLastStep || type === 'arrive') return `Arrive at Destination (B) on ${street}`;
  if (type === 'roundabout' || type === 'rotary') return `Exit roundabout onto ${street}`;
  if (mod === 'uturn') return `Make a U-turn onto ${street}`;
  if (mod.includes('sharp left')) return `Sharp left onto ${street}`;
  if (mod.includes('slight left')) return `Keep left onto ${street}`;
  if (mod === 'left') return `Turn left onto ${street}`;
  if (mod.includes('sharp right')) return `Sharp right onto ${street}`;
  if (mod.includes('slight right')) return `Keep right onto ${street}`;
  if (mod === 'right') return `Turn right onto ${street}`;
  return `Continue onto ${street}`;
}

/**
 * Queries public OSRM for road-following national / inter-city routes across Zambia
 * and applies Zambia time-of-day, rainy season, and transit friction speed adjustments.
 */
export async function fetchOsrmFallbackRoute(
  waypoints: SnappedMapPoint[],
  options: GraphRoutingOptions,
  signal?: AbortSignal
): Promise<AStarRouteResult | null> {
  if (waypoints.length < 2) return null;

  const coordParam = waypoints
    .map((pt) => `${pt.clickedLng.toFixed(5)},${pt.clickedLat.toFixed(5)}`)
    .join(';');

  const url = `https://router.project-osrm.org/route/v1/driving/${coordParam}?overview=full&geometries=geojson&steps=true`;

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8500);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort);

  try {
    const t0 = performance.now();
    const res = await fetch(url, { signal: controller.signal });
    window.clearTimeout(timeout);
    if (!res.ok) return null;

    const json = (await res.json()) as OsrmRouteResponse;
    const route = json.routes?.[0];
    const rawCoords = route?.geometry?.coordinates;
    if (!route || !Array.isArray(rawCoords) || rawCoords.length < 2) return null;

    const coords: [number, number][] = rawCoords.map(([lng, lat]) => [lat, lng]);
    const distanceKm = Number((route.distance / 1000).toFixed(2));
    const baseHours = Math.max(0.02, route.duration / 3600);
    const baseSpeedKmh = Math.min(95, Math.max(25, distanceKm / baseHours));

    const { effectiveSpeedKmh } = computeDynamicRoadTelemetry(
      distanceKm > 25 ? 'trunk' : 'primary',
      'National Corridor',
      baseSpeedKmh,
      'asphalt',
      options
    );

    const adjustedDurationMin = Math.max(1, Math.round((distanceKm / effectiveSpeedKmh) * 60));
    const arterialDurationMin = Math.max(
      adjustedDurationMin,
      Math.round(adjustedDurationMin * (options.transitFriction ? 1.08 : 1.0))
    );

    const maneuvers: RouteManeuver[] = [];
    const streetSet = new Set<string>();
    let cumDistM = 0;

    const legs = route.legs ?? [];
    let globalStepIdx = 0;
    legs.forEach((leg, legIdx) => {
      const steps = leg.steps ?? [];
      steps.forEach((step, stepIdx) => {
        const isFinal = legIdx === legs.length - 1 && stepIdx === steps.length - 1;
        const loc = step.maneuver?.location;
        const lat = loc ? loc[1] : coords[0][0];
        const lng = loc ? loc[0] : coords[0][1];
        const streetName = step.name?.trim() || step.ref?.trim() || 'Highway Corridor';
        if (streetName) streetSet.add(streetName);

        // Find nearest coordinate index for maneuver alignment
        let bestIdx = 0;
        let bestD = Infinity;
        for (let ci = 0; ci < coords.length; ci++) {
          const d = haversineMeters(lat, lng, coords[ci][0], coords[ci][1]);
          if (d < bestD) {
            bestD = d;
            bestIdx = ci;
          }
        }

        maneuvers.push({
          id: `osrm-${globalStepIdx++}`,
          action:
            legIdx > 0 && stepIdx === 0
              ? 'stop'
              : mapOsrmManeuverAction(step.maneuver?.type, step.maneuver?.modifier),
          instruction:
            legIdx > 0 && stepIdx === 0
              ? `Arrive at Stop ${legIdx} · Continue onto ${streetName}`
              : formatOsrmInstruction(step, isFinal),
          streetName,
          lat,
          lng,
          distanceFromStartM: Math.round(cumDistM),
          coordIndex: bestIdx,
        });

        cumDistM += step.distance || 0;
      });
    });

    if (maneuvers.length === 0) {
      maneuvers.push({
        id: 'osrm-depart',
        action: 'depart',
        instruction: 'Follow national highway corridor',
        streetName: 'National Highway',
        lat: coords[0][0],
        lng: coords[0][1],
        distanceFromStartM: 0,
        coordIndex: 0,
      });
      maneuvers.push({
        id: 'osrm-arrive',
        action: 'arrive',
        instruction: 'Arrive at Destination (B)',
        streetName: 'Destination',
        lat: coords[coords.length - 1][0],
        lng: coords[coords.length - 1][1],
        distanceFromStartM: Math.round(route.distance),
        coordIndex: coords.length - 1,
      });
    }

    return {
      backroadCoords: coords,
      backroadDetourCoords: [],
      arterialCoords: coords,
      backroadDistanceKm: distanceKm,
      arterialDistanceKm: distanceKm,
      backroadDurationMin: adjustedDurationMin,
      arterialDurationMin,
      timeSavedMin: Math.max(0, arterialDurationMin - adjustedDurationMin),
      backroadEdgeCount: 0,
      totalEdgeCount: Math.max(1, maneuvers.length),
      backroadSharePct: 0,
      traversedStreets: Array.from(streetSet).slice(0, 12),
      highwayBreakdown: { trunk: maneuvers.length },
      maneuvers,
      liveAdjustedCount: 0,
      computeTimeMs: Math.max(1, Math.round(performance.now() - t0)),
      routingEngine: 'osrm-fallback',
    };
  } catch {
    window.clearTimeout(timeout);
    return null;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
