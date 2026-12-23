# NightLoop HK — Lamp-Post Night Run & Safety Route Scorer (PWA)

An offline-first Progressive Web App for plotting, scoring, and auditing well-lit night running routes across Hong Kong.

**Live App (HTTPS PWA):** https://scmlewis.github.io/nightloop-hk-pwa/

## Covered Corridors (10 Regions · 3,641 km · 58,977 HyD Lamps · 1,193 Bailout POIs)

| Corridor | Region | Footpaths | HyD Lamp Posts | Well-Lit | Bailout POIs |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **Castle Peak Road** (Tsuen Wan ↔ Tuen Mun) | NT West | 482.4 km | 9,149 | 59.8% | 161 |
| **Tolo Harbour** (Sha Tin ↔ Tai Po) | NT East | 367.5 km | 4,864 | 50.7% | 74 |
| **HK Island North Harbourfront** | HK Island | 401.0 km | 6,007 | 70.4% | 168 |
| **Tseung Kwan O Promenade & Cross Bay Link** | Kowloon East / Sai Kung | 158.7 km | 1,825 | 40.5% | 63 |
| **Kowloon Harbourfront** (West Kowloon ↔ Kai Tak ↔ Kwun Tong) | Kowloon | 479.4 km | 10,313 | 61.0% | 202 |
| **HK Island East** (Quarry Bay ↔ Shau Kei Wan ↔ Siu Sai Wan) | HK Island | 230.8 km | 2,223 | 46.3% | 59 |
| **HK Island South** (Cyberport ↔ Aberdeen ↔ Repulse Bay) | HK Island | 269.9 km | 3,256 | 50.1% | 78 |
| **Tin Shui Wai ↔ Yuen Long** | NT West | 478.9 km | 9,844 | 64.7% | 175 |
| **Fanling ↔ Sheung Shui** | NT North | 394.6 km | 5,639 | 60.6% | 106 |
| **Tsing Yi Promenade ↔ Kwai Fong ↔ Mei Foo** | Kwai Tsing / Kowloon W | 377.4 km | 5,857 | 54.0% | 107 |

## Open Data Pipeline (`etl/build_corridor.py` + `etl/corridors_config.json`)

Zero-dependency Python 3.12 ETL pulling live Hong Kong government open datasets:

1. **HyD Lamp Post Location Data** (`plis.hyd.gov.hk/datagovhk/plis/lamppost_en.csv`) — snaps pedestrian-side lamp posts within 20 m and filters out elevated expressway lamps.
2. **LandsD CSDI 3D Pedestrian Network** (`landsd_rcd_1637222018065_52265`) — connected footpath topology with feature types (footway, promenade, crossing, footbridge/subway, staircase), obstacles, and gradient penalties.
3. **HyD Issued Excavation Permits** (`hyd_rcd_1629267205230_65124`) — active and scheduled roadworks permits flagging footpath pinch points.
4. **FEHD Public Toilets** (`fehd_rcd_1629969687926_30590`) & **LCSD Water Dispensers** (`lcsd_wd_en.csv`) — plus curated MTR bailout stations.
5. **Curated LCSD Waterfront Overrides** (`etl/corridors_config.json`) — fills lit LCSD promenades excluded from HyD's highway lighting dataset.
6. **HKO Open Data API** (`rhrread` + `warnsum`) — live regional temperature, humidity, Dew Point comfort tier, and weather warnings with cached offline fallback.

## Features

- **10-Corridor Switcher** with lazy-loaded, `CacheFirst` offline corridor packs (`109 KiB` initial app shell precache).
- **Lighting-Weighted A\* Router** with `Shortest` ↔ `Max Lighting & Continuity` priority slider, **Reverse (`⇄`)**, and **Out & Back (`×2 Loop`)** builders.
- **GPX Audit & Watch Export** — drag-and-drop Strava/Garmin GPX files to pinpoint unlit gaps (>35 m), staircases, and active excavations, then export watch-ready GPX 1.1 with hazard waypoints.
- **Nearest Bailout POIs** — closest MTR station, FEHD public toilet, and LCSD water dispenser along any route with distance and 1-tap map focus.
- **Zero-WebGL 60fps Canvas Night Map** with Esri World Dark Gray basemap tiles, sodium-amber HyD lamp glow, clickable popups, Screen Wake Lock, live GPS dark-gap radar, and local field note flagging (`Export GeoJSON`).

## Commands

```bash
# Rebuild all 10 HK corridors (uses cached raw files; pass --force to re-download)
npm run etl
npm run etl:refresh

# Local dev server & production PWA build
npm run dev
npm run build
npm run preview
```
