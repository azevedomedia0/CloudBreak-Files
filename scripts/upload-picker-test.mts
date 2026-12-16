/**
 * Regression test: the hidden upload <input type="file"> must add every picked file.
 * Needs a dev server (npm run dev) and Playwright (npm i --no-save playwright && npx playwright install chromium).
 * Run: BASE_URL=http://localhost:3000 npx tsx scripts/upload-picker-test.mts
 */

// Playwright is not a project dependency; load it by variable name so `npm run lint` does not need its types.
const playwrightModule = 'playwright';
const { chromium } = await import(playwrightModule);

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(BASE_URL);

const input = page.locator('input[type="file"]').first();
await input.waitFor({ state: 'attached' });
await input.setInputFiles([
  { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') },
  { name: 'b.txt', mimeType: 'text/plain', buffer: Buffer.from('b') },
  { name: 'c.txt', mimeType: 'text/plain', buffer: Buffer.from('c') },
]);

const toast = page.getByText(/Added 3 file\(s\)/).first();
let text: string | null = null;
try {
  await toast.waitFor({ timeout: 10_000 });
  text = await toast.textContent();
} catch {
  /* reported below */
}
await browser.close();

if (!text) throw new Error('expected a toast reporting 3 uploaded files, got none');
console.log(`ok: ${text}`);
