const EchoTraceBilling = (() => {
    const byId = (id) => document.getElementById('billing-' + id);
    const integer = new Intl.NumberFormat('en-PH');
    const calendar = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    const labels = {
        screenshot_ocr: 'Screenshot OCR', file_import: 'Review file import',
        rag_query: 'RAG Copilot queries', marketplace_retrieval: 'Marketplace review retrieval'
    };
    const statuses = {
        pending: 'Pending review', approved: 'Approved', rejected: 'Rejected', expired: 'Expired',
        scheduled: 'Scheduled', applied: 'Applied', cancelled: 'Cancelled'
    };
    const changeTypes = { subscribe: 'New subscription', renew: 'Renewal', upgrade: 'Upgrade', downgrade: 'Downgrade', cancel: 'Cancellation' };
    const statusColors = {
        pending: 'bg-amber-500/15 text-amber-200', approved: 'bg-emerald-500/15 text-emerald-200',
        scheduled: 'bg-cyan-500/15 text-cyan-200', rejected: 'bg-rose-500/15 text-rose-200'
    };
    const quiet = 'text-gray-300';
    const buttonStyle = 'min-h-11 rounded-lg border border-slate-600 px-3 font-semibold text-white hover:bg-slate-800 disabled:opacity-50';
    let bound = false;
    let active = false;
    let owner = null;
    let revision = 0;
    let expiryTimer;
    let state = emptyState();

    function emptyState() {
        return {
            loading: false, quoteBusy: false, submitting: false, paging: false, cancelling: false,
            catalog: null, subscription: null, payments: [], more: false, planId: '', quote: null
        };
    }

    const el = (tag, text, classes = '') => {
        const node = document.createElement(tag);
        if (classes) node.className = classes;
        if (text != null) node.textContent = text;
        return node;
    };
    const idOf = (value) => (typeof value !== 'number' || Number.isSafeInteger(value))
        && /^[1-9]\d*$/.test(String(value)) ? String(value) : '';
    const currentOwner = () => EchoTraceAuth.isAuthenticated() ? idOf(EchoTraceAuth.getUser()?.id) : '';
    const isCurrent = (version) => version === revision && !!owner && owner === currentOwner();
    const show = (id, visible) => byId(id).classList.toggle('hidden', !visible);

    function setNotice(id, message = '') {
        byId(id).textContent = message;
        show(id, Boolean(message));
    }

    function describe(error) {
        return error?.status === 401 ? 'Your session expired. Sign in again to continue.'
            : error?.message || 'Billing is temporarily unavailable. Please try again.';
    }

    function dateValue(raw) {
        // MySQL returns UTC DATETIME(6) values without a timezone suffix.
        const value = String(raw ?? '');
        return Date.parse(value.replace(
            /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/,
            (_, day, time, fraction) => day + 'T' + time + (fraction ? '.' + fraction.slice(0, 3).padEnd(3, '0') : '') + 'Z'
        ));
    }

    function dateLabel(value) {
        const time = dateValue(value);
        return Number.isFinite(time) ? calendar.format(time) : 'Not set';
    }

    function money(minor, currency) {
        if (!/^[A-Z]{3}$/.test(currency ?? '') || !/^\d+$/.test(String(minor))
            || (typeof minor === 'number' && !Number.isSafeInteger(minor))) return null;
        const format = new Intl.NumberFormat('en-PH', { style: 'currency', currency });
        const digits = format.resolvedOptions().maximumFractionDigits;
        const divisor = 10n ** BigInt(digits);
        const cents = BigInt(minor);
        const fraction = (cents % divisor).toString().padStart(digits, '0');
        return format.formatToParts(cents / divisor)
            .map((part) => part.type === 'fraction' ? fraction : part.value).join('') + ' ' + currency;
    }

    function badge(status) {
        return el('span', statuses[status] ?? 'Status unavailable',
            'inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ' + (statusColors[status] ?? 'bg-slate-700 text-gray-100'));
    }

    function details(entries) {
        const list = el('dl', null, 'grid gap-3 sm:grid-cols-2');
        for (const [label, value] of entries) {
            const item = el('div', null, 'min-w-0 rounded-lg bg-slate-950/60 px-3 py-2');
            item.append(el('dt', label, 'text-xs text-gray-300'), el('dd', value, 'mt-1 break-words font-semibold text-white'));
            list.append(item);
        }
        return list;
    }

    function renderSubscription({ current, quota, scheduled, pending_changes: changes, change_history: history = [] }) {
        const plan = el('div', null, 'flex flex-wrap items-center gap-2');
        plan.append(el('p', current.display_name, 'break-words text-2xl font-bold text-white'),
            el('span', current.code === 'free' ? 'Free access' : 'Active', 'rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-200'));
        byId('overview').replaceChildren(plan);
        if (current.code === 'free') {
            byId('overview').append(el('p', '₱0 · You have no active paid subscription.', quiet));
        } else {
            byId('overview').append(details([['Effective from', dateLabel(current.starts_at)], ['Access ends', dateLabel(current.expires_at)]]));
        }
        if (scheduled) {
            byId('overview').append(el('p', 'Scheduled: ' + scheduled.display_name + ' from ' + dateLabel(scheduled.starts_at) + '.', 'break-words text-cyan-200'));
        }
        byId('quota').replaceChildren(details([
            ['Used', integer.format(quota.used)], ['Reserved', integer.format(quota.reserved)],
            ['Remaining', quota.remaining == null ? 'No configured limit' : integer.format(quota.remaining)],
            ['Limit', quota.limit == null ? 'No configured limit' : integer.format(quota.limit)]
        ]));
        const windowLabel = quota.ends_at ? dateLabel(quota.starts_at) + ' – ' + dateLabel(quota.ends_at)
            : 'No scan quota has been configured for this plan.';
        byId('quota').append(el('p', windowLabel, quiet));

        byId('changes').replaceChildren();
        for (const change of changes) {
            const card = el('article', null, 'space-y-2 rounded-xl border border-slate-700 p-3');
            card.append(el('h3', changeTypes[change.request_type] ?? 'Plan change', 'font-semibold text-white'), badge(change.status),
                el('p', (change.effective_at ? 'Effective ' : 'Requested ') + dateLabel(change.effective_at ?? change.created_at), quiet));
            byId('changes').append(card);
        }
        if (changes.length === 0) byId('changes').append(el('p', 'No pending or scheduled requests.', quiet));
        const records = byId('change-history');
        records.replaceChildren();
        for (const change of history) {
            const card = el('article', null, 'space-y-1 rounded-xl border border-slate-700 p-3');
            card.append(el('p', (changeTypes[change.request_type] ?? 'Plan change')
                + (change.plan_name ? ' · ' + change.plan_name : ''), quiet), badge(change.status),
                el('p', dateLabel(change.effective_at ?? change.created_at), quiet));
            records.append(card);
        }
        if (!history.length) records.append(el('p', 'No completed requests.', quiet));
    }

    function renderPlans() {
        const { catalog, planId } = state;
        const availablePlans = (catalog?.plans ?? []).filter((plan) => {
            if (plan?.billing_interval !== 'monthly' || plan?.currency !== 'PHP') return false;
            const amount = String(plan.price_minor ?? '');
            return /^\d{1,4}$/.test(amount) && BigInt(amount) >= 2000n && BigInt(amount) <= 5000n;
        });
        const selected = availablePlans.find((plan) => idOf(plan.plan_version_id) === planId);
        byId('plans').replaceChildren();
        if (!catalog?.enabled) {
            byId('plans').append(el('p', 'Billing is currently disabled. New payments are unavailable.', 'col-span-full text-gray-300'));
        } else if (availablePlans.length === 0) {
            byId('plans').append(el('p', 'No paid plan versions are available.', 'col-span-full text-gray-300'));
        }
        for (const plan of catalog?.enabled ? availablePlans : []) {
            const id = idOf(plan.plan_version_id);
            const price = money(plan.price_minor, plan.currency);
            if (!id || !price) continue;
            const selectedPlan = selected === plan;
            const card = el('article', null, 'flex min-w-0 flex-col gap-3 rounded-xl border bg-slate-950 p-4 '
                + (selectedPlan ? 'border-cyan-400' : 'border-slate-700'));
            card.append(el('h3', plan.display_name, 'break-words text-base font-bold text-white'),
                el('p', price, 'break-words text-2xl font-bold text-white'), el('p', 'Monthly', quiet));
            if (Number.isInteger(Number(plan.scan_limit)) && plan.scan_limit != null) {
                card.append(el('p', integer.format(plan.scan_limit) + (plan.quota_window === 'term' ? ' scans per subscription term' : ' scans per month'), quiet));
            }
            let flags;
            try {
                flags = typeof plan.entitlements_json === 'string' ? JSON.parse(plan.entitlements_json) : plan.entitlements_json;
            } catch { flags = {}; }
            const features = Object.entries(labels).filter(([key]) => flags?.[key] === true);
            if (features.length) {
                const list = el('ul', null, 'list-disc space-y-1 pl-5 text-gray-200');
                for (const [, name] of features) list.append(el('li', name));
                card.append(list);
            }
            const select = el('button', selectedPlan ? 'Selected plan' : 'Select plan', buttonStyle + ' mt-auto');
            select.type = 'button';
            select.dataset.plan = id;
            select.setAttribute('aria-pressed', String(selectedPlan));
            card.append(select);
            byId('plans').append(card);
        }
        if (catalog?.enabled && catalog.plans.length > 0 && !byId('plans').childElementCount) {
            byId('plans').append(el('p', 'Plan details are currently unavailable.', quiet));
        }
        if (catalog?.enabled && availablePlans.length > 0 && !catalog.payment_methods.length) {
            byId('plans').append(el('p', 'No payment methods are available.', 'col-span-full text-gray-300'));
        }

        const method = byId('method');
        const currentMethod = method.value;
        method.replaceChildren(el('option', 'Select a method'));
        method.options[0].value = '';
        for (const item of catalog?.payment_methods ?? []) {
            const option = el('option', item.display_name);
            option.value = idOf(item.payment_method_id);
            method.append(option);
        }
        if ([...method.options].some((option) => option.value === currentMethod)) method.value = currentMethod;
        show('quote-form', !!selected && catalog.enabled && catalog.payment_methods.length > 0);
        byId('selection').textContent = selected ? selected.display_name + ' · ' + selected.billing_interval : '';
        syncControls();
    }

    function renderPayments() {
        const target = byId('payments');
        target.replaceChildren();
        for (const payment of state.payments) {
            const card = el('article', null, 'space-y-3 rounded-xl border border-slate-700 bg-slate-950 p-4');
            const row = el('div', null, 'flex flex-wrap items-center justify-between gap-2');
            row.append(el('h3', money(payment.amount_minor, payment.currency) ?? 'Amount unavailable', 'break-words font-bold text-white'), badge(payment.status));
            const fields = [['Payment method', payment.payment_method], ['Submitted', dateLabel(payment.created_at)]];
            if (payment.plan_name) fields.push(['Plan', payment.plan_name]);
            if (payment.reference_normalized) fields.push(['Reference', payment.reference_normalized]);
            if (payment.decided_at) fields.push(['Reviewed', dateLabel(payment.decided_at)]);
            card.append(row, details(fields));
            if (payment.status === 'rejected' && payment.decision_reason) {
                card.append(el('p', 'Rejection reason: ' + payment.decision_reason, 'whitespace-pre-wrap break-words text-rose-200'));
            }
            const id = idOf(payment.payment_id);
            if (id && Number(payment.has_proof) === 1) {
                const proof = el('button', 'Download proof', buttonStyle);
                proof.type = 'button';
                proof.dataset.proof = id;
                card.append(proof);
            }
            target.append(card);
        }
        if (state.payments.length === 0) target.append(el('p', 'No payments submitted yet.', quiet));
        show('more', state.more);
    }

    const quoteExpired = () => !!state.quote && (state.quote.expired || !(dateValue(state.quote.expires_at) > Date.now()));
    const canSubmit = () => state.catalog?.enabled && state.quote && !quoteExpired() && !state.submitting && !state.loading && !state.cancelling;

    function syncControls() {
        const canCancel = !!(state.catalog?.enabled && state.subscription?.can_cancel);
        show('cancel', canCancel);
        byId('cancel').disabled = !canCancel || state.loading || state.quoteBusy || state.cancelling || state.submitting;
        const locked = !state.catalog?.enabled || state.loading || state.quoteBusy || state.submitting || state.cancelling || !!(state.quote && !quoteExpired());
        for (const button of byId('plans').querySelectorAll('button')) button.disabled = locked || !state.catalog.payment_methods.length;
        byId('method').disabled = locked;
        byId('quote-button').disabled = locked || !byId('method').value;
        byId('quote-button').textContent = state.quoteBusy ? 'Getting quote…' : 'Get payment quote';
        byId('refresh').disabled = state.loading || state.submitting || state.quoteBusy || state.paging || state.cancelling;
        byId('more').disabled = state.paging || state.loading;
        byId('review-button').disabled = !canSubmit();
        byId('send').disabled = !canSubmit();
    }

    function renderQuote() {
        clearTimeout(expiryTimer);
        const quote = state.quote;
        show('checkout', !!quote && !!state.catalog?.enabled);
        byId('quote-details').replaceChildren();
        byId('quote-status').textContent = '';
        if (quote && state.catalog?.enabled) {
            const expired = quoteExpired();
            const fields = [['Amount to transfer', money(quote.amount_minor, quote.currency)],
                ['Payment method', quote.payment_method.display_name], ['Quote expires', dateLabel(quote.expires_at)]];
            if (quote.effective_at_if_approved) fields.push(['Scheduled start if approved', dateLabel(quote.effective_at_if_approved)]);
            byId('quote-details').append(details(fields));
            if (!expired) {
                byId('quote-details').append(el('p', quote.payment_method.instructions,
                    'whitespace-pre-wrap break-words rounded-lg border border-slate-700 p-3 text-gray-200'));
                if (active) expiryTimer = setTimeout(renderQuote, Math.min(2147483647, dateValue(quote.expires_at) - Date.now() + 10));
            }
            show('submit-form', !expired);
            byId('quote-status').textContent = expired
                ? 'Expired quote. If you already transferred funds, contact support before making another transfer.'
                : 'Use these instructions only for this quote. Approval follows manual payment verification.';
            if (expired && byId('confirm').open) byId('confirm').close();
        }
        syncControls();
    }

    async function get(endpoint, valid = () => true) {
        const result = await EchoTraceAPI.get(endpoint);
        if (result?.success !== true || !valid(result)) throw new Error('EchoTrace returned an invalid billing response.');
        return result;
    }

    async function load(keepNotice = false) {
        if (!owner || state.loading) return;
        const version = revision;
        state.loading = true;
        if (!keepNotice) setNotice('notice', 'Loading subscription and billing…');
        setNotice('history-notice');
        if (!state.catalog) byId('plans').replaceChildren(el('p', 'Loading plans…', quiet));
        if (!state.subscription) {
            for (const id of ['overview', 'quota', 'changes']) byId(id).replaceChildren(el('p', 'Loading subscription…', quiet));
        }
        if (!state.payments.length) byId('payments').replaceChildren(el('p', 'Loading payments…', quiet));
        syncControls();
        const [subscription, catalog, history] = await Promise.allSettled([
            get('billing/subscription', (data) => data.current?.code && data.quota && Array.isArray(data.pending_changes)),
            get('billing/plans', (data) => typeof data.enabled === 'boolean' && Array.isArray(data.plans) && Array.isArray(data.payment_methods)),
            get('billing/payments', (data) => Array.isArray(data.payments))
        ]);
        if (!isCurrent(version)) return;
        state.loading = false;
        if (subscription.status === 'fulfilled') {
            state.subscription = subscription.value;
            renderSubscription(state.subscription);
        } else {
            state.subscription = null;
            for (const id of ['overview', 'quota', 'changes']) byId(id).replaceChildren(el('p', describe(subscription.reason), quiet));
        }
        if (catalog.status === 'fulfilled') {
            state.catalog = catalog.value;
            renderPlans();
        } else {
            state.catalog = null;
            show('quote-form', false);
            byId('plans').replaceChildren(el('p', describe(catalog.reason), quiet));
        }
        if (history.status === 'fulfilled') {
            state.payments = history.value.payments;
            state.more = state.payments.length === 50;
            renderPayments();
        } else {
            if (!state.payments.length) byId('payments').replaceChildren(el('p', describe(history.reason), quiet));
            else setNotice('history-notice', 'Payment history could not be refreshed. ' + describe(history.reason));
        }
        const anyFailure = [subscription, catalog, history].some((item) => item.status === 'rejected');
        if (!keepNotice || anyFailure) setNotice('notice', anyFailure ? 'Some billing details could not be loaded. Refresh billing to try again.' : '');
        renderQuote();
    }

    async function requestQuote(event) {
        event.preventDefault();
        const method = idOf(byId('method').value);
        const chosen = state.catalog?.plans?.find((plan) => idOf(plan.plan_version_id) === state.planId
            && plan.billing_interval === 'monthly' && plan.currency === 'PHP'
            && /^\d{1,4}$/.test(String(plan.price_minor ?? ''))
            && BigInt(String(plan.price_minor)) >= 2000n && BigInt(String(plan.price_minor)) <= 5000n);
        if (!state.catalog?.enabled || !chosen || !method || byId('quote-button').disabled) return;
        const version = revision;
        state.quoteBusy = true;
        syncControls();
        setNotice('quote-error');
        try {
            const quote = await EchoTraceAPI.post('billing/quote', { plan_version_id: state.planId, payment_method_id: method });
            if (!isCurrent(version)) return;
            if (quote?.success !== true || !idOf(quote.intent_id) || !money(quote.amount_minor, quote.currency)
                || !quote.payment_method?.instructions || !Number.isFinite(dateValue(quote.expires_at))) {
                throw new Error('EchoTrace returned an invalid quote. Please try again.');
            }
            state.quote = { ...quote, methodId: method };
            byId('submit-form').reset();
            setNotice('notice');
            setNotice('payment-error');
            renderQuote();
            if (active) byId('checkout-title').focus();
        } catch (error) {
            if (isCurrent(version)) setNotice('quote-error', describe(error));
        } finally {
            if (isCurrent(version)) {
                state.quoteBusy = false;
                syncControls();
            }
        }
    }

    function validPayment() {
        if (!canSubmit()) {
            renderQuote();
            return null;
        }
        const reference = byId('reference').value.trim();
        const proof = byId('image').files[0];
        if (!/^[a-z0-9][a-z0-9-]{4,127}$/i.test(reference)) {
            setNotice('payment-error', 'Enter a reference with 5–128 letters, digits, or hyphens, starting with a letter or digit.');
            byId('reference').focus();
            return null;
        }
        if (!proof?.size || proof.size > 2 * 1024 * 1024
            || !(proof.type === 'image/jpeg' || proof.type === 'image/png' || (!proof.type && /\.(jpe?g|png)$/i.test(proof.name)))) {
            setNotice('payment-error', 'Choose a JPEG or PNG file up to 2 MiB.');
            byId('image').focus();
            return null;
        }
        return { reference, proof };
    }

    async function sendPayment() {
        if (!byId('confirm').open || state.submitting) return;
        byId('confirm').close();
        const payment = validPayment();
        if (!payment) return;
        const version = revision;
        const quote = state.quote;
        const form = new FormData();
        for (const [key, value] of Object.entries({
            intent_id: quote.intent_id, payment_method_id: quote.methodId, amount_minor: quote.amount_minor,
            currency: quote.currency, reference: payment.reference, proof: payment.proof
        })) form.append(key, value);

        state.submitting = true;
        syncControls();
        setNotice('payment-error');
        byId('quote-status').textContent = 'Submitting payment for manual review…';
        try {
            const result = await EchoTraceAPI.upload('billing/submit', form);
            if (!isCurrent(version)) return;
            if (result?.success !== true || result.status !== 'pending') throw new Error('EchoTrace could not confirm the submission.');
            state.quote = null;
            byId('submit-form').reset();
            renderQuote();
            setNotice('notice', 'Payment submitted for manual review. Check Payment history for the decision.');
            await load(true);
        } catch (error) {
            if (!isCurrent(version)) return;
            const uncertain = !error?.status || error.status >= 500 || error.status === 409;
            if (error?.status === 409 && error.message === 'Payment intent has expired.') quote.expired = true;
            const target = quoteExpired() ? 'notice' : 'payment-error';
            setNotice(target, describe(error) + (uncertain ? ' Check Payment history before retrying.' : ''));
            renderQuote();
        } finally {
            if (isCurrent(version)) {
                state.submitting = false;
                syncControls();
            }
        }
    }

    async function olderPayments() {
        const before = idOf(state.payments.at(-1)?.payment_id);
        if (!before || state.paging || state.loading) return;
        const version = revision;
        state.paging = true;
        setNotice('history-notice', 'Loading older payments…');
        syncControls();
        try {
            const { payments } = await get('billing/payments&before=' + encodeURIComponent(before), (data) => Array.isArray(data.payments));
            if (!isCurrent(version)) return;
            state.payments.push(...payments);
            state.more = payments.length === 50;
            renderPayments();
            setNotice('history-notice', payments.length ? 'Older payments loaded.' : 'No older payments.');
        } catch (error) {
            if (isCurrent(version)) setNotice('history-notice', describe(error));
        } finally {
            if (isCurrent(version)) {
                state.paging = false;
                syncControls();
                (state.more ? byId('more') : byId('history-notice')).focus();
            }
        }
    }

    async function downloadProof(button) {
        const version = revision;
        const id = idOf(button.dataset.proof);
        if (!id || button.disabled) return;
        button.disabled = true;
        setNotice('history-notice', 'Preparing your proof download…');
        try {
            const blob = await EchoTraceAPI.downloadImage('billing/proof&id=' + encodeURIComponent(id));
            if (!isCurrent(version) || !active) return;
            const link = el('a');
            link.href = URL.createObjectURL(blob);
            link.download = 'payment-proof.' + (blob.type === 'image/png' ? 'png' : 'jpg');
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(link.href), 1000);
            setNotice('history-notice', 'Proof download started.');
        } catch (error) {
            if (isCurrent(version)) setNotice('history-notice', describe(error));
        } finally {
            if (isCurrent(version)) button.disabled = false;
        }
    }

    async function cancelSubscription() {
        if (byId('cancel').disabled || !state.subscription?.can_cancel || !isCurrent(revision)) return;
        if (!window.confirm('Schedule cancellation at the end of the current paid term? Paid access continues until then.')) return;
        const version = revision;
        state.cancelling = true;
        syncControls();
        try {
            const response = await EchoTraceAPI.post('billing/cancel', {});
            if (response?.success !== true || response.status !== 'scheduled') throw new Error('Cancellation could not be confirmed.');
            if (!isCurrent(version) || !active) return;
            state.subscription.can_cancel = false;
            state.quote = null;
            byId('submit-form').reset();
            setNotice('notice', 'Cancellation is scheduled at the end of your current term.');
            await load(true);
        } catch (error) {
            if (isCurrent(version) && active) setNotice('notice', describe(error));
        } finally {
            if (isCurrent(version)) {
                state.cancelling = false;
                syncControls();
            }
        }
    }

    function bind() {
        if (bound) return;
        bound = true;
        byId('refresh').addEventListener('click', () => load());
        byId('cancel').addEventListener('click', cancelSubscription);
        byId('more').addEventListener('click', olderPayments);
        byId('method').addEventListener('change', syncControls);
        byId('plans').addEventListener('click', (event) => {
            const plan = event.target.closest('button[data-plan]');
            if (!plan || plan.disabled) return;
            state.planId = plan.dataset.plan;
            renderPlans();
            byId('method').focus();
        });
        byId('payments').addEventListener('click', (event) => {
            const proof = event.target.closest('button[data-proof]');
            if (proof) downloadProof(proof);
        });
        byId('quote-form').addEventListener('submit', requestQuote);
        byId('submit-form').addEventListener('submit', (event) => {
            event.preventDefault();
            const payment = validPayment();
            if (!payment || byId('confirm').open) return;
            setNotice('payment-error');
            byId('confirm-details').textContent = money(state.quote.amount_minor, state.quote.currency)
                + ' via ' + state.quote.payment_method.display_name + ' · Reference ' + payment.reference;
            byId('confirm').showModal();
        });
        byId('edit').addEventListener('click', () => byId('confirm').close());
        byId('send').addEventListener('click', sendPayment);
        window.addEventListener('storage', (event) => {
            if (event.key === null || ['echotrace_token', 'echotrace_user'].includes(event.key)) sessionChanged();
        });
    }

    function leave() {
        active = false;
        clearTimeout(expiryTimer);
        if (bound && byId('confirm').open) byId('confirm').close();
    }

    function sessionChanged(reopen = true) {
        const next = currentOwner();
        if (owner === next) return;
        owner = next;
        revision++;
        state = emptyState();
        if (!bound) return;
        leave();
        byId('submit-form').reset();
        byId('quote-form').reset();
        for (const id of ['overview', 'quota', 'plans', 'changes', 'change-history', 'payments', 'quote-details', 'quote-status',
            'selection', 'confirm-details']) byId(id).replaceChildren();
        byId('method').replaceChildren();
        for (const id of ['quote-form', 'checkout', 'more', 'cancel']) show(id, false);
        for (const id of ['notice', 'history-notice', 'quote-error', 'payment-error']) setNotice(id);
        if (window.location.hash.split('?')[0] === '#billing') {
            if (!owner) setNotice('notice', 'Sign in again to view billing.');
            else if (reopen) open();
        }
    }

    function open() {
        bind();
        sessionChanged(false);
        active = true;
        if (!owner) {
            setNotice('notice', 'Sign in again to view billing.');
            return;
        }
        renderQuote();
        load();
    }

    return { open, leave, sessionChanged };
})();
