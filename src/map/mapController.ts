import type { FieldFlag, RouteAnalysisResult, RouteWaypoint } from '../types';

export interface MapOverlayVisibility {
  lamps: boolean;
  darkGaps: boolean;
  excavations: boolean;
  expresswayLamps: boolean;
  pois: boolean;
}

const EMPTY_FC: GeoJSON.FeatureCollection = {
  type: 'FeatureCollection',
  features: [],
};

const TILE_SIZE = 256;
const MIN_ZOOM = 10.5;
const MAX_ZOOM = 17.5;

interface TileEntry {
  img: HTMLImageElement;
  loaded: boolean;
  failed: boolean;
}

interface HitTarget {
  x: number;
  y: number;
  lon: number;
  lat: number;
  html: string;
}

function lngLatToWorld(lon: number, lat: number, zoom: number): [number, number] {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const clamped = Math.max(-0.9999, Math.min(0.9999, sinLat));
  const y = (0.5 - Math.log((1 + clamped) / (1 - clamped)) / (4 * Math.PI)) * scale;
  return [x, y];
}

function worldToLngLat(wx: number, wy: number, zoom: number): [number, number] {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const lon = (wx / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * wy) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return [lon, lat];
}

/**
 * Zero-WebGL, Zero-Blob-Worker Slippy-Tile + 60fps HTML5 Canvas Night Map.
 * Works identically across desktop browsers, mobile PWAs, and sandboxed/proxied preview panes.
 */
export class NightMapController {
  private container: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private popupEl: HTMLDivElement;

  private center: [number, number] = [114.084, 22.369];
  private zoom = 13.0;
  private rafScheduled = false;

  // Tile cache (max ~400 tiles); try direct Esri <img> tiles first (zero CORS needed), fallback to /__tiles relay
  private tileCache = new Map<string, TileEntry>();
  private useRelayTiles = false;

  // Data state
  private lamps: [number, number, string, number][] = [];
  private darkGaps: GeoJSON.FeatureCollection = EMPTY_FC;
  private excavations: GeoJSON.FeatureCollection = EMPTY_FC;
  private pois: GeoJSON.FeatureCollection = EMPTY_FC;
  private analysis: RouteAnalysisResult | null = null;
  private waypoints: RouteWaypoint[] = [];
  private flags: FieldFlag[] = [];
  private vis: MapOverlayVisibility = {
    lamps: true,
    darkGaps: true,
    excavations: true,
    expresswayLamps: false,
    pois: false,
  };
  private gps: [number, number] | null = null;
  private hitTargets: HitTarget[] = [];
  private activePopupCoord: [number, number] | null = null;

  constructor(containerId: string, onMapClick: (lon: number, lat: number) => void) {
    const el = document.getElementById(containerId);
    if (!el) throw new Error(`Map container #${containerId} not found`);
    this.container = el;
    this.container.innerHTML = '';
    this.container.style.position = 'relative';
    this.container.style.overflow = 'hidden';
    this.container.style.background = '#090d12';

    // Canvas element
    const canvas = document.createElement('canvas');
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.touchAction = 'none';
    canvas.style.cursor = 'grab';
    this.container.appendChild(canvas);
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.ctx = ctx;

    // Dark Zoom Controls (+ / -)
    const ctrlWrap = document.createElement('div');
    ctrlWrap.className = 'nl-zoom-controls';
    ctrlWrap.style.cssText =
      'position:absolute;top:14px;right:14px;z-index:11;display:flex;flex-direction:column;' +
      'background:rgba(18,23,32,0.9);border:1px solid rgba(255,255,255,0.16);border-radius:8px;' +
      'overflow:hidden;box-shadow:0 6px 18px rgba(0,0,0,0.5);';
    const mkBtn = (label: string, title: string, delta: number) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.title = title;
      b.setAttribute('aria-label', title);
      b.style.cssText =
        'width:32px;height:32px;border:0;background:transparent;color:#EEF2F6;font-size:17px;' +
        'font-weight:600;cursor:pointer;display:grid;place-items:center;';
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.zoom + delta));
        this.requestRender();
      });
      return b;
    };
    const btnIn = mkBtn('+', 'Zoom in', 0.8);
    btnIn.style.borderBottom = '1px solid rgba(255,255,255,0.1)';
    const btnOut = mkBtn('−', 'Zoom out', -0.8);
    ctrlWrap.append(btnIn, btnOut);
    this.container.appendChild(ctrlWrap);

    // Compact dark attribution pill
    const attrib = document.createElement('div');
    attrib.style.cssText =
      'position:absolute;right:14px;bottom:10px;z-index:8;padding:3px 8px;border-radius:6px;' +
      'background:rgba(11,14,18,0.82);border:1px solid rgba(255,255,255,0.08);' +
      'color:#6C7A8E;font-size:10.5px;pointer-events:auto;';
    attrib.textContent = '© Esri, OSM | HK Data: HyD, LandsD CSDI, HKO';
    this.container.appendChild(attrib);

    // Interactive dark popup overlay
    const popupEl = document.createElement('div');
    popupEl.hidden = true;
    popupEl.style.cssText =
      'position:absolute;z-index:15;max-width:250px;padding:10px 12px;border-radius:8px;' +
      'background:rgba(18,23,32,0.96);color:#EEF2F6;border:1px solid rgba(255,255,255,0.16);' +
      'box-shadow:0 10px 28px rgba(0,0,0,0.65);font-size:12px;line-height:1.4;transform:translate(-50%, calc(-100% - 14px));';
    this.container.appendChild(popupEl);
    this.popupEl = popupEl;

    this.resizeCanvas();
    const ro = new ResizeObserver(() => this.resizeCanvas());
    ro.observe(this.container);

    this.bindInteractions(onMapClick);
    this.requestRender();
  }

  private resizeCanvas(): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);
    this.requestRender();
  }

  private bindInteractions(onMapClick: (lon: number, lat: number) => void): void {
    const pointers = new Map<number, { x: number; y: number }>();
    let dragging = false;
    let moved = false;
    let lastX = 0;
    let lastY = 0;
    let lastPinchDist = 0;

    this.canvas.addEventListener('pointerdown', (e) => {
      this.canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) {
        dragging = true;
        moved = false;
        lastX = e.clientX;
        lastY = e.clientY;
        this.canvas.style.cursor = 'grabbing';
      } else if (pointers.size === 2) {
        const pts = Array.from(pointers.values());
        lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      }
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (pointers.has(e.pointerId)) {
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (pointers.size === 2) {
        const pts = Array.from(pointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (lastPinchDist > 10 && dist > 10) {
          const factor = dist / lastPinchDist;
          this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.zoom + Math.log2(factor)));
          lastPinchDist = dist;
          moved = true;
          this.requestRender();
        }
        return;
      }

      if (!dragging) {
        // Hover cursor over interactive pins
        const rect = this.canvas.getBoundingClientRect();
        const hit = this.findHitTarget(e.clientX - rect.left, e.clientY - rect.top);
        this.canvas.style.cursor = hit ? 'pointer' : 'grab';
        return;
      }

      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      if (Math.hypot(dx, dy) > 4) moved = true;
      lastX = e.clientX;
      lastY = e.clientY;

      const [cwx, cwy] = lngLatToWorld(this.center[0], this.center[1], this.zoom);
      this.center = worldToLngLat(cwx - dx, cwy - dy, this.zoom);
      this.requestRender();
    });

    const endPointer = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) lastPinchDist = 0;
      if (pointers.size === 0 && dragging) {
        dragging = false;
        this.canvas.style.cursor = 'grab';
        if (!moved) {
          const rect = this.canvas.getBoundingClientRect();
          const px = e.clientX - rect.left;
          const py = e.clientY - rect.top;
          const hit = this.findHitTarget(px, py);
          if (hit) {
            this.showPopup(hit.lon, hit.lat, hit.html);
          } else {
            this.hidePopup();
            const [lon, lat] = this.screenToLngLat(px, py);
            onMapClick(lon, lat);
          }
        }
      }
    };

    this.canvas.addEventListener('pointerup', endPointer);
    this.canvas.addEventListener('pointercancel', endPointer);

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const before = this.screenToLngLat(mx, my);
        const delta = e.deltaY < 0 ? 0.45 : -0.45;
        this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.zoom + delta));
        // Keep cursor anchor fixed during wheel zoom
        const [bwx, bwy] = lngLatToWorld(before[0], before[1], this.zoom);
        const w = this.container.clientWidth;
        const h = this.container.clientHeight;
        this.center = worldToLngLat(bwx - (mx - w / 2), bwy - (my - h / 2), this.zoom);
        this.requestRender();
      },
      { passive: false }
    );
  }

  private findHitTarget(px: number, py: number): HitTarget | null {
    for (let i = this.hitTargets.length - 1; i >= 0; i--) {
      const t = this.hitTargets[i];
      if (Math.hypot(t.x - px, t.y - py) <= 13) return t;
    }
    return null;
  }

  private showPopup(lon: number, lat: number, html: string): void {
    this.activePopupCoord = [lon, lat];
    this.popupEl.innerHTML =
      `<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;">` +
      `<div>${html}</div>` +
      `<button type="button" aria-label="Close" style="border:0;background:transparent;color:#9AA7B8;cursor:pointer;font-size:13px;padding:0 2px;">✕</button>` +
      `</div>`;
    this.popupEl.querySelector('button')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.hidePopup();
    });
    this.popupEl.hidden = false;
    this.positionPopup();
  }

  private hidePopup(): void {
    this.activePopupCoord = null;
    this.popupEl.hidden = true;
  }

  private positionPopup(): void {
    if (!this.activePopupCoord || this.popupEl.hidden) return;
    const [sx, sy] = this.lngLatToScreen(this.activePopupCoord[0], this.activePopupCoord[1]);
    this.popupEl.style.left = `${sx}px`;
    this.popupEl.style.top = `${sy}px`;
  }

  private lngLatToScreen(lon: number, lat: number): [number, number] {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const [cwx, cwy] = lngLatToWorld(this.center[0], this.center[1], this.zoom);
    const [wx, wy] = lngLatToWorld(lon, lat, this.zoom);
    return [w / 2 + (wx - cwx), h / 2 + (wy - cwy)];
  }

  private screenToLngLat(px: number, py: number): [number, number] {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const [cwx, cwy] = lngLatToWorld(this.center[0], this.center[1], this.zoom);
    return worldToLngLat(cwx + (px - w / 2), cwy + (py - h / 2), this.zoom);
  }

  private getTileUrl(layer: 'base' | 'ref', z: number, y: number, x: number, direct: boolean): string {
    if (!direct && this.useRelayTiles) {
      return new URL(`./__tiles/${layer}/${z}/${y}/${x}`, document.baseURI).href;
    }
    const service = layer === 'base' ? 'World_Dark_Gray_Base' : 'World_Dark_Gray_Reference';
    return `https://services.arcgisonline.com/arcgis/rest/services/Canvas/${service}/MapServer/tile/${z}/${y}/${x}`;
  }

  private requestTile(layer: 'base' | 'ref', z: number, y: number, x: number): TileEntry {
    const key = `${layer}/${z}/${y}/${x}`;
    const existing = this.tileCache.get(key);
    if (existing) return existing;

    const img = new Image();
    const entry: TileEntry = { img, loaded: false, failed: false };
    let usingRelay = this.useRelayTiles;
    let triedFallback = false;

    img.onload = () => {
      entry.loaded = true;
      this.requestRender();
    };
    img.onerror = () => {
      if (!triedFallback) {
        triedFallback = true;
        usingRelay = !usingRelay;
        this.useRelayTiles = usingRelay;
        img.src = this.getTileUrl(layer, z, y, x, !usingRelay);
      } else {
        entry.failed = true;
      }
    };
    img.src = this.getTileUrl(layer, z, y, x, !usingRelay);

    if (this.tileCache.size > 420) {
      const oldest = this.tileCache.keys().next().value;
      if (oldest) this.tileCache.delete(oldest);
    }
    this.tileCache.set(key, entry);
    return entry;
  }

  private requestRender(): void {
    if (this.rafScheduled) return;
    this.rafScheduled = true;
    requestAnimationFrame(() => {
      this.rafScheduled = false;
      this.render();
    });
  }

  private drawTileLayer(layer: 'base' | 'ref', alpha: number): void {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const tz = Math.max(10, Math.min(16, Math.round(this.zoom)));
    const tileScale = Math.pow(2, this.zoom - tz);
    const drawnSize = TILE_SIZE * tileScale;

    const [cwx, cwy] = lngLatToWorld(this.center[0], this.center[1], tz);
    const minTileX = Math.floor((cwx - w / (2 * tileScale)) / TILE_SIZE);
    const maxTileX = Math.floor((cwx + w / (2 * tileScale)) / TILE_SIZE);
    const minTileY = Math.floor((cwy - h / (2 * tileScale)) / TILE_SIZE);
    const maxTileY = Math.floor((cwy + h / (2 * tileScale)) / TILE_SIZE);
    const maxIndex = Math.pow(2, tz) - 1;

    this.ctx.save();
    this.ctx.globalAlpha = alpha;
    for (let tx = minTileX; tx <= maxTileX; tx++) {
      if (tx < 0 || tx > maxIndex) continue;
      for (let ty = minTileY; ty <= maxTileY; ty++) {
        if (ty < 0 || ty > maxIndex) continue;
        const entry = this.requestTile(layer, tz, ty, tx);
        if (entry.loaded) {
          const sx = w / 2 + (tx * TILE_SIZE - cwx) * tileScale;
          const sy = h / 2 + (ty * TILE_SIZE - cwy) * tileScale;
          this.ctx.drawImage(entry.img, Math.floor(sx), Math.floor(sy), Math.ceil(drawnSize) + 1, Math.ceil(drawnSize) + 1);
        }
      }
    }
    this.ctx.restore();
  }

  private render(): void {
    const ctx = this.ctx;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w < 2 || h < 2) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#090D12';
    ctx.fillRect(0, 0, w, h);

    // 1. Esri World Dark Gray Base + Reference labels
    this.drawTileLayer('base', 0.92);
    this.drawTileLayer('ref', 0.78);

    // 2. Corridor-wide dark gaps (>35m unlit footpaths)
    if (this.vis.darkGaps && this.darkGaps.features.length > 0) {
      ctx.save();
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.36)';
      ctx.lineWidth = this.zoom >= 14.5 ? 2.6 : 1.4;
      ctx.beginPath();
      for (const f of this.darkGaps.features) {
        if (f.geometry.type !== 'LineString') continue;
        const coords = f.geometry.coordinates;
        for (let i = 0; i < coords.length; i++) {
          const [sx, sy] = this.lngLatToScreen(coords[i][0], coords[i][1]);
          if (i === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // 3. HyD streetlamps (warm sodium-amber glow + bright zoomed core)
    if (this.vis.lamps || this.vis.expresswayLamps) {
      const glowR = Math.max(2.2, Math.min(10, (this.zoom - 10) * 1.65));
      const coreR = this.zoom >= 13.8 ? Math.min(2.6, (this.zoom - 13) * 0.7) : 0;

      ctx.save();
      // Soft amber glow pass
      if (this.vis.lamps) {
        ctx.fillStyle = 'rgba(245, 166, 35, 0.28)';
        ctx.beginPath();
        for (let i = 0; i < this.lamps.length; i++) {
          const l = this.lamps[i];
          if (l[3] === 1) continue;
          const [sx, sy] = this.lngLatToScreen(l[0], l[1]);
          if (sx < -12 || sy < -12 || sx > w + 12 || sy > h + 12) continue;
          ctx.moveTo(sx + glowR, sy);
          ctx.arc(sx, sy, glowR, 0, Math.PI * 2);
        }
        ctx.fill();

        if (coreR > 0) {
          ctx.fillStyle = 'rgba(255, 243, 196, 0.85)';
          ctx.beginPath();
          for (let i = 0; i < this.lamps.length; i++) {
            const l = this.lamps[i];
            if (l[3] === 1) continue;
            const [sx, sy] = this.lngLatToScreen(l[0], l[1]);
            if (sx < -6 || sy < -6 || sx > w + 6 || sy > h + 6) continue;
            ctx.moveTo(sx + coreR, sy);
            ctx.arc(sx, sy, coreR, 0, Math.PI * 2);
          }
          ctx.fill();
        }
      }

      // Optional filtered expressway lamps
      if (this.vis.expresswayLamps) {
        ctx.fillStyle = 'rgba(100, 116, 139, 0.6)';
        ctx.beginPath();
        for (let i = 0; i < this.lamps.length; i++) {
          const l = this.lamps[i];
          if (l[3] !== 1) continue;
          const [sx, sy] = this.lngLatToScreen(l[0], l[1]);
          if (sx < -8 || sy < -8 || sx > w + 8 || sy > h + 8) continue;
          ctx.moveTo(sx + 2.4, sy);
          ctx.arc(sx, sy, 2.4, 0, Math.PI * 2);
        }
        ctx.fill();
      }
      ctx.restore();
    }

    this.hitTargets = [];

    // 4. Active Scored Route (casing + color-coded tiers)
    if (this.analysis && this.analysis.segmentsGeoJSON.features.length > 0) {
      const segs = this.analysis.segmentsGeoJSON.features;
      const lineW = this.zoom >= 14.5 ? 5.8 : 4.2;

      // Dark casing
      ctx.save();
      ctx.strokeStyle = 'rgba(9, 12, 16, 0.9)';
      ctx.lineWidth = lineW + 3.4;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (const seg of segs) {
        const coords = seg.geometry.coordinates;
        for (let i = 0; i < coords.length; i++) {
          const [sx, sy] = this.lngLatToScreen(coords[i][0], coords[i][1]);
          if (i === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        }
      }
      ctx.stroke();

      // Colored segments by tier
      const tierColors: Record<string, string> = {
        lit: '#F5A623',
        promenade: '#2DD4BF',
        caution: '#EAB308',
        dark: '#F43F5E',
      };
      ctx.lineWidth = lineW;
      for (const tier of ['lit', 'caution', 'promenade', 'dark']) {
        ctx.strokeStyle = tierColors[tier];
        ctx.beginPath();
        for (const seg of segs) {
          if (seg.properties.tier !== tier) continue;
          const coords = seg.geometry.coordinates;
          for (let i = 0; i < coords.length; i++) {
            const [sx, sy] = this.lngLatToScreen(coords[i][0], coords[i][1]);
            if (i === 0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
          }
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // 5. HyD Excavations
    if (this.vis.excavations) {
      for (const f of this.excavations.features) {
        if (f.geometry.type !== 'Point') continue;
        const [lon, lat] = f.geometry.coordinates;
        const [sx, sy] = this.lngLatToScreen(lon, lat);
        if (sx < -16 || sy < -16 || sx > w + 16 || sy > h + 16) continue;
        const p = (f.properties ?? {}) as Record<string, string>;
        const active = p.status === 'active';
        ctx.fillStyle = active ? '#FB923C' : '#94A3B8';
        ctx.strokeStyle = '#0B0E12';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(sx, sy, active ? 6.5 : 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        this.hitTargets.push({
          x: sx,
          y: sy,
          lon,
          lat,
          html:
            `<strong>HyD Excavation (${active ? 'Active' : 'Scheduled'})</strong><br/>` +
            `<span>${p.purpose || 'Roadworks'}</span><br/>` +
            `<span style="color:#9AA7B8;font-family:monospace;font-size:11px">Permit ${p.plan_id} · ${p.start_date}–${p.end_date}</span>`,
        });
      }
    }

    // 5b. Bailout POIs (MTR, FEHD Public Toilets, LCSD Water Dispensers)
    if (this.vis.pois && this.pois.features.length > 0) {
      for (const f of this.pois.features) {
        if (f.geometry.type !== 'Point') continue;
        const [lon, lat] = f.geometry.coordinates;
        const [sx, sy] = this.lngLatToScreen(lon, lat);
        if (sx < -16 || sy < -16 || sx > w + 16 || sy > h + 16) continue;
        const p = (f.properties ?? {}) as { kind?: string; name?: string; detail?: string; is24h?: boolean };
        const kind = p.kind || 'toilet';

        if (kind === 'mtr') {
          ctx.fillStyle = '#A78BFA';
          ctx.strokeStyle = '#0B0E12';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.roundRect(sx - 7, sy - 7, 14, 14, 3);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#0B0E12';
          ctx.font = '700 9px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('M', sx, sy + 0.5);
        } else if (kind === 'water') {
          ctx.fillStyle = '#38BDF8';
          ctx.strokeStyle = '#0B0E12';
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(sx, sy, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fillStyle = '#34D399';
          ctx.strokeStyle = '#0B0E12';
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(sx, sy, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }

        const badge =
          kind === 'mtr' ? 'MTR Bailout' : kind === 'water' ? 'LCSD Water' : 'FEHD Toilet';
        this.hitTargets.push({
          x: sx,
          y: sy,
          lon,
          lat,
          html:
            `<strong>${badge}${p.is24h ? ' · 24h' : ''}</strong><br/>` +
            `<span>${p.name || ''}</span><br/>` +
            `<span style="color:#9AA7B8;font-size:11px">${p.detail || ''}</span>`,
        });
      }
    }

    // 6. Route Dark-Gap & Excavation Hazard Markers
    if (this.analysis) {
      for (const hz of this.analysis.hazards) {
        const [sx, sy] = this.lngLatToScreen(hz.lon, hz.lat);
        if (sx < -16 || sy < -16 || sx > w + 16 || sy > h + 16) continue;
        ctx.fillStyle = hz.kind === 'excavation' ? '#FB923C' : '#F43F5E';
        ctx.strokeStyle = '#FFF1F2';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(sx, sy, 6.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        this.hitTargets.push({
          x: sx,
          y: sy,
          lon: hz.lon,
          lat: hz.lat,
          html:
            `<strong>${hz.label}</strong><br/>` +
            `<span>${hz.detail}</span><br/>` +
            `<span style="color:#9AA7B8;font-family:monospace;font-size:11px">At ${hz.kmMarker.toFixed(2)} km</span>`,
        });
      }
    }

    // 7. Runner Field Lamp Flags
    for (const fl of this.flags) {
      const [sx, sy] = this.lngLatToScreen(fl.lon, fl.lat);
      if (sx < -16 || sy < -16 || sx > w + 16 || sy > h + 16) continue;
      ctx.fillStyle = fl.issueType === 'actually_lit' ? '#2DD4BF' : '#FACC15';
      ctx.strokeStyle = '#0B0E12';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sx, sy, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      this.hitTargets.push({
        x: sx,
        y: sy,
        lon: fl.lon,
        lat: fl.lat,
        html:
          `<strong>Runner Field Note</strong><br/>` +
          `<span>${fl.note || fl.issueType}</span><br/>` +
          `<span style="color:#9AA7B8;font-size:11px">Saved locally</span>`,
      });
    }

    // 8. Waypoint Pins (S, 1, 2, F)
    this.waypoints.forEach((wp, idx) => {
      const [sx, sy] = this.lngLatToScreen(wp.lon, wp.lat);
      const code = idx === 0 ? 'S' : idx === this.waypoints.length - 1 ? 'F' : String(idx);
      ctx.fillStyle = '#0B0E12';
      ctx.strokeStyle = '#F5A623';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(sx, sy, 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#FEF3C7';
      ctx.font = '700 11px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(code, sx, sy + 0.5);
    });

    // 9. Live GPS Marker
    if (this.gps) {
      const [sx, sy] = this.lngLatToScreen(this.gps[0], this.gps[1]);
      ctx.fillStyle = 'rgba(45, 212, 191, 0.25)';
      ctx.beginPath();
      ctx.arc(sx, sy, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#2DD4BF';
      ctx.strokeStyle = '#0B0E12';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(sx, sy, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    ctx.restore();
    this.positionPopup();
  }

  async setLampData(lampsCompact: [number, number, string, number][]): Promise<void> {
    this.lamps = lampsCompact;
    this.requestRender();
  }

  async setCorridorDarkGaps(fc: GeoJSON.FeatureCollection): Promise<void> {
    this.darkGaps = fc;
    this.requestRender();
  }

  async setExcavations(fc: GeoJSON.FeatureCollection): Promise<void> {
    this.excavations = fc;
    this.requestRender();
  }

  async setPois(fc: GeoJSON.FeatureCollection): Promise<void> {
    this.pois = fc;
    this.requestRender();
  }

  setView(center: [number, number], zoom: number): void {
    this.center = center;
    this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
    this.hidePopup();
    this.requestRender();
  }

  async setRouteAnalysis(analysis: RouteAnalysisResult | null, fit = true): Promise<void> {
    this.analysis = analysis;
    if (fit && analysis && analysis.trackCoords.length >= 2) {
      this.fitCoords(analysis.trackCoords);
    }
    this.requestRender();
  }

  private fitCoords(coords: [number, number][]): void {
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const [lon, lat] of coords) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }

    const isMobile = window.innerWidth <= 860;
    const panel = document.getElementById('control-panel');
    const mobileSheetH =
      isMobile && panel && !panel.classList.contains('is-collapsed')
        ? Math.min(panel.clientHeight || 360, this.container.clientHeight * 0.56)
        : 0;

    const topPad = isMobile ? 110 : 96;
    const bottomPad = mobileSheetH > 0 ? mobileSheetH + 24 : 72;
    const w = Math.max(200, this.container.clientWidth - 88);
    const h = Math.max(150, this.container.clientHeight - topPad - bottomPad);

    const [x1, y1] = lngLatToWorld(minLon, maxLat, 0);
    const [x2, y2] = lngLatToWorld(maxLon, minLat, 0);
    const spanX = Math.max(1e-6, Math.abs(x2 - x1));
    const spanY = Math.max(1e-6, Math.abs(y2 - y1));
    const zoomX = Math.log2(w / spanX);
    const zoomY = Math.log2(h / spanY);
    this.zoom = Math.max(MIN_ZOOM, Math.min(15.2, Math.min(zoomX, zoomY)));

    const midLon = (minLon + maxLon) / 2;
    const midLat = (minLat + maxLat) / 2;
    if (mobileSheetH > 0) {
      // Shift center downward in world pixels so the route sits cleanly in the visible upper map band
      const shiftPx = (bottomPad - topPad) / 2;
      const [cwx, cwy] = lngLatToWorld(midLon, midLat, this.zoom);
      this.center = worldToLngLat(cwx, cwy + shiftPx, this.zoom);
    } else {
      this.center = [midLon, midLat];
    }
  }

  async setWaypoints(waypoints: RouteWaypoint[]): Promise<void> {
    this.waypoints = waypoints;
    this.requestRender();
  }

  async setFieldFlags(flags: FieldFlag[]): Promise<void> {
    this.flags = flags;
    this.requestRender();
  }

  async setOverlayVisibility(vis: MapOverlayVisibility): Promise<void> {
    this.vis = vis;
    this.requestRender();
  }

  focusPoint(lon: number, lat: number, zoom = 15.8): void {
    this.center = [lon, lat];
    this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
    this.requestRender();
  }

  setGpsPosition(lon: number | null, lat: number | null): void {
    this.gps = lon !== null && lat !== null ? [lon, lat] : null;
    this.requestRender();
  }
}
