// End to end: the Assistant in Craft Docs, Craft Sheets and Craft Slides on the web. Playwright
// plays the AI provider (Claude or ChatGPT, answered with streamed replies), so no real key is
// needed. Ann asks her Assistant in a co-edited document; Bob, in his own browser, sees the edit.
// The key goes to the provider and nowhere else.
//
//   EDITOR_DIR=../upstream/dist/web SHEETS_DIR=../upstream/sheets/dist/web \
//   SLIDES_DIR=../upstream/slides/dist/web node --test test/e2e/assistant.e2e.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const EDITOR_DIR = resolve(process.env.EDITOR_DIR || '../upstream/dist/web');
const SHEETS_DIR = resolve(process.env.SHEETS_DIR || '../upstream/sheets/dist/web');
const SLIDES_DIR = resolve(process.env.SLIDES_DIR || '../upstream/slides/dist/web');
const PORT = 22000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const KEYS = { claude: 'sk-ant-e2e-0123456789abcdefghijklmnop', chatgpt: 'sk-proj-e2e-0123456789abcdefghijklmnop' };
const HOSTS = { claude: 'https://api.anthropic.com/', chatgpt: 'https://api.openai.com/' };
const work = mkdtempSync(join(tmpdir(), 'craft-assistant-e2e-'));
let server;
let browser;

function startServer() {
  return new Promise((resolveStart, reject) => {
    server = spawn(process.execPath, ['examples/server.mjs'], {
      env: {
        ...process.env,
        PORT: String(PORT),
        EDITOR_DIR,
        SHEETS_DIR,
        SLIDES_DIR,
        FILES_DIR: join(work, 'files'),
        RELAY_DATA_DIR: join(work, 'relay'),
        RELAY_SECRET: 'e2e-secret-0123456789abcdef',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    server.stdout.on('data', (d) => d.toString().includes('demo on') && resolveStart());
    server.on('exit', (code) => code && reject(new Error(`server exited ${code}`)));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, ms = 60_000) {
  const until = Date.now() + ms;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    if (Date.now() > until) throw new Error(`timed out waiting for ${what} (last: ${last?.message ?? JSON.stringify(last)})`);
    await sleep(250);
  }
}

// Streamed replies, as the two APIs send them.
const event = (data) => `data: ${JSON.stringify(data)}\n\n`;
function claude(text, calls = []) {
  let out = event({ type: 'message_start', message: { content: [] } });
  let i = 0;
  if (text) {
    out += event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    out += event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
    i = 1;
  }
  calls.forEach(([name, args], k) => {
    out += event({ type: 'content_block_start', index: i + k, content_block: { type: 'tool_use', id: `toolu_${i + k}`, name, input: {} } });
    out += event({ type: 'content_block_delta', index: i + k, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } });
  });
  return out + event({ type: 'message_stop' });
}
function chatgpt(text, calls = []) {
  let out = text ? event({ choices: [{ index: 0, delta: { content: text } }] }) : '';
  calls.forEach(([name, args], i) => {
    out += event({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `call_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
  });
  return out + event({ choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] }) + 'data: [DONE]\n\n';
}
const reply = (provider, text, calls) => (provider === 'claude' ? claude(text, calls) : chatgpt(text, calls));

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization,content-type,x-api-key,anthropic-version,anthropic-dangerous-direct-browser-access',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

/**
 * `name` opens `doc` of `app` in a browser of their own. With `provider`, their Assistant is set
 * up with a key, and Playwright answers the provider with `replies` in order; the requests it
 * got, and any other request that carried the key, are kept.
 */
async function enter(app, doc, name, provider, replies = []) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 800 } });
  const seen = { provider: [], leaks: [] };
  if (provider) {
    const settings = { provider, providers: { [provider]: { apiKey: KEYS[provider] } } };
    await context.addInitScript((s) => localStorage.setItem('craft-assistant', s), JSON.stringify(settings));
    await context.route(`${HOSTS[provider]}**`, async (route) => {
      const req = route.request();
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
      seen.provider.push({ url: req.url(), headers: await req.allHeaders(), body: req.postData() });
      const body = replies.shift() ?? reply(provider, 'Done.');
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body });
    });
  }
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error(`[${name}] page error:`, e.message));
  page.on('request', async (req) => {
    if (!provider || req.url().startsWith(HOSTS[provider])) return;
    const all = JSON.stringify(await req.allHeaders()) + (req.postData() ?? '') + req.url();
    if (all.includes(KEYS[provider])) seen.leaks.push(req.url());
  });
  page.on('websocket', (ws) => ws.on('framesent', (f) => provider && String(f.payload).includes(KEYS[provider]) && seen.leaks.push(`ws ${ws.url()}`)));
  const appParam = app === 'docs' ? '' : `app=${app}&`;
  await page.goto(`${BASE}/collab.html?${appParam}doc=${doc}&name=${name}`);
  await waitFor(() => page.textContent('#status').then((t) => /synced|Saved/.test(t)), `${name} to join ${app}`);
  return { page, context, seen };
}

const run = (page, command, params = {}) => page.evaluate(([c, p]) => window.editor.run(c, p), [command, params]);

/** Ann asks; waits until her Assistant is done; its last log entry. */
async function ask(page, text) {
  await run(page, 'ui.assistant', { ask: text });
  const state = await waitFor(async () => {
    const s = await run(page, 'ui.assistant', { open: true });
    return !s.busy && s;
  }, 'the Assistant to finish');
  return state.log;
}

function checkRequests(seen, provider) {
  assert.ok(seen.provider.length >= 2, 'the provider was asked');
  const first = seen.provider[0];
  if (provider === 'claude') {
    assert.equal(first.headers['x-api-key'], KEYS.claude);
    assert.equal(first.headers['anthropic-dangerous-direct-browser-access'], 'true');
  } else {
    assert.equal(first.headers.authorization, `Bearer ${KEYS.chatgpt}`);
  }
  assert.equal(JSON.parse(first.body).stream, true);
  assert.deepEqual(seen.leaks, [], 'the key went nowhere but the provider');
}

before(async () => {
  for (const dir of [EDITOR_DIR, SHEETS_DIR, SLIDES_DIR]) assert.ok(existsSync(join(dir, 'index.html')), `no build at ${dir}`);
  await startServer();
  browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
});

after(async () => {
  await browser?.close();
  if (server && server.exitCode === null) {
    await new Promise((r) => {
      server.once('exit', r);
      server.kill();
    });
  }
  rmSync(work, { recursive: true, force: true });
});

test('Craft Docs: Claude types a greeting; Bob sees it as Ann’s suggestion, as Ann does', async () => {
  const replies = [
    claude('', [['get_text', {}], ['type_text', { text: 'Hello from Claude. ' }]]),
    claude('', [['get_text', {}]]),
    claude('I added a greeting.'),
  ];
  const ann = await enter('docs', 'assist-docs', 'Ann', 'claude', replies);
  const bob = await enter('docs', 'assist-docs', 'Bob');
  const log = await ask(ann.page, 'Add a greeting');
  assert.equal(log.at(-1).text, 'I added a greeting.', JSON.stringify(log));
  checkRequests(ann.seen, 'claude');
  await waitFor(() => run(bob.page, 'document.text').then((r) => r.text.includes('Hello from Claude.')), 'Bob to see the greeting');
  // A shared document names every edit's sender: the Assistant's edits are Ann's own
  // suggestions, the same in everyone's copy.
  const bobs = await run(bob.page, 'review.changes');
  const anns = await run(ann.page, 'review.changes');
  assert.deepEqual(bobs.map((c) => [c.author, c.kind, c.text]), [['Ann', 'insert', 'Hello from Claude. ']]);
  assert.deepEqual(anns.map((c) => [c.author, c.kind, c.text]), [['Ann', 'insert', 'Hello from Claude. ']]);
  await ann.context.close();
  await bob.context.close();
});

test('Craft Sheets: ChatGPT writes a formula; Bob sees its result', async () => {
  const replies = [
    chatgpt('', [['inspect_workbook', {}], ['set_cell', { cell: 'B2', input: '=20+22' }]]),
    chatgpt('', [['get_cell', { cell: 'B2' }]]),
    chatgpt('B2 now adds 20 and 22.'),
  ];
  const ann = await enter('sheets', 'assist-sheets', 'Ann', 'chatgpt', replies);
  const bob = await enter('sheets', 'assist-sheets', 'Bob');
  const log = await ask(ann.page, 'Put 20 plus 22 in B2');
  assert.equal(log.at(-1).text, 'B2 now adds 20 and 22.', JSON.stringify(log));
  checkRequests(ann.seen, 'chatgpt');
  await waitFor(() => bob.page.evaluate(() => window.editor.getRange('B2')).then((v) => JSON.stringify(v).includes('42')), 'Bob to see 42');
  await ann.context.close();
  await bob.context.close();
});

test('Craft Slides: Claude adds a slide; Bob sees it', async () => {
  const replies = [
    claude('', [['inspect_document', {}]]),
    claude('', [['add_slide', { layout: 'titleAndContent', title: 'Our launch' }]]),
    claude('', [['inspect_document', {}]]),
    claude('Added a slide.'),
  ];
  const ann = await enter('slides', 'assist-slides', 'Ann', 'claude', replies);
  const bob = await enter('slides', 'assist-slides', 'Bob');
  const before = await bob.page.evaluate(() => window.editor.slides().then((s) => s.slides.length));
  const log = await ask(ann.page, 'Add a slide about our launch');
  assert.equal(log.at(-1).text, 'Added a slide.', JSON.stringify(log));
  checkRequests(ann.seen, 'claude');
  await waitFor(() => bob.page.evaluate(() => window.editor.slides().then((s) => s.slides.length)).then((n) => n === before + 1), 'Bob to see the new slide');
  await ann.context.close();
  await bob.context.close();
});

test('without a key the Assistant says so and nothing is sent', async () => {
  const ann = await enter('sheets', 'assist-nokey', 'Ann');
  const state = await run(ann.page, 'ui.assistant', { open: true });
  assert.equal(state.open, true);
  await assert.rejects(run(ann.page, 'ui.assistant', { ask: 'hello' }), /API key/);
  await ann.context.close();
});
