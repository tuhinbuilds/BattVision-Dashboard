/** ⌘K / Ctrl K command palette. Traps and restores focus; arrows, Enter, Esc. */
import { AnimatePresence, motion } from 'motion/react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useMetaStore } from '../stores/metaStore';
import { useUiStore } from '../stores/uiStore';
import { useReducedMotion } from '../ui/hooks';
import { buildCommands, Command, rankCommands } from './commands';

function PaletteBody({ onClose, initialQuery }: { onClose: () => void; initialQuery: string }) {
  const navigate = useNavigate();
  // Rebuild when mode / scenario / profile change so "active" marks stay true.
  const metaKey = useMetaStore((s) => `${s.mode}|${s.scenario}|${s.profile}|${s.timeAccel}|${s.isPaused}`);
  const [query, setQuery] = useState(initialQuery);
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const commands = useMemo(() => buildCommands((p) => navigate(p)), [navigate, metaKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const results = useMemo(() => rankCommands(commands, query), [commands, query]);

  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const run = (c: Command | undefined) => {
    if (!c || c.disabledReason) return;
    onClose();
    c.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIndex((i) => Math.min(results.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(results[index]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Tab') {
      e.preventDefault(); // focus stays in the palette
    }
  };

  let lastGroup = '';
  return (
    <div className="o-palette" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKeyDown}>
      <div className="o-palette__search">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" strokeLinecap="round" />
        </svg>
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Go to a page, switch mode, run a scenario…"
          aria-label="Command"
          aria-controls="o-palette-list"
          aria-activedescendant={results[index] ? `cmd-${results[index].id}` : undefined}
          role="combobox"
          aria-expanded="true"
          autoComplete="off"
          spellCheck={false}
        />
        <span className="o-kbd">Esc</span>
      </div>
      <ul className="o-palette__list" id="o-palette-list" role="listbox" ref={listRef}>
        {results.length === 0 && <li className="o-palette__empty">No command matches “{query}”.</li>}
        {results.map((c, i) => {
          const head = c.group !== lastGroup ? c.group : null;
          lastGroup = c.group;
          return (
            <React.Fragment key={c.id}>
              {head && <li className="o-palette__group" role="presentation">{head}</li>}
              <li
                id={`cmd-${c.id}`}
                role="option"
                data-index={i}
                aria-selected={i === index}
                aria-disabled={c.disabledReason ? true : undefined}
                className="o-palette__item"
                onMouseMove={() => setIndex(i)}
                onClick={() => run(c)}
              >
                <span className="o-palette__label">
                  {c.active && <i className="o-palette__dot" aria-label="current" />}
                  {c.label}
                </span>
                <span className="o-palette__hint">{c.disabledReason ?? c.hint}</span>
              </li>
            </React.Fragment>
          );
        })}
      </ul>
    </div>
  );
}

export function CommandPalette() {
  const open = useUiStore((s) => s.paletteOpen);
  const query = useUiStore((s) => s.paletteQuery);
  const close = useUiStore((s) => s.closePalette);
  const nonce = useUiStore((s) => s.paletteNonce);
  const reduced = useReducedMotion();
  const restoreRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const ui = useUiStore.getState();
        if (ui.paletteOpen) ui.closePalette();
        else {
          restoreRef.current = document.activeElement as HTMLElement | null;
          ui.openPalette();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (open && !restoreRef.current) restoreRef.current = document.activeElement as HTMLElement | null;
    if (!open && restoreRef.current) {
      // Restore focus after the closing key has finished, so the same Enter cannot
      // activate the element that receives focus.
      const target = restoreRef.current;
      restoreRef.current = null;
      window.setTimeout(() => target.focus?.({ preventScroll: true }), 150);
    }
  }, [open]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key={nonce}
          className="o-palette__scrim"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduced ? 0 : 0.16 }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) close();
          }}
        >
          <motion.div
            initial={reduced ? false : { opacity: 0, y: -12, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: -6, transition: { duration: 0.12 } }}
            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
          >
            <PaletteBody onClose={close} initialQuery={query} />
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
