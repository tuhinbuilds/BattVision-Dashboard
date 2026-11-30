/**
 * Layout checks that run INSIDE the page (Playwright page.evaluate). Self-contained: no
 * imports, no closures over module scope. Returns a list of issues:
 *   { check, severity: 'fail' | 'warn' | 'info', where, text, detail }
 *
 * Checks (opts selects them):
 *   hscroll    the page (or the .o-stage scroller, which clips) is wider than the viewport
 *   overflow   an element's text content is wider/taller than its box (not a scroll area)
 *   overlap    two pieces of text, or text and a chart, overlap inside the same card
 *   charts     a canvas / svg sticks out of its card, or svg text is cut by the svg edge
 *   dock       content can end up behind the fixed bottom dock (checked at max scroll)
 *   popovers   dialogs, menus, tooltips and toasts stay inside the viewport
 *   contrast   text against its effective background, WCAG AA (4.5:1, large text 3:1)
 *   targets    interactive elements >= minTarget px on touch layouts
 *   numbers    "NaN", "undefined", "null", "N/A", "Infinity" or "--" shown as a value
 */
export function layoutChecks(opts) {
  const o = {
    hscroll: true, overflow: true, overlap: true, charts: true, dock: true, popovers: true,
    contrast: false, targets: false, numbers: true, minTarget: 40, ...opts,
  };
  const issues = [];
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const CARD = '.o-face, [role="dialog"], .o-rail, .o-dock, .o-toasts > *, figure, .o-hero, .o-support > *, .o-pagehead, header, section';

  const rectOf = (r) => ({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
  const where = (el) => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 4 && e !== document.body; e = e.parentElement) {
      const cls = (typeof e.className === 'string' ? e.className : e.className?.baseVal || '').trim().split(/\s+/).filter(Boolean)[0];
      parts.unshift(e.tagName.toLowerCase() + (cls ? '.' + cls : ''));
    }
    return parts.join(' > ');
  };
  const textOf = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const add = (check, severity, el, detail) => issues.push({ check, severity, where: el ? where(el) : '', text: el ? textOf(el) : '', detail });

  const styleCache = new Map();
  const cs = (el) => {
    let s = styleCache.get(el);
    if (!s) { s = getComputedStyle(el); styleCache.set(el, s); }
    return s;
  };
  const shown = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const s = cs(e);
      if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const srOnly = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const s = cs(e);
      const r = e.getBoundingClientRect();
      if ((s.position === 'absolute' || s.position === 'fixed') && (r.width <= 1.5 || r.height <= 1.5)) return true;
      if (s.clip && s.clip !== 'auto' && /rect\(0/.test(s.clip.replace(/\s/g, ''))) return true;
      if (s.clipPath && /inset\(50%/.test(s.clipPath)) return true;
    }
    return false;
  };
  const inAriaHidden = (el) => !!el.closest('[aria-hidden="true"]');
  const intersect = (a, b) => {
    const left = Math.max(a.left, b.left), top = Math.max(a.top, b.top);
    const right = Math.min(a.right, b.right), bottom = Math.min(a.bottom, b.bottom);
    return right > left && bottom > top ? { left, top, right, bottom, width: right - left, height: bottom - top } : null;
  };
  // The part of a rect that is not clipped away by an overflow / clip-path ancestor.
  // `self`: the rect is the element's own content (text), which its own overflow clips too.
  const clipped = (el, r, self = false) => {
    let out = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    for (let e = self ? el : el.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      const s = cs(e);
      const clips = s.overflowX !== 'visible' || s.overflowY !== 'visible' || (s.clipPath && s.clipPath !== 'none') ||
        (e instanceof SVGSVGElement && s.overflow !== 'visible');
      if (!clips) continue;
      out = intersect(out, e.getBoundingClientRect());
      if (!out) return null;
    }
    return out;
  };
  const isScrollArea = (s) => /(auto|scroll)/.test(s.overflowX + s.overflowY);
  const main = document.querySelector('main') || document.body;
  const scope = o.scope ? document.querySelector(o.scope) || main : document.body;

  // ------------------------------------------------------------------ hscroll
  if (o.hscroll) {
    const docW = document.documentElement.scrollWidth;
    if (docW > vw + 1) add('hscroll', 'fail', null, `page scrolls horizontally: ${docW}px content in a ${vw}px viewport`);
    const stage = document.querySelector('.o-stage');
    if (stage && stage.scrollWidth > stage.clientWidth + 1) {
      add('hscroll', 'fail', stage, `content ${stage.scrollWidth}px wider than the ${stage.clientWidth}px scroller (clipped)`);
    }
    // the widest culprits
    const wide = [];
    for (const el of scope.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.right <= vw + 1) continue;
      const s = cs(el);
      if (s.position === 'fixed') continue;
      if (!shown(el) || srOnly(el)) continue;
      if (el.closest('.o-lattice, canvas')) continue;
      if (!clipped(el, r)) continue;  // entirely clipped by an ancestor
      wide.push(el);
    }
    // report only outermost culprits
    for (const el of wide) {
      if (wide.some((p) => p !== el && p.contains(el))) continue;
      add('hscroll', 'fail', el, `right edge at ${Math.round(el.getBoundingClientRect().right)}px > viewport ${vw}px`);
    }
  }

  // Text nodes with visible glyphs, in reading order.
  const textItems = [];
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.nodeValue || !n.nodeValue.trim()) continue;
    const el = n.parentElement;
    if (!el || el.closest('script, style, noscript, title, .o-lattice')) continue;
    if (!shown(el) || srOnly(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    // Glyph ink, not the font box: tight display numerals (line-height < 1) have font boxes that
    // reach into their neighbours without any visible collision. Ink ~ 0.8 em, centred.
    const fontPx = parseFloat(cs(el).fontSize) || 16;
    for (const raw of range.getClientRects()) {
      if (raw.width < 1 || raw.height < 1) continue;
      const ink = Math.min(raw.height, fontPx * 0.8);
      const inset = (raw.height - ink) / 2;
      const r = { left: raw.left, right: raw.right, top: raw.top + inset, bottom: raw.bottom - inset, width: raw.width, height: ink };
      const c = clipped(el, r, true);
      if (!c || c.width < 1 || c.height < 1) continue;
      textItems.push({ el, r: c, card: el.closest(CARD), kind: 'text' });
    }
  }

  // ------------------------------------------------------------------ overflow
  if (o.overflow) {
    const seen = new Set();
    for (const { el } of textItems) {
      if (seen.has(el)) continue;
      seen.add(el);
      for (let e = el; e && e !== scope && e.nodeType === 1; e = e.parentElement) {
        if (seen.has(e) && e !== el) break;
        seen.add(e);
        const s = cs(e);
        if (s.display === 'inline' || e instanceof SVGElement || inAriaHidden(e)) continue;
        if (isScrollArea(s)) break;  // intended scroll area: stop here
        const overX = e.scrollWidth - e.clientWidth;
        const overY = e.scrollHeight - e.clientHeight;
        const clipsX = s.overflowX !== 'visible';
        // A container whose child spills (e.g. an intended half-gutter bleed on phones) is not a
        // bug by itself: spill counts for the text's own element, clipping for any ancestor.
        // Content past the viewport is caught by the hscroll check.
        if (overX > 1 && (clipsX || e === el)) {
          if (s.textOverflow === 'ellipsis') add('overflow', 'info', e, `text truncated with an ellipsis (${overX}px hidden)`);
          else add('overflow', 'fail', e, `content ${overX}px wider than its box${clipsX ? ' (clipped)' : ' (spills out)'}`);
        }
        const clamped = s.webkitLineClamp && s.webkitLineClamp !== 'none';
        if (overY > 2 && s.overflowY !== 'visible') add('overflow', clamped ? 'info' : 'fail', e, clamped ? `text clamped to ${s.webkitLineClamp} lines with an ellipsis (${overY}px hidden)` : `content ${overY}px taller than its box (clipped)`);
        if (e.matches(CARD)) break;
      }
    }
  }

  // ------------------------------------------------------------------ overlap
  if (o.overlap) {
    const items = textItems.slice();
    // svg text too (Range rects cover it, but group by the svg's card)
    for (const c of scope.querySelectorAll('canvas:not(.o-lattice)')) {
      if (!shown(c)) continue;
      const r = c.getBoundingClientRect();
      if (r.width < 40 || r.height < 30) continue;
      const cr = clipped(c, r);
      if (cr) items.push({ el: c, r: cr, card: c.closest(CARD), kind: 'chart' });
    }
    // Fixed overlays (dock, kiosk bar, toasts) float over scrolling content on purpose; the dock
    // check below makes sure the page can always scroll clear of the bottom ones.
    const fixedOf = (el) => { for (let e = el; e && e.nodeType === 1; e = e.parentElement) if (cs(e).position === 'fixed') return e; return null; };
    for (const it of items) it.fixed = fixedOf(it.el);
    const reported = new Set();
    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        if (a.card !== b.card) continue;
        if (a.fixed !== b.fixed) continue;
        if (a.kind === 'chart' && b.kind === 'chart') continue;
        if (a.el === b.el && a.kind === 'text') continue;  // wrapped lines of one text
        if (a.el.contains(b.el) || b.el.contains(a.el)) {
          if (a.kind === 'text' && b.kind === 'text' && a.el !== b.el) {
            // nested inline text (e.g. a unit inside a value) only overlaps when glyphs collide
          } else if (a.kind === 'chart' || b.kind === 'chart') continue;
        }
        const x = intersect(a.r, b.r);
        if (!x) continue;
        const minH = Math.min(a.r.height, b.r.height);
        const minW = Math.min(a.r.width, b.r.width);
        if (x.width < 2 || x.height < 3 || x.height < 0.3 * minH || x.width < 0.15 * minW) continue;
        // text drawn on purpose over a chart (legends inside the plot) is tagged data-overlay
        const t = a.kind === 'chart' ? b : b.kind === 'chart' ? a : null;
        if (t && t.el.closest('[data-qa-overlay]')) continue;
        const key = where(a.el) + '|' + where(b.el);
        if (reported.has(key)) continue;
        reported.add(key);
        issues.push({
          check: 'overlap', severity: 'fail', where: where(a.el), text: textOf(a.el),
          detail: `overlaps ${b.kind === 'chart' ? 'chart ' : ''}"${textOf(b.el).slice(0, 40)}" (${where(b.el)}) by ${Math.round(x.width)}×${Math.round(x.height)}px`,
        });
      }
    }
  }

  // ------------------------------------------------------------------ charts
  if (o.charts) {
    for (const c of scope.querySelectorAll('canvas:not(.o-lattice), svg')) {
      if (!shown(c)) continue;
      if (c instanceof SVGSVGElement && c.ownerSVGElement) continue;
      const r = c.getBoundingClientRect();
      if (r.width < 40 || r.height < 30) continue;
      const card = c.closest(CARD);
      if (card) {
        const k = card.getBoundingClientRect();
        // A card that scrolls (a dialog body) is meant to hold content below its fold: only
        // a horizontal spill is a fault there.
        const scrolls = isScrollArea(cs(card));
        const out = Math.max(k.left - r.left, r.right - k.right, scrolls ? 0 : k.top - r.top, scrolls ? 0 : r.bottom - k.bottom);
        if (out > 1.5 && cs(card).overflow !== 'visible') add('charts', 'fail', c, `chart sticks out of its card by ${Math.round(out)}px (clipped)`);
        else if (out > 1.5) add('charts', 'fail', c, `chart sticks out of its card by ${Math.round(out)}px`);
      }
      if (r.right > vw + 1) add('charts', 'fail', c, `chart wider than the viewport (right ${Math.round(r.right)}px)`);
      if (c instanceof SVGSVGElement) {
        const svgClips = cs(c).overflow !== 'visible';
        const box = svgClips ? r : (card ? card.getBoundingClientRect() : r);
        const vertical = svgClips || !card || !isScrollArea(cs(card));
        for (const t of c.querySelectorAll('text')) {
          if (!shown(t) || !t.textContent.trim()) continue;
          const tr = t.getBoundingClientRect();
          if (tr.width === 0) continue;
          const out = Math.max(box.left - tr.left, tr.right - box.right, vertical ? box.top - tr.top : 0, vertical ? tr.bottom - box.bottom : 0);
          if (out > 1) add('charts', 'fail', t, `svg label "${t.textContent.trim().slice(0, 30)}" cut by ${Math.round(out)}px at the ${svgClips ? 'svg' : 'card'} edge`);
        }
      }
    }
  }

  // ------------------------------------------------------------------ popovers
  if (o.popovers) {
    for (const el of document.querySelectorAll('[role="dialog"], [role="menu"], [role="tooltip"], [role="listbox"], .o-toasts > *, .u-tooltip, [data-qa-popover]')) {
      if (!shown(el)) continue;
      const r = clipped(el, el.getBoundingClientRect());  // a toast scrolled inside its stack counts as its visible part
      if (!r) continue;
      if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
        add('popovers', 'fail', el, `outside the viewport: ${JSON.stringify(rectOf(r))} in ${vw}×${vh}`);
      }
    }
  }

  // ------------------------------------------------------------------ contrast
  if (o.contrast) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = (color) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000';
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    const over = (top, bottom) => {
      const a = top[3];
      return [0, 1, 2].map((i) => top[i] * a + bottom[i] * (1 - a)).concat(1);
    };
    const lum = (c) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const pageBg = rgba(cs(document.body).backgroundColor);
    const effectiveBg = (el) => {
      const layers = [];
      for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
        const s = cs(e);
        if (s.backgroundImage && s.backgroundImage !== 'none') return null;  // gradient / hatch: not decidable
        const c = rgba(s.backgroundColor);
        if (c[3] > 0) { layers.push(c); if (c[3] >= 0.999) break; }
      }
      let bg = pageBg[3] > 0 ? pageBg : [0, 0, 0, 1];
      for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);
      return bg;
    };
    const done = new Set();
    let undecidable = 0;
    for (const { el } of textItems) {
      if (done.has(el)) continue;
      done.add(el);
      if (el.closest('[disabled], [aria-disabled="true"]') || inAriaHidden(el) && !el.closest('.o-readout, [data-qa-contrast]')) continue;
      const s = cs(el);
      const isSvg = el instanceof SVGElement;
      let fg = rgba(isSvg ? s.fill : s.color);
      let opacity = 1;
      let fading = false;  // an inline, script-driven opacity (an enter / exit animation caught mid-way)
      for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
        const o = parseFloat(cs(e).opacity);
        opacity *= Number.isFinite(o) ? o : 1;
        if (e.style && e.style.opacity !== '' && parseFloat(e.style.opacity) < 0.98) fading = true;
        if (e.getAnimations && e.getAnimations().some((a) => a.playState === 'running')) fading = fading || opacity < 0.98;
      }
      if (fading) { add('contrast', 'info', el, `skipped: mid-animation (opacity ${opacity.toFixed(2)})`); continue; }
      const bg = effectiveBg(el);
      if (!bg) { undecidable++; continue; }
      fg = over([fg[0], fg[1], fg[2], fg[3] * opacity], bg);
      const size = parseFloat(s.fontSize);
      const bold = parseInt(s.fontWeight, 10) >= 700;
      const large = size >= 24 || (bold && size >= 18.66);
      const need = large ? 3 : 4.5;
      const got = ratio(fg, bg);
      if (got + 0.01 < need) add('contrast', 'fail', el, `contrast ${got.toFixed(2)}:1 < ${need}:1 (${Math.round(size)}px${bold ? ' bold' : ''})`);
    }
    if (undecidable) issues.push({ check: 'contrast', severity: 'info', where: '', text: '', detail: `${undecidable} text elements on gradient / hatched backgrounds not measured` });
  }

  // ------------------------------------------------------------------ targets
  if (o.targets) {
    for (const el of scope.querySelectorAll('button, a[href], input, select, textarea, summary, [role="button"], [role="radio"], [role="checkbox"], [role="switch"], [role="tab"], [tabindex]:not([tabindex="-1"])')) {
      if (!shown(el) || srOnly(el) || inAriaHidden(el)) continue;
      if (el.closest('[disabled]')) continue;
      if (el.tagName === 'A' && el.closest('p') && cs(el).display === 'inline') continue;  // inline text link (WCAG exception)
      const r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) continue;  // off screen (e.g. a skip link before focus)
      // An element may enlarge its hit area with an invisible, absolutely positioned pseudo
      // element of explicit size (measured here, not declared).
      let hitW = 0, hitH = 0;
      for (const pseudo of ['::before', '::after']) {
        const ps = getComputedStyle(el, pseudo);
        if (ps.content === 'none' || ps.display === 'none' || ps.position !== 'absolute' || ps.pointerEvents === 'none') continue;
        const pw = parseFloat(ps.width), ph = parseFloat(ps.height);
        if (Number.isFinite(pw) && Number.isFinite(ph)) { hitW = Math.max(hitW, pw); hitH = Math.max(hitH, ph); }
      }
      const w = Math.max(r.width, hitW), h = Math.max(r.height, hitH);
      if (w < o.minTarget - 0.5 || h < o.minTarget - 0.5) add('targets', 'fail', el, `tap target ${Math.round(w)}×${Math.round(h)}px < ${o.minTarget}px`);
    }
  }

  // ------------------------------------------------------------------ numbers
  if (o.numbers) {
    const bad = /(^|[\s(:=])(NaN|undefined|null|N\/A|-?Infinity)(?=$|[\s,.;)%])|(^|\s)--(\s|$)/;
    const seen = new Set();
    for (const { el } of textItems) {
      if (seen.has(el)) continue;
      seen.add(el);
      const t = el.textContent || '';
      if (bad.test(t) && !el.closest('code, pre, [data-qa-allow-text]')) add('numbers', 'fail', el, `unexpected value text`);
    }
  }

  // ------------------------------------------------------------------ text size
  // Rendered size: HTML from the computed font size, SVG text from its on-screen glyph box (an
  // svg scaled down to a phone shrinks its text with it).
  if (o.textsize !== false) {
    const seen = new Set();
    for (const { el } of textItems) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (inAriaHidden(el) && !el.closest('svg')) continue;
      let px;
      if (el instanceof SVGElement) {
        const svg = el.ownerSVGElement || el;
        const ctm = el.getScreenCTM && el.getScreenCTM();
        const scale = ctm ? Math.hypot(ctm.a, ctm.b) : 1;
        px = (parseFloat(cs(el).fontSize) || 16) * scale;
        if (!svg) continue;
      } else {
        px = parseFloat(cs(el).fontSize) || 16;
      }
      if (px < (o.minText ?? 11) - 0.05) add('textsize', 'fail', el, `text renders at ${px.toFixed(1)}px (< ${o.minText ?? 11}px)`);
    }
  }

  // ------------------------------------------------------------------ formats (collect only)
  if (o.formats) {
    const re = /([-−+]?\d{1,3}(?:,\d{3})+(?:\.\d+)?|[-−+]?\d+(?:\.\d+)?)\s?(mV|mΩ|Wh|Ah|°C|V|A|W|%)(?![A-Za-z0-9])/g;
    const seen = new Set();
    for (const { el } of textItems) {
      if (seen.has(el)) continue;
      seen.add(el);
      // the element that owns the value text (rolling numerals are split per digit)
      const owner = el.closest('.o-readout__num, .o-roll') ? el.closest('.o-readout__row, .o-roll') || el : el;
      if (owner !== el && seen.has(owner)) continue;
      seen.add(owner);
      const raw = (owner.textContent || '').replace(/\s+/g, ' ').trim();
      if (raw.length > 160) continue;
      const s = cs(el);
      const tabular = /tabular-nums/.test(s.fontVariantNumeric) || /mono/i.test(s.fontFamily);
      for (const m of raw.matchAll(re)) {
        const num = m[1];
        const decimals = num.includes('.') ? num.split('.')[1].length : 0;
        issues.push({ check: 'format', severity: 'info', where: where(owner), text: raw.slice(0, 80), detail: JSON.stringify({ value: num, unit: m[2], decimals, tabular }) });
      }
    }
  }

  // ------------------------------------------------------------------ dock (scrolls; run last)
  if (o.dock) {
    const stage = document.querySelector('.o-stage');
    for (const dock of document.querySelectorAll('.o-dock, .o-kiosk-bar')) {
    if (dock && shown(dock) && stage) {
      const prev = stage.scrollTop;
      stage.style.scrollBehavior = 'auto';
      stage.scrollTop = stage.scrollHeight;
      const dockTop = dock.getBoundingClientRect().top;
      let lowest = null;
      for (const el of main.querySelectorAll('*')) {
        if (el.children.length && !el.matches('button, a, input, canvas, svg, img, .o-readout')) continue;
        if (!shown(el) || srOnly(el)) continue;
        const s = cs(el);
        if (s.position === 'fixed') continue;
        const r = clipped(el, el.getBoundingClientRect());
        if (!r) continue;
        if (!lowest || r.bottom > lowest.r.bottom) lowest = { el, r };
      }
      if (lowest && lowest.r.bottom > dockTop - 4) {
        add('dock', 'fail', lowest.el, `last content ends at ${Math.round(lowest.r.bottom)}px, ${dock.className.split(' ')[0]} starts at ${Math.round(dockTop)}px (hidden behind it at full scroll)`);
      }
      stage.scrollTop = prev;
    }
    }
  }

  return issues;
}
