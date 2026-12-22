#!/usr/bin/env python3
"""
ETL Pipeline: Castle Peak Road Night Run & Safety Route Scorer (Hong Kong)

Fetches live open data from:
  1. HyD Lamp Post Location Data (plis.hyd.gov.hk CSV)
  2. CSDI 3D Pedestrian Network (landsd_rcd_1637222018065_52265 WFS)
  3. HyD Issued Excavation Permits (hyd_rcd_1629267205230_65124 WFS)
  4. HKO Current Weather Report & Warnings (data.weather.gov.hk)
  5. Curated LCSD Promenade lighting overrides (etl/overrides.geojson)

Produces compact static assets for the offline-first PWA:
  - public/data/corridor-castle-peak.graph.json
  - public/data/lamps-castle-peak.json
  - public/data/excavations-castle-peak.geojson
  - public/data/hko-fallback.json

Zero third-party Python dependencies (pure Python 3.12 standard library).
"""

from __future__ import annotations

import collections
import csv
import datetime
import io
import json
import math
import os
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "data" / "raw"
OUT_DIR = ROOT / "public" / "data"
OVERRIDES_PATH = ROOT / "etl" / "overrides.geojson"

# Four overlapping coastal corridor boxes tracing Castle Peak Road:
# Tsuen Wan West -> Ting Kau -> Sham Tseng -> Tsing Lung Tau -> Tai Lam -> Siu Lam -> Gold Coast -> Tuen Mun
# WFS 2.0 EPSG:4326 bbox order is minLat,minLon,maxLat,maxLon
CORRIDOR_BOXES = [
    ("tsuen_wan_ting_kau", 22.362, 114.072, 22.378, 114.122),
    ("ting_kau_tsing_lung_tau", 22.356, 114.035, 22.374, 114.076),
    ("tsing_lung_tau_siu_lam", 22.356, 113.998, 22.375, 114.039),
    ("gold_coast_tuen_mun", 22.368, 113.962, 22.398, 114.002),
]

GLOBAL_BBOX = (22.355, 113.960, 22.399, 114.124)

# Local tangent plane origin for meter-accurate Hong Kong geometry (< 0.03% error across 20 km)
LAT0 = 22.375
LON0 = 114.045
M_PER_DEG_LAT = 110735.0
M_PER_DEG_LON = 111320.0 * math.cos(math.radians(LAT0))

# Elevated expressways / highways whose lamp posts should NOT illuminate adjacent ground footpaths
EXPRESSWAY_KEYWORDS = (
    "TUEN MUN ROAD",
    "TSING LONG HIGHWAY",
    "TING KAU BRIDGE",
    "LANTAU LINK",
    "TSING MA",
    "EXPRESSWAY",
    "HIGHWAY",
    "SLIP ROAD",
    "FLYOVER",
    "VIADUCT",
)

# Illumination parameters (meters)
LAMP_RADIUS_M = 20.0          # Effective pedestrian illumination radius from a streetlamp
SAMPLE_STEP_M = 5.0           # Sampling step along edge for continuous dark-gap detection
OVERRIDE_BUFFER_M = 45.0      # Buffer around curated LCSD promenade centerlines
EXCAVATION_BUFFER_M = 28.0    # Buffer around active HyD excavation points/lines
NODE_SNAP_M = 2.0             # Snap endpoints within 2m into shared topological graph nodes


def to_xy(lon: float, lat: float) -> tuple[float, float]:
    return ((lon - LON0) * M_PER_DEG_LON, (lat - LAT0) * M_PER_DEG_LAT)


def dist_xy(a: tuple[float, float], b: tuple[float, float]) -> float:
    return math.hypot(a[0] - b[0], a[1] - b[1])


def point_to_segment_dist_sq(
    px: float, py: float, ax: float, ay: float, bx: float, by: float
) -> float:
    dx = bx - ax
    dy = by - ay
    len_sq = dx * dx + dy * dy
    if len_sq <= 1e-9:
        return (px - ax) ** 2 + (py - ay) ** 2
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / len_sq))
    cx = ax + t * dx
    cy = ay + t * dy
    return (px - cx) ** 2 + (py - cy) ** 2


def fetch_url(url: str, timeout: int = 45) -> bytes:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "NightRunScorer-HK-ETL/1.0 (+https://data.gov.hk)"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def fetch_cached(name: str, url: str, force: bool = False) -> bytes:
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    path = RAW_DIR / name
    if path.exists() and not force and path.stat().st_size > 100:
        return path.read_bytes()
    print(f"  [fetch] {name} <- {url[:90]}...")
    data = fetch_url(url)
    path.write_bytes(data)
    return data


def load_lamp_posts(force: bool = False) -> list[dict]:
    """Download HyD Lamp Post CSV and filter to Castle Peak Road corridor."""
    raw = fetch_cached(
        "lamppost_en.csv",
        "https://plis.hyd.gov.hk/datagovhk/plis/lamppost_en.csv",
        force=force,
    )
    text = raw.decode("utf-8-sig", errors="replace")
    reader = csv.DictReader(io.StringIO(text))
    min_lat, min_lon, max_lat, max_lon = GLOBAL_BBOX

    lamps = []
    for row in reader:
        try:
            lat = float(row["Latitude"])
            lon = float(row["Longitude"])
        except (KeyError, ValueError, TypeError):
            continue
        if not (min_lat <= lat <= max_lat and min_lon <= lon <= max_lon):
            continue
        loc = (row.get("Location") or "").strip().upper()
        is_expressway = any(kw in loc for kw in EXPRESSWAY_KEYWORDS)
        x, y = to_xy(lon, lat)
        lamps.append(
            {
                "id": (row.get("Lamp Post Number") or "").strip(),
                "district": (row.get("District") or "").strip(),
                "location": (row.get("Location") or "").strip(),
                "lon": round(lon, 6),
                "lat": round(lat, 6),
                "x": x,
                "y": y,
                "expressway": is_expressway,
            }
        )
    print(
        f"Loaded {len(lamps)} HyD lamp posts in corridor "
        f"({sum(1 for l in lamps if l['expressway'])} flagged expressway/flyover)."
    )
    return lamps


def load_pedestrian_routes(force: bool = False) -> list[dict]:
    """Fetch CSDI 3D Pedestrian Network features across the 4 coastal corridor boxes."""
    base = (
        "https://portal.csdi.gov.hk/server/services/common/"
        "landsd_rcd_1637222018065_52265/MapServer/WFSServer"
    )
    seen: dict[int, dict] = {}
    for box_name, min_lat, min_lon, max_lat, max_lon in CORRIDOR_BOXES:
        start_index = 0
        page_size = 5000
        page = 0
        while True:
            cache_name = f"ped_{box_name}_p{page}.geojson"
            params = urllib.parse.urlencode(
                {
                    "service": "wfs",
                    "version": "2.0.0",
                    "request": "GetFeature",
                    "typeNames": "csdi:PedestrianRoute",
                    "outputFormat": "geojson",
                    "bbox": f"{min_lat},{min_lon},{max_lat},{max_lon}",
                    "count": str(page_size),
                    "startIndex": str(start_index),
                }
            )
            raw = fetch_cached(cache_name, f"{base}?{params}", force=force)
            fc = json.loads(raw.decode("utf-8"))
            feats = fc.get("features", [])
            for f in feats:
                props = f.get("properties") or {}
                if props.get("Enabled") == 0:
                    continue
                rid = props.get("PedestrianRouteID") or props.get("OBJECTID")
                if rid is not None and rid not in seen:
                    seen[rid] = f
            print(f"    box={box_name} page={page}: +{len(feats)} (unique total: {len(seen)})")
            if len(feats) < page_size:
                break
            start_index += page_size
            page += 1

    print(f"Total unique CSDI PedestrianRoute features: {len(seen)}")
    return list(seen.values())


def load_excavations(force: bool = False) -> list[dict]:
    """Fetch HyD Issued Excavation Permits (points) in the corridor bbox."""
    min_lat, min_lon, max_lat, max_lon = GLOBAL_BBOX
    base = (
        "https://portal.csdi.gov.hk/server/services/common/"
        "hyd_rcd_1629267205230_65124/MapServer/WFSServer"
    )
    params = urllib.parse.urlencode(
        {
            "service": "wfs",
            "version": "2.0.0",
            "request": "GetFeature",
            "typeNames": "csdi:PLAN_PT",
            "outputFormat": "geojson",
            "bbox": f"{min_lat},{min_lon},{max_lat},{max_lon}",
            "count": "1000",
        }
    )
    raw = fetch_cached("excavations_pt.geojson", f"{base}?{params}", force=force)
    fc = json.loads(raw.decode("utf-8"))
    today = datetime.date.today()
    active_window_start = today - datetime.timedelta(days=7)
    active_window_end = today + datetime.timedelta(days=30)

    permits = []
    for f in fc.get("features", []):
        geom = f.get("geometry") or {}
        if geom.get("type") != "Point":
            continue
        lon, lat = geom["coordinates"][:2]
        p = f.get("properties") or {}
        s_str = str(p.get("Start_Date") or "")
        e_str = str(p.get("End_Date") or "")
        status = "scheduled"
        try:
            sd = datetime.datetime.strptime(s_str, "%Y%m%d").date()
            ed = datetime.datetime.strptime(e_str, "%Y%m%d").date()
            if sd <= today <= ed:
                status = "active"
            elif ed < active_window_start:
                continue  # already expired
            elif sd > active_window_end:
                status = "upcoming"
        except ValueError:
            status = "active"
        x, y = to_xy(lon, lat)
        permits.append(
            {
                "plan_id": str(p.get("PLAN_ID") or ""),
                "purpose": (p.get("XP_Purpose") or "Roadworks").strip(),
                "start_date": s_str,
                "end_date": e_str,
                "status": status,
                "lon": round(lon, 6),
                "lat": round(lat, 6),
                "x": x,
                "y": y,
            }
        )
    print(
        f"Loaded {len(permits)} HyD excavation permits "
        f"({sum(1 for e in permits if e['status'] == 'active')} active today)."
    )
    return permits


def fetch_hko_snapshot(force: bool = False) -> dict:
    """Fetch live HKO Current Weather Report + Weather Warning Summary for offline fallback."""
    rhr_raw = fetch_cached(
        "hko_rhrread.json",
        "https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=en",
        force=force,
    )
    warn_raw = fetch_cached(
        "hko_warnsum.json",
        "https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=warnsum&lang=en",
        force=force,
    )
    return {
        "fetchedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "rhrread": json.loads(rhr_raw.decode("utf-8")),
        "warnsum": json.loads(warn_raw.decode("utf-8")),
    }


def load_overrides() -> list[dict]:
    if not OVERRIDES_PATH.exists():
        return []
    fc = json.loads(OVERRIDES_PATH.read_text(encoding="utf-8"))
    out = []
    for f in fc.get("features", []):
        coords = f["geometry"]["coordinates"]
        xy = [to_xy(c[0], c[1]) for c in coords]
        out.append(
            {
                "name": f["properties"]["name"],
                "min_light_score": f["properties"].get("min_light_score", 88),
                "xy": xy,
            }
        )
    return out


class SpatialGrid:
    def __init__(self, cell_size: float = 25.0):
        self.cell_size = cell_size
        self.cells: dict[tuple[int, int], list[dict]] = collections.defaultdict(list)

    def _cell(self, x: float, y: float) -> tuple[int, int]:
        return (int(math.floor(x / self.cell_size)), int(math.floor(y / self.cell_size)))

    def insert(self, item: dict) -> None:
        self.cells[self._cell(item["x"], item["y"])].append(item)

    def query_radius(self, x: float, y: float, r: float) -> list[dict]:
        c_min_x = int(math.floor((x - r) / self.cell_size))
        c_max_x = int(math.floor((x + r) / self.cell_size))
        c_min_y = int(math.floor((y - r) / self.cell_size))
        c_max_y = int(math.floor((y + r) / self.cell_size))
        r_sq = r * r
        hits = []
        for cx in range(c_min_x, c_max_x + 1):
            for cy in range(c_min_y, c_max_y + 1):
                for item in self.cells.get((cx, cy), ()):
                    dx = item["x"] - x
                    dy = item["y"] - y
                    if dx * dx + dy * dy <= r_sq:
                        hits.append(item)
        return hits


def classify_edge(props: dict) -> tuple[str, int]:
    """
    Return (category_code, continuity_score 0-100) from CSDI PedestrianRoute attributes.
    category_code: 'footway' | 'crossing' | 'stairs' | 'bridge_subway' | 'promenade'
    """
    ft = props.get("FeatureType")
    alias = (props.get("AliasNameEN") or "").strip().lower()
    crossing = props.get("CrossingFeature")
    obstacle = props.get("ObstaclesType")
    grad = abs(float(props.get("Gradient") or 0.0))

    if ft == 12 or "stair" in alias or "step" in alias:
        cat, base = "stairs", 46
    elif crossing is not None or ft in (31, 32, 33, 34) or "crossing" in alias:
        cat, base = "crossing", 70
    elif ft in (2, 3, 4, 5, 13, 14) or "bridge" in alias or "subway" in alias or "underpass" in alias:
        cat, base = "bridge_subway", 76
    elif ft == 23 or "beach" in alias or "promenade" in alias or "park" in alias:
        cat, base = "promenade", 90
    else:
        cat, base = "footway", 95

    if obstacle is not None:
        base -= 18
    if grad > 0.10:
        base -= 12
    elif grad > 0.07:
        base -= 6

    return cat, max(20, min(100, base))


def score_polyline_lighting(
    xy_pts: list[tuple[float, float]],
    lamp_grid: SpatialGrid,
    overrides: list[dict],
) -> tuple[int, float, int, bool]:
    """
    Sample the polyline every SAMPLE_STEP_M meters and check proximity to HyD lamp posts
    and curated LCSD lit promenades.

    Returns: (lighting_score 0-100, max_dark_gap_m, nearby_lamp_count, is_override_lit)
    """
    if len(xy_pts) < 2:
        return 50, 0.0, 0, False

    # Build cumulative distances
    samples: list[tuple[float, float, float]] = []  # (s_meters, x, y)
    total_len = 0.0
    samples.append((0.0, xy_pts[0][0], xy_pts[0][1]))
    for i in range(1, len(xy_pts)):
        ax, ay = xy_pts[i - 1]
        bx, by = xy_pts[i]
        seg_len = math.hypot(bx - ax, by - ay)
        if seg_len < 0.01:
            continue
        steps = max(1, int(math.ceil(seg_len / SAMPLE_STEP_M)))
        for k in range(1, steps + 1):
            frac = k / steps
            samples.append((total_len + frac * seg_len, ax + frac * (bx - ax), ay + frac * (by - ay)))
        total_len += seg_len

    if total_len < 0.1:
        return 80, 0.0, 0, False

    # Check curated LCSD promenade override against midpoint
    mid = samples[len(samples) // 2]
    override_floor = 0
    for ov in overrides:
        pts = ov["xy"]
        for j in range(1, len(pts)):
            d_sq = point_to_segment_dist_sq(
                mid[1], mid[2], pts[j - 1][0], pts[j - 1][1], pts[j][0], pts[j][1]
            )
            if d_sq <= OVERRIDE_BUFFER_M * OVERRIDE_BUFFER_M:
                override_floor = max(override_floor, int(ov["min_light_score"]))
                break

    # Evaluate illumination along samples
    seen_lamp_ids: set[str] = set()
    lit_flags: list[bool] = []
    for _, sx, sy in samples:
        hits = lamp_grid.query_radius(sx, sy, LAMP_RADIUS_M)
        if hits:
            for h in hits:
                seen_lamp_ids.add(h["id"])
            lit_flags.append(True)
        else:
            lit_flags.append(False)

    # Calculate lit ratio and max consecutive unlit gap
    lit_len = 0.0
    max_dark_gap = 0.0
    cur_dark_gap = 0.0
    for i in range(1, len(samples)):
        ds = samples[i][0] - samples[i - 1][0]
        if lit_flags[i - 1] or lit_flags[i]:
            lit_len += ds
            cur_dark_gap = 0.0
        else:
            cur_dark_gap += ds
            if cur_dark_gap > max_dark_gap:
                max_dark_gap = cur_dark_gap

    lit_ratio = lit_len / total_len
    # Score combines coverage (70%) and dark-gap penalty (30%)
    # A 50m+ dark stretch heavily penalizes the segment
    gap_penalty = min(40.0, (max_dark_gap / 55.0) * 40.0) if max_dark_gap > 12.0 else 0.0
    raw_score = int(round(max(10.0, min(100.0, 15.0 + lit_ratio * 85.0 - gap_penalty))))

    is_override = False
    if override_floor > raw_score:
        raw_score = override_floor
        max_dark_gap = 0.0
        is_override = True

    return raw_score, round(max_dark_gap, 1), len(seen_lamp_ids), is_override


def build_graph(
    ped_features: list[dict],
    lamps: list[dict],
    excavations: list[dict],
    overrides: list[dict],
) -> tuple[dict, dict]:
    """Assemble connected routable graph JSON and summary statistics."""
    # Insert ONLY non-expressway lamp posts into the pedestrian illumination grid
    ped_lamp_grid = SpatialGrid(cell_size=25.0)
    for l in lamps:
        if not l["expressway"]:
            ped_lamp_grid.insert(l)

    exc_grid = SpatialGrid(cell_size=30.0)
    for e in excavations:
        if e["status"] == "active":
            exc_grid.insert(e)

    # Snap nodes onto 2m grid
    node_map: dict[tuple[int, int], int] = {}
    node_coords: list[list[float]] = []  # [lon, lat]

    def get_node(lon: float, lat: float) -> int:
        x, y = to_xy(lon, lat)
        key = (int(round(x / NODE_SNAP_M)), int(round(y / NODE_SNAP_M)))
        idx = node_map.get(key)
        if idx is None:
            idx = len(node_coords)
            node_map[key] = idx
            node_coords.append([round(lon, 5), round(lat, 5)])
        return idx

    raw_edges = []
    for feat in ped_features:
        geom = feat.get("geometry") or {}
        gtype = geom.get("type")
        props = feat.get("properties") or {}

        lines = []
        if gtype == "LineString":
            lines = [geom["coordinates"]]
        elif gtype == "MultiLineString":
            lines = geom["coordinates"]
        else:
            continue

        cat, cont_score = classify_edge(props)
        street = (props.get("StreetNameEN") or props.get("AliasNameEN") or "").strip()

        for line in lines:
            if len(line) < 2:
                continue
            pts_lonlat = [(float(c[0]), float(c[1])) for c in line]
            pts_xy = [to_xy(lon, lat) for lon, lat in pts_lonlat]
            length_m = sum(dist_xy(pts_xy[i - 1], pts_xy[i]) for i in range(1, len(pts_xy)))
            if length_m < 0.8:
                continue

            u = get_node(pts_lonlat[0][0], pts_lonlat[0][1])
            v = get_node(pts_lonlat[-1][0], pts_lonlat[-1][1])
            if u == v:
                continue

            light_score, max_dark_gap, lamp_count, is_override = score_polyline_lighting(
                pts_xy, ped_lamp_grid, overrides
            )

            # Check active excavation proximity against midpoint & endpoints
            has_exc = False
            check_pts = [pts_xy[0], pts_xy[len(pts_xy) // 2], pts_xy[-1]]
            for cx, cy in check_pts:
                if exc_grid.query_radius(cx, cy, EXCAVATION_BUFFER_M):
                    has_exc = True
                    break

            safety_score = int(round(0.55 * light_score + 0.45 * cont_score))
            if has_exc:
                safety_score = max(15, safety_score - 25)

            # Simplify intermediate shape points (only keep intermediates if deviation > 3m)
            mid_coords: list[list[float]] = []
            if len(pts_lonlat) > 2:
                # Keep every vertex that deviates > 2.5m from straight line, capped cleanly
                ax, ay = pts_xy[0]
                bx, by = pts_xy[-1]
                for idx_pt in range(1, len(pts_lonlat) - 1):
                    d_sq = point_to_segment_dist_sq(
                        pts_xy[idx_pt][0], pts_xy[idx_pt][1], ax, ay, bx, by
                    )
                    if d_sq > 6.25:  # > 2.5m
                        mid_coords.append(
                            [round(pts_lonlat[idx_pt][0], 5), round(pts_lonlat[idx_pt][1], 5)]
                        )

            raw_edges.append(
                {
                    "u": u,
                    "v": v,
                    "len": round(length_m, 1),
                    "light": light_score,
                    "cont": cont_score,
                    "score": safety_score,
                    "gap": max_dark_gap,
                    "lamps": lamp_count,
                    "cat": cat,
                    "ov": 1 if is_override else 0,
                    "exc": 1 if has_exc else 0,
                    "name": street[:48],
                    "pts": mid_coords,
                }
            )

    # Keep only the largest connected component (plus sizable components >= 80 nodes)
    # so client-side routing doesn't snap to isolated micro-islands
    adj: dict[int, list[int]] = collections.defaultdict(list)
    for e in raw_edges:
        adj[e["u"]].append(e["v"])
        adj[e["v"]].append(e["u"])

    visited = set()
    components: list[set[int]] = []
    for n in range(len(node_coords)):
        if n in visited or n not in adj:
            continue
        comp = set()
        q = collections.deque([n])
        visited.add(n)
        while q:
            curr = q.popleft()
            comp.add(curr)
            for nb in adj[curr]:
                if nb not in visited:
                    visited.add(nb)
                    q.append(nb)
        components.append(comp)

    components.sort(key=len, reverse=True)
    largest_comp = components[0] if components else set()
    print(
        f"Graph components: {len(components)} total; "
        f"largest connected component has {len(largest_comp)} nodes "
        f"(2nd largest: {len(components[1]) if len(components) > 1 else 0})."
    )

    # Keep largest component + re-index nodes densely
    keep_nodes = largest_comp
    old_to_new: dict[int, int] = {}
    compact_nodes: list[list[float]] = []
    compact_edges: list[dict] = []

    cat_enum = {"footway": 0, "promenade": 1, "bridge_subway": 2, "crossing": 3, "stairs": 4}

    for e in raw_edges:
        if e["u"] not in keep_nodes or e["v"] not in keep_nodes:
            continue
        for old_n in (e["u"], e["v"]):
            if old_n not in old_to_new:
                old_to_new[old_n] = len(compact_nodes)
                compact_nodes.append(node_coords[old_n])
        u2 = old_to_new[e["u"]]
        v2 = old_to_new[e["v"]]
        # Compact tuple-like array for ultra-fast JSON load on mobile PWA:
        # [u, v, len_m, light, cont, score, max_dark_gap_m, lamp_cnt, cat_id, flags_bitmask, name, mid_pts]
        # flags: bit0=lcsd_override, bit1=active_excavation
        flags = (1 if e["ov"] else 0) | (2 if e["exc"] else 0)
        compact_edges.append(
            [
                u2,
                v2,
                e["len"],
                e["light"],
                e["cont"],
                e["score"],
                e["gap"],
                e["lamps"],
                cat_enum[e["cat"]],
                flags,
                e["name"],
                e["pts"],
            ]
        )

    total_km = sum(e[2] for e in compact_edges) / 1000.0
    well_lit_km = sum(e[2] for e in compact_edges if e[3] >= 75) / 1000.0
    dark_gap_edges = sum(1 for e in compact_edges if e[6] >= 35.0)
    exc_edges = sum(1 for e in compact_edges if (e[9] & 2) != 0)
    ov_edges = sum(1 for e in compact_edges if (e[9] & 1) != 0)

    stats = {
        "corridorId": "castle-peak-rd",
        "corridorName": "Castle Peak Road (Tsuen Wan ↔ Tuen Mun)",
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "bbox": [GLOBAL_BBOX[1], GLOBAL_BBOX[0], GLOBAL_BBOX[3], GLOBAL_BBOX[2]],
        "nodeCount": len(compact_nodes),
        "edgeCount": len(compact_edges),
        "totalFootpathKm": round(total_km, 1),
        "wellLitPct": round((well_lit_km / max(0.01, total_km)) * 100.0, 1),
        "darkGapSegments": dark_gap_edges,
        "activeExcavationSegments": exc_edges,
        "lcsdOverrideSegments": ov_edges,
        "lampPostCount": sum(1 for l in lamps if not l["expressway"]),
        "expresswayLampsFiltered": sum(1 for l in lamps if l["expressway"]),
    }

    graph_payload = {
        "meta": stats,
        "categories": ["footway", "promenade", "bridge_subway", "crossing", "stairs"],
        "nodes": compact_nodes,
        "edges": compact_edges,
    }
    return graph_payload, stats


def main() -> None:
    force = "--force" in sys.argv
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    print("=== Phase 1: Castle Peak Road Night Run ETL ===")
    lamps = load_lamp_posts(force=force)
    ped_features = load_pedestrian_routes(force=force)
    excavations = load_excavations(force=force)
    overrides = load_overrides()
    hko = fetch_hko_snapshot(force=force)

    graph_payload, stats = build_graph(ped_features, lamps, excavations, overrides)

    # Write graph JSON
    graph_path = OUT_DIR / "corridor-castle-peak.graph.json"
    graph_path.write_text(
        json.dumps(graph_payload, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )

    # Write compact lamp posts array: [lon, lat, id, expressway_0_or_1]
    lamps_compact = [
        [round(l["lon"], 5), round(l["lat"], 5), l["id"], 1 if l["expressway"] else 0]
        for l in lamps
    ]
    lamps_path = OUT_DIR / "lamps-castle-peak.json"
    lamps_path.write_text(
        json.dumps(lamps_compact, separators=(",", ":")),
        encoding="utf-8",
    )

    # Write active/upcoming excavations GeoJSON
    exc_fc = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [e["lon"], e["lat"]]},
                "properties": {
                    "plan_id": e["plan_id"],
                    "purpose": e["purpose"],
                    "start_date": e["start_date"],
                    "end_date": e["end_date"],
                    "status": e["status"],
                },
            }
            for e in excavations
        ],
    }
    exc_path = OUT_DIR / "excavations-castle-peak.geojson"
    exc_path.write_text(
        json.dumps(exc_fc, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )

    # Write HKO offline fallback snapshot
    hko_path = OUT_DIR / "hko-fallback.json"
    hko_path.write_text(
        json.dumps(hko, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )

    print("\n=== ETL Summary ===")
    print(json.dumps(stats, indent=2))
    for p in (graph_path, lamps_path, exc_path, hko_path):
        size_kb = p.stat().st_size / 1024.0
        print(f"  wrote {p.relative_to(ROOT)} ({size_kb:.1f} KB)")


if __name__ == "__main__":
    main()
