#!/usr/bin/env node
/**
 * npm run qa:layout
 *
 * Visits every page in DEMO mode at 360, 768 and 1440 px wide and fails (exit 1) on horizontal
 * scroll, text overflowing its box, overlapping text / charts in a card, charts sticking out of
 * their card, content hidden behind the bottom dock, popovers outside the viewport, text drawn
 * below 11 px, or (on the touch sizes) tap targets under 40 px. Uses the system Google Chrome through
 * Playwright (no browser download).
 *
 *   npm run qa:layout                       check only
 *   npm run qa:layout -- --shots <dir>      also save full-page screenshots
 *   npm run qa:layout -- --sizes 360x740,1440x900 --pages live,health
 */
import { PAGES, launch, startServer, storageFor, visit } from './qa/run.mjs';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const sizes = (arg('--sizes') ?? '360x740,768x1024,1440x900').split(',');
const pageIds = arg('--pages')?.split(',');
const shotDir = arg('--shots') ?? null;
const FAILING = new Set(['hscroll', 'overflow', 'overlap', 'charts', 'dock', 'popovers', 'textsize', 'targets']);

// DEMO with a few simulated minutes of data, so scopes and lanes are populated.
const demo = {
  id: 'demo',
  storage: storageFor({ mode: 'DEMO' }),
  setup: async (page) => {
    await page.evaluate(() => window.__bvSimFastForward?.(180));
    await page.waitForTimeout(800);
  },
};

const { server, url } = await startServer(4173);
const browser = await launch();
let failures = 0;
try {
  for (const pageDef of PAGES.filter((p) => !pageIds || pageIds.includes(p.id))) {
    for (const size of sizes) {
      const result = await visit(browser, url, pageDef, size, demo, { shotDir, checks: { targets: true } });
      const bad = result.issues.filter((i) => i.severity === 'fail' && FAILING.has(i.check));
      failures += bad.length;
      console.log(`${bad.length ? 'FAIL' : 'ok  '}  ${pageDef.id.padEnd(9)} ${size.padEnd(10)} ${bad.length} issue(s)`);
      for (const i of bad) console.log(`        [${i.check}] ${i.where}  "${i.text}"  ${i.detail}`);
      if (result.consoleErrors.length) console.log(`        console: ${result.consoleErrors.slice(0, 3).join(' | ')}`);
    }
  }
} finally {
  await browser.close();
  await server.close();
}
console.log(failures ? `\nqa:layout FAILED: ${failures} issue(s)` : '\nqa:layout passed');
process.exit(failures ? 1 : 0);
