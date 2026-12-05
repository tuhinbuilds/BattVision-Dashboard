import { describe, expect, it } from 'vitest';
import { NO_MODEL } from '../health/model';
import { buildUnavailableSnapshot } from '../services/snapshotBuilders';
import { buildSignalPath, reach, type SignalInput } from '../system/signalPath';
import { hw, runSim, simSnapshot, T0 } from './helpers';

const sim = runSim({ profile: 'LOAD_DISCHARGE', steps: 5 });
const live = simSnapshot(sim.last, 'LOAD_DISCHARGE', 'NORMAL', sim.last.atMs);

const input = (over: Partial<SignalInput>): SignalInput => ({
  mode: 'DEMO',
  hw,
  snapshot: live,
  nowMs: sim.last.atMs + 400,
  framesPerS: 1,
  socketStatus: 'IDLE',
  backendHealth: null,
  backendLink: null,
  system: null,
  systemAt: null,
  model: NO_MODEL,
  ...over,
});

describe('signal path', () => {
  it('DEMO: simulated front end, a short cut to the dashboard, the Pi side not in the path', () => {
    const p = buildSignalPath(input({}));
    expect(p.chain).toEqual(['sensors', 'esp32', 'dashboard']);
    expect(p.nodes.esp32.state).toBe('sim');
    expect(p.nodes.pi.state).toBe('off');
    expect(p.nodes.dashboard).toMatchObject({ state: 'ok', metric: '1.0 frames/s' });
    expect(reach(p)).toBe(2);
  });

  it('HARDWARE with no backend: nothing reachable, the Pi link is broken, no numbers invented', () => {
    const snapshot = buildUnavailableSnapshot('HARDWARE', hw, 'Backend not connected', { backend: 'DOWN', stream: 'DOWN', bms: 'DOWN' });
    const p = buildSignalPath(input({ mode: 'HARDWARE', snapshot, framesPerS: null, socketStatus: 'RECONNECTING', backendHealth: { reachable: false } as SignalInput['backendHealth'] }));
    expect(p.chain).toHaveLength(7);
    expect(p.nodes.pi.state).toBe('down');
    expect(p.nodes.db.state).toBe('unknown');
    expect(p.nodes.dashboard.metric).toBe('— frames/s');
    expect(p.nodes.db.metric).toBe('— MB');
    expect(p.links.find((l) => l.to === 'dashboard')!.state).toBe('down');
    expect(reach(p)).toBeLessThan(6);
  });

  it('HARDWARE: a disconnected ESP32 breaks the path right after the sensors', () => {
    const p = buildSignalPath(
      input({
        mode: 'HARDWARE',
        socketStatus: 'OPEN',
        backendHealth: { reachable: true, databaseConnected: true } as SignalInput['backendHealth'],
        backendLink: { esp32Link: 'DISCONNECTED', transport: 'SERIAL', lastFrameAgeS: 30, framesPerS: 0, badFrames: 2, piLinkLost: true, serialPort: '/dev/ttyACM0', portOpen: true, receivedAt: T0 },
      })
    );
    expect(p.nodes.esp32.state).toBe('down');
    expect(p.nodes.usb.metric).toBe('2 bad frames');
    expect(reach(p)).toBe(1);
  });
});
