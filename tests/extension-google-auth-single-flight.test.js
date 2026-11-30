const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const extensionRoot = path.join(__dirname, '..', 'chrome_extension');
const workerSource = fs.readFileSync(path.join(extensionRoot, 'scripts', 'background.js'), 'utf8');
const popupSource = fs.readFileSync(path.join(extensionRoot, 'popup', 'popup.js'), 'utf8');

function makeWorker() {
  let onMessage;
  const callbacks = [];
  const launches = [];
  let throwNextLaunch = false;
  const extensionId = 'fixture-extension-id';
  const redirectUri = `https://${extensionId}.chromiumapp.org/`;
  const chrome = {
    runtime: {
      id: extensionId,
      lastError: null,
      getURL: (resource) => `chrome-extension://${extensionId}/${resource}`,
      onMessage: { addListener: (listener) => { onMessage = listener; } },
      onMessageExternal: { addListener: () => {} },
    },
    identity: {
      getRedirectURL: () => redirectUri,
      launchWebAuthFlow: (details, callback) => {
        launches.push(details);
        if (throwNextLaunch) {
          throwNextLaunch = false;
          throw new Error('synthetic API start failure');
        }
        callbacks.push(callback);
      },
    },
  };
  const sandbox = {
    chrome,
    URL,
    console: { log() {}, warn() {}, error() {} },
    importScripts() {
      sandbox.EchoTraceConfig = {
        API_URL: 'https://api.fixture.invalid/backend/api/index.php',
        FRONTEND_URL: 'https://echotrace.fixture.invalid/',
      };
    },
  };
  vm.runInNewContext(workerSource, sandbox, { filename: 'background.js' });

  const authUrl = (state = 'A'.repeat(32)) => {
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', 'fixture-client.apps.googleusercontent.com');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', 'B'.repeat(43));
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  };

  let nextDocumentId = 1;
  function dispatch(url = authUrl(), senderUrl = chrome.runtime.getURL('popup/popup.html')) {
    let responded = false;
    let resolveResponse;
    const response = new Promise((resolve) => { resolveResponse = resolve; });
    const keepChannelOpen = onMessage(
      { action: 'GOOGLE_AUTH_LAUNCH', auth_url: url },
      { id: extensionId, url: senderUrl, documentId: `popup-${nextDocumentId++}` },
      (value) => { responded = true; resolveResponse(value); },
    );
    if (keepChannelOpen !== true && !responded) resolveResponse(undefined);
    return response;
  }

  return {
    chrome,
    callbacks,
    launches,
    dispatch,
    authUrl,
    failNextLaunch() { throwNextLaunch = true; },
  };
}

test('service worker prevents overlap across popup close/reopen and releases after cancellation', async () => {
  const worker = makeWorker();
  const firstPopupRequest = worker.dispatch();
  assert.equal(worker.launches.length, 1);

  // A new popup document arrives while Chrome's original identity flow is pending.
  const reopenedPopupResponse = await worker.dispatch();
  assert.equal(reopenedPopupResponse.success, false);
  assert.equal(reopenedPopupResponse.error_code, 'AUTH_FLOW_IN_PROGRESS');
  assert.equal(worker.launches.length, 1, 'only one Chrome flow may be launched');

  worker.chrome.runtime.lastError = { message: 'synthetic cancellation text' };
  worker.callbacks[0](undefined);
  worker.chrome.runtime.lastError = null;
  const cancelled = await firstPopupRequest;
  assert.equal(cancelled.error_code, 'AUTH_FLOW_CANCELLED');

  const retryRequest = worker.dispatch();
  assert.equal(worker.launches.length, 2, 'a cancelled flow releases the worker lock');
  worker.callbacks[1]('https://fixture-extension-id.chromiumapp.org/?code=synthetic-code&state=' + 'A'.repeat(32));
  const completed = await retryRequest;
  assert.equal(completed.success, true);
  assert.match(completed.redirect_url, /synthetic-code/);
  assert.equal(worker.launches.length, 2);
});

test('synchronous Chrome API failure releases the lock for a later retry', async () => {
  const worker = makeWorker();
  worker.failNextLaunch();
  const failed = await worker.dispatch();
  assert.equal(failed.success, false);
  assert.equal(failed.error_code, 'AUTH_FLOW_START_FAILED');

  const retryRequest = worker.dispatch();
  assert.equal(worker.launches.length, 2);
  worker.callbacks[0](undefined);
  worker.chrome.runtime.lastError = null;
  const cancelled = await retryRequest;
  assert.equal(cancelled.error_code, 'AUTH_FLOW_CANCELLED');
});

test('invalid launch requests and non-popup senders never reach Chrome identity', async () => {
  const worker = makeWorker();
  const invalidUrl = await worker.dispatch('https://attacker.invalid/');
  assert.equal(invalidUrl.error_code, 'AUTH_REQUEST_INVALID');
  const invalidSender = await worker.dispatch(worker.authUrl(), 'https://shop.example/product');
  assert.equal(invalidSender.error_code, 'AUTH_FLOW_FORBIDDEN');
  assert.equal(worker.launches.length, 0);
});

test('accepts the complete state alphabet generated by the popup', async () => {
  const worker = makeWorker();
  const request = worker.dispatch(worker.authUrl('A._~-'.repeat(6) + 'AA'));
  assert.equal(worker.launches.length, 1, 'valid generated state must reach Chrome identity');

  worker.chrome.runtime.lastError = { message: 'synthetic cancellation text' };
  worker.callbacks[0](undefined);
  worker.chrome.runtime.lastError = null;
  const result = await request;
  assert.equal(result.error_code, 'AUTH_FLOW_CANCELLED');
});

test('continues to reject malformed OAuth state values', async () => {
  const worker = makeWorker();
  const response = await worker.dispatch(worker.authUrl('bad state with spaces'));
  assert.equal(response.error_code, 'AUTH_REQUEST_INVALID');
  assert.equal(worker.launches.length, 0);
});

test('popup delegates launch to the worker and retains PKCE exchange', () => {
  assert.equal((workerSource.match(/launchWebAuthFlow\s*\(/g) || []).length, 1);
  assert.equal((popupSource.match(/launchWebAuthFlow\s*\(/g) || []).length, 0);
  assert.match(popupSource, /action:\s*'GOOGLE_AUTH_LAUNCH'/);
  assert.match(popupSource, /code_verifier:\s*codeVerifier/);
  assert.doesNotMatch(popupSource, /GOOGLE_AUTH_FLOW_TIMEOUT_MS/);
});
