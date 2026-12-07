import { PDFDocument } from '../vendor/pdf-lib.esm.min.js';
import {
  state, uid, checkpoint, snapshot, pushSnapshot, undo, redo, canUndo, canRedo, resetHistory,
  totalRot, dispSize, rotatePage, findPage, findAnnot,
} from './doc.js';
import { loadPdfjs, enqueue, renderToCanvas, viewportFor } from './pdfview.js';
import { loadFields, fieldsFor, hasForms, buildFormLayer, syncLayer } from './forms.js';
import { buildPdf, hasUnsupportedChars } from './exporter.js';
import { openSignatureDialog } from './signature.js';
import { icon } from './icons.js';

const $ = (s, root = document) => root.querySelector(s);
const main = $('#main');
const pagesEl = $('#pages');
const thumbsEl = $('#thumbs');

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 4;
const THUMB_W = 132;
const HIGHLIGHT = '#ffe14d';

document.querySelectorAll('[data-icon]').forEach((el) => el.prepend(icon(el.dataset.icon)));

// ======================================================================
// Toast + busy
// ======================================================================
let toastTimer;
function toast(msg, ms = 3200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
const busy = (on, label = 'Working…') => {
  $('#busy').hidden = !on;
  $('#busy span').textContent = label;
};

// ======================================================================
// Opening files
// ======================================================================
const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

async function openFiles(files, { replace = false } = {}) {
  const pdfs = [...files].filter(isPdf);
  if (!pdfs.length) {
    toast('Only PDF files can be opened.');
    return;
  }
  if (replace && state.pages.length && state.dirty && !confirm('Discard your changes and open a new file?')) return;

  busy(true, 'Opening…');
  const added = [];
  for (const f of pdfs) {
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const lib = await PDFDocument.load(bytes, { updateMetadata: false }).catch((e) => {
        throw /encrypt/i.test(e.message) ? new Error('encrypted') : e;
      });
      const doc = await loadPdfjs(bytes);
      const id = uid();
      state.sources.set(id, { id, name: f.name, bytes, doc, lib });
      for (let i = 0; i < doc.numPages; i++) {
        const pg = await doc.getPage(i + 1);
        const vp = pg.getViewport({ scale: 1, rotation: 0 });
        await loadFields(id, i, pg);
        added.push({ id: uid(), src: id, index: i, baseRot: pg.rotate || 0, rot: 0, w: vp.width, h: vp.height, annots: [] });
      }
    } catch (e) {
      console.error(e);
      const why = e.message === 'password' || e.message === 'encrypted'
        ? 'it is password-protected or encrypted. Remove the protection first.'
        : 'it does not look like a valid PDF.';
      toast(`Couldn't open ${f.name}: ${why}`, 5000);
    }
  }
  busy(false);
  if (!added.length) return;

  if (replace || !state.pages.length) {
    state.pages = added;
    state.forms = {};
    state.selection.clear();
    state.selected = null;
    resetHistory();
    state.fit = true;
    main.scrollTop = 0;
  } else {
    checkpoint();
    state.pages.push(...added);
    toast(`Added ${added.length} page${added.length > 1 ? 's' : ''}.`);
  }
  document.body.classList.add('has-doc'); // so the sidebar is laid out before measuring
  if (state.fit) fitZoom();
  render();
  if (!replace && state.pages.length > added.length) scrollToPage(added[0].id);
}

$('#openInput').onchange = (e) => {
  openFiles(e.target.files, { replace: true });
  e.target.value = '';
};
$('#emptyOpenInput').onchange = $('#openInput').onchange;
$('#addInput').onchange = (e) => {
  openFiles(e.target.files);
  e.target.value = '';
};

// Drag files from the desktop anywhere onto the window.
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  dragDepth++;
  $('#dropOverlay').classList.add('show');
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  if (--dragDepth <= 0) $('#dropOverlay').classList.remove('show');
});
window.addEventListener('dragover', (e) => {
  if (hasFiles(e)) e.preventDefault();
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('#dropOverlay').classList.remove('show');
  openFiles(e.dataTransfer.files);
});

window.addEventListener('beforeunload', (e) => {
  if (state.dirty && state.pages.length) e.preventDefault();
});

// ======================================================================
// Rendering
// ======================================================================
function render() {
  const has = state.pages.length > 0;
  document.body.classList.toggle('has-doc', has);
  document.body.classList.toggle('has-form', has && hasForms());
  renderThumbs();
  renderPages();
  renderToolbar();
}

function renderToolbar() {
  document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === state.tool));
  main.dataset.tool = state.tool;
  $('#undoBtn').disabled = !canUndo();
  $('#redoBtn').disabled = !canRedo();
  $('#zoomLabel').textContent = Math.round(state.zoom * 100) + '%';

  // Text properties reflect the selected text box, else the defaults.
  const sel = findAnnot();
  const t = sel && sel.a.type === 'text' ? sel.a : state.text;
  $('#fontSize').value = String(t.size);
  $('#fontColor').value = t.color;
  $('#boldBtn').classList.toggle('active', !!t.bold);
  $('#textProps').classList.toggle('dim', !(state.tool === 'text' || (sel && sel.a.type === 'text')));
  $('#deleteAnnotBtn').hidden = !sel;

  const n = state.selection.size;
  $('#selInfo').textContent = n ? `${n} selected` : `${state.pages.length} page${state.pages.length === 1 ? '' : 's'}`;
  document.querySelectorAll('.needs-selection').forEach((b) => (b.disabled = !n));
}

// ---------- main page view ----------
const pageEls = new Map(); // page id -> { root, canvasBox, layer, label, key, visible }

const pageObserver = new IntersectionObserver(
  (entries) => {
    for (const en of entries) {
      const id = en.target.dataset.pageId;
      const pe = pageEls.get(id);
      if (!pe) continue;
      pe.visible = en.isIntersecting;
      if (pe.visible && pe.needsPaint) paintPage(id);
    }
  },
  { root: main, rootMargin: '600px 0px' },
);

function createPageEl(p) {
  const root = document.createElement('div');
  root.className = 'page';
  root.dataset.pageId = p.id;
  const canvasBox = document.createElement('div');
  canvasBox.className = 'canvasbox';
  const formLayer = document.createElement('div');
  formLayer.className = 'formlayer';
  const layer = document.createElement('div');
  layer.className = 'layer';
  const label = document.createElement('div');
  label.className = 'pagelabel';
  root.append(canvasBox, formLayer, layer, label);
  root.addEventListener('pointerdown', (e) => onPagePointerDown(e, p.id));
  pageObserver.observe(root);
  return { root, canvasBox, formLayer, layer, label, key: '', visible: false, needsPaint: false };
}

function renderPages() {
  const z = state.zoom;
  const seen = new Set();
  state.pages.forEach((p, i) => {
    let pe = pageEls.get(p.id);
    if (!pe) {
      pe = createPageEl(p);
      pageEls.set(p.id, pe);
    }
    seen.add(p.id);
    const { W, H } = dispSize(p);
    pe.root.style.width = W * z + 'px';
    pe.root.style.height = H * z + 'px';
    pe.label.textContent = `${i + 1} / ${state.pages.length}`;
    const key = `${p.src}|${p.index}|${totalRot(p)}|${z}`;
    if (pe.key !== key) {
      pe.key = key;
      pe.needsPaint = true;
      if (pe.visible) paintPage(p.id);
      if (fieldsFor(p).length) buildForms(p, pe);
    }
    if (pagesEl.children[i] !== pe.root) pagesEl.insertBefore(pe.root, pagesEl.children[i] || null);
    renderAnnots(p, pe);
  });
  for (const [id, pe] of pageEls) {
    if (!seen.has(id)) {
      pageObserver.unobserve(pe.root);
      pe.root.remove();
      pageEls.delete(id);
    }
  }
}

function paintPage(id) {
  const pe = pageEls.get(id);
  const p = findPage(id);
  if (!pe || !p) return;
  pe.needsPaint = false;
  const key = pe.key;
  enqueue(async () => {
    if (pe.key !== key) return;
    const canvas = await renderToCanvas(state.sources.get(p.src).doc, p.index, totalRot(p), state.zoom, { forms: true });
    if (pe.key === key) pe.canvasBox.replaceChildren(canvas);
  }).catch((e) => console.error('render failed', e));
}

async function buildForms(p, pe) {
  const key = pe.key;
  const vp = await viewportFor(state.sources.get(p.src).doc, p.index, totalRot(p), state.zoom);
  if (pe.key === key) buildFormLayer(pe.formLayer, p, vp, state.zoom, renderToolbar);
}

// ---------- annotations ----------
const isSelected = (p, a) => state.selected && state.selected.pageId === p.id && state.selected.annotId === a.id;

function renderAnnots(p, pe) {
  const z = state.zoom;
  const seen = new Set();
  for (const a of p.annots) {
    let el = pe.layer.querySelector(`[data-id="${a.id}"]`);
    if (!el || el.dataset.type !== a.type) {
      el?.remove();
      el = createAnnotEl(p.id, a);
      pe.layer.append(el);
    }
    seen.add(a.id);
    el.classList.toggle('selected', isSelected(p, a));
    placeAnnot(el, a, z);
  }
  for (const el of [...pe.layer.children]) if (!seen.has(el.dataset.id)) el.remove();
}

function placeAnnot(el, a, z) {
  el.style.left = a.x * z + 'px';
  el.style.top = a.y * z + 'px';
  el.style.transform = a.angle ? `rotate(${a.angle}deg)` : '';
  if (a.type === 'text') {
    const txt = el.querySelector('.txt');
    txt.style.fontSize = a.size * z + 'px';
    txt.style.color = a.color;
    txt.style.fontWeight = a.bold ? '700' : '400';
    if (document.activeElement !== txt && txt.innerText !== a.text) txt.innerText = a.text;
    // Text boxes size themselves to their content; remember that size.
    a.w = el.offsetWidth / z;
    a.h = el.offsetHeight / z;
  } else {
    el.style.width = a.w * z + 'px';
    el.style.height = a.h * z + 'px';
    if (a.type === 'rect') el.style.background = a.color;
  }
}

function createAnnotEl(pageId, a) {
  const el = document.createElement('div');
  el.className = `annot ${a.type}` + (a.kind ? ` ${a.kind}` : '');
  el.dataset.id = a.id;
  el.dataset.type = a.type;

  if (a.type === 'text') {
    const txt = document.createElement('div');
    txt.className = 'txt';
    txt.contentEditable = 'plaintext-only';
    txt.spellcheck = true;
    txt.innerText = a.text;
    const grip = document.createElement('div');
    grip.className = 'grip';
    grip.title = 'Drag to move';
    grip.append(icon('move'));
    el.append(txt, grip);

    let before = null;
    txt.addEventListener('focus', () => {
      before = snapshot();
      selectAnnot(pageId, a.id);
    });
    txt.addEventListener('input', () => {
      const cur = findAnnot({ pageId, annotId: a.id });
      if (!cur) return;
      if (before) {
        pushSnapshot(before);
        before = null;
      }
      cur.a.text = txt.innerText.replace(/\n$/, '');
      placeAnnot(el, cur.a, state.zoom);
      renderToolbar();
    });
    txt.addEventListener('blur', () => {
      const cur = findAnnot({ pageId, annotId: a.id });
      if (cur && !cur.a.text.trim()) {
        cur.p.annots = cur.p.annots.filter((x) => x !== cur.a);
        if (isSelected(cur.p, cur.a)) state.selected = null;
        render();
      } else if (cur && hasUnsupportedChars(cur.a.text)) {
        toast('Some characters (e.g. emoji or non-Latin script) will show as "?" in the saved PDF.', 5000);
      }
    });
  } else if (a.type === 'image') {
    const img = new Image();
    img.src = state.assets.get(a.assetId)?.dataUrl || '';
    img.draggable = false;
    el.append(img);
  }

  if (a.type !== 'text') {
    const h = document.createElement('div');
    h.className = 'handle';
    h.dataset.handle = 'resize';
    el.append(h);
  }
  return el;
}

function selectAnnot(pageId, annotId) {
  const changed = !state.selected || state.selected.pageId !== pageId || state.selected.annotId !== annotId;
  state.selected = annotId ? { pageId, annotId } : null;
  if (changed) {
    for (const p of state.pages) {
      const pe = pageEls.get(p.id);
      if (pe) for (const el of pe.layer.children) el.classList.toggle('selected', !!annotId && p.id === pageId && el.dataset.id === annotId);
    }
    renderToolbar();
  }
}

function deleteSelectedAnnot() {
  const sel = findAnnot();
  if (!sel) return;
  checkpoint();
  sel.p.annots = sel.p.annots.filter((x) => x !== sel.a);
  state.selected = null;
  render();
}

function setTool(t) {
  state.tool = t;
  if (t !== 'select') selectAnnot(null, null);
  renderToolbar();
}

// ---------- pointer handling on pages ----------
function pagePoint(e, pageId) {
  const r = pageEls.get(pageId).root.getBoundingClientRect();
  return [(e.clientX - r.left) / state.zoom, (e.clientY - r.top) / state.zoom];
}

function onPagePointerDown(e, pageId) {
  if (e.button !== 0) return;
  const p = findPage(pageId);
  const annotEl = e.target.closest('.annot');

  if (annotEl && state.tool === 'select') {
    const a = p.annots.find((x) => x.id === annotEl.dataset.id);
    if (!a) return;
    const txt = annotEl.querySelector('.txt');
    // Clicking inside a text box that is being edited: let the browser place the caret.
    if (txt && document.activeElement === txt && e.target.closest('.txt')) return;
    e.preventDefault();
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    selectAnnot(pageId, a.id);
    const mode = e.target.dataset.handle === 'resize' ? 'resize' : 'move';
    dragAnnot(e, p, a, annotEl, mode, () => {
      if (txt && !e.target.closest('.grip')) focusText(txt);
    });
    return;
  }

  if (state.tool === 'select') {
    if (!annotEl) selectAnnot(null, null);
    return;
  }

  e.preventDefault();
  const [x, y] = pagePoint(e, pageId);
  if (state.tool === 'text') {
    checkpoint();
    const t = state.text;
    const a = { id: uid(), type: 'text', x, y: y - t.size * 0.6, w: 0, h: 0, angle: 0, text: '', size: t.size, color: t.color, bold: t.bold };
    p.annots.push(a);
    setTool('select');
    render();
    const el = pageEls.get(pageId).layer.querySelector(`[data-id="${a.id}"] .txt`);
    focusText(el);
  } else if (state.tool === 'whiteout' || state.tool === 'highlight') {
    drawRect(e, p, x, y, state.tool);
  }
}

function focusText(txt) {
  txt.focus();
  const range = document.createRange();
  range.selectNodeContents(txt);
  range.collapse(false);
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(range);
}

function dragAnnot(e, p, a, el, mode, onClick) {
  const z = state.zoom;
  const sx = e.clientX;
  const sy = e.clientY;
  const orig = { ...a };
  let moved = false;
  const onMove = (ev) => {
    const dx = (ev.clientX - sx) / z;
    const dy = (ev.clientY - sy) / z;
    if (!moved) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
      checkpoint();
      moved = true;
    }
    if (mode === 'move') {
      // Keep the item's bounding box on the page.
      const { W, H } = dispSize(p);
      const side = a.angle % 180 !== 0;
      const bw = side ? a.h : a.w;
      const bh = side ? a.w : a.h;
      const clamp = (c, half, max) => (2 * half >= max ? max / 2 : Math.min(max - half, Math.max(half, c)));
      const cx = clamp(orig.x + a.w / 2 + dx, bw / 2, W);
      const cy = clamp(orig.y + a.h / 2 + dy, bh / 2, H);
      a.x = cx - a.w / 2;
      a.y = cy - a.h / 2;
    } else {
      // Resize in the annotation's own (possibly rotated) frame.
      const r = (-a.angle * Math.PI) / 180;
      const lx = dx * Math.cos(r) - dy * Math.sin(r);
      const ly = dx * Math.sin(r) + dy * Math.cos(r);
      let w = Math.max(6, orig.w + lx);
      let h = Math.max(6, orig.h + ly);
      if (a.type === 'image' && !ev.shiftKey) {
        const ratio = orig.w / orig.h;
        if (w / h > ratio) h = w / ratio;
        else w = h * ratio;
      }
      a.w = w;
      a.h = h;
    }
    placeAnnot(el, a, z);
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    if (moved) renderToolbar();
    else onClick?.();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

function drawRect(e, p, x0, y0, kind) {
  const pe = pageEls.get(p.id);
  const ghost = document.createElement('div');
  ghost.className = `annot rect ${kind} ghost`;
  if (kind === 'highlight') ghost.style.background = HIGHLIGHT;
  pe.layer.append(ghost);
  let box = null;
  const onMove = (ev) => {
    const [x1, y1] = pagePoint(ev, p.id);
    box = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
    const z = state.zoom;
    Object.assign(ghost.style, { left: box.x * z + 'px', top: box.y * z + 'px', width: box.w * z + 'px', height: box.h * z + 'px' });
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    ghost.remove();
    if (!box || box.w < 3 || box.h < 3) return;
    checkpoint();
    const a = { id: uid(), type: 'rect', kind, ...box, angle: 0, color: kind === 'highlight' ? HIGHLIGHT : '#ffffff' };
    p.annots.push(a);
    state.selected = { pageId: p.id, annotId: a.id };
    render();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

// ---------- placing images and signatures ----------
/** The page most visible in the main view, and the visible centre on it. */
function visibleSpot() {
  const mr = main.getBoundingClientRect();
  const midY = mr.top + mr.height / 2;
  let best = null;
  let bestDist = Infinity;
  for (const p of state.pages) {
    const r = pageEls.get(p.id)?.root.getBoundingClientRect();
    if (!r) continue;
    const d = midY < r.top ? r.top - midY : midY > r.bottom ? midY - r.bottom : 0;
    if (d < bestDist) {
      bestDist = d;
      best = { p, r };
    }
  }
  if (!best) return null;
  const { p, r } = best;
  const top = Math.max(r.top, mr.top);
  const bottom = Math.min(r.bottom, mr.bottom);
  const cy = ((top + bottom) / 2 - r.top) / state.zoom;
  return { p, cy: Math.max(0, cy) };
}

function addImageAnnot(dataUrl, kind, nw, nh, maxFrac) {
  const spot = visibleSpot();
  if (!spot) return;
  const { p, cy } = spot;
  const { W, H } = dispSize(p);
  const assetId = uid();
  state.assets.set(assetId, { dataUrl, kind, w: nw, h: nh });
  let w = Math.min(nw * 0.75, W * maxFrac);
  let h = (w * nh) / nw;
  if (h > H * 0.6) {
    h = H * 0.6;
    w = (h * nw) / nh;
  }
  checkpoint();
  const a = { id: uid(), type: 'image', assetId, x: (W - w) / 2, y: Math.min(Math.max(0, cy - h / 2), H - h), w, h, angle: 0 };
  p.annots.push(a);
  setTool('select');
  state.selected = { pageId: p.id, annotId: a.id };
  render();
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      // JPEGs stay JPEG (smaller); everything else becomes PNG.
      const jpg = file.type === 'image/jpeg';
      resolve({ dataUrl: c.toDataURL(jpg ? 'image/jpeg' : 'image/png', 0.92), kind: jpg ? 'jpg' : 'png', w: c.width, h: c.height });
    };
    img.onerror = () => reject(new Error('bad image'));
    img.src = url;
  });
}

$('#imageInput').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const im = await readImage(f);
    addImageAnnot(im.dataUrl, im.kind, im.w, im.h, 0.5);
  } catch {
    toast("That image couldn't be read.");
  }
};

$('#signBtn').onclick = async () => {
  if (!state.pages.length) return;
  const dataUrl = await openSignatureDialog();
  if (!dataUrl) return;
  const img = new Image();
  img.onload = () => addImageAnnot(dataUrl, 'png', img.naturalWidth, img.naturalHeight, 0.3);
  img.src = dataUrl;
};

// ======================================================================
// Thumbnails / organiser
// ======================================================================
const thumbEls = new Map();
let currentPageId = null;

const thumbObserver = new IntersectionObserver(
  (entries) => {
    for (const en of entries) {
      const te = thumbEls.get(en.target.dataset.pageId);
      if (!te) continue;
      te.visible = en.isIntersecting;
      if (te.visible && te.needsPaint) paintThumb(en.target.dataset.pageId);
    }
  },
  { root: thumbsEl, rootMargin: '400px 0px' },
);

function createThumbEl(p) {
  const root = document.createElement('div');
  root.className = 'thumb';
  root.dataset.pageId = p.id;
  root.draggable = true;
  root.innerHTML = `
    <div class="tcanvas"></div>
    <div class="tbar">
      <span class="tnum"></span>
      <button class="ibtn" data-act="ccw" title="Rotate left"></button>
      <button class="ibtn" data-act="cw" title="Rotate right"></button>
      <button class="ibtn danger" data-act="del" title="Delete page"></button>
    </div>`;
  root.querySelector('[data-act="ccw"]').append(icon('rotate-ccw'));
  root.querySelector('[data-act="cw"]').append(icon('rotate-cw'));
  root.querySelector('[data-act="del"]').append(icon('trash'));
  thumbObserver.observe(root);
  return { root, box: root.querySelector('.tcanvas'), num: root.querySelector('.tnum'), key: '', visible: false, needsPaint: false };
}

function renderThumbs() {
  const seen = new Set();
  state.pages.forEach((p, i) => {
    let te = thumbEls.get(p.id);
    if (!te) {
      te = createThumbEl(p);
      thumbEls.set(p.id, te);
    }
    seen.add(p.id);
    const { W, H } = dispSize(p);
    te.box.style.aspectRatio = `${W} / ${H}`;
    te.num.textContent = i + 1;
    te.root.classList.toggle('selected', state.selection.has(p.id));
    te.root.classList.toggle('current', p.id === currentPageId);
    te.root.classList.toggle('annotated', p.annots.length > 0);
    const key = `${p.src}|${p.index}|${totalRot(p)}`;
    if (te.key !== key) {
      te.key = key;
      te.needsPaint = true;
      if (te.visible) paintThumb(p.id);
    }
    if (thumbsEl.children[i] !== te.root) thumbsEl.insertBefore(te.root, thumbsEl.children[i] || null);
  });
  for (const [id, te] of thumbEls) {
    if (!seen.has(id)) {
      thumbObserver.unobserve(te.root);
      te.root.remove();
      thumbEls.delete(id);
    }
  }
}

function paintThumb(id) {
  const te = thumbEls.get(id);
  const p = findPage(id);
  if (!te || !p) return;
  te.needsPaint = false;
  const key = te.key;
  enqueue(async () => {
    if (te.key !== key) return;
    const { W } = dispSize(p);
    const canvas = await renderToCanvas(state.sources.get(p.src).doc, p.index, totalRot(p), THUMB_W / W);
    if (te.key === key) te.box.replaceChildren(canvas);
  }).catch((e) => console.error('thumb failed', e));
}

let lastClicked = null;
thumbsEl.addEventListener('click', (e) => {
  const th = e.target.closest('.thumb');
  if (!th) return;
  const id = th.dataset.pageId;
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'ccw' || act === 'cw') return rotatePages([id], act === 'cw' ? 90 : -90);
  if (act === 'del') return deletePages([id]);

  if (e.shiftKey && lastClicked) {
    const ids = state.pages.map((p) => p.id);
    const [a, b] = [ids.indexOf(lastClicked), ids.indexOf(id)].sort((x, y) => x - y);
    if (!e.ctrlKey && !e.metaKey) state.selection.clear();
    ids.slice(a, b + 1).forEach((x) => state.selection.add(x));
  } else if (e.ctrlKey || e.metaKey) {
    state.selection.has(id) ? state.selection.delete(id) : state.selection.add(id);
    lastClicked = id;
  } else {
    state.selection.clear();
    state.selection.add(id);
    lastClicked = id;
    scrollToPage(id);
  }
  renderThumbs();
  renderToolbar();
});

// Drag to reorder (drags the whole selection if the grabbed page is in it).
let dragIds = null;
thumbsEl.addEventListener('dragstart', (e) => {
  const th = e.target.closest('.thumb');
  if (!th) return;
  const id = th.dataset.pageId;
  dragIds = state.selection.has(id) ? state.pages.filter((p) => state.selection.has(p.id)).map((p) => p.id) : [id];
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', 'pages');
  requestAnimationFrame(() => dragIds?.forEach((x) => thumbEls.get(x)?.root.classList.add('dragging')));
});
const clearDropMarks = () => thumbsEl.querySelectorAll('.drop-before,.drop-after').forEach((t) => t.classList.remove('drop-before', 'drop-after'));
thumbsEl.addEventListener('dragover', (e) => {
  if (!dragIds) return;
  e.preventDefault();
  const th = e.target.closest('.thumb');
  clearDropMarks();
  if (!th) return;
  const r = th.getBoundingClientRect();
  th.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
});
thumbsEl.addEventListener('drop', (e) => {
  if (!dragIds) return;
  e.preventDefault();
  e.stopPropagation();
  const th = thumbsEl.querySelector('.drop-before,.drop-after');
  if (th && !dragIds.includes(th.dataset.pageId)) {
    const after = th.classList.contains('drop-after');
    checkpoint();
    const moving = state.pages.filter((p) => dragIds.includes(p.id));
    const rest = state.pages.filter((p) => !dragIds.includes(p.id));
    let at = rest.findIndex((p) => p.id === th.dataset.pageId) + (after ? 1 : 0);
    rest.splice(at, 0, ...moving);
    state.pages = rest;
    render();
  }
  clearDropMarks();
});
thumbsEl.addEventListener('dragend', () => {
  dragIds?.forEach((x) => thumbEls.get(x)?.root.classList.remove('dragging'));
  dragIds = null;
  clearDropMarks();
});

function rotatePages(ids, delta) {
  checkpoint();
  for (const id of ids) rotatePage(findPage(id), delta);
  render();
}

function deletePages(ids) {
  if (ids.length >= state.pages.length) {
    toast("You can't delete every page. Open another file instead.");
    return;
  }
  checkpoint();
  state.pages = state.pages.filter((p) => !ids.includes(p.id));
  ids.forEach((id) => state.selection.delete(id));
  if (state.selected && ids.includes(state.selected.pageId)) state.selected = null;
  render();
}

const selectedIds = () => state.pages.filter((p) => state.selection.has(p.id)).map((p) => p.id);
$('#selRotL').onclick = () => rotatePages(selectedIds(), -90);
$('#selRotR').onclick = () => rotatePages(selectedIds(), 90);
$('#selDelete').onclick = () => deletePages(selectedIds());
$('#selAll').onclick = () => {
  const all = state.selection.size === state.pages.length;
  state.selection = new Set(all ? [] : state.pages.map((p) => p.id));
  renderThumbs();
  renderToolbar();
};
$('#selExtract').onclick = () => {
  const pages = state.pages.filter((p) => state.selection.has(p.id));
  const nums = pages.map((p) => state.pages.indexOf(p) + 1);
  save(pages, `${baseName()}-pages-${compactRanges(nums)}.pdf`);
};

function compactRanges(nums) {
  const out = [];
  for (let i = 0; i < nums.length; i++) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    out.push(i === j ? `${nums[i]}` : `${nums[i]}-${nums[j]}`);
    i = j;
  }
  return out.join('_');
}

function scrollToPage(id) {
  const pe = pageEls.get(id);
  if (pe) main.scrollTo({ top: pe.root.offsetTop - 16, behavior: 'smooth' });
}

// Track which page is in view, to highlight its thumbnail.
main.addEventListener('scroll', () => {
  const spot = visibleSpot();
  const id = spot?.p.id || null;
  if (id === currentPageId) return;
  thumbEls.get(currentPageId)?.root.classList.remove('current');
  currentPageId = id;
  const te = thumbEls.get(id);
  if (te) {
    te.root.classList.add('current');
    const tr = te.root.getBoundingClientRect();
    const sr = thumbsEl.getBoundingClientRect();
    if (tr.top < sr.top || tr.bottom > sr.bottom) te.root.scrollIntoView({ block: 'nearest' });
  }
}, { passive: true });

// ======================================================================
// Zoom
// ======================================================================
function fitZoom() {
  if (!state.pages.length) return;
  const maxW = Math.max(...state.pages.map((p) => dispSize(p).W));
  const avail = main.clientWidth - 84; // page padding + room for a scrollbar
  state.zoom = Math.min(2, Math.max(ZOOM_MIN, avail / maxW));
}

function setZoom(z, fit = false) {
  const ratio = main.scrollTop / Math.max(1, main.scrollHeight);
  state.fit = fit;
  if (fit) fitZoom();
  else state.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
  render();
  main.scrollTop = ratio * main.scrollHeight;
}

$('#zoomIn').onclick = () => setZoom(state.zoom * 1.2);
$('#zoomOut').onclick = () => setZoom(state.zoom / 1.2);
$('#zoomFit').onclick = () => setZoom(0, true);
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.fit && setZoom(0, true), 150);
});
main.addEventListener('wheel', (e) => {
  if (!e.ctrlKey || !state.pages.length) return;
  e.preventDefault();
  setZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
}, { passive: false });

// ======================================================================
// Toolbar
// ======================================================================
document.querySelectorAll('[data-tool]').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));

function updateText(fn) {
  const sel = findAnnot();
  if (sel && sel.a.type === 'text') {
    checkpoint();
    fn(sel.a);
    render();
  }
  fn(state.text);
  renderToolbar();
}
$('#fontSize').onchange = (e) => updateText((t) => (t.size = Number(e.target.value)));
$('#fontColor').oninput = (e) => updateText((t) => (t.color = e.target.value));
$('#boldBtn').onclick = () => {
  const sel = findAnnot();
  const cur = sel && sel.a.type === 'text' ? sel.a.bold : state.text.bold;
  updateText((t) => (t.bold = !cur));
};
// Keep focus (and the text selection) in the text box while using text controls.
$('#boldBtn').onpointerdown = (e) => e.preventDefault();

$('#deleteAnnotBtn').onclick = deleteSelectedAnnot;

function doUndo(redoIt = false) {
  if (!(redoIt ? redo() : undo())) return;
  if (state.selected && !findAnnot()) state.selected = null;
  for (const id of [...state.selection]) if (!findPage(id)) state.selection.delete(id);
  render();
  syncLayer();
}
$('#undoBtn').onclick = () => doUndo();
$('#redoBtn').onclick = () => doUndo(true);

// ======================================================================
// Saving
// ======================================================================
function baseName() {
  const first = state.sources.get(state.pages[0]?.src);
  return (first?.name || 'document').replace(/\.pdf$/i, '');
}

async function save(pages, filename) {
  if (!pages.length) return;
  document.activeElement?.blur?.();
  busy(true, 'Building PDF…');
  try {
    const warnings = [];
    const bytes = await buildPdf(pages, { flatten: state.flatten, warn: (m) => warnings.push(m) });
    if (warnings.length) toast(warnings[0] + (warnings.length > 1 ? ` (+${warnings.length - 1} more)` : ''), 6000);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    if (pages === state.pages) state.dirty = false;
  } catch (e) {
    console.error(e);
    toast('Saving failed: ' + e.message, 6000);
  } finally {
    busy(false);
  }
}

$('#flattenToggle').onchange = (e) => (state.flatten = e.target.checked);
$('#downloadBtn').onclick = () => save(state.pages, `${baseName()}-edited.pdf`);

// ======================================================================
// Keyboard
// ======================================================================
document.addEventListener('keydown', (e) => {
  const editing = e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === 'Escape') {
    if (editing) e.target.blur();
    else {
      setTool('select');
      selectAnnot(null, null);
    }
    return;
  }
  if (mod && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (state.pages.length) $('#downloadBtn').click();
    return;
  }
  if (editing || $('#sigDialog').open) return;
  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    doUndo(e.shiftKey);
  } else if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    doUndo(true);
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected) {
    e.preventDefault();
    deleteSelectedAnnot();
  } else if (!mod && !e.altKey) {
    const tool = { v: 'select', t: 'text', w: 'whiteout', h: 'highlight' }[e.key.toLowerCase()];
    if (tool && state.pages.length) setTool(tool);
  }
});

render();
