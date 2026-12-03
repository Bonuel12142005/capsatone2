const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash, webcrypto } = require('node:crypto');

const extensionRoot = path.join(__dirname, '..', 'chrome_extension');
const workerSource = fs.readFileSync(path.join(extensionRoot, 'scripts', 'background.js'), 'utf8');
const popupSource = fs.readFileSync(path.join(extensionRoot, 'popup', 'popup.js'), 'utf8');
const origin = 'https://echotrace.website';
const extensionId = 'a'.repeat(32);
const pendingKey = 'pending_google_web_auth';

function makeWorker() {
  let onMessage;
  let onMessageExternal;
  let tabId = 0;
  let failNextTab = false;
  const stored = {};
  const opened = [];
  const removed = [];
  const chrome = {
    runtime: {
      id: extensionId,
      getURL: resource => `chrome-extension://${extensionId}/${resource}`,
      onMessage: { addListener: listener => { onMessage = listener; } },
      onMessageExternal: { addListener: listener => { onMessageExternal = listener; } },
    },
    storage: {
      session: {
        get: async key => ({ [key]: structuredClone(stored[key]) }),
        set: async values => Object.assign(stored, structuredClone(values)),
        remove: async key => { delete stored[key]; },
      },
    },
    tabs: {
      create: async () => {
        if (failNextTab) {
          failNextTab = false;
          throw new Error('test tab failure');
        }
        return { id: ++tabId };
      },
      update: async (id, { url }) => { opened.push({ id, url }); },
      remove: async id => { removed.push(id); },
      onRemoved: { addListener: () => {} },
    },
  };
  const sandbox = {
    chrome, URL, URLSearchParams, TextEncoder, btoa, crypto: webcrypto,
    importScripts() {
      sandbox.EchoTraceConfig = {
        API_URL: `${origin}/backend/api/index.php`,
        FRONTEND_URL: `${origin}/`,
        OAUTH_ORIGIN: origin,
      };
    },
  };
  vm.runInNewContext(workerSource, sandbox, { filename: 'background.js' });

  return {
    opened, removed, stored,
    start(url = chrome.runtime.getURL('popup/popup.html')) {
      return new Promise(resolve => {
        onMessage({ action: 'GOOGLE_WEB_AUTH_START' }, { id: extensionId, url }, resolve);
      });
    },
    terminal(sender, flowId) {
      return new Promise(resolve => {
        onMessageExternal({ action: 'GOOGLE_OAUTH_TERMINAL', flow_id: flowId }, sender, resolve);
      });
    },
    failNextLaunch() { failNextTab = true; },
  };
}

test('popup delegates to the web-flow worker and sends only proof hash to the bridge', async () => {
  assert.match(popupSource, /action:\s*['"]GOOGLE_WEB_AUTH_START['"]/);
  const worker = makeWorker();
  const [first, second] = await Promise.all([worker.start(), worker.start()]);
  assert.equal(first.success, true);
  assert.equal(second.error_code, 'AUTH_FLOW_IN_PROGRESS');
  assert.equal((await worker.start()).error_code, 'AUTH_FLOW_IN_PROGRESS');
  const url = new URL(worker.opened[0].url);
  assert.equal(url.origin + url.pathname, `${origin}/google-extension-auth.html`);
  const fragment = new URLSearchParams(url.hash.slice(1));
  assert.equal(fragment.get('extension_id'), extensionId);
  assert.equal(fragment.get('status'), 'start');
  assert.match(fragment.get('flow_id'), /^[A-Za-z0-9_-]{43}$/);
  const proof = worker.stored[pendingKey].proof;
  assert.equal(fragment.get('proof_hash'), createHash('sha256').update(proof).digest('base64url'));
  assert.equal(url.href.includes(proof), false);
});

test('an expired tab can be retried without a worker restart or terminal message', async () => {
  const worker = makeWorker();
  assert.equal((await worker.start()).success, true);
  worker.stored[pendingKey].expiresAt = Date.now() - 1;
  assert.equal((await worker.start()).success, true);
  assert.deepEqual(worker.removed, [worker.opened[0].id]);
  assert.equal(worker.opened.length, 2);
});

test('failed launches clear pending state and a non-popup sender cannot start a flow', async () => {
  const worker = makeWorker();
  assert.equal((await worker.start('https://echotrace.website/')).error_code, 'AUTH_FLOW_FORBIDDEN');
  worker.failNextLaunch();
  assert.equal((await worker.start()).error_code, 'AUTH_FLOW_START_FAILED');
  assert.equal(worker.stored[pendingKey], undefined);
  assert.equal((await worker.start()).success, true);
});

test('terminal messages must match the configured bridge origin, pending tab and flow', async () => {
  const worker = makeWorker();
  assert.equal((await worker.start()).success, true);
  const { tabId, flowId } = worker.stored[pendingKey];
  const sender = { url: `${origin}/google-extension-auth.html`, tab: { id: tabId } };
  assert.equal((await worker.terminal({ ...sender, url: 'https://other.example/google-extension-auth.html' }, flowId)).success, false);
  assert.equal((await worker.terminal({ ...sender, tab: { id: tabId + 1 } }, flowId)).success, false);
  assert.equal((await worker.terminal(sender, 'x'.repeat(43))).success, false);
  assert.equal((await worker.terminal(sender, flowId)).success, true);
  assert.equal((await worker.start()).success, true);
});

test('bridge surfaces a start-origin mismatch and follows only the configured Google authorization URL', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'frontend/js/google-extension-auth.js'), 'utf8');
  const callback = `${origin}/backend/api/index.php?route=auth/google-extension-callback`;
  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.search = new URLSearchParams({
    redirect_uri: callback,
    response_type: 'code',
    response_mode: 'form_post',
    code_challenge_method: 'S256',
  }).toString();
  async function open(response) {
    const status = {};
    const sent = [];
    const navigations = [];
    vm.runInNewContext(source, {
      URL, URLSearchParams,
      location: {
        origin, pathname: '/google-extension-auth.html', search: '',
        hash: `#status=start&flow_id=${'A'.repeat(43)}&extension_id=${extensionId}&proof_hash=${'B'.repeat(43)}`,
        replace: value => navigations.push(value),
      },
      history: { replaceState() {} },
      document: { getElementById: () => status },
      chrome: { runtime: { sendMessage(id, data, done) { sent.push({ id, data }); done({ success: true }); } } },
      fetch: async (url, init) => {
        assert.equal(url, `${origin}/backend/api/index.php?route=auth/google-extension-start`);
        assert.equal(init.method, 'POST');
        return response;
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    return { status, sent, navigations };
  }
  const mismatch = await open({
    ok: false, status: 403,
    json: async () => ({ success: false, error_code: 'google_extension_origin_mismatch' }),
  });
  assert.match(mismatch.status.textContent, /not configured/);
  assert.equal(mismatch.sent[0].data.action, 'GOOGLE_OAUTH_TERMINAL');
  const valid = await open({ ok: true, json: async () => ({ success: true, authorization_url: authUrl.href }) });
  assert.deepEqual(valid.navigations, [authUrl.href]);
  authUrl.searchParams.set('redirect_uri', 'https://other.example/callback');
  const invalid = await open({ ok: true, json: async () => ({ success: true, authorization_url: authUrl.href }) });
  assert.deepEqual(invalid.navigations, []);
  assert.equal(invalid.sent[0].data.action, 'GOOGLE_OAUTH_TERMINAL');
});
