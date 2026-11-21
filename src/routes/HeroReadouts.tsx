/** The four headline values. Shared-element ids let them glide between Overview and Live. */
import { isValidNumber } from '../lib/format';
import { useHardwareConfig } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { currentWords } from '../ui/flow';
import type { TelemetrySnapshot } from '../types/measurement';
import { Readout, ReadoutSize } from '../ui/Readout';
import { useM, useTrace } from './useLive';

/** `snapshot` overrides the live store (the Live page passes its paused copy). */
export function HeroReadouts({ size = 'hero', withTrace = true, snapshot }: { size?: ReadoutSize; withTrace?: boolean; snapshot?: TelemetrySnapshot }) {
  const hw = useHardwareConfig();
  const liveV = useM((s) => s.packVoltage);
  const liveI = useM((s) => s.packCurrent);
  const liveP = useM((s) => s.power);
  const liveSoc = useM((s) => s.soc);
  const liveLoadOn = useTelemetryStore((s) => s.snapshot.loadOn.value);
  const livePhase = useTelemetryStore((s) => s.snapshot.sim?.phase ?? null);
  const v = snapshot?.packVoltage ?? liveV;
  const i = snapshot?.packCurrent ?? liveI;
  const p = snapshot?.power ?? liveP;
  const soc = snapshot?.soc ?? liveSoc;
  const loadOn = snapshot ? snapshot.loadOn.value : liveLoadOn;
  const phase = snapshot ? snapshot.sim?.phase ?? null : livePhase;
  const tv = useTrace('packVoltage');
  const ti = useTrace('packCurrent');
  const tp = useTrace('power');
  const ts = useTrace('stateOfCharge');
  const words = currentWords(i, { loadOn, packVoltage: v.value, chargerVoltage: hw.charger.voltageV, simPhase: phase });
  return (
    <div className={`o-heroes o-heroes--${size}`}>
      <Readout sharedId="ro-voltage" label="Pack voltage" m={v} unit="V" decimals={2} size={size} trace={withTrace ? tv : undefined} />
      <Readout sharedId="ro-current" label="Current" m={i} unit="A" decimals={2} size={size} tone="flow" absolute trace={withTrace ? ti : undefined} note={words} />
      <Readout sharedId="ro-power" label="Power" m={p} unit="W" decimals={1} size={size} absolute trace={withTrace ? tp : undefined} />
      <Readout
        sharedId="ro-soc"
        label="State of charge"
        m={soc}
        unit="%"
        decimals={1}
        size={size}
        trace={withTrace ? ts : undefined}
        note={isValidNumber(soc.value) ? <span className="o-socbar" aria-hidden="true"><b style={{ width: `${Math.max(0, Math.min(100, soc.value))}%` }} /></span> : undefined}
      />
    </div>
  );
}
