/** Real link states for the status rail and the boot sequence. */
import type { MetaState } from '../stores/metaStore';
import type { TelemetrySnapshot } from '../types/measurement';

export type LedState = 'ok' | 'sim' | 'warn' | 'crit' | 'off' | 'na';

export interface LinkLed {
  id: 'esp32' | 'bms' | 'pi' | 'model';
  label: string;
  state: LedState;
  detail: string;
}

export function linkLeds(s: Pick<TelemetrySnapshot, 'links'>, m: Pick<MetaState, 'mode' | 'backendHealth' | 'backendLink' | 'backendStatus' | 'socketStatus'>): LinkLed[] {
  const demo = m.mode === 'DEMO';
  const stream = s.links.stream;
  const esp32: LinkLed = demo
    ? stream === 'UP'
      ? { id: 'esp32', label: 'ESP32', state: 'sim', detail: 'Simulated by the dashboard' }
      : { id: 'esp32', label: 'ESP32', state: stream === 'STALE' ? 'warn' : 'crit', detail: stream === 'STALE' ? 'Simulated stream stale' : 'Simulated Pi link lost' }
    : (() => {
        const link = m.backendLink?.esp32Link ?? null;
        if (!m.backendHealth?.reachable) return { id: 'esp32', label: 'ESP32', state: 'off', detail: 'Unknown: backend not reachable' } as LinkLed;
        if (stream === 'UP') return { id: 'esp32', label: 'ESP32', state: 'ok', detail: `Frames arriving${m.backendLink?.framesPerS != null ? ` · ${m.backendLink.framesPerS.toFixed(1)}/s` : ''}` } as LinkLed;
        if (stream === 'STALE') return { id: 'esp32', label: 'ESP32', state: 'warn', detail: 'Stream stale' } as LinkLed;
        if (link === 'DISCONNECTED') return { id: 'esp32', label: 'ESP32', state: 'crit', detail: 'Serial port not open on the Pi' } as LinkLed;
        return { id: 'esp32', label: 'ESP32', state: 'warn', detail: 'No frames from the ESP32' } as LinkLed;
      })();
  const bmsState = s.links.bms;
  const bms: LinkLed =
    stream !== 'UP' && stream !== 'STALE'
      ? { id: 'bms', label: 'BMS', state: 'off', detail: 'Unknown: no telemetry stream' }
      : bmsState === 'UP'
      ? { id: 'bms', label: 'BMS', state: demo ? 'sim' : 'ok', detail: demo ? 'DALY frames simulated' : 'DALY frames arriving' }
      : bmsState === 'STALE'
      ? { id: 'bms', label: 'BMS', state: 'warn', detail: 'DALY frames late' }
      : { id: 'bms', label: 'BMS', state: 'warn', detail: 'No DALY frames' };
  const pi: LinkLed = demo
    ? { id: 'pi', label: 'Pi', state: 'na', detail: 'Not used in DEMO mode' }
    : m.backendHealth?.reachable
    ? m.socketStatus === 'OPEN'
      ? { id: 'pi', label: 'Pi', state: 'ok', detail: 'Backend reachable, live socket open' }
      : { id: 'pi', label: 'Pi', state: 'warn', detail: 'Backend reachable, socket reconnecting' }
    : { id: 'pi', label: 'Pi', state: 'crit', detail: 'Backend not reachable' };
  const ml = m.backendStatus?.mlStatus ?? m.backendHealth?.mlStatus ?? null;
  const model: LinkLed =
    ml && ml !== 'MODEL_NOT_DEPLOYED'
      ? { id: 'model', label: 'Model', state: 'ok', detail: ml.replace(/_/g, ' ').toLowerCase() }
      : { id: 'model', label: 'Model', state: 'off', detail: demo || ml ? 'Not deployed' : 'Unknown: no backend' };
  return [esp32, bms, pi, model];
}
