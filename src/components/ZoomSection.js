import { V, bindStore, useStyle } from "../lmnt.js";
import { store, DEFAULT_MAX_ITER, DEFAULT_SMOOTH_ITER_PERIOD, DEFAULT_SMOOTH_ITER_PERIOD_LOG } from "../store.js";
import { render } from "../render.js";

import { CollapsibleSection } from './CollapsibleSection.js';
import { SelectInput } from './SelectInput.js';
import { CheckboxInput } from './CheckboxInput.js';

export function ZoomSection({}) {
  useStyle(`
    & .readout {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      width: 100%;
      color: var(--panel-text-muted);
      font-size: var(--text-base);
    }
    & .readout span:last-child { color: var(--panel-text); }
  `);

  bindStore(store, {
    select: s => ({ viewport: s.viewport, engine: s.engine }),
    shouldUpdate: (next, prev) =>
      next.viewport.flipYAxis !== prev.viewport.flipYAxis ||
      next.viewport.clickZoomFactor !== prev.viewport.clickZoomFactor ||
      next.engine.processor !== prev.engine.processor ||
      next.engine.precision !== prev.engine.precision ||
      next.engine.usePerturbation !== prev.engine.usePerturbation ||
      next.engine.dapPrecision !== prev.engine.dapPrecision,
  });

  return () => {
    const { viewport, engine } = store.getState();
    return V(CollapsibleSection, { title: 'Zoom' },
      V(SelectInput, {
        label: 'Click zoom factor',
        value: String(viewport.clickZoomFactor),
        options: [
          { value: '1.5', label: '1.5' },
          { value: '2',   label: '2'   },
          { value: '4',   label: '4'   },
          { value: '8',   label: '8'   },
          { value: '16',  label: '16'  },
        ],
        onChange: v => store.dispatch({ type: 'viewport/setClickZoomFactor', payload: Number(v) }),
      }),
      V('button', {
        class: 'standalone-btn',
        onClick: () => {
          const state = store.getState();
          store.dispatch({
            type: 'viewport/resetZoom',
            payload: { formulaKey: state.fractal.formula, params: state.fractal.params },
          });
          store.dispatch({ type: 'iteration/setMaxIter', payload: DEFAULT_MAX_ITER });
          const logScale = store.getState().coloring.exterior.smoothIter.logScale;
          store.dispatch({ type: 'coloring/setSmoothIter', payload: { period: logScale ? DEFAULT_SMOOTH_ITER_PERIOD_LOG : DEFAULT_SMOOTH_ITER_PERIOD } });
          render(store.getState());
        },
      }, 'Reset zoom'),
      V(CheckboxInput, {
        label: 'Flip y-axis',
        checked: viewport.flipYAxis,
        onChange: v => store.dispatch({ type: 'viewport/setFlipYAxis', payload: v }),
      }),
      V(SelectInput, {
        label: 'Precision',
        value: engine.precision,
        options: engine.processor === 'gpu'
          ? [
              { value: 'float32', label: 'float32 (~1e-6)' },
              { value: 'df',      label: 'double-float32 (~1e-14)' },
            ]
          : [
              { value: 'float64', label: 'float64 (~1e-13)' },
              { value: 'dd',      label: 'double-double (~1e-27)' },
              { value: 'dap',     label: 'Arbitrary precision' },
            ],
        onChange: v => {
          store.dispatch({ type: 'engine/setPrecision', payload: v });
          render(store.getState());
        },
      }),
      // Orthogonal to precision: perturbation decides what gets iterated (a delta
      // from a shared reference orbit), the precision dropdown how precisely.
      // The delta kernel is float64 and currently covers z^2 only.
      engine.processor === 'cpu' ? V(CheckboxInput, {
        label: 'Perturbation',
        checked: engine.usePerturbation,
        onChange: v => {
          store.dispatch({ type: 'engine/setPerturbation', payload: v });
          render(store.getState());
        },
      }) : null,
      // DAP digits are derived from zoom depth rather than chosen — the smallest
      // count that still renders this view exactly — so this is a readout, not a
      // control. It matters for perturbation too: the reference orbit and the
      // viewport's own coordinate strings are both computed at this precision.
      (engine.precision === 'dap' || engine.usePerturbation) ? V('div', { class: 'readout' },
        V('span', {}, 'DAP digits'),
        V('span', {}, `${engine.dapPrecision} (auto)`),
      ) : null,
    );
  };
}
