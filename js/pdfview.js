// Thin wrapper around pdf.js: loading documents and rendering pages to canvas.
import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';

const base = new URL('../vendor/pdfjs/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';

export function loadPdfjs(bytes) {
  return new Promise((resolve, reject) => {
    // pdf.js transfers the buffer to its worker, so give it a copy.
    const task = pdfjsLib.getDocument({
      data: bytes.slice(),
      cMapUrl: base + 'cmaps/',
      cMapPacked: true,
      standardFontDataUrl: base + 'standard_fonts/',
      wasmUrl: base + 'wasm/',
      isEvalSupported: false,
    });
    task.onPassword = () => {
      reject(new Error('password'));
      task.destroy();
    };
    task.promise.then(resolve, reject);
  });
}

// Render at most two pages at a time so a big document doesn't lock up.
const queue = [];
let active = 0;

export function enqueue(fn) {
  return new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

function pump() {
  while (active < 2 && queue.length) {
    const { fn, resolve, reject } = queue.shift();
    active++;
    fn()
      .then(resolve, reject)
      .finally(() => {
        active--;
        pump();
      });
  }
}

/**
 * Render one page into a fresh canvas, `scale` CSS px per PDF point.
 * With `forms`, fillable fields are left out (the app draws its own controls).
 */
export async function renderToCanvas(doc, index, rotation, scale, { forms = false } = {}) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const page = await doc.getPage(index + 1);
  const vp = page.getViewport({ scale: scale * dpr, rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  await page.render({
    canvas,
    canvasContext: canvas.getContext('2d'),
    viewport: vp,
    annotationMode: forms ? pdfjsLib.AnnotationMode.ENABLE_FORMS : pdfjsLib.AnnotationMode.ENABLE,
  }).promise;
  return canvas;
}

/** pdf.js viewport at scale 1, used to convert display points to PDF space. */
export async function viewportFor(doc, index, rotation, scale = 1) {
  const page = await doc.getPage(index + 1);
  return page.getViewport({ scale, rotation });
}
