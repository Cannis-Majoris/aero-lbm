/**
 * Real-time DPR-aware oscilloscope for aerodynamic coefficients Cl(t) and Cd(t).
 * Pure matte neutral instrument styling with right-aligned tabular axis ticks.
 */

export class TelemetryCanvas {
  /**
   * @param {HTMLCanvasElement} canvas
   */
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.cssWidth = 0;
    this.cssHeight = 0;
    this.dpr = 1;

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(this.canvas.parentElement || this.canvas);
    this.resize();
  }

  destroy() {
    this._resizeObserver.disconnect();
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = Math.max(60, Math.floor(rect.height));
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
  }

  /**
   * Render Cl(t) in #26A69A and Cd(t) in #EF5350 from the solver ring buffer.
   */
  render(solver) {
    const ctx = this.ctx;
    const w = this.cssWidth;
    const h = this.cssHeight;
    const dpr = this.dpr;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0E0E0E';
    ctx.fillRect(0, 0, w, h);

    const padLeft = 10;
    const padRight = 52;
    const padTop = 10;
    const padBottom = 14;
    const plotW = Math.max(40, w - padLeft - padRight);
    const plotH = Math.max(30, h - padTop - padBottom);

    const count = solver.histCount;
    const cap = solver.historyCapacity;
    const start = (solver.histHead - count + cap) % cap;

    // Auto-scale symmetrically enough to display Cl oscillation and Cd cleanly
    let yMin = -0.6;
    let yMax = 1.6;
    if (count > 0) {
      let dataMin = Infinity;
      let dataMax = -Infinity;
      for (let i = 0; i < count; i++) {
        const idx = (start + i) % cap;
        const cd = solver.histCd[idx];
        const cl = solver.histCl[idx];
        if (Number.isFinite(cd)) {
          if (cd < dataMin) dataMin = cd;
          if (cd > dataMax) dataMax = cd;
        }
        if (Number.isFinite(cl)) {
          if (cl < dataMin) dataMin = cl;
          if (cl > dataMax) dataMax = cl;
        }
      }
      if (Number.isFinite(dataMin) && Number.isFinite(dataMax)) {
        const clampedMin = Math.max(-6, Math.min(-0.25, dataMin));
        const clampedMax = Math.min(6, Math.max(0.8, dataMax));
        const pad = Math.max(0.15, (clampedMax - clampedMin) * 0.14);
        yMin = clampedMin - pad;
        yMax = clampedMax + pad;
      }
    }
    const ySpan = Math.max(0.1, yMax - yMin);
    const toY = (v) => padTop + ((yMax - Math.max(yMin, Math.min(yMax, v))) / ySpan) * plotH;

    // Background graticule
    ctx.strokeStyle = '#1E1E1E';
    ctx.lineWidth = 1;
    const hLines = 4;
    ctx.beginPath();
    for (let i = 0; i <= hLines; i++) {
      const y = Math.round(padTop + (i / hLines) * plotH) + 0.5;
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
    }
    const vLines = 8;
    for (let i = 0; i <= vLines; i++) {
      const x = Math.round(padLeft + (i / vLines) * plotW) + 0.5;
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
    }
    ctx.stroke();

    // Zero reference hairline
    if (yMin < 0 && yMax > 0) {
      const zY = Math.round(toY(0)) + 0.5;
      ctx.strokeStyle = '#383838';
      ctx.beginPath();
      ctx.moveTo(padLeft, zY);
      ctx.lineTo(padLeft + plotW, zY);
      ctx.stroke();
    }

    // Right-aligned Y-axis labels
    ctx.fillStyle = '#8A8A8A';
    ctx.font = '10px "JetBrains Mono", "SF Mono", Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= hLines; i++) {
      const frac = i / hLines;
      const val = yMax - frac * ySpan;
      const y = padTop + frac * plotH;
      ctx.fillText(val.toFixed(2), padLeft + plotW + 6, y);
    }

    // Plot curves
    if (count > 1) {
      const xScale = plotW / Math.max(1, cap - 1);
      const xOffset = padLeft + (cap - count) * xScale;

      // Cl curve (#26A69A)
      ctx.strokeStyle = '#26A69A';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const idx = (start + i) % cap;
        const x = xOffset + i * xScale;
        const y = toY(solver.histCl[idx]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Cd curve (#EF5350)
      ctx.strokeStyle = '#EF5350';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const idx = (start + i) % cap;
        const x = xOffset + i * xScale;
        const y = toY(solver.histCd[idx]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Live value markers on right edge
      const lastX = padLeft + plotW;
      const clY = toY(solver.cl);
      const cdY = toY(solver.cd);
      ctx.fillStyle = '#26A69A';
      ctx.fillRect(lastX - 2, clY - 2, 4, 4);
      ctx.fillStyle = '#EF5350';
      ctx.fillRect(lastX - 2, cdY - 2, 4, 4);
    } else {
      ctx.fillStyle = '#595959';
      ctx.font = '10px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('ACCUMULATING AERODYNAMIC TELEMETRY...', padLeft + plotW * 0.5, padTop + plotH * 0.5);
    }

    // Plot border
    ctx.strokeStyle = '#262626';
    ctx.lineWidth = 1;
    ctx.strokeRect(padLeft + 0.5, padTop + 0.5, plotW - 1, plotH - 1);
  }
}
