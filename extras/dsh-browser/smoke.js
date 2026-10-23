/**
 * Standalone smoke test for the browser engine (no DSH involved).
 *
 * Launches Chrome (visible), opens the app, screenshots, clicks a nav item,
 * types into a field, evaluates JS, lists tabs, and reports console errors.
 *
 * Usage: node smoke.js [url]
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BrowserSession } from './lib/cdp.js';

const url = process.argv[2] ?? 'https://chessrun.netlify.app/auth/login';
const outDir = join(import.meta.dirname, 'shots');
const session = new BrowserSession({
  userDataDir: join(process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.', 'dsh-browser', 'smoke-profile'),
  headless: false,
  viewport: { width: 1280, height: 800 },
});

function report(label, value) {
  console.log(`  ${label}: ${value}`);
}

try {
  console.log(`opening ${url}`);
  const targetId = await session.openPage(url);
  const info = await session.describe(targetId);
  report('title', info.title);
  report('url', info.url);

  const shot = await session.screenshot(targetId);
  const shotPath = join(outDir, 'login.png');
  await mkdir(outDir, { recursive: true });
  await writeFile(shotPath, shot);
  report('screenshot', `${shot.length} bytes -> ${shotPath}`);

  const text = await session.pageText(targetId, { maxChars: 300 });
  report('visible text', JSON.stringify(text.slice(0, 200)));

  // Type into the email field and read the value back through the page.
  const typed = await session.type({ targetId, selector: 'input#email', text: 'smoke@example.com' });
  report('typed email value', typed.value);

  // Evaluate: count form controls.
  const inputs = await session.evaluate('document.querySelectorAll("input").length', { targetId });
  report('input count', inputs);

  // Tabs: open a second page, list, activate the first, close the second.
  const second = await session.openPage('https://example.com');
  let pages = await session.listPages();
  report('tabs after open', pages.map((page) => page.url).join(' | '));
  await session.closePage(second);
  pages = await session.listPages();
  report('tabs after close', pages.map((page) => page.url).join(' | '));

  const logs = session.consoleEntries(targetId, { limit: 10 });
  report('console entries', logs.length ? JSON.stringify(logs.slice(-3)) : 'none');

  console.log('\nSMOKE OK');
} catch (error) {
  console.error('\nSMOKE FAILED:', error.message);
  process.exitCode = 1;
} finally {
  await session.close({ killChrome: true });
}
