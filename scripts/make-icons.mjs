// Renders the PNG app icons from the SVG sources. Needs a Chromium that Playwright can find:
//   npx playwright install chromium && node scripts/make-icons.mjs
import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const dir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'packages',
  'client',
  'public',
  'icons',
);
const jobs = [
  ['icon.svg', 'icon-192.png', 192],
  ['icon.svg', 'icon-512.png', 512],
  ['icon-maskable.svg', 'icon-maskable-512.png', 512],
];

const browser = await chromium.launch(
  process.env.KIKAO_CHROME ? { executablePath: process.env.KIKAO_CHROME } : {},
);
const page = await browser.newPage();
for (const [src, out, size] of jobs) {
  const svg = readFileSync(join(dir, src), 'utf8');
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
  );
  await page.screenshot({ path: join(dir, out), omitBackground: true });
}
await browser.close();
console.log('icons written to', dir);
