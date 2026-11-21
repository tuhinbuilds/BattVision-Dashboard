import { AnimatePresence, motion } from 'motion/react';
import { useEffect } from 'react';
import { useAlertStore } from '../stores/alertStore';
import { Toast, useUiStore } from '../stores/uiStore';
import { useReducedMotion } from '../ui/hooks';

const AUTO_DISMISS_MS = 6500;

function ToastCard({ t }: { t: Toast }) {
  const dismiss = useUiStore((s) => s.dismissToast);
  useEffect(() => {
    if (t.sticky) return;
    const timer = setTimeout(() => dismiss(t.id), AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [t.id, t.sticky, dismiss]);
  const acknowledge = () => {
    if (t.alertId) useAlertStore.getState().acknowledge(t.alertId);
    dismiss(t.id);
  };
  return (
    <div className="o-toast" data-tone={t.tone} role={t.tone === 'crit' ? 'alert' : 'status'}>
      <div className="o-toast__body">
        <b>{t.title}</b>
        {t.body && <p>{t.body}</p>}
        {t.source && <small>{t.source}</small>}
      </div>
      <div className="o-toast__actions">
        {t.alertId ? (
          <button type="button" className="o-btn" onClick={acknowledge}>Acknowledge</button>
        ) : (
          <button type="button" className="o-toast__close" onClick={() => dismiss(t.id)} aria-label="Dismiss">×</button>
        )}
      </div>
    </div>
  );
}

export function Toasts() {
  const toasts = useUiStore((s) => s.toasts);
  const reduced = useReducedMotion();
  return (
    <div className="o-toasts" aria-live="polite">
      <AnimatePresence initial={false}>
        {toasts.map((t) => (
          <motion.div
            key={t.id}
            layout={!reduced}
            initial={reduced ? false : { opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, x: 24, transition: { duration: 0.18 } }}
            transition={{ duration: 0.36, ease: [0.16, 1, 0.3, 1] }}
          >
            <ToastCard t={t} />
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

/** Critical alerts bleed in from the screen edges until acknowledged. */
export function Flare({ on, acknowledged }: { on: boolean; acknowledged: boolean }) {
  return <div className="o-flare" data-on={on || undefined} data-ack={acknowledged || undefined} aria-hidden="true" />;
}
