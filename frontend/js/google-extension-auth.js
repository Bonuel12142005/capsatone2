(() => {
    'use strict';
    const OAUTH_ORIGIN = location.origin;
    const CALLBACK_URI = `${OAUTH_ORIGIN}/backend/api/index.php?route=auth/google-extension-callback`;
    const API = `${OAUTH_ORIGIN}/backend/api/index.php`;
    const status = document.getElementById('status');
    const fragment = new URLSearchParams(location.hash.slice(1));
    // Remove one-time handoff/start material from the address bar before any async work.
    history.replaceState(null, '', location.pathname + location.search);

    const flowId = fragment.get('flow_id') || '';
    const extensionId = fragment.get('extension_id') || '';
    const state = fragment.get('status') || '';
    const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
    const extensionPattern = /^[a-p]{32}$/;
    const fail = (message) => { status.textContent = message; };

    if (!tokenPattern.test(flowId) || !extensionPattern.test(extensionId)) {
        fail('This sign-in request is invalid or expired. Close this tab and start again from the EchoTrace extension.');
        return;
    }

    if (state === 'handoff') {
        const code = fragment.get('code') || '';
        if (!tokenPattern.test(code)) {
            fail('The sign-in handoff is invalid. Close this tab and retry from the extension.');
            return;
        }
        sendToExtension(extensionId, { action: 'GOOGLE_OAUTH_HANDOFF', flow_id: flowId, handoff_code: code })
            .then((result) => {
                if (result?.success) fail(result.requires_verification
                    ? 'Google sign-in is complete. Open the extension to enter the email verification code.'
                    : 'Google sign-in is complete. You can return to the EchoTrace extension.');
                else fail('Google sign-in could not be completed. Close this tab and retry from the extension.');
            }).catch(() => fail('EchoTrace extension was not available. Close this tab and retry from the extension.'));
        return;
    }

    if (state === 'cancelled') {
        notifyExtensionTerminal(extensionId, flowId);
        fail('Google sign-in was cancelled. You can close this tab and try again.');
        return;
    }
    if (state === 'failed') {
        notifyExtensionTerminal(extensionId, flowId);
        fail('Google sign-in could not be completed. Close this tab and retry from the extension.');
        return;
    }
    if (state !== 'start') {
        fail('This sign-in request is invalid or expired. Close this tab and start again from the extension.');
        return;
    }

    const proofHash = fragment.get('proof_hash') || '';
    if (!tokenPattern.test(proofHash)) {
        fail('This sign-in request is invalid or expired. Close this tab and start again from the extension.');
        return;
    }

    let startFailure = 'Google sign-in could not be started. Close this tab and try again from the EchoTrace extension.';
    fetch(`${API}?route=auth/google-extension-start`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ flow_id: flowId, proof_hash: proofHash, extension_id: extensionId })
    }).then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload?.success || typeof payload.authorization_url !== 'string') {
            if (response.status === 429) {
                startFailure = 'Too many Google sign-in attempts. Wait a minute, then try again from the extension.';
            } else if (payload?.error_code === 'google_extension_origin_mismatch') {
                startFailure = 'This site is not configured for extension Google sign-in. Use the official EchoTrace extension and site.';
            } else if (response.status === 503) {
                startFailure = 'Google sign-in is temporarily unavailable. Try again later or sign in with your EchoTrace account.';
            }
            throw new Error('start_failed');
        }
        const authUrl = new URL(payload.authorization_url);
        if (authUrl.origin !== 'https://accounts.google.com'
            || authUrl.pathname !== '/o/oauth2/v2/auth'
            || authUrl.searchParams.get('redirect_uri') !== CALLBACK_URI
            || authUrl.searchParams.get('response_type') !== 'code'
            || authUrl.searchParams.get('response_mode') !== 'form_post'
            || authUrl.searchParams.get('code_challenge_method') !== 'S256') throw new Error('auth_url_invalid');
        location.replace(authUrl.href);
    }).catch(() => {
        notifyExtensionTerminal(extensionId, flowId);
        fail(startFailure);
    });

    function sendToExtension(id, message) {
        return new Promise((resolve, reject) => {
            if (!globalThis.chrome?.runtime?.sendMessage) return reject(new Error('extension_unavailable'));
            chrome.runtime.sendMessage(id, message, (response) => {
                const error = chrome.runtime.lastError;
                if (error || !response) return reject(new Error('extension_unavailable'));
                resolve(response);
            });
        });
    }

    function notifyExtensionTerminal(id, pendingFlowId) {
        sendToExtension(id, { action: 'GOOGLE_OAUTH_TERMINAL', flow_id: pendingFlowId }).catch(() => {});
    }
})();
