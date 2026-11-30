// Computes the perturbation reference orbit off the main thread.
// One orbit serves a whole render, so this is a single worker rather than a pool;
// the work is inherently serial.

import { computeReferenceOrbit } from '../kernel/referenceOrbit.js';

self.onmessage = ({ data }) => {
  try {
    const orbit = computeReferenceOrbit(data.payload);
    // Transfer rather than copy: render.js owns the arrays from here on.
    self.postMessage({ type: 'orbit', payload: orbit }, [orbit.re.buffer, orbit.im.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', payload: { message: err.message } });
  }
};
