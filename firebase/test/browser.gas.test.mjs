// With firebase/config.js at null (the rollback switch) the app runs on Apps Script exactly as before.
// Uses the existing Apps Script test server (test/server.js, the real Code.gs in a mock) on port 8788.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BASE = 'http://127.0.0.1:8788';

let pass = 0, fail = 0; const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; process.stdout.write('.'); }
  catch (e) { fail++; failures.push(name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 6).join('\n     ')); process.stdout.write('F'); }
}

const srv = spawn(process.execPath, [path.join(ROOT, 'test', 'server.js')], { env: Object.assign({}, process.env, { APP: ROOT }), stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((res, rej) => { srv.stdout.on('data', d => { if (/up/.test(String(d))) res(); }); setTimeout(() => rej(new Error('server did not start')), 15000); });
const browser = await chromium.launch();

async function phone(viewport) {
  const ctx = await browser.newContext({ viewport: viewport || { width: 390, height: 844 }, serviceWorkers: 'block', locale: 'en-US' });
  // the rollback switch: config.js set back to null (it keeps a value set before it runs)
  await ctx.addInitScript(() => { window.HOLOUL_FIREBASE = null; });
  const calls = [];
  await ctx.route('https://script.google.com/**', async route => {
    const body = route.request().postData() || '';
    calls.push(JSON.parse(body || '{}').action);
    const r = await fetch(BASE + '/api', { method: 'POST', body });
    route.fulfill({ status: 200, contentType: 'text/plain', body: await r.text(), headers: { 'access-control-allow-origin': '*' } });
  });
  await ctx.route('https://www.gstatic.com/firebasejs/**', route => { throw new Error('Apps Script mode must not load Firebase'); });
  const pg = await ctx.newPage(), errors = [];
  pg.on('pageerror', e => errors.push(String(e)));
  pg.on('console', m => { if (m.type() === 'error' && !/favicon/.test(m.text())) errors.push('console: ' + m.text()); });
  return { ctx, pg, errors, calls };
}

await test('config null: the app signs in through Apps Script, and no Firebase is loaded', async () => {
  await fetch(BASE + '/ctl/reset', { method: 'POST' });
  const { ctx, pg, errors, calls } = await phone({ width: 1280, height: 900 });
  await pg.goto(BASE + '/');
  assert.strictEqual(await pg.evaluate(() => window.HOLOUL_FIREBASE), null);
  assert.strictEqual(await pg.evaluate(() => typeof window.HoloulFBReady), 'undefined');
  await pg.fill('#username', 'sup'); await pg.fill('#pin', '1111'); await pg.click('#btn');
  await pg.waitForFunction(() => /Updated/.test((document.getElementById('dash') || {}).innerText || ''), null, { timeout: 20000 });
  assert(calls.indexOf('login') >= 0 && calls.indexOf('dashboard') >= 0, calls.join(','));
  assert.strictEqual(await pg.locator('#fbSetup').count(), 0, 'no first-time setup card');
  assert.strictEqual(await pg.locator('#fbImport').count(), 0, 'no import section');
  assert.deepStrictEqual(errors, []);
  await ctx.close();
});
await test('a technician\'s reading still goes to Apps Script', async () => {
  const { ctx, pg, errors, calls } = await phone();
  await pg.goto(BASE + '/');
  await pg.fill('#username', 'tech1'); await pg.fill('#pin', '2222'); await pg.click('#btn');
  await pg.waitForSelector('#tiles .tile[data-ft="readings"]', { timeout: 20000 });
  await pg.click('#tiles .tile[data-ft="readings"]'); await pg.waitForSelector('#xBody .tile');
  await pg.click('#xBody .tile >> nth=0'); await pg.waitForSelector('#rec:not(.hidden) .rin', { timeout: 15000 });
  await pg.fill('#rec .rin >> nth=0', '41'); await pg.press('#rec .rin >> nth=0', 'Tab');
  for (let i = 0; i < 40 && calls.indexOf('sync') < 0 && calls.indexOf('saveReading') < 0; i++) await pg.waitForTimeout(250);
  assert(calls.indexOf('sync') >= 0 || calls.indexOf('saveReading') >= 0, calls.join(','));
  assert.deepStrictEqual(errors, []);
  await ctx.close();
});

await browser.close();
srv.kill();
console.log(`\nApps Script mode: ${pass} passed, ${fail} failed`);
failures.forEach(f => console.log(' ✗ ' + f));
process.exit(fail ? 1 : 0);
