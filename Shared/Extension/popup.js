// Image Filter Service - Popup Script
// Three screens (main, unblocked websites, pages and pictures, activity), one `state` object,
// one render function per area. The background page owns the real settings; this only shows and
// changes them. What a rule means is in exclusions.js (IFSRules), shared with the background and
// pages. Also the prompt for right-click → Unblock Picture… (unblockPicture): in the toolbar
// popup, or in popup.html?picture=<id> opened in a window of its own (body.picture-window).

(function() {
    'use strict';

    // Every element with an id, by id (el.heroTitle, el['screen-main']…).
    const el = Object.fromEntries(
        Array.from(document.querySelectorAll('[id]'), node => [node.id, node])
    );

    const Rules = globalThis.IFSRules;

    const state = {
        loadFailed: false,
        configLoaded: false,
        isIos: false,            // iPhone/iPad: has an off switch, no password
        enabled: true,           // always true on the Mac
        engineOk: null,          // null until the first check answers
        passwordRequired: false, // true on the Mac
        passwordSet: false,
        exclusions: [],          // [{ match, until }]: unblocked websites, pages, pictures (active ones)
        currentTabId: null,      // the active tab's id
        currentHost: '',         // hostname of the active tab ('' for non-web pages)
        currentUrl: '',          // its address
        currentPage: null,       // Rules.pageOf(currentUrl)
        stats: null,
        update: null,            // what "Check for updates" last said: {phase, version}
        updateBusy: false
    };

    // Focus rings are for keyboard use (see body.keyboard in the CSS): Safari focuses the first
    // control when the popup opens, which would draw a ring on a row nobody touched.
    document.addEventListener('keydown', () => document.body.classList.add('keyboard'), { once: true });

    // --- Small helpers ------------------------------------------------------------

    // Only write text that changed: the status card is a live region, and rewriting the same
    // text on every 10 s check can make a screen reader announce it again.
    function setText(node, text) {
        if (node.textContent !== text) node.textContent = text;
    }

    let toastTimer = null;
    function toast(text, kind = 'success') {
        clearTimeout(toastTimer);
        el.toast.hidden = true;
        void el.toast.offsetWidth;  // restart the entrance animation if one is already showing
        el.toast.textContent = text;
        el.toast.dataset.kind = kind;
        el.toast.hidden = false;
        toastTimer = setTimeout(() => { el.toast.hidden = true; }, kind === 'error' ? 5000 : 2800);
    }

    function setFormError(node, message) {
        node.textContent = message || '';
        node.hidden = !message;
    }

    // --- Screens ------------------------------------------------------------------

    const screens = {
        main: el['screen-main'],
        excluded: el['screen-excluded'],
        activity: el['screen-activity']
    };
    let opener = null;  // the row that opened the current sub-screen, so Back can return focus to it

    // Slides the screen in (from the right going forward, from the left going back). The
    // animation class comes off when it ends so its compositing hints don't linger. Only this
    // screen's own end counts (animations inside it bubble an animationend too), and a timer
    // backs it up because with Reduce Motion there is no animation and so no animationend.
    let slideCount = 0;
    function showScreen(name, direction = 'forward') {
        for (const [key, node] of Object.entries(screens)) node.hidden = key !== name;
        const screen = screens[name];
        const slide = direction === 'back' ? 'slide-back' : 'slide-forward';
        const id = String(++slideCount);
        screen.classList.remove('slide-forward', 'slide-back');
        void screen.offsetWidth;  // lets the animation restart if it was still running
        screen.classList.add(slide);
        screen.dataset.slide = id;
        const clear = () => {
            clearTimeout(timer);
            screen.removeEventListener('animationend', onEnd);
            if (screen.dataset.slide === id) screen.classList.remove(slide);  // not a newer slide's
        };
        const onEnd = event => { if (event.target === screen) clear(); };
        const timer = setTimeout(clear, 400);
        screen.addEventListener('animationend', onEnd);
        const title = screen.querySelector('[data-title]');
        if (title) title.focus({ preventScroll: true });
        if (name === 'activity') loadStats();
    }

    function goTo(name, trigger) {
        opener = trigger;
        showScreen(name, 'forward');
    }

    function goBack() {
        showScreen('main', 'back');
        if (opener) opener.focus({ preventScroll: true });
    }

    el.goExcluded.addEventListener('click', () => goTo('excluded', el.goExcluded));
    el.goActivity.addEventListener('click', () => goTo('activity', el.goActivity));
    document.querySelectorAll('[data-back]').forEach(button => button.addEventListener('click', goBack));

    // --- Prompt (password / choices / confirmation) --------------------------------
    // On the Mac, unblocking a website or page needs a password. The background checks it (this
    // popup only collects it): see background.js. openDialog() resolves true once `submit`
    // reports success, false if the person cancels. With no `fields` it is a plain confirmation.
    // A field is a password box, or with `options` a row of choices (radio buttons) whose
    // `describe(value)` line under it says what the chosen one means.

    function describeError(response) {
        switch (response && response.error) {
            case 'wrong-password': return 'Wrong password';
            case 'locked': {
                const minutes = Math.max(1, Math.ceil((response.retryAfterMs || 0) / 60000));
                return `Too many wrong attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
            }
            case 'no-password': return 'Set a password first';
            case 'too-short': return `Use at least ${response.minLength || 6} characters`;
            case 'unavailable': return 'The password could not be saved. Try again.';
            default: return 'Could not save';
        }
    }

    function openDialog({ title, text, fields = [], confirmLabel, danger, noCancel, submit }) {
        return new Promise(resolve => {
            const returnFocusTo = document.activeElement;
            el.dialogTitle.textContent = title;
            el.dialogText.textContent = text || '';
            el.dialogText.hidden = !text;
            el.dialogCancel.hidden = !!noCancel;  // a message with only OK
            el.dialogOk.textContent = confirmLabel || 'OK';
            el.dialogOk.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
            setFormError(el.dialogError, '');
            el.dialogFields.textContent = '';

            const inputs = fields.map(field => {
                if (field.options) return addChoiceField(field);
                const { key, label, hint, isNew } = field;
                const group = document.createElement('div');
                group.className = 'form-group';
                const input = document.createElement('input');
                input.type = 'password';
                input.id = 'dialog-' + key;
                input.autocomplete = isNew ? 'new-password' : 'off';
                input.setAttribute('autocapitalize', 'off');
                input.setAttribute('autocorrect', 'off');
                const labelEl = document.createElement('label');
                labelEl.htmlFor = input.id;
                labelEl.textContent = label;
                group.append(labelEl, input);
                if (hint) {
                    const hintEl = document.createElement('p');
                    hintEl.className = 'field-hint';
                    hintEl.id = input.id + '-hint';
                    hintEl.textContent = hint;
                    input.setAttribute('aria-describedby', hintEl.id);
                    group.appendChild(hintEl);
                }
                el.dialogFields.appendChild(group);
                return { key, input, value: () => input.value };
            });
            const passwords = inputs.filter(entry => entry.input);

            el.app.inert = true;  // nothing behind the prompt can be reached while it is open
            el.dialog.hidden = false;
            // The choices start on sensible defaults: the password is what needs typing.
            (passwords.length ? passwords[0].input
                : inputs.length ? inputs[0].focusTarget() : el.dialogOk).focus();

            const close = result => {
                el.dialog.hidden = true;
                el.app.inert = false;
                el.dialogFields.textContent = '';  // drop what was typed
                el.dialogForm.onsubmit = null;
                el.dialogCancel.onclick = null;
                document.removeEventListener('keydown', onKey);
                if (returnFocusTo && returnFocusTo.isConnected) returnFocusTo.focus({ preventScroll: true });
                resolve(result);
            };
            const onKey = event => { if (event.key === 'Escape') close(false); };
            document.addEventListener('keydown', onKey);
            el.dialogCancel.onclick = () => close(false);

            el.dialogForm.onsubmit = async event => {
                event.preventDefault();
                const values = Object.fromEntries(inputs.map(({ key, value }) => [key, value()]));
                el.dialogOk.disabled = true;
                try {
                    const result = await submit(values);
                    if (result.ok) {
                        close(true);
                        return;
                    }
                    setFormError(el.dialogError, result.error);
                    passwords.forEach(({ input }) => { input.value = ''; });
                    if (passwords.length) passwords[0].input.focus();
                } catch (error) {
                    console.error('Dialog failed:', error);
                    setFormError(el.dialogError, 'Something went wrong. Try again.');
                } finally {
                    el.dialogOk.disabled = false;
                }
            };
        });
    }

    // A row of choices: radio buttons drawn as buttons, one always chosen.
    let choiceCount = 0;
    function addChoiceField({ key, label, options, value, describe }) {
        const group = document.createElement('fieldset');
        group.className = 'form-group choice';
        const legend = document.createElement('legend');
        legend.textContent = label;
        const row = document.createElement('div');
        row.className = 'choices';
        row.dataset.count = String(options.length);
        const name = 'dialog-' + key + '-' + (++choiceCount);
        const radios = options.map(option => {
            const item = document.createElement('label');
            item.className = 'choice-item';
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = name;
            radio.value = option.value;
            radio.checked = option.value === value;
            const text = document.createElement('span');
            text.textContent = option.label;
            item.append(radio, text);
            row.appendChild(item);
            return radio;
        });
        if (!radios.some(radio => radio.checked)) radios[0].checked = true;
        group.append(legend, row);
        let detail = null;
        const current = () => (radios.find(radio => radio.checked) || radios[0]).value;
        if (describe) {
            detail = document.createElement('p');
            detail.className = 'field-hint choice-detail';
            detail.id = name + '-detail';
            group.setAttribute('aria-describedby', detail.id);
            group.appendChild(detail);
            const update = () => { detail.textContent = describe(current()); };
            radios.forEach(radio => radio.addEventListener('change', update));
            update();
        }
        el.dialogFields.appendChild(group);
        return { key, value: current, focusTarget: () => radios.find(radio => radio.checked) || radios[0] };
    }

    // Create or change the exclusion password. Resolves with the new password once it is
    // saved (so the caller can use it straight away), or null if cancelled.
    async function openPasswordDialog(intro) {
        const changing = state.passwordSet;
        let saved = null;
        const ok = await openDialog({
            title: changing ? 'Change password' : 'Set a password',
            text: intro || (changing ? '' : 'You’ll need this password to unblock a website, page or picture.'),
            fields: [
                ...(changing ? [{ key: 'current', label: 'Current password' }] : []),
                { key: 'password', label: 'New password', hint: 'At least 6 characters', isNew: true },
                { key: 'repeat', label: 'Repeat new password', isNew: true }
            ],
            confirmLabel: 'Save',
            submit: async ({ current, password, repeat }) => {
                if (password !== repeat) return { ok: false, error: 'The passwords don’t match' };
                const response = await browser.runtime.sendMessage({
                    action: 'setPassword', currentPassword: current, password
                });
                if (response && response.success) {
                    saved = password;
                    return { ok: true };
                }
                return { ok: false, error: describeError(response) };
            }
        });
        if (!ok) return null;
        state.passwordSet = true;
        renderPassword();
        toast('Password saved');
        return saved;
    }

    el.passwordButton.addEventListener('click', () => { openPasswordDialog(); });

    // --- Unblocked websites and pages ---------------------------------------------

    // Saves the whole list. Returns the background's answer; `success === false` means it
    // refused (wrong password…) and nothing changed.
    async function saveRules(list, password) {
        const response = await browser.runtime.sendMessage({
            action: 'updateConfig', exclusions: list, password: password
        });
        if (response && Array.isArray(response.exclusions)) state.exclusions = response.exclusions;
        else if (!response || response.success !== false) state.exclusions = Rules.normalizeRules(list);
        renderExcluded();
        renderSite();
        return response || { success: true };
    }

    // Unblocking more (a new website or page, or longer): asks for the password first on the
    // Mac, and on the very first use there makes one on the spot and uses it. Resolves true if
    // `list` was saved. (iPhone/iPad have no password: it saves straight away.)
    async function saveUnblockWithPassword(list) {
        if (!state.passwordRequired) {
            await saveRules(list);
            return true;
        }
        if (!state.passwordSet) {
            const password = await openPasswordDialog(FIRST_PASSWORD);
            if (password === null) return false;
            const response = await saveRules(list, password);
            if (response.success === false) {
                toast(describeError(response), 'error');
                return false;
            }
            return true;
        }
        return openDialog({
            title: 'Password needed',
            text: 'Enter the password to unblock this.',
            fields: [{ key: 'password', label: 'Password' }],
            confirmLabel: 'Unblock',
            submit: async ({ password }) => {
                const response = await saveRules(list, password);
                return response.success === false
                    ? { ok: false, error: describeError(response) }
                    : { ok: true };
            }
        });
    }

    const FIRST_PASSWORD = 'Set a password first. You’ll need it whenever you unblock a website, page or picture.';

    // " for 1 hour", or '' for always.
    function forHowLong(ms) {
        const choice = Rules.DURATIONS.find(d => d.ms === ms);
        return ms && choice ? ' for ' + choice.label.toLowerCase() : '';
    }
    function untilFor(ms) {
        return ms ? Date.now() + ms : 0;
    }

    // "Filter this page" switched off: what (this page or the whole website) and for how long,
    // plus the password on the Mac, in one prompt. It always starts on the narrowest useful
    // choice (this page, 1 hour), never on whatever was picked last time.
    async function unblockCurrent() {
        const site = Rules.normalizeHost(state.currentHost);
        const pageMatch = Rules.pageMatchFor(state.currentUrl);
        if (!site) return false;
        let password;  // undefined: asked in the prompt (or not needed)
        if (state.passwordRequired && !state.passwordSet) {
            password = await openPasswordDialog(FIRST_PASSWORD);
            if (password === null) return false;
        }
        const scopes = [
            ...(pageMatch ? [{ value: 'page', label: 'This page' }] : []),
            { value: 'site', label: 'Whole website' }
        ];
        const describeScope = value => value === 'site'
            ? `All of ${site}, its subdomains too`
            : Rules.describeMatch(pageMatch).kind === 'Home page'
                ? `Only the home page of ${site}`
                : pageMatch;
        let saved = null;
        const ok = await openDialog({
            title: 'Stop filtering',
            fields: [
                { key: 'scope', label: 'Unblock', options: scopes,
                  value: 'page', describe: describeScope },
                { key: 'duration', label: 'For how long',
                  options: Rules.DURATIONS.map(d => ({ value: String(d.ms), label: d.short })),
                  value: String(60 * 60000) },
                ...(state.passwordRequired && password === undefined ? [{ key: 'password', label: 'Password' }] : [])
            ],
            confirmLabel: 'Unblock',
            submit: async values => {
                const match = values.scope === 'site' || !pageMatch ? site : pageMatch;
                const ms = Number(values.duration) || 0;
                const rule = { match, until: untilFor(ms) };
                const list = [...state.exclusions.filter(r => r.match !== match), rule];
                const response = await saveRules(list, password === undefined ? values.password : password);
                if (response.success === false) return { ok: false, error: describeError(response) };
                saved = { site: match === site, ms };
                return { ok: true };
            }
        });
        if (ok && saved) {
            toast(`${saved.site ? site : 'This page'} won’t be filtered${forHowLong(saved.ms)}`);
        }
        return ok;
    }

    // Right-click → Unblock Picture… (background.js): how long, plus the password on the Mac.
    // `details` is what the right-clicked page said: { found, filtered, unblocked, urls, from… }.
    // The picture is unblocked by its address (and the other sizes the page offered), wherever it
    // appears. Like the page prompt it starts on 1 hour. Resolves true if a rule was saved.
    async function unblockPicture(details) {
        const tell = text => openDialog({
            title: 'Unblock picture', text, confirmLabel: 'OK', noCancel: true,
            submit: async () => ({ ok: true })
        }).then(() => false);
        if (!details.found) {
            return tell(details.notFiltered ? 'Pictures on this page aren’t filtered.'
                : details.noAnswer ? 'This page didn’t answer. Reload it and try again.'
                : 'There’s no greyed picture there. Right-click the picture itself.');
        }
        const sample = Rules.imageRuleFor(details.urls, 0, details.from);
        if (!sample) {
            return tell('This picture is built into the page and has no address of its own, so it can’t be unblocked by itself.');
        }
        const existing = state.exclusions.find(rule => rule.match === sample.match);
        if (!details.filtered) {
            if (details.unblocked || existing) {
                return tell(existing && existing.until
                    ? `This picture is already unblocked (${Rules.describeUntil(existing.until)}).`
                    : 'This picture is already unblocked.');
            }
            return tell('This picture isn’t greyed, so there’s nothing to unblock.');
        }
        let password;  // undefined: asked in the prompt (or not needed)
        if (state.passwordRequired && !state.passwordSet) {
            password = await openPasswordDialog(FIRST_PASSWORD);
            if (password === null) return false;
        }
        const name = Rules.describeRule(sample).title;
        const host = Rules.hostOf(sample.match);
        let savedMs = null;
        const ok = await openDialog({
            title: 'Unblock picture',
            text: name === host
                ? `This picture from ${host} will be shown as it is, on any page.`
                : `“${name}” from ${host} will be shown as it is, on any page.`,
            fields: [
                { key: 'duration', label: 'For how long',
                  options: Rules.DURATIONS.map(d => ({ value: String(d.ms), label: d.short })),
                  value: String(60 * 60000) },
                ...(state.passwordRequired && password === undefined ? [{ key: 'password', label: 'Password' }] : [])
            ],
            confirmLabel: 'Unblock',
            submit: async values => {
                const ms = Number(values.duration) || 0;
                const rule = Rules.imageRuleFor(details.urls, untilFor(ms), details.from);
                const list = [...state.exclusions.filter(r => r.match !== rule.match), rule];
                const response = await saveRules(list, password === undefined ? values.password : password);
                if (response.success === false) return { ok: false, error: describeError(response) };
                savedMs = ms;
                return { ok: true };
            }
        });
        if (ok && savedMs !== null) toast(`The picture won’t be filtered${forHowLong(savedMs)}`);
        return ok && savedMs !== null;
    }

    // A right-click request waiting for this popup (opened by Unblock Picture…, or by the person
    // within two minutes of it): only for the tab it came from.
    async function takePictureRequest(id) {
        try {
            return await browser.runtime.sendMessage(
                id ? { action: 'takePictureRequest', id } : { action: 'takePictureRequest', tabId: state.currentTabId });
        } catch (error) {
            console.error('Error reading the picture request:', error);
            return null;
        }
    }

    el.siteToggle.addEventListener('change', async function() {
        const host = Rules.normalizeHost(state.currentHost);
        try {
            if (this.checked) {
                // Filtering back on removes every rule that unblocks this page (its website, a
                // parent domain, a group of pages), so the switch always does what it says.
                // No password: it's stricter.
                const covering = Rules.rulesCovering(state.exclusions, state.currentPage);
                await saveRules(state.exclusions.filter(rule => !covering.includes(rule)));
                toast(covering.some(rule => Rules.kindOf(rule.match) === 'site')
                    ? `Filtering ${host} again` : 'Filtering this page again');
            } else {
                // Stay "on" until the unblock is really saved (the prompt may be cancelled or
                // refused), instead of flipping off and back.
                this.checked = true;
                await unblockCurrent();
            }
        } catch (error) {
            console.error('Error updating unblocked pages:', error);
            toast('Could not save', 'error');
        }
        renderSite();  // puts the switch back to "on" if it was cancelled or refused
    });

    el.excludeDuration.textContent = '';
    for (const d of Rules.DURATIONS) {
        const option = document.createElement('option');
        option.value = String(d.ms);
        option.textContent = d.short;
        el.excludeDuration.appendChild(option);
    }
    el.excludeDuration.value = '0';

    el.excludeInput.addEventListener('input', () => setFormError(el.excludeError, ''));

    el.excludeForm.addEventListener('submit', async function(event) {
        event.preventDefault();
        const match = Rules.fromTyped(el.excludeInput.value);
        if (!match) {
            setFormError(el.excludeError, 'Enter a website such as example.com, or a page’s address');
            return;
        }
        const ms = Number(el.excludeDuration.value) || 0;
        const rule = { match, until: untilFor(ms) };
        const same = state.exclusions.find(r => r.match === match);
        if (same && !Rules.outlasts(rule.until, same.until)) {
            setFormError(el.excludeError, same.until
                ? `Already unblocked (${Rules.describeUntil(same.until)})`
                : 'Already unblocked');
            return;
        }
        const coveredBy = state.exclusions.find(r => !r.until && r.match !== match &&
            Rules.kindOf(r.match) === 'site' && Rules.hostCovers(r.match, Rules.hostOf(match)));
        if (coveredBy) {
            setFormError(el.excludeError, `Already covered by ${coveredBy.match}`);
            return;
        }
        setFormError(el.excludeError, '');
        try {
            if (await saveUnblockWithPassword([...state.exclusions.filter(r => r.match !== match), rule])) {
                el.excludeInput.value = '';
                toast(`${Rules.describeMatch(match).title} won’t be filtered${forHowLong(ms)}`);
            }
        } catch (error) {
            console.error('Error unblocking:', error);
            setFormError(el.excludeError, 'Could not save');
        }
    });

    // --- Rendering ----------------------------------------------------------------

    function renderHero() {
        let heroState, title, detail = '';
        if (state.loadFailed) {
            heroState = 'error';
            title = 'Couldn’t load settings';
            detail = 'Close this window and open it again.';
        } else if (!state.configLoaded) {
            heroState = 'checking';
            title = 'Checking…';
        } else if (state.isIos && !state.enabled) {
            heroState = 'off';
            title = 'Filtering is off';
            detail = 'Pictures are shown without filtering.';
        } else if (state.engineOk === null) {
            heroState = 'checking';
            title = 'Checking the filter…';
        } else if (!state.engineOk) {
            heroState = 'error';
            title = 'Filter not running';
            detail = 'The filter couldn’t start. Pictures stay hidden until it does.';
        } else {
            heroState = 'on';
            title = 'Filtering is on';
            detail = state.isIos ? 'Running on this device' : 'Always on · local filter connected';
        }
        el.hero.dataset.state = heroState;
        setText(el.heroTitle, title);
        setText(el.heroDetail, detail);

        // The off switch is iPhone/iPad only; on the Mac filtering is always on.
        el.enableSwitch.hidden = !state.isIos || !state.configLoaded;
        el.enableToggle.checked = state.enabled;
    }

    // The rule that says most about why this page isn't filtered: always before timed, then the
    // one that lasts longest.
    function strongestRule(rules) {
        return rules.slice().sort((a, b) => (Rules.outlasts(a.until, b.until) ? -1 : Rules.outlasts(b.until, a.until) ? 1 : 0))[0];
    }

    function describeCovering(rules, host) {
        const rule = strongestRule(rules);
        const until = rule.until ? Rules.describeUntil(rule.until) : 'always';
        const kind = Rules.kindOf(rule.match);
        if (kind === 'site') {
            return rule.match === Rules.normalizeHost(host)
                ? `Website unblocked · ${until}`
                : `Unblocked via ${rule.match} · ${until}`;
        }
        if (kind === 'prefix') return `Unblocked via ${rule.match} · ${until}`;
        return `Page unblocked · ${until}`;
    }

    function renderSite() {
        const host = state.currentHost;
        el.siteCard.dataset.empty = host ? 'false' : 'true';
        el.siteSwitch.hidden = !host;
        if (!host) {
            delete el.siteCard.dataset.filtered;
            el.siteHost.textContent = 'No website open';
            el.siteState.textContent = 'Open a website to choose whether its pictures are filtered.';
            return;
        }
        const covering = Rules.rulesCovering(state.exclusions, state.currentPage);
        const filtered = covering.length === 0;
        const first = host.replace(/^www\./, '').charAt(0);
        el.siteLetter.textContent = /[a-z0-9]/i.test(first) ? first : '•';
        el.siteCard.dataset.filtered = filtered ? 'true' : 'false';
        el.siteToggle.checked = filtered;
        el.siteHost.textContent = host;
        setText(el.siteState, filtered ? 'This page is filtered' : describeCovering(covering, host));
    }

    function renderExcluded() {
        const rules = state.exclusions.filter(rule => Rules.isActive(rule));
        el.excludedCount.textContent = rules.length ? String(rules.length) : 'None';

        // Rebuilt only when something shown changed (the time left is refreshed every 15 s, and
        // rebuilding would drop keyboard focus from a Remove button).
        const rows = rules.map(rule => {
            const { title, kind } = Rules.describeRule(rule);
            return {
                rule, title,
                sub: `${kind} · ${Rules.describeUntil(rule.until)}`,
                here: !!state.currentPage && Rules.covers(rule.match, state.currentPage)
            };
        });
        const key = JSON.stringify(rows.map(({ title, sub, here }) => [title, sub, here]));
        if (key === el.excludedList.dataset.key) return;
        el.excludedList.dataset.key = key;

        el.excludedList.textContent = '';
        for (const { rule, title: titleText, sub: subText, here } of rows) {
            const li = document.createElement('li');
            li.className = 'row';
            const name = document.createElement('span');
            name.className = 'row-text';
            const title = document.createElement('span');
            title.className = 'row-title';
            title.textContent = titleText;
            const sub = document.createElement('span');
            sub.className = 'row-sub';
            sub.textContent = subText;
            name.append(title, sub);
            li.appendChild(name);
            if (here) {
                const pill = document.createElement('span');
                pill.className = 'pill';
                pill.textContent = Rules.kindOf(rule.match) === 'site' ? 'This site' : 'This page';
                li.appendChild(pill);
            }
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'btn btn-quiet';
            remove.textContent = 'Remove';
            remove.setAttribute('aria-label', 'Remove ' + titleText + ' and filter it again');
            remove.addEventListener('click', async () => {
                try {
                    await saveRules(state.exclusions.filter(r => r.match !== rule.match));
                    toast(`Filtering ${titleText} again`);
                } catch (error) {
                    console.error('Error removing an unblocked page:', error);
                    toast('Could not save', 'error');
                }
            });
            li.appendChild(remove);
            el.excludedList.appendChild(li);
        }
        el.excludedList.hidden = rules.length === 0;
        el.excludedEmpty.hidden = rules.length > 0;
    }

    function renderPassword() {
        el.pictureHint.hidden = state.isIos || !state.configLoaded;  // no right-click menu on iPhone/iPad
        el.passwordCard.hidden = !state.passwordRequired;
        if (!state.passwordRequired) return;
        el.passwordCard.dataset.set = state.passwordSet ? 'true' : 'false';
        el.passwordTitle.textContent = state.passwordSet ? 'Password' : 'Set a password';
        el.passwordState.textContent = state.passwordSet
            ? 'Needed to unblock a website, page or picture'
            : 'Required before you can unblock anything';
        el.passwordButton.textContent = state.passwordSet ? 'Change' : 'Set password';
    }

    function renderStats() {
        const stats = state.stats || {};
        el.statProcessed.textContent = stats.processed || 0;
        el.statFiltered.textContent = stats.filtered || 0;
        el.statCached.textContent = stats.cached || 0;
        el.statFailed.textContent = stats.failed || 0;
        el.statFailed.dataset.alert = stats.failed > 0 ? 'true' : 'false';
        el.activityCount.textContent = stats.filtered ? `${stats.filtered} filtered` : '';

        const rows = [['Filter', 'On this device' + (stats.delegate ? ` (${stats.delegate})` : '')]];
        if (stats.processed && stats.avgMs) rows.push(['Speed', `${Math.round(stats.avgMs)} ms per picture`]);
        if (stats.engineLoadMs) rows.push(['Started in', `${stats.engineLoadMs} ms`]);
        const factsKey = JSON.stringify(rows);
        if (factsKey !== el.facts.dataset.key) {  // rebuild only when it changed (polled every 5 s)
            el.facts.dataset.key = factsKey;
            el.facts.textContent = '';
            for (const [name, value] of rows) {
                const row = document.createElement('div');
                const dt = document.createElement('dt');
                dt.textContent = name;
                const dd = document.createElement('dd');
                dd.textContent = value;
                row.append(dt, dd);
                el.facts.appendChild(row);
            }
        }
        el.facts.hidden = false;
    }

    function describeUpdate({ phase, version }) {
        switch (phase) {
            case 'checking': return 'Checking…';
            case 'downloading': return `Downloading version ${version}…`;
            case 'up-to-date': return 'You have the latest version';
            case 'ready': return `Quit Safari to install version ${version}`;
            case 'blocked': return `Version ${version} couldn’t be installed`;
            case 'no-updater': return 'The updater isn’t running';
            default: return 'Couldn’t check. Try again later.';
        }
    }

    function renderUpdate() {
        el.checkUpdate.hidden = !state.configLoaded || state.isIos;
        // Not `disabled`: that would drop keyboard focus (checkForUpdates ignores a second press).
        el.checkUpdate.setAttribute('aria-disabled', String(state.updateBusy));
        el.updateState.hidden = !state.update;
        if (!state.update) return;
        el.checkUpdate.dataset.phase = state.update.phase;
        setText(el.updateState, describeUpdate(state.update));
    }

    function renderAll() {
        renderHero();
        renderSite();
        renderExcluded();
        renderPassword();
        renderUpdate();
        renderStats();
    }

    // --- Loading ------------------------------------------------------------------

    async function loadCurrentSite() {
        try {
            const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
            state.currentTabId = tab && tab.id !== undefined ? tab.id : null;
            const url = tab && tab.url ? new URL(tab.url) : null;
            const web = url && /^https?:$/.test(url.protocol);
            state.currentHost = web ? url.hostname.toLowerCase() : '';
            state.currentUrl = web ? url.href : '';
        } catch {
            state.currentHost = '';
            state.currentUrl = '';
        }
        state.currentPage = state.currentUrl ? Rules.pageOf(state.currentUrl) : null;
    }

    async function loadConfig() {
        try {
            const config = await browser.runtime.sendMessage({ action: 'getConfig' });
            if (!config) throw new Error('No answer from the background page');
            state.isIos = config.platform === 'ios';
            state.enabled = state.isIos ? config.isEnabled !== false : true;
            state.passwordRequired = !!config.passwordRequired;
            state.passwordSet = !!config.passwordSet;
            state.exclusions = Rules.normalizeRules(config.exclusions);
            state.configLoaded = true;
        } catch (error) {
            console.error('Error loading config:', error);
            state.loadFailed = true;
        }
    }

    async function loadStats() {
        try {
            const stats = await browser.runtime.sendMessage({ action: 'getStats' });
            if (stats) {
                state.stats = stats;
                renderStats();
            }
        } catch (error) {
            console.error('Error loading stats:', error);
        }
    }

    // Can the filter run? (This loads the engine, so it is skipped while filtering is switched
    // off on iPhone.)
    async function checkEngine() {
        if (!state.configLoaded || (state.isIos && !state.enabled)) return;
        try {
            const result = await browser.runtime.sendMessage({ action: 'checkFilter' });
            state.engineOk = !!(result && result.connected);
        } catch (error) {
            console.error('Error checking the filter:', error);
            state.engineOk = false;
        }
        renderHero();
    }

    // --- Updates (Mac) ------------------------------------------------------------
    // The app's background watcher checks, downloads and installs (installing only while Safari
    // is closed). The button asks it to check now; its progress is then read until it has an
    // answer. Closing the popup stops the reading, not the check.
    const UPDATE_POLL_MS = 700;
    const UPDATE_ANSWER_MS = 5000;           // no new status by then: nothing is listening
    const UPDATE_WAIT_MS = 15 * 60 * 1000;   // the updater gives a download this long

    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

    function showUpdate(phase, version = '') {
        state.update = { phase, version };
        renderUpdate();
    }

    async function checkForUpdates() {
        if (state.updateBusy) return;
        state.updateBusy = true;
        showUpdate('checking');
        try {
            const asked = await browser.runtime.sendMessage({ action: 'checkForUpdates' });
            if (!asked || !asked.ok) throw new Error('The request was not delivered');
            const started = Date.now();
            let answered = false;
            while (Date.now() - started < UPDATE_WAIT_MS) {
                await pause(UPDATE_POLL_MS);
                const status = await browser.runtime.sendMessage({ action: 'updateStatus' });
                if (!status || !status.ok) throw new Error('No status');
                // The same number as before asking is old news; `none` is nobody there.
                answered = answered || (status.phase !== 'none' && status.sequence !== asked.sequence);
                if (!answered) {
                    if (Date.now() - started >= UPDATE_ANSWER_MS) return showUpdate('no-updater');
                    continue;
                }
                if (status.phase === 'none') return showUpdate('no-updater');  // it went away
                if (status.phase === 'idle') continue;
                showUpdate(status.phase, status.version);
                if (status.phase !== 'checking' && status.phase !== 'downloading') return;
            }
            showUpdate('failed');
        } catch (error) {
            console.error('Error checking for updates:', error);
            showUpdate('failed');
        } finally {
            state.updateBusy = false;
            renderUpdate();
        }
    }

    el.checkUpdate.addEventListener('click', checkForUpdates);

    // --- Remaining controls -------------------------------------------------------

    el.enableToggle.addEventListener('change', async function() {
        const enabled = this.checked;
        try {
            await browser.runtime.sendMessage({ action: 'updateConfig', isEnabled: enabled });
            state.enabled = enabled;
            if (enabled) {
                state.engineOk = null;
                checkEngine();
            }
        } catch (error) {
            console.error('Error toggling service:', error);
            toast('Could not change filtering', 'error');
        }
        renderHero();
    });

    el.clearCache.addEventListener('click', async function() {
        const cleared = await openDialog({
            title: 'Clear the cache?',
            text: 'Pictures that were already checked will be checked again the next time they appear.',
            confirmLabel: 'Clear cache',
            danger: true,
            submit: async () => {
                await browser.runtime.sendMessage({ action: 'clearCache' });
                return { ok: true };
            }
        });
        if (cleared) {
            await loadStats();
            toast('Cache cleared');
        }
    });

    // The body stays blank (body.loading in the CSS) until the first answers are in, so the
    // popup opens already showing the real state instead of placeholders ("Checking…",
    // "None", "No website open") that change a moment later. Half a second at most: if the
    // background is slow, show what there is.
    let revealTimer = null;
    function reveal() {
        clearTimeout(revealTimer);
        if (!document.body.classList.contains('loading')) return;
        const body = screens.main.querySelector('.screen-body');
        body.classList.add('reveal');
        const clear = () => {
            clearTimeout(timer);
            body.removeEventListener('animationend', onEnd);
            body.classList.remove('reveal');
        };
        const onEnd = event => { if (event.target === body) clear(); };
        const timer = setTimeout(clear, 300);  // also covers Reduce Motion (no animationend)
        body.addEventListener('animationend', onEnd);
        document.body.classList.remove('loading');
    }

    // popup.html?picture=<id>: the Unblock Picture prompt in a window of its own (Safari didn't
    // open the toolbar popup for it). Only the prompt; the window closes when it's done.
    async function initializePictureWindow(id) {
        document.body.classList.remove('loading');
        document.body.classList.add('picture-window');
        el.app.hidden = true;
        document.title = 'Unblock picture';
        await loadConfig();
        const details = await takePictureRequest(id);
        try {
            if (!details) {
                await openDialog({
                    title: 'Unblock picture',
                    text: 'This request has expired. Right-click the picture again.',
                    confirmLabel: 'OK', noCancel: true, submit: async () => ({ ok: true })
                });
            } else if (state.loadFailed) {
                await openDialog({
                    title: 'Unblock picture', text: 'The extension didn’t answer. Try again.',
                    confirmLabel: 'OK', noCancel: true, submit: async () => ({ ok: true })
                });
            } else {
                await unblockPicture(details);
            }
        } finally {
            browser.runtime.sendMessage({ action: 'pictureRequestDone', id }).catch(() => {});
            setTimeout(() => window.close(), 300);  // if the background couldn't close it
        }
    }

    async function initialize() {
        el.extensionVersion.textContent = 'v' + browser.runtime.getManifest().version;
        const pictureId = new URLSearchParams(location.search).get('picture');
        if (pictureId) return initializePictureWindow(pictureId);
        revealTimer = setTimeout(reveal, 500);
        renderAll();
        const configLoaded = loadConfig();
        await loadCurrentSite();
        // Taken at once: the background opens a window instead if no popup takes it soon.
        const pictureRequest = state.currentTabId !== null ? takePictureRequest() : Promise.resolve(null);
        await configLoaded;
        renderAll();
        const details = await pictureRequest;
        if (details && state.configLoaded) {
            reveal();
            unblockPicture(details).catch(error => console.error('Unblock picture failed:', error));
        }
        await Promise.all([loadStats(), checkEngine()]);
        reveal();

        // Keep the numbers and the status fresh while the popup is open.
        setInterval(() => { if (!document.hidden) loadStats(); }, 5000);
        setInterval(() => { if (!document.hidden) checkEngine(); }, 10000);
        // Time left on unblocked pages; ended ones drop off.
        setInterval(() => {
            if (document.hidden) return;
            state.exclusions = Rules.normalizeRules(state.exclusions);
            renderSite();
            renderExcluded();
        }, 15000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize);
    } else {
        initialize();
    }

})();
