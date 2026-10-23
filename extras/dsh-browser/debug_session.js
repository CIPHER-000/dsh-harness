/**
 * Exercise BrowserSession against a real page, then a second run that must
 * reuse the very same browser (proving port ownership works).
 */

import { BrowserSession } from './lib/cdp.js';

const url = process.argv[2] ?? 'https://chessrun.netlify.app/auth/login';
const share = {};

function makeSession() {
  return new BrowserSession({
    userDataDir: 'C:\\Users\\USER\\AppData\\Local\\Temp\\dsh-browser-debug-profile',
    stateFile: 'C:\\Users\\USER\\AppData\\Local\\Temp\\dsh-browser-debug-profile\\state.json',
    headless: false,
    viewport: { width: 1280, height: 800 },
    launchTimeoutMs: 25000,
    chromeStdio: 'inherit',
    log: (line) => console.log(`   ${line}`),
  });
}

async function step(label, fn) {
  try {
    const value = await fn();
    console.log(`[ok]   ${label}` + (value === undefined ? '' : ` -> ${typeof value === 'object' ? JSON.stringify(value).slice(0, 200) : value}`));
    return value;
  } catch (error) {
    console.log(`[FAIL] ${label}: ${error.message}`);
    throw error;
  }
}

const session = makeSession();
try {
  const targetId = await step('openPage', () => session.openPage(url));
  await step('url', () => session.currentUrl(targetId));
  await step('screenshot bytes', async () => (await session.screenshot(targetId)).length);
  await step('title', () => session.title(targetId));
  await step('evaluate', () => session.evaluate('1 + 1', { targetId }));
  await step('type into #email', () => session.type({ targetId, selector: 'input#email', text: 'probe@example.com' }));
  await step('waitForSelector button', () => session.waitForSelector('button[type=submit]', { targetId, timeoutMs: 5000 }));
  await step('pageText', async () => (await session.pageText(targetId, { maxChars: 60 })).slice(0, 50));
  share.targetId = targetId;
} finally {
  // Deliberately do NOT close the browser: the next run must reuse it.
  console.log('\nrun 1 done (leaving browser open)');
}
