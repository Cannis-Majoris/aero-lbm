import test from 'node:test';
import assert from 'node:assert/strict';

import { LBMSolver, MIN_TAU } from '../src/physics/lbmSolver.js';
import { buildGeometry, PRESETS } from '../src/physics/geometries.js';

function assertAllFinite(solver) {
  for (let i = 0; i < solver.size; i++) {
    assert.ok(Number.isFinite(solver.rho[i]), `Non-finite rho at cell ${i}`);
    assert.ok(Number.isFinite(solver.ux[i]), `Non-finite ux at cell ${i}`);
    assert.ok(Number.isFinite(solver.uy[i]), `Non-finite uy at cell ${i}`);
    assert.ok(Number.isFinite(solver.vorticity[i]), `Non-finite vorticity at cell ${i}`);
  }
}

test('exact total mass conservation in periodic mode with cylinder obstacle', () => {
  const nx = 80;
  const ny = 40;
  const solver = new LBMSolver({ nx, ny, u0: 0.08, nu: 0.03, boundaryMode: 'periodic' });
  const geom = buildGeometry('cylinder', nx, ny);
  solver.setSolidMask(geom.solid, geom.charLength, true);

  const initialMass = solver.getTotalMass();
  for (let step = 0; step < 200; step++) {
    const res = solver.step();
    assert.equal(res.reset, false, `Unexpected auto-reset at step ${step}`);
  }
  const finalMass = solver.getTotalMass();
  const relErr = Math.abs(finalMass - initialMass) / initialMass;

  assert.ok(relErr < 1e-11, `Expected relative mass error < 1e-11, got ${relErr}`);
  assertAllFinite(solver);
});

test('quiescent equilibrium at u0 = 0 remains stationary without divergence', () => {
  const nx = 80;
  const ny = 40;
  const solver = new LBMSolver({ nx, ny, u0: 0.0, nu: 0.02, boundaryMode: 'tunnel' });
  const geom = buildGeometry('cylinder', nx, ny);
  solver.setSolidMask(geom.solid, geom.charLength, true);

  for (let step = 0; step < 200; step++) {
    const res = solver.step();
    assert.equal(res.reset, false, `Unexpected reset at step ${step}`);
  }

  let maxDrho = 0;
  let maxSpeed = 0;
  for (let i = 0; i < solver.size; i++) {
    if (solver.solid[i]) continue;
    maxDrho = Math.max(maxDrho, Math.abs(solver.rho[i] - 1.0));
    maxSpeed = Math.max(maxSpeed, Math.hypot(solver.ux[i], solver.uy[i]));
  }

  assert.ok(maxDrho < 1e-12, `Density drifted by ${maxDrho}`);
  assert.ok(maxSpeed < 1e-12, `Velocity drifted by ${maxSpeed}`);
  assert.equal(solver.cd, 0);
  assert.equal(solver.cl, 0);
});

test('500-iteration stability around cylinder in 240x100 wind tunnel with zero NaNs', () => {
  const nx = 240;
  const ny = 100;
  const solver = new LBMSolver({ nx, ny, u0: 0.1, nu: 0.013, boundaryMode: 'tunnel' });
  const geom = buildGeometry('cylinder', nx, ny);
  solver.setSolidMask(geom.solid, geom.charLength, true);

  for (let step = 0; step < 500; step++) {
    const res = solver.step();
    assert.equal(res.reset, false, `Unexpected numerical reset at step ${step}`);
  }
  solver.computeVorticity();

  assert.equal(solver.resetCount, 0);
  assertAllFinite(solver);

  let minRho = Infinity;
  let maxRho = -Infinity;
  let maxAbsVort = 0;
  for (let i = 0; i < solver.size; i++) {
    if (solver.solid[i]) continue;
    if (solver.rho[i] < minRho) minRho = solver.rho[i];
    if (solver.rho[i] > maxRho) maxRho = solver.rho[i];
    const av = Math.abs(solver.vorticity[i]);
    if (av > maxAbsVort) maxAbsVort = av;
  }

  assert.ok(minRho > 0.5 && maxRho < 1.5, `Density out of physical bounds: [${minRho}, ${maxRho}]`);
  assert.ok(Number.isFinite(solver.cd) && solver.cd > 0.2, `Expected positive drag Cd > 0.2, got ${solver.cd}`);
  assert.ok(Number.isFinite(solver.cl), `Expected finite Cl, got ${solver.cl}`);
  assert.ok(maxAbsVort > 0.005, `Expected active vortex wake, max |vorticity| = ${maxAbsVort}`);
});

test('numerical safety guards enforce tau > 0.53 and recover cleanly from NaN injection', () => {
  const solver = new LBMSolver({ nx: 60, ny: 30, u0: 0.1, nu: 0.0001 });
  assert.ok(solver.tau >= MIN_TAU, `tau ${solver.tau} below MIN_TAU ${MIN_TAU}`);
  assert.ok(solver.tau > 0.53, `tau ${solver.tau} must be strictly > 0.53`);

  // Inject NaN into a fluid cell and confirm auto-reset recovers cleanly
  const targetIdx = 15 * 60 + 30;
  solver.f[0][targetIdx] = Number.NaN;
  const res = solver.step();
  assert.equal(res.reset, true, 'Expected anti-NaN guard to trigger reset');
  assert.equal(solver.resetCount, 1);
  assertAllFinite(solver);
  assert.equal(solver.stepCount, 0);
});

test('all obstacle presets build cleanly and NACA 2412 at +10 deg generates positive lift', () => {
  const nx = 160;
  const ny = 80;
  for (const preset of PRESETS) {
    const geom = buildGeometry(preset.id, nx, ny, preset.defaultAngle);
    assert.equal(geom.solid.length, nx * ny);
    assert.ok(geom.obstacleCount > 20, `Preset ${preset.id} produced too few solid cells`);
    assert.ok(geom.charLength > 0, `Preset ${preset.id} missing charLength`);
  }

  const solver = new LBMSolver({ nx, ny, u0: 0.1, nu: 0.02, boundaryMode: 'tunnel' });
  const airfoil = buildGeometry('naca2412', nx, ny, 10);
  solver.setSolidMask(airfoil.solid, airfoil.charLength, true);

  let sumCl = 0;
  let sumCd = 0;
  let samples = 0;
  for (let step = 1; step <= 600; step++) {
    const res = solver.step();
    assert.equal(res.reset, false);
    if (step > 400) {
      sumCl += solver.cl;
      sumCd += solver.cd;
      samples++;
    }
  }
  const avgCl = sumCl / samples;
  const avgCd = sumCd / samples;
  assert.ok(avgCl > 0.2, `Expected positive mean lift for NACA 2412 at +10 deg, got Cl = ${avgCl}`);
  assert.ok(avgCd > 0.1, `Expected positive mean drag for NACA 2412 at +10 deg, got Cd = ${avgCd}`);
});
