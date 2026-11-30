// Computes the reference orbit that perturbation rendering iterates against.
//
// Perturbation splits every pixel's orbit into a shared high-precision reference
// orbit X_n and a small per-pixel delta d_n, with z_n = X_n + d_n. Only this orbit
// needs arbitrary precision; the deltas stay tiny at any zoom depth and iterate in
// ordinary float64, which is why the cost of depth becomes one orbit per view
// instead of high-precision arithmetic per pixel.
//
//   mandelbrot:  X_0 = 0,          X_{n+1} = X_n^2 + C   (C = the reference point)
//   julia:       X_0 = reference,  X_{n+1} = X_n^2 + J   (J = the julia constant)
//
// The orbit is computed in DAP and stored as float64. That is deliberate: X_n is
// O(1) in magnitude, so float64 holds it to ~1e-16 relative, far finer than the
// deltas it multiplies. Storing it at higher precision would only matter for
// glitch rates, not for correctness.

import { DapContext } from '../dap/dap-context.js';
import { MIN_DAP_DIGITS } from '../precision.js';

// The orbit is computed at the view's required precision (see precision.js), rounded
// up to a 16-digit band. Banding is purely a caching decision: without it every zoom
// step nudges the digit count and invalidates the cached orbit, whereas a band
// survives many decades of zoom. The cost is at most 15 surplus digits, far cheaper
// than recomputing the orbit.
export function referenceOrbitDigits(dapPrecision) {
  return Math.ceil(Math.max(dapPrecision ?? MIN_DAP_DIGITS, 1) / 16) * 16;
}

export function computeReferenceOrbit({
  centerRe, centerIm, iterStyle, params, maxIter, escapeRadius, dapPrecision,
}) {
  const ctx = new DapContext(referenceOrbitDigits(dapPrecision));
  const escapeR2 = escapeRadius * escapeRadius;

  // Which point the orbit starts from, and which constant it adds, differ by style.
  let xRe, xIm, cRe, cIm;
  if (iterStyle === 'julia') {
    xRe = ctx.n(centerRe); xIm = ctx.n(centerIm);
    cRe = ctx.n(params.jRe); cIm = ctx.n(params.jIm);
  } else {
    xRe = ctx.n(0); xIm = ctx.n(0);
    cRe = ctx.n(centerRe); cIm = ctx.n(centerIm);
  }

  // maxIter + 1 entries: the delta step at iteration i reads both X_i and X_{i+1}.
  const re = new Float64Array(maxIter + 1);
  const im = new Float64Array(maxIter + 1);
  const two = ctx.n(2);

  let length = 0;
  let escaped = false;

  for (let n = 0; n <= maxIter; n++) {
    const fRe = parseFloat(ctx.toString(xRe));
    const fIm = parseFloat(ctx.toString(xIm));
    re[n] = fRe;
    im[n] = fIm;
    length = n + 1;

    // A reference that escapes stops here: past this point X_n is meaningless, and
    // pixels that were tracking it closely have escaped too. Pixels that have not
    // are exactly the ones whose delta has grown large, which the kernel counts as
    // glitched.
    if (fRe * fRe + fIm * fIm > escapeR2) { escaped = true; break; }
    if (n === maxIter) break;

    const re2 = ctx.mul(xRe, xRe);
    const im2 = ctx.mul(xIm, xIm);
    const nextIm = ctx.add(ctx.mul(two, ctx.mul(xRe, xIm)), cIm);
    xRe = ctx.add(ctx.sub(re2, im2), cRe);
    xIm = nextIm;
  }

  return {
    re: length === re.length ? re : re.slice(0, length),
    im: length === im.length ? im : im.slice(0, length),
    length,
    escaped,
  };
}
