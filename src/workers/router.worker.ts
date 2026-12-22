import { CorridorRoutingEngine } from '../routing/engine';
import type { CorridorGraphPayload, CorridorMeta, RouteWaypoint } from '../types';

const engine = new CorridorRoutingEngine();

type WorkerRequest =
  | { id: number; type: 'init'; graphUrl: string }
  | { id: number; type: 'route'; waypoints: RouteWaypoint[]; safetyBias: number; title: string }
  | { id: number; type: 'audit_gpx'; points: [number, number][]; title: string }
  | { id: number; type: 'nearest_hazard_check'; lon: number; lat: number };

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === 'init') {
      const res = await fetch(msg.graphUrl);
      if (!res.ok) throw new Error(`Failed to load corridor graph (${res.status})`);
      const payload = (await res.json()) as CorridorGraphPayload;
      engine.loadPayload(payload);
      self.postMessage({
        id: msg.id,
        ok: true,
        meta: payload.meta as CorridorMeta,
        darkGapsGeoJSON: engine.buildCorridorDarkGapsGeoJSON(),
      });
      return;
    }

    if (msg.type === 'route') {
      const analysis = engine.planRoute(msg.waypoints, msg.safetyBias, msg.title);
      self.postMessage({ id: msg.id, ok: true, analysis });
      return;
    }

    if (msg.type === 'audit_gpx') {
      const analysis = engine.auditGpx(msg.points, msg.title);
      self.postMessage({ id: msg.id, ok: true, analysis });
      return;
    }

    if (msg.type === 'nearest_hazard_check') {
      const alert = engine.checkNearestHazard(msg.lon, msg.lat);
      self.postMessage({ id: msg.id, ok: true, alert });
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
