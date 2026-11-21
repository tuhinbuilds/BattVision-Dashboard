/** Faceplate: a titled section of instrument panel. One per logical group on a page. */
import React from 'react';

interface FaceplateProps {
  title: string;
  /** Short mono line beside the title (source, window, units). */
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  /** 'plate' draws the panel; 'bare' only the title rule (for dense groups). */
  variant?: 'plate' | 'bare';
  className?: string;
  id?: string;
}

export function Faceplate({ title, meta, actions, children, variant = 'plate', className, id }: FaceplateProps) {
  const headingId = id ? `${id}-title` : undefined;
  return (
    <section className={`o-face o-face--${variant} ${className ?? ''}`} aria-labelledby={headingId} id={id}>
      <header className="o-face__head">
        <h2 className="o-face__title" id={headingId}>{title}</h2>
        {meta && <span className="o-face__meta">{meta}</span>}
        {actions && <div className="o-face__actions">{actions}</div>}
      </header>
      <div className="o-face__body">{children}</div>
    </section>
  );
}

