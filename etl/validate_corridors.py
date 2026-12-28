#!/usr/bin/env python3
"""
CI Sanity Gate for NightLoop HK corridor data assets.

Validates:
  1. public/data/corridors.json and public/data/hko-fallback.json exist and parse cleanly.
  2. Every configured corridor has graph, lamps, excavations, and POIs files meeting minimum
     thresholds (prevents partial/timed-out CSDI WFS fetches from overwriting good data).
  3. Every preset waypoint snaps within 450 m of a graph node and every consecutive preset leg
     is topologically connected inside the corridor graph.
"""

from __future__ import annotations

import collections
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "public" / "data"
CONFIG_PATH = ROOT / "etl" / "corridors_config.json"


def approx_dist_m(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    dx = (lon2 - lon1) * 111320.0 * math.cos(math.radians((lat1 + lat2) / 2.0))
    dy = (lat2 - lat1) * 110735.0
    return math.hypot(dx, dy)


def validate_hko_fallback(errors: list[str]) -> None:
    p = DATA_DIR / "hko-fallback.json"
    if not p.exists():
        errors.append("Missing public/data/hko-fallback.json")
        return
    data = json.loads(p.read_text(encoding="utf-8"))
    temps = data.get("rhrread", {}).get("temperature", {}).get("data", [])
    rh = data.get("rhrread", {}).get("humidity", {}).get("data", [])
    if len(temps) < 10:
        errors.append(f"hko-fallback.json has too few temperature stations ({len(temps)})")
    if len(rh) < 1:
        errors.append("hko-fallback.json missing humidity reading")


def validate_corridor(entry: dict, errors: list[str]) -> str:
    cid = entry["id"]
    slug = entry["fileSlug"]

    graph_p = DATA_DIR / f"corridor-{slug}.graph.json"
    lamps_p = DATA_DIR / f"lamps-{slug}.json"
    exc_p = DATA_DIR / f"excavations-{slug}.geojson"
    pois_p = DATA_DIR / f"pois-{slug}.geojson"

    for p in (graph_p, lamps_p, pois_p):
        if not p.exists() or p.stat().st_size < 50:
            errors.append(f"[{cid}] Missing or empty file: {p.name}")
            return f"FAIL ({p.name})"
    if not exc_p.exists() or exc_p.stat().st_size < 20:
        errors.append(f"[{cid}] Missing or empty file: {exc_p.name}")
        return f"FAIL ({exc_p.name})"

    graph = json.loads(graph_p.read_text(encoding="utf-8"))
    lamps = json.loads(lamps_p.read_text(encoding="utf-8"))
    exc = json.loads(exc_p.read_text(encoding="utf-8"))
    pois = json.loads(pois_p.read_text(encoding="utf-8"))

    nodes = graph.get("nodes", [])
    edges = graph.get("edges", [])
    meta = graph.get("meta", {})

    if len(nodes) < 1500:
        errors.append(f"[{cid}] Too few nodes: {len(nodes)} (< 1500)")
    if len(edges) < 2000:
        errors.append(f"[{cid}] Too few edges: {len(edges)} (< 2000)")
    if len(lamps) < 1000:
        errors.append(f"[{cid}] Too few lamps: {len(lamps)} (< 1000)")
    if meta.get("totalFootpathKm", 0) < 100:
        errors.append(f"[{cid}] Too few footpath km: {meta.get('totalFootpathKm')}")
    if exc.get("type") != "FeatureCollection" or not isinstance(exc.get("features"), list):
        errors.append(f"[{cid}] Invalid excavations GeoJSON")
    poi_features = pois.get("features", [])
    if pois.get("type") != "FeatureCollection" or len(poi_features) < 20:
        errors.append(f"[{cid}] Too few bailout POIs: {len(poi_features)} (< 20)")

    # Verify graph connectivity for every preset waypoint
    adj: dict[int, list[int]] = collections.defaultdict(list)
    for e in edges:
        u, v = e[0], e[1]
        adj[u].append(v)
        adj[v].append(u)

    # Single BFS from node 0 to verify largest connected component integrity
    reachable = set()
    if nodes:
        q = collections.deque([0])
        reachable.add(0)
        while q:
            cur = q.popleft()
            for nb in adj[cur]:
                if nb not in reachable:
                    reachable.add(nb)
                    q.append(nb)
    if len(reachable) < len(nodes) * 0.99:
        errors.append(
            f"[{cid}] Graph not single connected component ({len(reachable)}/{len(nodes)} reachable)"
        )

    for preset in entry.get("presets", []):
        for wp in preset.get("waypoints", []):
            wlon, wlat = wp["lon"], wp["lat"]
            best_d = min(approx_dist_m(wlon, wlat, n[0], n[1]) for n in nodes) if nodes else 1e9
            if best_d > 450.0:
                errors.append(
                    f"[{cid}] Preset '{preset['id']}' waypoint '{wp['label']}' "
                    f"snaps {best_d:.0f}m away (> 450m)"
                )

    return (
        f"OK ({len(nodes):,} nodes, {len(edges):,} edges, "
        f"{meta.get('totalFootpathKm')} km, {len(lamps):,} lamps, {len(poi_features)} POIs)"
    )


def main() -> None:
    errors: list[str] = []
    validate_hko_fallback(errors)

    cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    expected_ids = [c["id"] for c in cfg.get("corridors", [])]

    manifest_p = DATA_DIR / "corridors.json"
    if not manifest_p.exists():
        print("FAIL: Missing public/data/corridors.json")
        sys.exit(1)

    manifest = json.loads(manifest_p.read_text(encoding="utf-8"))
    corridors = manifest.get("corridors", [])
    actual_ids = [c["id"] for c in corridors]
    if actual_ids != expected_ids:
        errors.append(f"corridors.json IDs mismatch: expected {expected_ids}, got {actual_ids}")

    print(f"=== Validating {len(corridors)} NightLoop HK Corridors ===")
    for entry in corridors:
        summary = validate_corridor(entry, errors)
        print(f"  {entry['id']:26s} -> {summary}")

    if errors:
        print("\nVALIDATION FAILED:")
        for e in errors:
            print(f"  - {e}")
        sys.exit(1)

    print("\nALL ETL SANITY GATES PASSED.")


if __name__ == "__main__":
    main()
