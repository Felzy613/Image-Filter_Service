// The skin filter — Mac and iPhone/iPad alike, no server.
//
// Same model and the same maths as the Python server this replaced (server/app.py, removed in
// 1.10.0; it is in the git history), which was tuned against test sets — see CLAUDE.md:
//   detect_skin():        work on a ≤768px copy. Segment the whole image (≤320px) and, for
//                         anything larger than one tile, overlapping square tiles, so small
//                         people and wide banners get the model's full 256×256 attention.
//                         Skin probability = P(body-skin) + P(face-skin), max over all
//                         passes; on images ≤256px, zero it where the colour can't be skin
//                         (saturated blue/green/violet, white, vivid red/orange); skin
//                         where > 0.3; grow by ~2px (elliptical, radius = longest side /
//                         384); filter when ≥0.1% of pixels are skin.
//   apply_grey_overlay(): bilinear-upscale the mask and blend grey (128) over the image,
//                         alpha = SKIN_OVERLAY_ALPHA × mask (1.0 = fully grey).
// Only difference: tiles bigger than 256px are shrunk to 256 (the model's input size) on a
// canvas instead of inside MediaPipe — same masks (measured), ~15% faster.
//
// Modes (option `mode` of analyzeDataUrl / filterUrl):
//   'full' (default) — the full tiling: 5–9 inferences for a typical 512–768px image.
//                      Use for pictures.
//   'fast'           — for video frames: the whole-image pass plus square tiles as tall as
//                      the frame, just enough to cover it (3 inferences for 16:9, 1 for a
//                      square frame). Undistorts wide frames; on 16:9 test frames it found
//                      the same skin as 'full' (≥98% of the server's), but it doesn't zoom
//                      in on small people (tiny-face crowd: 88% vs 95%).
//   'single'         — the whole-image pass only (1 inference). Fastest; misses skin on
//                      small/wide subjects (16:9 wide shot 91%, 4:1 banner 19%).
// Every inference costs about the same whatever the input size (the model always sees
// 256×256), so latency is set by the number of passes, not by the pixels sent.
//
// Loaded lazily by background.js with import(). Runs in the extension's background page;
// MediaPipe executes the model in WebAssembly (on the GPU via WebGL2 when available),
// entirely on the device.

import { ImageSegmenter } from './vision_bundle.js';

// --- detect_skin() tuning (the old server's values; see CLAUDE.md before changing) --------
export const SEG_WORK_MAX = 768;   // resolution tiles are cut from
const SEG_FULL_MAX = 320;          // the whole-image pass
const SEG_TILE = 384;              // tile size for large images
const SEG_TILE_MIN = 160;          // smallest tile for small images
const SEG_TILE_OVERLAP = 0.25;
const SEG_TILE_SKIP_MAX = 300;     // ≤ this: the whole-image pass is enough
const SEG_TILE_FLOOR = 64;         // thinner strips get the whole-image pass only
const SEG_TILE_MAX_COUNT = 16;
const SKIN_PROB_THRESHOLD = 0.3;   // P(body-skin) + P(face-skin) above this is skin
const SKIN_DILATE_PER_PX = 1 / 384;
// Images up to this size (longest side of the work copy) never grey pixels whose colour no
// skin has — tiny avatars/icons are stretched to the model's 256 and it hallucinates a head
// in a blue letter avatar (the old server's _not_skin_colour). Must stay ≤ SEG_FULL_MAX:
// the pixels are read back from the whole-image canvas, which is the work copy only then.
const SKIN_COLOUR_GATE_MAX = 256;
const SKIN_RATIO_THRESHOLD = 0.001;
const MODEL_INPUT = 256;           // selfie_multiclass_256x256
// Largest picture worth sending to analyzeDataUrl(): bigger ones are shrunk to this first.
// Smaller ones lose skin on small people (see the tiling notes in CLAUDE.md).
export const SEG_MAX = SEG_WORK_MAX;
const DOWNLOAD_TIMEOUT_MS = 12000;  // filterUrl()
const OUTPUT_MAX = 1280;           // load_image() max_dimension
const SVG_MIN = 300;               // rasterise vector images at least this big
export const OVERLAY_ALPHA = 1.0;  // 1.0 = fully grey
const BODY_SKIN = 2;               // confidence masks: 0 background, 1 hair, 2 body-skin,
const FACE_SKIN = 3;               // 3 face-skin, 4 clothes, 5 others

let segmenterPromise = null;
let activeSegmenter = null;
let generation = 0;           // bumped by release(): a load that finishes afterwards is dropped
const segmenterDelegates = new WeakMap();
const segmenterContexts = new WeakMap();  // segmenter → its WebGL2 context (CPU ones use one too)
export let delegate = null;   // 'GPU' or 'CPU', whichever loaded

// MediaPipe's WASM loader injects a <script> into document.body.
function ensureDocumentBody() {
    if (!document.body) {
        document.documentElement.appendChild(document.createElement('body'));
    }
}

// (Streaming the model in as a ReadableStream was measured to use MORE memory — ~66 MB more
// steady, ~80 MB higher peak — so the plain path is used.)
function createSegmenter(which, canvas) {
    const base = new URL('./', import.meta.url).href;
    return ImageSegmenter.createFromOptions(
        {
            // Only the SIMD build is bundled (Safari ≥ 16.4), so skip FilesetResolver.
            wasmLoaderPath: base + 'vision_wasm_internal.js',
            wasmBinaryPath: base + 'vision_wasm_internal.wasm'
        },
        {
            baseOptions: {
                modelAssetPath: base + 'selfie_multiclass_256x256.tflite',
                delegate: which
            },
            canvas,  // ours, so its context can be watched (assertAlive)
            runningMode: 'IMAGE',
            outputCategoryMask: false,
            outputConfidenceMasks: true
        }
    );
}

// The first inference compiles shaders / sets up the graph (hundreds of ms to over a
// second). Do it now, while the page is still loading, instead of on the first real
// picture. Also proves the delegate works, and self-tests the GPU mask sum (below) on a
// picture whose masks aren't uniform.
function warmUp(segmenter) {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const ctx = c.getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, 64, 64);
    gradient.addColorStop(0, '#2a4d7a');
    gradient.addColorStop(1, '#e8d2b0');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = '#d9a07a';
    ctx.beginPath();
    ctx.ellipse(40, 22, 14, 18, 0, 0, 2 * Math.PI);
    ctx.fill();
    segmenter.segment(c, result => {
        checkGpuSum(result.confidenceMasks);
        skinProbability(result.confidenceMasks);
    });
    assertAlive(segmenterContexts.get(segmenter));
}

// --- No questions to the GPU process --------------------------------------------------------
// In Safari WebGL runs in another process. Commands are queued to it, but a call that returns
// something (fenceSync, isEnabled, most getParameter…) waits until everything queued before it has
// been handled. macOS runs this page at its lowest priority while web pages load (it is hidden, so
// it is napped: priority 4, efficiency cores), where every such wait costs far more: 175 ms a
// picture instead of 95 (measured 2026-12-23, Safari 27.3). So the context MediaPipe works in
// answers these here:
//  - fences: MediaPipe makes ~17 per inference and never waits for one (they are for sharing
//    textures between contexts; there is one here, whose commands run in order, and the
//    readback at the end waits for all of them). It gets a stand-in.
//  - the state our own drawing has to put back (preservingGlState) is noted as it is set.
const glStates = new WeakMap();  // WebGL2 context → { caps, viewport, colorMask, activeTexture }
const SAVED_CAPS = ['BLEND', 'DEPTH_TEST', 'SCISSOR_TEST', 'STENCIL_TEST', 'CULL_FACE', 'DITHER',
    'RASTERIZER_DISCARD', 'SAMPLE_ALPHA_TO_COVERAGE', 'SAMPLE_COVERAGE'];
function answerHere(gl) {
    const state = {
        caps: new Map(SAVED_CAPS.map(name => [gl[name], gl.isEnabled(gl[name])])),
        viewport: Array.from(gl.getParameter(gl.VIEWPORT)),
        colorMask: Array.from(gl.getParameter(gl.COLOR_WRITEMASK)),
        activeTexture: gl.getParameter(gl.ACTIVE_TEXTURE)
    };
    glStates.set(gl, state);
    const real = {};
    for (const name of ['enable', 'disable', 'viewport', 'colorMask', 'activeTexture']) real[name] = gl[name].bind(gl);
    gl.enable = cap => { if (state.caps.has(cap)) state.caps.set(cap, true); real.enable(cap); };
    gl.disable = cap => { if (state.caps.has(cap)) state.caps.set(cap, false); real.disable(cap); };
    gl.viewport = (x, y, w, h) => { state.viewport = [x, y, w, h]; real.viewport(x, y, w, h); };
    gl.colorMask = (r, g, b, a) => { state.colorMask = [r, g, b, a]; real.colorMask(r, g, b, a); };
    gl.activeTexture = unit => { state.activeTexture = unit; real.activeTexture(unit); };
    gl.fenceSync = () => ({});
    gl.deleteSync = () => {};
    gl.isSync = sync => !!sync;
    gl.waitSync = () => {};
    // Not called today. If a MediaPipe upgrade starts to: wait for real, by finishing everything.
    gl.clientWaitSync = () => { gl.finish(); return gl.CONDITION_SATISFIED; };
    gl.getSyncParameter = () => { gl.finish(); return gl.SIGNALED; };
}
function makeEngineCanvas() {
    const canvas = document.createElement('canvas');
    const getContext = canvas.getContext;
    canvas.getContext = function (kind, attributes) {
        const context = getContext.call(canvas, kind, attributes);
        if (context && kind === 'webgl2' && !glStates.has(context)) answerHere(context);
        return context;
    };
    return canvas;
}

// A segmenter that has proved it works (one inference), not in use yet.
async function buildSegmenter(which) {
    const canvas = makeEngineCanvas();
    const segmenter = await createSegmenter(which, canvas);
    segmenterDelegates.set(segmenter, which);
    try {
        const gl = canvas.getContext('webgl2');  // the one MediaPipe made on it
        if (!gl) throw new Error('No WebGL context to watch');
        segmenterContexts.set(segmenter, gl);
        if (which === 'GPU') gpuSumEnabled = true;  // a new context: self-test it afresh
        warmUp(segmenter);
    } catch (error) {
        closeSegmenter(segmenter, { broken: true });
        throw error;
    }
    return segmenter;
}

// `broken`: it threw partway. Its WebAssembly was left in the middle of something, and close() can
// then wait forever for work that never finishes, freezing this page and every check with it
// (seen when one WebGL call threw). Dropped instead: garbage collection takes its memory.
function closeSegmenter(segmenter, { broken = false } = {}) {
    const gl = segmenterContexts.get(segmenter);
    segmenterContexts.delete(segmenter);
    for (const canvas of Object.values(segmenterCanvases.get(segmenter) || {})) canvas.width = canvas.height = 0;
    segmenterCanvases.delete(segmenter);
    if (!broken) {
        try { segmenter.close(); } catch { /* already gone */ }
    }
    // Free the GPU side now: Safari allows a page only so many live WebGL contexts.
    try {
        const ext = gl && !gl.isContextLost() && gl.getExtension('WEBGL_lose_context');
        if (ext) ext.loseContext();
    } catch { /* gone */ }
}

// --- GPU or CPU ---------------------------------------------------------------------------
// GPU (WebGL2) takes ~10–20 ms per inference in Safari on a Mac; the CPU (one WebAssembly
// thread) ~250 ms, i.e. 2 s for an ordinary photo. So the CPU is only a stopgap. Until 1.14.2 a
// single GPU failure meant CPU until the engine was released, which needs a pause in browsing:
// found live on an M4 Max (2026-12-16), 203 pictures at 5.7 s each and pages that took a minute,
// while a second engine in the same process ran on the GPU at 50 ms a picture.
// Now a GPU failure builds a new GPU segmenter at once. Only when that fails too, or it fails
// again soon after, does the CPU take over — for GPU_RETRY_MIN_MS, doubling up to
// GPU_RETRY_MAX_MS — and then a new GPU one is built beside it and swapped in once it works.
const GPU_RETRY_MIN_MS = 5000;
const GPU_RETRY_MAX_MS = 5 * 60000;
const GPU_STABLE_MS = 60000;     // no failure for this long: the next one counts as the first
let gpuFailures = 0;             // in a row (see GPU_STABLE_MS)
let gpuFailedAt = 0;
let gpuBlockedUntil = 0;         // use the CPU until then
let gpuComeback = null;          // the GPU segmenter being built while the CPU one works

// The last few failures, for the popup's stats and for finding out why (background.js keeps
// them in storage). No addresses or picture contents: only what MediaPipe / WebGL said.
export const failures = [];
function recordFailure(which, stage, error) {
    failures.push({
        at: Date.now(), delegate: which, stage,
        message: String((error && error.message) || error).slice(0, 300)
    });
    if (failures.length > 8) failures.shift();
}

function gpuFailed(stage, error) {
    recordFailure('GPU', stage, error);
    const now = Date.now();
    gpuFailures = now - gpuFailedAt > GPU_STABLE_MS + Math.max(0, gpuBlockedUntil - gpuFailedAt)
        ? 1 : gpuFailures + 1;
    gpuFailedAt = now;
    // The first failure: straight back to the GPU, on a new context. (A failed load is not
    // repeated at once: the CPU steps in.)
    gpuBlockedUntil = gpuFailures === 1 && stage === 'segment' ? 0
        : now + Math.min(GPU_RETRY_MAX_MS, GPU_RETRY_MIN_MS * 2 ** Math.max(0, gpuFailures - 2));
}

function adopt(segmenter) {
    activeSegmenter = segmenter;
    delegate = segmenterDelegates.get(segmenter);
    return segmenter;
}

// Load WASM + model (~0.3–0.6 s). Concurrent callers share the promise; a failed load is
// forgotten so the next call retries.
export function init() {
    if (!segmenterPromise) {
        const mine = generation;
        const loading = (async () => {
            ensureDocumentBody();
            let segmenter = null;
            if (Date.now() >= gpuBlockedUntil) {
                try {
                    segmenter = await buildSegmenter('GPU');
                } catch (error) {
                    gpuFailed('load', error);
                    console.warn('[Image Filter engine] GPU delegate unavailable, using CPU for now:', error);
                }
            }
            if (!segmenter) segmenter = await buildSegmenter('CPU');
            if (mine !== generation) {  // released meanwhile
                closeSegmenter(segmenter);
                throw new Error('Engine released while loading');
            }
            return adopt(segmenter);
        })();
        segmenterPromise = loading;
        loading.catch(() => { if (segmenterPromise === loading) segmenterPromise = null; });
    } else {
        tryGpuAgain();
    }
    return segmenterPromise;
}

// On the CPU and the GPU's time-out is over: build a GPU segmenter beside the CPU one, which
// keeps working meanwhile, and swap it in.
function tryGpuAgain() {
    if (gpuComeback || delegate !== 'CPU' || Date.now() < gpuBlockedUntil) return;
    const mine = generation;
    gpuComeback = (async () => {
        let gpu;
        try {
            gpu = await buildSegmenter('GPU');
        } catch (error) {
            if (mine === generation) gpuFailed('load', error);
            return;
        }
        if (mine !== generation || delegate !== 'CPU') {
            closeSegmenter(gpu);
            return;
        }
        const cpu = activeSegmenter;
        segmenterPromise = Promise.resolve(adopt(gpu));
        console.log('[Image Filter engine] back on the GPU');
        // A check that was just handed the CPU one runs before the next task: close it after.
        setTimeout(() => closeSegmenter(cpu), 0);
    })().finally(() => { gpuComeback = null; });
}

// Free the model, the WebAssembly instance and the GPU resources. background.js calls this
// after a minute with nothing to check; the next picture loads it again (~0.3–0.6 s, started
// as soon as a page opens). Only call it with no analysis in flight.
export function release() {
    const segmenter = activeSegmenter;
    generation++;
    activeSegmenter = null;
    segmenterPromise = null;
    delegate = null;
    gpuFailures = 0;  // the next load tries the GPU again
    gpuBlockedUntil = 0;
    if (segmenter) closeSegmenter(segmenter);
}

// A segmenter that failed once is never used again. MediaPipe moves an image-mode task's
// clock forward only when a result comes out, so after a call that fails partway, every later
// call reuses that timestamp and fails as well ("Packet timestamp mismatch … expected N+1 but
// received N") for as long as the segmenter lives. Found in Safari 27.2 on a Mac (1.14.0): one
// failure on the GPU switched to CPU, a second one stuck the CPU segmenter, and from then on
// every picture stayed hidden (the engine is only released after 10 idle minutes, which never
// came while pages kept sending pictures). The first failure itself was not reproduced: 144
// checks of every size pass in a Safari page on both GPU and CPU. (`failures` records the next.)
function discardSegmenter(segmenter, error) {
    if (segmenterDelegates.get(segmenter) === 'GPU') {
        if (segmenter === activeSegmenter) gpuFailed('segment', error);
    } else {
        recordFailure('CPU', 'segment', error);
    }
    if (segmenter === activeSegmenter) {
        activeSegmenter = null;
        segmenterPromise = null;
        delegate = null;
    }
    closeSegmenter(segmenter, { broken: true });
}

// Build a replacement (which kind: gpuFailed). Callers that hit the same broken segmenter share
// the replacement.
function replaceSegmenter(failed, error) {
    if (failed === activeSegmenter) {
        console.warn(`[Image Filter engine] ${segmenterDelegates.get(failed)} segmentation failed, ` +
            'starting a new segmenter:', error);
        discardSegmenter(failed, error);
    }
    return init();
}

// Python's round() (half to even), so sizes match the old server/app.py exactly.
function pyRound(x) {
    const r = Math.round(x);
    return (r - x === 0.5 && r % 2 !== 0) ? r - 1 : r;
}

export function fitWithin(w, h, max) {
    if (w <= max && h <= max) return { w, h };
    const r = Math.min(max / w, max / h);
    return { w: Math.max(1, pyRound(w * r)), h: Math.max(1, pyRound(h * r)) };
}

// --- Tiling -------------------------------------------------------------------------------
// The old server/app.py _tile_origins / _tiles: square { y, x, size } windows covering an h×w
// image, or [] if the whole-image pass is enough.
function tileOrigins(length, tile, step) {
    const origins = [];
    for (let o = 0; o <= Math.max(1, length - tile); o += step) origins.push(o);
    if (origins[origins.length - 1] !== length - tile) origins.push(Math.max(0, length - tile));
    return origins;
}

export function tilesFor(h, w) {
    const longest = Math.max(h, w);
    if (longest <= SEG_TILE_SKIP_MAX) return [];
    let tile = longest >= Math.floor(SEG_TILE * 5 / 3) ? SEG_TILE
        : Math.max(SEG_TILE_MIN, pyRound(longest * 0.6));
    tile = Math.min(tile, h, w);  // banners: square tiles as tall as the image
    if (tile < SEG_TILE_FLOOR || longest <= tile * 1.15) return [];
    const step = Math.max(1, Math.floor(tile * (1 - SEG_TILE_OVERLAP)));
    const tiles = [];
    for (const y of tileOrigins(h, tile, step)) {
        for (const x of tileOrigins(w, tile, step)) tiles.push({ y, x, size: tile });
    }
    return tiles.length <= SEG_TILE_MAX_COUNT ? tiles : [];
}

// 'fast' mode: square tiles as big as the short side, just enough to span the long side
// (none when the frame is already about square).
export function frameTiles(h, w) {
    const short = Math.min(h, w), long = Math.max(h, w);
    if (short < SEG_TILE_FLOOR || long <= short * 1.15) return [];
    const n = Math.ceil(long / short), tiles = [];
    for (let i = 0; i < n; i++) {
        const o = Math.round(i * (long - short) / (n - 1));
        tiles.push(w >= h ? { y: 0, x: o, size: short } : { y: o, x: 0, size: short });
    }
    return tiles;
}

// --- Pixel helpers --------------------------------------------------------------------------
// Reused scratch canvases. detect() is synchronous from start to end,
// so concurrent checks never interleave on them. Each segmenter has its own: canvases die with
// Safari's GPU process without a word (they kept old pixels: up to 13% of the skin missed), and
// the only sign is a lost WebGL context that is older than they are.
const segmenterCanvases = new WeakMap();
function scratch(segmenter, name, w, h) {
    let canvases = segmenterCanvases.get(segmenter);
    if (!canvases) segmenterCanvases.set(segmenter, canvases = {});
    let canvas = canvases[name];
    if (!canvas) canvas = canvases[name] = document.createElement('canvas');
    if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';  // closest to the old server's INTER_AREA shrink
    return { canvas, ctx };
}

// Mark in `mask` (W wide) the pixels of the dw×dh window at (ox, oy) where the sw×sh map `src`,
// resized to that window, is above the threshold: a bilinear resize with cv2.INTER_LINEAR geometry
// (pixel centres aligned), of which only "above or not" is kept. Skin is where the highest of all
// passes is above it, which is the same as any pass being above it. A resized pixel is never higher
// than the source pixels around it, so rows between two without skin are skipped.
function markSkin(src, sw, sh, mask, W, ox, oy, dw, dh) {
    const hot = new Uint8Array(sh);
    let any = false;
    for (let y = 0, i = 0; y < sh; y++) {
        for (const end = i + sw; i < end; i++) {
            if (src[i] > SKIN_PROB_THRESHOLD) { hot[y] = 1; any = true; i = end; break; }
        }
    }
    if (!any) return false;
    const fx = sw / dw, fy = sh / dh;
    const x0s = new Int32Array(dw), x1s = new Int32Array(dw), wxs = new Float32Array(dw);
    for (let x = 0; x < dw; x++) {
        const sx = Math.max(0, (x + 0.5) * fx - 0.5);
        const x0 = Math.min(Math.floor(sx), sw - 1);
        x0s[x] = x0;
        x1s[x] = Math.min(x0 + 1, sw - 1);
        wxs[x] = sx - x0;
    }
    for (let y = 0; y < dh; y++) {
        const sy = Math.max(0, (y + 0.5) * fy - 0.5);
        const y0 = Math.min(Math.floor(sy), sh - 1), y1 = Math.min(y0 + 1, sh - 1);
        if (!hot[y0] && !hot[y1]) continue;
        const r0 = y0 * sw, r1 = y1 * sw;
        const wy = sy - y0, o = (oy + y) * W + ox;
        for (let x = 0; x < dw; x++) {
            const a = src[r0 + x0s[x]], b = src[r0 + x1s[x]];
            const c = src[r1 + x0s[x]], d = src[r1 + x1s[x]];
            const top = a + (b - a) * wxs[x], bottom = c + (d - c) * wxs[x];
            if (Math.fround(top + (bottom - top) * wy) > SKIN_PROB_THRESHOLD) mask[o + x] = 1;
        }
    }
    return true;
}

// Dilate a 0/1 mask with OpenCV's MORPH_ELLIPSE (2r+1)×(2r+1) kernel — row dy of the kernel
// spans ±round(√(r² − dy²)) — ignoring pixels outside the image (cv2.dilate's default).
function dilateEllipse(mask, w, h, r) {
    const halves = [];
    for (let dy = -r; dy <= r; dy++) halves.push(Math.round(r * Math.sqrt((r * r - dy * dy) / (r * r))));
    const used = new Uint8Array(h);  // rows with any skin: the others add nothing
    for (let y = 0; y < h; y++) used[y] = mask.subarray(y * w, (y + 1) * w).includes(1) ? 1 : 0;
    // Horizontal dilation once per distinct half-width, via per-row prefix counts.
    const rows = new Map();
    const prefix = new Int32Array(w + 1);
    for (const k of new Set(halves)) {
        if (k === 0) { rows.set(0, mask); continue; }
        const out = new Uint8Array(w * h);
        for (let y = 0; y < h; y++) {
            if (!used[y]) continue;
            const o = y * w;
            for (let x = 0; x < w; x++) prefix[x + 1] = prefix[x] + mask[o + x];
            for (let x = 0; x < w; x++) {
                out[o + x] = prefix[Math.min(w, x + k + 1)] - prefix[Math.max(0, x - k)] > 0 ? 1 : 0;
            }
        }
        rows.set(k, out);
    }
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        const o = y * w;
        for (let i = 0; i < halves.length; i++) {
            const sy = y + i - r;
            if (sy < 0 || sy >= h || !used[sy]) continue;
            const src = rows.get(halves[i]), so = sy * w;
            for (let x = 0; x < w; x++) out[o + x] |= src[so + x];
        }
    }
    return out;
}

// Pixels (1 = can't be skin) whose colour no human skin has, grown by 1px so anti-aliased
// edges go with them — _not_skin_colour() in the old server/app.py, same rules on OpenCV's 8-bit HSV
// (H 0..255 = 0..360°, rounded the same way):
//   saturated blue/cyan/green/violet (hue 80°–290°, S > 0.55), near-white (S ≤ 0.08, V ≥ 0.92),
//   vivid bright red/orange/pink (S > 0.8, V > 0.6).
// Browns, tans, pinks and greys are left alone: black-and-white and tinted photos must still
// be filtered.
function notSkinColour(rgba, w, h) {
    const bad = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < bad.length; i++, p += 4) {
        const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
        const v = Math.max(r, g, b), diff = v - Math.min(r, g, b);
        const s = v ? Math.round(255 * diff / v) : 0;
        let hue = 0;
        if (diff) {
            const raw = v === r ? g - b : v === g ? b - r + 2 * diff : r - g + 4 * diff;
            hue = Math.round(256 * raw / (6 * diff));
            if (hue < 0) hue += 256;
        }
        if ((s > 140 && hue >= 57 && hue <= 206) || (s <= 20 && v >= 235) || (s > 204 && v > 153)) {
            bad[i] = 1;
        }
    }
    // 3×3 box dilation (cv2.dilate with np.ones((3, 3))): rows, then columns.
    const rows = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        const o = y * w;
        for (let x = 0; x < w; x++) {
            rows[o + x] = bad[o + x] | (x > 0 ? bad[o + x - 1] : 0) | (x < w - 1 ? bad[o + x + 1] : 0);
        }
    }
    const grown = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        const o = y * w;
        for (let x = 0; x < w; x++) {
            grown[o + x] = rows[o + x] | (y > 0 ? rows[o - w + x] : 0) | (y < h - 1 ? rows[o + w + x] : 0);
        }
    }
    return grown;
}

// --- Reading P(skin) ----------------------------------------------------------------------
// With the GPU delegate the masks are WebGL textures, and MPMask.getAsFloat32Array() reads
// each back as RGBA float32 (16 bytes per pixel) behind its own GPU sync — two masks per
// pass made that ~60% of the time in the simulator. Instead add body + face on the GPU, in
// MediaPipe's own WebGL2 context, as 16-bit fixed point (error ≤ 1/131070, far too small to
// move the 0.3 threshold). The sums of all passes of a picture go below each other into one RGBA8
// texture (the "strip"), read back once at the end: every readback waits for the GPU, and an
// ordinary photo takes 7–10 passes (173 → 117 ms a picture in the extension, identical masks).
// The warm-up self-test compares it with the float path; on any mismatch or GL error the engine
// quietly reads floats instead.
const SUM_VS = `#version 300 es
void main() {
    vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
const SUM_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_body;
uniform sampler2D u_face;
uniform int u_top;
uniform vec2 u_tag;
out vec4 color;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy) - ivec2(0, u_top);
    float s = texelFetch(u_body, p, 0).r + texelFetch(u_face, p, 0).r;
    float v = floor(clamp(s, 0.0, 1.0) * 65535.0 + 0.5);
    float hi = floor(v / 256.0);
    color = vec4(hi, v - hi * 256.0, u_tag) / 255.0;
}`;
let gpuSumEnabled = true;          // cleared by the self-test or any GL failure
const gpuSummers = new WeakMap();  // WebGL2 context → { program, … } or false (unusable)

function gpuSummer(gl) {
    let summer = gpuSummers.get(gl);
    if (summer !== undefined) return summer;
    summer = false;
    try {
        const program = gl.createProgram();
        for (const [type, source] of [[gl.VERTEX_SHADER, SUM_VS], [gl.FRAGMENT_SHADER, SUM_FS]]) {
            const shader = gl.createShader(type);
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
            gl.attachShader(program, shader);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
        // A float texture with LINEAR filtering can be "incomplete" (texelFetch then reads 0):
        // a sampler reads the masks as NEAREST without touching their own settings.
        const nearest = gl.createSampler();
        gl.samplerParameteri(nearest, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.samplerParameteri(nearest, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        summer = {
            program,
            nearest,
            uBody: gl.getUniformLocation(program, 'u_body'),
            uFace: gl.getUniformLocation(program, 'u_face'),
            uTop: gl.getUniformLocation(program, 'u_top'),
            uTag: gl.getUniformLocation(program, 'u_tag'),
            vao: gl.createVertexArray(),
            fbo: gl.createFramebuffer(),
            tex: gl.createTexture(),
            w: 0, h: 0, pixels: null
        };
    } catch (error) {
        console.warn('[Image Filter engine] GPU mask sum unavailable:', error);
    }
    gpuSummers.set(gl, summer);
    return summer;
}

// Run fn with every piece of GL state it may touch saved and restored, so MediaPipe finds
// its context exactly as it left it. (What Safari would have to ask the GPU process for comes from
// answerHere; the bindings below it keeps in this process.)
function preservingGlState(gl, fn) {
    const state = glStates.get(gl);
    const caps = [...state.caps];
    const viewport = state.viewport, colorMask = state.colorMask, activeTexture = state.activeTexture;
    const saved = {
        drawFb: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING),
        readFb: gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),
        program: gl.getParameter(gl.CURRENT_PROGRAM),
        vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
        packBuffer: gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING),
        packAlignment: gl.getParameter(gl.PACK_ALIGNMENT),
        units: []
    };
    for (let i = 0; i < 2; i++) {
        gl.activeTexture(gl.TEXTURE0 + i);
        saved.units.push([gl.getParameter(gl.TEXTURE_BINDING_2D), gl.getParameter(gl.SAMPLER_BINDING)]);
    }
    try {
        for (const [cap, on] of caps) if (on) gl.disable(cap);
        gl.colorMask(true, true, true, true);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
        return fn();
    } finally {
        saved.units.forEach(([tex, sampler], unit) => {
            gl.activeTexture(gl.TEXTURE0 + unit);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.bindSampler(unit, sampler);
        });
        gl.activeTexture(activeTexture);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, saved.drawFb);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, saved.readFb);
        gl.useProgram(saved.program);
        gl.bindVertexArray(saved.vao);
        gl.viewport(...viewport);
        gl.colorMask(...colorMask);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, saved.packBuffer);
        gl.pixelStorei(gl.PACK_ALIGNMENT, saved.packAlignment);
        for (const [cap, on] of caps) if (on) gl.enable(cap);
    }
}

// A lost WebGL context (Safari's GPU process restarted, or it took the context away) raises no
// error anywhere: MediaPipe goes on "working" and every mask reads back as zeros, i.e. "no
// skin" — the picture would be shown unfiltered (found 2026-12-16 with WEBGL_lose_context: a
// face came back clean in 5 ms, every time). So no mask counts unless its context is still
// alive after it was read, and the GPU sum carries its own proof (the tag its shader writes).
class ContextLostError extends Error {
    constructor() { super('WebGL context lost'); this.name = 'ContextLostError'; }
}
function contextOf(mask) {
    return (mask.hasWebGLTexture() && mask.canvas && mask.canvas.getContext('webgl2')) || null;
}
function assertAlive(gl) {
    if (gl && gl.isContextLost()) throw new ContextLostError();
}

// The sums of one picture's passes, below each other in one texture. sizes: [w, h] per pass.
// Every pixel is written with the picture's own tag (1…65535) in its other two bytes, and
// readStrip refuses the lot if one is missing: the texture still holds the previous picture's
// masks, and one of those must never pass for this picture's ("no skin").
let lastTag = 0;
function startStrip(sizes) {
    lastTag = lastTag % 65535 + 1;
    let top = 0;
    const cells = sizes.map(([w, h]) => {
        const cell = { top, w, h };
        top += h;
        return cell;
    });
    return { gl: null, tag: lastTag, w: Math.max(...sizes.map(size => size[0])), h: top, cells };
}

// The strip couldn't be drawn or read although its context is alive: read floats instead.
class StripError extends Error {
    constructor(message) { super(message); this.name = 'StripError'; }
}

// Queue body + face of pass `index` into the strip; false when that isn't possible.
function drawToStrip(strip, index, body, face) {
    const gl = body.canvas && body.canvas.getContext('webgl2');
    assertAlive(gl);
    const cell = strip.cells[index];
    if (!gl || !glStates.has(gl) || body.width !== cell.w || body.height !== cell.h) return false;
    const summer = gpuSummer(gl);
    if (!summer) return false;
    const texBody = body.getAsWebGLTexture(), texFace = face.getAsWebGLTexture();
    preservingGlState(gl, () => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, summer.fbo);
        if (!strip.gl && (summer.w < strip.w || summer.h < strip.h)) {  // nothing in it yet
            summer.w = Math.max(summer.w, strip.w);
            summer.h = Math.max(summer.h, strip.h);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, summer.tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, summer.w, summer.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, summer.tex, 0);
        }
        [texBody, texFace].forEach((tex, unit) => {
            gl.activeTexture(gl.TEXTURE0 + unit);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.bindSampler(unit, summer.nearest);
        });
        gl.useProgram(summer.program);
        gl.uniform1i(summer.uBody, 0);
        gl.uniform1i(summer.uFace, 1);
        gl.uniform1i(summer.uTop, cell.top);
        gl.uniform2f(summer.uTag, strip.tag & 255, strip.tag >> 8);
        gl.bindVertexArray(summer.vao);
        gl.viewport(0, cell.top, cell.w, cell.h);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    strip.gl = gl;
    return true;
}

// The strip's sums, one Float32Array per pass (null for a pass not in `drawn`).
function readStrip(strip, drawn) {
    const gl = strip.gl, summer = gpuSummer(gl), size = strip.w * strip.h;
    if (!summer.pixels || summer.pixels.length < size) summer.pixels = new Uint32Array(size);
    const pixels = summer.pixels.fill(0, 0, size);
    preservingGlState(gl, () => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, summer.fbo);
        gl.readPixels(0, 0, strip.w, strip.h, gl.RGBA, gl.UNSIGNED_BYTE,
            new Uint8Array(pixels.buffer, 0, size * 4));
    });
    assertAlive(gl);
    // As 32-bit numbers (every Safari device is little-endian): tag << 16 | low byte << 8 | high byte.
    let wrong = 0;
    const sums = strip.cells.map(({ top, w, h }, index) => {
        if (!drawn[index]) return null;
        const out = new Float32Array(w * h);
        for (let y = 0, i = 0; y < h; y++) {
            for (let j = (top + y) * strip.w, end = j + w; j < end; i++, j++) {
                const v = pixels[j];
                wrong |= (v >>> 16) ^ strip.tag;
                out[i] = ((v & 255) * 256 + ((v >>> 8) & 255)) / 65535;
            }
        }
        return out;
    });
    if (wrong) throw new StripError('GPU mask sum was not drawn');
    return sums;
}

function sumOnCpu(body, face) {
    const a = body.getAsFloat32Array(), b = face.getAsFloat32Array();
    const out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = a[i] + b[i];
    return out;
}

// P(body-skin) + P(face-skin) of one pass, read back at once; call inside the segment callback.
function skinProbability(masks) {
    const body = masks[BODY_SKIN], face = masks[FACE_SKIN];
    const gl = contextOf(body);
    const sum = sumOnCpu(body, face);
    assertAlive(gl);  // lost: the floats read as zeros
    return sum;
}

// Self-test at warm-up: the GPU sum must match the float readback on a non-uniform mask.
function checkGpuSum(masks) {
    const body = masks[BODY_SKIN], face = masks[FACE_SKIN];
    if (!gpuSumEnabled || !body.hasWebGLTexture()) return;
    let ok = false;
    try {
        // Second of two cells, so that the offset is tested as well.
        const strip = startStrip([[body.width, 1], [body.width, body.height]]);
        const gpu = drawToStrip(strip, 1, body, face) && readStrip(strip, [false, true])[1];
        const cpu = sumOnCpu(body, face);
        let maxDiff = 0, spread = 0;
        for (let i = 0; gpu && i < cpu.length; i++) {
            maxDiff = Math.max(maxDiff, Math.abs(gpu[i] - Math.min(1, Math.max(0, cpu[i]))));
            spread = Math.max(spread, Math.abs(cpu[i] - cpu[0]));
        }
        ok = !!gpu && maxDiff < 1e-3 && spread > 1e-3;
        if (!ok) console.warn('[Image Filter engine] GPU mask sum self-test failed', { maxDiff, spread });
    } catch (error) {
        console.warn('[Image Filter engine] GPU mask sum self-test failed:', error);
    }
    gpuSumEnabled = ok;
}

// --- Detection ------------------------------------------------------------------------------
// One inference on `input`. Its skin probability goes into the strip (returns null), or comes back
// as floats when it can't. The callback form of segment() reads the two masks in place instead of
// copying all six.
function segmentPass(segmenter, input, strip, index) {
    let own = null;
    segmenter.segment(input, result => {
        const masks = result.confidenceMasks;
        const body = masks[BODY_SKIN], face = masks[FACE_SKIN];
        if (gpuSumEnabled && body.hasWebGLTexture() && face.hasWebGLTexture()) {
            try {
                if (drawToStrip(strip, index, body, face)) return;
            } catch (error) {
                assertAlive(contextOf(body));  // lost: the floats would read as zeros too
                console.warn('[Image Filter engine] GPU mask sum failed, reading floats:', error);
            }
            gpuSumEnabled = false;
        }
        own = { sum: skinProbability(masks), w: body.width, h: body.height };
    });
    assertAlive(segmenterContexts.get(segmenter));
    return own;
}

// Every pass of a picture: [{ sum, w, h }]. `inputs` draws the input of pass i and returns it.
function segmentAll(segmenter, inputs, sizes) {
    for (;;) {
        const strip = startStrip(sizes);
        // Drawing an input is outside bySegmenter: a picture that can't be drawn is no reason to
        // replace the segmenter.
        const own = inputs.map((draw, i) => {
            const input = draw();
            return bySegmenter(() => segmentPass(segmenter, input, strip, i));
        });
        const drawn = own.map(result => !result);
        if (!drawn.includes(true)) return own;
        try {
            const sums = bySegmenter(() => readStrip(strip, drawn));
            return own.map((result, i) => result || { sum: sums[i], w: sizes[i][0], h: sizes[i][1] });
        } catch (error) {
            if (!(error instanceof StripError)) throw error;
            console.warn('[Image Filter engine] GPU mask sum failed, reading floats:', error);
            gpuSumEnabled = false;  // once more, without it
        }
    }
}

// Runs `work`; what it throws is marked as the segmenter's fault (checkPicture replaces it then).
function bySegmenter(work) {
    try {
        return work();
    } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)),
            { fromSegmenter: true });
    }
}

function detect(segmenter, source, w, h, mode) {
    const work = fitWithin(w, h, SEG_WORK_MAX);
    const W = work.w, H = work.h;
    const tiles = mode === 'single' ? [] : mode === 'fast' ? frameTiles(H, W) : tilesFor(H, W);

    // Work copy (only needed to cut tiles from); white under transparent pixels.
    let workCanvas = null;
    if (tiles.length) {
        const s = scratch(segmenter, 'work', W, H);
        s.ctx.fillStyle = '#ffffff';
        s.ctx.fillRect(0, 0, W, H);
        s.ctx.drawImage(source, 0, 0, W, H);
        workCanvas = s.canvas;
    }
    const full = fitWithin(W, H, SEG_FULL_MAX);
    const f = scratch(segmenter, 'full', full.w, full.h);
    f.ctx.fillStyle = '#ffffff';
    f.ctx.fillRect(0, 0, full.w, full.h);
    f.ctx.drawImage(workCanvas || source, 0, 0, full.w, full.h);

    const t0 = performance.now();
    const passes = [{ y: 0, x: 0, w: W, h: H }, ...tiles.map(({ y, x, size }) => ({ y, x, w: size, h: size }))];
    const side = tiles.length ? Math.min(tiles[0].size, MODEL_INPUT) : 0;  // all tiles are one size
    const results = segmentAll(segmenter,
        [() => f.canvas, ...tiles.map(({ y, x, size }) => () => {
            const tile = scratch(segmenter, 'tile', side, side);
            tile.ctx.drawImage(workCanvas, x, y, size, size, 0, 0, side, side);
            return tile.canvas;
        })],
        [[full.w, full.h], ...tiles.map(() => [side, side])]);

    const t1 = performance.now();
    let mask = new Uint8Array(W * H);
    let anySkin = false;
    results.forEach(({ sum, w: sw, h: sh }, i) => {
        const { y, x, w: dw, h: dh } = passes[i];
        if (markSkin(sum, sw, sh, mask, W, x, y, dw, dh)) anySkin = true;
    });
    // Tiny images: no skin where the colour can't be skin. The whole-image canvas `f` is
    // the work copy here (it only shrinks above SEG_FULL_MAX ≥ SKIN_COLOUR_GATE_MAX).
    if (anySkin && Math.max(W, H) <= SKIN_COLOUR_GATE_MAX) {
        const notSkin = notSkinColour(f.ctx.getImageData(0, 0, W, H).data, W, H);
        for (let i = 0; i < mask.length; i++) if (notSkin[i]) mask[i] = 0;
    }
    if (anySkin) mask = dilateEllipse(mask, W, H, Math.max(1, pyRound(Math.max(W, H) * SKIN_DILATE_PER_PX)));

    // Run-length encode (alternating runs, starting with not-skin): a few hundred numbers
    // instead of hundreds of thousands of pixels, cheap to send to the content script.
    const runs = [];
    let current = 0, length = 0, skinCount = 0;
    for (let i = 0; i < mask.length; i++) {
        const isSkin = mask[i];
        skinCount += isSkin;
        if (isSkin === current) {
            length++;
        } else {
            runs.push(length);
            current = isSkin;
            length = 1;
        }
    }
    runs.push(length);
    const skinRatio = skinCount / mask.length;
    return {
        containsSkin: skinRatio >= SKIN_RATIO_THRESHOLD,
        skinRatio,
        mask: { w: W, h: H, runs },
        passes: passes.length,
        segmentMs: t1 - t0,
        postMs: performance.now() - t1
    };
}

// Find skin in a picture. `decode` gives it decoded, { source, w, h, close }, and may be called
// again: a segmenter that breaks is replaced and the picture tried once more — on the GPU with a
// new context, then (if that breaks as well) on the CPU. After that this picture fails: it
// stays hidden and is retried later, on a working segmenter.
// It is decoded anew for every attempt, and only once the segmenter exists: when Safari's GPU
// process dies, decoded pictures and canvases go blank with it ("no skin"), and the only sign
// is that a WebGL context older than the picture is lost. `use(image, analysis)` makes the result.
export async function checkPicture(decode, mode, use) {
    let segmenter = await init();
    for (let attempt = 1; ; attempt++) {
        const image = await decode();
        try {
            return await use(image, detect(segmenter, image.source, image.w, image.h, mode));
        } catch (error) {
            // Only a failing segmenter is replaced (not e.g. a tainted canvas).
            if (!brokeSegmenter(error)) throw error;
            if (attempt === 3) {
                discardSegmenter(segmenter, error);
                throw error;
            }
            segmenter = await replaceSegmenter(segmenter, error);
        } finally {
            image.close();
        }
    }
}
const modeOf = options => (['fast', 'single'].includes(options.mode) ? options.mode : 'full');

function brokeSegmenter(error) {
    return !!(error && error.fromSegmenter && error.name !== 'SecurityError');
}

// Grey overlay: paint the small mask as grey with alpha, then let drawImage's bilinear
// upscale + source-over blend compute (1 − a)·image + a·grey — apply_grey_overlay().
export function paintOverlay(ctx, mask, width, height, alpha = OVERLAY_ALPHA) {
    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = mask.w;
    maskCanvas.height = mask.h;
    const mctx = maskCanvas.getContext('2d');
    const pixels = mctx.createImageData(mask.w, mask.h);
    const data = pixels.data;
    const a = Math.round(255 * alpha);
    let p = 0, isSkin = false;
    for (const run of mask.runs) {
        if (isSkin) {
            for (let end = p + run; p < end; p++) {
                const o = p * 4;
                data[o] = 128; data[o + 1] = 128; data[o + 2] = 128; data[o + 3] = a;
            }
        } else {
            p += run;
        }
        isSkin = !isSkin;
    }
    mctx.putImageData(pixels, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(maskCanvas, 0, 0, width, height);
    maskCanvas.width = maskCanvas.height = 0;  // free now, not at the next GC
}

// --- Decoding -------------------------------------------------------------------------------
// Size of an SVG that reports none: its viewBox, else CSS's default 300×150. (Safari
// normally reports one itself: 300×150, or 150px tall at the viewBox's aspect ratio.)
async function svgSize(blob) {
    const m = /viewBox\s*=\s*["']\s*[-+\d.eE]+[\s,]+[-+\d.eE]+[\s,]+([+\d.eE]+)[\s,]+([+\d.eE]+)/
        .exec(await blob.text());
    const w = m ? parseFloat(m[1]) : 0, h = m ? parseFloat(m[2]) : 0;
    return w > 0 && h > 0 ? { w, h } : { w: 300, h: 150 };
}

// Decode to something drawImage accepts. createImageBitmap(blob) is fastest, but Safari
// rejects SVG with InvalidStateError, so fall back to an <img>, rasterised onto a canvas
// before its object URL is revoked. Vector images are drawn at least SVG_MIN px (Safari
// sizes a viewBox-only SVG 150px tall) so they aren't analysed postage-stamp small.
async function decodeBlob(blob) {
    try {
        const bitmap = await createImageBitmap(blob);
        return { source: bitmap, w: bitmap.width, h: bitmap.height, close: () => bitmap.close() };
    } catch (bitmapError) {
        const objectUrl = URL.createObjectURL(blob);
        try {
            const img = new Image();
            img.src = objectUrl;
            await img.decode();
            let w = img.naturalWidth, h = img.naturalHeight;
            const isSvg = /svg/i.test(blob.type) || !w || !h;
            if (!w || !h) ({ w, h } = await svgSize(blob));
            if (isSvg && Math.max(w, h) < SVG_MIN) {
                const scale = SVG_MIN / Math.max(w, h);
                w *= scale;
                h *= scale;
            }
            const size = fitWithin(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)), OUTPUT_MAX);
            const canvas = document.createElement('canvas');
            canvas.width = size.w;
            canvas.height = size.h;
            canvas.getContext('2d').drawImage(img, 0, 0, size.w, size.h);
            return { source: canvas, w: size.w, h: size.h, close: () => {} };
        } catch (imgError) {
            throw new Error(`Cannot decode image (${blob.type || 'unknown type'}): ` +
                `${bitmapError && bitmapError.message}; ${imgError && imgError.message}`);
        } finally {
            URL.revokeObjectURL(objectUrl);
        }
    }
}

// Full pipeline for an image we only have a URL for (the page wouldn't let the content
// script read its pixels). The background page may fetch any site the extension is
// allowed on, so it downloads and filters the image itself.
// `check` does the checking (native.js passes its own; it also gets the file).
export async function filterUrl(url, options = {}, check = checkPicture) {
    const t0 = performance.now();
    // Give up before the content script does (20 s), so a dead host frees its place and is retried.
    const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`Image download failed: ${response.status}`);
    const blob = await response.blob();
    let decodeMs = 0;
    return check(async () => {
        const image = await decodeBlob(blob);
        decodeMs = performance.now() - t0;
        return image;
    }, modeOf(options), (image, analysis) => {
        let filteredImageUrl = null;
        if (analysis.containsSkin) {
            const out = fitWithin(image.w, image.h, OUTPUT_MAX);
            const canvas = document.createElement('canvas');
            canvas.width = out.w;
            canvas.height = out.h;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';  // JPEG has no alpha
            ctx.fillRect(0, 0, out.w, out.h);
            ctx.drawImage(image.source, 0, 0, out.w, out.h);
            paintOverlay(ctx, analysis.mask, out.w, out.h);
            filteredImageUrl = canvas.toDataURL('image/jpeg', 0.9);
            canvas.width = canvas.height = 0;
        }
        return { ...analysis, mask: undefined, filteredImageUrl, decodeMs };
    }, blob);
}

// Segment a picture the content script already shrank (≤ SEG_MAX) and sent as a data URL. The
// mask comes back at work resolution (≤768px), run-length encoded; callers upscale it bilinearly.
// options.mode: 'full' (default), 'fast' (video frames) or 'single' — see the top.
export async function analyzeDataUrl(dataUrl, options = {}) {
    const t0 = performance.now();
    const blob = await (await fetch(dataUrl)).blob();
    let decodeMs = 0;
    return checkPicture(async () => {
        const image = await decodeBlob(blob);
        decodeMs = performance.now() - t0;
        return image;
    }, modeOf(options), (image, analysis) => ({ ...analysis, decodeMs }));
}
