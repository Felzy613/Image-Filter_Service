// Image Filter Service - Content Script
// Intercepts all images on web pages and sends them for filtering

(function() {
    'use strict';

    // Inject CSS to hide images by default until filtered.
    // Keep a reference so we can remove it when the extension is disabled.
    //  - transition: none — hiding must be instant. (A fade-out would show a newly
    //    swapped-in picture for 0.3s.) Only revealing fades in, via the inline style.
    //  - visibility as well as opacity, and :not(#_) ×3 for ID-level specificity, so page
    //    CSS like `.loaded { opacity: 1 !important }` can't un-hide an unchecked image.
    const hideAllStyle = document.createElement('style');
    hideAllStyle.textContent = `
        img:not([data-filter-processed="true"]):not(#_):not(#_):not(#_) {
            opacity: 0 !important;
            visibility: hidden !important;
            transition: none !important;
        }
    `;
    // Hidden from the start, and while the settings are being read (`decided` false).
    function ensureHideStyle() {
        if ((config.isEnabled || !decided) && !hideAllStyle.isConnected) {
            (document.head || document.documentElement).appendChild(hideAllStyle);
        }
    }
    (document.head || document.documentElement).appendChild(hideAllStyle);



    // Configuration
    const config = {
        // Whether this page's images are checked. False until the stored settings have been
        // read (below): pictures stay hidden meanwhile, but none is touched, read or sent, so
        // on an excluded website they never pass through the filter.
        isEnabled: false,
        enableLogging: true,
        processedAttribute: 'data-filter-processed',
        originalSrcAttribute: 'data-original-src',
        cacheTimeout: 3600000 // 1 hour in milliseconds
    };
    
    // The exact URL an <img> was approved to display (see pinSource / revealWhenShowing).
    const APPROVED = 'data-filter-approved';
    // Shown as it is because the person unblocked this picture (right-click → Unblock
    // Picture…; picture rules in exclusions.js). Checked again when the rule ends.
    const UNBLOCKED = 'data-ifs-unblocked';
    const isUnblocked = url => !!(globalThis.__ifs && globalThis.__ifs.isUnblockedUrl &&
                                  globalThis.__ifs.isUnblockedUrl(url));

    // Each check of an <img> is a numbered round. If the page changes the image while a
    // check is in flight, a new round starts; the old round's result is discarded — never
    // pinned or shown (it would revert the page's change, or show the wrong picture).
    const rounds = new WeakMap();
    function newRound(img) {
        const round = (rounds.get(img) || 0) + 1;
        rounds.set(img, round);
        return round;
    }
    function isCurrent(img, round) {
        return rounds.get(img) === round;
    }

    // URL-keyed cache: null = no skin (reveal original src), string = filtered image URL.
    // Bounded (an endless feed would otherwise keep every filtered image); see content-core.js.
    const imageCache = globalThis.__ifs && globalThis.__ifs.boundedCache
        ? globalThis.__ifs.boundedCache(200, entry => entry && entry.filteredUrl)
        : new Map();
    const CACHE_TTL = 3600000; // 1 hour

    // Queue to handle images being processed
    const processingQueue = new Set();
    // The engine checks one image at a time; more in flight only means more decoded copies held
    // in memory (iOS limits it), not faster results.
    const MAX_CONCURRENT = 4;
    // A check that waits long for a download doesn't keep its place (IFS.makePlaces).
    const places = globalThis.__ifs.makePlaces(MAX_CONCURRENT, () => pump());

    // A place came free: start the next picture now. (Until 1.14.2 only the 250 ms scan did — once
    // a second on a page that had gone still — so the engine, at ~50 ms a picture, mostly waited.)
    // One scan for all the places that come free within PUMP_MS; checks in flight keep the engine
    // busy that long. Not in a hidden tab: the one being looked at comes first.
    const PUMP_MS = 30;
    let pumpTimer = null;
    function pump() {
        if (pumpTimer || document.hidden || !config.isEnabled) return;
        pumpTimer = setTimeout(() => {
            pumpTimer = null;
            scanAndProcessImages();
        }, PUMP_MS);
    }

    // Output size bounds for a filtered picture (paintFilteredImage): the element's rendered
    // display size × devicePixelRatio, at least MIN_ENCODE_DIM, at most MAX_ENCODE_DIM.
    const MIN_ENCODE_DIM = 320;
    const MAX_ENCODE_DIM = 1280;
    
    // Placeholder for blocked images (grey square)
    const PLACEHOLDER = 'data:image/svg+xml;base64,' + btoa(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">' +
        '<rect width="100" height="100" fill="#c0c0c0"/>' +
        '</svg>'
    );
    
    // The document plus every open shadow root (see content-core.js).
    function allRoots() {
        return globalThis.__ifs && globalThis.__ifs.allRoots ? globalThis.__ifs.allRoots() : [document];
    }
    function queryAllRoots(selector) {
        const out = [];
        for (const root of allRoots()) out.push(...root.querySelectorAll(selector));
        return out;
    }

    function log(...args) {
        if (config.enableLogging) {
            console.log('[Image Filter Service]', ...args);
        }
    }

    // Restore and reveal all images that were intercepted by this content script.
    // Called when the extension is disabled so pages look completely normal.
    function revealAllImages() {
        // Put back the srcset of images / <picture> sources we pinned (see pinSource).
        queryAllRoots('[data-filter-srcset]').forEach(el => {
            el.setAttribute('srcset', el.getAttribute('data-filter-srcset'));
            el.removeAttribute('data-filter-srcset');
        });
        queryAllRoots(`img[${APPROVED}]`).forEach(img => img.removeAttribute(APPROVED));
        queryAllRoots(`img[${UNBLOCKED}]`).forEach(img => img.removeAttribute(UNBLOCKED));
        queryAllRoots(`img[${config.processedAttribute}]`).forEach(img => {
            // Restore original src if we replaced it with a filtered version (only then: setting
            // the same URL again would make the browser load it again).
            const originalSrc = img.getAttribute(config.originalSrcAttribute);
            if (originalSrc) {
                if (img.src !== originalSrc) img.src = originalSrc;
                img.removeAttribute(config.originalSrcAttribute);
            }
            img.removeAttribute(config.processedAttribute);
            img.style.opacity = '';
            img.style.transition = '';
        });
        // Also un-hide any images hidden by CSS before they entered the queue
        queryAllRoots('img').forEach(img => {
            img.style.opacity = '';
            img.style.transition = '';
        });
    }

    // Enable or disable interception. Toggling off removes the hiding CSS, reveals everything
    // and stops watching the page (as if the extension weren't installed); toggling on
    // re-injects the CSS, watches again and rescans. The first call (settings read) decides.
    let decided = false;
    function setEnabled(enabled) {
        const first = !decided;
        if (!first && config.isEnabled === enabled) return; // no-op
        decided = true;
        config.isEnabled = enabled;
        if (globalThis.__ifs && globalThis.__ifs.setEnabled) globalThis.__ifs.setEnabled(enabled);
        log('Extension enabled:', enabled);
        if (!enabled) {
            // Stop hiding images — remove the CSS rule
            if (hideAllStyle.parentNode) {
                hideAllStyle.parentNode.removeChild(hideAllStyle);
            }
            revealAllImages();
            observer.disconnect();
            stopScanning();
        } else {
            // Re-inject the hiding CSS before we rescan
            if (!hideAllStyle.parentNode) {
                (document.head || document.documentElement).appendChild(hideAllStyle);
            }
            observeDocument();
            startScanning();
            startRetrying();
            scanAndProcessImages();
        }
    }

    // --- Unblocked websites and pages ------------------------------------------------
    // The popup's rules (exclusions.js): websites and pages not to filter, each for a while or
    // always. What counts is the page in the address bar (the top-level page), so frames on an
    // unblocked page are left alone too, while an unblocked page embedded in another one is
    // still filtered. A frame that can't tell which page it's in filters (fail closed).
    const Rules = globalThis.IFSRules;
    let globalEnabled = true;
    let exclusions = [];
    const isTop = (() => { try { return window.top === window; } catch { return false; } })();

    function topLevelHostname() {
        try {
            if (window.top === window) return location.hostname;
        } catch { /* fall through */ }
        try {
            const ancestors = location.ancestorOrigins;
            if (ancestors && ancestors.length) return new URL(ancestors[ancestors.length - 1]).hostname;
        } catch { /* fall through */ }
        try {
            return window.top.location.hostname;  // same-origin parent only
        } catch {
            return '';
        }
    }

    // A frame inside another site's page knows only that page's host (ancestorOrigins). When a
    // page rule for that host could apply, it asks the background for the tab's address, once,
    // and the top page tells it when the address changes (topUrlChanged below).
    let reportedTopUrl = null;
    let topUrlAsked = false;
    function topLevelUrl() {
        if (isTop) return location.href;
        try { return window.top.location.href; } catch { /* another site's page */ }
        return reportedTopUrl;
    }
    function askTopUrl() {
        topUrlAsked = true;
        const answer = api
            ? api.runtime.sendMessage({ action: 'getTopUrl' })
                .then(r => { if (r && r.url) reportedTopUrl = r.url; }, () => {})
            : Promise.resolve();
        // No answer in 3 s: decide without it (filtered).
        return Promise.race([answer, new Promise(resolve => setTimeout(resolve, 3000))]);
    }

    // What decides this page: the active rules that unblock it, and needsUrl when a page rule
    // for this website might, but this frame doesn't know the page's address.
    function decide(now) {
        const host = Rules ? Rules.normalizeHost(topLevelHostname()) : '';
        if (!host) return { host: '', rules: [], needsUrl: false };
        const url = topLevelUrl();
        const page = url ? Rules.pageOf(url) : null;
        const target = page && page.host === host ? page : { host, path: null, params: null };
        const rules = Rules.rulesCovering(exclusions, target, now);
        const needsUrl = !rules.length && target.path === null && Rules.hostHasPageRules(exclusions, host, now);
        return { host, rules, needsUrl };
    }

    let pageWorldPaused = false;
    function applyEnabled() {
        const now = Date.now();
        const verdict = globalEnabled ? decide(now) : { host: '', rules: [], needsUrl: false };
        if (verdict.needsUrl && !topUrlAsked) {
            const asked = askTopUrl().then(applyEnabled);
            // Not decided yet: pictures stay hidden and unread until the answer, as they do
            // while the settings are read. Already decided: filtered meanwhile (fail closed).
            if (!decided) return asked;
        }
        const excluded = verdict.rules.length > 0;
        if (excluded && (config.isEnabled || !decided)) {
            log('This page is unblocked: the extension stays out of it',
                verdict.rules.map(r => r.match + (r.until ? ' until ' + new Date(r.until).toLocaleTimeString() : '')));
        }
        const on = globalEnabled && !excluded;
        setEnabled(on);
        // Not filtered: page-world.js gives the page the browser's own functions back (shadow
        // roots, video fullscreen), so the page is as Safari made it — nothing for a site's bot
        // check to trip over. Released for good when nothing can bring filtering back in this
        // page (switched off on iOS, a whole website unblocked always); paused when it can come
        // back without a reload — the unblock ends, or a web app moves on to a page that isn't
        // unblocked. Paused, it still forces shadow roots open and only lifts the fullscreen
        // block, so filtering resumes with nothing out of its reach.
        if (!on) {
            const forGood = !globalEnabled || verdict.rules.some(r => !r.until && Rules.kindOf(r.match) === 'site');
            if (forGood) {
                document.dispatchEvent(new Event('ifs-release-page-world'));
            } else if (!pageWorldPaused) {
                pageWorldPaused = true;
                document.dispatchEvent(new Event('ifs-pause-page-world'));
            }
        } else if (pageWorldPaused) {
            pageWorldPaused = false;
            document.dispatchEvent(new Event('ifs-resume-page-world'));
        }
        scheduleExpiry(verdict.rules, now);
        watchAddress(verdict.host);
    }

    // An unblock that ends puts filtering back on this page by itself: checked at the end, and
    // at least every 15 s meanwhile and whenever the page is shown again (timers stall while the
    // Mac sleeps; the clock doesn't).
    let expiryTimer = null;
    function scheduleExpiry(rules, now) {
        clearTimeout(expiryTimer);
        expiryTimer = null;
        if (!rules.length || rules.some(r => !r.until)) return;
        const ends = Math.max(...rules.map(r => r.until));
        expiryTimer = setTimeout(() => {
            expiryTimer = null;
            applyEnabled();
        }, Math.max(0, Math.min(ends - now + 25, 15000)));
    }
    const recheckExpiry = () => { if (expiryTimer) applyEnabled(); };
    document.addEventListener('visibilitychange', recheckExpiry);
    window.addEventListener('pageshow', recheckExpiry);
    window.addEventListener('focus', recheckExpiry);

    // A web app (YouTube, X…) changes the address without loading a new page, and a page rule
    // may cover one address but not the next. Watched in the top page only while its website has
    // page rules: page-world.js reports history.pushState/replaceState the moment they happen
    // while it is paused (an unblocked page moving on is when filtering must come back at once),
    // plus back/forward, plus a check twice a second for anything else. Frames are told through
    // the background (only when there are frames).
    let addressWatch = null;
    let lastAddress = '';
    function watchAddress(host) {
        const want = isTop && globalEnabled && !!host && Rules.hostHasPageRules(exclusions, host);
        if (want && !addressWatch) {
            lastAddress = location.href.split('#')[0];
            addressWatch = setInterval(checkAddress, 500);
            window.addEventListener('popstate', checkAddress);
            document.addEventListener('ifs-url-change', checkAddress);
        } else if (!want && addressWatch) {
            clearInterval(addressWatch);
            addressWatch = null;
            window.removeEventListener('popstate', checkAddress);
            document.removeEventListener('ifs-url-change', checkAddress);
        }
    }
    function checkAddress() {
        const address = location.href.split('#')[0];  // the #fragment never matters
        if (address === lastAddress) return;
        lastAddress = address;
        applyEnabled();
        if (api && window.length > 0) {
            api.runtime.sendMessage({ action: 'topUrlChanged', url: location.href }).catch(() => {});
        }
    }

    // Function to check if an image should be processed
    function shouldProcessImage(img) {
        // Never intercept when the extension is disabled
        if (!config.isEnabled) return false;
        // Don't process if already processed
        if (img.hasAttribute(config.processedAttribute)) {
            return false;
        }
        
        // Don't process SVGs or data URLs with SVG
        const src = img.src || img.currentSrc;
        const srcsetFirst = img.srcset ? img.srcset.split(',')[0].trim().split(/\s+/)[0] : '';
        const dataSrc = (img.dataset && (img.dataset.src || img.dataset.lazySrc || img.dataset.lazy || img.dataset.original)) || '';
        const effectiveSrc = src || srcsetFirst || dataSrc;
        if (!effectiveSrc) return false;

        // Don't process placeholder
        if (effectiveSrc === PLACEHOLDER) return false;

        // Don't process if already in queue
        if (processingQueue.has(effectiveSrc)) return false;
        
        // Don't skip any images - filter everything including favicons and small icons
        // Religious compliance requires all images to be filtered, regardless of size
        
        return true;
    }
    
    // Free a canvas's memory now (iOS caps a page's total canvas memory; see content-core.js).
    function releaseCanvas(canvas) {
        canvas.width = 0;
        canvas.height = 0;
    }

    // Longest side to encode at: display size × devicePixelRatio, bounded to
    // minDim .. MAX_ENCODE_DIM (see above).
    function encodeMaxDim(displayHint, minDim = MIN_ENCODE_DIM) {
        const dpr = window.devicePixelRatio || 1;
        const dispMax = displayHint
            ? Math.max(displayHint.w * dpr, displayHint.h * dpr, minDim)
            : minDim;
        return Math.min(dispMax, MAX_ENCODE_DIM);
    }

    function outputSize(img, displayHint, minDim = MIN_ENCODE_DIM) {
        return fitWithin(img, encodeMaxDim(displayHint, minDim));
    }

    function fitWithin(img, maxDim) {
        let w = img.naturalWidth || img.width || 300;   // SVG without intrinsic size: 0
        let h = img.naturalHeight || img.height || 150;
        if (w > maxDim || h > maxDim) {
            const ratio = Math.min(maxDim / w, maxDim / h);
            w = Math.max(1, Math.round(w * ratio));
            h = Math.max(1, Math.round(h * ratio));
        }
        return { w, h };
    }

    // White background handles transparent pixels (JPEG has no alpha).
    function drawToCanvas(img, w, h) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        return canvas;
    }

    // --- The filter engine ---------------------------------------------------------
    // The background page filters with MediaPipe in WebAssembly (ondevice/engine.js: the whole
    // picture plus overlapping tiles), on the Mac with Core ML (ondevice/native.js): it gets a small
    // copy (IFS.segMax in content-core.js: 768px, 1152px on the Mac; small people need the pixels) and
    // returns the skin mask; the grey is painted here at full resolution from the image we
    // already decoded. So the common case — no skin — costs one small JPEG encode on this page,
    // and nothing large crosses to the background.
    const segMax = () => (globalThis.__ifs && globalThis.__ifs.segMax) || 768;

    // Missing when Safari started this tab without the extension API (see content-core.js): every
    // check then fails and the pictures stay hidden; a new tab works.
    const api = typeof browser !== 'undefined' && browser && browser.runtime ? browser : null;

    // Resolves once this page turns out to be filtered and the background page has been woken
    // (asking for the config makes it start loading the engine before our images arrive). An
    // excluded site never wakes it. See IFS.engineReady in content-core.js.
    const engineReady = globalThis.__ifs && globalThis.__ifs.engineReady
        ? globalThis.__ifs.engineReady
        : (api ? api.runtime.sendMessage({ action: 'getConfig' }).catch(() => {}) : Promise.resolve());

    // A check that never gets an answer (the background page restarted mid-request, an image
    // download that stalls) must not keep its slot: MAX_CONCURRENT stuck checks used to stop every
    // other picture on the page from being checked. It fails instead, and is retried.
    const CHECK_TIMEOUT_MS = 20000;
    function withTimeout(promise) {
        const ifs = globalThis.__ifs;
        if (ifs && ifs.withTimeout) return ifs.withTimeout(promise, CHECK_TIMEOUT_MS);
        return promise;
    }

    // Load with CORS so the pixels are readable; rejects if the site doesn't allow it
    // (the background page then downloads the image itself).
    // decode() decodes off the main thread, so the drawImage calls below don't stall the
    // page; it rejects if the image can't load (including a CORS refusal).
    async function loadReadableImage(url) {
        const image = new Image();
        image.crossOrigin = 'anonymous';
        image.src = url;
        try {
            await image.decode();
        } catch {
            throw new Error('Image not readable');
        }
        return image;
    }

    // Same maths as ondevice/engine.js paintOverlay():
    // the mask (run-length encoded, alternating not-skin/skin runs) becomes grey pixels with
    // alpha; drawImage's bilinear upscale + source-over blend gives (1 − a)·image + a·grey.
    function paintFilteredImage(image, mask, displayHint) {
        const { w, h } = outputSize(image, displayHint);
        const canvas = drawToCanvas(image, w, h);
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
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(maskCanvas, 0, 0, w, h);
        releaseCanvas(maskCanvas);
        // Async encode + blob: URL (see IFS.canvasToUrl in content-core.js).
        return globalThis.__ifs && globalThis.__ifs.canvasToUrl
            ? globalThis.__ifs.canvasToUrl(canvas)
            : Promise.resolve(canvas.toDataURL('image/jpeg', 0.9)).finally(() => releaseCanvas(canvas));
    }

    function encodeForSegmentation(image) {
        const { w, h } = fitWithin(image, segMax());
        const canvas = drawToCanvas(image, w, h);
        try {
            return canvas.toDataURL('image/jpeg', 0.85);  // throws if tainted
        } finally {
            releaseCanvas(canvas);
        }
    }

    async function requestOnDevice(src, pageImg, place) {
        let image = null, imageData = null;
        // Fast path: the page already downloaded this image. If its pixels are readable
        // (same-origin or CORS-enabled), use it instead of fetching and decoding a copy.
        // Only when already loaded — waiting on a lazy image would stall the queue.
        if (pageImg.complete && pageImg.naturalWidth > 0 && (pageImg.currentSrc || pageImg.src) === src) {
            try {
                imageData = encodeForSegmentation(pageImg);
                image = pageImg;
            } catch {
                // Cross-origin without CORS (tainted) — try a CORS copy below.
            }
        }
        if (!imageData) {
            try {
                image = await loadReadableImage(src);
                imageData = encodeForSegmentation(image);
            } catch (error) {
                image = null;
                log('Pixels not readable here; background will download the image:', error.message);
            }
        }
        if (!api) throw new Error('No extension API in this tab');
        if (imageData) place.loaded();
        const response = await api.runtime.sendMessage({
            action: 'filterImage',
            imageUrl: src,
            imageData: imageData
        });
        return { response, image };
    }

    
    // Function to process a single image
    async function processImage(img) {
        // The URL this element will display. With srcset / <picture> sources the browser
        // picks (currentSrc); otherwise the src attribute decides — use it directly, since
        // currentSrc can still be the previous picture right after the page swapped src.
        const parent = img.parentElement;
        const browserPicks = img.hasAttribute('srcset') ||
            (parent && parent.tagName === 'PICTURE' && parent.querySelector('source[srcset]'));
        let src = browserPicks ? (img.currentSrc || img.src) : (img.src || img.currentSrc);
        if (!src || src.startsWith('data:')) {
            // No real src — fall back to srcset first entry or data-* lazy attributes
            src = (img.srcset ? img.srcset.split(',')[0].trim().split(/\s+/)[0] : '') ||
                  (img.dataset && (img.dataset.src || img.dataset.lazySrc || img.dataset.lazy || img.dataset.original)) ||
                  src;
        }
        if (!src) return;

        // Unblocked by the person: shown exactly as it is, never read or sent.
        if (isUnblocked(src)) {
            showUnblocked(img, src);
            return;
        }

        // Check URL cache before any work
        if (imageCache.has(src)) {
            const entry = imageCache.get(src);
            if (Date.now() - entry.ts < CACHE_TTL) {
                // IMMEDIATELY hide, then apply result from cache
                img.setAttribute(config.originalSrcAttribute, src);
                img.removeAttribute(APPROVED);
                img.removeAttribute(UNBLOCKED);
                img.style.opacity = '0';
                img.setAttribute(config.processedAttribute, 'processing');
                // No skin: show the original; skin: show the filtered version.
                revealWhenShowing(img, entry.filteredUrl === null ? src : entry.filteredUrl, newRound(img));
                return;
            }
            imageCache.delete(src);
        }

        const place = places.take();
        if (!place) return;  // picked up when one comes free (pump)

        // IMMEDIATELY hide the image before processing - critical for religious compliance
        img.setAttribute(config.originalSrcAttribute, src);
        img.removeAttribute(APPROVED);
        img.removeAttribute(UNBLOCKED);
        img.style.opacity = '0';
        const round = newRound(img);
        img.style.transition = 'opacity 0.3s';

        processingQueue.add(src);
        img.setAttribute(config.processedAttribute, 'processing');

        // Still wanted? Filtering may have been switched off for this page while we waited (the
        // site was excluded, live): then the result must not be shown, and nothing more is sent.
        // Or the page changed this image meanwhile: a newer round owns it.
        const wanted = () => config.isEnabled && isCurrent(img, round);

        let response, image = null;
        try {
            log('Processing image:', src);
            await engineReady;
            if (!wanted()) return;

            // Rendered size, so output is encoded at display quality.
            // clientWidth/clientHeight are the CSS layout pixels (pre-DPR).
            const displayHint = { w: img.clientWidth || 0, h: img.clientHeight || 0 };

            ({ response, image } = await withTimeout(requestOnDevice(src, img, place)));

            if (!wanted()) return;

            if (response && response.success && !response.error && !response.fallback) {
                if (response.filtered === false) {
                    // Successfully processed — no skin found. Show exactly the original
                    // we checked (pinned, so the browser can't swap in another candidate).
                    imageCache.set(src, { filteredUrl: null, ts: Date.now() });
                    revealWhenShowing(img, src, round);
                    log('No skin, revealing original:', src);
                } else if (response.mask && image) {
                    // Skin found — paint the grey here at display resolution.
                    const filteredUrl = await paintFilteredImage(image, response.mask, displayHint);
                    if (!wanted()) return;  // changed (or switched off) while encoding
                    imageCache.set(src, { filteredUrl, ts: Date.now() });
                    revealWhenShowing(img, filteredUrl, round);
                    log('Skin filtered:', src);
                } else if (response.filteredImageUrl) {
                    // Skin found in a picture the background had to download itself (this page
                    // couldn't read its pixels): show the filtered version it made.
                    imageCache.set(src, { filteredUrl: response.filteredImageUrl, ts: Date.now() });
                    revealWhenShowing(img, response.filteredImageUrl, round);
                    log('Skin filtered:', src);
                } else {
                    // Unexpected: success=true but no filteredImageUrl and filtered!=false
                    img.setAttribute(config.processedAttribute, 'failed');
                }
            } else {
                // The check failed (engine not loaded, picture unreadable) — keep the image
                // hidden for religious compliance. Do NOT cache: allow retry on next scan.
                log('Filter failed:', response?.error || 'unknown');
                img.setAttribute(config.processedAttribute, 'failed');
            }

        } catch (error) {
            log('Error processing image:', error);
            if (wanted()) img.setAttribute(config.processedAttribute, 'failed');
        } finally {
            processingQueue.delete(src);
            place.free();
            // Our own decoded copy (not the page's <img>): let it go now rather than at GC.
            if (image && image !== img) image.src = '';
        }
    }
    
    // Function to apply filtered image
    // --- Showing an image: only ever the exact pixels that were checked ----------
    // An <img> may be visible only while it displays the URL we approved: the original
    // (no skin) or our filtered data URL. Anything that could make it display something
    // else is removed (pinSource), and any later change hides it again (observer below).

    function absoluteUrl(url) {
        try { return new URL(url, document.baseURI).href; } catch { return url; }
    }

    // Make the element display exactly `url`:
    //  - drop srcset — the browser may otherwise switch to another candidate on resize,
    //    zoom or rotation;
    //  - in a <picture>, disable the <source>s — they take precedence over img.src, so the
    //    filtered version would never be shown, and a media query (rotation) could swap
    //    in a different picture (art direction).
    // Originals are kept in data-filter-srcset so disabling the extension restores them.
    function pinSource(img, url) {
        img.setAttribute(APPROVED, url);
        const parent = img.parentElement;
        if (parent && parent.tagName === 'PICTURE') {
            parent.querySelectorAll('source[srcset]').forEach(source => {
                source.setAttribute('data-filter-srcset', source.getAttribute('srcset'));
                source.removeAttribute('srcset');
            });
        }
        if (img.hasAttribute('srcset')) {
            img.setAttribute('data-filter-srcset', img.getAttribute('srcset'));
            img.removeAttribute('srcset');
        }
        // Only if it differs: rewriting a relative src to the same absolute URL would make
        // the browser reload it and delay the reveal for nothing.
        if (absoluteUrl(img.getAttribute('src') || '') !== url) {
            img.setAttribute('src', url);
        }
    }

    // Pin the approved URL; the image stays 'processing' (hidden) until tryReveal sees the
    // element has finished loading exactly that URL. Results from a stale round are dropped.
    function revealWhenShowing(img, url, round) {
        if (!config.isEnabled || !isCurrent(img, round)) return;
        const check = () => tryReveal(img);
        img.addEventListener('load', check, { once: true });
        img.addEventListener('error', check, { once: true });
        pinSource(img, absoluteUrl(url));
        setTimeout(check, 0);  // already showing that URL: no load event may follow
    }

    // Reveal a pending image once the element is fully showing its approved URL — not
    // before (the previous picture, or a half-switched one, must never be visible).
    // Called on the element's load/error and from every scan as a safety net.
    function tryReveal(img) {
        const target = img.getAttribute(APPROVED);
        if (!target || img.getAttribute(config.processedAttribute) !== 'processing') return;
        if (!img.complete || absoluteUrl(img.currentSrc) !== target) return;
        if (img.naturalWidth === 0) {
            img.setAttribute(config.processedAttribute, 'failed');  // broken: nothing to show
            return;
        }
        img.setAttribute(config.processedAttribute, 'true');
        img.style.transition = 'opacity 0.3s';
        img.style.opacity = '1';
    }

    // Show an unblocked picture: the original, pinned like any approved picture (so the page
    // can't swap another candidate in), revealed once the element shows exactly it. From a
    // greyed picture it is hidden for the moment the original takes to load.
    function showUnblocked(img, src) {
        img.setAttribute(config.originalSrcAttribute, src);
        img.removeAttribute(APPROVED);
        img.setAttribute(UNBLOCKED, '');
        img.style.opacity = '0';
        img.style.transition = 'opacity 0.3s';
        img.setAttribute(config.processedAttribute, 'processing');
        revealWhenShowing(img, src, newRound(img));
    }

    // Picture rules changed (content-core.js IFS.setImageRules): `changed(url)` says whether
    // that address was unblocked or blocked again just now.
    function imageRulesChanged(changed) {
        if (!config.isEnabled) return;
        queryAllRoots(`img[${config.originalSrcAttribute}]`).forEach(img => {
            const original = img.getAttribute(config.originalSrcAttribute);
            if (!changed(original)) return;
            if (isUnblocked(original)) {
                if (!img.hasAttribute(UNBLOCKED)) showUnblocked(img, original);
            } else if (img.hasAttribute(UNBLOCKED)) {
                recheck(img);  // hidden at once, then checked like any picture
            }
        });
    }

    // Hide again and re-check (the page changed what this element would display).
    function recheck(img) {
        img.removeAttribute(config.processedAttribute);   // hide rule applies immediately
        img.removeAttribute(config.originalSrcAttribute);
        img.removeAttribute(APPROVED);
        img.removeAttribute(UNBLOCKED);
        newRound(img);                                    // anything in flight is now stale
        // Next task: lets the browser settle which picture it will show (srcset/<picture>).
        setTimeout(() => {
            if (config.isEnabled && !img.hasAttribute(config.processedAttribute)) processImage(img);
        }, 0);
    }
    
    // Function to check if element is in viewport or near it
    function isNearViewport(el, margin = window.innerHeight || document.documentElement.clientHeight) {
        const rect = el.getBoundingClientRect();
        const windowHeight = window.innerHeight || document.documentElement.clientHeight;
        const windowWidth = window.innerWidth || document.documentElement.clientWidth;
        
        // By default, images within one more screen above or below count as near
        return rect.bottom >= -margin && rect.top <= windowHeight + margin &&
               rect.right >= 0 && rect.left <= windowWidth;
    }
    
    // Function to scan and process all images
    function scanAndProcessImages() {
        if (!config.isEnabled) return; // do nothing when disabled
        ensureHideStyle();
        queryAllRoots(`img[${config.processedAttribute}="processing"][${APPROVED}]`).forEach(tryReveal);

        // Only images not yet handled (processing/true/failed are skipped by the selector,
        // so long pages don't re-walk every image every 250ms).
        const images = queryAllRoots(`img:not([${config.processedAttribute}])`);
        
        // On screen first, then near it, then the rest. Nothing is measured while every place is
        // taken: only pictures that need none (already checked, or unblocked) can go on then.
        const full = places.full();
        const onScreen = [], near = [], rest = [];
        images.forEach(img => {
            if (!shouldProcessImage(img)) return;
            if (full) rest.push(img);
            else if (!isNearViewport(img)) rest.push(img);
            else if (isNearViewport(img, 0)) onScreen.push(img);
            else near.push(img);
        });
        for (const img of [...onScreen, ...near, ...rest]) processImage(img);
    }
    
    // CSS background images: content-backgrounds.js.

    // Observer to watch for dynamically added images
    // A <source> inside a <picture> overrides the <img>'s own src.
    function pictureImgOf(source) {
        const parent = source.parentElement;
        return parent && parent.tagName === 'PICTURE' ? parent.querySelector('img') : null;
    }

    const IMG_ATTRIBUTES = ['src', 'srcset', 'data-src', 'data-lazy', 'data-original', 'data-lazy-src'];

    // Also called by content-core.js for mutations inside shadow roots (its observer reports
    // more attributes, e.g. style/class, which are not ours to act on here).
    function handleImgMutations(mutations) {
        if (!config.isEnabled) return;  // settings not read yet (pictures stay hidden), or off here
        mutations.forEach((mutation) => {
            if (mutation.type === 'attributes' && !IMG_ATTRIBUTES.includes(mutation.attributeName)) return;
            // Check added nodes. While the page is in a feedback loop with us (content-core.js,
            // IFS.calming) new images are left to the 250 ms scan: they are hidden until checked.
            const calming = globalThis.__ifs && globalThis.__ifs.calming && globalThis.__ifs.calming();
            mutation.addedNodes.forEach((node) => {
                if (node.nodeType === 1 && node.isConnected) { // Element node, still in the page
                    if (node.tagName === 'SOURCE') {
                        // New <source> in a <picture> could change what its <img> shows.
                        const img = pictureImgOf(node);
                        if (img && img.hasAttribute(config.processedAttribute)) recheck(img);
                    } else if (calming) {
                        // (the scan picks new images up)
                    } else if (node.tagName === 'IMG') {
                        if (shouldProcessImage(node)) {
                            processImage(node);
                        }
                    } else {
                        // Check for images within the added node
                        const imgs = node.querySelectorAll('img');
                        imgs.forEach(img => {
                            if (shouldProcessImage(img)) {
                                processImage(img);
                            }
                        });
                    }
                }
            });
            
            // Check for attribute changes on src / srcset / lazy-load attributes
            if (mutation.type === 'attributes') {
                const el = mutation.target;
                if (el.tagName === 'SOURCE') {
                    // Page (re)set a <source>'s srcset — our own pinning only removes them.
                    const img = pictureImgOf(el);
                    if (img && el.getAttribute('srcset') && img.hasAttribute(config.processedAttribute)) recheck(img);
                    return;
                }
                if (el.tagName !== 'IMG') return;
                const newVal = el.getAttribute(mutation.attributeName) || '';
                // Removing src/srcset can't introduce a new picture once pinned.
                if (!newVal) return;
                // Our own pinning (or a no-op rewrite of the approved URL).
                if (absoluteUrl(newVal) === el.getAttribute(APPROVED)) return;
                // Anything else — a new URL, or an inline data: photo — hide and re-check.
                recheck(el);
            }
        });
    }

    const observer = new MutationObserver((mutations) => {
        // Counts towards the feedback-loop check (content-core.js, IFS.noteObserverCall).
        if (globalThis.__ifs && globalThis.__ifs.noteObserverCall) globalThis.__ifs.noteObserverCall('img');
        // A page script removed our hiding stylesheet: put it back before the next paint.
        ensureHideStyle();
        handleImgMutations(mutations);
    });

    // Let content-core.js hand us <img>s inside shadow roots.
    if (globalThis.__ifs) {
        globalThis.__ifs.img = {
            imageRulesChanged,
            handleMutations: handleImgMutations,
            scanRoot(root) {
                if (!config.isEnabled) return;
                root.querySelectorAll(`img:not([${config.processedAttribute}])`).forEach(img => {
                    if (shouldProcessImage(img)) processImage(img);
                });
            }
        };
    }

    // Start observing (from the start: it also keeps the hiding style in place while the settings
    // are being read). Stopped on a page that isn't filtered (setEnabled).
    function observeDocument() {
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: IMG_ATTRIBUTES  // on <img> and <source>
        });
    }
    observeDocument();

    // Initial scan (does nothing until the settings are read; setEnabled scans then)
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', scanAndProcessImages);
    } else {
        scanAndProcessImages();
    }

    // Rescan frequently for lazy-loaded images - critical for religious compliance
    // 250 ms while the page is active; once it has been still for a few seconds, once a second; never
    // in a hidden tab (content-core.js IFS.shouldPoll). Images are hidden by CSS until checked, so this
    // only affects how soon a lazy image is picked up, not whether it is hidden.
    let scanTimer = null;
    function startScanning() {
        if (scanTimer) return;
        scanTimer = setInterval(() => {
            const ifs = globalThis.__ifs;
            if (!ifs || !ifs.shouldPoll || ifs.shouldPoll('img', 1000)) scanAndProcessImages();
        }, 250);
    }
    function stopScanning() {
        clearInterval(scanTimer);
        scanTimer = null;
    }
    // (started by setEnabled once the settings say this page is filtered)
    
    // Scan on scroll to catch images before they become visible
    let scrollTimeout;
    window.addEventListener('scroll', () => {
        clearTimeout(scrollTimeout);
        scrollTimeout = setTimeout(scanAndProcessImages, 30);
    }, { passive: true });
    
    // Put every image whose filtering failed back in line for another attempt. They stay
    // hidden (opacity 0) throughout; the next 250ms scan picks them up. Returns the count.
    function requeueFailedImages() {
        let reset = 0;
        queryAllRoots(`img[${config.processedAttribute}="failed"]`).forEach(img => {
            img.removeAttribute(config.processedAttribute);
            img.removeAttribute(config.originalSrcAttribute);
            img.removeAttribute(APPROVED);
            reset++;
        });
        return reset;
    }

    // Self-healing retry: failed images are checked again, backing off while they keep failing
    // (5 s → 60 s). The background's "filterReady" push (below) resets that the moment the
    // engine loads after failing to.
    const RETRY_MIN_MS = 5000;
    const RETRY_MAX_MS = 60000;
    let retryDelay = RETRY_MIN_MS;
    let retryTimer = null;
    function retryFailedImages() {
        retryTimer = null;
        if (!config.isEnabled) return;  // not filtered here: stops (setEnabled starts it again)
        if (requeueFailedImages() > 0) {
            log(`Retrying failed images (next check in ${Math.min(retryDelay * 2, RETRY_MAX_MS) / 1000}s if they fail again)`);
            retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
        } else {
            retryDelay = RETRY_MIN_MS;
        }
        retryTimer = setTimeout(retryFailedImages, retryDelay);
    }
    function startRetrying() {
        if (!retryTimer) retryTimer = setTimeout(retryFailedImages, retryDelay);
    }

    // --- Right-click → "Unblock Picture…" ------------------------------------------------
    // The menu item is the background's (Mac only: Safari on iPhone/iPad has no extension menu
    // items). When it is chosen, the background asks this page which picture was right-clicked.
    // The <img> Safari reports (its address is our greyed version's) comes first; otherwise
    // whatever we show under the pointer, topmost first, so a picture under a transparent
    // overlay (Instagram) or drawn as a CSS background is found too. Only the frame that saw the
    // right-click answers.
    let lastContext = null;
    window.addEventListener('contextmenu', event => {
        lastContext = {
            x: event.clientX, y: event.clientY, at: Date.now(),
            path: event.composedPath ? event.composedPath() : [event.target]
        };
    }, { capture: true, passive: true });

    // Every element under a point, topmost first, inside (open) shadow roots too.
    function elementsAt(x, y) {
        const out = [];
        const visit = (root, depth) => {
            let list = [];
            try { list = root.elementsFromPoint(x, y); } catch { return; }
            for (const el of list) {
                if (out.includes(el)) continue;
                out.push(el);
                if (el.shadowRoot && depth < 8) visit(el.shadowRoot, depth + 1);
            }
        };
        visit(document, 0);
        return out;
    }

    // The addresses in a srcset (URLs may contain commas, e.g. Cloudinary's w_400,c_fill).
    function srcsetUrls(srcset) {
        const urls = [];
        const text = String(srcset || '');
        let i = 0;
        while (i < text.length) {
            while (i < text.length && (text[i] === ',' || /\s/.test(text[i]))) i++;
            const start = i;
            while (i < text.length && !/\s/.test(text[i])) i++;
            let url = text.slice(start, i);
            let ended = false;
            while (url.endsWith(',')) { url = url.slice(0, -1); ended = true; }
            if (url) urls.push(url);
            if (ended) continue;
            let depth = 0;  // descriptors, up to the next comma
            while (i < text.length) {
                const c = text[i++];
                if (c === '(') depth++;
                else if (c === ')') depth = Math.max(0, depth - 1);
                else if (c === ',' && depth === 0) break;
            }
        }
        return urls;
    }

    // What a visible <img> of ours shows: its original address plus the other sizes the page
    // offered (srcset / <picture> sources, kept aside by pinSource), and whether it is greyed.
    function describeImg(el) {
        if (el.tagName !== 'IMG' || el.getAttribute(config.processedAttribute) !== 'true') return null;
        const original = el.getAttribute(config.originalSrcAttribute);
        if (!original) return null;
        const approved = el.getAttribute(APPROVED) || '';
        const urls = [absoluteUrl(original)];
        const sets = [el.getAttribute('data-filter-srcset'), el.getAttribute('srcset')];
        const parent = el.parentElement;
        if (parent && parent.tagName === 'PICTURE') {
            parent.querySelectorAll('source').forEach(source => {
                sets.push(source.getAttribute('data-filter-srcset'), source.getAttribute('srcset'));
            });
        }
        for (const set of sets) {
            for (const url of srcsetUrls(set)) {
                const full = absoluteUrl(url);
                if (!urls.includes(full)) urls.push(full);
            }
        }
        return {
            filtered: !el.hasAttribute(UNBLOCKED) && approved !== absoluteUrl(original),
            unblocked: el.hasAttribute(UNBLOCKED),
            urls
        };
    }
    if (globalThis.__ifs && globalThis.__ifs.pictureDescribers) globalThis.__ifs.pictureDescribers.push(describeImg);

    function describeContextPicture(srcUrl) {
        const recent = lastContext && Date.now() - lastContext.at < 60000 ? lastContext : null;
        if (!recent) return null;  // not right-clicked in this frame
        if (!config.isEnabled) return { found: false, notFiltered: true };
        const describe = globalThis.__ifs && globalThis.__ifs.describePicture
            ? globalThis.__ifs.describePicture : describeImg;
        const candidates = [];
        const add = el => { if (el && el.nodeType === 1 && !candidates.includes(el)) candidates.push(el); };
        if (srcUrl) {
            const same = img => img.tagName === 'IMG' && (img.currentSrc === srcUrl || img.src === srcUrl);
            add(recent.path.find(n => n && n.nodeType === 1 && same(n)));
            if (!candidates.length) queryAllRoots('img').filter(same).slice(0, 1).forEach(add);
        }
        for (const el of elementsAt(recent.x, recent.y)) add(el);
        for (const el of recent.path) add(el);
        // The first thing we show there decides: a clean picture over a greyed background is
        // what the person sees, so it isn't "the greyed picture there".
        for (const el of candidates) {
            const found = describe(el);
            if (!found) continue;
            const urls = found.urls.filter(u => /^https?:/i.test(u)).slice(0, 25);
            if (!urls.length) return { found: true, filtered: !!found.filtered, noAddress: true };
            return { found: true, filtered: !!found.filtered, unblocked: !!found.unblocked, urls };
        }
        return { found: false };
    }

    // Listen for messages from background script
    if (api) api.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.action === 'describeContextPicture') {
            const answer = describeContextPicture(typeof request.srcUrl === 'string' ? request.srcUrl : '');
            if (answer) sendResponse(answer);
            return false;
        }

        if (request.action === 'updateConfig') {
            // Respond to enable/disable toggle from the popup (iOS only; the background
            // always reports `true` on the Mac)
            if (request.isEnabled !== undefined) globalEnabled = request.isEnabled !== false;
            if (Array.isArray(request.exclusions)) {
                exclusions = readRules(request.exclusions);
                if (globalThis.__ifs && globalThis.__ifs.setImageRules) globalThis.__ifs.setImageRules(exclusions);
            }
            if (request.isEnabled !== undefined || Array.isArray(request.exclusions)) applyEnabled();
        }

        if (request.action === 'topUrlChanged' && !isTop && typeof request.url === 'string') {
            // The page this frame is in moved to another address (see checkAddress).
            reportedTopUrl = request.url;
            topUrlAsked = true;
            if (decided) applyEnabled();
        }

        if (request.action === 'filterReady') {
            // The engine loaded after failing to — reset failed images so the 250ms scan picks
            // them up and checks them again.
            const reset = requeueFailedImages();
            retryDelay = RETRY_MIN_MS;
            if (reset > 0) log(`Filter ready \u2014 queued ${reset} failed image(s) for retry`);
        }
    });

    // Stored rules, cleaned (ended ones dropped). Lists from before 1.13 (`excludedSites`, plain
    // website names) count as websites unblocked always, until the background converts them.
    function readRules(list) {
        return Rules ? Rules.normalizeRules(list) : [];
    }

    // Load the persisted enabled state and the unblocked websites and pages. Nothing is checked
    // until this has answered (see config.isEnabled): on an unblocked page everything is revealed
    // as soon as it does, and no picture has been read or sent. If it fails, the page is filtered
    // (fail closed). Without the extension API (a Safari bug, see content-core.js) it is filtered
    // too: every check then fails and the pictures stay hidden, as before.
    if (api) api.storage.local.get(['isEnabled', 'exclusions', 'excludedSites', 'platform']).then(result => {
        // Only the iPhone/iPad extension has an off switch. On the Mac a stored "off" (left
        // over from before it was removed) must not count — and an unknown platform fails
        // closed the same way (background.js writes `platform` each time it loads).
        globalEnabled = result.platform === 'ios' ? result.isEnabled !== false : true;
        if (result.platform === 'mac' && globalThis.__ifs) globalThis.__ifs.segMax = 1152;
        exclusions = readRules(Array.isArray(result.exclusions) ? result.exclusions : result.excludedSites);
        // Before the first decision, so unblocked pictures are never read or sent.
        if (globalThis.__ifs && globalThis.__ifs.setImageRules) globalThis.__ifs.setImageRules(exclusions);
        applyEnabled();
    }).catch(err => {
        log('Failed to load initial config, filtering this page:', err);
        if (!decided) applyEnabled();
    });
    else applyEnabled();

    log('Image Filter Service initialized');
})();
