import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * Clean server-side relay for HKO live weather (/__hko) and Esri Dark Gray tiles (/__tiles)
 * on Vite dev & preview servers. Prevents preview iframe CSP/CORS blocks on external hosts
 * and caches tiles/weather in memory for instant local responsiveness.
 */
function localRelayPlugin(): Plugin {
  const hkoCache = new Map<string, { ts: number; body: string }>();
  const tileCache = new Map<string, { contentType: string; buf: Buffer }>();

  const attach = (middlewares: {
    use: (
      path: string,
      fn: (
        req: { url?: string },
        res: {
          statusCode: number;
          setHeader: (k: string, v: string) => void;
          end: (body?: string | Buffer) => void;
        }
      ) => void
    ) => void;
  }) => {
    // 1. HKO Open Data Relay
    middlewares.use('/__hko', async (req, res) => {
      try {
        const parsed = new URL(req.url ?? '', 'http://localhost');
        const dataType = parsed.searchParams.get('dataType') || 'rhrread';
        const lang = parsed.searchParams.get('lang') || 'en';
        if (!['rhrread', 'warnsum', 'flw', 'fnd'].includes(dataType)) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Unsupported dataType' }));
          return;
        }

        const cacheKey = `${dataType}:${lang}`;
        const hit = hkoCache.get(cacheKey);
        if (hit && Date.now() - hit.ts < 60_000) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(hit.body);
          return;
        }

        const upstreamUrl = `https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=${encodeURIComponent(dataType)}&lang=${encodeURIComponent(lang)}`;
        const upstream = await fetch(upstreamUrl, {
          headers: { Accept: 'application/json', 'User-Agent': 'NightLoop-HK-PWA/1.0' },
        });
        if (!upstream.ok) {
          res.statusCode = upstream.status;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: `Upstream HKO HTTP ${upstream.status}` }));
          return;
        }

        const body = await upstream.text();
        hkoCache.set(cacheKey, { ts: Date.now(), body });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(body);
      } catch (err) {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : 'HKO upstream fetch failed',
          })
        );
      }
    });

    // 2. Esri World Dark Gray Basemap Tile Relay: /__tiles/{base|ref}/{z}/{y}/{x}
    middlewares.use('/__tiles', async (req, res) => {
      try {
        const cleanPath = (req.url ?? '').split('?')[0];
        const m = cleanPath.match(/^\/(base|ref)\/(\d+)\/(\d+)\/(\d+)$/);
        if (!m) {
          res.statusCode = 400;
          res.end('Invalid tile path');
          return;
        }
        const [, layer, z, y, x] = m;
        const key = `${layer}/${z}/${y}/${x}`;
        const cached = tileCache.get(key);
        if (cached) {
          res.statusCode = 200;
          res.setHeader('Content-Type', cached.contentType);
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.end(cached.buf);
          return;
        }

        const service =
          layer === 'base' ? 'World_Dark_Gray_Base' : 'World_Dark_Gray_Reference';
        const upstreamUrl = `https://services.arcgisonline.com/arcgis/rest/services/Canvas/${service}/MapServer/tile/${z}/${y}/${x}`;
        const upstream = await fetch(upstreamUrl, {
          headers: { 'User-Agent': 'NightLoop-HK-PWA/1.0' },
        });
        if (!upstream.ok) {
          res.statusCode = upstream.status;
          res.end();
          return;
        }

        const contentType = upstream.headers.get('content-type') || 'image/png';
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (tileCache.size > 500) {
          const oldest = tileCache.keys().next().value;
          if (oldest) tileCache.delete(oldest);
        }
        tileCache.set(key, { contentType, buf });
        res.statusCode = 200;
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.end(buf);
      } catch {
        res.statusCode = 502;
        res.end();
      }
    });
  };

  return {
    name: 'nightloop-local-relay',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        return html.replace(/ crossorigin(?=[ >])/g, '');
      },
    },
    configureServer(server) {
      attach(server.middlewares);
    },
    configurePreviewServer(server) {
      attach(server.middlewares);
    },
  };
}

export default defineConfig({
  base: './',
  server: {
    host: '0.0.0.0',
    allowedHosts: true,
  },
  preview: {
    host: '0.0.0.0',
    allowedHosts: true,
  },
  plugins: [
    localRelayPlugin(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [
        'icons/icon.svg',
        'icons/icon-maskable.svg',
        'icons/apple-touch-icon-180.png',
        'icons/icon-192.png',
        'icons/icon-512.png',
        'icons/icon-maskable-512.png',
        'data/corridors.json',
        'data/corridor-castle-peak.graph.json',
        'data/lamps-castle-peak.json',
        'data/excavations-castle-peak.geojson',
        'data/pois-castle-peak.geojson',
        'data/hko-fallback.json',
      ],
      manifest: {
        name: 'NightLoop HK — Lamp-Post Night Run & Safety Scorer',
        short_name: 'NightLoop HK',
        description:
          'Plot and audit well-lit night running routes in Hong Kong using HyD Lamp Post data, CSDI 3D Pedestrian Network, and HKO nighttime conditions.',
        theme_color: '#0B0E12',
        background_color: '#0B0E12',
        display: 'standalone',
        orientation: 'portrait-primary',
        start_url: './',
        icons: [
          {
            src: 'icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: 'icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: 'icons/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
          {
            src: 'icons/icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any',
          },
        ],
      },
      workbox: {
        maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
        globPatterns: ['**/*.{js,css,html,svg}'],
        navigateFallbackDenylist: [/^\/__hko/, /^\/__tiles/],
        runtimeCaching: [
          {
            urlPattern: /\/data\/(corridor|lamps|excavations|pois)-.*\.(json|geojson)$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'nightloop-corridors-cache',
              expiration: {
                maxEntries: 40,
                maxAgeSeconds: 60 * 60 * 24 * 14,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern:
              /(\/__tiles\/|https:\/\/services\.arcgisonline\.com\/arcgis\/rest\/services\/Canvas\/)/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'night-map-tiles-cache',
              expiration: {
                maxEntries: 500,
                maxAgeSeconds: 60 * 60 * 24 * 14,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
    }),
  ],
  worker: {
    format: 'es',
  },
});
