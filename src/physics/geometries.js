/**
 * Obstacle geometry generators and brush helpers for aero-lbm.
 * Produces binary solid masks (Uint8Array) and characteristic lengths for Cd/Cl/Re.
 */

export const PRESETS = [
  { id: 'cylinder', label: 'CYLINDER', usesAngle: false, defaultAngle: 0 },
  { id: 'naca2412', label: 'NACA 2412', usesAngle: true, defaultAngle: 8 },
  { id: 'naca0012', label: 'NACA 0012', usesAngle: true, defaultAngle: 10 },
  { id: 'plate', label: 'FLAT PLATE', usesAngle: true, defaultAngle: 15 },
  { id: 'venturi', label: 'VENTURI', usesAngle: false, defaultAngle: 0 },
];

const MARGIN_X_MIN = 4;
const MARGIN_X_MAX_OFFSET = 5;

/**
 * Evaluate NACA 4-digit camber line and half-thickness at normalized chord xc in [0, 1].
 * Uses closed trailing edge coefficient (-0.1036).
 */
function nacaProfile(xc, m, p, t) {
  const yt =
    5 *
    t *
    (0.2969 * Math.sqrt(xc) -
      0.126 * xc -
      0.3516 * xc * xc +
      0.2843 * xc * xc * xc -
      0.1036 * xc * xc * xc * xc);

  if (m === 0 || p === 0) {
    return { yc: 0, yt };
  }

  let yc;
  if (xc < p) {
    yc = (m / (p * p)) * (2 * p * xc - xc * xc);
  } else {
    const om = 1 - p;
    yc = (m / (om * om)) * (1 - 2 * p + 2 * p * xc - xc * xc);
  }
  return { yc, yt };
}

/**
 * Build a preset obstacle mask on a grid of size nx x ny.
 *
 * @param {string} presetId - One of cylinder, naca2412, naca0012, plate, venturi.
 * @param {number} nx - Grid width.
 * @param {number} ny - Grid height.
 * @param {number} [angleDeg=8] - Angle of attack in degrees (+ nose up).
 * @returns {{ solid: Uint8Array, charLength: number, obstacleCount: number, usesAngle: boolean }}
 */
export function buildGeometry(presetId, nx, ny, angleDeg = 8) {
  const solid = new Uint8Array(nx * ny);
  const xMin = MARGIN_X_MIN;
  const xMax = nx - MARGIN_X_MAX_OFFSET;
  let charLength = Math.max(10, Math.round(ny * 0.2));
  let usesAngle = false;

  if (presetId === 'cylinder') {
    const cx = Math.round(nx * 0.25);
    // Slight vertical offset triggers clean von Karman vortex shedding rapidly.
    const cy = Math.round(ny * 0.5) + 1;
    const radius = Math.max(6, Math.round(ny * 0.1));
    const r2 = radius * radius;
    charLength = 2 * radius;

    for (let y = 1; y < ny - 1; y++) {
      const dy = y - cy;
      for (let x = xMin; x <= xMax; x++) {
        const dx = x - cx;
        if (dx * dx + dy * dy <= r2) {
          solid[y * nx + x] = 1;
        }
      }
    }
  } else if (presetId === 'naca2412' || presetId === 'naca0012') {
    usesAngle = true;
    const isCambered = presetId === 'naca2412';
    const m = isCambered ? 0.02 : 0.0;
    const p = isCambered ? 0.4 : 0.0;
    const t = 0.12;

    const chord = Math.max(24, Math.round(nx * 0.24));
    const pivotX = nx * 0.26;
    const pivotY = ny * 0.5;
    // Positive angleDeg pitches nose up (leading edge moves up, trailing edge down).
    const alpha = (angleDeg * Math.PI) / 180;
    const cosA = Math.cos(alpha);
    const sinA = Math.sin(alpha);
    charLength = chord;

    for (let y = 1; y < ny - 1; y++) {
      const dyUp = -(y - pivotY);
      for (let x = xMin; x <= xMax; x++) {
        const dx = x - pivotX;
        const xp = dx * cosA - dyUp * sinA;
        const yp = dx * sinA + dyUp * cosA;
        const xc = (xp + 0.25 * chord) / chord;
        if (xc >= 0 && xc <= 1) {
          const { yc, yt } = nacaProfile(xc, m, p, t);
          if (Math.abs(yp / chord - yc) <= yt) {
            solid[y * nx + x] = 1;
          }
        }
      }
    }
  } else if (presetId === 'plate') {
    usesAngle = true;
    const chord = Math.max(18, Math.round(nx * 0.2));
    const halfThick = 1.5;
    const pivotX = nx * 0.26;
    const pivotY = ny * 0.5;
    const alpha = (angleDeg * Math.PI) / 180;
    const cosA = Math.cos(alpha);
    const sinA = Math.sin(alpha);
    charLength = chord;

    for (let y = 1; y < ny - 1; y++) {
      const dyUp = -(y - pivotY);
      for (let x = xMin; x <= xMax; x++) {
        const dx = x - pivotX;
        const xp = dx * cosA - dyUp * sinA;
        const yp = dx * sinA + dyUp * cosA;
        if (Math.abs(xp) <= 0.5 * chord && Math.abs(yp) <= halfThick) {
          solid[y * nx + x] = 1;
        }
      }
    }
  } else if (presetId === 'venturi') {
    const startX = Math.max(xMin, Math.round(nx * 0.22));
    const endX = Math.min(xMax, Math.round(nx * 0.58));
    const span = Math.max(1, endX - startX);
    const maxH = Math.round(ny * 0.28);
    charLength = Math.max(10, ny - 2 * maxH);

    for (let x = startX; x <= endX; x++) {
      const s = (x - startX) / span;
      const wallH = Math.round(maxH * 0.5 * (1 - Math.cos(2 * Math.PI * s)));
      for (let y = 0; y < wallH && y < ny; y++) {
        solid[y * nx + x] = 1;
      }
      for (let y = ny - wallH; y < ny; y++) {
        if (y >= 0) {
          solid[y * nx + x] = 1;
        }
      }
    }
  }

  let obstacleCount = 0;
  for (let i = 0; i < solid.length; i++) {
    if (solid[i]) obstacleCount++;
  }

  return { solid, charLength, obstacleCount, usesAngle };
}

/**
 * Stamp a circular solid or fluid brush onto the mask, preserving inlet/outlet margins.
 *
 * @param {Uint8Array} solid - Target mask.
 * @param {number} nx - Grid width.
 * @param {number} ny - Grid height.
 * @param {number} cx - Center x (lattice coords).
 * @param {number} cy - Center y (lattice coords).
 * @param {number} radius - Brush radius in lattice cells.
 * @param {boolean} isSolid - True to draw obstacle, false to erase.
 * @returns {number[]} Indices whose solid state changed.
 */
export function stampBrush(solid, nx, ny, cx, cy, radius, isSolid) {
  const xMin = MARGIN_X_MIN;
  const xMax = nx - MARGIN_X_MAX_OFFSET;
  const yMin = 1;
  const yMax = ny - 2;
  const r = Math.max(1, radius);
  const r2 = r * r;
  const val = isSolid ? 1 : 0;

  const ix0 = Math.max(xMin, Math.floor(cx - r));
  const ix1 = Math.min(xMax, Math.ceil(cx + r));
  const iy0 = Math.max(yMin, Math.floor(cy - r));
  const iy1 = Math.min(yMax, Math.ceil(cy + r));
  const changed = [];

  for (let y = iy0; y <= iy1; y++) {
    const dy = y - cy;
    const row = y * nx;
    for (let x = ix0; x <= ix1; x++) {
      const dx = x - cx;
      if (dx * dx + dy * dy <= r2) {
        const idx = row + x;
        if (solid[idx] !== val) {
          solid[idx] = val;
          changed.push(idx);
        }
      }
    }
  }
  return changed;
}

/**
 * Estimate characteristic length from the vertical span of solid cells.
 */
export function estimateCharLength(solid, nx, ny) {
  let minY = ny;
  let maxY = -1;
  for (let y = 0; y < ny; y++) {
    const row = y * nx;
    for (let x = 0; x < nx; x++) {
      if (solid[row + x]) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxY < minY) {
    return Math.max(10, Math.round(ny * 0.2));
  }
  return Math.max(4, maxY - minY + 1);
}
