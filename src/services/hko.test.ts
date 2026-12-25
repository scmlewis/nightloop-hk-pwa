// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { classifyNightComfort, computeDewPoint, getInstantCachedHko } from './hko';

describe('HKO night weather math & fallback', () => {
  it('computes accurate Magnus Dew Point for HK night conditions', () => {
    // 20°C @ 70% RH -> ~14.4°C dew point
    expect(computeDewPoint(20, 70)).toBeCloseTo(14.4, 0);
    // 28°C @ 90% RH (classic HK summer night) -> ~26.2°C dew point
    expect(computeDewPoint(28, 90)).toBeCloseTo(26.2, 0);
  });

  it('classifies HK night running thermal comfort tiers', () => {
    expect(classifyNightComfort(12.5).comfortLabel).toBe('Crisp');
    expect(classifyNightComfort(16.0).comfortLabel).toBe('Comfortable');
    expect(classifyNightComfort(20.0).comfortLabel).toBe('Humid');
    expect(classifyNightComfort(23.0).comfortLabel).toBe('Muggy');
    expect(classifyNightComfort(25.5).comfortLabel).toBe('Oppressive');
  });

  it('returns instant bundled HKO snapshot honoring corridor preferred stations', () => {
    const shaTin = getInstantCachedHko(['Sha Tin', 'Tai Po']);
    expect(shaTin.source).toBe('offline-snapshot');
    expect(shaTin.stationName).toBe('Sha Tin');
    expect(shaTin.tempC).toBeGreaterThan(0);
    expect(shaTin.humidityPct).toBeGreaterThan(0);

    const kowloon = getInstantCachedHko(['Kai Tak Runway Park', 'Kwun Tong']);
    expect(kowloon.stationName).toBe('Kai Tak Runway Park');
  });
});
