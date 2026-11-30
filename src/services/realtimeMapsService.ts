import {
  MapBounds,
  RealTimeMapsIntel,
  TomTomTrafficResponse,
  VehicleType,
} from '../types/logistics';
import { formatTimeCAT } from './routingEngine';

export interface FetchRealTimeIntelParams {
  lat: number;
  lng: number;
  departureMin: number;
  vehicle: VehicleType;
  rainySeason: boolean;
  transitFriction: boolean;
  corridorNames: string[];
  routeStreets: string[];
  signal?: AbortSignal;
}

export interface FetchTomTomTrafficParams {
  bounds?: MapBounds | null;
  corridorNames: string[];
  corridorPoints: Array<{ name: string; lat: number; lng: number }>;
  signal?: AbortSignal;
}

export async function fetchTomTomTraffic(
  params: FetchTomTomTrafficParams
): Promise<TomTomTrafficResponse> {
  const res = await fetch('/api/realtime/tomtom-traffic', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: params.signal,
    body: JSON.stringify({
      bounds: params.bounds ?? undefined,
      corridorNames: params.corridorNames,
      corridorPoints: params.corridorPoints,
    }),
  });

  if (!res.ok) {
    throw new Error(`TomTom traffic request failed (${res.status})`);
  }

  return (await res.json()) as TomTomTrafficResponse;
}

export async function fetchRealTimeMapsIntel(
  params: FetchRealTimeIntelParams
): Promise<RealTimeMapsIntel> {
  const res = await fetch('/api/realtime/maps-intel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: params.signal,
    body: JSON.stringify({
      lat: params.lat,
      lng: params.lng,
      departureLabel: `${formatTimeCAT(params.departureMin)} CAT`,
      vehicle: params.vehicle,
      rainySeason: params.rainySeason,
      transitFriction: params.transitFriction,
      corridorNames: params.corridorNames,
      routeStreets: params.routeStreets,
    }),
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      typeof payload?.error === 'string'
        ? payload.error
        : `Live Maps request failed (${res.status})`
    );
  }

  return payload as RealTimeMapsIntel;
}
