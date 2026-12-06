import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { MIGRATIONS } from '../src/schema.js';
import { fakeEnv } from './fakes.mjs';

const BASE = 'https://paint.example';
console.log = () => {}; // email log lines

function client(env, ip = '1.1.1.1') {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async call(method, path, body, headers = {}) {
      const h = { 'cf-connecting-ip': ip, origin: BASE, ...headers };
      if (cookie) h.cookie = cookie;
      let payload = body;
      if (body && !(body instanceof FormData)) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
      const res = await worker.fetch(new Request(BASE + path, { method, headers: h, body: payload }), env);
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
      const type = res.headers.get('content-type') || '';
      return { status: res.status, body: type.includes('json') ? await res.json() : await res.arrayBuffer() };
    },
  };
}

const png = () => new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: 'image/png' });
function upload(name = 'Turtle') {
  const f = new FormData();
  f.set('image', png(), 'x.png'); f.set('name', name); f.set('width', '800'); f.set('height', '1000'); f.set('colours', '18');
  return f;
}
const codeFrom = (mail) => mail.text.match(/code is (\d{6})/)[1];

async function newProfile(env, email = 'a@example.com') {
  const c = client(env);
  assert.equal((await c.call('POST', '/api/profiles', { email, displayName: 'Dee' })).status, 200);
  return { email: email.toLowerCase(), code: codeFrom(env.__outbox.at(-1)) };
}

async function signIn(c, profile, remember = true) {
  return c.call('POST', '/api/login/verify', { email: profile.email, code: profile.code, remember });
}

test('create a profile and email a one-time six-digit sign-in code', async () => {
  const env = fakeEnv();
  const profile = await newProfile(env);
  assert.match(profile.code, /^\d{6}$/);
  assert.equal(env.__outbox[0].to, 'a@example.com');
  const stored = env.DB._db.prepare('SELECT code_hash FROM login_codes').get();
  assert.equal(stored.code_hash.length, 64);
  assert.notEqual(stored.code_hash, profile.code, 'the emailed code is not stored in the database');
  // Re-registering an existing email sends a new code without creating another profile.
  const renewed = await newProfile(env, 'A@Example.com');
  assert.equal(env.DB._db.prepare('SELECT COUNT(*) AS n FROM profiles').get().n, 1);
  assert.equal(env.DB._db.prepare('SELECT COUNT(*) AS n FROM login_codes').get().n, 1);
  assert.equal((await client(env).call('POST', '/api/login/verify', { email: profile.email, code: profile.code })).status, 400);
  assert.equal((await client(env).call('POST', '/api/login/verify', { email: renewed.email, code: renewed.code })).status, 200);
});

test('a verified email code grants full account access and works once', async () => {
  const env = fakeEnv();
  const profile = await newProfile(env);
  const c = client(env);
  assert.equal((await c.call('GET', '/api/me')).body.profile, null);
  const r = await signIn(c, profile);
  assert.equal(r.status, 200);
  const me = (await c.call('GET', '/api/me')).body.profile;
  assert.equal(me.email, profile.email);
  assert.equal(me.access, undefined, 'there is no second sign-in tier');
  assert.equal((await client(env).call('POST', '/api/login/verify', { email: profile.email, code: profile.code })).status, 400);
  const up = await c.call('POST', '/api/pictures', upload());
  assert.equal(up.status, 201);
  const id = up.body.picture.id;
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { order: [2, 0, 1], lastColour: 2 })).status, 200);
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { name: '  Sea turtle  ' })).body.picture.name, 'Sea turtle');
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { name: '   ' })).status, 400);
  assert.equal((await c.call('PATCH', '/api/me', { hand: 'left' })).status, 200);
  assert.equal((await c.call('DELETE', `/api/pictures/${id}`)).status, 200);
  assert.equal((await c.call('POST', '/api/logout')).status, 200);
  assert.equal((await c.call('GET', '/api/me')).body.profile, null);
});

test('code request for an unknown email sends nothing and has the same response', async () => {
  const env = fakeEnv();
  const known = await newProfile(env);
  const knownResult = await client(env).call('POST', '/api/login/code', { email: known.email });
  const emailsSent = env.__outbox.length;
  const unknownResult = await client(env, '2.2.2.2').call('POST', '/api/login/code', { email: 'nobody@example.com' });
  assert.deepEqual(unknownResult, knownResult);
  assert.equal(env.__outbox.length, emailsSent);
});

test('code verification is rate-limited per email and network', async () => {
  const env = fakeEnv();
  const profile = await newProfile(env);
  const c = client(env, '9.9.9.9');
  const wrongCode = profile.code === '000000' ? '000001' : '000000';
  for (let i = 0; i < 10; i++) {
    assert.equal((await c.call('POST', '/api/login/verify', { email: profile.email, code: wrongCode })).status, 400);
  }
  assert.equal((await c.call('POST', '/api/login/verify', { email: profile.email, code: profile.code })).status, 429);
});

test('expired codes cannot be used', async () => {
  const env = fakeEnv();
  const profile = await newProfile(env);
  env.DB._db.prepare('UPDATE login_codes SET expires_at = 0 WHERE profile_id = (SELECT id FROM profiles WHERE email = ?)').run(profile.email);
  assert.equal((await client(env).call('POST', '/api/login/verify', { email: profile.email, code: profile.code })).status, 400);
});

test('upgrade retires profile numbers and login links without losing profile data', async () => {
  const env = fakeEnv();
  const db = env.DB._db;
  db.exec('CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  for (const migration of MIGRATIONS.slice(0, 3)) {
    db.exec(migration.sql);
    db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(migration.id, 1);
  }
  db.prepare('INSERT INTO profiles (id, number, email, display_name, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('profile-1', '123456', 'a@example.com', 'Dee', 1);
  db.prepare('INSERT INTO sessions (token_hash, profile_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run('old-session', 'profile-1', 'number', 1, 9999999999);
  db.prepare('INSERT INTO login_links (token_hash, profile_id, expires_at) VALUES (?, ?, ?)')
    .run('old-link', 'profile-1', 9999999999);
  db.prepare(`INSERT INTO pictures
    (id, profile_id, name, image_key, width, height, colours, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('picture-1', 'profile-1', 'Turtle', 'key', 1, 1, 2, 1, 1);

  assert.equal((await worker.fetch(new Request(BASE + '/api/me'), env)).status, 200);
  assert.equal(db.prepare('SELECT number FROM profiles WHERE id = ?').get('profile-1').number, 'retired-profile-1');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pictures').get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'login_links'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'login_codes'").get().n, 1);
});

test('progress photos: add from camera, marks picture in progress, list and fetch', async () => {
  const env = fakeEnv();
  const profile = await newProfile(env);
  const c = client(env);
  assert.equal((await signIn(c, profile)).status, 200);
  const id = (await c.call('POST', '/api/pictures', upload())).body.picture.id;
  const f = new FormData(); f.set('image', png(), 'p.png'); f.set('source', 'camera');
  const r = await c.call('POST', `/api/pictures/${id}/photos`, f);
  assert.equal(r.status, 201);
  assert.equal(r.body.photo.source, 'camera');
  const pics = (await c.call('GET', '/api/pictures')).body.pictures;
  assert.equal(pics[0].status, 'in_progress');
  assert.equal(pics[0].photoCount, 1);
  const list = (await c.call('GET', `/api/pictures/${id}/photos`)).body.photos;
  assert.equal(list.length, 1);
  const img = await c.call('GET', list[0].imageUrl);
  assert.equal(img.status, 200);
  assert.equal(new Uint8Array(img.body)[0], 137);
});

test("profiles can't see each other's pictures", async () => {
  const env = fakeEnv();
  const a = client(env), b = client(env, '2.2.2.2');
  const profileA = await newProfile(env, 'a@example.com');
  const profileB = await newProfile(env, 'b@example.com');
  await signIn(a, profileA);
  await signIn(b, profileB);
  const id = (await a.call('POST', '/api/pictures', upload())).body.picture.id;
  assert.equal((await b.call('GET', `/api/pictures/${id}/image`)).status, 404);
  assert.equal((await b.call('PATCH', `/api/pictures/${id}`, { status: 'completed' })).status, 404);
  assert.equal((await b.call('GET', '/api/pictures')).body.pictures.length, 0);
});

test('rejects bad input and cross-site writes', async () => {
  const env = fakeEnv();
  const c = client(env);
  assert.equal((await c.call('POST', '/api/profiles', { email: 'not-an-email', displayName: 'x' })).status, 400);
  assert.equal((await c.call('POST', '/api/profiles', { email: 'a@example.com', displayName: 'x' }, { origin: 'https://evil.example' })).status, 403);
  await signIn(c, await newProfile(env));
  const id = (await c.call('POST', '/api/pictures', upload())).body.picture.id;
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { colours: 31 })).status, 400);
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { order: [1, 1] })).status, 400);
  const bad = new FormData(); bad.set('image', new Blob(['<svg/>'], { type: 'image/svg+xml' }), 'x.svg');
  assert.equal((await c.call('POST', '/api/pictures', bad)).status, 415);
});

test('sign-in code requests are limited per address', async () => {
  const env = fakeEnv();
  const c = client(env);
  for (let i = 0; i < 3; i++) assert.equal((await c.call('POST', '/api/login/code', { email: 'a@example.com' })).status, 200);
  assert.equal((await c.call('POST', '/api/login/code', { email: 'a@example.com' })).status, 429);
});

test('a picture can store a kit colour key and crop', async () => {
  const env = fakeEnv();
  const c = client(env);
  await signIn(c, await newProfile(env));
  const id = (await c.call('POST', '/api/pictures', upload())).body.picture.id;
  const kit = { palette: [[1, 2, 3], [250, 250, 250], [9, 9, 9]], crop: { x: 0.1, y: 0.05, w: 0.8, h: 0.7 } };
  const r = await c.call('PATCH', `/api/pictures/${id}`, { kit });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.picture.kit, kit);
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { kit: { palette: [[1, 2, 3]], crop: kit.crop } })).status, 400);
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { kit: { ...kit, crop: { x: 0.5, y: 0, w: 0.8, h: 1 } } })).status, 400);
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { kit: null })).body.picture.kit, null);
});

test('a kit can keep a photo of its printed canvas, its corners and number fixes', async () => {
  const env = fakeEnv();
  const c = client(env);
  const profile = await newProfile(env);
  await signIn(c, profile);
  const id = (await c.call('POST', '/api/pictures', upload())).body.picture.id;
  assert.equal((await c.call('GET', `/api/pictures/${id}/canvas`)).status, 404);
  const r1 = await c.call('PUT', `/api/pictures/${id}/canvas`, upload());
  assert.equal(r1.status, 200);
  assert.match(r1.body.picture.canvasUrl, new RegExp(`^/api/pictures/${id}/canvas\\?v=`));
  assert.equal(env.PICTURES._store.size, 2);
  // Replacing the photo removes the old one.
  const r2 = await c.call('PUT', `/api/pictures/${id}/canvas`, upload());
  assert.notEqual(r2.body.picture.canvasUrl, r1.body.picture.canvasUrl);
  assert.equal(env.PICTURES._store.size, 2);
  assert.equal((await c.call('GET', `/api/pictures/${id}/canvas`)).status, 200);

  const kit = {
    palette: [[1, 2, 3], [250, 250, 250], [9, 9, 9]], crop: { x: 0.1, y: 0.05, w: 0.8, h: 0.7 },
    canvas: { corners: [[0.03, 0.08], [0.97, 0.07], [0.96, 0.95], [0.04, 0.95]], fixes: [[0.5, 0.5, 2]] },
  };
  assert.deepEqual((await c.call('PATCH', `/api/pictures/${id}`, { kit })).body.picture.kit, kit);
  const bad = (canvas) => c.call('PATCH', `/api/pictures/${id}`, { kit: { ...kit, canvas } }).then((x) => x.status);
  assert.equal(await bad({ corners: kit.canvas.corners.slice(0, 3) }), 400);
  assert.equal(await bad({ corners: kit.canvas.corners, fixes: [[0.5, 0.5, 3]] }), 400);
  assert.equal(await bad({ corners: [[2, 0], [1, 0], [1, 1], [0, 1]] }), 400);

  // A single code login can manage and delete the account's data.
  assert.equal((await c.call('DELETE', `/api/pictures/${id}`)).status, 200);
  assert.equal(env.PICTURES._store.size, 0);
});
