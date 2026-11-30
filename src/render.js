import { store } from './store.js';
import { buildColoringSettings, LUT_SIZE } from './coloring.js';
import { buildFragmentShader, buildDFFragmentShader } from './kernel/shader.js';
import { perturbationSupported, PERTURBATION_MAX_VIEW_SIZE } from './kernel/fragments/cpu/perturbation.js';
import { referenceOrbitDigits } from './kernel/referenceOrbit.js';
import { requiredDapDigits, subPixelsAcross } from './precision.js';

// Splits a float64 into two float32s whose sum reproduces it to ~48 mantissa bits.
// hi is the correctly rounded float32 head; x - hi is exact in float64 (Sterbenz).
function toF32Pair(x) {
  const hi = Math.fround(x);
  return [hi, Math.fround(x - hi)];
}

export const colorizeWorker = new Worker(new URL('./workers/colorize.worker.js', import.meta.url), { type: 'module' });
const workerPool = [];

// ─── GPU state ───────────────────────────────────────────────────────────────

let mainCanvas = null;
export function setCanvasRef(el) { mainCanvas = el; }

let glCanvas = null;
let gl = null;
let glVao = null;
let glProgram = null;
let glProgramSrc = null;
let glUniformCache = {};
let glPaletteTexture = null;
let glOtPaletteTexture = null;

const VERT_SRC = `#version 300 es
void main() {
  // Full-screen triangle via gl_VertexID bit trick (covers NDC [-1,1]² with 3 vertices)
  vec2 uv = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  gl_Position = vec4(uv * 4.0 - 1.0, 0.0, 1.0);
}`;

function compileShader(type, src) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  const log = gl.getShaderInfoLog(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`Shader compile error:\n${log}`);
  }
  if (log && log.trim()) console.warn('[shader] compile log:', log);
  return shader;
}

function linkProgram(fragSrc) {
  const prog = gl.createProgram();
  gl.attachShader(prog, compileShader(gl.VERTEX_SHADER, VERT_SRC));
  gl.attachShader(prog, compileShader(gl.FRAGMENT_SHADER, fragSrc));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(`Program link error:\n${gl.getProgramInfoLog(prog)}`);
  }
  return prog;
}

function ensureGL(width, height) {
  if (!glCanvas) {
    glCanvas = new OffscreenCanvas(width, height);
    gl = glCanvas.getContext('webgl2');
    if (!gl) throw new Error('WebGL2 not supported');
    glVao = gl.createVertexArray();
    gl.bindVertexArray(glVao);
    glPaletteTexture   = gl.createTexture();
    glOtPaletteTexture = gl.createTexture();
  } else if (glCanvas.width !== width || glCanvas.height !== height) {
    glCanvas.width  = width;
    glCanvas.height = height;
  }
}

function u(name) {
  if (!(name in glUniformCache)) glUniformCache[name] = gl.getUniformLocation(glProgram, name);
  return glUniformCache[name];
}

function renderGPU(settings) {
  if (!mainCanvas) {
    console.warn('[renderGPU] canvas not ready, falling back to CPU');
    renderCPU(settings, renderID);
    return;
  }

  const useDF = settings.engine.precision === 'df';

  let fragSrc;
  try {
    fragSrc = useDF ? buildDFFragmentShader(settings) : buildFragmentShader(settings);
  } catch (err) {
    console.warn(`[renderGPU] shader build failed (${err.message}); falling back to CPU`);
    renderCPU(settings, renderID);
    return;
  }

  const startTime = performance.now();
  store.dispatch({ type: 'renderStatus/start', payload: { tilesTotal: 1 } });

  try {
    const { canvas, viewport, iteration, coloring, render } = settings;
    ensureGL(canvas.width, canvas.height);

    if (fragSrc !== glProgramSrc) {
      if (glProgram) gl.deleteProgram(glProgram);
      glProgram    = linkProgram(fragSrc);
      glProgramSrc = fragSrc;
      glUniformCache = {};
    }

    gl.useProgram(glProgram);
    gl.viewport(0, 0, canvas.width, canvas.height);

    // Bake palette LUTs
    const coloringSettings = buildColoringSettings(coloring);

    // TEXTURE0 — smooth-iter palette
    const lut = coloring.exterior.method === 'smoothIter'
      ? coloringSettings.exterior.smoothIter.lut
      : new Uint8ClampedArray(LUT_SIZE * 4).fill(255);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, glPaletteTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, LUT_SIZE, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, lut);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // TEXTURE1 — orbit trap palette
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, glOtPaletteTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, LUT_SIZE, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, coloringSettings.orbitTrap.lut);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // Uniforms
    gl.uniform2f(u('u_resolution'), canvas.width, canvas.height);
    if (useDF) {
      // Center and size arrive as hi/lo float32 pairs; the shader composes pixel
      // coordinates from them with df_add/df_mul rather than in plain float32.
      const [reHi, reLo] = toF32Pair(parseFloat(viewport.center.re));
      const [imHi, imLo] = toF32Pair(parseFloat(viewport.center.im));
      const [szHi, szLo] = toF32Pair(parseFloat(viewport.size));
      gl.uniform4f(u('u_center_df'), reHi, reLo, imHi, imLo);
      gl.uniform2f(u('u_size_df'), szHi, szLo);
      gl.uniform1f(u('u_dfOne'), 1.0);  // must be exactly 1.0 — see df_opaque in doubleFloat.js
    } else {
      gl.uniform2f(u('u_center'), parseFloat(viewport.center.re), parseFloat(viewport.center.im));
      gl.uniform1f(u('u_size'), parseFloat(viewport.size));
    }
    gl.uniform1i(u('u_maxIter'), iteration.maxIter);
    gl.uniform1f(u('u_escapeR2'), iteration.escapeRadius * iteration.escapeRadius);
    gl.uniform1i(u('u_flipY'), viewport.flipYAxis ? 1 : 0);
    gl.uniform1i(u('u_aa'), render.antiAliasing || 1);
    gl.uniform1i(u('u_palette'), 0);
    gl.uniform1i(u('u_otPalette'), 1);

    const { smoothIter } = coloring.exterior;
    gl.uniform1f(u('u_palPeriod'), smoothIter.period);
    gl.uniform1f(u('u_palOffset'), smoothIter.offset);
    gl.uniform1i(u('u_palLogScale'), smoothIter.logScale ? 1 : 0);

    const ic = coloring.interior.solid;
    gl.uniform3f(u('u_interiorColor'), ic.r / 255, ic.g / 255, ic.b / 255);
    gl.uniform1i(u('u_interiorMethod'), coloring.interior.method === 'orbitTrap' ? 1 : 0);

    const extMethod = coloring.exterior.method === 'orbitTrap' ? 2
                    : coloring.exterior.method === 'solid'     ? 1 : 0;
    gl.uniform1i(u('u_exteriorMethod'), extMethod);
    const ec = coloring.exterior.solid;
    gl.uniform3f(u('u_exteriorSolid'), ec.r / 255, ec.g / 255, ec.b / 255);

    const { orbitTrap } = coloring;
    gl.uniform1f(u('u_otScale'),   orbitTrap.scale);
    gl.uniform1f(u('u_otOffset'),  orbitTrap.offset);
    gl.uniform1i(u('u_otLogScale'), orbitTrap.logScale ? 1 : 0);

    // Draw full-screen triangle
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.flush();

    // Composite to the 2D canvas
    mainCanvas.getContext('2d').drawImage(glCanvas, 0, 0);

  } catch (err) {
    console.error('[renderGPU] error, falling back to CPU:', err);
    renderCPU(settings, renderID);
    return;
  }

  const elapsed = performance.now() - startTime;
  store.dispatch({ type: 'renderStatus/tileDone', payload: { elapsed } });
  store.dispatch({ type: 'renderStatus/done',     payload: { elapsed } });
}

// ─── Perturbation reference orbit ────────────────────────────────────────────

let referenceWorker = null;
let orbitCache = null;     // { key, orbit }
let orbitPending = false;
let perturbGlitches = 0;   // accumulated across a full render pass (all strides)
let perturbRebases = 0;

export function shouldPerturb(settings) {
  const { engine, fractal, viewport } = settings;
  return engine.processor === 'cpu'
      && engine.usePerturbation
      && perturbationSupported(fractal)
      && parseFloat(viewport.size) <= PERTURBATION_MAX_VIEW_SIZE;
}

// The orbit depends only on the reference point, the iteration rule, and the number
// of digits it was computed to — not on canvas size, AA or coloring. Resizing the
// window and recoloring therefore reuse it, and so does zooming, until the depth
// crosses into the next 16-digit band. That is a very different lifetime from
// tileCache and the reason this has its own cache.
function referenceOrbitKey(settings) {
  const { viewport, fractal, iteration, engine } = settings;
  return JSON.stringify([
    viewport.center.re, viewport.center.im,
    fractal.formula, fractal.iterStyle, fractal.expType, fractal.params,
    iteration.maxIter, iteration.escapeRadius,
    referenceOrbitDigits(engine.dapPrecision),
  ]);
}

function ensureReferenceOrbit(settings) {
  const key = referenceOrbitKey(settings);
  if (orbitCache && orbitCache.key === key) return Promise.resolve(orbitCache.orbit);

  // Any in-flight orbit belongs to a superseded render; terminate to cancel it,
  // the same way the iterate pool is recreated on each full render.
  if (orbitPending && referenceWorker) {
    referenceWorker.terminate();
    referenceWorker = null;
  }
  if (!referenceWorker) {
    referenceWorker = new Worker(new URL('./workers/reference.worker.js', import.meta.url), { type: 'module' });
  }

  const { viewport, fractal, iteration, engine } = settings;
  const worker = referenceWorker;
  orbitPending = true;

  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      orbitPending = false;
      if (data.type === 'error') {
        reject(new Error(data.payload.message));
        return;
      }
      orbitCache = { key, orbit: data.payload };
      resolve(data.payload);
    };

    worker.postMessage({
      payload: {
        centerRe: viewport.center.re,
        centerIm: viewport.center.im,
        iterStyle: fractal.iterStyle,
        params: fractal.params,
        maxIter: iteration.maxIter,
        escapeRadius: iteration.escapeRadius,
        dapPrecision: engine.dapPrecision,
      },
    });
  });
}

// Broadcast a message to every worker in the pool (e.g. settings updates).
function postAll(msg) {
  for (let worker of workerPool) {
    worker.postMessage(msg);
  }
}

// Workers are recreated on each full render to cancel in-flight iteration; this keeps creation in one place.
function createIterateWorker() {
  return new Worker(new URL('./workers/iterate.worker.js', import.meta.url), { type: 'module' });
}

let renderID = 0;
let renderStartTime = 0;
let colorizeListener = null;

// Iteration data cache
let tileCache = null;      // { snapshot, strides: Map<stride, { buf, width, height }> }
let pendingCache = null;   // same shape; becomes tileCache on full render completion
let cacheProduced = false; // false if last full render couldn't allocate buffers

// Returns the effective pixel grid size for a stride, matching buildTileQueue's own dimension logic.
// AA at stride 1 scales the full grid; all other strides divide canvas dimensions.
function strideDimensions(settings, stride) {
  const { canvas, render } = settings;
  if (stride === 1 && render.antiAliasing) {
    return { width: canvas.width * render.antiAliasing, height: canvas.height * render.antiAliasing };
  }
  return { width: Math.ceil(canvas.width / stride), height: Math.ceil(canvas.height / stride) };
}

// Returns true if tileCache holds iteration data usable for the current settings.
// Excludes tileSize, workerCount, and coloring — only iteration-affecting fields are part of the key.
// cacheProduced guards against a stale tileCache left over before a failed allocation.
function isCacheValid(settings) {
  if (!tileCache || !cacheProduced) return false;
  const s = tileCache.snapshot;
  const { render } = settings;
  const effectiveStrides = render.progressive ? render.strides : [1];
  if (!effectiveStrides.every(stride => tileCache.strides.has(stride))) return false;
  return s.viewport === settings.viewport &&
         s.canvasWidth === settings.canvas.width &&
         s.canvasHeight === settings.canvas.height &&
         s.fractal === settings.fractal &&
         s.iteration === settings.iteration &&
         s.engine === settings.engine &&
         s.antiAliasing === render.antiAliasing;
}

// Replaces any existing colorize listener so concurrent renders don't double-count tiles.
// onAllDone fires once all colorize tiles land — used to commit pendingCache → tileCache.
function setupColorizeListener(tilesTotal, startTime, onAllDone) {
  if (colorizeListener) colorizeWorker.removeEventListener('message', colorizeListener);
  let colorizedDone = 0;
  colorizeListener = ({ data }) => {
    if (data.type === 'tileDone') {
      colorizedDone++;
      store.dispatch({ type: 'renderStatus/tileDone', payload: { elapsed: performance.now() - startTime } });
      if (colorizedDone === tilesTotal) {
        store.dispatch({ type: 'renderStatus/done', payload: { elapsed: performance.now() - startTime } });
        colorizeWorker.removeEventListener('message', colorizeListener);
        colorizeListener = null;
        onAllDone?.();
      }
    }
  };
  colorizeWorker.addEventListener('message', colorizeListener);
}

// Writes a completed iterate tile into the flat per-stride buffer using absolute pixel offsets,
// so the cache is independent of tile size and can be re-tiled on replay.
function saveTileToCache(payload) {
  if (!pendingCache) return;
  const { tile, buf } = payload;
  const strideData = pendingCache.strides.get(tile.stride);
  if (!strideData) return;
  for (let row = 0; row < tile.h; row++) {
    const srcOff = row * tile.w * 2;
    const dstOff = ((tile.y + row) * strideData.width + tile.x) * 2;
    strideData.buf.set(buf.subarray(srcOff, srcOff + tile.w * 2), dstOff);
  }
}

// Extracts a tile-shaped slice from the flat cache buffer and sends it directly to the colorize worker,
// skipping iteration entirely. Any tile size works because the buffer is indexed by absolute pixel coord.
function replayTileFromCache(tile, id) {
  const strideData = tileCache.strides.get(tile.stride);
  const tileBuf = new Float64Array(tile.w * tile.h * 2);
  for (let row = 0; row < tile.h; row++) {
    const srcOff = ((tile.y + row) * strideData.width + tile.x) * 2;
    tileBuf.set(strideData.buf.subarray(srcOff, srcOff + tile.w * 2), row * tile.w * 2);
  }
  colorizeWorker.postMessage({ type: 'colorize', payload: { buf: tileBuf, tile, renderID: id } });
}

// Public entry point. Snapshots the current canvas size, increments renderID to invalidate
// any in-flight workers from the previous render, then dispatches to the appropriate renderer.
export function render(settings) {
  renderID++;

  const canvas = { width: window.innerWidth, height: window.innerHeight };
  store.dispatch({ type: 'canvas/setDim', payload: canvas });
  settings = { ...settings, canvas };

  // DAP precision is derived, not chosen: it tracks zoom depth so the arbitrary
  // precision path carries exactly the digits this view needs and no more. Doing it
  // here covers every route into a render, including viewports loaded from outside
  // the zoom actions. Dispatching also refreshes the shared dapCtx that the viewport
  // reducers use for the NEXT zoom step, and the readout in the Zoom panel.
  const digits = requiredDapDigits(
    parseFloat(settings.viewport.size),
    subPixelsAcross(canvas.width, settings.render.antiAliasing),
  );
  if (digits !== settings.engine.dapPrecision) {
    store.dispatch({ type: 'engine/setDapPrecision', payload: digits });
    settings = { ...settings, engine: { ...settings.engine, dapPrecision: digits } };
  }

  if (settings.engine.processor === 'gpu') {
    renderGPU(settings);
  } else {
    renderCPU(settings, renderID);
  }
}

// Fast path: if iteration data is cached for these settings, replay buffers to the colorize worker
// and skip iteration entirely. Full path: terminates in-flight workers, rebuilds the worker pool
// to match workerCount, attempts to allocate cache buffers, then dispatches tiles pass by pass.
async function renderCPU(settings, id) {
  const { render } = settings;
  pendingCache = null; // abandon any in-progress cache build

  const effectiveStrides = render.progressive ? render.strides : [1];
  const tileSets = effectiveStrides.map(s => buildTileQueue(settings, s));
  const tilesTotal = tileSets.reduce((sum, t) => sum + t.length, 0);
  const coloringPayload = { ...settings, coloring: buildColoringSettings(settings.coloring), renderID: id };

  if (isCacheValid(settings)) {
    // ── Fast path: re-colorize from cache ─────────────────────────────
    colorizeWorker.postMessage({ type: 'settings', payload: coloringPayload });
    renderStartTime = performance.now();
    store.dispatch({ type: 'renderStatus/start', payload: { tilesTotal, fromCache: true } });
    setupColorizeListener(tilesTotal, renderStartTime, null);

    for (let i = 0; i < effectiveStrides.length; i++) {
      if (id !== renderID) return;
      for (const tile of tileSets[i]) {
        replayTileFromCache(tile, id);
      }
    }
    return;
  }

  // ── Full render ────────────────────────────────────────────────────
  tileCache = null;

  // Terminate and recreate all workers to cancel any in-flight iteration
  for (let i = 0; i < workerPool.length; i++) {
    workerPool[i].terminate();
    workerPool[i] = createIterateWorker();
  }
  // Add / remove workers to match the current workerCount setting
  if (render.workerCount >= workerPool.length) {
    for (let i = workerPool.length; i < render.workerCount; i++) {
      workerPool.push(createIterateWorker());
    }
  } else if (render.workerCount < workerPool.length) {
    for (let i = workerPool.length - 1; i >= render.workerCount; i--) {
      workerPool[i].terminate();
      workerPool.pop();
    }
  }

  // Perturbation needs its reference orbit before any tile can be iterated. This is
  // the only await between renderID assignment and dispatch, so re-check for a newer
  // render before continuing.
  let referenceOrbit = null;
  if (shouldPerturb(settings)) {
    try {
      referenceOrbit = await ensureReferenceOrbit(settings);
    } catch (err) {
      console.warn(`[render] reference orbit failed (${err.message}); falling back to direct iteration`);
    }
    if (id !== renderID) return;
    if (referenceOrbit?.escaped) {
      console.warn(
        `[render] reference orbit escaped at iteration ${referenceOrbit.length - 1} of ${settings.iteration.maxIter}; ` +
        `pixels outliving it will be counted as glitches`
      );
    }
  }

  perturbGlitches = 0;
  perturbRebases = 0;
  postAll({ type: 'settings', payload: referenceOrbit ? { ...settings, referenceOrbit } : settings });
  colorizeWorker.postMessage({ type: 'settings', payload: coloringPayload });

  // Initialize pending cache — may fail if AA is high and buffers are too large
  cacheProduced = false;
  try {
    const pendingStrides = new Map();
    effectiveStrides.forEach(stride => {
      const { width, height } = strideDimensions(settings, stride);
      pendingStrides.set(stride, { buf: new Float64Array(width * height * 2), width, height });
    });
    pendingCache = {
      snapshot: {
        viewport: settings.viewport,
        canvasWidth: settings.canvas.width,
        canvasHeight: settings.canvas.height,
        fractal: settings.fractal,
        iteration: settings.iteration,
        engine: settings.engine,
        antiAliasing: render.antiAliasing,
      },
      strides: pendingStrides,
    };
  } catch (e) {
    pendingCache = null;
    console.warn('Iteration cache disabled: buffer allocation failed.', e.message);
  }

  renderStartTime = performance.now();
  store.dispatch({ type: 'renderStatus/start', payload: { tilesTotal } });
  setupColorizeListener(tilesTotal, renderStartTime, () => {
    if (pendingCache) {
      tileCache = { snapshot: pendingCache.snapshot, strides: pendingCache.strides };
      pendingCache = null;
      cacheProduced = true;
    }
  });

  for (let i = 0; i < effectiveStrides.length; i++) {
    if (id !== renderID) return;
    await dispatchPass(tileSets[i], settings, id, saveTileToCache);
  }

  if (referenceOrbit && perturbGlitches > 0) {
    // Only reachable on iteration styles that cannot rebase (julia): there the delta
    // can still outgrow its reference with no valid index to restart from.
    console.warn(
      `[render] perturbation: ${perturbGlitches} glitched pixels — their delta diverged from the ` +
      `reference, so they render as interior. This style cannot rebase.`
    );
  }
  if (referenceOrbit) {
    // Rebases are normal on rebasing styles, so this is diagnostic only (hidden
    // unless the console shows verbose messages).
    console.debug(`[render] perturbation: ${perturbRebases} rebases, ${perturbGlitches} glitched pixels`);
  }
}

// Builds a tile queue for one stride pass, sorted by distance from center so the image
// resolves outward from the focal point. Edge tiles are clamped to avoid overdraw.
function buildTileQueue(settings, stride) {
  const { canvas, render } = settings;
  let { tileSize } = render;
  let imgDataW = Math.ceil(canvas.width / stride);
  let imgDataH = Math.ceil(canvas.height / stride);
  if (stride === 1 && render.antiAliasing) {
    imgDataW *= render.antiAliasing;
    imgDataH *= render.antiAliasing;
    tileSize *= render.antiAliasing;
  }
  // the dimensions of the grid of tiles
  let tilesW = Math.ceil(imgDataW / tileSize);
  let tilesH = Math.ceil(imgDataH / tileSize);
  // Center of screen at pixel resolution
  let centerX = imgDataW / 2;
  let centerY = imgDataH / 2;
  let tiles = [];
  for (let tileY = 0; tileY < tilesH; tileY++) {
    let y = tileY * tileSize;
    for (let tileX = 0; tileX < tilesW; tileX++) {
      let tile = {
        tileX,
        tileY,
        x: tileX * tileSize,
        y,
        w: tileX === tilesW - 1 ? (imgDataW % tileSize || tileSize) : tileSize,
        h: tileY === tilesH - 1 ? (imgDataH % tileSize || tileSize) : tileSize,
        stride: stride,
      };
      tile.distSq = (tile.x + tileSize / 2 - centerX) ** 2
                  + (tile.y + tileSize / 2 - centerY) ** 2;
      tiles.push(tile);
    }
  }
  tiles.sort((a, b) => a.distSq - b.distSq);
  return tiles;
}

// Pops the next tile off the shared queue and sends it to a specific worker.
function sendNextTile(worker, tiles) {
  worker.postMessage({
    type: 'iterate',
    payload: tiles.shift(),
  });
}

// Distributes tiles across the worker pool using a work-stealing pattern: each worker is seeded
// with one tile and immediately picks up the next when done. Resolves when all tiles are colorized.
// onTileSaved is called per tile to write results into the iteration cache.
function dispatchPass(tiles, settings, id, onTileSaved) {
  return new Promise(resolve => {
    let remaining = tiles.length;

    for (const worker of workerPool) {
      worker.onmessage = ({ data }) => {
        if (data.type === 'tileDone') {
          perturbGlitches += data.payload.glitched || 0;
          perturbRebases  += data.payload.rebases  || 0;
          onTileSaved?.(data.payload);
          colorizeWorker.postMessage({
            type: 'colorize',
            payload: { ...data.payload, renderID: id },
          });
          remaining--;
          if (remaining === 0) resolve();
          else if (tiles.length > 0) sendNextTile(worker, tiles);
        }
      }
    }

    const initialCount = Math.min(workerPool.length, tiles.length);
    for (let i = 0; i < initialCount; i++) {
      sendNextTile(workerPool[i], tiles);
    }
  });
}
