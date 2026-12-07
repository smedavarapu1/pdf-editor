// Builds the output PDF with pdf-lib: copies the chosen pages from their
// source documents, applies rotation, and draws annotations into the pages.
import {
  PDFDocument, StandardFonts, BlendMode, degrees, rgb,
  PDFName, PDFDict, PDFRef, PDFObjectCopier,
  PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList,
} from '../vendor/pdf-lib.esm.min.js';
import { state, totalRot } from './doc.js';
import { viewportFor } from './pdfview.js';
import { textFieldSize } from './forms.js';

// Where the text baseline sits below the top of a line, as a fraction of the
// font size. Matches the on-screen layout (line-height 1.2, Helvetica/Arial).
const BASELINE = 0.94;
const LINE_HEIGHT = 1.2;
const HIGHLIGHT_OPACITY = 0.4;

function hexToRgb(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

const QUOTES = { '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '…': '...', ' ': ' ' };

/** Standard fonts only cover Latin-1 (WinAnsi); swap anything else for "?". */
function encodable(font, text) {
  let out = '';
  for (const ch of text) {
    const c = QUOTES[ch] ?? ch;
    try {
      font.encodeText(c);
      out += c;
    } catch {
      out += '?';
    }
  }
  return out;
}

/** True if a string contains characters the standard PDF fonts can't draw. */
export function hasUnsupportedChars(text) {
  return /[^\u0000-ÿ‘’“”–—…€]/.test(text);
}

const hasFields = (srcId) => [...state.fields.keys()].some((k) => k.startsWith(srcId + ':'));

/**
 * The pdf-lib document to copy a source's pages from: the original, or a
 * fresh copy with the user's form values filled in (and flattened if asked).
 */
async function sourceDoc(srcId, flatten, warn) {
  const src = state.sources.get(srcId);
  const values = state.forms[srcId] || {};
  if (!hasFields(srcId) || (!Object.keys(values).length && !flatten)) return src.lib;

  const lib = await PDFDocument.load(src.bytes, { updateMetadata: false });
  const form = lib.getForm();
  for (const [name, v] of Object.entries(values)) {
    const f = form.getFieldMaybe(name);
    if (!f) continue;
    try {
      if (f instanceof PDFTextField) {
        const max = f.getMaxLength();
        f.setText(v ? (max ? v.slice(0, max) : v) : undefined);
        // Same text size as shown on screen.
        const da = f.acroField.getDefaultAppearance() || '';
        const h = f.acroField.getWidgets()[0]?.getRectangle().height || 20;
        f.setFontSize(textFieldSize(Number(/([\d.]+)\s+Tf/.exec(da)?.[1]) || 0, h, f.isMultiline()));
      } else if (f instanceof PDFCheckBox) v ? f.check() : f.uncheck();
      else if (f instanceof PDFRadioGroup || f instanceof PDFDropdown) v ? f.select(v) : f.clear();
      else if (f instanceof PDFOptionList) v?.length ? f.select(v) : f.clear();
    } catch (e) {
      warn(`Couldn't fill "${name}": ${e.message}`);
    }
  }
  try {
    if (flatten) form.flatten();
    else form.updateFieldAppearances();
  } catch (e) {
    console.error(e);
    warn(flatten ? "Some fields couldn't be flattened and were left editable." : 'Some filled values may not display in every PDF viewer.');
  }
  return lib;
}

/**
 * pages copied from another document keep their field widgets, but the
 * output needs its own AcroForm listing those fields for them to stay fillable.
 */
function linkFields(out, copied) {
  const seen = new Set();
  let acro = null;
  for (const { page, lib } of copied) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      if (!(ref instanceof PDFRef)) continue;
      let top = ref;
      let d = out.context.lookup(ref);
      if (!(d instanceof PDFDict) || d.get(PDFName.of('Subtype'))?.toString() !== '/Widget') continue;
      for (;;) {
        const parent = d.get(PDFName.of('Parent'));
        if (!(parent instanceof PDFRef)) break;
        top = parent;
        d = out.context.lookup(parent);
      }
      if (!d.get(PDFName.of('T')) || seen.has(top.toString())) continue;
      seen.add(top.toString());
      if (!acro) {
        acro = out.catalog.getOrCreateAcroForm();
        // Default fonts/appearance the fields refer to.
        const srcAcro = lib.catalog.getAcroForm();
        if (srcAcro) {
          const copier = PDFObjectCopier.for(lib.context, out.context);
          for (const key of ['DR', 'DA']) {
            const v = srcAcro.dict.get(PDFName.of(key));
            if (v) acro.dict.set(PDFName.of(key), copier.copy(v));
          }
        }
      }
      acro.addField(top);
    }
  }
}

/**
 * @param {Array} pages pages from state.pages, in output order
 * @param {{ flatten?: boolean, warn?: (msg: string) => void }} [opts]
 * @returns {Promise<Uint8Array>}
 */
export async function buildPdf(pages, { flatten = false, warn = console.warn } = {}) {
  const out = await PDFDocument.create();

  // Copy each source's pages in one go so fields shared between its pages
  // (same field on several pages) stay a single field.
  const libs = new Map();
  const copiedPages = new Map(); // `${src}:${index}` -> PDFPage
  for (const srcId of new Set(pages.map((p) => p.src))) {
    const lib = await sourceDoc(srcId, flatten, warn);
    libs.set(srcId, lib);
    const indices = [...new Set(pages.filter((p) => p.src === srcId).map((p) => p.index))];
    const copies = await out.copyPages(lib, indices);
    indices.forEach((ix, k) => copiedPages.set(`${srcId}:${ix}`, copies[k]));
  }
  const copied = [];
  const fonts = {};
  const images = new Map();

  const font = async (bold) => {
    const key = bold ? 'b' : 'r';
    fonts[key] ??= await out.embedFont(bold ? StandardFonts.HelveticaBold : StandardFonts.Helvetica);
    return fonts[key];
  };
  const image = async (assetId) => {
    if (!images.has(assetId)) {
      const asset = state.assets.get(assetId);
      images.set(assetId, asset.kind === 'jpg' ? await out.embedJpg(asset.dataUrl) : await out.embedPng(asset.dataUrl));
    }
    return images.get(assetId);
  };

  for (const p of pages) {
    const src = state.sources.get(p.src);
    const page = copiedPages.get(`${p.src}:${p.index}`);
    out.addPage(page);
    copied.push({ page, lib: libs.get(p.src) });
    const R = totalRot(p);
    page.setRotation(degrees(R));
    if (!p.annots.length) continue;

    const vp = await viewportFor(src.doc, p.index, R);
    for (const a of p.annots) {
      const rad = (a.angle * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const cx = a.x + a.w / 2;
      const cy = a.y + a.h / 2;
      // A point given relative to the annotation's own top-left corner,
      // mapped to PDF user space.
      const at = (dx, dy) => {
        const lx = dx - a.w / 2;
        const ly = dy - a.h / 2;
        return vp.convertToPdfPoint(cx + lx * cos - ly * sin, cy + lx * sin + ly * cos);
      };
      // Drawn counter-clockwise by this much, the viewer's page rotation
      // turns it back to the angle the user sees.
      const rotate = degrees(R - a.angle);

      if (a.type === 'rect') {
        const [x, y] = at(0, a.h);
        const hl = a.kind === 'highlight';
        page.drawRectangle({
          x, y, width: a.w, height: a.h, rotate,
          color: hexToRgb(a.color),
          opacity: hl ? HIGHLIGHT_OPACITY : 1,
          blendMode: hl ? BlendMode.Multiply : undefined,
        });
      } else if (a.type === 'image') {
        const [x, y] = at(0, a.h);
        page.drawImage(await image(a.assetId), { x, y, width: a.w, height: a.h, rotate });
      } else if (a.type === 'text') {
        const f = await font(a.bold);
        const color = hexToRgb(a.color);
        a.text.split('\n').forEach((line, i) => {
          if (!line) return;
          const [x, y] = at(0, a.size * (i * LINE_HEIGHT + BASELINE));
          page.drawText(encodable(f, line), { x, y, size: a.size, font: f, color, rotate });
        });
      }
    }
  }
  if (!flatten) linkFields(out, copied);
  return out.save();
}
