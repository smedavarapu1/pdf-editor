// Document model: the list of pages (each pointing at a page of a loaded
// source PDF) plus the annotations drawn on them, and undo/redo history.
//
// Annotation geometry is stored in "display points": PDF points (1/72 in),
// measured on the page as it is currently shown (after rotation), origin at
// the top-left, y pointing down. x/y/w/h is the annotation's own box before
// its `angle` (clockwise degrees, multiple of 90) is applied around its centre.

export const state = {
  sources: new Map(), // id -> { id, name, bytes, doc (pdf.js), lib (pdf-lib) }
  assets: new Map(),  // id -> { dataUrl, kind: 'png' | 'jpg', w, h }
  pages: [],          // [{ id, src, index, baseRot, rot, w, h, annots: [] }]
  forms: {},          // srcId -> { fieldName: value } (only fields the user changed)
  fields: new Map(),  // 'srcId:pageIndex' -> form widgets from pdf.js (read-only)
  flatten: false,     // flatten form fields on download
  selection: new Set(), // selected page ids (sidebar)
  selected: null,     // { pageId, annotId } of the selected annotation
  tool: 'select',
  zoom: 1,
  fit: true,
  dirty: false,
  text: { size: 14, color: '#111111', bold: false }, // defaults for new text
};

export const uid = () => Math.random().toString(36).slice(2, 10);

// ---------- history ----------
let past = [];
let future = [];
const LIMIT = 100;

export const snapshot = () => JSON.stringify({ pages: state.pages, forms: state.forms });
const restore = (s) => ({ pages: state.pages, forms: state.forms } = JSON.parse(s));

export function pushSnapshot(s) {
  past.push(s);
  if (past.length > LIMIT) past.shift();
  future = [];
  state.dirty = true;
}

/** Call before every change you want to be undoable. */
export const checkpoint = () => pushSnapshot(snapshot());

export function undo() {
  if (!past.length) return false;
  future.push(snapshot());
  restore(past.pop());
  return true;
}

export function redo() {
  if (!future.length) return false;
  past.push(snapshot());
  restore(future.pop());
  return true;
}

export const canUndo = () => past.length > 0;
export const canRedo = () => future.length > 0;

export function resetHistory() {
  past = [];
  future = [];
  state.dirty = false;
}

// ---------- geometry ----------
export const totalRot = (p) => (((p.baseRot + p.rot) % 360) + 360) % 360;

/** Page size in display points (after rotation). */
export function dispSize(p) {
  return totalRot(p) % 180 ? { W: p.h, H: p.w } : { W: p.w, H: p.h };
}

/** Rotate a page by +90 (clockwise) or -90, carrying its annotations along. */
export function rotatePage(p, delta) {
  const { W, H } = dispSize(p);
  for (const a of p.annots) {
    const cx = a.x + a.w / 2;
    const cy = a.y + a.h / 2;
    const [nx, ny] = delta > 0 ? [H - cy, cx] : [cy, W - cx];
    a.x = nx - a.w / 2;
    a.y = ny - a.h / 2;
    a.angle = (((a.angle + delta) % 360) + 360) % 360;
  }
  p.rot = (((p.rot + delta) % 360) + 360) % 360;
}

export const findPage = (id) => state.pages.find((p) => p.id === id);

export function findAnnot(sel = state.selected) {
  if (!sel) return null;
  const p = findPage(sel.pageId);
  const a = p && p.annots.find((x) => x.id === sel.annotId);
  return a ? { p, a } : null;
}
