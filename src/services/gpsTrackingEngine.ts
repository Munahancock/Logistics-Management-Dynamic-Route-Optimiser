import { AStarRouteResult, GraphEdge, OsmNode, OsmRoutingGraph } from '../types/logistics';
import { haversineMeters } from './osmGraphEngine';

export interface KalmanSmoothedState {
  lat: number;
  lng: number;
  vx: number;
  vy: number;
  speedKmh: number;
  headingDeg: number;
  timestamp: number;
}

export interface ViterbiMatchedState {
  lat: number;
  lng: number;
  headingDeg: number;
  fromNodeId: number;
  toNodeId: number;
  t: number; // [0..1] fraction along edge from -> to
  streetName: string;
  perpDistM: number;
}

function edgeBearingDeg(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dLambda = ((lng2 - lng1) * Math.PI) / 180;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function angleDiffDeg(a: number, b: number): number {
  const d = ((((a - b) % 360) + 540) % 360) - 180;
  return Math.abs(d);
}

/**
 * 1) Constant-Velocity 4-State Kalman Filter ([x, y, vx, vy] in local ENU meters)
 * Smooths noisy raw GPS pings (4-second or continuous updates) before HMM map matching.
 */
export class GpsKalmanFilter {
  private refLat = 0;
  private refLng = 0;
  private cosRefLat = 1;
  private initialized = false;
  private lastTimestamp = 0;

  // State vector [x, y, vx, vy]
  private x = [0, 0, 0, 0];
  // 4x4 error covariance matrix
  private P: number[][] = [
    [25, 0, 0, 0],
    [0, 25, 0, 0],
    [0, 0, 16, 0],
    [0, 0, 0, 16],
  ];

  reset(): void {
    this.initialized = false;
    this.lastTimestamp = 0;
  }

  private toMeters(lat: number, lng: number): [number, number] {
    const northM = (lat - this.refLat) * 111132;
    const eastM = (lng - this.refLng) * 111320 * this.cosRefLat;
    return [eastM, northM];
  }

  private toLatLng(eastM: number, northM: number): [number, number] {
    const lat = this.refLat + northM / 111132;
    const lng = this.refLng + eastM / (111320 * this.cosRefLat);
    return [lat, lng];
  }

  update(params: {
    lat: number;
    lng: number;
    accuracyM: number;
    speedMs?: number | null;
    headingDeg?: number | null;
    timestamp: number;
  }): KalmanSmoothedState {
    const { lat, lng, accuracyM, speedMs, headingDeg, timestamp } = params;

    if (!this.initialized || timestamp - this.lastTimestamp > 30000) {
      this.refLat = lat;
      this.refLng = lng;
      this.cosRefLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
      this.initialized = true;
      this.lastTimestamp = timestamp;

      let vx = 0;
      let vy = 0;
      if (
        typeof speedMs === 'number' &&
        Number.isFinite(speedMs) &&
        speedMs > 0.4 &&
        typeof headingDeg === 'number' &&
        Number.isFinite(headingDeg)
      ) {
        const rad = (headingDeg * Math.PI) / 180;
        vx = speedMs * Math.sin(rad);
        vy = speedMs * Math.cos(rad);
      }

      this.x = [0, 0, vx, vy];
      const posVar = Math.pow(Math.max(6, Math.min(45, accuracyM || 15)), 2);
      this.P = [
        [posVar, 0, 0, 0],
        [0, posVar, 0, 0],
        [0, 0, 12, 0],
        [0, 0, 0, 12],
      ];

      return {
        lat,
        lng,
        vx,
        vy,
        speedKmh: Math.round(Math.hypot(vx, vy) * 3.6),
        headingDeg:
          typeof headingDeg === 'number' && Number.isFinite(headingDeg) ? headingDeg : 0,
        timestamp,
      };
    }

    const dt = Math.max(0.05, Math.min(15, (timestamp - this.lastTimestamp) / 1000));
    this.lastTimestamp = timestamp;

    // Predict: x = F * x
    const xPred = [
      this.x[0] + this.x[2] * dt,
      this.x[1] + this.x[3] * dt,
      this.x[2],
      this.x[3],
    ];

    // Kinematic process noise (sigma_a = 1.6 m/s^2)
    const sigmaA2 = 1.6 * 1.6;
    const dt2 = dt * dt;
    const dt3 = dt2 * dt;
    const dt4 = dt3 * dt;

    const qPos = 0.25 * dt4 * sigmaA2;
    const qPv = 0.5 * dt3 * sigmaA2;
    const qVel = dt2 * sigmaA2;

    // P_pred = F * P * F^T + Q
    const P = this.P;
    const F = [
      [1, 0, dt, 0],
      [0, 1, 0, dt],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ];
    const FP = F.map((row) =>
      [0, 1, 2, 3].map((c) => row[0] * P[0][c] + row[1] * P[1][c] + row[2] * P[2][c] + row[3] * P[3][c])
    );
    const PPred = [0, 1, 2, 3].map((r) =>
      [0, 1, 2, 3].map(
        (c) => FP[r][0] * F[c][0] + FP[r][1] * F[c][1] + FP[r][2] * F[c][2] + FP[r][3] * F[c][3]
      )
    );
    PPred[0][0] += qPos;
    PPred[1][1] += qPos;
    PPred[0][2] += qPv;
    PPred[2][0] += qPv;
    PPred[1][3] += qPv;
    PPred[3][1] += qPv;
    PPred[2][2] += qVel;
    PPred[3][3] += qVel;

    // Measurement update for position [x, y]
    const [zx, zy] = this.toMeters(lat, lng);
    const sigmaZ = Math.max(6, Math.min(45, accuracyM || 14));
    const rPos = sigmaZ * sigmaZ;

    // Since H = [[1,0,0,0],[0,1,0,0]], S = PPred[0..1][0..1] + R
    const s00 = PPred[0][0] + rPos;
    const s01 = PPred[0][1];
    const s10 = PPred[1][0];
    const s11 = PPred[1][1] + rPos;
    const det = s00 * s11 - s01 * s10;
    const invDet = det > 1e-9 ? 1 / det : 0;
    const sInv = [
      [s11 * invDet, -s01 * invDet],
      [-s10 * invDet, s00 * invDet],
    ];

    // Kalman gain K (4x2) = PPred * H^T * S^-1
    const K: number[][] = [0, 1, 2, 3].map((r) => [
      PPred[r][0] * sInv[0][0] + PPred[r][1] * sInv[1][0],
      PPred[r][0] * sInv[0][1] + PPred[r][1] * sInv[1][1],
    ]);

    const yRes = [zx - xPred[0], zy - xPred[1]];
    const xUpd = [0, 1, 2, 3].map((r) => xPred[r] + K[r][0] * yRes[0] + K[r][1] * yRes[1]);

    // P = (I - K * H) * PPred
    const PUpd = [0, 1, 2, 3].map((r) =>
      [0, 1, 2, 3].map(
        (c) => PPred[r][c] - (K[r][0] * PPred[0][c] + K[r][1] * PPred[1][c])
      )
    );

    // Optional light velocity fusion when GPS velocity is reliable
    if (
      typeof speedMs === 'number' &&
      Number.isFinite(speedMs) &&
      speedMs > 0.5 &&
      typeof headingDeg === 'number' &&
      Number.isFinite(headingDeg)
    ) {
      const rad = (headingDeg * Math.PI) / 180;
      const zvx = speedMs * Math.sin(rad);
      const zvy = speedMs * Math.cos(rad);
      const rVel = 2.4 * 2.4;
      const kvx = PUpd[2][2] / (PUpd[2][2] + rVel);
      const kvy = PUpd[3][3] / (PUpd[3][3] + rVel);
      xUpd[2] += kvx * (zvx - xUpd[2]);
      xUpd[3] += kvy * (zvy - xUpd[3]);
      PUpd[2][2] *= 1 - kvx;
      PUpd[3][3] *= 1 - kvy;
    }

    this.x = xUpd;
    this.P = PUpd;

    const [outLat, outLng] = this.toLatLng(xUpd[0], xUpd[1]);
    const speedMag = Math.hypot(xUpd[2], xUpd[3]);
    const derivedHeading =
      speedMag > 0.6
        ? ((Math.atan2(xUpd[2], xUpd[3]) * 180) / Math.PI + 360) % 360
        : typeof headingDeg === 'number' && Number.isFinite(headingDeg)
          ? headingDeg
          : 0;

    return {
      lat: outLat,
      lng: outLng,
      vx: xUpd[2],
      vy: xUpd[3],
      speedKmh: speedMag > 0.4 ? Math.round(speedMag * 3.6) : 0,
      headingDeg: derivedHeading,
      timestamp,
    };
  }
}

interface CandidateProjection {
  fromNodeId: number;
  toNodeId: number;
  t: number;
  projLat: number;
  projLng: number;
  perpDistM: number;
  bearingDeg: number;
  streetName: string;
  emissionLogP: number;
  viterbiScore: number;
}

function projectPointToEdge(
  lat: number,
  lng: number,
  a: OsmNode,
  b: OsmNode
): { projLat: number; projLng: number; perpDistM: number; t: number; bearingDeg: number } {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const mLat = 111132;
  const mLng = 111320 * cosLat;

  const dx = (b.lng - a.lng) * mLng;
  const dy = (b.lat - a.lat) * mLat;
  const lenSq = dx * dx + dy * dy;

  const px = (lng - a.lng) * mLng;
  const py = (lat - a.lat) * mLat;

  const t = lenSq > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq)) : 0;
  const projLat = a.lat + t * (b.lat - a.lat);
  const projLng = a.lng + t * (b.lng - a.lng);
  const perpDistM = Math.hypot(px - t * dx, py - t * dy);
  const bearingDeg = edgeBearingDeg(a.lat, a.lng, b.lat, b.lng);

  return { projLat, projLng, perpDistM, t, bearingDeg };
}

/**
 * Bounded network distance between two candidate segments on the OSM graph
 * used for HMM transition probability calculation.
 */
function boundedGraphDistanceM(
  graph: OsmRoutingGraph,
  prev: CandidateProjection,
  curr: CandidateProjection,
  maxSearchM: number
): number | null {
  if (
    (prev.fromNodeId === curr.fromNodeId && prev.toNodeId === curr.toNodeId) ||
    (prev.fromNodeId === curr.toNodeId && prev.toNodeId === curr.fromNodeId)
  ) {
    return haversineMeters(prev.projLat, prev.projLng, curr.projLat, curr.projLng);
  }

  const targetNodes = new Set<number>([curr.fromNodeId, curr.toNodeId]);
  const dist = new Map<number, number>();
  const visited = new Set<number>();

  const prevFrom = graph.nodes.get(prev.fromNodeId);
  const prevTo = graph.nodes.get(prev.toNodeId);
  if (!prevFrom || !prevTo) return null;

  const dToStart = haversineMeters(prev.projLat, prev.projLng, prevFrom.lat, prevFrom.lng);
  const dToEnd = haversineMeters(prev.projLat, prev.projLng, prevTo.lat, prevTo.lng);

  dist.set(prev.toNodeId, dToEnd);
  dist.set(prev.fromNodeId, dToStart);

  const queue: number[] = [prev.toNodeId, prev.fromNodeId];
  let bestGoalDist = Infinity;

  let steps = 0;
  while (queue.length > 0 && steps < 420) {
    steps++;
    let minIdx = 0;
    let minVal = dist.get(queue[0]) ?? Infinity;
    for (let i = 1; i < queue.length; i++) {
      const val = dist.get(queue[i]) ?? Infinity;
      if (val < minVal) {
        minVal = val;
        minIdx = i;
      }
    }

    const u = queue.splice(minIdx, 1)[0];
    if (visited.has(u)) continue;
    visited.add(u);

    if (minVal > maxSearchM || minVal >= bestGoalDist) continue;

    if (targetNodes.has(u)) {
      const nodeU = graph.nodes.get(u);
      const tail = nodeU ? haversineMeters(nodeU.lat, nodeU.lng, curr.projLat, curr.projLng) : 0;
      bestGoalDist = Math.min(bestGoalDist, minVal + tail);
      continue;
    }

    const edges = graph.adjacencyList.get(u);
    if (!edges) continue;
    for (const e of edges) {
      const alt = minVal + e.distanceM;
      if (alt <= maxSearchM && alt < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, alt);
        queue.push(e.to);
      }
    }
  }

  return Number.isFinite(bestGoalDist) ? bestGoalDist : null;
}

/**
 * 2) Hidden Markov Model (HMM) with Viterbi Map Matching
 * Balances Haversine perpendicular emission probabilities against road-network vs straight-line
 * transition probabilities so markers stay locked to connected roads instead of jumping across parallel lanes.
 */
export class HmmViterbiMapMatcher {
  private prevTrellis: CandidateProjection[] = [];
  private lastMatched: ViterbiMatchedState | null = null;

  reset(): void {
    this.prevTrellis = [];
    this.lastMatched = null;
  }

  getLastMatched(): ViterbiMatchedState | null {
    return this.lastMatched;
  }

  match(
    graph: OsmRoutingGraph | null,
    lat: number,
    lng: number,
    headingDeg: number,
    speedKmh: number,
    routePolyline?: [number, number][] | null
  ): ViterbiMatchedState | null {
    if (!graph) return null;

    const nearby = graph.kdTree?.withinRadius(lat, lng, 140) ?? [];
    if (nearby.length === 0) {
      const nearest = graph.kdTree?.nearest(lat, lng);
      if (nearest && nearest.distanceM <= 300) {
        nearby.push(nearest);
      }
    }

    const sigmaZ = 16; // GPS emission std dev (meters)
    const beta = 30; // Newson & Krumm transition decay parameter (meters)
    const isMoving = speedKmh >= 5;

    const rawCandidates: CandidateProjection[] = [];
    const seenDirected = new Set<string>();

    for (const item of nearby.slice(0, 32)) {
      const fromNode = graph.nodes.get(item.nodeId);
      const edges = graph.adjacencyList.get(item.nodeId);
      if (!fromNode || !edges) continue;

      for (const edge of edges) {
        const key = `${item.nodeId}->${edge.to}`;
        if (seenDirected.has(key)) continue;
        seenDirected.add(key);

        const toNode = graph.nodes.get(edge.to);
        if (!toNode) continue;

        const proj = projectPointToEdge(lat, lng, fromNode, toNode);
        if (proj.perpDistM > 140) continue;

        const distTerm = -0.5 * Math.pow(proj.perpDistM / sigmaZ, 2);
        const hDiff = angleDiffDeg(headingDeg, proj.bearingDeg);
        const headingBonus = isMoving ? (hDiff <= 45 ? 0.6 : hDiff >= 125 ? -1.8 : 0) : 0;

        rawCandidates.push({
          fromNodeId: item.nodeId,
          toNodeId: edge.to,
          t: proj.t,
          projLat: proj.projLat,
          projLng: proj.projLng,
          perpDistM: proj.perpDistM,
          bearingDeg: proj.bearingDeg,
          streetName: edge.name,
          emissionLogP: distTerm + headingBonus,
          viterbiScore: distTerm + headingBonus,
        });
      }
    }

    if (rawCandidates.length === 0) {
      // Sparse highway fallback: only snap onto active polyline if within 45m
      // so off-route drifts (>50m) remain detectable for automatic rerouting.
      if (routePolyline && routePolyline.length >= 2) {
        let bestDist = Infinity;
        let bestLat = lat;
        let bestLng = lng;
        let bestBearing = headingDeg;
        for (let i = 0; i < routePolyline.length - 1; i++) {
          const [lat1, lng1] = routePolyline[i];
          const [lat2, lng2] = routePolyline[i + 1];
          const proj = projectPointToEdge(
            lat,
            lng,
            { id: -1, lat: lat1, lng: lng1 },
            { id: -2, lat: lat2, lng: lng2 }
          );
          if (proj.perpDistM < bestDist) {
            bestDist = proj.perpDistM;
            bestLat = proj.projLat;
            bestLng = proj.projLng;
            bestBearing = proj.bearingDeg;
          }
        }
        if (bestDist <= 45) {
          return {
            lat: bestLat,
            lng: bestLng,
            headingDeg: bestBearing,
            fromNodeId: -1,
            toNodeId: -2,
            t: 0.5,
            streetName: 'Active Corridor',
            perpDistM: Math.round(bestDist),
          };
        }
      }
      return null;
    }

    rawCandidates.sort((a, b) => b.emissionLogP - a.emissionLogP);
    const candidates = rawCandidates.slice(0, 8);

    if (this.prevTrellis.length > 0) {
      for (const curr of candidates) {
        let bestPrevScore = -Infinity;

        for (const prev of this.prevTrellis) {
          const dGc = haversineMeters(prev.projLat, prev.projLng, curr.projLat, curr.projLng);
          const maxSearchM = Math.max(420, dGc * 2.6 + 260);
          const dNet = boundedGraphDistanceM(graph, prev, curr, maxSearchM);

          const transitionLogP =
            dNet === null ? -16 : -Math.abs(dNet - dGc) / beta;

          const total = prev.viterbiScore + transitionLogP + curr.emissionLogP;
          if (total > bestPrevScore) {
            bestPrevScore = total;
          }
        }

        curr.viterbiScore = bestPrevScore;
      }
    }

    // Normalize scores to prevent numerical drift over long trips
    const maxScore = Math.max(...candidates.map((c) => c.viterbiScore));
    for (const c of candidates) {
      c.viterbiScore -= maxScore;
    }
    candidates.sort((a, b) => b.viterbiScore - a.viterbiScore);

    this.prevTrellis = candidates.slice(0, 6);
    const winner = candidates[0];

    const matched: ViterbiMatchedState = {
      lat: winner.projLat,
      lng: winner.projLng,
      headingDeg: winner.bearingDeg,
      fromNodeId: winner.fromNodeId,
      toNodeId: winner.toNodeId,
      t: winner.t,
      streetName: winner.streetName,
      perpDistM: Math.round(winner.perpDistM),
    };
    this.lastMatched = matched;
    return matched;
  }
}

/**
 * 3) Dead Reckoning:
 * Projects courier position forward along the last Viterbi-matched OSM road centerline
 * using verified speed and road-aligned heading whenever GPS signals temporarily drop out.
 */
export function advanceDeadReckoning(params: {
  graph: OsmRoutingGraph;
  state: ViterbiMatchedState;
  lastSpeedKmh: number;
  dtSec: number;
  dropoutSec: number;
  routeResult?: AStarRouteResult | null;
}): { nextState: ViterbiMatchedState; decayedSpeedKmh: number } {
  const { graph, state, lastSpeedKmh, dtSec, dropoutSec, routeResult } = params;

  const baseSpeedKmh = Math.max(12, Math.min(95, lastSpeedKmh || 24));
  const decayFactor = Math.exp(-0.075 * Math.max(0, dropoutSec));
  const effectiveSpeedKmh = baseSpeedKmh * decayFactor;
  let remainingMoveM = (effectiveSpeedKmh / 3.6) * Math.max(0.1, Math.min(2.5, dtSec));

  let fromId = state.fromNodeId;
  let toId = state.toNodeId;
  let t = state.t;
  let streetName = state.streetName;
  let headingDeg = state.headingDeg;

  const routeCoords = routeResult?.backroadCoords;

  for (let hop = 0; hop < 6 && remainingMoveM > 0.5; hop++) {
    const u = graph.nodes.get(fromId);
    const v = graph.nodes.get(toId);
    if (!u || !v) break;

    const segLenM = Math.max(1, haversineMeters(u.lat, u.lng, v.lat, v.lng));
    headingDeg = edgeBearingDeg(u.lat, u.lng, v.lat, v.lng);
    const leftOnSegM = Math.max(0, (1 - t) * segLenM);

    if (remainingMoveM <= leftOnSegM) {
      t = Math.min(1, t + remainingMoveM / segLenM);
      remainingMoveM = 0;
      break;
    }

    remainingMoveM -= leftOnSegM;
    const outgoing = graph.adjacencyList.get(toId);
    if (!outgoing || outgoing.length === 0) {
      t = 1;
      break;
    }

    // Choose best continuation edge (avoid immediate U-turn, prefer active route & forward alignment)
    let bestEdge: GraphEdge | null = null;
    let bestScore = Infinity;

    for (const edge of outgoing) {
      if (edge.to === fromId && outgoing.length > 1) continue;
      const nextNode = graph.nodes.get(edge.to);
      if (!nextNode) continue;

      const nextBearing = edgeBearingDeg(v.lat, v.lng, nextNode.lat, nextNode.lng);
      let score = angleDiffDeg(headingDeg, nextBearing);

      if (routeCoords && routeCoords.length >= 2) {
        let minRouteDist = Infinity;
        for (let i = 0; i < routeCoords.length; i += Math.max(1, Math.floor(routeCoords.length / 80))) {
          const d = haversineMeters(nextNode.lat, nextNode.lng, routeCoords[i][0], routeCoords[i][1]);
          if (d < minRouteDist) minRouteDist = d;
        }
        if (minRouteDist < 45) score -= 45;
      }

      if (score < bestScore) {
        bestScore = score;
        bestEdge = edge;
      }
    }

    if (!bestEdge) {
      t = 1;
      break;
    }

    fromId = toId;
    toId = bestEdge.to;
    streetName = bestEdge.name;
    t = 0;
  }

  const finalU = graph.nodes.get(fromId);
  const finalV = graph.nodes.get(toId);
  const outLat = finalU && finalV ? finalU.lat + t * (finalV.lat - finalU.lat) : state.lat;
  const outLng = finalU && finalV ? finalU.lng + t * (finalV.lng - finalU.lng) : state.lng;
  const outHeading =
    finalU && finalV ? edgeBearingDeg(finalU.lat, finalU.lng, finalV.lat, finalV.lng) : headingDeg;

  return {
    nextState: {
      lat: outLat,
      lng: outLng,
      headingDeg: outHeading,
      fromNodeId: fromId,
      toNodeId: toId,
      t,
      streetName,
      perpDistM: 0,
    },
    decayedSpeedKmh: Math.max(0, Math.round(effectiveSpeedKmh)),
  };
}

/**
 * Samples a coordinate and forward road bearing at a given distance along a route polyline.
 * Used exclusively by the optional desktop "Simulate Movement" fallback.
 */
export function samplePolylineAtDistance(
  coords: [number, number][],
  targetDistanceM: number
): {
  lat: number;
  lng: number;
  headingDeg: number;
  totalDistanceM: number;
  reachedEnd: boolean;
} | null {
  if (coords.length < 2) return null;

  let totalDistanceM = 0;
  const segLengths: number[] = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const len = haversineMeters(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1]);
    segLengths.push(len);
    totalDistanceM += len;
  }

  if (totalDistanceM <= 0) {
    return {
      lat: coords[0][0],
      lng: coords[0][1],
      headingDeg: 0,
      totalDistanceM: 0,
      reachedEnd: true,
    };
  }

  const clampedDist = Math.max(0, Math.min(totalDistanceM, targetDistanceM));
  let cum = 0;
  for (let i = 0; i < segLengths.length; i++) {
    const len = segLengths[i];
    if (cum + len >= clampedDist || i === segLengths.length - 1) {
      const t = len > 0 ? Math.max(0, Math.min(1, (clampedDist - cum) / len)) : 1;
      const [lat1, lng1] = coords[i];
      const [lat2, lng2] = coords[i + 1];
      return {
        lat: lat1 + t * (lat2 - lat1),
        lng: lng1 + t * (lng2 - lng1),
        headingDeg: edgeBearingDeg(lat1, lng1, lat2, lng2),
        totalDistanceM,
        reachedEnd: clampedDist >= totalDistanceM - 1,
      };
    }
    cum += len;
  }

  const last = coords[coords.length - 1];
  const prev = coords[coords.length - 2];
  return {
    lat: last[0],
    lng: last[1],
    headingDeg: edgeBearingDeg(prev[0], prev[1], last[0], last[1]),
    totalDistanceM,
    reachedEnd: true,
  };
}
