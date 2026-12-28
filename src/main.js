/**
 * aero-lbm application controller.
 * Wires the D2Q9 BGK solver, preset geometries, Canvas 2D renderers, and controls.
 */

import { LBMSolver } from './physics/lbmSolver.js';
import { buildGeometry, PRESETS } from './physics/geometries.js';
import { TunnelCanvas, FIELD_MODES } from './ui/tunnelCanvas.js';
import { TelemetryCanvas } from './ui/telemetryCanvas.js';

const GRID_CONFIGS = {
  '240x100': { nx: 240, ny: 100 },
  '320x130': { nx: 320, ny: 130 },
};

const state = {
  gridKey: '240x100',
  presetId: 'cylinder',
  angleDeg: 0,
  u0: 0.1,
  nu: 0.013,
  substeps: 10,
  mode: 'vorticity',
  tool: 'probe',
  brushRadius: 4,
  paused: false,
  hoverCell: null,
  guardFlashUntil: 0,
};

// DOM references
const el = {
  statRe: document.getElementById('stat-re'),
  statCd: document.getElementById('stat-cd'),
  statCl: document.getElementById('stat-cl'),
  statTau: document.getElementById('stat-tau'),
  statStep: document.getElementById('stat-step'),
  statFps: document.getElementById('stat-fps'),
  guardBadge: document.getElementById('guard-badge'),
  oscCl: document.getElementById('osc-cl'),
  oscCd: document.getElementById('osc-cd'),

  tunnelModeLabel: document.getElementById('tunnel-mode-label'),
  tunnelGridLabel: document.getElementById('tunnel-grid-label'),
  legendMin: document.getElementById('legend-min'),
  legendMax: document.getElementById('legend-max'),

  btnPause: document.getElementById('btn-pause'),
  btnStep: document.getElementById('btn-step'),
  btnClear: document.getElementById('btn-clear'),
  btnReset: document.getElementById('btn-reset'),

  sliderBrush: document.getElementById('slider-brush'),
  valBrush: document.getElementById('val-brush'),
  sliderU0: document.getElementById('slider-u0'),
  valU0: document.getElementById('val-u0'),
  sliderNu: document.getElementById('slider-nu'),
  valNu: document.getElementById('val-nu'),
  aoaRow: document.getElementById('aoa-row'),
  sliderAoa: document.getElementById('slider-aoa'),
  valAoa: document.getElementById('val-aoa'),
  sliderSubsteps: document.getElementById('slider-substeps'),
  valSubsteps: document.getElementById('val-substeps'),

  probeState: document.getElementById('probe-state'),
  probeX: document.getElementById('probe-x'),
  probeY: document.getElementById('probe-y'),
  probeUx: document.getElementById('probe-ux'),
  probeUy: document.getElementById('probe-uy'),
  probeUmag: document.getElementById('probe-umag'),
  probeVort: document.getElementById('probe-vort'),
  probeDp: document.getElementById('probe-dp'),

  tunnelCanvas: document.getElementById('tunnel-canvas'),
  legendCanvas: document.getElementById('legend-canvas'),
  telemetryCanvas: document.getElementById('telemetry-canvas'),
};

let solver = createSolver(state.gridKey);

const tunnelView = new TunnelCanvas(el.tunnelCanvas, el.legendCanvas, {
  onBrush(gx, gy, isSolid) {
    solver.applyBrush(gx, gy, state.brushRadius, isSolid);
  },
  onBrushEnd() {
    solver.computeVorticity();
  },
  onHover(gx, gy) {
    state.hoverCell = gx === null ? null : { x: gx, y: gy };
    updateProbeReadout();
  },
});

const telemetryView = new TelemetryCanvas(el.telemetryCanvas);

function createSolver(gridKey) {
  const { nx, ny } = GRID_CONFIGS[gridKey];
  const s = new LBMSolver({ nx, ny, u0: state.u0, nu: state.nu, boundaryMode: 'tunnel' });
  const geom = buildGeometry(state.presetId, nx, ny, state.angleDeg);
  s.setSolidMask(geom.solid, geom.charLength, true);
  return s;
}

function getPresetMeta(id) {
  return PRESETS.find((p) => p.id === id) || PRESETS[0];
}

function syncAngleControl() {
  const meta = getPresetMeta(state.presetId);
  el.sliderAoa.disabled = !meta.usesAngle;
  el.aoaRow.classList.toggle('disabled', !meta.usesAngle);
  el.sliderAoa.value = String(state.angleDeg);
  const prefix = state.angleDeg > 0 ? '+' : '';
  el.valAoa.textContent = `${prefix}${state.angleDeg} deg`;
}

function syncLegendLabels() {
  const meta = FIELD_MODES[state.mode];
  el.tunnelModeLabel.textContent = meta.label;
  if (state.mode === 'velocity' || state.mode === 'tracers') {
    const vmax = Math.max(0.08, solver.u0 * 2.1);
    el.legendMin.textContent = '0.00';
    el.legendMax.textContent = vmax.toFixed(2);
  } else {
    el.legendMin.textContent = meta.minLabel;
    el.legendMax.textContent = meta.maxLabel;
  }
}

function applyPreset(presetId, resetAngle = true) {
  state.presetId = presetId;
  const meta = getPresetMeta(presetId);
  if (resetAngle) {
    state.angleDeg = meta.defaultAngle;
  }
  const geom = buildGeometry(presetId, solver.nx, solver.ny, state.angleDeg);
  solver.setSolidMask(geom.solid, geom.charLength, true);
  tunnelView.resetTracers();
  syncAngleControl();
  updateActiveButtons('[data-preset]', 'preset', presetId);
  updateStats();
  tunnelView.render(solver);
  telemetryView.render(solver);
}

function switchGrid(gridKey) {
  if (state.gridKey === gridKey || !GRID_CONFIGS[gridKey]) return;
  state.gridKey = gridKey;
  solver = createSolver(gridKey);
  tunnelView.configureLattice(solver.nx, solver.ny);
  el.tunnelGridLabel.textContent = gridKey;
  updateActiveButtons('[data-grid]', 'grid', gridKey);
  syncLegendLabels();
  updateStats();
  tunnelView.render(solver);
  telemetryView.render(solver);
}

function updateActiveButtons(selector, dataKey, value) {
  document.querySelectorAll(selector).forEach((btn) => {
    btn.classList.toggle('active', btn.dataset[dataKey] === value);
  });
}

function togglePause(forceState) {
  state.paused = typeof forceState === 'boolean' ? forceState : !state.paused;
  el.btnPause.textContent = state.paused ? 'RUN' : 'PAUSE';
  el.btnPause.setAttribute('aria-pressed', String(state.paused));
  el.btnPause.classList.toggle('paused', state.paused);
}

function singleStep() {
  const res = solver.stepMany(1);
  if (res.reset) {
    state.guardFlashUntil = performance.now() + 2200;
  }
  if (state.mode === 'tracers') {
    tunnelView.advectTracers(solver, 1);
  }
  updateStats();
  updateProbeReadout();
  tunnelView.render(solver);
  telemetryView.render(solver);
}

function formatSigned(v, digits = 3) {
  const fixed = Math.abs(v) < 0.5 * Math.pow(10, -digits) ? 0 : v;
  const sign = fixed > 0 ? '+' : '';
  return `${sign}${fixed.toFixed(digits)}`;
}

function updateStats(fpsValue) {
  el.statRe.textContent = Math.round(solver.reynolds).toString();
  el.statCd.textContent = solver.cd.toFixed(3);
  el.statCl.textContent = formatSigned(solver.cl, 3);
  el.statTau.textContent = solver.tau.toFixed(3);
  el.statStep.textContent = solver.stepCount.toString();
  el.oscCd.textContent = solver.cd.toFixed(3);
  el.oscCl.textContent = formatSigned(solver.cl, 3);
  if (typeof fpsValue === 'number') {
    el.statFps.textContent = Math.round(fpsValue).toString();
  }
  const showGuard = performance.now() < state.guardFlashUntil;
  el.guardBadge.hidden = !showGuard;
}

function updateProbeReadout() {
  if (!state.hoverCell) {
    el.probeState.textContent = 'IDLE';
    el.probeX.textContent = '--';
    el.probeY.textContent = '--';
    el.probeUx.textContent = '--';
    el.probeUy.textContent = '--';
    el.probeUmag.textContent = '--';
    el.probeVort.textContent = '--';
    el.probeDp.textContent = '--';
    return;
  }

  const p = solver.getProbe(state.hoverCell.x, state.hoverCell.y);
  el.probeState.textContent = p.solid ? 'SOLID' : 'FLUID';
  el.probeX.textContent = String(p.x);
  el.probeY.textContent = String(solver.ny - 1 - p.y);
  el.probeUx.textContent = p.solid ? '0.0000' : formatSigned(p.ux, 4);
  el.probeUy.textContent = p.solid ? '0.0000' : formatSigned(-p.uy, 4);
  el.probeUmag.textContent = p.solid ? '0.0000' : p.speed.toFixed(4);
  el.probeVort.textContent = p.solid ? '0.0000' : formatSigned(p.vorticity, 4);
  el.probeDp.textContent = p.solid ? '0.00000' : formatSigned(p.dp, 5);
}

// Wire controls
document.querySelectorAll('[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.mode = btn.dataset.mode;
    tunnelView.setMode(state.mode);
    updateActiveButtons('[data-mode]', 'mode', state.mode);
    syncLegendLabels();
    tunnelView.render(solver);
  });
});

document.querySelectorAll('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    applyPreset(btn.dataset.preset, true);
  });
});

document.querySelectorAll('[data-tool]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.tool = btn.dataset.tool;
    tunnelView.setTool(state.tool);
    updateActiveButtons('[data-tool]', 'tool', state.tool);
  });
});

document.querySelectorAll('[data-grid]').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchGrid(btn.dataset.grid);
  });
});

el.btnPause.addEventListener('click', () => togglePause());
el.btnStep.addEventListener('click', () => {
  if (!state.paused) togglePause(true);
  singleStep();
});
el.btnClear.addEventListener('click', () => {
  solver.clearObstacles();
  tunnelView.resetTracers();
  updateStats();
  tunnelView.render(solver);
  telemetryView.render(solver);
});
el.btnReset.addEventListener('click', () => {
  applyPreset(state.presetId, false);
});

el.sliderBrush.addEventListener('input', () => {
  state.brushRadius = Number(el.sliderBrush.value);
  el.valBrush.textContent = `${state.brushRadius} px`;
  tunnelView.setBrushRadius(state.brushRadius);
});

el.sliderU0.addEventListener('input', () => {
  state.u0 = Number(el.sliderU0.value);
  el.valU0.textContent = state.u0.toFixed(3);
  solver.setParameters({ u0: state.u0 });
  syncLegendLabels();
  updateStats();
});

el.sliderNu.addEventListener('input', () => {
  state.nu = Number(el.sliderNu.value);
  el.valNu.textContent = state.nu.toFixed(4);
  solver.setParameters({ nu: state.nu });
  updateStats();
});

el.sliderAoa.addEventListener('input', () => {
  state.angleDeg = Number(el.sliderAoa.value);
  const prefix = state.angleDeg > 0 ? '+' : '';
  el.valAoa.textContent = `${prefix}${state.angleDeg} deg`;
  const geom = buildGeometry(state.presetId, solver.nx, solver.ny, state.angleDeg);
  // Keep flow live while smoothly pitching airfoil/plate
  solver.setSolidMask(geom.solid, geom.charLength, false);
  updateStats();
});

el.sliderSubsteps.addEventListener('input', () => {
  state.substeps = Number(el.sliderSubsteps.value);
  el.valSubsteps.textContent = String(state.substeps);
});

window.addEventListener('keydown', (e) => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
    return;
  }
  if (e.code === 'Space') {
    e.preventDefault();
    togglePause();
  } else if (e.key === 's' || e.key === 'S') {
    if (!state.paused) togglePause(true);
    singleStep();
  } else if (e.key === 'r' || e.key === 'R') {
    applyPreset(state.presetId, false);
  }
});

// Initial configuration
tunnelView.configureLattice(solver.nx, solver.ny);
tunnelView.setMode(state.mode);
tunnelView.setTool(state.tool);
tunnelView.setBrushRadius(state.brushRadius);
syncAngleControl();
syncLegendLabels();
updateStats(0);
tunnelView.render(solver);
telemetryView.render(solver);

// Main animation loop decoupled from fixed solver substeps
let frameCount = 0;
let fpsLastTime = performance.now();
let currentFps = 0;
let lastUiSync = 0;

function animate(now) {
  frameCount++;
  const elapsed = now - fpsLastTime;
  if (elapsed >= 500) {
    currentFps = (frameCount * 1000) / elapsed;
    frameCount = 0;
    fpsLastTime = now;
  }

  if (!state.paused) {
    const res = solver.stepMany(state.substeps);
    if (res.reset) {
      state.guardFlashUntil = now + 2200;
    }
    if (state.mode === 'tracers') {
      tunnelView.advectTracers(solver, state.substeps);
    }
  }

  tunnelView.render(solver);
  telemetryView.render(solver);

  if (now - lastUiSync >= 80) {
    updateStats(currentFps);
    if (state.hoverCell) {
      updateProbeReadout();
    }
    lastUiSync = now;
  }

  requestAnimationFrame(animate);
}

requestAnimationFrame(animate);
