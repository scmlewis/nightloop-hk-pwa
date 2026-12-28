#!/usr/bin/env python3
"""
Multi-Corridor ETL Pipeline: NightLoop HK (Hong Kong Night Run & Safety Route Scorer)

Fetches live open data from:
  1. HyD Lamp Post Location Data (plis.hyd.gov.hk CSV)
  2. CSDI 3D Pedestrian Network (landsd_rcd_1637222018065_52265 WFS)
  3. HyD Issued Excavation Permits (hyd_rcd_1629267205230_65124 WFS)
  4. FEHD Public Toilets (fehd_rcd_1629969687926_30590 WFS)
  5. LCSD Water Dispensers (lcsd_wd_en.csv — UTF-16LE)
  6. HKO Current Weather Report & Warnings (data.weather.gov.hk)
  7. Curated LCSD Promenade lighting overrides & MTR bailout stations (etl/corridors_config.json)

Usage:
  python3 etl/build_corridor.py                  # builds all corridors (uses cache)
  python3 etl/build_corridor.py --force          # re-downloads all raw feeds
  python3 etl/build_corridor.py --corridor tolo-harbour
"""

from __future__ import annotations

import collections
import csv
import datetime
import io
import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "data" / "raw"
OUT_DIR = ROOT / "public" / "data"
CONFIG_PATH = ROOT / "etl" / "corridors_config.json"

LAMP_RADIUS_M = 20.0
SAMPLE_STEP_M = 5.0
OVERRIDE_BUFFER_M = 45.0
EXCAVATION_BUFFER_M = 28.0
NODE_SNAP_M = 2.0


def make_projector(lat0: float, lon0: float):
    m_per_deg_lat = 110735.0
    m_per_deg_lon = 111320.0 * math.cos(math.radians(lat0))

    def to_xy(lon: float, lat: float) -> tuple[float, float]:
        return ((lon - lon0) * m_per_deg_lon, (lat - lat0) * m_per_deg_lat)

    return to_xy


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


def fetch_url(url: str, timeout: int = 45, max_attempts: int = 4) -> bytes:
    last_exc: Exception | None = None
    for attempt in range(1, max_attempts + 1):
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "NightLoopHK-ETL/2.0 (+https://data.gov.hk)"},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            last_exc = exc
            # Retry only on rate-limit or transient server errors
            if exc.code not in (429, 500, 502, 503, 504) or attempt == max_attempts:
                raise
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_exc = exc
            if attempt == max_attempts:
                raise
        delay = 3 * (2 ** (attempt - 1))
        print(
            f"  [retry {attempt}/{max_attempts - 1}] {url[:80]}... ({last_exc}); "
            f"waiting {delay}s",
            flush=True,
        )
        time.sleep(delay)
    assert last_exc is not None
    raise last_exc


def fetch_cached(name: str, url: str, force: bool = False) -> bytes:
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    path = RAW_DIR / name
    if path.exists() and not force and path.stat().st_size > 100:
        return path.read_bytes()
    print(f"  [fetch] {name} <- {url[:90]}...")
    data = fetch_url(url)
    path.write_bytes(data)
    return data


def load_all_lamp_rows(force: bool = False) -> list[dict]:
    raw = fetch_cached(
        "lamppost_en.csv",
        "https://plis.hyd.gov.hk/datagovhk/plis/lamppost_en.csv",
        force=force,
    )
    text = raw.decode("utf-8-sig", errors="replace")
    reader = csv.DictReader(io.StringIO(text))
    rows = []
    for row in reader:
        try:
            lat = float(row["Latitude"])
            lon = float(row["Longitude"])
        except (KeyError, ValueError, TypeError):
            continue
        rows.append(
            {
                "id": (row.get("Lamp Post Number") or "").strip(),
                "district": (row.get("District") or "").strip(),
                "location": (row.get("Location") or "").strip(),
                "loc_upper": (row.get("Location") or "").strip().upper(),
                "lon": round(lon, 6),
                "lat": round(lat, 6),
            }
        )
    print(f"Loaded {len(rows)} territory-wide HyD lamp posts.")
    return rows


def load_all_water_dispensers(force: bool = False) -> list[dict]:
    """Load LCSD Water Dispensers CSV (UTF-16LE encoded)."""
    try:
        raw = fetch_cached(
            "lcsd_wd_en.csv",
            "https://www.lcsd.gov.hk/datagovhk/fac-wd/lcsd_wd_en.csv",
            force=force,
        )
        # Detect UTF-16 BOM
        if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
            text = raw.decode("utf-16", errors="replace")
        else:
            text = raw.decode("utf-8-sig", errors="replace")
        # LCSD wraps each entire CSV row in outer quotes with doubled inner quotes
        cleaned_lines = []
        for raw_line in text.lstrip("\ufeff").splitlines():
            s = raw_line.strip()
            if not s:
                continue
            if s.startswith('"') and s.endswith('"') and s.count('","') == 0 and "," in s:
                s = s[1:-1].replace('""', '"')
            cleaned_lines.append(s)
        reader = csv.DictReader(io.StringIO("\n".join(cleaned_lines)))
        items = []
        for row in reader:
            try:
                lat = float((row.get("Latitude") or "").strip())
                lon = float((row.get("Longitude") or "").strip())
            except ValueError:
                continue
            name = (row.get("Name of Building/Facility") or "LCSD Water Dispenser").strip()
            loc = (row.get("Location of Water Dispenser") or "").strip()
            from_hr = (row.get("Service Hours (From)") or "").strip()
            to_hr = (row.get("Service Hours (To)") or "").strip()
            io_type = (row.get("Indoor/Outdoor") or "").strip()
            hours = f"{from_hr}–{to_hr}" if from_hr and to_hr else "Check venue hours"
            is_24h = ("00:00" in from_hr) and ("24:00" in to_hr or "23:59" in to_hr)
            items.append(
                {
                    "kind": "water",
                    "name": name,
                    "detail": f"{loc} · {io_type or 'Dispenser'} · {hours}".strip(" ·"),
                    "is24h": is_24h,
                    "lon": round(lon, 6),
                    "lat": round(lat, 6),
                }
            )
        print(f"Loaded {len(items)} LCSD water dispensers.")
        return items
    except Exception as exc:
        print(f"  [warn] Could not load LCSD water dispensers: {exc}")
        return []


def load_fehd_toilets_for_bbox(slug: str, bbox: list[float], force: bool = False) -> list[dict]:
    min_lat, min_lon, max_lat, max_lon = bbox
    base = (
        "https://portal.csdi.gov.hk/server/services/common/"
        "fehd_rcd_1629969687926_30590/MapServer/WFSServer"
    )
    params = urllib.parse.urlencode(
        {
            "service": "wfs",
            "version": "2.0.0",
            "request": "GetFeature",
            "typeNames": "csdi:FEHD_FACI",
            "outputFormat": "geojson",
            "bbox": f"{min_lat},{min_lon},{max_lat},{max_lon}",
            "count": "1000",
        }
    )
    try:
        raw = fetch_cached(f"fehd_{slug}.geojson", f"{base}?{params}", force=force)
        fc = json.loads(raw.decode("utf-8"))
        out = []
        for f in fc.get("features", []):
            p = f.get("properties") or {}
            stype = (p.get("SEARCH02_EN") or "").upper()
            if "TOILET" not in stype:
                continue
            geom = f.get("geometry") or {}
            if geom.get("type") != "Point":
                continue
            lon, lat = geom["coordinates"][:2]
            hours = (p.get("NSEARCH04_EN") or "").strip() or "24 hours"
            out.append(
                {
                    "kind": "toilet",
                    "name": (p.get("NAME_EN") or "Public Toilet").strip(),
                    "detail": f"FEHD Public Toilet · {hours}",
                    "is24h": "24" in hours.lower(),
                    "lon": round(float(lon), 6),
                    "lat": round(float(lat), 6),
                }
            )
        return out
    except Exception as exc:
        print(f"  [warn] Could not load FEHD toilets for {slug}: {exc}")
        return []


def load_pedestrian_routes(fetch_boxes: list, force: bool = False) -> list[dict]:
    base = (
        "https://portal.csdi.gov.hk/server/services/common/"
        "landsd_rcd_1637222018065_52265/MapServer/WFSServer"
    )
    seen: dict[int, dict] = {}
    for box_name, min_lat, min_lon, max_lat, max_lon in fetch_boxes:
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
            print(f"    box={box_name} page={page}: +{len(feats)} (unique: {len(seen)})")
            if len(feats) < page_size:
                break
            start_index += page_size
            page += 1
    return list(seen.values())


def load_excavations(slug: str, bbox: list[float], to_xy, force: bool = False) -> list[dict]:
    min_lat, min_lon, max_lat, max_lon = bbox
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
    raw = fetch_cached(f"excavations_{slug}.geojson", f"{base}?{params}", force=force)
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
                continue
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
    return permits


def fetch_hko_snapshot(force: bool = False) -> dict:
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
    if len(xy_pts) < 2:
        return 50, 0.0, 0, False

    samples: list[tuple[float, float, float]] = [(0.0, xy_pts[0][0], xy_pts[0][1])]
    total_len = 0.0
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
    gap_penalty = min(40.0, (max_dark_gap / 55.0) * 40.0) if max_dark_gap > 12.0 else 0.0
    raw_score = int(round(max(10.0, min(100.0, 15.0 + lit_ratio * 85.0 - gap_penalty))))

    is_override = False
    if override_floor > raw_score:
        raw_score = override_floor
        max_dark_gap = 0.0
        is_override = True

    return raw_score, round(max_dark_gap, 1), len(seen_lamp_ids), is_override


def build_single_corridor(
    cfg: dict,
    all_lamps: list[dict],
    all_water: list[dict],
    force: bool = False,
) -> dict:
    cid = cfg["id"]
    slug = cfg["fileSlug"]
    bbox = cfg["globalBbox"]
    min_lat, min_lon, max_lat, max_lon = bbox
    lat0 = (min_lat + max_lat) / 2.0
    lon0 = (min_lon + max_lon) / 2.0
    to_xy = make_projector(lat0, lon0)

    print(f"\n=== Building Corridor: {cfg['name']} ({cid}) ===")

    # Filter lamp posts for this corridor
    exp_kws = tuple(k.upper() for k in cfg.get("expresswayKeywords", []))
    lamps = []
    for row in all_lamps:
        if min_lat <= row["lat"] <= max_lat and min_lon <= row["lon"] <= max_lon:
            x, y = to_xy(row["lon"], row["lat"])
            lamps.append(
                {
                    "id": row["id"],
                    "lon": row["lon"],
                    "lat": row["lat"],
                    "x": x,
                    "y": y,
                    "expressway": any(kw in row["loc_upper"] for kw in exp_kws),
                }
            )
    print(f"  lamps: {len(lamps)} ({sum(1 for l in lamps if l['expressway'])} expressway filtered)")

    ped_features = load_pedestrian_routes(cfg["fetchBoxes"], force=force)
    excavations = load_excavations(slug, bbox, to_xy, force=force)
    toilets = load_fehd_toilets_for_bbox(slug, bbox, force=force)

    # Filter water dispensers inside bbox (prefer outdoor/24h plus park dispensers)
    water = [
        w
        for w in all_water
        if min_lat <= w["lat"] <= max_lat and min_lon <= w["lon"] <= max_lon
    ]
    mtr_pois = [
        {
            "kind": "mtr",
            "name": m["name"],
            "detail": f"MTR / Rail Bailout · {m['line']}",
            "is24h": False,
            "lon": m["lon"],
            "lat": m["lat"],
        }
        for m in cfg.get("mtrStations", [])
    ]
    pois = mtr_pois + toilets + water
    print(f"  POIs: {len(mtr_pois)} MTR, {len(toilets)} FEHD toilets, {len(water)} LCSD water")

    overrides = [
        {
            "name": ov["name"],
            "min_light_score": ov.get("min_light_score", 88),
            "xy": [to_xy(c[0], c[1]) for c in ov["coords"]],
        }
        for ov in cfg.get("lcsdOverrides", [])
    ]

    ped_lamp_grid = SpatialGrid(cell_size=25.0)
    for l in lamps:
        if not l["expressway"]:
            ped_lamp_grid.insert(l)

    exc_grid = SpatialGrid(cell_size=30.0)
    for e in excavations:
        if e["status"] == "active":
            exc_grid.insert(e)

    node_map: dict[tuple[int, int], int] = {}
    node_coords: list[list[float]] = []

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
        lines = (
            [geom["coordinates"]]
            if gtype == "LineString"
            else geom["coordinates"]
            if gtype == "MultiLineString"
            else []
        )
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

            has_exc = any(
                exc_grid.query_radius(cx, cy, EXCAVATION_BUFFER_M)
                for cx, cy in (pts_xy[0], pts_xy[len(pts_xy) // 2], pts_xy[-1])
            )

            safety_score = int(round(0.55 * light_score + 0.45 * cont_score))
            if has_exc:
                safety_score = max(15, safety_score - 25)

            mid_coords: list[list[float]] = []
            if len(pts_lonlat) > 2:
                ax, ay = pts_xy[0]
                bx, by = pts_xy[-1]
                for idx_pt in range(1, len(pts_lonlat) - 1):
                    d_sq = point_to_segment_dist_sq(
                        pts_xy[idx_pt][0], pts_xy[idx_pt][1], ax, ay, bx, by
                    )
                    if d_sq > 6.25:
                        mid_coords.append(
                            [round(pts_lonlat[idx_pt][0], 5), round(pts_lonlat[idx_pt][1], 5)]
                        )

            raw_edges.append(
                (u, v, round(length_m, 1), light_score, cont_score, safety_score, max_dark_gap, lamp_count, cat, is_override, has_exc, street[:48], mid_coords)
            )

    # Largest connected component
    adj: dict[int, list[int]] = collections.defaultdict(list)
    for e in raw_edges:
        adj[e[0]].append(e[1])
        adj[e[1]].append(e[0])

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
    old_to_new: dict[int, int] = {}
    compact_nodes: list[list[float]] = []
    compact_edges = []
    cat_enum = {"footway": 0, "promenade": 1, "bridge_subway": 2, "crossing": 3, "stairs": 4}

    for u, v, length_m, light_s, cont_s, score_s, gap_m, lamp_cnt, cat, is_ov, has_exc, name, mids in raw_edges:
        if u not in largest_comp or v not in largest_comp:
            continue
        for old_n in (u, v):
            if old_n not in old_to_new:
                old_to_new[old_n] = len(compact_nodes)
                compact_nodes.append(node_coords[old_n])
        flags = (1 if is_ov else 0) | (2 if has_exc else 0)
        compact_edges.append(
            [old_to_new[u], old_to_new[v], length_m, light_s, cont_s, score_s, gap_m, lamp_cnt, cat_enum[cat], flags, name, mids]
        )

    total_km = sum(e[2] for e in compact_edges) / 1000.0
    well_lit_km = sum(e[2] for e in compact_edges if e[3] >= 75) / 1000.0
    dark_gap_edges = sum(1 for e in compact_edges if e[6] >= 35.0)
    exc_edges = sum(1 for e in compact_edges if (e[9] & 2) != 0)
    ov_edges = sum(1 for e in compact_edges if (e[9] & 1) != 0)

    stats = {
        "corridorId": cid,
        "corridorName": cfg["name"],
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "bbox": [min_lon, min_lat, max_lon, max_lat],
        "nodeCount": len(compact_nodes),
        "edgeCount": len(compact_edges),
        "totalFootpathKm": round(total_km, 1),
        "wellLitPct": round((well_lit_km / max(0.01, total_km)) * 100.0, 1),
        "darkGapSegments": dark_gap_edges,
        "activeExcavationSegments": exc_edges,
        "lcsdOverrideSegments": ov_edges,
        "lampPostCount": sum(1 for l in lamps if not l["expressway"]),
        "expresswayLampsFiltered": sum(1 for l in lamps if l["expressway"]),
        "bailoutPoiCount": len(pois),
    }

    graph_path = OUT_DIR / f"corridor-{slug}.graph.json"
    graph_path.write_text(
        json.dumps(
            {
                "meta": stats,
                "categories": ["footway", "promenade", "bridge_subway", "crossing", "stairs"],
                "nodes": compact_nodes,
                "edges": compact_edges,
            },
            separators=(",", ":"),
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    lamps_path = OUT_DIR / f"lamps-{slug}.json"
    lamps_path.write_text(
        json.dumps(
            [[round(l["lon"], 5), round(l["lat"], 5), l["id"], 1 if l["expressway"] else 0] for l in lamps],
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )

    exc_path = OUT_DIR / f"excavations-{slug}.geojson"
    exc_path.write_text(
        json.dumps(
            {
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
            },
            separators=(",", ":"),
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    pois_path = OUT_DIR / f"pois-{slug}.geojson"
    pois_path.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [p["lon"], p["lat"]]},
                        "properties": {
                            "kind": p["kind"],
                            "name": p["name"],
                            "detail": p["detail"],
                            "is24h": p["is24h"],
                        },
                    }
                    for p in pois
                ],
            },
            separators=(",", ":"),
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    print(
        f"  wrote graph ({graph_path.stat().st_size/1024:.0f} KB), "
        f"lamps ({lamps_path.stat().st_size/1024:.0f} KB), "
        f"exc ({exc_path.stat().st_size/1024:.1f} KB), "
        f"pois ({pois_path.stat().st_size/1024:.1f} KB)"
    )

    return {
        "id": cid,
        "fileSlug": slug,
        "name": cfg["name"],
        "shortName": cfg["shortName"],
        "region": cfg["region"],
        "defaultCenter": cfg["defaultCenter"],
        "defaultZoom": cfg["defaultZoom"],
        "hkoStations": cfg["hkoStations"],
        "graphUrl": f"./data/corridor-{slug}.graph.json",
        "lampsUrl": f"./data/lamps-{slug}.json",
        "excavationsUrl": f"./data/excavations-{slug}.geojson",
        "poisUrl": f"./data/pois-{slug}.geojson",
        "presets": cfg["presets"],
        "sampleGpx": cfg["sampleGpx"],
        "stats": {
            "totalFootpathKm": stats["totalFootpathKm"],
            "wellLitPct": stats["wellLitPct"],
            "lampPostCount": stats["lampPostCount"],
            "bailoutPoiCount": stats["bailoutPoiCount"],
        },
    }


def main() -> None:
    force = "--force" in sys.argv
    only_id = None
    if "--corridor" in sys.argv:
        i = sys.argv.index("--corridor")
        if i + 1 < len(sys.argv):
            only_id = sys.argv[i + 1]

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    config = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    corridors_cfg = config["corridors"]

    all_lamps = load_all_lamp_rows(force=force)
    all_water = load_all_water_dispensers(force=force)
    hko = fetch_hko_snapshot(force=force)
    (OUT_DIR / "hko-fallback.json").write_text(
        json.dumps(hko, separators=(",", ":"), ensure_ascii=False), encoding="utf-8"
    )

    manifest_entries = []
    for cfg in corridors_cfg:
        if only_id and cfg["id"] != only_id:
            continue
        entry = build_single_corridor(cfg, all_lamps, all_water, force=force)
        manifest_entries.append(entry)

    if not only_id:
        manifest_path = OUT_DIR / "corridors.json"
        manifest_path.write_text(
            json.dumps(
                {
                    "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    "corridors": manifest_entries,
                },
                separators=(",", ":"),
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        print(f"\nWrote manifest {manifest_path.relative_to(ROOT)} ({len(manifest_entries)} corridors).")


if __name__ == "__main__":
    main()
