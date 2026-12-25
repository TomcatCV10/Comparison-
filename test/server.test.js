'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-test-'));
process.env.DATA_DIR = dataDir;
process.env.ADMIN_PASSWORD = 'test-pass';
const app = require('../server');

let server, base, cookie;
before(async () => {
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const put = (body, c) => fetch(base + '/api/state', {
  method: 'PUT', headers: { 'Content-Type': 'application/json', ...(c ? { Cookie: c } : {}) }, body: JSON.stringify(body),
});

test('home page is served with the server flag', async () => {
  const r = await fetch(base + '/');
  assert.strictEqual(r.status, 200);
  const html = await r.text();
  assert.match(html, /window\.__SERVER=1;window\.__ADMIN=0/);
  assert.match(html, /<script id="seed" type="application\/json">/);
});

test('saving needs a login', async () => {
  assert.strictEqual((await put({ tiles: [], _t: 1 })).status, 401);
});

test('wrong password is refused, right one logs in', async () => {
  const bad = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"nope"}' });
  assert.strictEqual(bad.status, 401);
  const ok = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"test-pass"}' });
  assert.strictEqual(ok.status, 200);
  cookie = ok.headers.get('set-cookie').split(';')[0];
  const me = await (await fetch(base + '/api/me', { headers: { Cookie: cookie } })).json();
  assert.strictEqual(me.admin, true);
});

test('saved data appears in the page seed, and older saves are refused', async () => {
  assert.strictEqual((await put({ tiles: [{ text: 'Boat A v Boat B </script>' }], _t: 1000 }, cookie)).status, 200);
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /Boat A v Boat B \\u003c\/script>/);
  assert.strictEqual((await put({ tiles: [], _t: 999 }, cookie)).status, 409);
});

test('pictures inside old backups are moved to files', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const r = await put({ tiles: [{ img: png, ex: [png] }], _t: 2000 }, cookie);
  const j = await r.json();
  assert.strictEqual(j.moved, 2);
  assert.match(j.state.tiles[0].img, /^\/uploads\/[0-9a-f]{32}\.png$/);
  const pic = await fetch(base + j.state.tiles[0].img);
  assert.strictEqual(pic.status, 200);
  assert.strictEqual(pic.headers.get('content-type'), 'image/png');
});

test('picture upload needs a login and returns an address', async () => {
  const body = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  assert.strictEqual((await fetch(base + '/api/upload', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body })).status, 401);
  const r = await fetch(base + '/api/upload', { method: 'POST', headers: { 'Content-Type': 'image/jpeg', Cookie: cookie }, body });
  assert.match((await r.json()).url, /^\/uploads\/[0-9a-f]{32}\.jpg$/);
});

test('a lighter thumbnail copy is made from a large picture', async () => {
  const sharp = require('sharp');
  const big = await sharp({ create: { width: 1920, height: 1080, channels: 3, background: '#336699' } }).jpeg().toBuffer();
  const up = await (await fetch(base + '/api/upload', { method: 'POST', headers: { 'Content-Type': 'image/jpeg', Cookie: cookie }, body: big })).json();
  const t = await fetch(base + up.url.replace(/\.jpg$/, '.t.jpg'));
  assert.strictEqual(t.status, 200);
  const meta = await sharp(Buffer.from(await t.arrayBuffer())).metadata();
  assert.strictEqual(meta.width, 1000);
  const full = await sharp(Buffer.from(await (await fetch(base + up.url)).arrayBuffer())).metadata();
  assert.strictEqual(full.width, 1920);
  assert.strictEqual((await fetch(base + '/uploads/' + '0'.repeat(32) + '.t.jpg')).status, 404);
});

test('the admin page is separate and not indexed', async () => {
  const pub = await (await fetch(base + '/')).text();
  assert.doesNotMatch(pub, /window\.__ADMINPAGE=1/);
  const anon = await fetch(base + '/admin');
  assert.strictEqual(anon.status, 200);
  assert.strictEqual(anon.headers.get('x-robots-tag'), 'noindex, nofollow');
  const anonHtml = await anon.text();
  assert.match(anonHtml, /Back page login/);
  assert.doesNotMatch(anonHtml, /__ADMINPAGE|id="adm"|id="seed"/);
  const r = await fetch(base + '/admin', { headers: { Cookie: cookie } });
  assert.match(await r.text(), /window\.__ADMINPAGE=1/);
});

test('the website file is sent compressed', async () => {
  const r = await fetch(base + '/', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.strictEqual(r.headers.get('content-encoding'), 'gzip');
});

test('search engines: description, sharing tags and title in the head', async () => {
  const html = await (await fetch(base + '/')).text();
  const head = html.slice(0, html.indexOf('</head>'));
  assert.match(head, /<title>The Comparison Society<\/title>/);
  assert.match(head, /<meta name="description" content="[^"]{20,160}">/);
  assert.match(head, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/">/);
  assert.match(head, /<meta property="og:title" content="The Comparison Society">/);
  assert.doesNotMatch(head, /name="robots"/);
});

test('robots.txt and sitemap.xml', async () => {
  const r = await fetch(base + '/robots.txt');
  assert.strictEqual(r.status, 200);
  const txt = await r.text();
  assert.match(txt, /User-agent: \*\nAllow: \/\nDisallow: \/admin\nDisallow: \/api\//);
  assert.match(txt, /Sitemap: http:\/\/127\.0\.0\.1:\d+\/sitemap\.xml/);
  const m = await fetch(base + '/sitemap.xml');
  assert.strictEqual(m.status, 200);
  assert.match(m.headers.get('content-type'), /xml/);
  assert.match(await m.text(), /<loc>http:\/\/127\.0\.0\.1:\d+\/<\/loc>/);
});

test('each page has its own address with its own title, old short addresses move to it', async () => {
  const home = await (await fetch(base + '/api/state')).json();
  const st = home || {};
  // a page named on the Back page gets a named address
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"test-pass"}' });
  const c = login.headers.get('set-cookie').split(';')[0];
  const tiles = [{ mn: 'Fast Cars', link: '#/p1' }, { mn: 'Boats & Yachts', link: '#/p2' }];
  const pages = [{ t: 'Fast Cars', th: [{ title: 'Model A' }] }, { t: 'Boats', th: [] }];
  assert.strictEqual((await put({ ...st, tiles, pages, info: { about: { t: 'About us', body: 'We compare machines.' } }, _t: Date.now() + 1e6 }, c)).status, 200);
  const r = await fetch(base + '/fast-cars');
  assert.strictEqual(r.status, 200);
  const html = await r.text();
  assert.match(html, /<title>Fast Cars \| The Comparison Society<\/title>/);
  assert.match(html, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/fast-cars">/);
  assert.match(html, /<meta name="description" content="Compare Fast Cars side by side: Model A\./);
  assert.strictEqual((await fetch(base + '/boats-and-yachts')).status, 200);
  const old = await fetch(base + '/p1', { redirect: 'manual' });
  assert.strictEqual(old.status, 301);
  assert.match(old.headers.get('location'), /\/fast-cars$/);
  assert.match(await (await fetch(base + '/about')).text(), /<title>About us \| The Comparison Society<\/title>/);
  assert.strictEqual((await fetch(base + '/no-such-page')).status, 404);
  const map = await (await fetch(base + '/sitemap.xml')).text();
  assert.match(map, /\/fast-cars<\/loc>/);
  assert.match(map, /\/about<\/loc>/);
});

test('robots without JavaScript can read each page, people see the normal site', async () => {
  const html = await (await fetch(base + '/fast-cars')).text();
  assert.match(html, /<body><div id="ssr">/);
  assert.match(html, /<h1>Fast Cars<\/h1><article><h2>Model A<\/h2>/);
  assert.match(html, /classList\.add\("csjs"\)<\/script><style>\.csjs #ssr\{display:none!important\}<\/style>/);
  assert.match(html, /"@type":"ItemList"/);
});
