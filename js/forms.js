// Fillable PDF forms: reads the form fields pdf.js finds on each page,
// shows an HTML control over each one, and keeps the values in state.forms.
import { state, snapshot, pushSnapshot, checkpoint } from './doc.js';

const TYPES = { Tx: 'text', Ch: 'choice' };

/** Read the form fields on one page (called once when a file is opened). */
export async function loadFields(srcId, pageIndex, pdfPage) {
  let anns;
  try {
    anns = await pdfPage.getAnnotations({ intent: 'display' });
  } catch {
    return;
  }
  const fields = [];
  for (const a of anns) {
    if (a.subtype !== 'Widget' || a.hidden || !a.fieldName || a.pushButton) continue;
    let type = TYPES[a.fieldType];
    if (a.fieldType === 'Btn') type = a.checkBox ? 'checkbox' : a.radioButton ? 'radio' : null;
    if (type === 'choice') type = a.combo ? 'dropdown' : 'list';
    if (!type) continue;

    const options = (a.options || []).map((o) => o.displayValue ?? o.exportValue);
    const display = (v) => {
      const o = (a.options || []).find((x) => x.exportValue === v);
      return o ? o.displayValue ?? o.exportValue : v;
    };
    const fv = a.fieldValue;
    let value;
    if (type === 'text') value = typeof fv === 'string' ? fv : '';
    else if (type === 'checkbox') value = !!fv && fv !== 'Off' && (!a.exportValue || fv === a.exportValue);
    else if (type === 'radio') value = typeof fv === 'string' && fv !== 'Off' ? fv : null;
    else if (type === 'dropdown') value = Array.isArray(fv) ? display(fv[0]) ?? '' : display(fv) ?? '';
    else value = (Array.isArray(fv) ? fv : fv ? [fv] : []).map(display);

    fields.push({
      name: a.fieldName,
      type,
      rect: a.rect,
      value,
      options,
      multiLine: !!a.multiLine,
      multiSelect: !!a.multiSelect,
      maxLen: a.maxLen || 0,
      readOnly: !!a.readOnly,
      onValue: a.buttonValue ?? a.exportValue ?? 'Yes',
      fontSize: a.defaultAppearanceData?.fontSize || 0,
      align: a.textAlignment || 0,
    });
  }
  if (fields.length) state.fields.set(`${srcId}:${pageIndex}`, fields);
}

/** Text size (points) for a text field: its own size when sensible, else one that fits. */
export function textFieldSize(fontSize, hPts, multiLine) {
  const size = fontSize || (multiLine ? 11 : Math.min(hPts * 0.68, 12));
  return Math.max(6, multiLine ? Math.min(size, 16) : Math.min(size, hPts * 0.8));
}

export const fieldsFor = (p) => state.fields.get(`${p.src}:${p.index}`) || [];

/** True if any page currently in the document has form fields. */
export const hasForms = () => state.pages.some((p) => fieldsFor(p).length);

export function valueOf(srcId, f) {
  const v = state.forms[srcId]?.[f.name];
  return v !== undefined ? v : f.value;
}

function setValue(srcId, name, v) {
  (state.forms[srcId] ??= {})[name] = v;
  state.dirty = true;
}

/** Build the controls for one page. `vp` is the pdf.js viewport at the current zoom. */
export function buildFormLayer(layer, p, vp, zoom, onChange) {
  layer.replaceChildren();
  for (const f of fieldsFor(p)) {
    const [x1, y1] = vp.convertToViewportPoint(f.rect[0], f.rect[1]);
    const [x2, y2] = vp.convertToViewportPoint(f.rect[2], f.rect[3]);
    const left = Math.min(x1, x2);
    const top = Math.min(y1, y2);
    const w = Math.abs(x2 - x1);
    const h = Math.abs(y2 - y1);
    const el = control(p.src, f, h / zoom, zoom, onChange);
    el.classList.add('ff', `ff-${f.type}`);
    el.dataset.src = p.src;
    el.dataset.name = f.name;
    Object.assign(el.style, { left: left + 'px', top: top + 'px', width: w + 'px', height: h + 'px' });
    if (f.readOnly) el.disabled = true;
    el.title = f.name;
    layer.append(el);
  }
  syncLayer(layer);
}

function control(srcId, f, hPts, zoom, onChange) {
  let el;
  if (f.type === 'text') {
    el = document.createElement(f.multiLine ? 'textarea' : 'input');
    if (!f.multiLine) el.type = 'text';
    if (f.maxLen) el.maxLength = f.maxLen;
    el.spellcheck = false;
    el.autocomplete = 'off';
    // Font: the field's own size when it is sensible, else fit the box.
    el.style.fontSize = textFieldSize(f.fontSize, hPts, f.multiLine) * zoom + 'px';
    el.style.textAlign = ['left', 'center', 'right'][f.align] || 'left';
    let before = null;
    el.addEventListener('focus', () => (before = snapshot()));
    el.addEventListener('input', () => {
      if (before) {
        pushSnapshot(before);
        before = null;
      }
      setValue(srcId, f.name, el.value);
      sync(srcId, f.name, el);
      onChange();
    });
  } else if (f.type === 'checkbox' || f.type === 'radio') {
    el = document.createElement('input');
    el.type = f.type;
    if (f.type === 'radio') {
      el.name = `${srcId}|${f.name}`;
      el.value = f.onValue;
    }
    el.addEventListener('change', () => {
      checkpoint();
      setValue(srcId, f.name, f.type === 'checkbox' ? el.checked : f.onValue);
      sync(srcId, f.name, el);
      onChange();
    });
  } else {
    el = document.createElement('select');
    if (f.type === 'list') {
      el.multiple = f.multiSelect;
      el.size = Math.max(2, Math.floor(hPts / 14));
    } else {
      el.append(new Option('', ''));
    }
    for (const o of f.options) el.append(new Option(o, o));
    el.style.fontSize = Math.max(6, Math.min(f.fontSize || 11, hPts * 0.7)) * zoom + 'px';
    el.addEventListener('change', () => {
      checkpoint();
      setValue(srcId, f.name, f.type === 'list' ? [...el.selectedOptions].map((o) => o.value) : el.value);
      sync(srcId, f.name, el);
      onChange();
    });
  }
  return el;
}

/** Push a value to every control of the same field (a field can appear on several pages). */
function sync(srcId, name, except) {
  for (const el of document.querySelectorAll('.formlayer .ff')) {
    if (el !== except && el.dataset.src === srcId && el.dataset.name === name) apply(el);
  }
}

/** Refresh all controls from state (after undo/redo). */
export function syncLayer(root = document) {
  for (const el of root.querySelectorAll('.ff')) if (el !== document.activeElement) apply(el);
}

function apply(el) {
  const srcId = el.dataset.src;
  const p = state.pages.find((x) => x.src === srcId && fieldsFor(x).some((f) => f.name === el.dataset.name));
  const f = p && fieldsFor(p).find((x) => x.name === el.dataset.name);
  if (!f) return;
  const v = valueOf(srcId, f);
  if (el.type === 'checkbox') el.checked = !!v;
  else if (el.type === 'radio') el.checked = v === el.value;
  else if (el.multiple) [...el.options].forEach((o) => (o.selected = Array.isArray(v) && v.includes(o.value)));
  else if (el.value !== (v ?? '')) el.value = v ?? '';
}
