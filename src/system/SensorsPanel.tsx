/**
 * System page: every sensor in shared/hardware.json with its fitted status, next to what the
 * latest packet's sensor_status says; how the BMS is read; the firmware the ESP32 reported;
 * and the pack-current sign convention (stated here once, not on every tile).
 */
import { bmsLinkText } from '../config/hardware';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import type { PiSystemInfo } from '../services/backendApiService';
import { Faceplate } from '../ui/Faceplate';

type Live = { text: string; tone: 'ok' | 'warn' | 'off' | 'sim' };

/** What the sensor list shows for one sensor (exported for the tests). */
export function liveStatus(fitted: boolean, reported: string | undefined, demo: boolean, streaming: boolean): Live {
  if (!fitted) return { text: 'Not fitted', tone: 'off' };
  if (!streaming) return { text: 'No data', tone: 'warn' };
  if (reported === undefined) return { text: demo ? 'Simulated' : 'Not reported', tone: demo ? 'sim' : 'warn' };
  if (reported === 'OK') return { text: 'Live · OK', tone: 'ok' };
  if (reported === 'SIMULATED') return { text: 'Simulated', tone: 'sim' };
  if (reported === 'NOT_FITTED') return { text: 'Firmware says not fitted', tone: 'warn' };
  return { text: reported.replace(/_/g, ' ').toLowerCase(), tone: 'warn' };
}

export function SensorsPanel({ info }: { info: PiSystemInfo | null }) {
  const hw = useHardwareConfig();
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const status = useTelemetryStore((s) => s.snapshot.sensorStatus);
  const streaming = useTelemetryStore((s) => s.snapshot.provenance !== 'UNAVAILABLE' && !s.snapshot.stale);
  const demo = mode === 'DEMO';
  const reported = info?.device?.firmware ?? null;
  const firmwareLine = demo
    ? 'No ESP32 in DEMO: the simulator stands in for it.'
    : !reachable
    ? 'Unknown without the backend.'
    : reported
    ? `Reported: ${reported}${info?.device?.receivedAt ? ` · status line at ${new Date(info.device.receivedAt).toLocaleTimeString()}` : ''}`
    : 'No status line from the ESP32 yet.';
  const sign = hw.bms.currentSign;

  return (
    <Faceplate title="Sensors and BMS link" meta="Fitted status from shared/hardware.json · live status from the latest packet" className="o-sensbox">
      <dl className="o-sensbox__facts">
        <div>
          <dt>BMS link</dt>
          <dd>{bmsLinkText(hw)}</dd>
        </div>
        <div>
          <dt>Firmware</dt>
          <dd>
            {hw.firmware.id ? <span>Configured: {hw.firmware.id}</span> : <span>Not configured</span>}
            <small>{firmwareLine}</small>
          </dd>
        </div>
        <div>
          <dt>Pack current</dt>
          <dd>
            <span>sign convention + = discharge{sign.verified ? '' : ' (unverified on this pack)'}</span>
          </dd>
        </div>
      </dl>
      <table className="o-sensbox__table">
        <thead>
          <tr>
            <th scope="col">Sensor</th>
            <th scope="col">Bus</th>
            <th scope="col">Fitted</th>
            <th scope="col">Live status</th>
          </tr>
        </thead>
        <tbody>
          {hw.sensors.map((sn) => {
            const live = liveStatus(sn.fitted, status[sn.statusKey], demo, streaming);
            return (
              <tr key={sn.id} data-fitted={sn.fitted || undefined}>
                <th scope="row">
                  <b>{sn.id}</b>
                  <small>{sn.role}</small>
                </th>
                <td>{sn.bus}{sn.address && !sn.bus.includes(sn.address) ? ` · ${sn.address}` : ''}</td>
                <td>{sn.fitted ? 'Yes' : 'No'}</td>
                <td><span className="o-sensbox__live" data-tone={live.tone}>{live.text}</span>{sn.fitted && <small>{sn.statusKey}</small>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Faceplate>
  );
}
