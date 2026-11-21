/** Hand-drawn 20 px glyphs (1.5 px strokes) for navigation. Decorative: labels carry meaning. */
import React from 'react';
import type { RouteId } from './routes';

const paths: Record<RouteId, React.ReactNode> = {
  overview: (
    <>
      <path d="M10 2.6l6.4 3.7v7.4L10 17.4l-6.4-3.7V6.3z" />
      <circle cx="10" cy="10" r="1.9" fill="currentColor" stroke="none" />
    </>
  ),
  live: <path d="M2 10.5h3l2-5 3.2 10 2.6-7 1.5 2H18" />,
  health: (
    <>
      <path d="M10 3a7 7 0 1 1-6.06 3.5" />
      <path d="M10 6.5a3.5 3.5 0 1 1-3.03 1.75" opacity=".55" />
    </>
  ),
  history: (
    <>
      <path d="M3 16.5h14" />
      <path d="M5 13.5V9M8.5 13.5V5M12 13.5V8M15.5 13.5V11" />
    </>
  ),
  alerts: (
    <>
      <path d="M10 3l7.5 13.5h-15z" />
      <path d="M10 8.5v3.5" />
      <circle cx="10" cy="14.2" r=".4" fill="currentColor" />
    </>
  ),
  system: (
    <>
      <circle cx="4.5" cy="10" r="1.8" />
      <circle cx="15.5" cy="5" r="1.8" />
      <circle cx="15.5" cy="15" r="1.8" />
      <path d="M6.2 9.2l7.6-3.4M6.2 10.8l7.6 3.4" />
    </>
  ),
};

export function RouteGlyph({ id }: { id: RouteId }) {
  return (
    <svg className="o-glyph" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[id]}
    </svg>
  );
}

/** The mark: an olivine hexagon (an FeO6 octahedron seen end-on) holding one lithium ion. */
export function Mark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5z" stroke="var(--olivine)" strokeWidth="1.6" />
      <path d="M12 7.5l3.9 2.25v4.5L12 16.5l-3.9-2.25v-4.5z" stroke="var(--olivine)" strokeWidth="1" opacity=".45" />
      <circle className="o-mark__ion" cx="12" cy="12" r="2" fill="var(--flow)" />
    </svg>
  );
}
