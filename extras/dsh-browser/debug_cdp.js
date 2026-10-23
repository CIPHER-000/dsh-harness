/**
 * Minimal, verbose CDP sequence against a freshly launched Chrome.
 * Prints every step so a failure names its own cause.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9333;
const profile = mkdtempSync(join(tmpdir(), 'dsh-cdp-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('profile:', profile);
const child = spawn(
  CHROME,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,800',
    'about:blank',
  ],
  { stdio: 'inherit' },
);
child.on('exit', (code, signal) => console.log(`chrome exited: code=${code} signal=${signal}`));

let version = null;
for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      version = await res.json();
      break;
    }
  } catch {
    /* not up yet */
  }
  await sleep(250);
}
if (!version) {
  console.log('FAILED: no devtools endpoint');
  child.kill();
  process.exit(1);
}
console.log('browser:', version.Browser, '| ws:', version.webSocketDebuggerUrl);

const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', (e) => reject(new Error(`ws error ${e?.message ?? ''}`)), { once: true });
});
console.log('ws open');

let nextId = 1;
const pending = new Map();
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id !== undefined) {
    const entry = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(`${msg.method}: ${msg.error.message}`));
    else entry.resolve(msg.result);
  }
});
ws.addEventListener('close', (e) => console.log(`ws closed: code=${e.code} reason=${e.reason}`));

function send(method, params = {}, sessionId) {
  const id = nextId++;
  const payload = { id, method, params };
  if (sessionId) payload.sessionId = sessionId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    ws.send(JSON.stringify(payload));
  });
}

try {
  console.log('Browser.getVersion ->', JSON.stringify(await send('Browser.getVersion')).slice(0, 120));

  const targetsBefore = await send('Target.getTargets');
  console.log('targets before:', targetsBefore.targetInfos.map((t) => `${t.type}:${t.url}`).join(' | '));

  const created = await send('Target.createTarget', { url: 'https://example.com' });
  console.log('createTarget ->', created.targetId);

  const attached = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
  const sessionId = attached.sessionId;
  console.log('attach ->', sessionId);

  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  console.log('domains enabled');

  const nav = await send('Page.navigate', { url: 'https://example.com' }, sessionId);
  console.log('navigate ->', JSON.stringify(nav).slice(0, 120));
  await sleep(1500);

  const evaluated = await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, sessionId);
  console.log('title ->', JSON.stringify(evaluated.result));

  const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  console.log('screenshot bytes ->', shot.data ? Buffer.from(shot.data, 'base64').length : 'none');

  console.log('\nCDP OK');
} catch (error) {
  console.log('\nCDP FAILED:', error.message);
} finally {
  try {
    await send('Browser.close');
    console.log('Browser.close sent');
  } catch (error) {
    console.log('Browser.close failed:', error.message);
  }
  ws.close();
  setTimeout(() => {
    child.kill();
    process.exit(0);
  }, 500);
}
