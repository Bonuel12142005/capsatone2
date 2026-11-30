(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    root.EchoTraceUtils = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    function normalizeText(value) {
        return String(value || '').replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
            .replace(/\s+/g, ' ').trim();
    }

    function deduplicateReviews(reviews) {
        var seen = new Set();
        var output = [];
        var duplicatesRemoved = 0;
        (Array.isArray(reviews) ? reviews : []).forEach(function (review) {
            var text = normalizeText(review && review.text);
            if (!text) return;
            var key = text.toLocaleLowerCase().slice(0, 500);
            if (seen.has(key)) { duplicatesRemoved++; return; }
            seen.add(key);
            output.push(Object.assign({}, review, { text: text }));
        });
        return { reviews: output, duplicatesRemoved: duplicatesRemoved };
    }

    function classificationLabel(result) {
        var probability = Number(result && result.confidence_score);
        if (!Number.isFinite(probability) || (probability >= 40 && probability <= 60)) return 'Uncertain';
        return result && (result.is_fake === true || result.is_fake === 1 || result.is_fake === '1')
            ? 'Potentially Fake' : 'Likely Genuine';
    }

    function flaggedResults(results) {
        return (Array.isArray(results) ? results : []).filter(function (result) {
            return classificationLabel(result) === 'Potentially Fake';
        });
    }

    function serializeDiagnostic(diagnostic) {
        try {
            return JSON.stringify(diagnostic);
        } catch (_) {
            return '{"error":"diagnostic_serialization_failed"}';
        }
    }

    function analysisResultsView(response) {
        var rawResults = response && Array.isArray(response.results) ? response.results : [];
        var metrics = response && response.metrics && typeof response.metrics === 'object' ? response.metrics : {};
        var rawExpected = metrics.expected_count != null ? metrics.expected_count
            : (metrics.total_scanned != null ? metrics.total_scanned : metrics.analyzed_count);
        var expectedCount = Number(rawExpected);
        if (!Number.isFinite(expectedCount) || expectedCount < 0) expectedCount = 0;

        var items = rawResults.filter(function (result) {
            return result && typeof result === 'object' && !Array.isArray(result);
        }).map(function (result) {
            var confidence = Number(result.confidence_score);
            return {
                source: result,
                text: String(result.text == null ? '' : result.text),
                classification: classificationLabel(result),
                confidence: Number.isFinite(confidence) && confidence >= 0 && confidence <= 100 ? confidence : null,
                fakeReasons: Array.isArray(result.fake_reasons)
                    ? result.fake_reasons.filter(function (reason) { return typeof reason === 'string' && reason.trim(); })
                    : []
            };
        });

        if (items.length) {
            return {
                state: 'results',
                items: items,
                expectedCount: Math.max(expectedCount, items.length),
                partial: response.partial_results === true || expectedCount > items.length
            };
        }

        if (response && response.success && (response.duplicate_request === true || expectedCount > 0)) {
            return { state: 'unavailable', items: [], expectedCount: expectedCount, partial: false };
        }

        return { state: 'empty', items: [], expectedCount: expectedCount, partial: false };
    }

    return { normalizeText: normalizeText, deduplicateReviews: deduplicateReviews,
        classificationLabel: classificationLabel, flaggedResults: flaggedResults,
        analysisResultsView: analysisResultsView, serializeDiagnostic: serializeDiagnostic };
}));
