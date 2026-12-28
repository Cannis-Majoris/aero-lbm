/**
 * High-performance Canvas 2D wind tunnel renderer for aero-lbm.
 *
 * Uses an offscreen lattice-sized ImageData backed by Uint32Array with precomputed
 * 256-entry matte lookup tables for zero-allocation 60 FPS field rendering, plus a
 * DPR-scaled overlay for coordinate ticks, Lagrangian smoke tracers, and cursor probe.
 */

const TRACER_COUNT = 720;
const RAKE_NOZZLES = 12;

function isLittleEndian() {
  const buf = new ArrayBuffer(4);
  const u32 = new Uint32Array(buf);
  const u8 = new Uint8Array(buf);
  u32[0] = 0x0a0b0c0d;
  return u8[0] === 0x0d;
}

const LITTLE_ENDIAN = isLittleEndian();

function packRGBA(r, g, b, a = 255) {
  if (LITTLE_ENDIAN) {
    return ((a & 0xff) << 24) | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff);
  }
  return ((r & 0xff) << 24) | ((g & 0xff) << 16) | ((b & 0xff) << 8) | (a & 0xff);
}

function buildRampLUT(stops) {
  const lut = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let lo = stops[0];
    let hi = stops[stops.length - 1];
    for (let s = 0; s < stops.length - 1; s++) {
      if (t >= stops[s][0] && t <= stops[s + 1][0]) {
        lo = stops[s];
        hi = stops[s + 1];
        break;
      }
    }
    const span = hi[0] - lo[0];
    const u = span > 0 ? (t - lo[0]) / span : 0;
    const r = Math.round(lo[1] + (hi[1] - lo[1]) * u);
    const g = Math.round(lo[2] + (hi[2] - lo[2]) * u);
    const b = Math.round(lo[3] + (hi[3] - lo[3]) * u);
    lut[i] = packRGBA(r, g, b, 255);
  }
  return lut;
}

// Strict matte scientific palettes (zero neon, zero navy/slate/cyan/violet)
const LUT_VORTICITY = buildRampLUT([
  [0.0, 239, 83, 80],   // #EF5350 strong clockwise
  [0.25, 165, 58, 56],  // muted red
  [0.5, 18, 18, 18],    // #121212 zero vorticity
  [0.75, 38, 166, 154], // #26A69A counter-clockwise
  [1.0, 234, 234, 234], // #EAEAEA peak counter-clockwise
]);

const LUT_VELOCITY = buildRampLUT([
  [0.0, 18, 18, 18],    // #121212 stagnant
  [0.28, 56, 56, 56],   // #383838 graphite
  [0.58, 140, 101, 27], // #8C651B muted ochre
  [0.82, 217, 155, 38], // #D99B26 technical amber
  [1.0, 242, 242, 242], // #F2F2F2 peak jet
]);

const LUT_PRESSURE = buildRampLUT([
  [0.0, 38, 166, 154],  // #26A69A low pressure / suction
  [0.28, 28, 86, 80],   // muted teal
  [0.5, 18, 18, 18],    // #121212 ambient rho = 1.0
  [0.76, 217, 155, 38], // #D99B26 moderate compression
  [1.0, 239, 83, 80],   // #EF5350 stagnation high pressure
]);

const LUT_TRACER_BG = buildRampLUT([
  [0.0, 14, 14, 14],    // #0E0E0E
  [0.5, 24, 24, 24],    // subtle velocity contour
  [1.0, 42, 42, 42],    // #2A2A2A peak
]);

const SOLID_FILL = packRGBA(58, 58, 58, 255);     // #3A3A3A
const SOLID_EDGE = packRGBA(122, 122, 122, 255);  // #7A7A7A

export const FIELD_MODES = {
  vorticity: { label: 'VORTICITY', lut: LUT_VORTICITY, minLabel: '-0.025', midLabel: '0.000', maxLabel: '+0.025' },
  velocity: { label: 'VELOCITY |u|', lut: LUT_VELOCITY, minLabel: '0.00', midLabel: '0.10', maxLabel: '0.20' },
  pressure: { label: 'PRESSURE dp', lut: LUT_PRESSURE, minLabel: '-0.020', midLabel: '0.000', maxLabel: '+0.020' },
  tracers: { label: 'SMOKE TRACERS', lut: LUT_TRACER_BG, minLabel: '0.00', midLabel: '|u|', maxLabel: '0.20' },
};

export class TunnelCanvas {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {HTMLCanvasElement | null} legendCanvas
   * @param {object} callbacks
   * @param {(gx: number, gy: number, isSolid: boolean) => void} callbacks.onBrush
   * @param {(gx: number, gy: number) => void} callbacks.onBrushEnd
   * @param {(gx: number | null, gy: number | null) => void} callbacks.onHover
   */
  constructor(canvas, legendCanvas, { onBrush, onBrushEnd, onHover } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.legendCanvas = legendCanvas;
    this.legendCtx = legendCanvas ? legendCanvas.getContext('2d', { alpha: false }) : null;

    this.onBrush = onBrush || (() => {});
    this.onBrushEnd = onBrushEnd || (() => {});
    this.onHover = onHover || (() => {});

    this.mode = 'vorticity';
    this.tool = 'probe'; // 'probe' | 'draw' | 'erase'
    this.brushRadius = 4;

    this.nx = 0;
    this.ny = 0;
    this.offscreen = document.createElement('canvas');
    this.offCtx = this.offscreen.getContext('2d', { alpha: false });
    this.imageData = null;
    this.pixels = null;

    // Display layout state in CSS pixels
    this.cssWidth = 0;
    this.cssHeight = 0;
    this.dpr = 1;
    this.drawRect = { x: 0, y: 0, w: 1, h: 1 };

    // Pointer state
    this.hoverCell = null;
    this.isPointerDown = false;
    this.activeDrawSolid = true;
    this.lastBrushCell = null;

    // Lagrangian smoke tracer pool (zero GC during animation)
    this.pX = new Float32Array(TRACER_COUNT);
    this.pY = new Float32Array(TRACER_COUNT);
    this.pPrevX = new Float32Array(TRACER_COUNT);
    this.pPrevY = new Float32Array(TRACER_COUNT);
    this.pAge = new Uint16Array(TRACER_COUNT);
    this.pMaxAge = new Uint16Array(TRACER_COUNT);
    this.pAccent = new Uint8Array(TRACER_COUNT);

    this._handlePointerDown = this._handlePointerDown.bind(this);
    this._handlePointerMove = this._handlePointerMove.bind(this);
    this._handlePointerUp = this._handlePointerUp.bind(this);
    this._handlePointerLeave = this._handlePointerLeave.bind(this);
    this._handleContextMenu = (e) => e.preventDefault();

    this.canvas.addEventListener('pointerdown', this._handlePointerDown);
    this.canvas.addEventListener('pointermove', this._handlePointerMove);
    this.canvas.addEventListener('pointerup', this._handlePointerUp);
    this.canvas.addEventListener('pointercancel', this._handlePointerUp);
    this.canvas.addEventListener('pointerleave', this._handlePointerLeave);
    this.canvas.addEventListener('contextmenu', this._handleContextMenu);

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(this.canvas.parentElement || this.canvas);

    this.resize();
    this.drawLegend();
  }

  destroy() {
    this._resizeObserver.disconnect();
    this.canvas.removeEventListener('pointerdown', this._handlePointerDown);
    this.canvas.removeEventListener('pointermove', this._handlePointerMove);
    this.canvas.removeEventListener('pointerup', this._handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this._handlePointerUp);
    this.canvas.removeEventListener('pointerleave', this._handlePointerLeave);
    this.canvas.removeEventListener('contextmenu', this._handleContextMenu);
  }

  configureLattice(nx, ny) {
    if (this.nx === nx && this.ny === ny && this.pixels) {
      return;
    }
    this.nx = nx;
    this.ny = ny;
    this.offscreen.width = nx;
    this.offscreen.height = ny;
    this.imageData = this.offCtx.createImageData(nx, ny);
    this.pixels = new Uint32Array(this.imageData.data.buffer);
    this._computeDrawRect();
    this.resetTracers();
  }

  setMode(mode) {
    if (FIELD_MODES[mode]) {
      this.mode = mode;
      this.drawLegend();
    }
  }

  setTool(tool) {
    this.tool = tool;
    this.canvas.style.cursor = tool === 'probe' ? 'crosshair' : 'none';
  }

  setBrushRadius(r) {
    this.brushRadius = Math.max(1, Math.min(14, r));
  }

  resetTracers() {
    const nx = this.nx || 240;
    const ny = this.ny || 100;
    for (let i = 0; i < TRACER_COUNT; i++) {
      this._respawnTracer(i, nx, ny, true);
    }
  }

  _respawnTracer(i, nx, ny, spreadX = false) {
    const rake = i % RAKE_NOZZLES;
    const yBase = ((rake + 0.5) / RAKE_NOZZLES) * (ny - 4) + 2;
    const jitterY = (Math.random() - 0.5) * 1.4;
    const x = spreadX ? 1.5 + Math.random() * (nx - 6) : 1.2 + Math.random() * 1.5;
    const y = Math.max(1.5, Math.min(ny - 2.5, yBase + jitterY));
    this.pX[i] = x;
    this.pY[i] = y;
    this.pPrevX[i] = x;
    this.pPrevY[i] = y;
    this.pAge[i] = 0;
    this.pMaxAge[i] = 160 + Math.floor(Math.random() * 240);
    this.pAccent[i] = rake % 3 === 1 ? 1 : 0;
  }

  advectTracers(solver, substeps) {
    const nx = solver.nx;
    const ny = solver.ny;
    const ux = solver.ux;
    const uy = solver.uy;
    const solid = solver.solid;
    const dt = Math.max(1, substeps) * 1.15;

    for (let i = 0; i < TRACER_COUNT; i++) {
      let x = this.pX[i];
      let y = this.pY[i];
      this.pPrevX[i] = x;
      this.pPrevY[i] = y;

      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      if (x0 < 0 || x0 >= nx - 1 || y0 < 0 || y0 >= ny - 1) {
        this._respawnTracer(i, nx, ny, false);
        continue;
      }

      const tx = x - x0;
      const ty = y - y0;
      const i00 = y0 * nx + x0;
      const i10 = i00 + 1;
      const i01 = i00 + nx;
      const i11 = i01 + 1;

      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;

      const vx = ux[i00] * w00 + ux[i10] * w10 + ux[i01] * w01 + ux[i11] * w11;
      const vy = uy[i00] * w00 + uy[i10] * w10 + uy[i01] * w01 + uy[i11] * w11;

      x += vx * dt;
      y += vy * dt;

      const ix = Math.round(x);
      const iy = Math.round(y);
      const age = this.pAge[i] + 1;

      if (
        age >= this.pMaxAge[i] ||
        x < 0.5 ||
        x >= nx - 1.5 ||
        y < 0.5 ||
        y >= ny - 1.5 ||
        solid[iy * nx + ix]
      ) {
        this._respawnTracer(i, nx, ny, false);
      } else {
        this.pX[i] = x;
        this.pY[i] = y;
        this.pAge[i] = age;
      }
    }
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = Math.max(100, Math.floor(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    this.cssWidth = w;
    this.cssHeight = h;
    this.dpr = dpr;

    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this._computeDrawRect();
    this.drawLegend();
  }

  _computeDrawRect() {
    const padLeft = 36;
    const padRight = 14;
    const padTop = 12;
    const padBottom = 24;
    const availW = Math.max(40, this.cssWidth - padLeft - padRight);
    const availH = Math.max(40, this.cssHeight - padTop - padBottom);
    const aspect = this.nx > 0 && this.ny > 0 ? this.nx / this.ny : 2.4;

    let w = availW;
    let h = w / aspect;
    if (h > availH) {
      h = availH;
      w = h * aspect;
    }
    const x = padLeft + Math.floor((availW - w) * 0.5);
    const y = padTop + Math.floor((availH - h) * 0.5);
    this.drawRect = { x, y, w, h };
  }

  drawLegend() {
    const c = this.legendCanvas;
    const ctx = this.legendCtx;
    if (!c || !ctx) return;

    const w = c.width;
    const h = c.height;
    const lut = FIELD_MODES[this.mode].lut;
    const img = ctx.createImageData(w, h);
    const buf = new Uint32Array(img.data.buffer);
    for (let x = 0; x < w; x++) {
      const idx = Math.min(255, Math.floor((x / Math.max(1, w - 1)) * 255));
      const color = lut[idx];
      for (let y = 0; y < h; y++) {
        buf[y * w + x] = color;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  _eventToLattice(event) {
    const rect = this.canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    const dr = this.drawRect;
    if (px < dr.x || px > dr.x + dr.w || py < dr.y || py > dr.y + dr.h) {
      return null;
    }
    const gx = ((px - dr.x) / dr.w) * (this.nx - 1);
    const gy = ((py - dr.y) / dr.h) * (this.ny - 1);
    return {
      x: Math.max(0, Math.min(this.nx - 1, gx)),
      y: Math.max(0, Math.min(this.ny - 1, gy)),
    };
  }

  _strokeSegment(a, b, isSolid) {
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(1, Math.ceil(dist * 1.2));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const gx = a.x + (b.x - a.x) * t;
      const gy = a.y + (b.y - a.y) * t;
      this.onBrush(gx, gy, isSolid);
    }
  }

  _handlePointerDown(e) {
    const cell = this._eventToLattice(e);
    if (!cell) return;
    this.hoverCell = cell;
    this.onHover(cell.x, cell.y);

    const rightClick = e.button === 2;
    if (this.tool === 'draw' || this.tool === 'erase' || rightClick) {
      this.isPointerDown = true;
      this.activeDrawSolid = rightClick ? false : this.tool === 'draw';
      this.lastBrushCell = cell;
      this.canvas.setPointerCapture(e.pointerId);
      this.onBrush(cell.x, cell.y, this.activeDrawSolid);
    }
  }

  _handlePointerMove(e) {
    const cell = this._eventToLattice(e);
    this.hoverCell = cell;
    if (cell) {
      this.onHover(cell.x, cell.y);
      if (this.isPointerDown && this.lastBrushCell) {
        this._strokeSegment(this.lastBrushCell, cell, this.activeDrawSolid);
        this.lastBrushCell = cell;
      }
    } else {
      this.onHover(null, null);
    }
  }

  _handlePointerUp(e) {
    if (this.isPointerDown) {
      this.isPointerDown = false;
      this.lastBrushCell = null;
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
      this.onBrushEnd();
    }
  }

  _handlePointerLeave() {
    if (!this.isPointerDown) {
      this.hoverCell = null;
      this.onHover(null, null);
    }
  }

  /**
   * Render current field state, solid boundaries, optional smoke tracers, axes, and cursor probe.
   */
  render(solver) {
    if (!this.pixels || this.nx !== solver.nx || this.ny !== solver.ny) {
      this.configureLattice(solver.nx, solver.ny);
    }

    const nx = solver.nx;
    const ny = solver.ny;
    const solid = solver.solid;
    const pixels = this.pixels;
    const mode = this.mode;
    const uScale = Math.max(0.08, solver.u0 * 2.1);

    if (mode === 'vorticity') {
      const vort = solver.vorticity;
      const scale = 127.5 / 0.025;
      for (let y = 0; y < ny; y++) {
        const row = y * nx;
        for (let x = 0; x < nx; x++) {
          const idx = row + x;
          if (solid[idx]) {
            const isEdge =
              (x > 0 && !solid[idx - 1]) ||
              (x < nx - 1 && !solid[idx + 1]) ||
              (y > 0 && !solid[idx - nx]) ||
              (y < ny - 1 && !solid[idx + nx]);
            pixels[idx] = isEdge ? SOLID_EDGE : SOLID_FILL;
          } else {
            let v = vort[idx] * scale;
            // Subtle soft compression preserves crisp vortex cores without flat clipping
            v = Math.tanh(v / 100) * 127.5 + 127.5;
            const li = v < 0 ? 0 : v > 255 ? 255 : v | 0;
            pixels[idx] = LUT_VORTICITY[li];
          }
        }
      }
    } else if (mode === 'velocity' || mode === 'tracers') {
      const ux = solver.ux;
      const uy = solver.uy;
      const lut = mode === 'tracers' ? LUT_TRACER_BG : LUT_VELOCITY;
      const invScale = 255 / uScale;
      for (let y = 0; y < ny; y++) {
        const row = y * nx;
        for (let x = 0; x < nx; x++) {
          const idx = row + x;
          if (solid[idx]) {
            const isEdge =
              (x > 0 && !solid[idx - 1]) ||
              (x < nx - 1 && !solid[idx + 1]) ||
              (y > 0 && !solid[idx - nx]) ||
              (y < ny - 1 && !solid[idx + nx]);
            pixels[idx] = isEdge ? SOLID_EDGE : SOLID_FILL;
          } else {
            const mag = Math.hypot(ux[idx], uy[idx]);
            const li = Math.min(255, Math.max(0, (mag * invScale) | 0));
            pixels[idx] = lut[li];
          }
        }
      }
    } else if (mode === 'pressure') {
      const rho = solver.rho;
      const invScale = 127.5 / 0.02;
      for (let y = 0; y < ny; y++) {
        const row = y * nx;
        for (let x = 0; x < nx; x++) {
          const idx = row + x;
          if (solid[idx]) {
            const isEdge =
              (x > 0 && !solid[idx - 1]) ||
              (x < nx - 1 && !solid[idx + 1]) ||
              (y > 0 && !solid[idx - nx]) ||
              (y < ny - 1 && !solid[idx + nx]);
            pixels[idx] = isEdge ? SOLID_EDGE : SOLID_FILL;
          } else {
            const dp = rho[idx] - 1.0;
            const v = Math.tanh((dp * invScale) / 96) * 127.5 + 127.5;
            const li = v < 0 ? 0 : v > 255 ? 255 : v | 0;
            pixels[idx] = LUT_PRESSURE[li];
          }
        }
      }
    }

    this.offCtx.putImageData(this.imageData, 0, 0);

    const ctx = this.ctx;
    const dpr = this.dpr;
    const dr = this.drawRect;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Matte neutral stage background (#0E0E0E)
    ctx.fillStyle = '#0E0E0E';
    ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);

    // Blit fluid field
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.offscreen, dr.x, dr.y, dr.w, dr.h);

    // Draw Lagrangian smoke tracer streaks in tracers mode
    if (mode === 'tracers') {
      const sx = dr.w / nx;
      const sy = dr.h / ny;
      ctx.save();
      ctx.beginPath();
      ctx.rect(dr.x, dr.y, dr.w, dr.h);
      ctx.clip();

      ctx.lineWidth = 1.1;
      ctx.strokeStyle = 'rgba(234, 234, 234, 0.78)';
      ctx.beginPath();
      for (let i = 0; i < TRACER_COUNT; i++) {
        if (this.pAccent[i]) continue;
        const x0 = dr.x + this.pPrevX[i] * sx;
        const y0 = dr.y + this.pPrevY[i] * sy;
        const x1 = dr.x + this.pX[i] * sx;
        const y1 = dr.y + this.pY[i] * sy;
        if (Math.abs(x1 - x0) > 12 || Math.abs(y1 - y0) > 12) continue;
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
      }
      ctx.stroke();

      ctx.strokeStyle = 'rgba(217, 155, 38, 0.85)';
      ctx.beginPath();
      for (let i = 0; i < TRACER_COUNT; i++) {
        if (!this.pAccent[i]) continue;
        const x0 = dr.x + this.pPrevX[i] * sx;
        const y0 = dr.y + this.pPrevY[i] * sy;
        const x1 = dr.x + this.pX[i] * sx;
        const y1 = dr.y + this.pY[i] * sy;
        if (Math.abs(x1 - x0) > 12 || Math.abs(y1 - y0) > 12) continue;
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Tunnel frame border & inlet/outlet markers
    ctx.strokeStyle = '#262626';
    ctx.lineWidth = 1;
    ctx.strokeRect(dr.x + 0.5, dr.y + 0.5, dr.w - 1, dr.h - 1);

    // Subtle inlet indicator bar on west boundary
    ctx.fillStyle = '#D99B26';
    ctx.fillRect(dr.x - 2, dr.y + 1, 2, dr.h - 2);

    // Coordinate axes ticks
    ctx.fillStyle = '#595959';
    ctx.font = '10px "JetBrains Mono", "SF Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xTicks = 6;
    for (let t = 0; t <= xTicks; t++) {
      const frac = t / xTicks;
      const tx = dr.x + frac * dr.w;
      const val = Math.round(frac * nx);
      ctx.fillStyle = '#262626';
      ctx.fillRect(Math.round(tx), dr.y + dr.h, 1, 4);
      ctx.fillStyle = '#595959';
      ctx.fillText(String(val), tx, dr.y + dr.h + 6);
    }

    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const yTicks = 4;
    for (let t = 0; t <= yTicks; t++) {
      const frac = t / yTicks;
      const ty = dr.y + frac * dr.h;
      const val = Math.round((1 - frac) * ny);
      ctx.fillStyle = '#262626';
      ctx.fillRect(dr.x - 4, Math.round(ty), 4, 1);
      ctx.fillStyle = '#595959';
      ctx.fillText(String(val), dr.x - 7, ty);
    }

    // Subtle inlet / outlet tags
    ctx.font = '9px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#8A8A8A';
    ctx.fillText('INLET (ZOU-HE)', dr.x + 6, dr.y + dr.h - 5);
    ctx.textAlign = 'right';
    ctx.fillText('OUTLET (OPEN)', dr.x + dr.w - 6, dr.y + dr.h - 5);

    // Cursor probe crosshair or brush preview
    if (this.hoverCell) {
      const cx = dr.x + (this.hoverCell.x / (nx - 1)) * dr.w;
      const cy = dr.y + (this.hoverCell.y / (ny - 1)) * dr.h;

      if (this.tool === 'draw' || this.tool === 'erase') {
        const rx = (this.brushRadius / nx) * dr.w;
        const ry = (this.brushRadius / ny) * dr.h;
        ctx.strokeStyle = this.tool === 'draw' ? '#EAEAEA' : '#EF5350';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.ellipse(cx, cy, Math.max(2, rx), Math.max(2, ry), 0, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        ctx.strokeStyle = 'rgba(217, 155, 38, 0.7)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx - 8, cy);
        ctx.lineTo(cx + 8, cy);
        ctx.moveTo(cx, cy - 8);
        ctx.lineTo(cx, cy + 8);
        ctx.stroke();
        ctx.fillStyle = '#D99B26';
        ctx.fillRect(cx - 1.5, cy - 1.5, 3, 3);
      }
    }
  }
}
