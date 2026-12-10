/** The four headline values. Shared-element ids let them glide between Overview and Live. */
import { fmt, isValidNumber } from '../lib/format';
import { useHardwareConfig } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { currentWords, flowOf, FLOW_DEAD_BAND_A } from '../ui/flow';
import type { TelemetrySnapshot } from '../types/measurement';
import { Readout, ReadoutSize } from '../ui/Readout';
import { useM, useTrace } from './useLive';

/** `snapshot` overrides the live store (the Live page passes its paused copy). */
export function HeroReadouts({ size = 'hero', withTrace = true, snapshot }: { size?: ReadoutSize; withTrace?: boolean; snapshot?: TelemetrySnapshot }) {
  const hw = useHardwareConfig();
  const liveV = useM((s) => s.packVoltage);
  const liveI = useM((s) => s.packCurrent);
  const liveP = useM((s) => s.power);
  const liveBmsSoc = useM((s) => s.bms.soc);
  const liveEstimate = useM((s) => s.soc);
  const liveBmsState = useTelemetryStore((s) => s.snapshot.bms.state.value);
  const livePhase = useTelemetryStore((s) => s.snapshot.sim?.phase ?? null);
  const v = snapshot?.packVoltage ?? liveV;
  const i = snapshot?.packCurrent ?? liveI;
  const p = snapshot?.power ?? liveP;
  // The DALY's own SoC is the headline; the coulomb-counting value is shown under it as an estimate.
  const soc = snapshot?.bms.soc ?? liveBmsSoc;
  const estimate = snapshot?.soc ?? liveEstimate;
  const bmsState = snapshot ? snapshot.bms.state.value : liveBmsState;
  const phase = snapshot ? snapshot.sim?.phase ?? null : livePhase;
  const tv = useTrace('packVoltage');
  const ti = useTrace('packCurrent');
  const tp = useTrace('power');
  const ts = useTrace('bmsSoc');
  const words = currentWords(i, { bmsState, packVoltage: v.value, chargerVoltage: hw.charger.voltageV, simPhase: phase });
  // Signed (+ = charge, - = discharge); inside the dead-band the pack is idle and reads ~0 A.
  const idle = flowOf(i) === 'rest';
  return (
    <div className={`o-heroes o-heroes--${size}`}>
      <Readout sharedId="ro-voltage" label="Pack voltage" m={v} unit="V" decimals={2} size={size} trace={withTrace ? tv : undefined} />
      <Readout sharedId="ro-current" label="Current" m={i} unit="A" decimals={2} size={size} tone="flow" signed display={idle ? '~0' : undefined} trace={withTrace ? ti : undefined} note={idle ? `Idle · |I| < ${FLOW_DEAD_BAND_A} A counts as 0` : words} />
      <Readout sharedId="ro-power" label="Power" m={p} unit="W" decimals={1} size={size} absolute trace={withTrace ? tp : undefined} />
      <Readout
        sharedId="ro-soc"
        label="BMS SOC"
        m={soc}
        unit="%"
        decimals={1}
        size={size}
        trace={withTrace ? ts : undefined}
        note={
          <>
            {isValidNumber(soc.value) && <span className="o-socbar" aria-hidden="true"><b style={{ width: `${Math.max(0, Math.min(100, soc.value))}%` }} /></span>}
            <span className="o-socest">Estimate {fmt(estimate.value, '%', 1)} · coulomb counting</span>
          </>
        }
      />
    </div>
  );
}
