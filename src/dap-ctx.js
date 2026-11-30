import { DapContext } from './dap/dap-context.js';
import { MIN_DAP_DIGITS } from './precision.js';

// Shared arbitrary-precision context for the main thread.
// Workers create their own instances since they can't share this one.
// ES module live binding: consumers that import dapCtx see the new instance
// immediately after setDapPrecision() reassigns it.
// Starts at the store's initial engine.dapPrecision so the two agree before the first
// render: render() only resyncs them when the derived digit count changes.
export let dapCtx = new DapContext(MIN_DAP_DIGITS);

export function setDapPrecision(prec) {
  dapCtx = new DapContext(prec);
}
