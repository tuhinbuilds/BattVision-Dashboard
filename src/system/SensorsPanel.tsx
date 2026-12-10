/**
 * System page: every sensor in shared/hardware.json with its fitted status, next to what the
 * latest packet's sensor_status says; how the BMS is read; the firmware the ESP32 reported;
 * the pack-current sign convention (stated here once, not on every tile); and which release,
 * database schema and current convention the Pi runs, so an outdated deployment is obvious.
 */
import { bmsLinkText } from '../config/hardware';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import type { PiSystemInfo } from '../services/backendApiService';
import { Faceplate } from '../ui/Faceplate';
import { CURRENT_CONVENTION, CURRENT_CONVENTION_TEXT, CURRENT_CONVENTION_VERSION } from '../lib/currentDirection';
import { version as DASHBOARD_VERSION } from '../../package.json';

/** One line about the Pi's deployment (exported for the tests). */
export function deploymentLine(dep: { releaseId: string | null; codeSchemaVersion: number | null; dbSchemaVersion: number | null;
  canonicalConvention: string | null; canonicalConventionVersion: number | null } | null | undefined, reachable: boolean, demo: boolean): {
  text: string; tone: 'ok' | 'warn' | 'off' } {
  if (demo) return { text: 'DEMO: no Pi deployment in use.', tone: 'off' };
  if (!reachable) return { text: 'Unknown without the backend.', tone: 'warn' };
  if (!dep) return { text: 'The Pi reports no deployment block: an outdated release (before current convention 2).', tone: 'warn' };
  const conventionOk = dep.canonicalConvention === CURRENT_CONVENTION && dep.canonicalConventionVersion === CURRENT_CONVENTION_VERSION
    && dep.dbSchemaVersion !== null && dep.dbSchemaVersion >= 10;
  const text = `Release ${dep.releaseId ?? '?'} · code schema v${dep.codeSchemaVersion ?? '?'} · database schema v${dep.dbSchemaVersion ?? '?'}`;
  return conventionOk ? { text, tone: 'ok' } : { text: `${text} · convention mismatch`, tone: 'warn' };
}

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
  const dep = useMetaStore((s) => s.backendHealth?.deployment ?? null);
  const depLine = deploymentLine(dep, reachable, demo);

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
            <span>
              Convention {sign.conventionVersion}: {CURRENT_CONVENTION_TEXT} ({sign.convention}){sign.verified ? '' : ' · not yet signed off on this pack'}
            </span>
            <small>
              Normalized once on the Pi at ingestion; the dashboard never flips a sign.
              {sign.deviceContracts.length
                ? ` Device contracts: ${sign.deviceContracts.map((c) => `${c.deviceId} sends ${c.inputConvention === sign.convention ? 'the canonical sign' : 'the legacy sign (inverted once)'}`).join('; ')}.`
                : ''}
              {dep?.lastPacketBasis ? ` Last packet: ${dep.deviceId ?? '?'} via ${dep.lastPacketBasis.replace(/_/g, ' ').toLowerCase()}${dep.lastPacketInverted ? ', inverted' : ', as sent'}.` : ''}
            </small>
          </dd>
        </div>
        <div>
          <dt>Deployment</dt>
          <dd>
            <span className={`o-sensbox__dep o-sensbox__dep--${depLine.tone}`}>{depLine.text}</span>
            <small>
              Dashboard {DASHBOARD_VERSION}
              {dep ? ` · API ${dep.apiVersion ?? '?'} · hardware.json ${dep.hardwareConfigVersion ?? '?'} · source ${dep.activeSource ?? 'none'}` : ''}
              {dep ? ` · ${dep.hardwarePresentationMode ? 'presentation mode ON (reference predictions only)' : 'presentation mode off'}` : ''}
              {dep?.demoReplayEnabled ? ' · Lab Replay enabled' : ''}
              {dep?.firmwareVersion ? ` · ESP32 firmware ${dep.firmwareVersion}` : ''}
              {dep?.dataMigrations.length ? ` · data migrations: ${dep.dataMigrations.map((m) => m.name).join(', ')}` : ''}
            </small>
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
