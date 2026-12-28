/**
 * D2Q9 BGK Lattice-Boltzmann Fluid Solver for aero-lbm.
 *
 * Implements:
 * - Single-relaxation-time BGK collision operator with tau >= 0.535 guard
 * - Halfway bounce-back on solid obstacles with momentum-exchange forces (Fd, Fl)
 * - Zou-He constant-velocity west inlet and zero-gradient east outlet ('tunnel' mode)
 * - Free-slip specular reflection on top/bottom wind-tunnel walls
 * - Optional fully periodic domain ('periodic' mode) for exact mass-conservation verification
 * - Automatic divergence / NaN detection with clean field reset
 * - Structure-of-Arrays Float64Array buffers with zero per-step heap allocations
 */

import { stampBrush, estimateCharLength } from './geometries.js';

export const CX = new Int8Array([0, 1, 0, -1, 0, 1, -1, -1, 1]);
export const CY = new Int8Array([0, 0, 1, 0, -1, 1, 1, -1, -1]);
export const OPP = new Uint8Array([0, 3, 4, 1, 2, 7, 8, 5, 6]);
// Specular reflection across horizontal walls (y -> -y)
export const SPEC_Y = new Uint8Array([0, 1, 4, 3, 2, 8, 7, 6, 5]);
export const W = new Float64Array([
  4 / 9,
  1 / 9,
  1 / 9,
  1 / 9,
  1 / 9,
  1 / 36,
  1 / 36,
  1 / 36,
  1 / 36,
]);

export const MIN_TAU = 0.535;
export const MAX_TAU = 1.5;
export const MIN_NU = (MIN_TAU - 0.5) / 3;
export const MAX_NU = (MAX_TAU - 0.5) / 3;
export const MAX_U0 = 0.14;

const HISTORY_CAPACITY = 400;

export class LBMSolver {
  /**
   * @param {object} [options]
   * @param {number} [options.nx=240] - Lattice width.
   * @param {number} [options.ny=100] - Lattice height.
   * @param {number} [options.u0=0.10] - Inlet lattice velocity.
   * @param {number} [options.nu=0.013] - Kinematic lattice viscosity.
   * @param {'tunnel'|'periodic'} [options.boundaryMode='tunnel'] - Domain boundary type.
   */
  constructor({ nx = 240, ny = 100, u0 = 0.1, nu = 0.013, boundaryMode = 'tunnel' } = {}) {
    this.nx = nx;
    this.ny = ny;
    this.size = nx * ny;
    this.boundaryMode = boundaryMode;

    // Structure-of-Arrays distribution buffers for cache-friendly streaming
    this.f = new Array(9);
    this.fNext = new Array(9);
    for (let i = 0; i < 9; i++) {
      this.f[i] = new Float64Array(this.size);
      this.fNext[i] = new Float64Array(this.size);
    }

    this.rho = new Float64Array(this.size);
    this.ux = new Float64Array(this.size);
    this.uy = new Float64Array(this.size);
    this.vorticity = new Float64Array(this.size);
    this.solid = new Uint8Array(this.size);

    // Bounded ring buffer for Cd / Cl telemetry oscilloscope
    this.historyCapacity = HISTORY_CAPACITY;
    this.histStep = new Int32Array(HISTORY_CAPACITY);
    this.histCd = new Float32Array(HISTORY_CAPACITY);
    this.histCl = new Float32Array(HISTORY_CAPACITY);
    this.histHead = 0;
    this.histCount = 0;

    this.u0 = 0;
    this.nu = 0;
    this.tau = 0;
    this.omega = 0;
    this.charLength = Math.max(10, Math.round(ny * 0.2));
    this.reynolds = 0;

    this.stepCount = 0;
    this.resetCount = 0;
    this.lastResetStep = -1;

    this.fx = 0;
    this.fy = 0;
    this.prevFx = 0;
    this.prevFy = 0;
    this.cd = 0;
    this.cl = 0;

    this.setParameters({ u0, nu });
    this.resetField();
  }

  /**
   * Update inlet velocity and/or viscosity while enforcing numerical stability bounds.
   */
  setParameters({ u0, nu } = {}) {
    if (typeof u0 === 'number' && Number.isFinite(u0)) {
      this.u0 = Math.max(0, Math.min(MAX_U0, u0));
    }
    if (typeof nu === 'number' && Number.isFinite(nu)) {
      const clampedNu = Math.max(MIN_NU, Math.min(MAX_NU, nu));
      this.tau = Math.max(MIN_TAU, Math.min(MAX_TAU, 3 * clampedNu + 0.5));
      this.nu = (this.tau - 0.5) / 3;
      this.omega = 1 / this.tau;
    }
    this._updateReynolds();
  }

  _updateReynolds() {
    this.reynolds = this.nu > 0 ? (this.u0 * this.charLength) / this.nu : 0;
  }

  _writeEquilibrium(idx, r, vx, vy) {
    const u2 = vx * vx + vy * vy;
    const base = 1 - 1.5 * u2;
    const f = this.f;
    for (let i = 0; i < 9; i++) {
      const cu = CX[i] * vx + CY[i] * vy;
      f[i][idx] = W[i] * r * (base + 3 * cu + 4.5 * cu * cu);
    }
    this.rho[idx] = r;
    this.ux[idx] = vx;
    this.uy[idx] = vy;
  }

  /**
   * Replace the entire solid mask and reinitialize newly exposed cells.
   */
  setSolidMask(mask, charLength, resetFlow = true) {
    if (mask.length !== this.size) {
      throw new Error(`Expected mask length ${this.size}, received ${mask.length}`);
    }
    const prevSolid = this.solid;
    if (typeof charLength === 'number' && charLength > 0) {
      this.charLength = charLength;
    } else {
      this.charLength = estimateCharLength(mask, this.nx, this.ny);
    }
    this._updateReynolds();

    if (resetFlow) {
      prevSolid.set(mask);
      this.resetField();
      return;
    }

    for (let idx = 0; idx < this.size; idx++) {
      const nextVal = mask[idx] ? 1 : 0;
      const oldVal = prevSolid[idx];
      prevSolid[idx] = nextVal;
      if (nextVal) {
        this._writeEquilibrium(idx, 1.0, 0.0, 0.0);
        this.vorticity[idx] = 0;
      } else if (oldVal && !nextVal) {
        this._writeEquilibrium(idx, 1.0, this.u0, 0.0);
      }
    }
  }

  /**
   * Paint or erase a circular obstacle brush directly in the live flow field.
   */
  applyBrush(cx, cy, radius, isSolid) {
    const changed = stampBrush(this.solid, this.nx, this.ny, cx, cy, radius, isSolid);
    if (changed.length === 0) return 0;

    for (let k = 0; k < changed.length; k++) {
      const idx = changed[k];
      if (isSolid) {
        this._writeEquilibrium(idx, 1.0, 0.0, 0.0);
        this.vorticity[idx] = 0;
      } else {
        this._writeEquilibrium(idx, 1.0, this.u0, 0.0);
      }
    }
    this.charLength = estimateCharLength(this.solid, this.nx, this.ny);
    this._updateReynolds();
    return changed.length;
  }

  /**
   * Clear all obstacles and reset the flow field.
   */
  clearObstacles() {
    this.solid.fill(0);
    this.charLength = Math.max(10, Math.round(this.ny * 0.2));
    this._updateReynolds();
    this.resetField();
  }

  /**
   * Reinitialize flow field to uniform equilibrium (rho = 1, ux = u0, uy = 0).
   */
  resetField() {
    const u0 = this.u0;
    const solid = this.solid;
    const f = this.f;
    const fNext = this.fNext;

    for (let idx = 0; idx < this.size; idx++) {
      if (solid[idx]) {
        this._writeEquilibrium(idx, 1.0, 0.0, 0.0);
      } else {
        this._writeEquilibrium(idx, 1.0, u0, 0.0);
      }
      this.vorticity[idx] = 0;
    }
    for (let i = 0; i < 9; i++) {
      fNext[i].set(f[i]);
    }

    this.stepCount = 0;
    this.fx = 0;
    this.fy = 0;
    this.prevFx = 0;
    this.prevFy = 0;
    this.cd = 0;
    this.cl = 0;
    this.histHead = 0;
    this.histCount = 0;
    this._updateReynolds();
  }

  /**
   * Advance the D2Q9 BGK lattice by a single discrete time step.
   * Returns { reset: true } if the anti-NaN guard triggered an auto-reset.
   */
  step() {
    const nx = this.nx;
    const ny = this.ny;
    const size = this.size;
    const omega = this.omega;
    const oneMinusOmega = 1 - omega;
    const u0 = this.u0;
    const solid = this.solid;
    const rho = this.rho;
    const ux = this.ux;
    const uy = this.uy;
    const f = this.f;
    const fNext = this.fNext;
    const f0 = f[0],
      f1 = f[1],
      f2 = f[2],
      f3 = f[3],
      f4 = f[4],
      f5 = f[5],
      f6 = f[6],
      f7 = f[7],
      f8 = f[8];
    const fn0 = fNext[0],
      fn1 = fNext[1],
      fn2 = fNext[2],
      fn3 = fNext[3],
      fn4 = fNext[4],
      fn5 = fNext[5],
      fn6 = fNext[6],
      fn7 = fNext[7],
      fn8 = fNext[8];

    const isPeriodic = this.boundaryMode === 'periodic';
    let fx = 0;
    let fy = 0;

    // 1. BGK Collision + 2. Streaming / Halfway Bounce-Back / Momentum Exchange
    for (let y = 0; y < ny; y++) {
      const row = y * nx;
      for (let x = 0; x < nx; x++) {
        const idx = row + x;
        if (solid[idx]) {
          continue;
        }

        const r = rho[idx];
        const vx = ux[idx];
        const vy = uy[idx];
        const u2 = vx * vx + vy * vy;
        const base = 1 - 1.5 * u2;
        const r49 = (4 / 9) * r;
        const r19 = (1 / 9) * r;
        const r136 = (1 / 36) * r;

        // Post-collision populations (inlined D2Q9 equilibrium for speed)
        const c0 = oneMinusOmega * f0[idx] + omega * r49 * base;

        const c1 = oneMinusOmega * f1[idx] + omega * r19 * (base + 3 * vx + 4.5 * vx * vx);
        const c2 = oneMinusOmega * f2[idx] + omega * r19 * (base + 3 * vy + 4.5 * vy * vy);
        const c3 = oneMinusOmega * f3[idx] + omega * r19 * (base - 3 * vx + 4.5 * vx * vx);
        const c4 = oneMinusOmega * f4[idx] + omega * r19 * (base - 3 * vy + 4.5 * vy * vy);

        const p5 = vx + vy;
        const p6 = -vx + vy;
        const c5 = oneMinusOmega * f5[idx] + omega * r136 * (base + 3 * p5 + 4.5 * p5 * p5);
        const c6 = oneMinusOmega * f6[idx] + omega * r136 * (base + 3 * p6 + 4.5 * p6 * p6);
        const c7 = oneMinusOmega * f7[idx] + omega * r136 * (base - 3 * p5 + 4.5 * p5 * p5);
        const c8 = oneMinusOmega * f8[idx] + omega * r136 * (base - 3 * p6 + 4.5 * p6 * p6);

        fn0[idx] = c0;

        if (isPeriodic) {
          const xp = x + 1 < nx ? x + 1 : 0;
          const xm = x - 1 >= 0 ? x - 1 : nx - 1;
          const yp = y + 1 < ny ? y + 1 : 0;
          const ym = y - 1 >= 0 ? y - 1 : ny - 1;

          // i = 1 (+1, 0), opp = 3
          let t = row + xp;
          if (solid[t]) {
            fn3[idx] = c1;
            fx += 2 * c1;
          } else {
            fn1[t] = c1;
          }

          // i = 2 (0, +1), opp = 4
          t = yp * nx + x;
          if (solid[t]) {
            fn4[idx] = c2;
            fy += 2 * c2;
          } else {
            fn2[t] = c2;
          }

          // i = 3 (-1, 0), opp = 1
          t = row + xm;
          if (solid[t]) {
            fn1[idx] = c3;
            fx -= 2 * c3;
          } else {
            fn3[t] = c3;
          }

          // i = 4 (0, -1), opp = 2
          t = ym * nx + x;
          if (solid[t]) {
            fn2[idx] = c4;
            fy -= 2 * c4;
          } else {
            fn4[t] = c4;
          }

          // i = 5 (+1, +1), opp = 7
          t = yp * nx + xp;
          if (solid[t]) {
            fn7[idx] = c5;
            fx += 2 * c5;
            fy += 2 * c5;
          } else {
            fn5[t] = c5;
          }

          // i = 6 (-1, +1), opp = 8
          t = yp * nx + xm;
          if (solid[t]) {
            fn8[idx] = c6;
            fx -= 2 * c6;
            fy += 2 * c6;
          } else {
            fn6[t] = c6;
          }

          // i = 7 (-1, -1), opp = 5
          t = ym * nx + xm;
          if (solid[t]) {
            fn5[idx] = c7;
            fx -= 2 * c7;
            fy -= 2 * c7;
          } else {
            fn7[t] = c7;
          }

          // i = 8 (+1, -1), opp = 6
          t = ym * nx + xp;
          if (solid[t]) {
            fn6[idx] = c8;
            fx += 2 * c8;
            fy -= 2 * c8;
          } else {
            fn8[t] = c8;
          }
        } else {
          const xp = x + 1;
          const xm = x - 1;
          const yp = y + 1;
          const ym = y - 1;
          const hasRight = xp < nx;
          const hasLeft = xm >= 0;
          const hasDown = yp < ny;
          const hasUp = ym >= 0;

          // i = 1 (+1, 0), opp = 3
          if (hasRight) {
            const t = row + xp;
            if (solid[t]) {
              fn3[idx] = c1;
              fx += 2 * c1;
            } else {
              fn1[t] = c1;
            }
          }

          // i = 2 (0, +1), opp = 4, specY = 4
          if (!hasDown) {
            fn4[idx] = c2;
          } else {
            const t = yp * nx + x;
            if (solid[t]) {
              fn4[idx] = c2;
              fy += 2 * c2;
            } else {
              fn2[t] = c2;
            }
          }

          // i = 3 (-1, 0), opp = 1
          if (hasLeft) {
            const t = row + xm;
            if (solid[t]) {
              fn1[idx] = c3;
              fx -= 2 * c3;
            } else {
              fn3[t] = c3;
            }
          }

          // i = 4 (0, -1), opp = 2, specY = 2
          if (!hasUp) {
            fn2[idx] = c4;
          } else {
            const t = ym * nx + x;
            if (solid[t]) {
              fn2[idx] = c4;
              fy -= 2 * c4;
            } else {
              fn4[t] = c4;
            }
          }

          // i = 5 (+1, +1), opp = 7, specY = 8
          if (!hasDown) {
            if (hasRight) {
              fn8[idx] = c5;
            }
          } else if (hasRight) {
            const t = yp * nx + xp;
            if (solid[t]) {
              fn7[idx] = c5;
              fx += 2 * c5;
              fy += 2 * c5;
            } else {
              fn5[t] = c5;
            }
          }

          // i = 6 (-1, +1), opp = 8, specY = 7
          if (!hasDown) {
            if (hasLeft) {
              fn7[idx] = c6;
            }
          } else if (hasLeft) {
            const t = yp * nx + xm;
            if (solid[t]) {
              fn8[idx] = c6;
              fx -= 2 * c6;
              fy += 2 * c6;
            } else {
              fn6[t] = c6;
            }
          }

          // i = 7 (-1, -1), opp = 5, specY = 6
          if (!hasUp) {
            if (hasLeft) {
              fn6[idx] = c7;
            }
          } else if (hasLeft) {
            const t = ym * nx + xm;
            if (solid[t]) {
              fn5[idx] = c7;
              fx -= 2 * c7;
              fy -= 2 * c7;
            } else {
              fn7[t] = c7;
            }
          }

          // i = 8 (+1, -1), opp = 6, specY = 5
          if (!hasUp) {
            if (hasRight) {
              fn5[idx] = c8;
            }
          } else if (hasRight) {
            const t = ym * nx + xp;
            if (solid[t]) {
              fn6[idx] = c8;
              fx += 2 * c8;
              fy -= 2 * c8;
            } else {
              fn8[t] = c8;
            }
          }
        }
      }
    }

    // 3. Wind-tunnel inlet (Zou-He constant velocity) & outlet (zero-gradient open)
    if (!isPeriodic) {
      const denom = 1 - u0;
      const twoThirdsU = (2 / 3) * u0;
      const oneSixthU = (1 / 6) * u0;
      const lastX = nx - 1;
      const prevX = nx - 2;

      // West inlet (x = 0)
      for (let y = 0; y < ny; y++) {
        const idx = y * nx;
        if (solid[idx]) continue;

        // Corner specular completion for top/bottom inlet corners
        if (y === 0) {
          fn2[idx] = fn4[idx];
          fn5[idx] = fn7[idx];
        } else if (y === ny - 1) {
          fn4[idx] = fn2[idx];
          fn8[idx] = fn6[idx];
        }

        const p0 = fn0[idx];
        const p2 = fn2[idx];
        const p3 = fn3[idx];
        const p4 = fn4[idx];
        const p6 = fn6[idx];
        const p7 = fn7[idx];

        const rhoW = (p0 + p2 + p4 + 2 * (p3 + p6 + p7)) / denom;
        const halfDiff = 0.5 * (p2 - p4);
        fn1[idx] = p3 + twoThirdsU * rhoW;
        fn5[idx] = p7 - halfDiff + oneSixthU * rhoW;
        fn8[idx] = p6 + halfDiff + oneSixthU * rhoW;
      }

      // East outlet (x = nx - 1): open zero-gradient extrapolation
      for (let y = 0; y < ny; y++) {
        const idx = y * nx + lastX;
        if (solid[idx]) continue;
        const src = y * nx + prevX;
        fn3[idx] = fn3[src];
        fn6[idx] = fn6[src];
        fn7[idx] = fn7[src];
      }
    }

    // 4. Swap ping-pong buffers
    this.f = fNext;
    this.fNext = f;
    const nf0 = this.f[0],
      nf1 = this.f[1],
      nf2 = this.f[2],
      nf3 = this.f[3],
      nf4 = this.f[4],
      nf5 = this.f[5],
      nf6 = this.f[6],
      nf7 = this.f[7],
      nf8 = this.f[8];

    // 5. Macroscopic moments update & anti-NaN numerical guard
    let unstable = false;
    for (let idx = 0; idx < size; idx++) {
      if (solid[idx]) {
        rho[idx] = 1.0;
        ux[idx] = 0.0;
        uy[idx] = 0.0;
        continue;
      }
      const p0 = nf0[idx];
      const p1 = nf1[idx];
      const p2 = nf2[idx];
      const p3 = nf3[idx];
      const p4 = nf4[idx];
      const p5 = nf5[idx];
      const p6 = nf6[idx];
      const p7 = nf7[idx];
      const p8 = nf8[idx];

      const r = p0 + p1 + p2 + p3 + p4 + p5 + p6 + p7 + p8;
      if (!Number.isFinite(r) || r < 0.2 || r > 3.0) {
        unstable = true;
        break;
      }
      const invR = 1 / r;
      const vx = (p1 - p3 + p5 - p6 - p7 + p8) * invR;
      const vy = (p2 - p4 + p5 + p6 - p7 - p8) * invR;
      if (!Number.isFinite(vx) || !Number.isFinite(vy) || vx * vx + vy * vy > 0.36) {
        unstable = true;
        break;
      }
      rho[idx] = r;
      ux[idx] = vx;
      uy[idx] = vy;
    }

    if (unstable) {
      this.resetCount++;
      this.lastResetStep = this.stepCount;
      this.resetField();
      return { reset: true };
    }

    // 6. Aerodynamic force coefficients (2-step average cancels bounce-back parity noise)
    const nextStep = this.stepCount + 1;
    const avgFx = nextStep === 1 ? fx : 0.5 * (fx + this.prevFx);
    const avgFy = nextStep === 1 ? fy : 0.5 * (fy + this.prevFy);
    this.prevFx = fx;
    this.prevFy = fy;
    this.fx = avgFx;
    this.fy = avgFy;

    const drag = avgFx;
    // Screen +y points downward, so upward lift corresponds to -Fy
    const lift = -avgFy;
    const qDyn = 0.5 * 1.0 * u0 * u0 * this.charLength;
    if (qDyn > 1e-9) {
      this.cd = drag / qDyn;
      this.cl = lift / qDyn;
    } else {
      this.cd = 0;
      this.cl = 0;
    }

    this.stepCount = nextStep;
    return { reset: false };
  }

  /**
   * Run multiple simulation substeps, record one telemetry point, and update vorticity.
   */
  stepMany(substeps = 1) {
    let wasReset = false;
    for (let s = 0; s < substeps; s++) {
      const res = this.step();
      if (res.reset) {
        wasReset = true;
        break;
      }
    }
    this._recordTelemetry();
    this.computeVorticity();
    return { reset: wasReset };
  }

  _recordTelemetry() {
    const idx = this.histHead;
    this.histStep[idx] = this.stepCount;
    this.histCd[idx] = this.cd;
    this.histCl[idx] = this.cl;
    this.histHead = (idx + 1) % this.historyCapacity;
    if (this.histCount < this.historyCapacity) {
      this.histCount++;
    }
  }

  /**
   * Compute discrete fluid vorticity: omega = d(uy)/dx - d(ux)/dy.
   */
  computeVorticity() {
    const nx = this.nx;
    const ny = this.ny;
    const solid = this.solid;
    const ux = this.ux;
    const uy = this.uy;
    const vort = this.vorticity;

    vort.fill(0);
    for (let y = 1; y < ny - 1; y++) {
      const row = y * nx;
      for (let x = 1; x < nx - 1; x++) {
        const idx = row + x;
        if (solid[idx]) continue;
        const duyDx = 0.5 * (uy[idx + 1] - uy[idx - 1]);
        const duxDy = 0.5 * (ux[idx + nx] - ux[idx - nx]);
        // Positive values represent counter-clockwise curl in standard mathematical coords
        vort[idx] = duxDy - duyDx;
      }
    }
  }

  /**
   * Sum all distribution functions over all fluid cells (total mass).
   */
  getTotalMass() {
    const solid = this.solid;
    const f = this.f;
    let total = 0;
    for (let idx = 0; idx < this.size; idx++) {
      if (solid[idx]) continue;
      total +=
        f[0][idx] +
        f[1][idx] +
        f[2][idx] +
        f[3][idx] +
        f[4][idx] +
        f[5][idx] +
        f[6][idx] +
        f[7][idx] +
        f[8][idx];
    }
    return total;
  }

  /**
   * Sample fluid properties at lattice coordinate (x, y).
   */
  getProbe(x, y) {
    const gx = Math.max(0, Math.min(this.nx - 1, Math.round(x)));
    const gy = Math.max(0, Math.min(this.ny - 1, Math.round(y)));
    const idx = gy * this.nx + gx;
    const isSolid = this.solid[idx] === 1;
    const r = this.rho[idx];
    const vx = this.ux[idx];
    const vy = this.uy[idx];
    return {
      x: gx,
      y: gy,
      solid: isSolid,
      rho: r,
      dp: r - 1.0,
      ux: vx,
      uy: vy,
      speed: Math.hypot(vx, vy),
      vorticity: this.vorticity[idx],
    };
  }
}
