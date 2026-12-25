import './styles/main.css';
import { registerSW } from 'virtual:pwa-register';
import { NightMapController } from './map/mapController';
import { CorridorRoutingEngine } from './routing/engine';
import { fetchHkoNightConditions, getInstantCachedHko } from './services/hko';
import { buildGpxExport, parseGpxXml, triggerFileDownload } from './services/gpx';
import type {
  CorridorGraphPayload,
  CorridorManifestEntry,
  CorridorMeta,
  CorridorsManifest,
  FieldFlag,
  HkoNightConditions,
  PresetRoute,
  RouteAnalysisResult,
  RouteWaypoint,
} from './types';

// --- Castle Peak Road Night Training Presets ---
const PRESET_ROUTES: PresetRoute[] = [
  {
    id: 'tw-sham-tseng',
    name: 'Tsuen Wan → Sham Tseng',
    subtitle: '~6.5 km coastal tempo',
    waypoints: [
      { lon: 114.1101, lat: 22.3688, label: 'Tsuen Wan West MTR' },
      { lon: 114.0752, lat: 22.3684, label: 'Ting Kau' },
      { lon: 114.0601, lat: 22.3668, label: 'Sham Tseng' },
    ],
  },
  {
    id: 'sham-tseng-gold-coast',
    name: 'Sham Tseng → Gold Coast',
    subtitle: '~8.2 km mid-corridor',
    waypoints: [
      { lon: 114.0601, lat: 22.3668, label: 'Sham Tseng' },
      { lon: 114.0457, lat: 22.3638, label: 'Tsing Lung Tau' },
      { lon: 113.9923, lat: 22.3725, label: 'Gold Coast' },
    ],
  },
  {
    id: 'full-castle-peak',
    name: 'Tsuen Wan → Tuen Mun Full',
    subtitle: '~21 km long night run',
    waypoints: [
      { lon: 114.1101, lat: 22.3688, label: 'Tsuen Wan West MTR' },
      { lon: 114.0601, lat: 22.3668, label: 'Sham Tseng' },
      { lon: 113.9923, lat: 22.3725, label: 'Gold Coast' },
      { lon: 113.9665, lat: 22.3728, label: 'Tuen Mun Pier' },
    ],
  },
  {
    id: 'tuen-mun-waterfront-loop',
    name: 'Gold Coast ↔ Tuen Mun Pier',
    subtitle: '~6.8 km LCSD waterfront',
    waypoints: [
      { lon: 113.9923, lat: 22.3725, label: 'Gold Coast' },
      { lon: 113.9787, lat: 22.3804, label: 'Sam Shing' },
      { lon: 113.9665, lat: 22.3728, label: 'Tuen Mun Pier' },
      { lon: 113.9733, lat: 22.3932, label: 'Tuen Mun Centre' },
    ],
  },
];

const FLAGS_STORAGE_KEY = 'nightloop_hk_field_flags_v1';

// --- Resilient Router Bridge (Web Worker with automatic main-thread fallback) ---
let worker: Worker | null = null;
let useFallbackEngine = false;
const fallbackEngine = new CorridorRoutingEngine();
let reqCounter = 1;
const pending = new Map<
  number,
  { resolve: (val: any) => void; reject: (err: Error) => void; payload: Record<string, unknown> }
>();

try {
  worker = new Worker(new URL('./workers/router.worker.ts', import.meta.url), {
    type: 'module',
  });
  worker.onmessage = (e: MessageEvent<any>) => {
    const { id, ok, error, ...rest } = e.data;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(rest);
    else entry.reject(new Error(error || 'Worker error'));
  };
  worker.onerror = () => {
    useFallbackEngine = true;
    worker = null;
    // Replay any in-flight worker calls on the main-thread fallback engine
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      void runFallbackEngine(entry.payload).then(entry.resolve, entry.reject);
    }
  };
} catch {
  useFallbackEngine = true;
  worker = null;
}

async function runFallbackEngine(payload: Record<string, unknown>): Promise<any> {
  if (payload.type === 'init') {
    const res = await fetch(String(payload.graphUrl));
    if (!res.ok) throw new Error(`Failed to load corridor graph (${res.status})`);
    const graphPayload = (await res.json()) as CorridorGraphPayload;
    fallbackEngine.loadPayload(graphPayload);
    return {
      meta: graphPayload.meta as CorridorMeta,
      darkGapsGeoJSON: fallbackEngine.buildCorridorDarkGapsGeoJSON(),
    };
  }
  if (payload.type === 'route') {
    return {
      analysis: fallbackEngine.planRoute(
        payload.waypoints as RouteWaypoint[],
        Number(payload.safetyBias),
        String(payload.title)
      ),
    };
  }
  if (payload.type === 'audit_gpx') {
    return {
      analysis: fallbackEngine.auditGpx(
        payload.points as [number, number][],
        String(payload.title)
      ),
    };
  }
  if (payload.type === 'nearest_hazard_check') {
    return {
      alert: fallbackEngine.checkNearestHazard(Number(payload.lon), Number(payload.lat)),
    };
  }
  throw new Error('Unknown router request');
}

function callWorker<T>(payload: Record<string, unknown>): Promise<T> {
  if (useFallbackEngine || !worker) {
    return runFallbackEngine(payload) as Promise<T>;
  }
  const id = reqCounter++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject, payload });
    try {
      worker!.postMessage({ id, ...payload });
    } catch {
      pending.delete(id);
      useFallbackEngine = true;
      worker = null;
      void runFallbackEngine(payload).then(resolve, reject);
    }
  });
}

// --- Application State ---
let corridorsList: CorridorManifestEntry[] = [];
let activeCorridor: CorridorManifestEntry | null = null;
let presetRoutes: PresetRoute[] = [...PRESET_ROUTES];
let activeTab: 'plan' | 'audit' | 'field' = 'plan';
let selectedPresetId: string | null = 'tw-sham-tseng';
let waypoints: RouteWaypoint[] = [...PRESET_ROUTES[0].waypoints];
let safetyBias = 0.65;
let currentPlanResult: RouteAnalysisResult | null = null;
let currentAuditResult: RouteAnalysisResult | null = null;
let activePois: { kind: string; name: string; detail: string; is24h: boolean; lon: number; lat: number }[] = [];
let flagPlacementMode = false;
let pendingFlagCoords: [number, number] | null = null;
let fieldFlags: FieldFlag[] = loadFieldFlags();
let wakeLockSentinel: WakeLockSentinel | null = null;
let gpsWatchId: number | null = null;
let lastGpsCheckAt = 0;

// --- DOM References ---
const elBrandSubtitle = document.getElementById('brand-subtitle')!;
const elCorridorSelect = document.getElementById('corridor-select') as HTMLSelectElement;
const elNearMeBtn = document.getElementById('near-me-btn')!;
const elCorridorLoadStatus = document.getElementById('corridor-load-status')!;
const elPresetsHeading = document.getElementById('presets-heading')!;
const elHkoBar = document.getElementById('hko-bar')!;
const elHkoWarningStrip = document.getElementById('hko-warning-strip')!;
const elGpsBanner = document.getElementById('gps-alert-banner')!;
const elModeBanner = document.getElementById('map-mode-banner')!;
const elCancelModeBtn = document.getElementById('cancel-map-mode-btn')!;
const elControlPanel = document.getElementById('control-panel')!;
const elMobileSheetToggle = document.getElementById('mobile-sheet-toggle')!;
const elPresetGrid = document.getElementById('preset-grid')!;
const elSafetySlider = document.getElementById('safety-slider') as HTMLInputElement;
const elSafetyReadout = document.getElementById('safety-slider-readout')!;
const elWaypointsStrip = document.getElementById('waypoints-strip')!;
const elRouteReport = document.getElementById('route-report')!;
const elAuditReport = document.getElementById('audit-report')!;
const elReverseRouteBtn = document.getElementById('reverse-route-btn')!;
const elLoopRouteBtn = document.getElementById('loop-route-btn')!;
const elClearRouteBtn = document.getElementById('clear-route-btn')!;
const elGpxInput = document.getElementById('gpx-file-input') as HTMLInputElement;
const elGpxDropzone = document.getElementById('gpx-dropzone')!;
const elLoadSampleGpxBtn = document.getElementById('load-sample-gpx-btn')!;
const elLayerLamps = document.getElementById('layer-lamps') as HTMLInputElement;
const elLayerDarkGaps = document.getElementById('layer-dark-gaps') as HTMLInputElement;
const elLayerExcavations = document.getElementById('layer-excavations') as HTMLInputElement;
const elLayerPois = document.getElementById('layer-pois') as HTMLInputElement;
const elLayerExpressway = document.getElementById('layer-expressway') as HTMLInputElement;
const elToggleWakeLock = document.getElementById('toggle-wakelock') as HTMLInputElement;
const elWakeLockStatus = document.getElementById('wakelock-status')!;
const elToggleGps = document.getElementById('toggle-gps') as HTMLInputElement;
const elGpsStatus = document.getElementById('gps-status')!;
const elStartFlagModeBtn = document.getElementById('start-flag-mode-btn')!;
const elExportFlagsBtn = document.getElementById('export-flags-btn')!;
const elFlagsList = document.getElementById('flags-list')!;
const elFlagsCountBadge = document.getElementById('flags-count-badge')!;
const elCorridorStats = document.getElementById('corridor-stats')!;
const elPwaCacheStatus = document.getElementById('pwa-cache-status')!;
const elStatLampsCount = document.getElementById('stat-lamps-count')!;
const elStatPoisCount = document.getElementById('stat-pois-count')!;
const elCacheCorridorBtn = document.getElementById('cache-corridor-btn') as HTMLButtonElement;
const elRefreshHkoBtn = document.getElementById('refresh-hko-btn')!;
const elOpenMethodBtn = document.getElementById('open-methodology-btn')!;
const elFlagDialog = document.getElementById('flag-dialog') as HTMLDialogElement;
const elFlagForm = document.getElementById('flag-form') as HTMLFormElement;
const elFlagCoordsDisplay = document.getElementById('flag-coords-display')!;
const elFlagCloseX = document.getElementById('flag-close-x')!;
const elInfoDialog = document.getElementById('info-dialog') as HTMLDialogElement;
const elInfoCloseX = document.getElementById('info-close-x')!;

// --- Map Controller (initialized inside boot() so UI & HKO always render first) ---
let mapCtrl!: NightMapController;

function initMapController(): void {
  mapCtrl = new NightMapController('map', (lon, lat) => {
    if (flagPlacementMode) {
      pendingFlagCoords = [lon, lat];
      elFlagCoordsDisplay.textContent = `Coordinates: ${lat.toFixed(5)}, ${lon.toFixed(5)}`;
      setFlagPlacementMode(false);
      elFlagDialog.showModal();
      return;
    }

    if (activeTab !== 'plan') {
      switchTab('plan');
    }

    selectedPresetId = null;
    renderPresets();
    waypoints.push({
      lon,
      lat,
      label: waypoints.length === 0 ? 'Start' : `Point ${waypoints.length + 1}`,
    });
    void recomputePlannedRoute(false);
  });
}

// --- Modern Web Guidance: Dialog light-dismiss fallback for browsers without closedby ---
function setupDialogFallbacks(): void {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e: PointerEvent, dialog: HTMLDialogElement) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = isOutside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && isOutside(e, dialog)) dialog.close();
      });
    }
  }
}

// --- Modern Web Guidance: Slider sync ---
function syncSliderCss(): void {
  const val = Number(elSafetySlider.value);
  safetyBias = val / 100;
  elSafetySlider.style.setProperty('--attr-min', elSafetySlider.min || '0');
  elSafetySlider.style.setProperty('--attr-max', elSafetySlider.max || '100');
  elSafetySlider.style.setProperty('--control-value', String(val));

  let modeLabel = 'Balanced';
  if (val <= 20) modeLabel = 'Shortest';
  else if (val <= 45) modeLabel = 'Fast + Lit';
  else if (val >= 80) modeLabel = 'Max Lighting';

  elSafetyReadout.textContent = `${modeLabel} (${val}%)`;
  elSafetySlider.setAttribute(
    'aria-valuetext',
    `${modeLabel}: ${val} percent lighting and pavement continuity priority`
  );
}

// --- Tabs & Mobile Bottom Sheet ---
function switchTab(tab: 'plan' | 'audit' | 'field'): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.getElementById('view-plan')!.hidden = tab !== 'plan';
  document.getElementById('view-audit')!.hidden = tab !== 'audit';
  document.getElementById('view-field')!.hidden = tab !== 'field';

  if (tab === 'plan' && currentPlanResult) {
    void mapCtrl.setRouteAnalysis(currentPlanResult, false);
    void mapCtrl.setWaypoints(waypoints);
  } else if (tab === 'audit' && currentAuditResult) {
    void mapCtrl.setRouteAnalysis(currentAuditResult, false);
    void mapCtrl.setWaypoints([]);
  }
}

// --- Presets & Waypoints UI ---
function renderPresets(): void {
  elPresetGrid.innerHTML = '';
  for (const preset of presetRoutes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `preset-btn${selectedPresetId === preset.id ? ' is-selected' : ''}`;
    btn.innerHTML = `<span class="preset-name">${preset.name}</span><span class="preset-meta">${preset.subtitle}</span>`;
    btn.addEventListener('click', () => {
      selectedPresetId = preset.id;
      waypoints = [...preset.waypoints];
      renderPresets();
      void recomputePlannedRoute(true);
    });
    elPresetGrid.appendChild(btn);
  }
}

function renderWaypoints(): void {
  if (waypoints.length === 0) {
    elWaypointsStrip.hidden = true;
    return;
  }
  elWaypointsStrip.hidden = false;
  elWaypointsStrip.innerHTML = '';
  waypoints.forEach((wp, idx) => {
    const chip = document.createElement('span');
    chip.className = 'wp-chip';
    const badge = idx === 0 ? 'S' : idx === waypoints.length - 1 ? 'F' : String(idx);
    chip.innerHTML = `<span class="wp-badge">${badge}</span><span>${wp.label}</span>`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'wp-remove';
    rm.setAttribute('aria-label', `Remove ${wp.label}`);
    rm.textContent = '×';
    rm.addEventListener('click', () => {
      waypoints.splice(idx, 1);
      selectedPresetId = null;
      renderPresets();
      void recomputePlannedRoute(false);
    });
    chip.appendChild(rm);
    elWaypointsStrip.appendChild(chip);
  });
}

// --- Shared Score & Lighting Profile Renderer ---
function scoreClass(score: number): string {
  if (score >= 78) return 'score-good';
  if (score >= 58) return 'score-mid';
  return 'score-low';
}

function scoreGradeLabel(score: number): string {
  if (score >= 82) return 'Well-Lit & Continuous';
  if (score >= 68) return 'Good Night Run · Minor Gaps';
  if (score >= 52) return 'Mixed Lighting · Bring Headlamp';
  return 'Dark Corridor · Caution Advised';
}

function tierColor(tier: string): string {
  if (tier === 'promenade') return '#2DD4BF';
  if (tier === 'lit') return '#F5A623';
  if (tier === 'caution') return '#EAB308';
  return '#F43F5E';
}

function renderAnalysisInto(container: HTMLElement, analysis: RouteAnalysisResult): void {
  const km = (analysis.totalDistanceM / 1000).toFixed(2);
  const wellLitRatio = Math.round((analysis.wellLitMeters / Math.max(1, analysis.totalDistanceM)) * 100);
  const estPaceMin = Math.round((analysis.totalDistanceM / 1000) * 5.75); // ~5:45/km night aerobic pace

  const profileSegs = analysis.segmentsGeoJSON.features;
  // Bucket profile into ~60 visual slices so huge routes stay crisp and interactive
  const bucketCount = Math.min(60, Math.max(12, profileSegs.length));
  const sliceDist = Math.max(1, analysis.totalDistanceM / bucketCount);
  const slices: { tier: string; km: number; lon: number; lat: number; title: string }[] = [];

  for (let b = 0; b < bucketCount; b++) {
    const targetM = b * sliceDist;
    const seg =
      profileSegs.find((s) => s.properties.cumDistM + s.properties.lengthM >= targetM) ??
      profileSegs[profileSegs.length - 1];
    const c = seg.geometry.coordinates[0];
    slices.push({
      tier: seg.properties.tier,
      km: targetM / 1000,
      lon: c[0],
      lat: c[1],
      title: `${(targetM / 1000).toFixed(2)} km · ${seg.properties.name} (Light ${seg.properties.lightScore}/100)`,
    });
  }

  container.innerHTML = `
    <div class="score-hero">
      <div>
        <div class="score-number-wrap">
          <span class="score-number ${scoreClass(analysis.overallScore)}">${analysis.overallScore}</span>
          <span class="score-denom">/100</span>
        </div>
        <div class="score-grade ${scoreClass(analysis.overallScore)}">${scoreGradeLabel(analysis.overallScore)}</div>
      </div>
      <div class="score-kpis">
        <div>
          <span class="kpi-label">Distance</span>
          <span class="kpi-val">${km} km</span>
        </div>
        <div>
          <span class="kpi-label">Est. Time</span>
          <span class="kpi-val">~${estPaceMin}m</span>
        </div>
        <div>
          <span class="kpi-label">Dark Gaps</span>
          <span class="kpi-val" style="color:${analysis.darkGapMeters > 200 ? 'var(--danger)' : 'var(--text-primary)'}">${analysis.darkGapMeters} m</span>
        </div>
        <div>
          <span class="kpi-label">Lamp Posts</span>
          <span class="kpi-val">~${analysis.lampCountEstimate}</span>
        </div>
      </div>
    </div>

    <div class="profile-strip-wrap">
      <div class="profile-strip-head">
        <span>Lighting Profile (tap to inspect)</span>
        <span class="mono-dim">0 km → ${km} km</span>
      </div>
      <div class="profile-strip" id="profile-strip-${analysis.mode}"></div>
    </div>

    <div class="metric-bars">
      <div>
        <div class="metric-row-head">
          <span>Street Lighting Coverage</span>
          <span class="mono-dim">${wellLitRatio}% well-lit (avg ${analysis.lightingPct})</span>
        </div>
        <div class="bar-track"><div class="bar-fill bar-amber" style="width:${analysis.lightingPct}%"></div></div>
      </div>
      <div>
        <div class="metric-row-head">
          <span>Pavement Continuity &amp; Flow</span>
          <span class="mono-dim">${analysis.continuityPct}/100</span>
        </div>
        <div class="bar-track"><div class="bar-fill bar-teal" style="width:${analysis.continuityPct}%"></div></div>
      </div>
    </div>

    <div class="continuity-grid">
      <div class="mini-stat">
        <span class="mini-stat-label">Crossings</span>
        <span class="mini-stat-val">${analysis.crossingCount}</span>
      </div>
      <div class="mini-stat">
        <span class="mini-stat-label">Staircases</span>
        <span class="mini-stat-val">${analysis.stairCount}</span>
      </div>
      <div class="mini-stat">
        <span class="mini-stat-label">Excavations</span>
        <span class="mini-stat-val" style="color:${analysis.excavationCount > 0 ? '#FB923C' : 'inherit'}">${analysis.excavationCount}</span>
      </div>
    </div>

    <div class="action-row">
      <button type="button" class="btn-primary" data-export-gpx="${analysis.mode}">
        Export Watch GPX (+ Hazard Pins)
      </button>
    </div>

    <div id="bailouts-block-${analysis.mode}" style="margin-top:14px;" hidden>
      <div class="section-head">
        <h3 class="section-label">Nearest Bailout POIs Along Route</h3>
      </div>
      <ul class="hazard-list" id="bailouts-list-${analysis.mode}"></ul>
    </div>

    <div style="margin-top:14px;">
      <div class="section-head">
        <h3 class="section-label">Flagged Dark Gaps &amp; Hazards (${analysis.hazards.length})</h3>
      </div>
      <ul class="hazard-list" id="hazards-list-${analysis.mode}"></ul>
      <p class="hint-text" style="margin-top:10px;">
        HyD/CSDI data updates weekly–quarterly · blown bulbs &amp; barriers happen · always carry a headlamp.
      </p>
    </div>
  `;

  // Nearest Bailout POIs (MTR / FEHD Toilet / LCSD Water)
  if (activePois.length > 0 && analysis.trackCoords.length > 0) {
    const stride = Math.max(1, Math.floor(analysis.trackCoords.length / 40));
    const sampledTrack = analysis.trackCoords.filter((_, i) => i % stride === 0);
    const nearestByKind = new Map<string, { poi: (typeof activePois)[number]; distM: number }>();

    for (const poi of activePois) {
      let bestSq = Infinity;
      for (const [tlon, tlat] of sampledTrack) {
        const dx = (poi.lon - tlon) * 102900;
        const dy = (poi.lat - tlat) * 110735;
        const dSq = dx * dx + dy * dy;
        if (dSq < bestSq) bestSq = dSq;
      }
      const distM = Math.round(Math.sqrt(bestSq));
      const prev = nearestByKind.get(poi.kind);
      if (!prev || distM < prev.distM) {
        nearestByKind.set(poi.kind, { poi, distM });
      }
    }

    const bailBlock = container.querySelector<HTMLElement>(`#bailouts-block-${analysis.mode}`)!;
    const bailUl = container.querySelector(`#bailouts-list-${analysis.mode}`)!;
    const order: { kind: string; label: string; color: string }[] = [
      { kind: 'mtr', label: 'Nearest MTR', color: '#A78BFA' },
      { kind: 'toilet', label: 'Nearest Toilet', color: '#34D399' },
      { kind: 'water', label: 'Nearest Water', color: '#38BDF8' },
    ];
    let rendered = 0;
    for (const item of order) {
      const hit = nearestByKind.get(item.kind);
      if (!hit) continue;
      rendered += 1;
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hazard-item';
      btn.innerHTML = `
        <span>
          <span class="hazard-title">${hit.poi.name}</span>
          <span class="hazard-sub">${item.label}${hit.poi.is24h ? ' · 24h' : ''} · ${hit.poi.detail}</span>
        </span>
        <span class="hazard-tag" style="background:rgba(255,255,255,0.08);color:${item.color};">${hit.distM} m</span>
      `;
      btn.addEventListener('click', () => {
        if (!elLayerPois.checked) {
          elLayerPois.checked = true;
          void mapCtrl.setOverlayVisibility({
            lamps: elLayerLamps.checked,
            darkGaps: elLayerDarkGaps.checked,
            excavations: elLayerExcavations.checked,
            pois: true,
            expresswayLamps: elLayerExpressway.checked,
          });
        }
        mapCtrl.focusPoint(hit.poi.lon, hit.poi.lat, 16.5);
      });
      li.appendChild(btn);
      bailUl.appendChild(li);
    }
    bailBlock.hidden = rendered === 0;
  }

  // Wire interactive profile strip segments
  const stripEl = container.querySelector(`#profile-strip-${analysis.mode}`)!;
  for (const s of slices) {
    const segBtn = document.createElement('button');
    segBtn.type = 'button';
    segBtn.className = 'profile-seg';
    segBtn.style.flex = '1';
    segBtn.style.background = tierColor(s.tier);
    segBtn.title = s.title;
    segBtn.setAttribute('aria-label', s.title);
    segBtn.addEventListener('click', () => mapCtrl.focusPoint(s.lon, s.lat, 16.5));
    stripEl.appendChild(segBtn);
  }

  // Wire GPX export button
  const exportBtn = container.querySelector<HTMLButtonElement>(`[data-export-gpx="${analysis.mode}"]`);
  exportBtn?.addEventListener('click', () => {
    const gpx = buildGpxExport(analysis);
    const slug = analysis.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    triggerFileDownload(`nightloop-${slug || 'route'}.gpx`, gpx, 'application/gpx+xml');
  });

  // Wire hazard jump-to-map list
  const hazUl = container.querySelector(`#hazards-list-${analysis.mode}`)!;
  if (analysis.hazards.length === 0) {
    hazUl.innerHTML = `<li class="empty-state"><p>No unlit stretches &gt;35 m or active HyD excavations detected along this route.</p></li>`;
  } else {
    for (const h of analysis.hazards) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hazard-item';
      const tagClass = h.kind === 'excavation' ? 'tag-exc' : 'tag-dark';
      btn.innerHTML = `
        <span>
          <span class="hazard-title">${h.label}</span>
          <span class="hazard-sub">${h.detail}</span>
        </span>
        <span class="hazard-tag ${tagClass}">${h.kmMarker.toFixed(1)} km</span>
      `;
      btn.addEventListener('click', () => mapCtrl.focusPoint(h.lon, h.lat, 16.8));
      li.appendChild(btn);
      hazUl.appendChild(li);
    }
  }
}

// --- Route Planning ---
async function recomputePlannedRoute(fitBounds: boolean): Promise<void> {
  renderWaypoints();
  await mapCtrl.setWaypoints(waypoints);

  if (waypoints.length < 2) {
    currentPlanResult = null;
    await mapCtrl.setRouteAnalysis(null, false);
    elRouteReport.innerHTML = `<div class="empty-state"><p>${
      waypoints.length === 1
        ? 'Start point placed. Tap a destination on Castle Peak Road to compute lighting &amp; safety score.'
        : 'Select a Castle Peak Road preset or tap two points on the map to score a night run.'
    }</p></div>`;
    return;
  }

  elRouteReport.innerHTML = `<div class="empty-state"><p class="mono-dim">Routing along CSDI footpaths &amp; HyD lamp posts…</p></div>`;
  try {
    const presetTitle =
      presetRoutes.find((p) => p.id === selectedPresetId)?.name ??
      `Custom ${activeCorridor?.shortName ?? 'HK'} Night Run`;
    const { analysis } = await callWorker<{ analysis: RouteAnalysisResult }>({
      type: 'route',
      waypoints,
      safetyBias,
      title: presetTitle,
    });
    currentPlanResult = analysis;
    await mapCtrl.setRouteAnalysis(analysis, fitBounds);
    renderAnalysisInto(elRouteReport, analysis);
  } catch (err) {
    elRouteReport.innerHTML = `<div class="empty-state"><p style="color:#FDA4AF">${
      err instanceof Error ? err.message : String(err)
    }</p></div>`;
  }
}

// --- GPX Audit ---
async function runGpxAudit(points: [number, number][], title: string): Promise<void> {
  switchTab('audit');
  elAuditReport.innerHTML = `<div class="empty-state"><p class="mono-dim">Map-matching GPX against HyD lamp posts &amp; excavations…</p></div>`;
  try {
    const { analysis } = await callWorker<{ analysis: RouteAnalysisResult }>({
      type: 'audit_gpx',
      points,
      title,
    });
    currentAuditResult = analysis;
    await mapCtrl.setWaypoints([]);
    await mapCtrl.setRouteAnalysis(analysis, true);
    renderAnalysisInto(elAuditReport, analysis);
  } catch (err) {
    elAuditReport.innerHTML = `<div class="empty-state"><p style="color:#FDA4AF">${
      err instanceof Error ? err.message : String(err)
    }</p></div>`;
  }
}

async function handleGpxFile(file: File): Promise<void> {
  try {
    const text = await file.text();
    const parsed = parseGpxXml(text, file.name.replace(/\.gpx$/i, ''));
    await runGpxAudit(parsed.points, parsed.name);
  } catch (err) {
    elAuditReport.innerHTML = `<div class="empty-state"><p style="color:#FDA4AF">${
      err instanceof Error ? err.message : String(err)
    }</p></div>`;
  }
}

// --- HKO Live Night Conditions ---
function renderHkoConditions(hko: HkoNightConditions): void {
  const sourceTag = hko.source === 'live' ? 'Live' : 'Cached';
  const sourceTitle =
    hko.source === 'live'
      ? `HKO Live (${hko.updatedAt})`
      : `Offline cached HKO snapshot (${hko.updatedAt}) — click to retry live`;
  elHkoBar.innerHTML = `
    <div class="hko-metric">
      <span class="hko-metric-label">${hko.stationName.replace('Tsuen Wan ', 'TW ')} · ${sourceTag}</span>
      <span class="hko-metric-val">${hko.tempC}°C · ${hko.humidityPct}%</span>
    </div>
    <div class="hko-divider"></div>
    <div class="hko-metric">
      <span class="hko-metric-label">Dew Point</span>
      <span class="hko-metric-val">${hko.dewPointC}°C</span>
    </div>
    <span class="comfort-tag ${hko.comfortClass}" title="${sourceTitle}">${hko.comfortLabel}</span>
  `;

  if (hko.warnings.length > 0) {
    elHkoWarningStrip.hidden = false;
    elHkoWarningStrip.textContent = `HKO Warning: ${hko.warnings.map((w) => w.name).join(' · ')}`;
  } else {
    elHkoWarningStrip.hidden = true;
  }
}

async function refreshHko(showSpinner = true): Promise<void> {
  if (showSpinner) {
    elHkoBar.innerHTML = `<span class="mono-dim">Refreshing HKO…</span>`;
  }
  const stations = activeCorridor?.hkoStations;
  try {
    const hko = await fetchHkoNightConditions(stations);
    renderHkoConditions(hko);
  } catch (err) {
    console.error('[NightLoop HKO] Failed:', err);
    renderHkoConditions(getInstantCachedHko(stations));
  }
}

// --- Field Lamp Flagging (Local Persistence) ---
function loadFieldFlags(): FieldFlag[] {
  try {
    const raw = localStorage.getItem(FLAGS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as FieldFlag[]) : [];
  } catch {
    return [];
  }
}

function saveFieldFlags(): void {
  localStorage.setItem(FLAGS_STORAGE_KEY, JSON.stringify(fieldFlags));
  void mapCtrl.setFieldFlags(fieldFlags);
  renderFlagsList();
}

function setFlagPlacementMode(on: boolean): void {
  flagPlacementMode = on;
  elModeBanner.hidden = !on;
}

function renderFlagsList(): void {
  elFlagsCountBadge.textContent = `${fieldFlags.length} saved`;
  elFlagsList.innerHTML = '';
  if (fieldFlags.length === 0) {
    elFlagsList.innerHTML = `<li class="hint-text">No local lamp notes yet. Tap "+ Flag Unlit / Broken Lamp" during or after a run to log real-world conditions.</li>`;
    return;
  }

  const labelMap: Record<FieldFlag['issueType'], string> = {
    broken_lamp: 'Broken Lamp',
    unlit_gap: 'Unlit Gap',
    pavement_blocked: 'Blocked Path',
    actually_lit: 'Well-Lit Override',
  };

  for (const fl of fieldFlags) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hazard-item';
    btn.innerHTML = `
      <span>
        <span class="hazard-title">${labelMap[fl.issueType]}</span>
        <span class="hazard-sub">${fl.note || `${fl.lat.toFixed(5)}, ${fl.lon.toFixed(5)}`}</span>
      </span>
      <span class="hazard-tag tag-note">Focus</span>
    `;
    btn.addEventListener('click', () => mapCtrl.focusPoint(fl.lon, fl.lat, 17));
    li.appendChild(btn);
    elFlagsList.appendChild(li);
  }
}

// --- Screen Wake Lock API ---
async function setWakeLock(enable: boolean): Promise<void> {
  if (!('wakeLock' in navigator)) {
    elWakeLockStatus.textContent = 'Unsupported';
    elToggleWakeLock.checked = false;
    return;
  }
  try {
    if (enable) {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      elWakeLockStatus.textContent = 'Active';
      wakeLockSentinel.addEventListener('release', () => {
        elWakeLockStatus.textContent = 'Released';
        elToggleWakeLock.checked = false;
      });
    } else if (wakeLockSentinel) {
      await wakeLockSentinel.release();
      wakeLockSentinel = null;
      elWakeLockStatus.textContent = 'Off';
    }
  } catch {
    elWakeLockStatus.textContent = 'Blocked';
    elToggleWakeLock.checked = false;
  }
}

// --- Live GPS & Dark-Gap Radar ---
function setGpsRadar(enable: boolean): void {
  if (!('geolocation' in navigator)) {
    elGpsStatus.textContent = 'Unavailable';
    elToggleGps.checked = false;
    return;
  }

  if (!enable) {
    if (gpsWatchId !== null) {
      navigator.geolocation.clearWatch(gpsWatchId);
      gpsWatchId = null;
    }
    mapCtrl.setGpsPosition(null, null);
    elGpsBanner.hidden = true;
    elGpsStatus.textContent = 'Off';
    return;
  }

  elGpsStatus.textContent = 'Locating…';
  gpsWatchId = navigator.geolocation.watchPosition(
    async (pos) => {
      const { longitude, latitude } = pos.coords;
      elGpsStatus.textContent = 'Tracking';
      mapCtrl.setGpsPosition(longitude, latitude);

      const now = Date.now();
      if (now - lastGpsCheckAt < 3500) return;
      lastGpsCheckAt = now;

      try {
        const { alert } = await callWorker<{ alert: { kind: string; text: string } | null }>({
          type: 'nearest_hazard_check',
          lon: longitude,
          lat: latitude,
        });
        if (alert) {
          elGpsBanner.hidden = false;
          elGpsBanner.className = 'gps-banner is-alert';
          elGpsBanner.textContent = alert.text;
        } else {
          elGpsBanner.hidden = false;
          elGpsBanner.className = 'gps-banner';
          elGpsBanner.textContent = 'GPS Active · Corridor ahead looks lit';
        }
      } catch {
        // Ignore transient worker lookup errors
      }
    },
    () => {
      elGpsStatus.textContent = 'Denied';
      elToggleGps.checked = false;
    },
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 }
  );
}

// --- Render Corridor ETL Metadata ---
function renderCorridorMeta(meta: CorridorMeta): void {
  elStatLampsCount.textContent = `(${meta.lampPostCount.toLocaleString()})`;
  const poiCount = meta.bailoutPoiCount ?? 0;
  elStatPoisCount.textContent = poiCount > 0 ? `(${poiCount})` : '';
  elCorridorStats.innerHTML = `
    <div class="meta-item"><dt>Pedestrian Network</dt><dd>${meta.totalFootpathKm} km</dd></div>
    <div class="meta-item"><dt>HyD Lamp Posts</dt><dd>${meta.lampPostCount.toLocaleString()}</dd></div>
    <div class="meta-item"><dt>Expressway Filtered</dt><dd>${meta.expresswayLampsFiltered.toLocaleString()}</dd></div>
    <div class="meta-item"><dt>Dark Gaps (&gt;35m)</dt><dd>${meta.darkGapSegments.toLocaleString()}</dd></div>
    <div class="meta-item"><dt>LCSD Overrides</dt><dd>${meta.lcsdOverrideSegments}</dd></div>
    <div class="meta-item"><dt>Bailout POIs</dt><dd>${poiCount}</dd></div>
  `;
}

// --- Multi-Corridor Loader ---
function renderCorridorSelect(): void {
  elCorridorSelect.innerHTML = '';
  for (const c of corridorsList) {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = `${c.shortName} · ${c.region} (${c.stats.totalFootpathKm} km)`;
    if (activeCorridor?.id === c.id) opt.selected = true;
    elCorridorSelect.appendChild(opt);
  }
}

async function loadCorridor(entry: CorridorManifestEntry): Promise<void> {
  activeCorridor = entry;
  elBrandSubtitle.textContent = entry.name;
  elPresetsHeading.textContent = `${entry.shortName} Presets`;
  elCorridorLoadStatus.textContent = 'Loading…';
  elLoadSampleGpxBtn.textContent = `Audit ${entry.sampleGpx.title.replace(/^Sample GPX:\s*/i, '')}`;

  presetRoutes = [...entry.presets];
  selectedPresetId = presetRoutes[0]?.id ?? null;
  waypoints = presetRoutes[0] ? [...presetRoutes[0].waypoints] : [];
  currentAuditResult = null;
  elAuditReport.innerHTML = `<div class="empty-state"><p>Upload any GPX inside ${entry.shortName} to pinpoint every unlit gap &gt; 35 m, staircase, and active excavation before you lace up.</p></div>`;
  renderPresets();
  renderWaypoints();

  // Immediately refresh HKO pill using this corridor's nearest stations
  renderHkoConditions(getInstantCachedHko(entry.hkoStations));
  void refreshHko(false);

  mapCtrl.setView(entry.defaultCenter, entry.defaultZoom);

  try {
    const graphUrl = new URL(entry.graphUrl, document.baseURI).href;
    const [workerInit, lampsData, excData, poisData] = await Promise.all([
      callWorker<{ meta: CorridorMeta; darkGapsGeoJSON: GeoJSON.FeatureCollection }>({
        type: 'init',
        graphUrl,
      }),
      fetch(new URL(entry.lampsUrl, document.baseURI)).then((r) => r.json()),
      fetch(new URL(entry.excavationsUrl, document.baseURI)).then((r) => r.json()),
      fetch(new URL(entry.poisUrl, document.baseURI))
        .then((r) => r.json())
        .catch(() => ({ type: 'FeatureCollection', features: [] })),
    ]);

    activePois = Array.isArray(poisData?.features)
      ? poisData.features
          .filter((f: GeoJSON.Feature) => f.geometry?.type === 'Point')
          .map((f: GeoJSON.Feature) => {
            const coords = f.geometry.coordinates as [number, number];
            const p = (f.properties ?? {}) as Record<string, unknown>;
            return {
              kind: String(p.kind ?? 'toilet'),
              name: String(p.name ?? 'POI'),
              detail: String(p.detail ?? ''),
              is24h: Boolean(p.is24h),
              lon: coords[0],
              lat: coords[1],
            };
          })
      : [];

    renderCorridorMeta(workerInit.meta);
    await Promise.all([
      mapCtrl.setLampData(lampsData),
      mapCtrl.setCorridorDarkGaps(workerInit.darkGapsGeoJSON),
      mapCtrl.setExcavations(excData),
      mapCtrl.setPois(poisData),
      mapCtrl.setFieldFlags(fieldFlags),
    ]);

    elCorridorLoadStatus.textContent = `${entry.stats.totalFootpathKm} km · ${entry.stats.bailoutPoiCount} POIs`;
    void updateCorridorCacheUi(entry);
    await recomputePlannedRoute(true);
  } catch (err) {
    console.error('[NightLoop] Corridor load failed:', err);
    const offlineMsg = !navigator.onLine
      ? `You are offline and "${entry.shortName}" has not been saved for offline use yet. Reconnect and tap "Save Corridor Offline" in Field Tools.`
      : `Could not load ${entry.shortName}: ${err instanceof Error ? err.message : String(err)}`;
    elCorridorLoadStatus.textContent = !navigator.onLine ? 'Not cached' : 'Load failed';
    elRouteReport.innerHTML = `<div class="empty-state"><p style="color:#FDA4AF">${offlineMsg}</p></div>`;
  }
}

async function updateCorridorCacheUi(entry: CorridorManifestEntry): Promise<void> {
  if (!('caches' in window)) {
    elCacheCorridorBtn.textContent = 'Offline Cache Unsupported';
    elCacheCorridorBtn.disabled = true;
    return;
  }
  try {
    const graphHref = new URL(entry.graphUrl, document.baseURI).href;
    const hit = await caches.match(graphHref);
    if (hit) {
      elCacheCorridorBtn.textContent = `✓ ${entry.shortName} Saved Offline`;
      elCacheCorridorBtn.disabled = false;
    } else {
      elCacheCorridorBtn.textContent = `Save ${entry.shortName} Offline`;
      elCacheCorridorBtn.disabled = false;
    }
  } catch {
    elCacheCorridorBtn.textContent = `Save ${entry.shortName} Offline`;
    elCacheCorridorBtn.disabled = false;
  }
}

async function saveActiveCorridorOffline(): Promise<void> {
  if (!activeCorridor || !('caches' in window)) return;
  const entry = activeCorridor;
  elCacheCorridorBtn.disabled = true;
  elCacheCorridorBtn.textContent = `Saving ${entry.shortName}…`;
  try {
    const cache = await caches.open('nightloop-corridors-cache');
    const urls = [entry.graphUrl, entry.lampsUrl, entry.excavationsUrl, entry.poisUrl].map(
      (u) => new URL(u, document.baseURI).href
    );
    await cache.addAll(urls);
    elCacheCorridorBtn.textContent = `✓ ${entry.shortName} Saved Offline`;
    elPwaCacheStatus.textContent = 'Cached Offline';
  } catch (err) {
    console.warn('[NightLoop] Offline corridor save failed:', err);
    elCacheCorridorBtn.textContent = 'Save Failed (Check Network)';
  } finally {
    elCacheCorridorBtn.disabled = false;
  }
}

function selectNearestCorridor(): void {
  if (!('geolocation' in navigator) || corridorsList.length === 0) {
    elCorridorLoadStatus.textContent = 'GPS unavailable';
    return;
  }
  elNearMeBtn.textContent = 'Locating…';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      elNearMeBtn.textContent = '◎ Near Me';
      const { longitude, latitude } = pos.coords;
      let best = corridorsList[0];
      let bestDist = Infinity;
      for (const c of corridorsList) {
        const d = Math.hypot(c.defaultCenter[0] - longitude, c.defaultCenter[1] - latitude);
        if (d < bestDist) {
          bestDist = d;
          best = c;
        }
      }
      elCorridorSelect.value = best.id;
      void loadCorridor(best);
    },
    () => {
      elNearMeBtn.textContent = '◎ Near Me';
      elCorridorLoadStatus.textContent = 'Location denied';
    },
    { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
  );
}

// --- Event Wiring ---
function bindEvents(): void {
  setupDialogFallbacks();

  elCorridorSelect.addEventListener('change', () => {
    const next = corridorsList.find((c) => c.id === elCorridorSelect.value);
    if (next) void loadCorridor(next);
  });

  elNearMeBtn.addEventListener('click', () => selectNearestCorridor());
  elCacheCorridorBtn.addEventListener('click', () => void saveActiveCorridorOffline());

  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab as 'plan' | 'audit' | 'field';
      switchTab(tab);
    });
  });

  elMobileSheetToggle.addEventListener('click', () => {
    const collapsed = elControlPanel.classList.toggle('is-collapsed');
    elMobileSheetToggle.setAttribute('aria-expanded', String(!collapsed));
  });

  syncSliderCss();
  let sliderTimer: number | undefined;
  elSafetySlider.addEventListener('input', () => {
    syncSliderCss();
    window.clearTimeout(sliderTimer);
    sliderTimer = window.setTimeout(() => {
      if (waypoints.length >= 2) {
        void recomputePlannedRoute(false);
      }
    }, 110);
  });

  elReverseRouteBtn.addEventListener('click', () => {
    if (waypoints.length < 2) return;
    selectedPresetId = null;
    waypoints.reverse();
    renderPresets();
    void recomputePlannedRoute(false);
  });

  elLoopRouteBtn.addEventListener('click', () => {
    if (waypoints.length < 2) return;
    const first = waypoints[0];
    const last = waypoints[waypoints.length - 1];
    // Avoid duplicating if already a loop
    if (Math.hypot(first.lon - last.lon, first.lat - last.lat) < 0.0005) return;
    selectedPresetId = null;
    const returnLeg = waypoints.slice(0, -1).reverse().map((w) => ({ ...w }));
    waypoints = [...waypoints, ...returnLeg];
    renderPresets();
    void recomputePlannedRoute(true);
  });

  elClearRouteBtn.addEventListener('click', () => {
    selectedPresetId = null;
    waypoints = [];
    renderPresets();
    void recomputePlannedRoute(false);
  });

  // GPX Upload & Drag-and-Drop
  elGpxInput.addEventListener('change', () => {
    const f = elGpxInput.files?.[0];
    if (f) void handleGpxFile(f);
    elGpxInput.value = '';
  });

  elGpxDropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    elGpxDropzone.classList.add('is-dragover');
  });
  elGpxDropzone.addEventListener('dragleave', () => {
    elGpxDropzone.classList.remove('is-dragover');
  });
  elGpxDropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    elGpxDropzone.classList.remove('is-dragover');
    const f = e.dataTransfer?.files?.[0];
    if (f) void handleGpxFile(f);
  });

  // Sample GPX Audit (uses active corridor's sample coastal track)
  elLoadSampleGpxBtn.addEventListener('click', async () => {
    if (activeCorridor?.sampleGpx) {
      await runGpxAudit(activeCorridor.sampleGpx.points, activeCorridor.sampleGpx.title);
      return;
    }
    const sampleTrack: [number, number][] = [
      [114.1101, 22.3688],
      [114.1028, 22.3708],
      [114.0938, 22.3715],
      [114.0842, 22.3698],
      [114.0752, 22.3684],
      [114.0672, 22.3676],
      [114.0601, 22.3668],
    ];
    await runGpxAudit(sampleTrack, 'Sample GPX: Tsuen Wan → Sham Tseng');
  });

  // Overlay toggles
  const syncOverlays = () => {
    void mapCtrl.setOverlayVisibility({
      lamps: elLayerLamps.checked,
      darkGaps: elLayerDarkGaps.checked,
      excavations: elLayerExcavations.checked,
      pois: elLayerPois.checked,
      expresswayLamps: elLayerExpressway.checked,
    });
  };
  elLayerLamps.addEventListener('change', syncOverlays);
  elLayerDarkGaps.addEventListener('change', syncOverlays);
  elLayerExcavations.addEventListener('change', syncOverlays);
  elLayerPois.addEventListener('change', syncOverlays);
  elLayerExpressway.addEventListener('change', syncOverlays);

  // Wake Lock & GPS
  elToggleWakeLock.addEventListener('change', () => void setWakeLock(elToggleWakeLock.checked));
  elToggleGps.addEventListener('change', () => setGpsRadar(elToggleGps.checked));

  // Flagging modal
  elStartFlagModeBtn.addEventListener('click', () => setFlagPlacementMode(true));
  elCancelModeBtn.addEventListener('click', () => setFlagPlacementMode(false));
  elFlagCloseX.addEventListener('click', () => elFlagDialog.close('cancel'));

  elFlagDialog.addEventListener('close', () => {
    if (elFlagDialog.returnValue === 'save' && pendingFlagCoords) {
      const fd = new FormData(elFlagForm);
      const issueType = String(fd.get('issueType') || 'broken_lamp') as FieldFlag['issueType'];
      const note = String(fd.get('note') || '').trim();
      fieldFlags.unshift({
        id: `flag-${Date.now()}`,
        lon: pendingFlagCoords[0],
        lat: pendingFlagCoords[1],
        issueType,
        note,
        createdAt: new Date().toISOString(),
      });
      saveFieldFlags();
      elFlagForm.reset();
    }
    elFlagDialog.returnValue = '';
    pendingFlagCoords = null;
  });

  elExportFlagsBtn.addEventListener('click', () => {
    const fc = {
      type: 'FeatureCollection',
      features: fieldFlags.map((fl) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [fl.lon, fl.lat] },
        properties: {
          issueType: fl.issueType,
          note: fl.note,
          createdAt: fl.createdAt,
        },
      })),
    };
    triggerFileDownload(
      'nightloop-field-notes.geojson',
      JSON.stringify(fc, null, 2),
      'application/geo+json'
    );
  });

  // Methodology dialog & HKO refresh
  elOpenMethodBtn.addEventListener('click', () => elInfoDialog.showModal());
  elInfoCloseX.addEventListener('click', () => elInfoDialog.close());
  elRefreshHkoBtn.addEventListener('click', () => void refreshHko());
  elHkoBar.style.cursor = 'pointer';
  elHkoBar.addEventListener('click', () => void refreshHko());
}

// --- PWA Service Worker Registration ---
function initPwa(): void {
  const updateOfflineBadge = () => {
    elPwaCacheStatus.textContent = navigator.onLine ? 'Offline Ready' : 'Offline Mode';
  };
  window.addEventListener('online', updateOfflineBadge);
  window.addEventListener('offline', updateOfflineBadge);

  try {
    registerSW({
      immediate: true,
      onOfflineReady() {
        elPwaCacheStatus.textContent = 'Cached Offline';
      },
      onRegisteredSW() {
        updateOfflineBadge();
      },
    });
  } catch {
    updateOfflineBadge();
  }
}

// --- Boot Application ---
async function boot(): Promise<void> {
  renderPresets();
  renderFlagsList();
  renderHkoConditions(getInstantCachedHko());
  initMapController();
  bindEvents();
  initPwa();

  try {
    const manifestRes = await fetch(new URL('./data/corridors.json', document.baseURI));
    if (manifestRes.ok) {
      const manifest = (await manifestRes.json()) as CorridorsManifest;
      corridorsList = manifest.corridors ?? [];
      renderCorridorSelect();
      const initial = corridorsList[0];
      if (initial) {
        await loadCorridor(initial);
        return;
      }
    }
  } catch (err) {
    console.warn('[NightLoop] Could not load corridors.json, falling back to Castle Peak Rd:', err);
  }

  // Fallback single-corridor load if manifest missing
  await loadCorridor({
    id: 'castle-peak-rd',
    fileSlug: 'castle-peak',
    name: 'Castle Peak Road (Tsuen Wan ↔ Tuen Mun)',
    shortName: 'Castle Peak Rd',
    region: 'New Territories West',
    defaultCenter: [114.042, 22.371],
    defaultZoom: 12.6,
    hkoStations: ['Tsuen Wan Shing Mun Valley', 'Tsuen Wan Ho Koon', 'Tuen Mun'],
    graphUrl: './data/corridor-castle-peak.graph.json',
    lampsUrl: './data/lamps-castle-peak.json',
    excavationsUrl: './data/excavations-castle-peak.geojson',
    poisUrl: './data/pois-castle-peak.geojson',
    presets: PRESET_ROUTES,
    sampleGpx: {
      title: 'Sample GPX: Tsuen Wan → Sham Tseng',
      points: [
        [114.1101, 22.3688],
        [114.1028, 22.3708],
        [114.0938, 22.3715],
        [114.0842, 22.3698],
        [114.0752, 22.3684],
        [114.0672, 22.3676],
        [114.0601, 22.3668],
      ],
    },
    stats: {
      totalFootpathKm: 482.2,
      wellLitPct: 59.8,
      lampPostCount: 9149,
      bailoutPoiCount: 161,
    },
  });
}

void boot();
