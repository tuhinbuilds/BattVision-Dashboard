/**
 * Optional alert sound (off by default; System > Settings). Synthesised with Web Audio:
 * no files, works offline. A browser may refuse to play before the first user gesture;
 * that is silently ignored.
 */
let ctx: AudioContext | null = null;

export function playAlertSound(severity: 'WARNING' | 'CRITICAL'): void {
  try {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    ctx = ctx ?? new Ctor();
    if (ctx.state === 'suspended') void ctx.resume();
    const beeps = severity === 'CRITICAL' ? [0, 0.22, 0.44] : [0];
    const freq = severity === 'CRITICAL' ? 880 : 660;
    for (const at of beeps) {
      const t0 = ctx.currentTime + at;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(0.12, t0 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.18);
    }
  } catch {
    // no audio available: the visual alert is enough
  }
}
