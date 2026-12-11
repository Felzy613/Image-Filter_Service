// Image Filter Service - what isn't filtered ("unblocked" websites and pages).
// One copy of the rules, loaded by the background page (manifest "background.scripts"), the
// content scripts (first in the manifest's list) and the popup (popup.html), so all three
// agree on what a rule means. Defines globalThis.IFSRules.
//
// A rule is { match, until }:
//   match  'example.com'            the whole website, subdomains included
//          'example.com/news/story'  one page: this path (a trailing slash doesn't matter); any
//                                    query the rule has must be in the page's address too, so
//                                    'youtube.com/watch?v=abc' is one video, with or without &t=…
//          'example.com/news/*'      every page whose path starts with '/news/'
//          A page rule covers 'www.' and the bare host, but not other subdomains. The #fragment
//          and tracking parameters (utm_…, fbclid…) never count.
//   until  0 for always, or the time (ms since 1970) it ends. An ended rule counts nowhere.
(function () {
    'use strict';
    if (globalThis.IFSRules) return;

    // Duration choices offered by the popup, in ms (0 = always).
    const DURATIONS = [
        { ms: 15 * 60000, label: '15 minutes', short: '15 min' },
        { ms: 60 * 60000, label: '1 hour', short: '1 hour' },
        { ms: 24 * 3600000, label: '1 day', short: '1 day' },
        { ms: 7 * 24 * 3600000, label: '1 week', short: '1 week' },
        { ms: 0, label: 'Always', short: 'Always' }
    ];
    // A timed rule can't be set further ahead than this (anything longer should be "always").
    const MAX_DURATION_MS = 31 * 24 * 3600000;

    // Parameters that only say where a visitor came from (utm_…, fbclid…) or where in the page
    // they are (a video's start time t=42s, a results page start=10, cache-busters t=…): never
    // part of which page it is, so a rule made on youtube.com/watch?v=abc&t=42s is just v=abc.
    const TRACKING = /^(utm_.*|fbclid|gclid|gbraid|wbraid|dclid|msclkid|yclid|mc_cid|mc_eid|igshid|igsh|_ga|_gl|si|ref_src|ref_url|t|start|time_continue|pp|feature|ab_channel|start_radio|index)$/i;

    // "https://www.Example.com." -> "example.com"; '' if it isn't a hostname.
    function normalizeHost(hostname) {
        const host = String(hostname || '').toLowerCase()
            .replace(/^\*\./, '').replace(/^www\./, '').replace(/\.$/, '');
        return /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host) || /^\[[0-9a-f:.]+\]$/.test(host) ? host : '';
    }

    function parseUrl(text) {
        try {
            const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'http://' + text);
            return /^https?:$/.test(url.protocol) ? url : null;
        } catch {
            return null;
        }
    }

    // Query without tracking parameters, sorted, so the same page always gives the same text.
    function canonicalQuery(searchParams) {
        const pairs = [];
        for (const [key, value] of searchParams) if (!TRACKING.test(key)) pairs.push([key, value]);
        pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
        return new URLSearchParams(pairs).toString();
    }

    function canonicalPath(pathname) {
        return pathname.length > 1 && pathname.endsWith('/') ? pathname.replace(/\/+$/, '') || '/' : pathname;
    }

    // Any rule text (as stored, or as typed) -> its canonical match, or '' if it isn't one.
    // Stable: normalizeMatch(normalizeMatch(x)) === normalizeMatch(x). Note 'example.com/' is the
    // home page only; the popup turns a typed bare 'example.com/' into the website (fromTyped).
    function normalizeMatch(value) {
        let text = String(value || '').trim();
        if (!text) return '';
        const prefix = text.endsWith('*');
        if (prefix) text = text.slice(0, -1);
        const url = parseUrl(text);
        if (!url) return '';
        const host = normalizeHost(url.hostname);
        if (!host) return '';
        const hasPath = /[/?]/.test(text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/#.*$/, ''));
        if (!hasPath) return prefix ? '' : host;  // 'example.com' (and 'example.com*' is nothing)
        if (prefix) {
            if (url.search) return '';            // 'a.com/watch?v=*' would mean far more than it says
            return url.pathname === '/' ? host : host + url.pathname + '*';
        }
        const query = canonicalQuery(url.searchParams);
        return host + canonicalPath(url.pathname) + (query ? '?' + query : '');
    }

    // What the person typed in the popup: a bare host, or a host with only '/', is the website.
    function fromTyped(value) {
        const text = String(value || '').trim().replace(/[#].*$/, '');
        const url = parseUrl(text.replace(/\*$/, ''));
        if (url && !text.endsWith('*') && url.pathname === '/' && !canonicalQuery(url.searchParams)) {
            return normalizeHost(url.hostname);
        }
        return normalizeMatch(text);
    }

    // The rule that unblocks exactly this page (always a page rule, the home page included).
    function pageMatchFor(href) {
        const url = parseUrl(String(href || ''));
        if (!url) return '';
        const host = normalizeHost(url.hostname);
        if (!host) return '';
        const query = canonicalQuery(url.searchParams);
        return host + canonicalPath(url.pathname) + (query ? '?' + query : '');
    }

    const parsedCache = new Map();
    function parseMatch(match) {
        let parsed = parsedCache.get(match);
        if (parsed) return parsed;
        const slash = match.indexOf('/');
        if (slash < 0) {
            parsed = { kind: 'site', host: match };
        } else {
            const host = match.slice(0, slash);
            let rest = match.slice(slash);
            if (rest.endsWith('*')) {
                parsed = { kind: 'prefix', host, path: rest.slice(0, -1) };
            } else {
                const q = rest.indexOf('?');
                const path = q < 0 ? rest : rest.slice(0, q);
                const params = q < 0 ? [] : [...new URLSearchParams(rest.slice(q + 1))];
                parsed = { kind: 'page', host, path, params };
            }
        }
        if (parsedCache.size > 500) parsedCache.clear();
        parsedCache.set(match, parsed);
        return parsed;
    }

    function kindOf(match) {
        return parseMatch(match).kind;
    }

    // The parts of a page address the rules look at. null if it isn't a web page.
    function pageOf(href) {
        const url = parseUrl(String(href || ''));
        if (!url) return null;
        const host = normalizeHost(url.hostname);
        if (!host) return null;
        return { host, path: canonicalPath(url.pathname), params: url.searchParams };
    }

    function hostCovers(site, host) {
        return host === site || host.endsWith('.' + site);
    }

    // Does `match` cover this page? `page` from pageOf(); with only a host known
    // ({ host, path: null }) just website rules can be decided.
    function covers(match, page) {
        if (!page) return false;
        const rule = parseMatch(match);
        if (rule.kind === 'site') return hostCovers(rule.host, page.host);
        if (page.path === null || rule.host !== page.host) return false;
        if (rule.kind === 'prefix') {
            return page.path.startsWith(rule.path) || (page.path + '/').startsWith(rule.path);
        }
        if (rule.path !== page.path) return false;
        return rule.params.every(([key, value]) => page.params.getAll(key).includes(value));
    }

    function isActive(rule, now = Date.now()) {
        return !!rule && (!rule.until || rule.until > now);
    }

    // Clean list: valid matches only, ended rules dropped, one entry per match (the longer-lasting
    // one), sorted. Accepts old-style strings (permanent websites) as well as { match, until }.
    function normalizeRules(list, now = Date.now()) {
        if (!Array.isArray(list)) return [];
        const byMatch = new Map();
        for (const item of list) {
            const raw = typeof item === 'string' ? { match: item, until: 0 } : item;
            if (!raw || typeof raw !== 'object') continue;
            const match = normalizeMatch(raw.match);
            if (!match) continue;
            let until = Number(raw.until) || 0;
            if (until < 0 || !Number.isFinite(until)) continue;
            if (until && until <= now) continue;                 // ended
            if (until > now + MAX_DURATION_MS) until = now + MAX_DURATION_MS;
            until = Math.round(until);
            const existing = byMatch.get(match);
            if (!existing || outlasts(until, existing.until)) byMatch.set(match, { match, until });
        }
        return [...byMatch.values()].sort((a, b) => (a.match < b.match ? -1 : a.match > b.match ? 1 : 0));
    }

    // Does an `a` expiry last longer than `b`? (0 = always, which outlasts everything.)
    function outlasts(a, b) {
        if (b === 0) return false;
        return a === 0 || a > b;
    }

    // Rules in `next` that unblock more than `current` did: new matches, or a later end.
    // That is what the Mac's password guards; removing or shortening never needs it.
    function widenedRules(current, next) {
        return next.filter(rule => {
            const before = current.find(c => c.match === rule.match);
            return !before || outlasts(rule.until, before.until);
        });
    }

    // Everything that decides a page: active rules covering it. `page` from pageOf().
    function rulesCovering(rules, page, now = Date.now()) {
        return Array.isArray(rules) ? rules.filter(r => isActive(r, now) && covers(r.match, page)) : [];
    }

    // Do any active rules for this host depend on which page it is (page or prefix rules)?
    function hostHasPageRules(rules, host, now = Date.now()) {
        if (!Array.isArray(rules) || !host) return false;
        return rules.some(r => isActive(r, now) && kindOf(r.match) !== 'site' && parseMatch(r.match).host === host);
    }

    // "42 min left", "3 h 10 min left", "until Fri 15:30", "Always".
    function describeUntil(until, now = Date.now()) {
        if (!until) return 'Always';
        const left = until - now;
        if (left <= 0) return 'Ended';
        const minutes = Math.ceil(left / 60000);
        if (minutes < 60) return `${minutes} min left`;
        if (minutes < 24 * 60) {
            const h = Math.floor(minutes / 60), m = minutes % 60;
            return m ? `${h} h ${m} min left` : `${h} h left`;
        }
        const end = new Date(until);
        return 'until ' + end.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    }

    // How a rule reads in a list: { title, kind } where kind is a short description.
    function describeMatch(match) {
        const rule = parseMatch(match);
        if (rule.kind === 'site') return { title: rule.host, kind: 'Website' };
        if (rule.kind === 'prefix') return { title: match, kind: 'Group of pages' };
        return { title: match, kind: rule.path === '/' && !rule.params.length ? 'Home page' : 'Page' };
    }

    globalThis.IFSRules = Object.freeze({
        DURATIONS, MAX_DURATION_MS,
        normalizeHost, normalizeMatch, fromTyped, pageMatchFor, pageOf, kindOf, hostOf: m => parseMatch(m).host,
        covers, hostCovers, isActive, normalizeRules, outlasts, widenedRules, rulesCovering, hostHasPageRules,
        describeUntil, describeMatch
    });
})();
