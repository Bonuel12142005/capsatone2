const EchoTraceAdminBilling = (() => {
    const $ = (id) => document.getElementById('admin-billing-' + id);
    const node = (tag, text, classes = '') => {
        const element = document.createElement(tag);
        if (text != null) element.textContent = text;
        element.className = classes;
        return element;
    };
    const show = (id, visible) => $(id).classList.toggle('hidden', !visible);
    const buttonStyle = 'min-h-11 rounded-lg border border-slate-600 px-3 text-sm font-semibold text-white hover:bg-slate-800';
    const features = {
        screenshot_ocr: 'Screenshot OCR', file_import: 'Review file import',
        rag_query: 'RAG Copilot queries', marketplace_retrieval: 'Marketplace review retrieval'
    };
    const idText = (value) => (typeof value !== 'number' || Number.isSafeInteger(value))
        && /^[1-9]\d*$/.test(String(value)) ? String(value) : '';
    const adminId = () => EchoTraceAuth.isAuthenticated() && EchoTraceAuth.isAdmin()
        ? idText(EchoTraceAuth.getUser()?.id) : '';
    const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    let bound = false;
    let session = 0;
    let state = null;

    function date(value) {
        const timestamp = Date.parse(String(value ?? '').replace(
            /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/,
            (_, day, time, fraction) => day + 'T' + time + (fraction ? '.' + fraction.slice(0, 3) : '') + 'Z'
        ));
        return Number.isFinite(timestamp) ? dateFormat.format(timestamp) : 'Unavailable';
    }

    function currencyFormat(currency) {
        return /^[A-Z]{3}$/.test(currency ?? '')
            ? new Intl.NumberFormat('en-PH', { style: 'currency', currency, currencyDisplay: 'code' }) : null;
    }

    function money(value, currency) {
        const format = currencyFormat(currency);
        if (!format || !/^\d+$/.test(String(value)) || (typeof value === 'number' && !Number.isSafeInteger(value))) {
            return 'Unavailable';
        }
        const digits = format.resolvedOptions().maximumFractionDigits;
        const divisor = 10n ** BigInt(digits);
        const minor = BigInt(value);
        return format.formatToParts(minor / divisor)
            .map((part) => part.type === 'fraction' ? String(minor % divisor).padStart(digits, '0') : part.value).join('');
    }

    function verifiedMinor(value, currency) {
        const format = currencyFormat(currency);
        const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
        if (!format || !match) return '';
        const digits = format.resolvedOptions().maximumFractionDigits;
        const fraction = match[2] ?? '';
        if (fraction.length > digits) return '';
        const minor = (match[1] + fraction.padEnd(digits, '0')).replace(/^0+/, '');
        return minor.length <= 20 ? minor : '';
    }

    function notice(text = '', focus = false) {
        $('notice').textContent = text;
        show('notice', !!text);
        if (focus && text) $('notice').focus();
    }

    function details(payment) {
        const list = node('dl', null, 'grid grid-cols-2 gap-3');
        const fields = [
            ['Account', idText(payment.user_id) ? 'User #' + idText(payment.user_id) : 'Unavailable'],
            ['Amount', money(payment.amount_minor, payment.currency)],
            ['Payment method', payment.payment_method ?? 'Unavailable'],
            ['Transaction reference', payment.reference_normalized ?? 'Unavailable'],
            ['Submitted', date(payment.created_at)],
            ['Plan', payment.plan_name ?? 'Unavailable'],
            ['Reviewed', payment.decided_at ? date(payment.decided_at) : 'Awaiting review'],
            ['Reviewer', idText(payment.reviewer_user_id) ? 'User #' + idText(payment.reviewer_user_id) : 'Unavailable']
        ];
        if (payment.decision_reason) fields.push(['Decision reason', payment.decision_reason]);
        for (const [label, value] of fields) {
            const cell = node('div', null, 'min-w-0 space-y-1');
            cell.append(node('dt', label, 'text-xs text-gray-300'),
                node('dd', value, 'break-words font-semibold text-white'));
            list.append(cell);
        }
        return list;
    }

    function renderQueue() {
        const queue = $('queue');
        queue.replaceChildren();
        if (!state.payments.length) {
            queue.append(node('p', 'No payments in this view.', 'text-sm text-gray-300'));
        }
        for (const payment of state.payments) {
            const card = node('article', null, 'min-w-0 space-y-4 rounded-xl border border-slate-700 bg-slate-950 p-4');
            const heading = node('div', null, 'flex flex-wrap items-center justify-between gap-2');
            heading.append(node('h4', 'Payment #' + idText(payment.payment_id), 'break-words font-bold text-white'),
                node('span', ({ pending: 'Pending review', approved: 'Approved', rejected: 'Rejected' })[payment.status] ?? 'Unknown', 'rounded-full bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-amber-200'));
            const review = node('button', payment.status === 'pending' ? 'Review payment' : 'View payment', buttonStyle);
            review.type = 'button';
            review.dataset.review = idText(payment.payment_id);
            card.append(heading, details(payment), review);
            queue.append(card);
        }
        show('more', state.more);
    }

    function renderCatalog(catalog) {
        const list = $('catalog');
        list.replaceChildren();
        show('catalog-panel', catalog.enabled);
        if (!catalog.enabled) return;
        const monthlyPlans = catalog.plans.filter((plan) => {
            if (plan?.billing_interval !== 'monthly' || plan?.currency !== 'PHP') return false;
            const amount = String(plan.price_minor ?? '');
            return /^\d{1,4}$/.test(amount) && BigInt(amount) >= 2000n && BigInt(amount) <= 5000n;
        });
        for (const plan of monthlyPlans) {
            const card = node('article', null, 'min-w-0 space-y-2 rounded-xl border border-slate-700 bg-slate-950 p-4');
            const period = 'Monthly';
            card.append(node('h4', plan.display_name, 'break-words font-bold text-white'),
                node('p', money(plan.price_minor, plan.currency) + ' · ' + period, 'break-words text-gray-200'));
            if (plan.scan_limit != null) {
                card.append(node('p', String(plan.scan_limit) + (plan.quota_window === 'term' ? ' scans per term' : ' scans per month'), 'text-gray-300'));
            }
            let flags;
            try { flags = typeof plan.entitlements_json === 'string' ? JSON.parse(plan.entitlements_json) : plan.entitlements_json; }
            catch { flags = null; }
            const included = Object.entries(features).filter(([key]) => flags?.[key] === true);
            if (included.length) {
                const ul = node('ul', null, 'list-disc space-y-1 pl-5 text-gray-200');
                included.forEach(([, label]) => ul.append(node('li', label)));
                card.append(ul);
            }
            list.append(card);
        }
        if (!list.childElementCount) list.append(node('p', 'No monthly paid plan versions are published.', 'text-gray-300'));
    }

    const isCurrent = (version) => version === session && state?.owner === adminId();
    const canApprove = (payment) => Boolean(state?.enabled && payment?.status === 'pending' && idText(payment.user_id)
        && idText(payment.user_id) !== state.owner && idText(payment.payment_method_id) && Number(payment.has_proof) === 1);

    async function load(more = false, message = '') {
        if (!state || state.loading) return;
        const version = session;
        const before = more ? idText(state.payments.at(-1)?.payment_id) : '';
        const status = $('payment-status').value;
        if (more && !before) return;
        $('payment-status').disabled = true;
        state.loading = true;
        $('refresh').disabled = $('more').disabled = true;
        notice(message ? 'Refreshing payment queue…' : more ? 'Loading older payments…' : 'Loading payment queue…');
        try {
            const queue = await EchoTraceAPI.get('admin/billing/payments&status=' + encodeURIComponent(status)
                + (before ? '&before=' + encodeURIComponent(before) : ''));
            if (!isCurrent(version)) return;
            if (queue?.success !== true || !Array.isArray(queue.payments)) throw new Error('The payment queue returned an invalid response.');
            const pending = queue.payments.filter((payment) => idText(payment.payment_id)
                && ['pending','approved','rejected'].includes(payment.status) && (status === 'all' || payment.status === status));
            state.payments = more ? [...state.payments, ...pending] : pending;
            state.more = queue.payments.length === 50;
            renderQueue();
            if (!more) {
                state.enabled = false;
                $('mode').textContent = 'Checking decision availability…';
                show('catalog-panel', false);
                try {
                    const catalog = await EchoTraceAPI.get('billing/plans');
                    if (!isCurrent(version)) return;
                    if (catalog?.success !== true || typeof catalog.enabled !== 'boolean' || !Array.isArray(catalog.plans)) {
                        throw new Error('Billing settings returned an invalid response.');
                    }
                    state.enabled = catalog.enabled;
                    $('mode').textContent = catalog.enabled ? '' : 'Billing is disabled. The review queue and proofs are read-only.';
                    renderCatalog(catalog);
                } catch (error) {
                    if (!isCurrent(version)) return;
                    $('mode').textContent = 'Billing settings could not be loaded. Decisions are unavailable. ' + error.message;
                }
            }
            notice(message || (more && !pending.length ? 'No older payments in this view.' : ''), Boolean(message));
        } catch (error) {
            if (!isCurrent(version)) return;
            if (!more) {
                state.payments = [];
                state.enabled = false;
                $('queue').replaceChildren();
                $('mode').textContent = '';
                show('more', false);
                show('catalog-panel', false);
                $('catalog').replaceChildren();
            }
            notice([message, error.message || 'Could not load the payment queue.'].filter(Boolean).join(' '), Boolean(message));
        } finally {
            if (isCurrent(version)) {
                state.loading = false;
                $('refresh').disabled = $('more').disabled = $('payment-status').disabled = false;
            }
        }
    }

    function selectedPlan(select) {
        return state?.management?.plans.find((plan) => idText(plan.plan_id) === $(select).value);
    }

    function fillPlan() {
        const plan = selectedPlan('plan-id');
        $('plan-code').disabled = !!plan;
        $('plan-code').required = !plan;
        $('plan-code').value = plan?.code ?? '';
        $('plan-name').value = plan?.display_name ?? '';
        $('plan-available').checked = Number(plan?.is_available) === 1;
    }

    function fillVersion() {
        const plan = selectedPlan('version-plan');
        const free = plan?.code === 'free';
        $('period').value = 'monthly';
        if (free) $('window').value = 'monthly';
        const version = state?.management?.versions.find((row) => idText(row.plan_id) === $('version-plan').value
            && row.billing_interval === 'monthly');
        $('price').value = free ? '0' : version?.price_minor == null ? '' : (Number(version.price_minor) / 100).toFixed(2);
        $('price').min = free ? '0' : '20';
        $('price').max = free ? '0' : '50';
        $('limit').value = version?.scan_limit ?? '';
        $('version-status').textContent = version
            ? 'Version ' + version.version_no + (Number(version.is_available) ? ' · Published' : ' · Retired')
            : 'No monthly version has been configured.';
        $('window').value = free ? 'monthly' : (version?.quota_window ?? 'monthly');
        let flags = {};
        try { flags = typeof version?.entitlements_json === 'string' ? JSON.parse(version.entitlements_json) : version?.entitlements_json; }
        catch { flags = {}; }
        for (const control of $('features').querySelectorAll('input')) {
            control.disabled = free;
            control.checked = !free && flags?.[control.value] === true;
        }
        for (const id of ['window', 'price']) $(id).disabled = free;
    }

    function renderManagementSummary(data) {
        const summary = $('management-summary');
        summary.replaceChildren();
        if (data.catalog_management_enabled !== true) {
            const card = node('article', null, 'rounded-xl border border-amber-400/30 bg-amber-400/5 p-4');
            card.append(node('p', 'Billing setup', 'text-xs font-semibold uppercase tracking-wide text-amber-200'),
                node('p', 'Incomplete', 'mt-1 text-xl font-bold text-white'),
                node('p', 'Install the billing tables to load accounts, revenue, and plans.', 'mt-1 text-sm text-gray-300'));
            summary.append(card);
            return;
        }

        const metric = (label, value, detail = '') => {
            const card = node('article', null, 'rounded-xl border border-slate-700 bg-slate-950/70 p-4');
            card.append(node('p', label, 'text-xs font-semibold uppercase tracking-wide text-gray-400'),
                node('p', value, 'mt-1 text-xl font-bold text-white'));
            if (detail) card.append(node('p', detail, 'mt-1 text-xs text-gray-300'));
            summary.append(card);
        };
        const accountCount = Number(data.subscriber_count);
        metric('Billing accounts', Number.isSafeInteger(accountCount) && accountCount >= 0
            ? accountCount.toLocaleString() : 'Unavailable', 'All accounts; recent subscriber details below');
        const availablePlans = data.plans.filter((plan) => Number(plan.is_available) === 1).length;
        metric('Available plans', String(availablePlans), data.plans.length + ' configured plans');
        const totals = Array.isArray(data.revenue_totals) ? data.revenue_totals : [];
        if (!totals.length) metric('Approved revenue', '—', 'No approved transactions recorded');
        for (const row of totals) {
            metric('Approved revenue · ' + row.currency, money(row.total_minor, row.currency),
                row.total_payments + ' confirmed payments across all time');
        }
    }

    function renderManagement(data, more) {
        state.management = data;
        if (!more) {
            $('subscribers').replaceChildren();
            $('revenue').replaceChildren();
            renderManagementSummary(data);
            for (const id of ['plan-id', 'version-plan']) {
                const select = $(id);
                const selected = select.value;
                select.replaceChildren();
                if (id === 'plan-id') {
                    const option = node('option', 'Create paid plan');
                    option.value = '';
                    select.append(option);
                }
                for (const plan of data.plans) {
                    const option = node('option', plan.display_name + (Number(plan.is_available) ? '' : ' (unavailable)'));
                    option.value = idText(plan.plan_id);
                    select.append(option);
                }
                if ([...select.options].some((option) => option.value === selected)) select.value = selected;
            }
            fillPlan();
            fillVersion();
            if (data.catalog_management_enabled !== true) {
                $('subscribers').append(node('p', 'Subscriber records are unavailable until billing setup is complete.', 'text-sm text-amber-200'));
                $('revenue').append(node('p', 'Revenue data is unavailable until billing setup is complete.', 'text-sm text-amber-200'));
            } else {
                for (const row of data.payment_counts) $('revenue').append(node('p', row.status + ' payments: ' + row.total));
                for (const row of data.revenue) $('revenue').append(node('p', row.period + ' · ' + money(row.total_minor, row.currency)
                    + ' · ' + row.total_payments + ' approved payments', 'break-words'));
                if (!data.revenue.length) $('revenue').append(node('p', 'No approved revenue recorded.'));
            }
        }
        $('plan-controls').disabled = $('version-controls').disabled = data.catalog_management_enabled !== true;
        for (const account of data.subscribers) {
            const card = node('article', null, 'space-y-1 rounded-lg border border-slate-700 p-3 break-words');
            card.append(node('h5', account.user_id ? 'User #' + account.user_id : 'Archived account #' + account.account_id, 'font-semibold'),
                node('p', account.current.display_name + (account.current.code === 'free' ? ' · Free access' : ' · Active')),
                node('p', 'Starts ' + date(account.current.starts_at) + ' · Ends ' + date(account.current.expires_at)));
            if (account.cancel_at) card.append(node('p', 'Cancellation scheduled for ' + date(account.cancel_at)));
            if (account.scheduled) card.append(node('p', 'Scheduled: ' + account.scheduled.display_name + ' from ' + date(account.scheduled.starts_at)));
            if (account.current.code === 'free' && account.last_paid_expiry) card.append(node('p', 'Last paid term ended ' + date(account.last_paid_expiry)));
            if (account.current.billing_interval === 'yearly') {
                card.append(node('p', 'Historical yearly term; new subscriptions are monthly only.', 'text-gray-300'));
            }
            if (data.enabled && account.can_cancel) {
                const button = node('button', 'Schedule cancellation', buttonStyle);
                button.type = 'button';
                button.dataset.cancelAccount = idText(account.account_id);
                card.append(button);
            }
            $('subscribers').append(card);
        }
        if (!$('subscribers').children.length) $('subscribers').append(node('p', 'No billing accounts yet.'));
        $('subscriber-more').hidden = !idText(data.next_before);
    }

    async function loadManagement(more = false, message = '') {
        if (!state || state.managementLoading) return;
        const version = session;
        const cursor = more && idText(state.management?.next_before);
        if (more && !cursor) return;
        state.managementLoading = true;
        $('management-refresh').disabled = true;
        $('management-refresh').setAttribute('aria-busy', 'true');
        $('management-refresh-label').textContent = 'Loading billing data…';
        $('subscriber-more').disabled = true;
        if (!more) $('management-status').textContent = 'Loading subscriber, revenue, and plan data…';
        try {
            const data = await EchoTraceAPI.get('admin/billing/overview' + (cursor ? '&before=' + encodeURIComponent(cursor) : ''));
            if (!isCurrent(version)) return;
            if (data?.success !== true || !['subscribers','plans','versions','payment_counts','revenue'].every(key => Array.isArray(data[key]))) {
                throw new Error(data?.error || 'Billing management is unavailable.');
            }
            renderManagement(data, more);
            const hasLegacyYearly = data.versions.some((version) => version.billing_interval === 'yearly');
            $('management-status').textContent = [message,
                data.catalog_management_enabled !== true
                    ? 'Billing setup is incomplete. Run backend/cli/migrate_billing.php with the required database confirmation on the server before subscriber, revenue, or plan management can be used.'
                    : data.enabled
                        ? ''
                        : 'Payment decisions and subscription cancellations are disabled; plan catalog settings remain available.',
                hasLegacyYearly ? 'Historical yearly records remain unchanged; new subscriptions are monthly only.' : ''
            ].filter(Boolean).join(' ');
        } catch (error) {
            if (!isCurrent(version)) return;
            if (!more) {
                state.management = null;
                $('management-summary').replaceChildren();
                $('subscribers').replaceChildren();
                $('revenue').replaceChildren();
                $('plan-controls').disabled = $('version-controls').disabled = true;
                $('subscriber-more').hidden = true;
            }
            $('management-status').textContent = error.message;
        } finally {
            if (isCurrent(version)) {
                state.managementLoading = false;
                $('management-refresh').disabled = false;
                $('management-refresh').removeAttribute('aria-busy');
                $('management-refresh-label').textContent = 'Refresh billing data';
                $('subscriber-more').disabled = false;
            }
        }
    }

    async function manage(route, body) {
        const canManage = route === 'plan' ? state?.management?.catalog_management_enabled === true
            : state?.management?.enabled === true;
        if (!canManage || state.manageBusy || state.managementLoading) return;
        const version = session;
        state.manageBusy = true;
        $('plan-controls').disabled = $('version-controls').disabled = true;
        $('management-status').textContent = route === 'cancel' ? 'Saving subscription cancellation…' : 'Saving plan settings…';
        try {
            const response = await EchoTraceAPI.post('admin/billing/' + route, body);
            if (!isCurrent(version)) return;
            if (response?.success !== true) throw new Error(response?.error || 'Billing change could not be confirmed.');
            await loadManagement(false, route === 'cancel' ? 'Cancellation scheduled at the end of the paid term.' : 'Plan settings saved.');
        } catch (error) {
            if (isCurrent(version)) $('management-status').textContent = error.message;
        } finally {
            if (isCurrent(version)) {
                state.manageBusy = false;
                $('plan-controls').disabled = $('version-controls').disabled
                    = state.management?.catalog_management_enabled !== true;
            }
        }
    }

    function clearReview() {
        if (state?.review?.url) URL.revokeObjectURL(state.review.url);
        if (state) state.review = null;
        $('form').reset();
        $('details').replaceChildren();
        $('preview').replaceChildren();
        for (const id of ['proof-status', 'restriction', 'error']) $(id).textContent = '';
        show('form', false);
    }

    function openReview(payment) {
        if (!state || state.loading || !payment || !isCurrent(session)) return;
        clearReview();
        state.review = { payment, action: null, url: '', busy: false };
        $('details').append(details(payment));
        $('proof').disabled = Number(payment.has_proof) !== 1;
        if ($('proof').disabled) $('proof-status').textContent = 'No validated proof is available.';
        $('approve').disabled = !canApprove(payment);
        $('reject').disabled = !state.enabled || payment.status !== 'pending';
        $('approve').setAttribute('aria-expanded', 'false');
        $('reject').setAttribute('aria-expanded', 'false');
        if (payment.status !== 'pending') $('restriction').textContent = 'This payment has already been reviewed.';
        else if (!state.enabled) $('restriction').textContent = 'Decisions are unavailable while billing is disabled or its settings are unavailable.';
        else if (idText(payment.user_id) === state.owner) $('restriction').textContent = 'You cannot approve your own payment.';
        else if (!canApprove(payment)) $('restriction').textContent = 'Approval requires an identified account, payment method, and validated proof.';
        $('close').disabled = false;
        $('review').showModal();
    }

    async function preview() {
        const review = state?.review;
        if (!review || $('proof').disabled) return;
        const version = session;
        $('proof').disabled = true;
        $('proof-status').textContent = 'Loading private proof…';
        try {
            const blob = await EchoTraceAPI.downloadImage('admin/billing/proof&id=' + encodeURIComponent(idText(review.payment.payment_id)));
            if (!isCurrent(version) || state.review !== review) return;
            review.url = URL.createObjectURL(blob);
            const image = node('img', null, 'max-h-72 max-w-full rounded-lg border border-slate-700 object-contain');
            image.alt = 'Submitted payment proof';
            image.src = review.url;
            const link = node('a', 'Download proof', buttonStyle + ' inline-flex items-center');
            link.href = review.url;
            link.download = 'payment-proof.' + (blob.type === 'image/png' ? 'png' : 'jpg');
            $('preview').replaceChildren(image, link);
            $('proof-status').textContent = '';
        } catch (error) {
            if (!isCurrent(version) || state.review !== review) return;
            $('proof-status').textContent = error.message || 'The payment proof could not be opened.';
            $('proof').disabled = false;
        }
    }

    function setAction(action) {
        const review = state?.review;
        if (!review || review.busy || !state.enabled || review.payment.status !== 'pending'
            || (action === 'approve' && !canApprove(review.payment))) return;
        review.action = action;
        const approve = action === 'approve';
        $('approve').setAttribute('aria-expanded', String(approve));
        $('reject').setAttribute('aria-expanded', String(!approve));
        for (const [id, enabled] of [['verification', approve], ['rejection', !approve]]) {
            show(id, enabled);
            $(id).disabled = !enabled;
        }
        $('form').reset();
        for (const id of ['reference', 'amount', 'currency', 'verified']) $(id).required = approve;
        $('reason').required = !approve;
        $('submit').disabled = false;
        $('submit').textContent = approve ? 'Confirm approval' : 'Confirm rejection';
        $('error').textContent = '';
        show('form', true);
        $(approve ? 'reference' : 'reason').focus();
    }

    function decisionData(review) {
        const data = { payment_id: idText(review.payment.payment_id), decision: review.action };
        if (review.action === 'reject') {
            const reason = $('reason').value.trim();
            if (!reason || new TextEncoder().encode(reason).length > 500) {
                throw new Error('Enter a rejection reason of up to 500 bytes.');
            }
            return { ...data, reason };
        }
        const verified_currency = $('currency').value.trim().toUpperCase();
        const verified_reference = $('reference').value.trim();
        const verified_amount_minor = verifiedMinor($('amount').value, verified_currency);
        if (!/^[A-Z0-9][A-Z0-9-]{4,127}$/i.test(verified_reference) || !verified_amount_minor || !$('verified').checked) {
            throw new Error('Enter the verified reference, a valid positive amount and currency, and confirm receipt in the receiving account.');
        }
        return { ...data, verified: true, verified_reference, verified_amount_minor, verified_currency,
            verified_payment_method_id: idText(review.payment.payment_method_id) };
    }

    async function submit(event) {
        event.preventDefault();
        const review = state?.review;
        if (!review?.action || review.busy || !state.enabled || !isCurrent(session)
            || (review.action === 'approve' && !canApprove(review.payment))) return;
        let body;
        try { body = decisionData(review); }
        catch (error) { $('error').textContent = error.message; return; }

        const version = session;
        review.busy = true;
        for (const id of ['submit', 'approve', 'reject', 'close']) $(id).disabled = true;
        $('error').textContent = 'Submitting decision…';
        try {
            const result = await EchoTraceAPI.post('admin/billing/decision', body);
            if (!isCurrent(version) || state.review !== review) return;
            const expected = review.action === 'approve' ? 'approved' : 'rejected';
            if (result?.success !== true || idText(result.payment_id) !== body.payment_id || result.status !== expected) {
                throw new Error('The decision could not be confirmed.');
            }
            closeReview();
            state.payments = state.payments.filter((payment) => idText(payment.payment_id) !== body.payment_id);
            renderQueue();
            await load(false, 'Payment #' + body.payment_id + ' ' + expected + '.');
            await loadManagement();
        } catch (error) {
            if (!isCurrent(version) || state.review !== review) return;
            if (!error.status || error.status === 409 || error.status >= 500) {
                closeReview();
                await load(false, (error.message || 'The decision could not be confirmed.') + ' Review the refreshed queue before retrying.');
            } else {
                review.busy = false;
                $('error').textContent = error.message || 'The decision was declined.';
                $('submit').disabled = $('close').disabled = false;
                $('approve').disabled = !canApprove(review.payment);
                $('reject').disabled = !state.enabled || review.payment.status !== 'pending';
            }
        }
    }

    function closeReview() {
        clearReview();
        if ($('review').open) $('review').close();
    }

    function bind() {
        if (bound) return;
        bound = true;
        $('refresh').addEventListener('click', () => { load(); loadManagement(); });
        $('management-refresh').addEventListener('click', () => loadManagement(false, 'Billing data refreshed.'));
        $('payment-status').addEventListener('change', () => load());
        $('subscriber-more').addEventListener('click', () => loadManagement(true));
        $('plan-id').addEventListener('change', fillPlan);
        $('version-plan').addEventListener('change', fillVersion);
        for (const [key, label] of Object.entries(features)) {
            const check = node('input');
            check.type = 'checkbox';
            check.value = key;
            const field = node('label', null, 'flex items-center gap-2 text-sm');
            field.append(check, document.createTextNode(label));
            $('features').append(field);
        }
        $('plan-form').addEventListener('submit', (event) => {
            event.preventDefault();
            const id = $('plan-id').value;
            if (!window.confirm('Save this plan and its availability?')) return;
            manage('plan', { action: id ? 'edit' : 'create', plan_id: id,
                code: $('plan-code').value.trim(), display_name: $('plan-name').value.trim(), available: $('plan-available').checked });
        });
        $('version-form').addEventListener('submit', (event) => {
            event.preventDefault();
            const action = event.submitter?.value === 'retire' ? 'retire' : 'publish';
            const body = { action, plan_id: $('version-plan').value, billing_interval: 'monthly' };
            if (action === 'publish') {
                const plan = selectedPlan('version-plan');
                const free = plan?.code === 'free';
                const price = $('price').value.trim();
                if (!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(price) || !$('limit').value) {
                    $('management-status').textContent = 'Supply a price with up to two decimals and a scan allowance.';
                    return;
                }
                const [whole, fraction = ''] = price.split('.');
                const priceMinor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
                if ((free && priceMinor !== 0n) || (!free && (priceMinor < 2000n || priceMinor > 5000n))) {
                    $('management-status').textContent = free
                        ? 'The Free plan must be PHP 0.'
                        : 'Monthly paid plans must use an approved PHP price from 20 to 50.';
                    return;
                }
                if (priceMinor > BigInt(Number.MAX_SAFE_INTEGER)) {
                    $('management-status').textContent = 'Price exceeds the supported exact amount range.';
                    return;
                }
                body.price_minor = Number(priceMinor);
                body.scan_limit = Number($('limit').value);
                body.quota_window = $('window').value;
                body.features = [...$('features').querySelectorAll('input:checked')].map(control => control.value);
            }
            if (window.confirm(action === 'publish' ? 'Publish these monthly terms for future purchases?' : 'Retire this monthly version from future purchases?')) manage('plan', body);
        });
        $('subscribers').addEventListener('click', (event) => {
            const id = event.target.closest('button[data-cancel-account]')?.dataset.cancelAccount;
            if (!id || !state?.management?.enabled || state.manageBusy) return;
            const reason = window.prompt('Enter a reason to schedule cancellation at the end of this paid term.');
            if (reason?.trim() && window.confirm('Schedule cancellation at the end of the paid term?')) {
                manage('cancel', { account_id: id, reason: reason.trim() });
            }
        });
        $('more').addEventListener('click', () => load(true));
        $('queue').addEventListener('click', (event) => {
            const id = event.target.closest('button[data-review]')?.dataset.review;
            if (id) openReview(state?.payments.find((payment) => idText(payment.payment_id) === id));
        });
        $('close').addEventListener('click', closeReview);
        $('review').addEventListener('cancel', (event) => {
            event.preventDefault();
            if (!state?.review?.busy) closeReview();
        });
        $('proof').addEventListener('click', preview);
        $('approve').addEventListener('click', () => setAction('approve'));
        $('reject').addEventListener('click', () => setAction('reject'));
        $('form').addEventListener('submit', submit);
        window.addEventListener('storage', (event) => {
            if (!event.key || ['echotrace_user', 'echotrace_token'].includes(event.key)) sessionChanged();
        });
    }

    function open() {
        const owner = adminId();
        if (!owner || document.getElementById('view-admin').classList.contains('hidden')) return;
        if (state?.owner === owner) return;
        bind();
        leave();
        state = { owner, payments: [], more: false, enabled: false, loading: false, review: null };
        $('payment-status').value = 'pending';
        $('management-status').textContent = 'Loading subscriber, revenue, and plan data…';
        load();
        loadManagement();
    }

    function leave() {
        if (!bound) return;
        session++;
        closeReview();
        state = null;
        for (const id of ['queue', 'catalog', 'mode', 'management-status', 'management-summary', 'subscribers', 'revenue', 'plan-id', 'version-plan']) $(id).replaceChildren();
        $('plan-form').reset();
        $('version-form').reset();
        $('plan-controls').disabled = $('version-controls').disabled = true;
        $('subscriber-more').hidden = true;
        $('management-refresh').disabled = false;
        $('management-refresh').removeAttribute('aria-busy');
        $('management-refresh-label').textContent = 'Refresh billing data';
        notice();
        show('catalog-panel', false);
        show('more', false);
    }

    function sessionChanged() {
        if (!state || state.owner === adminId()) return;
        leave();
        if (!document.getElementById('admin-tab-billing').classList.contains('hidden')) open();
    }

    return { open, leave, sessionChanged };
})();
