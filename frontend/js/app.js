// frontend/js/app.js

const escapeHtml = (value) => String(value ?? '').replace(/[&<>'"]/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#039;', '"': '&quot;'
})[character]);

const formatModelAccuracy = (accuracyVal, testSamples = null, status = null) => {
    if (status === 'not_evaluated' || accuracyVal === null || accuracyVal === undefined || accuracyVal === '') {
        return 'Not Available';
    }
    if (testSamples !== null && (Number(testSamples) <= 0 || !Number.isFinite(Number(testSamples)))) {
        return 'Not Available';
    }
    const num = Number(accuracyVal);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
        return 'Not Available';
    }
    // If passed as a decimal ratio > 0 and <= 1.0 (e.g. 0.9828, 0.75, 1), convert to percentage
    const normalized = (num > 0 && num <= 1.0) ? (num * 100) : num;
    if (normalized < 0 || normalized > 100) {
        return 'Not Available';
    }
    return `${normalized.toFixed(2)}%`;
};

window.addEventListener('message', (event) => {
    const message = event.data;
    if (event.source !== window || event.origin !== window.location.origin
        || message?.source !== 'ECHOTRACE_EXTENSION') return;

    if (message?.type === 'SCAN_SAVED') {
        if (EchoTraceAuth.isAuthenticated()) loadDashboardData();
        return;
    }
    if (message?.type === 'MANUAL_SCAN_COMPLETED') {
        handleManualExtensionResult(message.data);
        return;
    }
    if (message?.type === 'MANUAL_SCAN_FAILED') {
        handleManualExtensionFailure(message.error);
        return;
    }
    if (message?.type === 'MANUAL_REVIEWS_RESPONSE') {
        handleManualReviewsResponse(message);
        return;
    }
    if (message?.type !== 'OPEN_FULL_REPORT') return;

    const scanId = String(message.scan_id || '').trim();
    if (!/^\d+$/.test(scanId) || Number(scanId) < 1) return;
    sessionStorage.setItem('echotrace_pending_scan_id', scanId);

    const handleRequest = () => {
        if (!EchoTraceAuth.isAuthenticated()) {
            navigateTo('login');
            return;
        }
        sessionStorage.removeItem('echotrace_pending_scan_id');
        openDashboardFullReport(scanId);
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', handleRequest, { once: true });
    } else {
        setTimeout(handleRequest, 0);
    }
});

document.addEventListener('DOMContentLoaded', () => {
    // Initial setup
    initApp();

    // Listen for auth state changes
    window.addEventListener('authChange', (event) => {
        EchoTraceBilling.sessionChanged();
        EchoTraceAdminBilling.sessionChanged();
        updateNavbar();
        if (dashboardHistoryOwner !== null && dashboardHistoryOwner !== EchoTraceAuth.getUser()?.id) {
            clearDashboardHistory();
            if (EchoTraceAuth.isAuthenticated() && location.hash === '#dashboard') loadDashboardData();
        }
        if (EchoTraceAuth.isAuthenticated()) {
            startNotificationPolling();
            startSystemDataPolling();
        } else {
            stopNotificationPolling();
            stopSystemDataPolling();
            notificationItems = [];
            updateNotificationBadge(0);
        }

        // If logged out and on a protected page, navigate to landing.
        // Skip the redirect if the token was written very recently — this
        // prevents a fast 401 on a parallel dashboard request from
        // immediately redirecting the user who just successfully logged in.
        const currentHash = (window.location.hash.substring(1) || 'landing').split('?')[0];
        const protectedPages = ['dashboard', 'report', 'profile', 'admin', 'rag-assistant', 'audit-history', 'billing'];
        const tokenAge = Date.now() - (parseInt(sessionStorage.getItem('echotrace_token_written_at') || '0', 10));
        const tokenJustWritten = tokenAge < 3000;
        if (!EchoTraceAuth.isAuthenticated() && !tokenJustWritten && protectedPages.includes(currentHash)) {
            if (currentHash === 'billing' && event.detail?.sessionExpired) {
                navigateTo('login', 'reason=session-expired');
            } else {
                navigateTo('landing');
            }
        } else if (EchoTraceAuth.isAuthenticated() && currentHash === 'login') {
            navigateTo('dashboard');
            const pendingScanId = sessionStorage.getItem('echotrace_pending_scan_id');
            if (pendingScanId) {
                sessionStorage.removeItem('echotrace_pending_scan_id');
                openDashboardFullReport(pendingScanId);
            }
        }
    });

    // Hash change listener for browser navigation
    window.addEventListener('hashchange', () => {
        const hash = window.location.hash.substring(1) || 'landing';
        handleRoute(hash);
    });

    const resultsModal = document.getElementById('results-modal');
    resultsModal?.addEventListener('click', (event) => {
        if (event.target === resultsModal) closeResultsModal();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && resultsModal?.classList.contains('flex')) closeResultsModal();
        if (event.key === 'Escape' && document.getElementById('paste-reviews-modal')?.classList.contains('flex')) closePasteReviewsModal();
        if (event.key === 'Escape' && document.getElementById('history-delete-modal')?.classList.contains('flex')) closeHistoryDeleteModal();
        if (event.key === 'Escape' && document.getElementById('notifications-clear-modal')?.classList.contains('flex')) closeClearNotificationsModal();
        if (event.key === 'Escape' && !document.getElementById('notif-dropdown')?.classList.contains('hidden')) closeNotificationsDropdown();
    });
    document.addEventListener('click', (event) => {
        const dropdown = document.getElementById('notif-dropdown');
        const wrapper = document.getElementById('notif-bell-wrapper');
        if (!dropdown || dropdown.classList.contains('hidden')) return;
        if (wrapper && !wrapper.contains(event.target)) {
            closeNotificationsDropdown();
        }
    });
    document.getElementById('history-delete-modal')?.addEventListener('click', (event) => {
        if (event.target === event.currentTarget) closeHistoryDeleteModal();
    });
    document.getElementById('notifications-clear-modal')?.addEventListener('click', (event) => {
        if (event.target === event.currentTarget) closeClearNotificationsModal();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        if (EchoTraceAuth.isAuthenticated()) loadNotifications(false);
        refreshVisibleSystemData(true);
    });
    if (EchoTraceAuth.isAuthenticated()) {
        startNotificationPolling();
        startSystemDataPolling();
    }
});

let currentActiveSection = 'view-landing';
let loadedReportReviews = []; // Cache reviews for filtering
let loadedReportData = null; // Cache report data for export
let loadingReportScanId = null;
let reportRequestSequence = 0;
let dashboardRequestSequence = 0;
let reportReviewPage = 1;
const reportReviewPageSize = 10;

const initApp = async () => {
    // Check if token is passed in URL (from extension redirect)
    const urlParams = new URLSearchParams(window.location.search);
    const tokenFromUrl = urlParams.get('token');

    console.log("[App] Initializing... Token from URL:", tokenFromUrl ? tokenFromUrl.substring(0, 20) + "..." : "NO");

    if (tokenFromUrl) {
        // Auto-login with token from extension
        console.log("[App] Setting token to localStorage...");
        localStorage.setItem('echotrace_token', tokenFromUrl);
        sessionStorage.setItem('session_initialized', 'true');

        try {
            const response = await EchoTraceAPI.get('auth/profile');
            if (response.success && response.user) {
                console.log("[App] User profile loaded successfully:", response.user.username);
                localStorage.setItem('echotrace_user', JSON.stringify(response.user));
                window.dispatchEvent(new Event('authChange'));
            }
        } catch (err) {
            console.warn("[App] Failed to fetch profile with URL token:", err.message);
        }

        // Clean up token from URL without page reload
        const newUrl = window.location.pathname + (window.location.hash || '');
        window.history.replaceState({}, document.title, newUrl);
    } else {
        console.log("[App] No token in URL, proceeding with normal init");
    }

    // Render Icons
    if (window.lucide) lucide.createIcons();

    // Check initial auth
    updateNavbar();

    // Initialize auth — checks cookie session for new tabs before routing
    await EchoTraceAuth.init();
    updateNavbar(); // re-render navbar after cookie session resolved

    // Handle initial route
    const hash = window.location.hash.substring(1) || 'landing';
    console.log("[App] Navigating to route:", hash);
    handleRoute(hash);

};

const updateNavbar = () => {
    const isAuth = EchoTraceAuth.isAuthenticated();
    const isAdmin = EchoTraceAuth.isAdmin();

    // Show/hide guest vs auth nav links (Desktop)
    const guestOnly = document.getElementById('nav-auth-guest');
    const userOnly = document.getElementById('nav-auth-user');

    // Show/hide guest vs auth nav links (Mobile Sidebar)
    const sidebarGuestOnly = document.getElementById('sidebar-auth-guest');
    const sidebarUserOnly = document.getElementById('sidebar-auth-user');

    if (isAuth) {
        if (guestOnly) guestOnly.classList.add('hidden');
        if (userOnly) userOnly.classList.remove('hidden');
        if (sidebarGuestOnly) sidebarGuestOnly.classList.add('hidden');
        if (sidebarUserOnly) sidebarUserOnly.classList.remove('hidden');

        const user = EchoTraceAuth.getUser();
        const username = user ? user.username : 'Profile';

        const navUsernameEl = document.getElementById('nav-username');
        if (navUsernameEl) navUsernameEl.textContent = username;

        const sidebarUsernameEl = document.getElementById('sidebar-username');
        if (sidebarUsernameEl) sidebarUsernameEl.textContent = username;

        // Show auth links
        document.querySelectorAll('.auth-only').forEach(el => el.classList.remove('hidden'));
    } else {
        if (guestOnly) guestOnly.classList.remove('hidden');
        if (userOnly) userOnly.classList.add('hidden');
        if (sidebarGuestOnly) sidebarGuestOnly.classList.remove('hidden');
        if (sidebarUserOnly) sidebarUserOnly.classList.add('hidden');

        // Hide auth links
        document.querySelectorAll('.auth-only').forEach(el => el.classList.add('hidden'));
    }

    if (isAdmin) {
        document.querySelectorAll('.admin-only').forEach(el => el.classList.remove('hidden'));
    } else {
        document.querySelectorAll('.admin-only').forEach(el => el.classList.add('hidden'));
    }

    if (window.lucide) lucide.createIcons();
};

const toggleMobileMenu = () => {
    const sidebar = document.getElementById('mobile-sidebar');
    const panel = document.getElementById('mobile-sidebar-panel');
    if (!sidebar || !panel) return;

    if (sidebar.classList.contains('hidden')) {
        // Close notifications dropdown if open before opening mobile drawer
        if (typeof closeNotificationsDropdown === 'function') closeNotificationsDropdown();
        // Open Mobile Sidebar
        sidebar.classList.remove('hidden');
        document.documentElement.classList.add('overflow-hidden');
        document.body.classList.add('overflow-hidden');
        // Force reflow
        void sidebar.offsetWidth;
        panel.classList.remove('translate-x-full');
        panel.classList.add('translate-x-0');
    } else {
        // Close Mobile Sidebar
        document.documentElement.classList.remove('overflow-hidden');
        document.body.classList.remove('overflow-hidden');
        panel.classList.remove('translate-x-0');
        panel.classList.add('translate-x-full');
        // Wait for slide-out animation to complete (300ms) before hiding block
        setTimeout(() => {
            sidebar.classList.add('hidden');
        }, 300);
    }

    // Ensure Lucide icon elements render inside the sidebar
    if (window.lucide) lucide.createIcons();
};

const navigateTo = (pageName, params = '') => {
    const newHash = pageName + (params ? `?${params}` : '');
    if (window.location.hash === '#' + newHash) {
        handleRoute(newHash);
    } else {
        window.location.hash = newHash;
    }
};

const handleRoute = (routeString) => {
    // Parse params if any
    const parts = routeString.split('?');
    const page = parts[0];
    const params = new URLSearchParams(parts[1] || '');
    if (page !== 'billing') EchoTraceBilling.leave();
    if (page !== 'admin') EchoTraceAdminBilling.leave();

    const targetSectionId = `view-${page}`;
    const targetElement = document.getElementById(targetSectionId);

    if (!targetElement) {
        // Fallback to landing if section doesn't exist
        showSection('view-landing');
        return;
    }

    // Auth Route Guard
    const protectedPages = ['dashboard', 'report', 'profile', 'admin', 'rag-assistant', 'audit-history', 'billing'];
    if (protectedPages.includes(page) && !EchoTraceAuth.isAuthenticated()) {
        navigateTo('login');
        return;
    }

    // Admin Route Guard
    if (page === 'admin' && !EchoTraceAuth.isAdmin()) {
        navigateTo('dashboard');
        return;
    }

    showSection(targetSectionId);

    // Route-specific loader actions
    if (page === 'verify-email') {
        initVerifyEmailView();
    } else if (page === 'billing') {
        EchoTraceBilling.open();
    } else if (page === 'login' && params.get('reason') === 'session-expired') {
        const error = document.getElementById('login-error');
        error.textContent = 'Your session expired. Sign in again to view billing.';
        error.classList.remove('hidden');
    } else if (page === 'dashboard') {
        loadDashboardData();
    } else if (page === 'report') {
        const scanId = params.get('scan_id');
        if (scanId) {
            loadReportData(scanId);
        } else {
            navigateTo('dashboard');
        }
    } else if (page === 'profile') {
        loadProfileData();
    } else if (page === 'admin') {
        if (params.get('tab') === 'billing' || activeAdminTab === 'billing') switchAdminTab('billing');
        loadAdminData();
    } else if (page === 'rag-assistant') {
        loadRagAssistant();
    } else if (page === 'audit-history') {
        loadAuditHistory();
    }
};

const showSection = (sectionId) => {
    document.querySelectorAll('.view-section').forEach(sec => {
        sec.classList.add('hidden');
    });
    const activeSec = document.getElementById(sectionId);
    activeSec.classList.remove('hidden');

    // Update active nav link styles if necessary
    if (window.lucide) lucide.createIcons();
};

// --- AUTHENTICATION ACTIONS ---

const submitLogin = async (e) => {
    e.preventDefault();
    const loginInput = document.getElementById('login-input').value;
    const loginPass = document.getElementById('login-password').value;
    const rememberMe = document.getElementById('remember-me')?.checked === true;
    const errorEl = document.getElementById('login-error');
    const submitButton = document.querySelector('#login-form button[type="submit"]');

    errorEl.classList.add('hidden');
    if (submitButton) {
        submitButton.disabled = true;
        submitButton.dataset.originalText = submitButton.textContent;
        submitButton.textContent = 'Signing in...';
    }

    try {
        const res = await EchoTraceAuth.login(loginInput, loginPass, rememberMe);
        if (res.success) {
            if (window.location.hash !== '#dashboard') {
                navigateTo('dashboard');
            }
        } else if (res && res.requires_verification) {
            sessionStorage.setItem('echotrace_pending_verification_email', res.email || loginInput.trim());
            navigateTo('verify-email');
        } else {
            errorEl.textContent = res.error || "Login credentials incorrect.";
            errorEl.classList.remove('hidden');
            document.getElementById('login-password').select();
        }
    } catch (error) {
        errorEl.textContent = error?.message || 'Unable to reach the EchoTrace server. Please try again.';
        errorEl.classList.remove('hidden');
    } finally {
        if (submitButton) {
            submitButton.disabled = false;
            submitButton.textContent = submitButton.dataset.originalText || 'Sign In';
        }
    }
};

const submitRegister = async (e) => {
    e.preventDefault();
    const username = document.getElementById('register-username').value;
    const email = document.getElementById('register-email').value;
    const password = document.getElementById('register-password').value;
    const errorEl = document.getElementById('register-error');
    const successEl = document.getElementById('register-success');

    errorEl.classList.add('hidden');
    successEl.classList.add('hidden');

    const res = await EchoTraceAuth.register(username, email, password);
    if (res.success || res.requires_verification) {
        document.getElementById('register-form').reset();
        sessionStorage.setItem('echotrace_pending_verification_email', res.email || email.trim());
        if (res.requires_verification) {
            if (!res.success && res.error) {
                sessionStorage.setItem('echotrace_pending_verification_error', res.error);
            }
            navigateTo('verify-email');
        } else {
            successEl.textContent = res.message || "Registration completed. You can login now!";
            successEl.classList.remove('hidden');
            setTimeout(() => navigateTo('login'), 2000);
        }
    } else {
        errorEl.textContent = res.error || "Failed to create account.";
        errorEl.classList.remove('hidden');
    }
};


// --- GOOGLE IDENTITY SERVICES INTEGRATION ---

let googleClientIdConfigured = null;
let googleGsiInitialized = false;

const initGoogleIdentityServices = async () => {
    try {
        if (!googleClientIdConfigured) {
            const res = await EchoTraceAPI.get('auth/google-client-id');
            if (res && res.success && res.client_id) {
                googleClientIdConfigured = res.client_id;
            }
        }

        if (!googleClientIdConfigured) {
            console.info('[EchoTrace] Google Client ID is not yet configured on the server.');
            return;
        }

        if (typeof google === 'undefined' || !google.accounts || !google.accounts.id) {
            // GSI library still downloading asynchronously; poll briefly
            setTimeout(initGoogleIdentityServices, 300);
            return;
        }

        if (googleGsiInitialized) return;

        google.accounts.id.initialize({
            client_id: googleClientIdConfigured,
            callback: handleGoogleCredentialResponse,
            auto_select: false,
            cancel_on_tap_outside: true,
            context: 'signin'
        });

        // Render official button into containers if present
        const officialContainer = document.getElementById('google-official-btn-container');
        if (officialContainer) {
            officialContainer.classList.remove('hidden');
            google.accounts.id.renderButton(officialContainer, {
                theme: 'filled_black',
                size: 'large',
                width: '100%',
                shape: 'rectangular',
                text: 'continue_with'
            });
            // Hide custom fallback button once official button renders cleanly
            const customBtn = document.getElementById('google-custom-btn');
            if (customBtn) customBtn.classList.add('hidden');
        }
        const officialSignupContainer = document.getElementById('google-official-signup-btn-container');
        if (officialSignupContainer) {
            officialSignupContainer.classList.remove('hidden');
            google.accounts.id.renderButton(officialSignupContainer, {
                theme: 'filled_black',
                size: 'large',
                width: '100%',
                shape: 'rectangular',
                text: 'continue_with'
            });
            const customSignupBtn = document.getElementById('google-signup-custom-btn');
            if (customSignupBtn) customSignupBtn.classList.add('hidden');
        }

        googleGsiInitialized = true;
        console.log('[EchoTrace] Google Identity Services successfully initialized.');
    } catch (err) {
        console.warn('[EchoTrace] Could not initialize Google Identity Services:', err);
    }
};

const triggerGoogleSignIn = () => {
    const isRegister = window.location.hash.includes('register');
    const errorEl = document.getElementById(isRegister ? 'register-error' : 'login-error');
    if (errorEl) errorEl.classList.add('hidden');

    if (!googleClientIdConfigured) {
        // Fetch client ID if not cached yet
        EchoTraceAPI.get('auth/google-client-id').then(res => {
            if (res && res.success && res.client_id) {
                googleClientIdConfigured = res.client_id;
                initGoogleIdentityServices().then(() => {
                    executeGooglePrompt();
                });
            } else {
                if (errorEl) {
                    errorEl.textContent = 'Google Sign-In is not configured. Set GOOGLE_CLIENT_ID in your .env file.';
                    errorEl.classList.remove('hidden');
                }
            }
        }).catch(err => {
            if (errorEl) {
                errorEl.textContent = 'Unable to check Google Sign-In service. Check connection.';
                errorEl.classList.remove('hidden');
            }
        });
        return;
    }

    executeGooglePrompt();
};

const executeGooglePrompt = () => {
    const isRegister = window.location.hash.includes('register');
    const errorEl = document.getElementById(isRegister ? 'register-error' : 'login-error');
    const googleBtn = document.getElementById(isRegister ? 'google-signup-custom-btn' : 'google-custom-btn');
    const googleText = document.getElementById(isRegister ? 'google-signup-btn-text' : 'google-btn-text');

    if (typeof google === 'undefined' || !google.accounts || !google.accounts.id) {
        if (errorEl) {
            errorEl.textContent = 'Google Sign-In service is loading. Please wait a moment and try again.';
            errorEl.classList.remove('hidden');
        }
        return;
    }

    if (!googleGsiInitialized) {
        google.accounts.id.initialize({
            client_id: googleClientIdConfigured,
            callback: handleGoogleCredentialResponse,
            auto_select: false,
            cancel_on_tap_outside: true,
            context: 'signin'
        });
        googleGsiInitialized = true;
    }

    // Try prompt
    google.accounts.id.prompt((notification) => {
        if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
            const notDisplayedReason = notification.getNotDisplayedReason?.();
            const skippedReason = notification.getSkippedReason?.();
            console.log('[EchoTrace] Google One Tap dismissed or suppressed:', notDisplayedReason || skippedReason);
            
            // Check for origin mismatch or configuration error
            if (notDisplayedReason === 'origin_mismatch') {
                if (errorEl) {
                    const currentOrigin = window.location.origin;
                    errorEl.textContent = `Google OAuth Origin Mismatch: '${currentOrigin}' must be added to 'Authorized JavaScript origins' in Google Cloud Console.`;
                    errorEl.classList.remove('hidden');
                }
                return;
            }

            // If official button rendered, trigger click on it as fallback
            const targetContainer = isRegister ? '#google-official-signup-btn-container' : '#google-official-btn-container';
            const officialBtn = document.querySelector(targetContainer + ' div[role="button"]') || document.querySelector('#google-official-btn-container div[role="button"]');
            if (officialBtn) {
                officialBtn.click();
            }
        }
    });
};

const handleGoogleCredentialResponse = async (response) => {
    const isRegister = window.location.hash.includes('register');
    const errorEl = document.getElementById(isRegister ? 'register-error' : 'login-error');
    const googleBtn = document.getElementById(isRegister ? 'google-signup-custom-btn' : 'google-custom-btn');
    const googleText = document.getElementById(isRegister ? 'google-signup-btn-text' : 'google-btn-text');
    const rememberMe = document.getElementById('remember-me')?.checked !== false;

    if (!response || !response.credential) {
        if (errorEl) {
            errorEl.textContent = 'Google did not return an identity credential. Please try again.';
            errorEl.classList.remove('hidden');
        }
        return;
    }

    if (errorEl) errorEl.classList.add('hidden');
    if (googleBtn) {
        googleBtn.disabled = true;
        if (googleText) googleText.textContent = 'Signing in with Google…';
    }

    try {
        const res = await EchoTraceAuth.loginWithGoogle(response.credential, rememberMe);
        if (res.success) {
            if (window.location.hash !== '#dashboard') {
                navigateTo('dashboard');
            }
        } else if (res && res.requires_verification) {
            sessionStorage.setItem('echotrace_pending_verification_email', res.email || '');
            if (res.email_masked) {
                sessionStorage.setItem('echotrace_pending_verification_masked', res.email_masked);
            }
            navigateTo('verify-email');
        } else {
            if (errorEl) {
                errorEl.textContent = res.error || 'Google authentication failed.';
                errorEl.classList.remove('hidden');
            }
        }
    } catch (err) {
        if (errorEl) {
            errorEl.textContent = err?.message || 'Server error during Google sign-in. Please try again.';
            errorEl.classList.remove('hidden');
        }
    } finally {
        if (googleBtn) {
            googleBtn.disabled = false;
            if (googleText) googleText.textContent = 'Continue with Google';
        }
    }
};

const handleLogout = () => {
    EchoTraceAuth.logout();
    navigateTo('landing');
};

// --- EMAIL / LOGIN OTP VERIFICATION ACTIONS ---

let resendOtpCooldownTimer = null;

const initVerifyEmailView = () => {
    const email = sessionStorage.getItem('echotrace_pending_verification_email') || '';
    const masked = sessionStorage.getItem('echotrace_pending_verification_masked') || email;
    const targetDisplay = document.getElementById('verify-email-target-display');
    const input = document.getElementById('verify-otp-input');
    const errorEl = document.getElementById('verify-email-error');
    const successEl = document.getElementById('verify-email-success');
    const pendingError = sessionStorage.getItem('echotrace_pending_verification_error') || '';

    if (targetDisplay) {
        targetDisplay.textContent = masked ? `Sent to: ${masked}` : '';
    }
    if (errorEl) {
        errorEl.textContent = pendingError;
        errorEl.classList.toggle('hidden', !pendingError);
    }
    sessionStorage.removeItem('echotrace_pending_verification_error');
    if (successEl) successEl.classList.add('hidden');
    if (input) {
        input.value = '';
        setTimeout(() => input.focus(), 100);
    }
};

const submitEmailOtp = async (e) => {
    e.preventDefault();
    const email = sessionStorage.getItem('echotrace_pending_verification_email') || '';
    const otp = document.getElementById('verify-otp-input')?.value.trim() || '';
    const errorEl = document.getElementById('verify-email-error');
    const successEl = document.getElementById('verify-email-success');
    const submitBtn = document.getElementById('verify-otp-submit-btn');

    if (!email) {
        if (errorEl) {
            errorEl.textContent = 'Session lost. Please sign in or register again.';
            errorEl.classList.remove('hidden');
        }
        return;
    }

    if (!otp || otp.length !== 6) {
        if (errorEl) {
            errorEl.textContent = 'Please enter the full 6-digit code.';
            errorEl.classList.remove('hidden');
        }
        return;
    }

    if (errorEl) errorEl.classList.add('hidden');
    if (successEl) successEl.classList.add('hidden');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Verifying…';
    }

    try {
        const res = await EchoTraceAuth.verifyEmail(email, otp);
        if (res && res.success) {
            sessionStorage.removeItem('echotrace_pending_verification_email');
            sessionStorage.removeItem('echotrace_pending_verification_masked');
            if (successEl) {
                successEl.textContent = res.message || 'Verification successful! Logging in…';
                successEl.classList.remove('hidden');
            }
            setTimeout(() => {
                navigateTo('dashboard');
            }, 800);
        } else {
            if (errorEl) {
                errorEl.textContent = res?.error || 'Verification failed. Please check your code.';
                errorEl.classList.remove('hidden');
            }
        }
    } catch (err) {
        if (errorEl) {
            errorEl.textContent = err?.message || 'Server connection error during verification.';
            errorEl.classList.remove('hidden');
        }
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Verify & Continue';
        }
    }
};

const resendEmailOtp = async () => {
    const email = sessionStorage.getItem('echotrace_pending_verification_email') || '';
    const errorEl = document.getElementById('verify-email-error');
    const successEl = document.getElementById('verify-email-success');
    const resendBtn = document.getElementById('verify-resend-btn');

    if (!email) {
        if (errorEl) {
            errorEl.textContent = 'Session lost. Please return to sign in.';
            errorEl.classList.remove('hidden');
        }
        return;
    }

    if (resendBtn) resendBtn.disabled = true;

    try {
        const res = await EchoTraceAPI.post('auth/resend-otp', { email });
        if (res && res.success) {
            if (successEl) {
                successEl.textContent = res.message || 'A fresh code was sent to your email.';
                successEl.classList.remove('hidden');
            }
            if (errorEl) errorEl.classList.add('hidden');
            startResendOtpCountdown(60);
        } else {
            if (errorEl) {
                errorEl.textContent = res?.error || 'Unable to resend verification code.';
                errorEl.classList.remove('hidden');
            }
            if (resendBtn) resendBtn.disabled = false;
        }
    } catch (err) {
        if (errorEl) {
            errorEl.textContent = err?.message || 'Failed to request code.';
            errorEl.classList.remove('hidden');
        }
        if (resendBtn) resendBtn.disabled = false;
    }
};

const startResendOtpCountdown = (seconds) => {
    const resendBtn = document.getElementById('verify-resend-btn');
    if (!resendBtn) return;
    if (resendOtpCooldownTimer) clearInterval(resendOtpCooldownTimer);

    let count = seconds;
    resendBtn.disabled = true;
    resendBtn.textContent = `Resend in ${count}s`;

    resendOtpCooldownTimer = setInterval(() => {
        count--;
        if (count <= 0) {
            clearInterval(resendOtpCooldownTimer);
            resendOtpCooldownTimer = null;
            resendBtn.disabled = false;
            resendBtn.textContent = 'Resend Code';
        } else {
            resendBtn.textContent = `Resend in ${count}s`;
        }
    }, 1000);
};

// --- PROFILE & SETTINGS ---

const loadProfileData = () => {
    const user = EchoTraceAuth.getUser();
    if (user) {
        document.getElementById('profile-username').value = user.username || '';
        document.getElementById('profile-email').value = user.email || '';
    }
};

const submitContactForm = async (e) => {
    e.preventDefault();
    const name = document.getElementById('contact-name').value;
    const email = document.getElementById('contact-email').value;
    const subject = document.getElementById('contact-subject').value;
    const message = document.getElementById('contact-message').value;
    const msgEl = document.getElementById('contact-msg');

    msgEl.classList.add('hidden');

    try {
        const res = await EchoTraceAPI.post('support/contact', { name, email, subject, message });
        if (res.success) {
            msgEl.className = "p-3 text-xs rounded-xl text-center bg-emerald-500/10 text-emerald-400";
            msgEl.textContent = res.message || "Thank you! Your message has been sent successfully.";
            msgEl.classList.remove('hidden');
            document.getElementById('contact-form').reset();
        } else {
            msgEl.className = "p-3 text-xs rounded-xl text-center bg-rose-500/10 text-rose-400";
            msgEl.textContent = res.error || "Failed to submit message.";
            msgEl.classList.remove('hidden');
        }
    } catch (err) {
        msgEl.className = "p-3 text-xs rounded-xl text-center bg-rose-500/10 text-rose-400";
        msgEl.textContent = err.message || "An unexpected error occurred.";
        msgEl.classList.remove('hidden');
    }
};

const submitProfile = async (e) => {
    e.preventDefault();
    const username = document.getElementById('profile-username').value;
    const email = document.getElementById('profile-email').value;
    const msgEl = document.getElementById('profile-msg');

    msgEl.classList.add('hidden');

    const res = await EchoTraceAuth.updateProfile(username, email);
    if (res.success) {
        msgEl.className = "p-3 text-xs rounded-xl text-center bg-emerald-500/10 text-emerald-400";
        msgEl.textContent = res.message;
        msgEl.classList.remove('hidden');
    } else {
        msgEl.className = "p-3 text-xs rounded-xl text-center bg-rose-500/10 text-rose-400";
        msgEl.textContent = res.error;
        msgEl.classList.remove('hidden');
    }
};

const submitPassword = async (e) => {
    e.preventDefault();
    const oldPass = document.getElementById('pass-old').value;
    const newPass = document.getElementById('pass-new').value;
    const confirmPass = document.getElementById('pass-confirm').value;
    const msgEl = document.getElementById('password-msg');

    msgEl.classList.add('hidden');

    if (newPass !== confirmPass) {
        msgEl.className = "p-3 text-xs rounded-xl text-center bg-rose-500/10 text-rose-400";
        msgEl.textContent = "New passwords do not match.";
        msgEl.classList.remove('hidden');
        return;
    }

    const res = await EchoTraceAuth.changePassword(oldPass, newPass);
    if (res.success) {
        msgEl.className = "p-3 text-xs rounded-xl text-center bg-emerald-500/10 text-emerald-400";
        msgEl.textContent = res.message;
        msgEl.classList.remove('hidden');
        document.getElementById('password-form').reset();
    } else {
        msgEl.className = "p-3 text-xs rounded-xl text-center bg-rose-500/10 text-rose-400";
        msgEl.textContent = res.error;
        msgEl.classList.remove('hidden');
    }
};

// --- USER DASHBOARD ACTIONS ---

let allScans = [];
let dashboardHistoryOwner = null;
let dashboardHistoryFilter = 'all';

function clearDashboardHistory() {
    dashboardRequestSequence++;
    dashboardHistoryOwner = null;
    allScans = [];
    selectedHistoryScanIds.clear();
    document.getElementById('history-table-body')?.replaceChildren();
    document.getElementById('history-mobile-cards')?.replaceChildren();
}
const selectedHistoryScanIds = new Set();
let historyDeleteRequest = null;
let historyDeleteInProgress = false;
let historyDeleteReturnFocus = null;

const updateHistorySelectionUi = (displayedScans = null) => {
    const displayed = displayedScans || allScans;
    const visibleIds = displayed.map(scan => String(scan.id));
    const selectedCount = selectedHistoryScanIds.size;
    const selectAll = document.getElementById('history-select-all');
    if (selectAll) {
        selectAll.checked = visibleIds.length > 0 && visibleIds.every(id => selectedHistoryScanIds.has(id));
        selectAll.indeterminate = visibleIds.some(id => selectedHistoryScanIds.has(id)) && !selectAll.checked;
    }
    const counter = document.getElementById('history-selection-count');
    if (counter) counter.textContent = `${selectedCount} record${selectedCount === 1 ? '' : 's'} selected`;
    const selectedButton = document.getElementById('history-delete-selected');
    if (selectedButton) selectedButton.disabled = selectedCount === 0 || historyDeleteInProgress;
    const allButton = document.getElementById('history-delete-all');
    if (allButton) allButton.disabled = allScans.length === 0 || historyDeleteInProgress;
};

const toggleHistoryScanSelection = (scanId, checked) => {
    const id = String(scanId);
    if (checked) selectedHistoryScanIds.add(id); else selectedHistoryScanIds.delete(id);
    document.querySelectorAll(`[data-history-scan-id="${id}"]`).forEach(input => { input.checked = checked; });
    updateHistorySelectionUi();
};

const toggleAllHistorySelections = (checked) => {
    const visible = getDisplayedHistoryScans();
    visible.forEach(scan => checked ? selectedHistoryScanIds.add(String(scan.id)) : selectedHistoryScanIds.delete(String(scan.id)));
    populateHistoryTable(visible);
};

const getDisplayedHistoryScans = () => {
    const search = document.getElementById('history-search')?.value.trim().toLowerCase() || '';
    return allScans.filter(scan => {
        const matchesSearch = !search || String(scan.product_title || '').toLowerCase().includes(search)
            || String(scan.platform || '').toLowerCase().includes(search);
        const matchesClassification = dashboardHistoryFilter === 'fake'
            ? Number(scan.fake_count) > 0
            : dashboardHistoryFilter === 'genuine'
                ? Number(scan.genuine_count) > 0
                : true;
        return matchesSearch && matchesClassification;
    });
};

const openUserStatistic = (filter = 'all') => {
    dashboardHistoryFilter = ['fake', 'genuine'].includes(filter) ? filter : 'all';
    const search = document.getElementById('history-search');
    if (search) search.value = '';
    populateHistoryTable(getDisplayedHistoryScans());
    document.getElementById('recent-audit-history-section')?.scrollIntoView({ block: 'start' });
};

const openAdminStatistic = () => {
    if (!EchoTraceAuth.isAuthenticated() || !EchoTraceAuth.isAdmin()) return;
    switchAdminTab('reports');
    const target = document.getElementById('asr-table-body')?.closest('.admin-table-container')
        || document.getElementById('admin-tab-reports');
    target?.scrollIntoView({ block: 'start' });
};

const activateDashboardStatistic = (event) => {
    if (event.type === 'keydown') {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
    }
    const card = event.currentTarget;
    if (card?.hasAttribute('data-dashboard-stat')) {
        openUserStatistic(card.dataset.dashboardStat);
        return;
    }
    if (card?.hasAttribute('data-admin-dashboard-stat') || card?.hasAttribute('data-admin-report-stat')) {
        openAdminStatistic();
    }
};

const openHistoryDeleteModal = (request) => {
    const modal = document.getElementById('history-delete-modal');
    if (!modal || historyDeleteInProgress) return;
    historyDeleteReturnFocus = document.activeElement;
    historyDeleteRequest = request;
    document.getElementById('history-delete-modal-title').textContent = request.type === 'all' ? 'Delete All Audit History?' : request.ids.length === 1 ? 'Delete Audit Record?' : 'Delete Selected Audit Records?';
    document.getElementById('history-delete-modal-message').textContent = request.type === 'all'
        ? `You are about to permanently delete all ${request.count} audit records in your account and their associated report data. This action cannot be undone.`
        : `You are about to permanently delete ${request.count} selected audit record${request.count === 1 ? '' : 's'} and their associated report data. This action cannot be undone.`;
    const status = document.getElementById('history-delete-modal-status'); status.classList.add('hidden'); status.textContent = '';
    modal.classList.remove('hidden'); modal.classList.add('flex');
    document.getElementById('history-delete-confirm')?.focus();
    if (window.lucide) lucide.createIcons();
};

const closeHistoryDeleteModal = () => {
    if (historyDeleteInProgress) return;
    const modal = document.getElementById('history-delete-modal');
    modal?.classList.add('hidden'); modal?.classList.remove('flex'); historyDeleteRequest = null;
    historyDeleteReturnFocus?.focus?.(); historyDeleteReturnFocus = null;
};

const requestDeleteSelectedScans = () => {
    const ids = [...selectedHistoryScanIds];
    if (ids.length) openHistoryDeleteModal({ type: 'selected', ids, count: ids.length });
};

const requestDeleteAllScans = () => {
    if (allScans.length) openHistoryDeleteModal({ type: 'all', ids: [], count: allScans.length });
};

const deleteScan = (scanId) => {
    const normalizedId = String(scanId || '').trim();
    if (/^\d+$/.test(normalizedId)) openHistoryDeleteModal({ type: 'selected', ids: [normalizedId], count: 1 });
};

const confirmHistoryDeletion = async () => {
    if (!historyDeleteRequest || historyDeleteInProgress) return;
    historyDeleteInProgress = true;
    const request = historyDeleteRequest;
    const confirmButton = document.getElementById('history-delete-confirm');
    const cancelButton = document.getElementById('history-delete-cancel');
    const status = document.getElementById('history-delete-modal-status');
    confirmButton.disabled = true; cancelButton.disabled = true; confirmButton.textContent = 'Deleting...';
    status.textContent = 'Deleting audit records securely...'; status.className = 'mt-3 text-sm text-sky-300';
    updateHistorySelectionUi();
    try {
        const response = request.type === 'all'
            ? await EchoTraceAPI.delete('scan/delete-all')
            : await EchoTraceAPI.delete('scan/delete-selected', { scan_ids: request.ids });
        if (!response?.success) throw new Error(response?.error || 'Unable to delete the scan record.');
        (response.scan_ids || request.ids).forEach(id => selectedHistoryScanIds.delete(String(id)));
        if (request.type === 'all') selectedHistoryScanIds.clear();
        await loadDashboardData();
        historyDeleteInProgress = false; closeHistoryDeleteModal();
        showNotification(response.message || 'Audit records deleted successfully.', 'success');
    } catch (error) {
        console.error('[EchoTrace] Scan deletion failed:', error); status.textContent = error.message || 'Unable to delete the audit records. Please try again.'; status.className = 'mt-3 text-sm text-rose-300';
    } finally {
        historyDeleteInProgress = false; confirmButton.disabled = false; cancelButton.disabled = false; confirmButton.textContent = 'Delete Records'; updateHistorySelectionUi();
    }
};

const populateDashboardHistoryError = (message) => {
    const tbody = document.getElementById('history-table-body');
    const mobileCards = document.getElementById('history-mobile-cards');
    if (tbody) {
        tbody.innerHTML = `
            <tr>
                <td colspan="7" class="p-8 text-center text-rose-400 text-sm">
                    <svg xmlns="http://www.w3.org/2000/svg" class="w-6 h-6 opacity-60 mx-auto mb-2" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg>
                    ${message}
                    <br><button onclick="loadDashboardData()" class="mt-3 inline-block text-xs text-cyan-400 border border-cyan-400/30 px-3 py-1 rounded-lg hover:bg-cyan-400/10 transition-all">Retry</button>
                </td>
            </tr>`;
    }
    if (mobileCards) {
        mobileCards.innerHTML = `<div class="text-center text-rose-400 text-sm py-8">${message}</div>`;
    }
};

const loadDashboardData = async () => {
    // 1. Wait for authentication initialization to resolve before querying protected history
    if (typeof EchoTraceAuth !== 'undefined' && typeof EchoTraceAuth.ready === 'function') {
        await EchoTraceAuth.ready();
    }
    if (!EchoTraceAuth.isAuthenticated()) return;

    const historyOwner = EchoTraceAuth.getUser()?.id;
    if (historyOwner == null) return;
    if (dashboardHistoryOwner !== historyOwner) {
        clearDashboardHistory();
        dashboardHistoryOwner = historyOwner;
    }
    const requestId = ++dashboardRequestSequence;

    // Show loading state if no scans are rendered yet
    const tbody = document.getElementById('history-table-body');
    const mobileCards = document.getElementById('history-mobile-cards');
    if (tbody && (!allScans || allScans.length === 0)) {
        tbody.innerHTML = `
            <tr>
                <td colspan="7" class="p-8 text-center text-gray-500">
                    <i data-lucide="loader" class="w-4 h-4 animate-spin inline-block mr-2"></i>Loading history...
                </td>
            </tr>`;
        if (typeof lucide !== 'undefined') lucide.createIcons();
    }
    if (mobileCards && (!allScans || allScans.length === 0)) {
        mobileCards.innerHTML = `
            <div class="text-center text-gray-500 py-8">
                <i data-lucide="loader" class="w-4 h-4 animate-spin inline-block mr-2"></i>Loading history...
            </div>`;
        if (typeof lucide !== 'undefined') lucide.createIcons();
    }

    try {
        const user = EchoTraceAuth.getUser();
        if (user) {
            const welcomeEl = document.getElementById('dashboard-welcome');
            if (welcomeEl) welcomeEl.textContent = `Welcome back, ${user.username}`;
        }

        // Bounded automatic retry: try up to 3 times (initial + 2 retries) with short backoff
        let data = null;
        let lastError = null;
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (requestId !== dashboardRequestSequence || historyOwner !== EchoTraceAuth.getUser()?.id) return;
            try {
                data = await EchoTraceAPI.get('scan/history');
                if (data && data.success) {
                    break;
                }
                lastError = new Error(data?.error || 'Invalid scan history response.');
            } catch (err) {
                lastError = err;
                // Do not retry confirmed authentication rejections
                if (err?.status === 401 || err?.status === 403 || err?.code === 'unauthorized') {
                    throw err;
                }
                // Short exponential backoff for transient network or server busy state
                if (attempt < maxAttempts) {
                    const delayMs = attempt * 300;
                    await new Promise(resolve => setTimeout(resolve, delayMs));
                }
            }
        }

        if (requestId !== dashboardRequestSequence || historyOwner !== EchoTraceAuth.getUser()?.id) return;

        if (!data || !data.success) {
            throw lastError || new Error('Failed to load scan history.');
        }

        allScans = data.history || [];
        [...selectedHistoryScanIds].forEach(id => {
            if (!allScans.some(scan => String(scan.id) === id)) selectedHistoryScanIds.delete(id);
        });

        // 1. Render Table Rows (independent of charts or stats)
        populateHistoryTable(getDisplayedHistoryScans());

        // 2. Compute and update stat cards safely
        try {
            const totalScans = allScans.length;
            let fakeCount = 0;
            let genuineCount = 0;

            allScans.forEach(s => {
                fakeCount += parseInt(s.fake_count || 0);
                genuineCount += parseInt(s.genuine_count || 0);
            });

            const statScansEl = document.getElementById('stat-scans');
            const statFakesEl = document.getElementById('stat-fakes');
            const statGenuinesEl = document.getElementById('stat-genuines');
            if (statScansEl) statScansEl.textContent = totalScans;
            if (statFakesEl) statFakesEl.textContent = fakeCount;
            if (statGenuinesEl) statGenuinesEl.textContent = genuineCount;

            // Update Recent Audit History top summary cards
            let uncertainCount = 0;
            allScans.forEach(s => { uncertainCount += parseInt(s.uncertain_count || 0); });
            const totalReviewsAnalyzed = fakeCount + genuineCount + uncertainCount;
            const avgTrustScore = totalScans > 0
                ? (allScans.reduce((sum, s) => sum + parseFloat(s.trust_score || 0), 0) / totalScans)
                : 0;

            const recentTotalScansEl = document.getElementById('recent-history-total-scans');
            const recentAvgTrustEl = document.getElementById('recent-history-avg-trust');
            const recentTotalReviewsEl = document.getElementById('recent-history-total-reviews');
            if (recentTotalScansEl) recentTotalScansEl.textContent = totalScans;
            if (recentAvgTrustEl) recentAvgTrustEl.textContent = totalScans > 0 ? `${avgTrustScore.toFixed(2)}%` : '0.0%';
            if (recentTotalReviewsEl) recentTotalReviewsEl.textContent = totalReviewsAnalyzed;
        } catch (statErr) {
            console.warn('[EchoTrace] Stats computation warning:', statErr);
        }

        // 3. Fetch model accuracy asynchronously
        EchoTraceAPI.get('scan/model-accuracy').then(evalRes => {
            const ev = evalRes?.model_evaluation;
            const el = document.getElementById('stat-accuracy');
            if (!el) return;
            const formatted = formatModelAccuracy(ev?.test_accuracy, ev?.test_samples ?? ev?.test_size, ev?.status);
            el.textContent = formatted;
            if (formatted !== 'Not Available') {
                el.title = `Test accuracy on ${ev?.test_size ?? ev?.test_samples ?? '?'} held-out samples (${ev?.dataset_scope ?? 'labeled data'})`;
            } else {
                el.title = 'No valid held-out model evaluation is available yet.';
            }
        }).catch(() => {
            const el = document.getElementById('stat-accuracy');
            if (el) {
                el.textContent = 'Not Available';
                el.title = 'No valid held-out model evaluation is available yet.';
            }
        });

        // 4. Render Dashboard Charts safely in isolated try/catch
        try {
            const platforms = {};
            allScans.forEach(s => {
                const plat = s.platform || 'unknown';
                platforms[plat] = (platforms[plat] || 0) + 1;
            });
            const platformList = Object.keys(platforms).map(k => ({ platform: k, count: platforms[k] }));
            const recentScansForChart = [...allScans].slice(0, 7).reverse();

            if (typeof EchoTraceCharts !== 'undefined' && typeof EchoTraceCharts.renderDashboardCharts === 'function') {
                EchoTraceCharts.renderDashboardCharts(recentScansForChart, platformList);
            }
        } catch (chartErr) {
            console.warn('[EchoTrace] Dashboard chart render warning (non-fatal):', chartErr);
        }
    } catch (e) {
        if (requestId !== dashboardRequestSequence || historyOwner !== EchoTraceAuth.getUser()?.id) return;
        console.error('[EchoTrace] Dashboard history load error:', e);
        if (allScans && allScans.length > 0) {
            // Keep valid existing data visible during background refresh failures
            if (typeof showNotification === 'function') {
                showNotification('Unable to refresh recent audit history.', 'warning');
            }
        } else {
            populateDashboardHistoryError('Unable to load scan history. Check your connection and try again.');
        }
    }
};

const populateHistoryTable = (scans) => {
    const tbody = document.getElementById('history-table-body');
    const mobileCards = document.getElementById('history-mobile-cards');

    if (!tbody || !mobileCards) {
        console.warn('[EchoTrace] history-table-body or history-mobile-cards not found in DOM');
        return;
    }

    tbody.innerHTML = '';
    mobileCards.innerHTML = '';

    if (!scans || scans.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="7" class="p-10 text-center">
                    <div class="flex flex-col items-center gap-3 text-gray-500">
                        <svg xmlns="http://www.w3.org/2000/svg" class="w-10 h-10 opacity-30" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/></svg>
                        <p class="text-sm font-medium">No audit history yet</p>
                        <p class="text-xs text-gray-600">Run your first scan using the <span class="text-emerald-400">Screenshot Analyzer</span> above</p>
                    </div>
                </td>
            </tr>
        `;
        mobileCards.innerHTML = `
            <div class="flex flex-col items-center gap-3 text-gray-500 py-10">
                <svg xmlns="http://www.w3.org/2000/svg" class="w-10 h-10 opacity-30" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/></svg>
                <p class="text-sm font-medium">No audit history yet</p>
                <p class="text-xs text-gray-600">Run your first scan to see results here</p>
            </div>
        `;
        return;
    }


    scans.forEach((s) => {
        const scanId = Number(s.id);
        if (!Number.isInteger(scanId) || scanId < 1) return;
        const safeScanId = String(scanId);
        const safePlatform = escapeHtml(s.platform || 'unknown');
        const safeProductTitle = escapeHtml(s.product_title || 'Untitled product');
        const scanStatus = s.scan_status === 'completed' ? 'Completed' : '';
        const fakeCount = Math.max(0, Number(s.fake_count) || 0);
        const genuineCount = Math.max(0, Number(s.genuine_count) || 0);
        const uncertainCount = Math.max(0, Number(s.uncertain_count) || 0);
        const reviewsAnalyzed = fakeCount + genuineCount + uncertainCount;
        // Desktop table row
        const tr = document.createElement('tr');
        tr.className = "hover:bg-glassBorder/10 transition-colors";

        const platformBadge = `<span class="px-2.5 py-1 text-[10px] font-bold rounded-lg border uppercase ${s.platform === 'amazon' ? 'bg-amber-500/10 border-amber-500/20 text-amber-400' :
                s.platform === 'shopee' ? 'bg-orange-500/10 border-orange-500/20 text-orange-400' :
                    'bg-sky-500/10 border-sky-500/20 text-sky-400'
            }">${safePlatform}</span>`;

        const trustPct = parseFloat(s.trust_score || 0);
        const trustClass = trustPct >= 80 ? 'text-emerald-400' : (trustPct >= 50 ? 'text-amber-400' : 'text-rose-400');

        const date = new Date(s.scan_date).toLocaleDateString(undefined, {
            year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });

        tr.innerHTML = `
            <td class="p-3.5 sm:p-4 whitespace-nowrap"><input type="checkbox" aria-label="Select audit record" data-history-scan-id="${safeScanId}" ${selectedHistoryScanIds.has(safeScanId) ? 'checked' : ''} onchange="toggleHistoryScanSelection('${safeScanId}', this.checked)" class="accent-emeraldGreen"></td>
            <td class="p-3.5 sm:p-4 whitespace-nowrap">${platformBadge}</td>
            <td class="p-3.5 sm:p-4 font-semibold text-white max-w-[220px] sm:max-w-xs truncate" title="${safeProductTitle}">${safeProductTitle}${scanStatus ? `<span class="block text-xs text-gray-300 font-normal">${scanStatus}</span>` : ''}</td>
            <td class="p-3.5 sm:p-4 font-bold whitespace-nowrap ${trustClass}">${trustPct.toFixed(2)}%</td>
            <td class="p-3.5 sm:p-4 text-gray-200 whitespace-nowrap">${reviewsAnalyzed}</td>
            <td class="p-3.5 sm:p-4 text-gray-400 text-xs whitespace-nowrap">${date}</td>
            <td class="p-3.5 sm:p-4 text-center whitespace-nowrap">
                <div class="flex items-center justify-center gap-2">
                    <button type="button" onclick="openDashboardFullReport('${safeScanId}')" class="text-xs bg-emeraldGreen/10 border border-emeraldGreen/30 text-emeraldGreen px-3 py-1.5 rounded-lg hover:bg-emeraldGreen hover:text-white transition-all whitespace-nowrap">View Report</button>
                    <button type="button" onclick="deleteScan('${safeScanId}', this)" data-delete-scan-id="${safeScanId}" class="text-xs bg-rose-500/10 border border-rose-500/30 text-rose-300 px-3 py-1.5 rounded-lg hover:bg-rose-500 hover:text-white transition-all disabled:opacity-50 disabled:cursor-wait whitespace-nowrap">Delete</button>
                </div>
            </td>
        `;
        tbody.appendChild(tr);

        // Mobile card
        const card = document.createElement('div');
        card.className = "glass-panel p-4 rounded-xl border border-glassBorder hover:bg-glassBorder/10 transition-colors";

        card.innerHTML = `
            <div class="flex justify-between items-start mb-3">
                <label class="mr-2 pt-1"><input type="checkbox" aria-label="Select audit record" data-history-scan-id="${safeScanId}" ${selectedHistoryScanIds.has(safeScanId) ? 'checked' : ''} onchange="toggleHistoryScanSelection('${safeScanId}', this.checked)" class="accent-emeraldGreen"></label>
                <div class="flex-1 min-w-0 pr-3">
                    <div class="flex items-center gap-2 mb-1">
                        ${platformBadge}
                        <span class="text-xs text-gray-400">${date}</span>
                    </div>
                    <h4 class="font-semibold text-white text-sm leading-tight line-clamp-2">${safeProductTitle}</h4>
                    <p class="text-xs text-gray-300 mt-1">${reviewsAnalyzed} analyzed${scanStatus ? ` &middot; ${scanStatus}` : ''}</p>
                </div>
                <div class="text-right flex-shrink-0">
                    <div class="text-xl font-bold ${trustClass}">${trustPct.toFixed(0)}%</div>
                    <div class="text-[10px] text-gray-400 uppercase font-semibold">Trust</div>
                </div>
            </div>
            
            <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                    <div>
                        <span class="text-rose-400 font-semibold">${fakeCount}</span>
                        <span class="text-gray-500">fake</span>
                    </div>
                    <div class="w-px h-3 bg-glassBorder"></div>
                    <div>
                        <span class="text-emerald-400 font-semibold">${genuineCount}</span>
                        <span class="text-gray-500">genuine</span>
                    </div>
                    <div class="w-px h-3 bg-glassBorder"></div>
                    <div>
                        <span class="text-amber-400 font-semibold">${uncertainCount}</span>
                        <span class="text-gray-500">uncertain</span>
                    </div>
                </div>
                <div class="grid w-full grid-cols-2 gap-2 sm:w-auto sm:flex sm:items-center">
                    <button onclick="openDashboardFullReport('${safeScanId}')" class="history-card-action text-xs bg-emeraldGreen/10 border border-emeraldGreen/30 text-emeraldGreen px-3 py-2 rounded-lg hover:bg-emeraldGreen hover:text-white transition-all flex items-center justify-center space-x-1 min-h-11 whitespace-nowrap">
                        <span>View Report</span><i data-lucide="arrow-right" class="w-3 h-3"></i>
                    </button>
                    <button type="button" onclick="deleteScan('${safeScanId}', this)" data-delete-scan-id="${safeScanId}" class="history-card-action text-xs bg-rose-500/10 border border-rose-500/30 text-rose-300 px-3 py-2 rounded-lg hover:bg-rose-500 hover:text-white transition-all disabled:opacity-50 disabled:cursor-wait min-h-11 whitespace-nowrap">Delete</button>
                </div>
            </div>
        `;

        mobileCards.appendChild(card);
    });

    console.log('Mobile cards after population:', mobileCards.children.length); // Temporary debug

    // Force mobile view visibility for debugging  
    if (mobileCards.children.length > 0) {
        console.log('Mobile cards populated successfully! Check if container is visible.');
        // Force show mobile container for debugging
        const mobileContainer = mobileCards.parentElement;
        if (mobileContainer) {
            console.log('Mobile container classes:', mobileContainer.className);
        }
    }

    // Initialize Lucide icons for the new cards
    if (typeof lucide !== 'undefined') {
        lucide.createIcons();
    }
    updateHistorySelectionUi(scans);
};

const filterHistory = () => {
    const filtered = getDisplayedHistoryScans();
    populateHistoryTable(filtered);

    // Re-initialize Lucide icons after filtering
    if (typeof lucide !== 'undefined') {
        lucide.createIcons();
    }
};

// --- CHROME EXTENSION DOWNLOAD ACTIONS ---

const downloadExtension = () => {
    // Direct link to the PHP download endpoint
    const downloadUrl = EchoTraceAPI.getBaseURL() + 'extension/download';

    const link = document.createElement('a');
    link.href = downloadUrl;
    link.download = 'echotrace-extension.zip';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    showNotification('Download started! Follow the installation guide to set it up.', 'success');
};

const showInstallInstructions = () => {
    const instructions = document.getElementById('install-instructions');
    instructions.classList.toggle('hidden');

    // Re-initialize Lucide icons
    if (typeof lucide !== 'undefined') {
        lucide.createIcons();
    }
};

const showNotification = (message, type = 'info') => {
    // Create notification element
    const notification = document.createElement('div');
    notification.className = `fixed top-20 sm:top-4 right-4 max-w-[calc(100vw-2rem)] z-[220] p-4 rounded-xl shadow-2xl border bg-black transition-all duration-300 transform translate-x-full ${type === 'success' ? 'border-emerald-500/50 text-emerald-300' :
            type === 'error' ? 'border-rose-500/50 text-rose-300' :
                'border-sky-500/50 text-sky-300'
        }`;

    notification.innerHTML = `
        <div class="flex items-center space-x-3">
            <i data-lucide="${type === 'success' ? 'check-circle' : type === 'error' ? 'x-circle' : 'info'}" class="w-5 h-5"></i>
            <span class="font-semibold">${message}</span>
        </div>
    `;

    document.body.appendChild(notification);

    // Initialize icon
    if (typeof lucide !== 'undefined') {
        lucide.createIcons();
    }

    // Animate in
    setTimeout(() => {
        notification.classList.remove('translate-x-full');
    }, 100);

    // Auto remove after 4 seconds
    setTimeout(() => {
        notification.classList.add('translate-x-full');
        setTimeout(() => {
            if (notification.parentNode) {
                notification.parentNode.removeChild(notification);
            }
        }, 300);
    }, 4000);
};

// --- SCREENSHOT REVIEW ANALYZER ACTIONS ---

let screenshotFiles = [];
let screenshotPreviewUrls = [];
let extractedReviews = [];
let extractedDuplicatesRemoved = 0;
let extractedOcrWarnings = [];
let screenshotScanResult = null;
let isOcrExtracting = false;
let isScreenshotAnalyzing = false;
let screenshotOcrController = null;
let screenshotAnalysisController = null;
let isScreenshotAnalysisQueued = false;

const openScanModal = () => {
    const modal = document.getElementById('scan-modal');
    if (modal) {
        modal.classList.remove('hidden');
        dismissScreenshotError();
        dismissScreenshotWarning();
        renderExtractedReviews();
        if (window.lucide) lucide.createIcons();
    }
};

const closeScanModal = () => {
    const modal = document.getElementById('scan-modal');
    if (modal) {
        modal.classList.add('hidden');
    }
};

const triggerScreenshotPicker = () => {
    const input = document.getElementById('screenshot-file-input');
    if (input) input.click();
};

const handleScreenshotDragOver = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const dropzone = document.getElementById('screenshot-dropzone');
    if (dropzone) {
        dropzone.classList.add('border-cyan-400', 'bg-cyan-500/10');
    }
};

const handleScreenshotDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const dropzone = document.getElementById('screenshot-dropzone');
    if (dropzone) {
        dropzone.classList.remove('border-cyan-400', 'bg-cyan-500/10');
    }
};

const handleScreenshotDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const dropzone = document.getElementById('screenshot-dropzone');
    if (dropzone) {
        dropzone.classList.remove('border-cyan-400', 'bg-cyan-500/10');
    }
    if (e.dataTransfer && e.dataTransfer.files) {
        addScreenshotFiles(e.dataTransfer.files);
    }
};

const handleScreenshotFileSelection = (e) => {
    if (e.target && e.target.files) {
        addScreenshotFiles(e.target.files);
        e.target.value = ''; // Allow re-selecting same files
    }
};

const addScreenshotFiles = (files) => {
    dismissScreenshotError();
    const validExtensions = ['jpg', 'jpeg', 'png', 'webp'];
    const maxFiles = 5;
    const maxSizeBytes = 5 * 1024 * 1024; // 5 MB

    const incoming = Array.from(files);
    if (!incoming.length) return;

    if (screenshotFiles.length + incoming.length > maxFiles) {
        showScreenshotError(`Maximum ${maxFiles} screenshots allowed per scan. Please remove some images first.`);
        return;
    }

    const added = [];
    for (const file of incoming) {
        const ext = file.name.split('.').pop().toLowerCase();
        if (!validExtensions.includes(ext)) {
            showScreenshotError(`Unsupported file format: "${file.name}". Please upload JPG, JPEG, PNG, or WEBP images only.`);
            continue;
        }
        if (file.size > maxSizeBytes) {
            showScreenshotError(`File "${file.name}" is too large (${(file.size / (1024 * 1024)).toFixed(1)} MB). Maximum size is 5 MB per screenshot.`);
            continue;
        }
        added.push(file);
    }

    if (added.length) {
        replaceScreenshotFiles(screenshotFiles.concat(added));
        showScreenshotWarning('Screenshots are selected. Click “Extract Reviews” to process them; no review text is assumed before OCR completes.');
    }
};

const renderScreenshotPreviews = () => {
    const dropzone = document.getElementById('screenshot-dropzone');
    const emptyState = document.getElementById('screenshot-empty-state');
    const container = document.getElementById('screenshot-preview-container');
    const grid = document.getElementById('screenshot-thumbnails-grid');
    const label = document.getElementById('screenshot-count-label');
    const addMoreBtn = document.getElementById('screenshot-add-more-btn');
    if (!container || !grid) return;

    screenshotPreviewUrls.forEach(url => URL.revokeObjectURL(url));
    screenshotPreviewUrls = [];

    if (!screenshotFiles.length) {
        if (dropzone) dropzone.classList.remove('has-files');
        if (emptyState) emptyState.classList.remove('hidden');
        container.classList.add('hidden');
        grid.innerHTML = '';
        return;
    }

    if (dropzone) dropzone.classList.add('has-files');
    if (emptyState) emptyState.classList.add('hidden');
    container.classList.remove('hidden');

    if (label) {
        label.textContent = `${screenshotFiles.length} of 5 screenshot${screenshotFiles.length === 1 ? '' : 's'} selected`;
    }

    if (addMoreBtn) {
        if (screenshotFiles.length >= 5) {
            addMoreBtn.classList.add('opacity-50', 'pointer-events-none');
            addMoreBtn.setAttribute('title', 'Maximum 5 screenshots reached');
        } else {
            addMoreBtn.classList.remove('opacity-50', 'pointer-events-none');
            addMoreBtn.removeAttribute('title');
        }
    }

    grid.innerHTML = '';
    screenshotFiles.forEach((file, index) => {
        const url = URL.createObjectURL(file);
        screenshotPreviewUrls.push(url);
        const safeFileName = escapeHtml(file.name);
        const card = document.createElement('div');
        card.className = 'relative group rounded-xl overflow-hidden border border-[#1E3A5F] bg-[#030712] aspect-square flex flex-col items-center justify-center p-1.5 shadow-md hover:border-cyan-400/50 transition-all';

        const sizeFormatted = file.size > 1024 * 1024
            ? (file.size / (1024 * 1024)).toFixed(1) + ' MB'
            : Math.round(file.size / 1024) + ' KB';

        card.innerHTML = `
            <img src="${url}" alt="${safeFileName}" class="w-full h-full object-cover rounded-lg group-hover:scale-105 transition-transform duration-200">
            <button type="button" 
                    onclick="event.stopPropagation(); removeScreenshotFile(${index});" 
                    aria-label="Remove image ${safeFileName}"
                    title="Remove ${safeFileName}"
                    class="absolute top-1.5 right-1.5 bg-rose-500/90 hover:bg-rose-600 text-white p-1 rounded-full shadow-lg transition-transform hover:scale-110 z-10">
                <i data-lucide="x" class="w-3.5 h-3.5"></i>
            </button>
            <div class="absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/95 via-black/70 to-transparent p-1.5 text-[9px] text-gray-300 truncate text-center pointer-events-none">
                <span class="truncate block font-medium">${safeFileName}</span>
                <span class="text-cyan-400 font-mono text-[8px]">${sizeFormatted}</span>
            </div>
        `;
        grid.appendChild(card);
    });

    if (window.lucide) lucide.createIcons();
};

const resetScreenshotOcr = () => {
    screenshotOcrController?.abort();
    screenshotOcrController = null;
    isOcrExtracting = false;
    extractedReviews = extractedReviews.filter(review => !review.screenshotBatch);
    extractedDuplicatesRemoved = 0;
    extractedOcrWarnings = [];
    dismissScreenshotWarning();
    hideOcrProgress();
};

const resetScreenshotAnalysis = () => {
    screenshotAnalysisController?.abort();
    screenshotAnalysisController = null;
    isScreenshotAnalysisQueued = false;
    isScreenshotAnalyzing = false;
    screenshotScanResult = null;
    document.getElementById('screenshot-scan-result')?.classList.add('hidden');
    const label = document.getElementById('btn-analyze-screenshots-text');
    if (label) label.textContent = 'Analyze Reviews with AI';
};

const cancelQueuedScreenshotAnalysis = () => {
    if (!isScreenshotAnalysisQueued) return;
    resetScreenshotAnalysis();
    updateScreenshotStatusPill('Reviews changed — analyze when ready', 'amber');
};

const replaceScreenshotFiles = (files) => {
    screenshotFiles = files;
    resetScreenshotOcr();
    resetScreenshotAnalysis();
    renderScreenshotPreviews();
    renderExtractedReviews();
    updateScreenshotStatusPill(files.length ? 'Screenshots ready — extract when ready' : 'Ready', 'emerald');
};

const removeScreenshotFile = (index) => {
    if (index >= 0 && index < screenshotFiles.length) {
        replaceScreenshotFiles(screenshotFiles.filter((_, position) => position !== index));
    }
};

const clearAllScreenshots = () => replaceScreenshotFiles([]);

const validReviewText = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    return /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(text) ? text : '';
};

const reviewCanBeConfirmed = review => Boolean(validReviewText(review.text)) &&
    (!review.screenshotBatch || (screenshotFiles.length > 0 && review.screenshotBatch === screenshotFiles));

const getConfirmedScreenshotReviews = () =>
    extractedReviews.filter(review => review.selected === true && reviewCanBeConfirmed(review));

const buildConfirmedScreenshotReviews = () => getConfirmedScreenshotReviews().map((review, index) => ({
    id: review.id || `ocr-${index + 1}`,
    text: validReviewText(review.text),
    author: review.author || 'Anonymous',
    rating: review.rating ?? null
}));

const updateScreenshotReviewControls = () => {
    const busy = isOcrExtracting || isScreenshotAnalyzing;
    const count = getConfirmedScreenshotReviews().length;
    const analyze = document.getElementById('btn-analyze-screenshots');
    const extract = document.getElementById('btn-extract-screenshots');
    const stat = document.getElementById('extracted-valid-stat');
    if (analyze) analyze.disabled = busy || count === 0;
    if (extract) extract.disabled = busy;
    if (stat) stat.textContent = `Confirmed for analysis: ${count} / ${extractedReviews.length}`;
    document.getElementById('btn-cancel-screenshot-processing')?.classList.toggle('hidden', !busy);
};

const renderExtractedReviews = () => {
    const list = document.getElementById('extracted-reviews-list');
    const badge = document.getElementById('extracted-count-badge');
    const statsBar = document.getElementById('extracted-stats-bar');
    updateScreenshotReviewControls();
    if (!list) return;

    const count = extractedReviews.length;
    if (badge) badge.textContent = `${count} Review${count === 1 ? '' : 's'}`;

    if (count === 0) {
        list.innerHTML = `
            <div id="extracted-empty-state" class="p-8 text-center rounded-2xl border border-glassBorder bg-[#030712]/40 text-gray-500 space-y-2">
                <i data-lucide="file-text" class="w-8 h-8 mx-auto text-gray-600"></i>
                <p class="text-xs text-gray-400 font-medium">No reviews extracted yet</p>
                <p class="text-[11px] text-gray-500">Upload screenshot(s) above, or tap "+ Add Review" to manually type customer reviews.</p>
            </div>
        `;
        if (statsBar) statsBar.classList.add('hidden');
        if (window.lucide) lucide.createIcons();
        return;
    }

    if (statsBar) {
        statsBar.classList.remove('hidden');
        const languages = [...new Set(extractedReviews.map(r => r.language || 'English'))];
        const screenshotStat = document.getElementById('extracted-screenshot-stat');
        const langStat = document.getElementById('extracted-languages-stat');
        if (screenshotStat) screenshotStat.textContent = `Screenshots: ${screenshotFiles.length}`;
        const duplicateStat = document.getElementById('extracted-duplicates-stat');
        if (duplicateStat) duplicateStat.textContent = `Duplicates removed: ${extractedDuplicatesRemoved}`;
        if (langStat) langStat.textContent = `Languages: ${languages.join(', ')}`;
    }

    list.innerHTML = '';
    extractedReviews.forEach((rev, idx) => {
        const card = document.createElement('div');
        card.className = 'scan-review-card animate-fade-in';
        card.id = `extracted-card-${idx}`;

        const langBadgeClass = rev.language === 'Tagalog' ? 'bg-amber-400/10 text-amber-300 border-amber-400/30'
            : rev.language === 'Taglish' ? 'bg-purple-400/10 text-purple-300 border-purple-400/30'
                : 'bg-cyan-400/10 text-cyan-300 border-cyan-400/30';

        card.innerHTML = `
            <div class="scan-review-card-controls">
                <div class="flex flex-wrap items-center gap-2 flex-1 min-w-0">
                    <label class="flex items-center gap-1.5 text-[10px] text-gray-400 shrink-0" title="Confirm this review for analysis">
                        <input id="extracted-confirm-${idx}" type="checkbox" ${rev.selected === true && reviewCanBeConfirmed(rev) ? 'checked' : ''} onchange="toggleExtractedReview(${idx}, this.checked)" class="accent-cyan-400">
                        <span>Confirm</span>
                    </label>
                    <span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-cyan-400/20 text-cyan-300 text-[10px] font-bold">#${idx + 1}</span>
                    <input type="text" 
                           value="${escapeHtml(rev.author || 'Anonymous')}" 
                           placeholder="Author" 
                           oninput="updateExtractedReviewAuthor(${idx}, this.value)"
                           class="scan-review-author-input">
                    <select onchange="updateExtractedReviewRating(${idx}, this.value)" 
                            class="scan-review-rating-select">
                        <option value="" ${(rev.rating === null || rev.rating === undefined) ? 'selected' : ''}>No rating</option>
                        <option value="5" ${Number(rev.rating) === 5 ? 'selected' : ''}>★ 5</option>
                        <option value="4" ${Number(rev.rating) === 4 ? 'selected' : ''}>★ 4</option>
                        <option value="3" ${Number(rev.rating) === 3 ? 'selected' : ''}>★ 3</option>
                        <option value="2" ${Number(rev.rating) === 2 ? 'selected' : ''}>★ 2</option>
                        <option value="1" ${Number(rev.rating) === 1 ? 'selected' : ''}>★ 1</option>
                    </select>
                    <span class="rounded-md border px-1.5 py-0.5 text-[10px] font-semibold shrink-0 ${langBadgeClass}">${escapeHtml(rev.language || 'English')}</span>
                </div>
                <div class="scan-review-card-actions">
                    <button type="button" 
                            onclick="deleteExtractedReview(${idx})" 
                            aria-label="Delete this review"
                            title="Delete"
                            class="text-rose-400 hover:text-rose-300 p-1.5 hover:bg-rose-500/10 rounded-md transition-colors flex items-center gap-1">
                        <i data-lucide="trash-2" class="w-3.5 h-3.5 shrink-0"></i>
                        <span class="text-[11px] hidden sm:inline">Delete</span>
                    </button>
                    <button type="button"
                            onclick="splitExtractedReview(${idx})"
                            aria-label="Split at cursor"
                            title="Split at cursor position"
                            class="text-violet-300 hover:text-violet-200 p-1.5 hover:bg-violet-500/10 rounded-md transition-colors flex items-center gap-1">
                        <i data-lucide="split" class="w-3.5 h-3.5 shrink-0"></i>
                        <span class="text-[11px] hidden sm:inline">Split</span>
                    </button>
                </div>
            </div>
            <div class="w-full min-w-0">
                <textarea rows="3" 
                          placeholder="Extracted customer review text..." 
                          oninput="updateExtractedReviewText(${idx}, this.value)"
                          >${escapeHtml(rev.text || '')}</textarea>
                <div class="flex justify-between text-[10px] text-gray-500 mt-1 gap-2 min-w-0">
                    <span class="shrink-0">${(rev.text || '').length} chars</span>
                    <span class="truncate text-right ${rev.warning ? 'text-amber-300' : 'text-gray-400'}">${escapeHtml(rev.warning || 'OCR Extracted Entry')}</span>
                </div>
            </div>
        `;
        list.appendChild(card);
    });

    if (window.lucide) lucide.createIcons();
};

const addManualReviewCard = () => {
    cancelQueuedScreenshotAnalysis();
    dismissScreenshotError();
    extractedReviews.push({
        id: 'rev-manual-' + Date.now(),
        text: '',
        author: 'Anonymous',
        rating: 5,
        language: 'English',
        selected: false,
        warning: 'Review text must be confirmed by the user.'
    });
    renderExtractedReviews();
    const list = document.getElementById('extracted-reviews-list');
    if (list) {
        list.scrollTop = list.scrollHeight;
        const textareas = list.querySelectorAll('textarea');
        if (textareas.length) textareas[textareas.length - 1].focus();
    }
};

const updateExtractedReviewField = (idx, field, value) => {
    const review = extractedReviews[idx];
    if (!review || review[field] === value) return;
    cancelQueuedScreenshotAnalysis();
    review[field] = value;
    review.selected = false;
    const confirm = document.getElementById(`extracted-confirm-${idx}`);
    if (confirm) confirm.checked = false;
    updateScreenshotReviewControls();
};

const updateExtractedReviewText = (idx, text) => updateExtractedReviewField(idx, 'text', text);

const toggleExtractedReview = (idx, selected) => {
    const review = extractedReviews[idx];
    if (!review) return;
    const confirmed = Boolean(selected) && reviewCanBeConfirmed(review);
    if (review.selected !== confirmed) cancelQueuedScreenshotAnalysis();
    review.selected = confirmed;
    const checkbox = document.getElementById(`extracted-confirm-${idx}`);
    if (checkbox) checkbox.checked = review.selected;
    updateScreenshotReviewControls();
};

const selectAllExtractedReviews = (selected = true) => {
    extractedReviews.forEach(review => {
        const confirmed = Boolean(selected) && reviewCanBeConfirmed(review);
        if (review.selected !== confirmed) cancelQueuedScreenshotAnalysis();
        review.selected = confirmed;
    });
    renderExtractedReviews();
};

const mergeSelectedExtractedReviews = () => {
    const selectedIndexes = extractedReviews
        .map((review, index) => review.selected === true && reviewCanBeConfirmed(review) ? index : -1)
        .filter(index => index >= 0);
    if (selectedIndexes.length < 2) {
        showScreenshotError('Select at least two non-empty review cards before merging them.');
        return;
    }

    cancelQueuedScreenshotAnalysis();
    const firstIndex = selectedIndexes[0];
    const first = extractedReviews[firstIndex];
    const mergedText = selectedIndexes.map(index => extractedReviews[index].text.trim()).join('\n\n');
    const mergedOriginal = selectedIndexes.map(index => extractedReviews[index].original_text || extractedReviews[index].text.trim()).join('\n\n');
    first.text = mergedText;
    first.original_text = mergedOriginal;
    first.rating = null;
    first.warning = 'Merged by the user; verify the review boundary before analysis.';
    first.screenshotBatch = selectedIndexes.map(index => extractedReviews[index].screenshotBatch).find(Boolean);
    first.selected = false;
    const selectedSet = new Set(selectedIndexes);
    extractedReviews = extractedReviews.filter((_, index) => index === firstIndex || !selectedSet.has(index));
    renderExtractedReviews();
};

const splitExtractedReview = (idx) => {
    const review = extractedReviews[idx];
    const textarea = document.querySelector(`#extracted-card-${idx} textarea`);
    if (!review || !textarea) return;
    const cursor = Number.isInteger(textarea.selectionStart) ? textarea.selectionStart : -1;
    const text = review.text || '';
    if (cursor <= 0 || cursor >= text.length) {
        showScreenshotError('Place the text cursor between two words, then press Split.');
        return;
    }
    const left = validReviewText(text.slice(0, cursor));
    const right = validReviewText(text.slice(cursor));
    if (!left || !right) {
        showScreenshotError('Both split sections must contain review text.');
        return;
    }
    cancelQueuedScreenshotAnalysis();
    const base = { ...review, rating: null, selected: false };
    const first = { ...base, id: `${review.id || 'ocr'}-a`, text: left, original_text: left, warning: 'Split by the user; verify both review boundaries before analysis.' };
    const second = { ...base, id: `${review.id || 'ocr'}-b`, text: right, original_text: right, warning: 'Split by the user; verify both review boundaries before analysis.' };
    extractedReviews.splice(idx, 1, first, second);
    renderExtractedReviews();
};

const updateExtractedReviewAuthor = (idx, author) => {
    updateExtractedReviewField(idx, 'author', author.trim() || 'Anonymous');
};

const updateExtractedReviewRating = (idx, rating) => {
    if (!extractedReviews[idx]) return;
    const parsed = parseInt(rating, 10);
    updateExtractedReviewField(idx, 'rating', Number.isFinite(parsed) && parsed >= 1 && parsed <= 5 ? parsed : null);
};

const deleteExtractedReview = (idx) => {
    if (idx >= 0 && idx < extractedReviews.length) {
        cancelQueuedScreenshotAnalysis();
        extractedReviews.splice(idx, 1);
        renderExtractedReviews();
    }
};

const clearExtractedReviews = () => {
    const wasExtracting = isOcrExtracting;
    cancelQueuedScreenshotAnalysis();
    resetScreenshotOcr();
    extractedReviews = [];
    renderExtractedReviews();
    if (wasExtracting) updateScreenshotStatusPill('Ready', 'emerald');
};

const clearAllScreenshotsAndReviews = () => {
    extractedReviews = [];
    clearAllScreenshots();
    dismissScreenshotError();
};

const setOcrProgress = (percent, message, subdetail) => {
    const container = document.getElementById('ocr-progress-container');
    const bar = document.getElementById('ocr-progress-bar');
    const pct = document.getElementById('ocr-progress-percent');
    const msg = document.getElementById('ocr-status-message');
    const sub = document.getElementById('ocr-substatus-detail');
    if (!container) return;

    container.classList.remove('hidden');
    if (bar) bar.style.width = `${Math.min(100, Math.max(0, percent))}%`;
    if (pct) pct.textContent = `${Math.round(percent)}%`;
    if (msg && message) msg.textContent = message;
    if (sub && subdetail) sub.textContent = subdetail;
};

const hideOcrProgress = () => {
    const container = document.getElementById('ocr-progress-container');
    if (container) container.classList.add('hidden');
};

const showScreenshotError = (msg) => {
    const box = document.getElementById('screenshot-error');
    const text = document.getElementById('screenshot-error-msg');
    if (box && text) {
        text.textContent = msg;
        box.classList.remove('hidden');
        if (window.lucide) lucide.createIcons();
    }
};

const dismissScreenshotError = () => {
    const box = document.getElementById('screenshot-error');
    const text = document.getElementById('screenshot-error-msg');
    if (box) box.classList.add('hidden');
    if (text) text.textContent = '';
};

const showScreenshotWarning = (msg) => {
    const box = document.getElementById('screenshot-warning');
    const text = document.getElementById('screenshot-warning-msg');
    if (box && text) {
        text.textContent = msg;
        box.classList.remove('hidden');
        if (window.lucide) lucide.createIcons();
    }
};

const dismissScreenshotWarning = () => {
    const box = document.getElementById('screenshot-warning');
    if (box) box.classList.add('hidden');
};

const updateScreenshotStatusPill = (statusText, color = 'emerald') => {
    const pill = document.getElementById('screenshot-status-pill');
    if (!pill) return;
    const bgClass = color === 'cyan' ? 'border-cyan-400/30 bg-cyan-400/10 text-cyan-300'
        : color === 'amber' ? 'border-amber-400/30 bg-amber-400/10 text-amber-300'
            : 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300';
    pill.className = `inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${bgClass}`;
    pill.innerHTML = `<span class="h-1.5 w-1.5 rounded-full bg-${color}-400 animate-pulse"></span> ${statusText}`;
};

const renderScreenshotScanResult = (result) => {
    const panel = document.getElementById('screenshot-scan-result');
    if (!panel) return;

    screenshotScanResult = result;
    const trustScoreEl = document.getElementById('screenshot-result-trust');
    const genuineEl = document.getElementById('screenshot-result-genuine');
    const suspiciousEl = document.getElementById('screenshot-result-suspicious');
    const uncertainEl = document.getElementById('screenshot-result-uncertain');
    const totalEl = document.getElementById('screenshot-result-total');
    const listEl = document.getElementById('screenshot-result-reviews-list');

    const metrics = result.metrics || {};
    const total = Number(metrics.total_scanned ?? (result.results || []).length);
    const genuine = Number(metrics.genuine_detected ?? 0);
    const suspicious = Number(metrics.fake_detected ?? 0);
    const uncertain = Number(metrics.uncertain_detected ?? 0);

    const qualifyingDenominator = genuine + suspicious;
    if (qualifyingDenominator > 0) {
        const computedTrust = (genuine / qualifyingDenominator) * 100;
        if (trustScoreEl) {
            trustScoreEl.textContent = `${computedTrust.toFixed(1)}%`;
            trustScoreEl.className = 'mt-1 text-xl sm:text-2xl font-black text-cyan-300 break-words';
        }
    } else {
        if (trustScoreEl) {
            trustScoreEl.textContent = 'Insufficient Evidence';
            trustScoreEl.className = 'mt-1 text-xs sm:text-sm font-black text-cyan-300 break-words';
        }
    }

    if (genuineEl) genuineEl.textContent = String(genuine);
    if (suspiciousEl) suspiciousEl.textContent = String(suspicious);
    if (uncertainEl) uncertainEl.textContent = String(uncertain);
    if (totalEl) totalEl.textContent = String(total);

    if (listEl && Array.isArray(result.results)) {
        listEl.innerHTML = '';
        result.results.forEach((item, idx) => {
            const isUncertain = item.classification && item.classification.toLowerCase().includes('uncertain');
            const isFake = Boolean(item.is_fake);
            const badgeClass = isUncertain ? 'bg-amber-400/10 text-amber-300 border-amber-400/30'
                : isFake ? 'bg-rose-400/10 text-rose-300 border-rose-400/30'
                    : 'bg-emerald-400/10 text-emerald-300 border-emerald-400/30';
            const label = isUncertain ? 'Uncertain (Needs Review)'
                : isFake ? 'Suspicious Review'
                    : 'Genuine Review';

            const card = document.createElement('div');
            card.className = 'glass-panel p-3 rounded-xl border border-glassBorder bg-[#030712]/50 text-xs space-y-1.5 min-w-0';
            const fakeProbability = Number.isFinite(Number(item.fake_probability_percent))
                ? Number(item.fake_probability_percent)
                : Number(item.confidence_score || 0);
            const genuineProbability = Number.isFinite(Number(item.genuine_probability_percent))
                ? Number(item.genuine_probability_percent)
                : Math.max(0, 100 - fakeProbability);
            card.innerHTML = `
                <div class="flex flex-wrap items-center justify-between gap-2 min-w-0">
                    <span class="font-bold text-gray-300 truncate">#${idx + 1} ${item.author ? 'by ' + escapeHtml(item.author) : ''}</span>
                    <span class="rounded-full border px-2 py-0.5 text-[10px] font-semibold shrink-0 ${badgeClass}">${label}</span>
                </div>
                <p class="text-gray-300 leading-relaxed break-words">${escapeHtml(item.text || '')}</p>
                <div class="flex flex-wrap items-center justify-between text-[10px] text-gray-500 pt-1 border-t border-glassBorder/40 gap-2">
                    <span>Language: ${escapeHtml(item.language || 'English')}</span>
                    <span>Fake: ${fakeProbability.toFixed(1)}% · Genuine: ${genuineProbability.toFixed(1)}%</span>
                </div>
            `;
            listEl.appendChild(card);
        });
    }

    panel.classList.remove('hidden');
    panel.scrollIntoView({ behavior: 'smooth' });
    if (window.lucide) lucide.createIcons();
};

const openScreenshotFullReport = () => {
    if (screenshotScanResult?.scan_id) {
        closeScanModal();
        if (typeof openDashboardFullReport === 'function') {
            openDashboardFullReport(screenshotScanResult.scan_id);
        }
    } else {
        showScreenshotError('Full report is not yet available. Analyze reviews first.');
    }
};

const getScreenshotAnalysisTitle = () =>
    (document.getElementById('screenshot-product-title')?.value || '').trim() || 'Screenshot Review Audit';

const submitScreenshotAnalysis = async () => {
    if (isOcrExtracting || isScreenshotAnalyzing) return;
    const queuedReviews = buildConfirmedScreenshotReviews();
    if (!queuedReviews.length) {
        showScreenshotError('Confirm at least one current review before analyzing.');
        return;
    }

    resetScreenshotAnalysis();
    const analyzeBtnText = document.getElementById('btn-analyze-screenshots-text');
    if (analyzeBtnText) analyzeBtnText.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin inline mr-1"></i> Running AI Analysis…';
    if (window.lucide) lucide.createIcons();

    isScreenshotAnalyzing = true;
    const analysisController = new AbortController();
    screenshotAnalysisController = analysisController;
    isScreenshotAnalysisQueued = true;
    updateScreenshotReviewControls();
    updateScreenshotStatusPill('Analyzing…', 'cyan');
    dismissScreenshotError();

    try {
        let title;
        let externalId;
        do {
            title = getScreenshotAnalysisTitle();
            externalId = await stableScreenshotExternalId(queuedReviews, title);
            if (screenshotAnalysisController !== analysisController) return;
            // The request ID includes the title, so rehash if it changed while waiting.
        } while (title !== getScreenshotAnalysisTitle());

        // Build the payload from the current confirmed selection after hashing.
        const reviews = buildConfirmedScreenshotReviews();
        if (!reviews.length || JSON.stringify(reviews) !== JSON.stringify(queuedReviews)) {
            showScreenshotError('Reviews changed before analysis. Confirm the current reviews and try again.');
            updateScreenshotStatusPill('Reviews changed', 'amber');
            return;
        }

        const payload = {
            url: '',
            reviews,
            metadata: {
                title,
                external_id: externalId,
                screenshot_count: screenshotFiles.length,
                ocr_candidate_count: extractedReviews.length + extractedDuplicatesRemoved,
                confirmed_review_count: reviews.length,
                ocr_duplicates_removed: extractedDuplicatesRemoved,
                ocr_warnings: extractedOcrWarnings
            },
            source: 'screenshot_ocr',
            options: {
                detect_duplicates: document.getElementById('screenshot-opt-duplicates')?.checked ?? true,
                show_explanations: document.getElementById('screenshot-opt-explanations')?.checked ?? true,
                detect_language: document.getElementById('screenshot-opt-language')?.checked ?? true,
                include_uncertain: document.getElementById('screenshot-opt-uncertain')?.checked ?? true
            }
        };

        isScreenshotAnalysisQueued = false;
        const result = await EchoTraceAPI.post('scan/manual-reviews', payload, { signal: analysisController.signal });
        if (screenshotAnalysisController !== analysisController) return;
        if (!result || !result.success) {
            throw new Error(result?.error || 'Analysis could not be completed.');
        }

        renderScreenshotScanResult(result);
        updateScreenshotStatusPill('Analysis Complete', 'emerald');
        refreshAuditHistoryIfVisible();
        showNotification('Screenshot reviews analyzed successfully!', 'success');
    } catch (err) {
        if (screenshotAnalysisController !== analysisController) return;
        console.error('[EchoTrace] Screenshot analysis error:', err);
        if (err?.name === 'AbortError') {
            showScreenshotError('Analysis was cancelled in this browser.');
            updateScreenshotStatusPill('Analysis cancelled', 'amber');
        } else {
            showScreenshotError(err.message || 'AI analysis failed. Please verify the AI service is running.');
            updateScreenshotStatusPill('Error', 'amber');
        }
    } finally {
        if (screenshotAnalysisController === analysisController) {
            isScreenshotAnalysisQueued = false;
            isScreenshotAnalyzing = false;
            screenshotAnalysisController = null;
            updateScreenshotReviewControls();
            if (analyzeBtnText) analyzeBtnText.textContent = 'Analyze Reviews with AI';
        }
    }
};

const stableScreenshotExternalId = async (reviews, title) => {
    const source = JSON.stringify({
        title: String(title || '').trim(),
        reviews: reviews.map(review => String(review.text || '').replace(/\s+/g, ' ').trim())
    });
    let digest = '';
    if (window.crypto?.subtle && window.TextEncoder) {
        const bytes = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
        digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    } else {
        let hash = 2166136261;
        for (let index = 0; index < source.length; index += 1) {
            hash ^= source.charCodeAt(index);
            hash = Math.imul(hash, 16777619);
        }
        digest = (hash >>> 0).toString(16).padStart(8, '0');
    }
    return `screenshot-${digest.slice(0, 48)}`;
};

const requestScreenshotExtraction = () => {
    if (!screenshotFiles.length) {
        showScreenshotError('Choose at least one screenshot before extracting reviews.');
        return;
    }
    if (typeof window.runOcrExtractionPipeline !== 'function') {
        showScreenshotError('OCR extraction is not available yet. No review text was extracted or saved.');
        updateScreenshotStatusPill('OCR unavailable', 'amber');
        return;
    }
    window.runOcrExtractionPipeline(screenshotFiles);
};

/**
 * Send selected images to the authenticated PHP OCR bridge. The bridge only
 * returns candidates; the existing AI analysis is not started until the user
 * verifies and submits review text.
 */
const runOcrExtractionPipeline = async (files) => {
    if (isOcrExtracting || isScreenshotAnalyzing) return;
    if (files !== screenshotFiles || !files.length) {
        showScreenshotError('Choose at least one screenshot before extracting reviews.');
        return;
    }

    resetScreenshotOcr();
    resetScreenshotAnalysis();
    const ocrController = new AbortController();
    screenshotOcrController = ocrController;
    isOcrExtracting = true;
    renderExtractedReviews();
    dismissScreenshotError();
    setOcrProgress(10, 'Validating screenshots...', 'Checking file type, size, and image dimensions.');
    updateScreenshotStatusPill('Preparing OCR...', 'cyan');

    try {
        const form = new FormData();
        files.forEach(file => form.append('screenshots[]', file, file.name));
        form.append('platform', document.getElementById('screenshot-product-platform')?.value || 'auto');
        form.append('title', document.getElementById('screenshot-product-title')?.value || 'Screenshot Review Audit');

        setOcrProgress(30, 'Extracting review text...', 'The server is running bounded open-source OCR.');
        const result = await EchoTraceAPI.upload('scan/screenshot-ocr', form, { signal: ocrController.signal });
        if (screenshotOcrController !== ocrController || files !== screenshotFiles) return;
        const candidates = Array.isArray(result?.candidates) ? result.candidates : [];
        if (!result?.success || !candidates.length) {
            throw new Error(result?.error || 'No customer review text was detected. Nothing was saved.');
        }

        const freshReviews = candidates.map((review, index) => ({
            id: review.id || `ocr-${index + 1}`,
            text: String(review.text || ''),
            original_text: String(review.original_text || review.text || ''),
            author: review.author || 'Anonymous',
            rating: review.rating ?? null,
            language: review.language || 'English',
            confidence: review.confidence,
            warning: review.warning || 'Review boundaries are estimated. Check the extracted text against the screenshot before analysis.',
            screenshotBatch: files,
            selected: false
        })).filter(review => validReviewText(review.text));
        if (!freshReviews.length) {
            throw new Error('No customer review text was detected. Nothing was saved.');
        }
        extractedReviews.push(...freshReviews);
        extractedDuplicatesRemoved = Number(result.duplicates_removed || 0);
        extractedOcrWarnings = Array.isArray(result.warnings) ? result.warnings : [];

        const platformSelect = document.getElementById('screenshot-product-platform');
        const detectedPlatform = String(result.platform || 'unknown').toLowerCase();
        const platformConfidence = Number(result.platform_confidence || 0);
        if (platformSelect && platformSelect.value === 'auto' && detectedPlatform !== 'unknown' && platformConfidence >= 70) {
            const matchingOption = Array.from(platformSelect.options).find(option => option.value === detectedPlatform);
            if (matchingOption) platformSelect.value = detectedPlatform;
        }
        if (detectedPlatform === 'unknown' || platformConfidence < 70) {
            extractedOcrWarnings.push('Marketplace could not be identified confidently from the screenshot. Verify the platform before analysis.');
        }

        renderExtractedReviews();
        updateScreenshotStatusPill('Reviews extracted', 'emerald');
        if (extractedOcrWarnings.length) {
            showScreenshotWarning(extractedOcrWarnings.join(' '));
        }
    } catch (error) {
        if (screenshotOcrController !== ocrController) return;
        resetScreenshotOcr();
        renderExtractedReviews();
        if (error?.name === 'AbortError') {
            updateScreenshotStatusPill('OCR cancelled', 'amber');
            showScreenshotError('OCR extraction was cancelled. No review text was extracted or saved.');
        } else {
            console.error('[EchoTrace] Screenshot OCR extraction failed:', error);
            updateScreenshotStatusPill('OCR unavailable', 'amber');
            showScreenshotError(error?.message || 'OCR extraction failed. No review text was extracted or saved.');
        }
    } finally {
        if (screenshotOcrController === ocrController) {
            isOcrExtracting = false;
            screenshotOcrController = null;
            hideOcrProgress();
            updateScreenshotReviewControls();
        }
    }
};

const cancelScreenshotProcessing = () => {
    if (isOcrExtracting) resetScreenshotOcr();
    if (isScreenshotAnalyzing) resetScreenshotAnalysis();
    renderExtractedReviews();
    updateScreenshotStatusPill('Cancelled', 'amber');
    showScreenshotError('Processing was cancelled in this browser.');
};

// Global bindings for inline event attributes
window.openScanModal = openScanModal;
window.closeScanModal = closeScanModal;
window.triggerScreenshotPicker = triggerScreenshotPicker;
window.handleScreenshotDragOver = handleScreenshotDragOver;
window.handleScreenshotDragLeave = handleScreenshotDragLeave;
window.handleScreenshotDrop = handleScreenshotDrop;
window.handleScreenshotFileSelection = handleScreenshotFileSelection;
window.removeScreenshotFile = removeScreenshotFile;
window.clearAllScreenshots = clearAllScreenshots;
window.renderExtractedReviews = renderExtractedReviews;
window.setExtractedReviews = (reviews) => {
    cancelQueuedScreenshotAnalysis();
    extractedReviews = reviews.map(review => ({ ...review, selected: false }));
    renderExtractedReviews();
};
window.addManualReviewCard = addManualReviewCard;
window.updateExtractedReviewText = updateExtractedReviewText;
window.updateExtractedReviewAuthor = updateExtractedReviewAuthor;
window.updateExtractedReviewRating = updateExtractedReviewRating;
window.deleteExtractedReview = deleteExtractedReview;
window.clearExtractedReviews = clearExtractedReviews;
window.toggleExtractedReview = toggleExtractedReview;
window.selectAllExtractedReviews = selectAllExtractedReviews;
window.mergeSelectedExtractedReviews = mergeSelectedExtractedReviews;
window.splitExtractedReview = splitExtractedReview;
window.requestScreenshotExtraction = requestScreenshotExtraction;
window.runOcrExtractionPipeline = runOcrExtractionPipeline;
window.cancelScreenshotProcessing = cancelScreenshotProcessing;
window.clearAllScreenshotsAndReviews = clearAllScreenshotsAndReviews;
window.setOcrProgress = setOcrProgress;
window.hideOcrProgress = hideOcrProgress;
window.showScreenshotError = showScreenshotError;
window.dismissScreenshotError = dismissScreenshotError;
window.showScreenshotWarning = showScreenshotWarning;
window.dismissScreenshotWarning = dismissScreenshotWarning;
window.renderScreenshotScanResult = renderScreenshotScanResult;
window.openScreenshotFullReport = openScreenshotFullReport;
window.submitScreenshotAnalysis = submitScreenshotAnalysis;


// --- FLOATING RAG COPILOT CHATBOT ---

const toggleRagChat = () => {
    const win = document.getElementById('rag-chat-window');
    const icon = document.getElementById('rag-float-icon');
    const isHidden = win.classList.contains('hidden');
    win.classList.toggle('hidden', !isHidden);
    // Swap icon between bot and x
    if (isHidden) {
        icon.setAttribute('data-lucide', 'x');
        lucide.createIcons();
        document.getElementById('rag-float-input').focus();
    } else {
        icon.setAttribute('data-lucide', 'bot');
        lucide.createIcons();
    }
};

const submitFloatRagQuery = async (e) => {
    e.preventDefault();
    const input = document.getElementById('rag-float-input');
    const sendBtn = document.getElementById('rag-float-btn-send');
    const messages = document.getElementById('rag-float-messages');
    const category = document.getElementById('rag-float-category').value;
    const query = input.value.trim();
    if (!query) return;

    // Append user message
    const userMsg = document.createElement('div');
    userMsg.className = 'flex justify-end';
    const userBubble = document.createElement('div');
    userBubble.className = 'bg-gradient-to-r from-emeraldGreen to-skyBlue text-white text-xs px-3 py-2 rounded-2xl rounded-tr-none max-w-[260px] leading-relaxed';
    userBubble.textContent = query;
    userMsg.appendChild(userBubble);
    messages.appendChild(userMsg);

    input.value = '';
    sendBtn.disabled = true;
    sendBtn.innerHTML = '<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i>';
    lucide.createIcons();
    messages.scrollTop = messages.scrollHeight;

    // Typing indicator
    const typingId = 'rag-typing-' + Date.now();
    const typingEl = document.createElement('div');
    typingEl.id = typingId;
    typingEl.className = 'flex items-start space-x-2';
    typingEl.innerHTML = `
        <div class="w-7 h-7 rounded-xl bg-gradient-to-r from-emeraldGreen to-skyBlue flex items-center justify-center text-white font-bold text-[10px] shrink-0">AI</div>
        <div class="glass-panel p-3 rounded-2xl rounded-tl-none border border-glassBorder text-xs text-gray-400 flex items-center space-x-1">
            <span class="w-1.5 h-1.5 bg-emerald-400 rounded-full animate-bounce" style="animation-delay:0ms"></span>
            <span class="w-1.5 h-1.5 bg-emerald-400 rounded-full animate-bounce" style="animation-delay:150ms"></span>
            <span class="w-1.5 h-1.5 bg-emerald-400 rounded-full animate-bounce" style="animation-delay:300ms"></span>
        </div>`;
    messages.appendChild(typingEl);
    messages.scrollTop = messages.scrollHeight;

    try {
        const data = await EchoTraceAPI.ragQuery(query, 3, category || 'all');

        // Remove typing indicator
        document.getElementById(typingId)?.remove();

        // Response is nested under data.rag
        const rag = data.rag || {};
        const answer = rag.answer || rag.response || data.answer || 'No answer returned.';
        const sources = rag.sources || data.sources || [];
        const similarity = Number.isFinite(Number(rag.retrieval_similarity)) ? Math.round(Number(rag.retrieval_similarity)) : null;

        // Format answer — replace **bold** markdown with <b> tags
        const formattedAnswer = answer.replace(/\*\*(.*?)\*\*/g, '<b class="text-white">$1</b>').replace(/\n/g, '<br>');

        // Format source titles
        const sourceTitles = sources.map(s => typeof s === 'object' ? s.title : s).filter(Boolean);

        const aiMsg = document.createElement('div');
        aiMsg.className = 'flex items-start space-x-2';
        const aiIcon = document.createElement('div');
        aiIcon.className = 'w-7 h-7 rounded-xl bg-gradient-to-r from-emeraldGreen to-skyBlue flex items-center justify-center text-white font-bold text-[10px] shrink-0';
        aiIcon.textContent = 'AI';
        const aiBubble = document.createElement('div');
        aiBubble.className = 'glass-panel p-3 rounded-2xl rounded-tl-none border border-glassBorder text-xs text-gray-300 leading-relaxed max-w-[280px] space-y-2';
        const answerEl = document.createElement('p');
        answerEl.style.whiteSpace = 'pre-line';
        answerEl.textContent = answer;
        aiBubble.appendChild(answerEl);
        if (similarity != null) {
            const similarityEl = document.createElement('p');
            similarityEl.className = 'text-[10px] text-emerald-400 font-semibold';
            similarityEl.textContent = `Retrieval similarity: ${similarity}% (relevance, not confidence)`;
            aiBubble.appendChild(similarityEl);
        }
        if (sourceTitles.length) {
            const sourcesEl = document.createElement('div');
            sourcesEl.className = 'text-[10px] text-gray-500 border-t border-glassBorder pt-1 mt-1';
            sourcesEl.textContent = `Sources: ${sourceTitles.join(', ')}`;
            aiBubble.appendChild(sourcesEl);
        }
        aiMsg.append(aiIcon, aiBubble);
        messages.appendChild(aiMsg);

    } catch (err) {
        document.getElementById(typingId)?.remove();
        const errMsg = document.createElement('div');
        errMsg.className = 'flex items-start space-x-2';
        errMsg.innerHTML = `
            <div class="w-7 h-7 rounded-xl bg-rose-500/20 flex items-center justify-center text-rose-400 font-bold text-[10px] shrink-0">!</div>
            <div class="glass-panel p-3 rounded-2xl rounded-tl-none border border-rose-500/20 text-xs text-rose-400 max-w-[260px]">
                Could not reach AI service. Make sure Python AI is running on port 5000.
            </div>`;
        messages.appendChild(errMsg);
    } finally {
        sendBtn.disabled = false;
        sendBtn.innerHTML = '<i data-lucide="send" class="w-3.5 h-3.5"></i>';
        lucide.createIcons();
        messages.scrollTop = messages.scrollHeight;
    }
};

// Legacy manual scan cleanup alias (handled by primary closeScanModal)
const resetLegacyManualScanState = () => {
    if (typeof manualScanController !== 'undefined' && manualScanController) manualScanController.abort();
    if (typeof manualReviewRequest !== 'undefined') manualReviewRequest = null;
    document.getElementById('scan-modal')?.classList.add('hidden');
    document.getElementById('scan-form')?.reset();
    document.getElementById('scan-error')?.classList.add('hidden');
    const fileInput = document.getElementById('manual-review-file');
    if (fileInput) fileInput.value = '';
    if (typeof uploadedReviewFile !== 'undefined') uploadedReviewFile = null;
    if (typeof uploadedReviewPreview !== 'undefined') uploadedReviewPreview = null;
    document.getElementById('manual-file-preview')?.classList.add('hidden');
    document.getElementById('manual-file-submit-btn')?.setAttribute('disabled', 'disabled');
};

const validateProductSelection = () => {
    const platform = document.getElementById('scan-platform').value.trim();
    const title = document.getElementById('scan-title').value.trim();
    const url = document.getElementById('scan-url').value.trim();
    const rating = document.getElementById('scan-rating').value;

    // Check if all required product fields are filled
    const isValid = platform &&
        title && title.length >= 5 &&
        url && url.startsWith('http') &&
        rating && !isNaN(parseFloat(rating)) &&
        parseFloat(rating) >= 0 && parseFloat(rating) <= 5;

    const btn = document.getElementById('product-confirm-btn');
    if (isValid) {
        btn.disabled = false;
        btn.classList.remove('opacity-50', 'cursor-not-allowed');
        btn.classList.add('opacity-100', 'cursor-pointer', 'hover:scale-102');
    } else {
        btn.disabled = true;
        btn.classList.add('opacity-50', 'cursor-not-allowed');
        btn.classList.remove('opacity-100', 'cursor-pointer', 'hover:scale-102');
    }
};

const confirmProductSelection = () => {
    const platform = document.getElementById('scan-platform').value.trim();
    const title = document.getElementById('scan-title').value.trim();
    const url = document.getElementById('scan-url').value.trim();
    const rating = document.getElementById('scan-rating').value;

    // Final validation
    if (!platform || title.length < 5 || !url.startsWith('http') ||
        isNaN(parseFloat(rating)) || parseFloat(rating) < 0 || parseFloat(rating) > 5) {
        alert('Please fill all product details correctly.');
        return;
    }

    // Disable product selection inputs
    document.getElementById('scan-platform').disabled = true;
    document.getElementById('scan-title').disabled = true;
    document.getElementById('scan-image').disabled = true;
    document.getElementById('scan-rating').disabled = true;
    document.getElementById('scan-url').disabled = true;
    document.getElementById('product-confirm-btn').disabled = true;
    document.getElementById('product-confirm-btn').classList.add('opacity-50');

    // Show review input section
    document.getElementById('review-input-section').classList.remove('hidden');

    // Focus on reviews textarea
    setTimeout(() => {
        document.getElementById('scan-reviews').focus();
        lucide.createIcons();
    }, 300);
};

const resetProductSelection = () => {
    if (!document.getElementById('scan-platform')) return;
    // Re-enable product inputs
    document.getElementById('scan-platform').disabled = false;
    document.getElementById('scan-title').disabled = false;
    document.getElementById('scan-image').disabled = false;
    document.getElementById('scan-rating').disabled = false;
    document.getElementById('scan-url').disabled = false;
    document.getElementById('product-confirm-btn').disabled = true;
    document.getElementById('product-confirm-btn').classList.remove('opacity-100');
    document.getElementById('product-confirm-btn').classList.add('opacity-50');

    // Hide review input section
    document.getElementById('review-input-section').classList.add('hidden');
    document.getElementById('scan-reviews').value = '';
};

const legacySubmitScan = async (e) => {
    e.preventDefault();
    const errorEl = document.getElementById('scan-error');
    const loaderEl = document.getElementById('scan-loader');

    errorEl.classList.add('hidden');

    // Get product data (already validated during confirmation)
    const platform = document.getElementById('scan-platform').value.trim();
    const title = document.getElementById('scan-title').value.trim();
    const url = document.getElementById('scan-url').value.trim();
    const rating = parseFloat(document.getElementById('scan-rating').value);
    const image = document.getElementById('scan-image').value || '';

    // Validate reviews (only step at this point)
    const rawReviews = document.getElementById('scan-reviews').value.trim();
    if (!rawReviews) {
        errorEl.textContent = "❌ Please provide at least one review to scan.";
        errorEl.classList.remove('hidden');
        return;
    }

    loaderEl.classList.remove('hidden');

    let reviewsList = [];
    try {
        if (rawReviews.startsWith('[') || rawReviews.startsWith('{')) {
            reviewsList = JSON.parse(rawReviews);
            if (!Array.isArray(reviewsList)) {
                reviewsList = [reviewsList];
            }
        } else {
            // Text by line
            reviewsList = rawReviews.split('\n').filter(l => l.trim() !== '').map((line, idx) => ({
                id: `M${idx}`,
                author: `User_${idx}`,
                rating: 5,
                text: line.trim(),
                date: 'Recent'
            }));
        }
    } catch (err) {
        loaderEl.classList.add('hidden');
        errorEl.textContent = "Reviews format invalid. Provide a valid JSON list or standard text lines.";
        errorEl.classList.remove('hidden');
        return;
    }

    if (reviewsList.length === 0) {
        loaderEl.classList.add('hidden');
        errorEl.textContent = "No valid reviews found. Please check your review input format.";
        errorEl.classList.remove('hidden');
        return;
    }

    try {
        const currentUser = EchoTraceAuth.getUser();
        const payload = {
            user_id: currentUser ? currentUser.id : null,
            platform,
            external_id: '',
            title,
            url,
            image_url: image,
            rating,
            reviews: reviewsList
        };

        const res = await EchoTraceAPI.post('scan', payload);
        loaderEl.classList.add('hidden');
        if (res.success && res.scan_id) {
            closeScanModal();
            showNotification('✓ Scan completed! Check your dashboard for results.', 'success');

            // Refresh dashboard to show the new scan
            setTimeout(() => {
                loadDashboardData();
            }, 500);
        } else {
            errorEl.textContent = res.error || "Analysis execute failure.";
            errorEl.classList.remove('hidden');
        }
    } catch (err) {
        loaderEl.classList.add('hidden');
        errorEl.textContent = err.message;
        errorEl.classList.remove('hidden');
    }
};

let manualStageTimer = null;
let manualScanStartedAt = 0;

const getManualAnalysisOptions = () => ({
    detect_duplicates: document.getElementById('analysis-detect-duplicates')?.checked !== false,
    show_explanations: document.getElementById('analysis-show-explanations')?.checked !== false,
    detect_language: document.getElementById('analysis-detect-language')?.checked !== false,
    include_uncertain: document.getElementById('analysis-include-uncertain')?.checked !== false,
    show_confidence: document.getElementById('analysis-show-confidence')?.checked !== false
});

const ensureManualProgressMarkup = () => {
    const steps = document.getElementById('manual-scan-steps');
    if (!steps || document.getElementById('manual-stage-label')) return;
    steps.innerHTML = '<div class="flex items-center justify-between gap-3"><span id="manual-stage-label" class="font-semibold text-gray-200">Working</span><span id="manual-stage-elapsed" class="text-[10px] text-gray-500">0s elapsed</span></div><div class="grid grid-cols-2 gap-2 sm:grid-cols-3"><span id="manual-stage-validate" class="rounded-lg border px-2 py-1.5 text-[10px]">1. Validate input</span><span id="manual-stage-extract" class="rounded-lg border px-2 py-1.5 text-[10px]">2. Extract reviews</span><span id="manual-stage-dedupe" class="rounded-lg border px-2 py-1.5 text-[10px]">3. Remove duplicates</span><span id="manual-stage-language" class="rounded-lg border px-2 py-1.5 text-[10px]">4. Detect languages</span><span id="manual-stage-ai" class="rounded-lg border px-2 py-1.5 text-[10px]">5. Run AI analysis</span><span id="manual-stage-report" class="rounded-lg border px-2 py-1.5 text-[10px]">6. Generate report</span></div><div class="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-gray-500"><span>Extracted: <strong id="manual-progress-extracted" class="text-gray-300">0</strong></span><span>Analyzed: <strong id="manual-progress-analyzed" class="text-gray-300">0</strong></span><span id="manual-progress-note">Progress is reported from completed stages only.</span></div>';
};

const setManualStage = (stage, label, details = '') => {
    const labels = { validate: '1. Validate input', extract: '2. Extract reviews', dedupe: '3. Remove duplicates', language: '4. Detect languages', ai: '5. Run AI analysis', report: '6. Generate report' };
    const order = Object.keys(labels);
    const current = order.indexOf(stage);
    order.forEach((name, index) => {
        const element = document.getElementById(`manual-stage-${name}`);
        if (!element) return;
        element.classList.remove('border-cyan-400/20', 'bg-cyan-400/5', 'text-gray-300', 'border-emerald-400/20', 'bg-emerald-400/5', 'text-emerald-200');
        if (index < current) element.classList.add('border-emerald-400/20', 'bg-emerald-400/5', 'text-emerald-200');
        else if (index === current) element.classList.add('border-cyan-400/20', 'bg-cyan-400/5', 'text-gray-300');
        else element.classList.add('text-gray-500');
    });
    const labelElement = document.getElementById('manual-stage-label');
    if (labelElement) labelElement.textContent = label || labels[stage] || 'Working';
    const detailElement = document.getElementById('manual-loader-detail');
    if (detailElement && details) detailElement.textContent = details;
    const status = document.getElementById('manual-analysis-status');
    if (status) { status.classList.remove('hidden'); status.lastChild.textContent = ` ${label || labels[stage] || 'Working'}`; }
};

const beginManualProgress = (label = 'Working') => {
    ensureManualProgressMarkup();
    manualScanStartedAt = Date.now();
    if (manualStageTimer) clearInterval(manualStageTimer);
    manualStageTimer = setInterval(() => {
        const elapsed = Math.max(0, Math.floor((Date.now() - manualScanStartedAt) / 1000));
        const element = document.getElementById('manual-stage-elapsed');
        if (element) element.textContent = `${elapsed}s elapsed`;
    }, 250);
    document.getElementById('manual-scan-steps')?.classList.remove('hidden');
    document.getElementById('scan-loader')?.classList.remove('hidden');
    const loaderTitle = document.getElementById('manual-loader-title');
    if (loaderTitle) loaderTitle.textContent = label;
    setManualStage('validate', label, 'No results are saved until analysis completes.');
};

const finishManualProgress = (label = 'Ready') => {
    if (manualStageTimer) clearInterval(manualStageTimer);
    manualStageTimer = null;
    const elapsed = Math.max(0, Math.floor((Date.now() - manualScanStartedAt) / 1000));
    const element = document.getElementById('manual-stage-elapsed');
    if (element && manualScanStartedAt) element.textContent = `${elapsed}s elapsed`;
    const status = document.getElementById('manual-analysis-status');
    if (status) status.lastChild.textContent = ` ${label}`;
};

const cancelManualScan = () => {
    if (manualScanController) manualScanController.abort();
    if (manualReviewRequest) manualReviewRequest = null;
    finishManualProgress('Cancelled');
    document.getElementById('scan-loader')?.classList.add('hidden');
    const error = document.getElementById('scan-error');
    if (error) { error.textContent = 'Scan cancelled. No result was saved.'; error.classList.remove('hidden'); }
};

window.cancelManualScan = cancelManualScan;

const submitScan = async (e) => {
    e.preventDefault();
    if (manualScanController) return;
    const errorEl = document.getElementById('scan-error');
    const loaderEl = document.getElementById('scan-loader');
    const url = document.getElementById('manual-product-url')?.value.trim();
    const steps = document.getElementById('manual-scan-steps');
    const preview = document.getElementById('manual-platform-preview');
    const alternative = document.getElementById('manual-scan-alternative');
    const submitButton = document.getElementById('scan-submit-btn');
    errorEl.classList.add('hidden');
    if (!url) { errorEl.textContent = 'Paste a product URL to continue.'; errorEl.classList.remove('hidden'); return; }
    manualScanResult = null;
    document.getElementById('manual-scan-result')?.classList.add('hidden');
    document.getElementById('manual-view-report')?.classList.add('hidden');
    steps.classList.remove('hidden'); preview.classList.add('hidden'); alternative.classList.add('hidden');
    beginManualProgress('Validating product URL');
    setManualStage('extract', 'Retrieving publicly accessible reviews', 'The server is checking the marketplace response.');
    if (submitButton) submitButton.disabled = true;
    manualScanController = new AbortController();
    try {
        const result = await EchoTraceAPI.post('scan/manual', { url, options: getManualAnalysisOptions() }, { signal: manualScanController.signal });
        preview.textContent = `Detected platform: ${String(result.platform || '').replace(/^./, c => c.toUpperCase())}`;
        preview.classList.remove('hidden');
        if (!result.success || !result.scan_id) throw new Error(result.error || 'The audit could not be completed.');
        handleManualScanResult(result);
    } catch (error) {
        loaderEl.classList.add('hidden');
        finishManualProgress(error.name === 'AbortError' ? 'Cancelled' : 'Stopped');
        setManualStage('report', error.name === 'AbortError' ? 'Scan cancelled' : 'Audit stopped without saving a scan');
        const failureGuidance = {
            dns_failure: 'The EchoTrace server could not resolve the marketplace host. Check the server DNS/network configuration and try again.',
            timeout: 'The marketplace connection timed out. It may be slow or temporarily unavailable from the server.',
            connection_failure: 'The marketplace refused or blocked the EchoTrace server connection. Allow outbound HTTPS from PHP or configure ECHOTRACE_HTTPS_PROXY, then retry. The optional Chrome extension can scan reviews visible in your browser.',
            tls_failure: 'The server could not verify the marketplace certificate. Update the server CA bundle; TLS verification remains enabled.',
            blocked_access: 'The marketplace blocked server-side access or requires authentication. Use the optional Chrome extension for reviews visible in your browser.',
            forbidden_access: 'The marketplace returned HTTP 403 or requires authentication. Use the optional Chrome extension for reviews visible in your browser.',
            rate_limited: 'The marketplace returned HTTP 429 and rate-limited the server. Wait a moment, then retry or use the browser-visible review fallback.',
            reviews_unavailable: 'The public product response did not contain reviews. The marketplace may require JavaScript, login, or a permitted API.',
            extraction_failure: 'The product response could not be parsed safely. No review data was saved.',
            ai_service_unavailable: 'The reviews were retrieved, but the EchoTrace AI service is unavailable. No scan was saved.',
            ai_service_error: 'The reviews were retrieved, but the EchoTrace AI service returned an invalid result. No scan was saved.'
        };
        alternative.textContent = failureGuidance[error.code] || 'No scan was saved. Check the error above and try again. The optional Chrome extension remains available for browser-visible reviews.';
        alternative.classList.remove('hidden');
        document.getElementById('manual-scan-fallbacks')?.classList.remove('hidden');
        errorEl.textContent = error.message || 'The product URL could not be validated.';
        errorEl.classList.remove('hidden');
    } finally {
        manualScanController = null;
        if (submitButton) submitButton.disabled = false;
    }
};

let manualScanResult = null;
let manualScanController = null;
let manualReviewRequest = null;
let activeManualMethod = 'product';
let uploadedReviewFile = null;
let uploadedReviewPreview = null;

const switchManualMethod = (method) => {
    activeManualMethod = ['product', 'paste', 'file'].includes(method) ? method : 'product';
    document.querySelectorAll('[data-manual-method-panel]').forEach(panel => {
        panel.classList.toggle('hidden', panel.dataset.manualMethodPanel !== activeManualMethod);
    });
    document.querySelectorAll('#manual-method-tabs [role="tab"]').forEach(tab => {
        const selected = tab.id === `manual-tab-${activeManualMethod}`;
        tab.setAttribute('aria-selected', selected ? 'true' : 'false');
        tab.classList.toggle('bg-emerald-500/20', selected);
        tab.classList.toggle('text-emerald-200', selected);
        tab.classList.toggle('text-gray-400', !selected);
    });
    if (activeManualMethod === 'paste') updatePasteTabStats();
};

const parseManualReviewText = (raw) => {
    const text = String(raw || '').trim();
    if (!text) return [];
    if (text.startsWith('[')) {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : [];
    }
    const parsed = window.EchoTraceReviewParser?.parse(text);
    return Array.isArray(parsed?.validReviews) ? parsed.validReviews : [];
};

const updatePasteTabStats = () => {
    const field = document.getElementById('manual-tab-paste-text');
    if (!field) return;
    let reviews = [];
    try { reviews = parseManualReviewText(field.value); } catch (_) { reviews = []; }
    const seen = new Set();
    let duplicates = 0;
    reviews.forEach(review => {
        const key = String(review?.text || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (!key) return;
        if (seen.has(key)) duplicates += 1;
        seen.add(key);
    });
    const count = document.getElementById('manual-paste-review-count');
    const duplicate = document.getElementById('manual-paste-duplicates');
    const chars = document.getElementById('manual-paste-char-count');
    if (count) count.textContent = `${seen.size} review${seen.size === 1 ? '' : 's'}`;
    if (duplicate) duplicate.textContent = `${duplicates} duplicate${duplicates === 1 ? '' : 's'}`;
    if (chars) chars.textContent = `${field.value.length} characters`;
};

const clearManualPasteTab = () => {
    const field = document.getElementById('manual-tab-paste-text');
    if (field) field.value = '';
    updatePasteTabStats();
};

const renderUploadedPreview = (data) => {
    const preview = document.getElementById('manual-file-preview');
    const tableHost = document.getElementById('manual-file-preview-table');
    if (!preview || !tableHost) return;
    tableHost.textContent = '';
    const table = document.createElement('table');
    table.className = 'min-w-full text-left';
    const rows = Array.isArray(data.preview) ? data.preview : [];
    const columns = Array.isArray(data.columns) ? data.columns : [];
    const head = table.createTHead().insertRow();
    columns.forEach(column => { const cell = document.createElement('th'); cell.className = 'px-2 py-1 text-gray-400'; cell.textContent = column; head.appendChild(cell); });
    rows.slice(0, 5).forEach(row => {
        const tr = table.insertRow();
        columns.forEach((_, index) => { const cell = tr.insertCell(); cell.className = 'max-w-[180px] truncate px-2 py-1 text-gray-300'; cell.textContent = String(row?.[index] ?? ''); });
    });
    tableHost.appendChild(table);
    preview.classList.remove('hidden');
    const status = document.getElementById('manual-file-status');
    if (status) status.textContent = `${data.total_valid} valid review${data.total_valid === 1 ? '' : 's'} found; ${data.duplicates_removed || 0} duplicate${Number(data.duplicates_removed || 0) === 1 ? '' : 's'} removed. Select the review column and analyze when ready.`;
    const selects = [['manual-file-text-column', true], ['manual-file-author-column', false], ['manual-file-rating-column', false], ['manual-file-date-column', false]];
    selects.forEach(([id, required]) => {
        const select = document.getElementById(id);
        if (!select) return;
        select.textContent = '';
        if (!required) { const option = document.createElement('option'); option.value = ''; option.textContent = 'Not provided'; select.appendChild(option); }
        columns.forEach(column => { const option = document.createElement('option'); option.value = column; option.textContent = column; select.appendChild(option); });
        if (required) {
            const preferred = columns.find(column => ['review', 'review_text', 'text', 'comment', 'content', 'body'].includes(column.toLowerCase().replace(/[^a-z0-9]+/g, '_')));
            if (preferred) select.value = preferred;
        }
    });
    document.getElementById('manual-file-submit-btn')?.removeAttribute('disabled');
};

const handleReviewFileSelection = (event) => {
    const file = event.target.files?.[0];
    const status = document.getElementById('manual-file-status');
    uploadedReviewFile = null;
    uploadedReviewPreview = null;
    document.getElementById('manual-file-preview')?.classList.add('hidden');
    document.getElementById('manual-file-submit-btn')?.setAttribute('disabled', 'disabled');
    if (!file) return;
    if (!/\.(csv|xlsx)$/i.test(file.name)) { if (status) status.textContent = 'Choose a CSV or XLSX file.'; return; }
    if (file.size > 5 * 1024 * 1024) { if (status) status.textContent = 'The file must be smaller than 5 MB.'; return; }
    uploadedReviewFile = file;
    previewUploadedReviews();
};

const previewUploadedReviews = async () => {
    if (!uploadedReviewFile) return;
    const status = document.getElementById('manual-file-status');
    if (status) status.textContent = 'Reading the review file…';
    const form = new FormData();
    form.append('file', uploadedReviewFile);
    form.append('preview', 'true');
    try {
        const result = await EchoTraceAPI.upload('scan/uploaded-reviews', form);
        if (!result?.success) throw new Error(result?.error || 'The review file could not be read.');
        uploadedReviewPreview = result;
        renderUploadedPreview(result);
    } catch (error) {
        if (status) status.textContent = error.message || 'The review file could not be read.';
    }
};

const submitPasteTab = () => {
    const field = document.getElementById('manual-tab-paste-text');
    let reviews;
    try { reviews = parseManualReviewText(field?.value || ''); } catch (_) { showManualFallbackError('The pasted review data is not valid JSON or separated review text.'); return; }
    const unique = [];
    const seen = new Set();
    reviews.forEach(review => { const text = String(review?.text || '').trim(); const key = text.replace(/\s+/g, ' ').toLowerCase(); if (text && !seen.has(key)) { seen.add(key); unique.push({ ...review, text }); } });
    if (!unique.length) { showManualFallbackError('Paste real customer review text first.'); return; }
    submitManualReviews('', { reviews: unique }, 'manual_paste');
};

const submitUploadedReviews = () => {
    if (manualScanController || !uploadedReviewFile || !uploadedReviewPreview) return;
    const form = new FormData();
    form.append('file', uploadedReviewFile);
    form.append('preview', 'false');
    form.append('options', JSON.stringify(getManualAnalysisOptions()));
    form.append('mapping', JSON.stringify({
        text: document.getElementById('manual-file-text-column')?.value || '',
        author: document.getElementById('manual-file-author-column')?.value || '',
        rating: document.getElementById('manual-file-rating-column')?.value || '',
        date: document.getElementById('manual-file-date-column')?.value || ''
    }));
    const loader = document.getElementById('scan-loader');
    const error = document.getElementById('scan-error');
    const submitButton = document.getElementById('manual-file-submit-btn');
    error?.classList.add('hidden');
    loader?.classList.remove('hidden');
    submitButton?.setAttribute('disabled', 'disabled');
    beginManualProgress('Reading uploaded dataset');
    setManualStage('extract', 'Reading uploaded dataset', 'Validating the file and preparing a preview.');
    manualScanController = new AbortController();
    EchoTraceAPI.upload('scan/uploaded-reviews', form, { signal: manualScanController.signal }).then(result => {
        if (!result?.success || !result.scan_id) throw new Error(result?.error || 'The review analysis was not saved.');
        handleManualScanResult(result);
    }).catch(scanError => showManualFallbackError(scanError.message || 'The review file could not be analyzed.')).finally(() => { manualScanController = null; submitButton?.removeAttribute('disabled'); });
};

window.switchManualMethod = switchManualMethod;
window.updatePasteTabStats = updatePasteTabStats;
window.clearManualPasteTab = clearManualPasteTab;
window.handleReviewFileSelection = handleReviewFileSelection;
window.previewUploadedReviews = previewUploadedReviews;
window.submitUploadedReviews = submitUploadedReviews;
window.submitPasteTab = submitPasteTab;
const handleManualScanResult = (result) => {
    document.getElementById('scan-loader')?.classList.add('hidden');
    const totalResultCount = Number(result.metrics?.total_scanned ?? result.extracted_count ?? (result.results || []).length);
    const analyzedProgress = document.getElementById('manual-progress-analyzed');
    const extractedProgress = document.getElementById('manual-progress-extracted');
    if (extractedProgress) extractedProgress.textContent = String(totalResultCount);
    if (analyzedProgress) analyzedProgress.textContent = String(totalResultCount);
    setManualStage('report', 'Report generated', `${totalResultCount} real review${totalResultCount === 1 ? '' : 's'} analyzed and saved.`);
    finishManualProgress('Complete');
    manualScanResult = result;
    const metrics = result.metrics || {};
    const total = Number(metrics.total_scanned ?? result.extracted_count ?? (result.results || []).length);
    const suspicious = Number(metrics.fake_detected ?? 0);
    const genuine = Number(metrics.genuine_detected ?? 0);
    const uncertain = Number(metrics.uncertain_detected ?? 0);
    document.getElementById('manual-result-trust').textContent = `${Number(result.trust_score || 0).toFixed(2)}%`;
    document.getElementById('manual-result-total').textContent = String(total);
    document.getElementById('manual-result-genuine').textContent = String(genuine);
    document.getElementById('manual-result-suspicious').textContent = String(suspicious);
    document.getElementById('manual-result-uncertain').textContent = String(uncertain);
    document.getElementById('manual-scan-result')?.classList.remove('hidden');
    document.getElementById('manual-view-report')?.classList.remove('hidden');
    const stageNote = result.duplicate_request
        ? `This exact ${total}-review audit was already saved. The existing report is shown below.`
        : `Audit complete. ${total} real customer review${total === 1 ? '' : 's'} extracted, analyzed, and saved.`;
    const progressNote = document.getElementById('manual-progress-note');
    if (progressNote) progressNote.textContent = stageNote;
    loadDashboardData();
    showNotification(result.duplicate_request ? 'Existing audit report loaded.' : 'Manual product audit completed and saved.', 'success');
};

const handleManualExtensionResult = (result) => {
    const loader = document.getElementById('scan-loader'); loader?.classList.add('hidden');
    if (!result?.success || !result.scan_id) return handleManualExtensionFailure('The extension did not return a saved scan result.');
    handleManualScanResult(result);
};
const handleManualExtensionFailure = (message) => { document.getElementById('scan-loader')?.classList.add('hidden'); finishManualProgress('Stopped'); const error = document.getElementById('scan-error'); error.textContent = message || 'Review extraction could not be completed.'; error.classList.remove('hidden'); };
const showManualFallbackError = (message) => {
    document.getElementById('scan-loader')?.classList.add('hidden');
    finishManualProgress('Stopped');
    const error = document.getElementById('scan-error');
    if (error) { error.textContent = message || 'Review extraction could not be completed.'; error.classList.remove('hidden'); }
    document.getElementById('manual-scan-fallbacks')?.classList.remove('hidden');
};

const submitManualReviews = async (url, data, source) => {
    if (manualScanController) return;
    const reviews = Array.isArray(data?.reviews) ? data.reviews.filter(review => review && typeof review.text === 'string' && review.text.trim()) : [];
    if (!reviews.length) { showManualFallbackError('No actual customer reviews were extracted. Nothing was saved.'); return; }
    const steps = document.getElementById('manual-scan-steps');
    const loader = document.getElementById('scan-loader');
    const error = document.getElementById('scan-error');
    error?.classList.add('hidden');
    document.getElementById('manual-scan-fallbacks')?.classList.add('hidden');
    loader?.classList.remove('hidden');
    beginManualProgress('Preparing real reviews');
    const extracted = document.getElementById('manual-progress-extracted');
    if (extracted) extracted.textContent = String(reviews.length);
    setManualStage('dedupe', 'Removing duplicates', `${reviews.length} submitted review${reviews.length === 1 ? '' : 's'} received.`);
    if (steps) steps.textContent = `1. Browser extraction returned ${reviews.length} real review${reviews.length === 1 ? '' : 's'}…\n2. Sending reviews to the EchoTrace AI model…\n3. Saving the isolated audit report…`;
    manualScanController = new AbortController();
    try {
        ensureManualProgressMarkup();
        setManualStage('ai', 'Running AI analysis', 'Sending the submitted reviews to the EchoTrace model.');
        const result = await EchoTraceAPI.post('scan/manual-reviews', {
            url,
            reviews: reviews.slice(0, 100),
            metadata: { title: data.title || '', external_id: data.external_id || '', image_url: data.image_url || '', rating: data.rating ?? 0 },
            source,
            options: getManualAnalysisOptions()
        }, { signal: manualScanController.signal });
        if (!result?.success || !result.scan_id) throw new Error(result?.error || 'The review analysis was not saved.');
        handleManualScanResult(result);
    } catch (scanError) {
        showManualFallbackError(scanError.message || 'The review analysis could not be saved.');
    } finally {
        manualScanController = null;
        manualReviewRequest = null;
    }
};

const requestBrowserReviewScan = () => {
    if (manualReviewRequest || manualScanController) return;
    const url = document.getElementById('manual-product-url')?.value.trim();
    if (!url) { showManualFallbackError('Paste the product URL first.'); return; }
    const requestId = `manual-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    manualReviewRequest = { id: requestId, url };
    beginManualProgress('Waiting for extension');
    document.getElementById('scan-loader')?.classList.remove('hidden');
    const steps = document.getElementById('manual-scan-steps');
    if (steps) { steps.classList.remove('hidden'); steps.textContent = '1. Waiting for the EchoTrace extension…\n2. Reading only reviews currently visible in the product tab…'; }
    window.postMessage({ source: 'ECHOTRACE_DASHBOARD', type: 'REQUEST_ACTIVE_TAB_REVIEWS', request_id: requestId, url }, window.location.origin);
    ensureManualProgressMarkup();
    setManualStage('extract', 'Reading visible product reviews', 'Waiting for the EchoTrace extension response.');
    window.setTimeout(() => {
        if (manualReviewRequest?.id !== requestId) return;
        manualReviewRequest = null;
        showManualFallbackError('The extension did not respond. Reload the EchoTrace extension and product tab, then retry or paste the reviews below.');
    }, 12000);
};

const handleManualReviewsResponse = (message) => {
    if (!manualReviewRequest || message.request_id !== manualReviewRequest.id) return;
    const requestedUrl = manualReviewRequest.url;
    manualReviewRequest = null;
    if (message.error) { showManualFallbackError(message.error); return; }
    const data = message.data;
    const reviews = Array.isArray(data?.reviews) ? data.reviews : [];
    if (!reviews.length) { showManualFallbackError('The active product tab exposed no customer review text. Nothing was saved.'); return; }
    submitManualReviews(data.url || requestedUrl, data, 'extension_visible_reviews');
};

const toggleManualPaste = () => {
    document.getElementById('manual-paste-panel')?.classList.toggle('hidden');
};

const submitManualPaste = () => {
    const url = document.getElementById('manual-product-url')?.value.trim();
    const raw = document.getElementById('manual-review-paste')?.value.trim() || '';
    if (!url) { showManualFallbackError('Paste the product URL first.'); return; }
    if (!raw) { showManualFallbackError('Paste real customer review text first.'); return; }
    let reviews;
    try {
        reviews = raw.startsWith('[') ? JSON.parse(raw) : raw.split(/\n\s*\n/).map((text, index) => ({ id: `paste-${index + 1}`, text: text.trim() })).filter(review => review.text);
    } catch (_) {
        showManualFallbackError('The pasted review data is not valid JSON or separated review text.');
        return;
    }
    submitManualReviews(url, { reviews }, 'manual_paste');
};

window.requestBrowserReviewScan = requestBrowserReviewScan;
window.toggleManualPaste = toggleManualPaste;
window.submitManualPaste = submitManualPaste;
const openManualScanReport = () => { if (manualScanResult?.scan_id) { closeScanModal(); openDashboardFullReport(manualScanResult.scan_id); } };

// --- REPORT ANALYSIS ACTIONS ---

const setResultsModalScrollLock = (locked) => {
    document.documentElement.classList.toggle('echotrace-modal-open', Boolean(locked));
    document.body.classList.toggle('echotrace-modal-open', Boolean(locked));
};

const setModalReportExportData = (report) => {
    loadedReportData = report;
    for (const id of ['results-view-full-report', 'results-export-excel']) {
        const button = document.getElementById(id);
        if (button) button.disabled = !report;
    }
};

const closeResultsModal = () => {
    reportRequestSequence += 1;
    loadingReportScanId = null;
    setModalReportExportData(null);
    const modal = document.getElementById('results-modal');
    if (modal) {
        modal.classList.add('hidden');
        modal.classList.remove('flex');
        modal.removeAttribute('aria-busy');
    }
    setResultsModalScrollLock(false);
};

const showReportModalStatus = (message, isError = false) => {
    const modal = document.getElementById('results-modal');
    const status = document.getElementById('modal-report-status');
    const modalBody = document.getElementById('results-modal-body');
    if (!modal || !status) return;
    status.className = `p-4 rounded-xl border text-sm ${isError ? 'bg-rose-500/10 border-rose-500/30 text-rose-300' : 'bg-sky-500/10 border-sky-500/30 text-sky-300'}`;
    status.textContent = message;
    status.classList.remove('hidden');
    document.getElementById('modal-report-content')?.classList.add('hidden');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    modal.setAttribute('aria-busy', isError ? 'false' : 'true');
    setResultsModalScrollLock(true);
    if (modalBody) modalBody.scrollTop = 0;
};

const PRODUCT_IMAGE_PLACEHOLDER = 'assets/product-placeholder.svg';

const setReportProductImage = (imageElement, rawImageUrl) => {
    if (!imageElement) return;

    const usePlaceholder = () => {
        if (imageElement.dataset.placeholderApplied === 'true') return;
        imageElement.dataset.placeholderApplied = 'true';
        imageElement.src = PRODUCT_IMAGE_PLACEHOLDER;
        imageElement.alt = 'Product image unavailable';
        imageElement.title = 'No verified product image is available';
        imageElement.className = imageElement.className
            .replace(/object-cover|object-contain/g, '')
            .concat(' object-contain p-2');
    };

    imageElement.dataset.placeholderApplied = 'false';
    imageElement.onerror = usePlaceholder;
    const candidate = String(rawImageUrl || '').trim();
    if (!candidate) {
        usePlaceholder();
        return;
    }

    try {
        const parsed = new URL(candidate, window.location.origin);
        const sameOriginHttp = parsed.protocol === 'http:' && parsed.origin === window.location.origin;
        const secureExternal = parsed.protocol === 'https:' && !['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
        if ((!sameOriginHttp && !secureExternal) || parsed.username || parsed.password) {
            usePlaceholder();
            return;
        }
        imageElement.alt = 'Verified product image';
        imageElement.title = 'Verified product image';
        imageElement.src = parsed.href;
    } catch (_) {
        usePlaceholder();
    }
};

const openDashboardFullReport = async (scanId) => {
    if (!scanId) {
        showNotification('The full report is not available for this scan.', 'error');
        return;
    }
    scanId = String(scanId);
    if (loadingReportScanId === scanId) return;
    loadingReportScanId = scanId;
    const requestId = ++reportRequestSequence;
    setModalReportExportData(null);
    loadedReportReviews = [];
    sessionStorage.setItem('echotrace_selected_scan_id', String(scanId));
    const currentRoutePage = (window.location.hash.substring(1) || 'landing').split('?')[0];
    if (!['dashboard', 'audit-history', 'admin'].includes(currentRoutePage)) {
        navigateTo('dashboard');
    } else if (currentRoutePage === 'dashboard' && (!allScans || allScans.length === 0)) {
        loadDashboardData();
    }

    const modal = document.getElementById('results-modal');
    if (modal) modal.dataset.scanId = String(scanId);
    showReportModalStatus('Loading the selected report...');

    try {
        const res = await EchoTraceAPI.get(`scan/report&scan_id=${encodeURIComponent(scanId)}`);
        if (requestId !== reportRequestSequence) return;
        const report = res?.report;
        if (!res?.success || !report || typeof report !== 'object' || Array.isArray(report)) {
            throw new Error(res?.error || 'Report data was not found.');
        }
        const returnedScanId = report.scan_id ?? report.scan_history_id;
        if ((returnedScanId != null && String(returnedScanId) !== scanId) ||
            (res.reviews != null && !Array.isArray(res.reviews)) ||
            !resolveReportRisk(report).countsAvailable) {
            throw new Error('The selected report contains invalid data.');
        }
        loadedReportReviews = res.reviews || [];
        const modalReport = { ...report, scan_id: scanId, reviews: loadedReportReviews, metrics: res.metrics || null };
        if (showResultsModal(modalReport) && requestId === reportRequestSequence) {
            setModalReportExportData(modalReport);
        }
    } catch (error) {
        if (requestId !== reportRequestSequence) return;
        loadedReportReviews = [];
        setModalReportExportData(null);
        console.error('[EchoTrace] Failed to open dashboard report:', error);
        showReportModalStatus(error.message || 'Unable to load this report.', true);
    } finally {
        if (requestId === reportRequestSequence) loadingReportScanId = null;
    }
};

const openResultsFullReport = () => openDashboardFullReport(
    document.getElementById('results-modal')?.dataset?.scanId || ''
);

const getStoredReviewStatus = (review) => {
    const rawLabel = String(review.classification || '').toLowerCase();
    const confidence = review.confidence_score === null || review.confidence_score === ''
        ? null
        : Number(review.confidence_score);
    const validConfidence = Number.isFinite(confidence) && confidence >= 0 && confidence <= 100;
    const explicitlyUncertain = rawLabel.includes('uncertain')
        || rawLabel.includes('inconclusive')
        || rawLabel.includes('needs review');
    if (explicitlyUncertain || (validConfidence && confidence >= 40 && confidence <= 60)) {
        return { key: 'uncertain', label: 'Needs Review', classes: 'bg-amber-500/10 text-amber-300 border-amber-500/30' };
    }
    if (Number(review.is_fake) === 1) {
        return { key: 'fake', label: 'Potentially Fake', classes: 'bg-rose-500/10 text-rose-300 border-rose-500/30' };
    }
    return { key: 'genuine', label: 'Likely Genuine', classes: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' };
};

const getValidFakeProbability = (review) => {
    if (review.confidence_score === null || review.confidence_score === '') return null;
    const score = Number(review.confidence_score);
    return Number.isFinite(score) && score >= 0 && score <= 100 ? score : null;
};

const parseStoredList = (value) => {
    if (Array.isArray(value)) return value.filter(item => typeof item === 'string' && item.trim());
    if (typeof value !== 'string' || !value.trim()) return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string' && item.trim()) : [];
    } catch (_) {
        return [value.trim()];
    }
};

const getStoredAnalysisDetails = (review) => {
    const details = parseStoredList(review.fake_reasons);
    if (review.sentiment) details.push(`Sentiment: ${review.sentiment}`);
    if (review.emotion) details.push(`Emotion: ${review.emotion}`);
    if (review.intent) details.push(`Intent: ${review.intent}`);
    if (review.duplicate_group_id !== null && review.duplicate_group_id !== '') {
        details.push(`Duplicate group: ${review.duplicate_group_id}`);
    }
    return [...new Set(details)];
};

const reviewHasStoredAnalysis = (review) => review.analysis_id !== null
    && review.analysis_id !== undefined
    && review.analysis_id !== '';

const renderAnalyzedReviews = () => {
    const tableBody = document.getElementById('modal-analyzed-reviews-body');
    const emptyState = document.getElementById('modal-reviews-empty');
    const resultCount = document.getElementById('modal-review-result-count');
    if (!tableBody || !emptyState || !resultCount) return;

    const filter = document.getElementById('modal-review-filter')?.value || 'all';
    const search = (document.getElementById('modal-review-search')?.value || '').trim().toLowerCase();
    const languageFilter = document.getElementById('modal-review-language')?.value || 'all';
    const sort = document.getElementById('modal-review-sort')?.value || 'sequence';
    let rows = (loadedReportReviews || []).map((review, index) => ({ review, sequence: index + 1 }));
    rows = rows.filter(({ review }) => {
        const status = reviewHasStoredAnalysis(review) ? getStoredReviewStatus(review).key : 'incomplete';
        const matchesFilter = filter === 'all' || status === filter;
        const searchable = [review.review_text, review.author, review.title].map(value => String(value || '').toLowerCase()).join(' ');
        const matchesSearch = !search || searchable.includes(search);
        const language = String(review.language || 'Unknown');
        const matchesLanguage = languageFilter === 'all' || language === languageFilter;
        return matchesFilter && matchesSearch && matchesLanguage;
    });

    if (sort === 'classification') {
        const order = { fake: 0, uncertain: 1, genuine: 2, incomplete: 3 };
        rows.sort((a, b) => (order[reviewHasStoredAnalysis(a.review) ? getStoredReviewStatus(a.review).key : 'incomplete']
            - order[reviewHasStoredAnalysis(b.review) ? getStoredReviewStatus(b.review).key : 'incomplete']) || a.sequence - b.sequence);
    } else if (sort === 'confidence-desc' || sort === 'confidence-asc') {
        rows.sort((a, b) => {
            const aScore = getValidFakeProbability(a.review);
            const bScore = getValidFakeProbability(b.review);
            if (aScore === null) return 1;
            if (bScore === null) return -1;
            return sort === 'confidence-desc' ? bScore - aScore : aScore - bScore;
        });
    }

    const totalPages = Math.max(1, Math.ceil(rows.length / reportReviewPageSize));
    reportReviewPage = Math.min(Math.max(1, reportReviewPage), totalPages);
    const pageStart = (reportReviewPage - 1) * reportReviewPageSize;
    const pageRows = rows.slice(pageStart, pageStart + reportReviewPageSize);
    tableBody.replaceChildren();
    resultCount.textContent = `${rows.length} matching of ${(loadedReportReviews || []).length} reviews`;
    emptyState.classList.toggle('hidden', rows.length > 0);
    const pageStatus = document.getElementById('modal-review-page-status');
    const previousButton = document.getElementById('modal-review-prev');
    const nextButton = document.getElementById('modal-review-next');
    if (pageStatus) pageStatus.textContent = rows.length ? `Page ${reportReviewPage} of ${totalPages}` : 'Page 1';
    if (previousButton) previousButton.disabled = reportReviewPage <= 1 || !rows.length;
    if (nextButton) nextButton.disabled = reportReviewPage >= totalPages || !rows.length;
    if (!rows.length) {
        emptyState.textContent = loadedReportReviews.length
            ? 'No reviews match the selected filters.'
            : 'No Reviews Available for Analysis';
        return;
    }

    pageRows.forEach(({ review, sequence }) => {
        const analyzed = reviewHasStoredAnalysis(review);
        const status = analyzed
            ? getStoredReviewStatus(review)
            : { key: 'incomplete', label: 'Analysis Incomplete', classes: 'bg-gray-500/10 text-gray-300 border-gray-500/30' };
        const score = getValidFakeProbability(review);
        const details = getStoredAnalysisDetails(review);
        const tr = document.createElement('tr');
        tr.className = 'hover:bg-white/5 transition-colors align-top';

        const appendCell = (text, className = 'p-3 text-gray-300') => {
            const td = document.createElement('td');
            td.className = className;
            td.textContent = text;
            tr.appendChild(td);
            return td;
        };
        appendCell(String(sequence), 'p-3 text-gray-500 whitespace-nowrap');
        const textCell = appendCell(review.review_text || 'No review text stored.', 'p-3 text-gray-200 min-w-[260px] max-w-md modal-review-wrap-cell whitespace-normal leading-relaxed');
        textCell.title = review.review_text || '';
        appendCell(review.rating !== null && review.rating !== '' ? `${review.rating}/5` : 'Not available', 'p-3 text-gray-300 whitespace-nowrap');

        const classCell = document.createElement('td');
        classCell.className = 'p-3 whitespace-nowrap';
        const badge = document.createElement('span');
        badge.className = `inline-flex px-2 py-1 rounded-full border font-semibold whitespace-nowrap ${status.classes}`;
        badge.textContent = status.label;
        classCell.appendChild(badge);
        tr.appendChild(classCell);

        appendCell(score === null ? 'Not provided' : `${score.toFixed(1)}% fake probability`, 'p-3 text-gray-300 whitespace-nowrap');
        const detailCell = document.createElement('td');
        detailCell.className = 'p-3 min-w-[180px] max-w-xs modal-review-wrap-cell';
        const summary = document.createElement('p');
        summary.className = 'text-gray-400 line-clamp-2 break-words';
        summary.textContent = details.length ? details.join(' · ') : 'No additional analysis details provided.';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mt-2 text-sky-400 hover:text-sky-300 font-semibold focus:outline-none focus:ring-2 focus:ring-sky-500 rounded';
        button.textContent = 'View details';
        button.addEventListener('click', () => showModalReviewDetail(review, sequence));
        detailCell.append(summary, button);
        tr.appendChild(detailCell);
        tableBody.appendChild(tr);
    });
};

const changeReportReviewPage = (delta) => {
    reportReviewPage += Number(delta) || 0;
    renderAnalyzedReviews();
};

const showModalReviewDetail = (review, sequence) => {
    const panel = document.getElementById('modal-review-detail');
    const content = document.getElementById('modal-review-detail-content');
    if (!panel || !content) return;
    const analyzed = reviewHasStoredAnalysis(review);
    const status = analyzed ? getStoredReviewStatus(review).label : 'Analysis Incomplete';
    const score = getValidFakeProbability(review);
    const fields = [
        ['Review', review.review_text || 'No review text stored.'],
        ['Classification', status],
        ['Confidence', score === null ? 'Not provided' : `${score.toFixed(1)}% fake probability`],
        ['Language', review.language || 'Unknown'],
        ['Rating', review.rating !== null && review.rating !== '' ? `${review.rating}/5` : 'Not available'],
        ['Date', review.review_date || 'Not available'],
        ['Analysis details', getStoredAnalysisDetails(review).join(' · ') || 'No additional analysis details provided.']
    ];
    content.replaceChildren();
    fields.forEach(([label, value]) => {
        const wrapper = document.createElement('div');
        wrapper.className = label === 'Review' || label === 'Analysis details' ? 'sm:col-span-2' : '';
        const dt = document.createElement('dt');
        dt.className = 'font-semibold text-gray-500 uppercase tracking-wide';
        dt.textContent = label;
        const dd = document.createElement('dd');
        dd.className = 'mt-1 text-gray-200 whitespace-pre-wrap break-words';
        dd.textContent = value;
        wrapper.append(dt, dd);
        content.appendChild(wrapper);
    });
    panel.dataset.reviewSequence = String(sequence);
    panel.classList.remove('hidden');
    panel.focus();
};

const closeModalReviewDetail = () => document.getElementById('modal-review-detail')?.classList.add('hidden');

const formatReportSource = (source) => {
    const labels = {
        server_extractor: 'Server extractor',
        extension_visible_reviews: 'Browser extension',
        screenshot_ocr: 'Screenshot OCR',
        manual_paste: 'Pasted reviews',
        uploaded_dataset: 'Uploaded dataset',
        manual: 'Manual scan'
    };
    return labels[String(source || '').toLowerCase()] || (source ? String(source).replaceAll('_', ' ') : 'Not available');
};

const renderReportDashboardMetrics = (report, reviews, metrics = {}) => {
    const analyzed = reviews.filter(reviewHasStoredAnalysis);
    const counts = {
        genuine: Number(metrics.likely_genuine_count ?? analyzed.filter(review => getStoredReviewStatus(review).key === 'genuine').length),
        fake: Number(metrics.potentially_fake_count ?? analyzed.filter(review => getStoredReviewStatus(review).key === 'fake').length),
        uncertain: Number(metrics.uncertain_count ?? analyzed.filter(review => getStoredReviewStatus(review).key === 'uncertain').length)
    };
    const total = counts.genuine + counts.fake + counts.uncertain;
    const setMetric = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = String(value); };
    setMetric('modal-total-count', total);
    setMetric('modal-fake-count', counts.fake);
    setMetric('modal-genuine-count', counts.genuine);
    setMetric('modal-uncertain-count', counts.uncertain);
    setMetric('modal-distribution-total', `${total} analyzed`);

    const percent = (value) => total ? `${((value / total) * 100).toFixed(1)}%` : '0%';
    setMetric('modal-distribution-genuine', percent(counts.genuine));
    setMetric('modal-distribution-fake', percent(counts.fake));
    setMetric('modal-distribution-uncertain', percent(counts.uncertain));
    const distributionBar = document.getElementById('modal-distribution-bar');
    if (distributionBar) {
        distributionBar.replaceChildren();
        [['genuine', counts.genuine, 'bg-emerald-400'], ['fake', counts.fake, 'bg-rose-400'], ['uncertain', counts.uncertain, 'bg-amber-400']].forEach(([key, value, className]) => {
            if (!value || !total) return;
            const segment = document.createElement('div');
            segment.className = className;
            segment.style.width = `${(value / total) * 100}%`;
            segment.title = `${key}: ${value}`;
            distributionBar.appendChild(segment);
        });
        if (!distributionBar.children.length) {
            const empty = document.createElement('div');
            empty.className = 'w-full bg-white/10';
            distributionBar.appendChild(empty);
        }
    }

    const confidence = metrics.confidence_distribution || {};
    const confidenceBreakdown = document.getElementById('modal-confidence-breakdown');
    if (confidenceBreakdown) {
        confidenceBreakdown.replaceChildren();
        [['High', confidence.high, 'text-emerald-300'], ['Uncertain', confidence.uncertain, 'text-amber-300'], ['Low', confidence.low, 'text-sky-300'], ['Missing', confidence.missing, 'text-gray-400']].forEach(([label, value, color]) => {
            if (!Number(value)) return;
            const badge = document.createElement('span');
            badge.className = `px-2 py-1 rounded border border-glassBorder ${color}`;
            badge.textContent = `${label}: ${value}`;
            confidenceBreakdown.appendChild(badge);
        });
    }
    const average = Number(metrics.average_fake_probability);
    setMetric('modal-average-confidence', Number.isFinite(average) ? `Avg. fake probability ${average.toFixed(1)}%` : 'Not available');

    const coverage = Number(metrics.analysis_coverage_percent);
    setMetric('modal-quality-coverage', Number.isFinite(coverage) ? `${coverage.toFixed(1)}% (${metrics.analyzed_count ?? analyzed.length}/${metrics.review_count ?? reviews.length})` : 'Not available');
    setMetric('modal-quality-duration', Number.isFinite(Number(report.duration_ms)) ? `${Number(report.duration_ms).toLocaleString()} ms` : 'Not recorded');
    setMetric('modal-quality-source', formatReportSource(report.review_source));
    const modalOcrDetails = document.getElementById('modal-ocr-details');
    if (modalOcrDetails) {
        const warnings = Array.isArray(metrics.ocr_warnings) ? metrics.ocr_warnings : [];
        const limitations = Array.isArray(metrics.limitations) ? metrics.limitations : [];
        const details = [...warnings.map(warning => `OCR warning: ${warning}`), ...limitations];
        modalOcrDetails.textContent = details.join('\n');
        modalOcrDetails.classList.toggle('hidden', !details.length);
    }
    const languageCounts = metrics.language_distribution || reviews.reduce((result, review) => {
        const language = String(review.language || 'Unknown');
        result[language] = (result[language] || 0) + 1;
        return result;
    }, {});
    const languageNames = Object.keys(languageCounts);
    setMetric('modal-quality-languages', languageNames.length ? languageNames.length : 'Not available');
    const languageBreakdown = document.getElementById('modal-language-breakdown');
    if (languageBreakdown) {
        languageBreakdown.replaceChildren();
        languageNames.forEach(language => {
            const badge = document.createElement('span');
            badge.className = 'px-2 py-1 rounded border border-emerald-500/20 text-emerald-300';
            badge.textContent = `${language}: ${languageCounts[language]}`;
            languageBreakdown.appendChild(badge);
        });
    }
    const qualityStatus = document.getElementById('modal-quality-status');
    if (qualityStatus) {
        const incomplete = Number(metrics.incomplete_count || 0);
        qualityStatus.textContent = !total ? 'Not evaluated' : incomplete ? `${incomplete} incomplete` : 'Complete analysis';
        qualityStatus.className = `text-xs font-semibold ${!total ? 'text-gray-400' : incomplete ? 'text-amber-300' : 'text-emerald-300'}`;
    }
};

const populateReportLanguageFilter = (reviews) => {
    const select = document.getElementById('modal-review-language');
    if (!select) return;
    const selected = select.value;
    select.replaceChildren(new Option('All languages', 'all'));
    [...new Set(reviews.map(review => String(review.language || 'Unknown')))].sort().forEach(language => {
        select.appendChild(new Option(language, language));
    });
    select.value = [...select.options].some(option => option.value === selected) ? selected : 'all';
};

const showResultsModal = (report) => {
    const modal = document.getElementById('results-modal');
    if (!modal) return false;
    const scanId = report.scan_id || report.scan_history_id || report.id || '';
    modal.dataset.scanId = scanId;
    const status = document.getElementById('modal-report-status');
    if (status) status.classList.add('hidden');
    document.getElementById('modal-report-content')?.classList.remove('hidden');

    // Product Info
    document.getElementById('modal-product-platform').textContent = (report.platform || 'UNKNOWN').toUpperCase();
    document.getElementById('modal-product-title').textContent = report.product_title || 'Product';
    document.getElementById('modal-product-id').textContent = `ID: ${report.external_id || 'N/A'}`;
    const scanDate = report.scan_date ? new Date(report.scan_date) : null;
    const validScanDate = scanDate && !Number.isNaN(scanDate.getTime());
    document.getElementById('modal-scan-meta').textContent = `Scan #${scanId || 'N/A'}${validScanDate ? ` • ${scanDate.toLocaleString()}` : ''}`;

    setReportProductImage(document.getElementById('modal-product-image'), report.image_url);

    const productLink = document.getElementById('modal-product-url');
    try {
        const productUrl = new URL(report.product_url);
        const allowed = productUrl.protocol === 'http:' || productUrl.protocol === 'https:';
        productLink.classList.toggle('hidden', !allowed);
        if (allowed) productLink.href = productUrl.href;
    } catch (_) {
        productLink.classList.add('hidden');
        productLink.removeAttribute('href');
    }
    const productRating = Number(report.product_rating);
    document.getElementById('modal-product-rating').textContent = Number.isFinite(productRating) && productRating > 0
        ? `${productRating.toFixed(1)} / 5.0`
        : 'Not available';

    // Trust Score
    const genuineEvidence = Number(report.genuine_count || 0);
    const suspiciousEvidence = Number(report.fake_count || 0);
    const trustDenominator = genuineEvidence + suspiciousEvidence;
    const trustScore = trustDenominator > 0
        ? (genuineEvidence / trustDenominator) * 100
        : null;
    const trustBanner = document.getElementById('modal-trust-banner');
    document.getElementById('modal-trust-score').textContent = trustScore === null ? 'N/A' : `${trustScore.toFixed(1)}%`;

    let verdictText = '';
    let bannerClass = 'bg-emerald-500/10 border-emerald-500/30';

    if (trustScore === null) {
        verdictText = 'No evaluated reviews are available for this scan.';
        bannerClass = 'bg-gray-500/10 border-gray-500/30';
    } else if (trustScore >= 80) {
        verdictText = '✓ Reviews appear genuine and trustworthy';
        bannerClass = 'bg-emerald-500/10 border-emerald-500/30';
    } else if (trustScore >= 60) {
        verdictText = '⚠ Moderate manipulation detected - review carefully';
        bannerClass = 'bg-amber-500/10 border-amber-500/30';
    } else {
        verdictText = '✗ High risk detected - exercise strong caution';
        bannerClass = 'bg-rose-500/10 border-rose-500/30';
    }

    document.getElementById('modal-trust-verdict').textContent = verdictText;
    trustBanner.className = `p-6 rounded-xl border-2 text-center space-y-2 ${bannerClass}`;

    // Fake vs Genuine
    const reviews = loadedReportReviews || [];
    const analyzedReviews = reviews.filter(reviewHasStoredAnalysis);
    const reportMetrics = report.metrics || {};
    renderReportDashboardMetrics(report, reviews, reportMetrics);
    populateReportLanguageFilter(reviews);

    // Strengths & Weaknesses
    const strengthsUl = document.getElementById('modal-strengths');
    const weaknessesUl = document.getElementById('modal-weaknesses');

    strengthsUl.innerHTML = '';
    const strengthsList = Array.isArray(report.summary_strengths) ? report.summary_strengths : [];
    strengthsList.forEach(s => {
        const li = document.createElement('li');
        li.className = 'flex items-start space-x-2 min-w-0';
        const bullet = document.createElement('span');
        bullet.className = 'text-emerald-400 mt-1 shrink-0';
        bullet.textContent = '•';
        const text = document.createElement('span');
        text.className = 'min-w-0 break-words';
        text.textContent = String(s);
        li.append(bullet, text);
        strengthsUl.appendChild(li);
    });

    weaknessesUl.innerHTML = '';
    const weaknessesList = Array.isArray(report.summary_weaknesses) ? report.summary_weaknesses : [];
    weaknessesList.forEach(w => {
        const li = document.createElement('li');
        li.className = 'flex items-start space-x-2 min-w-0';
        const bullet = document.createElement('span');
        bullet.className = 'text-amber-400 mt-1 shrink-0';
        bullet.textContent = '•';
        const text = document.createElement('span');
        text.className = 'min-w-0 break-words';
        text.textContent = String(w);
        li.append(bullet, text);
        weaknessesUl.appendChild(li);
    });

    // Risk Level
    const riskLevel = report.risk_level ? String(report.risk_level) : '';
    const riskMessage = riskLevel
        ? `Stored risk level: ${riskLevel}. Review the individual model classifications below.`
        : 'No risk assessment is available for this report.';
    document.getElementById('modal-risk-message').textContent = riskMessage;
    document.getElementById('modal-genuine-summary').textContent = report.genuine_summary || 'No AI summary is available for this report.';
    document.getElementById('modal-recommendation').textContent = report.summary_recommendation || 'No recommendation is available for this report.';

    // Flagged Reviews
    const flaggedReviewsContainer = document.getElementById('modal-flagged-reviews');
    flaggedReviewsContainer.innerHTML = '';

    const flaggedReviews = analyzedReviews.filter(review => getStoredReviewStatus(review).key === 'fake');

    if (flaggedReviews.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-lg text-xs text-emerald-300';
        empty.textContent = reviews.length ? 'No Potentially Fake Reviews Detected.' : 'No Reviews Available for Analysis';
        flaggedReviewsContainer.appendChild(empty);
    } else {
        flaggedReviews.forEach(review => {
            const div = document.createElement('div');
            div.className = 'p-3 bg-rose-500/10 border border-rose-500/30 text-rose-300 rounded-lg text-xs min-w-0';
            const label = document.createElement('div');
            label.className = 'font-semibold mb-1';
            label.textContent = 'Potentially Fake';
            const text = document.createElement('p');
            text.className = 'text-gray-300 whitespace-pre-wrap break-words';
            text.textContent = review.review_text || 'No review text stored.';
            div.append(label, text);
            flaggedReviewsContainer.appendChild(div);
        });
    }

    const filter = document.getElementById('modal-review-filter');
    const search = document.getElementById('modal-review-search');
    const sort = document.getElementById('modal-review-sort');
    if (filter) filter.value = 'all';
    if (search) search.value = '';
    if (sort) sort.value = 'sequence';
    reportReviewPage = 1;
    closeModalReviewDetail();
    renderAnalyzedReviews();

    // Show modal and lock background scrolling
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    setResultsModalScrollLock(true);
    const modalBody = document.getElementById('results-modal-body');
    if (modalBody) modalBody.scrollTop = 0;

    // Initialize icons
    if (typeof lucide !== 'undefined') {
        lucide.createIcons();
    }
    modal.setAttribute('aria-busy', 'false');
    return true;
};

let reportLoadSequence = 0;
let fullReportExportData = null;

const setFullReportExportData = (report) => {
    fullReportExportData = report;
    for (const id of ['report-export-pdf', 'report-export-excel']) {
        const button = document.getElementById(id);
        if (button) button.disabled = !report;
    }
};

const resetReportSynthesis = (loading = true) => {
    const badge = document.getElementById('report-rag-risk-badge');
    if (badge) {
        badge.textContent = loading ? 'REVIEW-SAMPLE RISK PENDING' : 'REVIEW-SAMPLE RISK UNAVAILABLE';
        badge.className = 'px-3 py-1 rounded-full text-xs font-bold border bg-white/5 text-gray-400 border-glassBorder';
    }
    const summary = document.getElementById('report-rag-summary-text');
    if (summary) summary.textContent = loading ? 'Loading grounded policy synthesis...' : 'Policy synthesis unavailable.';
    document.getElementById('report-rag-citations')?.replaceChildren();
};

const resetFullReport = (title, message, loading = false) => {
    setFullReportExportData(null);
    loadedReportReviews = [];
    const content = document.getElementById('report-content');
    content?.classList.add('hidden');

    for (const [id, value] of Object.entries({
        'report-title': title,
        'report-meta': message,
        'report-prod-title': '',
        'report-prod-platform': '',
        'report-prod-rating': '',
        'report-trust-score-pct': 'N/A',
        'report-risk-level': loading ? 'CALCULATING' : 'RISK UNAVAILABLE',
        'report-verdict': '',
        'report-quality': '',
        'report-genuine-summary': '',
        'report-ocr-details': ''
    })) {
        const element = document.getElementById(id);
        if (element) element.textContent = value;
    }
    content?.querySelectorAll('[id^="report-summary-"]').forEach(element => { element.textContent = ''; });
    for (const id of ['report-reviews-list', 'report-reviews-table-body', 'report-strengths', 'report-weaknesses']) {
        document.getElementById(id)?.replaceChildren();
    }
    const productLink = document.getElementById('report-prod-url');
    if (productLink) productLink.href = '#';
    setReportProductImage(document.getElementById('report-prod-img'), null);
    resetReportSynthesis(loading);
};

const loadReportData = async (scanId) => {
    const loadSequence = ++reportLoadSequence;
    resetFullReport('Loading report', 'Retrieving the selected audit report.', true);
    try {
        console.log("[EchoTrace] Loading report for scan ID:", scanId);
        // Use & since base already has ?route=
        const res = await EchoTraceAPI.get(`scan/report&scan_id=${encodeURIComponent(scanId)}`);
        if (loadSequence !== reportLoadSequence) return;
        console.log("[EchoTrace] Report response:", res);

        if (res?.success && res.report && typeof res.report === 'object' && !Array.isArray(res.report)) {
            renderReportView(res);
        } else {
            resetFullReport('Report Not Found', res?.error || 'The selected audit report is unavailable.');
        }
    } catch (e) {
        if (loadSequence !== reportLoadSequence) return;
        console.error("Failed to load report", e);
        resetFullReport('Report Unavailable', 'The selected report could not be loaded.');
    }
};

// Saved synthesis stays plain text. Normalize only the text used for claim detection.
const normalizeSynthesisClaim = (text) => text.normalize('NFKC')
    .replace(/&amp;/gi, '&')
    .replace(/&(nbsp|ensp|emsp|thinsp|ndash|mdash|hyphen|colon|lt|gt|percnt|zerowidthspace|zwnj|zwj|lrm|rlm|shy|wordjoiner|#x[0-9a-f]+|#[0-9]+);/gi, (_, entity) => {
        const key = entity.toLowerCase();
        if (key === 'lt') return '<';
        if (key === 'gt') return '>';
        if (key === 'percnt') return '%';
        if (!key.startsWith('#')) return ' ';
        const codePoint = key.startsWith('#x') ? parseInt(key.slice(2), 16) : Number(key.slice(1));
        return codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : ' ';
    })
    .replace(/<!--[\s\S]*?-->|<\/?(?:b|strong|i|em|u|s|span|mark|code|br|p|div)\b[^<>]*>/gi, ' ')
    .replace(/%/g, ' percent ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const formatSavedReportSynthesis = (text) => {
    const clauses = text.split(/([.!?](?=\s|$)|(?<!&[#a-z0-9]{1,32})[;:](?=\s|$)|[ \t]*[\u2013\u2014][ \t]*|[ \t]+-[ \t]+|\r?\n(?:[ \t]*\r?\n)+|,?[ \t]+(?:and|but|while|yet|although)[ \t]+|,[ \t]+)/i);
    const evidenceQualifier = /\bno (?:evidence|proof)(?: whatsoever)?(?: (?:was|were|has been|had been|could be) (?:found|identified|provided|presented|established|shown))?$/i;
    const uncertainVerb = /\b(?:cannot|can t|could not|couldn t|not|never|unable to) (?:say|claim|confirm|verify|prove|show|guarantee)$/i;
    // Keep punctuated badges and qualifiers with their claim. Other clauses
    // on either side of a separator are still checked independently.
    for (let index = 1; index < clauses.length - 1; index += 2) {
        if (!/^[ \t]*[;:,\u2013\u2014-][ \t]*$/.test(clauses[index])) continue;
        const before = normalizeSynthesisClaim(clauses[index - 1]);
        const after = normalizeSynthesisClaim(clauses[index + 1]);
        const splitBadge =
            (/\b(?:verified|confirmed|guaranteed|proven|certified)$/i.test(before) && /^authentic(?: product)?$/i.test(after)) ||
            (/\bauthenticity$/i.test(before) && /^(?:verified|confirmed|guaranteed|proven|certified)$/i.test(after));
        const splitQualifier = /^that\b/i.test(after) &&
            (evidenceQualifier.test(before) || uncertainVerb.test(before));
        if (splitBadge || splitQualifier) {
            clauses.splice(index - 1, 3, clauses.slice(index - 1, index + 2).join(''));
            index -= 2;
        }
    }

    for (let index = 0; index < clauses.length; index += 2) {
        const clause = clauses[index];
        const normalized = normalizeSynthesisClaim(clause);
        const unsupported = /\b(?:(?:verified|confirmed|guaranteed|proven|certified) (?:as )?authentic|(?:100 percent|completely|fully|undoubtedly) authentic|authenticity (?:is |was |has been )?(?:100 percent )?(?:verified|confirmed|guaranteed|proven|certified)|(?:guarantees?|proves?|certifies) (?:the |this )?(?:product )?authenticity)\b/i;
        const guaranteedGenuineProduct = /\b(?:product|item) (?:is|was) (?:verified|confirmed|guaranteed|proven|certified|100 percent) (?:as )?genuine\b/i;
        const claim = unsupported.exec(normalized) || guaranteedGenuineProduct.exec(normalized);
        if (!claim) continue;

        const beforeClaim = normalized.slice(0, claim.index).trimEnd();
        const afterClaim = normalized.slice(claim.index + claim[0].length).trimStart();
        const qualified = /\b(?:not|never|cannot|can t|couldn t|unable to|no proof|no guarantee|no evidence)(?: (?:say|claim|confirm|verify|prove|show|guarantee|of|that|the|this|product|item|is|was)){0,8}$/i;
        if (qualified.test(beforeClaim) || /^(?:is not|was not|cannot be)\b/i.test(afterClaim)) continue;

        // A "that" complement can have its own subject or a coordinated
        // "or that" alternative without leaving the uncertainty's scope.
        const dependentClause = /\bthat(?: (.+))?$/i.exec(beforeClaim);
        if (dependentClause) {
            // Look across a paired-dash aside only for a clause starting with "that".
            // Leave the aside and the surrounding clauses intact in the output.
            const afterPairedAside = dependentClause.index === 0 && index >= 4 &&
                /^[-\u2013\u2014]$/.test(clauses[index - 1].trim()) &&
                clauses[index - 3].trim() === clauses[index - 1].trim();
            const qualifier = afterPairedAside
                ? normalizeSynthesisClaim(clauses[index - 4])
                : beforeClaim.slice(0, dependentClause.index).trimEnd();
            const dependentSubject = (dependentClause[1] || '').split(/\bor that\b/i).at(-1).trim();
            const subjectAndVerb = /^(?:(?!(?:is|are|was|were|has|have|had|and|or|but)\b)[\p{L}\p{N}]+ ){1,8}(?:is|are|was|were)$/iu;
            if ((evidenceQualifier.test(qualifier) || uncertainVerb.test(qualifier)) &&
                (!dependentSubject || subjectAndVerb.test(dependentSubject))) continue;
        }

        const joinsPrevious = index > 0 && /^(?:[ \t,]*(?:and|but|while|yet|although)\b|,[ \t]*$)/i.test(clauses[index - 1]);
        const replacement = joinsPrevious
            ? 'the assessment covers only the submitted review sample'
            : 'The assessment covers only the submitted review sample';
        clauses[index] = clause.replace(/\S[\s\S]*\S|\S/, replacement);
    }
    return clauses.join('');
};

const parseReportCount = (value) => {
    const count = typeof value === 'string' && value.length && !/[^0-9]/.test(value) ? Number(value) : value;
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
};

const resolveReportRisk = (report) => {
    const reportGenuine = parseReportCount(report.genuine_count);
    const reportSuspicious = parseReportCount(report.fake_count);
    const qualifyingCount = reportGenuine + reportSuspicious;
    const countsAvailable = reportGenuine !== null && reportSuspicious !== null && Number.isSafeInteger(qualifyingCount);
    const trustScore = countsAvailable && qualifyingCount > 0 ? (reportGenuine / qualifyingCount) * 100 : null;

    let riskLevel = 'RISK UNAVAILABLE';
    let sampleRisk = 'REVIEW-SAMPLE RISK UNAVAILABLE';
    let riskTextColor = 'text-gray-400';
    let riskBadgeColors = 'bg-white/5 border-glassBorder';
    let verdictText = 'There are no reliable review counts for calculating a trust score for this sample.';
    if (trustScore === null && countsAvailable) {
        riskLevel = 'NOT EVALUATED';
        sampleRisk = 'INSUFFICIENT REVIEW EVIDENCE';
        verdictText = 'Not evaluated: uncertain reviews are excluded from the trust-score denominator.';
    } else if (trustScore !== null) {
        if (trustScore >= 80) {
            riskLevel = 'LOW RISK';
            sampleRisk = 'LOWER REVIEW-SAMPLE RISK';
            riskTextColor = 'text-emerald-400';
            riskBadgeColors = 'bg-emerald-500/10 border-emerald-500/30';
            verdictText = 'The analyzed review sample had relatively few model flags.';
        } else if (trustScore >= 50) {
            riskLevel = 'MEDIUM RISK';
            sampleRisk = 'MODERATE REVIEW-SAMPLE RISK';
            riskTextColor = 'text-amber-400';
            riskBadgeColors = 'bg-amber-500/10 border-amber-500/30';
            verdictText = 'Some reviews in the analyzed sample were flagged by the model.';
        } else {
            riskLevel = 'HIGH RISK';
            sampleRisk = 'HIGHER REVIEW-SAMPLE RISK';
            riskTextColor = 'text-rose-400';
            riskBadgeColors = 'bg-rose-500/10 border-rose-500/30';
            verdictText = 'A substantial portion of the analyzed review sample was flagged by the model.';
        }
    }
    let scoreLabel = trustScore === null ? 'N/A' : trustScore.toFixed(2) + '%';
    // Keep a score just below a cutoff visually below it after formatting.
    if (trustScore !== null && trustScore < 80 && scoreLabel === '80.00%') scoreLabel = '79.99%';
    if (trustScore !== null && trustScore < 50 && scoreLabel === '50.00%') scoreLabel = '49.99%';
    return {
        countsAvailable, reportGenuine, reportSuspicious, trustScore, scoreLabel,
        riskLevel, sampleRisk, riskTextColor, riskBadgeColors, verdictText
    };
};

const renderReportView = (data) => {
    resetReportSynthesis();
    try {
        const report = data.report;
        loadedReportReviews = Array.isArray(data.reviews) ? data.reviews : [];

        // Helper for safe element text/attr setting
        const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
        const setAttr = (id, attr, val) => { const el = document.getElementById(id); if (el) el[attr] = val; };

        // Set texts
        setText('report-title', report.product_title);
        setText('report-meta', `${(report.platform || '').toUpperCase()} | ID: ${report.external_id || ''}`);

        setText('report-prod-platform', report.platform);
        setText('report-prod-title', report.product_title);
        setText('report-prod-rating', `${parseFloat(report.product_rating || 0).toFixed(1)} / 5.0`);
        setReportProductImage(document.getElementById('report-prod-img'), report.image_url);
        setAttr('report-prod-url', 'href', report.product_url || '#');

        // Overall Quality Display
        const quality = report.overall_quality || 'Good';
        const qualityEl = document.getElementById('report-quality');
        if (qualityEl) {
            qualityEl.textContent = quality;
            qualityEl.className = `px-2 py-0.5 rounded text-[10px] font-extrabold uppercase ${quality === 'Excellent' ? 'bg-emerald-500/10 text-emerald-400' :
                    quality === 'Good' ? 'bg-sky-500/10 text-sky-400' :
                        quality === 'Average' ? 'bg-amber-500/10 text-amber-400' :
                            'bg-rose-500/10 text-rose-400'
                }`;
        }

        // Summary of Genuine Reviews Display
        setText('report-genuine-summary', report.genuine_summary || 'No summary available.');

        const {
            countsAvailable, reportGenuine, reportSuspicious, trustScore, scoreLabel,
            riskLevel, sampleRisk, riskTextColor, riskBadgeColors, verdictText
        } = resolveReportRisk(report);
        setText('report-trust-score-pct', scoreLabel);

        const riskEl = document.getElementById('report-risk-level');
        if (riskEl) {
            riskEl.textContent = riskLevel;
            riskEl.className = `text-[10px] ${riskTextColor} font-bold uppercase tracking-wider mt-1`;
        }
        setText('report-verdict', verdictText);

        const reportMetrics = data.metrics || {};
        const reportAnalyzed = Number(reportMetrics.analyzed_count ?? loadedReportReviews.filter(reviewHasStoredAnalysis).length);
        setText('report-summary-total', reportAnalyzed);
        setText('report-summary-confirmed', reportMetrics.confirmed_review_count ?? report.scan_metadata?.confirmed_review_count ?? reportAnalyzed);
        setText('report-summary-genuine', parseReportCount(reportMetrics.likely_genuine_count ?? report.genuine_count) ?? 'Not available');
        setText('report-summary-fake', parseReportCount(reportMetrics.potentially_fake_count ?? report.fake_count) ?? 'Not available');
        setText('report-summary-uncertain', parseReportCount(reportMetrics.uncertain_count ?? report.uncertain_count) ?? 'Not available');
        const reportCoverage = Number(reportMetrics.analysis_coverage_percent);
        setText('report-summary-coverage', Number.isFinite(reportCoverage) ? `${reportCoverage.toFixed(1)}%` : 'Not available');
        setText('report-summary-source', formatReportSource(report.review_source));
        const screenshotMetadata = report.scan_metadata || {};
        setText('report-trust-label', report.review_source === 'screenshot_ocr' ? 'Review-Sample Trust Score' : 'Product Trust Score');
        setText('report-summary-screenshots', screenshotMetadata.uploaded_screenshot_count != null ? screenshotMetadata.uploaded_screenshot_count : 'Not available');
        setText('report-summary-candidates', screenshotMetadata.ocr_candidate_count != null ? screenshotMetadata.ocr_candidate_count : 'Not available');
        setText('report-summary-duration', Number.isFinite(Number(report.duration_ms)) ? `${Number(report.duration_ms).toLocaleString()} ms` : 'Not recorded');
        const reportTimestamp = report.generated_at || report.scan_date;
        setText('report-summary-timestamp', reportTimestamp ? new Date(reportTimestamp).toLocaleString() : 'Not recorded');
        const ocrDetails = document.getElementById('modal-ocr-details');
        if (ocrDetails) {
            const warnings = Array.isArray(reportMetrics.ocr_warnings) ? reportMetrics.ocr_warnings : [];
            const limitations = Array.isArray(reportMetrics.limitations) ? reportMetrics.limitations : [];
            const lines = [...warnings.map(w => `OCR warning: ${w}`), ...limitations];
            ocrDetails.textContent = lines.join('\n');
            ocrDetails.classList.toggle('hidden', !lines.length);
            const reportOcrDetails = document.getElementById('report-ocr-details');
            if (reportOcrDetails) {
                reportOcrDetails.textContent = lines.join('\n');
                reportOcrDetails.classList.toggle('hidden', !lines.length);
            }
        }

        document.getElementById('report-content')?.classList.remove('hidden');
        const chartCanvas = document.getElementById('reportTrustChart');
        if (chartCanvas) {
            chartCanvas.hidden = typeof Chart === 'undefined';
            if (!chartCanvas.hidden) {
                try {
                    EchoTraceCharts.renderReportCharts(countsAvailable ? reportSuspicious : 0, countsAvailable ? reportGenuine : 0);
                } catch (error) {
                    chartCanvas.hidden = true;
                    console.warn('The report chart could not be displayed.', error);
                }
            }
        }

        // Render Strengths/Weaknesses safely
        const strengthsUl = document.getElementById('report-strengths');
        if (strengthsUl) {
            strengthsUl.innerHTML = '';
            const strengthsList = Array.isArray(report.summary_strengths) ? report.summary_strengths : [];
            strengthsList.forEach(s => {
                const li = document.createElement('li');
                li.textContent = s;
                strengthsUl.appendChild(li);
            });
        }

        const weaknessesUl = document.getElementById('report-weaknesses');
        if (weaknessesUl) {
            weaknessesUl.innerHTML = '';
            const weaknessesList = Array.isArray(report.summary_weaknesses) ? report.summary_weaknesses : [];
            weaknessesList.forEach(w => {
                const li = document.createElement('li');
                li.textContent = w;
                weaknessesUl.appendChild(li);
            });
        }

        // Render RAG Policy Grounding & Executive Synthesis Card
        const ragSynth = data.rag_synthesis || report.rag_synthesis || null;
        const ragSummaryTextEl = document.getElementById('report-rag-summary-text');
        const ragBadgeEl = document.getElementById('report-rag-risk-badge');
        const ragCitationsEl = document.getElementById('report-rag-citations');

        if (ragBadgeEl) {
            ragBadgeEl.textContent = sampleRisk;
            ragBadgeEl.className = `px-3 py-1 rounded-full text-xs font-bold border ${riskTextColor} ${riskBadgeColors}`;
        }

        if (ragSummaryTextEl) {
            const synthesis = ragSynth?.rag_executive_summary;
            if (typeof synthesis === 'string' && synthesis.trim()) {
                ragSummaryTextEl.textContent = formatSavedReportSynthesis(synthesis);

                const citations = ragSynth.policy_grounding_citations;
                if (ragCitationsEl && Array.isArray(citations) && citations.length) {
                    ragCitationsEl.innerHTML = '<span class="text-gray-400 text-xs font-semibold mr-2">Policy Citations:</span>';
                    citations.forEach(c => {
                        const tag = document.createElement('span');
                        tag.className = 'bg-emerald-500/10 text-emerald-300 text-[10px] font-semibold px-2.5 py-1 rounded-lg border border-emerald-500/20 flex items-center gap-1';
                        const icon = document.createElement('i');
                        icon.dataset.lucide = 'book-open';
                        icon.className = 'w-3 h-3 text-emerald-400';
                        const title = document.createElement('span');
                        title.textContent = String(c?.title || 'Untitled source');
                        tag.append(icon, title);
                        ragCitationsEl.appendChild(tag);
                    });
                }
            } else {
                ragSummaryTextEl.textContent = trustScore === null
                    ? (countsAvailable ? 'There is insufficient review evidence to calculate a trust score for this sample.' : verdictText)
                    : `The analyzed review sample for '${report.product_title}' has a trust score of ${scoreLabel}.`;
            }
        }

        // Populate reviews list
        populateReportReviews(loadedReportReviews);
        setFullReportExportData(countsAvailable ? { ...report, reviews: loadedReportReviews } : null);
    } catch (err) {
        resetFullReport('Report Unavailable', 'The selected report could not be displayed.');
        console.error('Failed to render report view:', err);
    }
};

const populateReportReviews = (reviews) => {
    const listContainer = document.getElementById('report-reviews-list');
    const tableBody = document.getElementById('report-reviews-table-body');

    listContainer.innerHTML = '';
    if (tableBody) tableBody.innerHTML = '';

    if (reviews.length === 0) {
        const emptyMsg = `<p class="text-xs text-gray-500 text-center py-8">No matching reviews found.</p>`;
        listContainer.innerHTML = emptyMsg;
        if (tableBody) tableBody.innerHTML = `<tr><td colspan="8" class="p-8 text-center text-gray-500">No matching reviews found.</td></tr>`;
        return;
    }

    // Helper function to generate star rating HTML
    const getStarHtml = (rating) => {
        let stars = '';
        for (let i = 1; i <= 5; i++) {
            stars += `<i data-lucide="star" class="w-3 h-3 inline ${i <= rating ? 'text-yellow-500 fill-current' : 'text-gray-600'}"></i>`;
        }
        return stars;
    };

    // Helper function to get classification color
    const getClassificationColor = (isFake) => {
        return isFake ? "bg-rose-500/10 text-rose-400" : "bg-emerald-500/10 text-emerald-400";
    };

    // Helper function to get risk color
    const getRiskColor = (riskLevel) => {
        if (riskLevel.includes('High')) return 'text-rose-400';
        if (riskLevel.includes('Medium')) return 'text-amber-400';
        return 'text-emerald-400';
    };

    // Helper function to get grammar color
    const getGrammarColor = (grammarVal) => {
        if (grammarVal < 50) return 'text-rose-400';
        if (grammarVal < 80) return 'text-amber-400';
        return 'text-emerald-400';
    };

    // Populate both desktop table and mobile cards
    reviews.forEach(r => {
        const isFake = parseInt(r.is_fake) === 1;
        const dateStr = r.review_date ? r.review_date : 'Unknown';
        const classification = r.classification || (isFake ? "Suspicious" : "Genuine");
        const reviewRiskLevel = r.risk_level || (isFake ? "Medium Risk" : "Low Risk");
        const grammarVal = parseFloat(r.grammar_score || 100);
        const confidence = parseFloat(r.confidence_score || 0).toFixed(1);
        const reviewText = r.review_text ? r.review_text.substring(0, 60) + '...' : 'N/A';
        const safeAuthor = escapeHtml(r.author || 'Anonymous');
        const safeDate = escapeHtml(dateStr);
        const safeFullText = escapeHtml(r.review_text || 'N/A');
        const safeReviewText = escapeHtml(reviewText);
        const safeClassification = escapeHtml(classification);
        const safeRiskLevel = escapeHtml(reviewRiskLevel);
        const safeReviewId = Number.isInteger(Number(r.id)) ? Number(r.id) : 0;

        // Desktop Table Row
        if (tableBody) {
            const tr = document.createElement('tr');
            tr.className = `hover:bg-glassBorder/10 transition-colors ${isFake ? 'bg-rose-500/5' : ''}`;
            tr.innerHTML = `
                <td class="p-4 font-medium text-gray-200">${safeAuthor}</td>
                <td class="p-4 text-gray-400 whitespace-nowrap">${safeDate}</td>
                <td class="p-4">
                    <div class="flex items-center space-x-0.5">
                        ${getStarHtml(r.rating)}
                    </div>
                </td>
                <td class="p-4 text-gray-300 max-w-xs truncate" title="${safeFullText}">${safeReviewText}</td>
                <td class="p-4">
                    <span class="px-2 py-1 rounded text-[9px] font-bold ${getClassificationColor(isFake)}">${safeClassification}</span>
                </td>
                <td class="p-4">
                    <span class="text-xs font-bold ${getRiskColor(reviewRiskLevel)}">${safeRiskLevel}</span>
                </td>
                <td class="p-4">
                    <span class="text-xs font-bold ${isFake ? 'text-rose-400' : 'text-emerald-400'}">${confidence}%</span>
                </td>
                <td class="p-4">
                    <span class="text-xs font-bold ${getGrammarColor(grammarVal)}">${grammarVal.toFixed(0)}%</span>
                </td>
            `;
            tableBody.appendChild(tr);
        }

        // Mobile Card
        const card = document.createElement('div');
        card.className = `p-4 rounded-xl border text-xs flex flex-col justify-between space-y-3 transition-all ${isFake
                ? 'bg-rose-500/10 border-rose-500/25'
                : 'bg-glassBorder/10 border-glassBorder hover:border-emeraldGreen/30'
            }`;

        // Reasons badge if fake
        let reasonBadges = '';
        if (isFake) {
            let reasons = [];
            try {
                if (typeof r.fake_reasons === 'string') {
                    reasons = JSON.parse(r.fake_reasons || '[]');
                } else if (Array.isArray(r.fake_reasons)) {
                    reasons = r.fake_reasons;
                }
            } catch (err) {
                reasons = r.fake_reasons ? [String(r.fake_reasons)] : [];
            }
            if (!Array.isArray(reasons)) reasons = [String(reasons)];
            reasons.slice(0, 2).forEach(reason => {
                reasonBadges += `<span class="bg-rose-500/20 text-rose-400 px-2 py-0.5 rounded text-[9px] font-semibold">${escapeHtml(reason)}</span>`;
            });
        }

        card.innerHTML = `
            <div class="space-y-2">
                <div class="flex justify-between items-start">
                    <div>
                        <span class="font-bold text-gray-200 block">${safeAuthor}</span>
                        <span class="text-gray-500 text-[10px]">${safeDate}</span>
                    </div>
                    <div class="flex items-center space-x-0.5">
                        ${getStarHtml(r.rating)}
                    </div>
                </div>
                <p class="text-gray-300 italic leading-relaxed line-clamp-2">"${safeFullText}"</p>
            </div>
            
            <div class="flex flex-wrap gap-2 items-center">
                <span class="px-2 py-1 rounded text-[9px] font-bold ${getClassificationColor(isFake)}">${safeClassification}</span>
                <span class="text-[9px] font-bold ${getRiskColor(reviewRiskLevel)}">${safeRiskLevel}</span>
                <span class="text-[9px] font-bold ${isFake ? 'text-rose-400' : 'text-emerald-400'}">Conf: ${confidence}%</span>
                <span class="text-[9px] font-bold ${getGrammarColor(grammarVal)}">Grammar: ${grammarVal.toFixed(0)}%</span>
                ${reasonBadges}
            </div>

            ${r.rag_explanation && r.rag_explanation.rag_explanation ? `
                <div class="p-2.5 rounded-lg bg-emerald-500/5 border border-emerald-500/20 text-[10px] text-emerald-300/90 leading-relaxed flex items-start space-x-2">
                    <i data-lucide="shield-alert" class="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5"></i>
                    <span><b>RAG:</b> ${escapeHtml(r.rag_explanation.rag_explanation.substring(0, 80))}...</span>
                </div>
            ` : ''}

            <div class="flex items-center justify-between pt-2 border-t border-glassBorder/40">
                <button onclick="reportReviewCorrection(${safeReviewId}, '${isFake ? 'genuine' : 'fake'}')" class="text-emerald-400 hover:text-emerald-300 font-semibold hover:underline text-[10px]">
                    Report Correction
                </button>
            </div>
        `;

        listContainer.appendChild(card);
    });

    if (window.lucide) lucide.createIcons();
};

const filterReportReviews = () => {
    const filter = document.getElementById('review-filter-label').value;
    let filtered = loadedReportReviews;

    if (filter === 'fake') {
        filtered = loadedReportReviews.filter(r => parseInt(r.is_fake) === 1);
    } else if (filter === 'genuine') {
        filtered = loadedReportReviews.filter(r => parseInt(r.is_fake) === 0);
    }

    populateReportReviews(filtered);
};

const reportReviewCorrection = async (reviewId, correctionLabel) => {
    const comment = prompt(`Explain why this review is ${correctionLabel}:`);
    if (comment === null) return; // user cancelled

    try {
        const res = await EchoTraceAPI.post('review/report', {
            review_id: reviewId,
            reported_label: correctionLabel,
            comments: comment
        });

        if (res.success) {
            alert(res.message);
        } else {
            alert(res.error);
        }
    } catch (e) {
        alert(e.message);
    }
};

const exportFullReport = (format) => exportReport(format, fullReportExportData);

const exportModalReport = (format) => {
    const scanId = document.getElementById('results-modal')?.dataset.scanId;
    const report = !loadingReportScanId && loadedReportData?.scan_id === scanId ? loadedReportData : null;
    return exportReport(format, report);
};

const exportReport = async (format, report) => {
    if (!report) {
        alert('No report data loaded to export.');
        return;
    }
    try {
        if (format === 'pdf') {
            const { countsAvailable, scoreLabel, riskLevel } = resolveReportRisk(report);
            if (!countsAvailable) {
                alert('The report has invalid review counts and cannot be exported as PDF.');
                return;
            }
            const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, character => ({
                '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
            })[character]);
            // Open a new window with minimal styling for printing
            const printWindow = window.open('', '_blank');
            const doc = printWindow.document;
            doc.write('<html><head><title>Report Export</title>');
            // Basic styles for PDF
            doc.write('<style>body{font-family:Arial,sans-serif;padding:20px;}h1{font-size:24px;margin-bottom:10px;}table{width:100%;border-collapse:collapse;}th,td{border:1px solid #ddd;padding:8px;text-align:left;}</style>');
            doc.write('</head><body>');
            doc.write(`<h1>${escapeHtml(report.product_title)}</h1>`);
            doc.write(`<p>Platform: ${escapeHtml(report.platform)}</p>`);
            doc.write(`<p>Trust Score: ${escapeHtml(scoreLabel)} (submitted review sample)</p>`);
            doc.write(`<p>Risk Level: ${escapeHtml(riskLevel)}</p>`);
            doc.write('<h2>Reviews</h2>');
            doc.write('<table><thead><tr><th>No.</th><th>Rating</th><th>Review Text</th><th>Classification</th><th>Confidence</th></tr></thead><tbody>');
            report.reviews.forEach((r, index) => {
                const classification = reviewHasStoredAnalysis(r) ? getStoredReviewStatus(r).label : 'Analysis Incomplete';
                const score = getValidFakeProbability(r);
                doc.write(`<tr><td>${index + 1}</td><td>${escapeHtml(r.rating ?? 'Not available')}</td><td>${escapeHtml(r.review_text)}</td><td>${escapeHtml(classification)}</td><td>${score === null ? 'Not provided' : `${score.toFixed(1)}% fake probability`}</td></tr>`);
            });
            doc.write('</tbody></table>');
            doc.write('</body></html>');
            doc.close();
            printWindow.focus();
            printWindow.print();
        } else if (format === 'excel') {
            // Generate CSV content
            const headers = ['No.', 'Rating', 'Review Text', 'Classification', 'Fake Probability', 'Analysis Details', 'Sentiment', 'Intent'];
            const rows = report.reviews.map((r, index) => {
                const classification = reviewHasStoredAnalysis(r) ? getStoredReviewStatus(r).label : 'Analysis Incomplete';
                const score = getValidFakeProbability(r);
                return [index + 1, r.rating ?? '', String(r.review_text || '').replace(/\n/g, ' '), classification, score === null ? '' : score, getStoredAnalysisDetails(r).join(' | '), r.sentiment || '', r.intent || ''];
            });
            const csvContent = [headers, ...rows].map(e => e.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
            const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.setAttribute('href', url);
            link.setAttribute('download', `${String(report.product_title || 'EchoTrace').replace(/\s+/g, '_')}_report.csv`);
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
        } else {
            alert('Unsupported export format.');
        }
    } catch (e) {
        console.error('Export error:', e);
        alert('Failed to export report.');
    }
};

// --- NOTIFICATION CENTER ---
let notificationItems = [];
let notificationPollingTimer = null;
let systemDataRefreshTimer = null;
let lastAdminDataRefreshAt = 0;
let notificationRequestActive = false;
let clearingNotifications = false;

const escapeNotificationText = (value) => String(value ?? '').replace(/[&<>'"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#039;', '"': '&quot;' })[character]);
const notificationIcon = (type) => type === 'fake_reviews_detected' ? 'shield-alert' : type === 'scan_completed' ? 'circle-check' : 'bell';

const updateNotificationBadge = (count) => {
    const badge = document.getElementById('notif-badge');
    if (!badge) return;
    badge.textContent = count > 9 ? '9+' : String(count);
    badge.classList.toggle('hidden', count < 1);
    if (count > 0) { badge.classList.add('animate-pulse'); setTimeout(() => badge.classList.remove('animate-pulse'), 800); }
};

const renderNotifications = () => {
    const list = document.getElementById('notif-list');
    if (!list) return;
    if (!notificationItems.length) { list.innerHTML = '<p class="text-xs text-gray-500 text-center py-5">No notifications yet</p>'; return; }
    list.innerHTML = notificationItems.map(item => {
        const unread = Number(item.is_read) === 0;
        const createdDate = item.created_at ? new Date(item.created_at) : null;
        const timestampLabel = createdDate && !Number.isNaN(createdDate.getTime()) ? createdDate.toLocaleString() : '';
        const action = item.scan_id ? `<button type="button" onclick="openNotificationReport(${Number(item.id)}, '${String(item.scan_id)}')" class="notification-report-action text-[11px] text-emerald-400 hover:text-emerald-300"><i data-lucide="external-link" class="h-3.5 w-3.5 shrink-0"></i><span>View Full Report</span></button>` : '';
        return `<article class="notification-item ${unread ? 'notification-item-unread' : ''} rounded-xl p-3 transition-colors">
            <div class="notification-item-row">
                <button type="button" onclick="readNotification(${Number(item.id)})" class="notification-read-btn">
                    <i data-lucide="${notificationIcon(item.type)}" class="mt-0.5 h-5 w-5 shrink-0 ${unread ? 'text-emerald-400' : 'text-cyan-400/70'}"></i>
                    <div class="min-w-0 flex-1 space-y-1">
                        <div class="flex items-start justify-between gap-2">
                            <p class="notification-title break-words text-xs font-semibold leading-snug">${escapeNotificationText(item.title || 'EchoTrace update')}</p>
                            ${unread ? '<span class="mt-1 h-2 w-2 shrink-0 rounded-full bg-emerald-400" aria-label="Unread"></span>' : ''}
                        </div>
                        <p class="notification-message break-words text-xs leading-relaxed">${escapeNotificationText(item.message)}</p>
                        ${timestampLabel ? `<p class="notification-timestamp break-words text-[11px] leading-4">${escapeNotificationText(timestampLabel)}</p>` : ''}
                    </div>
                </button>
                <button type="button" onclick="deleteNotification(${Number(item.id)})" aria-label="Delete notification" title="Delete notification" class="notification-delete-btn text-gray-400 hover:text-rose-300">
                    <i data-lucide="x" class="h-4 w-4"></i>
                </button>
            </div>${action}</article>`;
    }).join('');
    if (window.lucide) lucide.createIcons();
};

const loadNotifications = async (forceList = false) => {
    if (!EchoTraceAuth.isAuthenticated() || notificationRequestActive) return;
    const dropdownOpen = !document.getElementById('notif-dropdown')?.classList.contains('hidden');
    if (!forceList && !dropdownOpen) {
        try { const data = await EchoTraceAPI.get('notifications/unread-count'); if (data.success) updateNotificationBadge(data.unread_count || 0); } catch (_) { }
        return;
    }
    notificationRequestActive = true;
    const list = document.getElementById('notif-list'); if (list && !notificationItems.length) list.innerHTML = '<p class="text-xs text-gray-500 text-center py-5">Loading notifications…</p>';
    try { const data = await EchoTraceAPI.get('notifications&limit=20'); if (!data.success) throw new Error(data.error); notificationItems = data.notifications || []; updateNotificationBadge(data.unread_count || 0); renderNotifications(); }
    catch (error) { if (list) list.innerHTML = `<p class="text-xs text-rose-300 text-center py-5">${escapeNotificationText(error.message || 'Unable to load notifications.')}</p>`; }
    finally { notificationRequestActive = false; }
};

const closeNotificationsDropdown = () => {
    const dropdown = document.getElementById('notif-dropdown');
    const bellBtn = document.getElementById('notif-bell-btn');
    if (dropdown) dropdown.classList.add('hidden');
    if (bellBtn) bellBtn.setAttribute('aria-expanded', 'false');
};

const toggleNotifications = () => {
    const dropdown = document.getElementById('notif-dropdown');
    const bellBtn = document.getElementById('notif-bell-btn');
    if (!dropdown) return;
    const willOpen = dropdown.classList.contains('hidden');
    dropdown.classList.toggle('hidden', !willOpen);
    if (bellBtn) bellBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) loadNotifications(true);
};
const readNotification = async (id) => { const item = notificationItems.find(n => Number(n.id) === Number(id)); if (!item || Number(item.is_read)) return; try { await EchoTraceAPI.patch('notifications/read', { id }); item.is_read = 1; item.read_at = new Date().toISOString(); updateNotificationBadge(notificationItems.filter(n => Number(n.is_read) === 0).length); renderNotifications(); } catch (error) { showNotification(error.message || 'Could not mark notification as read.', 'error'); } };
const openNotificationReport = async (id, scanId) => { closeNotificationsDropdown(); await readNotification(id); openDashboardFullReport(scanId); };
const clearNotifs = async () => { try { await EchoTraceAPI.patch('notifications/read-all', {}); notificationItems.forEach(n => n.is_read = 1); updateNotificationBadge(0); renderNotifications(); showNotification('Notifications marked as read.', 'success'); } catch (error) { showNotification(error.message || 'Could not update notifications.', 'error'); } };
const deleteNotification = async (id) => { try { await EchoTraceAPI.delete('notifications/delete', { id }); notificationItems = notificationItems.filter(n => Number(n.id) !== Number(id)); updateNotificationBadge(notificationItems.filter(n => Number(n.is_read) === 0).length); renderNotifications(); } catch (error) { showNotification(error.message || 'Could not delete notification.', 'error'); } };
const clearAllNotifs = () => { document.getElementById('notifications-clear-modal')?.classList.replace('hidden', 'flex'); if (window.lucide) lucide.createIcons(); };
const closeClearNotificationsModal = () => { if (!clearingNotifications) document.getElementById('notifications-clear-modal')?.classList.replace('flex', 'hidden'); };
const confirmClearAllNotifs = async () => { if (clearingNotifications) return; clearingNotifications = true; const confirm = document.getElementById('notifications-clear-confirm'); const status = document.getElementById('notifications-clear-status'); confirm.disabled = true; confirm.textContent = 'Clearing…'; status.className = 'mt-3 text-sm text-sky-300'; status.textContent = 'Deleting notifications…'; try { const data = await EchoTraceAPI.delete('notifications/clear'); notificationItems = []; updateNotificationBadge(0); renderNotifications(); clearingNotifications = false; closeClearNotificationsModal(); showNotification(`${data.deleted_count || 0} notifications cleared.`, 'success'); } catch (error) { status.className = 'mt-3 text-sm text-rose-300'; status.textContent = error.message || 'Unable to clear notifications.'; } finally { clearingNotifications = false; confirm.disabled = false; confirm.textContent = 'Clear notifications'; } };

const startNotificationPolling = () => {
    if (notificationPollingTimer) return;
    loadNotifications(false);
    notificationPollingTimer = setInterval(() => {
        if (!document.hidden && EchoTraceAuth.isAuthenticated()) loadNotifications(false);
    }, 15000);
};

const stopNotificationPolling = () => {
    if (!notificationPollingTimer) return;
    clearInterval(notificationPollingTimer);
    notificationPollingTimer = null;
};

const refreshVisibleSystemData = (force = false) => {
    if (document.hidden || !EchoTraceAuth.isAuthenticated()) return;
    const page = (window.location.hash.substring(1) || 'landing').split('?')[0];
    if (page === 'dashboard') {
        loadDashboardData();
    } else if (page === 'audit-history') {
        refreshAuditHistoryIfVisible();
    } else if (page === 'admin') {
        const now = Date.now();
        if (!force && now - lastAdminDataRefreshAt < 60000) return;
        lastAdminDataRefreshAt = now;
        if (activeAdminTab === 'dashboard') {
            loadAdminDashboard();
            loadAdminScanAnalytics();
        } else if (activeAdminTab === 'reports') {
            loadAdminScanReportsTable(adminScanState.page || 1);
        }
    }
};

const startSystemDataPolling = () => {
    if (systemDataRefreshTimer) return;
    systemDataRefreshTimer = setInterval(() => refreshVisibleSystemData(), 30000);
};

const stopSystemDataPolling = () => {
    if (!systemDataRefreshTimer) return;
    clearInterval(systemDataRefreshTimer);
    systemDataRefreshTimer = null;
};

// --- ADMINISTRATOR PANEL ACTIONS ---

let activeAdminTab = 'dashboard';
let adminAnalyticsCharts = {};
const switchAdminTab = (tabName) => {
    if (tabName === 'billing' && (!EchoTraceAuth.isAuthenticated() || !EchoTraceAuth.isAdmin())) return;
    if (tabName !== 'billing') EchoTraceAdminBilling.leave();

    // Hide all tab content panels
    document.querySelectorAll('.admin-tab-content').forEach(el => el.classList.add('hidden'));

    // Show the requested tab content (guard against null)
    const contentEl = document.getElementById(`admin-tab-${tabName}`);
    if (contentEl) {
        contentEl.classList.remove('hidden');
    } else {
        console.warn(`[switchAdminTab] No content div found for tab: ${tabName}`);
    }

    document.querySelectorAll('#view-admin [role="tab"]').forEach(btn => {
        const selected = btn.id === `tab-${tabName}-btn`;
        btn.setAttribute('aria-selected', String(selected));
        for (const token of ['border-emeraldGreen', 'text-white', 'font-semibold']) btn.classList.toggle(token, selected);
        for (const token of ['border-transparent', 'text-gray-400', 'hover:text-white']) btn.classList.toggle(token, !selected);
    });

    // Load tab-specific data
    if (tabName === 'reports') {
        loadAdminScanReportsModule();
    }

    activeAdminTab = tabName;
    if (tabName === 'billing') EchoTraceAdminBilling.open();
};

const loadAdminDashboard = async () => {
    try {
        const res = await EchoTraceAPI.get('admin/dashboard');
        if (res && res.success) {
            const s = res.dashboard || {};
            const setEl = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
            setEl('admin-stat-users', s.total_users ?? '--');
            setEl('admin-stat-fake-analytics', s.fake_reviews ?? '--');
            setEl('admin-stat-user-growth', s.active_users ?? '--');
            setEl('admin-stat-product-analytics', s.total_products ?? '--');
            renderAdminModelEvaluation(res.model_evaluation);
        }
    } catch (e) {
        console.warn('[loadAdminDashboard] Could not load dashboard stats:', e.message);
        // Non-fatal — UI shows placeholders
    }
};

const renderAdminModelEvaluation = (evaluation) => {
    const accuracyEl = document.getElementById('admin-stat-ai-accuracy');
    const performanceEl = document.getElementById('admin-model-performance');
    const rawAccuracy = evaluation?.test_accuracy;
    const testSamples = evaluation?.test_samples ?? evaluation?.test_size ?? null;
    const formatted = formatModelAccuracy(rawAccuracy, testSamples, evaluation?.status);
    const isEvaluated = formatted !== 'Not Available';

    if (accuracyEl) accuracyEl.textContent = formatted;
    if (!performanceEl) return;

    performanceEl.replaceChildren();
    if (!isEvaluated) {
        performanceEl.textContent = 'Not Available. No valid held-out test metrics are saved for the current model.';
        return;
    }

    const evaluatedDate = evaluation.evaluated_at ? new Date(evaluation.evaluated_at) : null;
    const evaluatedLabel = evaluatedDate && !Number.isNaN(evaluatedDate.getTime())
        ? evaluatedDate.toLocaleString() : 'Unknown';
    const scope = evaluation.dataset_scope === 'synthetic_labeled_data'
        ? 'Labeled synthetic held-out data' : 'Labeled held-out data';
    const validation = evaluation.validation_accuracy == null
        ? `${evaluation.validation_size ?? 'Unknown'} samples; used for threshold selection (accuracy not stored for this run)`
        : `${formatModelAccuracy(evaluation.validation_accuracy, evaluation.validation_size)} on ${evaluation.validation_size ?? 'unknown'} tuning samples`;

    const rows = [
        ['Held-out test accuracy', formatted],
        ['Model version', evaluation.model_version || 'Unknown'],
        ['Evaluated', evaluatedLabel],
        ['Test set', `${evaluation.test_size ?? evaluation.test_samples ?? 'Unknown'} samples · ${scope}`],
        ['Validation', validation],
        ['Split protection', evaluation.split_strategy === 'group_aware' ? 'Group-aware; duplicate families kept together' : (evaluation.split_strategy || 'Unknown')]
    ];
    const list = document.createElement('dl');
    list.className = 'space-y-2';
    rows.forEach(([label, value]) => {
        const row = document.createElement('div');
        row.className = 'flex flex-wrap justify-between gap-2 border-b border-white/5 pb-2';
        const term = document.createElement('dt');
        term.className = 'text-gray-500';
        term.textContent = label;
        const description = document.createElement('dd');
        description.className = 'text-gray-200 text-right';
        description.textContent = value;
        row.append(term, description);
        list.appendChild(row);
    });
    performanceEl.appendChild(list);
};

const loadAdminAnalytics = async () => {
    const status = document.getElementById('admin-analytics-status');
    const days = document.getElementById('admin-analytics-range')?.value || '30';
    if (status) status.textContent = 'Loading actual scan analytics…';
    try {
        const data = await EchoTraceAPI.get(`admin/analytics&days=${encodeURIComponent(days)}`);
        if (!data.success) throw new Error(data.error || 'Analytics could not be loaded.');
        const s = data.summary || {};
        const setEl = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
        setEl('admin-stat-users', s.total_users ?? '—');
        setEl('admin-stat-fake-analytics', `${s.fake_reviews ?? 0}${s.fake_rate == null ? '' : ` (${s.fake_rate}%)`}`);
        setEl('admin-stat-user-growth', s.new_users ?? 0);
        setEl('admin-stat-product-analytics', (data.products || []).length);
        renderAdminModelEvaluation(data.model_evaluation);
        if (status) status.textContent = `${data.range.start} to ${data.range.end} · ${s.scans || 0} completed scans · ${s.analyzed_reviews || 0} analyzed reviews`;
        const render = (key, id, config) => { if (adminAnalyticsCharts[key]) adminAnalyticsCharts[key].destroy(); const canvas = document.getElementById(id); if (canvas && window.Chart) adminAnalyticsCharts[key] = new Chart(canvas, config); };
        const trend = data.trend || [];
        const darkScales = { x: { ticks: { color: '#9ca3af' }, grid: { color: 'rgba(255,255,255,.05)' } }, y: { beginAtZero: true, ticks: { color: '#9ca3af' }, grid: { color: 'rgba(255,255,255,.05)' } } };
        render('trend', 'admin-analytics-trend', { type: 'line', data: { labels: trend.map(x => new Date(x.date).toLocaleDateString()), datasets: [{ label: 'Analyzed', data: trend.map(x => Number(x.fake_reviews) + Number(x.genuine_reviews)), borderColor: '#38bdf8', tension: .35 }, { label: 'Potentially fake', data: trend.map(x => x.fake_reviews), borderColor: '#fb7185', tension: .35 }, { label: 'Likely genuine', data: trend.map(x => x.genuine_reviews), borderColor: '#34d399', tension: .35 }] }, options: { responsive: true, maintainAspectRatio: false, scales: darkScales, plugins: { legend: { labels: { color: '#cbd5e1' } } } } });
        render('distribution', 'admin-analytics-distribution', { type: 'doughnut', data: { labels: (data.distribution || []).map(x => x.label), datasets: [{ data: (data.distribution || []).map(x => x.value), backgroundColor: ['#fb7185', '#34d399'], borderWidth: 0 }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { color: '#cbd5e1' } } }, cutout: '65%' } });
        render('products', 'admin-analytics-products', { type: 'bar', data: { labels: (data.products || []).map(x => String(x.title || 'Product').slice(0, 24)), datasets: [{ label: 'Potentially fake predictions', data: (data.products || []).map(x => x.fake_reviews), backgroundColor: '#fb7185', borderRadius: 6 }] }, options: { indexAxis: 'y', responsive: true, maintainAspectRatio: false, scales: darkScales, plugins: { legend: { display: false } } } });
    } catch (error) { if (status) status.textContent = error.message || 'Unable to load analytics.'; }
};

const loadAdminScanAnalytics = async () => {
    const status = document.getElementById('admin-analytics-status');
    const period = document.getElementById('admin-analytics-range')?.value || '30';
    
    if (status) status.textContent = 'Loading analytics…';
    
    try {
        // Call the new admin/scan-analytics endpoint
        const data = await EchoTraceAPI.get(`admin/scan-analytics&period=${encodeURIComponent(period)}`);
        
        if (!data.success) throw new Error(data.error || 'Analytics could not be loaded.');
        
        const summary = data.summary || {};
        const setCard = (id, value, defaultValue = '—') => {
            const el = document.getElementById(id);
            if (el) el.textContent = value !== null && value !== undefined ? value : defaultValue;
        };
        
        // Update Analytics Summary Cards
        setCard('card-total-scans', summary.total_scans || 0);
        setCard('card-total-reviews', summary.total_reviews || 0);
        setCard('card-total-genuine', summary.total_genuine || 0);
        setCard('card-total-suspicious', summary.total_suspicious || 0);
        setCard('card-total-uncertain', summary.total_uncertain || 0);
        setCard('card-avg-trust', (summary.avg_trust_score || 0) + '%');
        setCard('card-successful-scans', summary.successful_scans || 0);
        setCard('card-failed-scans', summary.failed_scans || 0);
        
        if (status) status.textContent = `Period: ${period} days · Scans: ${summary.total_scans || 0} · Reviews: ${summary.total_reviews || 0}`;
        
        // Render Charts using Chart.js
        const destroyChart = (key) => {
            if (adminAnalyticsCharts[key]) {
                adminAnalyticsCharts[key].destroy();
                delete adminAnalyticsCharts[key];
            }
        };
        
        const renderChart = (key, canvasId, config) => {
            destroyChart(key);
            const canvas = document.getElementById(canvasId);
            if (canvas && window.Chart) {
                adminAnalyticsCharts[key] = new Chart(canvas, config);
            }
        };
        
        const darkScales = {
            x: { ticks: { color: '#9ca3af' }, grid: { color: 'rgba(255,255,255,.05)' } },
            y: { beginAtZero: true, ticks: { color: '#9ca3af' }, grid: { color: 'rgba(255,255,255,.05)' } }
        };
        
        // Chart 1: Scan Activity Trend (Line Chart)
        const activityTrend = data.activity_trend || [];
        renderChart('scan-activity', 'chart-scan-activity', {
            type: 'line',
            data: {
                labels: activityTrend.map(x => new Date(x.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })),
                datasets: [
                    {
                        label: 'Total Scans',
                        data: activityTrend.map(x => Number(x.scans || 0)),
                        borderColor: '#38bdf8',
                        backgroundColor: 'rgba(56, 189, 248, 0.1)',
                        tension: 0.4,
                        fill: true
                    },
                    {
                        label: 'Avg Trust Score',
                        data: activityTrend.map(x => (Number(x.avg_trust || 0) / 100 * 10).toFixed(1)),
                        borderColor: '#34d399',
                        backgroundColor: 'rgba(52, 211, 153, 0.1)',
                        tension: 0.4,
                        fill: true,
                        yAxisID: 'y1'
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    ...darkScales,
                    y1: {
                        type: 'linear',
                        display: true,
                        position: 'right',
                        beginAtZero: true,
                        ticks: { color: '#9ca3af' },
                        grid: { display: false }
                    }
                },
                plugins: {
                    legend: { labels: { color: '#cbd5e1' } }
                }
            }
        });
        
        // Chart 2: AI Classification Distribution (Doughnut Chart)
        renderChart('classification', 'chart-classification', {
            type: 'doughnut',
            data: {
                labels: ['Genuine', 'Suspicious', 'Uncertain'],
                datasets: [{
                    data: [
                        summary.total_genuine || 0,
                        summary.total_suspicious || 0,
                        summary.total_uncertain || 0
                    ],
                    backgroundColor: ['#34d399', '#fb7185', '#fbbf24'],
                    borderWidth: 0
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { position: 'bottom', labels: { color: '#cbd5e1' } }
                },
                cutout: '65%'
            }
        });
        
        // Chart 3: Marketplace Distribution (Bar Chart)
        const platformDist = data.platform_distribution || [];
        renderChart('marketplace', 'chart-marketplace', {
            type: 'bar',
            data: {
                labels: platformDist.map(x => (x.platform || 'unknown').toUpperCase()),
                datasets: [{
                    label: 'Scan Count',
                    data: platformDist.map(x => Number(x.count || 0)),
                    backgroundColor: '#38bdf8',
                    borderRadius: 6
                }]
            },
            options: {
                indexAxis: 'y',
                responsive: true,
                maintainAspectRatio: false,
                scales: darkScales,
                plugins: { legend: { display: false } }
            }
        });
        
        // Chart 4: Trust Score Trend (Line Chart)
        renderChart('trust-score', 'chart-trust-score', {
            type: 'line',
            data: {
                labels: activityTrend.map(x => new Date(x.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })),
                datasets: [{
                    label: 'Trust Score (%)',
                    data: activityTrend.map(x => Number(x.avg_trust || 0)),
                    borderColor: '#8b5cf6',
                    backgroundColor: 'rgba(139, 92, 246, 0.1)',
                    tension: 0.4,
                    fill: true,
                    pointRadius: 4,
                    pointBackgroundColor: '#8b5cf6'
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    ...darkScales,
                    y: { beginAtZero: true, min: 0, max: 100 }
                },
                plugins: {
                    legend: { labels: { color: '#cbd5e1' } }
                }
            }
        });
        
    } catch (error) {
        if (status) status.textContent = `Error: ${error.message || 'Unable to load analytics.'}`;
        console.error('[loadAdminScanAnalytics]', error);
    }
};

const loadAdminScanReportsModule = async () => {
    const period = document.getElementById('admin-reports-period')?.value || '30';
    
    try {
        // Fetch analytics data for Reports tab
        const data = await EchoTraceAPI.get(`admin/scan-analytics&period=${encodeURIComponent(period)}`);
        
        if (!data.success) throw new Error(data.error || 'Reports could not be loaded.');
        
        const summary = data.summary || {};
        const setCard = (id, value, defaultValue = '—') => {
            const el = document.getElementById(id);
            if (el) el.textContent = value !== null && value !== undefined ? value : defaultValue;
        };
        
        // Update Analytics Summary Cards in Reports tab
        setCard('asr-stat-scans', summary.total_scans || 0);
        setCard('asr-stat-reviews', summary.total_reviews || 0);
        setCard('asr-stat-genuine', summary.total_genuine || 0);
        setCard('asr-stat-suspicious', summary.total_suspicious || 0);
        setCard('asr-stat-uncertain', summary.total_uncertain || 0);
        setCard('asr-stat-trust', (summary.avg_trust_score || 0) + '%');
        setCard('asr-stat-success', summary.successful_scans || 0);
        setCard('asr-stat-failed', summary.failed_scans || 0);
        
        // Render Charts using Chart.js for Reports tab
        const destroyChart = (key) => {
            if (adminAnalyticsCharts[key]) {
                adminAnalyticsCharts[key].destroy();
                delete adminAnalyticsCharts[key];
            }
        };
        
        const renderChart = (key, canvasId, config) => {
            destroyChart(key);
            const canvas = document.getElementById(canvasId);
            if (canvas && window.Chart) {
                adminAnalyticsCharts[key] = new Chart(canvas, config);
            }
        };
        
        const darkScales = {
            x: { ticks: { color: '#9ca3af' }, grid: { color: 'rgba(255,255,255,.05)' } },
            y: { beginAtZero: true, ticks: { color: '#9ca3af' }, grid: { color: 'rgba(255,255,255,.05)' } }
        };
        
        // Chart 1: Scan Activity Trend (Line Chart)
        const activityTrend = data.activity_trend || [];
        renderChart('admin-scan-activity', 'chart-admin-scan-activity', {
            type: 'line',
            data: {
                labels: activityTrend.map(x => new Date(x.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })),
                datasets: [
                    {
                        label: 'Total Scans',
                        data: activityTrend.map(x => Number(x.scans || 0)),
                        borderColor: '#38bdf8',
                        backgroundColor: 'rgba(56, 189, 248, 0.1)',
                        tension: 0.4,
                        fill: true
                    },
                    {
                        label: 'Avg Trust Score',
                        data: activityTrend.map(x => (Number(x.avg_trust || 0) / 100 * 10).toFixed(1)),
                        borderColor: '#34d399',
                        backgroundColor: 'rgba(52, 211, 153, 0.1)',
                        tension: 0.4,
                        fill: true,
                        yAxisID: 'y1'
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    ...darkScales,
                    y1: {
                        type: 'linear',
                        display: true,
                        position: 'right',
                        beginAtZero: true,
                        ticks: { color: '#9ca3af' },
                        grid: { display: false }
                    }
                },
                plugins: {
                    legend: { labels: { color: '#cbd5e1' } }
                }
            }
        });
        
        // Chart 2: AI Classification Distribution (Doughnut Chart)
        renderChart('admin-classification-dist', 'chart-admin-classification-dist', {
            type: 'doughnut',
            data: {
                labels: ['Genuine', 'Suspicious', 'Uncertain'],
                datasets: [{
                    data: [
                        summary.total_genuine || 0,
                        summary.total_suspicious || 0,
                        summary.total_uncertain || 0
                    ],
                    backgroundColor: ['#34d399', '#fb7185', '#fbbf24'],
                    borderWidth: 0
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { position: 'bottom', labels: { color: '#cbd5e1' } }
                },
                cutout: '65%'
            }
        });
        
        // Chart 3: Marketplace Distribution (Bar Chart)
        const platformDist = data.platform_distribution || [];
        renderChart('admin-marketplace-dist', 'chart-admin-marketplace-dist', {
            type: 'bar',
            data: {
                labels: platformDist.map(x => (x.platform || 'unknown').toUpperCase()),
                datasets: [{
                    label: 'Scan Count',
                    data: platformDist.map(x => Number(x.count || 0)),
                    backgroundColor: '#38bdf8',
                    borderRadius: 6
                }]
            },
            options: {
                indexAxis: 'y',
                responsive: true,
                maintainAspectRatio: false,
                scales: darkScales,
                plugins: { legend: { display: false } }
            }
        });
        
        // Chart 4: Trust Score Trend (Line Chart)
        renderChart('admin-trust-trend', 'chart-admin-trust-trend', {
            type: 'line',
            data: {
                labels: activityTrend.map(x => new Date(x.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })),
                datasets: [{
                    label: 'Trust Score (%)',
                    data: activityTrend.map(x => Number(x.avg_trust || 0)),
                    borderColor: '#8b5cf6',
                    backgroundColor: 'rgba(139, 92, 246, 0.1)',
                    tension: 0.4,
                    fill: true,
                    pointRadius: 4,
                    pointBackgroundColor: '#8b5cf6'
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    ...darkScales,
                    y: { beginAtZero: true, min: 0, max: 100 }
                },
                plugins: {
                    legend: { labels: { color: '#cbd5e1' } }
                }
            }
        });
        
    } catch (error) {
        console.error('[loadAdminScanReportsModule]', error);
    }

    // Always load the table (even if analytics failed)
    loadAdminScanReportsTable(1);
};

// ─── Admin Scan Reports Table ────────────────────────────────────────────────

let _asrReqSeq = 0;
let _asrDebounceTimer = null;

const adminScanState = {
    page: 1,
    limit: 20,
    sort: 'scan_date',
    order: 'desc',
    search: '',
    platform: 'all',
    source: 'all',
    risk_level: 'all',
    totalPages: 1
};

function _asrReadFilters() {
    adminScanState.search    = document.getElementById('asr-filter-search')?.value.trim()   || '';
    adminScanState.platform  = document.getElementById('asr-filter-platform')?.value        || 'all';
    adminScanState.source    = document.getElementById('asr-filter-source')?.value          || 'all';
    adminScanState.risk_level = document.getElementById('asr-filter-risk')?.value           || 'all';
}

function debounceAdminScanSearch() {
    clearTimeout(_asrDebounceTimer);
    _asrDebounceTimer = setTimeout(() => loadAdminScanReportsTable(1), 400);
}

async function loadAdminScanReportsTable(page = 1) {
    _asrReadFilters();
    adminScanState.page = page;

    const tbody    = document.getElementById('asr-table-body');
    const countEl  = document.getElementById('asr-table-count');
    const infoEl   = document.getElementById('asr-pagination-info');
    const ctrlsEl  = document.getElementById('asr-pagination-controls');

    if (!tbody) return;

    // Loading state
    tbody.innerHTML = `<tr><td colspan="13" class="p-8 text-center text-gray-400">
        <svg class="animate-spin w-5 h-5 mx-auto mb-2 text-cyan-400" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
          <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
          <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z"></path>
        </svg>Loading scan reports…</td></tr>`;

    const seq = ++_asrReqSeq;

    // Build query string — backend uses &param=value after route
    const qs = [
        `page=${page}`,
        `limit=${adminScanState.limit}`,
        `sort=${encodeURIComponent(adminScanState.sort)}`,
        `order=${encodeURIComponent(adminScanState.order)}`,
    ];
    if (adminScanState.search)                        qs.push(`search=${encodeURIComponent(adminScanState.search)}`);
    if (adminScanState.platform  !== 'all')           qs.push(`platform=${encodeURIComponent(adminScanState.platform)}`);
    if (adminScanState.source    !== 'all')           qs.push(`source=${encodeURIComponent(adminScanState.source)}`);
    if (adminScanState.risk_level !== 'all')          qs.push(`risk_level=${encodeURIComponent(adminScanState.risk_level)}`);

    // Period filter from the period dropdown (if present)
    const period = document.getElementById('admin-reports-period')?.value;
    if (period && period !== 'all') qs.push(`period=${encodeURIComponent(period)}`);

    try {
        const resp = await EchoTraceAPI.get(`admin/scan-reports&${qs.join('&')}`);
        if (seq !== _asrReqSeq) return; // stale response

        if (!resp || !resp.success) throw new Error(resp?.error || 'Request failed');

        const reports    = resp.reports    || [];
        const pagination = resp.pagination || { page: 1, total_pages: 1, total_records: 0, limit: 20 };
        adminScanState.totalPages = pagination.total_pages || 1;

        // Update count label
        if (countEl) countEl.textContent = `${pagination.total_records} record${pagination.total_records !== 1 ? 's' : ''}`;
        if (infoEl)  infoEl.textContent  = `Showing page ${pagination.page} of ${pagination.total_pages} (${pagination.total_records} total)`;

        // Render rows
        if (reports.length === 0) {
            tbody.innerHTML = `<tr><td colspan="13" class="p-8 text-center text-gray-500">No scan reports match the current filters.</td></tr>`;
        } else {
            tbody.innerHTML = '';
            reports.forEach(r => {
                const rawTrust = r.trust_score;
                const trustVal = (rawTrust !== null && rawTrust !== '' && rawTrust !== undefined)
                    ? parseFloat(rawTrust)
                    : null;
                const trustDisplay = trustVal !== null && !isNaN(trustVal)
                    ? `${trustVal.toFixed(1)}%`
                    : '<span class="text-gray-500 italic text-[10px]">Insufficient Evidence</span>';

                const riskClass = (r.risk_level || '').toLowerCase().includes('low')
                    ? 'bg-emerald-500/10 text-emerald-400'
                    : (r.risk_level || '').toLowerCase().includes('medium')
                        ? 'bg-amber-500/10 text-amber-400'
                        : 'bg-rose-500/10 text-rose-400';

                const platformBadge = (() => {
                    const p = (r.platform || '').toLowerCase();
                    const cls = p === 'amazon'    ? 'bg-amber-500/10 text-amber-400'
                              : p === 'shopee'    ? 'bg-orange-500/10 text-orange-400'
                              : p === 'lazada'    ? 'bg-purple-500/10 text-purple-400'
                              : p === 'tiktokshop'? 'bg-pink-500/10 text-pink-400'
                              :                    'bg-sky-500/10 text-sky-400';
                    return `<span class="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${cls}">${escapeHtml(r.platform || '—')}</span>`;
                })();

                const scanId = Number(r.id);
                const dateStr = r.scan_date ? new Date(r.scan_date).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : '—';

                const tr = document.createElement('tr');
                tr.className = 'border-b border-glassBorder hover:bg-white/5 transition-colors';
                tr.innerHTML = `
                    <td class="p-3 text-xs text-gray-400 font-mono">#${escapeHtml(String(r.id))}</td>
                    <td class="p-3 text-xs font-semibold text-white">${escapeHtml(r.scanned_by || '—')}</td>
                    <td class="p-3 text-xs max-w-[180px]"><span class="block truncate" title="${escapeHtml(r.product_title || '')}">${escapeHtml(r.product_title || '—')}</span></td>
                    <td class="p-3">${platformBadge}</td>
                    <td class="p-3 text-xs text-gray-400">${escapeHtml(r.review_source || '—')}</td>
                    <td class="p-3 text-xs text-center font-semibold text-white">${escapeHtml(String(r.total_reviews ?? 0))}</td>
                    <td class="p-3 text-xs text-center text-emerald-400 font-semibold">${escapeHtml(String(r.genuine_count ?? 0))}</td>
                    <td class="p-3 text-xs text-center text-rose-400 font-semibold">${escapeHtml(String(r.fake_count ?? 0))}</td>
                    <td class="p-3 text-xs text-center text-amber-400 font-semibold">${escapeHtml(String(r.uncertain_count ?? 0))}</td>
                    <td class="p-3 text-xs text-center font-bold text-cyan-300">${trustDisplay}</td>
                    <td class="p-3"><span class="px-2 py-0.5 rounded text-[9px] font-bold ${riskClass}">${escapeHtml(r.risk_level || '—')}</span></td>
                    <td class="p-3 text-xs text-gray-400 whitespace-nowrap">${dateStr}</td>
                    <td class="p-3 text-center">
                        <button onclick="openDashboardFullReport(${scanId})" class="px-2.5 py-1 text-[10px] font-semibold bg-sky-600/20 hover:bg-sky-600/40 text-sky-300 border border-sky-500/30 rounded-lg transition-all">View</button>
                    </td>`;
                tbody.appendChild(tr);
            });
        }

        // Render pagination controls
        if (ctrlsEl) {
            ctrlsEl.innerHTML = '';
            const totalPages = pagination.total_pages || 1;
            const curPage    = pagination.page || 1;

            const makeBtn = (label, targetPage, disabled = false, active = false) => {
                const btn = document.createElement('button');
                btn.textContent = label;
                btn.disabled = disabled;
                btn.className = [
                    'px-2.5 py-1 rounded-lg text-xs font-semibold transition-all border',
                    active
                        ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-300'
                        : disabled
                            ? 'border-glassBorder text-gray-600 cursor-not-allowed'
                            : 'border-glassBorder text-gray-300 hover:bg-white/5 hover:text-white'
                ].join(' ');
                if (!disabled) btn.onclick = () => loadAdminScanReportsTable(targetPage);
                return btn;
            };

            ctrlsEl.appendChild(makeBtn('‹ Prev', curPage - 1, curPage <= 1));

            // Show at most 5 page number buttons
            const start = Math.max(1, curPage - 2);
            const end   = Math.min(totalPages, start + 4);
            for (let p = start; p <= end; p++) {
                ctrlsEl.appendChild(makeBtn(String(p), p, false, p === curPage));
            }

            ctrlsEl.appendChild(makeBtn('Next ›', curPage + 1, curPage >= totalPages));
        }

    } catch (e) {
        if (seq !== _asrReqSeq) return;
        tbody.innerHTML = `<tr><td colspan="13" class="p-6 text-center text-rose-400">
            ⚠ ${escapeHtml(e.message)}
            <button onclick="loadAdminScanReportsTable(${adminScanState.page})" class="ml-3 underline text-sky-400 hover:text-sky-300">Retry</button>
        </td></tr>`;
        if (countEl) countEl.textContent = '';
        if (infoEl)  infoEl.textContent  = '';
        if (ctrlsEl) ctrlsEl.innerHTML   = '';
        console.error('[loadAdminScanReportsTable]', e);
    }
}

function sortAdminScanReports(col) {
    const allowed = ['id', 'scan_date', 'trust_score', 'reviews'];
    if (!allowed.includes(col)) return; // ignore unsupported columns silently

    if (adminScanState.sort === col) {
        // Toggle direction
        adminScanState.order = adminScanState.order === 'asc' ? 'desc' : 'asc';
    } else {
        adminScanState.sort  = col;
        adminScanState.order = 'desc'; // default to desc for new column
    }
    loadAdminScanReportsTable(1);
}

const loadAdminData = async () => {
    try {
        // Load New Phase 2: Scan Analytics
        await loadAdminScanAnalytics();

        // 1. Fetch Scan History (Recent Audits)
        const historyRes = await EchoTraceAPI.get('scan/history');
        if (historyRes.success) {
            populateAdminHistory(historyRes.history || []);
        }

        // 2. Fetch Users
        const usersRes = await EchoTraceAPI.get('admin/users');
        if (usersRes.success) {
            populateAdminUsers(usersRes.users);
        }

        // 3. Fetch Feedback (Community Reports)
        const feedbackRes = await EchoTraceAPI.get('admin/feedback');
        if (feedbackRes.success) {
            populateAdminFeedback(feedbackRes.reports);
        }

        // 4. Fetch Reports
        const reportsRes = await EchoTraceAPI.get('admin/reports');
        if (reportsRes.success) {
            populateAdminReports(reportsRes.reports);
        }

        // 5. Fetch Products
        const productsRes = await EchoTraceAPI.get('admin/products');
        if (productsRes.success) {
            populateAdminProducts(productsRes.products);
        }

        // 6. Fetch Logs
        const logsRes = await EchoTraceAPI.get('admin/logs');
        if (logsRes.success) {
            populateAdminLogs(logsRes.ai_logs, logsRes.login_logs);
        }
    } catch (e) {
        console.error("Admin data loading failure:", e);
    }
};

const populateAdminHistory = (scans) => {
    const tbody = document.getElementById('history-table-body');
    if (!tbody) return;

    tbody.innerHTML = '';

    if (!scans || scans.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="6" class="p-10 text-center">
                    <div class="flex flex-col items-center gap-3 text-gray-500">
                        <svg xmlns="http://www.w3.org/2000/svg" class="w-10 h-10 opacity-30" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/></svg>
                        <p class="text-sm font-medium">No audit history yet</p>
                        <p class="text-xs text-gray-600">Run your first scan to see results here</p>
                    </div>
                </td>
            </tr>
        `;
        return;
    }

    scans.forEach((s) => {
        const scanId = Number(s.id);
        if (!Number.isInteger(scanId) || scanId < 1) return;
        const safePlatform = escapeHtml(s.platform || 'unknown');
        const safeProductTitle = escapeHtml(s.product_title || 'Untitled product');
        const tr = document.createElement('tr');
        tr.className = "hover:bg-glassBorder/10 transition-colors";

        const platformBadge = `<span class="px-2.5 py-1 text-[10px] font-bold rounded-lg border uppercase ${s.platform === 'amazon' ? 'bg-amber-500/10 border-amber-500/20 text-amber-400' :
                s.platform === 'shopee' ? 'bg-orange-500/10 border-orange-500/20 text-orange-400' :
                    'bg-sky-500/10 border-sky-500/20 text-sky-400'
            }">${safePlatform}</span>`;

        const trustPct = parseFloat(s.trust_score || 0);
        const trustClass = trustPct >= 80 ? 'text-emerald-400' : (trustPct >= 50 ? 'text-amber-400' : 'text-rose-400');

        const date = new Date(s.scan_date).toLocaleDateString(undefined, {
            month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });

        tr.innerHTML = `
            <td class="p-4">${platformBadge}</td>
            <td class="p-4 font-semibold text-white max-w-xs truncate">${safeProductTitle}</td>
            <td class="p-4 font-bold ${trustClass}">${trustPct.toFixed(2)}%</td>
            <td class="p-4 text-rose-400">${s.fake_count || 0} / ${parseInt(s.fake_count || 0) + parseInt(s.genuine_count || 0)}</td>
            <td class="p-4 text-gray-400 text-xs">${date}</td>
            <td class="p-4 text-center">
                <div class="flex items-center justify-center gap-2">
                    <button onclick="openDashboardFullReport('${scanId}')" class="text-xs bg-emeraldGreen/10 border border-emeraldGreen/30 text-emeraldGreen px-3 py-1 rounded-lg hover:bg-emeraldGreen hover:text-white transition-all">View Report</button>
                    <button type="button" onclick="deleteScan('${scanId}', this)" data-delete-scan-id="${scanId}" class="text-xs bg-rose-500/10 border border-rose-500/30 text-rose-300 px-3 py-1 rounded-lg hover:bg-rose-500 hover:text-white transition-all disabled:opacity-50 disabled:cursor-wait">Delete</button>
                </div>
            </td>
        `;
        tbody.appendChild(tr);
    });

    if (window.lucide) lucide.createIcons();
};

let adminCachedUsers = [];

const populateAdminUsers = (users) => {
    adminCachedUsers = Array.isArray(users) ? users : [];
    const tbody = document.getElementById('admin-users-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    adminCachedUsers.forEach(u => {
        const userId = Number(u.id);
        if (!Number.isInteger(userId) || userId < 1) return;
        const userStatus = u.status === 'active' ? 'active' : 'blocked';
        const userRole = u.role === 'admin' ? 'admin' : 'user';
        const tr = document.createElement('tr');
        tr.className = "hover:bg-glassBorder/10 transition-colors";

        const statusBadge = `<span class="px-2 py-0.5 rounded text-[10px] font-bold ${u.status === 'active' ? 'bg-emerald-500/10 text-emerald-400' : 'bg-rose-500/10 text-rose-400'
            }">${escapeHtml(userStatus)}</span>`;

        tr.innerHTML = `
            <td class="p-4 font-bold text-gray-400">${userId}</td>
            <td class="p-4 font-semibold text-white">${escapeHtml(u.username || 'Unknown')}</td>
            <td class="p-4 text-gray-400">${escapeHtml(u.email || '')}</td>
            <td class="p-4 capitalize text-sky-400 font-semibold">${escapeHtml(userRole)}</td>
            <td class="p-4">${statusBadge}</td>
            <td class="p-4 space-x-2">
                <button onclick="toggleUserStatus(${userId}, '${userStatus}')" class="text-xs ${userStatus === 'active' ? 'text-rose-400 hover:underline' : 'text-emerald-400 hover:underline'}">
                    ${userStatus === 'active' ? 'Suspend' : 'Activate'}
                </button>
                <button onclick="toggleUserRole(${userId}, '${userRole}')" class="text-xs text-sky-400 hover:underline">
                    Make ${userRole === 'admin' ? 'User' : 'Admin'}
                </button>
                <button onclick="openDeleteUserModal(${userId})" class="text-xs text-rose-500 font-bold hover:underline">
                    Delete
                </button>
            </td>
        `;
        tbody.appendChild(tr);
    });
};

const toggleUserStatus = async (id, currentStatus) => {
    const newStatus = currentStatus === 'active' ? 'blocked' : 'active';
    try {
        const res = await EchoTraceAPI.post('admin/users/toggle', { id, status: newStatus });
        if (res.success) {
            loadAdminData();
        }
    } catch (e) {
        alert(e.message);
    }
};

const toggleUserRole = async (id, currentRole) => {
    const newRole = currentRole === 'admin' ? 'user' : 'admin';
    try {
        const res = await EchoTraceAPI.post('admin/users/role', { id, role: newRole });
        if (res.success) {
            loadAdminData();
        }
    } catch (e) {
        alert(e.message);
    }
};

const exportAdminScanReportsCSV = async () => {
    try {
        const period = document.getElementById('admin-reports-period')?.value || '30';
        const response = await fetch(`backend/api/index.php?endpoint=admin/scan-reports-csv&period=${encodeURIComponent(period)}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${localStorage.getItem('echotrace_token') || ''}`
            }
        });
        
        if (!response.ok) throw new Error('Export failed: ' + response.statusText);
        
        const blob = await response.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'echotrace_scan_reports_' + new Date().toISOString().split('T')[0] + '.csv';
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
    } catch (e) {
        alert('Failed to export CSV: ' + (e.message || 'Unknown error'));
        console.error('[exportAdminScanReportsCSV]', e);
    }
};

const exportAdminScanReportsPDF = async () => {
    try {
        const period = document.getElementById('admin-reports-period')?.value || '30';
        const response = await fetch(`backend/api/index.php?endpoint=admin/scan-reports-pdf&period=${encodeURIComponent(period)}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${localStorage.getItem('echotrace_token') || ''}`
            }
        });
        
        if (!response.ok) throw new Error('Export failed: ' + response.statusText);
        
        const blob = await response.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'echotrace_scan_reports_' + new Date().toISOString().split('T')[0] + '.pdf';
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
    } catch (e) {
        alert('Failed to export PDF: ' + (e.message || 'Unknown error'));
        console.error('[exportAdminScanReportsPDF]', e);
    }
};

let userDeletionInProgress = false;
let selectedUserForDeletion = null;
let lastActiveDeleteTrigger = null;

const openDeleteUserModal = (id, username = null, email = null) => {
    if (userDeletionInProgress) return;
    const userId = Number(id);
    if (!Number.isInteger(userId) || userId <= 0) return;

    lastActiveDeleteTrigger = document.activeElement;

    const targetUser = adminCachedUsers.find(u => Number(u.id) === userId);
    const uname = username || targetUser?.username || `User #${userId}`;
    const uemail = email || targetUser?.email || 'N/A';

    selectedUserForDeletion = { id: userId, username: uname, email: uemail };

    const modal = document.getElementById('delete-user-modal');
    const usernameEl = document.getElementById('delete-user-modal-username');
    const emailEl = document.getElementById('delete-user-modal-email');
    const errorEl = document.getElementById('delete-user-modal-error');
    const errorTextEl = document.getElementById('delete-user-modal-error-text');
    const confirmBtn = document.getElementById('delete-user-confirm-btn');
    const cancelBtn = document.getElementById('delete-user-cancel-btn');
    const closeBtn = document.getElementById('delete-user-close-btn');
    const btnSpinner = document.getElementById('delete-user-btn-spinner');
    const btnText = document.getElementById('delete-user-btn-text');

    if (usernameEl) usernameEl.textContent = uname;
    if (emailEl) emailEl.textContent = uemail;
    if (errorEl) errorEl.classList.add('hidden');
    if (errorTextEl) errorTextEl.textContent = '';

    if (confirmBtn) confirmBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;
    if (closeBtn) closeBtn.disabled = false;
    if (btnSpinner) btnSpinner.classList.add('hidden');
    if (btnText) btnText.textContent = 'Confirm Delete';

    if (modal) {
        modal.style.display = 'flex';
        modal.classList.remove('hidden');
        modal.classList.add('flex');
    }
    if (window.lucide) {
        lucide.createIcons();
    }
    cancelBtn?.focus();
};

const closeDeleteUserModal = (force = false) => {
    if (userDeletionInProgress && !force) return;
    const modal = document.getElementById('delete-user-modal');
    if (modal) {
        modal.style.display = 'none';
        modal.classList.add('hidden');
        modal.classList.remove('flex');
    }
    selectedUserForDeletion = null;
    userDeletionInProgress = false;

    if (lastActiveDeleteTrigger && typeof lastActiveDeleteTrigger.focus === 'function') {
        try { lastActiveDeleteTrigger.focus(); } catch (_) {}
    }
    lastActiveDeleteTrigger = null;
};

const handleDeleteUserModalBackdropClick = (event) => {
    if (userDeletionInProgress) return;
    if (event.target === document.getElementById('delete-user-modal')) {
        closeDeleteUserModal();
    }
};

const confirmDeleteUserAccount = async () => {
    if (userDeletionInProgress || !selectedUserForDeletion) return;
    userDeletionInProgress = true;

    const confirmBtn = document.getElementById('delete-user-confirm-btn');
    const cancelBtn = document.getElementById('delete-user-cancel-btn');
    const closeBtn = document.getElementById('delete-user-close-btn');
    const btnSpinner = document.getElementById('delete-user-btn-spinner');
    const btnText = document.getElementById('delete-user-btn-text');
    const errorEl = document.getElementById('delete-user-modal-error');
    const errorTextEl = document.getElementById('delete-user-modal-error-text');

    if (confirmBtn) confirmBtn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;
    if (closeBtn) closeBtn.disabled = true;
    if (btnSpinner) btnSpinner.classList.remove('hidden');
    if (btnText) btnText.textContent = 'Deleting...';
    if (errorEl) errorEl.classList.add('hidden');

    const userId = selectedUserForDeletion.id;

    try {
        const res = await EchoTraceAPI.delete(`admin/users/delete&id=${userId}`);
        if (res.success) {
            closeDeleteUserModal(true);
            showNotification(res.message || 'User account deleted successfully.', 'success');
            loadAdminData();
        } else {
            throw new Error(res.error || 'Failed to delete user account.');
        }
    } catch (err) {
        userDeletionInProgress = false;
        if (confirmBtn) confirmBtn.disabled = false;
        if (cancelBtn) cancelBtn.disabled = false;
        if (closeBtn) closeBtn.disabled = false;
        if (btnSpinner) btnSpinner.classList.add('hidden');
        if (btnText) btnText.textContent = 'Confirm Delete';

        if (errorEl && errorTextEl) {
            errorTextEl.textContent = err.message || 'Failed to delete user account. Please try again.';
            errorEl.classList.remove('hidden');
        } else {
            alert(err.message || 'Failed to delete user account.');
        }
    }
};

const deleteUserAccount = (id) => {
    openDeleteUserModal(id);
};

window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        const modal = document.getElementById('delete-user-modal');
        if (modal && !modal.classList.contains('hidden')) {
            closeDeleteUserModal();
        }
    }
});

const populateAdminFeedback = (reports) => {
    const tbody = document.getElementById('admin-feedback-table-body');
    const countEl = document.getElementById('admin-feedback-count');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!reports || reports.length === 0) {
        if (countEl) countEl.textContent = '0 reports';
        tbody.innerHTML = `<tr><td colspan="6" class="p-8 text-center text-gray-500">No community review reports submitted yet.</td></tr>`;
        return;
    }

    if (countEl) countEl.textContent = `${reports.length} report${reports.length !== 1 ? 's' : ''}`;

    reports.forEach(r => {
        const safeReporter = escapeHtml(r.reporter_username || 'Anonymous');
        const safeProduct = escapeHtml(r.product_title || 'Unknown Product');
        const safeAuthor = escapeHtml(r.review_author || 'Unknown Author');
        const safeComment = escapeHtml(r.comments || '(No comment)');
        const safeLabel = escapeHtml(r.reported_label || 'Suspicious');
        const tr = document.createElement('tr');
        tr.className = "hover:bg-glassBorder/10 transition-colors";

        const labelBadge = `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${r.reported_label === 'fake' ? 'bg-rose-500/10 text-rose-400' : 'bg-amber-500/10 text-amber-400'}">${safeLabel}</span>`;
        const date = new Date(r.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

        tr.innerHTML = `
            <td class="p-4 font-semibold text-white">${safeReporter}</td>
            <td class="p-4 text-sky-400">${safeProduct}</td>
            <td class="p-4 text-gray-300">${safeAuthor}</td>
            <td class="p-4 text-gray-400 max-w-xs truncate" title="${safeComment}">"${safeComment}"</td>
            <td class="p-4">${labelBadge}</td>
            <td class="p-4 text-gray-500 text-xs">${date}</td>
        `;
        tbody.appendChild(tr);
    });
};

const populateAdminReports = (reports) => {
    const tbody = document.getElementById('admin-reports-table-body');
    const countEl = document.getElementById('admin-reports-count');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!reports || reports.length === 0) {
        if (countEl) countEl.textContent = '0 reports';
        tbody.innerHTML = `<tr><td colspan="8" class="p-8 text-center text-gray-500">No scan reports found.</td></tr>`;
        return;
    }

    if (countEl) countEl.textContent = `${reports.length} report${reports.length !== 1 ? 's' : ''}`;

    reports.forEach(r => {
        const safeTitle = escapeHtml(r.product_title || 'N/A');
        const safePlatform = escapeHtml(r.platform || '');
        const safeScannedBy = escapeHtml(r.scanned_by || 'Anonymous');
        const tr = document.createElement('tr');
        tr.className = 'hover:bg-glassBorder/10 transition-colors';
        const date = new Date(r.generated_at).toLocaleDateString();
        const trust = parseFloat(r.trust_score);
        const riskBadgeClass = trust >= 70 ? 'bg-emerald-500/10 text-emerald-400'
            : trust >= 40 ? 'bg-yellow-500/10 text-yellow-400'
                : 'bg-rose-500/10 text-rose-400';
        const riskLabel = escapeHtml(r.risk_level || (trust >= 70 ? 'Low Risk' : trust >= 40 ? 'Medium Risk' : 'High Risk'));

        tr.innerHTML = `
            <td class="p-3 md:p-4 font-semibold text-white max-w-xs truncate text-xs md:text-sm" title="${safeTitle}">${safeTitle}</td>
            <td class="p-3 md:p-4 text-gray-400 capitalize whitespace-nowrap text-xs">${safePlatform}</td>
            <td class="p-3 md:p-4 font-bold text-emeraldGreen whitespace-nowrap text-xs md:text-sm">${trust.toFixed(1)}%</td>
            <td class="p-3 md:p-4 text-rose-400 whitespace-nowrap text-xs md:text-sm">${r.fake_count ?? 0}</td>
            <td class="p-3 md:p-4 text-emerald-400 whitespace-nowrap text-xs md:text-sm">${r.genuine_count ?? 0}</td>
            <td class="p-3 md:p-4 whitespace-nowrap"><span class="px-2 py-0.5 rounded text-[9px] md:text-[10px] font-bold ${riskBadgeClass}">${riskLabel}</span></td>
            <td class="p-3 md:p-4 text-gray-400 whitespace-nowrap text-xs">${safeScannedBy}</td>
            <td class="p-3 md:p-4 text-gray-500 text-xs whitespace-nowrap">${date}</td>
        `;
        tbody.appendChild(tr);
    });
};

const populateAdminProducts = (products) => {
    const tbody = document.getElementById('admin-products-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!products || products.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="p-8 text-center text-gray-500">No products found.</td></tr>`;
        return;
    }

    products.forEach(p => {
        const safeTitle = escapeHtml(p.title || 'Untitled product');
        const safePlatform = escapeHtml(p.platform || 'unknown');
        const tr = document.createElement('tr');
        tr.className = 'hover:bg-glassBorder/10 transition-colors';
        const lastScanned = p.last_scanned ? new Date(p.last_scanned).toLocaleDateString() : '--';
        const fakePct = p.avg_fake_pct != null ? `${p.avg_fake_pct}%` : '--';
        const platformBadge = p.platform === 'shopee'
            ? `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-orange-500/10 text-orange-400">Shopee</span>`
            : p.platform === 'amazon'
                ? `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-yellow-500/10 text-yellow-400">Amazon</span>`
                : `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-500/10 text-blue-400">${safePlatform}</span>`;
        tr.innerHTML = `
            <td class="p-3 md:p-4 font-semibold text-white max-w-[220px] truncate" title="${safeTitle}">${safeTitle}</td>
            <td class="p-3 md:p-4 whitespace-nowrap">${platformBadge}</td>
            <td class="p-3 md:p-4 text-gray-300 whitespace-nowrap">${p.scan_count ?? 0}</td>
            <td class="p-3 md:p-4 text-rose-400 whitespace-nowrap">${fakePct}</td>
            <td class="p-3 md:p-4 text-gray-500 text-xs whitespace-nowrap">${lastScanned}</td>
        `;
        tbody.appendChild(tr);
    });
};

const populateAdminLogs = (aiLogs, loginLogs) => {
    const aiContainer = document.getElementById('admin-logs-ai');
    aiContainer.innerHTML = '';

    if (aiLogs.length === 0) {
        aiContainer.innerHTML = `<p class="text-gray-500 text-center py-4">No AI requests logged.</p>`;
    } else {
        aiLogs.forEach(l => {
            const div = document.createElement('div');
            const isFallback = l.api_endpoint.includes('[FALLBACK]');

            // Try to parse response payload
            let parsed = null;
            try { parsed = JSON.parse(l.response_payload); } catch (e) { }

            // Unified stats extraction for ALL log types
            let stats = null;

            if (parsed && parsed.success && parsed.metrics) {
                // Direct AI Engine response — has full metrics object
                const m = parsed.metrics;
                stats = {
                    total: m.total_scanned,
                    fake: m.fake_detected,
                    genuine: m.genuine_detected,
                    trust: parsed.trust_score != null ? parsed.trust_score : '--',
                    risk: parsed.overall_risk_level || '--',
                    mode: 'AI Engine'
                };
            } else if (parsed && parsed.fallback_response && parsed.fallback_response.results) {
                // Fallback mode — compute stats from results array
                const results = parsed.fallback_response.results;
                const fake = results.filter(r => r.is_fake === 1 || r.is_fake === true).length;
                const genuine = results.length - fake;
                const trust = parsed.fallback_response.trust_score != null ? parsed.fallback_response.trust_score : '--';
                const risk = trust >= 80 ? 'Low Risk' : trust >= 50 ? 'Medium Risk' : 'High Risk';
                stats = {
                    total: results.length,
                    fake,
                    genuine,
                    trust,
                    risk,
                    mode: 'Fallback Mode'
                };
            }

            let bodyHtml = '';
            if (stats) {
                const riskColor = stats.risk === 'Low Risk' ? 'text-emerald-400' : stats.risk === 'Medium Risk' ? 'text-yellow-400' : 'text-rose-400';
                const fakeColor = stats.fake > 0 ? 'text-rose-400' : 'text-gray-300';
                const modeClass = isFallback
                    ? 'bg-yellow-500/10 text-yellow-400 border border-yellow-500/20'
                    : 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20';
                bodyHtml = `
                    <div class="grid grid-cols-4 gap-2 mt-2">
                        <div class="bg-white/5 rounded-lg p-2 text-center">
                            <div class="text-xs text-gray-500">Reviews</div>
                            <div class="font-bold text-white">${stats.total}</div>
                        </div>
                        <div class="bg-white/5 rounded-lg p-2 text-center">
                            <div class="text-xs text-gray-500">Fake</div>
                            <div class="font-bold ${fakeColor}">${stats.fake}</div>
                        </div>
                        <div class="bg-white/5 rounded-lg p-2 text-center">
                            <div class="text-xs text-gray-500">Genuine</div>
                            <div class="font-bold text-emerald-400">${stats.genuine}</div>
                        </div>
                        <div class="bg-white/5 rounded-lg p-2 text-center">
                            <div class="text-xs text-gray-500">Trust</div>
                            <div class="font-bold text-sky-400">${stats.trust}%</div>
                        </div>
                    </div>
                    <div class="flex items-center gap-2 mt-1">
                        <span class="text-xs text-gray-500">Risk Level:</span>
                        <span class="text-xs font-semibold ${riskColor}">${stats.risk}</span>
                        <span class="ml-auto text-[10px] ${modeClass} px-2 py-0.5 rounded-full">${stats.mode}</span>
                    </div>
                `;
            } else {
                // Error-only log — show clean error message
                const errMsg = (parsed && parsed.error) ? parsed.error : (l.response_payload || '').substring(0, 150);
                bodyHtml = `<div class="text-xs text-rose-300 mt-1 font-mono bg-rose-500/5 p-2 rounded-lg break-all">${escapeHtml(errMsg)}</div>`;
            }

            // Human-readable label from endpoint path
            const endpointPath = l.api_endpoint.replace(/https?:\/\/[^/]+/, '').replace(' [FALLBACK]', '').trim();
            const labelMap = {
                '/analyze': 'Review Analysis',
                '/retrain': 'Model Retrain',
                '/health': 'Health Check'
            };
            const baseLabel = labelMap[endpointPath] || endpointPath;
            const cardLabel = isFallback ? `${baseLabel} — Fallback Mode` : `${baseLabel} — AI Engine`;

            div.className = `p-3 border rounded-xl ${isFallback ? 'bg-yellow-500/5 border-yellow-500/20' : 'bg-glassBg border-glassBorder'}`;
            div.innerHTML = `
                <div class="flex justify-between items-center font-bold">
                    <span class="${isFallback ? 'text-yellow-400' : 'text-gray-200'} text-sm">${escapeHtml(cardLabel)}</span>
                    <span class="${isFallback ? 'text-yellow-400' : 'text-emerald-400'} text-sm">${escapeHtml(l.duration_ms)}ms</span>
                </div>
                <div class="text-[10px] text-gray-500 mb-1">${escapeHtml(l.created_at)} &bull; <span class="font-mono opacity-60">${escapeHtml(l.api_endpoint)}</span></div>
                ${bodyHtml}
            `;
            aiContainer.appendChild(div);
        });
    }

    const authContainer = document.getElementById('admin-logs-auth');
    authContainer.innerHTML = '';

    if (loginLogs.length === 0) {
        authContainer.innerHTML = `<p class="text-gray-500 text-center py-4">No login events logged.</p>`;
    } else {
        loginLogs.forEach(l => {
            const div = document.createElement('div');
            const isSuccess = l.status === 'success';

            // Humanize IP address
            const rawIp = l.ip_address || 'Unknown';
            const displayIp = (rawIp === '::1' || rawIp === '127.0.0.1') ? 'Localhost' : rawIp;

            // Parse user-agent into readable client description
            const ua = l.user_agent || '';
            let clientLabel = 'Unknown Client';
            let clientIcon = '🖥️';
            if (/WindowsPowerShell|PowerShell/i.test(ua)) {
                clientLabel = 'PowerShell (Windows)'; clientIcon = '⚡';
            } else if (/PostmanRuntime/i.test(ua)) {
                clientLabel = 'Postman API Client'; clientIcon = '🔧';
            } else if (/curl/i.test(ua)) {
                clientLabel = 'cURL Command Line'; clientIcon = '💻';
            } else if (/Chrome/i.test(ua) && !/Edge|OPR/i.test(ua)) {
                clientLabel = 'Google Chrome'; clientIcon = '🌐';
            } else if (/Firefox/i.test(ua)) {
                clientLabel = 'Mozilla Firefox'; clientIcon = '🦊';
            } else if (/Safari/i.test(ua) && !/Chrome/i.test(ua)) {
                clientLabel = 'Safari'; clientIcon = '🧭';
            } else if (/Edge/i.test(ua)) {
                clientLabel = 'Microsoft Edge'; clientIcon = '🌐';
            } else if (/OPR|Opera/i.test(ua)) {
                clientLabel = 'Opera'; clientIcon = '🎭';
            } else if (ua.length > 0) {
                clientLabel = ua.substring(0, 40) + (ua.length > 40 ? '…' : '');
            }

            // OS detection
            let osLabel = '';
            if (/Windows NT 10/i.test(ua)) osLabel = 'Windows 10/11';
            else if (/Windows NT 6/i.test(ua)) osLabel = 'Windows';
            else if (/Mac OS X/i.test(ua)) osLabel = 'macOS';
            else if (/Linux/i.test(ua)) osLabel = 'Linux';
            else if (/Android/i.test(ua)) osLabel = 'Android';
            else if (/iPhone|iPad/i.test(ua)) osLabel = 'iOS';

            div.className = `p-3 border rounded-xl ${isSuccess ? 'bg-emerald-500/5 border-emerald-500/20' : 'bg-rose-500/5 border-rose-500/20'}`;
            div.innerHTML = `
                <div class="flex justify-between items-center font-bold">
                    <span class="text-gray-200 text-sm">${escapeHtml(l.username || 'Anonymous')}</span>
                    <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${isSuccess ? 'bg-emerald-500/15 text-emerald-400' : 'bg-rose-500/15 text-rose-400'}">${isSuccess ? '✓ SUCCESS' : '✗ FAILED'}</span>
                </div>
                <div class="text-[10px] text-gray-500 mb-2">${escapeHtml(l.created_at)}</div>
                <div class="grid grid-cols-2 gap-2">
                    <div class="bg-white/5 rounded-lg p-2">
                        <div class="text-xs text-gray-500 mb-0.5">IP Address</div>
                        <div class="text-xs font-semibold text-gray-300">${escapeHtml(displayIp)}</div>
                    </div>
                    <div class="bg-white/5 rounded-lg p-2">
                        <div class="text-xs text-gray-500 mb-0.5">Client</div>
                        <div class="text-xs font-semibold text-gray-300">${escapeHtml(clientIcon)} ${escapeHtml(clientLabel)}</div>
                    </div>
                </div>
                ${osLabel ? `<div class="text-[10px] text-gray-500 mt-1.5">OS: <span class="text-gray-400">${escapeHtml(osLabel)}</span></div>` : ''}
            `;
            authContainer.appendChild(div);
        });
    }
};

const triggerRetraining = async () => {
    const msgEl = document.getElementById('retrain-msg');
    const btn = document.getElementById('retrain-btn');
    const btnText = document.getElementById('retrain-btn-text');
    const results = document.getElementById('retrain-results');

    if (!msgEl) { console.warn('[triggerRetraining] #retrain-msg not found in DOM'); return; }
    if (!window.confirm('Start a candidate AI retraining job? The active model will not be replaced automatically.')) return;

    // Show loading state
    msgEl.className = 'p-3 text-xs rounded-xl text-center bg-amber-500/10 text-amber-400';
    msgEl.textContent = '⏳ Training in progress... This may take 30–60 seconds. Please wait.';
    msgEl.classList.remove('hidden');
    if (results) results.classList.add('hidden');
    if (btn) btn.disabled = true;
    if (btnText) btnText.textContent = 'Training...';

    try {
        const res = await EchoTraceAPI.post('admin/ai/retrain');
        let finalRes = res;
        if (res.success && res.job?.job_id) {
            let job = res.job;
            const jobId = job.job_id;
            // Allow the server's maximum 60-minute job runtime plus delivery time.
            const pollingDeadline = Date.now() + 61 * 60 * 1000;
            while (['Queued', 'Running', 'Evaluating'].includes(job.status)) {
                if (Date.now() >= pollingDeadline) {
                    throw new Error('Training status polling timed out. Check the job before starting another.');
                }
                msgEl.textContent = `Training job ${job.job_id} — ${job.status}.`;
                await new Promise(resolve => setTimeout(resolve, 2000));
                const statusRes = await EchoTraceAPI.get(`admin/ai/retrain/status&job_id=${encodeURIComponent(jobId)}`);
                job = statusRes.job || job;
            }
            if (job.status === 'Interrupted') {
                throw new Error(job.error || 'Candidate retraining was interrupted.');
            }
            finalRes = { success: job.status === 'Completed', message: job.status === 'Completed' ? 'Candidate model trained and validated. It was not activated.' : (job.error || 'Candidate retraining failed.'), metrics: job.metrics || {}, error: job.error };
        }
        if (finalRes.success) {
            msgEl.className = 'p-3 text-xs rounded-xl text-center bg-emerald-500/10 text-emerald-400';
            msgEl.textContent = '✅ ' + res.message;

            // Populate results panel
            const m = finalRes.metrics || {};
            if (Object.keys(m).length > 0) {
                const fmt = (v) => v !== undefined ? v + '%' : '—';
                const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
                const bar = (id, pct) => { const el = document.getElementById(id); if (el) setTimeout(() => el.style.width = pct + '%', 100); };

                // Meta
                set('r-trained-at', m.trained_at ? new Date(m.trained_at).toLocaleString() : '—');
                set('r-total', m.total_samples?.toLocaleString() ?? '—');
                set('r-vocab', m.vocab_size?.toLocaleString() ?? '—');

                // Core metrics
                set('r-accuracy', formatModelAccuracy(m.test_accuracy ?? m.accuracy, m.test_samples ?? m.total_samples));
                set('r-f1', fmt(m.f1_score));
                set('r-roc', m.roc_auc ?? '—');
                set('r-cv', fmt(m.cv_mean_f1));

                // Confusion matrix
                const cm = m.confusion_matrix || {};
                set('r-tn', cm.tn ?? '—');
                set('r-fp', cm.fp ?? '—');
                set('r-fn', cm.fn ?? '—');
                set('r-tp', cm.tp ?? '—');

                // Per-class
                set('r-gp', fmt(m.genuine_precision)); bar('r-gp-bar', m.genuine_precision ?? 0);
                set('r-gr', fmt(m.genuine_recall)); bar('r-gr-bar', m.genuine_recall ?? 0);
                set('r-fp2', fmt(m.fake_precision)); bar('r-fp2-bar', m.fake_precision ?? 0);
                set('r-fr', fmt(m.fake_recall)); bar('r-fr-bar', m.fake_recall ?? 0);

                // CV fold badges
                const foldsEl = document.getElementById('r-cv-folds');
                if (foldsEl && m.cv_scores) {
                    foldsEl.innerHTML = m.cv_scores.map((s, i) =>
                        `<span class="px-3 py-1.5 rounded-lg bg-violet-500/10 border border-violet-500/20 text-violet-300 font-bold">Fold ${i + 1}: ${s}%</span>`
                    ).join('');
                }

                // Dataset split
                set('r-genuine', m.genuine_samples?.toLocaleString() ?? '—');
                set('r-fake', m.fake_samples?.toLocaleString() ?? '—');
                set('r-train', m.train_size?.toLocaleString() ?? '—');
                set('r-test', m.test_size?.toLocaleString() ?? '—');

                if (results) results.classList.remove('hidden');
                if (window.lucide) lucide.createIcons();
            }
            await Promise.all([loadAdminDashboard(), loadAdminAnalytics()]);
        } else {
            msgEl.className = 'p-3 text-xs rounded-xl text-center bg-rose-500/10 text-rose-400';
            msgEl.textContent = '❌ ' + (res.error || 'Retraining failed.');
        }
    } catch (e) {
        msgEl.className = 'p-3 text-xs rounded-xl text-center bg-rose-500/10 text-rose-400';
        msgEl.textContent = '❌ ' + e.message;
    } finally {
        if (btn) btn.disabled = false;
        if (btnText) btnText.textContent = 'Retrain Again';
    }
};

// --- THEME & UTILITIES ---

const toggleTheme = () => {
    const html = document.documentElement;
    const currentTheme = html.getAttribute('data-theme') || 'dark';
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';

    html.setAttribute('data-theme', newTheme);

    const icon = document.getElementById('theme-icon-sun');
    if (newTheme === 'light') {
        icon.setAttribute('data-lucide', 'moon');
    } else {
        icon.setAttribute('data-lucide', 'sun');
    }
    if (window.lucide) lucide.createIcons();
};

// -------------------
// RAG MACHINE LEARNING & COPILOT CONTROLLERS
// -------------------

const loadRagAssistant = async () => {
    try {
        await refreshRagStats();
        await loadRagKnowledgeBase();
    } catch (e) {
        console.error("Failed to initialize RAG Assistant:", e);
    }
};

const refreshRagStats = async () => {
    try {
        const res = await EchoTraceAPI.ragStats();
        if (res.success && res.stats) {
            const stats = res.stats;
            const statusBadge = document.getElementById('rag-status-badge');
            if (statusBadge) {
                statusBadge.textContent = stats.is_indexed ? 'TF-IDF Active' : 'Unindexed';
                statusBadge.className = stats.is_indexed ? 'text-sm font-bold text-emerald-400' : 'text-sm font-bold text-rose-400';
            }
            const docCountEl = document.getElementById('rag-doc-count');
            if (docCountEl) docCountEl.textContent = `${stats.total_documents} Docs`;

            const chunkCountEl = document.getElementById('rag-chunk-count');
            if (chunkCountEl) chunkCountEl.textContent = `${stats.total_chunks} Chunks`;

            const vocabEl = document.getElementById('rag-vocab-size');
            if (vocabEl) vocabEl.textContent = `${stats.vocabulary_size} Terms`;
        }
    } catch (e) {
        console.error("Error refreshing RAG stats:", e);
    }
};

const switchRagTab = (tabName) => {
    document.querySelectorAll('.rag-tab-content').forEach(el => el.classList.add('hidden'));

    const copilotBtn = document.getElementById('rag-tab-btn-copilot');
    const knowledgeBtn = document.getElementById('rag-tab-btn-knowledge');

    if (tabName === 'copilot') {
        document.getElementById('rag-tab-copilot').classList.remove('hidden');
        copilotBtn.className = 'px-4 py-2 rounded-lg font-bold bg-gradient-to-r from-emeraldGreen to-skyBlue text-white transition-all';
        knowledgeBtn.className = 'px-4 py-2 rounded-lg font-bold text-gray-400 hover:text-white transition-all';
    } else {
        document.getElementById('rag-tab-knowledge').classList.remove('hidden');
        knowledgeBtn.className = 'px-4 py-2 rounded-lg font-bold bg-gradient-to-r from-emeraldGreen to-skyBlue text-white transition-all';
        copilotBtn.className = 'px-4 py-2 rounded-lg font-bold text-gray-400 hover:text-white transition-all';
        loadRagKnowledgeBase();
    }
    if (window.lucide) lucide.createIcons();
};

const fillRagQuery = (promptText) => {
    const inputEl = document.getElementById('rag-query-input');
    if (inputEl) {
        inputEl.value = promptText;
        inputEl.focus();
    }
};

const submitRagQuery = async (e) => {
    e.preventDefault();
    const inputEl = document.getElementById('rag-query-input');
    const query = inputEl.value.trim();
    if (!query) return;

    const category = document.getElementById('rag-query-category').value;
    const btnEl = document.getElementById('rag-query-btn');

    appendRagUserMessage(query);
    inputEl.value = '';

    btnEl.disabled = true;
    btnEl.innerHTML = `<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i><span>Retrieving...</span>`;
    lucide.createIcons();

    try {
        const res = await EchoTraceAPI.ragQuery(query, 3, category);
        if (res.success && res.rag) {
            appendRagAssistantResponse(res.rag);
        } else {
            appendRagAssistantError(res.error || "RAG retrieval query failed.");
        }
    } catch (err) {
        appendRagAssistantError(err.message || "Failed to connect to RAG AI microservice.");
    } finally {
        btnEl.disabled = false;
        btnEl.innerHTML = `<i data-lucide="send" class="w-4 h-4"></i><span>Search & Synthesize</span>`;
        lucide.createIcons();
    }
};

const appendRagUserMessage = (query) => {
    const container = document.getElementById('rag-chat-output');
    const msgDiv = document.createElement('div');
    msgDiv.className = 'flex items-start justify-end space-x-3';
    const bubble = document.createElement('div');
    bubble.className = 'glass-panel p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-white leading-relaxed max-w-xl';
    const text = document.createElement('p');
    text.className = 'font-semibold';
    text.textContent = query;
    bubble.appendChild(text);
    const avatar = document.createElement('div');
    avatar.className = 'w-8 h-8 rounded-xl bg-glassBorder flex items-center justify-center text-gray-300 font-bold text-xs shrink-0';
    avatar.textContent = 'YOU';
    msgDiv.append(bubble, avatar);
    container.appendChild(msgDiv);
    container.scrollTop = container.scrollHeight;
};

const appendRagAssistantResponse = (ragData) => {
    const container = document.getElementById('rag-chat-output');
    const msgDiv = document.createElement('div');
    msgDiv.className = 'flex items-start space-x-3 animate-fade-in';

    const icon = document.createElement('div');
    icon.className = 'w-8 h-8 rounded-xl bg-gradient-to-r from-emeraldGreen to-skyBlue flex items-center justify-center text-white font-bold text-xs shrink-0';
    icon.textContent = 'AI';
    const bubble = document.createElement('div');
    bubble.className = 'glass-panel p-5 rounded-2xl border border-glassBorder text-xs text-gray-200 leading-relaxed max-w-2xl space-y-3 shadow-xl';
    const heading = document.createElement('div');
    heading.className = 'text-[10px] font-bold uppercase tracking-wider text-gray-400 border-b border-glassBorder pb-2';
    heading.textContent = 'Retrieval-assisted template response';
    const answer = document.createElement('div');
    answer.className = 'text-gray-200 leading-relaxed whitespace-pre-line';
    answer.textContent = String(ragData.answer || 'No answer returned.');
    bubble.append(heading, answer);
    const similarity = Number(ragData.retrieval_similarity);
    if (Number.isFinite(similarity)) {
        const note = document.createElement('div');
        note.className = 'text-[10px] text-emerald-400 font-semibold';
        note.textContent = `Retrieval similarity: ${Math.round(similarity)}% (relevance, not confidence)`;
        bubble.appendChild(note);
    }
    const sources = Array.isArray(ragData.sources) ? ragData.sources : [];
    if (sources.length) {
        const sourceSection = document.createElement('div');
        sourceSection.className = 'mt-4 pt-3 border-t border-glassBorder space-y-2';
        const title = document.createElement('div');
        title.className = 'text-[10px] uppercase tracking-wider text-emerald-400 font-bold';
        title.textContent = `Retrieved sources (${sources.length})`;
        sourceSection.appendChild(title);
        sources.forEach((src) => {
            const card = document.createElement('div');
            card.className = 'p-2.5 rounded-xl bg-black/40 border border-glassBorder text-[11px] space-y-1';
            const sourceTitle = document.createElement('div');
            sourceTitle.className = 'font-bold text-white';
            sourceTitle.textContent = String(src?.title || 'Untitled source');
            const sourceSnippet = document.createElement('p');
            sourceSnippet.className = 'text-gray-400 italic font-mono text-[10px] leading-tight';
            sourceSnippet.textContent = String(src?.snippet || '').slice(0, 160);
            card.append(sourceTitle, sourceSnippet);
            sourceSection.appendChild(card);
        });
        bubble.appendChild(sourceSection);
    }
    msgDiv.append(icon, bubble);
    container.appendChild(msgDiv);
    container.scrollTop = container.scrollHeight;
    if (window.lucide) lucide.createIcons();
};

const appendRagAssistantError = (errorMsg) => {
    const container = document.getElementById('rag-chat-output');
    const msgDiv = document.createElement('div');
    msgDiv.className = 'flex items-start space-x-3';
    const icon = document.createElement('div');
    icon.className = 'w-8 h-8 rounded-xl bg-rose-500/20 border border-rose-500/40 flex items-center justify-center text-rose-400 font-bold text-xs shrink-0';
    icon.textContent = 'AI';
    const bubble = document.createElement('div');
    bubble.className = 'glass-panel p-4 rounded-2xl border border-rose-500/30 bg-rose-500/5 text-xs text-rose-300 leading-relaxed max-w-xl';
    const title = document.createElement('p');
    title.className = 'font-bold text-rose-400';
    title.textContent = 'RAG Engine Error';
    const message = document.createElement('p');
    message.textContent = String(errorMsg || 'The RAG service could not complete the request.');
    bubble.append(title, message);
    msgDiv.append(icon, bubble);
    container.appendChild(msgDiv);
    container.scrollTop = container.scrollHeight;
};

let ragKnowledgeRequestId = 0;

const renderRagKnowledgeMessage = (tbody, message, tone = 'muted', retry = false) => {
    tbody.replaceChildren();
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 6;
    cell.className = `p-8 text-center ${tone === 'error' ? 'text-rose-400' : 'text-gray-500'}`;
    const messageEl = document.createElement('span');
    messageEl.textContent = message;
    cell.appendChild(messageEl);
    if (retry) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ml-3 px-3 py-1.5 rounded-lg border border-rose-500/30 text-rose-300 hover:bg-rose-500/10';
        button.textContent = 'Retry';
        button.addEventListener('click', loadRagKnowledgeBase);
        cell.appendChild(button);
    }
    row.appendChild(cell);
    tbody.appendChild(row);
};

const loadRagKnowledgeBase = async () => {
    const tbody = document.getElementById('rag-docs-table-body');
    if (!tbody) return;
    const requestId = ++ragKnowledgeRequestId;
    renderRagKnowledgeMessage(tbody, 'Loading indexed documents...');

    try {
        const res = await EchoTraceAPI.ragKnowledge();
        if (requestId !== ragKnowledgeRequestId) return;
        if (!res?.success) throw new Error(res?.error || 'The indexed documents could not be loaded.');
        if (!Array.isArray(res.documents)) throw new Error('The knowledge service returned an invalid document list.');

        tbody.replaceChildren();
        if (res.documents.length === 0) {
            renderRagKnowledgeMessage(tbody, 'No documents in vector store. Click Re-Index Store to populate defaults.');
            return;
        }

        res.documents.forEach((doc) => {
            const tr = document.createElement('tr');
            tr.className = 'hover:bg-glassBorder/10 transition-colors';

            const catBadge = doc.category === 'policy' ? 'bg-sky-500/10 text-sky-400' :
                doc.category === 'fraud_pattern' ? 'bg-rose-500/10 text-rose-400' :
                    doc.category === 'case_study' ? 'bg-purple-500/10 text-purple-400' :
                        'bg-emerald-500/10 text-emerald-400';

            const addCell = (className, text) => {
                const cell = document.createElement('td');
                cell.className = className;
                cell.textContent = String(text);
                tr.appendChild(cell);
                return cell;
            };
            addCell('p-4 font-mono text-[10px] text-gray-400', doc.id || '—');
            addCell('p-4 font-semibold text-white max-w-xs truncate', doc.title || 'Untitled document');
            const categoryCell = document.createElement('td');
            categoryCell.className = 'p-4';
            const categoryBadge = document.createElement('span');
            categoryBadge.className = `px-2 py-0.5 rounded text-[9px] font-bold uppercase ${catBadge}`;
            categoryBadge.textContent = String(doc.category || 'general');
            categoryCell.appendChild(categoryBadge);
            tr.appendChild(categoryCell);
            const tagsCell = document.createElement('td');
            tagsCell.className = 'p-4';
            const tags = Array.isArray(doc.tags) ? doc.tags : [];
            if (tags.length) {
                tags.forEach((tag) => {
                    const tagBadge = document.createElement('span');
                    tagBadge.className = 'inline-block mr-1 mb-1 bg-gray-500/10 text-gray-400 px-1.5 py-0.5 rounded text-[9px]';
                    tagBadge.textContent = `#${String(tag)}`;
                    tagsCell.appendChild(tagBadge);
                });
            } else {
                tagsCell.textContent = '—';
                tagsCell.classList.add('text-gray-600');
            }
            tr.appendChild(tagsCell);
            addCell('p-4 font-bold text-gray-300', `${Number(doc.chunk_count) || 1} chunks`);
            const actionCell = document.createElement('td');
            actionCell.className = 'p-4 text-center';
            const deleteButton = document.createElement('button');
            deleteButton.type = 'button';
            deleteButton.className = 'text-rose-400 hover:text-rose-300 hover:bg-rose-500/10 p-1.5 rounded-lg transition-colors';
            deleteButton.title = 'Delete Document';
            deleteButton.setAttribute('aria-label', `Delete ${doc.title || 'knowledge document'}`);
            deleteButton.innerHTML = '<i data-lucide="trash-2" class="w-4 h-4"></i>';
            deleteButton.addEventListener('click', () => deleteKnowledgeDoc(String(doc.id || '')));
            actionCell.appendChild(deleteButton);
            tr.appendChild(actionCell);
            tbody.appendChild(tr);
        });
        lucide.createIcons();
    } catch (e) {
        if (requestId !== ragKnowledgeRequestId) return;
        renderRagKnowledgeMessage(tbody, `Failed to load knowledge base: ${e.message}`, 'error', true);
    }
};

const openAddKnowledgeModal = () => {
    document.getElementById('rag-add-modal').classList.remove('hidden');
};

const closeAddKnowledgeModal = () => {
    document.getElementById('rag-add-modal').classList.add('hidden');
};

const submitAddKnowledge = async (e) => {
    e.preventDefault();
    const title = document.getElementById('rag-add-title').value.trim();
    const category = document.getElementById('rag-add-category').value;
    const tagsStr = document.getElementById('rag-add-tags').value.trim();
    const content = document.getElementById('rag-add-content').value.trim();

    if (!title || !content) return;

    const tags = tagsStr ? tagsStr.split(',').map(t => t.trim()) : [];

    try {
        const res = await EchoTraceAPI.ragAddKnowledge(title, content, category, tags);
        if (res.success) {
            closeAddKnowledgeModal();
            document.getElementById('rag-add-form').reset();
            await refreshRagStats();
            await loadRagKnowledgeBase();
            alert("Document successfully indexed in RAG vector store!");
        } else {
            alert(res.error || "Failed to add document");
        }
    } catch (err) {
        alert("Error indexing document: " + err.message);
    }
};

const deleteKnowledgeDoc = async (docId) => {
    if (!confirm(`Are you sure you want to delete knowledge document '${docId}' from the vector store?`)) return;

    try {
        const res = await EchoTraceAPI.ragDeleteKnowledge(docId);
        if (res.success) {
            await refreshRagStats();
            await loadRagKnowledgeBase();
        } else {
            alert(res.error || "Failed to delete document");
        }
    } catch (e) {
        alert("Error deleting document: " + e.message);
    }
};

const reindexRagStore = async () => {
    try {
        const res = await EchoTraceAPI.ragReindex();
        if (res.success) {
            await refreshRagStats();
            await loadRagKnowledgeBase();
            alert("RAG Vector Store re-indexed successfully!");
        } else {
            alert(res.error || "Reindex failed");
        }
    } catch (e) {
        alert("Error re-indexing vector store: " + e.message);
    }
};

// ─── AUDIT HISTORY PAGE ────────────────────────────────────────────────────

let allAuditScans = [];
let filteredAuditScans = [];
let currentHistoryPage = 1;
const auditHistoryPerPage = 10;
let auditHistoryRequestSequence = 0;

const refreshAuditHistoryIfVisible = () => {
    const currentPage = (window.location.hash.substring(1) || '').split('?')[0];
    if (currentPage === 'audit-history' && EchoTraceAuth.isAuthenticated()) {
        loadAuditHistory();
    }
};

const showAuditHistoryStatus = (message, options = {}) => {
    const tbody = document.getElementById('audit-history-table-body');
    if (!tbody) return;

    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 7;
    cell.className = `p-8 text-center ${options.isError ? 'text-rose-300' : 'text-gray-400'}`;

    const messageElement = document.createElement('p');
    messageElement.textContent = message;
    cell.appendChild(messageElement);

    if (options.retry) {
        const retryButton = document.createElement('button');
        retryButton.type = 'button';
        retryButton.className = 'mt-4 text-xs bg-cyan-500/10 border border-cyan-500/30 text-cyan-300 px-4 py-2 rounded-lg hover:bg-cyan-500 hover:text-slate-950 transition-all';
        retryButton.textContent = 'Try Again';
        retryButton.addEventListener('click', loadAuditHistory);
        cell.appendChild(retryButton);
    }

    row.appendChild(cell);
    tbody.replaceChildren(row);
};

const loadAuditHistory = async () => {
    if (typeof EchoTraceAuth !== 'undefined' && typeof EchoTraceAuth.ready === 'function') {
        await EchoTraceAuth.ready();
    }
    if (!EchoTraceAuth.isAuthenticated()) return;

    const requestId = ++auditHistoryRequestSequence;
    if (!allAuditScans || allAuditScans.length === 0) {
        showAuditHistoryStatus('Loading audit history...');
    }
    let data = null;
    let lastError = null;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (requestId !== auditHistoryRequestSequence) return;
        try {
            data = await EchoTraceAPI.get('scan/history');
            if (data && data.success && Array.isArray(data.history)) {
                break;
            }
            lastError = new Error(data?.error || 'Invalid audit history response.');
        } catch (e) {
            lastError = e;
            if (e?.status === 401 || e?.status === 403 || e?.code === 'unauthorized') {
                break;
            }
            if (attempt < maxAttempts) {
                const delayMs = attempt * 300;
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        }
    }

    if (requestId !== auditHistoryRequestSequence) return;

    if (!data || !data.success || !Array.isArray(data.history)) {
        console.error('[EchoTrace] Audit history request failed:', lastError?.message || lastError);
        if (allAuditScans && allAuditScans.length > 0) {
            if (typeof showNotification === 'function') {
                showNotification('Unable to refresh audit history.', 'warning');
            }
            return;
        }
        allAuditScans = [];
        filteredAuditScans = [];
        currentHistoryPage = 1;
        updateAuditHistorySummary();
        document.getElementById('history-result-count').textContent = '0 scans';
        updateAuditHistoryPagination();
        showAuditHistoryStatus('Unable to load audit history. Check your connection and try again.', {
            isError: true,
            retry: true
        });
        return;
    }


    allAuditScans = data.history.filter(scan => scan && typeof scan === 'object');
    filteredAuditScans = [...allAuditScans];
    currentHistoryPage = 1;
    try {
        populateAuditHistoryTable();
        updateAuditHistorySummary();
    } catch (renderError) {
        // Keep the valid API data available for retry/filter actions. A render
        // problem is not an authentication or empty-history response.
        console.error('[EchoTrace] Audit history render failed:', renderError?.message || renderError);
        showAuditHistoryStatus('Audit history was loaded but could not be rendered. Please retry.', {
            isError: true,
            retry: true
        });
    }
};

const populateAuditHistoryTable = () => {
    const tbody = document.getElementById('audit-history-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (filteredAuditScans.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="7" class="p-8 text-center text-gray-500">
                    <div class="flex flex-col items-center justify-center gap-3">
                        <i data-lucide="inbox" class="w-12 h-12 text-gray-600"></i>
                        <p>No audit history found.</p>
                        <button onclick="openScanModal()" class="mt-2 text-xs bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 px-4 py-2 rounded-lg hover:bg-emerald-500 hover:text-white transition-all">
                            Open Screenshot Analyzer
                        </button>
                    </div>
                </td>
            </tr>
        `;
        document.getElementById('history-result-count').textContent = '0 scans';
        updateAuditHistoryPagination();
        if (window.lucide?.createIcons) window.lucide.createIcons();
        return;
    }

    // Pagination
    const startIdx = (currentHistoryPage - 1) * auditHistoryPerPage;
    const endIdx = startIdx + auditHistoryPerPage;
    const paginatedScans = filteredAuditScans.slice(startIdx, endIdx);

    paginatedScans.forEach(s => {
        const tr = document.createElement('tr');
        tr.className = "hover:bg-glassBorder/10 transition-colors";

        // Platform Badge
        const platform = String(s.platform || 'unknown').toLowerCase();
        const platformLabel = platform.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
        const productTitle = String(s.product_title || 'Untitled product');
        const safeProductTitle = productTitle.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
        const platformBadge = `<span class="px-2.5 py-1 text-[10px] font-bold rounded-lg border uppercase ${platform === 'amazon' ? 'bg-amber-500/10 border-amber-500/20 text-amber-400' :
                platform === 'shopee' ? 'bg-orange-500/10 border-orange-500/20 text-orange-400' :
                    platform === 'lazada' ? 'bg-blue-500/10 border-blue-500/20 text-blue-400' :
                        platform === 'ebay' ? 'bg-rose-500/10 border-rose-500/20 text-rose-400' :
                            'bg-sky-500/10 border-sky-500/20 text-sky-400'
            }">${platformLabel}</span>`;

        // Trust Score
        const parsedTrust = parseFloat(s.trust_score);
        const trustPct = Number.isFinite(parsedTrust) ? parsedTrust : 0;
        const trustClass = trustPct >= 80 ? 'text-emerald-400' : (trustPct >= 50 ? 'text-amber-400' : 'text-rose-400');

        // Risk Level
        const riskLevel = (s.risk_level || 'Low Risk').toUpperCase();
        const safeRiskLevel = escapeHtml(riskLevel);
        const riskClass = riskLevel.includes('HIGH') ? 'bg-rose-500/10 text-rose-400' :
            (riskLevel.includes('MEDIUM') ? 'bg-amber-500/10 text-amber-400' : 'bg-emerald-500/10 text-emerald-400');

        // Date formatting
        const parsedDate = new Date(s.scan_date);
        const date = Number.isNaN(parsedDate.getTime()) ? 'Date unavailable' : parsedDate.toLocaleDateString(undefined, {
            month: 'short', day: 'numeric', year: '2-digit', hour: '2-digit', minute: '2-digit'
        });

        // Review counts
        const fakeCount = parseInt(s.fake_count || 0);
        const genuineCount = parseInt(s.genuine_count || 0);
        const uncertainCount = parseInt(s.uncertain_count || 0);
        const totalReviews = fakeCount + genuineCount + uncertainCount;

        tr.innerHTML = `
            <td class="px-4 sm:px-6 py-4 whitespace-nowrap">${platformBadge}</td>
            <td class="px-4 sm:px-6 py-4 font-semibold text-white max-w-[220px] sm:max-w-xs truncate" title="${safeProductTitle}">${safeProductTitle}</td>
            <td class="px-4 sm:px-6 py-4 font-bold whitespace-nowrap ${trustClass}">${trustPct.toFixed(2)}%</td>
            <td class="px-4 sm:px-6 py-4 text-gray-400 text-xs whitespace-nowrap">
                <span class="text-rose-400">${fakeCount}</span> suspicious / <span class="text-emerald-400">${genuineCount}</span> genuine / <span class="text-amber-400">${uncertainCount}</span> uncertain
            </td>
            <td class="px-4 sm:px-6 py-4 text-gray-400 text-xs whitespace-nowrap">${date}</td>
            <td class="px-4 sm:px-6 py-4 whitespace-nowrap">
                <span class="px-2 py-1 text-[10px] font-bold rounded-lg ${riskClass}">
                    ${safeRiskLevel}
                </span>
            </td>
            <td class="px-4 sm:px-6 py-4 text-center whitespace-nowrap">
                <button type="button" class="audit-history-view text-xs bg-emeraldGreen/10 border border-emeraldGreen/30 text-emeraldGreen px-3 py-1.5 rounded-lg hover:bg-emeraldGreen hover:text-white transition-all whitespace-nowrap">
                    View Report
                </button>
            </td>
        `;
        const auditScanId = Number(s.id);
        if (Number.isInteger(auditScanId) && auditScanId > 0) {
            tr.querySelector('.audit-history-view').addEventListener('click', () => openDashboardFullReport(auditScanId));
        } else {
            tr.querySelector('.audit-history-view').disabled = true;
        }
        tbody.appendChild(tr);
    });

    // Update result count
    document.getElementById('history-result-count').textContent = `${filteredAuditScans.length} scan${filteredAuditScans.length !== 1 ? 's' : ''}`;

    // Update pagination
    updateAuditHistoryPagination();
    if (window.lucide?.createIcons) window.lucide.createIcons();
};

const filterAuditHistory = () => {
    const searchTerm = document.getElementById('history-search-bar').value.toLowerCase();
    const platformFilter = document.getElementById('history-platform-filter').value.toLowerCase();
    const trustFilter = document.getElementById('history-trust-filter').value;

    filteredAuditScans = allAuditScans.filter(s => {
        // Search filter
        const matchesSearch = !searchTerm ||
            String(s.product_title || '').toLowerCase().includes(searchTerm) ||
            String(s.platform || '').toLowerCase().includes(searchTerm);

        // Platform filter
        const matchesPlatform = !platformFilter || String(s.platform || '').toLowerCase() === platformFilter;

        // Trust score filter
        let matchesTrust = true;
        if (trustFilter) {
            const trustScore = parseFloat(s.trust_score);
            if (trustFilter === 'high') matchesTrust = trustScore >= 80;
            else if (trustFilter === 'medium') matchesTrust = trustScore >= 50 && trustScore < 80;
            else if (trustFilter === 'low') matchesTrust = trustScore < 50;
        }

        return matchesSearch && matchesPlatform && matchesTrust;
    });

    currentHistoryPage = 1;
    populateAuditHistoryTable();
};

const updateAuditHistorySummary = () => {
    // Total scans
    document.getElementById('history-total-scans').textContent = allAuditScans.length;

    // Average trust score
    if (allAuditScans.length > 0) {
        const avgTrust = allAuditScans.reduce((sum, s) => sum + parseFloat(s.trust_score || 0), 0) / allAuditScans.length;
        document.getElementById('history-avg-trust').textContent = `${avgTrust.toFixed(2)}%`;
    } else {
        document.getElementById('history-avg-trust').textContent = '0.0%';
    }

    // Total reviews analyzed
    let totalReviewsCount = 0;
    allAuditScans.forEach(s => {
        totalReviewsCount += parseInt(s.fake_count || 0) + parseInt(s.genuine_count || 0) + parseInt(s.uncertain_count || 0);
    });
    document.getElementById('history-total-reviews').textContent = totalReviewsCount;
};

const updateAuditHistoryPagination = () => {
    const totalPages = Math.ceil(filteredAuditScans.length / auditHistoryPerPage);
    const paginationEl = document.getElementById('history-pagination');
    const paginationInfoEl = document.getElementById('pagination-info');

    if (totalPages > 1) {
        paginationEl.classList.remove('hidden');
        paginationInfoEl.textContent = `Page ${currentHistoryPage} of ${totalPages}`;
    } else {
        paginationEl.classList.add('hidden');
    }
};

const nextHistoryPage = () => {
    const totalPages = Math.ceil(filteredAuditScans.length / auditHistoryPerPage);
    if (currentHistoryPage < totalPages) {
        currentHistoryPage++;
        populateAuditHistoryTable();
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }
};

const previousHistoryPage = () => {
    if (currentHistoryPage > 1) {
        currentHistoryPage--;
        populateAuditHistoryTable();
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }
};

// --- PERFORMANCE OPTIMIZATION ---

// Measure and log page performance
const measurePerformance = () => {
    const navigation = performance.getEntriesByType('navigation')[0];
    if (navigation) {
        const loadTime = Math.round(navigation.loadEventEnd || navigation.duration || 0);
        const domReady = Math.round(navigation.domContentLoadedEventEnd || 0);
        console.log(`[Performance] Page load time: ${loadTime}ms`);
        console.log(`[Performance] DOM ready time: ${domReady}ms`);
        if (loadTime > 3000) {
            console.warn('[Performance] Slow load detected. Consider clearing browser cache.');
        }
    }
};

// Fast cache clearing function
window.clearEchoTraceCache = () => {
    localStorage.setItem('forceRefresh', 'true');
    sessionStorage.clear();

    // Clear specific EchoTrace data
    const keysToRemove = [];
    for (let key in localStorage) {
        if (key.startsWith('echotrace_') || key.includes('maintenance')) {
            keysToRemove.push(key);
        }
    }
    keysToRemove.forEach(key => localStorage.removeItem(key));

    window.location.reload(true);
};

// Add performance measurement on load
window.addEventListener('load', measurePerformance);

// Quick debug info
console.log('[EchoTrace] Frontend version loaded: 20261022-13');

// =========================================================================
// PASTE REVIEWS SCANNER WORKFLOW (MOBILE + WEB)
// =========================================================================

let pasteReviewsParsed = [];
let pasteReviewsDebounceTimer = null;
let isPasteReviewsAnalyzing = false;
let pasteReviewsScanResult = null;
let pasteReviewsProgressInterval = null;

const openPasteReviewsModal = () => {
    const modal = document.getElementById('paste-reviews-modal');
    if (modal) {
        modal.classList.remove('hidden');
        modal.classList.add('flex');
        setResultsModalScrollLock(true);
        dismissPasteReviewsError();
        // Check if clipboard read is supported and update button
        const clipBtn = document.getElementById('paste-btn-clipboard');
        if (clipBtn) {
            clipBtn.style.display = (navigator?.clipboard?.readText) ? 'inline-flex' : 'none';
        }
        const body = document.getElementById('paste-reviews-body');
        if (body && !pasteReviewsScanResult) body.scrollTop = 0;
        if (window.lucide) lucide.createIcons();
    }
};

const closePasteReviewsModal = () => {
    const modal = document.getElementById('paste-reviews-modal');
    if (modal) {
        modal.classList.add('hidden');
        modal.classList.remove('flex');
    }
    const resultsOpen = document.getElementById('results-modal')?.classList.contains('flex');
    if (!resultsOpen) setResultsModalScrollLock(false);
};

const dismissPasteReviewsError = () => {
    const errEl = document.getElementById('paste-reviews-error');
    if (errEl) errEl.classList.add('hidden');
};

const showPasteReviewsError = (msg) => {
    const errEl = document.getElementById('paste-reviews-error');
    const textEl = document.getElementById('paste-reviews-error-text');
    if (errEl && textEl) {
        textEl.textContent = msg || 'An error occurred during review analysis.';
        errEl.classList.remove('hidden');
        errEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
};

const clearPasteReviewsInput = () => {
    const textarea = document.getElementById('paste-reviews-textarea');
    if (textarea) textarea.value = '';
    pasteReviewsParsed = [];
    updatePasteReviewsStats({ totalDetected: 0, validReviews: [], duplicateCount: 0, invalidCount: 0 });
    renderPasteReviewsPreview([]);
    dismissPasteReviewsError();
    const resultPanel = document.getElementById('paste-scan-result');
    if (resultPanel) resultPanel.classList.add('hidden');
    pasteReviewsScanResult = null;
};

const handlePasteFromClipboard = async () => {
    try {
        if (!navigator?.clipboard?.readText) {
            showPasteReviewsError('Clipboard access is not supported by your browser. Please paste manually (Ctrl+V or long-press).');
            return;
        }
        const text = await navigator.clipboard.readText();
        if (!text || !text.trim()) {
            showPasteReviewsError('Clipboard is empty or does not contain text.');
            return;
        }
        const textarea = document.getElementById('paste-reviews-textarea');
        if (textarea) {
            textarea.value = text;
            handlePasteReviewsInput();
        }
    } catch (err) {
        showPasteReviewsError('Could not read from clipboard: ' + (err.message || 'Permission denied') + '. Please paste manually.');
    }
};

const handlePasteReviewsInput = () => {
    clearTimeout(pasteReviewsDebounceTimer);
    pasteReviewsDebounceTimer = setTimeout(() => {
        const textarea = document.getElementById('paste-reviews-textarea');
        const text = textarea ? textarea.value : '';
        const charCount = text.length;
        const charStat = document.getElementById('paste-stat-chars');
        if (charStat) charStat.textContent = charCount.toLocaleString();

        if (typeof window.EchoTraceReviewParser !== 'object' || !window.EchoTraceReviewParser.parse) {
            console.error('[EchoTrace] EchoTraceReviewParser is not loaded.');
            return;
        }

        const parsed = window.EchoTraceReviewParser.parse(text);
        pasteReviewsParsed = parsed.validReviews;
        updatePasteReviewsStats(parsed);
        renderPasteReviewsPreview(parsed.validReviews);
    }, 200);
};

const updatePasteReviewsStats = (stats) => {
    const totalEl = document.getElementById('paste-stat-total');
    const validEl = document.getElementById('paste-stat-valid');
    const dupEl = document.getElementById('paste-stat-duplicates');
    const invEl = document.getElementById('paste-stat-invalid');
    const previewCountEl = document.getElementById('paste-preview-count');
    const analyzeBtn = document.getElementById('paste-btn-analyze');

    if (totalEl) totalEl.textContent = stats.totalDetected || 0;
    if (validEl) validEl.textContent = stats.validReviews ? stats.validReviews.length : 0;
    if (dupEl) dupEl.textContent = stats.duplicateCount || 0;
    if (invEl) invEl.textContent = stats.invalidCount || 0;
    if (previewCountEl) previewCountEl.textContent = stats.validReviews ? stats.validReviews.length : 0;

    const validCount = stats.validReviews ? stats.validReviews.length : 0;
    if (analyzeBtn) {
        analyzeBtn.disabled = validCount === 0 || validCount > 100 || isPasteReviewsAnalyzing;
    }
};

const renderPasteReviewsPreview = (reviews) => {
    const section = document.getElementById('paste-preview-section');
    const list = document.getElementById('paste-preview-list');
    if (!section || !list) return;

    if (!reviews || !reviews.length) {
        section.classList.add('hidden');
        list.innerHTML = '';
        return;
    }

    section.classList.remove('hidden');
    list.innerHTML = reviews.map((r, idx) => `
        <div class="paste-preview-card p-3 rounded-xl flex items-start justify-between gap-2.5 text-xs group transition-colors min-w-0">
            <div class="flex-1 min-w-0">
                <div class="flex flex-wrap items-center gap-2 mb-1">
                    <span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                        Review ${r.index || (idx + 1)}
                    </span>
                    <span class="text-[10px] text-gray-400">${(r.text || '').length} chars</span>
                </div>
                <p class="text-gray-200 leading-relaxed break-words whitespace-pre-wrap">${escapeHtml(r.text || '')}</p>
            </div>
            <button type="button" onclick="removePastedReview(${idx})"
                    aria-label="Remove review ${r.index || (idx + 1)}"
                    class="paste-remove-btn text-gray-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors shrink-0 -mr-1 -mt-1"
                    title="Remove this review">
                <i data-lucide="x" class="w-4 h-4"></i>
            </button>
        </div>
    `).join('');

    if (window.lucide) lucide.createIcons();
};

const removePastedReview = (index) => {
    if (index >= 0 && index < pasteReviewsParsed.length) {
        pasteReviewsParsed.splice(index, 1);
        // Re-index remaining
        pasteReviewsParsed.forEach((r, idx) => { r.index = idx + 1; });
        updatePasteReviewsStats({
            totalDetected: pasteReviewsParsed.length,
            validReviews: pasteReviewsParsed,
            duplicateCount: 0,
            invalidCount: 0
        });
        renderPasteReviewsPreview(pasteReviewsParsed);
    }
};

const submitPasteReviewsAnalysis = async () => {
    if (isPasteReviewsAnalyzing) return;

    if (!pasteReviewsParsed || !pasteReviewsParsed.length) {
        showPasteReviewsError('Please paste at least one valid customer review before analyzing.');
        return;
    }

    if (pasteReviewsParsed.length > 100) {
        showPasteReviewsError('A maximum of 100 reviews can be analyzed per scan. Please remove some reviews.');
        return;
    }

    const productName = (document.getElementById('paste-product-name')?.value || '').trim();
    const marketplace = document.getElementById('paste-marketplace')?.value || 'Other';
    const productUrl = (document.getElementById('paste-product-url')?.value || '').trim();

    isPasteReviewsAnalyzing = true;
    dismissPasteReviewsError();

    // UI state
    const analyzeBtn = document.getElementById('paste-btn-analyze');
    const analyzeBtnText = document.getElementById('paste-btn-analyze-text');
    const progressSection = document.getElementById('paste-progress-section');
    const resultPanel = document.getElementById('paste-scan-result');
    const elapsedEl = document.getElementById('paste-progress-elapsed');

    if (analyzeBtn) analyzeBtn.disabled = true;
    if (analyzeBtnText) analyzeBtnText.textContent = 'Analyzing...';
    if (resultPanel) resultPanel.classList.add('hidden');
    if (progressSection) progressSection.classList.remove('hidden');

    const startTime = Date.now();
    pasteReviewsProgressInterval = setInterval(() => {
        if (elapsedEl) {
            const sec = Math.round((Date.now() - startTime) / 1000);
            elapsedEl.textContent = `${sec}s elapsed`;
        }
    }, 1000);

    const reviewsPayload = pasteReviewsParsed.map((r, i) => ({
        id: `paste-${i + 1}`,
        text: r.text,
        author: `Pasted Review #${i + 1}`,
        rating: 0
    }));

    const payload = {
        url: '',
        reviews: reviewsPayload,
        metadata: {
            title: productName || `${marketplace} Pasted Reviews (${reviewsPayload.length} reviews)`,
            external_id: `paste-${marketplace.toLowerCase().replace(/\s+/g, '-')}-${Date.now()}`,
            marketplace: marketplace,
            product_url: productUrl,
            review_count: reviewsPayload.length
        },
        source: 'manual_paste',
        options: {
            detect_duplicates: true,
            show_explanations: true,
            detect_language: true,
            include_uncertain: true
        }
    };

    try {
        const result = await EchoTraceAPI.post('scan/manual-reviews', payload);
        if (!result || !result.success) {
            throw new Error(result?.error || 'AI analysis could not be completed.');
        }

        pasteReviewsScanResult = result;
        renderPasteReviewsResult(result);
        if (typeof refreshAuditHistoryIfVisible === 'function') {
            refreshAuditHistoryIfVisible();
        }
        if (typeof showNotification === 'function') {
            showNotification('Pasted reviews analyzed successfully!', 'success');
        } else if (typeof alert === 'function') {
            alert('Pasted reviews analyzed successfully!', 'success');
        }
    } catch (err) {
        console.error('[EchoTrace] Paste reviews scan error:', err);
        showPasteReviewsError(err.message || 'AI analysis failed. Please verify the AI service is running.');
    } finally {
        isPasteReviewsAnalyzing = false;
        clearInterval(pasteReviewsProgressInterval);
        pasteReviewsProgressInterval = null;
        if (progressSection) progressSection.classList.add('hidden');
        if (analyzeBtn) {
            analyzeBtn.disabled = !pasteReviewsParsed.length || pasteReviewsParsed.length > 100;
        }
        if (analyzeBtnText) analyzeBtnText.textContent = 'Analyze Reviews with AI';
        if (window.lucide) lucide.createIcons();
    }
};

const renderPasteReviewsResult = (result) => {
    const panel = document.getElementById('paste-scan-result');
    if (!panel) return;

    // Trust score display
    const trustScoreEl = document.getElementById('paste-result-trust-score');
    const genuineEl = document.getElementById('paste-result-genuine-count');
    const suspEl = document.getElementById('paste-result-suspicious-count');
    const uncertEl = document.getElementById('paste-result-uncertain-count');

    const trustScore = result.trust_score ?? result.report?.trust_score;
    const genuine = result.genuine_reviews ?? result.report?.genuine_reviews ?? 0;
    const suspicious = result.fake_reviews ?? result.suspicious_reviews ?? result.report?.fake_reviews ?? 0;
    const uncertain = result.uncertain_reviews ?? result.report?.uncertain_reviews ?? 0;

    if (trustScoreEl) {
        if (trustScore !== null && trustScore !== undefined) {
            const scoreNum = Math.round(Number(trustScore));
            trustScoreEl.textContent = `${scoreNum}%`;
            trustScoreEl.className = scoreNum >= 70
                ? 'text-2xl font-extrabold text-emerald-400'
                : scoreNum >= 40
                ? 'text-2xl font-extrabold text-amber-400'
                : 'text-2xl font-extrabold text-rose-400';
        } else {
            trustScoreEl.textContent = 'N/A';
            trustScoreEl.className = 'text-2xl font-extrabold text-gray-400';
        }
    }

    if (genuineEl) genuineEl.textContent = genuine;
    if (suspEl) suspEl.textContent = suspicious;
    if (uncertEl) uncertEl.textContent = uncertain;

    // Reviews list
    const listEl = document.getElementById('paste-result-reviews-list');
    const reviews = result.results || result.reviews || result.classified_reviews || [];
    if (listEl && reviews.length) {
        listEl.innerHTML = reviews.map((r, i) => {
            const rawLabel = r.classification || r.label || (r.is_fake ? 'SUSPICIOUS' : 'GENUINE');
            const label = String(rawLabel).replace(/\s*review$/i, '').toUpperCase();
            const badgeClass = label === 'GENUINE'
                ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30'
                : label === 'SUSPICIOUS' || label === 'FAKE'
                ? 'bg-rose-500/10 text-rose-400 border border-rose-500/30'
                : 'bg-amber-500/10 text-amber-400 border border-amber-500/30';
            const rawConf = r.confidence_score ?? r.confidence;
            const conf = rawConf !== undefined && rawConf !== null ? `${Math.round(Number(rawConf) <= 1 ? rawConf * 100 : rawConf)}%` : '';
            const reasons = Array.isArray(r.fake_reasons) ? r.fake_reasons.join(', ') : (r.explanation || '');
            return `
                <div class="paste-result-card p-3 rounded-xl text-xs space-y-1.5 min-w-0">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <span class="font-semibold text-gray-100">Review #${i + 1}</span>
                        <div class="flex items-center gap-2">
                            ${conf ? `<span class="text-[10px] text-gray-400 font-mono">${conf}</span>` : ''}
                            <span class="px-2 py-0.5 rounded text-[10px] font-bold ${badgeClass}">${label}</span>
                        </div>
                    </div>
                    <p class="text-gray-200 whitespace-pre-wrap break-words leading-relaxed">${escapeHtml(r.review_text || r.text || '')}</p>
                    ${reasons ? `<p class="text-[11px] text-gray-400 italic mt-1 border-t border-gray-800 pt-1.5 break-words">${escapeHtml(reasons)}</p>` : ''}
                </div>
            `;
        }).join('');
    }

    panel.classList.remove('hidden');
    panel.scrollIntoView({ behavior: 'smooth' });
    if (window.lucide) lucide.createIcons();
};

const openPasteReviewsFullReport = () => {
    if (pasteReviewsScanResult?.scan_id) {
        closePasteReviewsModal();
        if (typeof openDashboardFullReport === 'function') {
            openDashboardFullReport(pasteReviewsScanResult.scan_id);
        } else {
            console.error('[EchoTrace] openDashboardFullReport is not available.');
        }
    } else {
        showPasteReviewsError('Full report is not yet available. Analyze reviews first.');
    }
};

// Global bindings for inline event attributes
window.openPasteReviewsModal = openPasteReviewsModal;
window.closePasteReviewsModal = closePasteReviewsModal;
window.handlePasteReviewsInput = handlePasteReviewsInput;
window.handlePasteFromClipboard = handlePasteFromClipboard;
window.clearPasteReviewsInput = clearPasteReviewsInput;
window.removePastedReview = removePastedReview;
window.submitPasteReviewsAnalysis = submitPasteReviewsAnalysis;
window.dismissPasteReviewsError = dismissPasteReviewsError;
window.openPasteReviewsFullReport = openPasteReviewsFullReport;

