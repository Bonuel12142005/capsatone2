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

    function cleanReviewText(value) {
        var uiOnlyLinePatterns = [
            /^(?:verified\s+(?:purchase|buyer)|customer\s+reviews?|reviews?|review\s+ratings?)\s*[:.-]?$/i,
            /^(?:helpful(?:\s*\(\s*\d+\s*\))?|was\s+this\s+helpful\??|report(?:\s+this\s+review)?|reply|translate\s+review|see\s+(?:all|more)\s+reviews?|read\s+more|show\s+more|sort\s+by|filter\s+by)\s*[:.!?]?$/i,
            /^(?:no\s+rating|[1-5](?:\.0)?\s*(?:out\s+of\s+5|\/\s*5)?\s*stars?)$/i,
            /^(?:\d{1,2}\s+[A-Za-z]{3,12},?\s+\d{4}|\d{4}[/-]\d{1,2}[/-]\d{1,2})(?:\s+\d{1,2}:\d{2})?$/i,
            /^[\d.\s\u2605\u2606\u2B50\uFE0F]+$/u
        ];
        var lines = String(value || '').replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
            .replace(/\r\n?/g, '\n').split('\n').map(function(line) {
                return line.replace(/\s+/g, ' ').trim();
            }).filter(function(line) {
                return line && !uiOnlyLinePatterns.some(function(pattern) { return pattern.test(line); });
            });
        return normalizeText(lines.join(' '))
            .replace(/\s+(?:was\s+this\s+helpful\??|helpful(?:\s*\(\s*\d+\s*\))?|report\s+this\s+review|verified\s+(?:purchase|buyer)|translate\s+review|read\s+more|see\s+more)\s*$/i, '')
            .trim();
    }

    var COMMON_REVIEW_WORDS = new Set((
        'a an and ang ako arrived at ayos bad because broken but buy bought came can could cute damaged delivery did do dumating easy excellent fast fit for from good got ganda great hindi item ko kulang like love maganda mahal mabilis mga my naman ng nice no not okay order packaging pangit pero po problem product quality received recommend seller siya sira sulit the this to very was we well with works worth sana talaga gumagana thank salamat barang bagus mantap cepat sesuai tidak baik produk saya terima kasih muy bueno buena llegó gracias producto calidad جيد جدا ممتاز سيئ جميل وصل المنتج'
    ).split(/\s+/));

    function isPlausibleReviewText(value) {
        var words = cleanReviewText(value).toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
        if (!words.length) return false;
        if (words.length === 1) return COMMON_REVIEW_WORDS.has(words[0]);
        if (words.length <= 8 && !words.some(function(word) { return COMMON_REVIEW_WORDS.has(word); })) return false;
        if (words.length >= 4 && words.filter(function(word) { return word.length <= 1; }).length / words.length > 0.5) return false;
        return true;
    }

    function deduplicateReviews(reviews) {
        var seen = new Set();
        var output = [];
        var duplicatesRemoved = 0;
        var duplicateCountByKey = new Map();
        (Array.isArray(reviews) ? reviews : []).forEach(function (review) {
            var text = cleanReviewText(review && review.text);
            if (!text || !isLikelyReviewBody(text)) return;
            var key = text.toLocaleLowerCase();
            if (seen.has(key)) {
                duplicatesRemoved++;
                duplicateCountByKey.set(key, (duplicateCountByKey.get(key) || 0) + 1);
                return;
            }
            seen.add(key);
            output.push(Object.assign({}, review, { text: text }));
        });
        return { reviews: output, duplicatesRemoved: duplicatesRemoved, duplicateCountByKey: duplicateCountByKey };
    }

    function isLikelyReviewBody(value) {
        var text = cleanReviewText(value);
        if (text.length < 2 || !isPlausibleReviewText(text)) return false;
        if (/^[\d.\s★☆⭐️]+$/u.test(text)) return false;
        if (/^(helpful\??|helpful\s+\d+|(?:variation|color|size|date)\s*[:：]\s*\S+|レビュー|有用)$/iu.test(text)) return false;
        if (/^(?:\d{1,4}[\/-]){1,2}\d{1,4}(?:\s+\d{1,2}:\d{2})?$/u.test(text)) return false;
        return /[\p{L}\p{N}]/u.test(text);
    }

    function classificationLabel(result) {
        if (!result) return 'Uncertain';

        var serverLabel = String(result.classification || result.label || '')
            .trim().toLocaleLowerCase().replace(/[_-]+/g, ' ');
        if (/uncertain|inconclusive|needs review/.test(serverLabel)) return 'Uncertain';
        if (/fake|suspicious/.test(serverLabel)) return 'Potentially Fake';
        if (/genuine|authentic|legit/.test(serverLabel)) return 'Likely Genuine';

        var rawProbability = result.confidence_score;
        var hasProbability = rawProbability !== null && rawProbability !== undefined
            && String(rawProbability).trim() !== '';
        var probability = hasProbability ? Number(rawProbability) : NaN;
        var validProbability = Number.isFinite(probability) && probability >= 0 && probability <= 100;
        var rawDecision = result.is_fake;
        var hasDecision = rawDecision === true || rawDecision === false
            || rawDecision === 1 || rawDecision === 0
            || rawDecision === '1' || rawDecision === '0'
            || rawDecision === 'true' || rawDecision === 'false';

        // Respect the server's model decision. A fixed 40–60 band must not
        // hide a fake flag that already crossed the model's configured threshold.
        if (rawDecision === true || rawDecision === 1 || rawDecision === '1' || rawDecision === 'true') {
            return 'Potentially Fake';
        }
        if (hasDecision && validProbability && probability >= 40 && probability <= 60) {
            return 'Uncertain';
        }
        if (hasDecision) return 'Likely Genuine';
        if (!validProbability || (probability >= 40 && probability <= 60)) return 'Uncertain';
        return probability > 60 ? 'Potentially Fake' : 'Likely Genuine';
    }

    function flaggedResults(results) {
        return (Array.isArray(results) ? results : []).filter(function (result) {
            return classificationLabel(result) === 'Potentially Fake';
        });
    }

    function buildVerification(results, exactDuplicatesRemoved) {
        var input = Array.isArray(results) ? results : [];
        var groupCounts = new Map();
        input.forEach(function (result) {
            var groupId = result && result.duplicate_group_id;
            if (groupId === null || groupId === undefined || String(groupId).trim() === '') return;
            var key = String(groupId).trim();
            groupCounts.set(key, (groupCounts.get(key) || 0) + 1);
        });

        var counts = {
            scanned_count: input.length,
            model_flagged_count: 0,
            similar_text_count: 0,
            corroborated_suspicious_count: 0,
            model_only_flag_count: 0,
            uncertain_count: 0,
            review_evidence_count: 0,
            exact_duplicate_rows_removed: Math.max(0, Number(exactDuplicatesRemoved) || 0)
        };

        var annotated = input.map(function (result) {
            var groupId = result && result.duplicate_group_id;
            var key = groupId === null || groupId === undefined ? '' : String(groupId).trim();
            var groupSize = key ? (groupCounts.get(key) || 0) : 0;
            var hasSimilarText = groupSize > 1;
            var label = classificationLabel(result);
            var modelFlagged = label === 'Potentially Fake';
            var uncertain = label === 'Uncertain';
            var status = 'no_match';
            var evidence = [];

            if (modelFlagged) {
                counts.model_flagged_count++;
                evidence.push('The review model flagged suspicious writing patterns.');
            }
            if (hasSimilarText) {
                counts.similar_text_count++;
                evidence.push('Similar wording appears in ' + groupSize + ' scanned reviews.');
            }
            if (uncertain) {
                counts.uncertain_count++;
                evidence.push('The score falls between the model cutoffs. Check the review and visible platform context; this score alone cannot decide authenticity.');
            }

            if (modelFlagged && hasSimilarText) {
                status = 'corroborated';
                counts.corroborated_suspicious_count++;
            } else if (modelFlagged) {
                status = 'model_only';
                counts.model_only_flag_count++;
            } else if (hasSimilarText) {
                status = 'similarity_only';
            } else if (uncertain) {
                status = 'needs_review';
            }

            if (status !== 'no_match') counts.review_evidence_count++;
            return Object.assign({}, result, {
                review_verification: {
                    status: status,
                    label: status === 'corroborated' ? 'Model + similar wording'
                        : status === 'model_only' ? 'Model signal only'
                        : status === 'similarity_only' ? 'Similar wording only'
                        : status === 'needs_review' ? 'Uncertain score'
                        : 'No matching signal',
                    similar_review_count: hasSimilarText ? groupSize : 0,
                    evidence: evidence
                }
            });
        });

        return {
            results: annotated,
            summary: Object.assign(counts, {
                note: 'Model and wording matches are review signals, not proof that a review is fake.'
            })
        };
    }

    function evidenceReviewResults(results) {
        return (Array.isArray(results) ? results : []).filter(function (result) {
            var verification = result && result.review_verification;
            return verification && verification.status !== 'no_match';
        });
    }

    return { normalizeText: normalizeText, cleanReviewText: cleanReviewText, deduplicateReviews: deduplicateReviews,
        isLikelyReviewBody: isLikelyReviewBody,
        classificationLabel: classificationLabel, flaggedResults: flaggedResults,
        buildVerification: buildVerification, evidenceReviewResults: evidenceReviewResults };
}));
