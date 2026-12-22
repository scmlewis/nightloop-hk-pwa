# NightLoop HK — Lamp-Post Night Run & Safety Route Scorer (PWA)

An offline-first Progressive Web App for plotting, scoring, and auditing well-lit night running routes in Hong Kong—starting with the **Castle Peak Road corridor (Tsuen Wan West ↔ Tuen Mun)**.

## Open Data Pipeline (`etl/build_corridor.py`)

Zero-dependency Python 3.12 ETL pulling live Hong Kong government open datasets:

1. **HyD Lamp Post Location Data** (`plis.hyd.gov.hk/datagovhk/plis/lamppost_en.csv`) — snaps pedestrian-side lamp posts within 20 m and filters out elevated expressway lamps (e.g., Tuen Mun Road, Ting Kau Bridge, slip roads).
2. **LandsD CSDI 3D Pedestrian Network** (`landsd_rcd_1637222018065_52265`) — builds a connected routable footpath topology with feature types (footway, promenade, crossing, footbridge/subway, staircase), obstacles, and gradient penalties.
3. **HyD Issued Excavation Permits** (`hyd_rcd_1629267205230_65124`) — overlays active and scheduled roadworks permits to flag footpath pinch points.
4. **Curated LCSD Waterfront Overrides** (`etl/overrides.geojson`) — fills known lit LCSD promenades (Tsuen Wan Waterfront, Gold Coast, Tuen Mun Promenade) excluded from HyD's highway lighting dataset.
5. **HKO Open Data API** (`rhrread` + `warnsum`) — live regional temperature, relative humidity, calculated Dew Point comfort tier, and weather warnings with cached offline fallback.

## Commands

```bash
# Refresh live HK corridor graph & overlays (uses cached raw files; pass --force to re-download)
npm run etl
npm run etl:refresh

# Run local PWA dev server
npm run dev

# Build production offline-first PWA bundle + Workbox service worker
npm run build
npm run preview
```
