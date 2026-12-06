const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../frontend/js/app.js'), 'utf8');
const start = app.indexOf('let screenshotFiles = [];');
const end = app.indexOf('window.submitScreenshotAnalysis = submitScreenshotAnalysis;');
assert.ok(start >= 0 && end > start);
const screenshotActions = app.slice(start, end) + 'window.submitScreenshotAnalysis = submitScreenshotAnalysis;';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function element() {
    const classes = new Set();
    return {
        style: {},
        classList: {
            add: (...names) => names.forEach(name => classes.add(name)),
            remove: (...names) => names.forEach(name => classes.delete(name)),
            toggle: (name, force) => force ? classes.add(name) : classes.delete(name),
            contains: name => classes.has(name)
        },
        appendChild() {},
        setAttribute() {},
        removeAttribute() {},
        scrollIntoView() {},
        querySelectorAll: () => []
    };
}

function browser() {
    const elements = new Map();
    const uploads = [];
    const posts = [];
    const notifications = [];
    const textarea = { selectionStart: 4 };
    const document = {
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, element());
            return elements.get(id);
        },
        createElement: element,
        querySelector: () => textarea
    };
    const window = {};
    const context = vm.createContext({
        window, document, AbortController, TextEncoder,
        FormData: class { append() {} },
        URL: { createObjectURL: () => 'blob:fixture', revokeObjectURL() {} },
        console: { error() {} },
        escapeHtml: String,
        refreshAuditHistoryIfVisible() {},
        showNotification: message => notifications.push(message),
        EchoTraceAPI: {
            upload(route, form, options) {
                const request = { route, signal: options.signal, ...deferred() };
                uploads.push(request);
                return request.promise;
            },
            async post(route, payload, options) {
                posts.push({ route, payload, signal: options.signal });
                return { success: true, scan_id: 1 };
            }
        }
    });
    vm.runInContext(screenshotActions, context);
    return {
        ui: window,
        uploads,
        posts,
        notifications,
        node: document.getElementById,
        read: source => vm.runInContext(source, context),
        add(...names) {
            window.handleScreenshotFileSelection({
                target: { files: names.map(name => ({ name, size: 1024 })) }
            });
        },
        extract() { return window.runOcrExtractionPipeline(vm.runInContext('screenshotFiles', context)); },
        async complete(...texts) {
            const pending = this.extract();
            uploads.at(-1).resolve(ocrResponse(...texts));
            await pending;
        }
    };
}

function ocrResponse(...texts) {
    return {
        success: true,
        candidates: texts.map(text => ({ text, selected: true })),
        duplicates_removed: 2,
        warnings: ['Fixture warning']
    };
}

test('a new upload invalidates old OCR and cannot submit previous text', async () => {
    const page = browser();
    page.add('first.png');
    await page.complete('Old screenshot review');
    page.ui.toggleExtractedReview(0, true);
    const oldReview = page.read('extractedReviews[0]');
    assert.equal(page.node('btn-analyze-screenshots').disabled, false);

    page.add('second.png');
    assert.equal(page.read('screenshotFiles.length'), 2);
    assert.equal(page.read('extractedReviews.length'), 0);
    assert.equal(page.node('btn-analyze-screenshots').disabled, true);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts.length, 0);

    await page.complete('Current screenshot review');
    assert.equal(page.read('reviewCanBeConfirmed')(oldReview), false);
    page.ui.selectAllExtractedReviews(true);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts.length, 1);
    assert.equal(page.posts[0].payload.reviews.length, 1);
    assert.equal(page.posts[0].payload.reviews[0].text, 'Current screenshot review');
});

test('a failed second extraction clears old OCR and leaves manual cards intact', async () => {
    const page = browser();
    page.add('first.png');
    await page.complete('Stale review');
    page.ui.toggleExtractedReview(0, true);
    page.ui.addManualReviewCard();
    page.ui.updateExtractedReviewText(1, 'Typed review');

    const retry = page.extract();
    assert.equal(page.read('extractedReviews.length'), 1);
    page.uploads.at(-1).reject(new Error('OCR fixture failed'));
    await retry;
    assert.equal(page.read('extractedReviews[0].text'), 'Typed review');
    assert.equal(page.read('extractedDuplicatesRemoved'), 0);
    assert.equal(page.read('extractedOcrWarnings.length'), 0);
    assert.match(page.node('screenshot-error-msg').textContent, /OCR fixture failed/);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts.length, 0);
});

test('clearing screenshots removes OCR cards and allows separately confirmed manual text', async () => {
    const page = browser();
    page.add('first.png');
    await page.complete('From image');
    page.ui.selectAllExtractedReviews(true);
    page.ui.clearAllScreenshots();
    assert.equal(page.read('screenshotFiles.length'), 0);
    assert.equal(page.read('extractedReviews.length'), 0);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts.length, 0);

    page.ui.addManualReviewCard();
    page.ui.updateExtractedReviewText(0, 'Typed without a screenshot');
    page.ui.toggleExtractedReview(0, true);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts[0].payload.reviews[0].text, 'Typed without a screenshot');
    assert.equal(page.posts[0].payload.metadata.screenshot_count, 0);
    page.ui.clearAllScreenshotsAndReviews();
    assert.equal(page.read('extractedReviews.length'), 0);
});

test('removing one screenshot invalidates every OCR card for the old batch', async () => {
    const page = browser();
    page.add('first.png', 'second.png');
    await page.complete('First review', 'Second review');
    page.ui.selectAllExtractedReviews(true);
    page.ui.removeScreenshotFile(0);
    assert.equal(page.read('screenshotFiles.length'), 1);
    assert.equal(page.read('screenshotFiles[0].name'), 'second.png');
    assert.equal(page.read('extractedReviews.length'), 0);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts.length, 0);
});

test('OCR candidates start unchecked and only explicitly confirmed text is analyzed', async () => {
    const page = browser();
    page.add('first.png');
    await page.complete('Left unconfirmed', 'Review to edit');
    assert.equal(page.uploads[0].route, 'scan/screenshot-ocr');
    assert.equal(page.read('extractedReviews.every(review => review.selected === false)'), true);
    assert.equal(page.node('btn-analyze-screenshots').disabled, true);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts.length, 0);
    assert.match(page.node('screenshot-error-msg').textContent, /Confirm at least one/);

    page.ui.toggleExtractedReview(1, true);
    page.ui.updateExtractedReviewText(1, 'Corrected current review');
    page.ui.updateExtractedReviewAuthor(1, 'Edited author');
    page.ui.updateExtractedReviewRating(1, '4');
    assert.equal(page.read('extractedReviews[1].selected'), false);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts.length, 0);

    page.ui.toggleExtractedReview(1, true);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts.length, 1);
    const { route, payload } = page.posts[0];
    assert.equal(route, 'scan/manual-reviews');
    assert.equal(payload.source, 'screenshot_ocr');
    assert.equal(payload.metadata.confirmed_review_count, 1);
    assert.equal(payload.reviews.length, 1);
    assert.equal(payload.reviews[0].text, 'Corrected current review');
    assert.equal(payload.reviews[0].author, 'Edited author');
    assert.equal(payload.reviews[0].rating, 4);
    assert.equal(page.notifications.length, 1);
});

test('split and merge require reconfirmation and retain OCR batch membership', async () => {
    const page = browser();
    page.add('first.png');
    await page.complete('Good item');
    page.ui.toggleExtractedReview(0, true);
    page.ui.splitExtractedReview(0);
    assert.equal(page.read('extractedReviews.length'), 2);
    assert.equal(page.read('getConfirmedScreenshotReviews().length'), 0);
    page.ui.selectAllExtractedReviews(true);
    page.ui.mergeSelectedExtractedReviews();
    assert.equal(page.read('extractedReviews.length'), 1);
    assert.equal(page.read('getConfirmedScreenshotReviews().length'), 0);
    page.ui.toggleExtractedReview(0, true);
    assert.equal(page.read('getConfirmedScreenshotReviews().length'), 1);
    page.ui.deleteExtractedReview(0);
    assert.equal(page.node('btn-analyze-screenshots').disabled, true);

    await page.complete('New OCR text');
    page.ui.addManualReviewCard();
    page.ui.updateExtractedReviewText(1, 'Typed text');
    page.ui.selectAllExtractedReviews(true);
    page.ui.mergeSelectedExtractedReviews();
    page.ui.clearAllScreenshots();
    assert.equal(page.read('extractedReviews.length'), 0);
});

test('an aborted stale OCR response cannot restore reviews or alter newer controls', async () => {
    const page = browser();
    page.add('first.png');
    const old = page.extract();
    page.add('second.png');
    const current = page.extract();
    assert.equal(page.uploads[0].signal.aborted, true);
    page.uploads[0].resolve(ocrResponse('Stale response'));
    await old;
    assert.equal(page.read('extractedReviews.length'), 0);
    assert.equal(page.node('btn-extract-screenshots').disabled, true);

    page.uploads[1].resolve(ocrResponse('Current response'));
    await current;
    assert.equal(page.read('extractedReviews[0].text'), 'Current response');
    assert.equal(page.node('btn-extract-screenshots').disabled, false);
});

test('changing screenshots before analysis dispatch prevents the old request', async () => {
    const page = browser();
    const digest = deferred();
    page.ui.TextEncoder = TextEncoder;
    page.ui.crypto = { subtle: { digest: () => digest.promise } };
    page.add('first.png');
    await page.complete('Confirmed from first image');
    page.ui.toggleExtractedReview(0, true);

    const pending = page.ui.submitScreenshotAnalysis();
    page.add('second.png');
    digest.resolve(new ArrayBuffer(32));
    await pending;
    assert.equal(page.posts.length, 0);
    assert.equal(page.notifications.length, 0);
    assert.equal(page.node('btn-analyze-screenshots').disabled, true);
});

const queuedChanges = [
    ['unchecking a review', ui => ui.toggleExtractedReview(0, false)],
    ['clearing confirmations', ui => ui.selectAllExtractedReviews(false)],
    ['editing review text', ui => ui.updateExtractedReviewText(0, 'Corrected review')],
    ['editing the review author', ui => ui.updateExtractedReviewAuthor(0, 'Corrected author')],
    ['editing the review rating', ui => ui.updateExtractedReviewRating(0, '4')],
    ['removing a review', ui => ui.deleteExtractedReview(0)],
    ['splitting a review', ui => ui.splitExtractedReview(0)],
    ['merging reviews', ui => ui.mergeSelectedExtractedReviews(), 2],
    ['clearing all reviews', ui => ui.clearExtractedReviews()]
];

for (const [description, change, confirmedCount = 1] of queuedChanges) {
    test(description + ' cancels queued analysis before dispatch', async () => {
        const page = browser();
        const digest = deferred();
        page.ui.TextEncoder = TextEncoder;
        page.ui.crypto = { subtle: { digest: () => digest.promise } };
        page.add('first.png');
        await page.complete('Good item', 'Second review');
        for (let index = 0; index < confirmedCount; index += 1) {
            page.ui.toggleExtractedReview(index, true);
        }

        const pending = page.ui.submitScreenshotAnalysis();
        assert.equal(page.posts.length, 0);
        change(page.ui);
        assert.equal(page.read('getConfirmedScreenshotReviews().length'), 0);
        assert.equal(page.node('btn-extract-screenshots').disabled, false);
        digest.resolve(new ArrayBuffer(32));
        await pending;
        assert.equal(page.posts.length, 0);
        assert.equal(page.notifications.length, 0);
        assert.equal(page.node('btn-analyze-screenshots').disabled, true);
    });
}

test('a new confirmation sends only the corrected data while old queued work is discarded', async () => {
    const page = browser();
    const oldDigest = deferred();
    const currentDigest = deferred();
    const digests = [oldDigest, currentDigest];
    page.ui.TextEncoder = TextEncoder;
    page.ui.crypto = { subtle: { digest: () => digests.shift().promise } };
    page.add('first.png');
    await page.complete('Original review', 'Never confirmed');
    page.ui.toggleExtractedReview(0, true);

    const oldRequest = page.ui.submitScreenshotAnalysis();
    page.ui.updateExtractedReviewText(0, 'Corrected review');
    page.ui.updateExtractedReviewAuthor(0, 'Corrected author');
    page.ui.updateExtractedReviewRating(0, '4');
    page.ui.toggleExtractedReview(0, true);
    const currentRequest = page.ui.submitScreenshotAnalysis();

    oldDigest.resolve(new ArrayBuffer(32));
    await oldRequest;
    assert.equal(page.posts.length, 0);
    assert.equal(page.node('btn-extract-screenshots').disabled, true);
    currentDigest.resolve(new ArrayBuffer(32));
    await currentRequest;
    assert.equal(page.posts.length, 1);
    const { reviews, metadata } = page.posts[0].payload;
    assert.equal(metadata.confirmed_review_count, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(reviews)), [{
        id: 'ocr-1', text: 'Corrected review', author: 'Corrected author', rating: 4
    }]);
});

test('dispatch revalidates the selection after hashing even without a mutation handler', async () => {
    const page = browser();
    const digest = deferred();
    page.ui.TextEncoder = TextEncoder;
    page.ui.crypto = { subtle: { digest: () => digest.promise } };
    page.add('first.png');
    await page.complete('Original review');
    page.ui.toggleExtractedReview(0, true);

    const pending = page.ui.submitScreenshotAnalysis();
    page.read('extractedReviews[0].selected = false');
    digest.resolve(new ArrayBuffer(32));
    await pending;
    assert.equal(page.posts.length, 0);
    assert.match(page.node('screenshot-error-msg').textContent, /Reviews changed before analysis/);
});

for (const [description, text] of [
    ['U+0085 NEXT LINE', '\u0085'],
    ['U+200B ZERO WIDTH SPACE', '\u200B'],
    ['mixed Unicode whitespace and zero-width or ignorable characters', '\u0085\u00A0\u200B\u200D\u2060\uFE0F'],
    ['empty text', ''],
    ['ordinary whitespace', ' \t\n ']
]) {
    test(description + ' cannot be submitted through OCR or manual entry', async () => {
        const page = browser();
        page.add('first.png');
        await page.complete(text);
        assert.equal(page.read('extractedReviews.length'), 0);
        page.ui.selectAllExtractedReviews(true);
        await page.ui.submitScreenshotAnalysis();
        assert.equal(page.posts.length, 0);

        page.ui.addManualReviewCard();
        page.ui.updateExtractedReviewText(0, text);
        page.ui.toggleExtractedReview(0, true);
        page.ui.selectAllExtractedReviews(true);
        assert.equal(page.read('getConfirmedScreenshotReviews().length'), 0);

        // Verify the dispatch gate independently of the checkbox handlers.
        page.read('extractedReviews[0].selected = true');
        await page.ui.submitScreenshotAnalysis();
        assert.equal(page.posts.length, 0);
    });
}

test('meaningful English, Filipino, and Taglish text retains punctuation and combining marks', async () => {
    const page = browser();
    const texts = [
        'Caf\u0065\u0301 mug arrived early!',
        'Maayos ang pagkakabalot. Salamat!',
        'Ang ganda ng quality, worth it!'
    ];
    page.add('first.png');
    await page.complete(...texts);
    page.ui.selectAllExtractedReviews(true);
    await page.ui.submitScreenshotAnalysis();
    assert.equal(page.posts.length, 1);
    assert.deepEqual(Array.from(page.posts[0].payload.reviews, review => review.text), texts);
});

function queueAnalysis(page) {
    const hashes = [];
    page.ui.TextEncoder = TextEncoder;
    page.ui.crypto = {
        subtle: {
            digest(algorithm, bytes) {
                const request = { input: JSON.parse(new TextDecoder().decode(bytes)), ...deferred() };
                hashes.push(request);
                return request.promise;
            }
        }
    };
    page.ui.toggleExtractedReview(0, true);
    return { pending: page.ui.submitScreenshotAnalysis(), hashes };
}

test('a title edit during hashing uses an ID derived from the current title', async () => {
    const page = browser();
    page.add('first.png');
    await page.complete('Current review');
    page.node('screenshot-product-title').value = 'Original title';
    const { pending, hashes } = queueAnalysis(page);
    assert.equal(hashes[0].input.title, 'Original title');
    page.node('screenshot-product-title').value = '  Corrected title  ';
    hashes[0].resolve(new Uint8Array(32).fill(1).buffer);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.posts.length, 0);
    assert.equal(hashes[1].input.title, 'Corrected title');
    hashes[1].resolve(new Uint8Array(32).fill(2).buffer);
    await pending;
    assert.equal(page.posts.length, 1);
    assert.equal(page.posts[0].payload.metadata.title, 'Corrected title');
    assert.equal(page.posts[0].payload.metadata.external_id, 'screenshot-' + '02'.repeat(24));
});

test('changes to all analysis options during hashing are read at dispatch', async () => {
    const page = browser();
    page.add('first.png');
    await page.complete('Current review');
    const { pending, hashes } = queueAnalysis(page);
    for (const option of ['duplicates', 'explanations', 'language', 'uncertain']) {
        page.node('screenshot-opt-' + option).checked = false;
    }
    hashes[0].resolve(new ArrayBuffer(32));
    await pending;
    assert.equal(page.posts.length, 1);
    assert.deepEqual({ ...page.posts[0].payload.options }, {
        detect_duplicates: false, show_explanations: false, detect_language: false, include_uncertain: false
    });
});

test('withdrawing confirmation after a metadata edit blocks the queued request', async () => {
    const page = browser();
    page.add('first.png');
    await page.complete('Withdrawn review');
    const { pending, hashes } = queueAnalysis(page);
    page.node('screenshot-product-title').value = 'New title';
    page.node('screenshot-opt-duplicates').checked = false;
    page.ui.toggleExtractedReview(0, false);
    hashes[0].resolve(new ArrayBuffer(32));
    await pending;
    assert.equal(page.posts.length, 0);
    assert.equal(hashes.length, 1);
});

test('retry sends current confirmed content and current metadata only', async () => {
    const page = browser();
    page.add('first.png');
    await page.complete('Old review', 'Unconfirmed review');
    const first = queueAnalysis(page);
    page.ui.updateExtractedReviewText(0, 'Corrected review');
    page.ui.updateExtractedReviewAuthor(0, 'Corrected author');
    page.ui.updateExtractedReviewRating(0, '4');
    page.node('screenshot-product-title').value = 'Corrected title';
    const second = queueAnalysis(page);
    page.node('screenshot-opt-language').checked = false;
    first.hashes[0].resolve(new ArrayBuffer(32));
    await first.pending;
    assert.equal(page.posts.length, 0);
    assert.deepEqual(second.hashes[0].input.reviews, ['Corrected review']);
    second.hashes[0].resolve(new ArrayBuffer(32));
    await second.pending;

    assert.equal(page.posts.length, 1);
    const { reviews, metadata, options } = page.posts[0].payload;
    assert.deepEqual(JSON.parse(JSON.stringify(reviews)), [{
        id: 'ocr-1', text: 'Corrected review', author: 'Corrected author', rating: 4
    }]);
    assert.equal(metadata.title, 'Corrected title');
    assert.equal(metadata.confirmed_review_count, 1);
    assert.equal(options.detect_language, false);
});

function savedReportBrowser({ chart } = {}) {
    const elements = new Map();
    const loads = [];
    const prints = [];
    const downloads = [];
    const alerts = [];
    const warnings = [];
    function reportElement() {
        const children = [];
        const classes = new Set();
        return {
            children,
            dataset: {},
            attributes: {},
            setAttribute(name, value) { this.attributes[name] = value; },
            removeAttribute(name) { delete this.attributes[name]; },
            click() { downloads.push(this.attributes.download); },
            classList: {
                add: name => classes.add(name),
                remove: name => classes.delete(name),
                contains: name => classes.has(name),
                toggle(name, force) { if (force) classes.add(name); else classes.delete(name); }
            },
            querySelectorAll: () => [...elements].filter(([id]) => id.startsWith('report-summary-')).map(([, el]) => el),
            set innerHTML(value) { this.html = value; children.length = 0; },
            get innerHTML() { return this.html || ''; },
            replaceChildren() { this.innerHTML = ''; },
            appendChild(child) { children.push(child); },
            append(...items) { children.push(...items); }
        };
    }
    function node(id) {
        if (!elements.has(id)) elements.set(id, reportElement());
        return elements.get(id);
    }
    const renderedReviews = [];
    const context = vm.createContext({
        document: { getElementById: node, createElement: reportElement, body: { appendChild() {}, removeChild() {} } },
        console: {
            log() {},
            warn: (...args) => warnings.push(args),
            error(message, error) {
                if (message !== '[EchoTrace] Failed to open dashboard report:') throw error || new Error(message);
            }
        },
        loadedReportReviews: [], loadedReportData: null,
        loadingReportScanId: null, reportRequestSequence: 0, reportReviewPage: 1, allScans: [1],
        sessionStorage: { setItem() {} },
        Blob, URL,
        Chart: chart ? class {} : undefined,
        alert: message => alerts.push(message),
        window: {
            location: { hash: '#dashboard' },
            open() {
                const print = [];
                prints.push(print);
                return {
                    document: { write: markup => print.push(markup), close() {} },
                    focus() {}, print() {}
                };
            }
        },
        getValidFakeProbability: () => null,
        getStoredReviewStatus: () => ({ label: 'Fixture classification' }),
        getStoredAnalysisDetails: () => [],
        setResultsModalScrollLock() {},
        renderReportDashboardMetrics() {},
        populateReportLanguageFilter() {},
        closeModalReviewDetail() {},
        renderAnalyzedReviews() {},
        setReportProductImage() {},
        formatReportSource: () => 'Screenshot OCR',
        reviewHasStoredAnalysis: () => true,
        EchoTraceCharts: { renderReportCharts: chart || (() => { throw new Error('Unavailable chart was called'); }) },
        populateReportReviews: reviews => renderedReviews.push(reviews),
        EchoTraceAPI: {
            get(route) {
                const request = { route, ...deferred() };
                loads.push(request);
                return request.promise;
            }
        }
    });
    const start = app.indexOf('let reportLoadSequence = ');
    const renderer = app.indexOf('const renderReportView = ', start);
    const end = app.indexOf('\n};', renderer);
    assert.ok(start >= 0 && renderer > start && end > renderer);
    vm.runInContext(app.slice(start, end + 3), context);
    const range = (from, to) => {
        const first = app.indexOf(from);
        const last = app.indexOf(to, first);
        assert.ok(first >= 0 && last > first);
        return app.slice(first, last);
    };
    vm.runInContext(
        range('const setModalReportExportData = ', 'const PRODUCT_IMAGE_PLACEHOLDER = ') +
        range('const openDashboardFullReport = ', 'const openResultsFullReport = ') +
        range('const showResultsModal = ', 'let reportLoadSequence = '),
        context
    );
    const exportStart = app.indexOf('const exportFullReport = ');
    const exportEnd = app.indexOf('// --- NOTIFICATION CENTER ---', exportStart);
    assert.ok(exportStart > end && exportEnd > exportStart);
    vm.runInContext(app.slice(exportStart, exportEnd), context);
    return {
        node,
        loads,
        prints,
        alerts,
        downloads,
        warnings,
        openModal: vm.runInContext('openDashboardFullReport', context),
        closeModal: vm.runInContext('closeResultsModal', context),
        exportModal: vm.runInContext('exportModalReport', context),
        exportPdf: () => vm.runInContext("exportFullReport('pdf')", context),
        renderedReviews,
        render: vm.runInContext('renderReportView', context),
        load: vm.runInContext('loadReportData', context),
        citations: () => node('report-rag-citations').children.map(tag => tag.children[1].textContent)
    };
}

function reportFixture(genuine, fake, fields = {}, synthesis) {
    return {
        success: true,
        report: {
            product_title: 'Fixture item', review_source: 'screenshot_ocr',
            genuine_count: genuine, fake_count: fake, ...fields
        },
        reviews: [{ text: 'Fixture saved review' }],
        rag_synthesis: synthesis
    };
}

test('report markup and rendered trust-score labels describe review-sample risk', () => {
    const markup = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
    assert.match(markup, /id="report-rag-risk-badge"[^>]*>REVIEW-SAMPLE RISK PENDING</);
    assert.match(markup, /id="report-content"[^>]*class="hidden /);
    assert.match(markup, /id="report-export-pdf"[^>]*disabled/);
    assert.doesNotMatch(markup, /VERIFIED AUTHENTIC/i);
    const page = savedReportBrowser();
    for (const [genuine, fake, savedRisk, main, sample] of [
        ['4', '1', 'Low Risk', 'LOW RISK', 'LOWER REVIEW-SAMPLE RISK'],
        [55, 45, 'Medium Risk', 'MEDIUM RISK', 'MODERATE REVIEW-SAMPLE RISK'],
        [50, 50, 'Medium Risk', 'MEDIUM RISK', 'MODERATE REVIEW-SAMPLE RISK'],
        [49, 51, 'High Risk', 'HIGH RISK', 'HIGHER REVIEW-SAMPLE RISK'],
        [0, 0, 'Not evaluated', 'NOT EVALUATED', 'INSUFFICIENT REVIEW EVIDENCE']
    ]) {
        for (const synthesis of [null, {
            status: 'VERIFIED AUTHENTIC',
            rag_executive_summary: 'Fixture review-sample synthesis.'
        }]) {
            page.render(reportFixture(genuine, fake, { risk_level: savedRisk }, synthesis));
            assert.equal(page.node('report-risk-level').textContent, main);
            assert.equal(page.node('report-rag-risk-badge').textContent, sample);
            const summary = page.node('report-rag-summary-text').textContent;
            if (synthesis) {
                assert.equal(summary, synthesis.rag_executive_summary);
            } else if (genuine + fake === 0) {
                assert.match(summary, /insufficient review evidence/i);
            } else {
                const score = Number(genuine) / (Number(genuine) + Number(fake)) * 100;
                assert.ok(summary.includes(score.toFixed(2) + '%'));
            }
        }
    }
    assert.equal(page.renderedReviews.at(-1)[0].text, 'Fixture saved review');
});

test('missing, malformed, and inconsistent saved risk uses the count-derived category', () => {
    const page = savedReportBrowser();
    for (const fields of [{}, ...[null, '', {}, 123, 'Unknown', 'LOW RISK'].map(risk_level => ({ risk_level }))]) {
        page.render(reportFixture(0, 5, fields));
        assert.equal(page.node('report-trust-score-pct').textContent, '0.00%');
        assert.equal(page.node('report-risk-level').textContent, 'HIGH RISK');
        assert.equal(page.node('report-rag-risk-badge').textContent, 'HIGHER REVIEW-SAMPLE RISK');
    }
});

test('missing or invalid counts cannot produce a risk category', () => {
    const page = savedReportBrowser();
    for (const genuine of [
        undefined, null, '', ' ', ' 1', '1\n', -1, '-1', true, false, {}, [], 'invalid',
        '0x10', '0b10000', '1e2', '1.0', '1.5', 1.5, NaN, Infinity, 'Infinity',
        Number.MAX_SAFE_INTEGER + 1, '9007199254740993'
    ]) {
        page.render(reportFixture(genuine, 5, { risk_level: 'Low Risk' }));
        assert.equal(page.node('report-trust-score-pct').textContent, 'N/A');
        assert.equal(page.node('report-risk-level').textContent, 'RISK UNAVAILABLE');
        assert.equal(page.node('report-rag-risk-badge').textContent, 'REVIEW-SAMPLE RISK UNAVAILABLE');
        assert.equal(page.node('report-summary-genuine').textContent, 'Not available');
        assert.equal(page.node('report-export-pdf').disabled, true);
    }
});

test('consecutive report renders clear previous synthesis and preserve only current citations', () => {
    const page = savedReportBrowser();
    const cite = (title, summary) => ({
        rag_executive_summary: summary, policy_grounding_citations: [{ title }]
    });
    page.render(reportFixture(7, 3, {}, cite('First citation', 'First synthesis')));
    assert.deepEqual(page.citations(), ['First citation']);
    page.render(reportFixture(4, 6, {}, cite('Second citation', 'Second synthesis')));
    assert.equal(page.node('report-rag-summary-text').textContent, 'Second synthesis');
    assert.deepEqual(page.citations(), ['Second citation']);

    page.render(reportFixture(0, 0));
    assert.match(page.node('report-rag-summary-text').textContent, /insufficient review evidence/i);
    assert.deepEqual(page.citations(), []);
    assert.equal(page.node('report-rag-citations').innerHTML, '');
});

test('opening another saved report clears synthesis immediately and ignores an older response', async () => {
    const page = savedReportBrowser();
    page.render(reportFixture(9, 1, {}, {
        rag_executive_summary: 'Previous synthesis', policy_grounding_citations: [{ title: 'Previous citation' }]
    }));
    const first = page.load('1');
    assert.equal(page.node('report-prod-title').textContent, '');
    assert.equal(page.node('report-trust-score-pct').textContent, 'N/A');
    assert.equal(page.node('report-summary-genuine').textContent, '');
    assert.equal(page.node('report-export-pdf').disabled, true);
    assert.equal(page.node('report-content').classList.contains('hidden'), true);
    assert.equal(page.node('report-rag-summary-text').textContent, 'Loading grounded policy synthesis...');
    assert.deepEqual(page.citations(), []);
    const second = page.load('2');
    page.loads[1].resolve(reportFixture(0, 0, { product_title: 'Current report' }));
    await second;
    page.loads[0].resolve(reportFixture(8, 2, { product_title: 'Earlier report' }, {
        rag_executive_summary: 'Older response', policy_grounding_citations: [{ title: 'Outdated citation' }]
    }));
    await first;
    assert.equal(page.node('report-title').textContent, 'Current report');
    assert.equal(page.node('report-prod-title').textContent, 'Current report');
    assert.equal(page.node('report-trust-score-pct').textContent, 'N/A');
    assert.match(page.node('report-rag-summary-text').textContent, /insufficient review evidence/i);
    assert.deepEqual(page.citations(), []);
});

test('saved synthesis neutralizes legacy authenticity phrases and preserves unrelated text', () => {
    const page = savedReportBrowser();
    for (const claim of [
        'VERIFIED AUTHENTIC', 'verified   authentic', 'vErIfIeD\nAuThEnTiC',
        'VERIFIED\u2011AUTHENTIC', '**Verified** **Authentic**', '_verified_authentic_',
        'Verified as authentic', 'Authenticity: Verified', 'Guaranteed authentic',
        '<strong>Verified</strong> <em>Authentic</em>',
        '&lt;strong&gt;Verified&lt;/strong&gt;&nbsp;Authentic',
        'Verified&nbsp; Authentic', 'Verified&#xA0;Authentic',
        'Verified / Authentic', 'Verified, Authentic', 'This product is 100% authentic', 'Product authenticity is guaranteed'
    ]) {
        const raw = 'Sample flags require follow-up. ' + claim + '. Keep the receipt.';
        const fixture = reportFixture(0, 0, {}, { rag_executive_summary: raw });
        page.render(fixture);
        const summary = page.node('report-rag-summary-text').textContent;
        assert.ok(summary.startsWith('Sample flags require follow-up. '));
        assert.ok(summary.endsWith('. Keep the receipt.'));
        assert.equal(summary, 'Sample flags require follow-up. The assessment covers only the submitted review sample. Keep the receipt.');
        assert.ok(!summary.includes(claim));
        assert.equal(fixture.rag_synthesis.rag_executive_summary, raw);
    }
});

test('screen and PDF use the same validated counts, risk and two-decimal score', async () => {
    const page = savedReportBrowser();
    for (const [genuine, fake, score, risk, sampleRisk] of [
        ['0008', '2', '80.00%', 'LOW RISK', 'LOWER REVIEW-SAMPLE RISK'],
        [7999, 2001, '79.99%', 'MEDIUM RISK', 'MODERATE REVIEW-SAMPLE RISK'],
        [79999, 20001, '79.99%', 'MEDIUM RISK', 'MODERATE REVIEW-SAMPLE RISK'],
        ['5000', 5000, '50.00%', 'MEDIUM RISK', 'MODERATE REVIEW-SAMPLE RISK'],
        [4999, 5001, '49.99%', 'HIGH RISK', 'HIGHER REVIEW-SAMPLE RISK'],
        [49999, 50001, '49.99%', 'HIGH RISK', 'HIGHER REVIEW-SAMPLE RISK'],
        [0, 5, '0.00%', 'HIGH RISK', 'HIGHER REVIEW-SAMPLE RISK'],
        [0, 0, 'N/A', 'NOT EVALUATED', 'INSUFFICIENT REVIEW EVIDENCE']
    ]) {
        page.render(reportFixture(genuine, fake, { risk_level: 'Low Risk' }));
        assert.equal(page.node('report-trust-score-pct').textContent, score);
        assert.equal(page.node('report-risk-level').textContent, risk);
        assert.equal(page.node('report-rag-risk-badge').textContent, sampleRisk);
        assert.equal(page.node('report-export-pdf').disabled, false);
        await page.exportPdf();
        const pdf = page.prints.at(-1).join('');
        assert.ok(pdf.includes('Trust Score: ' + score + ' (submitted review sample)'));
        assert.ok(pdf.includes('Risk Level: ' + risk));
        assert.match(pdf, /<h2>Reviews<\/h2>/);
        assert.match(pdf, /Fixture classification/);
    }
    assert.equal(page.prints.length, 8);
});

test('invalid or unsafe qualifying counts cannot be exported', async () => {
    const page = savedReportBrowser();
    for (const [genuine, fake] of [[4, '0x1'], [Number.MAX_SAFE_INTEGER, 1], [5, NaN]]) {
        page.render(reportFixture(genuine, fake));
        assert.equal(page.node('report-risk-level').textContent, 'RISK UNAVAILABLE');
        assert.equal(page.node('report-export-pdf').disabled, true);
        await page.exportPdf();
    }
    assert.deepEqual(page.prints, []);
    assert.equal(page.alerts.length, 3);
});

test('failed report loads clear previous details and block PDF export even after a late success', async () => {
    const page = savedReportBrowser();
    page.render(reportFixture(9, 1, { product_title: 'Previous product' }, {
        rag_executive_summary: 'Previous synthesis', policy_grounding_citations: [{ title: 'Previous source' }]
    }));
    assert.equal(page.node('report-prod-title').textContent, 'Previous product');
    const older = page.load('older');
    const failed = page.load('missing');
    await page.exportPdf();
    page.loads[1].resolve({ success: false, error: 'Selected report is unavailable.' });
    await failed;
    page.loads[0].resolve(reportFixture(8, 2, { product_title: 'Late product' }, {
        rag_executive_summary: 'Late synthesis', policy_grounding_citations: [{ title: 'Late source' }]
    }));
    await older;
    assert.equal(page.node('report-title').textContent, 'Report Not Found');
    assert.equal(page.node('report-meta').textContent, 'Selected report is unavailable.');
    assert.equal(page.node('report-prod-title').textContent, '');
    assert.equal(page.node('report-trust-score-pct').textContent, 'N/A');
    assert.equal(page.node('report-risk-level').textContent, 'RISK UNAVAILABLE');
    assert.equal(page.node('report-rag-risk-badge').textContent, 'REVIEW-SAMPLE RISK UNAVAILABLE');
    assert.equal(page.node('report-rag-summary-text').textContent, 'Policy synthesis unavailable.');
    assert.deepEqual(page.citations(), []);
    assert.equal(page.node('report-content').classList.contains('hidden'), true);
    assert.equal(page.node('report-export-pdf').disabled, true);
    await page.exportPdf();
    assert.deepEqual(page.prints, []);
    assert.equal(page.alerts.length, 2);
});

test('legacy guarantees are replaced as clauses and uncertainty and observations stay intact', () => {
    const page = savedReportBrowser();
    for (const [original, expected] of [
        [
            'The product is verified authentic and the packaging was intact.',
            'The assessment covers only the submitted review sample and the packaging was intact.'
        ],
        [
            'The box was intact, but this item is certified genuine; delivery took two days.',
            'The box was intact, but the assessment covers only the submitted review sample; delivery took two days.'
        ],
        [
            'Product authenticity is 100% guaranteed. The system cannot verify product authenticity.',
            'The assessment covers only the submitted review sample. The system cannot verify product authenticity.'
        ],
        [
            'The item is not verified authentic. The report cannot guarantee product authenticity. The analyst confirmed genuine reviews.',
            'The item is not verified authentic. The report cannot guarantee product authenticity. The analyst confirmed genuine reviews.'
        ]
    ]) {
        page.render(reportFixture(0, 0, {}, { rag_executive_summary: original }));
        assert.equal(page.node('report-rag-summary-text').textContent, expected);
        assert.equal(page.node('report-rag-summary-text').innerHTML, '');
    }
});

function assertModalExportsDisabled(page, disabled) {
    assert.equal(page.node('results-view-full-report').disabled, disabled);
    assert.equal(page.node('results-export-excel').disabled, disabled);
}

test('dashboard modal drops its previous exports immediately and keeps them disabled on failure', async () => {
    const page = savedReportBrowser();
    const first = page.openModal('41');
    assertModalExportsDisabled(page, true);
    page.loads[0].resolve(reportFixture(9, 1, { product_title: 'Earlier item', scan_history_id: 41 }));
    await first;
    assertModalExportsDisabled(page, false);

    const next = page.openModal('42');
    assertModalExportsDisabled(page, true);
    assert.equal(page.node('results-modal').attributes['aria-busy'], 'true');
    await page.exportModal('pdf');
    await page.exportModal('excel');
    page.loads[1].resolve({ success: false, error: 'Fixture missing' });
    await next;
    assertModalExportsDisabled(page, true);
    assert.equal(page.node('results-modal').attributes['aria-busy'], 'false');
    await page.exportModal('pdf');
    await page.exportModal('excel');
    assert.equal(page.alerts.length, 4);
    assert.deepEqual(page.prints, []);
    assert.deepEqual(page.downloads, []);
});

test('only the current rendered modal report can re-enable both exports', async () => {
    const page = savedReportBrowser();
    const older = page.openModal('5');
    const current = page.openModal('6');
    page.loads[0].resolve(reportFixture(9, 1, { scan_id: '5', product_title: 'Superseded item' }));
    await older;
    assertModalExportsDisabled(page, true);
    await page.exportModal('pdf');
    assert.equal(page.prints.length, 0);
    page.loads[1].resolve(reportFixture(7999, 2001, { scan_id: 6, product_title: 'Current item' }));
    await current;

    assert.equal(page.node('modal-product-title').textContent, 'Current item');
    assert.equal(page.node('results-modal').attributes['aria-busy'], 'false');
    assertModalExportsDisabled(page, false);
    await page.exportModal('pdf');
    await page.exportModal('excel');
    assert.equal(page.prints.length, 1);
    assert.match(page.prints[0].join(''), /Current item[\s\S]*79\.99%[\s\S]*MEDIUM RISK/);
    assert.deepEqual(page.downloads, ['Current_item_report.csv']);

    page.node('results-modal').dataset.scanId = '7';
    await page.exportModal('pdf');
    await page.exportModal('excel');
    assert.equal(page.prints.length, 1);
    assert.equal(page.downloads.length, 1);
});

test('invalid and failed-to-render modal responses cannot become export sources', async () => {
    const page = savedReportBrowser();
    const invalidReports = [
        reportFixture('0x10', 1),
        reportFixture(8, 2, { scan_history_id: 99 }),
        { success: true, report: [] },
        { ...reportFixture(8, 2), reviews: 'not an array' },
        reportFixture(8, 2, { platform: 42 })
    ];
    for (const response of invalidReports) {
        const pending = page.openModal('12');
        page.loads.at(-1).resolve(response);
        await pending;
        assertModalExportsDisabled(page, true);
        assert.equal(page.node('modal-report-content').classList.contains('hidden'), true);
        await page.exportModal('pdf');
        await page.exportModal('excel');
    }
    assert.deepEqual(page.prints, []);
    assert.deepEqual(page.downloads, []);
});

test('a delayed modal response cannot restore an export after a newer failure or dismissal', async () => {
    const page = savedReportBrowser();
    const older = page.openModal('5');
    const failed = page.openModal('6');
    page.loads[1].resolve({ success: false, error: 'Fixture missing' });
    await failed;
    page.loads[0].resolve(reportFixture(8, 2, { scan_id: '5' }));
    await older;
    assertModalExportsDisabled(page, true);

    const dismissed = page.openModal('7');
    page.closeModal();
    page.loads[2].resolve(reportFixture(8, 2, { scan_id: '7' }));
    await dismissed;
    assertModalExportsDisabled(page, true);
    assert.equal(page.node('results-modal').classList.contains('hidden'), true);
    await page.exportModal('pdf');
    assert.deepEqual(page.prints, []);
});

test('modal failures leave the full-report export source intact', async () => {
    const page = savedReportBrowser();
    page.render(reportFixture(8, 2, { product_title: 'Full-page item' }));
    const pending = page.openModal('9');
    page.loads[0].resolve({ success: false, error: 'Fixture missing' });
    await pending;
    assertModalExportsDisabled(page, true);
    assert.equal(page.node('report-export-pdf').disabled, false);
    await page.exportPdf();
    assert.match(page.prints[0].join(''), /Full-page item/);
});

test('chart absence and exceptions leave the report and PDF available', async () => {
    for (const mode of ['absent', 'success', 'throws']) {
        const calls = [];
        const chart = mode === 'absent' ? undefined : (...args) => {
            calls.push(args);
            if (mode === 'throws') throw new Error('Chart fixture failed');
        };
        const page = savedReportBrowser({ chart });
        page.render(reportFixture('8', '2', { product_title: 'Chart fixture item' }));
        assert.deepEqual(calls, mode === 'absent' ? [] : [[2, 8]]);
        assert.equal(page.node('reportTrustChart').hidden, mode !== 'success');
        assert.equal(page.warnings.length, mode === 'throws' ? 1 : 0);
        assert.equal(page.node('report-prod-title').textContent, 'Chart fixture item');
        assert.equal(page.node('report-trust-score-pct').textContent, '80.00%');
        assert.equal(page.node('report-export-pdf').disabled, false);
        await page.exportPdf();
        assert.match(page.prints[0].join(''), /Chart fixture item[\s\S]*80\.00%/);
    }
});

test('synthesis recognizes punctuation and format separators without dropping adjacent clauses', () => {
    const page = savedReportBrowser();
    const neutral = 'The assessment covers only the submitted review sample';
    for (const [input, expected] of [
        ['Verified; Authentic', neutral],
        ['Verified&ZeroWidthSpace;Authentic', neutral],
        ['Verified\u200B Authentic', neutral],
        ['Verified<!-- formatting -->Authentic', neutral],
        ['We found no proof of tampering: this product is 100% authentic.', 'We found no proof of tampering: ' + neutral + '.'],
        ['The product is 100% authentic: the packaging was intact.', neutral + ': the packaging was intact.'],
        ['The product is 100% authentic; delivery took two days.', neutral + '; delivery took two days.'],
        ['We found no proof of tampering; Product authenticity is guaranteed; the seal was intact.',
            'We found no proof of tampering; ' + neutral + '; the seal was intact.'],
        ['The system cannot verify product authenticity; delivery took two days.',
            'The system cannot verify product authenticity; delivery took two days.'],
        ['We cannot say the product is 100% authentic.', 'We cannot say the product is 100% authentic.'],
        ['We found no proof of tampering yet the product is 100% authentic.',
            'We found no proof of tampering yet the assessment covers only the submitted review sample.'],
        ['Authenticity: Verified reviews were unavailable.', 'Authenticity: Verified reviews were unavailable.'],
        ['The address was verified; the packaging was intact.', 'The address was verified; the packaging was intact.']
    ]) {
        page.render(reportFixture(0, 0, {}, { rag_executive_summary: input }));
        assert.equal(page.node('report-rag-summary-text').textContent, expected);
        assert.equal(page.node('report-rag-summary-text').innerHTML, '');
    }
});

test('explicit uncertainty about authenticity is preserved across case and punctuation variants', () => {
    const page = savedReportBrowser();
    for (const statement of [
        'We cannot guarantee that this product is 100% authentic.',
        'There is no evidence that the product is 100% authentic.',
        'WE CANNOT GUARANTEE THAT THIS PRODUCT IS 100%-AUTHENTIC!',
        'There is NO EVIDENCE: that the product is 100% authentic.',
        'We can’t guarantee, that this product is 100% authentic.',
        'There is no evidence — that the product is 100% authentic.'
    ]) {
        page.render(reportFixture(0, 0, {}, {
            rag_executive_summary: statement + ' The packaging was intact.'
        }));
        assert.equal(page.node('report-rag-summary-text').textContent, statement + ' The packaging was intact.');
        assert.equal(page.node('report-rag-summary-text').innerHTML, '');
    }
});

test('punctuated authentic-product badges are neutralized while observations remain', () => {
    const page = savedReportBrowser();
    for (const claim of [
        'Verified; authentic product',
        'VERIFIED, AUTHENTIC PRODUCT',
        'Verified: Authentic Product',
        '<strong>Verified</strong>; <em>authentic product</em>',
        'vErIfIeD — AuThEnTiC PrOdUcT',
        'Verified Authentic Product',
        'This product is 100% authentic',
        'Product authenticity is guaranteed'
    ]) {
        page.render(reportFixture(0, 0, {}, {
            rag_executive_summary: 'The seal was intact. ' + claim + '. Delivery took two days.'
        }));
        assert.equal(page.node('report-rag-summary-text').textContent,
            'The seal was intact. The assessment covers only the submitted review sample. Delivery took two days.');
        assert.equal(page.node('report-rag-summary-text').innerHTML, '');
    }

    page.render(reportFixture(0, 0, {}, {
        rag_executive_summary: 'We cannot guarantee delivery: the product is 100% authentic; the seal was intact.'
    }));
    assert.equal(page.node('report-rag-summary-text').textContent,
        'We cannot guarantee delivery: The assessment covers only the submitted review sample; the seal was intact.');
});

test('synthesis preserves evidence and guarantee qualifiers governing their dependent claims', () => {
    const page = savedReportBrowser();
    for (const statement of [
        'No evidence was found that the product is 100% authentic.',
        'There is no evidence that the product is 100% authentic.',
        'We cannot guarantee that this product is 100% authentic.',
        'There is no evidence that the headphones are 100% authentic.',
        'We cannot guarantee that the box was sealed or that this product is 100% authentic.'
    ]) {
        page.render(reportFixture(0, 0, {}, { rag_executive_summary: statement }));
        assert.equal(page.node('report-rag-summary-text').textContent, statement);
        assert.equal(page.node('report-rag-summary-text').innerHTML, '');
    }
});

test('dash-delimited synthesis keeps neighboring clauses when neutralizing a guarantee', () => {
    const page = savedReportBrowser();
    const neutral = 'The assessment covers only the submitted review sample';
    for (const [input, expected] of [
        ['The product is 100% authentic \u2014 the package arrived intact', neutral + ' \u2014 the package arrived intact'],
        ['We cannot guarantee product authenticity \u2014 this product is 100% authentic',
            'We cannot guarantee product authenticity \u2014 ' + neutral],
        ['The receipt was included \u2013 verified authentic \u2013 the seal was intact.',
            'The receipt was included \u2013 ' + neutral + ' \u2013 the seal was intact.'],
        ['Delivery took two days - product authenticity is guaranteed - the package arrived intact.',
            'Delivery took two days - ' + neutral + ' - the package arrived intact.'],
        ['No evidence was found that the headphones are authentic\u2014this product is 100% authentic.',
            'No evidence was found that the headphones are authentic\u2014' + neutral + '.'],
        ['No evidence was found \u2014 that the product is 100% authentic.',
            'No evidence was found \u2014 that the product is 100% authentic.']
    ]) {
        page.render(reportFixture(0, 0, {}, { rag_executive_summary: input }));
        assert.equal(page.node('report-rag-summary-text').textContent, expected);
        assert.equal(page.node('report-rag-summary-text').innerHTML, '');
    }
});

test('synthesis preserves a qualified claim across an evidence modifier or paired-dash aside', () => {
    const page = savedReportBrowser();
    for (const statement of [
        'There is no evidence whatsoever that the product is 100% authentic.',
        'We cannot guarantee \u2014 based on this report \u2014 that the product is 100% authentic.',
        'We cannot confirm \u2013 given the limited evidence \u2013 that this item is fully authentic.'
    ]) {
        page.render(reportFixture(0, 0, {}, { rag_executive_summary: statement }));
        assert.equal(page.node('report-rag-summary-text').textContent, statement);
        assert.equal(page.node('report-rag-summary-text').innerHTML, '');
    }
});

test('a paired-dash aside does not extend uncertainty to a standalone guarantee', () => {
    const page = savedReportBrowser();
    const qualifier = 'We cannot guarantee \u2014 based on this report \u2014 ';
    const neutral = 'The assessment covers only the submitted review sample';
    for (const [input, expected] of [
        [qualifier + 'this product is 100% authentic; the seal was intact.',
            qualifier + neutral + '; the seal was intact.'],
        [qualifier + 'that the first item is 100% authentic \u2014 the other product is 100% authentic.',
            qualifier + 'that the first item is 100% authentic \u2014 ' + neutral + '.']
    ]) {
        page.render(reportFixture(0, 0, {}, { rag_executive_summary: input }));
        assert.equal(page.node('report-rag-summary-text').textContent, expected);
        assert.equal(page.node('report-rag-summary-text').innerHTML, '');
    }
});

test('sign-in copy describes analysis without a purchase protection guarantee', () => {
    const markup = fs.readFileSync(path.join(__dirname, '../frontend/index.html'), 'utf8');
    assert.match(markup, /Analyze reviews to make more informed shopping decisions/);
    assert.doesNotMatch(markup, /Verify reviews and secure your shopping purchases/i);
});
