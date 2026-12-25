import type { HkoNightConditions } from '../types';
import bundledSnapshot from '../../public/data/hko-fallback.json';

const CORRIDOR_STATIONS = [
  'Tsuen Wan Shing Mun Valley',
  'Tsuen Wan Ho Koon',
  'Tuen Mun',
  'Tsing Yi',
  'Hong Kong Observatory',
];

const HKO_CACHE_KEY = 'nightloop_hk_hko_last_live_v1';

const DIRECT_RHRREAD =
  'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=en';
const DIRECT_WARNSUM =
  'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=warnsum&lang=en';

const PROXY_RHRREAD = './__hko?dataType=rhrread&lang=en';
const PROXY_WARNSUM = './__hko?dataType=warnsum&lang=en';

/** Magnus formula for Dew Point (°C) — key predictor of HK nighttime running sweat evaporation */
export function computeDewPoint(tempC: number, rhPct: number): number {
  const a = 17.625;
  const b = 243.04;
  const rh = Math.max(1, Math.min(100, rhPct));
  const alpha = Math.log(rh / 100) + (a * tempC) / (b + tempC);
  return Math.round(((b * alpha) / (a - alpha)) * 10) / 10;
}

export function classifyNightComfort(dewPointC: number): {
  comfortLabel: HkoNightConditions['comfortLabel'];
  comfortClass: HkoNightConditions['comfortClass'];
} {
  if (dewPointC <= 14) return { comfortLabel: 'Crisp', comfortClass: 'comfort-crisp' };
  if (dewPointC <= 18.5) return { comfortLabel: 'Comfortable', comfortClass: 'comfort-crisp' };
  if (dewPointC <= 21.5) return { comfortLabel: 'Humid', comfortClass: 'comfort-humid' };
  if (dewPointC <= 24) return { comfortLabel: 'Muggy', comfortClass: 'comfort-humid' };
  return { comfortLabel: 'Oppressive', comfortClass: 'comfort-oppressive' };
}

interface RawRhrread {
  temperature?: { data?: { place: string; value: number }[]; recordTime?: string };
  humidity?: { data?: { place: string; value: number }[]; recordTime?: string };
  updateTime?: string;
}

type RawWarnsum = Record<string, { name?: string; code?: string; actionCode?: string }>;

function parseHkoPayloads(
  rhrread: RawRhrread,
  warnsum: RawWarnsum,
  source: 'live' | 'offline-snapshot',
  preferredStations?: string[]
): HkoNightConditions {
  const stationList =
    preferredStations && preferredStations.length > 0 ? preferredStations : CORRIDOR_STATIONS;
  const tempRows = Array.isArray(rhrread?.temperature?.data) ? rhrread.temperature.data : [];
  const corridorTemps = stationList
    .map((name) => tempRows.find((r) => r.place?.toLowerCase() === name.toLowerCase()))
    .filter((x): x is { place: string; value: number } => Boolean(x));

  const primary = corridorTemps[0] ?? tempRows[0] ?? { place: 'Hong Kong', value: 22 };
  const rhRow = Array.isArray(rhrread?.humidity?.data) ? rhrread.humidity.data[0] : undefined;
  const humidityPct = typeof rhRow?.value === 'number' ? rhRow.value : 78;
  const dewPointC = computeDewPoint(primary.value, humidityPct);
  const { comfortLabel, comfortClass } = classifyNightComfort(dewPointC);

  const warnings: { code: string; name: string }[] = [];
  if (warnsum && typeof warnsum === 'object' && !Array.isArray(warnsum)) {
    for (const [key, val] of Object.entries(warnsum)) {
      if (val && typeof val === 'object' && val.name && val.actionCode !== 'CANCEL') {
        warnings.push({ code: val.code ?? key, name: val.name });
      }
    }
  }

  return {
    source,
    updatedAt: rhrread?.updateTime ?? rhrread?.temperature?.recordTime ?? new Date().toISOString(),
    stationName: primary.place,
    tempC: primary.value,
    humidityPct,
    dewPointC,
    comfortLabel,
    comfortClass,
    warnings,
    corridorTemps,
  };
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    // IMPORTANT: Keep as a CORS-simple GET (no custom headers / no cache:'no-store')
    // because data.weather.gov.hk returns 301 without CORS headers on OPTIONS preflight.
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('text/html')) {
      throw new Error('Unexpected HTML response');
    }
    return (await res.json()) as T;
  } finally {
    window.clearTimeout(timer);
  }
}

async function tryFetchPair(
  rhrUrl: string,
  warnUrl: string,
  timeoutMs: number
): Promise<{ rhrread: RawRhrread; warnsum: RawWarnsum }> {
  const rhrread = await fetchJsonWithTimeout<RawRhrread>(rhrUrl, timeoutMs);
  if (!rhrread || !rhrread.temperature?.data?.length) {
    throw new Error('Malformed HKO rhrread response');
  }
  let warnsum: RawWarnsum = {};
  try {
    warnsum = await fetchJsonWithTimeout<RawWarnsum>(warnUrl, Math.min(timeoutMs, 5000));
  } catch {
    // Non-fatal: temperature & humidity still usable even if warnsum fails
  }
  return { rhrread, warnsum };
}

function saveLastLive(rhrread: RawRhrread, warnsum: RawWarnsum): void {
  try {
    localStorage.setItem(
      HKO_CACHE_KEY,
      JSON.stringify({ savedAt: new Date().toISOString(), rhrread, warnsum })
    );
  } catch {
    // Ignore storage quota errors
  }
}

function loadLastLive(): { rhrread: RawRhrread; warnsum: RawWarnsum } | null {
  try {
    const raw = localStorage.getItem(HKO_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { rhrread?: RawRhrread; warnsum?: RawWarnsum };
    if (parsed.rhrread?.temperature?.data?.length) {
      return { rhrread: parsed.rhrread, warnsum: parsed.warnsum ?? {} };
    }
  } catch {
    // Ignore malformed storage
  }
  return null;
}

export function getInstantCachedHko(preferredStations?: string[]): HkoNightConditions {
  const cached = loadLastLive();
  if (cached) {
    return parseHkoPayloads(cached.rhrread, cached.warnsum, 'offline-snapshot', preferredStations);
  }
  const snap = bundledSnapshot as unknown as { rhrread: RawRhrread; warnsum?: RawWarnsum };
  return parseHkoPayloads(snap.rhrread, snap.warnsum ?? {}, 'offline-snapshot', preferredStations);
}

export async function fetchHkoNightConditions(
  preferredStations?: string[]
): Promise<HkoNightConditions> {
  const attempts = [
    { name: 'direct-hko', rhr: DIRECT_RHRREAD, warn: DIRECT_WARNSUM, timeout: 6000 },
    { name: 'local-relay', rhr: PROXY_RHRREAD, warn: PROXY_WARNSUM, timeout: 5000 },
  ];

  for (const attempt of attempts) {
    try {
      const { rhrread, warnsum } = await tryFetchPair(
        attempt.rhr,
        attempt.warn,
        attempt.timeout
      );
      saveLastLive(rhrread, warnsum);
      return parseHkoPayloads(rhrread, warnsum, 'live', preferredStations);
    } catch (err) {
      console.warn(`[NightLoop HKO] ${attempt.name} failed:`, err);
    }
  }

  return getInstantCachedHko(preferredStations);
}
