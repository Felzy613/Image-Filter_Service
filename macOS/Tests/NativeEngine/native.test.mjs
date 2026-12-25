// ondevice/native.js against a pretend native side and a pretend engine.js: whatever the native
// side does wrong, the picture must be checked by engine.js, and a good answer must be used.
// Run by scripts/test_native_engine.sh with the folder that holds copies of both modules.
import { pathToFileURL } from 'node:url';

const folder = process.argv[2];
const web = await import(pathToFileURL(`${folder}/engine.js`));
let now = 1e12, answer, asked = 0, count = 0, failed = 0, faster = 100;
Date.now = () => now;
const realTimeout = globalThis.setTimeout, realNow = performance.now.bind(performance);
globalThis.setTimeout = (work, ms) => realTimeout(work, ms / faster);  // 8 s -> 80 ms
performance.now = () => realNow() * faster;
globalThis.browser = { runtime: { sendNativeMessage: async (_, message) => { asked++; return answer(message); } } };
globalThis.FileReader = class {
    async readAsDataURL(blob) {
        this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`;
        this.onload();
    }
};

function check(name, ok) {
    count++;
    if (!ok) { failed++; console.log(`FAILED: ${name}`); }
}

const START = { ok: true, engine: 'Neural Engine', testMs: 40 };
const good = m => ({ ok: true, id: m.id, received: m.picture.length, width: 10, height: 10, runs: [50, 50], containsSkin: true, ms: 5 });
// `picture` answers one picture of a message, `start` the self-test.
const side = (picture, start = () => START) => async m => (m.command === 'filterStart' ? start(m)
    : { ok: true, answers: await Promise.all(m.pictures.map(picture)) });
const picture = 'data:image/jpeg;base64,AAAA';
let copy = 0;
const fresh = async () => {  // the module keeps state: a new copy per case
    web.reset(); asked = 0;
    return import(`${pathToFileURL(`${folder}/native.js`)}?${copy++}`);
};

// A good answer is used, and engine.js is never loaded for it.
answer = side(good);
let engine = await fresh();
let result = await engine.analyzeDataUrl(picture);
check('a good answer is used', result.mask.runs.length === 2 && result.containsSkin && result.skinRatio === 0.5);
check('the WebGL engine stays unloaded', web.calls.init === 0 && web.calls.analyze === 0);
check('the delegate is named', engine.delegate === 'Neural Engine');

// Everything that can be wrong with an answer.
const wrong = {
    'nothing': () => undefined,
    'null': () => null,
    'not ok': m => ({ ok: false, id: m.id, error: 'self-test failed' }),
    'ok as text': m => ({ ...good(m), ok: 'true' }),
    'another id': m => ({ ...good(m), id: m.id + 1 }),
    'a shorter picture': m => ({ ...good(m), received: m.picture.length - 1 }),
    'no runs': m => ({ ...good(m), runs: undefined }),
    'no size': m => ({ ...good(m), width: 0 }),
    'a huge size': m => ({ ...good(m), width: 1e5, height: 1e5, runs: [1e10], containsSkin: false }),
    'a mask that ends early': m => ({ ...good(m), runs: [50, 49] }),
    'a mask that is too long': m => ({ ...good(m), runs: [50, 51] }),
    'an empty mask': m => ({ ...good(m), runs: [], containsSkin: false }),
    'a negative run': m => ({ ...good(m), runs: [150, -50] }),
    'half a pixel': m => ({ ...good(m), runs: [49.5, 50.5] }),
    'skin said, none in the mask': m => ({ ...good(m), runs: [100] }),
    'none said, skin in the mask': m => ({ ...good(m), containsSkin: false }),
    'an error thrown': () => { throw new Error('the process ended'); },
    'no answer at all': () => new Promise(() => {}),
};
for (const [name, reply] of Object.entries(wrong)) {
    answer = side(reply);
    engine = await fresh();
    result = await engine.analyzeDataUrl(picture);
    check(`${name}: checked by the WebGL engine`, result.from === 'web' && web.calls.analyze === 1);
    check(`${name}: written down`, engine.failures.length === 1 && engine.failures[0].delegate === 'Neural Engine');
}

// ... and with a whole message.
const wrongMessages = {
    'no reply': () => undefined,
    'an older native side': () => ({ ok: true }),
    'a message refused by the native side': () => ({ ok: false, error: 'no' }),
    'too few answers': () => ({ ok: true, answers: [] }),
    'too many answers': m => ({ ok: true, answers: [good(m.pictures[0]), good(m.pictures[0])] }),
};
for (const [name, reply] of Object.entries(wrongMessages)) {
    answer = m => (m.command === 'filterStart' ? START : reply(m));
    engine = await fresh();
    result = await engine.analyzeDataUrl(picture);
    check(`${name}: checked by the WebGL engine`, result.from === 'web' && engine.failures.length === 1);
}

// Pictures travel together; every one gets its own answer, and one bad answer spoils only its own.
const many = Array.from({ length: 40 }, (_, i) => 'data:image/jpeg;base64,' + 'A'.repeat(4 + i));
const sizes = [];
answer = m => { if (m.pictures) sizes.push(m.pictures.length); return side(p => ({ ...good(p), ms: p.picture.length }))(m); };
engine = await fresh();
let all = await Promise.all(many.map(p => engine.analyzeDataUrl(p)));
check('together: everyone gets the answer to their own picture', all.every((r, i) => r.ms === many[i].length));
check('together: few messages, never more than 6 pictures', sizes.length <= 10 && Math.max(...sizes) === 6);
answer = side(p => (p.picture === many[7] ? null : good(p)));
engine = await fresh();
all = await Promise.all(many.map(p => engine.analyzeDataUrl(p)));
check('together: one bad answer, one picture to the WebGL engine', all.every((r, i) => (r.from === 'web') === (i === 7)));
sizes.length = 0;
answer = m => { if (m.pictures) sizes.push(m.pictures.length); return side(good)(m); };
engine = await fresh();
await Promise.all(Array.from({ length: 8 }, () => engine.analyzeDataUrl('data:image/jpeg;base64,' + 'A'.repeat(4e6))));
check('together: large pictures travel alone', sizes.length === 8);

// Nothing answers any more: the pictures still waiting must not wait for a time-out of their own.
answer = side(() => new Promise(() => {}));
engine = await fresh();
await engine.init();
let began = performance.now();
all = await Promise.all(many.map(p => engine.analyzeDataUrl(p)));
check('silence: all checked by the WebGL engine', all.every(r => r.from === 'web'));
check('silence: after one time-out, not two', performance.now() - began < 12000 && asked <= 5);

// Safari's limit: `limit` active messages, each for 5.2 s. Eight pages and a video, 20 s long.
faster = 10;
async function busy(limit) {
    let active = [], refused = 0, late = 0, most = 0, native = 0, web = 0;
    const start = performance.now();
    answer = async m => {
        const t = performance.now();
        active = active.filter(x => t - x < 5200);
        if (active.length >= limit) {
            refused++;
            if (t - start > 10000) late++;
            throw new Error('Invalid call to runtime.sendNativeMessage(). The operation couldn’t be completed. (SFErrorDomain error 3.).');
        }
        active.push(t);
        most = Math.max(most, active.length);
        await new Promise(r => setTimeout(r, 30));
        return side(good)(m);
    };
    engine = await fresh();
    const end = performance.now() + 20000;
    await Promise.all(Array.from({ length: 9 }, async () => {
        while (performance.now() < end) (await engine.analyzeDataUrl(picture)).from === 'web' ? web++ : native++;
    }));
    return { refused, late, most, native, web, failures: engine.failures.length };
}
const usual = await busy(150);
check(`Safari's limit is never reached (${JSON.stringify(usual)})`, usual.refused === 0 && usual.most <= 141 && usual.web === 0 && usual.native > 1000);
const tight = await busy(60);
check(`a lower limit: every picture is still checked (${JSON.stringify(tight)})`, tight.refused > 0 && tight.native + tight.web > 200);
check('a lower limit: the ration is adapted to it', tight.late === 0 && tight.native > 200 && tight.failures <= 2);

// One refusal: the picture is sent again, and it is not a failure.
faster = 100;
let refusals = 1;
answer = m => { if (m.pictures && refusals-- > 0) throw new Error('(SFErrorDomain error 3.)'); return side(good)(m); };
engine = await fresh();
result = await engine.analyzeDataUrl(picture);
check('refused once: sent again', !result.from && asked === 3 && engine.failures.length === 0);
refusals = 1e9;
engine = await fresh();
result = await engine.analyzeDataUrl(picture);
check('refused three times: checked by the WebGL engine', result.from === 'web' && asked === 4 && engine.failures.length === 1);

// A native side that can't start.
const starts = {
    'an older native side': () => ({ ok: true }),
    'a failed self-test': () => ({ ok: false, error: 'self-test failed' }),
    'a slow Mac': () => ({ ...START, testMs: 3000 }),
    'no time given': () => ({ ok: true, engine: 'Neural Engine' }),
    'no start at all': () => new Promise(() => {}),
};
for (const [name, start] of Object.entries(starts)) {
    answer = side(good, start);
    engine = await fresh();
    result = await engine.analyzeDataUrl(picture);
    check(`${name}: checked by the WebGL engine`, result.from === 'web');
    check(`${name}: no picture sent there`, asked === 1);
}

// "unsupported" is final and not a failure.
answer = side(good, () => ({ ok: false, error: 'unsupported' }));
engine = await fresh();
await engine.analyzeDataUrl(picture);
now += 1e9;
result = await engine.analyzeDataUrl(picture);
check('unsupported: never asked again', asked === 1 && result.from === 'web' && engine.failures.length === 0);

// Three failures in a row: a pause, then it comes back by itself; each further pause is longer.
let broken = true;
answer = side(m => (broken ? null : good(m)));
engine = await fresh();
for (let i = 0; i < 3; i++) await engine.analyzeDataUrl(picture);
const before = asked;
result = await engine.analyzeDataUrl(picture);
check('paused after three failures', asked === before && result.from === 'web');
now += 61000;
result = await engine.analyzeDataUrl(picture);
check('a retry never delays a picture', result.from === 'web');
await new Promise(r => realTimeout(r, 5));
for (let i = 0; i < 3; i++) await engine.analyzeDataUrl(picture);
now += 61000;
let sofar = asked;
await engine.analyzeDataUrl(picture);
check('the second pause is longer', asked === sofar);
broken = false;
now += 61000;
await engine.analyzeDataUrl(picture);
await new Promise(r => realTimeout(r, 5));
result = await engine.analyzeDataUrl(picture);
check('it comes back', !result.from && engine.delegate === 'Neural Engine');

// One failure among good answers changes nothing for the next picture.
let n = 0;
answer = side(m => (++n % 2 ? null : good(m)));
engine = await fresh();
let bad = 0;
for (let i = 0; i < 20; i++) bad += (await engine.analyzeDataUrl(picture)).from === 'web' ? 1 : 0;
check('single failures: only those pictures go to the WebGL engine', bad === 10);

// When both fail, so does the check: the picture stays hidden.
answer = side(() => null);
engine = await fresh();
web.setBroken(true);
check('both engines fail: the check fails', await engine.analyzeDataUrl(picture).then(() => false, () => true));

// Pictures by address: the file itself is sent, and both must have seen the same shape.
const shape = (w, h, type = 'image/png') => { web.setFile({ w, h, blob: new Blob(['x'.repeat(30)], { type }) }); };
answer = side(good);
engine = await fresh(); shape(400, 400);
result = await engine.filterUrl('https://example.com/a.png');
check('by address: the native mask is used', result.mask.runs.length === 2 && web.calls.check === 0 && web.calls.closed === 1);
engine = await fresh(); shape(400, 300);
result = await engine.filterUrl('https://example.com/a.png');
check('by address: another shape goes to the WebGL engine', result.from === 'web');
engine = await fresh(); shape(400, 400, 'image/svg+xml');
result = await engine.filterUrl('https://example.com/a.svg');
check('by address: drawings go to the WebGL engine', result.from === 'web');
answer = side(m => ({ ok: false, id: m.id, error: "the picture can't be decoded" }));
engine = await fresh(); shape(400, 400);
for (let i = 0; i < 5; i++) result = await engine.filterUrl('https://example.com/a.jxl');
check('by address: an unknown format is not a failure', result.from === 'web' && engine.failures.length === 0 && asked === 6);

console.log(failed ? `${failed} of ${count} checks FAILED` : `native.js: ${count} checks passed`);
process.exit(failed ? 1 : 0);
