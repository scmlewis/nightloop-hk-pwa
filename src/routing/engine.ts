import type {
  CorridorGraphPayload,
  EdgeCategory,
  RouteAnalysisResult,
  RouteHazard,
  RouteWaypoint,
  ScoredSegmentFeature,
} from '../types';

const DEFAULT_LAT0 = 22.34;
const DEFAULT_LON0 = 114.13;
const M_PER_DEG_LAT = 110735.0;

interface AdjEntry {
  to: number;
  edgeIdx: number;
}

class MinHeap {
  private items: { node: number; f: number }[] = [];

  get size(): number {
    return this.items.length;
  }

  push(node: number, f: number): void {
    this.items.push({ node, f });
    let i = this.items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.items[p].f <= this.items[i].f) break;
      const tmp = this.items[p];
      this.items[p] = this.items[i];
      this.items[i] = tmp;
      i = p;
    }
  }

  pop(): { node: number; f: number } | undefined {
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last) {
      this.items[0] = last;
      let i = 0;
      const n = this.items.length;
      while (true) {
        let smallest = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && this.items[l].f < this.items[smallest].f) smallest = l;
        if (r < n && this.items[r].f < this.items[smallest].f) smallest = r;
        if (smallest === i) break;
        const tmp = this.items[i];
        this.items[i] = this.items[smallest];
        this.items[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

const CELL_M = 80;

export class CorridorRoutingEngine {
  private graph: CorridorGraphPayload | null = null;
  private lat0 = DEFAULT_LAT0;
  private lon0 = DEFAULT_LON0;
  private mPerDegLon = 111320.0 * Math.cos((DEFAULT_LAT0 * Math.PI) / 180);
  private nodeXY: Float32Array = new Float32Array(0);
  private adj: AdjEntry[][] = [];
  private nodeGrid = new Map<string, number[]>();

  private toXY(lon: number, lat: number): [number, number] {
    return [(lon - this.lon0) * this.mPerDegLon, (lat - this.lat0) * M_PER_DEG_LAT];
  }

  private distMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
    const [x1, y1] = this.toXY(lon1, lat1);
    const [x2, y2] = this.toXY(lon2, lat2);
    return Math.hypot(x2 - x1, y2 - y1);
  }

  private cellKey(cx: number, cy: number): string {
    return `${cx},${cy}`;
  }

  loadPayload(payload: CorridorGraphPayload): void {
    this.graph = payload;
    const bbox = payload.meta?.bbox;
    if (bbox && bbox.length === 4) {
      this.lon0 = (bbox[0] + bbox[2]) / 2;
      this.lat0 = (bbox[1] + bbox[3]) / 2;
      this.mPerDegLon = 111320.0 * Math.cos((this.lat0 * Math.PI) / 180);
    }

    const nCount = payload.nodes.length;
    this.nodeXY = new Float32Array(nCount * 2);
    this.adj = Array.from({ length: nCount }, () => []);
    this.nodeGrid.clear();

    for (let i = 0; i < nCount; i++) {
      const [lon, lat] = payload.nodes[i];
      const [x, y] = this.toXY(lon, lat);
      this.nodeXY[i * 2] = x;
      this.nodeXY[i * 2 + 1] = y;
      const key = this.cellKey(Math.floor(x / CELL_M), Math.floor(y / CELL_M));
      let bucket = this.nodeGrid.get(key);
      if (!bucket) {
        bucket = [];
        this.nodeGrid.set(key, bucket);
      }
      bucket.push(i);
    }

    for (let ei = 0; ei < payload.edges.length; ei++) {
      const e = payload.edges[ei];
      const u = e[0];
      const v = e[1];
      this.adj[u].push({ to: v, edgeIdx: ei });
      this.adj[v].push({ to: u, edgeIdx: ei });
    }
  }

  private findNearestNode(
    lon: number,
    lat: number,
    maxRadiusM = 600
  ): { node: number; distM: number } | null {
    if (!this.graph) return null;
    const [qx, qy] = this.toXY(lon, lat);
    const baseCx = Math.floor(qx / CELL_M);
    const baseCy = Math.floor(qy / CELL_M);
    const maxRing = Math.ceil(maxRadiusM / CELL_M);

    let bestNode = -1;
    let bestDistSq = maxRadiusM * maxRadiusM;

    for (let ring = 0; ring <= maxRing; ring++) {
      for (let dx = -ring; dx <= ring; dx++) {
        for (let dy = -ring; dy <= ring; dy++) {
          if (ring > 0 && Math.abs(dx) !== ring && Math.abs(dy) !== ring) continue;
          const bucket = this.nodeGrid.get(this.cellKey(baseCx + dx, baseCy + dy));
          if (!bucket) continue;
          for (const nid of bucket) {
            const ex = this.nodeXY[nid * 2] - qx;
            const ey = this.nodeXY[nid * 2 + 1] - qy;
            const dSq = ex * ex + ey * ey;
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              bestNode = nid;
            }
          }
        }
      }
      if (bestNode !== -1 && bestDistSq <= (ring * CELL_M) ** 2) break;
    }

    if (bestNode === -1) return null;
    return { node: bestNode, distM: Math.sqrt(bestDistSq) };
  }

  private edgeCoordsOriented(edgeIdx: number, fromNode: number): [number, number][] {
    if (!this.graph) return [];
    const e = this.graph.edges[edgeIdx];
    const u = e[0];
    const v = e[1];
    const mids = e[11];
    const coords: [number, number][] = [this.graph.nodes[u], ...mids, this.graph.nodes[v]];
    if (fromNode === v) coords.reverse();
    return coords;
  }

  private edgeTier(
    lightScore: number,
    maxDarkGapM: number,
    isOverride: boolean
  ): ScoredSegmentFeature['properties']['tier'] {
    if (isOverride) return 'promenade';
    if (maxDarkGapM >= 35 || lightScore < 48) return 'dark';
    if (lightScore < 74) return 'caution';
    return 'lit';
  }

  private runAStar(
    startNode: number,
    goalNode: number,
    safetyBias: number
  ): { edgeIdx: number; from: number }[] | null {
    if (!this.graph) return null;
    if (startNode === goalNode) return [];

    const nCount = this.graph.nodes.length;
    const gScore = new Float64Array(nCount);
    gScore.fill(Infinity);
    const prevNode = new Int32Array(nCount);
    prevNode.fill(-1);
    const prevEdge = new Int32Array(nCount);
    prevEdge.fill(-1);

    const gx = this.nodeXY[goalNode * 2];
    const gy = this.nodeXY[goalNode * 2 + 1];

    const heap = new MinHeap();
    gScore[startNode] = 0;
    heap.push(
      startNode,
      Math.hypot(this.nodeXY[startNode * 2] - gx, this.nodeXY[startNode * 2 + 1] - gy)
    );

    while (heap.size > 0) {
      const cur = heap.pop()!;
      const u = cur.node;
      if (u === goalNode) break;

      const uG = gScore[u];
      const neighbors = this.adj[u];
      for (let i = 0; i < neighbors.length; i++) {
        const { to: v, edgeIdx } = neighbors[i];
        const e = this.graph.edges[edgeIdx];
        const len = e[2];
        const light = e[3];
        const cont = e[4];
        const gap = e[6];
        const flags = e[9];
        const hasExc = (flags & 2) !== 0;

        const darkFactor = Math.max(0, (100 - light) / 100);
        const contFactor = Math.max(0, (100 - cont) / 100);
        const gapPenalty = gap >= 35 ? 1.8 : gap >= 20 ? 0.65 : 0;
        const excPenalty = hasExc ? 2.6 : 0;

        const multiplier =
          1.0 + safetyBias * (2.6 * darkFactor + 1.2 * contFactor + gapPenalty + excPenalty);
        const tentative = uG + len * multiplier;

        if (tentative < gScore[v]) {
          gScore[v] = tentative;
          prevNode[v] = u;
          prevEdge[v] = edgeIdx;
          const h = Math.hypot(this.nodeXY[v * 2] - gx, this.nodeXY[v * 2 + 1] - gy);
          heap.push(v, tentative + h);
        }
      }
    }

    if (prevNode[goalNode] === -1) return null;

    const steps: { edgeIdx: number; from: number }[] = [];
    let curr = goalNode;
    while (curr !== startNode) {
      const p = prevNode[curr];
      const ei = prevEdge[curr];
      steps.push({ edgeIdx: ei, from: p });
      curr = p;
    }
    steps.reverse();
    return steps;
  }

  private summarizeEdgeSequence(
    steps: { edgeIdx: number; from: number }[],
    mode: 'route' | 'gpx_audit',
    title: string,
    unmatchedTrackPct?: number
  ): RouteAnalysisResult {
    if (!this.graph) throw new Error('Graph not loaded');

    const features: ScoredSegmentFeature[] = [];
    const trackCoords: [number, number][] = [];
    const hazards: RouteHazard[] = [];

    let totalDist = 0;
    let weightedLight = 0;
    let weightedCont = 0;
    let weightedSafety = 0;
    let wellLitMeters = 0;
    let promenadeMeters = 0;
    let darkGapMeters = 0;
    let stairCount = 0;
    let crossingCount = 0;
    let excavationCount = 0;
    let lampSum = 0;

    let activeDarkRunLen = 0;
    let activeDarkStartKm = 0;
    let activeDarkMidCoord: [number, number] | null = null;
    let activeDarkName = '';

    const flushDarkRun = () => {
      if (activeDarkRunLen >= 35 && activeDarkMidCoord) {
        hazards.push({
          kind: 'dark_gap',
          kmMarker: Math.round(activeDarkStartKm * 100) / 100,
          lengthM: Math.round(activeDarkRunLen),
          lon: activeDarkMidCoord[0],
          lat: activeDarkMidCoord[1],
          label: `Unlit Stretch (${Math.round(activeDarkRunLen)} m)`,
          detail: activeDarkName || 'Castle Peak Road footpath — headlamp recommended',
        });
      }
      activeDarkRunLen = 0;
      activeDarkMidCoord = null;
      activeDarkName = '';
    };

    let lastExcKm = -1;

    for (const step of steps) {
      const e = this.graph.edges[step.edgeIdx];
      const len = e[2];
      const light = e[3];
      const cont = e[4];
      const score = e[5];
      const gap = e[6];
      const lamps = e[7];
      const cat: EdgeCategory = this.graph.categories[e[8]] ?? 'footway';
      const isOverride = (e[9] & 1) !== 0;
      const hasExc = (e[9] & 2) !== 0;
      const name = e[10] || 'Footpath';
      const coords = this.edgeCoordsOriented(step.edgeIdx, step.from);
      const tier = this.edgeTier(light, gap, isOverride);

      const midPt = coords[Math.floor(coords.length / 2)] ?? coords[0];
      const kmAtStart = totalDist / 1000;

      if (trackCoords.length === 0) trackCoords.push(...coords);
      else trackCoords.push(...coords.slice(1));

      features.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: coords },
        properties: {
          edgeIdx: step.edgeIdx,
          lengthM: len,
          cumDistM: Math.round(totalDist),
          lightScore: light,
          contScore: cont,
          safetyScore: score,
          maxDarkGapM: gap,
          lampCount: lamps,
          category: cat,
          isOverride,
          hasExcavation: hasExc,
          name,
          tier,
        },
      });

      totalDist += len;
      weightedLight += light * len;
      weightedCont += cont * len;
      weightedSafety += score * len;

      if (isOverride) {
        promenadeMeters += len;
        wellLitMeters += len;
      } else if (light >= 74 && gap < 35) {
        wellLitMeters += len;
      }

      if (tier === 'dark') {
        darkGapMeters += Math.max(gap, len);
        if (activeDarkRunLen === 0) {
          activeDarkStartKm = kmAtStart;
          activeDarkMidCoord = midPt;
          activeDarkName = name;
        }
        activeDarkRunLen += len;
      } else {
        flushDarkRun();
      }

      if (cat === 'stairs') stairCount += 1;
      if (cat === 'crossing') crossingCount += 1;

      if (hasExc) {
        if (kmAtStart - lastExcKm > 0.12) {
          excavationCount += 1;
          hazards.push({
            kind: 'excavation',
            kmMarker: Math.round(kmAtStart * 100) / 100,
            lengthM: Math.round(len),
            lon: midPt[0],
            lat: midPt[1],
            label: 'Active HyD Excavation',
            detail: `${name} — possible footpath narrowing or cones`,
          });
          lastExcKm = kmAtStart;
        }
      }

      lampSum += lamps;
    }

    flushDarkRun();

    const denom = Math.max(1, totalDist);
    return {
      mode,
      title,
      totalDistanceM: Math.round(totalDist),
      overallScore: Math.round(weightedSafety / denom),
      lightingPct: Math.round(weightedLight / denom),
      continuityPct: Math.round(weightedCont / denom),
      wellLitMeters: Math.round(wellLitMeters),
      promenadeMeters: Math.round(promenadeMeters),
      darkGapMeters: Math.round(darkGapMeters),
      stairCount,
      crossingCount,
      excavationCount,
      lampCountEstimate: Math.max(0, Math.round(lampSum * 0.45)),
      unmatchedTrackPct,
      segmentsGeoJSON: { type: 'FeatureCollection', features },
      hazards: hazards.slice(0, 40),
      trackCoords,
    };
  }

  planRoute(waypoints: RouteWaypoint[], safetyBias: number, title: string): RouteAnalysisResult {
    if (!this.graph) throw new Error('Corridor graph is still loading.');
    if (waypoints.length < 2) throw new Error('At least 2 waypoints are required.');

    const allSteps: { edgeIdx: number; from: number }[] = [];
    for (let i = 0; i < waypoints.length - 1; i++) {
      const a = this.findNearestNode(waypoints[i].lon, waypoints[i].lat);
      const b = this.findNearestNode(waypoints[i + 1].lon, waypoints[i + 1].lat);
      if (!a || !b) {
        throw new Error(
          `Waypoint "${!a ? waypoints[i].label : waypoints[i + 1].label}" is outside the Castle Peak Road corridor.`
        );
      }
      const leg = this.runAStar(a.node, b.node, safetyBias);
      if (!leg) {
        throw new Error('Could not connect waypoints along the mapped pedestrian network.');
      }
      allSteps.push(...leg);
    }

    return this.summarizeEdgeSequence(allSteps, 'route', title);
  }

  auditGpx(points: [number, number][], title: string): RouteAnalysisResult {
    if (!this.graph) throw new Error('Corridor graph is still loading.');

    const sampled: [number, number][] = [points[0]];
    let accum = 0;
    for (let i = 1; i < points.length; i++) {
      accum += this.distMeters(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
      if (accum >= 45 || i === points.length - 1) {
        sampled.push(points[i]);
        accum = 0;
      }
    }

    const matchedNodes: number[] = [];
    let unmatchedCount = 0;
    for (const [lon, lat] of sampled) {
      const snap = this.findNearestNode(lon, lat, 160);
      if (!snap) {
        unmatchedCount += 1;
        continue;
      }
      if (matchedNodes.length === 0 || matchedNodes[matchedNodes.length - 1] !== snap.node) {
        matchedNodes.push(snap.node);
      }
    }

    if (matchedNodes.length < 2) {
      throw new Error(
        'Uploaded GPX does not overlap the Castle Peak Road (Tsuen Wan ↔ Tuen Mun) corridor.'
      );
    }

    const allSteps: { edgeIdx: number; from: number }[] = [];
    for (let i = 0; i < matchedNodes.length - 1; i++) {
      const leg = this.runAStar(matchedNodes[i], matchedNodes[i + 1], 0.0);
      if (leg && leg.length > 0) allSteps.push(...leg);
    }

    const unmatchedPct = Math.round((unmatchedCount / Math.max(1, sampled.length)) * 100);
    return this.summarizeEdgeSequence(allSteps, 'gpx_audit', title, unmatchedPct);
  }

  buildCorridorDarkGapsGeoJSON(): GeoJSON.FeatureCollection {
    if (!this.graph) return { type: 'FeatureCollection', features: [] };
    const features: GeoJSON.Feature[] = [];
    for (let ei = 0; ei < this.graph.edges.length; ei++) {
      const e = this.graph.edges[ei];
      const light = e[3];
      const gap = e[6];
      const isOverride = (e[9] & 1) !== 0;
      if (!isOverride && (gap >= 35 || (e[2] >= 30 && light < 42))) {
        features.push({
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: this.edgeCoordsOriented(ei, e[0]),
          },
          properties: { gap, light, name: e[10] || 'Unlit footpath' },
        });
      }
    }
    return { type: 'FeatureCollection', features };
  }

  checkNearestHazard(
    lon: number,
    lat: number
  ): { kind: 'dark_gap' | 'excavation'; text: string } | null {
    if (!this.graph) return null;
    const snap = this.findNearestNode(lon, lat, 120);
    if (!snap) return null;

    let alert: { kind: 'dark_gap' | 'excavation'; text: string } | null = null;
    const checked = new Set<number>();
    for (const a1 of this.adj[snap.node]) {
      const e1 = this.graph.edges[a1.edgeIdx];
      if ((e1[9] & 2) !== 0) {
        return { kind: 'excavation', text: `Active HyD excavation ahead (${e1[10] || 'Footpath'})` };
      }
      if (e1[6] >= 35 && (e1[9] & 1) === 0) {
        alert = {
          kind: 'dark_gap',
          text: `Unlit stretch nearby (${Math.round(e1[6])} m dark gap · ${e1[10] || 'Castle Peak Rd'})`,
        };
      }
      checked.add(a1.to);
      for (const a2 of this.adj[a1.to]) {
        if (checked.has(a2.to)) continue;
        const e2 = this.graph.edges[a2.edgeIdx];
        if ((e2[9] & 2) !== 0) {
          return { kind: 'excavation', text: 'Active HyD excavation ~80m ahead' };
        }
        if (!alert && e2[6] >= 40 && (e2[9] & 1) === 0) {
          alert = {
            kind: 'dark_gap',
            text: `Dark stretch ahead (~${Math.round(e2[6])} m unlit) — turn on headlamp`,
          };
        }
      }
    }
    return alert;
  }
}
