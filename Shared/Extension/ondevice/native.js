// The Mac's filter engine: the native side of the extension (macOS/Extension/NativeFilter.swift,
// Core ML and Vision on the Neural Engine), with the same functions as engine.js.
//
// It is only trusted while it proves itself. It must pass its self-test (a picture with a known
// face) before the first picture, and every answer must carry the picture's number, its length and
// a mask of exactly width x height pixels. Whatever goes wrong - no Apple silicon, an older macOS,
// a crash, no answer, an odd one - that picture is checked by engine.js instead (WebGL, as on the
// iPhone), which fails closed itself. After a few failures in a row everything goes there for a
// while. engine.js loads its model only when it is needed.

import * as web from './engine.js';

const APP_ID = 'FelzyTech.Image-Filter-Service';
const START_MS = 20000;        // the very first start prepares the model for this Mac's Neural Engine
const ANSWER_MS = 8000;        // well inside the content script's 20 s, with time left for engine.js
const TOO_SLOW_MS = 1200;      // self-test time from which engine.js is the better choice
const FAILURES_MAX = 3;        // in a row
const RETRY_MIN_MS = 60000;
const RETRY_MAX_MS = 30 * 60000;
const DOWNLOAD_MAX = 12e6;     // bytes sent over for filterUrl(); larger files go to engine.js
const MASK_MAX = 768;

// Safari refuses an extension's native messages (SFErrorDomain error 3) while about 150 of them are
// active, and each counts for 5.0 to 5.5 s, however soon it was answered (measured in Safari 27.3:
// 60 pictures and a video together reached it). So waiting pictures travel together, and messages
// are rationed: at most BURST + 5.5 x PER_SECOND = 141 are ever active. Another Safari may allow
// fewer: every refusal makes the ration smaller, until the background page ends.
const MESSAGES_AT_ONCE = 3;    // after a failure one, until there is a good answer
const PICTURES_A_MESSAGE = 6;
const LENGTH_A_MESSAGE = 6e6;  // characters of data: URLs (a single picture may be longer)
const BURST = 20;
const PER_SECOND = 22;        // also the most frames a second for a video
const REST = -9;               // the allowance after a refusal: at least half a second without messages
const SMALLER = 0.6;
const SMALLEST = 0.15;
const TRIES = 3;               // for a refused picture, then engine.js checks it

const SKIN_RATIO_THRESHOLD = 0.001;  // as in engine.js and SkinDetector.swift

export let delegate = null;            // 'Neural Engine', or engine.js' 'GPU' / 'CPU'
export const failures = web.failures;  // one list, for the background page's record

let starting = null;      // init() in progress or done
let native = false;       // the native side passed its self-test and works
let failuresInARow = 0;
let pauses = 0;           // times in a row it was given up on
let retryAt = 0;          // not before this (Infinity: this Mac can't)
let retrying = false;
let nextId = 1;
let waiting = [];         // pictures not sent yet: { id, picture, mode, tries, resolve, reject }
let sending = 0;          // messages on their way
let allowance = BURST;    // messages that may be sent now
let countedAt = 0;        // when that was worked out
let ration = 1;           // the part of BURST and PER_SECOND in use
let resting = false;      // a timer goes on with them

class NativeError extends Error {}

function note(stage, error) {
    failures.push({
        at: Date.now(), delegate: 'Neural Engine', stage,
        message: String((error && error.message) || error).slice(0, 300)
    });
    if (failures.length > 8) failures.shift();
}

function send(message, ms) {
    let timer;
    const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new NativeError(`no answer in ${ms} ms`)), ms);
    });
    return Promise.race([browser.runtime.sendNativeMessage(APP_ID, message), late])
        .catch(error => { throw error instanceof NativeError ? error : new NativeError((error && error.message) || String(error)); })
        .finally(() => clearTimeout(timer));
}

async function startNative() {
    try {
        const answer = await send({ command: 'filterStart' }, START_MS);
        // An answer without `engine` comes from an older native side, still running after an update.
        if (!answer || answer.ok !== true || !answer.engine) throw new NativeError((answer && answer.error) || 'no engine');
        if (!(answer.testMs < TOO_SLOW_MS)) throw new NativeError(`too slow here: ${Math.round(answer.testMs)} ms`);
        native = true;
        failuresInARow = 0;
        delegate = answer.engine;
        return true;
    } catch (error) {
        if (error.message === 'unsupported') {
            retryAt = Infinity;  // nothing broken: this Mac can't
        } else {
            note('start', error);
            pause();
        }
        return false;
    }
}

function pause() {
    native = false;
    const left = waiting, error = new NativeError('given up on for now');
    waiting = [];
    error.counted = true;
    for (const entry of left) entry.reject(error);  // engine.js checks them
    retryAt = Date.now() + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** pauses);
    pauses++;
}

// Once per message: its pictures all fail with the same error.
function nativeFailed(error) {
    if (error.counted) return;
    error.counted = true;
    note('picture', error);
    if (++failuresInARow >= FAILURES_MAX && native) pause();
}

// After a pause the native side is tried again beside the work, never in its way. (engine.js may
// still be busy with pictures: its memory goes with the next release().)
function maybeRetry() {
    if (native || retrying || Date.now() < retryAt) return;
    retrying = true;
    startNative().finally(() => { retrying = false; });
}

export function init() {
    if (!starting) {
        starting = (async () => {
            if (Date.now() >= retryAt && await startNative()) return;
            await web.init();
            delegate = web.delegate;
        })();
        starting.catch(() => { starting = null; });
    }
    return starting;
}

export function release() {
    starting = null;
    native = false;
    web.release();
}

function sendWaiting() {
    while (waiting.length && sending < (failuresInARow ? 1 : MESSAGES_AT_ONCE)) {
        const now = performance.now(), perSecond = PER_SECOND * ration;
        allowance = Math.min(BURST * ration, allowance + (now - countedAt) / 1000 * perSecond);
        countedAt = now;
        if (allowance < 1) {
            if (!resting) {
                resting = true;
                setTimeout(() => { resting = false; sendWaiting(); }, (1 - allowance) / perSecond * 1000 + 1);
            }
            return;
        }
        allowance--;
        let n = 1, length = waiting[0].picture.length;
        while (n < waiting.length && n < PICTURES_A_MESSAGE && (length += waiting[n].picture.length) <= LENGTH_A_MESSAGE) n++;
        sendTogether(waiting.splice(0, n));
    }
}

async function sendTogether(entries) {
    sending++;
    try {
        const pictures = entries.map(({ id, picture, mode }) => ({ id, picture, mode }));
        const reply = await send({ command: 'filterPictures', pictures }, ANSWER_MS);
        if (!reply || reply.ok !== true || !Array.isArray(reply.answers) || reply.answers.length !== entries.length) {
            throw new NativeError((reply && reply.error) || 'no answer');
        }
        entries.forEach((entry, i) => entry.resolve(reply.answers[i]));
    } catch (error) {
        const refused = /SFErrorDomain\D*3\b/.test(error.message);
        if (refused && allowance > REST + 1) {  // once for messages refused together
            allowance = REST;
            ration = Math.max(SMALLEST, ration * SMALLER);
        }
        const again = refused ? entries.filter(entry => ++entry.tries < TRIES) : [];
        // Counted before anything else is sent: when nothing answers, the others must not wait too.
        if (again.length < entries.length) nativeFailed(error);
        for (const entry of entries) if (!native || !again.includes(entry)) entry.reject(error);
        if (native) waiting.unshift(...again);
    } finally {
        sending--;
        sendWaiting();
    }
}

// Asks for one picture (a data: URL). Resolves to engine.js' kind of analysis or throws; only a
// NativeError means that the native side is at fault.
async function ask(picture, mode) {
    const id = nextId++;
    const answer = await new Promise((resolve, reject) => {
        waiting.push({ id, picture, mode, tries: 0, resolve, reject });
        sendWaiting();
    });
    if (!answer || answer.ok !== true) throw new NativeError((answer && answer.error) || 'no answer');
    const { width: w, height: h, runs } = answer;
    const size = n => Number.isInteger(n) && n > 0 && n <= MASK_MAX;
    if (answer.id !== id || answer.received !== picture.length) throw new NativeError('an answer for another picture');
    if (!size(w) || !size(h) || !Array.isArray(runs)) throw new NativeError('no mask');
    let total = 0, skin = 0;
    for (let i = 0; i < runs.length; i++) {
        if (!Number.isInteger(runs[i]) || runs[i] < 0) throw new NativeError('a broken mask');
        total += runs[i];
        if (i % 2) skin += runs[i];
    }
    if (total !== w * h) throw new NativeError('an incomplete mask');
    const skinRatio = skin / total, containsSkin = skinRatio >= SKIN_RATIO_THRESHOLD;
    if (containsSkin !== answer.containsSkin) throw new NativeError('a mask that contradicts its answer');
    failuresInARow = 0;
    pauses = 0;
    return { containsSkin, skinRatio, mask: { w, h, runs }, ms: answer.ms };
}

const modeOf = options => (['fast', 'single'].includes(options.mode) ? options.mode : 'full');

export async function analyzeDataUrl(dataUrl, options = {}) {
    await init();
    maybeRetry();
    if (native) {
        try {
            const analysis = await ask(dataUrl, modeOf(options));
            delegate = 'Neural Engine';
            return analysis;
        } catch (error) {
            nativeFailed(error);
        }
    }
    const analysis = await web.analyzeDataUrl(dataUrl, options);
    delegate = web.delegate;
    return analysis;
}

const asDataUrl = blob => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
});

// For filterUrl(): the file itself goes over, not a drawn copy. When Safari's GPU process dies,
// canvases go blank without a word, and a blank picture has no skin.
async function checkFile(decode, mode, use, blob) {
    if (native && blob.size <= DOWNLOAD_MAX && !/svg/i.test(blob.type)) {
        let analysis = null;
        try {
            analysis = await ask(await asDataUrl(blob), mode);
        } catch (error) {
            // A format only the browser reads is not a failure of the native side.
            if (!/can't be decoded/.test(error.message)) nativeFailed(error);
        }
        if (analysis) {
            const image = await decode();
            try {
                // Both must have seen the same picture: same shape (a mask is rounded to whole pixels).
                const { w, h } = analysis.mask;
                if (Math.abs(image.w * h - image.h * w) <= 2 * Math.max(image.w, image.h)) {
                    delegate = 'Neural Engine';
                    return await use(image, analysis);
                }
            } finally {
                image.close();
            }
        }
    }
    const result = await web.checkPicture(decode, mode, use);
    delegate = web.delegate;
    return result;
}

export async function filterUrl(url, options = {}) {
    await init();
    maybeRetry();
    return web.filterUrl(url, options, checkFile);
}
