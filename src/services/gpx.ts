import type { RouteAnalysisResult } from '../types';

export interface ParsedGpx {
  name: string;
  points: [number, number][]; // [lon, lat]
}

export function parseGpxXml(xmlText: string, fallbackName = 'Uploaded GPX'): ParsedGpx {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  const parseErr = doc.querySelector('parsererror');
  if (parseErr) {
    throw new Error('Invalid GPX XML file.');
  }

  const nameEl =
    doc.querySelector('trk > name') ??
    doc.querySelector('metadata > name') ??
    doc.querySelector('rte > name');
  const name = nameEl?.textContent?.trim() || fallbackName;

  let ptEls = Array.from(doc.querySelectorAll('trkpt'));
  if (ptEls.length < 2) {
    ptEls = Array.from(doc.querySelectorAll('rtept'));
  }

  const points: [number, number][] = [];
  for (const el of ptEls) {
    const lat = Number(el.getAttribute('lat'));
    const lon = Number(el.getAttribute('lon'));
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      points.push([lon, lat]);
    }
  }

  if (points.length < 2) {
    throw new Error('GPX file contains fewer than 2 valid track or route points.');
  }

  return { name, points };
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Export scored route to standard GPX 1.1 with dark-gap & excavation waypoints for watches */
export function buildGpxExport(analysis: RouteAnalysisResult): string {
  const nowIso = new Date().toISOString();
  const safeName = escapeXml(analysis.title);
  const desc = escapeXml(
    `NightLoop HK Score ${analysis.overallScore}/100 · ${(analysis.totalDistanceM / 1000).toFixed(2)} km · ${analysis.lightingPct}% well-lit · ${analysis.hazards.length} flagged hazards`
  );

  const wpts = analysis.hazards
    .map(
      (h) => `  <wpt lat="${h.lat.toFixed(6)}" lon="${h.lon.toFixed(6)}">
    <name>${escapeXml(`${h.kmMarker.toFixed(1)}km ${h.label}`)}</name>
    <desc>${escapeXml(h.detail)}</desc>
    <type>${h.kind}</type>
  </wpt>`
    )
    .join('\n');

  const trkpts = analysis.trackCoords
    .map(([lon, lat]) => `      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"></trkpt>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="NightLoop HK PWA" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${safeName}</name>
    <desc>${desc}</desc>
    <time>${nowIso}</time>
  </metadata>
${wpts}
  <trk>
    <name>${safeName}</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>
`;
}

export function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
