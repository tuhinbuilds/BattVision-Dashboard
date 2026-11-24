import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUNDLED_HARDWARE,
  BUNDLED_HARDWARE_RAW,
  gaugeRanges,
  parseBackendHardwareConfig,
} from '../config/hardware';

describe('hardware config (single source of truth)', () => {
  it('derives the PRD v4 pack from the series and parallel counts', () => {
    const p = BUNDLED_HARDWARE.pack;
    expect(p.id).toBe('BV-PACK-4S3P');
    expect(p.topology).toBe('4S3P');
    expect(p.cellCount).toBe(12);
    expect(p.nominalVoltageV).toBe(12.8);
    expect(p.fullChargeVoltageV).toBe(14.6);
    expect(p.cutoffVoltageV).toBe(10);
    expect(p.capacityAh).toBe(18);
    expect(p.energyWh).toBe(230.4);
  });

  it('bundles exactly the shared JSON file the backend serves', () => {
    const onDisk = JSON.parse(readFileSync(resolve(__dirname, '../../shared/hardware.json'), 'utf8'));
    expect(BUNDLED_HARDWARE_RAW).toEqual(onDisk);
  });

  it('carries the corrected thresholds', () => {
    const t = BUNDLED_HARDWARE.thresholds;
    expect(t.cellOverVoltageV).toMatchObject({ warning: 3.65, critical: 3.7, direction: 'above' });
    expect(t.cellUnderVoltageV).toMatchObject({ warning: 2.8, critical: 2.6, direction: 'below' });
    expect(t.cellImbalanceMv).toMatchObject({ warning: 50, critical: 100 });
    expect(t.dischargeOverCurrentA).toMatchObject({ warning: 8, critical: 10 });
    expect(t.chargeOverCurrentA).toMatchObject({ warning: 6, critical: 7 });
    expect(t.cellOverTemperatureC).toMatchObject({ warning: 45, critical: 55 });
    expect(t.heatsinkOverTemperatureC).toMatchObject({ warning: 70, critical: 85 });
  });

  it('gives T3 the heatsink limits and the other probes the cell limits', () => {
    const byId = Object.fromEntries(BUNDLED_HARDWARE.probes.map((p) => [p.id, p]));
    expect(byId.T1.role).toBe('CELL');
    expect(byId.T2.role).toBe('CELL');
    expect(byId.T3.role).toBe('LOAD_HEATSINK');
    expect(byId.T4.role).toBe('AMBIENT');
    expect(byId.T3.threshold).toBe('heatsinkOverTemperatureC');
    expect(byId.T1.threshold).toBe('cellOverTemperatureC');
    expect(byId.T4.threshold).toBe('cellOverTemperatureC');
  });

  it('an 8S pack is only a config change', () => {
    const raw = structuredClone(BUNDLED_HARDWARE_RAW);
    raw.pack.series_count = 8;
    const hw = parseBackendHardwareConfig(raw);
    expect(hw?.origin).toBe('BACKEND');
    expect(hw?.pack.topology).toBe('8S3P');
    expect(hw?.pack.nominalVoltageV).toBe(25.6);
    expect(hw?.pack.cellCount).toBe(24);
  });

  it('rejects a response that is not the hardware document', () => {
    expect(parseBackendHardwareConfig(null)).toBeNull();
    expect(parseBackendHardwareConfig({ status: 'OK' })).toBeNull();
    expect(parseBackendHardwareConfig({ ...BUNDLED_HARDWARE_RAW, thresholds: {} })).toBeNull();
  });

  it('gauge limits come from the same thresholds as the rules', () => {
    const g = gaugeRanges(BUNDLED_HARDWARE);
    expect(g.cellVoltage.warning).toBe(3.65);
    expect(g.packVoltage.warning).toBe(14.6);
    expect(g.heatsinkTemperature.warning).toBe(70);
    expect(g.cellTemperature.warning).toBe(45);
  });
});
