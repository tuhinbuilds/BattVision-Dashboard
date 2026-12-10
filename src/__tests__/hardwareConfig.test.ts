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

  it('carries the alert thresholds: levels, comparisons, clear margins and the BMS setting they sit under', () => {
    const t = BUNDLED_HARDWARE.thresholds;
    expect(t.cellOverVoltageV).toMatchObject({ warning: 3.6, critical: 3.62, ops: { WARNING: '>=', CRITICAL: '>=' }, direction: 'above', clearMargin: 0.05, bmsTrip: 'cell_over_voltage_v' });
    expect(t.cellOverVoltageChargingV).toMatchObject({ info: 3.6, warning: 3.67, critical: 3.7, bmsTrip: 'cell_over_voltage_v' });
    expect(t.cellUnderVoltageV).toMatchObject({ warning: 3.0, critical: 2.8, ops: { WARNING: '<=', CRITICAL: '<=' }, direction: 'below' });
    expect(t.packOverVoltageV).toMatchObject({ warning: 14.4, critical: 14.5, clearMargin: 0.2 });
    expect(t.packOverVoltageChargingV).toMatchObject({ info: 14.4, warning: 14.7, critical: 14.8, bmsTrip: 'pack_over_voltage_v' });
    expect(t.packUnderVoltageV).toMatchObject({ warning: 12.0, critical: 11.2 });
    expect(t.cellImbalanceMv).toMatchObject({ info: 20, warning: 50, critical: 100, ops: { CRITICAL: '>' }, clearMargin: 10 });
    expect(t.cellImbalanceLoadMv).toMatchObject({ info: 60, warning: 100, critical: 150 });
    expect(t.dischargeOverCurrentA).toMatchObject({ warning: 15, critical: 18, ops: { WARNING: '>', CRITICAL: '>=' }, debounce: 'current' });
    expect(t.chargeOverCurrentA).toMatchObject({ warning: 5, critical: 8, clearMargin: 0.5 });
    expect(t.cellOverTemperatureC).toMatchObject({ warning: 45, critical: 55, clearMargin: 3, debounce: 'temperature' });
    expect(t.chargeOverTemperatureC).toMatchObject({ warning: 40, critical: 45 });
    expect(t.chargeUnderTemperatureC).toMatchObject({ warning: 5, critical: 0, direction: 'below' });
    expect(t.temperatureSpreadC).toMatchObject({ warning: 5, critical: 10 });
    expect(t.temperatureRiseCPerMin).toMatchObject({ warning: 1, critical: null });
    expect(t.socLowPct).toMatchObject({ warning: 20, critical: 10, clearMargin: 2 });
    expect(t.socFullPct).toMatchObject({ info: 100 });
    expect(t.sohPct).toMatchObject({ info: 90, warning: 85, critical: 80 });
    expect(t.irRisePct).toMatchObject({ info: 15, warning: 25, critical: 50 });
    expect(t.esp32FrameAgeS).toMatchObject({ warning: 10, critical: 60 });
    expect(t.bmsFrameAgeS).toMatchObject({ warning: 10, critical: 60 });
    expect(t.vibrationRatio).toMatchObject({ warning: 2, debounce: 'vibration' });
    expect(t.heatsinkOverTemperatureC).toMatchObject({ warning: 70, critical: 85 });
  });

  it('carries the DALY protection settings, marked unverified, and the alert parameters', () => {
    const b = BUNDLED_HARDWARE.bmsProtection;
    expect(b.verified).toBe(false);
    expect(b.source).toMatch(/DALY app, verify/);
    expect(b.values).toEqual({
      cell_over_voltage_v: 3.65, cell_under_voltage_v: 2.5, pack_over_voltage_v: 14.6, pack_under_voltage_v: 10.0,
      charge_over_current_a: 10.0, discharge_over_current_a: 20.0, charge_under_temperature_c: 0.0,
      charge_over_temperature_c: 50.0, discharge_over_temperature_c: 60.0, cell_imbalance_mv: 300,
    });
    const a = BUNDLED_HARDWARE.alerts;
    expect(a.debounceS).toEqual({ default: 5, current: 10, temperature: 10, vibration: 10, links: 0 });
    expect(a).toMatchObject({ stateDeadBandA: 0.3, restCurrentA: 0.5, temperatureRiseWindowS: 120, smallCurrentBandA: [0.3, 0.5], smallCurrentHoldS: 600 });
    expect(a).toMatchObject({ postChargeSettleS: 1800, chargeEndFlags: ['CELL_OV_L1', 'CELL_OV_L2'], chargeEndMaxCellV: 3.67 });
  });

  it('every warning sits before the BMS trip it warns ahead of, except the charging over-voltage limits', () => {
    const vals = BUNDLED_HARDWARE.bmsProtection.values;
    for (const l of Object.values(BUNDLED_HARDWARE.thresholds)) {
      if (!l.bmsTrip || l.warning === null) continue;
      const trip = vals[l.bmsTrip];
      if (l.key.endsWith('_charging_v')) {
        // reaching the trip is the normal end of charge: warning (BMS slow) and critical (BMS did not cut off) sit above it
        expect(l.warning > trip && (l.critical ?? 0) > l.warning && (l.info ?? trip) <= trip, `${l.key} vs ${l.bmsTrip}`).toBe(true);
        continue;
      }
      expect(l.direction === 'above' ? l.warning < trip : l.warning > trip, `${l.key} vs ${l.bmsTrip}`).toBe(true);
    }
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
    expect(hw.bms.currentSign.convention).toBe('POSITIVE_CHARGE_NEGATIVE_DISCHARGE');
    expect(hw.bms.currentSign.conventionVersion).toBe(2);
    expect(hw.bms.currentSign.deviceContracts.find((c) => c.deviceId === 'bv-esp32s3-can-01')?.inputConvention).toBe('POSITIVE_CHARGE_NEGATIVE_DISCHARGE');
    expect(hw.bms.currentSign.deviceContracts.find((c) => c.deviceId === 'BV-ESP32-01')?.inputConvention).toBe('POSITIVE_DISCHARGE_NEGATIVE_CHARGE');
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
    expect(g.cellVoltage).toMatchObject({ warning: 3.6, critical: 3.62, max: 3.65 });
    expect(g.packVoltage).toMatchObject({ warning: 14.4, critical: 14.5, max: 14.6 });
    expect(g.heatsinkTemperature.warning).toBe(70);
    expect(g.cellTemperature.warning).toBe(45);
  });
});
