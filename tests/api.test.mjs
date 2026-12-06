import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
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
const numberFrom = (mail) => mail.text.match(/number is (\d{6})/)[1];
const tokenFrom = (mail) => mail.text.match(/#\/login\/(\S+)/)[1];

async function newProfile(env, email = 'a@example.com') {
  const c = client(env);
  assert.equal((await c.call('POST', '/api/profiles', { email, displayName: 'Dee' })).status, 200);
  return numberFrom(env.__outbox.at(-1));
}

test('create a profile and get a random 6-digit number by email', async () => {
  const env = fakeEnv();
  const n = await newProfile(env);
  assert.match(n, /^[1-9]\d{5}$/);
  assert.equal(env.__outbox[0].to, 'a@example.com');
  // Same email again: same answer, number re-sent, no second profile.
  await newProfile(env, 'A@Example.com');
  assert.equal(numberFrom(env.__outbox[1]), n);
});

test('number login loads the profile, view-and-paint access only', async () => {
  const env = fakeEnv();
  const n = await newProfile(env);
  const c = client(env);
  assert.equal((await c.call('GET', '/api/me')).body.profile, null);
  const r = await c.call('POST', '/api/login/number', { number: n, remember: true });
  assert.equal(r.status, 200);
  const me = (await c.call('GET', '/api/me')).body.profile;
  assert.equal(me.number, n);
  assert.equal(me.access, 'number');
  assert.equal(me.email, undefined, 'email not shown to a number login');
  const up = await c.call('POST', '/api/pictures', upload());
  assert.equal(up.status, 201);
  const id = up.body.picture.id;
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { order: [2, 0, 1], lastColour: 2 })).status, 200);
  assert.equal((await c.call('DELETE', `/api/pictures/${id}`)).status, 403);
  // Renaming is fine with a number login.
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { name: '  Sea turtle  ' })).body.picture.name, 'Sea turtle');
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { name: '   ' })).status, 400);
  assert.equal((await c.call('PATCH', '/api/me', { hand: 'left' })).status, 403);
});

test('email login link gives full access, works once', async () => {
  const env = fakeEnv();
  await newProfile(env);
  const c = client(env);
  await c.call('POST', '/api/login/email', { email: 'a@example.com' });
  const token = tokenFrom(env.__outbox.at(-1));
  assert.equal((await c.call('POST', '/api/login/verify', { token })).status, 200);
  assert.equal((await c.call('GET', '/api/me')).body.profile.access, 'email');
  assert.equal((await client(env).call('POST', '/api/login/verify', { token })).status, 400);
  assert.equal((await c.call('PATCH', '/api/me', { hand: 'left' })).status, 200);
  const id = (await c.call('POST', '/api/pictures', upload())).body.picture.id;
  assert.equal(env.PICTURES._store.size, 1);
  assert.equal((await c.call('DELETE', `/api/pictures/${id}`)).status, 200);
  assert.equal(env.PICTURES._store.size, 0);
  assert.equal((await c.call('POST', '/api/logout')).status, 200);
  assert.equal((await c.call('GET', '/api/me')).body.profile, null);
});

test('logged in with a number, a login link goes to the profile email and upgrades access', async () => {
  const env = fakeEnv();
  const n = await newProfile(env);
  const c = client(env);
  assert.equal((await client(env).call('POST', '/api/login/email/me')).status, 401);
  await c.call('POST', '/api/login/number', { number: n });
  const before = env.__outbox.length;
  assert.equal((await c.call('POST', '/api/login/email/me')).status, 200);
  assert.equal(env.__outbox.length, before + 1);
  assert.equal(env.__outbox.at(-1).to, 'a@example.com');
  const token = tokenFrom(env.__outbox.at(-1));
  assert.equal((await c.call('POST', '/api/login/verify', { token })).status, 200);
  assert.equal((await c.call('GET', '/api/me')).body.profile.access, 'email');
});

test('login link for an unknown email sends nothing but answers the same', async () => {
  const env = fakeEnv();
  const r = await client(env).call('POST', '/api/login/email', { email: 'nobody@example.com' });
  assert.equal(r.status, 200);
  assert.equal(env.__outbox.length, 0);
});

test('wrong numbers pause entry after 5 tries', async () => {
  const env = fakeEnv();
  const n = await newProfile(env);
  const c = client(env, '9.9.9.9');
  for (let i = 0; i < 5; i++) assert.equal((await c.call('POST', '/api/login/number', { number: String(100000 + i) })).status, 404);
  assert.equal((await c.call('POST', '/api/login/number', { number: n })).status, 429);
  // A different network can still log in with the right number.
  assert.equal((await client(env, '8.8.8.8').call('POST', '/api/login/number', { number: n })).status, 200);
});

test('one number gets at most 5 wrong guesses from many networks', async () => {
  const env = fakeEnv();
  // Guessing the same number from different addresses is limited per number too.
  for (let i = 0; i < 5; i++) await client(env, `10.0.0.${i}`).call('POST', '/api/login/number', { number: '123456' });
  assert.equal((await client(env, '10.0.0.99').call('POST', '/api/login/number', { number: '123456' })).status, 429);
});

test('progress photos: add from camera, marks picture in progress, list and fetch', async () => {
  const env = fakeEnv();
  const n = await newProfile(env);
  const c = client(env);
  await c.call('POST', '/api/login/number', { number: n });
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
  await a.call('POST', '/api/login/number', { number: await newProfile(env, 'a@example.com') });
  await b.call('POST', '/api/login/number', { number: await newProfile(env, 'b@example.com') });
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
  await c.call('POST', '/api/login/number', { number: await newProfile(env) });
  const id = (await c.call('POST', '/api/pictures', upload())).body.picture.id;
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { colours: 31 })).status, 400);
  assert.equal((await c.call('PATCH', `/api/pictures/${id}`, { order: [1, 1] })).status, 400);
  const bad = new FormData(); bad.set('image', new Blob(['<svg/>'], { type: 'image/svg+xml' }), 'x.svg');
  assert.equal((await c.call('POST', '/api/pictures', bad)).status, 415);
});

test('email sending is limited per address', async () => {
  const env = fakeEnv();
  const c = client(env);
  for (let i = 0; i < 3; i++) assert.equal((await c.call('POST', '/api/number/forgot', { email: 'a@example.com' })).status, 200);
  assert.equal((await c.call('POST', '/api/number/forgot', { email: 'a@example.com' })).status, 429);
});

test('a picture can store a kit colour key and crop', async () => {
  const env = fakeEnv();
  const c = client(env);
  await c.call('POST', '/api/login/number', { number: await newProfile(env) });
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
  await c.call('POST', '/api/login/number', { number: await newProfile(env) });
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

  // Email login can delete it all.
  await c.call('POST', '/api/login/email', { email: 'a@example.com' });
  const mail = env.__outbox.at(-1);
  await c.call('POST', '/api/login/verify', { token: tokenFrom(mail) });
  assert.equal((await c.call('DELETE', `/api/pictures/${id}`)).status, 200);
  assert.equal(env.PICTURES._store.size, 0);
});
