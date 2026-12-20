// Video editor UI. All box coordinates are stored in ORIGINAL video pixels,
// so they match the exported file even when the preview is smaller.

const $ = (id) => document.getElementById(id);

const COLORS = ['#4f8cff', '#ff7a59', '#3ecf8e', '#c77dff', '#ff5d8f', '#2ec4d6', '#f4a261'];
const CROP_COLOR = '#ffc94d';
const HANDLE_PX = 9;   // grab distance for corners and edges, in screen pixels
const MIN_SIZE = 8;    // smallest box, in video pixels
const TYPE_LABEL = { blur: 'Blur', pixelate: 'Pixelate', black: 'Black box' };
const MODE_HINT = {
  select: 'Click a box to select it. Drag to move, drag a corner or edge to resize.',
  region: 'Drag on the video to draw an area to hide.',
  crop: 'Drag on the video to draw the part you want to keep.',
};

// Same formulas as editor.py, so the preview matches the export.
const blurSigma = (strength) => Math.max(1, strength * 0.5);
const pixelBlock = (strength) => Math.max(2, Math.floor(strength * 0.6));

const state = {
  video: null,       // info about the open video (from the server)
  settings: null,    // everything the user changes; saved per video
  selected: null,    // region id, 'crop' or null
  mode: 'select',
  drag: null,
  dirty: true,
};

const video = $('video');
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const pixelCanvas = document.createElement('canvas');
const pixelCtx = pixelCanvas.getContext('2d');

// ---------- small helpers ----------

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round1 = (v) => Math.round(v * 10) / 10;

function fmtTime(sec) {
  if (!isFinite(sec)) sec = 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

function fmtDuration(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec - m * 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function uid() {
  return Math.random().toString(36).slice(2, 9);
}

async function api(path, options = {}) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function duration() {
  return state.video ? (video.duration || state.video.duration || 0) : 0;
}

function trimRange() {
  const t = state.settings.trim;
  const end = t.end == null ? duration() : Math.min(t.end, duration());
  return [Math.max(0, t.start || 0), end];
}

function isActive(region, t) {
  return t >= (region.start || 0) && (region.end == null || t <= region.end);
}

function markDirty() {
  state.dirty = true;
}

// ---------- settings ----------

function defaultSettings(meta) {
  return {
    regions: [],
    crop: { enabled: false, x: 0, y: 0, w: meta.width, h: meta.height },
    trim: { start: 0, end: null },
    audio: { mute: false },
    output: { fps: 30, quality: 'high' },
  };
}

// Fill in anything missing, so old or hand-written settings files still load.
function normalize(raw, meta) {
  const base = defaultSettings(meta);
  const s = raw && typeof raw === 'object' ? raw : {};
  const regions = Array.isArray(s.regions) ? s.regions : [];
  return {
    _rev: Number(s._rev) || 0,
    regions: regions.map((r, i) => ({
      id: r.id || uid(),
      name: r.name || `Area ${i + 1}`,
      color: r.color || COLORS[i % COLORS.length],
      type: ['blur', 'pixelate', 'black'].includes(r.type) ? r.type : 'blur',
      strength: clamp(Number(r.strength) || 50, 1, 100),
      x: Number(r.x) || 0,
      y: Number(r.y) || 0,
      w: Number(r.w) || 100,
      h: Number(r.h) || 100,
      start: Number(r.start) || 0,
      end: r.end == null || r.end === '' ? null : Number(r.end),
    })),
    crop: { ...base.crop, ...(s.crop || {}) },
    trim: { ...base.trim, ...(s.trim || {}) },
    audio: { ...base.audio, ...(s.audio || {}) },
    output: { ...base.output, ...(s.output || {}) },
  };
}

let saveTimer = null;
function saveSoon() {
  $('saveState').textContent = 'Saving...';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}

async function saveNow() {
  saveTimer = null;
  const id = state.video.id;
  try {
    const res = await fetch(`/api/videos/${id}/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.settings),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409) {
      // Another tab saved newer settings. Show those instead of overwriting them.
      loadSettings(data.settings);
      $('saveState').textContent = 'This video was changed in another tab. Loaded the latest settings, please redo your last change.';
      return;
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    if (state.video && state.video.id === id) state.settings._rev = data.rev;
    $('saveState').textContent = 'All changes saved';
  } catch (err) {
    $('saveState').textContent = `Could not save: ${err.message}`;
  }
}

function loadSettings(raw) {
  state.settings = normalize(raw || defaultSettings(state.video), state.video);
  if (state.selected && state.selected !== 'crop' && !boxOf(state.selected)) state.selected = null;
  renderPanel();
  markDirty();
}

// When you come back to this tab, pick up changes made in another tab.
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !state.video || saveTimer) return;
  const saved = await api(`/api/videos/${state.video.id}/settings`).catch(() => null);
  if (saved && (saved._rev || 0) !== state.settings._rev) {
    loadSettings(saved);
    $('saveState').textContent = 'Loaded the latest settings from another tab.';
  }
});

function changed() {
  markDirty();
  renderTimeline();
  saveSoon();
}

// ---------- library screen ----------

async function showLibrary() {
  video.pause();
  $('editorView').classList.add('hidden');
  $('libraryView').classList.remove('hidden');
  $('topbarVideo').textContent = '';
  history.replaceState(null, '', location.pathname);
  state.video = null;

  const list = $('videoList');
  list.innerHTML = '<div class="empty">Loading...</div>';
  try {
    const videos = await api('/api/videos');
    list.innerHTML = '';
    if (!videos.length) {
      list.innerHTML = '<div class="empty">No videos yet. Upload one above.</div>';
      return;
    }
    for (const v of videos) list.appendChild(videoCard(v));
  } catch (err) {
    list.innerHTML = `<div class="empty">Could not load videos: ${err.message}</div>`;
  }
}

function videoCard(v) {
  const el = document.createElement('div');
  el.className = 'video-item';
  el.innerHTML = `
    <div class="name"></div>
    <div class="meta">${v.width} x ${v.height} px &middot; ${fmtDuration(v.duration)}${v.ready ? '' : ' &middot; preparing...'}</div>
    <div class="actions">
      <button class="btn small primary">Open</button>
      <button class="icon-btn danger">Delete</button>
    </div>`;
  el.querySelector('.name').textContent = v.name;
  el.querySelector('.name').title = v.name;
  el.addEventListener('click', () => openVideo(v.id));
  el.querySelector('.danger').addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm(`Delete "${v.name}" and its settings? Exported videos are kept.`)) return;
    await api(`/api/videos/${v.id}`, { method: 'DELETE' });
    showLibrary();
  });
  return el;
}

function uploadFile(file) {
  if (!file) return;
  if (!file.type.startsWith('video/') && !/\.(mov|mp4|m4v|webm|mkv|avi)$/i.test(file.name)) {
    alert('Please choose a video file.');
    return;
  }
  showLibraryIfNeeded();
  const box = $('uploadProgress');
  box.classList.remove('hidden');
  $('uploadText').textContent = `Uploading ${file.name}...`;
  $('uploadBar').style.width = '0%';

  const xhr = new XMLHttpRequest();
  xhr.open('PUT', `/api/upload?name=${encodeURIComponent(file.name)}`);
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    const pct = Math.round((e.loaded / e.total) * 100);
    $('uploadBar').style.width = `${pct}%`;
    $('uploadText').textContent = `Uploading ${file.name}... ${pct}%`;
  };
  xhr.onload = async () => {
    let data = {};
    try { data = JSON.parse(xhr.responseText); } catch { /* handled below */ }
    if (xhr.status !== 200) {
      $('uploadText').textContent = `Upload failed: ${data.error || xhr.status}`;
      return;
    }
    $('uploadText').textContent = data.ready ? 'Done' : 'Preparing a browser preview...';
    await waitUntilReady(data.id);
    box.classList.add('hidden');
    openVideo(data.id);
  };
  xhr.onerror = () => { $('uploadText').textContent = 'Upload failed. Is the server running?'; };
  xhr.send(file);
}

function showLibraryIfNeeded() {
  if ($('libraryView').classList.contains('hidden')) showLibrary();
}

async function waitUntilReady(id) {
  for (;;) {
    const meta = await api(`/api/videos/${id}`);
    if (meta.ready) return meta;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

// ---------- editor screen ----------

async function openVideo(id) {
  let meta;
  try {
    meta = await waitUntilReady(id);
  } catch (err) {
    alert(`Could not open video: ${err.message}`);
    return showLibrary();
  }
  const saved = await api(`/api/videos/${id}/settings`).catch(() => null);

  state.video = meta;
  state.settings = normalize(saved || defaultSettings(meta), meta);
  state.selected = null;
  setMode('select');

  $('libraryView').classList.add('hidden');
  $('editorView').classList.remove('hidden');
  $('topbarVideo').textContent = `${meta.name}  ·  ${meta.width} x ${meta.height} px  ·  ${fmtDuration(meta.duration)}`;
  history.replaceState(null, '', `#${id}`);
  $('exportResult').classList.add('hidden');
  $('exportProgress').classList.add('hidden');

  showStageMessage('Loading video...');
  video.src = meta.url;
  video.load();
  renderPanel();
}

function showStageMessage(text) {
  $('stageMessage').textContent = text;
  $('stageMessage').classList.toggle('hidden', !text);
}

video.addEventListener('loadedmetadata', () => {
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  fitCanvas();
  renderTimeline();
  showStageMessage('');
  markDirty();
});
video.addEventListener('loadeddata', markDirty);
video.addEventListener('seeked', markDirty);
video.addEventListener('error', () => {
  showStageMessage('This browser cannot play the video. Try Chrome, or re-upload it.');
});
video.addEventListener('play', () => { $('btnPlay').textContent = 'Pause'; });
video.addEventListener('pause', () => { $('btnPlay').textContent = 'Play'; markDirty(); });

// Make the canvas as big as possible inside the stage, keeping its shape.
function fitCanvas() {
  if (!canvas.width) return;
  const stage = $('stage');
  const scale = Math.min(stage.clientWidth / canvas.width, stage.clientHeight / canvas.height);
  canvas.style.width = `${Math.floor(canvas.width * scale)}px`;
  canvas.style.height = `${Math.floor(canvas.height * scale)}px`;
  markDirty();
}
new ResizeObserver(fitCanvas).observe($('stage'));

// ---------- drawing ----------

function videoScale() {
  return canvas.width / state.video.width; // canvas px per original px
}

function screenScale() {
  return canvas.getBoundingClientRect().width / canvas.width; // screen px per canvas px
}

function drawEffect(region, k) {
  let x = Math.max(0, region.x * k);
  let y = Math.max(0, region.y * k);
  const x2 = Math.min(canvas.width, (region.x + region.w) * k);
  const y2 = Math.min(canvas.height, (region.y + region.h) * k);
  const w = x2 - x;
  const h = y2 - y;
  if (w < 1 || h < 1) return;

  if (region.type === 'black') {
    ctx.fillStyle = '#000';
    ctx.fillRect(x, y, w, h);
  } else if (region.type === 'pixelate') {
    const block = pixelBlock(region.strength);
    const cw = Math.max(1, Math.floor(region.w / block));
    const ch = Math.max(1, Math.floor(region.h / block));
    pixelCanvas.width = cw;
    pixelCanvas.height = ch;
    pixelCtx.drawImage(video, x, y, w, h, 0, 0, cw, ch);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(pixelCanvas, 0, 0, cw, ch, x, y, w, h);
    ctx.imageSmoothingEnabled = true;
  } else {
    const sigma = blurSigma(region.strength) * k;
    const m = Math.ceil(sigma * 2);
    const sx = Math.max(0, x - m);
    const sy = Math.max(0, y - m);
    const sw = Math.min(canvas.width, x2 + m) - sx;
    const sh = Math.min(canvas.height, y2 + m) - sy;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.filter = `blur(${sigma}px)`;
    ctx.drawImage(video, sx, sy, sw, sh, sx, sy, sw, sh);
    ctx.restore();
  }
}

function drawHandles(x, y, w, h, color, px) {
  const s = 8 * px;
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5 * px;
  const points = [
    [x, y], [x + w / 2, y], [x + w, y],
    [x, y + h / 2], [x + w, y + h / 2],
    [x, y + h], [x + w / 2, y + h], [x + w, y + h],
  ];
  for (const [hx, hy] of points) {
    ctx.fillRect(hx - s / 2, hy - s / 2, s, s);
    ctx.strokeRect(hx - s / 2, hy - s / 2, s, s);
  }
}

function drawLabel(text, x, y, color, px) {
  ctx.font = `600 ${12 * px}px -apple-system, sans-serif`;
  const pad = 4 * px;
  const tw = ctx.measureText(text).width;
  const lh = 18 * px;
  const ly = y - lh < 0 ? y : y - lh;
  ctx.fillStyle = color;
  ctx.fillRect(x, ly, tw + pad * 2, lh);
  ctx.fillStyle = '#0b0c0f';
  ctx.fillText(text, x + pad, ly + lh - 5 * px);
}

function draw() {
  if (!state.video || !video.videoWidth) return;
  const W = canvas.width;
  const H = canvas.height;
  const k = videoScale();
  const px = 1 / screenScale(); // canvas px that look like 1 screen px
  const t = video.currentTime;
  const s = state.settings;

  ctx.drawImage(video, 0, 0, W, H);

  if ($('showEffects').checked) {
    for (const r of s.regions) if (isActive(r, t)) drawEffect(r, k);
  }

  // Crop: darken what will be cut away.
  const c = s.crop;
  if (c.enabled) {
    const cx = c.x * k, cy = c.y * k, cw = c.w * k, ch = c.h * k;
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.fillRect(0, 0, W, cy);
    ctx.fillRect(0, cy + ch, W, H - cy - ch);
    ctx.fillRect(0, cy, cx, ch);
    ctx.fillRect(cx + cw, cy, W - cx - cw, ch);
    ctx.setLineDash([8 * px, 6 * px]);
    ctx.strokeStyle = CROP_COLOR;
    ctx.lineWidth = 2 * px;
    ctx.strokeRect(cx, cy, cw, ch);
    ctx.setLineDash([]);
    drawLabel(`Crop ${Math.round(c.w)} x ${Math.round(c.h)}`, cx, cy, CROP_COLOR, px);
    if (state.selected === 'crop') drawHandles(cx, cy, cw, ch, CROP_COLOR, px);
  }

  // Region outlines. Dashed and faded when not active at this moment.
  // Off boxes first, so active and selected boxes are drawn on top.
  const rank = (r) => (state.selected === r.id ? 2 : isActive(r, t) ? 1 : 0);
  for (const r of [...s.regions].sort((a, b) => rank(a) - rank(b))) {
    const active = isActive(r, t);
    const selected = state.selected === r.id;
    const x = r.x * k, y = r.y * k, w = r.w * k, h = r.h * k;
    ctx.globalAlpha = active || selected ? 1 : 0.45;
    ctx.setLineDash(active ? [] : [6 * px, 5 * px]);
    ctx.strokeStyle = r.color;
    ctx.lineWidth = (selected ? 2.5 : 1.5) * px;
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    if (active || selected) drawLabel(`${r.name} · ${TYPE_LABEL[r.type]}${active ? '' : ' (off now)'}`, x, y, r.color, px);
    ctx.globalAlpha = 1;
    if (selected) drawHandles(x, y, w, h, r.color, px);
  }

  // Box being drawn right now.
  if (state.drag && state.drag.kind === 'draw') {
    const d = state.drag.rect;
    const color = state.drag.target === 'crop' ? CROP_COLOR : '#fff';
    ctx.setLineDash([6 * px, 4 * px]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2 * px;
    ctx.strokeRect(d.x * k, d.y * k, d.w * k, d.h * k);
    ctx.setLineDash([]);
    drawLabel(`${Math.round(d.w)} x ${Math.round(d.h)}`, d.x * k, d.y * k, color, px);
  }
}

function loop() {
  if (state.video) {
    const [, tEnd] = trimRange();
    if (!video.paused && video.currentTime >= tEnd - 0.02) {
      video.pause();
      video.currentTime = tEnd;
    }
    if (state.dirty || !video.paused) {
      draw();
      updateTimeUI();
      state.dirty = false;
    }
  }
  requestAnimationFrame(loop);
}

// ---------- mouse on the video ----------

function eventToVideo(e) {
  const rect = canvas.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / rect.width) * state.video.width;
  const y = ((e.clientY - rect.top) / rect.height) * state.video.height;
  return { x: clamp(x, 0, state.video.width), y: clamp(y, 0, state.video.height) };
}

function boxOf(id) {
  if (id === 'crop') return state.settings.crop;
  return state.settings.regions.find((r) => r.id === id) || null;
}

function handleAt(box, p, tol) {
  const nearL = Math.abs(p.x - box.x) <= tol;
  const nearR = Math.abs(p.x - (box.x + box.w)) <= tol;
  const nearT = Math.abs(p.y - box.y) <= tol;
  const nearB = Math.abs(p.y - (box.y + box.h)) <= tol;
  const inX = p.x >= box.x - tol && p.x <= box.x + box.w + tol;
  const inY = p.y >= box.y - tol && p.y <= box.y + box.h + tol;
  if (!inX || !inY) return null;
  const v = nearT ? 'n' : nearB ? 's' : '';
  const h = nearL ? 'w' : nearR ? 'e' : '';
  if (v || h) return v + h;
  return 'move';
}

function hitTest(p) {
  const tol = HANDLE_PX / (screenScale() * videoScale());
  const ids = [];
  if (state.selected) ids.push(state.selected);
  // Same order as drawn: boxes on top are picked first.
  const t = video.currentTime;
  const others = state.settings.regions.filter((r) => r.id !== state.selected);
  const onTop = [...others.filter((r) => isActive(r, t)).reverse(), ...others.filter((r) => !isActive(r, t)).reverse()];
  for (const r of onTop) ids.push(r.id);
  if (state.settings.crop.enabled && state.selected !== 'crop') ids.push('crop');

  for (const id of ids) {
    const box = boxOf(id);
    if (!box || (id === 'crop' && !state.settings.crop.enabled)) continue;
    let handle = handleAt(box, p, tol);
    if (!handle) continue;
    // Only the selected box can be resized; others are picked up and moved.
    if (handle !== 'move' && id !== state.selected) {
      const inside = p.x >= box.x && p.x <= box.x + box.w && p.y >= box.y && p.y <= box.y + box.h;
      if (!inside) continue;
      handle = 'move';
    }
    return { id, handle };
  }
  return null;
}

const CURSORS = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize', move: 'move' };

function cropRatio() {
  const v = $('cropRatio').value;
  if (!v) return null;
  const [a, b] = v.split(':').map(Number);
  return a / b;
}

canvas.addEventListener('pointerdown', (e) => {
  if (!state.video || e.button !== 0) return;
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  const p = eventToVideo(e);
  canvas.setPointerCapture(e.pointerId);

  if (state.mode === 'region' || state.mode === 'crop') {
    state.drag = { kind: 'draw', target: state.mode, x0: p.x, y0: p.y, rect: { x: p.x, y: p.y, w: 0, h: 0 } };
    return;
  }

  const hit = hitTest(p);
  select(hit ? hit.id : null);
  if (!hit) return;
  const box = boxOf(hit.id);
  state.drag = {
    kind: hit.handle === 'move' ? 'move' : 'resize',
    id: hit.id,
    handle: hit.handle,
    start: p,
    orig: { x: box.x, y: box.y, w: box.w, h: box.h },
  };
});

canvas.addEventListener('pointermove', (e) => {
  if (!state.video) return;
  const p = eventToVideo(e);
  const d = state.drag;
  let readout = `x: ${Math.round(p.x)}, y: ${Math.round(p.y)}`;

  if (!d) {
    if (state.mode !== 'select') {
      canvas.style.cursor = 'crosshair';
    } else {
      const hit = hitTest(p);
      canvas.style.cursor = hit ? CURSORS[hit.handle] : 'default';
    }
    $('coordReadout').textContent = readout;
    return;
  }

  const W = state.video.width;
  const H = state.video.height;

  if (d.kind === 'draw') {
    let w = p.x - d.x0;
    let h = p.y - d.y0;
    const ratio = d.target === 'crop' ? cropRatio() : null;
    if (ratio) h = Math.sign(h || 1) * Math.abs(w) / ratio;
    const x = clamp(Math.min(d.x0, d.x0 + w), 0, W);
    const y = clamp(Math.min(d.y0, d.y0 + h), 0, H);
    d.rect = { x, y, w: Math.min(Math.abs(w), W - x), h: Math.min(Math.abs(h), H - y) };
    readout += `  ·  box ${Math.round(d.rect.w)} x ${Math.round(d.rect.h)}`;
  } else {
    const box = boxOf(d.id);
    const dx = p.x - d.start.x;
    const dy = p.y - d.start.y;
    const o = d.orig;

    if (d.kind === 'move') {
      box.x = Math.round(clamp(o.x + dx, 0, W - o.w));
      box.y = Math.round(clamp(o.y + dy, 0, H - o.h));
    } else {
      let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
      if (d.handle.includes('w')) x1 = clamp(o.x + dx, 0, x2 - MIN_SIZE);
      if (d.handle.includes('e')) x2 = clamp(o.x + o.w + dx, x1 + MIN_SIZE, W);
      if (d.handle.includes('n')) y1 = clamp(o.y + dy, 0, y2 - MIN_SIZE);
      if (d.handle.includes('s')) y2 = clamp(o.y + o.h + dy, y1 + MIN_SIZE, H);
      const ratio = d.id === 'crop' ? cropRatio() : null;
      if (ratio) {
        const h = (x2 - x1) / ratio;
        if (d.handle.includes('n')) y1 = Math.max(0, y2 - h); else y2 = Math.min(H, y1 + h);
      }
      box.x = Math.round(x1);
      box.y = Math.round(y1);
      box.w = Math.round(x2 - x1);
      box.h = Math.round(y2 - y1);
    }
    readout += `  ·  box ${box.w} x ${box.h} at ${box.x}, ${box.y}`;
    syncBoxFields(d.id);
  }
  $('coordReadout').textContent = readout;
  markDirty();
});

canvas.addEventListener('pointerup', () => {
  const d = state.drag;
  state.drag = null;
  if (!d) return;

  if (d.kind === 'draw') {
    const r = d.rect;
    if (r.w >= MIN_SIZE && r.h >= MIN_SIZE) {
      const box = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
      if (d.target === 'crop') {
        Object.assign(state.settings.crop, box, { enabled: true });
        renderCrop();
        select('crop');
      } else {
        addRegion(box);
      }
      changed();
    }
    setMode('select');
  } else {
    changed();
  }
  markDirty();
});

canvas.addEventListener('pointerleave', () => {
  if (!state.drag) $('coordReadout').textContent = 'x: -, y: -';
});

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $('modeHint').textContent = MODE_HINT[mode];
  canvas.style.cursor = mode === 'select' ? 'default' : 'crosshair';
}

document.querySelectorAll('.tool').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

// ---------- side panel: regions ----------

function select(id) {
  state.selected = id;
  document.querySelectorAll('.region').forEach((el) => el.classList.toggle('selected', el.dataset.id === id));
  document.querySelectorAll('.timeline-row').forEach((el) => el.classList.toggle('selected', el.dataset.id === id));
  const card = document.querySelector(`.region[data-id="${id}"]`);
  if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  markDirty();
}

function addRegion(box) {
  const regions = state.settings.regions;
  const n = regions.length;
  const meta = state.video;
  const region = {
    id: uid(),
    name: `Area ${n + 1}`,
    color: COLORS[n % COLORS.length],
    type: 'blur',
    strength: 50,
    ...(box || {
      x: Math.round(meta.width * 0.375),
      y: Math.round(meta.height * 0.375),
      w: Math.round(meta.width * 0.25),
      h: Math.round(meta.height * 0.25),
    }),
    start: 0,
    end: null,
  };
  regions.push(region);
  renderRegions();
  select(region.id);
  changed();
}

function deleteRegion(id) {
  const s = state.settings;
  s.regions = s.regions.filter((r) => r.id !== id);
  if (state.selected === id) state.selected = null;
  renderRegions();
  changed();
}

function duplicateRegion(id) {
  const src = boxOf(id);
  const n = state.settings.regions.length;
  const copy = { ...src, id: uid(), name: `${src.name} copy`, color: COLORS[n % COLORS.length], x: src.x + 20, y: src.y + 20 };
  state.settings.regions.push(copy);
  renderRegions();
  select(copy.id);
  changed();
}

function renderRegions() {
  const list = $('regionList');
  list.innerHTML = '';
  if (!state.settings.regions.length) {
    list.innerHTML = '<div class="empty small-text">No areas yet. Click "+ Hide area" above the video, then drag a box.</div>';
  }
  for (const r of state.settings.regions) list.appendChild(regionCard(r));
  select(state.selected);
  renderTimeline();
}

function regionCard(r) {
  const el = $('regionTemplate').content.firstElementChild.cloneNode(true);
  el.dataset.id = r.id;
  el.querySelector('.swatch').style.background = r.color;
  const name = el.querySelector('.region-name');
  name.value = r.name;
  name.addEventListener('input', () => { r.name = name.value || 'Area'; changed(); });
  name.addEventListener('focus', () => { if (state.selected !== r.id) select(r.id); });

  el.querySelector('.region-head').addEventListener('click', (e) => {
    if (e.target.closest('button') || e.target === name) return;
    select(state.selected === r.id ? null : r.id);
  });

  el.querySelectorAll('.seg button').forEach((b) => {
    b.addEventListener('click', () => {
      r.type = b.dataset.value;
      syncBoxFields(r.id);
      changed();
    });
  });

  el.querySelectorAll('[data-field]').forEach((input) => {
    if (input.classList.contains('seg')) return;
    input.addEventListener('input', () => {
      const f = input.dataset.field;
      if (f === 'end' && input.value === '') r.end = null;
      else if (input.value !== '') r[f] = Number(input.value);
      if (f === 'strength') el.querySelector('.strength-val').textContent = r.strength;
      changed();
    });
  });

  el.querySelectorAll('[data-act]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      // Round outward, so the frame on screen is always inside the box's time range.
      const t = video.currentTime;
      switch (b.dataset.act) {
        case 'del': return deleteRegion(r.id);
        case 'dup': return duplicateRegion(r.id);
        case 'startNow': r.start = Math.floor(t * 10) / 10; break;
        case 'endNow': r.end = Math.ceil(t * 10) / 10; break;
        case 'endClear': r.end = null; break;
        case 'jump': video.currentTime = r.start || 0; break;
      }
      syncBoxFields(r.id);
      changed();
    });
  });

  fillRegionCard(el, r);
  return el;
}

function fillRegionCard(el, r) {
  el.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('active', b.dataset.value === r.type));
  el.querySelector('.strength').classList.toggle('hidden', r.type === 'black');
  el.querySelector('.strength-val').textContent = r.strength;
  el.querySelectorAll('[data-field]').forEach((input) => {
    const f = input.dataset.field;
    if (f === 'type' || document.activeElement === input) return;
    input.value = f === 'end' ? (r.end == null ? '' : r.end) : r[f];
  });
}

// Update the number fields while a box is dragged, without rebuilding the panel.
function syncBoxFields(id) {
  if (id === 'crop') return renderCrop();
  const el = document.querySelector(`.region[data-id="${id}"]`);
  const r = boxOf(id);
  if (el && r) fillRegionCard(el, r);
}

$('btnAddRegion').addEventListener('click', () => addRegion());

// ---------- side panel: crop, trim, output ----------

function renderCrop() {
  const c = state.settings.crop;
  $('cropEnabled').checked = !!c.enabled;
  $('cropFields').style.opacity = c.enabled ? 1 : 0.5;
  document.querySelectorAll('[data-crop]').forEach((input) => {
    if (document.activeElement !== input) input.value = Math.round(c[input.dataset.crop]);
  });
}

$('cropEnabled').addEventListener('change', () => {
  state.settings.crop.enabled = $('cropEnabled').checked;
  if (state.settings.crop.enabled) select('crop');
  renderCrop();
  changed();
});

document.querySelectorAll('[data-crop]').forEach((input) => {
  input.addEventListener('input', () => {
    if (input.value === '') return;
    state.settings.crop[input.dataset.crop] = Number(input.value);
    state.settings.crop.enabled = true;
    renderCrop();
    changed();
  });
});

$('cropRatio').addEventListener('change', () => {
  const ratio = cropRatio();
  if (!ratio) return;
  const meta = state.video;
  const c = state.settings.crop;
  const area = c.enabled ? c : { x: 0, y: 0, w: meta.width, h: meta.height };
  let w = area.w;
  let h = w / ratio;
  if (h > area.h) { h = area.h; w = h * ratio; }
  Object.assign(c, {
    enabled: true,
    x: Math.round(area.x + (area.w - w) / 2),
    y: Math.round(area.y + (area.h - h) / 2),
    w: Math.round(w),
    h: Math.round(h),
  });
  renderCrop();
  select('crop');
  changed();
});

$('btnCropReset').addEventListener('click', () => {
  Object.assign(state.settings.crop, { enabled: false, x: 0, y: 0, w: state.video.width, h: state.video.height });
  $('cropRatio').value = '';
  renderCrop();
  changed();
});

function renderTrim() {
  const t = state.settings.trim;
  if (document.activeElement !== $('trimStart')) $('trimStart').value = t.start || 0;
  if (document.activeElement !== $('trimEnd')) $('trimEnd').value = t.end == null ? round1(duration()) : t.end;
}

$('trimStart').addEventListener('input', () => {
  state.settings.trim.start = Math.max(0, Number($('trimStart').value) || 0);
  changed();
});
$('trimEnd').addEventListener('input', () => {
  const v = $('trimEnd').value;
  state.settings.trim.end = v === '' ? null : Number(v);
  changed();
});
$('btnTrimStartNow').addEventListener('click', () => {
  state.settings.trim.start = round1(video.currentTime);
  renderTrim();
  changed();
});
$('btnTrimEndNow').addEventListener('click', () => {
  state.settings.trim.end = round1(video.currentTime);
  renderTrim();
  changed();
});

function renderOutput() {
  const s = state.settings;
  $('outQuality').value = s.output.quality;
  $('outFps').value = String(s.output.fps);
  $('muteAudio').checked = !!s.audio.mute;
}

$('outQuality').addEventListener('change', () => { state.settings.output.quality = $('outQuality').value; changed(); });
$('outFps').addEventListener('change', () => { state.settings.output.fps = Number($('outFps').value); changed(); });
$('muteAudio').addEventListener('change', () => { state.settings.audio.mute = $('muteAudio').checked; changed(); });

function renderPanel() {
  renderRegions();
  renderCrop();
  renderTrim();
  renderOutput();
  $('saveState').textContent = 'All changes saved';
}

// ---------- transport and timeline ----------

function togglePlay() {
  if (!state.video) return;
  if (video.paused) {
    const [tStart, tEnd] = trimRange();
    if (video.currentTime < tStart || video.currentTime >= tEnd - 0.05) video.currentTime = tStart;
    video.play();
  } else {
    video.pause();
  }
}

function seekBy(sec) {
  video.currentTime = clamp(video.currentTime + sec, 0, duration());
}

$('btnPlay').addEventListener('click', togglePlay);
$('btnBack').addEventListener('click', () => seekBy(-1));
$('btnFwd').addEventListener('click', () => seekBy(1));
$('showEffects').addEventListener('change', markDirty);

function updateTimeUI() {
  const d = duration();
  $('timeText').textContent = `${fmtTime(video.currentTime)} / ${fmtTime(d)}`;
  $('playhead').style.left = d ? `${(video.currentTime / d) * 100}%` : '0';
}

function renderTimeline() {
  if (!state.video) return;
  const d = duration() || 1;
  const [tStart, tEnd] = trimRange();
  $('trimShadeLeft').style.width = `${(tStart / d) * 100}%`;
  $('trimShadeRight').style.width = `${Math.max(0, (1 - tEnd / d)) * 100}%`;
  renderTrim();

  const rows = $('timelineRows');
  rows.innerHTML = '';
  for (const r of state.settings.regions) {
    const row = document.createElement('div');
    row.className = 'timeline-row';
    row.dataset.id = r.id;
    row.classList.toggle('selected', state.selected === r.id);
    row.title = `${r.name}: ${fmtTime(r.start || 0)} to ${r.end == null ? 'end' : fmtTime(r.end)}`;
    const bar = document.createElement('div');
    bar.className = 'seg-bar';
    const end = r.end == null ? d : Math.min(r.end, d);
    bar.style.left = `${((r.start || 0) / d) * 100}%`;
    bar.style.width = `${Math.max(0.5, ((end - (r.start || 0)) / d) * 100)}%`;
    bar.style.background = r.color;
    row.appendChild(bar);
    row.addEventListener('click', () => {
      select(r.id);
      video.currentTime = r.start || 0;
    });
    rows.appendChild(row);
  }
  updateTimeUI();
}

// Click or drag on the track to seek.
(function setupScrub() {
  const track = $('timelineTrack');
  let scrubbing = false;
  const seek = (e) => {
    const rect = track.getBoundingClientRect();
    video.currentTime = clamp((e.clientX - rect.left) / rect.width, 0, 1) * duration();
  };
  track.addEventListener('pointerdown', (e) => { scrubbing = true; track.setPointerCapture(e.pointerId); seek(e); });
  track.addEventListener('pointermove', (e) => { if (scrubbing) seek(e); });
  track.addEventListener('pointerup', () => { scrubbing = false; });
})();

// ---------- keyboard ----------

document.addEventListener('keydown', (e) => {
  if (!state.video || $('editorView').classList.contains('hidden')) return;
  if (e.target.closest('input, select, textarea')) return;
  const key = e.key.toLowerCase();
  if (key === ' ') { e.preventDefault(); togglePlay(); }
  else if (key === 'arrowleft') { e.preventDefault(); seekBy(e.shiftKey ? -0.1 : -1); }
  else if (key === 'arrowright') { e.preventDefault(); seekBy(e.shiftKey ? 0.1 : 1); }
  else if (key === 'v') setMode('select');
  else if (key === 'b') setMode('region');
  else if (key === 'c') setMode('crop');
  else if (key === 'escape') { setMode('select'); select(null); }
  else if ((key === 'delete' || key === 'backspace') && state.selected && state.selected !== 'crop') {
    e.preventDefault();
    deleteRegion(state.selected);
  }
});

// ---------- export ----------

$('btnExport').addEventListener('click', async () => {
  const btn = $('btnExport');
  btn.disabled = true;
  btn.textContent = 'Exporting...';
  $('exportResult').classList.add('hidden');
  $('exportProgress').classList.remove('hidden');
  $('exportBar').style.width = '0%';
  $('exportText').textContent = 'Starting...';

  try {
    const { job_id } = await api('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ video_id: state.video.id, settings: state.settings }),
    });
    const job = await pollJob(job_id);
    showExportResult(job);
  } catch (err) {
    showExportResult({ status: 'error', error: err.message });
  } finally {
    btn.disabled = false;
    btn.textContent = 'Export video';
    $('exportProgress').classList.add('hidden');
  }
});

async function pollJob(id) {
  const started = Date.now();
  for (;;) {
    const job = await api(`/api/jobs/${id}`);
    const pct = Math.round(job.progress * 100);
    $('exportBar').style.width = `${pct}%`;
    let text = `Working... ${pct}%`;
    if (job.progress > 0.03) {
      const elapsed = (Date.now() - started) / 1000;
      const left = Math.max(0, elapsed / job.progress - elapsed);
      text += `  ·  about ${fmtDuration(left)} left`;
    }
    $('exportText').textContent = text;
    if (job.status !== 'running') return job;
    await new Promise((r) => setTimeout(r, 700));
  }
}

function showExportResult(job) {
  const box = $('exportResult');
  box.classList.remove('hidden');
  box.classList.toggle('error', job.status === 'error');
  if (job.status === 'error') {
    box.textContent = `Export failed: ${job.error}`;
    return;
  }
  const out = job.output;
  box.innerHTML = `
    <div><strong>Done.</strong> Your video is ready.</div>
    <video controls src="${out.url}"></video>
    <a class="btn primary" href="${out.url}" download="${out.name}">Download</a>
    <div class="path"></div>`;
  box.querySelector('.path').textContent = `Saved at: ${out.path}`;
}

// ---------- settings file ----------

$('btnSaveSettings').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state.settings, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.video.name.replace(/\.[^.]+$/, '')}-settings.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$('settingsFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const rev = state.settings._rev;
    state.settings = normalize(JSON.parse(await file.text()), state.video);
    state.settings._rev = rev; // keep this video's version, not the file's
    state.selected = null;
    renderPanel();
    changed();
  } catch {
    alert('That file is not a valid settings file.');
  }
});

// ---------- upload wiring ----------

for (const id of ['fileInput', 'fileInputTop']) {
  $(id).addEventListener('change', (e) => {
    uploadFile(e.target.files[0]);
    e.target.value = '';
  });
}

const dropzone = $('dropzone');
['dragenter', 'dragover'].forEach((ev) => document.addEventListener(ev, (e) => {
  e.preventDefault();
  dropzone.classList.add('over');
}));
['dragleave', 'drop'].forEach((ev) => document.addEventListener(ev, (e) => {
  e.preventDefault();
  if (ev === 'drop' || !e.relatedTarget) dropzone.classList.remove('over');
}));
document.addEventListener('drop', (e) => uploadFile(e.dataTransfer.files[0]));

$('btnLibrary').addEventListener('click', showLibrary);

// ---------- start ----------

const startId = location.hash.slice(1);
if (startId) openVideo(startId);
else showLibrary();
requestAnimationFrame(loop);
