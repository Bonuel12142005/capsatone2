const test = require('node:test');
const assert = require('node:assert/strict');
const EchoTraceUtils = require('../chrome_extension/scripts/review-utils.js');

test('successful analyses provide every analyzed review and its classification for rendering', () => {
  const response = {
    success: true,
    results: [
      { text: 'synthetic genuine review', is_fake: 0, confidence_score: 12, classification: 'Genuine Review' },
      { text: 'synthetic suspicious review', is_fake: 1, confidence_score: 88, classification: 'Suspicious Review', fake_reasons: ['fixture reason'] },
      { text: 'synthetic uncertain review', is_fake: 0, confidence_score: 50, classification: 'Uncertain Review' },
    ],
    metrics: { total_scanned: 3 },
  };

  const view = EchoTraceUtils.analysisResultsView(response);
  assert.equal(view.state, 'results');
  assert.deepEqual(view.items.map((item) => item.text), [
    'synthetic genuine review', 'synthetic suspicious review', 'synthetic uncertain review',
  ]);
  assert.deepEqual(view.items.map((item) => item.classification), [
    'Likely Genuine', 'Potentially Fake', 'Uncertain',
  ]);
  assert.equal(view.items[1].fakeReasons[0], 'fixture reason');
  assert.equal(view.partial, false);
});

test('successful duplicate response with analyzed metrics but no rows is unavailable, not empty', () => {
  const view = EchoTraceUtils.analysisResultsView({
    success: true,
    duplicate_request: true,
    results: [],
    metrics: { total_scanned: 2 },
  });
  assert.equal(view.state, 'unavailable');
});

test('partial persisted results are preserved and explicitly marked partial', () => {
  const view = EchoTraceUtils.analysisResultsView({
    success: true,
    partial_results: true,
    results: [{ text: 'one available synthetic review', is_fake: 0, confidence_score: 10 }],
    metrics: { total_scanned: 1, expected_count: 2 },
  });
  assert.equal(view.state, 'results');
  assert.equal(view.items.length, 1);
  assert.equal(view.partial, true);
  assert.equal(view.expectedCount, 2);
});

test('a genuinely empty successful response remains an empty extraction/analysis state', () => {
  const view = EchoTraceUtils.analysisResultsView({
    success: true,
    results: [],
    metrics: { total_scanned: 0 },
  });
  assert.equal(view.state, 'empty');
});
