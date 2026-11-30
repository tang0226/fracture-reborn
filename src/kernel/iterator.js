// Generates iterator functions from settings.
// Each returned iterator receives pRe and pIm (the point to iterate); all other
// parameters are baked in.

import {
  iterStyleFragment,
  formulaFragment,
  orbitTrapFragment,
  smoothingFragment,
  trapSupportsSquare,
} from './fragments/cpu/float64.js';

import {
  dapAbs,
  dapGt,
  dapIterStyleFragment,
  dapFormulaFragment,
  dapSmoothingFragment,
} from './fragments/cpu/dap.js';

import {
  ddAdd,
  ddSub,
  ddMul,
  ddAbs,
  ddGt,
  ddIterStyleFragment,
  ddFormulaFragment,
  ddOrbitTrapFragment,
  ddSmoothingFragment,
} from './fragments/cpu/doubleDouble.js';

import {
  perturbationSupported,
  supportsRebasing,
  perturbIterStyleFragment,
  perturbStepFragment,
  perturbRebaseFragment,
  perturbGlitchFragment,
} from './fragments/cpu/perturbation.js';


export function createFloat64Iterator(settings) {
  const { formula, iterStyle, expType, params } = settings.fractal;
  const { maxIter, escapeRadius, smoothing, orbitTraps } = settings.iteration;

  const allTrapsSquare = orbitTraps.every(t => trapSupportsSquare[t.type]);

  const src = `
    return function iterate(pRe, pIm, buf, idx) {
      ${iterStyleFragment({ iterStyle, params })}
      let ot = Infinity;
      let _otDist;
      for (let i = 0; i < ${maxIter}; i++) {
        ${formulaFragment({ formula, expType, params})}
        ${orbitTrapFragment({ orbitTraps, allTrapsSquare })}
        if (zRe*zRe + zIm*zIm > ${escapeRadius ** 2}) {
          buf[idx] = ${smoothingFragment({ smoothing, expType, params, maxIter })};
          buf[idx+1] = ${allTrapsSquare ? `Math.sqrt(ot)` : `ot`};
          return;
        }
      }
      buf[idx] = ${maxIter};
      buf[idx+1] = ${allTrapsSquare ? `Math.sqrt(ot)` : `ot`};
    }
  `;

  return new Function(src)();
}

// Double-double version: two float64s per coordinate for ~31 significant digits.
// pRe/pIm are passed as DD pairs (pReHi, pReLo, pImHi, pImLo).
// Throws for unsupported expType so the caller can fall back to float64.
export function createDoubleDoubleIterator(settings) {
  const { formula, iterStyle, expType, params } = settings.fractal;
  const { maxIter, escapeRadius, smoothing, orbitTraps } = settings.iteration;

  const allTrapsSquare = orbitTraps.every(t => trapSupportsSquare[t.type]);

  const src = `
    return function iterate(pReHi, pReLo, pImHi, pImLo, buf, idx) {
      ${ddIterStyleFragment({ iterStyle, params })}
      let ot = Infinity;
      let _otDist;
      for (let i = 0; i < ${maxIter}; i++) {
        ${ddFormulaFragment({ formula, expType, params })}
        ${ddOrbitTrapFragment({ orbitTraps, allTrapsSquare })}
        if (zReHi*zReHi + zImHi*zImHi > ${escapeRadius ** 2}) {
          buf[idx] = ${ddSmoothingFragment({ smoothing, expType, params, maxIter })};
          buf[idx+1] = ${allTrapsSquare ? `Math.sqrt(ot)` : `ot`};
          return;
        }
      }
      buf[idx] = ${maxIter};
      buf[idx+1] = ${allTrapsSquare ? `Math.sqrt(ot)` : `ot`};
    }
  `;

  return new Function('ddAdd', 'ddSub', 'ddMul', 'ddAbs', 'ddGt', src)(
    ddAdd, ddSub, ddMul, ddAbs, ddGt,
  );
}

// Perturbation version: iterates each pixel's delta from a shared reference orbit,
// so plain float64 suffices at any zoom depth. Receives the pixel's offset from the
// reference point rather than its absolute coordinate.
//
// Smoothing and orbit traps reuse the float64 fragments unchanged — the step
// fragment reconstructs zRe/zIm, which is all those fragments reference.
//
// Where the iteration style allows it (see supportsRebasing) the reference index is
// a cursor that restarts at 0 whenever the delta outgrows z, which removes glitches
// by construction and lets the loop run the full maxIter even when the reference
// orbit is shorter. Styles that cannot rebase keep the older behaviour: clamp the
// loop to the stored orbit and flag suspect pixels.
//
// orbit is { re, im, length } from referenceOrbit.js; stats is a Uint32Array(2)
// collecting [glitched pixels, rebases]. Throws for unsupported configurations so
// the caller can fall back.
export function createPerturbationIterator(settings, orbit, stats) {
  const { formula, iterStyle, expType, params } = settings.fractal;
  const { maxIter, escapeRadius, smoothing, orbitTraps } = settings.iteration;

  if (!perturbationSupported({ formula, expType, params })) {
    throw new Error(`perturbation kernel: ${formula} expType '${expType}' e=${params.e} not supported`);
  }

  const allTrapsSquare = orbitTraps.every(t => trapSupportsSquare[t.type]);
  const otExpr = allTrapsSquare ? `Math.sqrt(ot)` : `ot`;
  const rebasing = supportsRebasing(iterStyle);

  // Rebasing recycles the reference, so depth is no longer capped by orbit length.
  const loopMax = rebasing ? maxIter : Math.min(maxIter, orbit.length - 1);
  const refRanOut = !rebasing && loopMax < maxIter;

  const src = `
    return function iterate(dcRe, dcIm, buf, idx) {
      ${perturbIterStyleFragment({ iterStyle })}
      let ot = Infinity;
      let _otDist;
      ${rebasing ? 'let _m = 0;' : 'let _glitch = false;'}
      for (let i = 0; i < ${loopMax}; i++) {
        ${perturbStepFragment({ rebasing })}
        ${orbitTrapFragment({ orbitTraps, allTrapsSquare })}
        if (_z2 > ${escapeRadius ** 2}) {
          buf[idx] = ${smoothingFragment({ smoothing, expType, params, maxIter })};
          buf[idx+1] = ${otExpr};
          return;
        }
        ${rebasing
          ? perturbRebaseFragment({ refLength: orbit.length })
          : perturbGlitchFragment()}
      }
      ${rebasing ? '' : `if (${refRanOut ? 'true' : '_glitch'}) _stats[0]++;`}
      buf[idx] = ${maxIter};
      buf[idx+1] = ${otExpr};
    }
  `;

  return new Function('_refRe', '_refIm', '_stats', src)(orbit.re, orbit.im, stats);
}

// DAP version: mirrors createFloat64Iterator but operates on DapContext numbers.
// pRe and pIm are DAP numbers. Throws for unsupported configurations so the
// caller can fall back to float64.
// zReSq/zImSq are carried forward between iterations (3 DAP muls/iter vs 5).
export function createDAPIterator(settings, ctx) {
  const { formula, iterStyle, expType, params } = settings.fractal;
  const { maxIter, escapeRadius, smoothing } = settings.iteration;

  // dapFormulaFragment (via dapZExpFragment) throws for unsupported configs —
  // propagate to the caller so it can fall back to float64.
  const src = `
    return function iterate(pRe, pIm, buf, idx) {
      ${dapIterStyleFragment({ iterStyle, params })}
      let zReSq = ctx.mul(zRe, zRe);
      let zImSq = ctx.mul(zIm, zIm);
      let escaped = false, lastZSq = null, iter = 0;
      while (iter < ${maxIter}) {
        ${dapFormulaFragment({ formula, expType, params })}
        zReSq = ctx.mul(zRe, zRe);
        zImSq = ctx.mul(zIm, zIm);
        const zSq = ctx.add(zReSq, zImSq);
        if (dapGt(ctx, zSq, _escapeR2)) { lastZSq = zSq; escaped = true; break; }
        iter++;
      }
      if (escaped) {
        const zSqF = parseFloat(ctx.toString(lastZSq));
        buf[idx] = ${dapSmoothingFragment({ smoothing })};
      } else {
        buf[idx] = ${maxIter};
      }
      buf[idx + 1] = Infinity;
    }
  `;

  const _zero     = ctx.n(0);
  const _two      = ctx.n(2);
  const _three    = ctx.n(3);
  const _escapeR2 = ctx.n(escapeRadius * escapeRadius);
  const _juliaRe  = iterStyle === 'julia' ? ctx.n(params.jRe) : null;
  const _juliaIm  = iterStyle === 'julia' ? ctx.n(params.jIm) : null;

  return new Function('ctx', 'dapAbs', 'dapGt', '_zero', '_two', '_three', '_escapeR2', '_juliaRe', '_juliaIm', src)(
    ctx, dapAbs, dapGt, _zero, _two, _three, _escapeR2, _juliaRe, _juliaIm,
  );
}