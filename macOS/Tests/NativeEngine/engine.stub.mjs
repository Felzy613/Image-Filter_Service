// Stands in for ondevice/engine.js in native.test.mjs.
export let delegate = null;
export const failures = [];
export const calls = { init: 0, analyze: 0, check: 0, closed: 0 };
let broken = false, file = null;

export function reset() { delegate = null; failures.length = 0; broken = false; for (const k in calls) calls[k] = 0; }
export function setBroken(on) { broken = on; }
export function setFile(f) { file = f; }
export async function init() { calls.init++; if (broken) throw new Error('no WebGL'); delegate = 'GPU'; }
export function release() { delegate = null; }
export async function analyzeDataUrl() {
    await init();
    calls.analyze++;
    return { from: 'web', containsSkin: true, skinRatio: 1, mask: { w: 1, h: 1, runs: [0, 1] } };
}
export async function checkPicture(decode, mode, use) {
    calls.check++;
    await use(await decode(), {});
    return { from: 'web' };
}
export async function filterUrl(url, options = {}, check = checkPicture) {
    const decode = async () => ({ w: file.w, h: file.h, close() { calls.closed++; } });
    return check(decode, options.mode || 'full', async (image, analysis) => analysis, file.blob);
}
