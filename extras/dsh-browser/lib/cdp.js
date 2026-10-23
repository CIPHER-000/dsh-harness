/**
 * Minimal Chrome DevTools Protocol client for the DSH browser tool.
 *
 * Zero dependencies: Node's global fetch talks to the HTTP endpoints and the
 * global WebSocket carries CDP. Chrome runs with a persistent user-data-dir so
 * logins (e.g. a ChessRun session) survive across agent runs — the agent can
 * reload the app it is testing without signing in again.
 *
 * Scope: exactly what a browsing agent needs — launch/attach, tabs, navigate,
 * screenshot, click, type, evaluate, console capture, close.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

const DEFAULT_CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

/** Resolve a usable Chromium binary. */
export function findChrome(explicit) {
  const candidates = explicit ? [explicit, ...DEFAULT_CHROME_PATHS] : DEFAULT_CHROME_PATHS;
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error(
    `no Chromium/Chrome binary found (looked at: ${candidates.join(', ')}); set the plugin's chromePath config`,
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A free loopback port. Never assume a fixed one: something else may hold it. */
async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

/** One CDP connection: request/response correlation plus event fan-out. */
class CdpConnection {
  constructor(url, { onEvent } = {}) {
    this.url = url;
    this.onEvent = onEvent;
    this.nextId = 1;
    this.pending = new Map();
    this.socket = null;
    this.ready = null;
    this.closed = false;
  }

  async connect() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      this.socket = socket;
      const timer = setTimeout(() => reject(new Error(`CDP connect timeout to ${this.url}`)), 15000);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.addEventListener('error', (event) => {
        clearTimeout(timer);
        reject(new Error(`CDP socket error: ${event?.message ?? 'unknown'}`));
      });
      socket.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.id !== undefined) {
          const entry = this.pending.get(message.id);
          if (!entry) return;
          this.pending.delete(message.id);
          if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
          else entry.resolve(message.result);
          return;
        }
        this.onEvent?.(message);
      });
      socket.addEventListener('close', () => {
        this.closed = true;
        for (const entry of this.pending.values()) entry.reject(new Error('CDP connection closed'));
        this.pending.clear();
      });
    });
    return this.ready;
  }

  send(method, params = {}, sessionId) {
    if (this.closed) throw new Error('CDP connection is closed');
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this.socket.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close() {
    try {
      this.socket?.close();
    } catch {
      /* already gone */
    }
  }
}
/**
 * A browser the agent drives. Create one per plugin instance; it launches
 * Chrome lazily on first use and keeps it alive across tool calls so tabs and
 * logins persist.
 */
export class BrowserSession {
  constructor(options = {}) {
    this.chromePath = options.chromePath;
    this.port = options.port ?? null; // null = choose a free one
    this.userDataDir = options.userDataDir;
    this.stateFile = options.stateFile ?? (options.userDataDir ? join(options.userDataDir, '..', 'browser-state.json') : null);
    this.headless = options.headless ?? false;
    this.viewport = options.viewport ?? { width: 1280, height: 800 };
    this.launchTimeoutMs = options.launchTimeoutMs ?? 20000;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 20000;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.chromeStdio = options.chromeStdio ?? 'ignore';
    this.cleanRestoredTabs = options.cleanRestoredTabs ?? true;
    this.process = null;
    this.browser = null;
    this.targets = new Map(); // targetId -> { sessionId, url, title }
    this.activeTargetId = null;
    this.console = new Map(); // targetId -> entries[]
    this.ownsProcess = false;
  }

  get httpBase() {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Chrome's DevTools HTTP endpoint answers once the browser is up. */
  async probe(port = this.port) {
    if (!port) return null;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  /**
   * Is the browser on this port the one this plugin launched?
   *
   * Decisive because a port may be held by an unrelated Chromium — attaching to
   * that one made a previous version of this plugin drive the user's browser and
   * then die when it exited. The DevTools command line names the profile.
   */
  async isOwnInstance(version, port) {
    if (!version?.webSocketDebuggerUrl || !this.userDataDir) return false;
    const probe = new CdpConnection(version.webSocketDebuggerUrl);
    try {
      await probe.connect();
      const { arguments: argv = [] } = await probe.send('Browser.getBrowserCommandLine');
      const joined = argv.join(' ');
      return joined.includes(this.userDataDir);
    } catch (error) {
      this.log(`ownership probe failed on port ${port}: ${error.message}`);
      return false;
    } finally {
      probe.close();
    }
  }

  /** The persisted browser this plugin can reconnect to, if it is still ours. */
  async findOwnRunningBrowser() {
    const state = this.stateFile ? await readState(this.stateFile) : null;
    const candidates = [state?.port, this.port].filter((port) => Number.isInteger(port));
    for (const port of candidates) {
      const version = await this.probe(port);
      if (version && (await this.isOwnInstance(version, port))) {
        this.log(`reusing browser on port ${port}`);
        this.port = port;
        return version;
      }
    }
    return null;
  }

  /** Launch Chrome if needed and return the browser-level CDP connection. */
  async ensureBrowser() {
    if (this.browser && !this.browser.closed) return this.browser;

    let version = await this.findOwnRunningBrowser();
    if (!version) {
      const chrome = findChrome(this.chromePath);
      this.port = this.port ?? (await findFreePort());
      const args = [
        `--remote-debugging-port=${this.port}`,
        `--user-data-dir=${this.userDataDir}`,
        // Required for Browser.getBrowserCommandLine, which is how we prove a
        // DevTools endpoint belongs to our profile instead of a stranger's
        // Chromium (including the user's own browser).
        '--enable-automation',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=Translate,MediaRouter',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--hide-crash-restore-bubble',
        `--window-size=${this.viewport.width},${this.viewport.height}`,
        'about:blank',
      ];
      if (this.headless) args.unshift('--headless=new');
      await mkdir(this.userDataDir, { recursive: true });
      this.log(`launching ${chrome} (port ${this.port}, headless=${this.headless})`);
      this.process = spawn(chrome, args, { stdio: this.chromeStdio, detached: false });
      this.ownsProcess = true;
      this.process.on('exit', () => {
        this.log('chrome exited');
        this.process = null;
        this.browser?.close();
        this.browser = null;
        this.targets.clear();
      });

      const deadline = Date.now() + this.launchTimeoutMs;
      let handedOff = false;
      while (Date.now() < deadline) {
        version = await this.probe(this.port);
        if (version) break;
        // Chrome delegates to an already-running instance holding this profile
        // and exits; the fresh port never opens. Reuse the recorded one instead
        // of failing the tool call.
        if (this.process === null) {
          handedOff = true;
          break;
        }
        await sleep(200);
      }

      if (handedOff) {
        this.log('chrome handed off to an existing instance for this profile; reusing it');
        const state = this.stateFile ? await readState(this.stateFile) : null;
        for (const port of [state?.port].filter((value) => Number.isInteger(value))) {
          version = await this.probe(port);
          if (version) {
            this.port = port;
            break;
          }
        }
      }

      if (!version) {
        throw new Error(
          `Chrome did not expose DevTools on port ${this.port} within ${this.launchTimeoutMs}ms`,
        );
      }
      if (this.stateFile) {
        await writeState(this.stateFile, {
          port: this.port,
          userDataDir: this.userDataDir,
          pid: this.process?.pid ?? null,
          startedAt: new Date().toISOString(),
        });
      }
    }

    const browser = new CdpConnection(version.webSocketDebuggerUrl, {
      onEvent: (message) => this.handleEvent(message),
    });
    await browser.connect();
    // Optional call tracing: the engine is only debuggable if a failing CDP
    // command names itself.
    const rawSend = browser.send.bind(browser);
    browser.send = (method, params, sessionId) => {
      this.log(`cdp → ${method}${sessionId ? ' [page]' : ''}`);
      return rawSend(method, params, sessionId).catch((error) => {
        this.log(`cdp ✗ ${method}: ${error.message}`);
        throw error;
      });
    };
    this.browser = browser;

    // A persistent profile means Chrome may restore the previous run's tabs.
    // Close everything except one blank page so "the page" is never ambiguous
    // (cookies/sessions survive in the profile either way).
    if (this.cleanRestoredTabs) {
      try {
        const { targetInfos } = await browser.send('Target.getTargets');
        const pages = targetInfos.filter((info) => info.type === 'page');
        for (const page of pages.slice(1)) {
          this.log(`closing restored tab ${page.url}`);
          await browser.send('Target.closeTarget', { targetId: page.targetId }).catch(() => undefined);
        }
        if (pages.length === 0) await browser.send('Target.createTarget', { url: 'about:blank' });
      } catch (error) {
        this.log(`could not normalise restored tabs: ${error.message}`);
      }
    }
    return browser;
  }

  /** Route CDP events: per-page console/exception capture, target bookkeeping. */
  handleEvent(message) {
    const { method, params, sessionId } = message;
    const targetId = this.sessionIdToTargetId(sessionId);
    if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown' || method === 'Log.entryAdded') {
      if (!targetId) return;
      const entries = this.console.get(targetId) ?? [];
      entries.push(this.normalizeLog(method, params));
      if (entries.length > 200) entries.splice(0, entries.length - 200);
      this.console.set(targetId, entries);
      return;
    }
    if (method === 'Target.targetDestroyed') {
      this.targets.delete(params.targetId);
      if (this.activeTargetId === params.targetId) this.activeTargetId = null;
      return;
    }
    if (method === 'Target.targetInfoChanged' && params.targetInfo?.type === 'page') {
      const known = this.targets.get(params.targetInfo.targetId);
      if (known) {
        known.url = params.targetInfo.url;
        known.title = params.targetInfo.title;
      }
    }
  }

  sessionIdToTargetId(sessionId) {
    if (!sessionId) return null;
    for (const [targetId, info] of this.targets) {
      if (info.sessionId === sessionId) return targetId;
    }
    return null;
  }

  normalizeLog(method, params) {
    if (method === 'Log.entryAdded') {
      const entry = params.entry ?? {};
      return { kind: 'log', level: entry.level, text: entry.text, url: entry.url, at: Date.now() };
    }
    if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails ?? {};
      const description = details.exception?.description ?? details.text ?? 'exception';
      return { kind: 'exception', level: 'error', text: description, url: details.url, at: Date.now() };
    }
    const args = params.args ?? [];
    const text = args
      .map((arg) => {
        if (arg.type === 'string') return arg.value;
        if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
        return arg.description ?? arg.type;
      })
      .join(' ');
    return { kind: 'console', level: params.type ?? 'log', text, at: Date.now() };
  }

  /** Page targets, in creation order. */
  async listPages() {
    const browser = await this.ensureBrowser();
    const { targetInfos } = await browser.send('Target.getTargets');
    const pages = targetInfos.filter((info) => info.type === 'page');
    for (const info of pages) {
      const known = this.targets.get(info.targetId) ?? { sessionId: null, url: '', title: '' };
      known.url = info.url;
      known.title = info.title;
      known.attached = info.attached;
      this.targets.set(info.targetId, known);
    }
    for (const targetId of [...this.targets.keys()]) {
      if (!pages.some((info) => info.targetId === targetId)) this.targets.delete(targetId);
    }
    return pages.map((info) => ({
      targetId: info.targetId,
      url: info.url,
      title: info.title,
      active: info.targetId === this.activeTargetId,
      attached: info.attached,
    }));
  }

  /** Attach to a page target and enable the domains the tools rely on. */
  async attach(targetId) {
    const browser = await this.ensureBrowser();
    let known = this.targets.get(targetId);
    if (!known) {
      known = { sessionId: null, url: '', title: '' };
      this.targets.set(targetId, known);
    }
    if (!known.sessionId) {
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
      known.sessionId = sessionId;
      await browser.send('Page.enable', {}, sessionId);
      await browser.send('Runtime.enable', {}, sessionId);
      await browser.send('Log.enable', {}, sessionId);
      await browser.send('Network.enable', {}, sessionId);
      await browser.send('Emulation.setDeviceMetricsOverride', {
        width: this.viewport.width,
        height: this.viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      }, sessionId);
      await browser.send('Emulation.setVisibleSize', {
        width: this.viewport.width,
        height: this.viewport.height,
      }, sessionId).catch(() => undefined);
    }
    return known.sessionId;
  }

  /** Open a tab, navigate it, and make it active. */
  async openPage(url = 'about:blank') {
    const browser = await this.ensureBrowser();
    // Create on about:blank and navigate explicitly: a target created with a
    // URL reports readyState "complete" from its initial empty document, so
    // trusting createTarget's URL made reads race the first navigation.
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
    await this.attach(targetId);
    this.activeTargetId = targetId;
    await browser.send('Target.activateTarget', { targetId }).catch(() => undefined);
    if (url && !/^about:/.test(url)) await this.navigate(url, { targetId });
    return targetId;
  }

  async closePage(targetId) {
    const browser = await this.ensureBrowser();
    await browser.send('Target.closeTarget', { targetId }).catch(() => undefined);
    this.targets.delete(targetId);
    if (this.activeTargetId === targetId) {
      const pages = await this.listPages();
      this.activeTargetId = pages[0]?.targetId ?? null;
    }
  }

  async activatePage(targetId) {
    const browser = await this.ensureBrowser();
    await this.attach(targetId);
    this.activeTargetId = targetId;
    await browser.send('Target.activateTarget', { targetId }).catch(() => undefined);
    return targetId;
  }

  /** The page a tool call acts on: explicit target, else the active/first page. */
  async resolveTarget(targetId) {
    if (targetId) {
      if (!this.targets.has(targetId)) await this.attach(targetId);
      return targetId;
    }
    if (this.activeTargetId && this.targets.has(this.activeTargetId)) return this.activeTargetId;
    let pages = await this.listPages();
    if (pages.length === 0) return this.openPage('about:blank');
    const page = pages.find((info) => !/^about:/.test(info.url)) ?? pages[0];
    await this.activatePage(page.targetId);
    return page.targetId;
  }

  async sessionFor(targetId) {
    return this.attach(await this.resolveTarget(targetId));
  }

  async navigate(url, { targetId, timeoutMs } = {}) {
    const browser = await this.ensureBrowser();
    const target = await this.resolveTarget(targetId);
    const sessionId = await this.attach(target);
    const { errorText } = await browser.send('Page.navigate', { url }, sessionId);
    if (errorText) throw new Error(`navigation to ${url} failed: ${errorText}`);
    await this.waitForLoad(target, timeoutMs ?? this.defaultTimeoutMs, url);
    await sleep(250); // let client-side routing paint
    return { targetId: target, url: await this.currentUrl(target) };
  }

  /** Wait until the document is interactive/complete — and, if asked, until the
   *  location actually matches the requested URL (SPA redirects included). */
  async waitForLoad(targetId, timeoutMs = this.defaultTimeoutMs, expectedUrl) {
    const browser = await this.ensureBrowser();
    const sessionId = await this.attach(targetId);
    const deadline = Date.now() + timeoutMs;
    let lastHref = '';
    while (Date.now() < deadline) {
      try {
        const { result } = await browser.send('Runtime.evaluate', {
          expression: '({ state: document.readyState, href: location.href })',
          returnByValue: true,
        }, sessionId);
        const state = result?.value?.state;
        lastHref = result?.value?.href ?? '';
        const ready = state === 'complete' || state === 'interactive';
        const matches = !expectedUrl || lastHref !== 'about:blank';
        if (ready && matches) return true;
      } catch {
        /* navigation in flight invalidates the execution context */
      }
      await sleep(150);
    }
    this.log(`waitForLoad timed out on ${lastHref || '(unknown url)'}`);
    return false;
  }

  async currentUrl(targetId) {
    const browser = await this.ensureBrowser();
    const sessionId = await this.sessionFor(targetId);
    const { result } = await browser.send('Runtime.evaluate', {
      expression: 'location.href',
      returnByValue: true,
    }, sessionId);
    return result?.value ?? '';
  }

  async title(targetId) {
    const browser = await this.ensureBrowser();
    const sessionId = await this.sessionFor(targetId);
    const { result } = await browser.send('Runtime.evaluate', {
      expression: 'document.title',
      returnByValue: true,
    }, sessionId);
    return result?.value ?? '';
  }

  async screenshot(targetId, { format = 'png', quality } = {}) {
    const browser = await this.ensureBrowser();
    const sessionId = await this.sessionFor(targetId);
    const params = { format, captureBeyondViewport: false };
    if (format === 'jpeg' && quality) params.quality = quality;
    const { data } = await browser.send('Page.captureScreenshot', params, sessionId);
    return Buffer.from(data, 'base64');
  }

  async evaluate(expression, { targetId, awaitPromise = true, userGesture = true } = {}) {
    const browser = await this.ensureBrowser();
    const sessionId = await this.sessionFor(targetId);
    const { result, exceptionDetails } = await browser.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture,
    }, sessionId);
    if (exceptionDetails) {
      throw new Error(`page evaluation failed: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    }
    return result?.value;
  }

  /** Click: real input events at the element's centre (or raw coordinates). */
  async click({ targetId, selector, x, y, button = 'left', clickCount = 1, timeoutMs } = {}) {
    const browser = await this.ensureBrowser();
    const target = await this.resolveTarget(targetId);
    const sessionId = await this.attach(target);

    let point = { x, y };
    if (selector) {
      const box = await this.waitForSelector(selector, { targetId: target, timeoutMs });
      point = { x: box.x, y: box.y };
    }
    if (typeof point.x !== 'number' || typeof point.y !== 'number') {
      throw new Error('click needs either a selector or numeric x/y coordinates');
    }

    const common = { x: point.x, y: point.y, button, clickCount, buttons: button === 'left' ? 1 : 0 };
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, sessionId);
    await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...common }, sessionId);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...common }, sessionId);
    await sleep(300);
    return { targetId: target, x: point.x, y: point.y };
  }

  /** Wait until a selector exists (and is visible) or the budget runs out. */
  async waitForSelector(selector, { targetId, timeoutMs = this.defaultTimeoutMs, requireVisible = true } = {}) {
    const browser = await this.ensureBrowser();
    const sessionId = await this.sessionFor(targetId);
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      if (${requireVisible} && !visible) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const after = el.getBoundingClientRect();
      return { x: after.x + after.width / 2, y: after.y + after.height / 2, width: after.width, height: after.height };
    })()`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const box = await this.evaluate(expression, { targetId, awaitPromise: false });
      if (box) return box;
      await sleep(200);
    }
    throw new Error(`selector "${selector}" not found (or not visible) within ${timeoutMs}ms`);
  }

  /** Wait for text to appear anywhere in the rendered body. */
  async waitForText(text, { targetId, timeoutMs = this.defaultTimeoutMs } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.evaluate(
        `document.body ? document.body.innerText.includes(${JSON.stringify(text)}) : false`,
        { targetId, awaitPromise: false },
      );
      if (found) return true;
      await sleep(250);
    }
    throw new Error(`text "${text}" did not appear within ${timeoutMs}ms`);
  }

  /** Type into a field: focus it, insert text, optionally press Enter. */
  async type({ targetId, selector, text, submit = false, clear = true } = {}) {
    const browser = await this.ensureBrowser();
    const target = await this.resolveTarget(targetId);
    const sessionId = await this.attach(target);
    if (selector) {
      await this.waitForSelector(selector, { targetId: target });
      const focused = await this.evaluate(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return false; el.focus();
          if (${clear}) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
          return document.activeElement === el; })()`,
        { targetId: target, awaitPromise: false },
      );
      if (!focused) throw new Error(`could not focus "${selector}"`);
    }
    if (text) await browser.send('Input.insertText', { text }, sessionId);
    if (submit) {
      for (const type of ['rawKeyDown', 'keyUp']) {
        await browser.send('Input.dispatchKeyEvent', {
          type,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: type === 'rawKeyDown' ? '\r' : undefined,
        }, sessionId);
      }
      await sleep(500);
    }
    const value = selector
      ? await this.evaluate(`(document.querySelector(${JSON.stringify(selector)}) || {}).value ?? null`, {
          targetId: target,
          awaitPromise: false,
        })
      : null;
    return { targetId: target, value };
  }

  /** Recent console/exception entries for a page. */
  consoleEntries(targetId, { limit = 50 } = {}) {
    const entries = targetId ? this.console.get(targetId) ?? [] : [];
    return entries.slice(-limit);
  }

  /** Visible text of the page, trimmed — a cheap alternative to a screenshot. */
  async pageText(targetId, { maxChars = 4000 } = {}) {
    const text = await this.evaluate('document.body ? document.body.innerText : ""', {
      targetId,
      awaitPromise: false,
    });
    const value = typeof text === 'string' ? text : '';
    return value.length > maxChars ? `${value.slice(0, maxChars)}\n…[truncated]` : value;
  }

  async describe(targetId) {
    const target = await this.resolveTarget(targetId);
    const [url, title, pages] = await Promise.all([this.currentUrl(target), this.title(target), this.listPages()]);
    return { targetId: target, url, title, pages };
  }

  /** Close everything this session owns. */
  async close({ killChrome = false } = {}) {
    try {
      if (this.browser && !this.browser.closed) await this.browser.send('Browser.close');
    } catch {
      /* browser may already be gone */
    }
    this.browser?.close();
    this.browser = null;
    this.targets.clear();
    this.console.clear();
    this.activeTargetId = null;
    if (killChrome && this.process) {
      try {
        this.process.kill();
      } catch {
        /* already exited */
      }
      this.process = null;
    }
  }

  /** Forget the persistent profile (signs the browser out of everything). */
  async resetProfile() {
    await this.close({ killChrome: true });
    await rm(this.userDataDir, { recursive: true, force: true });
    await mkdir(this.userDataDir, { recursive: true });
  }
}

/** Read a JSON state file if present (used to remember a running browser). */
export async function readState(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

export async function writeState(path, state) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(state, null, 2), 'utf8');
}
