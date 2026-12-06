// API for profiles, pictures and progress photos. Static files in public/ are served by
// Cloudflare's assets; only /api/* reaches this code.
import {
  json, HttpError, now, randomToken, randomId, sha256,
  normaliseEmail, cleanName, parseCookies, readJson, clientIp,
} from './lib.js';
import { sendEmail, loginCodeEmail } from './email.js';
import { ensureSchema } from './schema.js';

const COOKIE = 'pbn_session';
const DAY = 86400;
const REMEMBER_DAYS = 180;
const SESSION_HOURS = 12;
const CODE_MINUTES = 10;
const MAX_UPLOAD = 15 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

// ---------- rate limits ----------
async function limited(env, key, limit, windowSec) {
  const row = await env.DB.prepare('SELECT count, window_start FROM rate_limits WHERE key = ?').bind(key).first();
  return !!row && row.window_start > now() - windowSec && row.count >= limit;
}
async function count(env, key, windowSec) {
  const t = now();
  await env.DB.prepare(
    `INSERT INTO rate_limits (key, count, window_start) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN window_start <= ? - ? THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN window_start <= ? - ? THEN ? ELSE window_start END`,
  ).bind(key, t, t, windowSec, t, windowSec, t).run();
}

const EMAIL_LIMITS = (ip, email) => [
  [`mail:${email}`, 3, 3600],
  [`mail-ip:${ip}`, 10, 3600],
];
const CODE_ATTEMPT_LIMITS = (ip, email) => [
  [`code-ip:${ip}`, 10, 600],
  [`code-email:${email}`, 10, 600],
];
async function checkLimits(env, limits, message) {
  for (const [key, limit, windowSec] of limits) {
    if (await limited(env, key, limit, windowSec)) throw new HttpError(429, message);
  }
}
async function countLimits(env, limits) {
  for (const [key, , windowSec] of limits) await count(env, key, windowSec);
}

// ---------- sessions ----------
async function startSession(env, profileId, kind, remember) {
  const token = randomToken();
  const ttl = remember ? REMEMBER_DAYS * DAY : SESSION_HOURS * 3600;
  await env.DB.prepare('INSERT INTO sessions (token_hash, profile_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .bind(await sha256(token), profileId, kind, now(), now() + ttl).run();
  const maxAge = remember ? `; Max-Age=${ttl}` : '';
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax${maxAge}`;
}

async function currentSession(request, env) {
  const token = parseCookies(request.headers.get('cookie'))[COOKIE];
  if (!token) return null;
  const hash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT s.kind, s.token_hash, p.id, p.email, p.display_name, p.hand
     FROM sessions s JOIN profiles p ON p.id = s.profile_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).bind(hash, now()).first();
  return row || null;
}

function requireSession(session) {
  if (!session) throw new HttpError(401, 'Please log in.');
  return session;
}
function publicProfile(s) {
  return { displayName: s.display_name, hand: s.hand, email: s.email };
}

// ---------- profiles and login ----------
function randomLoginCode() {
  const limit = Math.floor(0x100000000 / 1_000_000) * 1_000_000;
  let value;
  do value = crypto.getRandomValues(new Uint32Array(1))[0]; while (value >= limit);
  return String(value % 1_000_000).padStart(6, '0');
}

async function loginCodeHash(env, profileId, code) {
  if (typeof env.LOGIN_CODE_SECRET !== 'string' || env.LOGIN_CODE_SECRET.length < 32) {
    throw new Error('LOGIN_CODE_SECRET must be configured with at least 32 characters.');
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.LOGIN_CODE_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${profileId}:${code}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function hashesMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let difference = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    difference |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return difference === 0;
}

async function issueLoginCode(env, profile) {
  const code = randomLoginCode();
  const expiresAt = now() + CODE_MINUTES * 60;
  const hash = await loginCodeHash(env, profile.id, code);
  await env.DB.prepare(
    `INSERT INTO login_codes (profile_id, code_hash, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(profile_id) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at`,
  ).bind(profile.id, hash, expiresAt).run();
  await sendEmail(env, { to: profile.email, ...loginCodeEmail(profile.display_name, code) });
}

async function createProfile(request, env) {
  const body = await readJson(request);
  const email = normaliseEmail(body.email);
  const name = cleanName(body.displayName);
  const ip = clientIp(request);
  await checkLimits(env, EMAIL_LIMITS(ip, email), 'Too many emails sent. Please wait an hour and try again.');
  await countLimits(env, EMAIL_LIMITS(ip, email));

  const existing = await env.DB.prepare('SELECT id, email, display_name FROM profiles WHERE email = ?').bind(email).first();
  if (existing) {
    // Same answer either way, so the form can't be used to find out who has a profile.
    await issueLoginCode(env, existing);
    return json({ ok: true });
  }
  const id = randomId();
  try {
    await env.DB.prepare('INSERT INTO profiles (id, number, email, display_name, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, `retired-${id}`, email, name, now()).run();
  } catch (e) {
    if (!/UNIQUE/i.test(String(e.message))) throw e;
    const raced = await env.DB.prepare('SELECT id, email, display_name FROM profiles WHERE email = ?').bind(email).first();
    if (!raced) throw e;
    await issueLoginCode(env, raced);
    return json({ ok: true });
  }
  await issueLoginCode(env, { id, email, display_name: name });
  return json({ ok: true });
}

async function requestLoginCode(request, env) {
  const email = normaliseEmail((await readJson(request)).email);
  const ip = clientIp(request);
  await checkLimits(env, EMAIL_LIMITS(ip, email), 'Too many emails sent. Please wait an hour and try again.');
  await countLimits(env, EMAIL_LIMITS(ip, email));
  const profile = await env.DB.prepare('SELECT id, email, display_name FROM profiles WHERE email = ?').bind(email).first();
  if (profile) await issueLoginCode(env, profile);
  return json({ ok: true });
}

async function verifyLoginCode(request, env) {
  const body = await readJson(request);
  const email = normaliseEmail(body.email);
  const code = String(body.code || '');
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'Enter the six-digit code from your email.');
  const ip = clientIp(request);
  const limits = CODE_ATTEMPT_LIMITS(ip, email);
  await checkLimits(env, limits, 'Too many code attempts. Please wait a few minutes and request a new code.');
  await countLimits(env, limits);

  const profile = await env.DB.prepare('SELECT id FROM profiles WHERE email = ?').bind(email).first();
  const row = profile && await env.DB.prepare('SELECT code_hash, expires_at FROM login_codes WHERE profile_id = ?')
    .bind(profile.id).first();
  const t = now();
  const hash = profile && await loginCodeHash(env, profile.id, code);
  if (!row || row.expires_at <= t || !hashesMatch(row.code_hash, hash)) {
    throw new HttpError(400, 'That code is invalid or expired. Request a new code and try again.');
  }
  const consumed = await env.DB.prepare('DELETE FROM login_codes WHERE profile_id = ? AND code_hash = ? AND expires_at > ? RETURNING profile_id')
    .bind(profile.id, hash, t).first();
  if (!consumed) throw new HttpError(400, 'That code is invalid or expired. Request a new code and try again.');
  const cookie = await startSession(env, profile.id, 'email', !!body.remember);
  return json({ ok: true }, 200, { 'set-cookie': cookie });
}

async function logout(request, env) {
  const s = await currentSession(request, env);
  if (s) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(s.token_hash).run();
  return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
}

async function updateMe(request, env, s) {
  const body = await readJson(request);
  if (body.hand !== undefined) {
    if (!['left', 'right'].includes(body.hand)) throw new HttpError(400, 'Hand must be left or right.');
    await env.DB.prepare('UPDATE profiles SET hand = ? WHERE id = ?').bind(body.hand, s.id).run();
  }
  if (body.displayName !== undefined) {
    await env.DB.prepare('UPDATE profiles SET display_name = ? WHERE id = ?').bind(cleanName(body.displayName), s.id).run();
  }
  return json({ ok: true });
}

// ---------- pictures ----------
function pictureOut(p) {
  return {
    id: p.id, name: p.name, width: p.width, height: p.height, colours: p.colours,
    order: p.colour_order ? JSON.parse(p.colour_order) : null, status: p.status,
    lastColour: p.last_colour, alignment: p.alignment ? JSON.parse(p.alignment) : null,
    kit: p.kit ? JSON.parse(p.kit) : null,
    createdAt: p.created_at, updatedAt: p.updated_at, photoCount: p.photo_count ?? 0,
    imageUrl: `/api/pictures/${p.id}/image`,
    canvasUrl: p.canvas_key ? `/api/pictures/${p.id}/canvas?v=${encodeURIComponent(p.canvas_key.split('/').pop())}` : null,
  };
}

async function ownPicture(env, s, id) {
  const p = await env.DB.prepare('SELECT * FROM pictures WHERE id = ? AND profile_id = ?').bind(id, s.id).first();
  if (!p) throw new HttpError(404, 'Picture not found.');
  return p;
}

async function readImageUpload(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_UPLOAD) throw new HttpError(413, 'That picture is too big (15 MB at most).');
  let form;
  try { form = await request.formData(); } catch { throw new HttpError(400, 'Expected a file upload.'); }
  const file = form.get('image');
  if (!file || typeof file === 'string') throw new HttpError(400, 'No picture was attached.');
  if (!IMAGE_TYPES.includes(file.type)) throw new HttpError(415, 'Pictures must be JPEG, PNG or WebP.');
  if (file.size > MAX_UPLOAD) throw new HttpError(413, 'That picture is too big (15 MB at most).');
  return { form, file };
}

async function listPictures(env, s) {
  const { results } = await env.DB.prepare(
    `SELECT p.*, (SELECT COUNT(*) FROM photos f WHERE f.picture_id = p.id) AS photo_count
     FROM pictures p WHERE p.profile_id = ? ORDER BY p.updated_at DESC`,
  ).bind(s.id).all();
  return json({ pictures: results.map(pictureOut) });
}

async function uploadPicture(request, env, s) {
  requireSession(s);
  const { form, file } = await readImageUpload(request);
  const id = randomId();
  const key = `pictures/${s.id}/${id}`;
  const width = Math.max(1, Math.min(20000, Number(form.get('width')) || 1));
  const height = Math.max(1, Math.min(20000, Number(form.get('height')) || 1));
  const name = cleanName(form.get('name') || 'Picture', 80);
  const colours = Math.max(2, Math.min(30, Number(form.get('colours')) || 12));
  await env.PICTURES.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
  const t = now();
  await env.DB.prepare(
    'INSERT INTO pictures (id, profile_id, name, image_key, width, height, colours, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, s.id, name, key, width, height, colours, t, t).run();
  return json({ picture: pictureOut(await ownPicture(env, s, id)) }, 201);
}

async function updatePicture(request, env, s, id) {
  const p = await ownPicture(env, s, id);
  const body = await readJson(request);
  const set = {};
  if (body.name !== undefined) set.name = cleanName(body.name, 80);
  if (body.colours !== undefined) {
    const n = Number(body.colours);
    if (!Number.isInteger(n) || n < 2 || n > 30) throw new HttpError(400, 'Colours must be 2 to 30.');
    set.colours = n;
  }
  if (body.order !== undefined) {
    const o = body.order;
    const ok = o === null || (Array.isArray(o) && o.length <= 30 && o.every((v) => Number.isInteger(v) && v >= 0 && v < 30) && new Set(o).size === o.length);
    if (!ok) throw new HttpError(400, 'Colour order is not valid.');
    set.colour_order = o === null ? null : JSON.stringify(o);
  }
  if (body.status !== undefined) {
    if (!['ready', 'in_progress', 'completed'].includes(body.status)) throw new HttpError(400, 'Unknown status.');
    set.status = body.status;
  }
  if (body.lastColour !== undefined) {
    if (body.lastColour !== null && !(Number.isInteger(body.lastColour) && body.lastColour >= 0 && body.lastColour < 30)) throw new HttpError(400, 'Bad colour.');
    set.last_colour = body.lastColour;
  }
  if (body.kit !== undefined) set.kit = body.kit === null ? null : JSON.stringify(validKit(body.kit));
  if (body.alignment !== undefined) {
    const text = JSON.stringify(body.alignment);
    if (text.length > 4000) throw new HttpError(400, 'Alignment is too large.');
    set.alignment = text;
  }
  const keys = Object.keys(set);
  if (keys.length) {
    await env.DB.prepare(`UPDATE pictures SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .bind(...keys.map((k) => set[k]), now(), p.id).run();
  }
  return json({ picture: pictureOut(await ownPicture(env, s, p.id)) });
}

function validKit(kit) {
  const byte = (v) => Number.isInteger(v) && v >= 0 && v <= 255;
  const unit = (v) => typeof v === 'number' && v >= 0 && v <= 1;
  const p = kit?.palette, c = kit?.crop;
  if (!Array.isArray(p) || p.length < 2 || p.length > 30 || !p.every((x) => Array.isArray(x) && x.length === 3 && x.every(byte))) {
    throw new HttpError(400, 'A kit needs 2 to 30 colours.');
  }
  if (!c || ![c.x, c.y, c.w, c.h].every(unit) || c.w < 0.05 || c.h < 0.05 || c.x + c.w > 1.0001 || c.y + c.h > 1.0001) {
    throw new HttpError(400, 'The crop is not valid.');
  }
  const out = { palette: p, crop: { x: c.x, y: c.y, w: c.w, h: c.h } };
  if (kit.canvas != null) {
    const k = kit.canvas;
    if (!Array.isArray(k.corners) || k.corners.length !== 4 || !k.corners.every((q) => Array.isArray(q) && q.length === 2 && q.every(unit))) {
      throw new HttpError(400, 'The canvas corners are not valid.');
    }
    const fixes = k.fixes ?? [];
    if (!Array.isArray(fixes) || fixes.length > 2000 || !fixes.every((f) => Array.isArray(f) && f.length === 3 && unit(f[0]) && unit(f[1]) && Number.isInteger(f[2]) && f[2] >= 0 && f[2] < p.length)) {
      throw new HttpError(400, 'The number fixes are not valid.');
    }
    out.canvas = { corners: k.corners.map((q) => [q[0], q[1]]), fixes: fixes.map((f) => [f[0], f[1], f[2]]) };
  }
  return out;
}

async function putCanvas(request, env, s, id) {
  requireSession(s);
  const p = await ownPicture(env, s, id);
  const { file } = await readImageUpload(request);
  const key = `canvases/${s.id}/${p.id}/${randomId()}`;
  await env.PICTURES.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
  await env.DB.prepare('UPDATE pictures SET canvas_key = ?, updated_at = ? WHERE id = ?').bind(key, now(), p.id).run();
  if (p.canvas_key) await env.PICTURES.delete(p.canvas_key);
  return json({ picture: pictureOut(await ownPicture(env, s, p.id)) });
}

async function deletePicture(env, s, id) {
  requireSession(s);
  const p = await ownPicture(env, s, id);
  const { results } = await env.DB.prepare('SELECT image_key FROM photos WHERE picture_id = ?').bind(p.id).all();
  await env.PICTURES.delete([p.image_key, ...(p.canvas_key ? [p.canvas_key] : []), ...results.map((r) => r.image_key)]);
  await env.DB.prepare('DELETE FROM photos WHERE picture_id = ?').bind(p.id).run();
  await env.DB.prepare('DELETE FROM pictures WHERE id = ?').bind(p.id).run();
  return json({ ok: true });
}

async function serveImage(env, key) {
  const obj = await env.PICTURES.get(key);
  if (!obj) throw new HttpError(404, 'Image not found.');
  return new Response(obj.body, {
    headers: {
      'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
    },
  });
}

// ---------- progress photos ----------
function photoOut(f) {
  return { id: f.id, pictureId: f.picture_id, source: f.source, createdAt: f.created_at, imageUrl: `/api/photos/${f.id}/image` };
}

async function listPhotos(env, s, pictureId) {
  await ownPicture(env, s, pictureId);
  const { results } = await env.DB.prepare('SELECT * FROM photos WHERE picture_id = ? ORDER BY created_at').bind(pictureId).all();
  return json({ photos: results.map(photoOut) });
}

// Taking progress photos requires a signed-in profile.
async function addPhoto(request, env, s, pictureId) {
  const p = await ownPicture(env, s, pictureId);
  const { form, file } = await readImageUpload(request);
  const id = randomId();
  const key = `photos/${s.id}/${p.id}/${id}`;
  const source = form.get('source') === 'camera' ? 'camera' : 'upload';
  await env.PICTURES.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
  const t = now();
  await env.DB.prepare('INSERT INTO photos (id, picture_id, profile_id, image_key, source, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, p.id, s.id, key, source, t).run();
  if (p.status === 'ready') await env.DB.prepare("UPDATE pictures SET status = 'in_progress', updated_at = ? WHERE id = ?").bind(t, p.id).run();
  else await env.DB.prepare('UPDATE pictures SET updated_at = ? WHERE id = ?').bind(t, p.id).run();
  const f = await env.DB.prepare('SELECT * FROM photos WHERE id = ?').bind(id).first();
  return json({ photo: photoOut(f) }, 201);
}

async function ownPhoto(env, s, id) {
  const f = await env.DB.prepare('SELECT * FROM photos WHERE id = ? AND profile_id = ?').bind(id, s.id).first();
  if (!f) throw new HttpError(404, 'Photo not found.');
  return f;
}

async function deletePhoto(env, s, id) {
  requireSession(s);
  const f = await ownPhoto(env, s, id);
  await env.PICTURES.delete(f.image_key);
  await env.DB.prepare('DELETE FROM photos WHERE id = ?').bind(f.id).run();
  return json({ ok: true });
}

// ---------- router ----------
async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const m = request.method;

  // Writes must come from this site, so another site can't post on a visitor's behalf.
  if (m !== 'GET' && m !== 'HEAD') {
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) throw new HttpError(403, 'Cross-site request refused.');
  }

  if (path === '/api/profiles' && m === 'POST') return createProfile(request, env);
  if (path === '/api/login/code' && m === 'POST') return requestLoginCode(request, env);
  if (path === '/api/login/verify' && m === 'POST') return verifyLoginCode(request, env);
  if (path === '/api/logout' && m === 'POST') return logout(request, env);

  const s = await currentSession(request, env);
  if (path === '/api/me' && m === 'GET') return json({ profile: s ? publicProfile(s) : null });
  requireSession(s);
  if (path === '/api/me' && m === 'PATCH') return updateMe(request, env, s);
  if (path === '/api/pictures' && m === 'GET') return listPictures(env, s);
  if (path === '/api/pictures' && m === 'POST') return uploadPicture(request, env, s);

  let r;
  if ((r = path.match(/^\/api\/pictures\/([\w-]+)$/))) {
    if (m === 'PATCH') return updatePicture(request, env, s, r[1]);
    if (m === 'DELETE') return deletePicture(env, s, r[1]);
  }
  if ((r = path.match(/^\/api\/pictures\/([\w-]+)\/image$/)) && m === 'GET') return serveImage(env, (await ownPicture(env, s, r[1])).image_key);
  if ((r = path.match(/^\/api\/pictures\/([\w-]+)\/canvas$/))) {
    if (m === 'GET') {
      const p = await ownPicture(env, s, r[1]);
      if (!p.canvas_key) throw new HttpError(404, 'No canvas photo.');
      return serveImage(env, p.canvas_key);
    }
    if (m === 'PUT') return putCanvas(request, env, s, r[1]);
  }
  if ((r = path.match(/^\/api\/pictures\/([\w-]+)\/photos$/))) {
    if (m === 'GET') return listPhotos(env, s, r[1]);
    if (m === 'POST') return addPhoto(request, env, s, r[1]);
  }
  if ((r = path.match(/^\/api\/photos\/([\w-]+)\/image$/)) && m === 'GET') return serveImage(env, (await ownPhoto(env, s, r[1])).image_key);
  if ((r = path.match(/^\/api\/photos\/([\w-]+)$/)) && m === 'DELETE') return deletePhoto(env, s, r[1]);
  throw new HttpError(404, 'Not found.');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      await ensureSchema(env.DB);
      return await route(request, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status);
      console.error(e);
      return json({ error: 'Something went wrong. Please try again.' }, 500);
    }
  },
};
