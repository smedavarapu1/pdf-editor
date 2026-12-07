// Signature dialog: draw with mouse/finger or type a name in a script font.
// Returns a trimmed transparent PNG. Recent signatures are kept in this
// browser's localStorage only.

const STORE = 'pdfedit.signatures';
const FONTS = ['"Segoe Script", cursive', '"Brush Script MT", cursive', '"Lucida Handwriting", cursive', '"Ink Free", cursive'];

const saved = () => {
  try {
    return JSON.parse(localStorage.getItem(STORE)) || [];
  } catch {
    return [];
  }
};

function remember(dataUrl) {
  const list = [dataUrl, ...saved().filter((d) => d !== dataUrl)].slice(0, 4);
  try {
    localStorage.setItem(STORE, JSON.stringify(list));
  } catch {
    /* storage full: not important */
  }
}

/** Crop a canvas to its non-transparent pixels, with a little padding. */
function trim(canvas) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const data = ctx.getImageData(0, 0, width, height).data;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const pad = 6;
  x0 = Math.max(0, x0 - pad);
  y0 = Math.max(0, y0 - pad);
  x1 = Math.min(width - 1, x1 + pad);
  y1 = Math.min(height - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext('2d').drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

export function openSignatureDialog() {
  const dlg = document.getElementById('sigDialog');
  const pad = dlg.querySelector('#sigPad');
  const typed = dlg.querySelector('#sigTyped');
  const fontRow = dlg.querySelector('#sigFonts');
  const savedRow = dlg.querySelector('#sigSaved');
  const ctx = pad.getContext('2d');
  let mode = 'draw';
  let color = '#0b1f5c';
  let font = FONTS[0];
  let drawn = false;

  // Canvas at 2x for crisp strokes.
  pad.width = pad.clientWidth * 2 || 1120;
  pad.height = pad.clientHeight * 2 || 400;
  ctx.clearRect(0, 0, pad.width, pad.height);
  typed.value = '';

  const setMode = (m) => {
    mode = m;
    dlg.querySelectorAll('[data-sigmode]').forEach((b) => b.classList.toggle('active', b.dataset.sigmode === m));
    dlg.querySelector('#sigDraw').hidden = m !== 'draw';
    dlg.querySelector('#sigType').hidden = m !== 'type';
    if (m === 'type') typed.focus();
  };

  fontRow.replaceChildren(
    ...FONTS.map((f, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fontchip' + (i === 0 ? ' active' : '');
      b.style.fontFamily = f;
      b.textContent = 'Signature';
      b.onclick = () => {
        font = f;
        fontRow.querySelectorAll('.fontchip').forEach((c) => c.classList.toggle('active', c === b));
        typed.style.fontFamily = f;
      };
      return b;
    }),
  );
  typed.style.fontFamily = font;

  const list = saved();
  savedRow.hidden = !list.length;
  savedRow.querySelector('.chips').replaceChildren(
    ...list.map((d) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'savedsig';
      b.title = 'Use this signature';
      const img = new Image();
      img.src = d;
      b.append(img);
      b.onclick = () => finish(d);
      return b;
    }),
  );

  // Drawing
  let last = null;
  const pos = (e) => {
    const r = pad.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * pad.width, ((e.clientY - r.top) / r.height) * pad.height];
  };
  pad.onpointerdown = (e) => {
    pad.setPointerCapture(e.pointerId);
    last = pos(e);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(last[0], last[1], 2.5, 0, Math.PI * 2);
    ctx.fill();
    drawn = true;
  };
  pad.onpointermove = (e) => {
    if (!last) return;
    const p = pos(e);
    ctx.strokeStyle = color;
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(last[0], last[1]);
    ctx.lineTo(p[0], p[1]);
    ctx.stroke();
    last = p;
  };
  pad.onpointerup = pad.onpointercancel = () => (last = null);

  dlg.querySelectorAll('[data-sigmode]').forEach((b) => (b.onclick = () => setMode(b.dataset.sigmode)));
  dlg.querySelectorAll('[data-sigcolor]').forEach((b) => {
    b.onclick = () => {
      color = b.dataset.sigcolor;
      dlg.querySelectorAll('[data-sigcolor]').forEach((c) => c.classList.toggle('active', c === b));
      typed.style.color = color;
    };
  });
  typed.style.color = color;
  dlg.querySelector('#sigClear').onclick = () => {
    ctx.clearRect(0, 0, pad.width, pad.height);
    drawn = false;
    typed.value = '';
  };

  let resolveFn;
  const finish = (dataUrl) => {
    dlg.close();
    resolveFn(dataUrl);
  };

  dlg.querySelector('#sigCancel').onclick = () => finish(null);
  dlg.onclose = () => resolveFn && resolveFn(null); // Esc key
  dlg.querySelector('#sigInsert').onclick = () => {
    let canvas;
    if (mode === 'draw') {
      if (!drawn) return;
      canvas = trim(pad);
    } else {
      const text = typed.value.trim();
      if (!text) return;
      const c = document.createElement('canvas');
      const size = 120;
      const m = c.getContext('2d');
      m.font = `${size}px ${font}`;
      c.width = Math.ceil(m.measureText(text).width + size);
      c.height = size * 2;
      m.font = `${size}px ${font}`;
      m.fillStyle = color;
      m.textBaseline = 'middle';
      m.fillText(text, size / 2, size);
      canvas = trim(c);
    }
    if (!canvas) return;
    const dataUrl = canvas.toDataURL('image/png');
    remember(dataUrl);
    finish(dataUrl);
  };

  setMode('draw');
  dlg.showModal();
  return new Promise((resolve) => {
    resolveFn = (v) => {
      resolveFn = null;
      resolve(v);
    };
  });
}
