// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { buildGpxExport, parseGpxXml } from './gpx';
import type { RouteAnalysisResult } from '../types';

describe('GPX parser and exporter', () => {
  it('parses standard GPX 1.1 trkpt tracks', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <gpx version="1.1">
        <trk>
          <name>Castle Peak Night Tempo</name>
          <trkseg>
            <trkpt lat="22.3688" lon="114.1101" />
            <trkpt lat="22.3684" lon="114.0752" />
            <trkpt lat="22.3668" lon="114.0601" />
          </trkseg>
        </trk>
      </gpx>`;
    const parsed = parseGpxXml(xml);
    expect(parsed.name).toBe('Castle Peak Night Tempo');
    expect(parsed.points).toHaveLength(3);
    expect(parsed.points[0]).toEqual([114.1101, 22.3688]);
  });

  it('falls back to rtept when trkpt is absent', () => {
    const xml = `<gpx><rte><name>Route Mode</name><rtept lat="22.28" lon="114.16"/><rtept lat="22.29" lon="114.20"/></rte></gpx>`;
    const parsed = parseGpxXml(xml);
    expect(parsed.name).toBe('Route Mode');
    expect(parsed.points).toHaveLength(2);
  });

  it('rejects empty or invalid GPX files', () => {
    expect(() => parseGpxXml('<gpx><trk><trkseg><trkpt lat="22.3" lon="114.1"/></trkseg></trk></gpx>')).toThrow(
      /fewer than 2/i
    );
  });

  it('exports valid GPX 1.1 with escaped hazard waypoints and round-trips through parseGpxXml', () => {
    const analysis: RouteAnalysisResult = {
      mode: 'route',
      title: 'Tsuen Wan & Sham Tseng',
      totalDistanceM: 6780,
      overallScore: 92,
      lightingPct: 91,
      continuityPct: 92,
      wellLitMeters: 6150,
      promenadeMeters: 1200,
      darkGapMeters: 120,
      stairCount: 2,
      crossingCount: 10,
      excavationCount: 1,
      lampCountEstimate: 210,
      segmentsGeoJSON: { type: 'FeatureCollection', features: [] },
      hazards: [
        {
          kind: 'dark_gap',
          kmMarker: 2.4,
          lengthM: 85,
          lon: 114.08,
          lat: 22.369,
          label: 'Unlit Stretch (85 m)',
          detail: 'Castle Peak Rd <pinch>',
        },
      ],
      trackCoords: [
        [114.1101, 22.3688],
        [114.0752, 22.3684],
        [114.0601, 22.3668],
      ],
    };

    const gpx = buildGpxExport(analysis);
    expect(gpx).toContain('Tsuen Wan &amp; Sham Tseng');
    expect(gpx).toContain('<wpt lat="22.369000" lon="114.080000">');
    expect(gpx).toContain('&lt;pinch&gt;');

    const roundTrip = parseGpxXml(gpx);
    expect(roundTrip.points).toHaveLength(3);
    expect(roundTrip.name).toBe('Tsuen Wan & Sham Tseng');
  });
});
