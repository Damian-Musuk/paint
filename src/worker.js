// API for profiles, pictures and progress photos. Static files in public/ are served by
// Cloudflare's assets; only /api/* reaches this code.
import {
  json, HttpError, now, randomToken, randomId, randomProfileNumber, sha256,
  normaliseEmail, cleanName, parseCookies, readJson, clientIp,
} from './lib.js';
import { sendEmail, numberEmail, loginEmail } from './email.js';
import { ensureSchema } from './schema.js';

const COOKIE = 'pbn_session';
const DAY = 86400;
const REMEMBER_DAYS = 180;
const SESSION_HOURS = 12;
const LINK_MINUTES = 20;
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
    `INSERT INTO rate_limits (key, count, window_start) VALUES (?1, 1, ?2)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN window_start <= ?2 - ?3 THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN window_start <= ?2 - ?3 THEN ?2 ELSE window_start END`,
  ).bind(key, t, windowSec).run();
}

// Number tries: 5 wrong per device network and per number every 10 minutes, and a
// site-wide brake if many wrong numbers come in from anywhere.
const NUMBER_LIMITS = (ip, number) => [
  [`num-ip:${ip}`, 5, 600],
  [`num:${number}`, 5, 600],
  ['num-all', 300, 3600],
];
const EMAIL_LIMITS = (ip, email) => [
  [`mail:${email}`, 3, 3600],
  [`mail-ip:${ip}`, 10, 3600],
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
    `SELECT s.kind, s.token_hash, p.id, p.number, p.email, p.display_name, p.hand
     FROM sessions s JOIN profiles p ON p.id = s.profile_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).bind(hash, now()).first();
  return row || null;
}

function requireSession(session) {
  if (!session) throw new HttpError(401, 'Please log in.');
  return session;
}
function requireEmailLogin(session) {
  requireSession(session);
  if (session.kind !== 'email') throw new HttpError(403, 'This needs an email login link.', { needs: 'email' });
  return session;
}

function publicProfile(s) {
  return { number: s.number, displayName: s.display_name, hand: s.hand, access: s.kind, email: s.kind === 'email' ? s.email : undefined };
}

// ---------- profiles and login ----------
async function createProfile(request, env) {
  const body = await readJson(request);
  const email = normaliseEmail(body.email);
  const name = cleanName(body.displayName);
  const ip = clientIp(request);
  await checkLimits(env, EMAIL_LIMITS(ip, email), 'Too many emails sent. Please wait an hour and try again.');
  await countLimits(env, EMAIL_LIMITS(ip, email));

  const existing = await env.DB.prepare('SELECT display_name, number FROM profiles WHERE email = ?').bind(email).first();
  if (existing) {
    // Same answer either way, so the form can't be used to find out who has a profile.
    await sendEmail(env, { to: email, ...numberEmail(env, existing.display_name, existing.number) });
    return json({ ok: true });
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const number = randomProfileNumber();
    try {
      await env.DB.prepare('INSERT INTO profiles (id, number, email, display_name, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(randomId(), number, email, name, now()).run();
      await sendEmail(env, { to: email, ...numberEmail(env, name, number) });
      return json({ ok: true });
    } catch (e) {
      if (!/UNIQUE/i.test(String(e.message))) throw e;
      const clash = await env.DB.prepare('SELECT 1 FROM profiles WHERE email = ?').bind(email).first();
      if (clash) return json({ ok: true }); // two requests raced; the other one sent the email
    }
  }
  throw new HttpError(503, 'Could not create a profile. Please try again.');
}

async function forgotNumber(request, env) {
  const email = normaliseEmail((await readJson(request)).email);
  const ip = clientIp(request);
  await checkLimits(env, EMAIL_LIMITS(ip, email), 'Too many emails sent. Please wait an hour and try again.');
  await countLimits(env, EMAIL_LIMITS(ip, email));
  const p = await env.DB.prepare('SELECT display_name, number FROM profiles WHERE email = ?').bind(email).first();
  if (p) await sendEmail(env, { to: email, ...numberEmail(env, p.display_name, p.number) });
  return json({ ok: true });
}

async function loginWithNumber(request, env) {
  const body = await readJson(request);
  const number = String(body.number || '').replace(/\D/g, '');
  const ip = clientIp(request);
  const limits = NUMBER_LIMITS(ip, number);
  await checkLimits(env, limits, 'Too many wrong numbers. Please wait a few minutes and try again.');
  const p = number.length === 6 && await env.DB.prepare('SELECT id FROM profiles WHERE number = ?').bind(number).first();
  if (!p) {
    await countLimits(env, limits);
    throw new HttpError(404, `No profile has that number. Go to ${env.SITE_URL.replace(/^https?:\/\//, '')} on your phone or computer to create one.`);
  }
  const cookie = await startSession(env, p.id, 'number', !!body.remember);
  return json({ ok: true }, 200, { 'set-cookie': cookie });
}

async function sendLoginLink(env, profileId, displayName, email) {
  const token = randomToken();
  await env.DB.prepare('INSERT INTO login_links (token_hash, profile_id, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256(token), profileId, now() + LINK_MINUTES * 60).run();
  // The link opens the page, which then posts the token: email scanners that follow
  // links don't run the page, so they can't use up the one-time token.
  await sendEmail(env, { to: email, ...loginEmail(env, displayName, `${env.SITE_URL}/#/login/${token}`) });
}

async function requestLoginLink(request, env) {
  const email = normaliseEmail((await readJson(request)).email);
  const ip = clientIp(request);
  await checkLimits(env, EMAIL_LIMITS(ip, email), 'Too many emails sent. Please wait an hour and try again.');
  await countLimits(env, EMAIL_LIMITS(ip, email));
  const p = await env.DB.prepare('SELECT id, display_name FROM profiles WHERE email = ?').bind(email).first();
  if (p) await sendLoginLink(env, p.id, p.display_name, email);
  return json({ ok: true });
}

// For someone already logged in with their number: the link goes to the email address on
// their profile (never shown or chosen here), so a guessed number can't be upgraded.
async function requestLoginLinkForMe(request, env, s) {
  const ip = clientIp(request);
  await checkLimits(env, EMAIL_LIMITS(ip, s.email), 'Too many emails sent. Please wait an hour and try again.');
  await countLimits(env, EMAIL_LIMITS(ip, s.email));
  await sendLoginLink(env, s.id, s.display_name, s.email);
  return json({ ok: true });
}

async function verifyLoginLink(request, env) {
  const body = await readJson(request);
  const hash = await sha256(String(body.token || ''));
  const t = now();
  const res = await env.DB.prepare('UPDATE login_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING profile_id')
    .bind(t, hash, t).first();
  if (!res) throw new HttpError(400, 'This login link has expired or was already used. Please ask for a new one.');
  const cookie = await startSession(env, res.profile_id, 'email', body.remember !== false);
  return json({ ok: true }, 200, { 'set-cookie': cookie });
}

async function logout(request, env) {
  const s = await currentSession(request, env);
  if (s) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(s.token_hash).run();
  return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
}

async function updateMe(request, env, s) {
  requireEmailLogin(s);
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
  requireEmailLogin(s);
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

// Taking progress photos counts as painting, so a number login can do it.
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
  requireEmailLogin(s);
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
  if (path === '/api/number/forgot' && m === 'POST') return forgotNumber(request, env);
  if (path === '/api/login/number' && m === 'POST') return loginWithNumber(request, env);
  if (path === '/api/login/email' && m === 'POST') return requestLoginLink(request, env);
  if (path === '/api/login/verify' && m === 'POST') return verifyLoginLink(request, env);
  if (path === '/api/logout' && m === 'POST') return logout(request, env);

  const s = await currentSession(request, env);
  if (path === '/api/me' && m === 'GET') return json({ profile: s ? publicProfile(s) : null });
  requireSession(s);
  if (path === '/api/login/email/me' && m === 'POST') return requestLoginLinkForMe(request, env, s);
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
