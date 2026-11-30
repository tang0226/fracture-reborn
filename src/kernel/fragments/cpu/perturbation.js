// Fragment generators for the perturbation JS kernel.
//
// Each pixel iterates a delta d_n away from the shared reference orbit X_n, with
// z_n = X_n + d_n. Substituting that into z^2 + c and cancelling the reference's
// own recurrence leaves
//
//   d_{n+1} = 2*X_n*d_n + d_n^2 + dc
//
// where dc is the pixel's offset from the reference point. Every term is small,
// so float64 is enough however far the view is zoomed in — the precision lives
// entirely in the reference orbit.

// Only z^2 has a delta recurrence this simple. burningShip and tricorn apply abs()
// and conjugation, which are not analytic, so they need a different formulation;
// higher integer exponents need a binomial expansion.
export function perturbationSupported({ formula, expType, params }) {
  return formula === 'mandelbrot' && expType === 'int' && params.e === 2;
}

// Rebasing swaps the delta for z and restarts the reference at index 0. That is an
// exact identity only when X_0 = 0, since it relies on z == X_0 + z. The mandelbrot
// reference is the critical orbit and starts at 0 exactly, so it qualifies. A julia
// reference starts at the view centre instead — deliberately, so that deltas begin
// small — and X_0 != 0 there, so julia keeps the older detect-and-flag behaviour.
export function supportsRebasing(iterStyle) {
  return iterStyle === 'mandelbrot';
}

// Pauldelbrot's criterion, used only on the paths that cannot rebase: a delta that
// has grown until z is tiny compared with the reference has lost all its significant
// digits against it, and the pixel's result is noise. Compared as squares, so 1e-3
// on magnitude becomes 1e-6 here.
export const GLITCH_TOLERANCE_SQ = 1e-6;

// Above this view size the caller does not perturb at all. This was originally a
// correctness cliff — without rebasing, |dc| > 1 made the delta larger than the orbit
// it perturbs and one pixel in 256 came out wrong at size 2. Rebasing removed that:
// re-measured across three reference points, every size from 4 down to 0.001 is now
// exact against DAP. The threshold stays for two other reasons: at these sizes float64
// is exact and faster, so a reference orbit buys nothing; and julia cannot rebase, so
// it still needs the original protection.
export const PERTURBATION_MAX_VIEW_SIZE = 0.1;

export function perturbIterStyleFragment({ iterStyle }) {
  switch (iterStyle) {
    // z_0 = 0 for every pixel, so d_0 = 0 and the pixel offset enters as dc.
    case 'mandelbrot':
      return `let dRe = 0, dIm = 0; const _dcRe = dcRe, _dcIm = dcIm;`;
    // c is the same for every pixel, so dc cancels out of the recurrence and the
    // pixel offset becomes the starting delta instead.
    case 'julia':
      return `let dRe = dcRe, dIm = dcIm; const _dcRe = 0, _dcIm = 0;`;
    default:
      throw new Error(`Unknown iterStyle: ${iterStyle}`);
  }
}

// Advances the delta one step and reconstructs z, which the shared float64 smoothing
// and orbit-trap fragments then consume as if it were a direct orbit. When rebasing,
// the reference index is the cursor _m, which resets independently of the iteration
// counter i; otherwise the two are the same thing.
export function perturbStepFragment({ rebasing }) {
  const at = rebasing ? '_m' : 'i';
  const next = rebasing ? '_m' : '(i+1)';
  return `
    const _xRe = _refRe[${at}], _xIm = _refIm[${at}];
    const _ndRe = 2*(_xRe*dRe - _xIm*dIm) + (dRe*dRe - dIm*dIm) + _dcRe;
    dIm = 2*(_xRe*dIm + _xIm*dRe) + 2*dRe*dIm + _dcIm;
    dRe = _ndRe;
    ${rebasing ? '_m++;' : ''}
    const _xnRe = _refRe[${next}], _xnIm = _refIm[${next}];
    const zRe = _xnRe + dRe, zIm = _xnIm + dIm;
    const _z2 = zRe*zRe + zIm*zIm;
  `;
}

// Zhuoran's rebasing. Precision in z = X + d is governed by |d|/|z|: rounding of d
// carries an error around 1e-16*|d|, so once the delta outgrows the value it
// describes, z's relative error blows up by exactly that ratio and the pixel drifts
// into noise — the thing Pauldelbrot's criterion detects after the fact.
//
// Instead of detecting it, avoid it. When |z| < |d|, z is itself a valid delta
// against reference index 0 (X_0 = 0), so swapping to it costs nothing, is exact,
// and restores |d| ~ |z|. A single reference orbit then serves every pixel and the
// glitch category stops existing rather than needing a second reference.
//
// The same swap is forced on reaching the end of the stored orbit, which is what
// lets a reference that escaped early still carry the full iteration count.
export function perturbRebaseFragment({ refLength }) {
  return `
    if (_z2 < dRe*dRe + dIm*dIm || _m >= ${refLength - 1}) {
      dRe = zRe; dIm = zIm; _m = 0;
      _stats[1]++;
    }
  `;
}

export function perturbGlitchFragment() {
  return `
    if (_z2 < (_xnRe*_xnRe + _xnIm*_xnIm) * ${GLITCH_TOLERANCE_SQ}) {
      _glitch = true;
      break;
    }
  `;
}
