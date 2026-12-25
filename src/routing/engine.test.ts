import { describe, expect, it } from 'vitest';
import { CorridorRoutingEngine } from './engine';
import type { CorridorGraphPayload } from '../types';

function createSyntheticGraph(): CorridorGraphPayload {
  // Diamond graph:
  //   Node 0 (Start) --[edge 0: 100m, DARK, gap 80m]--> Node 1 --[edge 1: 100m, DARK, exc]--> Node 3 (Goal)
  //   Node 0 (Start) --[edge 2: 140m, WELL-LIT]-------> Node 2 --[edge 3: 140m, PROMENADE]--> Node 3 (Goal)
  return {
    meta: {
      corridorId: 'test-corridor',
      corridorName: 'Synthetic Test Corridor',
      generatedAt: '2026-12-25T00:00:00Z',
      bbox: [114.1, 22.36, 114.12, 22.38],
      nodeCount: 4,
      edgeCount: 4,
      totalFootpathKm: 0.48,
      wellLitPct: 58.3,
      darkGapSegments: 2,
      activeExcavationSegments: 1,
      lcsdOverrideSegments: 1,
      lampPostCount: 12,
      expresswayLampsFiltered: 2,
      bailoutPoiCount: 3,
    },
    categories: ['footway', 'promenade', 'bridge_subway', 'crossing', 'stairs'],
    nodes: [
      [114.105, 22.368], // 0: Start
      [114.106, 22.368], // 1: Short dark mid
      [114.106, 22.369], // 2: Lit promenade mid
      [114.107, 22.368], // 3: Goal
    ],
    edges: [
      // [u, v, len, light, cont, score, gap, lamps, cat_id, flags, name, mid_pts]
      [0, 1, 100, 20, 60, 38, 80, 0, 0, 0, 'Unlit Shoulder', []],
      [1, 3, 100, 25, 55, 20, 75, 0, 4, 2, 'Dark Excavated Stairs', []], // flags=2 (excavation)
      [0, 2, 140, 92, 95, 93, 0, 6, 0, 0, 'Lit Footway', []],
      [2, 3, 140, 90, 92, 91, 0, 4, 1, 1, 'LCSD Waterfront', []], // flags=1 (LCSD override)
    ],
  };
}

describe('CorridorRoutingEngine', () => {
  it('picks shorter dark path when safetyBias = 0, and well-lit promenade when safetyBias = 0.8', () => {
    const engine = new CorridorRoutingEngine();
    engine.loadPayload(createSyntheticGraph());

    const waypoints = [
      { lon: 114.105, lat: 22.368, label: 'Start' },
      { lon: 114.107, lat: 22.368, label: 'Goal' },
    ];

    const shortest = engine.planRoute(waypoints, 0.0, 'Shortest');
    expect(shortest.totalDistanceM).toBe(200);
    expect(shortest.overallScore).toBeLessThan(40);
    expect(shortest.excavationCount).toBe(1);
    expect(shortest.stairCount).toBe(1);
    expect(shortest.hazards.some((h) => h.kind === 'dark_gap')).toBe(true);
    expect(shortest.hazards.some((h) => h.kind === 'excavation')).toBe(true);

    const safest = engine.planRoute(waypoints, 0.8, 'Well-Lit');
    expect(safest.totalDistanceM).toBe(280);
    expect(safest.overallScore).toBeGreaterThanOrEqual(90);
    expect(safest.excavationCount).toBe(0);
    expect(safest.darkGapMeters).toBe(0);
    expect(safest.promenadeMeters).toBe(140);
  });

  it('audits a GPX track faithfully along the dark path and flags dark gaps', () => {
    const engine = new CorridorRoutingEngine();
    engine.loadPayload(createSyntheticGraph());

    const gpxPoints: [number, number][] = [
      [114.105, 22.368],
      [114.106, 22.368],
      [114.107, 22.368],
    ];
    const audit = engine.auditGpx(gpxPoints, 'Test Dark GPX');
    expect(audit.mode).toBe('gpx_audit');
    expect(audit.totalDistanceM).toBe(200);
    expect(audit.darkGapMeters).toBeGreaterThanOrEqual(150);
    expect(audit.hazards.length).toBeGreaterThanOrEqual(2);
  });

  it('detects nearby excavation or dark gap via GPS hazard radar', () => {
    const engine = new CorridorRoutingEngine();
    engine.loadPayload(createSyntheticGraph());

    const alert = engine.checkNearestHazard(114.106, 22.368);
    expect(alert).not.toBeNull();
    expect(alert?.kind).toBe('excavation');
  });

  it('throws a clear error when waypoints are outside the loaded corridor', () => {
    const engine = new CorridorRoutingEngine();
    engine.loadPayload(createSyntheticGraph());

    expect(() =>
      engine.planRoute(
        [
          { lon: 113.5, lat: 22.0, label: 'Far Away' },
          { lon: 114.107, lat: 22.368, label: 'Goal' },
        ],
        0.5,
        'Out of Bounds'
      )
    ).toThrow(/outside/i);
  });
});
