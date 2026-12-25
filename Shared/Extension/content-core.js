// Image Filter Service - content script core.
//
// Loaded before every other content script (see manifest "content_scripts" order). They
// all share one object in the extension's isolated world: globalThis.__ifs.
//
//   content.js              <img> (and <picture>)
//   content-elements.js     inline <svg>, <svg><image>, <input type=image>, <object>/<embed>
//   content-backgrounds.js  CSS background / list / border images, incl. ::before/::after
//   content-video.js        <video> — only filtered frames are drawn (a video whose frames
//                           can't be read, or whose checks fail, plays unfiltered)
//
// The rule everything follows: a picture is never visible until the exact pixels shown have
// been checked. Hiding is done by CSS that is in place before the page paints, in the
// document and in every shadow root; showing happens only after a check.
//
// Nothing is checked before content.js has read the stored settings (IFS.setEnabled): until
// then everything stays hidden, and no picture is read, decoded or sent to the engine. On a
// website the user excluded (or with filtering switched off on iOS) the extension then takes
// itself off the page completely: styles removed, everything put back, observers and polls
// stopped. So an excluded site's pictures never pass through the filter at all.
(function () {
    'use strict';

    const IFS = (globalThis.__ifs = globalThis.__ifs || {});
    const SPEC = ':not(#_):not(#_):not(#_)';  // ID-level specificity: page CSS can't override
    const STATE = 'data-filter-processed';
    IFS.SPEC = SPEC;
    IFS.STATE = STATE;
    // enabled: the extension is on this page (hiding, reading what the page shows). Only false
    // once the settings say this page isn't filtered.
    // checking: pictures may be read and checked. Only once the settings have been read and
    // say this page is filtered. Modules that read pixels check this one.
    IFS.enabled = true;
    IFS.checking = false;
    IFS.settled = false;
    let settle;
    IFS.whenSettled = new Promise(resolve => { settle = resolve; });
    IFS.log = (...args) => console.log('[Image Filter Service]', ...args);

    // --- Activity: keeps the periodic safety nets cheap ------------------------------------
    // Hiding is done by CSS, so a scan only decides WHEN a picture gets shown, never whether it is
    // hidden. The polls therefore run at full speed only while the page is changing (a mutation, a
    // load, scrolling, resizing, the tab being shown), slow down once it has been still for a few
    // seconds, and stop in a hidden tab, where nothing is visible (the first poll after the tab is
    // shown again runs at full speed). An idle, background or finished page costs almost nothing.
    const ACTIVE_MS = 3000;
    let lastActive = performance.now();
    const lastPoll = {};
    IFS.activity = 0;
    IFS.touch = function () {
        IFS.activity++;
        lastActive = performance.now();
    };
    IFS.shouldPoll = function (key, idleEveryMs, activeEveryMs = 0) {
        if (document.hidden) return false;
        const now = performance.now();
        if (now - lastActive <= ACTIVE_MS) {
            if (now - (lastPoll[key] || 0) < activeEveryMs) return false;
            lastPoll[key] = now;
            return true;
        }
        if (now - (lastPoll[key] || 0) >= idleEveryMs) {
            lastPoll[key] = now;
            return true;
        }
        return false;
    };
    document.addEventListener('visibilitychange', () => { if (!document.hidden) IFS.touch(); });
    document.addEventListener('load', IFS.touch, true);
    window.addEventListener('scroll', IFS.touch, { passive: true, capture: true });
    window.addEventListener('resize', IFS.touch, { passive: true });

    // --- What is hidden until checked ------------------------------------------------
    // Hiding is instant (transition: none). Videos keep playing at opacity 0 (WebKit pauses
    // a muted autoplay video under visibility:hidden), and are not shown — their filtered
    // frames are drawn on an overlay — except a video that can't be filtered (frames
    // unreadable: cross-origin without CORS, DRM; or checks failing): content-video.js marks
    // it data-ifs-unfiltered and it plays as the page made it. An inline <svg> showing a
    // filtered raster ("raster") hides its own children and shows the raster as its background.
    // Keep in sync with the copy in page-world.js.
    IFS.ELEMENT_CSS = `
img:not([${STATE}="true"])${SPEC},
input[type="image" i]:not([${STATE}="true"])${SPEC},
object:not([${STATE}="true"])${SPEC},
embed:not([${STATE}="true"])${SPEC},
svg image:not([${STATE}="true"])${SPEC} {
    opacity: 0 !important; visibility: hidden !important; transition: none !important;
}
svg:not([${STATE}="true"]):not([${STATE}="raster"])${SPEC} {
    opacity: 0 !important; transition: none !important;
}
svg[${STATE}="raster"]${SPEC} > * { visibility: hidden !important; }
video:not([data-ifs-unfiltered])${SPEC} { opacity: 0 !important; transition: none !important; }
`;

    // Every CSS-supplied picture is suppressed for every element and pseudo-element; the
    // approved value is then pinned back per element (inline !important for elements, a
    // per-element rule for pseudo-elements). data-ifs-probe lifts this for an instant while
    // content-backgrounds.js reads what the page intends (never across a paint).
    IFS.BG_CSS = `
*:not([data-ifs-probe])${SPEC},
*:not([data-ifs-probe])${SPEC}::before,
*:not([data-ifs-probe])${SPEC}::after {
    background-image: none !important;
    list-style-image: none !important;
    border-image-source: none !important;
}
`;

    // --- Stylesheets: document + every shadow root -----------------------------------
    function styleElement(css, name) {
        const s = document.createElement('style');
        s.setAttribute('data-ifs-style', name);
        s.textContent = css;
        return s;
    }
    const docStyles = {
        elements: styleElement(IFS.ELEMENT_CSS, 'elements'),
        backgrounds: styleElement(IFS.BG_CSS, 'backgrounds'),
        pseudo: styleElement('', 'pseudo')
    };
    // A page script may remove our <style>s; the observer puts them back before the next paint.
    // (Also while the settings are being read: until then everything stays hidden.)
    IFS.ensureDocumentStyles = function () {
        if (!IFS.enabled) return;
        const parent = document.head || document.documentElement;
        if (!parent) return;
        for (const s of Object.values(docStyles)) {
            if (!s.isConnected) parent.appendChild(s);
        }
    };
    IFS.ensureDocumentStyles();

    // Shadow roots can't see document styles; they get constructed sheets (shared objects,
    // adopted by every root). DOM changes inside a root can't remove adopted sheets.
    let rootSheets = null;
    function getRootSheets() {
        if (!rootSheets) {
            const make = css => {
                const sheet = new CSSStyleSheet();
                sheet.replaceSync(css);
                return sheet;
            };
            rootSheets = {
                elements: make(IFS.ELEMENT_CSS),
                backgrounds: make(IFS.BG_CSS),
                pseudo: make('')
            };
        }
        return rootSheets;
    }
    // page-world.js adopts a stopgap copy the instant a root is created; replace it with ours.
    function isPageWorldSheet(sheet) {
        try {
            return sheet.cssRules.length > 0 && sheet.cssRules[0].selectorText === '.ifs-page-world-sheet';
        } catch {
            return false;
        }
    }
    function ensureRootStyles(root) {
        const ours = Object.values(getRootSheets());
        const current = Array.from(root.adoptedStyleSheets);
        const stopgap = current.some(isPageWorldSheet);
        const others = current.filter(s => !isPageWorldSheet(s) && !ours.includes(s));
        if (IFS.enabled) {
            if (stopgap || ours.some(s => !current.includes(s))) root.adoptedStyleSheets = [...others, ...ours];
        } else if (stopgap || ours.some(s => current.includes(s))) {
            root.adoptedStyleSheets = others;
        }
    }

    // --- Per-element rules for ::before / ::after --------------------------------------
    // Pseudo-elements can't take inline styles, so an approved value becomes a rule keyed by
    // data-ifs-pid. :not([data-ifs-probe]) so a probe reads the page's value, not ours.
    let nextPid = 1;
    const pseudoRules = new Map();  // `${pid}:${pseudo}` -> { sheet, rule }
    IFS.setPseudoRule = function (el, pseudo, declarations) {
        let pid = el.getAttribute('data-ifs-pid');
        if (!pid && !declarations) return;
        if (!pid) {
            pid = String(nextPid++);
            el.setAttribute('data-ifs-pid', pid);
        }
        const key = pid + ':' + pseudo;
        const old = pseudoRules.get(key);
        if (old) {
            const i = Array.prototype.indexOf.call(old.sheet.cssRules, old.rule);
            if (i >= 0) old.sheet.deleteRule(i);
            pseudoRules.delete(key);
        }
        if (!declarations || !IFS.enabled) return;
        const sheet = el.getRootNode() === document ? docStyles.pseudo.sheet : getRootSheets().pseudo;
        if (!sheet) return;
        const selector = `[data-ifs-pid="${pid}"]:not([data-ifs-probe])${SPEC}:not(#_)::${pseudo}`;
        const i = sheet.insertRule(`${selector} { ${declarations} }`, sheet.cssRules.length);
        pseudoRules.set(key, { sheet, rule: sheet.cssRules[i] });
    };
    function clearPseudoRules() {
        pseudoRules.clear();
        docStyles.pseudo.textContent = '';
        if (rootSheets) rootSheets.pseudo.replaceSync('');
    }

    // --- Shadow roots -------------------------------------------------------------------
    // page-world.js makes every shadow root open (so we can reach it) and tags its host with
    // data-ifs-shadow. Open roots are found by walking added subtrees as well.
    const roots = new Set();
    IFS.allRoots = function () {
        for (const r of roots) {
            if (!r.host || !r.host.isConnected) roots.delete(r);
        }
        return [document, ...roots];
    };
    IFS.queryAll = function (selector) {
        const out = [];
        for (const root of IFS.allRoots()) {
            for (const el of root.querySelectorAll(selector)) out.push(el);
        }
        return out;
    };

    const modules = [];
    IFS.addModule = function (module) {
        modules.push(module);
        if (document.documentElement && module.scanRoot) {
            for (const root of IFS.allRoots()) module.scanRoot(root);
        }
    };

    const OBSERVE = {
        childList: true,
        subtree: true,
        attributes: true,
        attributeOldValue: true,  // lets content-backgrounds.js ignore inline-style changes that can't affect a picture
        // (Namespaced attributes such as xlink:href are never reported with a filter; the
        // periodic scan re-checks those.)
        attributeFilter: ['style', 'class', 'id', 'src', 'srcset', 'href', 'poster', 'data', 'type',
                          'data-src', 'data-lazy', 'data-original', 'data-lazy-src', 'data-ifs-shadow']
    };

    function registerRoot(root) {
        if (roots.has(root)) return;
        roots.add(root);
        ensureRootStyles(root);
        observer.observe(root, OBSERVE);
        if (IFS.enabled) {
            if (IFS.img && IFS.img.scanRoot) IFS.img.scanRoot(root);
            for (const m of modules) if (m.scanRoot) m.scanRoot(root);
        }
        discoverRoots(root);
    }

    function discoverRoots(node) {
        if (node.nodeType === 1 && node.shadowRoot) registerRoot(node.shadowRoot);
        if (node.querySelectorAll) {
            for (const el of node.querySelectorAll('*')) {
                if (el.shadowRoot) registerRoot(el.shadowRoot);
            }
        }
    }

    // Our own elements (video overlays) are ignored by every module.
    IFS.isOwnElement = el => el.nodeType === 1 && el.hasAttribute('data-ifs-overlay');

    // --- Feedback loops with the page ----------------------------------------------------
    // Our observers answer the page's DOM changes with small changes of their own (a probe
    // attribute, a pinned style, a state attribute). A page script that answers each of those
    // with another change makes the two observers call each other forever inside one microtask
    // checkpoint, and the page freezes. Found 2026-11-23 on claude.ai: its message box is a
    // ProseMirror editor, which rebuilds a paragraph whenever an attribute on it changes, and
    // content-backgrounds.js probed each rebuilt paragraph at once (100% CPU, page dead). Editors
    // are now left alone (IFS.inEditor below). The general safety net: when our observers run
    // LOOP_LIMIT times before the event loop gets to run a task, the frame is "calming" for
    // CALM_MS (twice as long each time it happens again soon after): the per-element work on
    // NEW elements (probing, checking) is then done from a task, a little later, instead of
    // synchronously. New elements are hidden by the stylesheets until checked, so that only
    // delays showing them. What hides something at once (an <img> whose src changed, an inline
    // !important background, new content in a checked SVG, a video's new source) is never delayed.
    const LOOP_LIMIT = 25;
    const CALM_MS = 3000;
    const CALM_MAX_MS = 60000;
    IFS.CALM_GAP_MS = 500;
    let chainDepth = 0, chainResetQueued = false, calmUntil = 0, calmMs = CALM_MS;
    // Every observer callback of ours calls this first.
    IFS.noteObserverCall = function (name) {
        if (!chainResetQueued) {
            chainResetQueued = true;
            setTimeout(() => { chainDepth = 0; chainResetQueued = false; }, 0);  // runs once the checkpoint is over
        }
        const now = performance.now();
        if (++chainDepth > LOOP_LIMIT && now >= calmUntil) {
            calmMs = calmUntil && now - calmUntil < 10000 ? Math.min(calmMs * 2, CALM_MAX_MS) : CALM_MS;
            calmUntil = now + calmMs;
            IFS.log(`A page script answers every change we make (${name}): checking new elements a little later for ${calmMs / 1000} s`);
        }
    };
    IFS.calming = () => performance.now() < calmUntil;

    function handleRecords(records) {
        const added = [];
        const attrs = [];
        const shadowRecords = [];
        for (const r of records) {
            if (r.target.getRootNode() !== document) shadowRecords.push(r);
            if (r.type === 'childList') {
                for (const n of r.addedNodes) {
                    if (n.nodeType === 1 && n.isConnected && !IFS.isOwnElement(n)) added.push(n);
                }
            } else {
                attrs.push(r);
            }
        }
        for (const n of added) discoverRoots(n);
        if (added.length) discoverDirty = true;
        for (const r of attrs) {
            if (r.attributeName === 'data-ifs-shadow' && r.target.shadowRoot) registerRoot(r.target.shadowRoot);
        }
        // <img> inside shadow roots: content.js observes only the document itself.
        if (shadowRecords.length && IFS.img) IFS.img.handleMutations(shadowRecords);
        for (const m of modules) if (m.onMutations) m.onMutations(added, attrs);
    }

    const observer = new MutationObserver(records => {
        if (!IFS.enabled) return;
        IFS.noteObserverCall('core');
        IFS.touch();
        IFS.ensureDocumentStyles();
        handleRecords(records);
    });
    observer.observe(document, OBSERVE);
    // Watching again after filtering was switched back on for this page (see IFS.setEnabled).
    function observeAll() {
        observer.observe(document, OBSERVE);
        for (const root of IFS.allRoots()) if (root !== document) observer.observe(root, OBSERVE);
    }

    // Rich-text editors own the DOM inside them: ProseMirror (claude.ai, many others) and
    // CodeMirror rebuild an element when an attribute on it changes. Modules that mark or probe
    // elements leave everything inside one alone (see the loop note above).
    const EDITABLE = '[contenteditable]:not([contenteditable="false" i])';
    IFS.inEditor = el => document.designMode === 'on' || !!(el.closest && el.closest(EDITABLE));

    // The whole-document walk for shadow roots is a safety net (added nodes are walked as they arrive,
    // and page-world.js tags every shadow host, which the observer reports): it runs when nodes were
    // added, and otherwise at most every 2 s.
    let discoverDirty = true;
    let lastDiscover = 0;
    function scanAll() {
        if (!IFS.enabled || !IFS.shouldPoll('core', 2000, 500)) return;
        const now = performance.now();
        if (discoverDirty || now - lastDiscover > 2000) {
            discoverDirty = false;
            lastDiscover = now;
            discoverRoots(document);
        }
        for (const root of IFS.allRoots()) {
            if (root !== document) ensureRootStyles(root);
        }
        for (const m of modules) if (m.tick) m.tick();
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => { IFS.touch(); scanAll(); });
    }
    let scanTimer = setInterval(scanAll, 250);

    // --- Enable / disable (driven by content.js setEnabled) ----------------------------
    // content.js calls this once it has read the stored settings (the first call settles the
    // page), and again whenever the popup changes them.
    IFS.setEnabled = function (on) {
        const first = !IFS.settled;
        if (!first && IFS.enabled === on) return;
        const changed = IFS.enabled !== on;
        IFS.settled = true;
        IFS.enabled = on;
        IFS.checking = on;
        if (changed) {
            if (on) {
                IFS.ensureDocumentStyles();
            } else {
                for (const s of Object.values(docStyles)) s.remove();
                clearPseudoRules();
            }
            for (const root of roots) ensureRootStyles(root);
            for (const m of modules) if (m.setEnabled) m.setEnabled(on);
        }
        if (!on) {
            // Off for this page: nothing of ours keeps running here.
            observer.disconnect();
            clearInterval(scanTimer);
            scanTimer = null;
        } else if (changed) {
            observeAll();
            if (!scanTimer) scanTimer = setInterval(scanAll, 250);
            discoverRoots(document);  // shadow roots made while we weren't watching
            for (const root of IFS.allRoots()) {
                if (IFS.img && IFS.img.scanRoot && root !== document) IFS.img.scanRoot(root);
                for (const m of modules) if (m.scanRoot) m.scanRoot(root);
            }
        } else {
            // First settle, filtering on: the modules that waited for it (SVGs, videos) start now.
            for (const m of modules) if (m.tick) m.tick();
        }
        if (first) settle(on);
    };

    // --- Unblocked pictures (right-click → Unblock Picture…) ----------------------------
    // Picture rules from exclusions.js ('image:<address>'): such a picture is shown as it is,
    // never read or sent, on any page that is filtered. content.js hands over the rule list
    // (IFS.setImageRules) whenever it changes; every module is told which addresses changed
    // (imageRulesChanged), so a picture appears the moment it's unblocked and is filtered
    // again the moment its rule ends or is removed.
    const Rules = globalThis.IFSRules;
    let unblockedKeys = new Set();
    let imageRules = [];
    const keyOf = url => (Rules ? Rules.imageKey(url) : '');
    IFS.isUnblockedUrl = url => unblockedKeys.size > 0 && !!url && unblockedKeys.has(keyOf(url));

    let imageRuleTimer = null;
    IFS.setImageRules = function (rules) {
        imageRules = Array.isArray(rules) ? rules : [];
        const now = Date.now();
        const next = Rules ? Rules.unblockedImages(imageRules, now) : new Set();
        const before = unblockedKeys;
        unblockedKeys = next;
        // The rules end by themselves: look again when the next one does, and at least every
        // 15 s meanwhile (timers stall while the Mac sleeps; the clock doesn't).
        clearTimeout(imageRuleTimer);
        imageRuleTimer = null;
        const end = Rules ? Rules.nextImageEnd(imageRules, now) : 0;
        if (end) {
            imageRuleTimer = setTimeout(() => IFS.setImageRules(imageRules),
                                        Math.max(0, Math.min(end - now + 25, 15000)));
        }
        const keys = new Set();
        for (const key of before) if (!next.has(key)) keys.add(key);
        for (const key of next) if (!before.has(key)) keys.add(key);
        if (!keys.size) return;
        const changed = url => !!url && keys.has(keyOf(url));
        // Checks made before the change are no longer the answer for these addresses.
        for (const key of [...pictureCache.map.keys()]) {
            if (changed(key.slice(0, key.lastIndexOf('|')))) pictureCache.delete(key);
        }
        if (!IFS.settled || !IFS.checking) return;  // nothing shown or checked here yet
        if (IFS.img && IFS.img.imageRulesChanged) IFS.img.imageRulesChanged(changed);
        for (const m of modules) if (m.imageRulesChanged) m.imageRulesChanged(changed);
    };
    const recheckImageRules = () => { if (imageRuleTimer) IFS.setImageRules(imageRules); };
    document.addEventListener('visibilitychange', recheckImageRules);
    window.addEventListener('pageshow', recheckImageRules);
    window.addEventListener('focus', recheckImageRules);

    // Which picture the person right-clicked (content.js asks for "Unblock Picture…"). Each
    // module can say what a given element shows: { filtered, urls } (urls: the picture's
    // addresses, filtered: whether it is shown greyed) or null if it shows nothing of ours.
    IFS.pictureDescribers = [];
    IFS.describePicture = function (el) {
        for (const describe of IFS.pictureDescribers) {
            const found = describe(el);
            if (found && found.urls && found.urls.length) return found;
        }
        return null;
    };

    // --- Check rounds (see content.js): a newer check makes older results stale -------
    const rounds = new WeakMap();
    IFS.newRound = function (el, key = '') {
        let map = rounds.get(el);
        if (!map) rounds.set(el, (map = new Map()));
        const n = (map.get(key) || 0) + 1;
        map.set(key, n);
        return n;
    };
    IFS.isCurrent = (el, round, key = '') => (rounds.get(el)?.get(key) || 0) === round;

    // --- The extension API ---------------------------------------------------------------
    // Safari (seen on 27.2) sometimes runs our content scripts in a tab whose web view it never
    // connected to the extension (WebKit logs "web view ... is not configured with a
    // WKWebExtensionController"), and there `browser` doesn't exist; other extensions lose theirs
    // too. Nothing can be checked in such a tab, for any page loaded in it (a reload doesn't help),
    // so its pictures stay hidden; opening the page in a new tab works. Here we only keep working
    // without the API: hidden, failing every check, instead of throwing half-way through setting
    // up. (1.11.1-1.11.3 reopened such tabs automatically. Removed: see CLAUDE.md.)
    const api = typeof browser !== 'undefined' && browser && browser.runtime ? browser : null;
    IFS.api = api;
    if (!api) {
        IFS.log('Safari started this tab without the extension API (a Safari bug): pictures stay ' +
                'hidden here. Open the page in a new tab.');
    }

    // --- Engine --------------------------------------------------------------------------
    // Pictures are checked by the engine in the background page (ondevice/engine.js). Asking for
    // the config also wakes that page, which starts loading the engine before our images arrive —
    // but only once this page turns out to be filtered: an excluded site doesn't wake it.
    IFS.engineReady = IFS.whenSettled.then(on => (on && api
        ? api.runtime.sendMessage({ action: 'getConfig' }).catch(() => {})
        : undefined));
    // Every check waits here first. False: this page isn't filtered (any more), so nothing may be
    // read or sent; the caller drops the check (its result is never used).
    IFS.mayCheck = async function () {
        await IFS.whenSettled;
        if (!IFS.checking) return false;
        await IFS.engineReady;
        return IFS.checking;
    };
    if (api) api.runtime.onMessage.addListener(request => {
        // The engine works again after failing to load (background.js): everything that failed
        // meanwhile is checked again now. Without this, inline SVGs, CSS pictures and
        // <object>/<embed> waited out their own back-off (up to 60 s) — a toolbar of icons stayed
        // blank for up to a minute after the filter was back. (content.js handles <img>.)
        if (request.action === 'filterReady' && IFS.checking) {
            for (const m of modules) if (m.retryNow) m.retryNow();
        }
    });

    // Engine input: tiled detection needs the pixels. ondevice/engine.js works on 768; the Mac's native
    // engine on 1152 (SkinDetector.workMax), which content.js sets here once it knows the platform.
    IFS.segMax = 768;
    const MIN_OUT = 320;
    const OUTPUT_MAX = 1280;

    IFS.fit = function (w, h, max) {
        w = w || 300;
        h = h || 150;
        if (w > max || h > max) {
            const r = Math.min(max / w, max / h);
            return { w: Math.max(1, Math.round(w * r)), h: Math.max(1, Math.round(h * r)) };
        }
        return { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };
    };
    IFS.sizeOf = source => ({
        w: source.naturalWidth || source.videoWidth || source.width || 300,
        h: source.naturalHeight || source.videoHeight || source.height || 150
    });

    // Draw onto a canvas; white underneath for the model (JPEG has no alpha).
    IFS.drawToCanvas = function (source, w, h, background = '#ffffff') {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (background) {
            ctx.fillStyle = background;
            ctx.fillRect(0, 0, w, h);
        }
        ctx.drawImage(source, 0, 0, w, h);
        return canvas;
    };

    // Same maths as ondevice/engine.js paintOverlay(): the run-length mask (alternating
    // not-skin/skin) becomes grey pixels; drawImage's bilinear upscale + source-over blend.
    IFS.paintMask = function (ctx, mask, w, h) {
        const maskCanvas = document.createElement('canvas');
        maskCanvas.width = mask.w;
        maskCanvas.height = mask.h;
        const mctx = maskCanvas.getContext('2d');
        const pixels = mctx.createImageData(mask.w, mask.h);
        const data = pixels.data;
        let p = 0, isSkin = false;
        for (const run of mask.runs) {
            if (isSkin) {
                for (const end = p + run; p < end; p++) {
                    const o = p * 4;
                    data[o] = 128; data[o + 1] = 128; data[o + 2] = 128; data[o + 3] = 255;
                }
            } else {
                p += run;
            }
            isSkin = !isSkin;
        }
        mctx.putImageData(pixels, 0, 0);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(maskCanvas, 0, 0, w, h);
        IFS.releaseCanvas(maskCanvas);
    };

    // iOS Safari caps the memory of a page's canvases in total; past it, creating a canvas
    // fails (and the picture would stay hidden). Canvases we're done with are shrunk to 0×0
    // right away instead of waiting for garbage collection.
    IFS.releaseCanvas = function (canvas) {
        if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
        }
    };

    // Encode off the main thread (toBlob) and hand out a short blob: URL. A data: URL means a
    // synchronous JPEG encode on the page's main thread and a 0.3–0.6 MB string copied around
    // (inline styles, attribute reads) — enough to stall long pages.
    // The canvas is released once encoded.
    IFS.canvasToUrl = async function (canvas, type = 'image/jpeg', quality = 0.9) {
        const useBlob = await blobImagesAllowed();
        return new Promise(resolve => {
            const done = url => {
                IFS.releaseCanvas(canvas);
                resolve(url);
            };
            const sync = () => done(canvas.toDataURL(type, quality));
            try {
                canvas.toBlob(blob => {
                    if (!blob) return sync();
                    if (useBlob) return done(URL.createObjectURL(blob));
                    const reader = new FileReader();
                    reader.onload = () => done(reader.result);
                    reader.onerror = sync;
                    reader.readAsDataURL(blob);
                }, type, quality);
            } catch {
                sync();
            }
        });
    };

    // A page's Content Security Policy applies to the pictures we put in it too: where img-src
    // lacks blob:, Safari refuses ours, and a filtered picture never appeared (found 2026-11-27
    // on a DNS block page). Asked once per page with a 1×1 picture, before the first one we hand
    // out; where blob: is refused, they are data: URLs instead.
    let blobAllowed = null;
    function blobImagesAllowed() {
        if (!blobAllowed) {
            blobAllowed = new Promise(resolve => {
                const probe = document.createElement('canvas');
                probe.width = probe.height = 1;
                probe.toBlob(blob => {
                    if (!blob) return resolve(false);
                    const url = URL.createObjectURL(blob);
                    const image = new Image();
                    const answer = ok => {
                        URL.revokeObjectURL(url);
                        resolve(ok);
                    };
                    image.onload = () => answer(true);
                    image.onerror = () => answer(false);
                    image.src = url;
                });
            });
        }
        return blobAllowed;
    }

    // Is a URL we handed out still shown anywhere? (Before revoking a blob: URL.)
    IFS.urlInUse = function (url) {
        const v = url.replace(/["\\]/g, '\\$&');
        const selector = `[src="${v}"], [href="${v}"], [data="${v}"], [style*="${v}"]`;
        for (const root of IFS.allRoots()) {
            if (root.querySelector(selector)) return true;
        }
        for (const { rule } of pseudoRules.values()) {
            if (rule.cssText.includes(url)) return true;
        }
        return false;
    };

    // A bounded cache of filtered pictures: beyond `max`, the oldest entries are dropped and
    // their blob: URLs freed — unless something on the page still shows them.
    IFS.boundedCache = function (max, urlOf) {
        const map = new Map();
        return {
            map,
            get: key => map.get(key),
            has: key => map.has(key),
            delete: key => map.delete(key),
            clear: () => map.clear(),
            set(key, value) {
                map.delete(key);
                map.set(key, value);
                if (map.size <= max) return;
                for (const [k, v] of map) {
                    if (map.size <= max) break;
                    if (k === key) continue;
                    Promise.resolve(urlOf(v)).then(url => {
                        if (url && url.startsWith('blob:') && !IFS.urlInUse(url)) URL.revokeObjectURL(url);
                    }, () => {});
                    map.delete(k);
                }
            }
        };
    };

    IFS.loadImage = async function (url, cors = true) {
        const image = new Image();
        if (cors) image.crossOrigin = 'anonymous';
        image.src = url;
        await image.decode();
        return image;
    };

    // Places for the checks in flight from this frame: `max` of them, because the background works
    // on one picture at a time and more would only hold more decoded copies. A check that is still
    // waiting for its download after STALL_MS gives its place up and goes on without one (at most
    // MAX_STALLED of those): a few dead hosts — blocked ads and trackers whose connection just
    // hangs — used to hold every place until the 20 s time-out, with the rest of the page waiting.
    // take() returns the place or null; place.loaded() once the picture's pixels are on their way
    // to the engine (from then on it isn't a download that keeps it); place.free() when done.
    // onFree: a place came free.
    const STALL_MS = 1500;
    const MAX_STALLED = 12;
    IFS.makePlaces = function (max, onFree) {
        let active = 0, stalled = 0;
        return {
            full: () => active >= max,
            take() {
                if (active >= max) return null;
                active++;
                let state = 'active';
                const timer = setTimeout(() => {
                    if (state !== 'active' || stalled >= MAX_STALLED) return;
                    state = 'stalled';
                    active--;
                    stalled++;
                    onFree();
                }, STALL_MS);
                return {
                    loaded: () => clearTimeout(timer),
                    free() {
                        if (state === 'done') return;
                        clearTimeout(timer);
                        if (state === 'stalled') stalled--; else active--;
                        state = 'done';
                        onFree();
                    }
                };
            }
        };
    };

    const waiting = [];
    const places = IFS.makePlaces(3, () => {
        while (waiting.length && !places.full()) waiting.shift()(places.take());
    });
    async function limited(task) {
        const place = (!waiting.length && places.take()) || await new Promise(resolve => waiting.push(resolve));
        try {
            return await task(place);
        } finally {
            place.free();
        }
    }

    // A check that never gets an answer (background page killed mid-request, network stall)
    // must not leave a picture hidden forever: give up after a while; callers retry.
    const CHECK_TIMEOUT_MS = 20000;
    function withTimeout(promise, ms = CHECK_TIMEOUT_MS) {
        let timer;
        return Promise.race([
            promise,
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Check timed out')), ms); })
        ]).finally(() => clearTimeout(timer));
    }
    IFS.withTimeout = withTimeout;
    IFS.CHECK_TIMEOUT_MS = CHECK_TIMEOUT_MS;

    function send(message) {
        if (!api) return Promise.reject(new Error('No extension API in this tab'));
        return withTimeout(api.runtime.sendMessage(message));
    }
    const isOk = r => r && r.success && !r.error && !r.fallback;

    // Check a picture by URL. Resolves to { clean: true } (show the original),
    // { dataUrl } (show this filtered version) or { failed: true } (keep it hidden).
    // Cached per URL for the page's lifetime; failures are not cached.
    // Values are promises of check results ({ dataUrl } holds a blob: URL when we encoded it).
    const pictureCache = IFS.boundedCache(200, pending => pending.then(r => r && r.dataUrl));
    IFS.checkUrl = function (url, maxOut = OUTPUT_MAX) {
        // Unblocked: shown as it is, nothing read or sent (and not cached: the rule can end).
        if (IFS.isUnblockedUrl(url)) return Promise.resolve({ clean: true, unblocked: true });
        maxOut = Math.min(OUTPUT_MAX, Math.max(MIN_OUT, Math.round(maxOut)));
        const key = url + '|' + (maxOut > 640 ? 'L' : 'S');
        let pending = pictureCache.get(key);
        if (!pending) {
            pending = limited(place => withTimeout(checkUrlNow(url, maxOut, place), CHECK_TIMEOUT_MS * 2))
                .catch(() => ({ failed: true }));
            pictureCache.set(key, pending);
            pending.then(r => { if (r.failed) pictureCache.delete(key); });
        }
        return pending;
    };

    async function checkUrlNow(url, maxOut, place) {
        if (!(await IFS.mayCheck())) return { failed: true };  // not filtered here: never read or sent
        // Asked before the settings were read (CSS pictures are probed from the start): the
        // picture rules are known now, and an unblocked picture is never read or sent.
        if (IFS.isUnblockedUrl(url)) return { clean: true, unblocked: true };
        let image = null, imageData = null;
        try {
            image = await IFS.loadImage(url);
            const { w, h } = IFS.sizeOf(image);
            const size = IFS.fit(w, h, IFS.segMax);
            const encode = IFS.drawToCanvas(image, size.w, size.h);
            imageData = encode.toDataURL('image/jpeg', 0.85);
            IFS.releaseCanvas(encode);
        } catch {
            image = null;  // not readable here (CORS): the background downloads it itself
        }
        if (imageData) place.loaded();
        const response = await send({ action: 'filterImage', imageUrl: url, imageData, maxDim: maxOut });
        if (!isOk(response)) return { failed: true };
        if (response.filtered === false) return { clean: true };
        if (response.mask && image) {
            const { w, h } = IFS.sizeOf(image);
            const out = IFS.fit(w, h, maxOut);
            const canvas = IFS.drawToCanvas(image, out.w, out.h);
            image.src = '';  // our decoded copy: done with it
            IFS.paintMask(canvas.getContext('2d'), response.mask, out.w, out.h);
            return { dataUrl: await IFS.canvasToUrl(canvas) };
        }
        if (image) image.src = '';
        if (response.filteredImageUrl) return { dataUrl: response.filteredImageUrl };
        return { failed: true };
    }

    // Check pixels we drew ourselves (a video frame, a rasterised inline SVG). Never cached
    // by the background. Resolves to { clean }, { mask } or { failed }. Throws if the canvas is
    // tainted (cross-origin video).
    // mode: 'full' (default: whole picture + overlapping tiles) or 'fast' (video frames:
    // whole frame + frame-height tiles, ~3 passes for 16:9 — see ondevice/engine.js).
    IFS.checkCanvas = async function (canvas, { mode } = {}) {
        if (!canvas.width || !canvas.height) return { failed: true };  // nothing drawn yet
        if (!(await IFS.mayCheck())) return { failed: true };  // not filtered here: never sent
        const size = IFS.fit(canvas.width, canvas.height, IFS.segMax);
        const small = size.w === canvas.width && size.h === canvas.height
            ? canvas : IFS.drawToCanvas(canvas, size.w, size.h);
        const imageData = small.toDataURL('image/jpeg', 0.8);
        if (small !== canvas) IFS.releaseCanvas(small);
        const response = await send({ action: 'analyzeFrame', imageData, mode });
        if (!isOk(response)) return { failed: true };
        if (response.filtered === false) return { clean: true };
        if (response.mask) return { mask: response.mask };
        return { failed: true };
    };

    IFS.isNearViewport = function (el) {
        const rect = el.getBoundingClientRect();
        const h = window.innerHeight || document.documentElement.clientHeight;
        const w = window.innerWidth || document.documentElement.clientWidth;
        return rect.bottom >= -h && rect.top <= 2 * h && rect.right >= 0 && rect.left <= w;
    };
})();
