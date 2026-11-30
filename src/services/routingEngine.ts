import {
  CorridorTelemetry,
  LiveCorridorAdjustment,
  OsmRoadCorridor,
  VehicleType,
} from '../types/logistics';
import { computeDynamicRoadTelemetry, getLusakaSpeedPriorKmh } from './osmGraphEngine';

export interface EngineOptions {
  departureMin: number; // 0 (00:00) .. 1425 (23:45)
  isWeekend: boolean;
  vehicle: VehicleType;
  rainySeason: boolean;
  transitFriction: boolean;
  liveAdjustments?: LiveCorridorAdjustment[];
}

export function formatTimeCAT(totalMinutes: number): string {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Computes live speed, flow level, semantic color, and transit lag
 * across all drivable OSM road corridors using the unified time-dependent engine.
 */
export function computeCorridorTelemetries(
  osmCorridors: OsmRoadCorridor[],
  options: EngineOptions
): CorridorTelemetry[] {
  return osmCorridors.map((corridor) => {
    const baseSpeed = getLusakaSpeedPriorKmh(
      corridor.roadClass,
      corridor.maxSpeedKmh,
      corridor.name
    );
    const { effectiveSpeedKmh, speedRatio, transitDelayMin, liveAdj } =
      computeDynamicRoadTelemetry(
        corridor.roadClass,
        corridor.name,
        baseSpeed,
        corridor.surface,
        options
      );

    const roundedSpeed = Math.max(7, Math.round(effectiveSpeedKmh));

    const level =
      liveAdj?.severity === 'avoid' || speedRatio < 0.38
        ? 'gridlock'
        : speedRatio >= 0.62
          ? 'free'
          : 'moderate';

    const color =
      level === 'free' ? '#10B981' : level === 'moderate' ? '#F59E0B' : '#EF4444';

    return {
      ...corridor,
      speedRatio,
      effectiveSpeedKmh: roundedSpeed,
      level,
      color,
      transitDelayMin,
      liveReason: liveAdj?.reason,
      liveSeverity: liveAdj?.severity,
    };
  });
}
