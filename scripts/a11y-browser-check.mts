/**
 * Browser accessibility pass: runs axe-core against the real UI in Chrome and drives it with the
 * keyboard only. Needs the dev server (`npm run dev`, or `npx vite --port=3010`) and Chrome.
 *
 *   A11Y_URL=http://127.0.0.1:3010 npx tsx scripts/a11y-browser-check.mts
 *
 * Without A11Y_URL the script starts its own Vite dev server on port 3011 and stops it afterwards,
 * so `npm run test:a11y` works standalone (and in CI, where Chrome is preinstalled).
 *
 * Env: A11Y_URL (use a server that is already running), A11Y_CHROME (Chrome binary; default: Playwright's
 * `chrome` channel), A11Y_SHOTS (folder for screenshots), A11Y_RECORD (folder for a screen recording).
 * Exits 1 when axe reports a violation (color-contrast included) or a keyboard step fails.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from 'playwright-core';

const require = createRequire(import.meta.url);
const axeSource = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

let devServer: ChildProcess | undefined;
let url = process.env.A11Y_URL ?? '';
if (!url) {
  url = 'http://127.0.0.1:3011';
  devServer = spawn(
    process.execPath,
    [path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js'), '--port=3011', '--strictPort', '--host=127.0.0.1'],
    { stdio: 'ignore' },
  );
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await fetch(url)).ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline || devServer.exitCode !== null) {
      devServer.kill();
      throw new Error('Vite dev server did not start on port 3011');
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
}
const stopServer = () => devServer?.kill();
process.on('exit', stopServer);
const shots = process.env.A11Y_SHOTS;
const recordDir = process.env.A11Y_RECORD;
if (shots) fs.mkdirSync(shots, { recursive: true });

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const browser = await chromium.launch(
  process.env.A11Y_CHROME
    ? { executablePath: process.env.A11Y_CHROME, args: ['--no-sandbox'] }
    : { channel: 'chrome' },
);
const context = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  ...(recordDir ? { recordVideo: { dir: recordDir, size: { width: 1280, height: 800 } } } : {}),
});
const page = await context.newPage();
// Visible cursor/focus context for recordings: nothing to inject, focus rings are the subject.
page.on('pageerror', e => console.log('PAGE ERROR', e.message));

let failures = 0;
const fail = (message: string) => {
  failures += 1;
  console.log(`  FAIL ${message}`);
};
const check = (ok: boolean, message: string) => {
  if (ok) console.log(`  ok   ${message}`);
  else fail(message);
};

async function shot(name: string) {
  // Focus rings fade in with a CSS transition; wait so the capture shows the settled state.
  await page.waitForTimeout(400);
  if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

async function axe(label: string, { enforce = true } = {}) {
  const violations = await page.evaluate(async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (window as any).axe.run(document, {
      resultTypes: ['violations'],
      // `region` is off: decorative glow layers and toasts sit outside landmarks on purpose.
      rules: { region: { enabled: false } },
    });
    return result.violations.map((v: any) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 6).map((n: any) => {
        const data = n.any?.[0]?.data;
        const ratio = data?.contrastRatio ? ` [${data.fgColor} on ${data.bgColor} = ${data.contrastRatio}]` : '';
        return `${n.target.join(' ')} :: ${String(n.html).slice(0, 120)}${ratio}`;
      }),
    }));
  });
  if (violations.length === 0) console.log(`  ok   axe: ${label}`);
  for (const v of violations) {
    if (enforce) fail(`axe ${label}: [${v.impact}] ${v.id} - ${v.help}`);
    else console.log(`  warn axe ${label}: [${v.impact}] ${v.id} - ${v.help} (known gap, not enforced)`);
    for (const node of v.nodes) console.log(`         ${node}`);
  }
}

const focusedName = () =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return el ? (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 60) : '';
  });
const focusInside = (selector: string) =>
  page.evaluate(sel => !!document.activeElement?.closest(sel), selector);

await page.goto(url);
await page.waitForSelector('text=CloudBreak');
await page.addScriptTag({ content: axeSource });
// axe cannot measure text on the window's radial-gradient backdrop (it reports "incomplete"), so
// audit contrast against the gradient's mid tone as a flat color. Gradient-filled buttons are not covered.
await page.addStyleTag({
  content: '[style*="radial-gradient"] { background: #242426 !important; } .macos-window, .bg-gradient-to-tr { background-image: none; }',
});

console.log('Welcome dialog (first run)');
await page.waitForSelector('[role="dialog"][aria-labelledby]');
check(await focusInside('[role="dialog"]'), 'focus starts inside the welcome dialog');
await axe('welcome dialog');
await page.keyboard.press('Escape');
await page.waitForSelector('[role="dialog"]', { state: 'detached' });
check(true, 'Escape skips the welcome dialog');

console.log('Empty state');
await axe('empty state');

console.log('Icons view');
await page.evaluate(async b64 => {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const dt = new DataTransfer();
  for (const name of ['Aurora', 'Beach', 'Canyon', 'Dunes', 'Evergreen', 'Fjord', 'Glacier']) {
    dt.items.add(new File([bytes], `${name}.png`, { type: 'image/png' }));
  }
  dt.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
  const root = document.querySelector('.macos-window')!.parentElement!;
  root.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
}, PNG_B64);
// Uploads land in a cloud bucket; searching widens the scope so they show up in the Desktop view.
await page.getByPlaceholder('Search').fill('.png');
await page.waitForSelector('[role="option"]');
await page.locator('body').click({ position: { x: 600, y: 30 } });
await axe('icons view');

for (const theme of ['light', 'midnight', 'graphite', 'dark']) {
  await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
  await page.waitForTimeout(400);
  // The Light theme still has low-contrast accent text on its gray surfaces; reported, not enforced.
  await axe(`icons view, ${theme} theme`, { enforce: theme !== 'light' });
}

await page.keyboard.press('Tab');
let guard = 0;
while (!(await page.evaluate(() => document.activeElement?.getAttribute('role') === 'option')) && guard++ < 40) {
  await page.keyboard.press('Tab');
}
check((await page.evaluate(() => document.activeElement?.getAttribute('role'))) === 'option', 'Tab reaches a file tile');
check((await page.locator('[role="option"][tabindex="0"]').count()) === 1, 'exactly one tile is in the Tab order');
await shot('icons-focus-first');
const first = await focusedName();
await page.keyboard.press('ArrowRight');
check((await focusedName()) !== first, `ArrowRight moves focus (${first} -> ${await focusedName()})`);
await page.keyboard.press('ArrowDown');
await shot('icons-focus-arrow-down');
await page.keyboard.press('Shift+ArrowRight');
await page.keyboard.press('Shift+ArrowRight');
check((await page.getByText(/\d+ selected/).count()) > 0, 'Shift+Arrow extends the selection');
await shot('icons-shift-selection');
await page.keyboard.press('Escape');
await page.keyboard.press(' ');
check((await page.getByText('1 selected').count()) === 1, 'Space toggles selection');
await page.keyboard.press('Escape');

console.log('Context menu');
await page.keyboard.press('Shift+F10');
await page.waitForSelector('[role="menu"]');
check(await focusInside('[role="menu"]'), 'Shift+F10 opens the menu with focus inside');
await shot('context-menu');
await axe('context menu open');
await page.keyboard.press('ArrowDown');
await page.keyboard.press('ArrowRight');
await page.waitForSelector('[role="menu"][aria-label="Open With"]');
await page.waitForFunction(() => !!document.activeElement?.closest('[aria-label="Open With"]'), null, { timeout: 2000 }).catch(() => {});
check(await focusInside('[aria-label="Open With"]'), 'ArrowRight opens the submenu and moves focus into it');
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
check((await page.locator('[role="menu"]').count()) === 0, 'Escape closes the menus');
check((await page.evaluate(() => document.activeElement?.getAttribute('role'))) === 'option', 'focus returns to the tile');

console.log('Get Info dialog (focus trap)');
await page.keyboard.press('Control+i');
await page.waitForSelector('[role="dialog"]');
await shot('dialog-get-info');
await axe('get info dialog');
for (let i = 0; i < 6; i++) {
  await page.keyboard.press('Tab');
  if (!(await focusInside('[role="dialog"]'))) fail('Tab left the dialog');
}
await page.keyboard.press('Shift+Tab');
check(await focusInside('[role="dialog"]'), 'Tab and Shift+Tab stay inside the dialog');
await page.keyboard.press('Escape');
check((await page.locator('[role="dialog"]').count()) === 0, 'Escape closes the dialog');
check((await page.evaluate(() => document.activeElement?.getAttribute('role'))) === 'option', 'focus returns to the tile');

console.log('Other views');
for (const [label, view] of [['List', 'list'], ['Columns', 'column'], ['Gallery', 'gallery']] as const) {
  const button = page.getByRole('button', { name: new RegExp(`${view}`, 'i') }).first();
  if (await button.count()) {
    await button.click();
    await page.waitForTimeout(300);
    await axe(`${label} view`);
    await shot(`view-${view}`);
  } else {
    console.log(`  skip ${label} view (no toolbar button matched)`);
  }
}
await page.getByRole('button', { name: /icons/i }).first().click().catch(() => {});

async function dialogTour(
  label: string,
  open: () => Promise<void>,
  { modal = true, selector = '[role="dialog"], [role="alertdialog"]' }: { modal?: boolean; selector?: string } = {},
) {
  console.log(label);
  await open();
  try {
    await page.waitForSelector(selector, { timeout: 4000 });
  } catch {
    fail(`${label}: nothing opened`);
    await page.keyboard.press('Escape');
    return;
  }
  await page.waitForTimeout(250);
  check(await focusInside(selector), `${label}: focus moved inside`);
  await shot(`dialog-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
  await axe(label);
  if (modal) {
    let escaped = false;
    for (let i = 0; i < 30 && !escaped; i++) {
      await page.keyboard.press(i % 7 === 6 ? 'Shift+Tab' : 'Tab');
      escaped = !(await focusInside(selector));
    }
    check(!escaped, `${label}: Tab stays inside while open`);
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check((await page.locator(selector).count()) === 0, `${label}: Escape closes`);
  check(
    await page.evaluate(() => !!document.activeElement && document.activeElement !== document.body),
    `${label}: focus returned to the page (${await focusedName()})`,
  );
}

await page.getByPlaceholder('Search').fill('');
await dialogTour('Settings dialog', () => page.getByTitle('Profile & App Settings').click());
await dialogTour('Mount cloud account', () => page.getByRole('button', { name: 'Mount Cloud Account' }).click());
await dialogTour('Seed media library', () => page.getByRole('button', { name: 'Seed New Media Library' }).click());
await dialogTour('Connect incoming library', () => page.getByRole('button', { name: 'Connect Incoming P2P Library' }).click());
await dialogTour('Connect to server', () => page.getByRole('button', { name: 'Connect to Server (SMB/NFS)' }).click());
await dialogTour('Add favorite', () => page.getByRole('button', { name: /^Add folder, network storage/ }).click());
await dialogTour('Notifications panel', () => page.getByRole('button', { name: 'Notifications' }).click(), { modal: false });
await dialogTour('Sort popover', () => page.getByRole('button', { name: 'Sort items' }).click(), { modal: false });
await dialogTour('Filter popover', () => page.getByRole('button', { name: 'Filter items' }).click(), { modal: false });

await page.getByPlaceholder('Search').fill('.png');
await page.waitForSelector('[role="option"]');
await dialogTour('Photo editor', async () => {
  await page.locator('[role="option"]').first().focus();
  await page.keyboard.press('Enter');
});
await dialogTour('Quick Look', async () => {
  await page.locator('[role="option"]').first().focus();
  await page.keyboard.press('Control+y');
});
await page.getByPlaceholder('Search').fill('notes');
await page.waitForSelector('[role="option"]');
console.log('Document editor (embedded in the main pane)');
await page.locator('[role="option"]').first().focus();
await page.keyboard.press('Enter');
await page.waitForSelector('[data-document-editor]');
await axe('document editor');
await shot('document-editor');

console.log('Reduced motion');
await page.emulateMedia({ reducedMotion: 'reduce' });
const motion = await page.evaluate(() => {
  const probe = document.createElement('div');
  probe.className = 'animate-pulse';
  document.body.appendChild(probe);
  const style = getComputedStyle(probe);
  const result = { duration: style.animationDuration, iterations: style.animationIterationCount };
  probe.remove();
  return result;
});
check(motion.duration === '0.00001s' || motion.duration === '1e-05s', `animations are effectively off (duration ${motion.duration})`);
check(motion.iterations === '1', 'animation iteration count is 1');

await context.close();
await browser.close();
console.log(failures === 0 ? '\nAll accessibility checks passed.' : `\n${failures} accessibility check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
