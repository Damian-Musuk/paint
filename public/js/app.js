import { PAINTS, PAINT_RGB, describeRecipe } from './lib/mixing.js';
import { hex, rgbToLab } from './lib/color.js';
import { lightToDark, move, numberOf } from './lib/order.js';
import { api } from './api.js';
import { takePhoto, hasCamera } from './camera.js';
import { isARSupported, preload as preloadVR, startVR } from './vr.js';

const $ = (sel) => document.querySelector(sel);
const PREVIEW_SIZE = 360;
const FULL_SIZE = 800;
const CANVAS_SIZE = 1100; // tracing a printed canvas needs its thin lines

// ---------- routing ----------
function route() {
  const login = location.hash.match(/^#\/login\/([\w-]+)/);
  if (login) { finishEmailLogin(login[1]); return; }
  const make = location.hash.startsWith('#/make');
  $('#home').hidden = make;
  $('#make').hidden = !make;
}
const IS_QUEST = /OculusBrowser|Quest/i.test(navigator.userAgent);
if (IS_QUEST && !location.hash) location.hash = '#/make';
addEventListener('hashchange', route);

// ---------- state ----------
const settings = JSON.parse(localStorage.getItem('pbn-settings') || '{"hand":"right"}');
const pictures = [];
let current = null;
let fixing = false; // tapping areas sets their number (kits traced from a canvas photo)
let mode = 'numbers';
let profile; // undefined: no API here; null: logged out; object: logged in

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let jobId = 0;
const pending = new Map();
worker.onmessage = (e) => {
  const cb = pending.get(e.data.id);
  pending.delete(e.data.id);
  if (cb) cb(e.data.result);
};
function run(pic, size, recipes) {
  const traced = pic.kit?.canvas && pic.canvasBitmap;
  const img = scaled(pic.bitmap, traced ? CANVAS_SIZE : size, pic.kit?.crop);
  const id = ++jobId;
  pic.job = id;
  const msg = { id, rgba: img.data, w: img.width, h: img.height, colours: pic.colours, recipes, palette: pic.kit?.palette };
  const transfer = [img.data.buffer];
  if (traced) {
    const c = scaled(pic.canvasBitmap, 1800);
    const { corners, fixes } = pic.kit.canvas;
    msg.canvas = {
      key: JSON.stringify([pic.id, pic.canvasVersion, corners, pic.kit.crop, pic.kit.palette]),
      rgba: c.data, w: c.width, h: c.height, corners: corners.map(([u, v]) => [u * c.width, v * c.height]),
    };
    msg.fixes = fixes;
    transfer.push(c.data.buffer);
  }
  return new Promise((resolve) => {
    pending.set(id, (r) => resolve(pic.job === id ? r : null));
    worker.postMessage(msg, transfer);
  });
}

// The part of the picture that is painted: all of it, or a kit's crop (0..1 of the image).
function cropRect(bitmap, crop) {
  const c = crop || { x: 0, y: 0, w: 1, h: 1 };
  return { sx: c.x * bitmap.width, sy: c.y * bitmap.height, sw: c.w * bitmap.width, sh: c.h * bitmap.height };
}

function scaled(bitmap, max, crop) {
  const { sx, sy, sw, sh } = cropRect(bitmap, crop);
  const s = Math.min(1, max / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * s)), h = Math.max(1, Math.round(sh * s));
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

// ---------- pictures ----------
// Pictures are kept at most 2400 px on the long side: plenty for the picture maker, and
// small enough to store and to load quickly in the Quest.
async function prepareUpload(source) {
  const bitmap = await createImageBitmap(source, { imageOrientation: 'from-image' });
  const s = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
  const c = new OffscreenCanvas(Math.round(bitmap.width * s), Math.round(bitmap.height * s));
  c.getContext('2d').drawImage(bitmap, 0, 0, c.width, c.height);
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
  return { blob, bitmap: await createImageBitmap(blob) };
}

async function addFiles(files) {
  let last = null;
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    try {
      const { blob, bitmap } = await prepareUpload(file);
      last = await addPicture(file.name.replace(/\.[^.]+$/, ''), bitmap, blob, false);
    } catch (e) {
      setStatus(e.message && !/decode|source/i.test(e.message) ? e.message : `Could not open ${file.name}`);
    }
  }
  if (last) select(last);
}

async function addPicture(name, bitmap, blob, show = true) {
  const pic = { id: 'local-' + Date.now() + Math.random(), name, bitmap, blob, thumb: URL.createObjectURL(blob), colours: 12, order: null, result: null, selected: null, status: 'ready' };
  if (profile) await savePictureToProfile(pic);
  pictures.unshift(pic);
  renderList();
  if (show) select(pic);
  return pic;
}

async function savePictureToProfile(pic) {
  const f = new FormData();
  f.set('image', pic.blob, 'picture.jpg');
  f.set('name', pic.name);
  f.set('width', pic.bitmap.width);
  f.set('height', pic.bitmap.height);
  f.set('colours', pic.colours);
  const saved = await api.uploadPicture(f);
  pic.serverId = saved.id;
  pic.id = saved.id;
  pic.status = saved.status;
}

// Save a few fields of a picture to the profile, quietly, a moment after the last change.
const saveTimers = new Map();
function save(pic, fields, delay = 400) {
  if (!pic?.serverId) return;
  pic.pendingSave = { ...(pic.pendingSave || {}), ...fields };
  clearTimeout(saveTimers.get(pic));
  saveTimers.set(pic, setTimeout(async () => {
    const body = pic.pendingSave; pic.pendingSave = null;
    try { await api.updatePicture(pic.serverId, body); } catch (e) { setStatus(`Not saved: ${e.message}`); }
  }, delay));
}

async function loadProfilePictures() {
  const list = await api.pictures();
  const local = pictures.filter((p) => !p.serverId);
  pictures.length = 0;
  for (const sp of list) {
    pictures.push({
      id: sp.id, serverId: sp.id, name: sp.name, bitmap: null, thumb: sp.imageUrl, colours: sp.colours,
      savedOrder: sp.order, savedColour: sp.lastColour, status: sp.status, photoCount: sp.photoCount, kit: sp.kit,
      canvasUrl: sp.canvasUrl, canvasVersion: sp.canvasUrl, alignment: sp.alignment,
      order: null, result: null, selected: null,
    });
  }
  // Pictures made before logging in are saved to the profile now.
  for (const p of local) {
    try { await savePictureToProfile(p); pictures.unshift(p); } catch (e) { setStatus(e.message); }
  }
  current = null;
  renderList();
  $('#work').hidden = true;
  const start = pictures.find((p) => p.status === 'in_progress') || pictures[0];
  if (start) select(start);
}

const GROUPS = [['in_progress', 'In progress'], ['ready', 'Ready to start'], ['completed', 'Completed']];
let renaming = null; // the picture whose name is being edited in the list
function renderList() {
  const ul = $('#pictures');
  const item = (p) => {
    const li = document.createElement('li');
    if (p === renaming) { li.append(renameForm(p)); return li; }
    const b = document.createElement('button');
    b.className = 'pick';
    b.setAttribute('aria-current', String(p === current));
    b.title = p.name;
    const img = new Image(); img.src = p.thumb; img.alt = ''; img.loading = 'lazy';
    const span = document.createElement('span');
    const name = document.createElement('span'); name.className = 'name'; name.textContent = p.name;
    span.append(name);
    const order = p.order || p.savedOrder;
    if (p.status === 'in_progress' && p.savedColour != null && order) {
      const pos = order.indexOf(p.savedColour);
      if (pos >= 0) { const small = document.createElement('small'); small.textContent = `Last on colour ${pos + 1}`; span.append(small); }
    }
    b.append(img, span);
    b.onclick = () => select(p);
    li.append(b);
    if (p === current) {
      const actions = document.createElement('div');
      actions.className = 'pic-actions';
      const rename = document.createElement('button');
      rename.className = 'link'; rename.textContent = 'Rename';
      rename.onclick = () => { renaming = p; renderList(); };
      const del = document.createElement('button');
      del.className = 'link danger-link'; del.textContent = 'Delete';
      del.onclick = () => askDelete(p);
      actions.append(rename, del);
      li.append(actions);
    }
    return li;
  };
  if (!profile) { ul.replaceChildren(...pictures.map(item)); focusRename(); return; }
  const out = [];
  for (const [status, label] of GROUPS) {
    const group = pictures.filter((p) => p.status === status);
    if (!group.length) continue;
    const h = document.createElement('h3'); h.textContent = label;
    out.push(h, ...group.map(item));
  }
  if (!pictures.length) {
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = IS_QUEST ? 'Upload a picture on your phone or computer at paint.damian-mus.uk' : 'No pictures yet. Upload one above.';
    out.push(p);
  }
  ul.replaceChildren(...out);
  focusRename();
}

function focusRename() {
  const input = $('#pictures .rename input');
  if (input && document.activeElement !== input) { input.focus(); input.select(); }
}

function renameForm(p) {
  const form = document.createElement('form');
  form.className = 'rename';
  const input = document.createElement('input');
  input.value = p.name; input.maxLength = 80; input.required = true;
  input.setAttribute('aria-label', 'Picture name');
  const ok = document.createElement('button'); ok.className = 'primary'; ok.textContent = 'Save';
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel';
  const done = () => { renaming = null; renderList(); };
  cancel.onclick = done;
  input.onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(); } };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const name = input.value.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name || name === p.name) return done();
    const before = p.name;
    p.name = name;
    done();
    if (!p.serverId) return;
    try { await api.updatePicture(p.serverId, { name }); } catch (err) { p.name = before; renderList(); setStatus(`Not renamed: ${err.message}`); }
  };
  const row = document.createElement('div'); row.className = 'dialog-actions';
  row.append(ok, cancel);
  form.append(input, row);
  return form;
}

function askDelete(p) {
  const d = $('#delete-dialog');
  const body = d.querySelector('.body');
  const msg = d.querySelector('.msg');
  const confirm = d.querySelector('.confirm');
  msg.textContent = '';
  confirm.disabled = false;
  if (p.serverId && profile?.access !== 'email') {
    // Deleting is kept for email logins, so a guessed number can't wipe someone's pictures.
    d.querySelector('h2').textContent = 'Log in with email to delete';
    body.textContent = 'You are logged in with your number, which can paint and add photos. To delete a picture, tap "Email me a login link" in the account panel and open the link we send you.';
    confirm.hidden = true;
    d.querySelector('.cancel').textContent = 'OK';
  } else {
    d.querySelector('h2').textContent = 'Delete this picture?';
    const photos = p.photoCount ? ` and its ${p.photoCount} progress photo${p.photoCount === 1 ? '' : 's'}` : '';
    body.textContent = `"${p.name}"${photos} will be deleted. This can't be undone.`;
    confirm.hidden = false;
    d.querySelector('.cancel').textContent = 'Keep it';
  }
  d.querySelector('.cancel').onclick = () => d.close();
  confirm.onclick = async () => {
    confirm.disabled = true;
    try {
      if (p.serverId) await api.deletePicture(p.serverId);
    } catch (e) {
      msg.textContent = e.message; confirm.disabled = false; return;
    }
    d.close();
    removePicture(p);
  };
  d.showModal();
}

function removePicture(p) {
  const i = pictures.indexOf(p);
  if (i >= 0) pictures.splice(i, 1);
  if (p.thumb?.startsWith('blob:')) URL.revokeObjectURL(p.thumb);
  if (renaming === p) renaming = null;
  if (current === p) {
    current = null;
    $('#work').hidden = true;
    const next = pictures[Math.min(i, pictures.length - 1)];
    if (next) { select(next); return; }
  }
  renderList();
}

async function select(pic) {
  current = pic;
  fixing = false;
  $('#work').hidden = false;
  renderKitControls();
  $('#status-pick').hidden = !pic.serverId;
  $('#picture-status').value = pic.status || 'ready';
  renderList();
  renderPhotos();
  if (!pic.bitmap) {
    setStatus('Loading picture…');
    try {
      const res = await fetch(pic.thumb, { credentials: 'same-origin' });
      if (!res.ok) throw new Error();
      pic.blob = await res.blob();
      pic.bitmap = await createImageBitmap(pic.blob);
    } catch {
      setStatus('Could not load this picture.');
      return;
    }
    if (current !== pic) return;
  }
  if (pic.kit?.canvas && !pic.canvasBitmap && pic.canvasUrl) {
    setStatus('Loading the canvas photo…');
    try {
      const res = await fetch(pic.canvasUrl, { credentials: 'same-origin' });
      if (!res.ok) throw new Error();
      pic.canvasBitmap = await createImageBitmap(await res.blob());
    } catch {
      setStatus('Could not load the canvas photo, so the areas come from the colour scheme.');
    }
    if (current !== pic) return;
  }
  if (pic.result) renderAll(); else rebuild(true);
}

async function rebuild(full) {
  const pic = current;
  if (!pic) return;
  setStatus(full ? 'Making your picture…' : 'Previewing…');
  const r = await run(pic, full ? FULL_SIZE : PREVIEW_SIZE, full);
  if (!r) return; // a newer request replaced this one
  pic.result = r;
  // A new colour count means new colours: start from light to dark unless the user
  // has already arranged this exact set.
  if (full && pic.savedOrder !== undefined) {
    // First full build of a saved picture: bring back its colour order and last colour.
    const saved = pic.savedOrder;
    if (saved && saved.length === r.palette.length && saved.every((v) => v < r.palette.length)) {
      pic.order = saved;
      pic.orderEdited = true;
    }
    pic.savedOrder = undefined;
    pic.restoreColour = pic.savedColour != null && pic.savedColour < r.palette.length ? pic.savedColour : null;
  }
  if (pic.kit) {
    // A kit's numbers are fixed: colour i is the kit's number i + 1.
    if (!pic.order || pic.order.length !== r.palette.length || pic.order.some((v, i) => v !== i)) pic.selected = null;
    pic.order = r.palette.map((_, i) => i);
    pic.orderEdited = false;
  } else if (!full || !pic.orderEdited || !pic.order || pic.order.length !== r.palette.length) {
    pic.order = lightToDark(r.palette);
    pic.orderEdited = false;
    pic.selected = null;
  }
  if (full && pic.restoreColour != null) { pic.selected = pic.restoreColour; pic.restoreColour = null; }
  buildFill(r);
  if (current === pic) renderKitControls();
  setStatus(full ? `${r.palette.length} colours · ${r.regions.length} areas · ${r.ms} ms` : 'Preview');
  if (current === pic) renderAll();
}

// ---------- drawing ----------
function buildFill(r) {
  const c = new OffscreenCanvas(r.w, r.h);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(r.w, r.h);
  for (let i = 0; i < r.labels.length; i++) {
    const p = r.palette[r.labels[i]];
    img.data[i * 4] = p[0]; img.data[i * 4 + 1] = p[1]; img.data[i * 4 + 2] = p[2]; img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  r.fill = c;
  r.masks = new Map();
}

function maskFor(r, colour) {
  if (r.masks.has(colour)) return r.masks.get(colour);
  const c = new OffscreenCanvas(r.w, r.h);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(r.w, r.h);
  const [R, G, B] = r.palette[colour];
  for (let i = 0; i < r.labels.length; i++) {
    if (r.labels[i] !== colour) continue;
    img.data[i * 4] = R; img.data[i * 4 + 1] = G; img.data[i * 4 + 2] = B; img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  r.masks.set(colour, c);
  return c;
}

function textColour(rgb) {
  return rgbToLab(rgb[0], rgb[1], rgb[2])[0] > 60 ? '#1f1d1a' : '#ffffff';
}

// Draw the picture at a given scale (canvas pixels per working pixel).
function draw(ctx, pic, scale, viewMode, selected) {
  const r = pic.result;
  const W = r.w * scale, H = r.h * scale;
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  if (viewMode === 'original') {
    ctx.imageSmoothingEnabled = true;
    const { sx, sy, sw, sh } = cropRect(pic.bitmap, pic.kit?.crop);
    ctx.drawImage(pic.bitmap, sx, sy, sw, sh, 0, 0, W, H);
    ctx.restore();
    return;
  }
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  if (viewMode === 'colour') ctx.drawImage(r.fill, 0, 0, W, H);
  if (selected != null) {
    if (viewMode === 'colour') { ctx.fillStyle = 'rgba(20,18,16,.6)'; ctx.fillRect(0, 0, W, H); }
    ctx.shadowColor = 'rgba(255,255,255,.9)';
    ctx.shadowBlur = 6 * scale;
    ctx.drawImage(maskFor(r, selected), 0, 0, W, H);
    ctx.shadowBlur = 0;
  }
  // outlines
  ctx.beginPath();
  const e = r.edges;
  for (let i = 0; i < e.length; i += 4) {
    ctx.moveTo(e[i] * scale, e[i + 1] * scale);
    ctx.lineTo(e[i + 2] * scale, e[i + 3] * scale);
  }
  ctx.lineWidth = Math.max(1, scale * 0.55);
  ctx.strokeStyle = viewMode === 'colour' ? 'rgba(0,0,0,.35)' : '#8d877e';
  ctx.stroke();
  ctx.strokeRect(0, 0, W, H);
  // numbers
  const nums = numberOf(pic.order);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const g of r.regions) {
    const size = Math.min(26 * scale / 2, Math.max(7, g.radius * scale * 1.15));
    const sel = g.colour === selected;
    ctx.font = `${sel ? 700 : 500} ${size}px system-ui, sans-serif`;
    if (viewMode === 'colour' || sel) ctx.fillStyle = textColour(r.palette[g.colour]);
    else ctx.fillStyle = selected != null ? '#b9b3aa' : '#4a463f';
    ctx.fillText(String(nums[g.colour]), g.x * scale, g.y * scale + size * 0.04);
  }
  ctx.restore();
}

function renderCanvas() {
  const pic = current, r = pic?.result;
  if (!r) return;
  const canvas = $('#canvas');
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.parentElement.clientWidth;
  const scale = (cssW * dpr) / r.w;
  canvas.width = Math.round(r.w * scale);
  canvas.height = Math.round(r.h * scale);
  draw(canvas.getContext('2d'), pic, scale, mode, pic.selected);
}

// ---------- ring palette ----------
const NS = 'http://www.w3.org/2000/svg';
function el(name, attrs = {}, parent) {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (parent) parent.append(n);
  return n;
}

function renderRing() {
  const pic = current, r = pic.result;
  const svg = $('#ring');
  const k = pic.order.length, C = 180, R = 150;
  const chipR = Math.min(20, (Math.PI * R / k) * 0.82);
  const selPos = pic.selected == null ? 0 : pic.order.indexOf(pic.selected);
  let chips = svg.querySelector('.chips');
  if (!chips || chips.childElementCount !== k) {
    svg.replaceChildren();
    el('circle', { cx: C, cy: C, r: R, fill: 'none', stroke: '#e2dcd2', 'stroke-width': chipR * 2 + 8 }, svg);
    // paint arc: the five tubes, on the side away from the brush hand
    const paints = el('g', { class: 'paints' }, svg);
    PAINTS.forEach((p, i) => {
      const a = (Math.PI / 180) * (120 + i * 30);
      el('circle', { cx: 0, cy: 0, r: 14, fill: hex(PAINT_RGB[p.id]), stroke: 'rgba(0,0,0,.3)', 'data-a': a }, paints);
    });
    const centre = el('g', { class: 'centre' }, svg);
    el('circle', { cx: C, cy: C, r: 54, fill: '#fff', stroke: 'rgba(0,0,0,.25)', class: 'target' }, centre);
    el('text', { x: C, y: C + 9, 'text-anchor': 'middle', 'font-size': 28, 'font-weight': 700, class: 'target-num' }, centre);
    chips = el('g', { class: 'chips' }, svg);
    for (let i = 0; i < k; i++) {
      const g = el('g', { class: 'chip', tabindex: 0, role: 'button' }, chips);
      el('circle', { r: chipR, stroke: 'rgba(0,0,0,.3)' }, g);
      el('text', { 'text-anchor': 'middle', y: chipR * 0.34, 'font-size': Math.max(9, chipR * 0.9) }, g);
      g.addEventListener('click', () => choose(Number(g.dataset.colour)));
      g.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); choose(Number(g.dataset.colour)); } });
    }
  }
  // paint arc on the left for right-handed painters (palette in left hand), mirrored for left-handed
  const flip = settings.hand === 'left' ? -1 : 1;
  svg.querySelectorAll('.paints circle').forEach((c) => {
    const a = Number(c.dataset.a);
    c.setAttribute('cx', C + flip * Math.cos(a) * 92);
    c.setAttribute('cy', C + Math.sin(a) * 92);
  });
  [...chips.children].forEach((g, pos) => {
    const colour = pic.order[pos];
    const a = -Math.PI / 2 + ((pos - selPos) * 2 * Math.PI) / k;
    g.dataset.colour = colour;
    g.style.transform = `translate(${C + Math.cos(a) * R}px, ${C + Math.sin(a) * R}px)`;
    const rgb = r.palette[colour];
    const circ = g.querySelector('circle');
    circ.setAttribute('fill', hex(rgb));
    circ.setAttribute('stroke-width', colour === pic.selected ? 4 : 1);
    circ.setAttribute('stroke', colour === pic.selected ? '#1f1d1a' : 'rgba(0,0,0,.3)');
    const t = g.querySelector('text');
    t.textContent = pos + 1;
    t.setAttribute('fill', textColour(rgb));
    g.setAttribute('aria-label', `Colour ${pos + 1}`);
  });
  const target = svg.querySelector('.target'), num = svg.querySelector('.target-num');
  if (pic.selected == null) {
    target.setAttribute('fill', '#fff'); num.textContent = '';
  } else {
    const rgb = r.palette[pic.selected];
    target.setAttribute('fill', hex(rgb));
    num.textContent = pic.order.indexOf(pic.selected) + 1;
    num.setAttribute('fill', textColour(rgb));
  }
}

function renderRecipe() {
  const pic = current, r = pic.result, box = $('#recipe');
  if (pic.selected == null) {
    $('#working').textContent = 'Tap a number';
    box.textContent = 'Each colour shows its mixing recipe here.';
    return;
  }
  const n = pic.order.indexOf(pic.selected) + 1;
  $('#working').textContent = `Working on ${n}`;
  const rec = r.recipes?.[pic.selected];
  if (!rec) { box.textContent = 'Working out the recipe…'; return; }
  box.replaceChildren();
  const p = document.createElement('div');
  p.textContent = describeRecipe(rec.percents);
  const mix = document.createElement('div');
  mix.className = 'mix';
  mix.innerHTML = `<span class="dot" style="background:${hex(r.palette[pic.selected])}"></span> target
    <span class="dot" style="background:${hex(rec.mixed)}"></span> this mix should look like`;
  box.append(p, mix);
  if (rec.deltaE > 10) {
    const w = document.createElement('div');
    w.className = 'warn';
    w.textContent = 'This is the closest these five paints get. A brighter colour needs another paint, such as magenta for purples.';
    box.append(w);
  }
}

function renderKey() {
  const pic = current, r = pic.result;
  const ol = $('#key');
  ol.replaceChildren(...pic.order.map((colour, pos) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.setAttribute('aria-pressed', String(colour === pic.selected));
    const sw = document.createElement('span');
    sw.className = 'sw';
    sw.style.background = hex(r.palette[colour]);
    sw.style.color = textColour(r.palette[colour]);
    sw.textContent = pos + 1;
    const txt = document.createElement('span');
    const rec = r.recipes?.[colour];
    txt.textContent = rec ? describeRecipe(rec.percents) : '…';
    const small = document.createElement('small');
    small.textContent = `${Math.max(1, Math.round(r.area[colour] * 100))}% of the picture`;
    txt.append(small);
    b.append(sw, txt);
    b.onclick = () => choose(colour);
    li.append(b);
    return li;
  }));
}

function renderAll() {
  renderCanvas();
  renderRing();
  renderRecipe();
  renderKey();
}

// ---------- choosing a number ----------
let audio;
function click() {
  try {
    audio = audio || new AudioContext();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = 1800;
    g.gain.setValueAtTime(0.15, audio.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.05);
    o.connect(g).connect(audio.destination);
    o.start(); o.stop(audio.currentTime + 0.06);
  } catch { /* sound is optional */ }
}

function choose(colour) {
  const pic = current;
  pic.selected = pic.selected === colour ? null : colour;
  if (pic.selected != null) { pic.savedColour = pic.selected; save(pic, { lastColour: pic.selected }, 1200); }
  vr?.setSelected(pic.selected);
  click();
  const centre = $('#ring .centre');
  centre?.classList.remove('flash');
  void centre?.getBoundingClientRect();
  centre?.classList.add('flash');
  renderAll();
}

$('#canvas').addEventListener('click', (ev) => {
  const r = current?.result;
  if (!r || mode === 'original') return;
  const rect = ev.currentTarget.getBoundingClientRect();
  const x = Math.floor(((ev.clientX - rect.left) / rect.width) * r.w);
  const y = Math.floor(((ev.clientY - rect.top) / rect.height) * r.h);
  if (x < 0 || y < 0 || x >= r.w || y >= r.h) return;
  if (fixing && current.kit?.canvas) { fixArea(current, (x + 0.5) / r.w, (y + 0.5) / r.h); return; }
  choose(r.labels[y * r.w + x]);
});

// ---------- controls ----------
let previewTimer;
$('#count').addEventListener('input', (e) => {
  current.colours = Number(e.target.value);
  $('#count-out').textContent = current.colours;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => rebuild(false), 60);
});
$('#count').addEventListener('change', () => {
  clearTimeout(previewTimer);
  current.savedColour = null;
  save(current, { colours: current.colours, order: null, lastColour: null }, 0);
  rebuild(true);
});

document.querySelectorAll('[role="tab"]').forEach((b) => b.addEventListener('click', () => {
  mode = b.dataset.mode;
  document.querySelectorAll('[role="tab"]').forEach((t) => t.setAttribute('aria-selected', String(t === b)));
  renderCanvas();
}));

async function setHand(side) {
  settings.hand = side;
  localStorage.setItem('pbn-settings', JSON.stringify(settings));
  document.querySelectorAll('input[name="hand"]').forEach((i) => { i.checked = i.value === side; });
  if (current?.result) renderRing();
  if (profile?.access === 'email') {
    try { await api.updateMe({ hand: side }); } catch (e) { setStatus(e.message); }
  }
}
document.querySelectorAll('input[name="hand"]').forEach((i) => {
  i.checked = i.value === settings.hand;
  i.addEventListener('change', () => setHand(i.value));
});

$('#paint-dots').innerHTML = PAINTS.map((p) => `<span class="dot" title="${p.name}" style="background:${hex(PAINT_RGB[p.id])}"></span>`).join('');

$('#file').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
const drop = $('#drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); addFiles(e.dataTransfer.files); });

$('#sample').addEventListener('click', async () => {
  const c = new OffscreenCanvas(900, 600);
  const ctx = c.getContext('2d');
  const sky = ctx.createLinearGradient(0, 0, 0, 380);
  sky.addColorStop(0, '#2b4a8b'); sky.addColorStop(0.55, '#e98a5a'); sky.addColorStop(1, '#f6d27a');
  ctx.fillStyle = sky; ctx.fillRect(0, 0, 900, 600);
  ctx.fillStyle = '#fff1b8'; ctx.beginPath(); ctx.arc(620, 330, 70, 0, Math.PI * 2); ctx.fill();
  const hill = (y, col, amp, ph) => {
    ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(0, 600);
    for (let x = 0; x <= 900; x += 10) ctx.lineTo(x, y + Math.sin(x / 140 + ph) * amp + Math.sin(x / 47) * amp * 0.2);
    ctx.lineTo(900, 600); ctx.fill();
  };
  hill(380, '#6b5b8c', 40, 1); hill(430, '#3f6b4a', 30, 3); hill(500, '#28462f', 25, 5);
  ctx.fillStyle = '#3a2a1e'; ctx.fillRect(170, 380, 18, 140);
  ctx.fillStyle = '#2f5a2c'; ctx.beginPath(); ctx.arc(179, 360, 70, 0, Math.PI * 2); ctx.fill();
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  try { await addPicture('Sunset sample', await createImageBitmap(blob), blob); } catch (e) { setStatus(e.message); }
});

// ---------- colour order ----------
const dialog = $('#order-dialog');
function renderStrip() {
  const r = current.result;
  $('#strip').replaceChildren(...current.order.map((colour, pos) => {
    const d = document.createElement('div');
    d.className = 'swatch';
    d.style.background = hex(r.palette[colour]);
    d.style.color = textColour(r.palette[colour]);
    d.textContent = pos + 1;
    d.dataset.pos = pos;
    d.addEventListener('pointerdown', startDrag);
    return d;
  }));
}
function startDrag(ev) {
  const sw = ev.currentTarget;
  sw.setPointerCapture(ev.pointerId);
  sw.classList.add('dragging');
  let from = Number(sw.dataset.pos);
  const onMove = (e) => {
    const items = [...$('#strip').children];
    const to = items.findIndex((it) => { const b = it.getBoundingClientRect(); return e.clientX < b.left + b.width / 2; });
    const target = to === -1 ? items.length - 1 : (to > from ? to - 1 : to);
    if (target !== from && target >= 0) {
      current.order = move(current.order, from, target);
      current.orderEdited = true;
      from = target;
      renderStrip();
      const moved = $('#strip').children[from];
      moved.classList.add('dragging');
      moved.setPointerCapture(e.pointerId);
      moved.addEventListener('pointermove', onMove);
      moved.addEventListener('pointerup', onUp, { once: true });
      moved.addEventListener('pointercancel', onUp, { once: true });
    }
  };
  const onUp = () => {
    $('#strip').querySelectorAll('.dragging').forEach((n) => n.classList.remove('dragging'));
    renderAll();
  };
  sw.addEventListener('pointermove', onMove);
  sw.addEventListener('pointerup', onUp, { once: true });
  sw.addEventListener('pointercancel', onUp, { once: true });
}
$('#edit-order').addEventListener('click', () => { if (!current?.result) return; renderStrip(); dialog.showModal(); });
$('#sort-light').addEventListener('click', () => { current.order = lightToDark(current.result.palette); current.orderEdited = true; renderStrip(); renderAll(); });
$('#sort-area').addEventListener('click', () => {
  const a = current.result.area;
  current.order = a.map((_, i) => i).sort((p, q) => a[q] - a[p]);
  current.orderEdited = true;
  renderStrip(); renderAll();
});
$('#order-done').addEventListener('click', () => { dialog.close(); renderAll(); });
dialog.addEventListener('close', () => { if (current?.orderEdited) save(current, { order: current.order }, 0); });

// ---------- download ----------
$('#download').addEventListener('click', async () => {
  const pic = current, r = pic?.result;
  if (!r) return;
  const scale = 3200 / Math.max(r.w, r.h);
  const W = Math.round(r.w * scale), H = Math.round(r.h * scale);
  const cols = 3, rowH = 70, keyH = Math.ceil(pic.order.length / cols) * rowH + 40;
  const c = new OffscreenCanvas(W, H + keyH);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H + keyH);
  draw(ctx, pic, scale, 'numbers', null);
  ctx.font = '600 28px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  const colW = W / cols;
  pic.order.forEach((colour, pos) => {
    const x = (pos % cols) * colW + 20, y = H + 30 + Math.floor(pos / cols) * rowH;
    ctx.fillStyle = hex(r.palette[colour]);
    ctx.fillRect(x, y, 50, 50);
    ctx.strokeStyle = '#999'; ctx.strokeRect(x, y, 50, 50);
    ctx.fillStyle = textColour(r.palette[colour]);
    ctx.textAlign = 'center'; ctx.fillText(pos + 1, x + 25, y + 26);
    ctx.fillStyle = '#222'; ctx.textAlign = 'left';
    ctx.font = '22px system-ui, sans-serif';
    const rec = r.recipes?.[colour];
    ctx.fillText(rec ? describeRecipe(rec.percents).split(' ≈ ')[0] : '', x + 64, y + 26, colW - 90);
    ctx.font = '600 28px system-ui, sans-serif';
  });
  const blob = await c.convertToBlob({ type: 'image/png' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${pic.name} - paint by numbers.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

function setStatus(t) { $('#status').textContent = t; }
let resizeTimer;
addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderCanvas, 100); });

// ---------- status ----------
$('#picture-status').addEventListener('change', (e) => {
  current.status = e.target.value;
  save(current, { status: current.status }, 0);
  renderList();
});

// ---------- account ----------
function accountMsg(text, error = false) {
  const m = $('#account-msg');
  m.textContent = text;
  m.classList.toggle('error', error);
}

function renderAccount() {
  $('#account').hidden = profile === undefined;
  $('#signed-out').hidden = !!profile;
  $('#signed-in').hidden = !profile;
  $('#local-note').hidden = !!profile || profile === undefined;
  $('#remember-label').textContent = IS_QUEST ? 'Remember me on this headset' : 'Remember me on this device';
  $('#remember').checked = IS_QUEST;
  if (profile) {
    $('#who-name').textContent = profile.displayName;
    $('#who-number').textContent = `No. ${profile.number}`;
    $('#who-access').textContent = profile.access === 'email'
      ? 'Logged in by email: you can change settings and delete pictures.'
      : 'Logged in with your number: view, paint and take photos. To change settings or delete, get an email login link below.';
    $('#upgrade-form').hidden = profile.access === 'email';
    if (profile.hand && profile.hand !== settings.hand) {
      settings.hand = profile.hand;
      document.querySelectorAll('input[name="hand"]').forEach((i) => { i.checked = i.value === settings.hand; });
    }
  }
}

async function refreshProfile() {
  profile = await api.me();
  renderAccount();
  if (profile) {
    try { await loadProfilePictures(); } catch (e) { accountMsg(e.message, true); }
  }
}

function form(id, handler) {
  $(id).addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    accountMsg('');
    try { await handler(); } catch (err) { accountMsg(err.message, true); } finally { btn.disabled = false; }
  });
}
form('#number-form', async () => {
  await api.loginNumber($('#number-input').value, $('#remember').checked);
  $('#number-input').value = '';
  await refreshProfile();
  location.hash = '#/make';
});
form('#create-form', async () => {
  await api.createProfile($('#create-email').value, $('#create-name').value);
  accountMsg('Check your email for your 6-digit number, then enter it above.');
  $('#create-form').reset();
});
form('#link-form', async () => {
  await api.emailLink($('#link-email').value);
  accountMsg('If that email has a profile, a login link is on its way. Open it on this device.');
});
form('#upgrade-form', async () => {
  await api.emailLinkToMe();
  accountMsg('A login link is on its way to the email on your profile. Open it on this device.');
});
form('#forgot-form', async () => {
  await api.forgotNumber($('#forgot-email').value);
  accountMsg('If that email has a profile, its number is on its way.');
});
$('#logout').addEventListener('click', async () => {
  try { await api.logout(); } catch { /* logged out anyway */ }
  profile = null;
  pictures.length = 0;
  current = null;
  $('#work').hidden = true;
  renderAccount();
  renderList();
});

async function finishEmailLogin(token) {
  history.replaceState(null, '', '#/make');
  route();
  try {
    await api.verifyLink(token);
    await refreshProfile();
    accountMsg('Logged in.');
  } catch (e) {
    accountMsg(e.message, true);
  }
}

// ---------- progress photos ----------
async function renderPhotos() {
  const pic = current;
  const can = !!pic?.serverId;
  $('#photos-area').hidden = !can;
  $('#photos-locked').hidden = can || profile === undefined;
  $('#take-photo').hidden = !hasCamera();
  if (!can) return;
  const ul = $('#photos');
  let list;
  try { list = await api.photos(pic.serverId); } catch (e) { $('#photo-msg').textContent = e.message; return; }
  if (current !== pic) return;
  ul.replaceChildren(...list.slice().reverse().map((ph) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    const img = new Image(); img.src = ph.imageUrl; img.alt = 'Progress photo'; img.loading = 'lazy';
    const when = document.createElement('span');
    when.textContent = new Date(ph.createdAt * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    b.append(img, when);
    b.onclick = () => viewPhoto(ph, when.textContent);
    li.append(b);
    return li;
  }));
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'note';
    li.textContent = 'No photos yet. Take one as you go to see your painting come together.';
    ul.replaceChildren(li);
  }
}

function viewPhoto(ph, when) {
  const d = $('#photo-view');
  d.querySelector('img').src = ph.imageUrl;
  d.querySelector('.when').textContent = when;
  const del = d.querySelector('.delete');
  del.hidden = profile?.access !== 'email';
  del.onclick = async () => {
    try { await api.deletePhoto(ph.id); d.close(); renderPhotos(); } catch (e) { $('#photo-msg').textContent = e.message; }
  };
  d.querySelector('.close').onclick = () => d.close();
  d.showModal();
}

async function savePhoto(blob, source) {
  const pic = current;
  $('#photo-msg').textContent = 'Saving photo…';
  try {
    const { blob: jpeg } = await prepareUpload(blob);
    const f = new FormData();
    f.set('image', jpeg, 'photo.jpg');
    f.set('source', source);
    await api.addPhoto(pic.serverId, f);
    if (pic.status === 'ready') { pic.status = 'in_progress'; $('#picture-status').value = 'in_progress'; renderList(); }
    $('#photo-msg').textContent = 'Photo saved.';
    renderPhotos();
  } catch (e) {
    $('#photo-msg').textContent = e.message;
  }
}

$('#take-photo').addEventListener('click', async () => {
  const blob = await takePhoto();
  if (blob) savePhoto(blob, 'camera');
});
$('#photo-file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) savePhoto(file, 'upload');
});

// ---------- start ----------
route();
refreshProfile();

// ---------- kit colour key ----------
// For a store-bought kit: crop its reference picture to the painted area and tap the
// key's colours in number order. The picture is then split into exactly those colours,
// numbered like the kit, so the highlighted areas match the lines printed on the canvas.
function renderKitControls() {
  const pic = current;
  const kit = !!pic?.kit;
  $('#count').disabled = kit;
  $('#count').value = pic?.colours ?? 12;
  $('#count-out').textContent = kit ? `${pic.kit.palette.length} (kit)` : pic?.colours ?? 12;
  $('#edit-order').disabled = kit;
  $('#edit-order').title = kit ? "A kit's numbers are fixed" : '';
  $('#kit-button').textContent = kit ? 'Change kit colours' : "Use a kit's colour key";
  $('#kit-off').hidden = !kit;
  $('#canvas-button').hidden = !kit;
  $('#canvas-button').textContent = pic?.kit?.canvas ? 'Change canvas photo' : 'Add the printed canvas';
  const traced = !!(pic?.kit?.canvas && pic.canvasBitmap);
  if (!traced) fixing = false;
  $('#fix-button').hidden = !traced;
  $('#fix-button').setAttribute('aria-pressed', String(fixing));
  $('#fix-button').textContent = fixing ? 'Done fixing' : 'Fix numbers';
}

const kitDialog = $('#kit-dialog');
const kitCanvas = $('#kit-canvas');
let kitDraft = null;

function kitScale() {
  const b = current.bitmap;
  const maxW = Math.min(kitDialog.clientWidth - 48 || 800, 900), maxH = innerHeight * 0.62;
  return Math.min(maxW / b.width, maxH / b.height);
}

function drawKit() {
  const b = current.bitmap, s = kitScale();
  kitCanvas.width = Math.round(b.width * s);
  kitCanvas.height = Math.round(b.height * s);
  const c = kitCanvas.getContext('2d');
  c.drawImage(b, 0, 0, kitCanvas.width, kitCanvas.height);
  const cr = kitDraft.crop || kitDraft.dragging;
  if (cr) {
    const x = cr.x * kitCanvas.width, y = cr.y * kitCanvas.height, w = cr.w * kitCanvas.width, h = cr.h * kitCanvas.height;
    c.fillStyle = 'rgba(0,0,0,0.45)';
    c.fillRect(0, 0, kitCanvas.width, y);
    c.fillRect(0, y + h, kitCanvas.width, kitCanvas.height - y - h);
    c.fillRect(0, y, x, h);
    c.fillRect(x + w, y, kitCanvas.width - x - w, h);
    c.setLineDash([8, 6]); c.strokeStyle = '#fff'; c.lineWidth = 2; c.strokeRect(x, y, w, h); c.setLineDash([]);
  }
  kitDraft.points.forEach((p, i) => {
    const x = p.x * kitCanvas.width, y = p.y * kitCanvas.height;
    c.fillStyle = '#fff'; c.beginPath(); c.arc(x, y, 11, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#1f1d1a'; c.font = '600 12px system-ui'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(String(i + 1), x, y + 1);
  });
  $('#kit-step').textContent = !kitDraft.crop
    ? 'Step 1: drag a box around the painted picture only (not the border or the colour key).'
    : `Step 2: tap the colour key's swatches in number order. Next: colour ${kitDraft.points.length + 1}.`;
  $('#kit-chips').innerHTML = kitDraft.points.map((p, i) => `<span class="kit-chip"><span class="dot" style="background:${hex(p.rgb)}"></span>${i + 1}</span>`).join('');
  $('#kit-undo').disabled = !kitDraft.crop;
  $('#kit-done').disabled = !kitDraft.crop || kitDraft.points.length < 2;
}

function sampleColour(u, v) {
  const b = current.bitmap, R = 4;
  const x = Math.round(u * b.width), y = Math.round(v * b.height);
  const c = new OffscreenCanvas(R * 2 + 1, R * 2 + 1);
  const ctx = c.getContext('2d');
  ctx.drawImage(b, x - R, y - R, R * 2 + 1, R * 2 + 1, 0, 0, R * 2 + 1, R * 2 + 1);
  const d = ctx.getImageData(0, 0, R * 2 + 1, R * 2 + 1).data;
  const sum = [0, 0, 0];
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3]) { sum[0] += d[i]; sum[1] += d[i + 1]; sum[2] += d[i + 2]; n++; }
  return sum.map((v2) => Math.round(v2 / Math.max(1, n)));
}

function kitPoint(ev) {
  const rect = kitCanvas.getBoundingClientRect();
  return { u: Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width)), v: Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height)) };
}

kitCanvas.addEventListener('pointerdown', (ev) => {
  const p = kitPoint(ev);
  if (kitDraft.crop) {
    kitDraft.points.push({ x: p.u, y: p.v, rgb: sampleColour(p.u, p.v) });
    drawKit();
    return;
  }
  kitCanvas.setPointerCapture(ev.pointerId);
  kitDraft.start = p;
});
kitCanvas.addEventListener('pointermove', (ev) => {
  if (!kitDraft?.start) return;
  const p = kitPoint(ev), s = kitDraft.start;
  kitDraft.dragging = { x: Math.min(s.u, p.u), y: Math.min(s.v, p.v), w: Math.abs(p.u - s.u), h: Math.abs(p.v - s.v) };
  drawKit();
});
kitCanvas.addEventListener('pointerup', () => {
  if (!kitDraft?.start) return;
  const d = kitDraft.dragging;
  kitDraft.start = null;
  kitDraft.dragging = null;
  if (d && d.w > 0.05 && d.h > 0.05) kitDraft.crop = d;
  drawKit();
});

function openKitDialog(importing = false) {
  if (!current?.bitmap) return;
  kitDraft = { crop: null, points: [], importing };
  kitDialog.querySelector('h2').textContent = importing ? 'Import a kit: its colour key' : "Use a kit's colour key";
  kitDialog.showModal();
  drawKit();
}
$('#kit-button').addEventListener('click', () => openKitDialog(false));
$('#kit-undo').addEventListener('click', () => {
  if (kitDraft.points.length) kitDraft.points.pop(); else kitDraft.crop = null;
  drawKit();
});
$('#kit-cancel').addEventListener('click', () => kitDialog.close());
$('#kit-done').addEventListener('click', () => {
  const pic = current;
  const canvas = pic.kit?.canvas;
  pic.kit = { palette: kitDraft.points.map((p) => p.rgb), crop: kitDraft.crop };
  // Keep the canvas photo; its fixes only make sense with the same numbers.
  if (canvas) pic.kit.canvas = { corners: canvas.corners, fixes: canvas.fixes.filter((f) => f[2] < pic.kit.palette.length) };
  pic.colours = pic.kit.palette.length;
  pic.selected = null;
  pic.savedColour = null;
  kitDialog.close();
  save(pic, { kit: pic.kit, colours: pic.colours, order: null, lastColour: null }, 0);
  renderKitControls();
  rebuild(true);
  if (kitDraft.importing && !canvas) openCanvasDialog(true);
});
$('#kit-off').addEventListener('click', () => {
  const pic = current;
  pic.kit = null;
  pic.colours = Math.min(30, Math.max(2, pic.colours));
  pic.selected = null;
  save(pic, { kit: null, order: null, lastColour: null }, 0);
  renderKitControls();
  rebuild(true);
});


// ---------- import a kit: colour key + printed canvas ----------
$('#import-kit').addEventListener('click', () => $('#kit-file').click());
$('#kit-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const { blob, bitmap } = await prepareUpload(file);
    const pic = await addPicture(file.name.replace(/\.[^.]+$/, '') || 'My kit', bitmap, blob, false);
    await select(pic);
    openKitDialog(true);
  } catch (err) {
    setStatus(err.message || `Could not open ${file.name}`);
  }
});

const canvasDialog = $('#canvas-dialog');
const cornerCanvas = $('#corner-canvas');
let canvasDraft = null; // { bitmap, blob, corners: [[u, v] x4], drag }

function openCanvasDialog(importing = false) {
  const pic = current;
  if (!pic?.kit) return;
  canvasDraft = { bitmap: null, blob: null, corners: null, drag: -1 };
  canvasDialog.querySelector('h2').textContent = importing ? 'Import a kit: the printed canvas' : 'Add the printed canvas';
  if (pic.canvasBitmap && pic.kit.canvas) {
    canvasDraft.bitmap = pic.canvasBitmap;
    canvasDraft.corners = pic.kit.canvas.corners.map((c) => c.slice());
  }
  showCornerStep();
  canvasDialog.showModal();
}

function showCornerStep() {
  const has = !!canvasDraft.bitmap;
  $('#canvas-pick').hidden = has;
  cornerCanvas.hidden = !has;
  $('#canvas-other').hidden = !has;
  $('#canvas-done').disabled = !has;
  $('#canvas-step').textContent = has
    ? 'Drag the four white circles onto the corners of the printed picture (the edge of the canvas front). Zoomed views help you place them exactly.'
    : 'Take or choose a photo of the blank printed canvas: straight on, in even light, with all four corners in view. Its lines become the areas, so they match your canvas exactly.';
  if (has) drawCorners();
}

function cornerScale() {
  const b = canvasDraft.bitmap;
  const maxW = Math.min(canvasDialog.clientWidth - 48 || 800, 900), maxH = innerHeight * 0.6;
  return Math.min(maxW / b.width, maxH / b.height);
}

function drawCorners() {
  const b = canvasDraft.bitmap, s = cornerScale();
  cornerCanvas.width = Math.round(b.width * s);
  cornerCanvas.height = Math.round(b.height * s);
  const W = cornerCanvas.width, H = cornerCanvas.height;
  const c = cornerCanvas.getContext('2d');
  c.drawImage(b, 0, 0, W, H);
  const pts = canvasDraft.corners.map(([u, v]) => [u * W, v * H]);
  c.fillStyle = 'rgba(0,0,0,0.4)';
  c.beginPath(); c.rect(0, 0, W, H);
  c.moveTo(...pts[0]); for (const q of [pts[3], pts[2], pts[1]]) c.lineTo(...q); c.closePath();
  c.fill();
  c.strokeStyle = '#fff'; c.lineWidth = 2; c.setLineDash([8, 6]);
  c.beginPath(); c.moveTo(...pts[0]); for (const q of pts.slice(1)) c.lineTo(...q); c.closePath(); c.stroke();
  c.setLineDash([]);
  // A zoomed view at each corner, drawn inwards so it never covers the corner itself.
  const Z = Math.round(Math.min(W, H) * 0.2), zoom = 4;
  pts.forEach(([x, y], i) => {
    const [u, v] = canvasDraft.corners[i];
    const bx = u * b.width, by = v * b.height, src = Z / zoom / s;
    const zx = i === 0 || i === 3 ? Math.min(W - Z, x + 24) : Math.max(0, x - 24 - Z);
    const zy = i < 2 ? Math.min(H - Z, y + 24) : Math.max(0, y - 24 - Z);
    c.save();
    c.beginPath(); c.rect(zx, zy, Z, Z); c.clip();
    c.drawImage(b, bx - src / 2, by - src / 2, src, src, zx, zy, Z, Z);
    c.strokeStyle = '#e0453a'; c.lineWidth = 1;
    c.beginPath(); c.moveTo(zx + Z / 2, zy); c.lineTo(zx + Z / 2, zy + Z); c.moveTo(zx, zy + Z / 2); c.lineTo(zx + Z, zy + Z / 2); c.stroke();
    c.restore();
    c.strokeStyle = '#fff'; c.lineWidth = 2; c.strokeRect(zx, zy, Z, Z);
  });
  pts.forEach(([x, y]) => {
    c.strokeStyle = '#fff'; c.lineWidth = 3; c.beginPath(); c.arc(x, y, 12, 0, Math.PI * 2); c.stroke();
    c.strokeStyle = '#e0453a'; c.lineWidth = 1.5; c.beginPath(); c.arc(x, y, 12, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.moveTo(x - 4, y); c.lineTo(x + 4, y); c.moveTo(x, y - 4); c.lineTo(x, y + 4); c.stroke();
  });
}

function cornerPoint(ev) {
  const r = cornerCanvas.getBoundingClientRect();
  return [Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height))];
}
cornerCanvas.addEventListener('pointerdown', (ev) => {
  const [u, v] = cornerPoint(ev);
  const W = cornerCanvas.clientWidth, H = cornerCanvas.clientHeight;
  let best = -1, bd = Infinity;
  canvasDraft.corners.forEach(([cu, cv], i) => { const d = Math.hypot((cu - u) * W, (cv - v) * H); if (d < bd) { bd = d; best = i; } });
  if (bd > 60) return;
  canvasDraft.drag = best;
  canvasDraft.grab = [canvasDraft.corners[best][0] - u, canvasDraft.corners[best][1] - v];
  cornerCanvas.setPointerCapture(ev.pointerId);
});
cornerCanvas.addEventListener('pointermove', (ev) => {
  if (canvasDraft?.drag == null || canvasDraft.drag < 0) return;
  const [u, v] = cornerPoint(ev);
  canvasDraft.corners[canvasDraft.drag] = [Math.min(1, Math.max(0, u + canvasDraft.grab[0])), Math.min(1, Math.max(0, v + canvasDraft.grab[1]))];
  drawCorners();
});
cornerCanvas.addEventListener('pointerup', () => { if (canvasDraft) canvasDraft.drag = -1; });

$('#canvas-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const { blob, bitmap } = await prepareUpload(file);
    canvasDraft.bitmap = bitmap;
    canvasDraft.blob = blob;
    canvasDraft.corners = [[0.05, 0.05], [0.95, 0.05], [0.95, 0.95], [0.05, 0.95]];
    showCornerStep();
  } catch {
    $('#canvas-step').textContent = `Could not open ${file.name}. Try a JPEG or PNG photo.`;
  }
});
$('#canvas-other').addEventListener('click', () => $('#canvas-file').click());
$('#canvas-cancel').addEventListener('click', () => canvasDialog.close());
$('#canvas-done').addEventListener('click', async () => {
  const pic = current;
  const d = canvasDraft;
  canvasDialog.close();
  const sameCorners = pic.kit.canvas && JSON.stringify(pic.kit.canvas.corners) === JSON.stringify(d.corners);
  if (!d.blob && sameCorners) return;
  pic.kit = { ...pic.kit, canvas: { corners: d.corners, fixes: d.blob ? [] : pic.kit.canvas?.fixes || [] } };
  if (d.blob) {
    pic.canvasBitmap = d.bitmap;
    pic.canvasVersion = `local-${Date.now()}`;
    if (pic.serverId) {
      setStatus('Saving the canvas photo…');
      try {
        const f = new FormData();
        f.set('image', d.blob, 'canvas.jpg');
        const saved = await api.putCanvas(pic.serverId, f);
        pic.canvasUrl = saved.canvasUrl;
      } catch (err) { setStatus(`Canvas photo not saved: ${err.message}`); }
    }
  }
  save(pic, { kit: pic.kit }, 0);
  pic.selected = null;
  renderKitControls();
  setStatus('Tracing the canvas lines…');
  rebuild(true);
});
$('#canvas-button').addEventListener('click', () => openCanvasDialog(false));

// Fix numbers: pick the right number, then tap the areas that should have it.
$('#fix-button').addEventListener('click', () => {
  fixing = !fixing;
  renderKitControls();
  setStatus(fixing ? 'Pick the right number on the palette or key, then tap each area that should have it.' : `${current.result.palette.length} colours · ${current.result.regions.length} areas`);
});

function fixArea(pic, u, v) {
  if (pic.selected == null) { setStatus('First pick the right number on the palette or key, then tap the area.'); return; }
  const fixes = pic.kit.canvas.fixes;
  fixes.push([Math.round(u * 1e5) / 1e5, Math.round(v * 1e5) / 1e5, pic.selected]);
  if (fixes.length > 2000) fixes.splice(0, fixes.length - 2000);
  save(pic, { kit: pic.kit }, 300);
  const keep = pic.selected;
  rebuild(true).then(() => {
    if (current !== pic) return;
    pic.selected = keep;
    renderAll();
    setStatus(`Area set to ${keep + 1}. Tap more areas, or press Done fixing.`);
  });
}

// ---------- paint in VR ----------
let vr = null;
isARSupported().then((ok) => {
  if (!ok) return;
  $('#enter-vr').hidden = false;
  preloadVR();
});

$('#enter-vr').addEventListener('click', async () => {
  const pic = current;
  if (!pic?.result?.recipes) { setStatus('Wait for the picture to finish, then try again.'); return; }
  try {
    vr = await startVR({
      result: pic.result,
      order: pic.order,
      selected: pic.selected,
      isKit: !!pic.kit,
      hand: settings.hand,
      recipes: pic.result.recipes,
      alignment: pic.alignment?.v === 2 ? pic.alignment : null,
      click,
      describe: (colour) => {
        const rec = pic.result.recipes?.[colour];
        return rec ? describeRecipe(rec.percents) : '';
      },
      onSelect: (colour) => {
        pic.selected = colour;
        if (colour != null) { pic.savedColour = colour; save(pic, { lastColour: colour }, 1200); }
        if (pic.status === 'ready' && pic.serverId) {
          pic.status = 'in_progress';
          $('#picture-status').value = 'in_progress';
          save(pic, { status: 'in_progress' }, 0);
          renderList();
        }
        if (current === pic) renderAll();
      },
      onAligned: (alignment) => {
        pic.alignment = alignment;
        save(pic, { alignment }, 0);
      },
      onOrder: (order) => {
        pic.order = order;
        save(pic, { order }, 0);
        if (current === pic) renderAll();
      },
      onHand: (side) => setHand(side),
      onExit: () => { vr = null; setStatus('Back from VR.'); },
    });
  } catch (e) {
    setStatus(`Could not start VR: ${e.message}`);
  }
});
