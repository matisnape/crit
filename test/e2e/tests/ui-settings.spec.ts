import { test, expect, type Page, type ConsoleMessage } from '@playwright/test';
import { execFile, execFileSync, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { stateFilePath } from './state-file';
import { mdSection } from './helpers';

// Settings-dialog choices live in ~/.crit/ui-settings.json, shared by every
// review on the machine. These tests run their own crit daemons with their
// own temp HOME, so they never touch the git fixture's (or the developer's)
// settings file, and parallel projects never see each other's.

function critBin(): string {
  const raw = fs.readFileSync(stateFilePath(process.env.CRIT_TEST_PORT || '3123'), 'utf8');
  const line = raw.split('\n').find(l => l.startsWith('CRIT_BIN='));
  if (!line) throw new Error('CRIT_BIN not set in state file');
  return line.slice('CRIT_BIN='.length);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

interface Review { proc: ChildProcess; exited: Promise<unknown>; port: number; stderr: () => string; client: boolean; dir: string; file: string }

const running: Review[] = [];
let home = '';
let settingsPath = '';

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// Starts a crit daemon (`crit _serve`) in a fresh directory holding one file.
// With client, runs `crit <file>` the way a user does: the client spawns the
// daemon in the background (its stderr goes to a log file) and blocks.
async function startReview(opts: { file?: string; content?: string; dir?: string; args?: string[]; client?: boolean; port?: number } = {}): Promise<Review> {
  const dir = opts.dir ?? tempDir('crit-ui-settings-review-');
  const file = opts.file ?? 'plan.md';
  fs.writeFileSync(path.join(dir, file), opts.content ?? '# Plan\n\n- one\n- two\n\n```go\nfunc main() { fmt.Println("a really long line that keeps going and going and going and going and going") }\n```\n');
  const port = opts.port ?? await freePort();
  let err = '';
  const args = opts.args ?? [file];
  const cmd = opts.client ? ['--no-open', '--port', String(port), ...args] : ['_serve', '--no-open', '--port', String(port), ...args];
  const proc = spawn(critBin(), cmd, { cwd: dir, env: critEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
  // Created at spawn: a second stop must not wait for an 'exit' already fired.
  const exited = new Promise(resolve => proc.once('exit', resolve));
  proc.stderr!.on('data', d => { err += d.toString(); });
  const review = { proc, exited, port, stderr: () => err, client: !!opts.client, dir, file };
  running.push(review);
  await expect.poll(async () => {
    try { return (await fetch(`http://127.0.0.1:${port}/api/health`)).status; } catch { return 0; }
  }, { timeout: 15_000 }).toBe(200);
  return review;
}

function critEnv() {
  return { ...process.env, HOME: home, USERPROFILE: home, CRIT_NO_UPDATE_CHECK: '1' };
}

function gone(r: Review) {
  // A process killed by a signal (always, on Windows) has signalCode, not exitCode.
  return r.proc.exitCode !== null || r.proc.signalCode !== null;
}

async function stopReview(r: Review) {
  if (r.client) {
    // A client's background daemon holds its log in HOME open. On Windows a
    // kill ends only the client, so `crit stop` stops the daemon over HTTP
    // and waits for it to exit before the HOME is removed.
    await new Promise(resolve => execFile(critBin(), ['stop', r.file], { cwd: r.dir, env: critEnv(), timeout: 20_000 }, resolve));
  }
  if (gone(r)) return;
  r.proc.kill(r.client ? 'SIGINT' : 'SIGTERM');
  const timer = setTimeout(() => r.proc.kill('SIGKILL'), 10_000);
  await r.exited;
  clearTimeout(timer);
}

function stored(): Record<string, unknown> | null {
  try { return JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { return null; }
}

// Code-review page, booted far enough that the Settings dialog works.
async function openReview(page: Page, url: string) {
  await page.goto(url);
  await expect(page.locator('#settingsToggle')).toBeVisible();
  await expect(page.locator('[data-line], .line-block').first()).toBeVisible();
}

async function openSettings(page: Page) {
  await expect(async () => {
    await page.locator('#settingsToggle').click();
    await expect(page.locator('#settingsPane [data-settings-theme="dark"]')).toBeVisible({ timeout: 1000 });
  }).toPass();
}

async function closeSettings(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.locator('#settingsPane [data-settings-theme="dark"]')).toBeHidden();
}


test.beforeEach(() => {
  home = tempDir('crit-ui-settings-home-');
  // An existing ~/.crit keeps crit on the legacy layout (state under ~/.crit);
  // a bare home would put it under ~/.local/state/crit.
  fs.mkdirSync(path.join(home, '.crit'));
  settingsPath = path.join(home, '.crit', 'ui-settings.json');
});

test.afterEach(async () => {
  await Promise.all(running.splice(0).map(stopReview));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('CRIT-02.1 a theme chosen in one review applies to another review on another port and host', async ({ browser }) => {
  const a = await startReview();
  const b = await startReview();
  expect(stored()).toBeNull();
  const ctx = await browser.newContext();
  const pageA = await ctx.newPage();
  const pageB = await ctx.newPage();
  // Different ports and different host names (separate cookie jars).
  await openReview(pageA, `http://localhost:${a.port}/`);
  await openReview(pageB, `http://127.0.0.1:${b.port}/`);

  await openSettings(pageA);
  await pageA.locator('[data-settings-theme="dark"]').click();
  await expect(pageA.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => stored()).toEqual({ theme: 'dark' });

  await pageB.reload();
  await expect(pageB.locator('html')).toHaveAttribute('data-theme', 'dark');
  await ctx.close();
});

test('CRIT-02.2 every Settings-dialog choice survives a daemon restart in another directory', async ({ page }) => {
  const first = await startReview();
  await openReview(page, `http://localhost:${first.port}/`);
  await openSettings(page);
  const selects: Record<string, string> = {
    lightPaletteSelect: 'ayu-light',
    darkPaletteSelect: 'nord',
    lineNumbersSelect: 'off',
    boostContrastSelect: 'on',
    codeOverflowSelect: 'wrap',
    inlineDiffSelect: 'char',
    changeIndicatorsSelect: 'classic',
    unchangedContextSelect: 'expanded',
    codeFontSelect: 'system',
  };
  await page.locator('[data-settings-theme="dark"]').click();
  for (const [id, value] of Object.entries(selects)) {
    await page.locator('#' + id).selectOption(value);
  }
  await page.locator('[data-settings-width="wide"]').click();
  await page.locator('#hideResolvedToggle').check({ force: true });
  await page.locator('.settings-tab[data-tab="shortcuts"]').click();
  await page.locator('[data-shortcut-id="next_block"]').click();
  await page.keyboard.press('y');
  await expect(page.locator('[data-shortcut-id="next_block"]')).toHaveClass(/is-customized/);
  await expect.poll(() => stored()).toEqual({
    theme: 'dark', lightPalette: 'ayu-light', darkPalette: 'nord', lineNumbers: 'off', boostContrast: 'on',
    codeOverflow: 'wrap', inlineDiff: 'char', changeIndicators: 'classic', unchangedContext: 'expanded',
    codeFont: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', width: 'wide', hideResolved: true,
    shortcuts: { next_block: 'y' },
  });

  await stopReview(first);
  const second = await startReview();
  await openReview(page, `http://localhost:${second.port}/`);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(html).toHaveAttribute('data-crit-palette', 'nord');
  await expect(html).toHaveAttribute('data-width', 'wide');
  await expect(html).toHaveAttribute('data-line-numbers', 'off');
  await expect(html).toHaveAttribute('data-code-overflow', 'wrap');
  await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--crit-font-code'))).toContain('ui-monospace');
  await expect(page.locator('body')).toHaveClass(/hide-resolved/);

  await openSettings(page);
  await expect(page.locator('[data-settings-theme="dark"]')).toHaveAttribute('aria-pressed', 'true');
  for (const [id, value] of Object.entries(selects)) {
    await expect(page.locator('#' + id)).toHaveValue(value);
  }
  await expect(page.locator('[data-settings-width="wide"]')).toHaveClass(/active/);
  await expect(page.locator('#hideResolvedToggle')).toBeChecked();
  await page.locator('.settings-tab[data-tab="shortcuts"]').click();
  await expect(page.locator('[data-shortcut-id="next_block"]')).toHaveClass(/is-customized/);
  await expect(page.locator('[data-shortcut-id="next_block"]')).toContainText('y');
});

test('CRIT-02.3 per-review state stays out of the settings file', async ({ browser }) => {
  const a = await startReview();
  const ctx = await browser.newContext();
  const pageA = await ctx.newPage();
  await openReview(pageA, `http://localhost:${a.port}/`);
  // The per-review keys the UI writes for tree width, live panel and tree state.
  await pageA.evaluate(() => {
    const s = (window as any).crit.shared;
    s.setSetting('fileTreeWidth', 333);
    s.setSetting('live_commentsPanelWidth', 444);
    s.setSetting('live_commentsPanelOpen', false);
    s.setSetting('fileTree', 'collapsed');
  });
  // A Settings choice in the same session does create the file.
  await openSettings(pageA);
  await pageA.locator('[data-settings-theme="dark"]').click();
  await expect.poll(() => stored()).toEqual({ theme: 'dark' });

  expect(stored()).toEqual({ theme: 'dark' });
  await ctx.close();
});

test('CRIT-02.3 per-review state is not inherited by another review on the same host, different port', async ({ browser }) => {
  const a = await startReview();
  const b = await startReview();
  const ctx = await browser.newContext();
  const pageA = await ctx.newPage();
  await openReview(pageA, `http://localhost:${a.port}/`);
  const keys = ['fileTreeWidth', 'storyRailWidth', 'commentsPanelWidth', 'commentsPanel', 'toc', 'reviewConvCollapsed',
    'live_commentsPanelWidth', 'live_commentsPanelOpen', 'live_viewport', 'fileTree'];
  const values: unknown[] = [333, 222, 444, 'collapsed', 'open', true, 555, false, 'mobile', 'collapsed'];
  await pageA.evaluate(([k, v]) => {
    const s = (window as any).crit.shared;
    (k as string[]).forEach((key, i) => s.setSetting(key, (v as unknown[])[i]));
  }, [keys, values]);
  const read = (page: Page) => page.evaluate((k) => (k as string[]).map(key => (window as any).crit.shared.getSetting(key, null)), keys);

  // Same host (one cookie jar), another port: a different review.
  const pageB = await ctx.newPage();
  await openReview(pageB, `http://localhost:${b.port}/`);
  // fileTree is written by the page itself on load ("open"), never inherited.
  expect(await read(pageB)).toEqual([null, null, null, null, null, null, null, null, null, 'open']);
  expect(stored()).toBeNull();

  // The same review reopened later on a new port gets its own state back.
  await stopReview(a);
  const again = await startReview({ dir: a.dir });
  await openReview(pageA, `http://localhost:${again.port}/`);
  expect(await read(pageA)).toEqual(values);
  await ctx.close();
});

test('CRIT-02.3 viewed files and drafts are not shared by two reviews served on the same port', async ({ page }) => {
  const port = await freePort();
  // Two files, so each gets a file header with its Viewed checkbox.
  const viewed = page.locator('.pierre-file-header', { hasText: 'other.go' }).locator('.file-header-viewed input[type="checkbox"]');
  const reopen = async (dir?: string) => {
    const d = dir ?? tempDir('crit-ui-settings-review-');
    fs.writeFileSync(path.join(d, 'other.go'), 'package main\n\nfunc main() {}\n');
    const r = await startReview({ port, dir: d, args: ['plan.md', 'other.go'] });
    await openReview(page, `http://localhost:${port}/`);
    return r;
  };

  const draftBox = async () => (await mdSection(page)).locator('.comment-form textarea');

  // Review A: an unsent draft, typed into a comment form.
  const a = await reopen();
  const section = await mdSection(page);
  await section.locator('.line-block').first().hover();
  await section.locator('.line-comment-gutter').first().click();
  await (await draftBox()).fill('unsent in review A');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('crit-draft')).length)).toBe(1);
  await stopReview(a);

  // Review B, same file names, same origin: no draft from A; mark viewed.
  const b = await reopen();
  await expect(viewed).not.toBeChecked();
  await expect(await draftBox()).toHaveCount(0);
  await viewed.click();
  await expect(viewed).toBeChecked();
  await stopReview(b);

  // Review A again: its draft is back, B's viewed file is not.
  const a2 = await reopen(a.dir);
  await expect(await draftBox()).toHaveValue('unsent in review A');
  await expect(viewed).not.toBeChecked();
  await stopReview(a2);

  // Review B again: its own viewed file is back.
  await reopen(b.dir);
  await expect(viewed).toBeChecked();
});

test('CRIT-02.4 the first load imports the Settings keys of an old cookie, once', async ({ browser }) => {
  const a = await startReview();
  const b = await startReview();
  const ctx = await browser.newContext();
  const cookie = { theme: 'light', lightPalette: 'ayu-light', fileTreeWidth: 300, live_commentsPanelWidth: 420, live_commentsPanelOpen: false };
  await ctx.addCookies([{ name: 'crit-settings', value: encodeURIComponent(JSON.stringify(cookie)), url: `http://localhost:${a.port}` }]);
  const page = await ctx.newPage();
  await openReview(page, `http://localhost:${a.port}/`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('html')).toHaveAttribute('data-crit-palette', 'ayu-light');
  expect(stored()).toEqual({ theme: 'light', lightPalette: 'ayu-light' });
  const before = fs.readFileSync(settingsPath, 'utf8');

  // Another host's cookie no longer matters once the file exists.
  await ctx.addCookies([{ name: 'crit-settings', value: encodeURIComponent(JSON.stringify({ theme: 'dark', lightPalette: 'github-light-default' })), url: `http://127.0.0.1:${b.port}` }]);
  const other = await ctx.newPage();
  await openReview(other, `http://127.0.0.1:${b.port}/`);
  await expect(other.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  await ctx.close();
});

// Opens a comment form on the first markdown line (a one-file review has no
// file header, so no mdSection); returns the form's template chips.
async function templateChips(page: Page) {
  await page.locator('.line-block').first().hover();
  await page.locator('.line-comment-gutter').first().click();
  await expect(page.locator('.comment-form textarea')).toBeVisible();
  return page.locator('.comment-form .template-chip-label');
}

// Upstream's first use pins 👍 Accepted and 👎 Rejected; a read adds them in
// memory only (the file stays untouched), the first change stores them.
const DEFAULT_CHIPS = ['Accepted', 'Rejected'];

// Saved and deleted through the templates module, as the Settings tab does.
async function saveTemplate(page: Page, text: string) {
  await page.evaluate((t) => (window as any).crit.commentTemplates.addTemplate(t), text);
}

async function deleteTemplate(page: Page, text: string) {
  await page.evaluate((t) => {
    const api = (window as any).crit.commentTemplates;
    api.removeTemplate(api.getTemplates().indexOf(t));
  }, text);
}

test('CRIT-06.1 a template saved in one review is offered by another review on another port and host', async ({ browser }) => {
  const a = await startReview();
  const b = await startReview();
  const ctx = await browser.newContext();
  const pageA = await ctx.newPage();
  await openReview(pageA, `http://localhost:${a.port}/`);
  await templateChips(pageA);
  expect(stored()).toBeNull(); // opening the form wrote nothing
  await saveTemplate(pageA, 'Needs a test for this');
  await expect.poll(() => stored()?.templates).toEqual([...DEFAULT_CHIPS, 'Needs a test for this']);

  const pageB = await ctx.newPage();
  await openReview(pageB, `http://127.0.0.1:${b.port}/`);
  await expect(await templateChips(pageB)).toHaveText([...DEFAULT_CHIPS, 'Needs a test for this']);
  await ctx.close();
});

test('CRIT-06.2 the first load imports the templates of an old crit-templates cookie, once', async ({ browser }) => {
  const a = await startReview();
  const b = await startReview();
  const ctx = await browser.newContext();
  const old = ['Fix typo', 'Consider a helper'];
  await ctx.addCookies([{ name: 'crit-templates', value: encodeURIComponent(JSON.stringify(old)), url: `http://localhost:${a.port}` }]);
  const page = await ctx.newPage();
  await openReview(page, `http://localhost:${a.port}/`);
  await expect(await templateChips(page)).toHaveText([...DEFAULT_CHIPS, ...old]);
  expect(stored()).toEqual({ templates: old });
  const before = fs.readFileSync(settingsPath, 'utf8');

  // Another host's cookie no longer matters once the file holds templates.
  await ctx.addCookies([{ name: 'crit-templates', value: encodeURIComponent(JSON.stringify(['From another host'])), url: `http://127.0.0.1:${b.port}` }]);
  const other = await ctx.newPage();
  await openReview(other, `http://127.0.0.1:${b.port}/`);
  await expect(await templateChips(other)).toHaveText([...DEFAULT_CHIPS, ...old]);
  expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
  await ctx.close();
});

test('CRIT-06.3 a template deleted in one review is gone from another after a reload', async ({ browser }) => {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ templates: ['Fix typo', 'LGTM', 'Needs a test'] }));
  const a = await startReview();
  const b = await startReview();
  const ctx = await browser.newContext();
  const pageA = await ctx.newPage();
  const pageB = await ctx.newPage();
  await openReview(pageA, `http://localhost:${a.port}/`);
  await openReview(pageB, `http://127.0.0.1:${b.port}/`);
  await expect(await templateChips(pageB)).toHaveText([...DEFAULT_CHIPS, 'Fix typo', 'LGTM', 'Needs a test']);

  const chipsA = await templateChips(pageA);
  await deleteTemplate(pageA, 'LGTM');
  await expect(chipsA).toHaveText([...DEFAULT_CHIPS, 'Fix typo', 'Needs a test']);
  await expect.poll(() => stored()?.templates).toEqual(['Fix typo', 'Needs a test', ...DEFAULT_CHIPS]);

  await pageB.reload();
  await expect(pageB.locator('[data-line], .line-block').first()).toBeVisible();
  await expect(await templateChips(pageB)).toHaveText([...DEFAULT_CHIPS, 'Fix typo', 'Needs a test']);
  await ctx.close();
});

test('CRIT-06.4 an unreadable templates entry offers only the defaults and keeps every other setting', async ({ page }) => {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  // The templates value is a broken JSON string, not a list.
  fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', width: 'wide', templates: '["Fix typo",' }));
  const r = await startReview();
  // Wait out session init, so the page's first requests are not 503s.
  await expect.poll(async () => (await fetch(`http://127.0.0.1:${r.port}/api/session`)).status, { timeout: 15_000 }).toBe(200);
  const pageErrors: Error[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(e));
  page.on('console', (m: ConsoleMessage) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  await openReview(page, `http://localhost:${r.port}/`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('html')).toHaveAttribute('data-width', 'wide');
  await expect(await templateChips(page)).toHaveText(DEFAULT_CHIPS);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('CRIT-02.5 the first painted frame already uses the stored Dark theme on Slow 3G', async ({ browser }) => {
  test.setTimeout(120_000);
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark' }));
  const r = await startReview();
  const ctx = await browser.newContext({ colorScheme: 'light' });
  const page = await ctx.newPage();
  // Every data-theme value <html> ever has, and the theme + page background
  // in each of the first animation frames (each runs right before a paint).
  await page.addInitScript(() => {
    const w = window as any;
    w.__themeChanges = [];
    w.__frames = [];
    let last: string | null | undefined;
    const record = () => {
      const el = document.documentElement;
      if (!el) return;
      const v = el.getAttribute('data-theme');
      if (v !== last) { last = v; w.__themeChanges.push({ theme: v, bodyParsed: !!document.body }); }
    };
    new MutationObserver(record).observe(document, { attributes: true, childList: true, subtree: true });
    const frame = () => {
      const el = document.documentElement;
      w.__frames.push({ theme: el && el.getAttribute('data-theme'), bg: getComputedStyle(document.body || el).backgroundColor });
      if (w.__frames.length < 10) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  // Chrome DevTools' "Slow 3G" preset.
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 2000, downloadThroughput: 50_000, uploadThroughput: 50_000 });
  await page.goto(`http://localhost:${r.port}/`, { waitUntil: 'commit' });
  await page.waitForFunction(() => (window as any).__frames.length >= 3, null, { timeout: 100_000 });
  const { changes, frames } = await page.evaluate(() => ({ changes: (window as any).__themeChanges, frames: (window as any).__frames }));
  // data-theme goes straight to dark, while <head> is still being parsed.
  expect(changes.filter((c: { theme: string | null }) => c.theme !== null)).toEqual([{ theme: 'dark', bodyParsed: false }]);
  expect(frames.every((f: { theme: string }) => f.theme === 'dark')).toBe(true);
  // ...and the first frame is painted with the dark page background.
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(frames[0].bg).toBe(darkBg);
  await ctx.close();
});

test('CRIT-02.6 another open tab keeps its theme until it is reloaded', async ({ browser }) => {
  const a = await startReview();
  const b = await startReview();
  const ctx = await browser.newContext({ colorScheme: 'light' });
  const first = await ctx.newPage();
  const second = await ctx.newPage();
  await openReview(first, `http://localhost:${a.port}/`);
  await openReview(second, `http://localhost:${b.port}/`);
  await openSettings(first);
  await first.locator('[data-settings-theme="dark"]').click();
  await expect.poll(() => stored()).toEqual({ theme: 'dark' });
  await expect(second.locator('html')).not.toHaveAttribute('data-theme', 'dark');
  await second.reload();
  await expect(second.locator('html')).toHaveAttribute('data-theme', 'dark');
  await ctx.close();
});

for (const [name, content] of [
  ['unknown values', '{"theme":"purple","darkPalette":"no-such-palette","lineNumbers":"off"}'],
  ['invalid JSON', '{"theme": "dark", "lineNumbers": "off",'],
]) {
  test(`CRIT-02.7 ${name}: crit starts, valid values apply, one warning, file untouched until a change`, async ({ browser }) => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, content);
    const r = await startReview({ client: true });
    const ctx = await browser.newContext({ colorScheme: 'dark' });
    const page = await ctx.newPage();
    await openReview(page, `http://localhost:${r.port}/`);
    const html = page.locator('html');
    await expect(html).not.toHaveAttribute('data-theme', /./);
    await expect(html).toHaveAttribute('data-crit-palette', 'tokyo-night');
    await expect(html).toHaveAttribute('data-line-numbers', name === 'invalid JSON' ? 'on' : 'off');
    const warnings = r.stderr().split('\n').filter(l => l.includes(settingsPath));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(name === 'invalid JSON' ? /invalid JSON/ : /theme: "purple".*|darkPalette: "no-such-palette"/);
    await page.reload();
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(content);

    await openSettings(page);
    await page.locator('#codeOverflowSelect').selectOption('wrap');
    await expect.poll(() => stored()).toEqual(name === 'invalid JSON'
      ? { codeOverflow: 'wrap' }
      : { lineNumbers: 'off', codeOverflow: 'wrap' });
    await ctx.close();
  });
}

test('CRIT-02.8 an unwritable settings file keeps the new theme and names the file', async ({ page }) => {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, '{"theme":"light"}');
  fs.chmodSync(settingsPath, 0o444);
  const r = await startReview();
  const pageErrors: Error[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(e));
  page.on('console', (m: ConsoleMessage) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  await openReview(page, `http://localhost:${r.port}/`);
  await openSettings(page);
  await page.locator('[data-settings-theme="dark"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const toast = page.locator('.mini-toast--error');
  await expect(toast).toContainText('not saved');
  await expect(toast).toContainText(settingsPath);
  expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{"theme":"light"}');
  expect(pageErrors).toEqual([]);
  // The only console lines are the browser's own notes about the 500 response
  // and the 503s of the page's startup poll (it retries until the session is ready).
  expect(consoleErrors.filter(t => !/Failed to load resource.*(500|503)/.test(t))).toEqual([]);
});

test('CRIT-02.10 settings-like keys in a project config never change the stored settings', async ({ page }) => {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, '{"theme":"dark","darkPalette":"nord"}\n');
  const before = fs.readFileSync(settingsPath, 'utf8');
  const dir = tempDir('crit-ui-settings-project-');
  fs.writeFileSync(path.join(dir, '.crit.config.json'), JSON.stringify({
    theme: 'light', darkPalette: 'dracula', lightPalette: 'ayu-light', ui_settings: { theme: 'light' }, settings: { theme: 'light' },
  }));
  const r = await startReview({ dir });
  await openReview(page, `http://localhost:${r.port}/`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('html')).toHaveAttribute('data-crit-palette', 'nord');
  expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
});

test('CRIT-02.11 stale tabs on two reviews each change only their own setting', async ({ browser }) => {
  const a = await startReview();
  const b = await startReview();
  const ctx = await browser.newContext();
  const first = await ctx.newPage();
  const second = await ctx.newPage();
  await openReview(first, `http://localhost:${a.port}/`);
  await openReview(second, `http://localhost:${b.port}/`);

  await openSettings(second);
  await second.locator('#lightPaletteSelect').selectOption('ayu-light');
  await expect.poll(() => stored()).toEqual({ lightPalette: 'ayu-light' });

  // The first tab still holds the old (default) palette in memory.
  await openSettings(first);
  await first.locator('[data-settings-theme="dark"]').click();
  await expect.poll(() => stored()).toEqual({ lightPalette: 'ayu-light', theme: 'dark' });
  await ctx.close();
});

test('CRIT-02.12 HTML preview and code review share the stored theme', async ({ browser }) => {
  const code = await startReview();
  const ctx = await browser.newContext({ colorScheme: 'light' });
  const page = await ctx.newPage();
  await openReview(page, `http://localhost:${code.port}/`);
  await openSettings(page);
  await page.locator('[data-settings-theme="dark"]').click();
  await expect.poll(() => stored()).toEqual({ theme: 'dark' });

  const htmlDir = tempDir('crit-ui-settings-preview-');
  const htmlFile = path.join(htmlDir, 'page.html');
  fs.writeFileSync(htmlFile, '<!doctype html><html><body><h1 id="t">Preview</h1></body></html>');
  const preview = await startReview({ dir: htmlDir, file: 'page.html', content: fs.readFileSync(htmlFile, 'utf8'), args: ['--preview-file', htmlFile] });
  const live = await ctx.newPage();
  await live.goto(`http://localhost:${preview.port}/preview`);
  await expect(live.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(async () => {
    await live.locator('#settingsToggle').click();
    await expect(live.locator('#settingsPane [data-settings-theme="light"]')).toBeVisible({ timeout: 1000 });
  }).toPass();
  await live.locator('#settingsPane [data-settings-theme="light"]').click();
  await expect(live.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect.poll(() => stored()).toEqual({ theme: 'light' });

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await ctx.close();
});

// ----- Interface scale (CRIT-03) -----

const zoom = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).zoom);

test('CRIT-03.6 a scale chosen in one review opens the next review at that scale', async ({ browser }) => {
  const a = await startReview();
  const b = await startReview();
  const ctx = await browser.newContext();
  const pageA = await ctx.newPage();
  await openReview(pageA, `http://localhost:${a.port}/`);
  await openSettings(pageA);
  await pageA.getByLabel('Interface scale').selectOption('90');
  await expect.poll(() => zoom(pageA)).toBe('0.9');
  await expect.poll(() => stored()).toEqual({ scale: 90 });

  const pageB = await ctx.newPage();
  await openReview(pageB, `http://127.0.0.1:${b.port}/`);
  expect(await zoom(pageB)).toBe('0.9');
  await openSettings(pageB);
  await expect(pageB.getByLabel('Interface scale')).toHaveValue('90');
  await ctx.close();
});

for (const bad of ['300', '0', '-5', '"big"']) {
  test(`CRIT-03.7 a stored scale of ${bad} shows the page at 100%`, async ({ page }) => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, `{"scale": ${bad}}`);
    const r = await startReview();
    await openReview(page, `http://localhost:${r.port}/`);
    expect(await zoom(page)).toBe('1');
    await openSettings(page);
    await expect(page.getByLabel('Interface scale')).toHaveValue('100');
  });
}

test('CRIT-03.4 at 125% in 1280x800 long paths and long lines cause no page scrollbar and the header controls fit', async ({ browser }) => {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, '{"scale": 125}');
  // A git repo on a long branch, with a long file path holding a long line.
  const dir = tempDir('crit-ui-scale-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: critEnv() });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base');
  git('checkout', '-q', '-b', 'feature/a-really-long-branch-name-for-the-header-chip');
  const deep = 'services/notification-delivery-pipeline/internal/transport/websocket-fanout-coordinator';
  fs.mkdirSync(path.join(dir, deep), { recursive: true });
  fs.writeFileSync(path.join(dir, deep, 'subscription_lifecycle_manager_with_retries.go'),
    'package main\n\nfunc main() { println("' + 'a very long line '.repeat(40) + '") }\n');
  git('add', '.');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'feature');
  const r = await startReview({ dir, args: [] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await openReview(page, `http://localhost:${r.port}/`);
  expect(await zoom(page)).toBe('1.25');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  // Every visible header control is inside the window, overlaps no other, and takes clicks.
  const problems = await page.evaluate(() => {
    const out: string[] = [];
    const controls = Array.from(document.querySelectorAll('.header button, .header select, .header [role="button"]'))
      .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; })
      .filter(el => !el.parentElement!.closest('.header button, .header [role="button"]'));
    const rects = controls.map(el => el.getBoundingClientRect());
    controls.forEach((el, i) => {
      const r = rects[i];
      const name = el.id || el.className;
      if (r.left < 0 || r.right > window.innerWidth + 0.5) out.push(`${name} outside the window: ${r.left}-${r.right}`);
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!hit || !(hit === el || el.contains(hit))) out.push(`${name} covered by ${hit && (hit.id || hit.className)}`);
      for (let j = i + 1; j < controls.length; j++) {
        const o = rects[j];
        if (r.left < o.right - 0.5 && o.left < r.right - 0.5 && r.top < o.bottom - 0.5 && o.top < r.bottom - 0.5) {
          out.push(`${name} overlaps ${controls[j].id || controls[j].className}`);
        }
      }
    });
    return out;
  });
  expect(problems).toEqual([]);
  await ctx.close();
});
