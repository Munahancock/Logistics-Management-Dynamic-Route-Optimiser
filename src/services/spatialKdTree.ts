import { OsmNode } from '../types/logistics';

export interface KdTreeMatch {
  nodeId: number;
  lat: number;
  lng: number;
  distanceM: number;
}

interface KdNode {
  nodeId: number;
  lat: number;
  lng: number;
  axis: 0 | 1; // 0 = lat, 1 = lng
  left: KdNode | null;
  right: KdNode | null;
}

function fastMetersSq(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
  cosLat: number
): number {
  const dy = (lat2 - lat1) * 111132;
  const dx = (lng2 - lng1) * 111320 * cosLat;
  return dx * dx + dy * dy;
}

/**
 * Balanced 2D Spatial k-d Tree over strongly connected OSM intersection nodes
 * for O(log N) nearest-node snapping and fast radius candidate lookup for HMM map matching.
 */
export class SpatialKdTree {
  private readonly root: KdNode | null;
  public readonly size: number;

  constructor(points: OsmNode[]) {
    this.size = points.length;
    const copy = points.slice();
    this.root = this.build(copy, 0, copy.length, 0);
  }

  private build(arr: OsmNode[], start: number, end: number, depth: number): KdNode | null {
    if (start >= end) return null;
    const axis: 0 | 1 = (depth % 2) as 0 | 1;

    const slice = arr.slice(start, end).sort((a, b) => (axis === 0 ? a.lat - b.lat : a.lng - b.lng));
    for (let i = 0; i < slice.length; i++) {
      arr[start + i] = slice[i];
    }

    const mid = start + Math.floor((end - start) / 2);
    const pivot = arr[mid];

    return {
      nodeId: pivot.id,
      lat: pivot.lat,
      lng: pivot.lng,
      axis,
      left: this.build(arr, start, mid, depth + 1),
      right: this.build(arr, mid + 1, end, depth + 1),
    };
  }

  nearest(lat: number, lng: number): KdTreeMatch | null {
    if (!this.root) return null;
    const cosLat = Math.cos((lat * Math.PI) / 180);
    let bestNode: KdNode | null = null;
    let bestDistSq = Infinity;

    const search = (node: KdNode | null) => {
      if (!node) return;
      const dSq = fastMetersSq(lat, lng, node.lat, node.lng, cosLat);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestNode = node;
      }

      const diffDeg = node.axis === 0 ? lat - node.lat : lng - node.lng;
      const near = diffDeg < 0 ? node.left : node.right;
      const far = diffDeg < 0 ? node.right : node.left;

      search(near);

      const planeDistM =
        node.axis === 0 ? Math.abs(diffDeg) * 111132 : Math.abs(diffDeg) * 111320 * cosLat;
      if (planeDistM * planeDistM < bestDistSq) {
        search(far);
      }
    };

    search(this.root);

    if (!bestNode) return null;
    const matched = bestNode as KdNode;
    return {
      nodeId: matched.nodeId,
      lat: matched.lat,
      lng: matched.lng,
      distanceM: Math.sqrt(bestDistSq),
    };
  }

  withinRadius(lat: number, lng: number, radiusM: number): KdTreeMatch[] {
    if (!this.root) return [];
    const cosLat = Math.cos((lat * Math.PI) / 180);
    const radiusSq = radiusM * radiusM;
    const results: KdTreeMatch[] = [];

    const search = (node: KdNode | null) => {
      if (!node) return;
      const dSq = fastMetersSq(lat, lng, node.lat, node.lng, cosLat);
      if (dSq <= radiusSq) {
        results.push({
          nodeId: node.nodeId,
          lat: node.lat,
          lng: node.lng,
          distanceM: Math.sqrt(dSq),
        });
      }

      const diffDeg = node.axis === 0 ? lat - node.lat : lng - node.lng;
      const near = diffDeg < 0 ? node.left : node.right;
      const far = diffDeg < 0 ? node.right : node.left;

      search(near);

      const planeDistM =
        node.axis === 0 ? Math.abs(diffDeg) * 111132 : Math.abs(diffDeg) * 111320 * cosLat;
      if (planeDistM <= radiusM) {
        search(far);
      }
    };

    search(this.root);
    results.sort((a, b) => a.distanceM - b.distanceM);
    return results;
  }
}
