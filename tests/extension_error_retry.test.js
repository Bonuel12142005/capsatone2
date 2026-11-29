const assert = require('node:assert/strict');
const fs = require('node:fs');

const background = fs.readFileSync('chrome_extension/scripts/background.js', 'utf8');
const content = fs.readFileSync('chrome_extension/scripts/content.js', 'utf8');

assert.match(background, /function safeApiFailure\(problem, status\)/);
assert.match(background, /error_code: errorCode/);
assert.match(background, /status: 401, error_code: 'LOGIN_REQUIRED'/);
assert.doesNotMatch(background, /console\.(log|debug).*token|console\.(log|debug).*Authorization/i);

assert.match(content, /function safeDisplayError\(response\)/);
assert.doesNotMatch(content, /response\.error && response\.error\.length < 45/);
assert.match(content, /retry_analysis_clicked/);
assert.match(content, /retry_analysis_start/);
assert.match(content, /retry_analysis_ignored/);
assert.match(content, /if \(!btn \|\| btn\._scanning\)/);
assert.match(content, /retry\.addEventListener\('click'/);

console.log('extension error/retry safeguards: PASS');
