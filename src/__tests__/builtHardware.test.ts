/**
 * The hardware as built: DALY BMS over CAN + MPU6050, firmware bv-can-imu-1.2.
 * A real packet from that firmware (the same file the backend tests ingest) must map to a
 * snapshot that names the DALY as the source and never shows a sensor that is not fitted.
 */
import { describe, expect, it } from 'vitest';
import realPacket from '../../shared/fixtures/firmware_bv_can_imu_1_2_packet.json';
import { bmsLinkText, LOAD_BANK_NOT_FITTED } from '../config/hardware';
import { SIMULATION_PROFILES } from '../config/systemConfig';
import { evaluateRules } from '../rules/ruleEngine';
import { liveStatus } from '../system/SensorsPanel';
import { BackendTelemetryPayload, snapshotFromBackendPacket } from '../services/backendApiService';
import { sensorLines } from '../live/status';
import { designHw, hw, runSim, simSnapshot, T0 } from './helpers';

const packet = realPacket as unknown as BackendTelemetryPayload;
const snap = () => snapshotFromBackendPacket(packet, hw, { receivedAt: T0, prevBmsLastFrameAt: null });

describe('a real packet from firmware bv-can-imu-1.2', () => {
  it('maps to MEASURED values sourced from the DALY', () => {
    const s = snap();
    expect(s.mode).toBe('HARDWARE');
    expect(s.provenance).toBe('MEASURED');
    expect(s.deviceId).toBe('bv-esp32s3-can-01');
    expect(s.at).toBe(T0); // no timestamp in the packet: the receive time is used
    expect(s.packVoltage).toMatchObject({ value: 13.3, provenance: 'MEASURED' });
    expect(s.packCurrent).toMatchObject({ value: -0.2, provenance: 'MEASURED' }); // canonical: negative = discharge
    expect(s.power.value).toBe(-2.66);
    for (const m of [s.packVoltage, s.packCurrent, s.power, ...s.groupVoltages, ...s.temperatures]) {
      expect(m.source).toContain('DALY');
      expect(m.source).not.toMatch(/INA226|ADS1115|DS18B20/);
    }
    expect(s.groupVoltages.map((g) => g.value)).toEqual([3.335, 3.336, 3.336, 3.333]);
    expect(s.bms.cellVoltages.map((c) => c.value)).toEqual([3.335, 3.336, 3.336, 3.333]);
    expect(s.imbalanceMv.value).toBe(3);
    expect(s.temperatures.map((t) => [t.probeId, t.value])).toEqual([['T1', 25], ['T2', 25], ['T3', 25], ['T4', 26]]);
    expect(s.bms.soc.value).toBe(73.5);
    expect(s.bms.cycleCount.value).toBe(0);
    expect(s.bms.chargeMosOn.value).toBe(true);
    expect(s.links.bms).toBe('UP');
  });

  it('keeps what the packet does not have as unavailable, never 0', () => {
    const s = snap();
    // top-level SoC is null in the packet; the backend fills it from the DALY SoC when it stores the frame
    expect(s.soc.value).toBeNull();
    expect(s.soc.provenance).toBe('UNAVAILABLE');
    // no ACS758 in this build
    expect(s.acsCurrent).toMatchObject({ value: null, provenance: 'UNAVAILABLE', source: 'ACS758 not fitted in this build' });
    // the firmware reads the accelerometer only
    expect([s.gyro.x.value, s.gyro.y.value, s.gyro.z.value]).toEqual([null, null, null]);
    expect([s.accel.x.value, s.accel.y.value, s.accel.z.value]).toEqual([-0.08, -0.01, 1.05]);
    // no load switching in this build: the load state is not a reading, whatever load_on says
    expect(s.loadOn).toMatchObject({ value: null, provenance: 'UNAVAILABLE', source: 'No load switching in this build' });
  });

  it('passes every rule it can judge: a null gyroscope and the missing sensors are not faults', () => {
    const s = snap();
    const rules = evaluateRules(s, hw, { nowMs: T0 });
    // one packet: the rate of rise, the vibration baseline and the health inputs need history
    expect(rules.map((r) => [r.id, r.state]).filter(([, state]) => state !== 'PASS')).toEqual([
      ['TEMP_RISE', 'NOT_EVALUATED'], ['SOH_LEVEL', 'NOT_EVALUATED'], ['IR_RISE', 'NOT_EVALUATED'], ['VIBRATION', 'NOT_EVALUATED'],
    ]);
    expect(rules.find((r) => r.id === 'TEMP_PACK')).toMatchObject({ name: 'Pack temperature (BMS probes)', observed: 26, target: { kind: 'PROBE', id: 'T4' }, packState: 'REST' });
    expect(rules.find((r) => r.id === 'CELL_OVER_VOLTAGE')!.bmsTripLabel).toBe('3.65\u00a0V');
    // -0.2 A is a small discharge (canonical): the discharge rule sees 0.2 A, the charge rule 0 A
    expect(rules.find((r) => r.id === 'DISCHARGE_OVER_CURRENT')!.observed).toBeCloseTo(0.2, 6);
    expect(rules.find((r) => r.id === 'CHARGE_OVER_CURRENT')!.observed).toBe(0);
  });

  it('Live lists only the sensors of the build: MPU6050, the four probes and the DALY, all reporting', () => {
    const lines = Object.fromEntries(sensorLines(snap(), hw, T0 + 300).map((l) => [l.id, l.state]));
    expect(lines).toEqual({ MPU6050: 'OK', T1: 'OK', T2: 'OK', T3: 'OK', T4: 'OK', DALY: 'OK' });
  });

  it('carries vibration from adc_channels, the BMS state and the sensor_status', () => {
    const s = snap();
    expect(s.vibrationRmsG).toMatchObject({ value: 0.004, provenance: 'MEASURED' });
    expect(s.vibrationPeakG).toMatchObject({ value: 0.012, provenance: 'MEASURED' });
    expect(s.vibrationRmsG.source).toContain('MPU6050');
    expect(s.bms.state).toMatchObject({ value: 'IDLE', provenance: 'MEASURED' });
    expect(s.sensorStatus).toEqual(realPacket.sensor_status);
    // the backend's stored `vibration` wins over adc_channels (same numbers when it is there)
    const stored = snapshotFromBackendPacket({ ...packet, vibration: { rms_g: 0.005, peak_g: null }, adc_channels: {} }, hw, { receivedAt: T0, prevBmsLastFrameAt: null });
    expect(stored.vibrationRmsG.value).toBe(0.005);
    expect(stored.vibrationPeakG).toMatchObject({ value: null, provenance: 'UNAVAILABLE' });
    // no vibration in the packet: the dash, never 0
    const none = snapshotFromBackendPacket({ ...packet, adc_channels: {} }, hw, { receivedAt: T0, prevBmsLastFrameAt: null });
    expect(none.vibrationRmsG.value).toBeNull();
    expect(none.vibrationPeakG.value).toBeNull();
  });
});


describe('DEMO simulates the same build, labelled SIMULATED', () => {
  const settled = (scenario: Parameters<typeof runSim>[0]['scenario'] = 'NORMAL', profile: Parameters<typeof runSim>[0]['profile'] = 'LOAD_DISCHARGE') => {
    const r = runSim({ profile, scenario, steps: 30 });
    return { frame: r.last, s: simSnapshot(r.last, profile, scenario ?? 'NORMAL', r.last.atMs) };
  };

  it('reads every pack value from a simulated DALY frame, at the DALY resolution', () => {
    const { frame, s } = settled();
    expect(s.provenance).toBe('SIMULATED');
    const d = frame.bms!;
    expect(s.packVoltage).toMatchObject({ value: d.packVoltage, provenance: 'SIMULATED' });
    expect(s.packCurrent).toMatchObject({ value: d.current, provenance: 'SIMULATED' });
    expect(d.packVoltage * 10).toBeCloseTo(Math.round(d.packVoltage * 10), 6); // 0.1 V steps
    expect(d.current * 10).toBeCloseTo(Math.round(d.current * 10), 6); // 0.1 A steps
    expect(s.packVoltage.source).toContain('DALY');
    expect(s.groupVoltages.map((g) => g.value)).toEqual(d.cellVoltages);
    expect(s.temperatures.map((t) => t.value)).toEqual(d.ntc); // four NTC probes, whole degrees
    expect(d.ntc.every((t) => t !== null && Number.isInteger(t))).toBe(true);
    expect(s.bms.state).toMatchObject({ value: 'DISCHARGE', provenance: 'SIMULATED' });
    expect(s.bms.soc.provenance).toBe('SIMULATED');
    expect(s.soc.source).toMatch(/estimate/);
  });

  it('gives vibration RMS and peak, the three axes, and no gyroscope', () => {
    const { s } = settled();
    expect(s.vibrationRmsG).toMatchObject({ provenance: 'SIMULATED' });
    expect(s.vibrationPeakG).toMatchObject({ provenance: 'SIMULATED' });
    expect(s.vibrationPeakG.value!).toBeGreaterThanOrEqual(s.vibrationRmsG.value!);
    expect(s.vibrationRmsG.value!).toBeGreaterThan(0);
    expect(s.vibrationRmsG.value!).toBeLessThan(0.02);
    expect([s.accel.x, s.accel.y, s.accel.z].every((m) => m.value !== null)).toBe(true);
    expect([s.gyro.x, s.gyro.y, s.gyro.z].every((m) => m.value === null && m.provenance === 'UNAVAILABLE')).toBe(true);
  });

  it('has no load bank: no load-on reading, no "load bank" profile, and sensor_status like the firmware', () => {
    const { frame, s } = settled();
    expect(frame.loadOn).toBe(false);
    expect(s.loadOn).toMatchObject({ value: null, provenance: 'UNAVAILABLE' });
    expect(SIMULATION_PROFILES.LOAD_DISCHARGE.label).toBe('Discharge');
    expect(SIMULATION_PROFILES.LOAD_DISCHARGE.description).toMatch(/simulated external load/);
    expect(JSON.stringify(SIMULATION_PROFILES)).not.toMatch(/load bank/i);
    expect(s.sensorStatus).toEqual({
      BMS_CAN: 'SIMULATED', MPU6050: 'SIMULATED', INA226: 'NOT_FITTED', ADS1115: 'NOT_FITTED', ACS758: 'NOT_FITTED', DS18B20: 'NOT_FITTED',
    });
    // a build with load switching keeps the load bank in DEMO
    const r = runSim({ profile: 'LOAD_DISCHARGE', steps: 3, hw: designHw });
    expect(simSnapshot(r.last, 'LOAD_DISCHARGE', 'NORMAL', r.last.atMs, designHw).loadOn.value).toBe(true);
  });
});

describe('System page: sensors, BMS link and the capacity-test reason', () => {
  it('describes the BMS link from the config', () => {
    expect(bmsLinkText(hw)).toBe('CAN 250 kbit/s via TJA1050');
  });

  it('shows Not fitted for parts the build does not have, the packet status for the rest', () => {
    expect(liveStatus(false, 'OK', false, true)).toEqual({ text: 'Not fitted', tone: 'off' });
    expect(liveStatus(true, 'OK', false, true)).toEqual({ text: 'Live · OK', tone: 'ok' });
    expect(liveStatus(true, 'SIMULATED', true, true)).toEqual({ text: 'Simulated', tone: 'sim' });
    expect(liveStatus(true, undefined, false, true)).toEqual({ text: 'Not reported', tone: 'warn' });
    expect(liveStatus(true, 'OK', false, false)).toEqual({ text: 'No data', tone: 'warn' });
    // every sensor of the real packet, as the System page lists it
    const rows = hw.sensors.map((sn) => [sn.id, liveStatus(sn.fitted, realPacket.sensor_status[sn.statusKey as keyof typeof realPacket.sensor_status], false, true).text]);
    expect(rows).toEqual([
      ['DALY', 'Live · OK'], ['MPU6050', 'Live · OK'], ['INA226', 'Not fitted'], ['ADS1115', 'Not fitted'], ['ACS758-50B', 'Not fitted'], ['DS18B20', 'Not fitted'],
    ]);
  });

  it('gives the capacity-test reason in the same words as the backend', () => {
    expect(hw.loadBank.fitted).toBe(false);
    expect(LOAD_BANK_NOT_FITTED).toBe('Load bank not fitted in this build - capacity tests need a controlled discharge');
  });
});

describe('scope range for readings at the DALY resolution', () => {
  it('keeps a flat series near its value instead of widening it to 0-20', async () => {
    const { autoRange } = await import('../ui/Scope');
    const [lo, hi] = autoRange(null, 12.9, 12.9);
    expect(lo).toBeCloseTo(12.771, 3);
    expect(hi).toBeCloseTo(13.029, 3);
    expect(autoRange(null, 0, 0)).toEqual([-0.05, 0.05]);
    expect(autoRange(null, null, null)).toEqual([0, 1]);
    const [a, b] = autoRange(null, 12.8, 13.1); // a real span keeps uPlot's padded range
    expect(a).toBeLessThanOrEqual(12.8);
    expect(b).toBeGreaterThanOrEqual(13.1);
    expect(b - a).toBeLessThan(1);
  });
});
