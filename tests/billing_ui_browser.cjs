const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const puppeteer = require('puppeteer-core');

const root = path.join(__dirname, '..');
const assets = path.join(root, 'frontend');
const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const account = (id) => ({ id, username: 'fixture' + id, role: 'user' });
const free = { current: { code: 'free', display_name: 'Free', starts_at: null, expires_at: null },
    scheduled: null, pending_changes: [], quota: { limit: null, used: 0, reserved: 0, remaining: null } };
const mockOrigin = 'http://127.0.0.1:28291';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHEcAAAAASUVORK5CYII=', 'base64');

async function usingBrowser(action) {
    const fixtureRoot = fs.realpathSync(require('node:os').tmpdir());
    const profile = fs.mkdtempSync(path.join(fixtureRoot, 'echotrace-billing-ui-browser-'));
    let browser;
    try {
        browser = await puppeteer.launch({
            executablePath: process.env.BILLING_BROWSER_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
            userDataDir: profile,
            timeout: 20000,
            protocolTimeout: 20000,
            args: ['--disable-background-networking', '--disable-component-update', '--disable-sync',
                '--disable-default-apps', '--disable-extensions', '--no-first-run', '--renderer-process-limit=2',
                '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
        });
        await action(browser);
    } finally {
        try { await browser?.close(); }
        finally {
            const resolved = fs.realpathSync(profile);
            assert.equal(path.dirname(resolved).toLowerCase(), fixtureRoot.toLowerCase());
            assert.match(path.basename(resolved), /^echotrace-billing-ui-browser-[A-Za-z0-9]+$/);
            fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    }
}

async function pageFor(browser, origin, session, mock) {
    const page = await browser.newPage();
    const sessionClient = await page.createCDPSession();
    await sessionClient.send('Page.setDownloadBehavior', { behavior: 'deny' });
    page.setDefaultTimeout(12000);
    await page.evaluateOnNewDocument((expected, user) => {
        if (location.origin === expected && user) {
            sessionStorage.setItem('echotrace_token', user.token);
            sessionStorage.setItem('echotrace_user', JSON.stringify(user.profile));
        }
    }, origin, session);
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const url = new URL(request.url());
        if (url.protocol === 'data:' || url.protocol === 'blob:') return request.continue();
        if (url.origin !== origin) return request.abort();
        if (!mock) return request.continue();
        const route = url.searchParams.get('route');
        if (route) return mock(request, url, route);
        const relative = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const file = path.resolve(assets, relative);
        if (file.startsWith(assets + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
            return request.respond({ status: 200, contentType: type[path.extname(file)], body: fs.readFileSync(file) });
        }
        return request.respond({ status: 404 });
    });
    return page;
}

function contains(page, selector, text) {
    return page.waitForFunction((query, phrase) => document.querySelector(query)?.innerText.includes(phrase), {}, selector, text);
}

async function putProof(page) {
    await page.$eval('#billing-reference', (input) => { input.value = 'FIXTURE-UI-REFERENCE'; });
    await page.$eval('#billing-image', (input, encoded) => {
        const data = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([data], 'fixture.png', { type: 'image/png' }));
        input.files = transfer.files;
    }, png.toString('base64'));
}

async function openQuote(page) {
    await page.waitForSelector('[data-plan]:enabled', { visible: true });
    await page.click('[data-plan]:enabled');
    await page.select('#billing-method', '1');
    await page.click('#billing-quote-button');
}

async function confirmPayment(page) {
    await page.click('#billing-review-button');
    await page.waitForSelector('#billing-confirm[open]');
    await page.evaluate(() => {
        const button = document.getElementById('billing-send');
        button.click();
        button.click();
    });
}

const real = process.env.BILLING_BROWSER_FIXTURE ? JSON.parse(process.env.BILLING_BROWSER_FIXTURE) : null;

test('billing UI handles catalog, expiry, payment review, failures, session expiry, and responsive dashboard navigation',
    { skip: !!real, timeout: 90000 }, async () => usingBrowser(async (browser) => {
        let enabled = false;
        let expired = false;
        let failCatalog = false;
        let emptyCatalog = false;
        let duplicateReference = false;
        let shortQuote = false;
        let submitted = 0;
        let quoted = 0;
        let proofDownloads = 0;
        let history = [];
        const plan = { plan_version_id: '71', code: 'basic_pro', display_name: '<UI fixture plan>', billing_interval: 'monthly',
            price_minor: '2987', currency: 'PHP', scan_limit: 12, quota_window: 'monthly',
            entitlements_json: '{"rag_query":true,"screenshot_ocr":false,"unknown_feature":true}' };
        const historicalYearlyPlan = { ...plan, plan_version_id: '72', display_name: 'Historical yearly plan',
            billing_interval: 'yearly', price_minor: '24000' };
        const method = { payment_method_id: 1, display_name: 'Fixture bank transfer' };
        const payment = (status, id) => ({ payment_id: id, status, amount_minor: '2987', currency: 'PHP',
            payment_method: method.display_name, created_at: '2026-12-03 06:22:00.000000', has_proof: id === 1,
            decision_reason: status === 'rejected' ? '<Reference did not match>' : null });

        const mock = async (request, url, route) => {
            const json = (data, status = 200) => request.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
            const ok = (data) => json({ success: true, ...data });
            if (route.startsWith('billing/') && (expired || request.headers().authorization !== 'Bearer test-token')) {
                return json({ success: false, error: 'Sign in required.' }, 401);
            }
            switch (route) {
                case 'billing/subscription': return ok(free);
                case 'billing/plans': return failCatalog ? json({ success: false, error: 'Catalog unavailable.' }, 503)
                    : ok({ enabled, plans: enabled && !emptyCatalog ? [plan, historicalYearlyPlan] : [], payment_methods: enabled ? [method] : [] });
                case 'billing/payments': return ok({ payments: history });
                case 'billing/quote': {
                    quoted++;
                    assert.deepEqual(JSON.parse(request.postData()), { plan_version_id: '71', payment_method_id: '1' });
                    return ok({ intent_id: quoted, plan_version_id: '71', amount_minor: '2987', currency: 'PHP',
                        expires_at: new Date(Date.now() + (shortQuote ? 1500 : 120000)).toISOString(),
                        payment_method: { ...method, instructions: 'Isolated fixture instructions' } });
                }
                case 'billing/submit': {
                    submitted++;
                    const body = await request.fetchPostData();
                    assert.match(body, /name="amount_minor"\r\n\r\n2987/);
                    assert.match(body, /name="reference"\r\n\r\nFIXTURE-UI-(REFERENCE|CORRECTED)/);
                    assert.match(body, /name="proof"; filename="fixture\.png"/);
                    if (duplicateReference) return json({ success: false, error: 'Transaction reference was already submitted.' }, 409);
                    history = [payment('pending', 1), payment('approved', 2), payment('rejected', 3)];
                    return json({ success: true, status: 'pending', payment_id: 1 }, 201);
                }
                case 'billing/proof':
                    assert.equal(url.searchParams.get('id'), '1');
                    proofDownloads++;
                    return request.respond({ status: 200, contentType: 'image/png', body: png });
                case 'scan/history': return ok({ history: [], scans: [] });
                default: return ok({});
            }
        };

        const guest = await pageFor(browser, mockOrigin, null, mock);
        await guest.goto(mockOrigin + '/#billing');
        await guest.waitForSelector('#view-login:not(.hidden)');
        await guest.close();

        const page = await pageFor(browser, mockOrigin, { token: 'test-token', profile: account(1) }, mock);
        await page.goto(mockOrigin + '/#dashboard');
        await page.waitForSelector('#view-dashboard:not(.hidden)');
        await page.click('#view-dashboard a[href="#billing"]');
        await contains(page, '#billing-overview', 'You have no active paid subscription.');
        await contains(page, '#billing-quota', 'No configured limit');
        await contains(page, '#billing-plans', 'Billing is currently disabled.');
        await contains(page, '#billing-payments', 'No payments submitted yet.');
        assert.equal(await page.$('[data-plan]'), null);

        failCatalog = true;
        await page.click('#billing-refresh');
        await contains(page, '#billing-plans', 'Catalog unavailable.');
        await contains(page, '#billing-notice', 'Refresh billing to try again.');
        failCatalog = false;
        enabled = true;
        emptyCatalog = true;
        await page.click('#billing-refresh');
        await contains(page, '#billing-plans', 'No paid plan versions are available.');
        emptyCatalog = false;
        await page.click('#billing-refresh');
        await contains(page, '#billing-plans', '₱29.87 PHP');
        await contains(page, '#billing-plans', '12 scans per month');
        await contains(page, '#billing-plans', 'RAG Copilot queries');
        const text = await page.$eval('#billing-plans', (node) => node.textContent);
        assert.doesNotMatch(text, /yearly|Historical yearly plan/i, 'Historical yearly offers are not shown to customers');
        assert.ok(await page.$('[data-plan="71"]'), 'Monthly paid plan remains selectable');
        assert.equal(await page.$('[data-plan="72"]'), null, 'Yearly plan cannot be selected');
        assert.match(text, /<UI fixture plan>/);
        assert.doesNotMatch(text, /Screenshot OCR|unknown_feature/);
        assert.equal(await page.$('#billing-plans img'), null);

        await openQuote(page);
        await contains(page, '#billing-quote-details', 'Isolated fixture instructions');
        await putProof(page);
        await page.click('#billing-review-button');
        await page.waitForSelector('#billing-confirm[open]');
        await page.keyboard.press('Escape');
        assert.equal(submitted, 0);
        duplicateReference = true;
        await confirmPayment(page);
        await contains(page, '#billing-payment-error', 'Transaction reference was already submitted.');
        assert.equal(submitted, 1);
        assert.equal(await page.$eval('#billing-image', (input) => input.files.length), 1);
        duplicateReference = false;
        await page.$eval('#billing-reference', (input) => { input.value = 'FIXTURE-UI-CORRECTED'; });
        await confirmPayment(page);
        await contains(page, '#billing-payments', 'Pending review');
        await contains(page, '#billing-payments', 'Approved');
        await contains(page, '#billing-payments', 'Rejected');
        await contains(page, '#billing-payments', '<Reference did not match>');
        await contains(page, '#billing-overview', 'Free access');
        assert.equal(submitted, 2);

        await page.evaluate(() => {
            const original = URL.createObjectURL.bind(URL);
            URL.createObjectURL = (blob) => {
                window.fixtureProofType = blob.type;
                return original(blob);
            };
        });
        await page.click('[data-proof]');
        await contains(page, '#billing-history-notice', 'Proof download started.');
        assert.equal(await page.evaluate(() => window.fixtureProofType), 'image/png');
        assert.equal(proofDownloads, 1);

        for (const width of [320, 390, 768, 1440]) {
            await page.setViewport({ width, height: 900 });
            const widths = await page.evaluate(() => ({
                viewport: document.documentElement.clientWidth, page: document.documentElement.scrollWidth,
                history: document.getElementById('billing-payments').getBoundingClientRect().right
            }));
            assert.ok(widths.page <= widths.viewport + 1 && widths.history <= widths.viewport, 'Responsive width ' + width);
        }

        shortQuote = true;
        await openQuote(page);
        await contains(page, '#billing-quote-status', 'Expired quote.');
        assert.equal(await page.$eval('#billing-submit-form', (node) => node.classList.contains('hidden')), true);

        expired = true;
        await page.click('#billing-refresh');
        await page.waitForSelector('#view-login:not(.hidden)');
        await contains(page, '#login-error', 'Your session expired.');
        assert.equal(await page.$eval('#billing-payments', (node) => node.textContent), '');
        assert.equal(await page.$eval('#billing-quote-details', (node) => node.textContent), '');
    }));

test('billing UI submits a real disposable payment and proof remains owner-only',
    { skip: !real, timeout: 90000 }, async () => usingBrowser(async (browser) => {
        assert.match(real.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
        const page = await pageFor(browser, real.origin, { token: real.owner, profile: account(6) });
        await page.goto(real.origin + '/#billing');
        await contains(page, '#billing-overview', 'Free access');
        await contains(page, '#billing-plans', 'Basic/Pro');
        await openQuote(page);
        await contains(page, '#billing-quote-details', 'Synthetic fixture instructions');
        await page.$eval('#billing-reference', (input) => { input.value = 'FIXTURE-UI-REFERENCE'; });
        const input = await page.$('#billing-image');
        await input.uploadFile(real.png);
        await confirmPayment(page);
        try {
            await contains(page, '#billing-payments', 'Pending review');
        } catch (error) {
            const notice = await page.evaluate(() => ['billing-payment-error','billing-notice','billing-history-notice']
                .map(id => document.getElementById(id)?.textContent).filter(Boolean).join(' | '));
            throw new Error('Disposable browser did not show the pending payment. ' + notice, { cause: error });
        }
        await contains(page, '#billing-overview', 'Free access');
        const paymentId = await page.$eval('[data-proof]', (button) => button.dataset.proof);
        const api = real.origin + '/backend/api/index.php?route=';
        const proof = await fetch(api + 'billing/proof&id=' + paymentId, { headers: { Authorization: 'Bearer ' + real.owner } });
        assert.equal(proof.status, 200);
        assert.equal(proof.headers.get('content-type'), 'image/png');
        const foreign = await fetch(api + 'billing/proof&id=' + paymentId, { headers: { Authorization: 'Bearer ' + real.other } });
        assert.equal(foreign.status, 404);
        const foreignHistory = await fetch(api + 'billing/payments', { headers: { Authorization: 'Bearer ' + real.other } });
        assert.ok(!(await foreignHistory.json()).payments.some((payment) => String(payment.payment_id) === paymentId));
        const decision = await fetch(api + 'admin/billing/decision', { method: 'POST',
            headers: { Authorization: 'Bearer ' + real.admin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ payment_id: paymentId, decision: 'approve', verified: true,
                verified_reference: 'FIXTURE-UI-REFERENCE', verified_amount_minor: '2337', verified_currency: 'PHP', verified_payment_method_id: 1 })
        });
        assert.equal(decision.status, 200, await decision.text());
        await page.click('#billing-refresh');
        await contains(page, '#billing-payments', 'Approved');
        await contains(page, '#billing-overview', 'Active');
        await contains(page, '#billing-quota', 'Remaining');
        await page.waitForSelector('#billing-cancel:enabled', { visible: true });
        page.once('dialog', (dialog) => dialog.accept());
        await page.click('#billing-cancel');
        await contains(page, '#billing-changes', 'Cancellation');
        await contains(page, '#billing-overview', 'Active');
        assert.ok(await page.$eval('#billing-cancel', (button) => button.disabled));
    }));


// Admin approval remains an explicit action even when billing has a payment proof.
test('admin queue and proof stay read-only while billing is disabled', { skip: !!real, timeout: 120000 },
    async () => usingBrowser(async (browser) => {
        let writes = 0;
        let catalogWrites = 0;
        const mock = (request, url, route) => {
            const data = route === 'admin/billing/payments' ? { payments: [
                { payment_id: '42', user_id: 8, status: 'pending', amount_minor: '2337', currency: 'PHP',
                    payment_method: 'Fixture method', payment_method_id: 1, reference_normalized: 'FIXTURE-DISABLED',
                    created_at: '2026-12-03 06:22:00', has_proof: 1 }
            ] } : route === 'billing/plans' ? { enabled: false, plans: [], payment_methods: [] }
                : route === 'admin/billing/overview' ? { enabled: false, catalog_management_enabled: true,
                    subscribers: [], plans: [{ plan_id: '1', code: 'free', display_name: 'Free', is_available: 1 }],
                    versions: [{ billing_interval: 'yearly' }], payment_counts: [], revenue: [] } : {};
            if (route === 'admin/billing/decision') writes++;
            if (route === 'admin/billing/plan') catalogWrites++;
            if (route === 'admin/billing/proof') {
                assert.equal(url.searchParams.get('id'), '42');
                return request.respond({ status: 200, contentType: 'image/png', body: png });
            }
            return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, ...data }) });
        };
        const page = await pageFor(browser, mockOrigin, { token: 'test-admin', profile: { ...account(4), role: 'admin' } }, mock);
        await page.goto(mockOrigin + '/#admin?tab=billing');
        await contains(page, '#admin-billing-mode', 'read-only');
        await page.waitForSelector('#admin-billing-plan-controls:enabled');
        await page.waitForSelector('#admin-billing-version-controls:enabled');
        await contains(page, '#admin-billing-management-status', 'Historical yearly records remain unchanged');
        assert.equal(await page.$eval('#admin-billing-period', (input) => input.value), 'monthly');
        assert.equal(await page.$('#admin-billing-period option[value="yearly"]'), null,
            'Admin has no yearly publication option');
        await page.click('[data-review="42"]');
        assert.equal(await page.$eval('#admin-billing-approve', (button) => button.disabled), true);
        assert.equal(await page.$eval('#admin-billing-reject', (button) => button.disabled), true);
        await page.click('#admin-billing-proof');
        await page.waitForSelector('#admin-billing-preview img[src^="blob:"]');
        assert.equal(writes, 0);
        await page.keyboard.press('Escape');
        await page.waitForSelector('#admin-billing-review:not([open])');
        assert.equal(await page.$('#admin-billing-preview img'), null);
        await page.evaluate(() => { window.confirm = () => true; });
        await page.type('#admin-billing-plan-code', 'fixture_config');
        await page.type('#admin-billing-plan-name', 'Fixture Config');
        await page.click('#admin-billing-plan-available');
        await page.click('#admin-billing-plan-form button[type="submit"]');
        await page.waitForFunction(() => document.querySelector('#admin-billing-management-status')?.textContent.includes('Plan settings saved.'));
        assert.equal(catalogWrites, 1, 'Admin catalog configuration is available while billing operations remain disabled');
        assert.equal(writes, 0, 'Billing-disabled admin actions do not submit payment decisions');
    }));

test('admin browser reviews disposable payments, preserves private proof and enforces admin and self-approval rules',
    { skip: !real, timeout: 120000 }, async () => usingBrowser(async (browser) => {
        assert.match(real.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
        const api = real.origin + '/backend/api/index.php?route=';
        const auth = (token) => ({ Authorization: 'Bearer ' + token });
        const post = (route, token, data) => fetch(api + route, { method: 'POST',
            headers: { ...auth(token), 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        let proofIndex = 0;
        async function payment(token, reference) {
            const quoted = await post('billing/quote', token, { plan_version_id: 1, payment_method_id: 1 });
            assert.equal(quoted.status, 201, 'Fixture quote');
            const quote = await quoted.json();
            const form = new FormData();
            for (const [key, value] of Object.entries({ intent_id: quote.intent_id,
                amount_minor: quote.amount_minor, currency: quote.currency, payment_method_id: 1, reference })) {
                form.append(key, value);
            }
            form.append('proof', new Blob([fs.readFileSync(real.proofs[proofIndex++])], { type: 'image/png' }), 'fixture.png');
            const submitted = await fetch(api + 'billing/submit', { method: 'POST', headers: auth(token), body: form });
            assert.equal(submitted.status, 201, 'Fixture payment');
            return String((await submitted.json()).payment_id);
        }

        const approved = await payment(real.review_owner, 'FIXTURE-ADMIN-APPROVE');
        const rejected = await payment(real.other, 'FIXTURE-ADMIN-REJECT');
        const own = await payment(real.admin, 'FIXTURE-ADMIN-OWN');

        const regular = await pageFor(browser, real.origin, { token: real.other, profile: account(7) });
        await regular.goto(real.origin + '/#admin?tab=billing');
        await regular.waitForSelector('#view-dashboard:not(.hidden)');
        assert.equal(await regular.$eval('#view-admin', (panel) => panel.classList.contains('hidden')), true);
        await regular.close();
        assert.equal((await fetch(api + 'admin/billing/payments', { headers: auth(real.other) })).status, 403);
        assert.equal((await fetch(api + 'admin/billing/proof&id=' + rejected, { headers: auth(real.other) })).status, 403);
        assert.equal((await fetch(api + 'billing/proof&id=' + rejected, { headers: auth(real.other) })).status, 200);
        assert.equal((await fetch(api + 'billing/proof&id=' + approved, { headers: auth(real.other) })).status, 404);
        assert.equal((await fetch(api + 'admin/billing/proof&id=' + approved)).status, 401);
        assert.equal((await post('admin/billing/decision', real.other,
            { payment_id: rejected, decision: 'reject', reason: 'Fixture probe' })).status, 403);

        const page = await pageFor(browser, real.origin, { token: real.admin, profile: { ...account(4), role: 'admin' } });
        let decisions = 0;
        page.on('request', (request) => {
            if (request.method() === 'POST' && new URL(request.url()).searchParams.get('route') === 'admin/billing/decision') decisions++;
        });
        await page.goto(real.origin + '/#admin?tab=billing');
        await contains(page, '#admin-billing-queue', 'FIXTURE-ADMIN-APPROVE');
        await contains(page, '#admin-billing-catalog', 'Basic/Pro');
        assert.equal(await page.$eval('#tab-billing-btn', (tab) => tab.getAttribute('aria-selected')), 'true');

        for (const width of [320, 390, 768, 1024, 1440]) {
            await page.setViewport({ width, height: 900 });
            const fit = await page.$eval('#admin-billing-queue', (queue) =>
                queue.getBoundingClientRect().right <= document.documentElement.clientWidth
                && [...queue.querySelectorAll('article')].every((card) => card.scrollWidth <= card.clientWidth + 1));
            assert.ok(fit, 'Billing queue fits at ' + width + ' pixels');
        }
        await page.click('#tab-users-btn');
        await page.waitForSelector('#admin-tab-users:not(.hidden)');
        await page.click('#tab-dashboard-btn');
        await page.waitForSelector('#admin-tab-dashboard:not(.hidden)');
        await page.click('#tab-billing-btn');
        await contains(page, '#admin-billing-catalog', 'Basic/Pro');

        await page.click('[data-review="' + own + '"]');
        await contains(page, '#admin-billing-restriction', 'You cannot approve your own payment.');
        assert.equal(await page.$eval('#admin-billing-approve', (button) => button.disabled), true);
        await page.keyboard.press('Escape');
        await page.waitForSelector('#admin-billing-review:not([open])');
        const verification = { verified: true, verified_reference: 'FIXTURE-ADMIN-OWN',
            verified_amount_minor: '2337', verified_currency: 'PHP', verified_payment_method_id: 1 };
        assert.equal((await post('admin/billing/decision', real.admin,
            { ...verification, payment_id: own, decision: 'approve' })).status, 403);

        await page.setViewport({ width: 320, height: 900 });
        await page.click('[data-review="' + approved + '"]');
        assert.ok(await page.$eval('#admin-billing-review', (dialog) => {
            const bounds = dialog.getBoundingClientRect();
            return bounds.left >= 0 && bounds.right <= window.innerWidth && dialog.scrollWidth <= dialog.clientWidth + 1;
        }), 'Approval dialog fits at 320 pixels');
        await page.click('#admin-billing-proof');
        await page.waitForSelector('#admin-billing-preview img[src^="blob:"]');
        await page.waitForSelector('#admin-billing-preview a[download="payment-proof.png"]');
        assert.equal(decisions, 0, 'Viewing proof does not submit a decision');
        await page.click('#admin-billing-approve');
        assert.equal(await page.$eval('#admin-billing-reference', (field) => field.value), '');
        await page.type('#admin-billing-reference', 'FIXTURE-WRONG-REFERENCE');
        await page.type('#admin-billing-amount', '23.37');
        await page.type('#admin-billing-currency', 'PHP');
        await page.click('#admin-billing-submit');
        assert.equal(decisions, 0, 'Receiving-account confirmation is required');
        await page.click('#admin-billing-verified');
        await page.click('#admin-billing-submit');
        await contains(page, '#admin-billing-error', 'Confirm receipt against the payment account');
        await page.$eval('#admin-billing-reference', (field) => { field.value = 'FIXTURE-ADMIN-APPROVE'; });
        await page.evaluate(() => {
            const button = document.getElementById('admin-billing-submit');
            button.click();
            button.click();
        });
        await contains(page, '#admin-billing-notice', 'Payment #' + approved + ' approved.');
        assert.equal(decisions, 2, 'Only one valid approval request followed the rejected mismatch');
        assert.equal(await page.$('[data-review="' + approved + '"]'), null);
        assert.equal(await page.$('#admin-billing-preview img'), null);

        await page.select('#admin-billing-payment-status', 'all');
        await page.waitForSelector('[data-review="' + rejected + '"]');
        await page.waitForSelector('#admin-billing-refresh:enabled');
        await page.click('[data-review="' + rejected + '"]');
        await page.click('#admin-billing-reject');
        await page.click('#admin-billing-submit');
        assert.equal(decisions, 2, 'Empty rejection reason cannot submit');
        await page.type('#admin-billing-reason', 'Fixture transfer was not received.');
        await page.click('#admin-billing-submit');
        await contains(page, '#admin-billing-notice', 'Payment #' + rejected + ' rejected.');
        assert.equal(decisions, 3);
        await contains(page, '#admin-billing-queue', 'Rejected');
        assert.ok(await page.$('[data-review="' + rejected + '"]'), 'Rejected payments remain available in the all-status history view');
        const records = await (await fetch(api + 'billing/payments', { headers: auth(real.other) })).json();
        const record = records.payments.find((item) => String(item.payment_id) === rejected);
        assert.equal(record.decision_reason, 'Fixture transfer was not received.');

        await page.waitForSelector('#admin-billing-plan-controls:enabled');
        await contains(page, '#admin-billing-revenue', 'approved payments');
        await page.select('#admin-billing-plan-id', '');
        await page.type('#admin-billing-plan-code', 'fixture_browser');
        await page.type('#admin-billing-plan-name', 'Fixture browser tier');
        await page.click('#admin-billing-plan-available');
        page.once('dialog', (dialog) => dialog.accept());
        await page.click('#admin-billing-plan-form button[type="submit"]');
        await contains(page, '#admin-billing-management-status', 'Plan settings saved');
        const newPlan = await page.$eval('#admin-billing-version-plan', (select) =>
            [...select.options].find((option) => option.textContent === 'Fixture browser tier').value);
        await page.select('#admin-billing-version-plan', newPlan);
        await page.type('#admin-billing-price', '26.43');
        await page.type('#admin-billing-limit', '12');
        page.once('dialog', (dialog) => dialog.accept());
        await page.click('#admin-billing-version-form button[value="publish"]');
        await page.waitForFunction(() => document.getElementById('admin-billing-management-status').textContent.includes('Plan settings saved')
            && !document.getElementById('admin-billing-version-controls').disabled);
        const catalog = await (await fetch(api + 'billing/plans', { headers: auth(real.other) })).json();
        assert.equal(String(catalog.plans.find((plan) => plan.code === 'fixture_browser')?.price_minor), '2643');
    }));

