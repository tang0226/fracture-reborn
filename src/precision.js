// Precision policy for the arbitrary-precision (DAP) path.
//
// Viewport coordinates are O(1) in magnitude — the whole set lives inside |c| < 2 —
// so a DAP value carrying `prec` significant digits resolves about 10^-prec in
// absolute terms. For the image to be exactly right that has to be finer than the
// spacing between two adjacent sub-pixels, size / pixelsAcross:
//
//     10^-prec  <  size / pixelsAcross
//     prec      >  log10(1/size) + log10(pixelsAcross)
//
// Measured against a 260-digit reference at the Misiurewicz point c = i, over depths
// from 1e-3 to 1e-60, the true minimum sits 1.1 to 2.1 digits above that bound.
//
// It does NOT move with maxIter — flat from 100 to 40000 iterations at 1e-30. Rounding
// along the orbit changes which nearby point is being drawn rather than how precisely
// it is drawn (the computed orbit is a true orbit of a very slightly different point),
// and that shift is already inside the sub-pixel budget. So there is no iteration-count
// term. DIGIT_GUARD is the measured surplus plus margin for other locations.
export const DIGIT_GUARD = 6;

// Double-double coordinates carry ~32 significant digits across their two float64s,
// and iterate.worker.js recovers the low word from the viewport strings using DAP.
// Below this the DD path would silently lose that word, so it floors the result even
// at zoom levels that need nothing like this many digits. DAP at 36 digits is cheap.
export const MIN_DAP_DIGITS = 36;

// Sub-pixels across the view: viewport.size spans the canvas width, and anti-aliasing
// subdivides each pixel again.
export function subPixelsAcross(canvasWidth, antiAliasing) {
  return Math.max(1, canvasWidth || 1) * Math.max(1, antiAliasing || 1);
}

// Smallest digit count that still renders this view exactly.
export function requiredDapDigits(viewSize, pixelsAcross) {
  const size = Math.abs(viewSize) || 1;
  const px = Math.max(pixelsAcross || 1, 1);
  return Math.max(
    MIN_DAP_DIGITS,
    Math.ceil(-Math.log10(size)) + Math.ceil(Math.log10(px)) + DIGIT_GUARD,
  );
}
