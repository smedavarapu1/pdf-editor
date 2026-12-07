// Builds the output PDF with pdf-lib: copies the chosen pages from their
// source documents, applies rotation, and draws annotations into the pages.
import { PDFDocument, StandardFonts, BlendMode, degrees, rgb } from '../vendor/pdf-lib.esm.min.js';
import { state, totalRot } from './doc.js';
import { viewportFor } from './pdfview.js';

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

/**
 * @param {Array} pages pages from state.pages, in output order
 * @returns {Promise<Uint8Array>}
 */
export async function buildPdf(pages) {
  const out = await PDFDocument.create();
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
    const [page] = await out.copyPages(src.lib, [p.index]);
    out.addPage(page);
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
  return out.save();
}
