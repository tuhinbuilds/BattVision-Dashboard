import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUNDLED_HARDWARE,
  BUNDLED_HARDWARE_RAW,
  gaugeRanges,
  isPackProbe,
  measurementSources,
  parseBackendHardwareConfig,
  sensorFitted,
  sensorSource,
} from '../config/hardware';
import { designHw } from './helpers';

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

  it('as built: T1-T4 are the DALY NTC probes, on the cell limits, placed on no group', () => {
    const probes = BUNDLED_HARDWARE.probes;
    expect(probes.map((p) => [p.id, p.packetKey])).toEqual([['T1', 'TEMP-01'], ['T2', 'TEMP-02'], ['T3', 'TEMP-03'], ['T4', 'TEMP-04']]);
    for (const p of probes) {
      expect(p.role).toBe('BMS_NTC');
      expect(p.label).toBe(`BMS probe ${p.id} (location not mapped)`);
      expect(p.threshold).toBe('cellOverTemperatureC');
      expect(p.nearestGroups).toEqual([]);
      expect(isPackProbe(p)).toBe(true);
    }
  });

  it('marks what is fitted: DALY and MPU6050 only; the other entries stay in the file', () => {
    const hw = BUNDLED_HARDWARE;
    expect(hw.sensors.filter((s) => s.fitted).map((s) => s.id)).toEqual(['DALY', 'MPU6050']);
    expect(hw.sensors.filter((s) => !s.fitted).map((s) => s.id).sort()).toEqual(['ACS758-50B', 'ADS1115', 'DS18B20', 'INA226']);
    expect(sensorFitted(hw, 'INA226')).toBe(false);
    expect(sensorFitted(hw, 'NOT-A-SENSOR')).toBe(false);
    expect(hw.sensors.find((s) => s.id === 'DALY')).toMatchObject({ bus: 'CAN', statusKey: 'BMS_CAN' });
    expect(hw.sensors.find((s) => s.id === 'ACS758-50B')!.statusKey).toBe('ACS758');
    expect(measurementSources(hw)).toEqual({ pack: 'DALY', groups: 'DALY', temperatures: 'DALY', currentCrossCheck: null });
    expect(sensorSource(hw, 'DALY')).toMatch(/^DALY · .*TJA1050.* · 1 Hz$/);
    // the load-bank values stay for a later build; the flag says it cannot be switched now
    expect(hw.loadBank.fitted).toBe(false);
    expect(hw.loadBank.fittedNote).toMatch(/NO_LOAD_HARDWARE/);
    expect(hw.loadBank.resistanceOhm).toBe(2.5);
    expect(hw.firmware).toEqual({ id: 'bv-can-imu-1.2', inRepository: false, loadCommandSupported: false });
  });

  it('describes the DALY CAN link, the wired pins and the shared Pi', () => {
    const hw = BUNDLED_HARDWARE;
    expect(hw.bms.interface).toMatch(/CAN/);
    expect(hw.bms.interface).toMatch(/250 kbit\/s/);
    expect(hw.bms.currentSign.verified).toBe(false);
    expect(hw.bms.currentSign.note).toMatch(/unverified/i);
    expect(hw.controller.gpio).toEqual({ can_tx: 17, can_rx: 18, i2c_sda: 8, i2c_scl: 9 });
    expect(Object.keys(hw.controller.gpioUnused)).toEqual(
      expect.arrayContaining(['onewire', 'load_mosfet_gate', 'buzzer', 'ws2812b', 'daly_uart_tx', 'daly_uart_rx'])
    );
    expect(hw.controller.gpioProvisional).toBe(false);
    expect(hw.edgeComputer).toMatchObject({ model: 'Raspberry Pi 4 Model B', ramGb: 4, hostname: 'sirapay', dashboardPort: 8090, shared: true });
    expect(hw.edgeComputer.os).toMatch(/Debian 13/);
  });

  it('carries the pack layout: two rows of six, a U-shaped series path', () => {
    const layout = BUNDLED_HARDWARE.packLayout!;
    expect(layout).not.toBeNull();
    expect([layout.rows, layout.cellsPerRow]).toEqual([2, 6]);
    expect(layout.rowOrder).toEqual([
      { id: 'back', position: 'away from the BMS' },
      { id: 'front', position: 'next to the BMS' },
    ]);
    expect(layout.groups).toEqual([
      { id: 'S1', row: 'back', side: 'right', columns: [4, 5, 6], terminal: 'B-' },
      { id: 'S2', row: 'back', side: 'left', columns: [1, 2, 3], terminal: null },
      { id: 'S3', row: 'front', side: 'left', columns: [1, 2, 3], terminal: null },
      { id: 'S4', row: 'front', side: 'right', columns: [4, 5, 6], terminal: 'B+' },
    ]);
    expect(layout.links.map((l) => [l.from, l.to, l.plate, l.balanceLead])).toEqual([
      ['S1', 'S2', 'bottom', 'B1'],
      ['S2', 'S3', 'top', 'B2'],
      ['S3', 'S4', 'bottom', 'B3'],
    ]);
    expect(layout.links[0].shape).toMatch(/full-length strip along the back row/i);
    expect(layout.links[1].shape).toMatch(/3 diagonal straps on the left half/i);
    expect(layout.links[2].shape).toMatch(/full-length strip along the front row/i);
    expect(layout.terminals.map((t) => [t.id, t.group, t.plate, t.position, t.end])).toEqual([
      ['B-', 'S1', 'top', 'right end', 'right'],
      ['B+', 'S4', 'top', 'right end', 'right'],
    ]);
    expect(layout.bmsSide).toBe('front');
    expect([BUNDLED_HARDWARE.pack.cellDiameterMm, BUNDLED_HARDWARE.pack.cellHeightMm]).toEqual([32, 70]);
    expect(layout.seriesPath).toEqual(['B-', 'S1', 'S2', 'S3', 'S4', 'B+']);
    expect(layout.pathShape).toBe('U');
    // every cell position is used exactly once, 3 cells (the parallel count) per group
    const cells = layout.groups.flatMap((g) => g.columns.map((c) => `${g.row}-${c}`));
    expect(new Set(cells).size).toBe(BUNDLED_HARDWARE.pack.cellCount);
    expect(layout.groups.every((g) => g.columns.length === BUNDLED_HARDWARE.pack.parallelCount)).toBe(true);
  });

  it('fitting the design again is a JSON-only change', () => {
    expect(designHw.sensors.every((s) => s.fitted)).toBe(true);
    expect(designHw.loadBank.fitted).toBe(true);
    expect(measurementSources(designHw)).toEqual({ pack: 'INA226', groups: 'ADS1115', temperatures: 'DS18B20', currentCrossCheck: 'ACS758-50B' });
    const byId = Object.fromEntries(designHw.probes.map((p) => [p.id, p]));
    expect([byId.T1.role, byId.T2.role, byId.T3.role, byId.T4.role]).toEqual(['CELL', 'CELL', 'LOAD_HEATSINK', 'AMBIENT']);
    expect(byId.T3.threshold).toBe('heatsinkOverTemperatureC');
    expect(isPackProbe(byId.T3)).toBe(false);
    expect(isPackProbe(byId.T4)).toBe(false);
  });

  it('reads a document written before the "fitted" flags as everything fitted, with no layout', () => {
    const raw = structuredClone(BUNDLED_HARDWARE_RAW) as Record<string, unknown> & typeof BUNDLED_HARDWARE_RAW;
    raw.sensors.forEach((s) => delete (s as Partial<typeof s>).fitted);
    delete (raw.load_bank as Partial<typeof raw.load_bank>).fitted;
    delete (raw as Record<string, unknown>).pack_layout;
    delete (raw.controller as Record<string, unknown>).gpio_unused;
    delete (raw.bms as Record<string, unknown>).current_sign;
    const hw = parseBackendHardwareConfig(raw)!;
    expect(hw).not.toBeNull();
    expect(hw.sensors.every((s) => s.fitted)).toBe(true);
    expect(hw.loadBank.fitted).toBe(true);
    expect(hw.packLayout).toBeNull();
    expect(hw.controller.gpioUnused).toEqual({});
    expect(hw.bms.currentSign.verified).toBe(true);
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
