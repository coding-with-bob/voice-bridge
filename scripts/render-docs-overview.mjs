// Render the README cover from the HTML's actual SVG and styles, never a second diagram.
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(process.argv[2] || resolve(root, 'docs/voice-bridge-overview.png'));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 2048, height: 1400 }, deviceScaleFactor: 1, colorScheme: 'dark' });
  await page.goto(pathToFileURL(resolve(root, 'docs/voice-bridge-visual.html')).href);
  await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
  await page.addStyleTag({ content: '.wrap { max-width: none; } .breakout { width: 2000px; }' });
  await page.evaluate(() => document.fonts.ready);
  const diagram = page.locator('#architecture-overview');
  await diagram.screenshot({ path: output, animations: 'disabled' });
  console.log(output);
} finally { await browser.close(); }
