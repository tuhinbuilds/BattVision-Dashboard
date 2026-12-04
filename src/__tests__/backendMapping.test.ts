import { describe, expect, it } from 'vitest';
import { DASH, fmtM } from '../lib/format';
import { BackendTelemetryPayload, parseDiagnosticAlert, snapshotFromBackendPacket } from '../services/backendApiService';
import { toHistoryPoint } from '../services/snapshotBuilders';
import { hw, T0 } from './helpers';

const ctx = { receivedAt: T0, prevBmsLastFrameAt: null };
const base: BackendTelemetryPayload = {
  schema_version: '1.0',
  device_id: 'ESP32-TEST',
  sequence: 42,
  timestamp: new Date(T0).toISOString(),
  source: 'SERIAL_HARDWARE',
  pack_voltage: 13.21,
  pack_current: 5.12,
  power: null,
  state_of_charge: 76.5,
  temperatures: { 'TEMP-01': 30.5, 'TEMP-02': 31.25, 'TEMP-03': 54, 'TEMP-04': 26 },
  accelerometer: { x: 0.002, y: -0.001, z: 1.003 },
  gyroscope: { x: 0.1, y: 0, z: -0.1 },
  cell_voltages: [3.301, 3.305, 3.299, 3.305],
};

describe('backend packet -> snapshot', () => {
  it('maps a null V / I / T packet to null, never 0', () => {
    const s = snapshotFromBackendPacket(
      {
        ...base,
        pack_voltage: null,
        pack_current: null,
        state_of_charge: null,
        temperatures: { 'TEMP-01': null, 'TEMP-02': null, 'TEMP-03': null, 'TEMP-04': null },
        accelerometer: { x: null, y: null, z: null },
        gyroscope: { x: null, y: null, z: null },
        cell_voltages: null,
      },
      hw,
      ctx
    );
    const all = [
      s.packVoltage, s.packCurrent, s.power, s.soc, s.imbalanceMv, s.vibrationRmsG, s.acsCurrent,
      ...s.groupVoltages, ...s.temperatures, s.accel.x, s.accel.y, s.accel.z, s.gyro.x, s.gyro.y, s.gyro.z,
    ];
    for (const m of all) {
      expect(m.value).toBeNull();
      expect(m.provenance).toBe('UNAVAILABLE');
      expect(fmtM(m, 'V', 2)).toBe(DASH);
    }
    expect(s.provenance).toBe('UNAVAILABLE');

    const point = toHistoryPoint(s, hw, T0);
    expect(point.packVoltage).toBeNull();
    expect(point.packCurrent).toBeNull();
    expect(point.temperature).toBeNull();
    expect(point.temp3).toBeNull();
    expect(point.accZG).toBeNull();
    expect(s.imbalanceMv.value).toBeNull();
    expect(s.accel.z.value).toBeNull();
  });

  it('does not default a missing accel Z to 1 g or compute an RMS from partial axes', () => {
    const s = snapshotFromBackendPacket({ ...base, accelerometer: { x: 0.01, y: 0.01, z: null } }, hw, ctx);
    expect(s.accel.z.value).toBeNull();
    expect(s.accel.x.value).toBe(0.01);
    expect(s.vibrationRmsG.value).toBeNull();
  });

  it('does not fill a missing TEMP-03 with the mean of the others', () => {
    const s = snapshotFromBackendPacket(
      { ...base, temperatures: { 'TEMP-01': 30, 'TEMP-02': 32, 'TEMP-03': null, 'TEMP-04': 26 } },
      hw,
      ctx
    );
    expect(s.temperatures[2].value).toBeNull();
    const point = toHistoryPoint(s, hw, T0);
    expect(point.temp3).toBeNull();
    expect(point.temperature).toBeCloseTo((30 + 32 + 26) / 3, 1); // mean of the pack probes that have a value
  });

  it('real packets are MEASURED, SoC is ESTIMATED, derived power is V x I', () => {
    const s = snapshotFromBackendPacket(base, hw, ctx);
    expect(s.provenance).toBe('MEASURED');
    expect(s.packVoltage).toMatchObject({ value: 13.21, provenance: 'MEASURED', stale: false });
    // as built there is no INA226: the pack values are the DALY's own, read over CAN
    expect(s.packVoltage.source).toContain('DALY');
    expect(s.packVoltage.source).not.toContain('INA226');
    expect(s.soc.source).toContain('DALY current');
    expect(s.soc.provenance).toBe('ESTIMATED');
    expect(s.power.value).toBeCloseTo(13.21 * 5.12, 2);
    expect(s.imbalanceMv.value).toBe(6);
    expect(s.groupVoltages.map((g) => g.value)).toEqual([3.301, 3.305, 3.299, 3.305]);
    expect(s.sequence).toBe(42);
    expect(s.soh.value).toBeNull();
    expect(s.rulCycles.value).toBeNull();
  });

  it('packets from the backend simulated sender are labelled SIMULATED, not MEASURED', () => {
    const s = snapshotFromBackendPacket({ ...base, source: 'SIMULATION' }, hw, ctx);
    expect(s.provenance).toBe('SIMULATED');
    expect(s.packVoltage.provenance).toBe('SIMULATED');
    expect(s.soc.provenance).toBe('SIMULATED');
  });

  it('a wrong number of group voltages is unavailable, not padded', () => {
    const s = snapshotFromBackendPacket({ ...base, cell_voltages: [3.3, 3.3, 3.3, 3.3, 3.3, 3.3, 3.3, 3.3] }, hw, ctx);
    expect(s.groupVoltages).toHaveLength(4);
    expect(s.groupVoltages.every((g) => g.value === null)).toBe(true);
    expect(s.imbalanceMv.value).toBeNull();
  });

  it('non-finite numbers are treated as missing', () => {
    const s = snapshotFromBackendPacket({ ...base, pack_voltage: NaN, pack_current: Infinity }, hw, ctx);
    expect(s.packVoltage.value).toBeNull();
    expect(s.packCurrent.value).toBeNull();
    expect(s.power.value).toBeNull();
  });

  it('a 1970 device timestamp (ESP32 without a clock) falls back to the receive time', () => {
    const s = snapshotFromBackendPacket({ ...base, timestamp: '1970-01-01T00:00:05+00:00' }, hw, ctx);
    expect(s.at).toBe(T0);
  });

  it('reads the optional DALY block and marks the BMS link', () => {
    const none = snapshotFromBackendPacket(base, hw, ctx);
    expect(none.links.bms).toBe('DOWN');
    expect(none.bms.cellVoltages.every((c) => c.value === null)).toBe(true);
    const withBms = snapshotFromBackendPacket(
      { ...base, bms: { cell_voltages: [3.3, 3.31, 3.3, 3.3], soc: 77, chg_mos: true, dsg_mos: true, cycles: 12 } },
      hw,
      ctx
    );
    expect(withBms.links.bms).toBe('UP');
    expect(withBms.bms.cellVoltages[1].value).toBe(3.31);
    expect(withBms.bms.soc.value).toBe(77);
    expect(withBms.bms.lastFrameAt).toBe(T0);
  });

  it('parses a diagnostic_alert message', () => {
    const alert = parseDiagnosticAlert(
      { rule_id: 'TEMP-HS-001', rule_name: 'Heatsink temperature', outcome: 'TRIGGERED', severity: 'WARNING', source_component: 'TEMP-03', observed_value: '72.0 C', configured_threshold: '> 70 C', explanation: 'x', data_source: 'SERIAL_HARDWARE' },
      T0
    );
    expect(alert).toMatchObject({ ruleId: 'TEMP-HS-001', severity: 'WARNING', sourceComponent: 'TEMP-03', receivedAt: T0 });
    expect(parseDiagnosticAlert({}, T0)).toBeNull();
  });
});
