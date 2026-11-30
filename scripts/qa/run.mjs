/**
 * Shared Playwright runner for the layout QA (scripts/qa-layout.mjs and the full audit).
 * Starts a Vite dev server, drives the system Google Chrome (no browser download; falls back to
 * Playwright's own Chromium if Chrome is missing), visits pages in a given state and size, runs
 * the in-page checks (layout-checks.mjs) and optionally saves a full-page screenshot.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { layoutChecks } from './layout-checks.mjs';

export const PAGES = [
  { id: 'overview', path: '/' },
  { id: 'live', path: '/live' },
  { id: 'health', path: '/health' },
  { id: 'history', path: '/history' },
  { id: 'alerts', path: '/alerts' },
  { id: 'system', path: '/system' },
];

const mobile = (w, h) => ({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const desk = (w, h, dsf = 1) => ({ viewport: { width: w, height: h }, deviceScaleFactor: dsf });
export const SIZES = {
  '360x740': { ...mobile(360, 740), touch: true },
  '390x844': { ...mobile(390, 844), touch: true },
  '768x1024': { viewport: { width: 768, height: 1024 }, deviceScaleFactor: 2, hasTouch: true, touch: true },
  '1024x768': desk(1024, 768),
  '1280x800': desk(1280, 800),
  '1440x900': desk(1440, 900),
  '1920x1080': desk(1920, 1080),
  '2560x1440': desk(2560, 1440),
  // Browser zoom: CSS viewport shrinks, device pixels per CSS pixel grow.
  '1280x800@125': desk(1024, 640, 1.25),
  '1280x800@150': desk(853, 533, 1.5),
  // Print preview (A4 at 96 dpi)
  print: { viewport: { width: 794, height: 1123 }, deviceScaleFactor: 1, print: true },
};

/** Persisted store values (zustand `persist` JSON) written before the app loads. */
export function storageFor({ mode = 'DEMO', alerts = [], prefs = {} } = {}) {
  return {
    'battvision.meta.v2': JSON.stringify({ state: { mode, timeAccel: 1, sampleRateMs: 1000 }, version: 0 }),
    'battvision.preferences.v3': JSON.stringify({
      state: { prefs: { bootAnimationEnabled: false, motion: 'reduce', packRenderer: 'auto', packAutoFallback: false, alertSound: false, kioskCycle: false, ...prefs } },
      version: 0,
    }),
    'battvision.alerts.v2': JSON.stringify({ state: { alerts }, version: 0 }),
  };
}

export async function startServer(port = 4173) {
  const server = await createServer({ server: { port, strictPort: false, host: '127.0.0.1' }, logLevel: 'error', clearScreen: false });
  await server.listen();
  const url = server.resolvedUrls?.local?.[0]?.replace(/\/$/, '') ?? `http://127.0.0.1:${port}`;
  return { server, url };
}

export async function launch() {
  try {
    return await chromium.launch({ channel: 'chrome' });
  } catch {
    return chromium.launch();  // Playwright's Chromium, if installed
  }
}

const FULL_PAGE_CSS = `
  .o-app { height: auto !important; min-height: 100vh !important; overflow: visible !important; }
  .o-stage { overflow: visible !important; height: auto !important; }
  .o-dock { position: absolute !important; top: auto !important; bottom: 12px !important; }
`;

/**
 * Opens one page in one state and size. `state.setup(page)` runs after the page is ready
 * (clicks, fast-forward, scenario); `state.storage` seeds localStorage first.
 */
export async function visit(browser, base, pageDef, sizeName, state, { shotDir = null, checks = {}, settleMs = 1500 } = {}) {
  const size = SIZES[sizeName];
  const context = await browser.newContext({
    viewport: size.viewport,
    deviceScaleFactor: size.deviceScaleFactor,
    isMobile: !!size.isMobile,
    hasTouch: !!size.hasTouch,
    reducedMotion: state.motion === 'full' ? 'no-preference' : 'reduce',
    colorScheme: 'dark',
  });
  const storage = state.storage ?? storageFor();
  await context.addInitScript((entries) => {
    if (sessionStorage.getItem('qa.seeded')) return;  // seed once; later reloads keep app state
    for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v);
    sessionStorage.setItem('qa.seeded', '1');
    sessionStorage.setItem('battvision.boot.v2', '1');  // boot sequence already seen
  }, storage);
  const page = await context.newPage();
  if (size.touch) {
    // Playwright's hasTouch does not switch the pointer media features; a real phone or tablet
    // matches (pointer: coarse) and (hover: none), which the touch-target CSS relies on.
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'pointer', value: 'coarse' }, { name: 'any-pointer', value: 'coarse' },
        { name: 'hover', value: 'none' }, { name: 'any-hover', value: 'none' },
        { name: 'prefers-reduced-motion', value: state.motion === 'full' ? 'no-preference' : 'reduce' },
        { name: 'prefers-color-scheme', value: 'dark' },
      ],
    });
  }
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(String(e.message || e)));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  await page.goto(base + pageDef.path, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('main', { timeout: 15000 });
  await page.waitForTimeout(settleMs);
  if (state.setup) await state.setup(page, pageDef, sizeName);
  if (size.print) await page.emulateMedia({ media: 'print' });
  await page.waitForTimeout(300);

  const opts = {
    contrast: !!checks.contrast,
    formats: !!checks.formats,
    targets: !!checks.targets && !!size.touch,
    dock: !size.print,
    ...checks.overrides,
  };
  const issues = await page.evaluate(layoutChecks, opts);
  let shot = null;
  if (shotDir) {
    mkdirSync(shotDir, { recursive: true });
    shot = `${state.id}__${pageDef.id}__${sizeName}.jpg`;
    const style = size.print ? null : await page.addStyleTag({ content: FULL_PAGE_CSS });
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(shotDir, shot), fullPage: true, type: 'jpeg', quality: 72 });
    if (style) await style.evaluate((n) => n.remove());
  }
  await context.close();
  return { page: pageDef.id, size: sizeName, state: state.id, issues, consoleErrors, shot };
}

export function writeJson(path, data) {
  writeFileSync(path, JSON.stringify(data, null, 1));
}
