import { buildGoogleMapsHospitalSearchUrl, fetchPlaceSuggestions } from "./location-search.js";
import { clearHospitalMap, hospitalResultsSummary, renderHospitalResults } from "./hospital-ui.js";
import { escapeHtml, renderMarkdown } from "./markdown.js";
import { canonicalDoseTag } from "./dose-tag.js";
import { resolveApiBase } from "./api-base.js";
import { wallTimeToIso, formatWallDateTime } from "./symptom-time.js";
import { createWaterTracker } from "./water-tracker-ui.js";
import { createHydrationChart } from "./water-chart.js";
import { ensurePdfTools, ensureLeaflet, ensureCharts } from "./optional-assets.js";
import { setupPolishInteractions } from "./polish-interactions.js";
import { languages, initialLanguage, setLanguage, getLanguage, getLanguageInfo, translate } from "./localization.js";

const API_BASE = resolveApiBase(typeof window !== "undefined" ? window.APP_CONFIG : undefined);
const DELETE_ICON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v7m4-7v7M6 7l1 14h10l1-14M9 7V4h6v3"/></svg>';
const LS_CURRENT_USER_KEY = "dosebuddy_current_user";

const LS_ACCESS_TOKEN_KEY  = "dosebuddy_access_token";
const LS_REFRESH_TOKEN_KEY = "dosebuddy_refresh_token";
const LS_TOKEN_EXPIRES_KEY = "dosebuddy_token_expires"; // epoch ms

/** Store tokens after login/signup/refresh */
function storeTokens(accessToken, refreshToken, expiresInSeconds) {
    localStorage.setItem(LS_ACCESS_TOKEN_KEY,  accessToken);
    localStorage.setItem(LS_REFRESH_TOKEN_KEY, refreshToken);
    // Record absolute expiry time (subtract 30 s buffer for early refresh)
    const expiresAt = Date.now() + (expiresInSeconds - 30) * 1000;
    localStorage.setItem(LS_TOKEN_EXPIRES_KEY, String(expiresAt));
}

/** Clear all auth tokens (called on logout) */
function clearTokens() {
    localStorage.removeItem(LS_ACCESS_TOKEN_KEY);
    localStorage.removeItem(LS_REFRESH_TOKEN_KEY);
    localStorage.removeItem(LS_TOKEN_EXPIRES_KEY);
}

function getAccessToken()  { return localStorage.getItem(LS_ACCESS_TOKEN_KEY); }
function getRefreshToken() { return localStorage.getItem(LS_REFRESH_TOKEN_KEY); }

function isAccessTokenExpired() {
    const expiresAt = parseInt(localStorage.getItem(LS_TOKEN_EXPIRES_KEY) || "0", 10);
    return Date.now() >= expiresAt;
}

// In-flight refresh promise — prevents parallel refresh races
let _refreshPromise = null;

/**
 * Attempt to get a fresh access token using the refresh token.
 * Returns a token on success, null for a rejected/missing refresh token, or
 * undefined when the server could not be reached or could not complete the
 * request. Only a confirmed rejection ends the session.
 */
async function refreshAccessToken() {
    const refreshToken = getRefreshToken();
    if (!refreshToken) return null;
    if (_refreshPromise?.token === refreshToken) return _refreshPromise.promise;

    const attempt = (async () => {
        try {
            const res = await fetch(`${API_BASE}/auth/refresh`, {
                method:  "POST",
                headers: { "Content-Type": "application/json" },
                body:    JSON.stringify({ refreshToken })
            });

            // A logout or a different sign-in may finish while this request is
            // in flight. Its result must never replace that newer session.
            if (getRefreshToken() !== refreshToken) return undefined;
            if (res.status === 401 || res.status === 403) return null;
            if (!res.ok) return undefined;

            const data = await res.json();
            if (getRefreshToken() !== refreshToken) return undefined;
            if (typeof data?.accessToken !== "string" || !data.accessToken ||
                typeof data?.refreshToken !== "string" || !data.refreshToken ||
                !Number.isFinite(Number(data.expiresIn)) || Number(data.expiresIn) <= 0) return undefined;
            storeTokens(data.accessToken, data.refreshToken, data.expiresIn);
            return data.accessToken;
        } catch {
            // DNS, connection, and response failures do not prove the session
            // expired. Keep the refresh token for a later attempt.
            return undefined;
        }
    })();
    _refreshPromise = { token: refreshToken, promise: attempt };
    try { return await attempt; }
    finally { if (_refreshPromise?.promise === attempt) _refreshPromise = null; }
}

async function authFetch(url, options = {}) {
    const sessionEpoch = _jsonSessionEpoch;
    const ensureSession = () => {
        if (_jsonSessionEpoch !== sessionEpoch) throw new Error("Session changed. Please try again.");
    };

    // Refresh proactively if the token is about to expire
    if (isAccessTokenExpired()) {
        const newToken = await refreshAccessToken();
        ensureSession();
        if (newToken === null) {
            _handleAuthExpiry();
            throw new Error("Session expired. Please log in again.");
        }
        if (newToken === undefined) throw new Error("Connection unavailable. Please try again.");
    }

    const token = getAccessToken();
    const headers = {
        ...(options.headers || {}),
        ...(token ? { "Authorization": `Bearer ${token}` } : {})
    };

    // Allow database-backed medication changes enough time to complete before
    // the client gives up. The previous 5s cutoff could abort a valid write.
    const timeoutMs = options.timeout || 15000;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
        controller.abort();
    }, timeoutMs);

    const fetchOptions = {
        cache: "no-store",
        ...options,
        headers,
        signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
    };

    try {
        let response = await fetch(url, fetchOptions);
        clearTimeout(timeoutId);
        ensureSession();

        if (response.status === 401) {
            const newToken = await refreshAccessToken();
            ensureSession();
            if (newToken === null) {
                _handleAuthExpiry();
                throw new Error("Session expired. Please log in again.");
            }
            if (newToken === undefined) throw new Error("Connection unavailable. Please try again.");
            const retryHeaders = { ...headers, "Authorization": `Bearer ${newToken}` };

            // Set new timeout for retry
            const retryController = new AbortController();
            const retryTimeoutId = setTimeout(() => {
                retryController.abort();
            }, timeoutMs);

            try {
                response = await fetch(url, {
                    cache: "no-store",
                    ...options,
                    headers: retryHeaders,
                    signal: options.signal ? AbortSignal.any([retryController.signal, options.signal]) : retryController.signal
                });
                clearTimeout(retryTimeoutId);
                ensureSession();
            } catch (retryError) {
                clearTimeout(retryTimeoutId);
                throw retryError;
            }
        }

        return response;
    } catch (error) {
        clearTimeout(timeoutId);
        if (options.signal?.aborted) throw error;
        if (error.name === 'AbortError') {
            throw new Error(`Request timeout after ${(timeoutMs/1000).toFixed(1)}s. Please try again.`);
        }
        throw error;
    }
}

const _jsonCache = new Map();
const _jsonInflight = new Map();
const _jsonCacheEpoch = new Map();
let _jsonSessionEpoch = 0;

function clearCachedUserData() {
    _jsonSessionEpoch++;
    _jsonCache.clear();
    _jsonInflight.clear();
    _jsonCacheEpoch.clear();
}

async function fetchJsonCached(url, ttlMs = 15000) {
    const cached = _jsonCache.get(url);
    if (cached && Date.now() - cached.at < ttlMs) return cached.data;
    if (_jsonInflight.has(url)) return _jsonInflight.get(url);

    const epoch = _jsonCacheEpoch.get(url) || 0;
    const sessionEpoch = _jsonSessionEpoch;
    const isCurrent = () => _jsonSessionEpoch === sessionEpoch && (_jsonCacheEpoch.get(url) || 0) === epoch;
    const request = authFetch(url)
        .then(async res => {
            if (!isCurrent()) throw new Error("Request superseded by newer account or data");
            if (res.status === 404) {
                // Expected empty state for optional resources (e.g. /bmi/latest/:id before first calculation)
                const emptyData = null;
                if (isCurrent()) {
                    _jsonCache.set(url, { data: emptyData, at: Date.now() });
                }
                return emptyData;
            }
            if (!res.ok) throw new Error(`Request failed (${res.status})`);
            const data = await res.json();
            if (!isCurrent()) throw new Error("Request superseded by newer account or data");
            _jsonCache.set(url, { data, at: Date.now() });
            return data;
        })
        .finally(() => {
            if (_jsonInflight.get(url) === request) _jsonInflight.delete(url);
        });
    _jsonInflight.set(url, request);
    return request;
}

// A caregiver may revisit an already-open page after the patient changes a
// medicine on another device. Read shared state from the server on each visit.
async function fetchJsonFresh(url) {
    const sessionEpoch = _jsonSessionEpoch;
    const response = await authFetch(url);
    if (_jsonSessionEpoch !== sessionEpoch) throw new Error("Request superseded by newer account");
    if (!response.ok) throw new Error(`Request failed (${response.status})`);
    const data = await response.json();
    if (_jsonSessionEpoch !== sessionEpoch) throw new Error("Request superseded by newer account");
    return data;
}

function invalidateDataCache(...fragments) {
    const keys = new Set([..._jsonCache.keys(), ..._jsonInflight.keys()]);
    for (const key of keys) {
        if (fragments.some(fragment => key.includes(fragment))) {
            _jsonCache.delete(key);
            _jsonInflight.delete(key);
            _jsonCacheEpoch.set(key, (_jsonCacheEpoch.get(key) || 0) + 1);
        }
    }
}

/** Called when refresh token is expired or invalid — logs the user out */
function _handleAuthExpiry() {
    // Guard: only fire the expiry flow if we actually have a session to expire.
    // Prevents false "session expired" toasts during the signup/login flow
    // before currentUser has been fully committed.
    const hadSession = !!currentUser;
    clearTokens();
    clearCachedUserData();
    _notifSyncEpoch++;
    currentUser = null;
    caregiverChatReset();
    stopEmergencyLocationWatch();
    resetAiConversationForSession();
    saveToLS(LS_CURRENT_USER_KEY, null);
    showAuthView();
    if (hadSession) {
        showToast("Your session has expired. Please log in again.", "warning", 5000);
    }
}

let currentUser = null;
let languageSavePending = false;
let languagePreferenceRevision = 0;
const waterTracker = createWaterTracker({ apiBase: API_BASE, authFetch, getUser: () => currentUser, enablePush: () => enableDoseBuddyPush(), openModal, closeModal });
let logs = [];
let medsCache = [];
let medsCacheDate = null;
let _dashboardRenderId = 0;
let _historyRenderId = 0;
let _reportsRenderId = 0;
let _profileFetchedAt = 0;
// ─── Notification deduplication ──────────────────────────────────────────────
// firedReminderKeys   – Set of "userId-medId-YYYY-MM-DD-HH:MM" strings.
//   • Added when triggerDoseNotification fires (medicine-reminder event).
//   • Cleared only on logout or on a genuine calendar-day change.
//   • NEVER cleared just because renderDashboard() ran again.
//
// firedMissedAlertKeys – Set of "missed-userId-medId-YYYY-MM-DD-HH:MM" strings.
//   • Added when the PENDING→MISSED transition sound fires.
//   • Guarantees the missed-dose alert sound plays exactly ONCE per dose per session.
//   • Cleared on logout alongside firedReminderKeys.
//
// _lastScheduledDate – the calendar date string that was current the last time
//   scheduleMedicineReminders() built its timeout list.  Starts as "" (empty
//   string) so the first call does NOT trigger the new-day branch.
const firedReminderKeys    = new Set();
const firedMissedAlertKeys = new Set();
// Foreground alerts are for a page that was already visible when the dose
// became due. A reopened tab receives the server push/history instead of
// replaying the same banner and sound during the 30-minute catch-up window.
let _visibleSince = document.visibilityState === "hidden" ? Infinity : Date.now();
document.addEventListener("visibilitychange", () => {
    _visibleSince = document.visibilityState === "hidden" ? Infinity : Date.now();
});
window.addEventListener("pagehide", () => { _visibleSince = Infinity; });
window.addEventListener("pageshow", () => { _visibleSince = Date.now(); });
let _lastScheduledDate = "";   // "" means "never scheduled yet"
let _reminderIntervalId = null; // interval ID for checkReminders — cleared on logout
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && _reminderIntervalId) {
        clearInterval(_reminderIntervalId);
        _reminderIntervalId = null;
    } else if (document.visibilityState === "visible" && currentUser && !_reminderIntervalId) {
        _reminderIntervalId = setInterval(checkReminders, 60000);
    }
});

// ── Service Worker registration + system notification abstraction ─────────────
// Stored once on registration so every showDoseBuddySystemNotification() call
// can reuse it without re-awaiting navigator.serviceWorker.ready.
let _swRegistration = null;

/**
 * Register the DoseBuddy service worker.
 * Called once from the main DOMContentLoaded handler.
 * Safe to call multiple times — re-uses the same registration.
 */
function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) {
        return;
    }
    navigator.serviceWorker.register("./sw.js", { scope: "./" })
        .then(reg => {
            _swRegistration = reg;

            // Keep our reference up-to-date if the SW updates itself
            reg.addEventListener("updatefound", () => {
                _swRegistration = reg;
            });
        })
        .catch(err => {
            console.error("[DoseBuddy SW] Registration failed:", err.message, err);
        });

    // Also pick up an existing registration from a previous page load
    navigator.serviceWorker.ready.then(reg => {
        if (!_swRegistration) {
            _swRegistration = reg;
        }
    }).catch(err => {
        console.error("[DoseBuddy SW] Failed to get ready registration:", err.message);
    });
}

// Branded notification icon. The app ships no /favicon.ico file (the page icon is
// an inline data: SVG in index.html), so pointing notification icon/badge at
// "/favicon.ico" caused a failing network request for every notification. Reuse
// the same inline SVG here to keep the branded icon with zero network requests.
const NOTIFICATION_ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%2300A19B'/%3E%3Cg transform='translate(16%2C16) scale(0.9) translate(-12%2C-12)'%3E%3Cpath d='M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z' fill='none' stroke='white' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/g%3E%3C/svg%3E";

/**
 * Show a system (browser) notification using the Service Worker.
 * Falls back to direct 'new Notification()' if service worker fails.
 * Provides comprehensive error logging and user feedback.
 *
 * @param {string} title
 * @param {Object} options  — body, icon, tag, data, badge, etc.
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
async function showDoseBuddySystemNotification(title, options = {}) {
    try {
        if (!("Notification" in window)) {
            return { ok: false, reason: "unsupported" };
        }

        if (Notification.permission === "denied") {
            return { ok: false, reason: "permission-denied" };
        }

        if (Notification.permission !== "granted") {
            return { ok: false, reason: "permission-not-granted" };
        }

        // Try Service Worker method first
        if ("serviceWorker" in navigator) {
            try {
                // Use cached registration or fall back to the ready promise
                const reg = _swRegistration || await navigator.serviceWorker.ready;
                if (reg && typeof reg.showNotification === "function") {
                    await reg.showNotification(title, {
                        icon:  NOTIFICATION_ICON,
                        badge: NOTIFICATION_ICON,
                        ...options,
                    });

                    return { ok: true, method: "service-worker" };
                }
            } catch {
                // The direct Notification API below is the supported fallback.
            }
        }

        // Fallback: Direct Notification API
        try {
            const notification = new Notification(title, {
                icon: NOTIFICATION_ICON,
                badge: NOTIFICATION_ICON,
                ...options,
            });

            // Handle notification events
            notification.onerror = () => console.error("[DoseBuddy Notifications] Browser notification display failed.");
            notification.onclick = () => {
                window.focus();
                notification.close();
            };

            return { ok: true, method: "direct" };

        } catch (directError) {
            console.error("[DoseBuddy Notifications] Browser notification display failed.");
            return { ok: false, reason: "direct-notification-failed", error: directError };
        }

    } catch (err) {
        console.error("[DoseBuddy Notifications] Browser notification display failed.");
        return { ok: false, reason: "error", error: err };
    }
}
let weeklyChart = null;

// A caregiver's email field is a legacy hint, never proof of access. Resolve
// the patient from active, patient-approved relationships on every view load.
let dashboardPatientContext = null;
let pendingCaregiverInvitations = 0;
let _activityRenderId = 0;
async function resolveDashboardPatient() {
    if (!currentUser) return null;
    const accountId = currentUser.id;
    if (currentUser.role?.toUpperCase() !== "CAREGIVER") {
        dashboardPatientContext = { id: Number(currentUser.id), viewMedicationSchedule: true, viewAdherenceHistory: true };
        return dashboardPatientContext;
    }
    const response = await authFetch(`${API_BASE}/caregiver/patients`);
    if (currentUser?.id !== accountId) return null;
    if (!response.ok) throw new Error("Could not check patient sharing. Please try again.");
    const patients = await response.json();
    const available = Array.isArray(patients) ? patients.filter(p => Number.isSafeInteger(Number(p.patientId)) && Number(p.patientId) > 0) : [];
    const key = `dosebuddy.selectedPatient.${accountId}`;
    const savedId = Number(localStorage.getItem(key));
    const selected = available.find(p => Number(p.patientId) === savedId) || available[0] || null;
    pendingCaregiverInvitations = 0;
    if (!selected) {
        const invitations = await authFetch(`${API_BASE}/caregiver/invitations`);
        if (currentUser?.id !== accountId) return null;
        if (invitations.ok) {
            const pending = await invitations.json();
            pendingCaregiverInvitations = Array.isArray(pending) ? pending.length : 0;
        }
    }
    dashboardPatientContext = selected ? {
        id: Number(selected.patientId), name: String(selected.patientName || "Patient"),
        timeZone: String(selected.patientTimeZone || reminderZone()),
        viewMedicationSchedule: Boolean(selected.viewMedicationSchedule),
        viewAdherenceHistory: Boolean(selected.viewAdherenceHistory),
        viewSymptoms: Boolean(selected.viewSymptoms), viewWaterIntake: Boolean(selected.viewWaterIntake)
    } : null;
    const note = document.getElementById("caregiver-patient-note");
    if (note) {
        note.replaceChildren();
        if (available.length > 1) {
            const label = document.createElement("label");
            label.textContent = "Patient: ";
            const select = document.createElement("select");
            select.setAttribute("aria-label", "Selected patient");
            available.forEach(p => select.add(new Option(String(p.patientName || "Patient"), String(p.patientId))));
            select.value = String(selected.patientId);
            select.addEventListener("change", () => {
                localStorage.setItem(key, select.value);
                dashboardPatientContext = null;
                medsCache = [];
                medsCacheDate = null;
                invalidateDataCache("/medications/", "/logs/", "/activities/", "/streaks/");
                renderDashboard().catch(error => console.warn("Patient switch failed:", error));
            });
            label.append(select);
            note.append(label);
        } else note.textContent = selected ? `Patient: ${dashboardPatientContext.name}` :
            pendingCaregiverInvitations ? "Patient invitation awaiting acceptance" : "No patient linked";
    }
    return dashboardPatientContext;
}

async function renderCaregiverSharedHealth(root, selected, symptomLimit = 5) {
    if (!root) return;
    root.replaceChildren();
    if (!selected || (!selected.viewSymptoms && !selected.viewWaterIntake)) {
        root.hidden = root.id === "caregiver-shared-health";
        if (!root.hidden) root.textContent = "This patient has not shared symptom records or water intake. They can choose either permission in Care & Safety.";
        return;
    }
    root.hidden = false;
    const accountId = currentUser?.id;
    const patientId = selected.id;
    const heading = document.createElement("h2");
    heading.className = "card-title";
    heading.textContent = `Shared health records for ${selected.name || "patient"}`;
    const status = document.createElement("p");
    status.className = "card-subtitle";
    status.textContent = "Loading the latest shared records…";
    root.append(heading, status);
    const sections = [selected.viewWaterIntake ? "water" : null, selected.viewSymptoms ? "symptoms" : null].filter(Boolean);
    const results = await Promise.allSettled(sections.map(async section => {
        const response = await authFetch(`${API_BASE}/caregiver/patients/${patientId}/${section}`);
        if (!response.ok) throw new Error("Shared records are unavailable. Refresh to try again.");
        return response.json();
    }));
    if (currentUser?.id !== accountId || dashboardPatientContext?.id !== patientId || !root.isConnected) return;
    status.remove();
    for (let i = 0; i < sections.length; i++) {
        const section = document.createElement("section");
        const title = document.createElement("h3");
        title.className = "card-title";
        title.textContent = sections[i] === "water" ? "Water intake" : "Symptom records";
        section.append(title);
        const paragraph = document.createElement("p");
        if (results[i].status === "rejected") {
            paragraph.textContent = "Could not load this shared section. Refresh to try again.";
            section.append(paragraph);
        } else if (sections[i] === "water") {
            const water = results[i].value;
            paragraph.textContent = `Today: ${Number(water.totalMl || 0)} ml of ${Number(water.dailyGoalMl || 0)} ml goal`;
            section.append(paragraph);
            const history = document.createElement("p");
            history.textContent = (water.history || []).length
                ? `Last recorded days: ${water.history.map(day => `${day.localDate}: ${Number(day.totalMl)} ml`).join(" · ")}`
                : "No water recorded in the last seven days.";
            section.append(history);
        } else {
            const records = results[i].value.records || [];
            if (!records.length) {
                paragraph.textContent = "No symptom records shared yet.";
                section.append(paragraph);
            } else {
                const list = document.createElement("ul");
                for (const record of records.slice(0, symptomLimit)) {
                    const item = document.createElement("li");
                    item.textContent = `${record.symptom} · Severity ${record.severity}/10 · ${new Date(record.onsetAt).toLocaleString()}${record.medicationName ? ` · ${record.medicationName}` : ""}${record.notes ? ` · ${record.notes}` : ""}`;
                    list.append(item);
                }
                section.append(list);
                if (records.length > symptomLimit) {
                    const remaining = document.createElement("p");
                    remaining.textContent = `Showing ${symptomLimit} of ${records.length} recent records.`;
                    section.append(remaining);
                }
            }
        }
        root.append(section);
    }
}

const ACTIVITY_TYPES = {
    MEDICINE_ADDED:        { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z"/></svg>`, dot: "activity-dot-added",    badge: "badge-blue",   label: "Medicine Added"    },
    DOSE_TAKEN:            { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M4.5 12.75l6 6 9-13.5"/></svg>`, dot: "activity-dot-taken",    badge: "badge-green",  label: "Dose Taken"        },
    DOSE_MISSED:           { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/></svg>`, dot: "activity-dot-missed",   badge: "badge-red",    label: "Missed Dose"       },
    DOSE_SKIPPED:          { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M12 6v6l4 2m6-2a8 8 0 11-16 0 8 8 0 0116 0z"/></svg>`, dot: "activity-dot-skipped", badge: "badge-amber", label: "Dose Skipped"     },
    DOSE_SCHEDULED:        { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M6.75 3v2.25M17.25 3v2.253M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5"/></svg>`, dot: "activity-dot-pending",  badge: "badge-blue",   label: "Dose Scheduled"    },
    BMI_CALCULATED:        { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z"/></svg>`, dot: "activity-dot-bmi",      badge: "badge-purple", label: "BMI Updated"       },
    SYMPTOM_CHECK:         { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M21 8.25c0-2.485-2.099-4.5-4.688-4.5-1.935 0-3.597 1.126-4.312 2.733-.715-1.607-2.377-2.733-4.313-2.733C5.1 3.75 3 5.765 3 8.25c0 7.22 9 12 9 12s9-4.78 9-12z"/></svg>`, dot: "activity-dot-symptom",  badge: "badge-orange", label: "Symptom Check"     },
    AI_MEDICINE_INFO:      { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"/></svg>`, dot: "activity-dot-ai",       badge: "badge-purple", label: "Medicine Search"   },
    PROFILE_UPDATED:       { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"/></svg>`, dot: "activity-dot-profile",  badge: "badge-blue",   label: "Profile Updated"   },
    MEDICINE_DELETED:      { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0"/></svg>`, dot: "activity-dot-missed",   badge: "badge-red",    label: "Medicine Removed"  },
    PASSWORD_CHANGED:      { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z"/></svg>`, dot: "activity-dot-profile",  badge: "badge-green",  label: "Security Update"   },
    PRESCRIPTION_UPLOADED: { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"/></svg>`, dot: "activity-dot-added",    badge: "badge-blue",   label: "Prescription"      },
    VITALS_LOGGED:         { icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M3 12h2l2-7 3 14 3-10 2 3h6"/></svg>`, dot: "activity-dot-bmi",      badge: "badge-green",  label: "Vitals Logged"     },
};

function formatActivityTime(dateTimeStr) {
    const ts = new Date(dateTimeStr).getTime();
    const now = Date.now();
    const diff = now - ts;
    const mins = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (mins < 1) return "Just now";
    if (mins < 60) return `${mins}m ago`;
    if (hours < 24) return `${hours}h ago`;
    if (days === 1) return "Yesterday";
    if (days < 7) return `${days}d ago`;
    return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function getActivityDateGroup(dateTimeStr, zone = reminderZone(), now = new Date()) {
    const d = new Date(dateTimeStr);
    const today = reminderLocalParts(now, zone).date;
    const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    const eventDate = reminderLocalParts(d, zone).date;
    if (eventDate === today) return "Today";
    if (eventDate === yesterday) return "Yesterday";
    return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", timeZone: zone });
}

async function renderRecentActivity(context = null) {
    const container = document.getElementById("recent-activity-list");
    if (!container || !currentUser) return;
    const renderId = ++_activityRenderId;
    const accountId = currentUser.id;

    try {
        const selected = context || await resolveDashboardPatient();
        if (renderId !== _activityRenderId || currentUser?.id !== accountId) return;
        if (!selected) {
            container.textContent = "No patient activity is shared with this account yet.";
            return;
        }
        const response = await authFetch(`${API_BASE}/activities/recent/${selected.id}?limit=10`);
        if (!response.ok) {
            throw new Error("Failed to fetch activities");
        }

        const activities = await response.json();
        if (renderId !== _activityRenderId || currentUser?.id !== accountId ||
            (currentUser.role?.toUpperCase() === "CAREGIVER" && dashboardPatientContext?.id !== selected.id)) return;

        if (!activities || activities.length === 0) {
            container.innerHTML = `
                <div class="activity-empty">
                    <p class="activity-empty-text">No activity yet. Start by adding a medicine or marking a dose.</p>
                </div>`;
            return;
        }

        let html = "";
        let lastGroup = null;

        activities.forEach(activity => {
            const def = ACTIVITY_TYPES[activity.type] || (String(activity.type || "").startsWith("AI_")
                ? { ...ACTIVITY_TYPES.AI_MEDICINE_INFO, label: "AI Chat" }
                : { ...ACTIVITY_TYPES.PROFILE_UPDATED, label: "Activity" });
            const group = getActivityDateGroup(activity.createdAt, selected.timeZone || reminderZone());

            if (group !== lastGroup) {
                html += `<div class="activity-date-group">${group}</div>`;
                lastGroup = group;
            }

            const relatedType = String(activity.relatedEntityType || "").toUpperCase();
            const clickable = getViewForEntityType(relatedType) ? "activity-item--clickable" : "";
            const viewAttr = getViewForEntityType(relatedType);
            const navAttr = viewAttr ? `data-view="${viewAttr}" role="button" tabindex="0"` : "";

            html += `
                <div class="activity-item ${clickable}" ${navAttr}>
                    <div class="activity-icon-wrap ${def.dot}">
                        <span class="activity-icon-svg" aria-hidden="true">${def.icon}</span>
                    </div>
                    <div class="activity-info">
                        <div class="activity-name">${escapeHtml(String(activity.message || ""))}</div>
                        <div class="activity-meta">
                            <span class="activity-type-badge ${def.badge}">${def.label}</span>
                        </div>
                    </div>
                    <div class="activity-time" title="${new Date(activity.createdAt).toLocaleString()}">${formatActivityTime(activity.createdAt)}</div>
                </div>`;
        });

        container.innerHTML = html;

        container.querySelectorAll(".activity-item--clickable").forEach(item => {
            const handler = () => {
                const viewId = item.dataset.view;
                if (!viewId) return;
                switchView(viewId);
                document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
                document.querySelector(`.nav-btn[data-view="${viewId}"]`)?.classList.add("active");
            };
            item.addEventListener("click", handler);
            item.addEventListener("keydown", e => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handler();
                }
            });
        });

    } catch (error) {
        if (renderId !== _activityRenderId || currentUser?.id !== accountId) return;
        console.error("Error loading activities:", error);
        container.innerHTML = `
            <div class="activity-empty">
                <p class="activity-empty-text">Unable to load activity feed. Please try again later.</p>
            </div>`;
    }
}

async function refreshActivityFeed() {
    await renderRecentActivity();
}

function getViewForEntityType(entityType) {
    const mapping = {
        // There is no separate medicine detail/list view. Open the existing
        // dashboard, which contains today's medication schedule.
        "MEDICATION": "dashboard-view",
        "INTAKE_LOG": "history-view",
        "BMI_RECORD": "bmi-view",
        "USER": "profile-view",
        "PRESCRIPTION": "prescriptions-view"
    };
    return mapping[entityType] || null;
}

function logActivity(type, message, meta) {
}

let _isLogMissedDoseInFlight = false;
const _missedBatchAttemptAt = new Map();

async function logMissedDoseActivities(meds, todayStr) {
    if (!currentUser || currentUser.role === "CAREGIVER" || !Array.isArray(meds) || _isLogMissedDoseInFlight) return;
    const now = new Date();
    const nowMs = now.getTime();

    const missedEntries = [];

    meds.forEach(med => {
        let medTimes = med.times;
        if (typeof medTimes === "string") {
            try { medTimes = JSON.parse(medTimes); } catch { medTimes = []; }
        }
        if (!Array.isArray(medTimes)) return;
        medTimes.forEach(timeObj => {
            const rawTime = typeof timeObj === "string" ? timeObj : (timeObj.timeOfDay || timeObj.time || "");
            const timeStr = rawTime.substring(0, 5);
            if (!timeStr) return;
            const [h, m] = timeStr.split(":").map(Number);
            if (isNaN(h) || isNaN(m)) return;

            const scheduledAt = reminderInstant(todayStr, timeStr);
            const diffMinutes = (nowMs - scheduledAt) / 60000;

            if (diffMinutes >= 60) {
                const status = getDoseStatus(currentUser.id, med.id, todayStr, timeStr);
                if (status !== "TAKEN" && status !== "MISSED" && status !== "SKIPPED") {
                    missedEntries.push({
                        userId: currentUser.id,
                        medicationId: med.id,
                        date: todayStr,
                        time: timeStr
                    });
                }
            }
        });
    });

    const eligibleEntries = missedEntries.filter(entry => {
        const key = `${entry.userId}:${entry.medicationId}:${entry.date}:${entry.time}`;
        return Date.now() - (_missedBatchAttemptAt.get(key) || 0) >= 60_000;
    });
    if (eligibleEntries.length === 0) return;

    _isLogMissedDoseInFlight = true;
    try {
        for (const entry of eligibleEntries) {
            _missedBatchAttemptAt.set(`${entry.userId}:${entry.medicationId}:${entry.date}:${entry.time}`, Date.now());
        }
        for (const [key] of _missedBatchAttemptAt) {
            if (!key.includes(`:${todayStr}:`)) _missedBatchAttemptAt.delete(key);
        }
        const res = await authFetch(`${API_BASE}/logs/mark-missed-batch`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            timeout: 30000,
            body: JSON.stringify(eligibleEntries),
        });
        if (!res.ok) {
            console.warn("[DoseBuddy] Missed dose reconciliation failed:", res.status);
        } else {
            const result = await res.json().catch(() => ({}));
            if (Number(result.created) > 0) {
                invalidateDataCache("/logs/today/", "/logs/summary/", "/logs/adherence/", "/streaks/");
                renderDashboard().catch(error => console.warn("[DoseBuddy] Dashboard refresh after missed-dose batch failed:", error));
            }
        }
    } catch {
        console.error("[DoseBuddy] Missed dose reconciliation failed.");
    } finally {
        _isLogMissedDoseInFlight = false;
    }
}

// Removed: let scheduledTimeouts  = [];   // old system replaced by _doseTimers
let activeMissTimeouts = [];   // legacy - to be removed
let activeReminderAudio = null;
let audioUnlocked = false; // tracks whether browser autoplay has been unblocked
const _audioGestureEvents = ["click", "pointerdown", "touchstart", "keydown"];
let _audioUnlockHandler = null;

function _cleanupAudioGestureListeners() {
    if (_audioUnlockHandler) {
        _audioGestureEvents.forEach(evt => {
            document.removeEventListener(evt, _audioUnlockHandler);
        });
        _audioUnlockHandler = null;
    }
}
// Cached background-push subscription state. True once an active push_subscriptions
// row is known to exist for this browser. When true the OS notification (and its
// OS sound) is the authoritative alert, so the foreground page MP3 is suppressed to
// avoid a double audible alert for the same dose. Refreshed by ensurePushSubscription()
// and updateNotifPermissionStatus().
let hasActivePushSubscription = false;


function showToast(message, type = "success", duration = 3000) {
    const container = document.getElementById("toast-container");
    if (!container) return;

    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.setAttribute("role", "alert");

    const icons = {
        success: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`,
        error:   `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z"/></svg>`,
        warning: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126z"/></svg>`,
        info:    `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z"/></svg>`
    };

    toast.innerHTML = `
        <span class="toast-icon">${icons[type] || icons.info}</span>
        <span class="toast-message">${message}</span>
        <button class="toast-close" aria-label="Dismiss">&times;</button>
    `;

    container.appendChild(toast);

    requestAnimationFrame(() => toast.classList.add("toast-visible"));

    const dismiss = () => {
        toast.classList.remove("toast-visible");
        toast.classList.add("toast-hiding");
        setTimeout(() => toast.remove(), 300);
    };

    toast.querySelector(".toast-close").addEventListener("click", dismiss);
    setTimeout(dismiss, duration);
}

document.addEventListener("DOMContentLoaded", () => {
    currentUser = loadFromLS(LS_CURRENT_USER_KEY, null);
    if (currentUser && !currentUser.languageSyncAvailable) currentUser.language = initialLanguage();
    setupLanguageControls();
    setLanguage(currentUser?.languageSyncAvailable ? currentUser.language : initialLanguage()).catch(() => {});

    // ── JWT session guard ────────────────────────────────────────────────────
    // A returning user is only considered authenticated if we also have a valid
    // refresh token stored. If the refresh token is missing (cleared on logout
    // or by browser), treat them as logged-out even if the user object is cached.
    if (currentUser && !getRefreshToken()) {
        currentUser = null;
        saveToLS(LS_CURRENT_USER_KEY, null);
    }

    // ── Audio unlock ────────────────────────────────────────────────────────
    // Browsers block audio until the user has interacted with the page.
    // Prime the audio element only during a genuine user gesture. The browser
    // may reject playback until then; a later gesture can try again.
    _audioUnlockHandler = function unlockAudio() {
        primeAudioElement();
    };

    _audioGestureEvents.forEach(evt =>
        document.addEventListener(evt, _audioUnlockHandler, { once: false, passive: true })
    );
    setupAuthView();
    setupNav();
    setupMedicineForm();
    setupRefillDock();
    setupAiHandlers();
    setupBmiCalculator();
    setupVitals();
    setupDoctorHealthReport();
    setupQuickSymptomLogging();
    setupHamburgerMenu();
    setupThemeFromStorage();
    setupNotificationsUI();
    setupPrescriptionUpload();
    setupPolishInteractions();
    registerServiceWorker();   // register sw.js for system notifications

    setHamburgerVisible(!!currentUser);


    // ── Notification permission: never auto-request on load ─────────────────
    // Show one opt-in prompt after the signed-in view is ready. The prompt
    // scheduler deduplicates startup/login triggers and remembers dismissals.
    if (currentUser) {
        loadNotifStore(currentUser.id);
        refreshNotifBadge();
        syncMissedNotificationHistory().catch(err => console.warn("[Notif] History sync failed:", err));
        showAppViews();
        setThemeToggleVisible(true);
        // Restore an already granted device subscription independently of the
        // dashboard's medicine and profile requests.
        ensurePushSubscription();
        activateDashboardAfterTimeZoneSync(currentUser.id).catch(error => console.warn("Dashboard startup failed", error));
        scheduleNotificationPermissionPrompt();
    } else {
        showAuthView();
        setThemeToggleVisible(false);
    }
    if (currentUser && document.visibilityState !== "hidden") _reminderIntervalId = setInterval(checkReminders, 60000);

    // ── Proactive token refresh ────────────────────────────────────────────
    // Every 60 seconds, check whether the access token is within 60 seconds
    // of expiry and silently refresh it.  This prevents any protected API call
    // from hitting a 401 due to an expired token mid-session.
    setInterval(async () => {
        if (document.visibilityState === "hidden") return;
        if (!currentUser || !getRefreshToken()) return;
        if (isAccessTokenExpired()) {
            const newToken = await refreshAccessToken();
            if (newToken === null) {
                // Refresh token has also expired — force logout
                _handleAuthExpiry();
            }
        }
    }, 60000);
});

// Patient-controlled caregiver access and opt-in hospital search. Chat history
// is never read by this feature; updates are only sent from the explicit form.
async function loadCaregiverSupport() {
    const status = document.getElementById("caregiver-status");
    const patientPanel = document.getElementById("patient-caregiver-panel");
    const caregiverPanel = document.getElementById("caregiver-account-panel");
    if (!status || !currentUser) return;
    // Keep controls hidden until the backend confirms that the feature schema
    // is available. Otherwise the page looks interactive while every write
    // will be rejected by the migration gate.
    patientPanel.hidden = true;
    caregiverPanel.hidden = true;
    status.textContent = "Loading caregiver support…";
    try {
        if (currentUser.role === "PATIENT") {
            const response = await authFetch(`${API_BASE}/caregiver/relationships`);
            const data = await response.json();
            if (!response.ok) throw new Error(data.message || "Could not load caregiver access.");
            renderPatientCaregiverAccess(data);
        } else if (currentUser.role === "CAREGIVER") {
            const [invitesResponse, patientsResponse] = await Promise.all([
                authFetch(`${API_BASE}/caregiver/invitations`), authFetch(`${API_BASE}/caregiver/patients`)
            ]);
            const invites = await invitesResponse.json();
            const patients = await patientsResponse.json();
            if (!invitesResponse.ok || !patientsResponse.ok) throw new Error(invites.message || patients.message || "Could not load invitations.");
            renderCaregiverInvitations(invites, patients);
        } else {
            throw new Error("This area is available to patient and caregiver accounts.");
        }
        patientPanel.hidden = currentUser.role !== "PATIENT";
        caregiverPanel.hidden = currentUser.role !== "CAREGIVER";
        if (currentUser.role === "CAREGIVER") void loadCaregiverEmergencyEvents();
        status.textContent = "Caregiver information is up to date.";
    } catch (error) {
        const message = error.message || "Caregiver support is temporarily unavailable.";
        status.textContent = /caregiver.*migration|required.*migration/i.test(message)
            ? "Caregiver support is not activated on this server yet. The caregiver database migration must be applied before invitations, permissions, or alerts can work."
            : message;
    }
}

let caregiverUpdateRecipientIds = [];
function renderPatientCaregiverAccess(data) {
    const list = document.getElementById("caregiver-access-list");
    const updatePanel = document.getElementById("caregiver-update-panel");
    list.replaceChildren();
    const active = (data.relationships || []).filter(row => row.status === "ACTIVE");
    for (const row of data.relationships || []) {
        const item = document.createElement("section"); item.className = "caregiver-access-item";
        const heading = document.createElement("h3"); heading.textContent = `${row.caregiverName} · ${row.caregiverEmail}`; item.append(heading);
        if (row.status === "ACTIVE") {
            const form = document.createElement("div"); form.className = "caregiver-permission-editor";
            const permissionNames = ["viewMedicationSchedule", "viewAdherenceHistory", "viewSymptoms", "viewWaterIntake", "missedDoseAlerts", "patientApprovedChatAlerts"];
            const labels = ["View medication schedule", "View adherence history", "View symptom records", "View water intake and daily goal", "Missed-dose alerts", "Patient-approved updates"];
            for (let i = 0; i < permissionNames.length; i++) {
                const label = document.createElement("label"), input = document.createElement("input");
                input.type = "checkbox"; input.dataset.permission = permissionNames[i]; input.checked = Boolean(row[permissionNames[i]]);
                label.append(input, document.createTextNode(labels[i])); form.append(label);
            }
            const save = document.createElement("button"); save.type = "button"; save.className = "secondary-btn"; save.textContent = "Save permissions";
            save.addEventListener("click", async () => {
                const permissions = Object.fromEntries([...form.querySelectorAll("[data-permission]")].map(input => [input.dataset.permission, input.checked]));
                if (!window.confirm("I confirm these choices are my current consent for this caregiver to access the selected information and alerts.")) return;
                if (permissions.patientApprovedChatAlerts && !window.confirm("I consent to manually sending short patient-reported updates to this caregiver. No conversation transcript is sent.")) return;
                try {
                    const response = await authFetch(`${API_BASE}/caregiver/relationships/${row.relationshipId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ permissions, consentGiven: true, chatbotConsentGiven: permissions.patientApprovedChatAlerts }) });
                    const result = await response.json(); if (!response.ok) throw new Error(result.message || "Could not update permissions.");
                    document.getElementById("caregiver-status").textContent = "Permissions saved."; await loadCaregiverSupport();
                } catch (error) { document.getElementById("caregiver-status").textContent = error.message; }
            });
            const revoke = document.createElement("button"); revoke.type = "button"; revoke.className = "secondary-btn"; revoke.textContent = "Revoke access";
            revoke.addEventListener("click", async () => {
                if (!window.confirm(`Revoke access for ${row.caregiverName}?`)) return;
                try { const response = await authFetch(`${API_BASE}/caregiver/relationships/${row.relationshipId}`, { method: "DELETE" }); if (!response.ok) throw new Error("Could not revoke access."); await loadCaregiverSupport(); }
                catch (error) { document.getElementById("caregiver-status").textContent = error.message; }
            });
            item.append(form, save, revoke);
        } else { const state = document.createElement("p"); state.textContent = `Access ${String(row.status).toLowerCase()}.`; item.append(state); }
        list.append(item);
    }
    for (const invite of data.invitations || []) {
        const item = document.createElement("p"); item.textContent = `${invite.caregiverEmail}: ${invite.status}`;
        if (invite.status === "PENDING") { const cancel = document.createElement("button"); cancel.textContent = "Cancel invitation"; cancel.className = "secondary-btn"; cancel.type = "button"; cancel.addEventListener("click", async () => { const response = await authFetch(`${API_BASE}/caregiver/invitations/${invite.invitationId}`, { method: "DELETE" }); if (response.ok) loadCaregiverSupport(); else document.getElementById("caregiver-status").textContent = "Could not cancel invitation."; }); item.append(" ", cancel); }
        list.append(item);
    }
    caregiverUpdateRecipientIds = active.filter(x => x.patientApprovedChatAlerts).map(row => row.relationshipId);
    updatePanel.hidden = caregiverUpdateRecipientIds.length === 0;
    // BATCH2: empty state when no caregivers linked
    if (!(data.relationships || []).length && !(data.invitations || []).length) {
        const empA = document.createElement("div"); empA.className = "caregiver-empty-state";
        empA.innerHTML = `<svg width="32" height="32" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"/></svg><p>No caregivers linked yet. Invite a caregiver to get started.</p>`;
        list.append(empA);
    }
}

function renderCaregiverInvitations(invites, patients) {
    const invitations = document.getElementById("caregiver-invitations-list"), patientsList = document.getElementById("caregiver-patients-list");
    invitations.replaceChildren(); patientsList.replaceChildren();
    for (const row of invites) { const item = document.createElement("div"); item.className = "caregiver-access-item"; const title = document.createElement("p"); title.textContent = `Invitation from ${row.patientName}`; item.append(title);
        const grants = document.createElement("p"); grants.textContent = `Schedule: ${row.viewMedicationSchedule ? "yes" : "no"}; adherence: ${row.viewAdherenceHistory ? "yes" : "no"}; missed alerts: ${row.missedDoseAlerts ? "yes" : "no"}; patient-approved updates: ${row.patientApprovedChatAlerts ? "yes" : "no"}`; item.append(grants);
        const accept = document.createElement("button"); accept.type = "button"; accept.className = "primary-btn"; accept.textContent = "Accept invitation"; accept.addEventListener("click", async () => {
            accept.disabled = true;
            try {
                const response = await authFetch(`${API_BASE}/caregiver/invitations/${row.invitationId}/accept`, { method: "POST" });
                const result = await response.json();
                if (!response.ok) throw new Error(result.message || "Could not accept invitation.");
                await loadCaregiverSupport();
                if (document.getElementById("dashboard-view")?.classList.contains("active")) await renderDashboard();
            } catch (error) {
                document.getElementById("caregiver-status").textContent = error.message || "Could not accept invitation.";
                accept.disabled = false;
            }
        }); item.append(accept); invitations.append(item);
    }
    if (!invites.length) {
        const emp = document.createElement("div"); emp.className = "caregiver-empty-state";
        emp.innerHTML = `<svg width="28" height="28" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg><p>No pending invitations.</p>`;
        invitations.append(emp);
    }
    for (const row of patients) { const item = document.createElement("p"); item.textContent = `${row.patientName} · schedule ${row.viewMedicationSchedule ? "available" : "not shared"} · adherence ${row.viewAdherenceHistory ? "available" : "not shared"}`; patientsList.append(item); }
    if (!patients.length) {
        const emp = document.createElement("div"); emp.className = "caregiver-empty-state";
        emp.innerHTML = `<svg width="28" height="28" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"/></svg><p>No linked patients yet.</p>`;
        patientsList.append(emp);
    }
}

let hospitalSearchRun = 0, hospitalSearchAbort = null, hospitalSearchKey = null;
async function sendCaregiverHospitalSearch(payload, fallbackSearchText = "") {
    const key = JSON.stringify(payload);
    if (hospitalSearchKey === key && hospitalSearchAbort && !hospitalSearchAbort.signal.aborted) return;
    const run = ++hospitalSearchRun;
    hospitalSearchAbort?.abort();
    hospitalSearchAbort = new AbortController();
    hospitalSearchKey = key;
    const results = document.getElementById("hospital-results"), status = document.getElementById("hospital-status");
    // BATCH2: disable button during search to prevent duplicate submissions
    const _hsBtn = document.getElementById("hospital-search-btn");
    if (_hsBtn) { _hsBtn.disabled = true; _hsBtn.dataset.batch2Disabled = "1"; }
    clearHospitalMap(); results.replaceChildren(); status.textContent = "Searching hospital listings…";
    // A nearby search must not put the user's precise coordinates in a public Maps URL.
    const mapQuery = fallbackSearchText || payload.query || "";
    const externalLink = () => {
        if (!mapQuery) return;
        const link = document.createElement("a"); link.href = buildGoogleMapsHospitalSearchUrl(mapQuery);
        link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = "Search this area in Google Maps";
        results.append(link);
    };
    try {
        const signal = AbortSignal.any([hospitalSearchAbort.signal, AbortSignal.timeout(35000)]);
        const response = await authFetch(`${API_BASE}/locations/hospitals`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal, timeout: 35000
        });
        const data = await response.json().catch(() => ({}));
        if (run !== hospitalSearchRun) return;
        if (!response.ok) throw new Error(data.message || "Hospital search is unavailable.");
        if (!Array.isArray(data.hospitals) || !data.hospitals.length) {
            status.textContent = "No mapped hospitals were found near this place. Try another location.";
            externalLink(); return;
        }
        const leaflet = await ensureLeaflet().catch(() => null);
        if (run !== hospitalSearchRun) return;
        const rendered = renderHospitalResults(results, data.hospitals, data.searchLocation, leaflet,
            visibleCount => { status.textContent = hospitalResultsSummary(rendered.count, visibleCount); });
        status.textContent = hospitalResultsSummary(rendered.count, rendered.visibleCount());
    } catch (error) {
        if (run !== hospitalSearchRun || hospitalSearchAbort.signal.aborted) return;
        status.textContent = error.name === "TimeoutError" ? "Hospital search took too long. Please retry or try another location." : (error.message || "Hospital search is unavailable.");
        const retry = document.createElement("button"); retry.type = "button"; retry.className = "secondary-btn";
        retry.textContent = "Retry hospital search"; retry.addEventListener("click", () => sendCaregiverHospitalSearch(payload, fallbackSearchText));
        results.append(retry); externalLink();
    } finally {
        // BATCH2: re-enable search button after search completes or fails
        if (run === hospitalSearchRun) {
            hospitalSearchKey = null;
            hospitalSearchAbort = null;
            const _hsBtnF = document.getElementById("hospital-search-btn");
            if (_hsBtnF && _hsBtnF.dataset.batch2Disabled) { _hsBtnF.disabled = false; delete _hsBtnF.dataset.batch2Disabled; }
        }
    }
}

let caregiverEmergencyAccountTimer = null;
document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("profile-family-access")?.addEventListener("toggle", event => {
        clearInterval(caregiverEmergencyAccountTimer); caregiverEmergencyAccountTimer = null;
        if (event.currentTarget.open) {
            loadCaregiverSupport();
            if (String(currentUser?.role).toUpperCase() === "CAREGIVER") caregiverEmergencyAccountTimer = setInterval(() => {
                if (document.getElementById("profile-family-access")?.open) void loadCaregiverEmergencyEvents();
            }, 10000);
        }
    });
    document.getElementById("caregiver-invite-form")?.addEventListener("submit", async event => {
        event.preventDefault(); const status = document.getElementById("caregiver-status"); status.textContent = "Sending invitation…";
        const invitedEmail = document.getElementById("caregiver-invite-email").value.trim();
        const permissions = Object.fromEntries(["viewMedicationSchedule", "viewAdherenceHistory", "viewSymptoms", "viewWaterIntake", "missedDoseAlerts", "patientApprovedChatAlerts"].map(key => [key, Boolean(document.querySelector(`[name='cg-permission'][value='${key}']`)?.checked)]));
        try { const response = await authFetch(`${API_BASE}/caregiver/invitations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: invitedEmail, permissions, consentGiven: document.getElementById("caregiver-link-consent").checked, chatbotConsentGiven: document.getElementById("caregiver-chat-consent").checked }) }); const data = await response.json(); if (!response.ok) throw new Error(data.message || "Invitation could not be sent."); clearPendingCaregiverEmail(currentUser?.email, invitedEmail); status.textContent = "Invitation sent and pending acceptance."; event.target.reset(); await loadCaregiverSupport(); }
        catch (error) { status.textContent = error.message || "Invitation could not be sent. Your entries are still available."; }
    });
    document.getElementById("caregiver-send-update")?.addEventListener("click", async () => {
        const message = document.getElementById("caregiver-update-message").value.trim(), status = document.getElementById("caregiver-status");
        if (!message || !caregiverUpdateRecipientIds.length) { status.textContent = "Enter an update and approve a caregiver who can receive it."; return; }
        const button = document.getElementById("caregiver-send-update"); button.disabled = true;
        try {
            const results = await Promise.allSettled(caregiverUpdateRecipientIds.map(async relationshipId => {
                const response = await authFetch(`${API_BASE}/caregiver/chat-alerts`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ relationshipId, message, requestId: crypto.randomUUID() }) });
                const data = await response.json(); if (!response.ok) throw new Error(data.message || "Provider did not accept this update.");
            }));
            const accepted = results.filter(result => result.status === "fulfilled").length;
            status.textContent = `${accepted} of ${results.length} approved caregiver update(s) accepted by the provider.${accepted < results.length ? " Check caregiver notification access before trying again; some caregivers may already have received it." : ""}`;
            if (accepted === results.length) document.getElementById("caregiver-update-message").value = "";
        } finally { button.disabled = false; }
    });
    let selectedHospitalPlace = null;
    let cancelHospitalSuggestions = () => {};
    const submitHospitalSearch = () => {
        cancelHospitalSuggestions();
        const query = document.getElementById("hospital-query")?.value.trim() || "";
        const selected = selectedHospitalPlace?.label === query ? selectedHospitalPlace : null;
        if (!selected && query.length < 2) {
            hospitalSearchRun++;
            hospitalSearchAbort?.abort();
            hospitalSearchAbort = null;
            hospitalSearchKey = null;
            const searchButton = document.getElementById("hospital-search-btn");
            if (searchButton) { searchButton.disabled = false; delete searchButton.dataset.batch2Disabled; }
            clearHospitalMap();
            document.getElementById("hospital-results").replaceChildren();
            document.getElementById("hospital-status").textContent = "Enter at least two characters to search for a place.";
            return;
        }
        const payload = selected?.placeId ? { placeId: selected.placeId }
            : selected && Number.isFinite(selected.latitude) && Number.isFinite(selected.longitude)
                ? { latitude: selected.latitude, longitude: selected.longitude } : { query };
        sendCaregiverHospitalSearch(payload, query);
    };
    document.getElementById("hospital-search-btn")?.addEventListener("click", submitHospitalSearch);
    const hospitalInput = document.getElementById("hospital-query"), suggestionList = document.getElementById("hospital-suggestions");
    if (hospitalInput && suggestionList) {
        let suggestionTimer = 0, suggestionRequest = 0, suggestionAbort = null;
        const hideSuggestions = () => { suggestionList.replaceChildren(); suggestionList.hidden = true; hospitalInput.setAttribute("aria-expanded", "false"); };
        cancelHospitalSuggestions = () => {
            window.clearTimeout(suggestionTimer);
            suggestionRequest++;
            suggestionAbort?.abort();
            suggestionAbort = null;
            hideSuggestions();
        };
        const choosePlace = place => {
            selectedHospitalPlace = place;
            hospitalInput.value = place.label;
            submitHospitalSearch();
        };
        const autocompleteContainer = hospitalInput.closest(".hospital-autocomplete");
        const loadSuggestions = async () => {
            const query = hospitalInput.value.trim(), requestId = ++suggestionRequest;
            if (query.length < 3) { hideSuggestions(); return; }
            suggestionAbort?.abort(); suggestionAbort = new AbortController();
            const controller = suggestionAbort;
            document.getElementById("hospital-status").textContent = "Finding place suggestions…";
            try {
                const suggestions = await fetchPlaceSuggestions(query, () => authFetch(`${API_BASE}/locations/suggestions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query }), signal: controller.signal }), controller.signal);
                if (requestId !== suggestionRequest || query !== hospitalInput.value.trim()) return;
                document.getElementById("hospital-status").textContent = suggestions.length ? "Choose a place or press Search for the typed location." : "No suggestions found. Press Search to look up the place you typed.";
                render(suggestions);
            } catch (error) {
                if (error.name !== "AbortError" && requestId === suggestionRequest) {
                    hideSuggestions();
                    document.getElementById("hospital-status").textContent = error.message || "Place suggestions are unavailable. Press Search to look up the location you typed.";
                }
            }
        };
        const render = suggestions => {
            suggestionList.replaceChildren();
            for (const place of suggestions) {
                const option = document.createElement("button"); option.type = "button"; option.role = "option"; option.setAttribute("aria-selected", "false"); option.textContent = place.label;
                option.addEventListener("keydown", event => {
                    if (event.key === "ArrowUp") { event.preventDefault(); hospitalInput.focus(); }
                    if (event.key === "ArrowDown") { event.preventDefault(); option.nextElementSibling?.focus(); }
                });
                option.addEventListener("click", () => choosePlace(place)); suggestionList.append(option);
            }
            suggestionList.hidden = suggestionList.childElementCount === 0;
            hospitalInput.setAttribute("aria-expanded", String(!suggestionList.hidden));
        };
        hospitalInput.addEventListener("input", () => {
            selectedHospitalPlace = null; cancelHospitalSuggestions();
            if (hospitalInput.value.trim().length < 3) {
                document.getElementById("hospital-status").textContent = "";
                return;
            }
            suggestionTimer = window.setTimeout(loadSuggestions, 400);
        });
        hospitalInput.addEventListener("keydown", event => {
            if (event.key === "Escape") { hideSuggestions(); return; }
            if (event.key === "ArrowDown" && !suggestionList.hidden) { event.preventDefault(); suggestionList.querySelector('[role="option"]')?.focus(); return; }
            if (event.key === "Enter") {
                event.preventDefault();
                const focused = suggestionList.querySelector('[role="option"]:focus');
                if (focused) focused.click(); else { hideSuggestions(); submitHospitalSearch(); }
            }
        });
        autocompleteContainer?.addEventListener("focusout", event => {
            if (!autocompleteContainer.contains(event.relatedTarget)) window.setTimeout(hideSuggestions, 120);
        });
        hospitalInput.addEventListener("focus", () => { if (!hospitalSearchKey && hospitalInput.value.trim().length >= 3) { window.clearTimeout(suggestionTimer); suggestionTimer = window.setTimeout(loadSuggestions, 300); } });
    }
    document.getElementById("hospital-nearby-btn")?.addEventListener("click", () => {
        const status = document.getElementById("hospital-status");
        if (!navigator.geolocation) { status.textContent = "Location is unavailable in this browser. Search by city or neighborhood instead."; return; }
        status.textContent = "Allow location access to search nearby hospitals. Your coordinates are used only for this search.";
        navigator.geolocation.getCurrentPosition(position => sendCaregiverHospitalSearch({ latitude: position.coords.latitude, longitude: position.coords.longitude }), () => { status.textContent = "Location permission was denied or unavailable. Search by city or neighborhood instead."; }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
    });
});

window.addEventListener("beforeunload", () => {
    stopReminderAudio();
});

document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
        stopReminderAudio();
    }
});

function loadFromLS(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return fallback;
        return JSON.parse(raw);
    } catch (e) {
        console.error("Error parsing localStorage key:", key, e);
        return fallback;
    }
}

function saveToLS(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
}

function switchView(viewId) {

    // ── Route protection guard ──────────────────────────────────────────────
    // Protected views require an authenticated session (user object + valid
    // refresh token).  If either is missing, force the user to the login screen.
    const protectedViews = [
        "dashboard-view", "add-medicine-view", "reports-view",
        "history-view", "bmi-view", "vitals-view",
        "ai-view", "resources-view", "profile-view", "notifications-view"
    ];
    if (protectedViews.includes(viewId) && (!currentUser || !getRefreshToken())) {
        showAuthView();
        showToast("Please log in to access this page.", "warning", 3000);
        return;
    }

    stopReminderAudio();

    // Toggle a body class so CSS can lock .main-content scroll when the AI
    // chat view is active (on mobile the chat messages scroll internally,
    // not the whole page).
    document.body.classList.toggle("view-ai", viewId === "ai-view");

    document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
    const target = document.getElementById(viewId);
    if (target) target.classList.add("active");
    if (viewId !== "dashboard-view") document.getElementById("caregiver-emergency-popup")?.setAttribute("hidden", "");
    if (target && ["history-view", "reports-view"].includes(viewId)) {
        document.getElementById("main-content")?.scrollTo({ top: 0, behavior: "instant" });
        const heading = target.querySelector(".page-title");
        if (heading) { heading.setAttribute("tabindex", "-1"); heading.focus({ preventScroll: true }); }
    }

    if (!currentUser) return;

    if (viewId === "dashboard-view") {
        void refreshCaregiverDashboardEmergency();
        return renderDashboard();
    } else if (viewId === "history-view") {
        renderHistory();
    } else if (viewId === "reports-view") {
        renderReports();
    } else if (viewId === "vitals-view") {
        renderVitalsView();
    }
}

function showAuthView() {
    if (document.getElementById("emergency-help")?.hidden === false) closeEmergencyHelp();
    document.getElementById("caregiver-emergency-popup")?.setAttribute("hidden", "");
    caregiverDashboardEmergencyEvent = null;
    const authView = document.getElementById("auth-view");
    const appShell = document.getElementById("app-shell");
    document.querySelector(".skip-link")?.setAttribute("href", "#auth-view");

    if (authView) authView.classList.add("active");
    if (appShell) appShell.style.display = "none";

    // Auth view is strictly isolated to light theme
    document.body.classList.remove("dark-mode");

    const notif = document.querySelector(".notification-wrapper");
    if (notif) notif.style.display = "none";

    closeUserMenu();
    setHamburgerVisible(false);
    setThemeToggleVisible(false);

    const menu = document.getElementById("user-menu");
    if (menu) menu.style.display = "";
    setupGoogleSignIn();
}

function showAppViews() {
    const authView = document.getElementById("auth-view");
    const appShell = document.getElementById("app-shell");
    document.querySelector(".skip-link")?.setAttribute("href", "#main-content");

    if (authView) authView.classList.remove("active");
    if (appShell) appShell.style.display = "";  // let CSS grid handle it

    // Restore dashboard theme preference
    const stored = localStorage.getItem("theme");
    applyTheme(stored === "dark" ? "dark" : "light");

    const notif = document.querySelector(".notification-wrapper");
    if (notif) notif.style.display = "flex";

    updateUserMenuInfo();
    setHamburgerVisible(true);
    setThemeToggleVisible(true);
    updateProfileDropdown();
    void refreshCaregiverDashboardEmergency();
    void resumeEmergencyForeground();
    setTimeout(startOnboarding, 800);

    const menu = document.getElementById("user-menu");
    if (menu) menu.style.display = "flex";
}

function setupAuthView() {
    document.querySelectorAll("#auth-view .field-error, #auth-view .error-text").forEach(el => {
        el.setAttribute("role", "alert");
    });
    document.getElementById("go-signup-btn")?.addEventListener("click", () => {
        switchToSignupMode();
    });
    document.getElementById("go-login-btn")?.addEventListener("click", () => {
        switchToLoginMode();
    });

    const loginForm = document.getElementById("login-form");
    loginForm?.addEventListener("submit", async (e) => {
        e.preventDefault();
        clearLoginErrors();
        const email = document.getElementById("auth-email").value.trim().toLowerCase();
        const password = document.getElementById("auth-password").value;
        const authError = document.getElementById("auth-error");

        let valid = true;
        if (!email || !email.includes("@")) {
            showFieldError("login-email-error", "Please enter a valid email address.");
            valid = false;
        }
        if (!password || password.length < 6) {
            showFieldError("login-pw-error", "Password must be at least 6 characters.");
            valid = false;
        }
        if (!valid) return;

        const btn = document.getElementById("auth-submit-btn");
        setButtonLoading(btn, true, "Signing in...");
        try {
            await handleLoginApi(email, password, authError);
        } catch (err) {
            console.error(err);
            if (authError) authError.textContent = "Something went wrong. Please try again.";
        } finally {
            setButtonLoading(btn, false, "Sign In");
        }
    });

    setupSignupSteps();

    setupOtpVerification();
    setupForgotPassword();
    setupExistingEmailVerification();

    setupLegalModals();

    const suDobInput = document.getElementById("su-dob");
    if (suDobInput) {
        suDobInput.max = new Date().toISOString().split("T")[0];
    }

    document.getElementById("su-password")?.addEventListener("input", (e) => {
        updatePasswordStrength(e.target.value, "su-pw-fill", "su-pw-label", "su-pw-strength");
        const confirmVal = document.getElementById("su-confirm-password")?.value;
        const confirmError = document.getElementById("su-confirm-error");
        if (confirmVal && confirmVal === e.target.value) {
            if (confirmError) { confirmError.textContent = ""; confirmError.classList.remove("visible"); }
        }
    });

    document.getElementById("su-confirm-password")?.addEventListener("input", (e) => {
        const pwVal = document.getElementById("su-password")?.value;
        const confirmError = document.getElementById("su-confirm-error");
        if (confirmError && pwVal && e.target.value === pwVal) {
            confirmError.textContent = "";
            confirmError.classList.remove("visible");
        }
    });
}

function switchToLoginMode() {
    const page = document.querySelector(".auth-page");
    page?.classList.add("auth-mode-login");
    page?.classList.remove("auth-mode-signup", "google-consent-needed", "google-setup-active");
    document.getElementById("google-complete-form").hidden = true;
    const googleArea = document.getElementById("google-auth-area");
    if (googleArea?.dataset.ready) googleArea.hidden = false;
    document.getElementById("google-flow-label").dataset.i18n = "auth.google";
    document.getElementById("google-flow-label").textContent = translate("auth.google");
    document.getElementById("google-auth-unavailable").dataset.i18n = "auth.googleUnavailable";
    document.getElementById("google-auth-unavailable").textContent = translate("auth.googleUnavailable");
    document.getElementById("login-header").style.display = "block";
    document.getElementById("signup-header").style.display = "none";
    document.getElementById("login-form").style.display = "block";
    document.getElementById("signup-form").style.display = "none";
    document.getElementById("signup-switch-text").style.display = "none";
    document.getElementById("auth-error").textContent = "";

    const card = document.querySelector(".auth-card");
    if (card) card.classList.remove("auth-card-wide");
}

function switchToSignupMode() {
    const page = document.querySelector(".auth-page");
    page?.classList.add("auth-mode-signup");
    page?.classList.remove("auth-mode-login", "google-consent-needed", "google-setup-active");
    document.getElementById("google-complete-form").hidden = true;
    const googleArea = document.getElementById("google-auth-area");
    if (googleArea?.dataset.ready) googleArea.hidden = false;
    document.getElementById("google-flow-label").dataset.i18n = "auth.googleSignUp";
    document.getElementById("google-flow-label").textContent = translate("auth.googleSignUp");
    document.getElementById("google-auth-unavailable").dataset.i18n = "auth.googleSignupUnavailable";
    document.getElementById("google-auth-unavailable").textContent = translate("auth.googleSignupUnavailable");
    document.getElementById("login-header").style.display = "none";
    document.getElementById("signup-header").style.display = "block";
    document.getElementById("login-form").style.display = "none";
    document.getElementById("signup-form").style.display = "block";
    document.getElementById("signup-switch-text").style.display = "block";

    const card = document.querySelector(".auth-card");
    if (card) card.classList.add("auth-card-wide");

    goToSignupStep(1);
    document.getElementById("su-email").readOnly = false;
    document.getElementById("signup-password-fields").hidden = !registrationTicket;
    const step1Button = document.getElementById("step1-next-btn");
    step1Button.dataset.i18nTextNode = registrationTicket ? "auth.continue" : "auth.sendCode";
    step1Button.textContent = translate(step1Button.dataset.i18nTextNode);
}

function setupSignupSteps() {

    document.getElementById("step1-next-btn")?.addEventListener("click", async () => {
        const email = document.getElementById("su-email").value.trim().toLowerCase();
        const name = document.getElementById("su-name").value.trim();
        if (!name || name.length < 2 || !email.includes("@")) {
            showFieldError("su-email-error", "Enter your full name and a valid email address.");
            return;
        }
        if (registrationTicket && email === verifiedRegistrationEmail) {
            if (validateSignupStep1()) goToSignupStep(2);
            return;
        }
        registrationTicket = "";
        const btn = document.getElementById("step1-next-btn");
        setButtonLoading(btn, true, "Sending code...");
        try {
            const response = await fetch(`${API_BASE}/auth/registration/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, name }) });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.message || "Code delivery failed.");
            showOtpVerificationForm(email);
        } catch (error) { showFieldError("su-email-error", error.message || "Code delivery failed."); }
        finally { setButtonLoading(btn, false, "Send verification code"); }
    });

    document.getElementById("step2-next-btn")?.addEventListener("click", () => {
        if (validateSignupStep2()) goToSignupStep(3);
    });

    document.getElementById("step2-back-btn")?.addEventListener("click", () => goToSignupStep(1));
    document.getElementById("step3-back-btn")?.addEventListener("click", () => goToSignupStep(2));


    document.querySelectorAll(".role-card").forEach(card => {
        card.addEventListener("click", () => {
            document.querySelectorAll(".role-card").forEach(c => c.classList.remove("active"));
            card.classList.add("active");
            const role = card.dataset.role;
            document.getElementById("su-role").value = role;
            const caregiverNote = document.getElementById("caregiver-signup-note");
            if (caregiverNote) caregiverNote.hidden = role !== "CAREGIVER";
            const caregiverEmailGroup = document.getElementById("su-caregiver-email-group");
            if (caregiverEmailGroup) caregiverEmailGroup.style.display = role === "PATIENT" ? "block" : "none";
        });
    });


    document.querySelectorAll(".gender-card").forEach(card => {
        card.addEventListener("click", () => {
            document.querySelectorAll(".gender-card").forEach(c => c.classList.remove("active"));
            card.classList.add("active");
            document.getElementById("su-gender").value = card.dataset.value;
        });
    });


    const signupForm = document.getElementById("signup-form");
    signupForm?.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!validateSignupStep3()) return;

        const signupError = document.getElementById("signup-error");
        const submitBtn = document.getElementById("signup-submit-btn");
        setButtonLoading(submitBtn, true, "Creating account...");

        try {
            const phoneCode = document.getElementById("su-phone-code")?.value || "";
            const phoneNum = document.getElementById("su-phone")?.value.trim() || "";
            const phone = phoneNum ? `${phoneCode}${phoneNum}` : "";

            const emergencyCode = document.getElementById("su-emergency-code")?.value || "";
            const emergencyNum = document.getElementById("su-emergency")?.value.trim() || "";
            const emergencyContact = emergencyNum ? `${emergencyCode}${emergencyNum}` : "";

            const body = {
                name: document.getElementById("su-name").value.trim(),
                email: document.getElementById("su-email").value.trim().toLowerCase(),
                password: document.getElementById("su-password").value,
                role: document.getElementById("su-role").value || "PATIENT",
                phone,
                dob: normalizeDateInput(document.getElementById("su-dob")?.value),
                gender: document.getElementById("su-gender")?.value || "",
                emergencyContact,
                acceptedTerms: document.getElementById("su-terms")?.checked || false,
                language: getLanguage(),
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
            };
            body.registrationTicket = registrationTicket;

            const caregiverEmail = body.role === "PATIENT"
                ? document.getElementById("su-caregiver-email")?.value.trim() || ""
                : "";
            await handleSignupApi(body, signupError, caregiverEmail);
        } catch (err) {
            console.error(err);
            if (signupError) signupError.textContent = "Something went wrong. Please try again.";
        } finally {
            setButtonLoading(submitBtn, false, "Create Account");
        }
    });

    setupIntlCountryPickers();
}

const INTL_COUNTRIES = [
    { name: "India", code: "IN", dial: "+91" },
    { name: "United States", code: "US", dial: "+1" },
    { name: "United Kingdom", code: "GB", dial: "+44" },
    { name: "Canada", code: "CA", dial: "+1" },
    { name: "Australia", code: "AU", dial: "+61" },
    { name: "United Arab Emirates", code: "AE", dial: "+971" },
    { name: "Singapore", code: "SG", dial: "+65" },
    { name: "Germany", code: "DE", dial: "+49" },
    { name: "France", code: "FR", dial: "+33" },
    { name: "Japan", code: "JP", dial: "+81" },
    { name: "China", code: "CN", dial: "+86" },
    { name: "Brazil", code: "BR", dial: "+55" },
    { name: "South Africa", code: "ZA", dial: "+27" },
    { name: "Malaysia", code: "MY", dial: "+60" },
    { name: "Pakistan", code: "PK", dial: "+92" },
    { name: "Bangladesh", code: "BD", dial: "+880" },
    { name: "Saudi Arabia", code: "SA", dial: "+966" },
    { name: "Qatar", code: "QA", dial: "+974" },
    { name: "Kuwait", code: "KW", dial: "+965" },
    { name: "Oman", code: "OM", dial: "+968" },
    { name: "Bahrain", code: "BH", dial: "+973" },
    { name: "Sri Lanka", code: "LK", dial: "+94" },
    { name: "Nepal", code: "NP", dial: "+977" },
    { name: "New Zealand", code: "NZ", dial: "+64" },
    { name: "Ireland", code: "IE", dial: "+353" },
    { name: "Italy", code: "IT", dial: "+39" },
    { name: "Spain", code: "ES", dial: "+34" },
    { name: "Netherlands", code: "NL", dial: "+31" },
    { name: "Switzerland", code: "CH", dial: "+41" },
    { name: "Sweden", code: "SE", dial: "+46" },
    { name: "Norway", code: "NO", dial: "+47" },
    { name: "Denmark", code: "DK", dial: "+45" },
    { name: "Finland", code: "FI", dial: "+358" },
    { name: "South Korea", code: "KR", dial: "+82" },
    { name: "Indonesia", code: "ID", dial: "+62" },
    { name: "Philippines", code: "PH", dial: "+63" },
    { name: "Thailand", code: "TH", dial: "+66" },
    { name: "Vietnam", code: "VN", dial: "+84" },
    { name: "Mexico", code: "MX", dial: "+52" },
    { name: "Argentina", code: "AR", dial: "+54" },
    { name: "Colombia", code: "CO", dial: "+57" },
    { name: "Chile", code: "CL", dial: "+56" },
    { name: "Peru", code: "PE", dial: "+51" },
    { name: "Egypt", code: "EG", dial: "+20" },
    { name: "Nigeria", code: "NG", dial: "+234" },
    { name: "Kenya", code: "KE", dial: "+254" },
    { name: "Ghana", code: "GH", dial: "+233" },
    { name: "Turkey", code: "TR", dial: "+90" },
    { name: "Greece", code: "GR", dial: "+30" },
    { name: "Portugal", code: "PT", dial: "+351" },
    { name: "Poland", code: "PL", dial: "+48" },
    { name: "Austria", code: "AT", dial: "+43" },
    { name: "Belgium", code: "BE", dial: "+32" },
    { name: "Czech Republic", code: "CZ", dial: "+420" },
    { name: "Hungary", code: "HU", dial: "+36" },
    { name: "Romania", code: "RO", dial: "+40" },
    { name: "Israel", code: "IL", dial: "+972" },
    { name: "Hong Kong", code: "HK", dial: "+852" },
    { name: "Taiwan", code: "TW", dial: "+886" },
    { name: "Afghanistan", code: "AF", dial: "+93" },
    { name: "Albania", code: "AL", dial: "+355" },
    { name: "Algeria", code: "DZ", dial: "+213" },
    { name: "Andorra", code: "AD", dial: "+376" },
    { name: "Angola", code: "AO", dial: "+244" },
    { name: "Armenia", code: "AM", dial: "+374" },
    { name: "Azerbaijan", code: "AZ", dial: "+994" },
    { name: "Bahamas", code: "BS", dial: "+1-242" },
    { name: "Barbados", code: "BB", dial: "+1-246" },
    { name: "Belarus", code: "BY", dial: "+375" },
    { name: "Belize", code: "BZ", dial: "+501" },
    { name: "Benin", code: "BJ", dial: "+229" },
    { name: "Bhutan", code: "BT", dial: "+975" },
    { name: "Bolivia", code: "BO", dial: "+591" },
    { name: "Bosnia and Herzegovina", code: "BA", dial: "+387" },
    { name: "Botswana", code: "BW", dial: "+267" },
    { name: "Brunei", code: "BN", dial: "+673" },
    { name: "Bulgaria", code: "BG", dial: "+359" },
    { name: "Cambodia", code: "KH", dial: "+855" },
    { name: "Cameroon", code: "CM", dial: "+237" },
    { name: "Costa Rica", code: "CR", dial: "+506" },
    { name: "Croatia", code: "HR", dial: "+385" },
    { name: "Cyprus", code: "CY", dial: "+357" },
    { name: "Ecuador", code: "EC", dial: "+593" },
    { name: "Estonia", code: "EE", dial: "+372" },
    { name: "Ethiopia", code: "ET", dial: "+251" },
    { name: "Fiji", code: "FJ", dial: "+679" },
    { name: "Georgia", code: "GE", dial: "+995" },
    { name: "Guatemala", code: "GT", dial: "+502" },
    { name: "Iceland", code: "IS", dial: "+354" },
    { name: "Jamaica", code: "JM", dial: "+1-876" },
    { name: "Jordan", code: "JO", dial: "+962" },
    { name: "Kazakhstan", code: "KZ", dial: "+7" },
    { name: "Latvia", code: "LV", dial: "+371" },
    { name: "Lebanon", code: "LB", dial: "+961" },
    { name: "Lithuania", code: "LT", dial: "+370" },
    { name: "Luxembourg", code: "LU", dial: "+352" },
    { name: "Maldives", code: "MV", dial: "+960" },
    { name: "Malta", code: "MT", dial: "+356" },
    { name: "Mauritius", code: "MU", dial: "+230" },
    { name: "Monaco", code: "MC", dial: "+377" },
    { name: "Morocco", code: "MA", dial: "+212" },
    { name: "Panama", code: "PA", dial: "+507" },
    { name: "Paraguay", code: "PY", dial: "+595" },
    { name: "Serbia", code: "RS", dial: "+381" },
    { name: "Slovakia", code: "SK", dial: "+421" },
    { name: "Slovenia", code: "SI", dial: "+386" },
    { name: "Tanzania", code: "TZ", dial: "+255" },
    { name: "Uganda", code: "UG", dial: "+256" },
    { name: "Ukraine", code: "UA", dial: "+380" },
    { name: "Uruguay", code: "UY", dial: "+598" },
    { name: "Uzbekistan", code: "UZ", dial: "+998" },
    { name: "Zimbabwe", code: "ZW", dial: "+263" }
];

function setupIntlCountryPickers() {
    const pickers = document.querySelectorAll(".intl-country-picker");
    if (pickers.length === 0) return;

    pickers.forEach(picker => {
        const targetId = picker.dataset.target;
        const hiddenInput = document.getElementById(targetId);
        const btn = picker.querySelector(".intl-picker-btn");
        const dropdown = picker.querySelector(".intl-dropdown-menu");
        const searchInput = picker.querySelector(".intl-search-input");
        const listContainer = picker.querySelector(".intl-country-list");

        if (!btn || !dropdown || !listContainer) return;

        let selectedCountry = INTL_COUNTRIES.find(c => c.code === "IN") || INTL_COUNTRIES[0];

        function getFlagImgUrl(code) {
            return `https://flagcdn.com/w40/${code.toLowerCase()}.png`;
        }

        function updateTrigger(c) {
            selectedCountry = c;
            if (hiddenInput) {
                hiddenInput.value = c.dial;
                hiddenInput.dataset.country = c.code;
            }
            const flagSpan = btn.querySelector(".intl-flag-icon");
            const codeSpan = btn.querySelector(".intl-picker-code");
            if (flagSpan) {
                flagSpan.innerHTML = `<img src="${getFlagImgUrl(c.code)}" alt="${c.name}" class="intl-flag-img" onerror="this.style.display='none';">`;
            }
            if (codeSpan) {
                codeSpan.textContent = `${c.code} ${c.dial}`;
            }
        }

        function renderList(filtered) {
            if (filtered.length === 0) {
                listContainer.innerHTML = `<div class="intl-no-results">No countries found</div>`;
                return;
            }

            listContainer.innerHTML = filtered.map((c, i) => {
                const isSelected = c.code === selectedCountry.code;
                return `
                    <div class="intl-country-item ${isSelected ? 'selected' : ''}" data-code="${c.code}" data-index="${i}" role="option" aria-selected="${isSelected}">
                        <span class="intl-flag-icon"><img src="${getFlagImgUrl(c.code)}" alt="${c.name}" class="intl-flag-img" onerror="this.style.display='none';"></span>
                        <span class="intl-country-name">${escapeHtml(c.name)}</span>
                        <span class="intl-country-dial">${c.dial}</span>
                    </div>
                `;
            }).join("");

            listContainer.querySelectorAll(".intl-country-item").forEach(item => {
                item.addEventListener("click", (e) => {
                    e.stopPropagation();
                    const code = item.dataset.code;
                    const found = INTL_COUNTRIES.find(c => c.code === code);
                    if (found) {
                        updateTrigger(found);
                    }
                    closeDropdown();
                });
            });
        }

        function openDropdown() {
            document.querySelectorAll(".intl-dropdown-menu").forEach(d => {
                if (d !== dropdown) d.style.display = "none";
            });
            document.querySelectorAll(".intl-picker-btn").forEach(b => {
                if (b !== btn) b.setAttribute("aria-expanded", "false");
            });

            dropdown.style.display = "flex";
            btn.setAttribute("aria-expanded", "true");
            if (searchInput) {
                searchInput.value = "";
                renderList(INTL_COUNTRIES);
                setTimeout(() => searchInput.focus(), 50);
            }
        }

        function closeDropdown() {
            dropdown.style.display = "none";
            btn.setAttribute("aria-expanded", "false");
        }

        btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (dropdown.style.display === "flex") {
                closeDropdown();
            } else {
                openDropdown();
            }
        });

        if (searchInput) {
            searchInput.addEventListener("input", (e) => {
                const q = e.target.value.trim().toLowerCase();
                if (!q) {
                    renderList(INTL_COUNTRIES);
                    return;
                }
                const filtered = INTL_COUNTRIES.filter(c =>
                    c.name.toLowerCase().includes(q) ||
                    c.dial.toLowerCase().includes(q) ||
                    c.code.toLowerCase().includes(q)
                );
                renderList(filtered);
            });

            searchInput.addEventListener("keydown", (e) => {
                if (e.key === "Escape") {
                    closeDropdown();
                    btn.focus();
                } else if (e.key === "Enter") {
                    e.preventDefault();
                    const firstItem = listContainer.querySelector(".intl-country-item");
                    if (firstItem) firstItem.click();
                }
            });
        }

        // Initialize default (India)
        updateTrigger(selectedCountry);
    });

    document.addEventListener("click", (e) => {
        if (!e.target.closest(".intl-country-picker")) {
            document.querySelectorAll(".intl-dropdown-menu").forEach(d => d.style.display = "none");
            document.querySelectorAll(".intl-picker-btn").forEach(b => b.setAttribute("aria-expanded", "false"));
        }
    });
}

function goToSignupStep(step) {
    // Update panels
    for (let i = 1; i <= 3; i++) {
        const panel = document.getElementById(`signup-step-${i}`);
        if (panel) panel.style.display = i === step ? "block" : "none";
    }
    document.querySelectorAll(".signup-step").forEach(el => {
        const s = parseInt(el.dataset.step);
        el.classList.toggle("active", s === step);
        el.classList.toggle("completed", s < step);
    });
}

function validateSignupStep1() {
    clearSignupErrors();
    let valid = true;
    const name = document.getElementById("su-name").value.trim();
    const email = document.getElementById("su-email").value.trim();
    const password = document.getElementById("su-password").value;
    const confirmPassword = document.getElementById("su-confirm-password") ? document.getElementById("su-confirm-password").value : "";

    if (!name || name.length < 2) {
        showFieldError("su-name-error", "Please enter your full name (at least 2 characters).");
        valid = false;
    }
    if (!email || !email.includes("@") || !email.includes(".")) {
        showFieldError("su-email-error", "Please enter a valid email address.");
        valid = false;
    }
    if (!password || password.length < 8) {
        showFieldError("su-pw-error", "Password must be at least 8 characters.");
        valid = false;
    }
    if (!confirmPassword) {
        showFieldError("su-confirm-error", "Please confirm your password.");
        valid = false;
    } else if (password !== confirmPassword) {
        showFieldError("su-confirm-error", "Passwords do not match.");
        valid = false;
    }
    return valid;
}

function validateSignupStep2() {
    clearSignupErrors();
    let valid = true;
    const phoneNum = document.getElementById("su-phone")?.value.trim() || "";
    const emergencyNum = document.getElementById("su-emergency")?.value.trim() || "";
    const dob = document.getElementById("su-dob")?.value || "";

    if (phoneNum && !/^\d{7,15}$/.test(phoneNum)) {
        showFieldError("su-phone-error", "Please enter a valid phone number (digits only, 7–15 digits).");
        valid = false;
    }

    if (emergencyNum && !/^\d{7,15}$/.test(emergencyNum)) {
        showFieldError("su-emergency-error", "Please enter a valid emergency contact number.");
        valid = false;
    }

    if (dob) {
        const dobDate = new Date(dob);
        const today = new Date();
        if (dobDate >= today) {
            showFieldError("su-dob-error", "Date of birth must be in the past.");
            valid = false;
        }
        const minDate = new Date();
        minDate.setFullYear(minDate.getFullYear() - 120);
        if (dobDate < minDate) {
            showFieldError("su-dob-error", "Please enter a valid date of birth.");
            valid = false;
        }
    }
    return valid;
}

function validateSignupStep3() {
    clearSignupErrors();
    let valid = true;
    const termsChecked = document.getElementById("su-terms")?.checked;
    if (!termsChecked) {
        showFieldError("su-terms-error", "You must accept the Terms & Conditions to continue.");
        valid = false;
    }
    const role = document.getElementById("su-role")?.value || "PATIENT";
    const caregiverEmail = document.getElementById("su-caregiver-email");
    if (role === "PATIENT" && caregiverEmail?.value.trim() && !caregiverEmail.checkValidity()) {
        showFieldError("su-caregiver-email-error", "Enter a valid caregiver email address or leave this field empty.");
        valid = false;
    }
    return valid;
}

function showFieldError(id, message) {
    const el = document.getElementById(id);
    if (el) {
        el.textContent = message;
        el.classList.add("visible");
    }
}

function clearLoginErrors() {
    ["login-email-error", "login-pw-error", "auth-error"].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.textContent = ""; el.classList.remove("visible"); }
    });
}

function clearSignupErrors() {
    ["su-name-error","su-email-error","su-pw-error","su-confirm-error","su-phone-error","su-dob-error",
     "su-emergency-error","su-caregiver-email-error","su-terms-error","signup-error"].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.textContent = ""; el.classList.remove("visible"); }
    });
}

function setButtonLoading(btn, loading, text) {
    if (!btn) return;
    btn.disabled = loading;
    if (loading) {
        btn.dataset.originalHtml = btn.innerHTML;
        btn.innerHTML = `<span class="btn-spinner"></span>${text}`;
    } else {
        if (btn.dataset.originalHtml) {
            btn.innerHTML = btn.dataset.originalHtml;
        } else {
            btn.textContent = text;
        }
    }
}

function updatePasswordStrength(val, fillId, labelId, wrapId) {
    const wrap = document.getElementById(wrapId);
    const fill = document.getElementById(fillId);
    const lbl  = document.getElementById(labelId);
    if (!wrap || !fill || !lbl) return;

    if (!val) { wrap.style.display = "none"; lbl.textContent = ""; return; }
    wrap.style.display = "flex";

    let score = 0;
    if (val.length >= 8)          score++;
    if (/[A-Z]/.test(val))        score++;
    if (/[0-9]/.test(val))        score++;
    if (/[^A-Za-z0-9]/.test(val)) score++;

    const levels = [
        { pct: "25%",  color: "#ef4444", label: "Weak"   },
        { pct: "50%",  color: "#f59e0b", label: "Fair"   },
        { pct: "75%",  color: "#00A19B", label: "Good"   },
        { pct: "100%", color: "#22c55e", label: "Strong" },
    ];
    const lvl = levels[Math.max(0, score - 1)];
    fill.style.width      = lvl.pct;
    fill.style.background = lvl.color;
    lbl.textContent       = lvl.label;
    lbl.style.color       = lvl.color;
}

function setupLegalModals() {

    document.getElementById("google-open-terms-btn")?.addEventListener("click", () => {
        document.getElementById("terms-modal").style.display = "flex";
        document.body.style.overflow = "hidden";
    });

    document.getElementById("open-terms-btn")?.addEventListener("click", (e) => {
        e.preventDefault();
        document.getElementById("terms-modal").style.display = "flex";
        document.body.style.overflow = "hidden";
    });


    document.getElementById("open-privacy-signup-btn")?.addEventListener("click", (e) => {
        e.preventDefault();
        document.getElementById("privacy-signup-modal").style.display = "flex";
        document.body.style.overflow = "hidden";
    });


    document.getElementById("terms-modal-close")?.addEventListener("click", () => {
        document.getElementById("terms-modal").style.display = "none";
        document.body.style.overflow = "";
    });
    document.getElementById("terms-modal-accept-btn")?.addEventListener("click", () => {
        document.getElementById("terms-modal").style.display = "none";
        document.body.style.overflow = "";
        // Auto-check the terms checkbox
        const cb = document.getElementById("su-terms");
        if (cb) cb.checked = true;
        const errEl = document.getElementById("su-terms-error");
        if (errEl) { errEl.textContent = ""; errEl.classList.remove("visible"); }
    });

    document.getElementById("privacy-signup-modal-close")?.addEventListener("click", () => {
        document.getElementById("privacy-signup-modal").style.display = "none";
        document.body.style.overflow = "";
    });
    document.getElementById("privacy-signup-modal-accept-btn")?.addEventListener("click", () => {
        document.getElementById("privacy-signup-modal").style.display = "none";
        document.body.style.overflow = "";
    });

    ["terms-modal", "privacy-signup-modal"].forEach(id => {
        document.getElementById(id)?.addEventListener("click", (e) => {
            if (e.target.id === id) {
                e.target.style.display = "none";
                document.body.style.overflow = "";
            }
        });
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            ["terms-modal", "privacy-signup-modal"].forEach(id => {
                const el = document.getElementById(id);
                if (el && el.style.display !== "none") {
                    el.style.display = "none";
                    document.body.style.overflow = "";
                }
            });
        }
    });
    // BATCH2: Global Escape key — close any open standard modal
    document.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        // Check prescription modal first (highest z-index)
        const prxOverlay = document.getElementById("prx-modal-overlay");
        if (prxOverlay && prxOverlay.style.display !== "none" && prxOverlay.classList.contains("prx-modal-open")) {
            if (typeof closePrescriptionModal === "function") closePrescriptionModal();
            return;
        }
        // Close topmost open .modal
        const openModals = Array.from(document.querySelectorAll(".modal.modal-open"));
        if (openModals.length > 0) {
            const top = openModals[openModals.length - 1];
            // Never Escape-close destructive confirmation dialogs
            if (top.id !== "modal-delete-conversation") {
                if (typeof closeModal === "function") closeModal(top.id);
            }
        }
    });
}

const PENDING_CAREGIVER_EMAIL_KEY = "dosebuddy.pendingCaregiverInvite";

function rememberPendingCaregiverEmail(patientEmail, caregiverEmail) {
    try {
        if (!caregiverEmail) {
            sessionStorage.removeItem(PENDING_CAREGIVER_EMAIL_KEY);
            return;
        }
        sessionStorage.setItem(PENDING_CAREGIVER_EMAIL_KEY, JSON.stringify({
            patientEmail: String(patientEmail || "").trim().toLowerCase(),
            caregiverEmail: String(caregiverEmail).trim()
        }));
    } catch { /* Signup remains available when browser storage is disabled. */ }
}

function prefillPendingCaregiverEmail() {
    const input = document.getElementById("caregiver-invite-email");
    if (!input || input.value || currentUser?.role !== "PATIENT") return;
    try {
        const pending = JSON.parse(sessionStorage.getItem(PENDING_CAREGIVER_EMAIL_KEY) || "null");
        if (!pending || pending.patientEmail !== String(currentUser.email || "").trim().toLowerCase()) return;
        input.value = pending.caregiverEmail || "";
    } catch { /* Ignore malformed or unavailable session storage. */ }
}

function clearPendingCaregiverEmail(patientEmail, invitedEmail) {
    try {
        const pending = JSON.parse(sessionStorage.getItem(PENDING_CAREGIVER_EMAIL_KEY) || "null");
        if (pending?.patientEmail === String(patientEmail || "").trim().toLowerCase()
            && pending?.caregiverEmail?.toLowerCase() === String(invitedEmail || "").trim().toLowerCase()) {
            sessionStorage.removeItem(PENDING_CAREGIVER_EMAIL_KEY);
        }
    } catch { /* Invitation completion must not depend on browser storage. */ }
}

async function handleSignupApi(body, errorElem, caregiverEmail = "") {
    try {
        const res = await fetch(`${API_BASE}/auth/signup`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
            if (errorElem) errorElem.textContent = data.message || "Signup failed.";
            return;
        }

        // Keep this optional signup value in this browser session only. It is
        // not sent to the API and does not create a relationship or invitation.
        rememberPendingCaregiverEmail(body.email, body.role === "PATIENT" ? caregiverEmail : "");

        // If the backend requires email verification (OTP)
        if (data.requiresVerification) {
            showOtpVerificationForm(data.email || body.email);
            return;
        }

        if (data.accessToken && data.refreshToken) {
            completeLoginFromResponse(data);
        } else {
            if (errorElem) errorElem.textContent = data.message || "Signup succeeded, but session tokens were missing.";
        }
    } catch (err) {
        console.error("[Signup] Request failed:", err);
        if (errorElem) errorElem.textContent = "Unable to connect to the server. Please check your connection.";
    }
}

async function handleLoginApi(email, password, errorElem) {
    try {
        const res = await fetch(`${API_BASE}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, password })
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
            // If email not verified, show OTP verification form
            if (res.status === 403 && data.requiresVerification) {
                showOtpVerificationForm(data.email || email);
                return;
            }

            if (errorElem) errorElem.textContent = data.message || "Login failed.";
            return;
        }

        completeLoginFromResponse(data);
    } catch (err) {
        console.error("[Login] Request failed:", err);
        if (errorElem) errorElem.textContent = "Unable to connect to the server. Please check your connection.";
    }
}

// ── Complete Login (shared by signup-verify and login) ────────────────────────
function completeLoginFromResponse(user) {
    if (user.accessToken && user.refreshToken) {
        storeTokens(user.accessToken, user.refreshToken, user.expiresIn || 900);
    } else {
        showToast("Login error: no authentication token received.", "error");
        return;
    }

    currentUser = user;
    currentUser.language = user.languageSyncAvailable ? user.language : initialLanguage();
    setLanguage(currentUser.language).catch(() => {});
    clearCachedUserData();
    resetAiConversationForSession();
    loadAiConversationLocally();
    saveToLS(LS_CURRENT_USER_KEY, currentUser);
    // A sign-in is a new foreground session. Do not replay a dose that became
    // due while the login screen was open (or during a previous sign-in).
    _visibleSince = Date.now();

    // Load this user's persisted in-app notifications and refresh the badge
    loadNotifStore(currentUser.id);
    refreshNotifBadge();
    syncMissedNotificationHistory().catch(err => console.warn("[Notif] Missed history sync failed:", err));

    showAppViews();
    ensurePushSubscription();
    activateDashboardAfterTimeZoneSync(user.id).catch(error => console.warn("Dashboard startup failed", error));
    showToast(`Welcome${currentUser.name ? ", " + currentUser.name : ""}!`, "success", 3000);

    // Restart the checkReminders safety-net interval if it was cleared on logout.
    if (document.visibilityState !== "hidden" && !_reminderIntervalId) {
        _reminderIntervalId = setInterval(checkReminders, 60000);
    }

    scheduleNotificationPermissionPrompt();

}

async function activateDashboardAfterTimeZoneSync(userId) {
    // The signed-in profile already carries the last saved zone. Render from it
    // immediately; a slow zone/profile request must not hold the whole app.
    const initialZone = currentUser?.timeZone;
    const initialLanguageCode = currentUser?.language;
    const dashboard = switchView("dashboard-view");
    const zoneSync = syncBrowserTimeZone();
    const profileRequest = fetchFullProfile(userId);
    await dashboard;
    await zoneSync;
    if (!currentUser || String(currentUser.id) !== String(userId)) return;
    if (currentUser.timeZone !== initialZone) await renderDashboard();
    const profile = await profileRequest;
    if (!profile || !currentUser || String(currentUser.id) !== String(userId)) return;
    const syncedZone = currentUser.timeZone !== initialZone ? currentUser.timeZone : null;
    const locallyChangedLanguage = languageSavePending || currentUser.language !== initialLanguageCode
        ? currentUser.language : null;
    currentUser = { ...currentUser, ...profile,
        timeZone: syncedZone || profile.timeZone || currentUser.timeZone,
        language: locallyChangedLanguage || (profile.languageSyncAvailable ? profile.language : initialLanguage()) || "en" };
    setLanguage(currentUser.language).catch(() => {});
    saveToLS(LS_CURRENT_USER_KEY, currentUser);
    updateUserMenuInfo();
    updateProfileDropdown();
}

async function setupGoogleSignIn() {
    const area = document.getElementById("google-auth-area");
    if (!area) return;
    if (area.dataset.ready === "true" || area.dataset.ready === "loading") return;
    area.dataset.ready = "loading";
    let pendingGoogleCredential = null;
    const setupForm = document.getElementById("google-complete-form");
    const closeSetup = () => {
        pendingGoogleCredential = null;
        setupForm?.reset();
        setupForm.hidden = true;
        document.querySelector(".auth-page")?.classList.remove("google-setup-active");
        area.hidden = false;
    };
    document.getElementById("google-complete-cancel")?.addEventListener?.("click", closeSetup);
    document.getElementById("google-complete-read-terms")?.addEventListener?.("click", () => document.getElementById("google-open-terms-btn")?.click());
    setupForm?.addEventListener?.("submit", async event => {
        event.preventDefault();
        const status = document.getElementById("google-complete-error");
        if (!pendingGoogleCredential) { status.textContent = "Choose Continue with Google again to finish setup."; return; }
        const role = setupForm.querySelector('input[name="google-role"]:checked')?.value;
        const name = document.getElementById("google-complete-name").value.trim();
        if (!role || !name || !document.getElementById("google-complete-terms").checked) {
            status.textContent = "Enter your name, choose a role, and accept the terms."; return;
        }
        const submit = document.getElementById("google-complete-submit");
        submit.disabled = true;
        status.textContent = "Creating your account…";
        try {
            const response = await fetch(`${API_BASE}/auth/google`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
                credential: pendingGoogleCredential, completeRegistration: true, acceptedTerms: true, role, name,
                phone: document.getElementById("google-complete-phone").value.trim(),
                dob: document.getElementById("google-complete-dob").value,
                gender: document.getElementById("google-complete-gender").value,
                emergencyContact: document.getElementById("google-complete-emergency").value.trim(),
                language: getLanguage(),
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
            }) });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.message || "Account setup failed. Try Continue with Google again.");
            pendingGoogleCredential = null;
            completeLoginFromResponse(data);
        } catch (error) { status.textContent = error.message || "Account setup failed."; }
        finally { submit.disabled = false; }
    });
    try {
        const configuration = await fetch(`${API_BASE}/auth/config`).then(response => response.json());
        if (!configuration.googleClientId) throw new Error("Google sign-in is not configured.");
        const script = document.createElement("script");
        script.src = "https://accounts.google.com/gsi/client";
        script.async = true;
        script.defer = true;
        await new Promise((resolve, reject) => { script.onload = resolve; script.onerror = reject; document.head.appendChild(script); });
        if (!window.google?.accounts?.id) throw new Error("Google sign-in did not load.");
        let googleBusy = false;
        window.google.accounts.id.initialize({ client_id: configuration.googleClientId, callback: async ({ credential, state }) => {
            if (googleBusy) return;
            const link = state === "link";
            const status = document.getElementById(link ? "google-link-status" : "google-auth-error");
            if (!credential) { status.textContent = "Google sign-in was cancelled."; return; }
            googleBusy = true;
            status.textContent = link ? "Linking Google account…" : "Checking Google account…";
            try {
                const response = link
                    ? await authFetch(`${API_BASE}/auth/google/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential, currentPassword: document.getElementById("google-link-password").value }) })
                    : await fetch(`${API_BASE}/auth/google`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential, acceptedTerms: document.getElementById("google-terms").checked, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) });
                const data = await response.json().catch(() => ({}));
                if (!link && response.status === 428 && data.registrationRequired) {
                    pendingGoogleCredential = credential;
                    setupForm?.reset();
                    document.getElementById("google-complete-email").textContent = data.email || "";
                    document.getElementById("google-complete-name").value = data.suggestedName || "";
                    document.getElementById("google-complete-error").textContent = "";
                    setupForm.hidden = false;
                    area.hidden = true;
                    document.querySelector(".auth-page")?.classList.add("google-setup-active");
                    setupForm.scrollIntoView?.({ block: "start" });
                    document.getElementById("google-complete-name")?.focus?.({ preventScroll: true });
                    return;
                }
                if (!response.ok) {
                    if (!link && response.status === 400 && /Accept the Terms/.test(data.message || "")) {
                        document.querySelector(".auth-page")?.classList.add("google-consent-needed");
                        throw new Error("To create an account with Google, accept the Terms below and try again.");
                    }
                    throw new Error(data.message || "Google sign-in failed.");
                }
                if (link) {
                    document.getElementById("google-link-password").value = "";
                    status.textContent = "Google account linked. You can now sign in with Google.";
                } else completeLoginFromResponse(data);
            } catch (error) { status.textContent = error.message || "Google sign-in failed."; }
            finally { googleBusy = false; }
        } });
        area.dataset.ready = "true";
        area.hidden = document.getElementById("otp-verify-form")?.style.display === "block" || document.getElementById("forgot-password-form")?.style.display === "block";
        document.getElementById("google-unavailable-button").hidden = true;
        document.getElementById("google-auth-unavailable").hidden = true;
        document.getElementById("profile-google-access").hidden = false;
        const googleWidth = Math.min(360, document.getElementById("google-signin-button").clientWidth || 300);
        const appearance = { type: "standard", shape: "pill", text: "continue_with", size: "large", width: googleWidth };
        window.google.accounts.id.renderButton(document.getElementById("google-signin-button"), { ...appearance, state: "signin" });
        window.google.accounts.id.renderButton(document.getElementById("google-link-button"), { ...appearance, text: "signin_with", width: 230, state: "link" });
        const linkStatus = document.getElementById("google-link-status");
        if (linkStatus) linkStatus.textContent = "Confirm your DoseBuddy password and choose your Google account to link it.";
    } catch {
        area.dataset.ready = "unavailable";
        area.hidden = document.getElementById("otp-verify-form")?.style.display === "block" || document.getElementById("forgot-password-form")?.style.display === "block";
        document.getElementById("google-unavailable-button").hidden = false;
        document.getElementById("google-auth-unavailable").hidden = false;
        // The unavailable state is already shown beside the sign-in control.
    }
}

async function loadExistingEmailVerification() {
    const status = document.getElementById("profile-email-verify-status");
    if (!status || !currentUser) return;
    try {
        const response = await authFetch(`${API_BASE}/auth/identities`);
        if (!response.ok) throw new Error("Status unavailable");
        const data = await response.json();
        status.textContent = data.emailVerified ? "Your email is verified." : "Your existing account still works. You may verify its email address here.";
        document.getElementById("profile-email-send-code").hidden = Boolean(data.emailVerified);
        if (data.emailVerified) document.getElementById("profile-email-code-fields").hidden = true;
    } catch { status.textContent = "Email status is unavailable right now."; }
}

function setupExistingEmailVerification() {
    const status = document.getElementById("profile-email-verify-status");
    document.getElementById("profile-email-send-code")?.addEventListener("click", async () => {
        const button = document.getElementById("profile-email-send-code");
        button.disabled = true;
        try {
            const response = await authFetch(`${API_BASE}/auth/email/verification/start`, { method: "POST" });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.message || "Could not send a code.");
            status.textContent = data.message || "Check your email for a verification code.";
            document.getElementById("profile-email-code-fields").hidden = false;
        } catch (error) { status.textContent = error.message; }
        finally { button.disabled = false; }
    });
    document.getElementById("profile-email-verify-code")?.addEventListener("click", async () => {
        const otp = document.getElementById("profile-email-code").value.trim();
        if (!/^\d{6}$/.test(otp)) { status.textContent = "Enter the six-digit code."; return; }
        const button = document.getElementById("profile-email-verify-code");
        button.disabled = true;
        try {
            const response = await authFetch(`${API_BASE}/auth/email/verification/complete`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ otp }) });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.message || "Verification failed.");
            status.textContent = "Your email is verified.";
            document.getElementById("profile-email-send-code").hidden = true;
            document.getElementById("profile-email-code-fields").hidden = true;
            document.getElementById("profile-email-code").value = "";
        } catch (error) { status.textContent = error.message; }
        finally { button.disabled = false; }
    });
}

// ── OTP Verification Flow ────────────────────────────────────────────────────

let pendingOtpEmail = "";
let registrationTicket = "";
let verifiedRegistrationEmail = "";
let otpResendTimer = null;
function startOtpResendCountdown() {
    if (otpResendTimer) clearInterval(otpResendTimer);
    const button = document.getElementById("resend-otp-btn");
    const label = document.getElementById("otp-resend-countdown");
    if (!button || !label) return;
    let remaining = 60;
    button.disabled = true;
    label.textContent = ` (${remaining}s)`;
    otpResendTimer = setInterval(() => {
        remaining -= 1;
        label.textContent = remaining > 0 ? ` (${remaining}s)` : "";
        if (remaining <= 0) { clearInterval(otpResendTimer); otpResendTimer = null; button.disabled = false; }
    }, 1000);
}

function showOtpVerificationForm(email) {
    pendingOtpEmail = email;
    document.getElementById("google-auth-area").hidden = true;
    // Hide all auth forms
    document.getElementById("login-form").style.display = "none";
    document.getElementById("signup-form").style.display = "none";
    document.getElementById("login-header").style.display = "none";
    document.getElementById("signup-header").style.display = "none";
    document.getElementById("signup-switch-text").style.display = "none";
    const fpForm = document.getElementById("forgot-password-form");
    if (fpForm) fpForm.style.display = "none";

    // Show OTP form
    const otpForm = document.getElementById("otp-verify-form");
    otpForm.style.display = "block";
    const otpSubtitle = document.getElementById("otp-subtitle");
    otpSubtitle.removeAttribute("data-i18n");
    otpSubtitle.textContent = translate("auth.checkEmailAddress", { email });
    document.getElementById("otp-input").value = "";
    document.getElementById("otp-error").textContent = "";
    document.getElementById("otp-form-error").textContent = "";
    document.getElementById("otp-input").focus();
    startOtpResendCountdown();

    const card = document.querySelector(".auth-card");
    if (card) card.classList.remove("auth-card-wide");
}

function hideOtpVerificationForm() {
    document.getElementById("otp-verify-form").style.display = "none";
    switchToLoginMode();
}

function setupOtpVerification() {
    const otpForm = document.getElementById("otp-verify-form");
    if (!otpForm) return;

    otpForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const otp = document.getElementById("otp-input").value.trim();
        const errorElem = document.getElementById("otp-form-error");
        errorElem.textContent = "";

        if (!otp || otp.length !== 6 || !/^\d{6}$/.test(otp)) {
            document.getElementById("otp-error").textContent = "Please enter a valid 6-digit code.";
            return;
        }

        const btn = document.getElementById("otp-submit-btn");
        btn.disabled = true;
        btn.textContent = translate("auth.verifying");

        try {
            const res = await fetch(`${API_BASE}/auth/verify-email`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ email: pendingOtpEmail, otp })
            });

            const data = await res.json().catch(() => ({}));

            if (!res.ok) {
                errorElem.textContent = data.message || "Verification failed.";
                return;
            }

            if (!data.registrationTicket) throw new Error("Verification did not return a registration ticket.");
            registrationTicket = data.registrationTicket;
            verifiedRegistrationEmail = pendingOtpEmail.toLowerCase();
            const googleArea = document.getElementById("google-auth-area");
            if (googleArea?.dataset.ready) googleArea.hidden = false;
            document.getElementById("otp-verify-form").style.display = "none";
            document.getElementById("signup-form").style.display = "block";
            document.getElementById("signup-header").style.display = "block";
            document.getElementById("su-email").readOnly = true;
            document.getElementById("signup-password-fields").hidden = false;
            document.getElementById("step1-next-btn").dataset.i18nTextNode = "auth.continue";
            document.getElementById("step1-next-btn").textContent = translate("auth.continue");
            document.querySelector(".auth-card")?.classList.add("auth-card-wide");
            goToSignupStep(1);
            document.getElementById("su-password").focus();
        } catch (err) {
            console.error(err);
            errorElem.textContent = "Something went wrong. Please try again.";
        } finally {
            btn.disabled = false;
            btn.textContent = translate("auth.verifyEmailAction");
        }
    });

    // Resend OTP button
    document.getElementById("resend-otp-btn")?.addEventListener("click", async () => {
        const errorElem = document.getElementById("otp-form-error");
        errorElem.textContent = "";

        try {
            const res = await fetch(`${API_BASE}/auth/resend-otp`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ email: pendingOtpEmail })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.message || "Unable to resend code.");
            startOtpResendCountdown();
            showToast(data.message || "Code request received.", "success", 3000);
        } catch (err) {
            errorElem.textContent = err.message || "Unable to resend code.";
        }
    });

    // Back to login
    document.getElementById("otp-back-to-login-btn")?.addEventListener("click", () => {
        hideOtpVerificationForm();
    });
}

// ── Forgot Password Flow ─────────────────────────────────────────────────────

let forgotPasswordStep = "email"; // "email" or "reset"
let forgotPasswordEmail = "";

function showForgotPasswordForm() {
    document.getElementById("google-auth-area").hidden = true;
    document.getElementById("login-form").style.display = "none";
    document.getElementById("signup-form").style.display = "none";
    document.getElementById("login-header").style.display = "none";
    document.getElementById("signup-header").style.display = "none";
    document.getElementById("signup-switch-text").style.display = "none";
    const otpForm = document.getElementById("otp-verify-form");
    if (otpForm) otpForm.style.display = "none";

    const fpForm = document.getElementById("forgot-password-form");
    fpForm.style.display = "block";

    // Reset to step 1
    forgotPasswordStep = "email";
    document.getElementById("fp-email").value = "";
    document.getElementById("fp-email-group").style.display = "block";
    document.getElementById("fp-otp-section").style.display = "none";
    document.getElementById("fp-submit-btn").dataset.i18n = "auth.sendResetCode";
    document.getElementById("fp-submit-btn").textContent = translate("auth.sendResetCode");
    document.getElementById("fp-form-error").textContent = "";
    document.getElementById("fp-email-error").textContent = "";

    const card = document.querySelector(".auth-card");
    if (card) card.classList.remove("auth-card-wide");
}

function hideForgotPasswordForm() {
    document.getElementById("forgot-password-form").style.display = "none";
    switchToLoginMode();
}

function setupForgotPassword() {
    document.getElementById("forgot-password-btn")?.addEventListener("click", () => {
        showForgotPasswordForm();
    });

    document.getElementById("fp-back-to-login-btn")?.addEventListener("click", () => {
        hideForgotPasswordForm();
    });

    const fpForm = document.getElementById("forgot-password-form");
    if (!fpForm) return;

    fpForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const errorElem = document.getElementById("fp-form-error");
        errorElem.textContent = "";

        if (forgotPasswordStep === "email") {
            // Step 1: Send OTP to email
            const email = document.getElementById("fp-email").value.trim().toLowerCase();
            if (!email || !email.includes("@")) {
                document.getElementById("fp-email-error").textContent = "Please enter a valid email.";
                return;
            }

            const btn = document.getElementById("fp-submit-btn");
            btn.disabled = true;
            btn.textContent = translate("auth.sending");

            try {
                const res = await fetch(`${API_BASE}/auth/forgot-password`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ email })
                });
                const data = await res.json().catch(() => ({}));

                if (!res.ok) {
                    errorElem.textContent = data.message || "Failed to send reset code.";
                    return;
                }

                // Move to step 2: show OTP + new password fields
                forgotPasswordEmail = email;
                forgotPasswordStep = "reset";
                document.getElementById("fp-email-group").style.display = "none";
                document.getElementById("fp-otp-section").style.display = "block";
                document.getElementById("fp-submit-btn").dataset.i18n = "auth.resetPasswordAction";
                document.getElementById("fp-submit-btn").textContent = translate("auth.resetPasswordAction");
                showToast("Check your email for a reset code. If none arrives, try again later.", "info", 4000);
                document.getElementById("fp-otp").focus();
            } catch (err) {
                errorElem.textContent = "Something went wrong. Please try again.";
            } finally {
                btn.disabled = false;
                if (forgotPasswordStep === "email") btn.textContent = translate("auth.sendResetCode");
            }
        } else {
            // Step 2: Verify OTP and reset password
            const otp = document.getElementById("fp-otp").value.trim();
            const newPassword = document.getElementById("fp-new-password").value;
            const confirmPassword = document.getElementById("fp-confirm-password").value;

            let valid = true;
            if (!otp || otp.length !== 6 || !/^\d{6}$/.test(otp)) {
                document.getElementById("fp-otp-error").textContent = "Enter a valid 6-digit code.";
                valid = false;
            }
            if (!newPassword || newPassword.length < 8) {
                document.getElementById("fp-pw-error").textContent = "Password must be at least 8 characters.";
                valid = false;
            }
            if (newPassword !== confirmPassword) {
                document.getElementById("fp-confirm-error").textContent = "Passwords do not match.";
                valid = false;
            }
            if (!valid) return;

            const btn = document.getElementById("fp-submit-btn");
            btn.disabled = true;
            btn.textContent = translate("auth.resetting");

            try {
                const res = await fetch(`${API_BASE}/auth/reset-password`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        email: forgotPasswordEmail,
                        otp,
                        newPassword
                    })
                });
                const data = await res.json().catch(() => ({}));

                if (!res.ok) {
                    errorElem.textContent = data.message || "Reset failed.";
                    return;
                }

                showToast("Password reset successfully! Please log in.", "success", 4000);
                hideForgotPasswordForm();
            } catch (err) {
                errorElem.textContent = "Something went wrong. Please try again.";
            } finally {
                btn.disabled = false;
                btn.textContent = translate("auth.resetPasswordAction");
            }
        }
    });
}

let _timeZoneSyncPromise = null;

async function syncBrowserTimeZone() {
    if (!currentUser || !getAccessToken()) return;
    // Share an in-flight request so startup paths cannot race profile writes.
    if (_timeZoneSyncPromise) return _timeZoneSyncPromise;

    _timeZoneSyncPromise = (async () => {
    let timeZone = null;
    try {
        const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        timeZone = Intl.DateTimeFormat("en-US", { timeZone: deviceZone }).resolvedOptions().timeZone;
    } catch (e) {
        console.warn("Unable to resolve browser time zone");
    }
    if (!timeZone) return;
    try {
        const userId = currentUser.id;
        // The local profile is only a cache. Read the persisted value first so
        // a stale localStorage value cannot suppress a required server update.
        const profileRes = await authFetch(`${API_BASE}/user/time-zone`);
        const profile = await profileRes.json().catch(() => null);
        if (!currentUser || currentUser.id !== userId) return;
        if (!profileRes.ok) {
            console.warn("Time-zone read was rejected:", profileRes.status, profile?.message || "No server detail provided");
            showToast(profile?.message || "Could not check your saved time zone. Reminder timing may be affected.", "warning", 6000);
            return;
        }
        if (profile?.schedulingAvailable === false && profile?.needsTimeZoneSetup === true) {
            currentUser.schedulingAvailable = false;
            currentUser.schedulingStatusMessage = profile.message ||
                "Time-zone storage is not available yet; medication reminders cannot be scheduled until setup is completed.";
            saveToLS(LS_CURRENT_USER_KEY, currentUser);
            showToast(currentUser.schedulingStatusMessage, "warning", 6000);
            return;
        }
        let persistedZone = null;
        try {
            persistedZone = profile?.timeZone
                ? Intl.DateTimeFormat("en-US", { timeZone: profile.timeZone }).resolvedOptions().timeZone
                : null;
        } catch { /* invalid server data will be replaced by the browser's valid zone */ }
        if (persistedZone) {
            // Keep the server's zone in use if the update below fails.
            currentUser.timeZone = profile.timeZone;
            delete currentUser.schedulingAvailable;
            delete currentUser.schedulingStatusMessage;
            saveToLS(LS_CURRENT_USER_KEY, currentUser);
            if (persistedZone === timeZone) return;
        }

        // The device's IANA zone is the automatic source for local medicine
        // times. Persist it before rendering or scheduling today's doses.
        const res = await authFetch(`${API_BASE}/user/time-zone`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ timeZone })
        });
        const saved = await res.json().catch(() => null);
        if (!currentUser || currentUser.id !== userId) return;
        if (saved?.schedulingAvailable === false && saved?.needsTimeZoneSetup === true) {
            // A legacy schema cannot persist this zone. Keep the current zone
            // unchanged and retain the explicit server state for Preferences.
            currentUser.schedulingAvailable = false;
            currentUser.schedulingStatusMessage = saved.message ||
                "Medication reminders cannot be scheduled until time-zone setup is completed.";
            saveToLS(LS_CURRENT_USER_KEY, currentUser);
            showToast(currentUser.schedulingStatusMessage, "warning", 6000);
            return;
        }
        if (!res.ok) {
            console.warn("Time-zone sync was rejected:", res.status, saved?.message || "No server detail provided");
            showToast(saved?.message || "Could not save your time zone. Medication reminder timing may be affected.", "warning", 6000);
            return;
        }
        if (!saved || typeof saved.timeZone !== "string") {
            showToast("The server returned an invalid time-zone response. Please try again.", "warning", 6000);
            return;
        }
        currentUser.timeZone = saved.timeZone;
        delete currentUser.schedulingAvailable;
        delete currentUser.schedulingStatusMessage;
        saveToLS(LS_CURRENT_USER_KEY, currentUser);
        invalidateDataCache("/medications/today/", "/logs/today/", "/streaks/", "/water/today");
    } catch (e) {
        console.warn("Time zone sync failed (non-fatal):", e.message);
        showToast("Could not sync your time zone. Medication reminder timing may be affected.", "warning", 6000);
    }
    })();

    try {
        await _timeZoneSyncPromise;
    } finally {
        _timeZoneSyncPromise = null;
    }
}

async function fetchFullProfile(userId) {
    if (!userId) return null;
    try {
        const res = await authFetch(`${API_BASE}/user/profile/${userId}`);
        if (!res.ok) {
            // 401/403 after retry means auth genuinely failed — don't crash the
            // calling flow, just return null so the caller falls back gracefully.
            console.warn("fetchFullProfile: server returned", res.status);
            return null;
        }
        const profile = await res.json();
        _profileFetchedAt = Date.now();
        return profile;
    } catch (e) {
        // authFetch throws when _handleAuthExpiry fires (session genuinely dead)
        // OR on network failure. Either way, return null — the caller decides
        // whether this is fatal.
        console.warn("fetchFullProfile error (non-fatal during login/signup):", e.message);
        return null;
    }
}


function setupNav() {

    document.querySelectorAll(".nav-btn[data-view]").forEach(btn => {
        btn.addEventListener("click", () => {

            const viewId = btn.dataset.view;

            switchView(viewId);
            closeUserMenu();  // always close sidebar on nav

            document.querySelectorAll(".nav-btn").forEach(link => {
                link.classList.remove("active");
            });

            btn.classList.add("active");
        });
    });

    const menuLogoutBtn = document.getElementById("menu-logout-btn");

    if (menuLogoutBtn) {
        menuLogoutBtn.addEventListener("click", () => {
            closeUserMenu();
            openModal("modal-logout");
        });
    }
}

function setThemeToggleVisible(show) {

}

let userMenuOpen = false;

function setupHamburgerMenu() {
    const hamburgerBtn = document.getElementById("hamburger-btn");
    const overlay = document.getElementById("menu-overlay");

    if (!hamburgerBtn || !overlay) return;

    hamburgerBtn.addEventListener("click", () => {
        if (userMenuOpen) {
            closeUserMenu();
        } else {
            openUserMenu();
        }
    });

    overlay.addEventListener("click", () => {
        closeUserMenu();
    });
    closeUserMenu();
    window.addEventListener("resize", () => {
        if (!window.matchMedia("(max-width: 1024px)").matches) closeUserMenu();
    });
}

function setHamburgerVisible(show) {
    const btn = document.getElementById("hamburger-btn");
    if (!btn) return;
    // CSS handles display via media query; JS only hides when logged out
    if (!show) {
        btn.style.display = "none";
    } else {
        btn.style.display = ""; // let CSS media query decide
    }
}

function openUserMenu() {
    const overlay = document.getElementById("menu-overlay");
    const menu = document.getElementById("user-menu");
    const hamburgerBtn = document.getElementById("hamburger-btn");
    if (overlay) overlay.classList.add("open");
    if (menu) {
        menu.classList.add("open");
        menu.setAttribute("aria-hidden", "false");
        menu.inert = false;
    }
    if (hamburgerBtn) hamburgerBtn.setAttribute("aria-expanded", "true");
    userMenuOpen = true;
    updateUserMenuInfo();
}

function closeUserMenu() {
    const overlay = document.getElementById("menu-overlay");
    const menu = document.getElementById("user-menu");
    const hamburgerBtn = document.getElementById("hamburger-btn");
    const isCollapsed = window.matchMedia("(max-width: 1024px)").matches;
    if (isCollapsed && menu?.contains(document.activeElement)) hamburgerBtn?.focus();
    if (overlay) overlay.classList.remove("open");
    if (menu) {
        menu.classList.remove("open");
        menu.setAttribute("aria-hidden", String(isCollapsed));
        menu.inert = isCollapsed;
    }
    if (hamburgerBtn) hamburgerBtn.setAttribute("aria-expanded", "false");
    userMenuOpen = false;
}

function updateUserMenuInfo() {

    const avatarEl = document.getElementById("nav-user-avatar");

    if (avatarEl && currentUser) {
        const displayName = currentUser.name || "User";
        const initial = displayName.trim().charAt(0).toUpperCase() || "U";
        avatarEl.textContent = initial;
    }
}

function validateMedicineTimeSlots(time1, time2, time3) {
    for (const [value, first, last, label] of [
        [time1, "00:00", "11:59", "Morning"],
        [time2, "12:00", "16:59", "Afternoon"],
        [time3, "17:00", "23:59", "Evening"]
    ]) {
        if (value && (value < first || value > last)) return `${label} time must be between ${first} and ${last}.`;
    }
    return "";
}

function setupMedicineForm() {
    const medForm = document.getElementById("medicine-form");
    if (!medForm) return;

    const successText = document.getElementById("med-success");
    const errorText = document.getElementById("med-error");
    const startInput = document.getElementById("med-start-date");
    const endInput = document.getElementById("med-end-date");
    const stockToggle = document.getElementById("med-stock-enabled");
    const stockFields = document.getElementById("med-stock-fields");
    stockToggle?.addEventListener("change", () => { stockFields.hidden = !stockToggle.checked; });

    const _now = new Date();
    const todayStr = reminderLocalParts(_now, reminderZone()).date;
    if (startInput) { startInput.value = todayStr; startInput.min = todayStr; }
    if (endInput) { endInput.value = todayStr; endInput.min = todayStr; }

    medForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        successText.textContent = "";
        errorText.textContent = "";

        if (!currentUser) {
            errorText.textContent = "Please login first.";
            return;
        }

        if (currentUser.role === "CAREGIVER") {
            errorText.textContent = "Caregivers cannot add medicines. Login as patient.";
            return;
        }

        const name = document.getElementById("med-name").value.trim();
        const dosage = document.getElementById("med-dosage").value.trim();
        const instructions = document.getElementById("med-instructions").value.trim();
        const startDate = startInput.value;
        const endDate = endInput.value;
        const courseEndDate = document.getElementById("med-course-end")?.value || null;
        const time1 = document.getElementById("time-1").value;
        const time2 = document.getElementById("time-2").value;
        const time3 = document.getElementById("time-3").value;

        if (!name || !dosage || !startDate || !endDate) {
            errorText.textContent = "Please fill all required fields.";
            return;
        }

        if (endDate < startDate) {
            errorText.textContent = "End date cannot be before start date.";
            return;
        }

        const timeError = validateMedicineTimeSlots(time1, time2, time3);
        if (timeError) { errorText.textContent = timeError; return; }

        const times = [time1, time2, time3].filter(Boolean);
        if (times.length === 0) {
            errorText.textContent = "Please add at least one time.";
            return;
        }

        const uniqueTimes = new Set(times);
        if (uniqueTimes.size !== times.length) {
            errorText.textContent = "Duplicate times are not allowed.";
            return;
        }

        const payload = {
            userId: currentUser.id,
            name,
            dosage,
            instructions,
            startDate,
            endDate,
            ...(courseEndDate ? { courseStartDate: startDate, courseEndDate } : {}),
            times
        };
        if (stockToggle?.checked) {
            const quantity = Number(document.getElementById("med-stock-quantity").value);
            const quantityPerDose = Number(document.getElementById("med-stock-per-dose").value);
            const unit = document.getElementById("med-stock-unit").value;
            const thresholdText = document.getElementById("med-stock-threshold").value;
            if (!quantity || quantity <= 0 || !quantityPerDose || quantityPerDose <= 0 || !unit) {
                errorText.textContent = "Enter a positive stock quantity, unit and quantity per dose.";
                return;
            }
            payload.stock = { enabled: true, initialQuantity: quantity, unit, quantityPerDose,
                lowThreshold: thresholdText === "" ? null : Number(thresholdText) };
        }

        try {
            const submitBtn = medForm.querySelector('button[type="submit"]');
            const originalText = submitBtn.textContent;
            submitBtn.textContent = "Saving...";
            submitBtn.disabled = true;

            const res = await authFetch(`${API_BASE}/medications/add`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload)
            });

            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                errorText.textContent = data.message || "Failed to save medicine.";
                return;
            }

            // The POST response confirms the save. Invalidate even older
            // in-flight GETs so they cannot repopulate the cache with stale data.
            invalidateDataCache("/medications/", "/logs/", "/streaks/");
            medsCache = [];
            medsCacheDate = null;
            medForm.reset();
            if (stockFields) stockFields.hidden = true;
            startInput.value = todayStr;
            endInput.value = todayStr;
            successText.textContent = "Medicine saved successfully!";
            setTimeout(() => (successText.textContent = ""), 2000);
            showToast("Medicine saved successfully!", "success");

            document.querySelectorAll(".nav-btn").forEach(btn => btn.classList.remove("active"));
            document.querySelector('.nav-btn[data-view="dashboard-view"]')?.classList.add("active");
            Promise.resolve(switchView("dashboard-view")).then(ok => {
                if (ok === false) showToast("Medicine was saved, but today’s list could not refresh. Use the dashboard refresh and try again.", "warning", 5000);
            }).catch(err => console.warn("Dashboard refresh after medication save failed:", err));
        } catch (err) {
            errorText.textContent = err.message || "Network error. Please try again.";
        } finally {
            const submitBtn = medForm.querySelector('button[type="submit"]');
            if (submitBtn) {
                submitBtn.textContent = submitBtn.textContent === "Saving..." ? "Save Medicine" : submitBtn.textContent;
                submitBtn.disabled = false;
            }
        }
    });
}

let activeStockMedicineId = null;
let pendingStockRequestKey = null;
let refillDockRequestId = 0;
let stockModalReturnFocus = null;
let stockModalRequestId = 0;

function setupRefillDock() {
    const dock = document.getElementById("refill-dock");
    const modal = document.getElementById("stock-modal");
    const form = document.getElementById("stock-update-form");
    if (!dock || !modal || !form) return;
    dock.addEventListener("click", async (event) => {
        const dismiss = event.target.closest("[data-refill-dismiss]");
        if (dismiss) {
            dismiss.disabled = true;
            ++refillDockRequestId;
            dock.hidden = true;
            try {
                const response = await authFetch(`${API_BASE}/refill-reminders/${dismiss.dataset.refillDismiss}/dismiss`, { method: "POST" });
                if (!response.ok) throw new Error("Could not dismiss this reminder");
                await loadRefillDock();
            } catch (error) { showToast(error.message, "error"); dismiss.disabled = false; dock.hidden = false; }
        }
        const view = event.target.closest("[data-refill-view]");
        if (view) await openStockModal(Number(view.dataset.refillView));
    });
    const close = () => {
        ++stockModalRequestId;
        modal.hidden = true; activeStockMedicineId = null; pendingStockRequestKey = null;
        stockModalReturnFocus?.isConnected && stockModalReturnFocus.focus();
    };
    document.getElementById("stock-modal-close")?.addEventListener("click", close);
    modal.addEventListener("click", (event) => { if (event.target === modal) close(); });
    document.addEventListener("keydown", (event) => {
        if (modal.hidden) return;
        if (event.key === "Escape") close();
        if (event.key === "Tab") {
            const controls = [...modal.querySelectorAll("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])")]
                .filter(control => control.getClientRects().length);
            if (!controls.length) return;
            const first = controls[0], last = controls[controls.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
    });
    const type = document.getElementById("stock-update-type");
    type.addEventListener("change", () => {
        const correcting = type.value === "stock-adjustments";
        document.getElementById("stock-reason-required").textContent = correcting ? "(required)" : "(optional)";
        document.getElementById("stock-update-quantity").min = correcting ? "0" : "0.001";
        document.getElementById("stock-update-notes").required = correcting;
    });
    const medicineEditForm = document.getElementById("medicine-edit-form");
    medicineEditForm?.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!activeStockMedicineId) return;
        const button = medicineEditForm.querySelector('button[type="submit"]');
        if (button.disabled) return;
        const error = document.getElementById("medicine-edit-error");
        error.textContent = "";
        const name = document.getElementById("medicine-edit-name").value.trim();
        const dosage = document.getElementById("medicine-edit-dosage").value.trim();
        const instructions = document.getElementById("medicine-edit-instructions").value.trim();
        const startDate = document.getElementById("medicine-edit-start").value;
        const endDate = document.getElementById("medicine-edit-end").value;
        if (!name || !dosage || !startDate || !endDate || endDate < startDate) {
            error.textContent = "Enter a name, dosage, and valid start and end dates.";
            return;
        }
        button.disabled = true;
        try {
            const response = await authFetch(`${API_BASE}/medications/${activeStockMedicineId}`, {
                method: "PUT", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name, dosage, instructions, startDate, endDate })
            });
            if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || "Could not save medicine changes.");
            invalidateDataCache("/medications/", "/logs/", "/streaks/", "/refill-reminders");
            medsCache = [];
            medsCacheDate = null;
            close();
            showToast("Medicine changes saved.", "success");
            renderDashboard().catch(refreshError => console.warn("Dashboard refresh after medicine edit failed:", refreshError));
            loadRefillDock().catch(refreshError => console.warn("Refill refresh after medicine edit failed:", refreshError));
        } catch (failure) { error.textContent = failure.message || "Could not save medicine changes."; }
        finally { button.disabled = false; }
    });
    form.addEventListener("input", () => { pendingStockRequestKey = null; });
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!activeStockMedicineId) return;
        const button = form.querySelector('button[type="submit"]');
        if (button.disabled) return;
        const error = document.getElementById("stock-update-error");
        error.textContent = "";
        const kind = type.value;
        const payload = { quantity: Number(document.getElementById("stock-update-quantity").value),
            unit: document.getElementById("stock-update-unit").value,
            date: document.getElementById("stock-update-date").value,
            notes: document.getElementById("stock-update-notes").value.trim(),
            idempotencyKey: pendingStockRequestKey || crypto.randomUUID().replaceAll("-", "") };
        pendingStockRequestKey = payload.idempotencyKey;
        button.disabled = true;
        try {
            const response = await authFetch(`${API_BASE}/medications/${activeStockMedicineId}/${kind}`, {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
            if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || "Stock update failed");
            pendingStockRequestKey = null;
            form.reset();
            await openStockModal(activeStockMedicineId);
            await loadRefillDock();
        } catch (failure) { error.textContent = failure.message || "Stock update failed"; }
        finally { button.disabled = false; }
    });
}

let _refillDockInFlight = null;
let _refillDockRetryAfter = 0;

async function loadRefillDock() {
    const dock = document.getElementById("refill-dock");
    if (!dock) return;
    if (_refillDockInFlight) return _refillDockInFlight;
    if (Date.now() < _refillDockRetryAfter) return;
    const requestId = ++refillDockRequestId;
    dock.hidden = true;
    if (!currentUser || currentUser.role === "CAREGIVER") return;
    _refillDockInFlight = (async () => { try {
        const response = await authFetch(`${API_BASE}/refill-reminders`);
        if (requestId !== refillDockRequestId) return;
        if (!response.ok) {
            _refillDockRetryAfter = Date.now() + 30000;
            if (response.status === 503) {
                dock.textContent = "Refill reminders are temporarily unavailable. Your saved medicines are unchanged.";
                dock.hidden = false;
            }
            return;
        }
        const { reminders } = await response.json();
        _refillDockRetryAfter = 0;
        if (requestId !== refillDockRequestId) return;
        const notice = Array.isArray(reminders) ? reminders[0] : null;
        if (!notice || !currentUser || currentUser.role === "CAREGIVER") return;
        const days = Number(notice.daysRemaining);
        const timing = days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`;
        const message = notice.reason === "STOCK"
            ? `Your medicine is expected to run out ${timing}. Please check whether you need a refill.`
            : `Your prescribed course is expected to end ${timing}. Please check whether you need a refill.`;
        dock.innerHTML = `<div class="refill-dock-copy"><span class="refill-dock-icon" aria-hidden="true">◌</span><div><strong>Medicine refill reminder</strong><p><b>${escapeHtml(notice.medicineName)}</b> — ${escapeHtml(message)}</p></div></div>
            <div class="refill-dock-actions"><button type="button" data-refill-view="${Number(notice.medicationId)}">View Medicine</button><button type="button" data-refill-dismiss="${Number(notice.id)}" aria-label="Dismiss refill reminder for ${escapeHtml(notice.medicineName)}">Close</button></div>`;
        dock.hidden = false;
    } catch (error) {
        _refillDockRetryAfter = Date.now() + 30000;
        console.warn("Refill reminder unavailable", error);
    } finally { _refillDockInFlight = null; } })();
    return _refillDockInFlight;
}

async function openStockModal(medicationId, editMedicine = null) {
    const modal = document.getElementById("stock-modal");
    const summary = document.getElementById("stock-modal-summary");
    const course = document.getElementById("stock-modal-course");
    const list = document.getElementById("stock-transaction-list");
    const editForm = document.getElementById("medicine-edit-form");
    const requestId = ++stockModalRequestId;
    try {
        if (modal.hidden) stockModalReturnFocus = document.activeElement;
        activeStockMedicineId = medicationId;
        editForm.hidden = !editMedicine;
        if (editMedicine) {
            document.getElementById("medicine-edit-name").value = editMedicine.name || "";
            document.getElementById("medicine-edit-dosage").value = editMedicine.dosage || "";
            document.getElementById("medicine-edit-instructions").value = editMedicine.instructions || "";
            document.getElementById("medicine-edit-start").value = editMedicine.startDate || "";
            document.getElementById("medicine-edit-end").value = editMedicine.endDate || "";
            document.getElementById("medicine-edit-error").textContent = "";
            document.getElementById("stock-modal-title").textContent = editMedicine.name;
            summary.textContent = "Loading stock details…";
            course.textContent = "";
            document.getElementById("stock-update-form").hidden = true;
            list.replaceChildren();
            modal.hidden = false;
            document.getElementById("medicine-edit-name")?.focus();
        }
        const response = await authFetch(`${API_BASE}/medications/${medicationId}/stock`);
        if (requestId !== stockModalRequestId) return;
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || "Medicine details unavailable");
        const { medicine, transactions } = await response.json();
        if (requestId !== stockModalRequestId) return;
        document.getElementById("stock-modal-title").textContent = medicine.name;
        summary.textContent = medicine.stockEnabled ? `Available: ${medicine.quantity} ${medicine.unit.toLowerCase()}` : "Stock tracking is off for this medicine.";
        course.textContent = medicine.courseEndDate ? `Prescribed course ends ${medicine.courseEndDate}.` : "No course end date was recorded.";
        document.getElementById("stock-update-form").hidden = !medicine.stockEnabled;
        document.getElementById("stock-update-unit").value = medicine.unit || "TABLET";
        document.getElementById("stock-update-date").value = reminderLocalParts(new Date(), reminderZone()).date;
        list.replaceChildren();
        for (const item of transactions || []) {
            const li = document.createElement("li");
            li.textContent = `${item.kind}: ${Number(item.delta) > 0 ? "+" : ""}${item.delta} · balance ${item.resulting_quantity}${item.reason ? ` · ${item.reason}` : ""}`;
            list.append(li);
        }
        modal.hidden = false;
        if (!editMedicine) document.getElementById("stock-modal-close")?.focus();
    } catch (error) {
        if (requestId !== stockModalRequestId) return;
        if (editMedicine) {
            summary.textContent = "Stock details are unavailable. You can still edit this medicine.";
            course.textContent = "";
            document.getElementById("stock-update-form").hidden = true;
        } else showToast(error.message || "Medicine details unavailable", "error");
    }
}

/**
 * updateGreeting()
 * Determines the appropriate greeting and today's formatted date
 * based on the user's local browser time, then updates the DOM elements.
 */
function updateGreeting() {
    const now = new Date();
    const hour = now.getHours();

    let greetingText;

    if (hour >= 5 && hour < 12) {
        greetingText = translate("dashboard.morning");
    } else if (hour >= 12 && hour < 17) {
        greetingText = translate("dashboard.afternoon");
    } else if (hour >= 17 && hour < 21) {
        greetingText = translate("dashboard.evening");
    } else {
        greetingText = translate("dashboard.night");
    }

    // Format today's date as "Thursday, June 4, 2026"
    const formattedDate = now.toLocaleDateString(getLanguageInfo().locale, {
        weekday: "long",
        year:    "numeric",
        month:   "long",
        day:     "numeric"
    });

    const greetingEl = document.getElementById("greeting-text");
    if (greetingEl) {
        const name = currentUser && currentUser.name
            ? `, ${currentUser.name.split(" ")[0]}`
            : "";
        greetingEl.textContent = `${greetingText}${name}`;
    }

    const dateEl = document.getElementById("dashboard-date");
    if (dateEl) {
        dateEl.textContent = formattedDate;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
//  isMedicationActiveToday
//
//  Returns true when a medication should appear in "Today's Medicines":
//    startDate <= todayStr  AND  endDate >= todayStr
//
//  The backend enforces this with the same inclusive query, but we also apply
//  it client-side so the analytics stat-card "Active Medicines" count is always
//  accurate — even if the meds array was populated from a cache or from an
//  endpoint that doesn't filter by date (e.g. a future "all meds" list).
//
//  Same-day medicines (startDate === endDate === today) remain active for the
//  full calendar day and become inactive starting the next day.  This mirrors
//  the JPA query:
//      startDate <= today  AND  endDate >= today
//
//  @param {Object} med        - medication object with startDate / endDate fields
//  @param {string} todayStr   - "YYYY-MM-DD" string for today in LOCAL time
//  @returns {boolean}
// ─────────────────────────────────────────────────────────────────────────────
// Medication start/end values represent calendar dates. API serializers may
// return a date-only MySQL value as midnight UTC; converting that instant to a
// browser Date would shift the calendar day west of UTC. Keep the date portion.
function medicationEndDate(startDate, durationDays) {
    const days = Number(durationDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("Invalid medication duration");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) throw new Error("Invalid medication start date");
    const date = new Date(`${startDate}T00:00:00.000Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== startDate) throw new Error("Invalid medication start date");
    date.setUTCDate(date.getUTCDate() + days - 1);
    return date.toISOString().slice(0, 10);
}

function medicationCalendarDate(value) {
    if (!value) return "";
    if (typeof value !== "string") {
        try {
            value = new Date(value).toISOString();
        } catch {
            return "";
        }
    }
    const match = value.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : "";
}

function isMedicationActiveToday(med, todayStr) {
    if (!med) return false;
    const start = medicationCalendarDate(med.startDate);
    const end   = medicationCalendarDate(med.endDate);

    // Missing dates → treat as active (backward-compat with older records)
    if (!start && !end) {
        return true;
    }

    // String comparison works for ISO "YYYY-MM-DD" format
    if (start && start > todayStr) {
        return false; // hasn't started yet
    }
    if (end   && end   < todayStr) {
        return false; // already expired
    }

    return true;
}

async function renderDashboard() {
    if (!currentUser) return;
    const accountId = currentUser.id;
    const caregiver = currentUser.role?.toUpperCase() === "CAREGIVER";
    const sharedHealthPanel = document.getElementById("caregiver-shared-health");
    if (sharedHealthPanel && !caregiver) sharedHealthPanel.hidden = true;
    for (const id of ["water-card", "streak-main-card", "quick-symptom-recent"]) {
        const card = document.getElementById(id);
        if (card) card.hidden = caregiver;
    }
    if (!caregiver) {
        renderStreakPanel().catch(error => console.warn("Streak panel load failed:", error));
        refreshQuickSymptomSection();
        waterTracker.load().catch(error => console.warn("Water card could not load", error));
    }
    const renderId = ++_dashboardRenderId;


    // Update greeting and date every time the dashboard renders
    updateGreeting();
    loadRefillDock().catch(error => console.warn("Refill dock refresh failed", error));

    const dateElem = document.getElementById("dashboard-date");
    const noMedsMsg = document.getElementById("no-meds-message");
    const tbody = document.getElementById("schedule-body");
    const scheduleTable = document.getElementById("schedule-table");
    const statsElem = document.getElementById("today-stats");

    if (!dateElem || !tbody || !scheduleTable || !noMedsMsg) return false;
    const showScheduleError = message => {
        tbody.replaceChildren();
        scheduleTable.style.display = "none";
        noMedsMsg.style.display = "block";
        noMedsMsg.textContent = message;
        if (statsElem) statsElem.textContent = "Schedule unavailable";
        for (const id of ["totalDoses", "takenDoses", "pendingDoses", "adherence"]) {
            const value = document.getElementById(id);
            if (value) value.textContent = "—";
        }
    };

    const today = new Date();
    let todayStr = reminderLocalParts(today, reminderZone()).date;


    let context;
    try { context = await resolveDashboardPatient(); }
    catch (error) {
        showScheduleError(error.message || "Could not check patient sharing.");
        return false;
    }
    if (renderId !== _dashboardRenderId || currentUser?.id !== accountId) return null;
    if (caregiver) void renderCaregiverSharedHealth(sharedHealthPanel, context).catch(error => console.warn("Shared health view failed:", error));
    if (caregiver && (!context || !context.viewMedicationSchedule)) {
        tbody.replaceChildren(); scheduleTable.style.display = "none"; noMedsMsg.style.display = "block";
        noMedsMsg.textContent = context
            ? "This patient has not shared a medication schedule. Ask them to enable schedule access in Care & Safety."
            : pendingCaregiverInvitations
                ? "A patient invitation is pending. Open Care & Safety to review and accept it."
                : "No patient is linked yet. The patient must invite you and you must accept the invitation in Care & Safety.";
        for (const id of ["totalDoses", "takenDoses", "pendingDoses", "adherence"]) {
            const el = document.getElementById(id); if (el) el.textContent = id === "adherence" ? "—" : "—";
        }
        const activity = document.getElementById("recent-activity-list");
        if (activity) activity.textContent = "No patient medication activity is shared with this account.";
        if (weeklyChart) { weeklyChart.destroy(); weeklyChart = null; }
        const empty = document.getElementById("reports-empty");
        if (empty) { empty.style.display = "block"; empty.textContent = "Patient adherence has not been shared."; }
        document.getElementById("weekly-chart-container")?.setAttribute("hidden", "");
        document.getElementById("weekly-adherence-card")?.classList.add("dashboard-card-empty");
        if (context?.viewAdherenceHistory) {
            renderReports(undefined, context).catch(error => console.warn("Shared adherence could not load:", error));
            renderRecentActivity(context);
        }
        return false;
    }
    const dashboardOwnerId = context.id;
    if (caregiver && !context.viewAdherenceHistory) {
        if (weeklyChart) { weeklyChart.destroy(); weeklyChart = null; }
        const empty = document.getElementById("reports-empty");
        if (empty) { empty.style.display = "block"; empty.textContent = "Patient adherence has not been shared."; }
        document.getElementById("weekly-chart-container")?.setAttribute("hidden", "");
        document.getElementById("weekly-adherence-card")?.classList.add("dashboard-card-empty");
    }
    // These sections have their own endpoints. A failed today's-medicines read
    // must not leave the rest of the dashboard empty.
    if (!caregiver) loadLatestBmi();
    renderRecentActivity(context);
    if (context.viewAdherenceHistory) renderReports(undefined, context).catch(error => console.warn("[Dashboard] weekly chart failed:", error));
    todayStr = reminderLocalParts(today, context.timeZone || reminderZone()).date;
    if (!caregiver) {
        const patientNote = document.getElementById("caregiver-patient-note");
        if (patientNote) patientNote.textContent = "";
    }
    const medsUrl = `${API_BASE}/medications/today/${dashboardOwnerId}`;


    // dateElem is already set by updateGreeting(); do not overwrite it here.

    try {
        // BATCH2: Show table skeleton while fetching
        if (tbody && scheduleTable) {
            scheduleTable.style.display = "";
            tbody.innerHTML = [1,2,3].map(() => `<tr class="schedule-skeleton"><td><span style="width:70%"></span></td><td><span style="width:50%"></span></td><td><span style="width:60%"></span></td><td><span style="width:40%"></span></td><td><span style="width:30%"></span></td></tr>`).join("");
            noMedsMsg.style.display = "block";
            noMedsMsg.textContent = "Loading today's medicines…";
        }
        if (caregiver) {
            if (statsElem) statsElem.textContent = "Refreshing the patient's schedule…";
            for (const id of ["totalDoses", "takenDoses", "pendingDoses", "adherence"]) {
                const item = document.getElementById(id); if (item) item.textContent = "—";
            }
        }
        const [logsRes, medsRes] = await Promise.allSettled([
            context.viewAdherenceHistory ? (caregiver ? fetchJsonFresh : fetchJsonCached)(`${API_BASE}/logs/today/${dashboardOwnerId}?date=${encodeURIComponent(todayStr)}`, 10000) : Promise.resolve([]),
            (caregiver ? fetchJsonFresh : fetchJsonCached)(`${medsUrl}?date=${encodeURIComponent(todayStr)}`, 30000)
        ]);
        if (renderId !== _dashboardRenderId || currentUser?.id !== accountId) return;


        const todayLogs = (logsRes.status === "fulfilled" && Array.isArray(logsRes.value)) ? logsRes.value : [];
        logs = todayLogs;
        const todayLogMap = new Map(todayLogs.map(log =>
            [`${Number(log.medId ?? log.medicationId)}_${String(log.time || "").slice(0, 5)}`, log]));

        const medsLoadOk = (medsRes.status === "fulfilled" && Array.isArray(medsRes.value));
        if (!medsLoadOk) {
            console.error("[DoseBuddy] Today's medicines could not be loaded.");
            showScheduleError("Could not load medicines from server. Your saved medicines are unchanged. Please try again.");
            return false;
        }
        const meds = medsRes.value;
        medsCache = meds;
        medsCacheDate = todayStr;

        if (meds.length === 0) {
            tbody.innerHTML = "";
            document.getElementById("totalDoses").textContent = 0;
            document.getElementById("takenDoses").textContent = 0;
            document.getElementById("pendingDoses").textContent = 0;
            document.getElementById("adherence").textContent = "0%";

            noMedsMsg.style.display = "block";
            noMedsMsg.textContent = medsRes.status === "rejected"
                ? "Could not load medicines from server."
                : translate("dashboard.noMedicines");
            scheduleTable.style.display = "none";
            if (statsElem) statsElem.textContent = "";
            clearScheduledTimeouts();

            return true;
        }

        tbody.innerHTML = "";
        noMedsMsg.style.display = "none";
        // Clear inline display style so CSS stylesheet rules (table on desktop, cards on mobile) apply
        scheduleTable.style.display = "";

        let totalDoses = 0;
        let takenDoses = 0;
        let missedDoses = 0;
        let skippedDoses = 0;

        meds.forEach((med) => {
            let medTimes = med.times;
            if (typeof medTimes === "string") {
                try { medTimes = JSON.parse(medTimes); } catch { medTimes = []; }
            } else if (medTimes && typeof medTimes === "object" && !Array.isArray(medTimes)) {
                if (Array.isArray(medTimes.data)) {
                    try {
                        medTimes = JSON.parse(new TextDecoder().decode(new Uint8Array(medTimes.data)));
                    } catch {
                        medTimes = [];
                    }
                }
            }
            if (!Array.isArray(medTimes)) return;

            medTimes.forEach((timeObj) => {
                totalDoses++;
                const tr = document.createElement("tr");
                tr.dataset.medId = med.id;
                tr.className = `schedule-row med-row-${med.id}`;
                const rawTime = typeof timeObj === "string" ? timeObj : (timeObj.timeOfDay || timeObj.time || "");
                const displayTime = rawTime.substring(0, 5);
                if (!displayTime) return;
                const recordedStatus = getDoseStatus(
                    dashboardOwnerId,
                    med.id,
                    todayStr,
                    displayTime
                );
                const doseLog = todayLogMap.get(`${Number(med.id)}_${displayTime}`) || null;
                // Keep a patient-initiated snooze actionable until its own
                // wake window ends; the server remains the final authority.
                const doseStatus = doseStatusAtDeadline(recordedStatus, todayStr, displayTime, Date.now(), doseLog?.snooze_until, context.timeZone || reminderZone());
                if (doseStatus === "TAKEN")  takenDoses++;
                if (doseStatus === "MISSED") missedDoses++;
                if (doseStatus === "SKIPPED") skippedDoses++;
                // Resolve the matching log entry (carries occurrence_id / snooze_until
                // added by FEAT-001) so the status pill, snooze badge, and action
                // controls can use the backend occurrence state.
                const occurrenceId = doseLog && doseLog.occurrence_id != null ? Number(doseLog.occurrence_id) : null;
                const timeCell = document.createElement("td");
                timeCell.textContent = displayTime;
                const nameCell = document.createElement("td");
                const medicineName = document.createElement("span");
                medicineName.textContent = med.name;
                nameCell.appendChild(medicineName);
                const dosageCell = document.createElement("td");
                dosageCell.textContent = med.dosage;
                const instrCell = document.createElement("td");
                instrCell.textContent = med.instructions || "-";
                const statusCell = document.createElement("td");
                const statusSpan = document.createElement("span");
                statusSpan.classList.add("status-pill");
                const diff = (reminderInstant(todayStr, displayTime, context.timeZone || reminderZone()) - Date.now()) / 60000;
                if (caregiver && !context.viewAdherenceHistory) {
                    statusSpan.classList.add("status-pending");
                    statusSpan.dataset.i18n = "dashboard.statusNotShared";
                    statusSpan.textContent = translate("dashboard.statusNotShared");
                } else if (doseStatus === "TAKEN") {
                    statusSpan.classList.add("status-taken");
                    statusSpan.dataset.i18n = "dashboard.taken";
                    statusSpan.textContent = translate("dashboard.taken");
                } else if (doseStatus === "SKIPPED") {
                    statusSpan.classList.add("status-skipped");
                    statusSpan.dataset.i18n = "dashboard.skipped";
                    statusSpan.textContent = translate("dashboard.skipped");
                } else if (doseStatus === "MISSED") {
                    statusSpan.classList.add("status-missed");
                    statusSpan.dataset.i18n = "dashboard.missed";
                    statusSpan.textContent = translate("dashboard.missed");
                } else {
                    statusSpan.classList.add("status-pending");
                    if (diff > 0) {
                        statusSpan.dataset.i18n = "dashboard.upcoming";
                        statusSpan.textContent = translate("dashboard.upcoming");
                    } else if (diff >= -30) {
                        statusSpan.dataset.i18n = "dashboard.dueNow";
                        statusSpan.textContent = translate("dashboard.dueNow");
                    } else {
                        // The browser's wall clock is not the authoritative
                        // dose state. The server performs the MISSED transition;
                        // keep late pending doses actionable until then.
                        statusSpan.dataset.i18n = "dashboard.overdue";
                        statusSpan.textContent = translate("dashboard.overdue");
                    }
                }
                statusCell.appendChild(statusSpan);

                let snoozeBadge = null;
                if (doseStatus === "PENDING" && doseLog && doseLog.snooze_until) {
                    const snoozeDate = new Date(doseLog.snooze_until);
                    if (!isNaN(snoozeDate.getTime()) && snoozeDate.getTime() > Date.now()) {
                        snoozeBadge = document.createElement("span");
                        snoozeBadge.className = "snooze-badge";
                        snoozeBadge.textContent = translate("dashboard.snoozed", { time: snoozeDate.toLocaleTimeString(getLanguageInfo().locale, { hour: "2-digit", minute: "2-digit" }) });
                        statusCell.appendChild(snoozeBadge);
                    }
                }

                const actionCell = document.createElement("td");
                const actionWrapper = document.createElement("div");
                actionWrapper.className = "action-cell dose-action-group";

                const lockGroup = () => actionWrapper.querySelectorAll("button, select").forEach((el) => (el.disabled = true));

                if (doseStatus === "TAKEN") {
                    const takenBtn = document.createElement("button");
                    takenBtn.textContent = translate("dashboard.taken");
                    takenBtn.className = "action-btn action-btn-disabled";
                    takenBtn.disabled = true;
                    actionWrapper.appendChild(takenBtn);
                } else if (doseStatus === "SKIPPED") {
                    const skippedBtn = document.createElement("button");
                    skippedBtn.textContent = translate("dashboard.skipped");
                    skippedBtn.className = "action-btn action-btn-disabled";
                    skippedBtn.disabled = true;
                    actionWrapper.appendChild(skippedBtn);
                } else if (doseStatus === "MISSED") {
                    const missedBtn = document.createElement("button");
                    missedBtn.textContent = translate("dashboard.missed");
                    missedBtn.className = "action-btn action-btn-disabled";
                    missedBtn.disabled = true;
                    actionWrapper.appendChild(missedBtn);
                } else if (caregiver) {
                    const viewLabel = document.createElement("span");
                    viewLabel.className = "action-btn action-btn-disabled";
                    viewLabel.textContent = translate("dashboard.patientControlsDose");
                    actionWrapper.appendChild(viewLabel);
                } else {
                    // PENDING: Mark taken and a single dose-action menu.
                    const takeBtn = document.createElement("button");
                    takeBtn.textContent = translate(diff > 0 ? "dashboard.upcoming" : "dashboard.markTaken");
                    takeBtn.className = diff > 0 ? "action-btn action-btn-disabled" : "action-btn action-btn-take";
                    takeBtn.disabled = diff > 0;
                    if (diff <= 0) takeBtn.addEventListener("click", async (event) => {
                        const controls = [...actionWrapper.querySelectorAll("button, select")].map(el => [el, el.disabled]);
                        lockGroup();
                        const saved = await markDoseTaken(currentUser.id, med.id, todayStr, displayTime, med.name, event.currentTarget, occurrenceId);
                        if (saved === true) renderDashboard().catch((err) => console.warn("Dashboard refresh after dose update failed:", err));
                        else if (saved === false) controls.forEach(([el, wasDisabled]) => { el.disabled = wasDisabled; });
                        // An unverified write keeps the slot locked until a
                        // fresh page read; another click must not blindly POST.
                    });
                    actionWrapper.appendChild(takeBtn);

                    if (currentUser.role?.toUpperCase() === "PATIENT" && diff <= 30 && Date.now() < doseDeadlineMs(todayStr, displayTime, doseLog?.snooze_until)) {
                        const canSnooze = true;
                        const snoozeSelect = document.createElement("select");
                        snoozeSelect.className = "snooze-select";
                        snoozeSelect.setAttribute("aria-label", translate("dashboard.doseAction", { medicine: med.name, time: displayTime }));
                        const placeholder = document.createElement("option");
                        placeholder.value = "";
                        placeholder.textContent = canSnooze ? translate("dashboard.snooze") : "Dose actions";
                        snoozeSelect.appendChild(placeholder);
                        if (canSnooze) [10, 20, 30, 60].forEach((mins) => {
                            const opt = document.createElement("option");
                            opt.value = `snooze:${mins}`;
                            opt.textContent = mins === 60 ? "Snooze 1 hour" : `Snooze ${mins} min`;
                            snoozeSelect.appendChild(opt);
                        });
                        const skipOption = document.createElement("option");
                        skipOption.value = "skip";
                        skipOption.textContent = translate("dashboard.skipDose");
                        snoozeSelect.appendChild(skipOption);
                        let actionInFlight = false;
                        snoozeSelect.addEventListener("change", async () => {
                            const selected = snoozeSelect.value;
                            if (actionInFlight || !selected) return;
                            actionInFlight = true;
                            let keepActionsLocked = false;
                            const controls = [...actionWrapper.querySelectorAll("button, select")].map(el => [el, el.disabled]);
                            lockGroup();
                            try {
                                if (selected === "skip") {
                                    keepActionsLocked = await markDoseSkipped(currentUser.id, med.id, todayStr, displayTime, med.name, null, occurrenceId) !== false;
                                } else if (canSnooze) {
                                    const mins = Number(selected.split(":")[1]);
                                    let snoozeOccurrenceId = occurrenceId;
                                    if (!snoozeOccurrenceId) {
                                        const prepared = await authFetch(`${API_BASE}/doses/prepare-snooze`, {
                                            method: "POST", headers: { "Content-Type": "application/json" },
                                            body: JSON.stringify({ medicationId: med.id, date: todayStr, time: displayTime })
                                        });
                                        if (!prepared.ok) throw new Error("This dose is no longer available to snooze.");
                                        snoozeOccurrenceId = Number((await prepared.json()).occurrenceId);
                                    }
                                    const res = await snoozeDose(snoozeOccurrenceId, mins);
                                    if (res.ok && res.snoozeUntil) {
                                        const d = new Date(res.snoozeUntil);
                                        if (!snoozeBadge) {
                                            snoozeBadge = document.createElement("span");
                                            snoozeBadge.className = "snooze-badge";
                                            statusCell.appendChild(snoozeBadge);
                                        }
                                        snoozeBadge.textContent = translate("dashboard.snoozed", { time: d.toLocaleTimeString(getLanguageInfo().locale, { hour: "2-digit", minute: "2-digit" }) });
                                        snoozeBadge.style.display = "";
                                        invalidateDataCache("/logs/today/");
                                        renderDashboard().catch(err => console.warn("Dashboard refresh after snooze failed:", err));
                                    }
                                }
                            } catch (error) {
                                showToast(error.message || "Could not prepare this dose. Please refresh and try again.", "error", 6000);
                            } finally {
                                actionInFlight = false;
                                snoozeSelect.value = "";
                                if (!keepActionsLocked) controls.forEach(([el, wasDisabled]) => { el.disabled = wasDisabled; });
                            }
                        });
                        actionWrapper.appendChild(snoozeSelect);
                    }
                }

                if (currentUser.role?.toUpperCase() === "PATIENT") {
                    const detailsBtn = document.createElement("button");
                    detailsBtn.type = "button";
                    detailsBtn.textContent = "i";
                    detailsBtn.className = "medicine-info-button";
                    detailsBtn.setAttribute("aria-label", translate("dashboard.viewMedicine", { medicine: med.name }));
                    detailsBtn.setAttribute("title", "View and edit medicine details");
                    detailsBtn.addEventListener("click", () => openStockModal(Number(med.id), med));
                    actionWrapper.appendChild(detailsBtn);
                }
                let deleteBtn = null;

                if (timeObj === medTimes[0]) {
                    deleteBtn = document.createElement("button");
                    deleteBtn.type = "button";
                    deleteBtn.innerHTML = DELETE_ICON_SVG;
                    deleteBtn.className = "action-btn action-btn-delete medicine-delete-icon";
                    deleteBtn.setAttribute("aria-label", translate("dashboard.deleteMedicine", { medicine: med.name }));
                    deleteBtn.setAttribute("title", "Delete medicine");
                    deleteBtn.dataset.medId = med.id;

                    if (currentUser.role && currentUser.role.toUpperCase() === "PATIENT") {
                        deleteBtn.addEventListener("click", async () => {
                            await deleteMedication(med.id);
                        });
                    } else {
                        deleteBtn.disabled = true;
                    }
                }
                if (deleteBtn) actionWrapper.appendChild(deleteBtn);
                actionCell.appendChild(actionWrapper);

                tr.appendChild(timeCell);
                tr.appendChild(nameCell);
                tr.appendChild(dosageCell);
                tr.appendChild(instrCell);
                tr.appendChild(statusCell);
                tr.appendChild(actionCell);

                tbody.appendChild(tr);
            });
        });

        const totalElem    = document.getElementById("totalDoses");
        const takenElem    = document.getElementById("takenDoses");
        const pendingElem  = document.getElementById("pendingDoses");
        const adherenceElem = document.getElementById("adherence");

        const pending = Math.max(0, totalDoses - takenDoses - missedDoses - skippedDoses);
        const completedDoses = takenDoses + missedDoses + skippedDoses;
        const percent = completedDoses === 0 ? 0 : Math.round((takenDoses / completedDoses) * 100);

        if (statsElem && totalDoses > 0) {
            statsElem.textContent = caregiver && !context.viewAdherenceHistory
                ? translate("dashboard.sharedSummary", { total: totalDoses })
                : translate("dashboard.todaySummary", { total: totalDoses, taken: takenDoses, missed: missedDoses, skipped: skippedDoses, pending });
        }

        if (totalElem)    totalElem.textContent    = meds.length;
        if (takenElem)    takenElem.textContent    = caregiver && !context.viewAdherenceHistory ? "—" : takenDoses;
        if (pendingElem)  pendingElem.textContent  = caregiver && !context.viewAdherenceHistory ? "—" : pending;
        if (adherenceElem) adherenceElem.textContent = caregiver && !context.viewAdherenceHistory ? "—" : percent + "%";
        if (!caregiver) {
            updateMissedDoseNotifications(meds, todayStr);
            // Patient reminder jobs and push registration always belong to
            // the signed-in patient, never a caregiver viewing a shared card.
            _clearDoseTimers();
            scheduleMedicineReminders();
            checkReminders();
            ensurePushSubscription();
            logMissedDoseActivities(meds, todayStr);
        }

        // Report whether today's medications actually loaded. Callers (e.g. the
        // add-medicine flow) use this to avoid showing a successful-but-empty
        // schedule when the medication fetch itself failed.
        return true;
    } catch (err) {
        console.error(err);
        if (renderId !== _dashboardRenderId || currentUser?.id !== accountId) return null;
        showScheduleError("Could not load medicines from server. Your saved medicines are unchanged. Please try again.");
        clearScheduledTimeouts();
        return false;
    }
}
function updateMissedDoseNotifications(meds, todayStr) {
    // This function only updates the badge counter from the CURRENT notifStore.
    // It does NOT rebuild notifStore from scratch — doing so would wipe
    // notifications delivered by the Worker outbox and rendered from the
    // refreshed authoritative history.
    refreshNotifBadge();
}

async function deleteMedication(medId) {
    if (!confirm("Delete this medicine and all its doses?")) return;

    // 1. Target rows and delete buttons for this specific medicine
    const medRows = document.querySelectorAll(`[data-med-id="${medId}"]`);
    const delBtns = document.querySelectorAll(`button.action-btn-delete[data-med-id="${medId}"]`);

    // 2. Mark ONLY this medicine as deleting without hiding the rest of the list
    delBtns.forEach(btn => {
        btn.disabled = true;
        btn.setAttribute("aria-busy", "true");
    });
    medRows.forEach(row => {
        if (row.tagName === "TR") {
            row.style.opacity = "0.5";
            row.style.pointerEvents = "none";
            row.style.transition = "opacity 0.2s ease";
        }
    });

    try {
        const res = await authFetch(`${API_BASE}/medications/${medId}`, {
            method: "DELETE",
        });
        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            showToast(errData.message || "Failed to delete medicine.", "error");
            // Restore UI state for this medicine
            delBtns.forEach(btn => {
                btn.disabled = false;
                btn.removeAttribute("aria-busy");
            });
            medRows.forEach(row => {
                if (row.tagName === "TR") {
                    row.style.opacity = "";
                    row.style.pointerEvents = "";
                }
            });
            return;
        }

        // 3. Optimistically remove the deleted medicine from the rendered table immediately
        medRows.forEach(row => {
            if (row.tagName === "TR") row.remove();
        });

        // 4. Update memory cache optimistically — prevents the deleted med from
        //    re-appearing if scheduleMedicineReminders() or other code re-reads medsCache
        if (Array.isArray(medsCache)) {
            medsCache = medsCache.filter(m => m.id !== medId);
        }

        // Cancel exact-time reminder + missed-dose timers for this medicine immediately.
        _cancelDoseTimersForMed(medId);

        invalidateDataCache("/medications/", "/logs/", "/streaks/");

        showToast("Medicine deleted successfully.", "success");

        // 5. Background re-fetch: fire-and-forget so the table NEVER goes blank.
        //    We do NOT await renderDashboard() here — the rows are already removed above.
        //    A quiet background refresh keeps stats/charts in sync without any visible flash.
        setTimeout(() => {
            renderDashboard().catch(e => console.warn("[Delete] Background refresh failed", e));
            refreshActivityFeed().catch(e => console.warn("[Delete] Activity refresh failed", e));
        }, 400);
    } catch (err) {
        console.error("Delete medication error:", err);
        showToast("Failed to delete medicine.", "error");
        delBtns.forEach(btn => {
            btn.disabled = false;
            btn.removeAttribute("aria-busy");
        });
        medRows.forEach(row => {
            if (row.tagName === "TR") {
                row.style.opacity = "";
                row.style.pointerEvents = "";
            }
        });
    }
}

document.addEventListener("DOMContentLoaded", () => {
    let searchTimer;
    for (const id of ["history-from", "history-to", "history-status"]) {
        document.getElementById(id)?.addEventListener("change", () => renderHistory());
    }
    document.getElementById("history-medicine")?.addEventListener("input", () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => renderHistory(), 250);
    });
    document.getElementById("history-clear-filters")?.addEventListener("click", () => {
        for (const id of ["history-from", "history-to", "history-medicine", "history-status"]) {
            const field = document.getElementById(id);
            if (field) field.value = "";
        }
        renderHistory();
    });
});

function formatDisplayDate(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").slice(0, 10));
    return match ? `${match[3]}/${match[2]}/${match[1]}` : (value || "—");
}

function parseHistoryFilterDate(value) {
    if (!value) return "";
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
    if (!match) return null;
    const iso = `${match[3]}-${match[2]}-${match[1]}`;
    const date = new Date(`${iso}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

async function renderHistory() {
    if (!currentUser) return;
    const renderId = ++_historyRenderId;
    const accountId = currentUser.id;

    const tbody = document.getElementById("history-body");
    const empty = document.getElementById("history-empty");
    const moreButton = document.getElementById("history-load-more");
    const filterError = document.getElementById("history-filter-error");
    const from = parseHistoryFilterDate(document.getElementById("history-from")?.value.trim() || "");
    const to = parseHistoryFilterDate(document.getElementById("history-to")?.value.trim() || "");
    const dateError = from === null || to === null
        ? "Enter dates as DD/MM/YYYY, for example 09/01/2026."
        : from && to && from > to ? "The From date must be on or before the To date." : "";
    if (filterError) { filterError.textContent = dateError; filterError.hidden = !dateError; }
    if (dateError) return;
    const historyParams = new URLSearchParams({ size: "100" });
    if (from) historyParams.set("from", from);
    if (to) historyParams.set("to", to);
    for (const [field, parameter] of [["history-medicine", "medicine"], ["history-status", "status"]]) {
        const value = document.getElementById(field)?.value.trim();
        if (value) historyParams.set(parameter, value);
    }
    if (!tbody || !empty) return;
    if (moreButton) { moreButton.hidden = true; moreButton.onclick = null; }

    // BATCH2: skeleton while fetching
    empty.style.display = "none";
    tbody.innerHTML = [1,2,3,4].map(() => `<tr class="schedule-skeleton"><td><span style="width:65%"></span></td><td><span style="width:50%"></span></td><td><span style="width:60%"></span></td><td><span style="width:35%"></span></td><td><span style="width:40%"></span></td></tr>`).join("");

    try {
        const context = await resolveDashboardPatient();
        if (renderId !== _historyRenderId || currentUser?.id !== accountId) return;
        if (!context || !context.viewAdherenceHistory) {
            tbody.replaceChildren();
            empty.querySelector(".history-empty-title").textContent = "History not shared";
            empty.querySelector(".history-empty-sub").textContent = "The patient must invite you and share adherence history in Care & Safety.";
            empty.style.display = "flex";
            for (const id of ["hist-taken-count", "hist-missed-count", "hist-skipped-count", "hist-pending-count", "hist-adherence-pct"]) {
                const item = document.getElementById(id); if (item) item.textContent = "—";
            }
            return;
        }
        const userId = context.id;
        // Counts are supplementary. A slow or failed stats request must not
        // keep the activity log in its loading state.
        void (currentUser.role?.toUpperCase() === "CAREGIVER" ? fetchJsonFresh : fetchJsonCached)(`${API_BASE}/logs/adherence/stats/${userId}?days=0`, 10000)
            .then((historyStats) => {
                if (renderId !== _historyRenderId || currentUser?.id !== accountId) return;
                const takenCountEl = document.getElementById("hist-taken-count");
                const missedCountEl = document.getElementById("hist-missed-count");
                const skippedCountEl = document.getElementById("hist-skipped-count");
                const pendingCountEl = document.getElementById("hist-pending-count");
                const adherencePctEl = document.getElementById("hist-adherence-pct");
                if (takenCountEl) takenCountEl.textContent = historyStats.takenDoses || 0;
                if (missedCountEl) missedCountEl.textContent = historyStats.missedDoses || 0;
                if (skippedCountEl) skippedCountEl.textContent = historyStats.skipped || 0;
                if (pendingCountEl) pendingCountEl.textContent = historyStats.pendingDoses || 0;
                if (adherencePctEl) adherencePctEl.textContent = (historyStats.adherencePercentage || 0) + "%";
            })
            .catch((err) => console.warn("Could not load history totals", err));

        const res = await authFetch(`${API_BASE}/logs/history/${userId}?${historyParams}&page=0`);
        if (!res.ok) throw new Error("Failed to load history");
        const items = await res.json();
        if (renderId !== _historyRenderId || currentUser?.id !== accountId) return;
        tbody.replaceChildren();

        // Do NOT overwrite the global logs[] here.  The global is the shared
        // source of truth for getDoseStatus() which the dashboard table reads.
        // Overwriting it from renderHistory() creates a race: if the user
        // navigates History → Dashboard quickly, getDoseStatus() would read
        // history-view data and show wrong status pills until renderDashboard()
        // fires its own fetch.  Use a local variable for all History rendering.

        if (items.length === 0) {
            empty.querySelector(".history-empty-title").textContent = "No matching actions";
            empty.querySelector(".history-empty-sub").textContent = "Adjust the filters, or mark a dose on the dashboard to record an action.";
            empty.style.display = "flex";
            return;
        }
        empty.style.display = "none";

        const appendHistoryItems = (entries) => entries.forEach((log) => {
            const tr = document.createElement("tr");

            const statusLower = (log.status || "").toLowerCase();
            if (statusLower === "taken")   tr.classList.add("hist-row-taken");
            if (statusLower === "missed")  {
                tr.classList.add("hist-row-missed");
                tr.style.boxShadow = "0 0 0 1px rgba(239, 68, 68, 0.2)";
            }
            if (statusLower === "skipped") tr.classList.add("hist-row-skipped");
            if (statusLower === "pending") tr.classList.add("hist-row-pending");

            const dateTd = document.createElement("td");
            dateTd.textContent = formatDisplayDate(log.date);

            const timeTd = document.createElement("td");
            const timeChip = document.createElement("span");
            timeChip.className = "hist-time-chip";
            timeChip.textContent = log.time;
            timeTd.appendChild(timeChip);

            const nameTd = document.createElement("td");
            nameTd.className = "hist-med-name";
            nameTd.textContent = log.medicineName || "-";

            const doseTd = document.createElement("td");
            doseTd.textContent = log.dosage || "-";

            const statusTd = document.createElement("td");
            const statusPill = document.createElement("span");
            statusPill.className = "status-pill";
            if (statusLower === "taken")        statusPill.classList.add("status-taken");
            else if (statusLower === "missed")  statusPill.classList.add("status-missed");
            else if (statusLower === "skipped") statusPill.classList.add("status-skipped");
            else                                statusPill.classList.add("status-pending");
            statusPill.textContent = log.status;
            statusTd.appendChild(statusPill);

            tr.appendChild(dateTd);
            tr.appendChild(timeTd);
            tr.appendChild(nameTd);
            tr.appendChild(doseTd);
            tr.appendChild(statusTd);

            tbody.appendChild(tr);
        });
        appendHistoryItems(items);
        if (moreButton) {
            let nextPage = 1;
            moreButton.hidden = items.length < 100;
            moreButton.onclick = async () => {
                if (moreButton.disabled || renderId !== _historyRenderId || currentUser?.id !== accountId) return;
                moreButton.disabled = true;
                moreButton.textContent = "Loading…";
                try {
                    const response = await authFetch(`${API_BASE}/logs/history/${userId}?${historyParams}&page=${nextPage}`);
                    if (!response.ok) throw new Error("Failed to load older history");
                    const older = await response.json();
                    if (renderId !== _historyRenderId || currentUser?.id !== accountId) return;
                    appendHistoryItems(older);
                    nextPage++;
                    moreButton.hidden = older.length < 100;
                } catch {
                    showToast("Could not load older actions. Please retry.", "error");
                } finally {
                    moreButton.disabled = false;
                    moreButton.textContent = "Load older actions";
                }
            };
        }
    } catch (err) {
        if (renderId !== _historyRenderId) return;
        console.error(err);
        tbody.replaceChildren();
        empty.style.display = "flex";
        empty.querySelector(".history-empty-title").textContent = "Could not load history";
        empty.querySelector(".history-empty-sub").textContent = "Please check your connection and try again.";
    }
}

function getDoseStatus(userId, medId, dateStr, timeStr) {
    const entries = logs.filter(
        (l) =>
            Number(l.medId ?? l.medicationId) === Number(medId) &&
            l.date === dateStr &&
            l.time === timeStr
    );
    // Older schemas may contain duplicate rows for one local dose. Prefer an
    // existing completed state; new requests cannot correct MISSED to TAKEN.
    const statuses = entries.map(entry => (entry.status || "").toUpperCase());
    if (statuses.includes("TAKEN")) return "TAKEN";
    if (statuses.includes("SKIPPED")) return "SKIPPED";
    if (statuses.includes("MISSED")) return "MISSED";
    return "PENDING";
}

async function markDoseTaken(userId, medId, dateStr, timeStr, medName = "", targetButton = null, occurrenceId = null) {
    stopReminderAudio();

    const body = {
        userId,
        medicationId: medId,
        date: dateStr,
        time: timeStr,
        status: "TAKEN",
        ...(Number.isSafeInteger(Number(occurrenceId)) && Number(occurrenceId) > 0 ? { occurrenceId: Number(occurrenceId) } : {}),
    };

    const initialButtonText = targetButton ? targetButton.textContent : "";

    if (targetButton) {
        targetButton.textContent = "Marking...";
        targetButton.disabled = true;
    }

    const confirmTaken = () => {
        invalidateDataCache("/logs/today/", "/logs/summary/", "/logs/adherence/", "/streaks/");
        if (targetButton) {
            targetButton.textContent = "Taken";
            targetButton.className = "action-btn action-btn-taken";
        }
        if (medName) addNotification(
            "adherence", `${medName} marked as taken`,
            `Dose at ${timeStr} recorded for ${dateStr}.`,
            `taken:${medId}:${dateStr}:${timeStr}`
        );
        return true;
    };
    const readCommittedStatus = async () => {
        const params = new URLSearchParams({ medicationId: String(medId), date: dateStr, time: timeStr });
        const response = await authFetch(`${API_BASE}/logs/slot-status?${params}`, { timeout: 8000 });
        if (!response.ok) throw new Error("Dose status could not be verified");
        return String((await response.json()).status || "").toUpperCase();
    };

    try {
        const res = await authFetch(`${API_BASE}/logs/mark`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            if ([404, 409, 500, 503].includes(res.status)) {
                try { if (await readCommittedStatus() === "TAKEN") return confirmTaken(); }
                catch { /* The outcome remains uncertain; do not repeat the write. */ }
            }
            if (res.status >= 500) {
                invalidateDataCache("/logs/today/", "/logs/summary/", "/logs/adherence/", "/streaks/");
                if (targetButton) { targetButton.textContent = "Status unknown"; targetButton.disabled = true; }
                showToast("Could not confirm this dose. Check today's status before trying again.", "warning", 8000);
                return null;
            }
            const detail = await res.text().catch(() => "");
            console.error("[DoseBuddy] Dose status could not be saved:", res.status);
            if (targetButton) {
                targetButton.textContent = initialButtonText || "Mark taken";
                targetButton.disabled = false;
            }
            let message = "Failed to mark dose as taken. Please try again.";
            try {
                const body = JSON.parse(detail);
                if (typeof body.message === "string" && body.message) message = body.message;
            } catch { /* keep the safe generic message for non-JSON errors */ }
            showToast(message, "error", 6000);
            if (res.status === 409) {
                invalidateDataCache("/logs/today/", "/logs/summary/", "/logs/adherence/", "/streaks/");
                renderDashboard().catch((err) => console.warn("Dashboard refresh after deadline conflict failed:", err));
            }
            return false;
        } else return confirmTaken();
    } catch (err) {
        // A timeout is not proof that TiDB rolled back. Read the committed slot
        // before showing an error or permitting another click.
        try { if (await readCommittedStatus() === "TAKEN") return confirmTaken(); }
        catch { /* A failed receipt read must not be treated as a failed write. */ }
        console.warn("Dose outcome could not be confirmed", err);
        invalidateDataCache("/logs/today/", "/logs/summary/", "/logs/adherence/", "/streaks/");
        if (targetButton) {
            targetButton.textContent = "Status unknown";
            targetButton.disabled = true;
        }
        showToast("Could not confirm this dose. Check today's status before trying again.", "warning", 8000);
        return null;
    }
}

async function markDoseSkipped(userId, medId, dateStr, timeStr, medName = "", targetButton = null, occurrenceId = null) {
    const body = {
        userId, medicationId: medId, date: dateStr, time: timeStr, status: "SKIPPED",
        ...(Number.isSafeInteger(Number(occurrenceId)) && Number(occurrenceId) > 0 ? { occurrenceId: Number(occurrenceId) } : {}),
    };
    if (targetButton) {
        targetButton.textContent = "Skipping...";
        targetButton.disabled = true;
    }
    const confirmSkipped = () => {
        const entry = logs.find((l) => Number(l.medId ?? l.medicationId) === Number(medId) && l.date === dateStr && l.time === timeStr);
        if (entry) entry.status = "SKIPPED";
        invalidateDataCache("/logs/today/", "/logs/summary/", "/logs/adherence/", "/streaks/");
        if (targetButton) { targetButton.textContent = "Skipped"; targetButton.disabled = true; }
        if (medName) addNotification("adherence", `${medName} marked as skipped`,
            `Dose at ${timeStr} skipped for ${dateStr}.`, `skipped:${medId}:${dateStr}:${timeStr}`);
        renderDashboard().catch((err) => console.warn("Dashboard refresh after skip failed:", err));
        return true;
    };
    const readCommittedStatus = async () => {
        const params = new URLSearchParams({ medicationId: String(medId), date: dateStr, time: timeStr });
        const response = await authFetch(`${API_BASE}/logs/slot-status?${params}`, { timeout: 8000 });
        if (!response.ok) throw new Error("Dose status could not be verified");
        return String((await response.json()).status || "").toUpperCase();
    };
    const holdUnknown = () => {
        invalidateDataCache("/logs/today/", "/logs/summary/", "/logs/adherence/", "/streaks/");
        if (targetButton) { targetButton.textContent = "Status unknown"; targetButton.disabled = true; }
        showToast("Could not confirm this dose. Check today's status before trying again.", "warning", 8000);
        return null;
    };
    try {
        const res = await authFetch(`${API_BASE}/logs/mark`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        if ([409, 500, 503].includes(res.status)) {
            try { if (await readCommittedStatus() === "SKIPPED") return confirmSkipped(); }
            catch { /* The write may have committed; do not infer a failure. */ }
        }
        // A different terminal dose or expired deadline is a conflict.
        if (res.status === 409) {
            invalidateDataCache("/logs/today/", "/logs/summary/", "/logs/adherence/", "/streaks/");
            renderDashboard().catch((err) => console.warn("Dashboard refresh after skip failed:", err));
            showToast("This dose is already final or its one-hour deadline has passed.", "error", 6000);
            return false;
        }
        if (res.status >= 500) return holdUnknown();
        if (!res.ok) {
            const detail = await res.text().catch(() => "");
            console.error("[DoseBuddy] Dose skip could not be saved:", res.status);
            if (targetButton) {
                targetButton.textContent = "Skip";
                targetButton.disabled = false;
            }
            let message = "Failed to skip dose. Please try again.";
            try {
                const errBody = JSON.parse(detail);
                if (typeof errBody.message === "string" && errBody.message) message = errBody.message;
            } catch { /* keep the safe generic message for non-JSON errors */ }
            showToast(message, "error", 6000);
            return false;
        }
        return confirmSkipped();
    } catch (err) {
        try { if (await readCommittedStatus() === "SKIPPED") return confirmSkipped(); }
        catch { /* A failed receipt read leaves the outcome unknown. */ }
        console.warn("Dose skip outcome could not be confirmed", err);
        return holdUnknown();
    }
}

async function snoozeDose(occurrenceId, minutes) {
    if (occurrenceId == null) return { ok: false, snoozeUntil: null };
    try {
        const res = await authFetch(`${API_BASE}/doses/${occurrenceId}/snooze`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ minutes }),
        });
        if (res.status === 409) {
            const detail = await res.json().catch(() => ({}));
            showToast(detail.message || "This dose is no longer available to snooze.", "error", 6000);
            return { ok: false, snoozeUntil: null };
        }
        if (!res.ok) {
            const detail = await res.text().catch(() => "");
            console.error("[DoseBuddy] Dose snooze could not be saved:", res.status);
            let message = "Could not snooze the dose. Please try again.";
            try {
                const errBody = JSON.parse(detail);
                if (typeof errBody.message === "string" && errBody.message) message = errBody.message;
            } catch { /* keep the safe generic message for non-JSON errors */ }
            showToast(message, "error", 6000);
            return { ok: false, snoozeUntil: null };
        }
        const data = await res.json().catch(() => ({}));
        const snoozeUntil = data.snoozeUntil || null;
        const entry = logs.find((l) => l.occurrence_id === Number(occurrenceId));
        if (entry) entry.snooze_until = snoozeUntil;
        addNotification("adherence", `Reminder snoozed for ${minutes} minutes`, `Dose reminder rescheduled.`,
            `snooze:${occurrenceId}:${minutes}:${Date.parse(snoozeUntil)}`);
        return { ok: true, snoozeUntil };
    } catch (err) {
        console.error(err);
        showToast("Network error. Please try again.", "error");
        return { ok: false, snoozeUntil: null };
    }
}

let missedMiniChart = null;

function renderMissedMiniChart(labels, missedValues) {
    const ctx = document.getElementById("missed-mini-chart");
    if (!ctx) return;

    if (missedMiniChart) { missedMiniChart.destroy(); missedMiniChart = null; }
    const existing = Chart.getChart(ctx);
    if (existing) existing.destroy();

    const isDark = document.body.classList.contains("dark-mode");
    const barColor  = isDark ? "rgba(248,113,113,0.55)" : "rgba(220,38,38,0.45)";
    const barBorder = isDark ? "#f87171" : "#dc2626";
    const gridColor = isDark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.05)";
    const tickColor = isDark ? "#555555" : "#8c8278";

    missedMiniChart = new Chart(ctx, {
        type: "bar",
        data: {
            labels: labels,
            datasets: [{
                label: "Missed",
                data: missedValues,
                backgroundColor: barColor,
                borderColor: barBorder,
                borderWidth: 1.5,
                borderRadius: 4,
                borderSkipped: false,
            }]
        },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: (ctx) => ` ${ctx.parsed.y} missed`
                    }
                }
            },
            scales: {
                x: { grid: { display: false }, ticks: { color: tickColor, font: { size: 9 } } },
                y: { beginAtZero: true, ticks: { precision: 0, color: tickColor, font: { size: 9 } }, grid: { color: gridColor } }
            }
        }
    });
}

function adherenceSeries(days) {
    const ordered = Array.isArray(days) ? days : [];
    return {
        labels: ordered.map(day => {
            const date = String(day.date || "");
            return /^\d{4}-\d{2}$/.test(date) ? date : date.slice(5, 10);
        }),
        taken: ordered.map(day => Number(day.takenCount ?? day.taken ?? 0)),
        missed: ordered.map(day => Number(day.missedCount ?? day.missed ?? 0))
    };
}

async function renderReports(preloadedHistory, preloadedContext) {
    if (!currentUser) return;
    const accountId = currentUser.id;
    const exportControls = document.getElementById("reports-export-controls");
    if (exportControls) exportControls.style.display = currentUser.role?.toUpperCase() === "CAREGIVER" ? "none" : "";
    const renderId = ++_reportsRenderId;
    let context;
    try { context = preloadedContext || await resolveDashboardPatient(); }
    catch (error) { console.warn("Could not check report access:", error); return; }
    if (renderId !== _reportsRenderId || currentUser?.id !== accountId) return;
    if (!context || !context.viewAdherenceHistory) {
        const empty = document.getElementById("reports-empty-page");
        if (empty) { empty.style.display = "flex"; empty.textContent = "This patient has not shared adherence history."; }
        const dashboardEmpty = document.getElementById("reports-empty");
        if (dashboardEmpty) { dashboardEmpty.style.display = "block"; dashboardEmpty.textContent = "Patient adherence is not shared."; }
        document.getElementById("weekly-chart-container")?.setAttribute("hidden", "");
        document.getElementById("weekly-adherence-card")?.classList.add("dashboard-card-empty");
        if (weeklyChart) { weeklyChart.destroy(); weeklyChart = null; }
        const reportChart = document.getElementById("weekly-chart-reports");
        if (reportChart) window.Chart?.getChart?.(reportChart)?.destroy();
        for (const id of ["rpt-total-doses", "rpt-taken-doses", "rpt-missed-doses", "rpt-adherence",
            "adash-dl-taken", "adash-dl-missed", "adash-dl-skipped", "adash-dl-pending"]) {
            const item = document.getElementById(id); if (item) item.textContent = "—";
        }
        const records = document.getElementById("adash-health-records");
        if (records) records.textContent = "No patient health data is shared with this account.";
        return;
    }
    const reportOwnerId = context.id;

    // ── Determine the active period from the selected tab ─────────────────
    // adashCurrentPeriod is set by setupAnalyticsFilterTabs().
    // Default 7 on first load; "all" for All Time.
    const period      = adashCurrentPeriod; // number of days, or "all"
    const periodDays  = (period === "all" || !period) ? 0 : Number(period);
    const periodLabel = periodDays === 0 ? "All Time" : `Last ${periodDays} Days`;

    // Sync the export dropdown to match the active tab so PDF exports are consistent
    // (dropdown removed — period is now read directly from adashCurrentPeriod in exportReportsPDF)

    const dashEmpty = document.getElementById("reports-empty");
    const dashCtx   = document.getElementById("weekly-chart");
    const dashChartContainer = document.getElementById("weekly-chart-container");
    const dashCard = document.getElementById("weekly-adherence-card");
    const rptCtx    = document.getElementById("weekly-chart-reports");
    const rptEmpty  = document.getElementById("reports-empty-page");
    const dashboardIsVisible = document.getElementById("dashboard-view")?.classList.contains("active");
    const reportsIsVisible = document.getElementById("reports-view")?.classList.contains("active");

    // Guard on rptCtx (the reports-view canvas), not dashCtx.
    // dashCtx lives inside dashboard-view and may be hidden when reports is active.
    if (!rptCtx && !dashCtx) return;

    // Hoisted so the try block can populate them and the finally call below
    // can pass them into renderAnalyticsDashboard(), eliminating duplicate
    // network requests.
    let _rptStats  = undefined;  // adherence/stats response object
    let _rptStreak = undefined;  // recalculated streak DTO

    try {
        // The chart and cards use authoritative period summaries. Today's
        // already-loaded logs are passed only to the additional Analytics cards.
        const statsApiDays = dashboardIsVisible ? 7 : (periodDays === 0 ? 0 : periodDays);

        const chartDays = dashboardIsVisible ? 7 : (periodDays === 0 ? 90 : periodDays);
        // Summary cards and charts should not wait for the much larger doctor
        // report (symptoms, water, vitals and every dose row). Load that only
        // for its own health-record section after the primary view is painted.
        const [dailySummary, stats, chartReady] = await Promise.all([
            (currentUser.role?.toUpperCase() === "CAREGIVER" ? fetchJsonFresh : fetchJsonCached)(`${API_BASE}/logs/summary/${reportOwnerId}?days=${chartDays}`, 10000),
            (currentUser.role?.toUpperCase() === "CAREGIVER" ? fetchJsonFresh : fetchJsonCached)(`${API_BASE}/logs/adherence/stats/${reportOwnerId}?days=${statsApiDays}`, 10000),
            ensureCharts().then(() => true, () => false)
        ]);
        if (renderId !== _reportsRenderId || currentUser?.id !== accountId) return;
        _rptStats = stats;

        // ── Build daily buckets for the chart ─────────────────────────────
        // Determine the date range to display
        // The API already returns one day per date in the patient's time zone.
        // Building buckets from this device's clock shifted or discarded days
        // when caregiver and patient were in different zones.
        const { labels, taken: takenValues, missed: missedValues } = adherenceSeries(dailySummary);
        const hasData      = takenValues.some(v => v > 0) || missedValues.some(v => v > 0);

        // ── Dashboard mini chart (Weekly Adherence card on dashboard) ──────
        // Only draw onto the dashboard canvas (#weekly-chart) when the
        // dashboard view is actually visible.  Drawing on a hidden canvas
        // causes Chart.js to produce a 0×0 chart AND can throw an error that
        // aborts the rest of renderReports() (including the stat-card writes).
        if (dashboardIsVisible) {
            const showChart = hasData && chartReady;
            if (dashChartContainer) dashChartContainer.hidden = !showChart;
            dashCard?.classList.toggle("dashboard-card-empty", !showChart);
            if (dashEmpty) {
                dashEmpty.style.display = showChart ? "none" : "block";
                if (!showChart) dashEmpty.textContent = hasData ? "The chart is unavailable right now. Your dose records are unchanged." : translate("dashboard.chartNoData");
            }
            if (weeklyChart) { weeklyChart.destroy(); weeklyChart = null; }
            const _existingDash = chartReady ? Chart.getChart(dashCtx) : null;
            if (_existingDash) _existingDash.destroy();
            if (showChart) weeklyChart = new Chart(dashCtx, {
                type: "bar",
                data: {
                    labels,
                    datasets: [
                        {
                            label: translate("dashboard.taken"),
                            data: takenValues,
                            backgroundColor: "rgba(0,161,155,0.18)",
                            borderColor: "#00A19B",
                            borderWidth: 2,
                            borderRadius: 6,
                            borderSkipped: false,
                        },
                        {
                            label: translate("dashboard.missed"),
                            data: missedValues,
                            backgroundColor: "rgba(220,38,38,0.15)",
                            borderColor: "#dc2626",
                            borderWidth: 2,
                            borderRadius: 6,
                            borderSkipped: false,
                        },
                    ],
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    animation: false,
                    plugins: {
                        legend: { display: true, position: "top", labels: { boxWidth: 12, font: { size: 11 }, color: "#4a4540" } },
                    },
                    scales: {
                        x: { grid: { color: "rgba(0,0,0,0.05)" }, ticks: { color: "#8c8278", maxTicksLimit: 10 } },
                        y: { beginAtZero: true, ticks: { precision: 0, color: "#8c8278" }, grid: { color: "rgba(0,0,0,0.05)" } },
                    },
                },
            });
        }

        // ── Reports page chart ─────────────────────────────────────────────
        if (rptCtx && reportsIsVisible && chartReady) {
            if (rptEmpty) rptEmpty.style.display = hasData ? "none" : "flex";
            const _rptDark = document.body.classList.contains("dark-mode");
            const _rptTickColor = _rptDark ? "#a8a8a8" : "#8c8278";
            const _rptGridColor = _rptDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)";
            const _rptLegendColor = _rptDark ? "#a8a8a8" : "#4a4540";
            const existing = Chart.getChart(rptCtx);
            if (existing) existing.destroy();
            new Chart(rptCtx, {
                type: "bar",
                data: {
                    labels,
                    datasets: [
                        {
                            label: "Taken",
                            data: takenValues,
                            backgroundColor: "rgba(0,161,155,0.15)",
                            borderColor: "#00A19B",
                            borderWidth: 2,
                            borderRadius: 8,
                            borderSkipped: false,
                        },
                        {
                            label: "Missed",
                            data: missedValues,
                            backgroundColor: "rgba(220,38,38,0.12)",
                            borderColor: "#dc2626",
                            borderWidth: 2,
                            borderRadius: 8,
                            borderSkipped: false,
                        },
                    ],
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    animation: false,
                    plugins: {
                        legend: { display: true, position: "top", labels: { boxWidth: 12, font: { size: 11 }, color: _rptLegendColor } },
                        tooltip: {
                            callbacks: {
                                label: (ctx) => ` ${ctx.parsed.y} dose(s) ${ctx.dataset.label.toLowerCase()}`,
                            },
                        },
                    },
                    scales: {
                        x: { grid: { display: false }, ticks: { color: _rptTickColor, maxTicksLimit: 10 } },
                        y: { beginAtZero: true, ticks: { precision: 0, color: _rptTickColor }, grid: { color: _rptGridColor } },
                    },
                },
            });
        }

        // The selected-period totals come from the same server summary as the
        // daily trend, including skipped and still-pending scheduled doses.
        const filteredTaken  = stats.takenDoses || 0;
        const filteredMissed = stats.missedDoses || 0;
        const filteredTotal  = stats.totalDoses || 0;
        const filteredAdher  = stats.adherencePercentage || 0;

        // The stats response was fetched with the chart data above.
        try {
            if (stats) {
                // Keep the displayed period totals in sync with the chart.
                const totalEl  = document.getElementById("rpt-total-doses");
                const takenEl  = document.getElementById("rpt-taken-doses");
                const missedEl = document.getElementById("rpt-missed-doses");
                const adherEl  = document.getElementById("rpt-adherence");

                if (totalEl)  totalEl.textContent  = filteredTotal;
                if (takenEl)  takenEl.textContent   = filteredTaken;
                if (missedEl) missedEl.textContent  = filteredMissed;
                if (adherEl)  adherEl.textContent   = filteredAdher + "%";

                // Missed-doses detail card
                const missedCard        = document.getElementById("missed-doses-card");
                const missedTodayEl     = document.getElementById("missed-today");
                const missedWeekEl      = document.getElementById("missed-week");
                const missedMonthEl     = document.getElementById("missed-month");
                const mostMissedMedEl   = document.getElementById("most-missed-med");
                const mostMissedCountEl = document.getElementById("most-missed-count");
                const missedAlertBanner = document.getElementById("missed-alert-banner");
                const mdsSuccessPanel   = document.getElementById("mds-success-panel");

                if (missedCard && filteredMissed > 0) {
                    missedCard.style.display = "block";
                    // These sub-counts always refer to absolute today/week/month
                    // (they're independent of the selected period).
                    if (missedTodayEl)  missedTodayEl.textContent  = stats.missedToday       || 0;
                    if (missedWeekEl)   missedWeekEl.textContent   = stats.missedThisWeek    || 0;
                    if (missedMonthEl)  missedMonthEl.textContent  = stats.missedThisMonth   || 0;
                    if (mostMissedMedEl) mostMissedMedEl.textContent = stats.mostMissedMedicine || "—";
                    if (mostMissedCountEl) {
                        const cnt = stats.mostMissedCount || 0;
                        mostMissedCountEl.textContent = cnt > 0 ? `${cnt} time${cnt > 1 ? "s" : ""}` : "";
                    }

                    if (missedAlertBanner && mdsSuccessPanel) {
                        if (filteredAdher < 70) {
                            missedAlertBanner.style.display = "flex";
                            mdsSuccessPanel.style.display   = "none";
                            const alertTextEl = document.getElementById("missed-alert-text");
                            if (alertTextEl) {
                                alertTextEl.textContent = filteredAdher < 50
                                    ? `Your adherence is critically low at ${filteredAdher}% for ${periodLabel}. Please consult your healthcare provider and enable stronger reminders.`
                                    : `Your adherence dropped to ${filteredAdher}% for ${periodLabel}. Try enabling reminders or adjusting your medication schedule.`;
                            }
                        } else {
                            missedAlertBanner.style.display = "none";
                            mdsSuccessPanel.style.display   = "flex";
                        }
                    }

                    if (chartReady) renderMissedMiniChart(labels, missedValues);

                } else if (missedCard) {
                    missedCard.style.display = "none";
                }
            }
        } catch (statsErr) {
            // Stats detail failed — still show the client-computed totals above
            console.warn("Could not load adherence stats detail:", statsErr);

            const totalEl  = document.getElementById("rpt-total-doses");
            const takenEl  = document.getElementById("rpt-taken-doses");
            const missedEl = document.getElementById("rpt-missed-doses");
            const adherEl  = document.getElementById("rpt-adherence");
            if (totalEl)  totalEl.textContent  = filteredTotal;
            if (takenEl)  takenEl.textContent   = filteredTaken;
            if (missedEl) missedEl.textContent  = filteredMissed;
            if (adherEl)  adherEl.textContent   = filteredAdher + "%";
        }

        // Render streak analytics in reports and capture the recalculated
        // streak so we can pass it into renderAnalyticsDashboard() below,
        // avoiding the stale GET /streaks/{id} call that returns perfectDays=0.
        _rptStreak = currentUser.role?.toUpperCase() === "CAREGIVER" ? null : await renderReportsStreak();

    } catch (err) {
        console.error("[renderReports]", err);
        if (dashEmpty) { dashEmpty.style.display = "block"; dashEmpty.textContent = "Could not load report data."; }
        if (dashChartContainer) dashChartContainer.hidden = true;
        dashCard?.classList.add("dashboard-card-empty");
        if (rptEmpty)  { rptEmpty.style.display  = "flex"; }
        // Do not attempt to render the analytics dashboard when the primary
        // data fetch failed — it would fire 2–4 more network requests against
        // an already-failing network, and render with undefined/empty data.
        return;
    }

    // ── Analytics dashboard extra sections ─────────────────────────────────
    // Pass the already-fetched stats, freshly recalculated streak, AND the
    // current medsCache so renderAnalyticsDashboard() can skip its duplicate
    // /medications/today fetch.  Using medsCache here guarantees the medicine
    // count in the analytics stat cards is identical to what the dashboard
    // already displayed — eliminating the count mismatch (Issue 3) and the
    // flash of wrong medicines (Issue 4) that occurred when the second fetch
    // raced with the first and returned a slightly different result.
    // Pass undefined for medsCache when it hasn't been populated yet (e.g.
    // direct navigation to reports view before the dashboard ever loaded) so
    // renderAnalyticsDashboard falls back to its own fetch gracefully.
    if (reportsIsVisible) {
        const _medsForAnalytics = (medsCache && medsCache.length > 0) ? medsCache : undefined;
        const analytics = renderAnalyticsDashboard(_rptStats, _rptStreak, _medsForAnalytics,
            preloadedHistory, context, undefined, renderId)
            .catch(error => console.warn("Analytics details could not load:", error));
        void analytics;
        if (currentUser.role?.toUpperCase() !== "CAREGIVER") {
            renderAnalyticsHealthRecords(undefined, false);
            const to = reminderLocalParts(new Date(), reminderZone()).date;
            const fromDate = new Date(`${to}T00:00:00Z`);
            fromDate.setUTCDate(fromDate.getUTCDate() - Math.max(0, periodDays - 1));
            const from = periodDays ? fromDate.toISOString().slice(0, 10) : "all";
            const details = fetchJsonCached(`${API_BASE}/health-reports?${new URLSearchParams({ from, to })}`, 10000)
                .catch(error => { console.warn("Detailed health records could not load:", error); return null; });
            void details.then(report => {
                if (_reportsRenderId !== renderId || currentUser?.id !== accountId) return;
                renderAnalyticsHealthRecords(report, false);
            });
        }
    }
}

// ═══════════════════════════════════════════════════════════════════
//  ANALYTICS DASHBOARD — full implementation
// ═══════════════════════════════════════════════════════════════════

// Track current analytics period (days, or "all")
let adashCurrentPeriod = 7;

// Chart instances for analytics dashboard
let adashDonutChart    = null;
let adashBmiChart      = null;
let adashHrChart       = null;
let adashBpChart       = null;
let adashSugarChart    = null;
let adashWeightChart   = null;
let _analyticsBmiHistory = [];
let _analyticsVitalsHistory = [];

/**
 * Main entry point — called whenever reports view opens or period changes.
 * Fires all data loads in parallel.
 *
 * @param {object|undefined} preloadedStats  - Already-fetched adherence/stats
 *     object from renderReports().  When provided, the duplicate
 *     GET /logs/adherence/stats fetch is skipped entirely and the stat-card
 *     elements that renderReports() already wrote are NOT overwritten.
 * @param {object|undefined} preloadedStreak - Already-recalculated streak DTO
 *     from renderReportsStreak().  When provided, the stale
 *     GET /streaks/{id} fetch (which always returns perfectDaysThisWeek=0)
 *     is replaced with this live recalculated value.
 * @param {Array|undefined} preloadedMeds - Already-fetched today's medications
 *     array.  When provided (e.g. passed from renderDashboard via renderReports),
 *     the duplicate GET /medications/today fetch is skipped — eliminating the
 *     race condition where a second fetch could return a different (stale) set
 *     and briefly show wrong medicines (Issue 4) with an incorrect count (Issue 3).
 * @param {Array|undefined} preloadedTodayLogs - Already-fetched today's intake logs
 *     array. When provided, the duplicate GET /logs/today/{id} fetch is skipped.
 */
async function renderAnalyticsDashboard(preloadedStats, preloadedStreak, preloadedMeds, preloadedTodayLogs, preloadedContext, healthReport, reportRenderId) {
    if (!currentUser) return;
    const sessionEpoch = _jsonSessionEpoch;
    const chartReady = ensureCharts().catch(() => null);
    const accountId = currentUser.id;
    const context = preloadedContext || await resolveDashboardPatient();
    if (!context || !context.viewAdherenceHistory || currentUser?.id !== accountId) return;
    const uid = context.id;
    const caregiver = currentUser.role?.toUpperCase() === "CAREGIVER";
    for (const selector of [".adash-health-score-card", "#adash-current-bmi", "#adash-vitals-logged"]) {
        const item = document.querySelector(selector);
        const card = selector.startsWith("#") ? item?.closest(".adash-stat-card") : item;
        if (card) card.style.display = caregiver ? "none" : "";
    }
    for (const id of ["adash-total-meds", "adash-active-meds", "adash-today-doses"]) {
        const card = document.getElementById(id)?.closest(".adash-stat-card");
        if (card) card.style.display = caregiver && !context.viewMedicationSchedule ? "none" : "";
    }

    // Compute local date string the same way renderDashboard() does — avoids UTC mismatch.
    const _analyticsTodayStr = reminderLocalParts(new Date(), context.timeZone || reminderZone()).date;

    // FIX Issue 3 & 4: When called from renderReports() → renderDashboard(),
    // medsCache is already populated with the definitive today's-medicines set.
    // Skipping the duplicate /medications/today fetch prevents:
    //   • Issue 3 — wrong count: two fetches can return different active-med
    //     sets if an add/delete races between the two requests.
    //   • Issue 4 — random medicines appear then disappear: the second
    //     independent fetch could return a slightly different array (e.g. a
    //     medicine just deleted still in flight), causing a flash of wrong data
    //     before the UI settles.
    const needMeds = preloadedMeds === undefined;
    const needTodayLogs = preloadedTodayLogs === undefined;

    // Issue #10 fix: Caregivers see medicine data for their linked patient,
    // not for their own account.  Apply the same URL logic that renderDashboard()
    // uses so the Analytics medicine count and donut always match the dashboard.
    const _analyticsMedsUrl = `${API_BASE}/medications/today/${uid}?date=${encodeURIComponent(_analyticsTodayStr)}`;

    // When called from renderReports(), stats and streak are already available.
    // Skip those two fetches to avoid duplicate network requests and stat-card
    // overwrites.  For the remaining four endpoints fire them in parallel as before.
    const parallelFetches = [
        needMeds && context.viewMedicationSchedule ? authFetch(_analyticsMedsUrl) : Promise.resolve(null),
        needTodayLogs ? (caregiver ? fetchJsonFresh : fetchJsonCached)(`${API_BASE}/logs/today/${uid}?date=${encodeURIComponent(_analyticsTodayStr)}`, 10000).catch(() => null) : Promise.resolve(null),
        caregiver ? Promise.resolve(null) : fetchJsonCached(`${API_BASE}/bmi/recent/${uid}?limit=100`, 10000).catch(() => null),
        caregiver ? Promise.resolve(null) : fetchJsonCached(`${API_BASE}/vitals/recent/${uid}?limit=100`, 10000).catch(() => null)
    ];

    const [
        medsResult,
        todayLogsResult,
        bmiHistResult,
        vitalsHistResult
    ] = await Promise.allSettled(parallelFetches);

    // Also fetch stats and streak when NOT called from renderReports()
    // (e.g. direct navigation to analytics-view, period tab changes).
    // Fire them in parallel with each other when both are needed.
    let statsResult, streakResult;
    const needStats  = preloadedStats  === undefined;
    const needStreak = preloadedStreak === undefined;

    if (needStats && needStreak) {
        // Both needed — fetch in parallel
        [statsResult, streakResult] = await Promise.all([
            authFetch(`${API_BASE}/logs/adherence/stats/${uid}`),
            caregiver ? Promise.resolve(null) : fetchJsonCached(`${API_BASE}/streaks/${uid}`, 10000).then(data => ({ ok: true, json: async () => data }))
        ]);
    } else if (needStats) {
        statsResult  = await authFetch(`${API_BASE}/logs/adherence/stats/${uid}`);
    } else if (needStreak) {
        // Use the recalculate endpoint so perfectDaysThisWeek/Month are correct.
        streakResult = caregiver ? null : await fetchJsonCached(`${API_BASE}/streaks/${uid}`, 10000).then(data => ({ ok: true, json: async () => data }));
    }

    // Helper: safely extract JSON from a fetch response
    async function safeJson(res, fallback) {
        try {
            if (!res || !res.ok) return fallback;
            return await res.json();
        } catch (e) {
            return fallback;
        }
    }

    // Helper: safely extract JSON from a settled fetch result
    async function settled(result, fallback) {
        try {
            if (result.status !== "fulfilled" || !result.value) return fallback;
            const res = result.value;
            if (res && typeof res.json === "function") {
                if (!res.ok) return fallback;
                return await res.json();
            }
            return res !== null && res !== undefined ? res : fallback;
        } catch (e) {
            return fallback;
        }
    }

    const rawBmi = await settled(bmiHistResult, []);
    const rawVitals = await settled(vitalsHistResult, []);

    const meds       = preloadedMeds !== undefined ? preloadedMeds : await settled(medsResult, []);
    const todayLogs  = preloadedTodayLogs !== undefined ? preloadedTodayLogs : await settled(todayLogsResult, []);
    const bmiHistory = (Array.isArray(rawBmi) ? rawBmi : []).slice().reverse();
    const vitalsHist = (Array.isArray(rawVitals) ? rawVitals : []).slice().reverse();
    _analyticsBmiHistory = bmiHistory;
    _analyticsVitalsHistory = vitalsHist;

    // Use preloaded values when available; otherwise parse the fetched responses.
    const stats  = preloadedStats  !== undefined ? preloadedStats  : await safeJson(statsResult,  {});
    const streak = preloadedStreak !== undefined ? preloadedStreak : await safeJson(streakResult, {});
    if (currentUser?.id !== accountId || _jsonSessionEpoch !== sessionEpoch) return;
    if (reportRenderId !== undefined && reportRenderId !== _reportsRenderId) return;
    if (caregiver && dashboardPatientContext?.id !== uid) return;

    // ── 1. Stat cards ──────────────────────────────────────────────────────
    // Each render step is individually guarded so one DOM error can't
    // cascade and blank out the rest of the page.
    // Pass skipReportCards=true when we were called from renderReports() so
    // adashRenderStatCards does NOT overwrite the period-filtered values that
    // renderReports() already wrote into rpt-taken-doses / rpt-missed-doses /
    // rpt-adherence.
    const _skipRptCards = preloadedStats !== undefined;
    try { adashRenderStatCards(meds, stats, todayLogs, bmiHistory, vitalsHist, _skipRptCards, _analyticsTodayStr); }
    catch (e) { console.warn("[Analytics] stat cards error:", e); }

    // ── 2. Health Score ────────────────────────────────────────────────────
    try { adashRenderHealthScore(stats, bmiHistory, vitalsHist); }
    catch (e) { console.warn("[Analytics] health score error:", e); }

    // Chart loading runs alongside data requests, so a slow CDN does not hold
    // back the stat cards or health score.
    await chartReady;
    if (currentUser?.id !== accountId || _jsonSessionEpoch !== sessionEpoch ||
        (reportRenderId !== undefined && reportRenderId !== _reportsRenderId) ||
        (caregiver && dashboardPatientContext?.id !== uid)) return;
    // ── 3. Medicine Consumption Donut ──────────────────────────────────────
    try { adashRenderDonut(stats); }
    catch (e) { console.warn("[Analytics] donut error:", e); }

    // ── 4. BMI Trend chart ─────────────────────────────────────────────────
    try { adashRenderBmiChart(bmiHistory); }
    catch (e) { console.warn("[Analytics] BMI chart error:", e); }

    // ── 5. Vitals charts ───────────────────────────────────────────────────
    try { adashRenderVitalsCharts(vitalsHist, adashCurrentVitalsPeriod || "week"); }
    catch (e) { console.warn("[Analytics] vitals chart error:", e); }

    // ── 6. AI Health Insights — runs independently, never blocks steps 1-5 ─
    // adashRenderAiInsights is async and has its own full try/catch with
    // rule-based fallback.  We intentionally do not await it here.
    if (caregiver) {
        const grid = document.getElementById("adash-ai-grid");
        if (grid) grid.textContent = "Personal health insights are available only in the patient's account.";
    } else {
        try { adashRenderAiInsights(stats, bmiHistory, vitalsHist, streak); }
        catch (e) { console.warn("[Analytics] AI insights launch error:", e); }
    }

    if (caregiver || healthReport !== undefined) renderAnalyticsHealthRecords(healthReport, caregiver);
}

function renderAnalyticsHealthRecords(report, caregiver) {
    const root = document.getElementById("adash-health-records");
    if (!root) return;
    root.replaceChildren();
    if (caregiver) {
        root.textContent = "Loading patient-approved health records…";
        void resolveDashboardPatient()
            .then(selected => renderCaregiverSharedHealth(root, selected, 30))
            .catch(() => { root.textContent = "Could not load shared health records. Try again."; });
        return;
    }
    if (!report) {
        root.textContent = report === undefined ? "Loading health records…" : "Health records are unavailable for this period. Try again.";
        return;
    }
    const createCard = (title, summary, rows, empty) => {
        const card = document.createElement("section");
        card.className = "card adash-health-record-card";
        const heading = document.createElement("h3");
        heading.className = "card-title";
        heading.textContent = title;
        const info = document.createElement("p");
        info.className = "card-subtitle";
        info.textContent = summary;
        card.append(heading, info);
        if (!rows.length) {
            const note = document.createElement("p"); note.textContent = empty; card.append(note);
        } else {
            const list = document.createElement("ul");
            rows.slice(-7).forEach(text => { const item = document.createElement("li"); item.textContent = text; list.append(item); });
            card.append(list);
        }
        root.append(card);
    };
    const symptoms = report.symptoms || [];
    const symptomCounts = new Map();
    for (const entry of symptoms) {
        const name = String(entry.symptom || "Unspecified symptom");
        symptomCounts.set(name, (symptomCounts.get(name) || 0) + 1);
    }
    const mostFrequent = [...symptomCounts].sort((a, b) => b[1] - a[1])[0];
    const symptomSummary = `${symptoms.length} record${symptoms.length === 1 ? "" : "s"} in this period` +
        (mostFrequent ? ` · Most frequent: ${mostFrequent[0]} (${mostFrequent[1]})` : "");
    createCard("Recorded symptoms", symptomSummary,
        symptoms.map(item => `${doctorReportDateTime(item.onsetAt, report.todayTimeZone)} · ${item.symptom} · severity ${item.severity ?? "not recorded"}`),
        "No symptoms recorded in this period.");
    const water = report.water || { daily: [], goalMl: null };
    const waterCard = document.createElement("section");
    waterCard.className = "card adash-health-record-card hydration-trends-card";
    const waterHeading = document.createElement("h3");
    waterHeading.className = "card-title";
    waterHeading.textContent = "Hydration Trends";
    const waterSubtitle = document.createElement("p");
    waterSubtitle.className = "card-subtitle";
    waterSubtitle.textContent = water.clinicianLimit
        ? "Daily water logged against your current recorded fluid limit"
        : water.goalMl == null ? "Daily water logged in the selected period" : "Daily water logged against your current saved goal";
    waterCard.append(waterHeading, waterSubtitle, createHydrationChart(document, water, report.from, report.to));
    root.append(waterCard);
}

// ── 1. Stat Cards ─────────────────────────────────────────────────────────────
/**
 * @param {boolean} skipReportCards - When true, skip writing rpt-taken-doses,
 *   rpt-missed-doses, and rpt-adherence.  These elements are owned by
 *   renderReports() which writes period-filtered values; overwriting them
 *   here with all-time backend stats would break the period filter UI.
 */
function adashRenderStatCards(meds, stats, todayLogs, bmiHistory, vitalsHist, skipReportCards, patientToday) {
    // Medications
    const totalMeds = meds.length;

    // "Active" means: today's date is within [startDate, endDate] inclusive.
    // The backend already filters meds via startDate<=today AND endDate>=today,
    // so every med in this array should technically be active.  We re-check
    // client-side using the same inclusive logic so the count is accurate even
    // if the array was sourced from a slightly stale cache.
    const todayStr = patientToday || reminderLocalParts(new Date(), reminderZone()).date;
    const activeMeds = meds.filter(m => isMedicationActiveToday(m, todayStr)).length;

    setText("adash-total-meds", totalMeds);
    setText("adash-active-meds", activeMeds);
    setText("adash-total-meds-sub", "Scheduled today");
    setText("adash-active-meds-sub", "Currently taking");

    // Doses
    const taken  = stats.takenDoses  || 0;
    const missed = stats.missedDoses || 0;
    const adher  = stats.adherencePercentage || 0;

    // Only write the report-card dose elements when we are NOT in the
    // reports-path call (i.e. skipReportCards is false/undefined).
    // When called from renderReports(), these elements already contain
    // period-filtered values; overwriting with all-time backend totals
    // would break the period filter display.
    if (!skipReportCards) {
        setText("rpt-taken-doses", taken);
        setText("rpt-missed-doses", missed);
        setText("rpt-adherence", adher + "%");
    }

    // Adherence trend text
    const takenTrend = document.getElementById("adash-taken-trend");
    if (takenTrend) takenTrend.textContent = adher >= 80 ? "Good progress" : adher >= 60 ? "On track" : "Needs work";

    const missedTrend = document.getElementById("adash-missed-trend");
    if (missedTrend) {
        missedTrend.textContent = missed === 0 ? "Normal" : missed <= 3 ? "Low" : "Needs attention";
        missedTrend.className = "adash-sc-trend " + (missed === 0 ? "adash-trend-up" : "adash-trend-down");
    }

    // Today's doses
    // FIX Issue 3: todayLogs.length is the count of LOG RECORDS (only created
    // when a dose is marked TAKEN or MISSED). This is always less than the total
    // scheduled doses, causing the Analytics "Today's Doses" card to show a
    // smaller denominator than the Dashboard (which counts schedule slots).
    // Fix: compute the total scheduled doses from the meds array (same source
    // as the Dashboard) so both views use the same denominator.
    const todayTaken  = todayLogs.filter(l => l.status === "TAKEN").length;
    const todayMissed = todayLogs.filter(l => l.status === "MISSED").length;
    // Total dose slots scheduled for today (from the medicine schedule)
    const todayScheduled = Array.isArray(meds)
        ? meds.reduce((sum, m) => sum + (Array.isArray(m.times) ? m.times.length : 0), 0)
        : todayLogs.length; // fallback if meds not available
    const todayTotal = todayScheduled > 0 ? todayScheduled : todayLogs.length;
    setText("adash-today-doses", todayTaken + "/" + todayTotal);
    setText("adash-today-sub", todayTotal > 0 ? `${todayTaken} taken of ${todayTotal}` : "No doses today");

    // BMI
    const latestBmi = bmiHistory.length > 0 ? bmiHistory[bmiHistory.length - 1] : null;
    if (latestBmi) {
        setText("adash-current-bmi", latestBmi.bmiValue ? latestBmi.bmiValue.toFixed(1) : "—");
        const catInfo = getBmiCategoryInfo(latestBmi.bmiCategory || determineBmiCategory(latestBmi.bmiValue));
        const bmiCatEl = document.getElementById("adash-bmi-category");
        if (bmiCatEl) {
            bmiCatEl.textContent = catInfo.icon + " " + catInfo.label;
            bmiCatEl.className = "adash-sc-trend";
        }
    } else {
        setText("adash-current-bmi", "—");
        setText("adash-bmi-category", "Not tracked");
    }

    // Vitals logged
    setText("adash-vitals-logged", vitalsHist.length);
    setText("adash-vitals-sub", vitalsHist.length > 0 ? "Records in history" : "No records yet");
}

function setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
}

// ── 2. Health Score ───────────────────────────────────────────────────────────
function adashRenderHealthScore(stats, bmiHistory, vitalsHist) {
    // Adherence score = adherencePercentage (already 0-100)
    const adherScore = Math.min(100, Math.round(stats.adherencePercentage || 0));

    // Missing measurements do not contribute invented points to the score.
    let bmiScore = null;
    const latestBmi = bmiHistory.length > 0 ? bmiHistory[bmiHistory.length - 1] : null;
    if (latestBmi) {
        const bmiVal = latestBmi.bmiValue || 0;
        if (bmiVal >= 18.5 && bmiVal < 25)      bmiScore = 100;
        else if (bmiVal >= 25 && bmiVal < 27.5)  bmiScore = 80;
        else if (bmiVal >= 17 && bmiVal < 18.5)  bmiScore = 80;
        else if (bmiVal >= 27.5 && bmiVal < 30)  bmiScore = 65;
        else if (bmiVal >= 15 && bmiVal < 17)    bmiScore = 60;
        else if (bmiVal >= 30 && bmiVal < 35)    bmiScore = 50;
        else                                     bmiScore = 35;
    }

    // Vitals score: based on how many vitals are in normal range
    let vitalsScore = null;
    if (vitalsHist.length > 0) {
        const latest = vitalsHist[vitalsHist.length - 1];
        let checks = 0, passed = 0;
        if (latest.heartRate) {
            checks++;
            if (latest.heartRate >= 60 && latest.heartRate <= 100) passed++;
        }
        if (latest.bpSystolic && latest.bpDiastolic) {
            checks++;
            if (latest.bpSystolic <= 130 && latest.bpDiastolic <= 85) passed++;
        }
        if (latest.bloodSugar) {
            checks++;
            if (latest.bloodSugar >= 70 && latest.bloodSugar <= 140) passed++;
        }
        if (checks > 0) vitalsScore = Math.round((passed / checks) * 100);
        // A record with no comparable measurements is still missing score data.
    }

    // Reweight only observed components. No scheduled doses means adherence is unavailable.
    const scored = [
        [Number(stats.totalDoses || stats.total || 0) > 0 ? adherScore : null, 0.5],
        [bmiScore, 0.3], [vitalsScore, 0.2]
    ].filter(([score]) => score !== null);
    const overall = scored.length
        ? Math.round(scored.reduce((sum, [score, weight]) => sum + score * weight, 0) /
            scored.reduce((sum, [, weight]) => sum + weight, 0)) : null;
    const coverage = document.getElementById("adash-score-coverage");
    if (coverage) coverage.textContent = scored.length
        ? `${scored.length} of 3 areas tracked; missing data excluded` : "No areas tracked yet";

    // Animate circular gauge
    const circumference = 314; // 2 * π * 50
    const offset = circumference - ((overall ?? 0) / 100) * circumference;
    const circFill = document.getElementById("adash-circ-fill");
    const circScore = document.getElementById("adash-overall-score");

    if (circFill) {
        circFill.style.strokeDashoffset = offset;
        // Color the ring based on score
        if (overall === null)    circFill.style.stroke = "#00A19B";
        else if (overall >= 80) circFill.style.stroke = "#2da44e";
        else if (overall >= 65) circFill.style.stroke = "#00A19B";
        else if (overall >= 50) circFill.style.stroke = "#d97706";
        else                    circFill.style.stroke = "#dc2626";
    }

    // Animate score counter
    if (circScore) {
        if (overall === null) circScore.textContent = "—";
        else animateCounter(circScore, 0, overall, 1200);
    }

    // Score badge
    const badge = document.getElementById("adash-score-badge");
    if (badge) {
        if (overall === null)    { badge.textContent = "Not enough data"; badge.className = "adash-score-badge"; }
        else if (overall >= 80) { badge.textContent = "Excellent"; badge.className = "adash-score-badge score-excellent"; }
        else if (overall >= 65) { badge.textContent = "Good";      badge.className = "adash-score-badge score-good"; }
        else if (overall >= 50) { badge.textContent = "Fair";      badge.className = "adash-score-badge score-fair"; }
        else                    { badge.textContent = "Needs Attention"; badge.className = "adash-score-badge score-poor"; }
    }

    // Set these directly so a delayed callback cannot overwrite newer results.
    setScoreBar("adash-bar-adherence", "adash-val-adherence", Number(stats.totalDoses || stats.total || 0) > 0 ? adherScore : null);
    setScoreBar("adash-bar-bmi",        "adash-val-bmi",       bmiScore);
    setScoreBar("adash-bar-vitals",     "adash-val-vitals",    vitalsScore);
}

function setScoreBar(barId, valId, score) {
    const bar = document.getElementById(barId);
    const val = document.getElementById(valId);
    if (bar) bar.style.width = (score ?? 0) + "%";
    if (val) val.textContent = score === null ? "Not tracked" : score;
}

function animateCounter(el, from, to, duration) {
    const start = performance.now();
    function step(timestamp) {
        const progress = Math.min((timestamp - start) / duration, 1);
        const eased = 1 - Math.pow(1 - progress, 3);
        el.textContent = Math.round(from + (to - from) * eased);
        if (progress < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
}

// ── 3. Medicine Consumption Donut ─────────────────────────────────────────────
// Use the same period-filtered stats as the Analytics summary cards. Today's
// doses have their own card; mixing them with a selected-range total makes the
// legend and total disagree whenever the range exceeds one day.
function adashRenderDonut(stats) {
    const ctx = document.getElementById("adash-donut-chart");
    if (!ctx) return;

    const taken   = Number(stats?.takenDoses || 0);
    const missed  = Number(stats?.missedDoses || 0);
    const skipped = Number(stats?.skipped || 0);
    const pending = Number(stats?.pendingDoses || 0);

    // Update legend values
    setText("adash-dl-taken",   taken);
    setText("adash-dl-missed",  missed);
    setText("adash-dl-skipped", skipped);
    setText("adash-dl-pending", pending);
    if (typeof Chart === "undefined") return;

    if (adashDonutChart) { adashDonutChart.destroy(); adashDonutChart = null; }
    const existing = Chart.getChart(ctx);
    if (existing) existing.destroy();

    const isDark = document.body.classList.contains("dark-mode");

    const total = taken + missed + skipped + pending;
    setText("rpt-total-doses", total);
    if (total === 0) {
        // Show placeholder
        adashDonutChart = new Chart(ctx, {
            type: "doughnut",
            data: {
                labels: ["No data"],
                datasets: [{ data: [1], backgroundColor: [isDark ? "#2a2a2a" : "#e8e3dc"], borderWidth: 0 }]
            },
            options: {
                responsive: true, maintainAspectRatio: true,
                plugins: { legend: { display: false }, tooltip: { enabled: false } },
                cutout: "72%"
            }
        });
        return;
    }

    adashDonutChart = new Chart(ctx, {
        type: "doughnut",
        data: {
            labels: ["Taken", "Missed", "Skipped", "Pending"],
            datasets: [{
                data: [taken, missed, skipped, pending],
                backgroundColor: ["#00A19B", "#dc2626", "#f59e0b", "#9ca3af"],
                borderColor: isDark ? "#111" : "#f5f1ec",
                borderWidth: 3,
                hoverOffset: 8
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: true,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: (ctx) => {
                            const pct = total > 0 ? Math.round((ctx.parsed / total) * 100) : 0;
                            return ` ${ctx.label}: ${ctx.parsed} (${pct}%)`;
                        }
                    }
                }
            },
            cutout: "72%",
            animation: { animateRotate: true, duration: 1000 }
        }
    });
}

// ── 4. BMI Trend Chart ────────────────────────────────────────────────────────
function adashRenderBmiChart(bmiHistory) {
    if (typeof Chart === "undefined") return;
    const ctx      = document.getElementById("adash-bmi-chart");
    const emptyEl  = document.getElementById("adash-bmi-empty");
    const catRow   = document.getElementById("adash-bmi-cat-row");

    if (!ctx) return;

    if (adashBmiChart) { adashBmiChart.destroy(); adashBmiChart = null; }
    const existing = Chart.getChart(ctx);
    if (existing) existing.destroy();

    if (!bmiHistory || bmiHistory.length === 0) {
        ctx.style.display = "none";
        if (emptyEl) emptyEl.style.display = "flex";
        if (catRow)  catRow.style.display  = "none";
        return;
    }

    ctx.style.display = "";
    if (emptyEl) emptyEl.style.display = "none";
    if (catRow)  catRow.style.display  = "flex";

    // Show BMI category pills
    const latestBmi = bmiHistory[bmiHistory.length - 1];
    if (latestBmi) {
        const cat = latestBmi.bmiCategory || determineBmiCategory(latestBmi.bmiValue);
        ["underweight","normal","overweight","obese"].forEach(c => {
            const el = document.getElementById(`adash-bmi-cat-${c}`);
            if (el) {
                el.classList.toggle("adash-bmi-cat-active",
                    cat.toUpperCase() === c.toUpperCase() ||
                    (c === "normal" && cat.toUpperCase() === "NORMAL_WEIGHT") ||
                    (c === "obese"  && cat.toUpperCase() === "OBESE")
                );
            }
        });
    }

    // Filter by current period
    // FIX Issue 4 (BMI Trend not rendering): The BmiResponseDto field is
    // "createdAt" (set from record.getCreatedAt() in BmiService).  The old
    // code passed "calculatedAt" which doesn't exist on the DTO, so every
    // record's dateStr was "" and the string comparison "" >= cutoffStr was
    // always false — filtering out every record and producing an empty chart.
    const filteredBmi = adashFilterByPeriod(bmiHistory, adashCurrentPeriod, "createdAt");

    const labels = filteredBmi.map(b => {
        const d = new Date(b.createdAt || b.calculatedAt || b.date || "");
        return isNaN(d) ? "—" : d.toLocaleDateString("en-GB", { month: "short", day: "numeric" });
    });
    const bmiVals   = filteredBmi.map(b => b.bmiValue ? +b.bmiValue.toFixed(1) : null);
    const weightVals = filteredBmi.map(b => b.weight  || null);

    const isDark = document.body.classList.contains("dark-mode");
    const gridColor = isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)";
    const tickColor = isDark ? "#555" : "#8c8278";

    adashBmiChart = new Chart(ctx, {
        type: "line",
        data: {
            labels,
            datasets: [
                {
                    label: "BMI",
                    data: bmiVals,
                    borderColor: "#6366f1",
                    backgroundColor: "rgba(99,102,241,0.08)",
                    fill: true,
                    tension: 0.4,
                    pointRadius: 4,
                    pointBackgroundColor: "#6366f1",
                    borderWidth: 2.5,
                    yAxisID: "yBmi"
                },
                {
                    label: "Weight (kg)",
                    data: weightVals,
                    borderColor: "#06b6d4",
                    backgroundColor: "rgba(6,182,212,0.06)",
                    fill: false,
                    tension: 0.4,
                    pointRadius: 3,
                    pointBackgroundColor: "#06b6d4",
                    borderWidth: 2,
                    borderDash: [5, 4],
                    yAxisID: "yWeight"
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: "index", intersect: false },
            plugins: {
                legend: { display: true, position: "top", labels: { boxWidth: 12, font: { size: 11 }, color: isDark ? "#a8a8a8" : "#4a4540" } },
                tooltip: {
                    callbacks: {
                        label: (ctx) => {
                            if (ctx.dataset.label === "BMI") return ` BMI: ${ctx.parsed.y}`;
                            return ` Weight: ${ctx.parsed.y} kg`;
                        }
                    }
                }
            },
            scales: {
                x: { grid: { color: gridColor }, ticks: { color: tickColor, maxRotation: 45 } },
                yBmi: {
                    type: "linear", position: "left", beginAtZero: false,
                    grid: { color: gridColor }, ticks: { color: tickColor },
                    title: { display: true, text: "BMI", color: "#6366f1", font: { size: 10 } }
                },
                yWeight: {
                    type: "linear", position: "right", beginAtZero: false,
                    grid: { drawOnChartArea: false }, ticks: { color: tickColor },
                    title: { display: true, text: "kg", color: "#06b6d4", font: { size: 10 } }
                }
            }
        }
    });
}

// ── 5. Vitals Charts ──────────────────────────────────────────────────────────
let adashCurrentVitalsPeriod = "week";

function adashRenderVitalsCharts(allVitals, period) {
    if (typeof Chart === "undefined") return;
    const emptyEl = document.getElementById("adash-vitals-empty");

    if (!allVitals || allVitals.length === 0) {
        ["adash-hr-chart","adash-bp-chart","adash-sugar-chart","adash-weight-chart"].forEach(id => {
            const el = document.getElementById(id);
            if (el) { const c = Chart.getChart(el); if (c) c.destroy(); }
        });
        if (emptyEl) emptyEl.style.display = "flex";
        return;
    }
    if (emptyEl) emptyEl.style.display = "none";

    // Filter by period
    const days = period === "week" ? 7 : period === "month" ? 30 : 90;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const filtered = allVitals.filter(v => new Date(v.recordedAt) >= cutoff);
    const src = filtered.length > 0 ? filtered : allVitals.slice(-days);

    const labels = src.map(v => {
        const d = new Date(v.recordedAt);
        return isNaN(d) ? "" : d.toLocaleDateString("en-GB", { month: "short", day: "numeric" });
    });

    const isDark = document.body.classList.contains("dark-mode");
    const gridColor = isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)";
    const tickColor = isDark ? "#555" : "#8c8278";

    function makeVitalChart(chartVar, canvasId, label, data, color, unit) {
        const ctx = document.getElementById(canvasId);
        if (!ctx) return null;
        if (chartVar) { chartVar.destroy(); }
        const existing = Chart.getChart(ctx);
        if (existing) existing.destroy();
        return new Chart(ctx, {
            type: "line",
            data: {
                labels,
                datasets: [{
                    label, data,
                    borderColor: color,
                    backgroundColor: color + "18",
                    fill: true, tension: 0.4,
                    pointRadius: data.length <= 10 ? 4 : 2,
                    pointBackgroundColor: color,
                    borderWidth: 2
                }]
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: { callbacks: { label: (c) => ` ${c.parsed.y} ${unit}` } }
                },
                scales: {
                    x: { grid: { color: gridColor }, ticks: { color: tickColor, font: { size: 9 }, maxRotation: 45, maxTicksLimit: 8 } },
                    y: { beginAtZero: false, grid: { color: gridColor }, ticks: { color: tickColor, font: { size: 9 } } }
                },
                animation: false
            }
        });
    }

    adashHrChart     = makeVitalChart(adashHrChart,     "adash-hr-chart",     "Heart Rate", src.map(v => v.heartRate  || null), "#ef4444", "bpm");
    adashSugarChart  = makeVitalChart(adashSugarChart,  "adash-sugar-chart",  "Blood Sugar", src.map(v => v.bloodSugar || null), "#f59e0b", "mg/dL");
    adashWeightChart = makeVitalChart(adashWeightChart, "adash-weight-chart", "Weight",      src.map(v => v.weight    || null), "#06b6d4", "kg");

    // Blood pressure — two lines (systolic + diastolic)
    const bpCtx = document.getElementById("adash-bp-chart");
    if (bpCtx) {
        if (adashBpChart) { adashBpChart.destroy(); adashBpChart = null; }
        const existing = Chart.getChart(bpCtx);
        if (existing) existing.destroy();
        adashBpChart = new Chart(bpCtx, {
            type: "line",
            data: {
                labels,
                datasets: [
                    {
                        label: "Systolic",
                        data: src.map(v => v.bpSystolic  || null),
                        borderColor: "#dc2626",
                        backgroundColor: "rgba(220,38,38,0.07)",
                        fill: false, tension: 0.4,
                        pointRadius: src.length <= 10 ? 3 : 1,
                        pointBackgroundColor: "#dc2626",
                        borderWidth: 2
                    },
                    {
                        label: "Diastolic",
                        data: src.map(v => v.bpDiastolic || null),
                        borderColor: "#3b82f6",
                        backgroundColor: "rgba(59,130,246,0.07)",
                        fill: false, tension: 0.4,
                        pointRadius: src.length <= 10 ? 3 : 1,
                        pointBackgroundColor: "#3b82f6",
                        borderWidth: 2
                    }
                ]
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                plugins: {
                    legend: { display: true, position: "top", labels: { boxWidth: 10, font: { size: 9 }, color: isDark ? "#a8a8a8" : "#4a4540" } },
                    tooltip: { callbacks: { label: (c) => ` ${c.dataset.label}: ${c.parsed.y} mmHg` } }
                },
                scales: {
                    x: { grid: { color: gridColor }, ticks: { color: tickColor, font: { size: 9 }, maxRotation: 45, maxTicksLimit: 8 } },
                    y: { beginAtZero: false, grid: { color: gridColor }, ticks: { color: tickColor, font: { size: 9 } } }
                },
                animation: { duration: 800 }
            }
        });
    }
}

// ── 6. AI Health Insights ─────────────────────────────────────────────────────
let adashAiInsightsCache   = null;
let adashAiInsightsUid     = null;
let adashAiInsightsCacheTs = 0;          // epoch ms when the cache was last populated
const ADASH_AI_CACHE_TTL   = 10 * 60 * 1000; // 10-minute TTL

async function adashRenderAiInsights(stats, bmiHistory, vitalsHist, streak, forceRefresh) {
    const grid    = document.getElementById("adash-ai-grid");
    if (!grid) return;

    // Show loading state
    grid.innerHTML = `
        <div class="adash-ai-loading">
            <div class="adash-ai-spinner"></div>
            <p>Generating AI insights…</p>
        </div>`;

    // Use cache unless forced refresh, different user, or cache older than TTL.
    const cacheAge   = Date.now() - adashAiInsightsCacheTs;
    const cacheValid = adashAiInsightsCache
        && adashAiInsightsUid === currentUser.id
        && cacheAge < ADASH_AI_CACHE_TTL;
    if (!forceRefresh && cacheValid) {
        grid.innerHTML = adashAiInsightsCache;
        return;
    }

    try {
        const adherence = stats.adherencePercentage || 0;
        const taken     = stats.takenDoses  || 0;
        const missed    = stats.missedDoses || 0;
        const latestBmi = bmiHistory.length > 0 ? bmiHistory[bmiHistory.length - 1] : null;
        const latestV   = vitalsHist.length > 0  ? vitalsHist[vitalsHist.length - 1]  : null;
        const curStreak = streak.currentStreak || 0;

        const bmiStr     = latestBmi ? `BMI ${latestBmi.bmiValue?.toFixed(1)} (${latestBmi.bmiCategory || "Unknown"})` : "No BMI data";
        const vitalsStr  = latestV
            ? `HR ${latestV.heartRate || "?"} bpm, BP ${latestV.bpSystolic || "?"}/${latestV.bpDiastolic || "?"} mmHg, Sugar ${latestV.bloodSugar || "?"} mg/dL`
            : "No vitals data";
        const streakStr  = curStreak > 0 ? `${curStreak}-day streak` : "No active streak";

        const prompt = `You are a friendly healthcare assistant. Provide 4 concise health insights (each max 2 sentences) as JSON array.
Each insight has: title (string), message (string), type (one of: success, warning, info, danger).

Patient data:
- Medication adherence: ${adherence}% (${taken} taken, ${missed} missed)
- ${bmiStr}
- ${vitalsStr}
- Adherence streak: ${streakStr}
- Most missed medicine: ${stats.mostMissedMedicine || "None"}

Return ONLY a valid JSON array. No markdown, no code blocks. Example:
[{"title":"Great Adherence","message":"Your 85% rate exceeds the 80% target.","type":"success"}]`;

        const res = await authFetch(`${API_BASE}/medicine/ai-info?name=${encodeURIComponent(prompt)}&userId=${currentUser.id}`,
            { signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined });
        if (!res.ok) throw new Error(`AI request failed (HTTP ${res.status})`);

        const text = await res.text();

        // FIX Issue 10: Strip markdown code fences before parsing.
        // The AI model sometimes wraps the JSON in ```json ... ``` even when
        // instructed not to, causing the \[[\s\S]*\] regex to fail or match
        // the wrong substring and throw "Invalid AI response format".
        // Also handle the case where the model returns a JSON object {} wrapping
        // an array — extract the first array found in the response.
        const cleanText = text
            .replace(/```json\s*/gi, "")
            .replace(/```\s*/gi, "")
            .trim();

        // Parse JSON from response — find the outermost [...] array
        const jsonMatch = cleanText.match(/\[[\s\S]*\]/);
        if (!jsonMatch) throw new Error("Invalid AI response format");

        const insights = JSON.parse(jsonMatch[0]);
        if (!Array.isArray(insights) || insights.length === 0) throw new Error("Empty insights");

        const html = insights.map(i => adashInsightCard(i)).join("");
        grid.innerHTML = html;
        adashAiInsightsCache   = html;
        adashAiInsightsUid     = currentUser.id;
        adashAiInsightsCacheTs = Date.now();

    } catch (err) {
        console.warn("[Analytics] AI insights error:", err);
        // Fallback: generate rule-based insights
        const fallbackInsights = adashGenerateFallbackInsights(stats, bmiHistory, vitalsHist, streak);
        const html = fallbackInsights.map(i => adashInsightCard(i)).join("");
        grid.innerHTML = html;
        adashAiInsightsCache   = html;
        adashAiInsightsUid     = currentUser.id;
        adashAiInsightsCacheTs = Date.now();
    }
}

function adashInsightCard(insight) {
    const typeClass = {
        success: "adash-ai-card-success",
        warning: "adash-ai-card-warning",
        info:    "adash-ai-card-info",
        danger:  "adash-ai-card-danger"
    }[insight.type] || "adash-ai-card-info";

    let iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="18" height="18"><path stroke-linecap="round" stroke-linejoin="round" d="M12 18v-5.25m0 0a6.01 6.01 0 001.5-.189m-1.5.189a6.01 6.01 0 01-1.5-.189m3.75 7.478a12.06 12.06 0 01-4.5 0m3.75 2.383a14.406 14.406 0 01-3 0M14.25 18v-.192c0-.983.658-1.823 1.508-2.316a7.5 7.5 0 10-7.517 0c.85.493 1.509 1.333 1.509 2.316V18"/></svg>`;

    if (insight.type === "success") {
        iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="18" height="18"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`;
    } else if (insight.type === "danger" || insight.type === "warning") {
        iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="18" height="18"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/></svg>`;
    } else if (insight.title && insight.title.toLowerCase().includes("medication")) {
        iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="18" height="18"><path stroke-linecap="round" stroke-linejoin="round" d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z"/></svg>`;
    } else if (insight.title && insight.title.toLowerCase().includes("vitals")) {
        iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="18" height="18"><path stroke-linecap="round" stroke-linejoin="round" d="M3 12h2l2-7 3 14 3-10 2 3h6"/></svg>`;
    } else if (insight.title && insight.title.toLowerCase().includes("bmi")) {
        iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="18" height="18"><path stroke-linecap="round" stroke-linejoin="round" d="M12 3v1m0 16v1M4.22 4.22l.707.707M18.364 18.364l.707.707M1 12h1m20 0h1M4.22 19.778l.707-.707M18.364 5.636l.707-.707"/></svg>`;
    }

    return `
        <div class="adash-ai-card ${typeClass}">
            <div class="adash-ai-card-icon">${iconSvg}</div>
            <div class="adash-ai-card-body">
                <p class="adash-ai-card-title">${escapeHtml(insight.title || "Insight")}</p>
                <p class="adash-ai-card-text">${escapeHtml(insight.message || "")}</p>
            </div>
        </div>`;
}

function adashGenerateFallbackInsights(stats, bmiHistory, vitalsHist, streak) {
    const adherence = stats.adherencePercentage || 0;
    const missed    = stats.missedDoses || 0;
    const curStreak = streak.currentStreak || 0;
    const latestBmi = bmiHistory.length > 0 ? bmiHistory[bmiHistory.length - 1] : null;
    const latestV   = vitalsHist.length > 0 ? vitalsHist[vitalsHist.length - 1] : null;
    const insights  = [];

    // Adherence insight
    if (adherence >= 90) {
        insights.push({ title: "Excellent Adherence", message: `Your ${adherence}% adherence is outstanding. You are maintaining optimal medication consistency.`, type: "success" });
    } else if (adherence >= 70) {
        insights.push({ title: "Good Adherence", message: `${adherence}% adherence is good. Aim for 90%+ for optimal treatment effectiveness.`, type: "info" });
    } else if (adherence > 0) {
        insights.push({ title: "Low Adherence Notice", message: `Your adherence is ${adherence}%. Missing doses reduces treatment effectiveness. Set reminders to stay on schedule.`, type: "danger" });
    } else {
        insights.push({ title: "Start Tracking", message: "Mark your doses as taken each day to track adherence and receive personalized insights.", type: "info" });
    }

    // Consistency insight
    if (missed > 5) {
        insights.push({ title: "Missed Dose Pattern", message: `You have missed ${missed} doses recently. Consider scheduled alarms to maintain a consistent routine.`, type: "warning" });
    } else if (curStreak >= 7) {
        insights.push({ title: "Consistent Adherence", message: `You have completed ${curStreak} consecutive days on schedule. Consistency significantly supports treatment outcomes.`, type: "success" });
    } else {
        insights.push({ title: "Dose Schedule", message: "Log doses daily to build a comprehensive adherence history for your health review.", type: "info" });
    }

    // BMI insight
    if (latestBmi) {
        const bmiVal = latestBmi.bmiValue || 0;
        if (bmiVal >= 18.5 && bmiVal < 25) {
            insights.push({ title: "Healthy BMI", message: `Your BMI of ${bmiVal.toFixed(1)} is in the normal range. Continue maintaining balanced nutrition and regular activity.`, type: "success" });
        } else if (bmiVal >= 25 && bmiVal < 30) {
            insights.push({ title: "BMI Observation", message: `Your BMI is ${bmiVal.toFixed(1)} (Overweight). Balanced nutrition and regular activity can help manage weight.`, type: "warning" });
        } else if (bmiVal >= 30) {
            insights.push({ title: "BMI Medical Notice", message: `Your BMI of ${bmiVal.toFixed(1)} is in the obese range. Consult a healthcare provider for personalized guidance.`, type: "danger" });
        } else {
            insights.push({ title: "Low BMI Notice", message: `Your BMI is ${bmiVal.toFixed(1)} (Underweight). Ensure adequate nutrition and consult your doctor if needed.`, type: "warning" });
        }
    } else {
        insights.push({ title: "Track Your BMI", message: "Use the BMI Calculator to record body mass index over time for comprehensive health insights.", type: "info" });
    }

    // Vitals insight
    if (latestV) {
        const hrOk = latestV.heartRate && latestV.heartRate >= 60 && latestV.heartRate <= 100;
        const bpOk = latestV.bpSystolic && latestV.bpSystolic <= 130;
        if (hrOk && bpOk) {
            insights.push({ title: "Vitals Within Range", message: "Your recent heart rate and blood pressure readings are within normal ranges. Continue regular logging.", type: "success" });
        } else if (latestV.bpSystolic && latestV.bpSystolic > 140) {
            insights.push({ title: "Elevated Blood Pressure", message: `Your blood pressure reading of ${latestV.bpSystolic}/${latestV.bpDiastolic} mmHg is elevated. Consider consulting your doctor.`, type: "danger" });
        } else {
            insights.push({ title: "Monitor Vitals", message: "Keep logging your vitals regularly. Consistent tracking helps detect trends early.", type: "info" });
        }
    } else {
        insights.push({ title: "Log Vitals", message: "Track blood pressure, heart rate, and blood sugar to receive personalized health trend analysis.", type: "info" });
    }

    return insights.slice(0, 4);
}

// ── Period filter helper (alias — delegates to the canonical filterByPeriod) ──
// All call sites that previously used adashFilterByPeriod now go through
// the single implementation above.
function adashFilterByPeriod(items, period, dateField) {
    return filterByPeriod(items, period, dateField);
}

// ── Analytics filter tab wiring ───────────────────────────────────────────────
// When the user clicks a period tab (7 Days / 30 Days / 90 Days / All Time):
//  1. Update the active tab highlight
//  2. Store the new period in adashCurrentPeriod
//  3. Re-run renderReports() — this rebuilds the chart + stat cards + badge
//  4. Re-render the BMI trend and vitals charts inside renderAnalyticsDashboard
//     (they are called by renderAnalyticsDashboard → already triggered inside renderReports)
function setupAnalyticsFilterTabs() {
    document.querySelectorAll(".analytics-filter-btn").forEach(btn => {
        btn.addEventListener("click", function () {
            // Active highlight
            document.querySelectorAll(".analytics-filter-btn").forEach(b => {
                b.classList.remove("active");
                b.setAttribute("aria-pressed", "false");
            });
            this.classList.add("active");
            this.setAttribute("aria-pressed", "true");

            // Persist the new period
            const raw = this.dataset.period;
            adashCurrentPeriod = raw === "all" ? "all" : parseInt(raw, 10);

            if (!currentUser) return;

            // Re-render the full reports page with the new period — this is
            // the single trigger that updates chart, stat cards, alert banners,
            // mini chart, streak, AND the analytics dashboard below.
            renderReports();
        });
    });
}

// ── Vitals period tab wiring ───────────────────────────────────────────────────
function setupVitalsPeriodTabs() {
    document.querySelectorAll(".adash-vp-btn").forEach(btn => {
        btn.addEventListener("click", function () {
            document.querySelectorAll(".adash-vp-btn").forEach(b => b.classList.remove("active"));
            this.classList.add("active");
            adashCurrentVitalsPeriod = this.dataset.vperiod;

            if (!currentUser) return;
            adashRenderVitalsCharts(_analyticsVitalsHistory, adashCurrentVitalsPeriod);
        });
    });
}

// ── AI Insights refresh button ────────────────────────────────────────────────
function setupAdashAiRefresh() {
    const btn = document.getElementById("adash-ai-refresh-btn");
    if (!btn) return;
    btn.addEventListener("click", async () => {
        if (!currentUser) return;
        btn.disabled = true;
        try {
            const [statsRes, bmiRes, vitalsRes, streakRes] = await Promise.all([
                authFetch(`${API_BASE}/logs/adherence/stats/${currentUser.id}`),
                authFetch(`${API_BASE}/bmi/recent/${currentUser.id}?limit=100`),
                authFetch(`${API_BASE}/vitals/recent/${currentUser.id}?limit=100`),
                // Use recalculate so the streak fed to AI insights has accurate
                // perfectDaysThisWeek / perfectDaysThisMonth values.
                authFetch(`${API_BASE}/streaks/recalculate/${currentUser.id}`, { method: "POST" })
            ]);
            const stats      = statsRes.ok  ? await statsRes.json()  : {};
            const bmiHistory = bmiRes.ok    ? (await bmiRes.json()).slice().reverse()    : [];
            const vitalsHist = vitalsRes.ok ? (await vitalsRes.json()).slice().reverse() : [];
            const streak     = streakRes.ok ? await streakRes.json() : {};
            adashAiInsightsCache = null; // force refresh
            await adashRenderAiInsights(stats, bmiHistory, vitalsHist, streak, true);
        } catch (err) {
            console.warn("[Analytics] AI refresh error:", err);
        } finally {
            btn.disabled = false;
        }
    });
}

// ── Wire up all analytics dashboard events on DOM ready ───────────────────────
document.addEventListener("DOMContentLoaded", () => {
    setupAnalyticsFilterTabs();
    setupVitalsPeriodTabs();
    setupAdashAiRefresh();
});

// ═══════════════════════════════════════════════════════════════════
//  END ANALYTICS DASHBOARD
// ═══════════════════════════════════════════════════════════════════

function stopReminderAudio() {
    if (activeReminderAudio) {
        activeReminderAudio.pause();
        activeReminderAudio.currentTime = 0;
        activeReminderAudio = null;
    }
}

// ── Audio system ──────────────────────────────────────────────────────────────
// Every reminder/missed/test sound is the single original asset notify-sound.mp3,
// played through the shared playReminderSound() implementation. No Web Audio
// context is needed: the HTML audio element is the only sound source.
let _audioPrimePromise = null;

// Called only from a genuine user gesture (click / pointerdown / touchstart /
// keydown). A pointerdown followed by click must not start two play attempts.
function primeAudioElement() {
    if (audioUnlocked) {
        _cleanupAudioGestureListeners();
        return Promise.resolve(true);
    }
    if (_audioPrimePromise) return _audioPrimePromise;
    const audio = document.getElementById("notify-sound");
    if (!audio) return Promise.resolve(false);

    audio.muted = true;
    let p;
    try { p = audio.play(); }
    catch { audio.muted = false; return Promise.resolve(false); }
    if (p && typeof p.then === "function") {
        _audioPrimePromise = p.then(() => {
            audio.pause();
            audio.currentTime = 0;
            audio.muted = false;
            audioUnlocked = true;
            _cleanupAudioGestureListeners();
            return true;
        }).catch(() => {
            audio.muted = false;
            return false;
        }).finally(() => { _audioPrimePromise = null; });
        return _audioPrimePromise;
    }
    audio.muted  = false;
    audioUnlocked = true;
    _cleanupAudioGestureListeners();
    return Promise.resolve(true);
}

// ── Single shared reminder-sound player ───────────────────────────────────────
// The ONE implementation that plays the original asset notify-sound.mp3. Every
// intended reminder/missed/test sound routes through here, so there is exactly one
// reminder sound. It honours the "sound-alerts" preference, stops any in-flight
// playback, and treats a rejected play() (e.g. NotAllowedError before a gesture
// unlocked audio) as a non-fatal condition that never throws,
// so a blocked sound can never block notification delivery.
function playReminderSound(label = "Reminder") {
    const prefs = loadFromLS(NOTIF_PREFS_KEY, { "sound-alerts": true });
    if (prefs["sound-alerts"] === false) {
        return false;
    }

    try {
        const audio = document.getElementById("notify-sound");
        if (!audio) {
            console.warn(`[DoseBuddy Audio] ${label}: no notify-sound element found`);
            return false;
        }

        // Stop any currently playing audio so repeated fires do not overlap.
        stopReminderAudio();

        audio.currentTime = 0;
        audio.volume = 0.8;
        audio.muted = false;
        audio.loop = false;

        const playPromise = audio.play();
        if (playPromise && typeof playPromise.then === "function") {
            playPromise.then(() => {
                activeReminderAudio = audio;
                audioUnlocked = true;
            }).catch(err => {
                // NotAllowedError etc. — non-fatal, never thrown to the caller.
                if (err?.name !== "NotAllowedError") {
                    console.error("[DoseBuddy Audio] Reminder sound playback failed.");
                }
                audioUnlocked = false;
            });
        } else {
            activeReminderAudio = audio;
            audioUnlocked = true;
        }
        return true;
    } catch (e) {
        console.warn(`[DoseBuddy Audio] ${label} sound error:`, e.message);
        return false;
    }
}

// Test-sound button entry point — delegates to the one shared mp3 player.
function _playNotifSound(label) {
    return playReminderSound(label || "Test sound");
}

// Missed-dose alert entry point (fires at PENDING → MISSED transition, ~5 min late).
// A distinct name so the two events are never confused, even though they share the
// same asset + shared player.
function playMissedDoseAlert() {
    // Delegates to the one shared mp3 player so missed-dose and scheduled reminders
    // use the identical original asset and single playback path.
    return playReminderSound("Missed dose");
}

// Single dose-identity string used as the in-tab dedupe guard key. Must match the
// server's notificationEventId() field order exactly
// ([type, userId, medId, scheduleVersion, localDate, localTime].join(":")).
// NOTE: this logical event id is NOT the OS notification tag. The visible OS tag is
// produced separately by canonicalDoseTag(userId, medId, localDate, HHMM) at the
// showDoseBuddySystemNotification call site; canonicalDoseTag deliberately drops
// scheduleVersion and the REMINDER/MISSED type so the foreground local notification and
// the background push for the same dose coalesce into one visible notification (and a
// late MISSED replaces the earlier REMINDER). Keeping the two identities distinct is the
// locked design decision enforced byte-for-byte by tests/notification-dedup.test.ts.
function doseEventId(type, userId, medId, scheduleVersion, localDate, localTime) {
    return [type, userId, medId, scheduleVersion, localDate, localTime].join(":");
}

// Patient wall-clock dates, independent of the device's current timezone.
function reminderLocalParts(instant, zone) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(instant));
    const get = key => parts.find(p => p.type === key).value;
    return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}
function reminderZone() {
    return currentUser?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
}
function reminderInstant(date, time, zone = reminderZone()) {
    const nominal = Date.parse(`${date}T${time}:00Z`);
    const offset = instant => {
        const local = reminderLocalParts(instant, zone);
        return Date.parse(`${local.date}T${local.time}:00Z`) - Math.floor(instant / 60000) * 60000;
    };
    const samples = [nominal - 129600000, nominal, nominal + 129600000];
    const matches = [...new Set(samples.map(offset))].map(o => nominal - o).filter(t => {
        const p = reminderLocalParts(t, zone);
        return p.date === date && p.time === time;
    });
    if (matches.length) return Math.min(...matches); // Earlier DST overlap instant.
    for (let i = 0; i < samples.length - 1; i++) {
        let low = samples[i] / 60000, high = samples[i + 1] / 60000;
        const initial = offset(samples[i]);
        if (initial === offset(samples[i + 1])) continue;
        while (low + 1 < high) {
            const mid = Math.floor((low + high) / 2);
            if (offset(mid * 60000) === initial) low = mid; else high = mid;
        }
        const before = reminderLocalParts((high - 1) * 60000, zone);
        const after = reminderLocalParts(high * 60000, zone);
        if (`${before.date}T${before.time}` < `${date}T${time}` && `${after.date}T${after.time}` > `${date}T${time}`) return high * 60000;
    }
    return NaN;
}
function reminderEligible(med, date, time) {
    const active = medsCache.find(item => Number(item.id) === Number(med.id));
    if (currentUser?.role === "CAREGIVER") return false;
    if (!active || Number(active.scheduleVersion ?? 0) !== Number(med.scheduleVersion ?? 0)) return false;
    const value = active.scheduleEffectiveAt ?? active.schedule_effective_at;
    if (!value) return true; // Legacy schedules retain their existing missed-dose policy.
    const effective = Date.parse(/Z$|[+-]\d\d:\d\d$/.test(value) ? value : value.replace(" ", "T") + "Z");
    return Number.isFinite(effective) && reminderInstant(date, time) >= effective;
}

function triggerDoseNotification(med, dateStr, displayTime) {
    if (!currentUser || !reminderEligible(med, dateStr, displayTime)) return;

    // Check if medicine-reminders pref is enabled (defaults true)
    const prefs = loadFromLS(NOTIF_PREFS_KEY, { "medicine-reminders": true });
    if (prefs["medicine-reminders"] === false) {
        return;
    }

    // One dose identity, used unprefixed as the in-tab guard key and (prefixed) as the
    // OS tag below. localTime is the 24-hour HH:MM form (confirmed: callers pass
    // rawTime.substring(0,5)); re-slicing is a defensive no-op on current inputs.
    const snoozedLog = logs.find(l => Number(l.medId ?? l.medicationId) === Number(med.id) && l.date === dateStr && l.time === displayTime);
    const snoozeUntil = snoozedLog?.snooze_until ? Date.parse(snoozedLog.snooze_until) : NaN;
    const dueAt = reminderInstant(dateStr, displayTime);
    const wakeAt = Number.isFinite(snoozeUntil) ? Math.max(dueAt, snoozeUntil) : dueAt;
    if (document.visibilityState === "hidden" || _visibleSince > wakeAt) return;
    if (Number.isFinite(snoozeUntil) && Date.now() < snoozeUntil) return;
    if (Date.now() >= doseDeadlineMs(dateStr, displayTime, snoozedLog?.snooze_until)) return;
    const baseKey = doseEventId("REMINDER", currentUser.id, med.id, Number(med.scheduleVersion ?? 0), dateStr, displayTime.slice(0, 5));
    const key = Number.isFinite(snoozeUntil) ? `${baseKey}:SNOOZE:${new Date(snoozeUntil).toISOString()}` : baseKey;

    // Skip already-taken doses
    if (["TAKEN", "SKIPPED", "MISSED"].includes(getDoseStatus(currentUser.id, med.id, dateStr, displayTime))) {
        return;
    }

    // ── Strict deduplication ─────────────────────────────────────────────
    // firedReminderKeys persists for the entire calendar day.
    // It is ONLY cleared on logout or on a genuine date change.
    // It is never cleared by renderDashboard(), rescheduling, or re-rendering.
    if (firedReminderKeys.has(key)) {
        return;
    }
    firedReminderKeys.add(key);

    // ── Always add to in-app notification panel ──────────────────────────
    addNotification(
        "reminder",
        `Time to take ${med.name}`,
        `${med.dosage} — scheduled at ${displayTime}`,
        key
    );

    // ── Always show in-app toast as a visible fallback ───────────────────
    showToast(`Reminder: ${med.name} (${med.dosage}) at ${displayTime}`, "info", 8000);

    // ── System notification via Service Worker with fallback ─────────────────────
    const [scheduledHour, scheduledMinute] = displayTime.split(":").map(Number);
    const scheduledLabel = `${scheduledHour % 12 || 12}:${String(scheduledMinute).padStart(2, "0")} ${scheduledHour < 12 ? "AM" : "PM"}`;
    showDoseBuddySystemNotification("DoseBuddy – Medication Reminder", {
        body: `${med.name} — ${med.dosage}. Your scheduled dose is due at ${scheduledLabel}.`,
        icon:  NOTIFICATION_ICON,
        tag:   canonicalDoseTag(currentUser.id, med.id, dateStr, displayTime),
        data:  { url: self?.location?.origin || "/" },
        requireInteraction: false,
    }).then(result => {
        if (!result.ok) {
            // Provide user feedback for notification failures
            if (result.reason === "permission-denied") {
                showToast("Browser notifications are blocked. Please enable them in browser settings for dose reminders.", "warning", 10000);
            } else if (result.reason === "permission-not-granted") {
                // Don't auto-request here - user should use notification settings modal
            } else if (result.reason === "unsupported") {
                showToast("Your browser doesn't support notifications. You'll receive in-app reminders only.", "info", 8000);
            } else {
                console.warn("[DoseBuddy Notifications] Reminder notification unavailable:", result.reason);
            }
        }
    }).catch(err => {
        console.error("[DoseBuddy Notifications] Unexpected notification error:", err);
    });

    // ── Sound ─────────────────────────────────────────────────────────────
    // Whenever a DoseBuddy tab is open the page plays the single reminder asset
    // (notify-sound.mp3). This is intentional even for push-subscribed users: desktop
    // OS notification sounds are unreliable (some systems play nothing), so the page
    // MP3 is the dependable in-tab alert. playReminderSound() honors the sound-alerts
    // preference and silently no-ops if autoplay is blocked, so this never throws and
    // never blocks notification delivery. (Closed-tab pushes still rely on the OS
    // notification + its own sound, which the page cannot control.)
    playReminderSound();
}

function clearScheduledTimeouts() {
    // Legacy function - now delegates to the new _clearDoseTimers system
    _clearDoseTimers();
}

// Called only on logout and on hard reset — clears the miss-window timers too.
function clearMissTimeouts() {
    activeMissTimeouts.forEach((id) => clearTimeout(id));
    activeMissTimeouts = [];
}

// scheduleNotificationsForToday() has been removed.
// scheduleMedicineReminders() is the single scheduling system.
// See scheduleMedicineReminders() below.

// ── Update a single status cell in the dashboard table without re-rendering ──
// Called after mark-missed-batch so "Due now" → "Missed" immediately.
function _updateDashboardStatusCell(medId, timeStr, newStatus) {
    try {
        const rows = document.querySelectorAll(`tr.med-row-${medId}`);
        rows.forEach(tr => {
            // Find the time cell (td:nth-child(1)) and check it matches
            const timeCell = tr.querySelector("td:first-child");
            if (!timeCell) return;
            const rowTime = (timeCell.textContent || "").trim();
            if (rowTime !== timeStr) return;

            // Find the status pill (td:nth-child(5) .status-pill)
            const statusCell = tr.querySelector("td:nth-child(5)");
            if (!statusCell) return;
            const pill = statusCell.querySelector(".status-pill");
            if (!pill) return;

            if (newStatus === "MISSED") {
                pill.className = "status-pill status-missed";
                pill.textContent = "Missed";
                // Remove all dose-state controls at the terminal deadline.
                const actionCell = tr.querySelector("td:nth-child(6)");
                if (actionCell) {
                    const takeBtn = actionCell.querySelector(".action-btn-take");
                    if (takeBtn) {
                        takeBtn.textContent = "Missed";
                        takeBtn.className = "action-btn action-btn-disabled";
                        takeBtn.disabled = true;
                    }
                    actionCell.querySelectorAll(".action-btn-snooze, .snooze-select").forEach(control => control.remove());
                }
                // Update the left accent stripe color
                tr.style.setProperty("--row-accent", "var(--danger, #dc2626)");
            }
        });
    } catch (e) {
        // DOM update failed — non-critical, dashboard will reflect correct
        // state on next renderDashboard call.
    }
}

// ─── Exact-time scheduler + safety-net ───────────────────────────────────────
// Architecture (per the product requirement):
//
//   PRIMARY:  scheduleMedicineReminders() sets an exact setTimeout for each
//             future dose time AND a second setTimeout (reminder + GRACE_MIN)
//             for the missed-dose check.  Both fire at the calculated wall-clock
//             time — NOT "whenever the next 30-second poll happens to run".
//
//   SECONDARY: checkReminders() (every 30 s) acts as a safety net to catch
//              doses whose timeouts were lost (page refresh, clock drift, tab
//              throttling). It also handles page-load catch-up for doses that
//              should already have fired.
//
//   TERTIARY:  visibilitychange listener reconciles anything that fired while
//              the tab was hidden/backgrounded.
//
// Grace period before a dose is considered missed:
const MISSED_GRACE_MIN = 60;  // one-hour deadline for each scheduled occurrence

function doseDeadlineMs(date, time, snoozeUntil = null, zone = reminderZone()) {
    const scheduledAt = reminderInstant(date, time, zone);
    const wake = snoozeUntil ? Date.parse(snoozeUntil) : NaN;
    return Math.max(scheduledAt, Number.isFinite(wake) ? wake : scheduledAt) + MISSED_GRACE_MIN * 60_000;
}

function doseStatusAtDeadline(recordedStatus, date, time, nowMs = Date.now(), snoozeUntil = null, zone = reminderZone()) {
    if (recordedStatus !== "PENDING") return recordedStatus;
    const deadline = doseDeadlineMs(date, time, snoozeUntil, zone);
    return Number.isFinite(deadline) && nowMs >= deadline
        ? "MISSED" : recordedStatus;
}

// Per-dose timer registry — keyed by "medId-date-time"
// Value: { reminderId, missedId } — TimeoutID values
const _doseTimers = {};

function _clearDoseTimers() {
    Object.values(_doseTimers).forEach(({ snoozeMenuId, reminderId, missedId }) => {
        if (snoozeMenuId != null) clearTimeout(snoozeMenuId);
        if (reminderId != null) clearTimeout(reminderId);
        if (missedId   != null) clearTimeout(missedId);
    });
    for (const k in _doseTimers) delete _doseTimers[k];
}

function _cancelDoseTimersForMed(medId) {
    const prefix = `${medId}-`;
    Object.keys(_doseTimers).forEach(key => {
        if (key.startsWith(prefix)) {
            const { snoozeMenuId, reminderId, missedId } = _doseTimers[key];
            if (snoozeMenuId != null) clearTimeout(snoozeMenuId);
            if (reminderId != null) clearTimeout(reminderId);
            if (missedId   != null) clearTimeout(missedId);
            delete _doseTimers[key];
        }
    });
}

// Expose for delete-medication to cancel its timers immediately
function cancelTimersForMedication(medId) { _cancelDoseTimersForMed(medId); }

// ── PRIMARY scheduler ────────────────────────────────────────────────────────
// Called once after renderDashboard() populates medsCache.  Sets exact
// setTimeout timers for every future dose.  Handles day-rollover dedup-key
// cleanup.  Does NOT clear timers for past doses that are still in the grace
// window (clearScheduledTimeouts is called before we get here via renderDash).
function scheduleMedicineReminders() {

    try {

        if (!currentUser) {
            return;
        }

        if (!medsCache) {
            return;
        }

        if (!Array.isArray(medsCache)) {
            return;
        }

        if (medsCache.length === 0) {
            return;
        }


        const now   = new Date();
        const today = reminderLocalParts(now, reminderZone()).date;


        // Day-rollover: clear dedup keys once per new calendar day
        if (_lastScheduledDate !== "" && _lastScheduledDate !== today) {
            firedReminderKeys.clear();
            firedMissedAlertKeys.clear();
            _clearDoseTimers();
        }
        _lastScheduledDate = today;

        // Cancel any pre-existing timers for all meds (they will be rescheduled)
        _clearDoseTimers();

        const nowMs    = now.getTime();


    for (const med of medsCache) {

        if (!isMedicationActiveToday(med, today)) {
            continue;
        }

        let medTimes = med.times;
        if (typeof medTimes === "string") {
            try { medTimes = JSON.parse(medTimes); } catch { medTimes = []; }
        }
        if (!Array.isArray(medTimes)) {
            continue;
        }


        for (let timeIndex = 0; timeIndex < medTimes.length; timeIndex++) {
            const timeObj = medTimes[timeIndex];
            const rawTime = typeof timeObj === "string" ? timeObj : (timeObj.timeOfDay || timeObj.time || "");
            const timeStr    = rawTime.substring(0, 5);


            if (!timeStr || timeStr.length < 5) {
                continue;
            }

            const [hh, mm] = timeStr.split(":").map(Number);
            if (isNaN(hh) || isNaN(mm)) {
                continue;
            }

            const status = getDoseStatus(currentUser.id, med.id, today, timeStr);

            // Build the exact local wall-clock Date for this dose
            if (!reminderEligible(med, today, timeStr)) continue;
            const doseAt = new Date(reminderInstant(today, timeStr));
            const doseMs     = doseAt.getTime();
            const timerKey   = `${med.id}-${today}-${timeStr}`;
            const snoozeMenuDelay = doseMs - 30 * 60_000 - nowMs;
            const snoozeMenuId = snoozeMenuDelay > 0 ? setTimeout(() => {
                if (document.visibilityState === "hidden") return;
                invalidateDataCache("/logs/today/");
                renderDashboard().catch(err => console.warn("[DoseBuddy Scheduler] Snooze menu refresh failed:", err));
            }, snoozeMenuDelay) : null;

            // ── Reminder timeout ────────────────────────────────────────
            const scheduledLog = logs.find(l => Number(l.medId ?? l.medicationId) === Number(med.id) && l.date === today && l.time === timeStr);
            const snoozeUntil = scheduledLog?.snooze_until ? Date.parse(scheduledLog.snooze_until) : NaN;
            const missedMs = doseDeadlineMs(today, timeStr, scheduledLog?.snooze_until);
            const reminderDueMs = Number.isFinite(snoozeUntil) ? Math.max(doseMs, snoozeUntil) : doseMs;
            const reminderDelay = reminderDueMs - nowMs;

            let reminderId = null;
            if (reminderDelay > 0) {
                const capturedMed  = med;
                const capturedDate = today;
                const capturedTime = timeStr;
                reminderId = setTimeout(() => {
                    triggerDoseNotification(capturedMed, capturedDate, capturedTime);
                    if (document.visibilityState !== "hidden")
                        renderDashboard().catch(err => console.warn("[DoseBuddy Scheduler] due action refresh failed:", err));
                }, reminderDelay);
            } else if (reminderDelay > -30 * 60_000) {
                // A newly opened or throttled tab catches up once within the
                // same bounded window as a background reminder payload.
                triggerDoseNotification(med, today, timeStr);
            }

            // ── Missed-dose timeout ─────────────────────────────────────
            const missedDelay = missedMs - nowMs;

            let missedId = null;
            if (missedDelay > 0) {
                const capturedMed  = med;
                const capturedDate = today;
                const capturedTime = timeStr;
                missedId = setTimeout(() => {
                    _handleMissedDoseCheck(capturedMed, capturedDate, capturedTime);
                }, missedDelay);
            } else {
                // Missed window already passed on this page load — run check now
                _handleMissedDoseCheck(med, today, timeStr);
            }

            _doseTimers[timerKey] = { snoozeMenuId, reminderId, missedId };

        }
    }

    } catch (error) {
        console.error("[DoseBuddy Scheduler] Reminder scheduling failed:", error);
    }
}

// ── Missed-dose handler (called by exact timeout OR catch-up on page load) ──
// 1. Re-checks the freshest available status to avoid false positives.
// 2. Only marks MISSED if status is still PENDING.
// 3. Fires exactly once per dose per session via firedMissedAlertKeys.
function _handleMissedDoseCheck(med, dateStr, timeStr) {
    if (document.visibilityState === "hidden") return;
    if (!currentUser || !reminderEligible(med, dateStr, timeStr)) return;

    const status = getDoseStatus(currentUser.id, med.id, dateStr, timeStr);

    if (status === "TAKEN" || status === "MISSED" || status === "SKIPPED") {
        return; // already handled
    }

    // One dose identity (unprefixed) as the in-tab guard key; the OS tag below is the
    // same identity prefixed with `missed-`, byte-for-byte equal to the server tag.
    const missedKey = doseEventId("MISSED", currentUser.id, med.id, Number(med.scheduleVersion ?? 0), dateStr, timeStr.slice(0, 5));
    if (firedMissedAlertKeys.has(missedKey)) {
        return; // deduped
    }
    firedMissedAlertKeys.add(missedKey);
    // Reconcile all overdue doses in one idempotent request. The Worker owns
    // the state transition and the notification outbox; issuing a one-item
    // request here as well as the dashboard batch doubled TiDB work and caused
    // 15-second client timeouts on slower connections.
    logMissedDoseActivities(medsCache, dateStr).catch(error => {
        firedMissedAlertKeys.delete(missedKey);
        console.warn("[DoseBuddy Scheduler] missed-dose batch failed:", error);
    });
}

// ── SECONDARY: visible-tab, one-minute safety-net ────────────────────────────
// This safety net serves two purposes:
// 1. Catch missed doses (PENDING -> MISSED after grace period)
// 2. Catch dose-time reminders if the primary scheduler fails (backup within 1min of dose time)
// Exact timers handle on-time alerts; this fallback runs only while visible.
let _dayRefreshPending = false;
let _lastDayRefreshAt = 0;
function checkReminders() {
    if (document.visibilityState === "hidden") return;
    if (!currentUser) return;
    if (_timeZoneSyncPromise) return;
    if (currentUser.role === "CAREGIVER") return;
    if (!medsCache || medsCache.length === 0) return;

    const now      = new Date();
    const todayStr = reminderLocalParts(now, reminderZone()).date;

    if (medsCacheDate && medsCacheDate !== todayStr) {
        if (!_dayRefreshPending && Date.now() - _lastDayRefreshAt >= 60_000) {
            _dayRefreshPending = true;
            _lastDayRefreshAt = Date.now();
            renderDashboard().catch(err => console.warn("[DoseBuddy Scheduler] local-day refresh failed:", err))
                .finally(() => { _dayRefreshPending = false; });
        }
        return;
    }

    const nowMs      = now.getTime();
    let hasOverdueDose = false;


    for (const med of medsCache) {
        if (!isMedicationActiveToday(med, todayStr)) continue;
        let medTimes = med.times;
        if (typeof medTimes === "string") {
            try { medTimes = JSON.parse(medTimes); } catch { medTimes = []; }
        }
        if (!Array.isArray(medTimes)) continue;

        for (const timeObj of medTimes) {
            const rawTime = typeof timeObj === "string" ? timeObj : (timeObj.timeOfDay || timeObj.time || "");
            const displayTime = rawTime.substring(0, 5);
            if (!displayTime || displayTime.length < 5) continue;

            const [hh, mm] = displayTime.split(":").map(Number);
            if (isNaN(hh) || isNaN(mm)) continue;

            if (!reminderEligible(med, todayStr, displayTime)) continue;
            const scheduledDate = new Date(reminderInstant(todayStr, displayTime));
            // The tab can be throttled or resume after the exact timeout. Use
            // the persisted Snooze wake when present and catch up at most once.
            const savedLog = logs.find(l => Number(l.medId ?? l.medicationId) === Number(med.id) && l.date === todayStr && l.time === displayTime);
            const wakeMs = savedLog?.snooze_until ? Date.parse(savedLog.snooze_until) : NaN;
            const reminderDueMs = Number.isFinite(wakeMs) ? Math.max(scheduledDate.getTime(), wakeMs) : scheduledDate.getTime();
            if (nowMs >= reminderDueMs && nowMs - reminderDueMs < 30 * 60_000) {
                const status = getDoseStatus(currentUser.id, med.id, todayStr, displayTime);
                const baseKey = doseEventId("REMINDER", currentUser.id, med.id, Number(med.scheduleVersion ?? 0), todayStr, displayTime.slice(0, 5));
                const reminderKey = Number.isFinite(wakeMs) ? `${baseKey}:SNOOZE:${new Date(wakeMs).toISOString()}` : baseKey;

                if (status === "PENDING" && !firedReminderKeys.has(reminderKey)) {

                    // Fire the dose reminder as backup
                    triggerDoseNotification(med, todayStr, displayTime);
                }
            }

            // Check if dose should be marked as missed (>= MISSED_GRACE_MIN late)
            if (nowMs >= doseDeadlineMs(todayStr, displayTime, savedLog?.snooze_until)) {
                const status = getDoseStatus(currentUser.id, med.id, todayStr, displayTime);

                if (status === "PENDING") {
                    const missedKey = doseEventId("MISSED", currentUser.id, med.id, Number(med.scheduleVersion ?? 0), todayStr, displayTime.slice(0, 5));
                    if (!firedMissedAlertKeys.has(missedKey)) {
                        hasOverdueDose = true;
                    }
                }
            }
        }
    }

    if (hasOverdueDose) logMissedDoseActivities(medsCache, todayStr);

}

// ── TERTIARY: visibility-change reconciliation ───────────────────────────────
// When the user returns to the tab after it was hidden, immediately run
// checkReminders() to process any events that fired while throttled.
(function setupVisibilityReconciliation() {
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && currentUser && medsCache.length > 0) {
            renderDashboard().catch(err => console.warn("[DoseBuddy Scheduler] visibility refresh failed:", err));
            checkReminders();
            ensurePushSubscription();
        }
    });
})();

// ─── AI request lock ────────────────────────────────────────────────────────
// Ensures only ONE AI request is in-flight at any time across all AI features.
let _aiRequestInFlight = false;

function _aiLock() {
    if (_aiRequestInFlight) {
        return false;
    }
    _aiRequestInFlight = true;
    return true;
}

function _aiUnlock() {
    _aiRequestInFlight = false;
}
// ────────────────────────────────────────────────────────────────────────────

function setupAiHandlers() {

    const aiBtn = document.getElementById("ai-med-search-btn");
    const aiInput = document.getElementById("ai-med-search-input");

    if (aiBtn) {
        aiBtn.addEventListener("click", searchAiMedicineInfo);
    }
    if (aiInput) {
        // Debounce: ignore Enter key if pressed within 500 ms of the last call
        let _aiDashDebounce = null;
        aiInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                clearTimeout(_aiDashDebounce);
                _aiDashDebounce = setTimeout(searchAiMedicineInfo, 300);
            }
        });
    }

    const aiSubmitView = document.getElementById("ai-submit-view");
    const aiQueryView = document.getElementById("ai-query-view");

    if (aiSubmitView) {
        aiSubmitView.addEventListener("click", searchAiMedicineInfoView);
    }
    if (aiQueryView) {
        aiQueryView.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && e.ctrlKey) {
                e.preventDefault();
                searchAiMedicineInfoView();
            }
        });
    }

    const symptomSubmitView = document.getElementById("symptom-submit-view");
    const symptomQueryView = document.getElementById("symptom-query-view");

    if (symptomSubmitView) {
        symptomSubmitView.addEventListener("click", checkSymptomsView);
    }
    if (symptomQueryView) {
        symptomQueryView.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && e.ctrlKey) {
                e.preventDefault();
                checkSymptomsView();
            }
        });
    }

    document.querySelectorAll(".ai-chip").forEach(chip => {
        chip.addEventListener("click", () => {
            const targetId = chip.dataset.target;
            const input = document.getElementById(targetId);
            if (input) {
                input.value = chip.textContent.trim();
                input.focus();
            }
        });
    });

    // Setup unified AI chat
    setupUnifiedAiChat();
}

// ────────────────────────────────────────────────────────────────────────────
// Unified AI Chat System
// ────────────────────────────────────────────────────────────────────────────

// Conversation state management
const aiConversationState = {
    isProcessing: false,
    conversationId: null,
    state: {},
    history: []
};
let aiConversationGeneration = 0;
let aiViewportObserverBound = false;
let activeQuestionOptions = null;

function getCurrentUserId() {
    if (typeof currentUser !== "undefined" && currentUser?.id) {
        return currentUser.id;
    }
    try {
        const raw = localStorage.getItem("dosebuddy_current_user");
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed?.id) return parsed.id;
        }
    } catch {}
    return "guest";
}

function getAiStorageKey() {
    return `dosebuddy_ai_chat_${getCurrentUserId()}`;
}

function getAiConversationsIndexKey() {
    return `dosebuddy_ai_conversations_${getCurrentUserId()}`;
}

function getAiConversationDetailKey(convId) {
    return `dosebuddy_ai_conv_${getCurrentUserId()}_${convId}`;
}

function getDeletedConversationIdsKey() {
    return `dosebuddy_ai_deleted_${getCurrentUserId()}`;
}

function getDeletedConversationIds() {
    try {
        const raw = localStorage.getItem(getDeletedConversationIdsKey());
        if (!raw) return new Set();
        const arr = JSON.parse(raw);
        return new Set(Array.isArray(arr) ? arr : []);
    } catch {
        return new Set();
    }
}

function markConversationDeletedLocally(convId) {
    if (!convId) return;
    try {
        const set = getDeletedConversationIds();
        set.add(convId);
        const arr = Array.from(set).slice(-100);
        localStorage.setItem(getDeletedConversationIdsKey(), JSON.stringify(arr));
    } catch (e) {
        console.warn("Failed to record deleted conversation tombstone:", e);
    }
}

function getLocalConversationIndex() {
    try {
        const raw = localStorage.getItem(getAiConversationsIndexKey());
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : [];
        const deletedIds = getDeletedConversationIds();
        return list.filter(c => c && c.id && !deletedIds.has(c.id));
    } catch {
        return [];
    }
}

function saveLocalConversationIndex(list) {
    try {
        if (!Array.isArray(list)) return;
        localStorage.setItem(getAiConversationsIndexKey(), JSON.stringify(list.slice(0, 50)));
    } catch (e) {
        console.warn("Failed to persist local conversation index:", e);
    }
}

function deriveConversationTitle(firstMessage, topic) {
    if (topic && typeof topic === "string" && topic.trim().length > 1) {
        const cleanTopic = topic.trim();
        return cleanTopic.charAt(0).toUpperCase() + cleanTopic.slice(1);
    }
    if (firstMessage && typeof firstMessage === "string") {
        const clean = firstMessage.trim().replace(/^[\r\n]+|[\r\n]+$/g, "");
        if (clean.length <= 40) return clean;
        return clean.slice(0, 37) + "...";
    }
    return "Health Consultation";
}

function updateLocalConversationIndex(convId, updateFields = {}) {
    if (!convId) return;
    const deletedIds = getDeletedConversationIds();
    if (deletedIds.has(convId)) return;
    try {
        let list = getLocalConversationIndex();
        let existing = list.find(c => c.id === convId);
        const now = new Date().toISOString();

        if (!existing) {
            existing = {
                id: convId,
                title: updateFields.title || "Health Conversation",
                active_topic: updateFields.active_topic || null,
                created_at: now,
                updated_at: now,
                message_count: updateFields.message_count || 1
            };
            list.unshift(existing);
        } else {
            if (updateFields.title) existing.title = updateFields.title;
            if (updateFields.active_topic) existing.active_topic = updateFields.active_topic;
            if (typeof updateFields.message_count === "number") existing.message_count = updateFields.message_count;
            existing.updated_at = now;
            list = [existing, ...list.filter(c => c.id !== convId)];
        }
        saveLocalConversationIndex(list);
    } catch (e) {
        console.warn("Failed to update local conversation index:", e);
    }
}

function removeLocalConversation(convId) {
    if (!convId) return;
    try {
        markConversationDeletedLocally(convId);
        let list = getLocalConversationIndex();
        list = list.filter(c => c.id !== convId);
        saveLocalConversationIndex(list);
        localStorage.removeItem(getAiConversationDetailKey(convId));

        // If the active chat storage key has this conversation, remove it immediately
        // so it cannot be revived by loadPastConversationsList()
        const savedRaw = localStorage.getItem(getAiStorageKey());
        if (savedRaw) {
            try {
                const parsed = JSON.parse(savedRaw);
                if (parsed?.conversationId === convId) {
                    localStorage.removeItem(getAiStorageKey());
                }
            } catch (_) {}
        }

        // If the active conversation in memory is the deleted one, reset the view
        if (aiConversationState.conversationId === convId) {
            startNewConversation();
        }
    } catch (e) {
        console.warn("Failed to remove local conversation:", e);
    }
}

function saveAiConversationLocally() {
    try {
        const key = getAiStorageKey();
        const chatMessages = document.getElementById("ai-chat-messages");
        const hasWelcome = chatMessages?.querySelector(".ai-welcome-message") !== null;
        if (hasWelcome && (!aiConversationState.history || aiConversationState.history.length === 0)) {
            localStorage.removeItem(key);
            return;
        }
        if (!aiConversationState.conversationId && Array.isArray(aiConversationState.history) && aiConversationState.history.length > 0) {
            aiConversationState.conversationId = "chat_" + Date.now() + "_" + Math.random().toString(36).substr(2, 9);
        }
        const data = {
            conversationId: aiConversationState.conversationId,
            state: aiConversationState.state,
            history: aiConversationState.history,
            html: chatMessages ? chatMessages.innerHTML : ""
        };
        localStorage.setItem(key, JSON.stringify(data));

        // Save conversation-specific cache and update conversation index
        if (aiConversationState.conversationId) {
            localStorage.setItem(getAiConversationDetailKey(aiConversationState.conversationId), JSON.stringify(data));
            const firstUserTurn = (aiConversationState.history || []).find(h => h.role === "user");
            const title = deriveConversationTitle(
                firstUserTurn?.content,
                aiConversationState.state?.activeTopic || aiConversationState.state?.lastMedicineName
            );
            updateLocalConversationIndex(aiConversationState.conversationId, {
                title,
                active_topic: aiConversationState.state?.activeTopic || aiConversationState.state?.lastMedicineName || null,
                message_count: aiConversationState.history?.length || 1
            });
        }
    } catch (e) {
        console.warn("Failed to save AI chat locally:", e);
    }
}

function loadAiConversationLocally() {
    try {
        const key = getAiStorageKey();
        const saved = localStorage.getItem(key);
        if (!saved) return false;
        const data = JSON.parse(saved);
        if (!data || !Array.isArray(data.history) || data.history.length === 0) return false;

        aiConversationState.conversationId = data.conversationId || null;
        aiConversationState.state = data.state || {};
        aiConversationState.history = data.history || [];

        const chatMessages = document.getElementById("ai-chat-messages");
        if (chatMessages && data.html) {
            chatMessages.innerHTML = data.html;
            chatMessages.querySelectorAll(".ai-chat-thinking").forEach(node => node.remove());
            aiConversationState.isProcessing = false;
            scrollChatToBottom(chatMessages, true);
            wireStarterPrompts();
        }
        return true;
    } catch (e) {
        console.warn("Failed to load AI chat locally:", e);
        return false;
    }
}

function syncAiViewportHeight() {
    const height = window.visualViewport?.height || window.innerHeight;
    if (Number.isFinite(height) && height > 0) {
        document.documentElement.style.setProperty("--app-viewport-height", Math.round(height) + "px");
    }
}

// Original welcome screen markup for the chat messages container. Kept in sync with
// the initial content in index.html so "New Chat" can restore the exact same view.
// The markup is fully static and controlled here, so no user/AI content is injected.
const AI_CHAT_WELCOME_HTML = `
    <div class="ai-welcome-message">
        <div class="ai-avatar">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"/>
            </svg>
        </div>
        <div class="ai-message-content">
            <h3>Hello! I'm your AI Health Assistant</h3>
            <p>I can help you with questions about medicines, symptoms, side effects, and your medication schedule. What would you like to know?</p>

            <div class="ai-starter-prompts">
                <button class="ai-starter-prompt" data-prompt="Tell me about one of my medicines">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z"/>
                    </svg>
                    Learn about a medicine
                </button>
                <button class="ai-starter-prompt" data-prompt="I'm experiencing some symptoms">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M21 8.25c0-2.485-2.099-4.5-4.688-4.5-1.935 0-3.597 1.126-4.312 2.733-.715-1.607-2.377-2.733-4.313-2.733C5.1 3.75 3 5.765 3 8.25c0 7.22 9 12 9 12s9-4.78 9-12z"/>
                    </svg>
                    Discuss symptoms
                </button>
                <button class="ai-starter-prompt" data-prompt="I think I'm having a side effect">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126z"/>
                    </svg>
                    Ask about side effects
                </button>
                <button class="ai-starter-prompt" data-prompt="Show me today's medicine schedule">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5"/>
                    </svg>
                    Review my schedule
                </button>
            </div>
        </div>
    </div>
`;

// Attach click handlers to the starter prompt buttons currently in the DOM. Called on
// initial setup and again whenever the welcome screen is restored (e.g. "New Chat").
function wireStarterPrompts() {
    const chatInput = document.getElementById("ai-chat-input");
    if (!chatInput) return;

    document.querySelectorAll(".ai-starter-prompt").forEach(btn => {
        btn.addEventListener("click", () => {
            const prompt = btn.dataset.prompt;
            if (prompt) {
                // ChatGPT-style: fill the composer with the suggestion and focus it so the
                // user can edit before sending. Do NOT auto-send. Dispatching an input
                // event runs the existing autosize listener and re-enables the Send button;
                // updateSendButton() keeps that state consistent.
                chatInput.value = prompt;
                chatInput.focus();
                chatInput.dispatchEvent(new Event("input", { bubbles: true }));
                updateSendButton();
            }
        });
    });
}

// Auto-resize and overflow helper for the Health Assistant textarea.
// Prevents premature vertical scrollbars for single-line queries and placeholder text,
// expands cleanly as user types (up to 140px), and enables scroll only when exceeding max-height.
function syncChatInputHeight() {
    const chatInput = document.getElementById("ai-chat-input");
    if (!chatInput) return;
    chatInput.style.height = "auto";
    const minHeight = window.innerWidth <= 640 ? 44 : 46;
    const maxHeight = 140;
    const scrollHeight = chatInput.scrollHeight;
    const newHeight = Math.max(minHeight, Math.min(scrollHeight, maxHeight));
    chatInput.style.height = newHeight + "px";
    chatInput.style.overflowY = scrollHeight > maxHeight ? "auto" : "hidden";
}

// Reset the chat back to a fresh conversation and restore the welcome screen.
function resetAiConversationForSession() {
    // Invalidate replies from the previous session, including a logout/login
    // to the same user. Local conversation storage is intentionally preserved.
    aiConversationGeneration++;
    aiConversationState.isProcessing = false;
    aiConversationState.conversationId = null;
    aiConversationState.state = {};
    aiConversationState.history = [];
    activeQuestionOptions = null;
    hideChatThinking();
    const messages = document.getElementById("ai-chat-messages");
    if (messages) { messages.innerHTML = AI_CHAT_WELCOME_HTML; wireStarterPrompts(); }
    const input = document.getElementById("ai-chat-input");
    if (input) input.value = "";
    updateSendButton();
}

function startNewConversation() {
    aiConversationGeneration++;
    const chatMessages = document.getElementById("ai-chat-messages");
    const chatInput = document.getElementById("ai-chat-input");

    // Reset conversation state.
    aiConversationState.conversationId = null;
    aiConversationState.state = {};
    aiConversationState.history = [];
    aiConversationState.isProcessing = false;
    activeQuestionOptions = null;

    try {
        const key = getAiStorageKey();
        localStorage.removeItem(key);
    } catch (e) {}

    // Remove any lingering thinking indicator and restore the welcome screen.
    if (typeof hideChatThinking === "function") {
        hideChatThinking();
    }
    if (chatMessages) {
        chatMessages.innerHTML = AI_CHAT_WELCOME_HTML;
        wireStarterPrompts();
    }

    // Clear the input and re-enable the send button logic.
    if (chatInput) {
        chatInput.value = "";
        try {
            chatInput.dispatchEvent(new Event("input", { bubbles: true }));
            chatInput.dispatchEvent(new Event("change", { bubbles: true }));
        } catch (_) {}
        syncChatInputHeight();
    }
    updateSendButton();
}

function setupUnifiedAiChat() {
    const chatInput = document.getElementById("ai-chat-input");
    const chatSend = document.getElementById("ai-chat-send");
    const chatMessages = document.getElementById("ai-chat-messages");

    if (!chatInput || !chatSend || !chatMessages) {
        return;
    }

    syncAiViewportHeight();
    if (!aiViewportObserverBound) {
        aiViewportObserverBound = true;
        window.addEventListener("resize", syncAiViewportHeight);
        window.visualViewport?.addEventListener("resize", syncAiViewportHeight);
    }

    // Auto-resize textarea
    chatInput.addEventListener("input", () => {
        syncChatInputHeight();

        // Enable/disable send button
        chatSend.disabled = !chatInput.value.trim() || aiConversationState.isProcessing;
    });

    // Calculate initial height and keep in sync on resize
    syncChatInputHeight();
    window.addEventListener("resize", syncChatInputHeight);

    // Hide the medical disclaimer when the keyboard opens (input focused) so the
    // composer stays visible above the keyboard on mobile.  A 300ms delay on blur
    // prevents a flash if focus moves briefly to the send button.
    let _aiKeyboardBlurTimer = null;
    chatInput.addEventListener("focus", () => {
        clearTimeout(_aiKeyboardBlurTimer);
        document.body.classList.add("ai-keyboard-open");
    });
    chatInput.addEventListener("blur", () => {
        _aiKeyboardBlurTimer = setTimeout(() => {
            document.body.classList.remove("ai-keyboard-open");
        }, 300);
    });

    // Send message on Enter (not Shift+Enter)
    chatInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (!aiConversationState.isProcessing && chatInput.value.trim()) {
                sendChatMessage();
            }
        }
    });

    // Send button click
    chatSend.addEventListener("click", sendChatMessage);

    // Starter prompt buttons
    wireStarterPrompts();

    // "New Chat" button: start a fresh conversation and restore the welcome screen.
    const newConversationBtn = document.getElementById("new-conversation-btn");
    if (newConversationBtn) {
        newConversationBtn.addEventListener("click", startNewConversation);
    }

    // "Past Chats" button: open conversations history modal
    const pastChatsBtn = document.getElementById("past-chats-btn");
    if (pastChatsBtn) {
        pastChatsBtn.addEventListener("click", openPastChatsModal);
    }
    const closePastChatsBtn = document.getElementById("close-past-chats-btn");
    if (closePastChatsBtn) {
        closePastChatsBtn.addEventListener("click", closePastChatsModal);
    }
    const closePastChatsFooterBtn = document.getElementById("close-past-chats-footer-btn");
    if (closePastChatsFooterBtn) {
        closePastChatsFooterBtn.addEventListener("click", closePastChatsModal);
    }

    // Modal click or backdrop click: close past chats
    const pastChatsModal = document.getElementById("past-chats-modal");
    if (pastChatsModal) {
        pastChatsModal.addEventListener("click", (e) => {
            if (e.target === pastChatsModal) closePastChatsModal();
        });
    }

    // Delete conversation modal listeners
    const confirmDeleteBtn = document.getElementById("confirm-delete-conv-btn");
    if (confirmDeleteBtn) {
        confirmDeleteBtn.addEventListener("click", confirmDeleteConversation);
    }
    const cancelDeleteBtn = document.getElementById("cancel-delete-conv-btn");
    if (cancelDeleteBtn) {
        cancelDeleteBtn.addEventListener("click", closeDeleteConversationDialog);
    }
    const closeDeleteBtn = document.getElementById("close-delete-conv-btn");
    if (closeDeleteBtn) {
        closeDeleteBtn.addEventListener("click", closeDeleteConversationDialog);
    }
    const deleteConvModal = document.getElementById("modal-delete-conversation");
    if (deleteConvModal) {
        deleteConvModal.addEventListener("click", (e) => {
            if (e.target === deleteConvModal && !_isDeletingConversation) {
                closeDeleteConversationDialog();
            }
        });
    }

    window.addEventListener("keydown", (e) => {
        const deleteModal = document.getElementById("modal-delete-conversation");
        if (deleteModal && deleteModal.classList.contains("modal-open")) {
            if (e.key === "Escape" && !_isDeletingConversation) {
                e.preventDefault();
                e.stopPropagation();
                closeDeleteConversationDialog();
                return;
            } else if (e.key === "Enter" && !_isDeletingConversation) {
                e.preventDefault();
                confirmDeleteConversation();
                return;
            }
        }
        if (e.key === "Escape") {
            const modal = document.getElementById("past-chats-modal");
            if (modal && modal.classList.contains("modal-open")) {
                closePastChatsModal();
            }
        }
    });

    // Restore active conversation if saved locally for current user
    loadAiConversationLocally();
}

async function sendChatMessage(overrideMessage) {
    const isOverride = typeof overrideMessage === "string";
    const chatInput = document.getElementById("ai-chat-input");
    const chatMessages = document.getElementById("ai-chat-messages");

    const message = (isOverride ? overrideMessage : (chatInput ? chatInput.value : "")).trim();
    if (!message || aiConversationState.isProcessing) return;
    const requestGeneration = aiConversationGeneration;

    aiConversationState.isProcessing = true;
    updateSendButton();

    // Clear input immediately so text is NEVER stuck in chatbox
    if (chatInput) {
        chatInput.value = "";
        try {
            chatInput.dispatchEvent(new Event("input", { bubbles: true }));
            chatInput.dispatchEvent(new Event("change", { bubbles: true }));
        } catch (_) {}
        syncChatInputHeight();
        // Defensive double-clear to prevent QuillBot/Grammarly/extensions or browser IME from restoring sent text
        setTimeout(() => {
            if (chatInput && (chatInput.value === message || chatInput.value.trim() === message)) {
                chatInput.value = "";
                try {
                    chatInput.dispatchEvent(new Event("input", { bubbles: true }));
                    chatInput.dispatchEvent(new Event("change", { bubbles: true }));
                } catch (_) {}
                syncChatInputHeight();
            }
        }, 10);
    }

    // Remove starter welcome banner on first user message so chat area is clean
    const welcomeCard = chatMessages?.querySelector(".ai-welcome-message");
    if (welcomeCard) {
        welcomeCard.remove();
    }

    // Add user message to chat
    addChatMessage("user", message);

    if (!Array.isArray(aiConversationState.history)) {
        aiConversationState.history = [];
    }
    aiConversationState.history.push({ role: "user", content: message });
    if (aiConversationState.history.length > 20) {
        aiConversationState.history = aiConversationState.history.slice(-20);
    }

    // Ensure conversation has an ID and is persisted immediately into local history
    if (!aiConversationState.conversationId) {
        aiConversationState.conversationId = "chat_" + Date.now() + "_" + Math.random().toString(36).substr(2, 9);
    }
    saveAiConversationLocally();

    // Show a thinking indicator while we wait for the assistant's reply
    showChatThinking();

    try {
        // 30s > the backend's 20s callAi cap, so the Worker always responds first
        // (a real answer or a recoverable error) instead of the browser aborting
        // at the 15s authFetch default and masking the real failure.
        const immediateEmergency = await assessImmediateEmergency(message);
        if (requestGeneration !== aiConversationGeneration) return;
        if (immediateEmergency) {
            hideChatThinking();
            const guidance = "This may be an emergency. Call emergency services now. Emergency Help is open with calling and caregiver options.";
            addChatMessage("assistant", guidance);
            aiConversationState.history.push({ role: "assistant", content: guidance });
            saveAiConversationLocally();
            if (document.getElementById("emergency-help")?.hidden !== false) void openEmergencyHelp(null, true);
            return;
        }
        const response = await authFetch(`${API_BASE}/ai/chat`, {
            timeout: 30000,
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                message: message,
                conversationId: aiConversationState.conversationId,
                conversationState: aiConversationState.state,
                history: aiConversationState.history
            })
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();
        if (requestGeneration !== aiConversationGeneration) return;

        if (!data.success) {
            // Surface the backend's recoverable error verbatim instead of the
            // generic catch fallback, so a provider failure / timeout / auth
            // message from the Worker reaches the user without fabrication.
            hideChatThinking();
            addChatMessage("assistant", data.error || "The assistant could not respond right now. Please try again.", "error");
            return;
        }

        if (data.conversationId) {
            aiConversationState.conversationId = data.conversationId;
        }
        // Update conversation state
        aiConversationState.state = data.conversationState || {};
        if (data.message) {
            aiConversationState.history.push({ role: "assistant", content: data.message });
            if (aiConversationState.history.length > 20) {
                aiConversationState.history = aiConversationState.history.slice(-20);
            }
        }

        // Handle response based on type
        handleAiResponse(data);
        saveAiConversationLocally();

    } catch (error) {
        if (requestGeneration !== aiConversationGeneration) return;
        console.error("AI chat error:", error);
        hideChatThinking();

        let errorMessage = "I'm having trouble right now. Please try again in a moment.";

        if (error.message.includes('Request timeout')) {
            errorMessage = "The assistant took too long to respond. Please try again.";
        } else if (error.message.includes('HTTP 500')) {
            errorMessage = "There's a temporary server issue. Your message was received, but I can't respond right now. Please try again.";
        } else if (error.message.includes('HTTP 429')) {
            errorMessage = "I'm receiving too many requests right now. Please wait a moment and try again.";
        } else if (error.message.includes('HTTP 404')) {
            errorMessage = "There seems to be a configuration issue. Please contact support if this continues.";
        } else if (error.message.includes('Failed to fetch')) {
            errorMessage = "I can't connect to the server right now. Please check your internet connection and try again.";
        } else if (error.message.includes('Network')) {
            errorMessage = "Network connection issue. Please check your connection and try again.";
        }

        addChatMessage("assistant", errorMessage, "error");
        addRetryButton(message);
    } finally {
        if (requestGeneration === aiConversationGeneration) {
            hideChatThinking();
            aiConversationState.isProcessing = false;
            updateSendButton();
        }
    }
}

function handleAiResponse(data) {
    // Replace the pending row before appending the answer. Leaving removal to
    // the request's finally block briefly displays two assistant avatars and
    // can preserve the dots above a completed answer on slow mobile devices.
    hideChatThinking();
    if (data.riskSignal?.level === "POSSIBLE_EMERGENCY" || data.messageType === "URGENT_WARNING") {
        showEmergencyAssistance(data.emergencyAlert);
    }
    if (data.questions && data.questions.length > 0) {
        // Show interactive questions
        addChatMessage("assistant", data.message);
        addQuestionOptions(data);
    } else {
        // Regular text response
        addChatMessage("assistant", data.message);
    }
}

let emergencySettingsLoaded = false;
let emergencyPreviouslyEnabled = false;
let emergencyPreviouslySharing = false;
async function loadEmergencySettings() {
    if (String(currentUser?.role).toUpperCase() !== "PATIENT") return;
    const status = document.getElementById("emergency-setting-status");
    try {
        const response = await authFetch(`${API_BASE}/emergency/settings`);
        const data = await response.json(); if (!response.ok) throw new Error(data.message || "Emergency setup is unavailable.");
        emergencyPreviouslyEnabled = Number(data.settings?.enabled) === 1;
        emergencyPreviouslySharing = Number(data.settings?.shareLocation) === 1;
        document.getElementById("emergency-setting-enabled").checked = emergencyPreviouslyEnabled;
        document.getElementById("emergency-setting-location").checked = emergencyPreviouslySharing;
        emergencySettingsLoaded = true;
        status.textContent = "These choices apply to all approved caregivers. No selection is needed during an emergency.";
    } catch (error) { emergencySettingsLoaded = false; status.textContent = error.message; }
}

async function assessImmediateEmergency(message) {
    if (currentUser?.role?.toUpperCase() !== "PATIENT") return false;
    try {
        // The authenticated Worker runs the same structured rules used by AI
        // alerts. No model call or location permission is needed to show help.
        const assessment = await authFetch(`${API_BASE}/emergency/assess`, { method: "POST", timeout: 4000,
            headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message }) });
        return assessment.ok && (await assessment.json()).possibleEmergency === true;
    } catch { return false; }
}

function showEmergencyAssistance(alert) {
    void openEmergencyHelp(alert?.eventId || null).then(() => {
        if (alert?.status === "DISABLED") emergencyStatus("emergency-alert-status", "Automatic caregiver alerts are not enabled in emergency setup, or no approved caregiver is linked. Call emergency services directly.");
        else if (alert?.eventId) emergencyStatus("emergency-alert-status", `${alert.caregivers || 0} approved caregiver(s) considered for an automatic alert. Provider acceptance does not confirm that help was received.`);
        else if (alert?.status === "FAILED" || alert?.status === "UNAVAILABLE") emergencyStatus("emergency-alert-status", "The automatic caregiver alert could not be confirmed. Call emergency services directly.");
    });
}

document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("profile-emergency-access")?.addEventListener("toggle", event => {
        if (event.target.open) void loadEmergencySettings();
    });
    document.getElementById("emergency-setting-save")?.addEventListener("click", async () => {
        const status = document.getElementById("emergency-setting-status");
        const button = document.getElementById("emergency-setting-save");
        if (!emergencySettingsLoaded || button.disabled) return;
        const enabled = document.getElementById("emergency-setting-enabled").checked;
        const shareLocation = document.getElementById("emergency-setting-location").checked;
        const newlyEnabled = (enabled && !emergencyPreviouslyEnabled) || (shareLocation && !emergencyPreviouslySharing);
        if (newlyEnabled && !window.confirm("Allow emergency alerts and any enabled live location for all approved caregivers? Location is available in DoseBuddy for up to four hours and can be stopped sooner.")) return;
        button.disabled = true;
        try {
            const response = await authFetch(`${API_BASE}/emergency/settings`, { method: "PUT", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ enabled, shareLocation, confirmed: enabled || shareLocation, consentVersion: 1 }) });
            const data = await response.json(); if (!response.ok) throw new Error(data.message || "Emergency setup could not be saved.");
            emergencyPreviouslyEnabled = Number(data.settings?.enabled) === 1;
            emergencyPreviouslySharing = Number(data.settings?.shareLocation) === 1;
            status.textContent = "Emergency setup saved for all approved caregivers.";
        } catch (error) { status.textContent = error.message; }
        finally { button.disabled = false; }
    });
});

let caregiverChatOwnerId = null;
let caregiverChatThreads = [];
let caregiverChatSelectedId = null;
let caregiverChatTargetPatientId = null;
let caregiverChatEventId = null;
let caregiverChatMessages = [];
let caregiverChatHasOlder = false;
let caregiverChatPending = null;
let caregiverChatLoading = false;
let caregiverChatLoadQueued = false;
let caregiverChatSending = false;

function caregiverChatNode(id) { return document.getElementById(id); }
function caregiverChatIsOpen() { return caregiverChatNode("emergency-help")?.hidden === false && caregiverChatNode("emergency-chat-panel")?.hidden === false; }
function caregiverChatReset() {
    caregiverChatOwnerId = currentUser?.id ?? null;
    caregiverChatThreads = []; caregiverChatSelectedId = null; caregiverChatTargetPatientId = null; caregiverChatEventId = null;
    caregiverChatMessages = []; caregiverChatHasOlder = false; caregiverChatPending = null; caregiverChatLoadQueued = false; caregiverChatSending = false;
    caregiverChatNode("caregiver-chat-messages")?.replaceChildren();
    caregiverChatNode("caregiver-chat-older").hidden = true;
    caregiverChatNode("caregiver-chat-send").disabled = false;
    renderCaregiverChatBadge();
    caregiverChatNode("caregiver-chat-input").value = "";
}
async function caregiverChatApi(path, options = {}) {
    const response = await authFetch(`${API_BASE}/caregiver/chat/${path}`, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(response.status === 503 ? "Chat is being set up. Please try again later." : data.message || "Chat is unavailable. Please try again.");
    return data;
}
function renderCaregiverChatBadge() {
    const count = caregiverChatThreads.reduce((sum, thread) => sum + Number(thread.unreadCount || 0), 0);
    for (const badge of document.querySelectorAll("[data-chat-badge]")) {
        badge.hidden = !count;
        badge.textContent = count > 99 ? "99+" : String(count);
    }
}
function renderCaregiverChatThreads() {
    const root = caregiverChatNode("caregiver-chat-threads");
    root.replaceChildren(); root.hidden = caregiverChatThreads.length < 2;
    for (const thread of caregiverChatThreads) {
        const button = document.createElement("button"); button.type = "button"; button.className = "caregiver-chat-thread";
        button.textContent = currentUser?.role?.toUpperCase() === "CAREGIVER" ? thread.patientName : thread.caregiverName;
        if (Number(thread.unreadCount)) button.textContent += ` (${thread.unreadCount} new)`;
        button.setAttribute("aria-current", String(Number(thread.relationshipId) === caregiverChatSelectedId));
        button.addEventListener("click", () => { caregiverChatSelectedId = Number(thread.relationshipId); caregiverChatMessages = []; caregiverChatHasOlder = false; renderCaregiverChatThreads(); void loadCaregiverChatMessages(true); });
        root.append(button);
    }
}
function renderCaregiverChatMessages() {
    const root = caregiverChatNode("caregiver-chat-messages");
    const nearBottom = root.scrollHeight - root.scrollTop - root.clientHeight < 80;
    root.replaceChildren();
    if (!caregiverChatThreads.length) { root.textContent = "No linked care partner yet. Connect in Care & Safety to start a conversation."; return; }
    if (!caregiverChatMessages.length && !caregiverChatPending) { root.textContent = "No messages yet. Say hello when you are ready."; return; }
    const entries = [...caregiverChatMessages];
    if (caregiverChatPending?.relationshipId === caregiverChatSelectedId && !entries.some(message => Number(message.id) === Number(caregiverChatPending.savedId)))
        entries.push({ body: caregiverChatPending.body, senderId: currentUser?.id, createdAt: new Date().toISOString(), pending: true });
    for (const message of entries) {
        const own = Number(message.senderId) === Number(currentUser?.id);
        const bubble = document.createElement("div"); bubble.className = `caregiver-chat-message ${own ? "own" : "peer"}${message.pending && caregiverChatPending?.failed ? " failed" : ""}`;
        const body = document.createElement("p"); body.textContent = message.body;
        const meta = document.createElement("small");
        const time = Date.parse(message.createdAt);
        meta.textContent = message.pending ? (caregiverChatPending?.failed ? "Failed to send. Press Send to retry." : "Sending…") : `${Number.isFinite(time) ? new Date(time).toLocaleString() : ""}${own ? message.readAt ? " · Read" : " · Sent" : ""}`;
        bubble.append(body, meta); root.append(bubble);
    }
    if (nearBottom) root.scrollTop = root.scrollHeight;
}
async function loadCaregiverChatMessages(reset = false) {
    if (!caregiverChatSelectedId || !caregiverChatIsOpen() || !currentUser) return;
    const owner = currentUser.id, selected = caregiverChatSelectedId;
    try {
        const { messages } = await caregiverChatApi(`threads/${selected}/messages`);
        if (currentUser?.id !== owner || caregiverChatSelectedId !== selected) return;
        if (!caregiverChatMessages.length) caregiverChatHasOlder = (messages || []).length === 100;
        for (const message of messages || []) {
            const index = caregiverChatMessages.findIndex(existing => Number(existing.id) === Number(message.id));
            if (index < 0) caregiverChatMessages.push(message); else caregiverChatMessages[index] = message;
            if (caregiverChatPending?.relationshipId === selected && caregiverChatPending.requestId === message.clientMessageId) {
                if (caregiverChatNode("caregiver-chat-input").value.trim() === caregiverChatPending.body) caregiverChatNode("caregiver-chat-input").value = "";
                caregiverChatPending = null;
            }
        }
        caregiverChatMessages.sort((a, b) => Number(a.id) - Number(b.id));
        caregiverChatNode("caregiver-chat-older").hidden = !caregiverChatHasOlder;
        renderCaregiverChatMessages();
        if (document.visibilityState === "visible") {
            await caregiverChatApi(`threads/${selected}/read`, { method: "POST" });
            if (currentUser?.id === owner) { const thread = caregiverChatThreads.find(item => Number(item.relationshipId) === selected); if (thread) thread.unreadCount = 0; renderCaregiverChatBadge(); renderCaregiverChatThreads(); }
        }
        caregiverChatNode("caregiver-chat-state").textContent = "";
    } catch (error) {
        if (currentUser?.id !== owner) return;
        caregiverChatNode("caregiver-chat-state").textContent = error.message;
    }
}
async function loadCaregiverChat(force = false) {
    if (!currentUser || !["PATIENT", "CAREGIVER"].includes(currentUser.role?.toUpperCase())) return;
    if (!caregiverChatIsOpen()) return;
    if (currentUser.role?.toUpperCase() === "CAREGIVER" && !caregiverChatTargetPatientId) return;
    if (caregiverChatLoading) { if (force) caregiverChatLoadQueued = true; return; }
    if (caregiverChatOwnerId !== currentUser.id) caregiverChatReset();
    const owner = currentUser.id;
    caregiverChatLoading = true;
    if (force) caregiverChatNode("caregiver-chat-state").textContent = "Loading…";
    try {
        const { threads } = await caregiverChatApi("threads");
        if (currentUser?.id !== owner) return;
        caregiverChatThreads = (Array.isArray(threads) ? threads : []).filter(thread =>
            currentUser?.role?.toUpperCase() !== "CAREGIVER" || Number(thread.patientId) === caregiverChatTargetPatientId);
        const targetThread = caregiverChatThreads.find(thread => Number(thread.patientId) === caregiverChatTargetPatientId);
        if (targetThread) {
            if (caregiverChatSelectedId !== Number(targetThread.relationshipId)) { caregiverChatMessages = []; caregiverChatHasOlder = false; }
            caregiverChatSelectedId = Number(targetThread.relationshipId); force = true;
        }
        if (!caregiverChatThreads.some(thread => Number(thread.relationshipId) === caregiverChatSelectedId)) {
            caregiverChatSelectedId = Number(caregiverChatThreads[0]?.relationshipId) || null;
            caregiverChatMessages = []; caregiverChatHasOlder = false;
            force = true;
        }
        caregiverChatNode("caregiver-chat-title").textContent = currentUser.role?.toUpperCase() === "CAREGIVER" ? "Patient Chat" : "Caregiver Chat";
        const selected = caregiverChatThreads.find(thread => Number(thread.relationshipId) === caregiverChatSelectedId);
        caregiverChatNode("caregiver-chat-peer").textContent = selected ? (currentUser.role?.toUpperCase() === "CAREGIVER" ? selected.patientName : selected.caregiverName) : "No linked care partner";
        caregiverChatNode("caregiver-chat-form").hidden = !selected;
        if (!selected) caregiverChatNode("caregiver-chat-older").hidden = true;
        caregiverChatNode("caregiver-chat-state").textContent = "";
        renderCaregiverChatBadge(); renderCaregiverChatThreads();
        if (caregiverChatIsOpen()) { if (selected) await loadCaregiverChatMessages(force); else renderCaregiverChatMessages(); }
    } catch (error) {
        if (currentUser?.id === owner) {
            caregiverChatNode("caregiver-chat-state").textContent = error.message;
            if (!caregiverChatThreads.length) {
                caregiverChatNode("caregiver-chat-peer").textContent = "Conversation unavailable";
                caregiverChatNode("caregiver-chat-messages").textContent = error.message;
                caregiverChatNode("caregiver-chat-form").hidden = true;
            }
        }
    }
    finally {
        caregiverChatLoading = false;
        if (caregiverChatLoadQueued) { caregiverChatLoadQueued = false; if (caregiverChatIsOpen()) void loadCaregiverChat(true); }
    }
}
document.addEventListener("DOMContentLoaded", () => {
    const open = event => {
        if (caregiverChatNode("emergency-help")?.hidden !== false) return;
        if (currentUser?.role?.toUpperCase() === "CAREGIVER" && !caregiverChatNode("emergency-caregiver-detail")?.hidden)
            caregiverChatTargetPatientId = Number(caregiverChatNode("emergency-caregiver-detail")?.dataset.patientId) || null;
        const panel = caregiverChatNode("emergency-chat-panel");
        panel.hidden = !panel.hidden;
        document.querySelectorAll("[data-chat-open]").forEach(button => button.setAttribute("aria-expanded", String(!panel.hidden)));
        if (!panel.hidden) {
            void loadCaregiverChat(true);
            caregiverChatNode("caregiver-chat-title")?.scrollIntoView({ block: "nearest" });
        }
    };
    document.querySelectorAll("[data-chat-open]").forEach(button => button.addEventListener("click", open));
    caregiverChatNode("caregiver-chat-older")?.addEventListener("click", async () => {
        if (!caregiverChatSelectedId || !caregiverChatMessages.length) return;
        const button = caregiverChatNode("caregiver-chat-older"), root = caregiverChatNode("caregiver-chat-messages");
        const owner = currentUser?.id, selected = caregiverChatSelectedId, before = Number(caregiverChatMessages[0].id);
        button.disabled = true;
        try {
            const { messages } = await caregiverChatApi(`threads/${selected}/messages?before=${before}`);
            if (currentUser?.id !== owner || caregiverChatSelectedId !== selected) return;
            const oldHeight = root.scrollHeight;
            caregiverChatHasOlder = (messages || []).length === 100;
            caregiverChatMessages = [...messages, ...caregiverChatMessages];
            button.hidden = !caregiverChatHasOlder;
            renderCaregiverChatMessages(); root.scrollTop += root.scrollHeight - oldHeight;
        } catch (error) { caregiverChatNode("caregiver-chat-state").textContent = error.message; }
        finally { button.disabled = false; }
    });
    caregiverChatNode("caregiver-chat-form")?.addEventListener("submit", async event => {
        event.preventDefault();
        if (!currentUser || !caregiverChatSelectedId || caregiverChatSending) return;
        const input = caregiverChatNode("caregiver-chat-input");
        const body = input.value.trim();
        if (!body || body.length > 2000) return;
        if (!caregiverChatPending || caregiverChatPending.body !== body || caregiverChatPending.relationshipId !== caregiverChatSelectedId)
            caregiverChatPending = { body, relationshipId: caregiverChatSelectedId, requestId: crypto.randomUUID(), failed: false };
        caregiverChatPending.failed = false;
        const pending = caregiverChatPending, owner = currentUser.id;
        caregiverChatSending = true;
        caregiverChatNode("caregiver-chat-send").disabled = true;
        renderCaregiverChatMessages();
        try {
            const { message } = await caregiverChatApi(`threads/${pending.relationshipId}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: pending.requestId, message: pending.body }) });
            if (currentUser?.id !== owner || caregiverChatPending !== pending) return;
            pending.savedId = message.id;
            if (caregiverChatSelectedId === pending.relationshipId) { caregiverChatMessages.push(message); input.value = ""; }
            caregiverChatPending = null;
            renderCaregiverChatMessages();
        } catch (error) { if (currentUser?.id === owner && caregiverChatPending === pending) { pending.failed = true; caregiverChatNode("caregiver-chat-state").textContent = error.message; renderCaregiverChatMessages(); } }
        finally { if (currentUser?.id === owner) { caregiverChatSending = false; caregiverChatNode("caregiver-chat-send").disabled = false; } }
    });
    setInterval(() => { if (caregiverChatIsOpen() && document.visibilityState === "visible") void loadCaregiverChat(); }, 15000);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && caregiverChatIsOpen()) void loadCaregiverChat(true); });
});

let activeEmergencyId = null;
let emergencyRequestId = null;
let emergencyAccountId = null;
let emergencyLocationWatch = null;
let emergencyPositionReceivedAt = 0;
let emergencyWatchStartedAt = 0;
let emergencyPermissionDenied = false;
let emergencyForegroundSyncing = false;
let emergencyLocationWritePending = false;
let emergencyRefreshTimer = null;
let emergencyLastLocation = null;
let emergencyPendingPosition = null;
let emergencyStartPromise = null;
let emergencyMap = null;
let emergencyMarker = null;
let caregiverAccountMap = null;
let caregiverAccountMarker = null;
let caregiverAccountSelectedEventId = null;
let caregiverAccountOwnerId = null;
let emergencyHospitalSearch = { key: "", at: 0 };
let emergencyHospitalRetryTimer = null;
let emergencyPreviousFocus = null;
let caregiverDashboardEmergencyPromise = null;
let caregiverDashboardEmergencyEvent = null;

function dismissCaregiverDashboardEmergency() {
    const event = caregiverDashboardEmergencyEvent;
    if (event && currentUser?.role?.toUpperCase() === "CAREGIVER")
        sessionStorage.setItem(`dosebuddy-emergency-dismissed-${currentUser.id}-${event.id}`, "1");
    emergencyEl("caregiver-emergency-popup").hidden = true;
}
async function refreshCaregiverDashboardEmergency() {
    const popup = emergencyEl("caregiver-emergency-popup");
    if (!popup || currentUser?.role?.toUpperCase() !== "CAREGIVER" || document.visibilityState === "hidden") return;
    if (!emergencyEl("dashboard-view")?.classList.contains("active")) { popup.hidden = true; return; }
    if (caregiverDashboardEmergencyPromise) return caregiverDashboardEmergencyPromise;
    const owner = currentUser.id;
    caregiverDashboardEmergencyPromise = (async () => {
        try {
            // The server scopes this list to active, consented relationships.
            // Never trust a service-worker message as proof of access.
            const { events } = await emergencyApi("events");
            if (currentUser?.id !== owner || !emergencyEl("dashboard-view")?.classList.contains("active")) return;
            const event = (Array.isArray(events) ? events : [])
                .filter(item => item.status === "ACTIVE" && /^[0-9a-f-]{36}$/i.test(item.id) &&
                    sessionStorage.getItem(`dosebuddy-emergency-dismissed-${owner}-${item.id}`) !== "1")
                .sort((a, b) => Date.parse(b.createdAt || "") - Date.parse(a.createdAt || ""))[0];
            caregiverDashboardEmergencyEvent = event || null;
            popup.hidden = !event;
            if (event) emergencyEl("caregiver-emergency-popup-text").textContent =
                `${event.patientName || "A linked patient"} may need urgent help. Contact them and emergency services directly.`;
        } catch {
            // An offline check must not erase an already visible urgent alert.
        }
    })();
    try { await caregiverDashboardEmergencyPromise; }
    finally { caregiverDashboardEmergencyPromise = null; }
}

function emergencyEl(id) { return document.getElementById(id); }
function emergencyStatus(id, message) { const node = emergencyEl(id); if (node) node.textContent = message; }
function emergencyLocationLabel(event) {
    if (!event.locationSharingActive || event.latitude == null || event.longitude == null) return "Location unavailable or expired";
    const updated = Date.parse(event.locationUpdatedAt || "");
    const ageMs = Date.now() - updated;
    const recent = Number.isFinite(updated) && ageMs >= -30000 && ageMs < 120000;
    const age = Number.isFinite(updated) ? new Date(updated).toLocaleString() : "unknown time";
    const accuracy = Number.isFinite(Number(event.accuracyMeters)) && event.accuracyMeters != null ? ` · accuracy ±${Math.round(Number(event.accuracyMeters))} m` : "";
    return `${recent ? "Live location" : "Last known location; updates may have stopped"} · ${age}${accuracy}`;
}
function stopEmergencyLocationWatch() {
    if (emergencyLocationWatch !== null) navigator.geolocation?.clearWatch(emergencyLocationWatch);
    emergencyLocationWatch = null;
}
function closeEmergencyHelp() {
    if (String(currentUser?.role).toUpperCase() !== "PATIENT" || !activeEmergencyId) stopEmergencyLocationWatch();
    clearInterval(emergencyRefreshTimer); emergencyRefreshTimer = null;
    clearTimeout(emergencyHospitalRetryTimer); emergencyHospitalRetryTimer = null;
    emergencyEl("emergency-help").hidden = true;
    emergencyEl("emergency-chat-panel").hidden = true;
    caregiverChatEventId = null;
    caregiverChatTargetPatientId = null;
    document.querySelectorAll("[data-chat-open]").forEach(button => button.setAttribute("aria-expanded", "false"));
    emergencyPreviousFocus?.focus?.(); emergencyPreviousFocus = null;
}
async function openEmergencyHelp(eventId = null, startAlert = false) {
    const modal = emergencyEl("emergency-help");
    if (!modal || !currentUser) return;
    const newlyOpened = modal.hidden;
    if (newlyOpened) emergencyPreviousFocus = document.activeElement;
    if (emergencyAccountId !== currentUser.id) {
        activeEmergencyId = null; emergencyRequestId = null; emergencyAccountId = currentUser.id;
        emergencyLastLocation = null; emergencyPendingPosition = null; emergencyHospitalSearch = { key: "", at: 0 };
        clearTimeout(emergencyHospitalRetryTimer); emergencyHospitalRetryTimer = null;
        emergencyPermissionDenied = false;
        emergencyEl("emergency-hospital-results").replaceChildren();
        stopEmergencyLocationWatch();
    }
    modal.hidden = false;
    emergencyEl("emergency-patient-panel").hidden = String(currentUser.role).toUpperCase() !== "PATIENT";
    emergencyEl("emergency-caregiver-panel").hidden = String(currentUser.role).toUpperCase() !== "CAREGIVER";
    emergencyEl("emergency-help-close").focus();
    void loadEmergencyCallingRegion();
    if (eventId && eventId !== activeEmergencyId) { activeEmergencyId = eventId; emergencyLastLocation = null;
        if (String(currentUser.role).toUpperCase() === "PATIENT" && emergencyPendingPosition && Date.now() - emergencyPendingPosition.timestamp < 30000) void sendEmergencyLocation(emergencyPendingPosition); }
    if (String(currentUser.role).toUpperCase() === "CAREGIVER") await loadCaregiverEmergencyEvents();
    else {
        if (!startAlert && !emergencyPendingPosition && !emergencyPermissionDenied && emergencyLocationWatch === null && navigator.permissions?.query) {
            void navigator.permissions.query({ name: "geolocation" }).then(permission => {
                if (modal.hidden || currentUser?.id !== emergencyAccountId) return;
                if (permission.state === "granted") void acquireEmergencyLocation(false);
                else {
                    emergencyPermissionDenied = permission.state === "denied";
                    emergencyStatus("emergency-location-status", permission.state === "denied" ? "Location permission denied. Calling and chat still work." : "Location permission is not granted. Calling and chat still work.");
                    emergencyStatus("emergency-hospital-status", "Nearby listings need location access. Call emergency services directly.");
                    emergencyEl("emergency-hospital-fallback").hidden = false;
                }
            }).catch(() => {});
        } else if (emergencyPendingPosition && Date.now() - emergencyPendingPosition.timestamp < 120000) {
            void discoverEmergencyHospitals(emergencyPositionPoint(emergencyPendingPosition));
        }
        if (startAlert && !activeEmergencyId) {
            try {
                const { events } = await emergencyApi("events");
                activeEmergencyId = events.find(item => item.status === "ACTIVE")?.id || null;
            } catch { /* A failed history lookup must not block emergency calling. */ }
        }
        if (startAlert) await startEmergencyAlert();
        await loadPatientEmergencyEvents();
    }
    if (activeEmergencyId) await refreshEmergencyEvent();
    clearInterval(emergencyRefreshTimer);
    emergencyRefreshTimer = setInterval(() => {
        if (!modal.hidden && activeEmergencyId) void refreshEmergencyEvent();
        if (!modal.hidden && String(currentUser?.role).toUpperCase() === "CAREGIVER") void loadCaregiverEmergencyEvents();
    }, 10000);
}
async function startEmergencyAlert() {
    if (activeEmergencyId) { await refreshEmergencyEvent(); return; }
    if (emergencyStartPromise) return emergencyStartPromise;
    emergencyStartPromise = (async () => {
        emergencyStatus("emergency-alert-status", "Contacting approved caregivers and finding your location…");
        try {
            if (emergencyPendingPosition && Date.now() - emergencyPendingPosition.timestamp > 30000) emergencyPendingPosition = null;
            // Do not hold caregiver notification behind a GPS prompt or timeout.
            // A position arriving after the event is created is sent below.
            void acquireEmergencyLocation(false).catch(() => {
                emergencyStatus("emergency-location-status", "Location unavailable. Calling and caregiver alerts still work.");
            });
            emergencyRequestId ||= crypto.randomUUID();
            const location = emergencyPendingPosition?.coords ? emergencyPositionPoint(emergencyPendingPosition) : undefined;
            const result = await emergencyApi("events", "POST", { requestId: emergencyRequestId, confirmed: true, shareLocation: true, location });
            activeEmergencyId = result.eventId;
            emergencyLastLocation = location ? { ...location, at: Date.now() } : null;
            emergencyStatus("emergency-alert-status", result.caregivers ? "Emergency assistance started. We are trying to notify your linked caregivers." : "Emergency assistance started. No linked caregiver is available. Call emergency services directly.");
            if (!location && emergencyPendingPosition && Date.now() - emergencyPendingPosition.timestamp < 30000) void sendEmergencyLocation(emergencyPendingPosition);
            await refreshEmergencyEvent();
        } catch (error) { emergencyStatus("emergency-alert-status", `${error.message} Call emergency services directly.`); }
        finally { emergencyStartPromise = null; }
    })();
    return emergencyStartPromise;
}
async function emergencyApi(path, method = "GET", body) {
    const response = await authFetch(`${API_BASE}/emergency/${path}`, { method,
        ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || "Emergency information is unavailable.");
    return result;
}
async function loadEmergencyCallingRegion() {
    const emergency = emergencyEl("emergency-call-services"), ambulance = emergencyEl("emergency-call-ambulance");
    emergency.hidden = true; ambulance.hidden = true;
    emergencyStatus("emergency-call-note", "Finding the local emergency number. You can always dial your local emergency number directly.");
    try {
        const { region } = await emergencyApi("region");
        if (!region?.emergency || !/^\d{3}$/.test(region.emergency)) throw new Error("Region unavailable");
        emergency.href = `tel:${region.emergency}`; emergency.textContent = `Call emergency services (${region.emergency})`; emergency.hidden = false;
        if (region.ambulance && /^\d{3}$/.test(region.ambulance)) {
            ambulance.href = `tel:${region.ambulance}`; ambulance.textContent = `Call ambulance (${region.ambulance})`; ambulance.hidden = false;
        }
        emergencyStatus("emergency-call-note", `Numbers for ${region.name}. If you are elsewhere, dial your local emergency number.`);
    } catch { emergencyStatus("emergency-call-note", "Could not determine your calling region. Dial the local emergency number directly; a desktop browser may not be able to place a call."); }
}
async function refreshEmergencyEvent() {
    if (!activeEmergencyId) return;
    const accountId = currentUser?.id;
    const eventId = activeEmergencyId;
    try {
        const { event } = await emergencyApi(`events/${eventId}`);
        if (currentUser?.id !== accountId || activeEmergencyId !== eventId) return;
        const expiry = event.sharingExpiresAt ? new Date(event.sharingExpiresAt).toLocaleString() : "unknown";
        if (String(currentUser.role).toUpperCase() === "PATIENT") {
            const responses = (event.delivery || []).map(caregiver => caregiver.responseStatus);
            emergencyStatus("emergency-alert-status", event.status === "ACTIVE" ? responses.includes("RESPONDING") ? "Your caregiver is responding." : responses.includes("ACKNOWLEDGED") ? "A caregiver acknowledged your alert." : event.delivery?.length ? "Emergency assistance started. Call emergency services directly if you need urgent help." : "Emergency assistance started. No linked caregiver is available. Call emergency services directly." : "Emergency event ended.");
            emergencyStatus("emergency-sharing-status", event.locationSharingActive
                ? `Location sharing is on until ${expiry}. Updates may pause when this app is in the background.`
                : "Location sharing is off.");
            emergencyEl("emergency-stop-sharing").hidden = !event.locationSharingActive;
            emergencyEl("emergency-resolve").hidden = event.status !== "ACTIVE";
            if (!event.locationSharingActive || event.status !== "ACTIVE") stopEmergencyLocationWatch();
            else if (emergencyLocationWatch === null) acquireEmergencyLocation(true);
            if (event.status !== "ACTIVE") { activeEmergencyId = null; emergencyRequestId = null; }
        } else renderCaregiverEmergencyEvent(event);
    } catch (error) { emergencyStatus("emergency-alert-status", error.message); }
}
async function resumeEmergencyForeground() {
    if (!currentUser || currentUser.role?.toUpperCase() !== "PATIENT" || document.visibilityState !== "visible" || emergencyForegroundSyncing) return;
    emergencyForegroundSyncing = true;
    const owner = currentUser.id;
    try {
        if (emergencyAccountId !== owner) {
            stopEmergencyLocationWatch();
            activeEmergencyId = null; emergencyAccountId = owner; emergencyPendingPosition = null;
            emergencyPositionReceivedAt = 0; emergencyPermissionDenied = false;
        }
        if (!activeEmergencyId) {
            const { events } = await emergencyApi("events");
            if (currentUser?.id !== owner) return;
            activeEmergencyId = events.find(item => item.status === "ACTIVE")?.id || null;
        }
        if (!activeEmergencyId) return;
        await refreshEmergencyEvent();
        if (currentUser?.id !== owner || !activeEmergencyId || emergencyPermissionDenied) return;
        if (emergencyLocationWatch !== null && Date.now() - Math.max(emergencyPositionReceivedAt, emergencyWatchStartedAt) > 90000) acquireEmergencyLocation(true);
    } catch { /* Calling and chat remain available when the connection is offline. */ }
    finally { emergencyForegroundSyncing = false; }
}
async function sendEmergencyLocation(position) {
    if (currentUser?.id !== emergencyAccountId) { stopEmergencyLocationWatch(); return; }
    if (!Number.isFinite(position?.timestamp) || Date.now() - position.timestamp > 120000) {
        emergencyStatus("emergency-location-status", "Last location is old. Getting a current location…");
        return;
    }
    emergencyPendingPosition = position;
    emergencyPositionReceivedAt = Date.now();
    emergencyEl("emergency-hospital-fallback").hidden = true;
    const point = emergencyPositionPoint(position);
    emergencyStatus("emergency-location-status", `Location available · updated ${new Date(position.timestamp || Date.now()).toLocaleTimeString()}${Number.isFinite(point.accuracyMeters) ? ` · about ${Math.round(point.accuracyMeters)} m accuracy` : ""}.`);
    void discoverEmergencyHospitals(point);
    if (!activeEmergencyId || emergencyLocationWritePending) return;
    const eventId = activeEmergencyId, ownerId = currentUser.id;
    if (emergencyLastLocation && Date.now() - emergencyLastLocation.at < 60000 &&
        Math.abs(point.latitude - emergencyLastLocation.latitude) < 0.0003 && Math.abs(point.longitude - emergencyLastLocation.longitude) < 0.0003) return;
    try {
        emergencyLocationWritePending = true;
        const result = await emergencyApi(`events/${eventId}/location`, "POST", { location: point });
        if (activeEmergencyId !== eventId || currentUser?.id !== ownerId) return;
        if (!result.updated) { stopEmergencyLocationWatch(); emergencyStatus("emergency-location-status", "Location is available for nearby hospitals; caregiver sharing is off or expired."); return; }
        emergencyLastLocation = { ...point, at: Date.now() };
        emergencyStatus("emergency-location-status", `Location sharing active · updated ${new Date().toLocaleTimeString()}.`);
    } catch { emergencyStatus("emergency-location-status", "Location update paused. We will try again while this page is active."); }
    finally { emergencyLocationWritePending = false; }
}
function emergencyPositionPoint(position) {
    return { latitude: position.coords.latitude, longitude: position.coords.longitude,
        ...(Number.isFinite(position.coords.accuracy) ? { accuracyMeters: position.coords.accuracy } : {}) };
}
function acquireEmergencyLocation(watch = false) {
    if (!navigator.geolocation) { emergencyStatus("emergency-location-status", "This browser cannot access location. Calling and caregiver alerts still work."); emergencyEl("emergency-hospital-fallback").hidden = false; emergencyStatus("emergency-hospital-status", "Location unavailable. Search hospitals by city if needed."); return Promise.resolve(null); }
    if (emergencyPermissionDenied) return Promise.resolve(null);
    emergencyStatus("emergency-location-status", "Finding your location…");
    const options = { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 };
    const onError = error => { if (error.code === 1) { emergencyPermissionDenied = true; stopEmergencyLocationWatch(); }
        emergencyStatus("emergency-location-status", emergencyPendingPosition
        ? "Live location updates paused. Last known location may be stale. Calling and caregiver alerts still work."
        : error.code === 1 ? "Location permission denied. Calling and caregiver alerts still work." : "Location unavailable. Calling and caregiver alerts still work.");
        if (!emergencyPendingPosition) { emergencyEl("emergency-hospital-fallback").hidden = false; emergencyStatus("emergency-hospital-status", "Location unavailable. Search hospitals by city if needed."); } };
    if (watch) { stopEmergencyLocationWatch(); emergencyWatchStartedAt = Date.now(); emergencyLocationWatch = navigator.geolocation.watchPosition(position => void sendEmergencyLocation(position), onError, options); return Promise.resolve(null); }
    return new Promise(resolve => navigator.geolocation.getCurrentPosition(position => { void sendEmergencyLocation(position); resolve(position); }, error => { onError(error); resolve(null); }, options));
}
async function discoverEmergencyHospitals(point) {
    const key = `${Number(point.latitude).toFixed(3)},${Number(point.longitude).toFixed(3)}`;
    if (emergencyHospitalSearch.key === key && Date.now() - emergencyHospitalSearch.at < 300000) return;
    const ownerId = currentUser?.id;
    emergencyHospitalSearch = { key, at: Date.now() };
    const root = emergencyEl("emergency-hospital-results");
    emergencyStatus("emergency-hospital-status", "Searching nearby hospitals…");
    try {
        const response = await authFetch(`${API_BASE}/locations/hospitals?urgent=1`, { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify(point), timeout: 12000 });
        const data = await response.json().catch(() => ({}));
        if (currentUser?.id !== ownerId || emergencyHospitalSearch.key !== key) return;
        if (!response.ok) throw new Error(data.message || "Hospital listings are unavailable.");
        root.replaceChildren();
        const hospitals = (data.hospitals || []).filter(hospital =>
            (hospital.latitude != null && hospital.longitude != null && Number.isFinite(Number(hospital.latitude)) && Number.isFinite(Number(hospital.longitude))) ||
            (hospital.address && !["Address not listed", "Address unavailable"].includes(hospital.address))).slice(0, 6);
        for (const hospital of hospitals) {
            const row = document.createElement("div"); row.className = "emergency-hospital";
            const title = document.createElement("strong"); title.textContent = hospital.name || "Hospital";
            const address = document.createElement("p"); address.textContent = [hospital.address, Number.isFinite(hospital.distanceKm) ? `${hospital.distanceKm.toFixed(1)} km away` : ""].filter(Boolean).join(" · ");
            row.append(title, address);
            if (hospital.phone) { const call = document.createElement("a"); call.href = `tel:${String(hospital.phone).replace(/[^+\d]/g, "")}`; call.textContent = "Call hospital"; row.append(call); }
            const destination = Number.isFinite(Number(hospital.latitude)) && Number.isFinite(Number(hospital.longitude)) && hospital.latitude != null && hospital.longitude != null
                ? `${hospital.latitude},${hospital.longitude}` : [hospital.name, hospital.address].filter(Boolean).join(", ");
            if (destination) { const directions = document.createElement("a"); directions.href = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}`;
                directions.target = "_blank"; directions.rel = "noopener noreferrer"; directions.textContent = "Directions"; row.append(directions); }
            root.append(row);
        }
        if (!hospitals.length) emergencyHospitalSearch.at = Date.now() - 270000;
        emergencyStatus("emergency-hospital-status", hospitals.length ? "Nearby listings. Confirm availability by phone." : "No nearby listings found. Call emergency services directly.");
    } catch (error) {
        if (currentUser?.id !== ownerId || emergencyHospitalSearch.key !== key) return;
        emergencyHospitalSearch.at = Date.now() - 240000;
        emergencyStatus("emergency-hospital-status", "Hospital listings are temporarily unavailable. We will retry automatically. Call emergency services directly.");
        clearTimeout(emergencyHospitalRetryTimer);
        emergencyHospitalRetryTimer = setTimeout(() => {
            emergencyHospitalRetryTimer = null;
            if (currentUser?.id === ownerId && emergencyEl("emergency-help")?.hidden === false)
                void discoverEmergencyHospitals(point);
        }, 60000);
    }
}
async function loadCaregiverEmergencyEvents() {
    const root = emergencyEl("emergency-caregiver-events");
    const accountRoot = emergencyEl("caregiver-account-emergencies");
    const ownerId = currentUser?.id;
    if (caregiverAccountOwnerId !== currentUser?.id) {
        caregiverAccountOwnerId = currentUser?.id; caregiverAccountSelectedEventId = null;
        caregiverAccountMarker?.remove(); caregiverAccountMarker = null;
        emergencyEl("caregiver-account-emergency-detail").hidden = true;
    }
    try {
        const { events } = await emergencyApi("events");
        if (currentUser?.id !== ownerId) return;
        root.replaceChildren();
        if (!activeEmergencyId && !emergencyEl("emergency-help")?.hidden)
            activeEmergencyId = events.find(item => item.status === "ACTIVE")?.id || null;
        if (!activeEmergencyId && !emergencyEl("emergency-help")?.hidden)
            emergencyStatus("emergency-hospital-status", "Select an active patient emergency to see nearby hospitals.");
        for (const event of events) {
            const button = document.createElement("button"); button.type = "button";
            button.textContent = `${event.patientName} · ${event.status === "ACTIVE" ? "Active emergency" : "Emergency ended"} · ${new Date(event.createdAt).toLocaleString()}`;
            button.addEventListener("click", () => { activeEmergencyId = event.id; void refreshEmergencyEvent(); });
            root.append(button);
        }
        if (!events.length) root.textContent = "No emergency events from linked patients.";
        if (accountRoot && String(currentUser?.role).toUpperCase() === "CAREGIVER") {
            accountRoot.replaceChildren();
            const active = events.filter(item => item.status === "ACTIVE");
            const selected = active.find(event => event.id === caregiverAccountSelectedEventId) || active[0];
            caregiverAccountSelectedEventId = selected?.id || null;
            if (active.length > 1) for (const event of active) {
                const button = document.createElement("button"); button.type = "button"; button.className = "secondary-btn";
                button.textContent = `${event.patientName} · ${new Date(event.createdAt).toLocaleString()}`;
                button.setAttribute("aria-pressed", String(event.id === selected.id));
                button.addEventListener("click", () => { caregiverAccountSelectedEventId = event.id; void loadCaregiverEmergencyEvents(); }); accountRoot.append(button);
            }
            if (!active.length) accountRoot.textContent = "No active patient emergencies.";
            const detail = emergencyEl("caregiver-account-emergency-detail"); detail.hidden = !active.length;
            if (selected) {
                const { event } = await emergencyApi(`events/${selected.id}`);
                if (currentUser?.id !== ownerId || caregiverAccountSelectedEventId !== selected.id) return;
                await renderCaregiverAccountLocation(event);
            } else {
                emergencyEl("caregiver-account-emergency-directions").hidden = true;
                caregiverAccountMarker?.remove(); caregiverAccountMarker = null;
            }
        }
    } catch (error) {
        root.textContent = error.message;
        accountRoot?.replaceChildren();
        if (accountRoot) accountRoot.textContent = "Patient emergencies are unavailable. Please try again.";
        emergencyEl("caregiver-account-emergency-detail").hidden = true;
        emergencyEl("caregiver-account-emergency-directions").hidden = true;
        caregiverAccountMarker?.remove(); caregiverAccountMarker = null;
        caregiverAccountSelectedEventId = null;
    }
}
async function renderCaregiverAccountLocation(event) {
    const detail = emergencyEl("caregiver-account-emergency-detail");
    const status = emergencyEl("caregiver-account-emergency-status");
    const directions = emergencyEl("caregiver-account-emergency-directions");
    const hasPoint = event.locationSharingActive && event.latitude != null && event.longitude != null && Number.isFinite(Number(event.latitude)) && Number.isFinite(Number(event.longitude));
    detail.hidden = false;
    status.textContent = `${event.patientName} · ${emergencyLocationLabel(event)}. Location refreshes while this account page is open.`;
    directions.hidden = !hasPoint;
    if (!hasPoint) { caregiverAccountMarker?.remove(); caregiverAccountMarker = null; return; }
    const latitude = Number(event.latitude), longitude = Number(event.longitude);
    directions.href = `https://www.google.com/maps/dir/?api=1&destination=${latitude},${longitude}`;
    try {
        const leaflet = await ensureLeaflet();
        if (!caregiverAccountMap) { caregiverAccountMap = leaflet.map("caregiver-account-emergency-map").setView([latitude, longitude], 14);
            leaflet.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { attribution: "© OpenStreetMap contributors" }).addTo(caregiverAccountMap); }
        if (!caregiverAccountMarker) caregiverAccountMarker = leaflet.marker([latitude, longitude]).addTo(caregiverAccountMap);
        else caregiverAccountMarker.setLatLng([latitude, longitude]);
        caregiverAccountMap.setView([latitude, longitude]); caregiverAccountMap.invalidateSize();
    } catch { status.textContent += " Open directions if the map cannot load."; }
}
async function loadPatientEmergencyEvents() {
    const root = emergencyEl("emergency-patient-events");
    try {
        const { events } = await emergencyApi("events");
        root.replaceChildren();
        for (const event of events.filter(item => item.status === "ACTIVE").slice(0, 3)) {
            const button = document.createElement("button"); button.type = "button";
            button.textContent = `View active emergency from ${new Date(event.createdAt).toLocaleString()}`;
            button.addEventListener("click", () => { activeEmergencyId = event.id; void refreshEmergencyEvent(); });
            root.append(button);
        }
    } catch (error) { root.textContent = error.message; }
}
function syncCaregiverEmergencyChat(event) {
    const panel = emergencyEl("emergency-chat-panel");
    const patientId = Number(event?.patientId);
    const active = currentUser?.role?.toUpperCase() === "CAREGIVER" && event?.status === "ACTIVE" && Number.isSafeInteger(patientId) && patientId > 0;
    if (!active) {
        panel.hidden = true;
        caregiverChatEventId = null;
        caregiverChatTargetPatientId = null;
        caregiverChatSelectedId = null;
        caregiverChatMessages = [];
        caregiverChatThreads = [];
        caregiverChatNode("caregiver-chat-messages")?.replaceChildren();
        return;
    }
    if (caregiverChatOwnerId !== currentUser.id) caregiverChatReset();
    const changed = caregiverChatEventId !== event.id || caregiverChatTargetPatientId !== patientId;
    if (changed) {
        caregiverChatEventId = event.id;
        caregiverChatTargetPatientId = patientId;
        caregiverChatSelectedId = null;
        caregiverChatMessages = [];
        caregiverChatHasOlder = false;
        caregiverChatPending = null;
        caregiverChatThreads = [];
        caregiverChatNode("caregiver-chat-messages")?.replaceChildren();
        caregiverChatNode("caregiver-chat-peer").textContent = "Loading conversation…";
        caregiverChatNode("caregiver-chat-form").hidden = true;
    }
    panel.hidden = false;
    if (changed) void loadCaregiverChat(true);
}
async function renderCaregiverEmergencyEvent(event) {
    syncCaregiverEmergencyChat(event);
    emergencyEl("emergency-caregiver-detail").hidden = false;
    emergencyStatus("emergency-caregiver-summary", `${event.patientName} · ${event.status === "ACTIVE" ? "Active emergency" : "Emergency ended"} · ${new Date(event.createdAt).toLocaleString()}.`);
    emergencyEl("emergency-caregiver-detail").dataset.patientId = String(event.patientId);
    const ownResponse = (event.delivery || []).find(row => Number(row.caregiverId) === Number(currentUser?.id))?.responseStatus;
    emergencyEl("emergency-acknowledge").disabled = event.status !== "ACTIVE" || ownResponse === "ACKNOWLEDGED" || ownResponse === "RESPONDING";
    emergencyEl("emergency-responding").disabled = event.status !== "ACTIVE" || ownResponse === "RESPONDING";
    emergencyStatus("emergency-caregiver-action-status", ownResponse === "RESPONDING" ? "You are responding." : ownResponse === "ACKNOWLEDGED" ? "You acknowledged this emergency." : "");
    const phone = String(event.patientPhone || "").replace(/[^+\d]/g, "");
    const call = emergencyEl("emergency-call-patient"); call.hidden = !phone; if (phone) call.href = `tel:${phone}`; call.textContent = "Call patient";
    const hasPoint = Number.isFinite(Number(event.latitude)) && Number.isFinite(Number(event.longitude)) && event.latitude !== null && event.longitude !== null;
    emergencyStatus("emergency-caregiver-location", `${emergencyLocationLabel(event)}.${event.locationNote ? ` Patient's location description: ${event.locationNote}.` : ""} Browser updates may stop when the patient's tab closes.`);
    const directions = emergencyEl("emergency-caregiver-directions"); directions.hidden = !hasPoint;
    if (hasPoint) {
        const latitude = Number(event.latitude), longitude = Number(event.longitude);
        directions.href = `https://www.google.com/maps/dir/?api=1&destination=${latitude},${longitude}`;
        directions.textContent = "Open directions";
        try {
            const leaflet = await ensureLeaflet();
            if (!emergencyMap) { emergencyMap = leaflet.map("emergency-caregiver-map").setView([latitude, longitude], 14);
                leaflet.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { attribution: "© OpenStreetMap contributors" }).addTo(emergencyMap); }
            if (!emergencyMarker) emergencyMarker = leaflet.marker([latitude, longitude]).addTo(emergencyMap);
            else emergencyMarker.setLatLng([latitude, longitude]);
            emergencyMap.setView([latitude, longitude]); emergencyMap.invalidateSize();
        } catch { emergencyStatus("emergency-caregiver-location", "Location is available. Use directions if the map cannot load."); }
        void discoverEmergencyHospitals({ latitude, longitude });
    } else { if (emergencyMarker) { emergencyMarker.remove(); emergencyMarker = null; } }
    emergencyStatus("emergency-caregiver-profile", event.medicalProfile ? `Patient-entered emergency profile: allergies ${event.medicalProfile.allergies || "not provided"}; essential medicines ${event.medicalProfile.medications || "not provided"}; conditions ${event.medicalProfile.conditions || "not provided"}; blood group ${event.medicalProfile.bloodGroup || "not provided"}; notes ${event.medicalProfile.notes || "not provided"}.` : "No emergency medical profile was shared.");
}
async function loadEmergencyProfile() {
    try {
        const { profile } = await emergencyApi("profile");
        for (const [field, value] of Object.entries({ allergies: profile?.allergies, medications: profile?.medications, conditions: profile?.conditions, blood: profile?.bloodGroup, notes: profile?.notes })) emergencyEl(`emergency-profile-${field}`).value = value || "";
        emergencyEl("emergency-profile-share").checked = Number(profile?.shareWithCaregivers) === 1;
    } catch (error) { emergencyStatus("emergency-profile-status", error.message); }
}

document.addEventListener("DOMContentLoaded", () => {
    emergencyEl("caregiver-emergency-popup-open")?.addEventListener("click", () => {
        const eventId = caregiverDashboardEmergencyEvent?.id;
        if (!eventId) return;
        dismissCaregiverDashboardEmergency();
        void openEmergencyHelp(eventId);
    });
    emergencyEl("caregiver-emergency-popup-dismiss")?.addEventListener("click", dismissCaregiverDashboardEmergency);
    setInterval(() => { void refreshCaregiverDashboardEmergency(); }, 5000);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void refreshCaregiverDashboardEmergency(); });
    navigator.serviceWorker?.addEventListener("message", event => {
        if (event.data?.type === "dosebuddy-emergency" && /^[0-9a-f-]{36}$/i.test(event.data.eventId || ""))
            void refreshCaregiverDashboardEmergency();
    });
    setInterval(() => { void resumeEmergencyForeground(); }, 30000);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void resumeEmergencyForeground(); });
    document.querySelectorAll("[data-emergency-open]").forEach(button => button.addEventListener("click", () => void openEmergencyHelp(null, true)));
    emergencyEl("open-emergency-profile")?.addEventListener("click", async () => {
        emergencyEl("emergency-profile-editor").open = true;
        await loadEmergencyProfile();
        emergencyEl("emergency-profile-allergies")?.focus();
    });
    emergencyEl("emergency-profile-editor")?.addEventListener("toggle", event => { if (event.target.open) void loadEmergencyProfile(); });
    emergencyEl("emergency-help-close")?.addEventListener("click", closeEmergencyHelp);
    emergencyEl("emergency-help")?.addEventListener("keydown", event => {
        if (event.key === "Escape") { closeEmergencyHelp(); return; }
        if (event.key !== "Tab") return;
        const items = [...emergencyEl("emergency-help").querySelectorAll('button,a[href],input,select,textarea,summary')]
            .filter(item => !item.disabled && item.getClientRects().length);
        if (!items.length) return;
        if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1).focus(); }
        else if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0].focus(); }
    });
    emergencyEl("emergency-hospital-fallback")?.addEventListener("click", () => { closeEmergencyHelp(); switchView("resources-view"); emergencyEl("hospital-query")?.focus(); });
    emergencyEl("emergency-stop-sharing")?.addEventListener("click", async () => { if (!activeEmergencyId) return; stopEmergencyLocationWatch();
        try { await emergencyApi(`events/${activeEmergencyId}/stop-sharing`, "POST", {}); emergencyPendingPosition = null; await refreshEmergencyEvent(); }
        catch (error) { emergencyStatus("emergency-location-status", error.message); } });
    emergencyEl("emergency-resolve")?.addEventListener("click", async () => { if (!activeEmergencyId) return; stopEmergencyLocationWatch();
        try { await emergencyApi(`events/${activeEmergencyId}/resolve`, "POST", {}); await refreshEmergencyEvent(); emergencyPendingPosition = null; emergencyRequestId = null; activeEmergencyId = null; await loadPatientEmergencyEvents(); }
        catch (error) { emergencyStatus("emergency-alert-status", error.message); } });
    for (const [id, status] of [["emergency-acknowledge", "ACKNOWLEDGED"], ["emergency-responding", "RESPONDING"]])
        emergencyEl(id)?.addEventListener("click", async () => { if (!activeEmergencyId) return;
            const button = emergencyEl(id); button.disabled = true;
            emergencyStatus("emergency-caregiver-action-status", "Saving your response…");
            try { const result = await emergencyApi(`events/${activeEmergencyId}/respond`, "POST", { status });
                if (!result.updated) throw new Error("This emergency is no longer available.");
                await refreshEmergencyEvent();
            } catch (error) { emergencyStatus("emergency-caregiver-action-status", error.message); button.disabled = false; } });
    emergencyEl("emergency-profile-save")?.addEventListener("click", async () => {
        const body = Object.fromEntries(["allergies", "medications", "conditions", "blood", "notes"].map(key => [key === "blood" ? "bloodGroup" : key, emergencyEl(`emergency-profile-${key}`).value.trim()]));
        body.shareWithCaregivers = emergencyEl("emergency-profile-share").checked;
        try { await emergencyApi("profile", "PUT", body); emergencyStatus("emergency-profile-status", "Emergency profile saved."); }
        catch (error) { emergencyStatus("emergency-profile-status", error.message); }
    });
    const linkedEvent = new URLSearchParams(location.search).get("emergency");
    if (/^[0-9a-f-]{36}$/i.test(linkedEvent || "")) {
        const openWhenSignedIn = () => { if (currentUser) { clearInterval(waitForSession); void openEmergencyHelp(linkedEvent); } };
        const waitForSession = setInterval(openWhenSignedIn, 1000); openWhenSignedIn();
        setTimeout(() => clearInterval(waitForSession), 30000);
    }
});

function addRetryButton(failedMessage) {
    const chatMessages = document.getElementById("ai-chat-messages");
    if (!chatMessages) return;
    const retryWrap = document.createElement("div");
    retryWrap.className = "ai-retry-wrap";
    retryWrap.style.cssText = "display:flex;justify-content:flex-start;margin:-8px 0 12px 12px;";
    retryWrap.innerHTML = `
        <button type="button" class="secondary-btn ai-retry-btn" style="font-size:0.8rem;padding:4px 10px;display:inline-flex;align-items:center;gap:4px;">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="13" height="13">
                <path stroke-linecap="round" stroke-linejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99"/>
            </svg>
            Retry
        </button>
    `;
    const btn = retryWrap.querySelector("button");
    btn?.addEventListener("click", () => {
        retryWrap.remove();
        if (Array.isArray(aiConversationState.history) && aiConversationState.history.length > 0) {
            const last = aiConversationState.history[aiConversationState.history.length - 1];
            if (last && last.role === "user" && last.content === failedMessage) {
                aiConversationState.history.pop();
            }
        }
        sendChatMessage(failedMessage);
    });
    chatMessages.appendChild(retryWrap);
    scrollChatToBottom(chatMessages);
}

function openPastChatsModal() {
    openModal("past-chats-modal");
    loadPastConversationsList();
}

function closePastChatsModal() {
    closeModal("past-chats-modal");
}

let _conversationPendingDelete = null;
let _isDeletingConversation = false;

function openDeleteConversationDialog(conv) {
    if (!conv || !conv.id) return;
    _conversationPendingDelete = conv;
    _isDeletingConversation = false;

    const promptEl = document.getElementById("delete-conv-prompt-text");
    if (promptEl) {
        const titleSafe = conv.title ? `"${conv.title}"` : "this conversation";
        promptEl.textContent = `Are you sure you want to delete ${titleSafe}? All messages in this conversation will be permanently removed.`;
    }

    const confirmBtn = document.getElementById("confirm-delete-conv-btn");
    const cancelBtn = document.getElementById("cancel-delete-conv-btn");
    const closeBtn = document.getElementById("close-delete-conv-btn");

    if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = "Delete";
    }
    if (cancelBtn) cancelBtn.disabled = false;
    if (closeBtn) closeBtn.disabled = false;

    openModal("modal-delete-conversation");
}

function closeDeleteConversationDialog() {
    if (_isDeletingConversation) return;
    _conversationPendingDelete = null;
    closeModal("modal-delete-conversation");
}

async function confirmDeleteConversation() {
    if (!_conversationPendingDelete || _isDeletingConversation) return;

    const convToDelete = _conversationPendingDelete;
    const convId = convToDelete.id;
    _isDeletingConversation = true;

    const confirmBtn = document.getElementById("confirm-delete-conv-btn");
    const cancelBtn = document.getElementById("cancel-delete-conv-btn");
    const closeBtn = document.getElementById("close-delete-conv-btn");

    if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = "Deleting...";
    }
    if (cancelBtn) cancelBtn.disabled = true;
    if (closeBtn) closeBtn.disabled = true;

    // 1. Immediately remove from local storage & tombstone
    removeLocalConversation(convId);

    // 2. Snappy DOM update: immediately remove card from modal list
    const selector = (window.CSS && typeof CSS.escape === "function")
        ? `.past-chat-item[data-id="${CSS.escape(convId)}"]`
        : null;
    const itemEl = selector
        ? document.querySelector(selector)
        : Array.from(document.querySelectorAll("#past-chats-list .past-chat-item")).find(el => el.getAttribute("data-id") === convId);

    if (itemEl) {
        itemEl.remove();
    }

    const remainingItems = document.querySelectorAll("#past-chats-list .past-chat-item");
    if (remainingItems.length === 0) {
        renderPastChatsList([]);
    }

    // 3. Persistent backend deletion
    let deleteSucceeded = true;
    try {
        const resp = await authFetch(`${API_BASE}/ai/conversations/${encodeURIComponent(convId)}`, {
            method: "DELETE"
        });
        if (!resp.ok && resp.status !== 404) {
            deleteSucceeded = false;
            console.warn(`[AI Chat] Server returned ${resp.status} on delete conversation`);
        }
    } catch (err) {
        console.warn("[AI Chat] Network error on delete conversation:", err);
    } finally {
        _isDeletingConversation = false;
        _conversationPendingDelete = null;
        if (cancelBtn) cancelBtn.disabled = false;
        if (closeBtn) closeBtn.disabled = false;
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.textContent = "Delete";
        }
        closeModal("modal-delete-conversation");
    }

    if (deleteSucceeded) {
        showToast("Conversation deleted", "info", 2500);
    } else {
        showToast("Conversation deleted locally", "warning", 3000);
    }
}

async function loadPastConversationsList() {
    const listEl = document.getElementById("past-chats-list");
    if (!listEl) return;

    const deletedIds = getDeletedConversationIds();

    // Ensure currently active conversation is registered in local index if not deleted
    if (aiConversationState.conversationId || (Array.isArray(aiConversationState.history) && aiConversationState.history.length > 0)) {
        if (!deletedIds.has(aiConversationState.conversationId)) {
            saveAiConversationLocally();
        }
    } else {
        try {
            const savedRaw = localStorage.getItem(getAiStorageKey());
            if (savedRaw) {
                const parsed = JSON.parse(savedRaw);
                if (parsed?.conversationId && !deletedIds.has(parsed.conversationId) && Array.isArray(parsed.history) && parsed.history.length > 0) {
                    const firstUser = parsed.history.find(h => h.role === "user");
                    const title = deriveConversationTitle(firstUser?.content, parsed.state?.activeTopic || parsed.state?.lastMedicineName);
                    updateLocalConversationIndex(parsed.conversationId, {
                        title,
                        active_topic: parsed.state?.activeTopic || parsed.state?.lastMedicineName || null,
                        message_count: parsed.history.length
                    });
                } else if (parsed?.conversationId && deletedIds.has(parsed.conversationId)) {
                    localStorage.removeItem(getAiStorageKey());
                }
            }
        } catch {}
    }

    // Immediately render local cached conversations so the cream modal shows chats instantly
    const cached = getLocalConversationIndex();
    if (Array.isArray(cached) && cached.length > 0) {
        renderPastChatsList(cached);
    } else {
        listEl.innerHTML = '<p style="color:var(--text-muted);text-align:center;padding:24px 0;">Loading past conversations...</p>';
    }

    try {
        const resp = await authFetch(`${API_BASE}/ai/conversations`, {
            method: "GET",
            headers: { "Content-Type": "application/json" }
        });
        if (resp.ok) {
            const data = await resp.json();
            const rawServerConvs = Array.isArray(data.conversations) ? data.conversations : [];
            const freshDeletedIds = getDeletedConversationIds();
            const serverConvs = rawServerConvs.filter(c => c && c.id && !freshDeletedIds.has(c.id));
            const serverIds = new Set(serverConvs.map(c => c.id));
            const localOnly = (cached || []).filter(c => c && c.id && !serverIds.has(c.id) && !freshDeletedIds.has(c.id));
            const merged = [...serverConvs, ...localOnly];
            saveLocalConversationIndex(merged);
            renderPastChatsList(merged);
            return;
        }
    } catch (err) {
        console.warn("Failed to fetch past conversations from server, retaining local cache:", err);
    }

    if (!cached || cached.length === 0) {
        renderPastChatsList([]);
    }
}

function renderPastChatsList(conversations) {
    const listEl = document.getElementById("past-chats-list");
    if (!listEl) return;

    if (!Array.isArray(conversations) || conversations.length === 0) {
        listEl.innerHTML = `
            <div style="text-align:center;padding:36px 16px;color:var(--text-muted);">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" width="38" height="38" style="margin-bottom:10px;opacity:0.6;">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z"/>
                </svg>
                <p style="margin:0;font-size:0.95rem;font-weight:600;color:var(--text-primary);">No past conversations found</p>
                <p style="margin:4px 0 0;font-size:0.8125rem;">Your chat history with Health Assistant will appear here.</p>
            </div>
        `;
        return;
    }

    listEl.innerHTML = "";
    conversations.forEach(conv => {
        const item = document.createElement("div");
        const isActive = (conv.id === aiConversationState.conversationId);
        item.className = `past-chat-item ${isActive ? "active-chat" : ""}`;
        item.setAttribute("data-id", conv.id);

        const dateStr = conv.updated_at
            ? new Date(conv.updated_at).toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
            : "Recent";
        const topicHtml = conv.active_topic
            ? `<span class="ai-conv-topic-badge">${escapeHtml(conv.active_topic)}</span>`
            : "";

        item.innerHTML = `
            <div style="flex:1;min-width:0;margin-right:10px;">
                <div style="display:flex;align-items:center;margin-bottom:4px;">
                    <span style="font-weight:600;font-size:0.925rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text-primary);">${escapeHtml(conv.title || "Conversation")}</span>
                    ${topicHtml}
                </div>
                <div style="font-size:0.775rem;color:var(--text-muted);display:flex;gap:10px;">
                    <span>${dateStr}</span>
                    <span>${conv.message_count ? `${conv.message_count} messages` : ""}</span>
                </div>
            </div>
            <button type="button" class="delete-chat-btn" data-id="${escapeHtml(conv.id)}" title="Delete conversation" aria-label="Delete conversation">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.8" stroke="currentColor" width="16" height="16">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0"/>
                </svg>
            </button>
        `;

        item.addEventListener("click", (e) => {
            if (e.target.closest(".delete-chat-btn")) return;
            switchConversation(conv.id);
        });

        const delBtn = item.querySelector(".delete-chat-btn");
        delBtn?.addEventListener("click", (e) => {
            e.stopPropagation();
            e.preventDefault();
            openDeleteConversationDialog(conv);
        });

        listEl.appendChild(item);
    });
}

async function switchConversation(conversationId) {
    if (!conversationId) return;
    if (conversationId === aiConversationState.conversationId) {
        closePastChatsModal();
        const chatInput = document.getElementById("ai-chat-input");
        if (chatInput) chatInput.focus();
        return;
    }
    const generation = ++aiConversationGeneration;
    aiConversationState.isProcessing = false;
    try {
        closePastChatsModal();
        showChatThinking();

        let conv = null;
        try {
            const resp = await authFetch(`${API_BASE}/ai/conversations/${encodeURIComponent(conversationId)}`, {
                method: "GET"
            });
            if (resp.ok) {
                const data = await resp.json();
                conv = data.conversation;
            }
        } catch (fetchErr) {
            console.warn("Could not fetch conversation from server, checking local cache:", fetchErr);
        }

        let localHtml = "";
        if (generation !== aiConversationGeneration) return;
        if (!conv) {
            const localSaved = localStorage.getItem(getAiConversationDetailKey(conversationId));
            if (localSaved) {
                const parsed = JSON.parse(localSaved);
                conv = {
                    id: parsed.conversationId || conversationId,
                    active_topic: parsed.state?.activeTopic || parsed.state?.lastMedicineName,
                    summary: parsed.state?.summary,
                    messages: parsed.history || []
                };
                localHtml = parsed.html || "";
            }
        }

        if (!conv) {
            throw new Error("Conversation not found");
        }

        aiConversationState.conversationId = conv.id;
        aiConversationState.state = {
            lastMedicineName: conv.active_topic,
            activeTopic: conv.active_topic,
            summary: conv.summary
        };
        aiConversationState.history = (conv.messages || []).map(m => ({
            role: m.role,
            content: m.content
        }));

        const chatMessages = document.getElementById("ai-chat-messages");
        if (chatMessages) {
            chatMessages.innerHTML = "";
            if (localHtml) {
                chatMessages.innerHTML = localHtml;
                chatMessages.querySelectorAll(".ai-chat-thinking").forEach(node => node.remove());
            } else if (Array.isArray(conv.messages)) {
                conv.messages.forEach(m => {
                    addChatMessage(m.role, m.content);
                });
            }
            scrollChatToBottom(chatMessages, true);
        }

        saveAiConversationLocally();
        showToast("Conversation opened", "info", 2000);
    } catch (err) {
        console.error("Failed to load conversation details:", err);
        showToast("Could not load selected conversation", "error");
    } finally {
        if (generation === aiConversationGeneration) hideChatThinking();
    }
}

function addChatMessage(sender, content, messageType = "normal") {
    const chatMessages = document.getElementById("ai-chat-messages");
    const shouldAutoScroll = isChatNearBottom(chatMessages);

    const messageDiv = document.createElement("div");
    messageDiv.className = `ai-chat-message ai-chat-${sender} ${messageType !== "normal" ? `ai-message-${messageType}` : ""}`;

    // Assistant (non-error) messages may contain Markdown and are rendered through the
    // safe escape-then-format renderer. Error assistant messages and ALL user messages are
    // escaped so raw/user text is never interpreted as HTML or Markdown.
    const safeContent = (sender === "assistant" && messageType !== "error")
        ? renderMarkdown(content)
        : escapeHtml(content);

    if (sender === "assistant") {
        messageDiv.innerHTML = `
            <div class="ai-avatar">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"/>
                </svg>
            </div>
            <div class="ai-message-content"><div class="ai-message-text">${safeContent}</div></div>
        `;
    } else {
        messageDiv.innerHTML = `<div class="ai-message-content"><div class="ai-message-text">${safeContent}</div></div>`;
    }

    chatMessages.appendChild(messageDiv);
    scrollChatToBottom(shouldAutoScroll);
}

function isOtherOption(option) {
    // Detect options that should render as an inline text input rather than a plain button.
    // Matches: id === 'custom', isOther flag, type: 'other', or text starting with 'Other'
    // (case-insensitive). Does NOT match 'I'm not sure' or other non-custom options.
    if (!option || typeof option !== 'object') return false;
    if (option.isOther === true || option.type === 'other') return true;
    if (option.id === 'custom') return true;
    const text = option.text || '';
    return typeof text === 'string' && /^other\b/i.test(text);
}

function addQuestionOptions(data) {
    const chatMessages = document.getElementById("ai-chat-messages");
    if (!chatMessages || !Array.isArray(data.questions)) return;
    const shouldAutoScroll = isChatNearBottom(chatMessages);
    if (activeQuestionOptions?.isConnected) {
        activeQuestionOptions.querySelectorAll("button, input").forEach(control => { control.disabled = true; });
        activeQuestionOptions.setAttribute("aria-disabled", "true");
    }
    const optionsDiv = document.createElement("div");
    optionsDiv.className = "ai-question-options";
    activeQuestionOptions = optionsDiv;
    // Track whether a submit for this option set is in flight to prevent duplicates.
    let otherSubmitting = false;

    data.questions.forEach(option => {
        // Validate option properties before rendering
        if (!option || typeof option !== 'object') {
            console.warn("[DoseBuddy AI] Invalid choice data received.");
            return;
        }
        const optionText = option.text || option.id || 'Unknown option';
        const optionValue = option.value || option.text || option.id || 'unknown';
        if (!optionText || !optionValue) {
            console.warn("[DoseBuddy AI] Incomplete choice data received.");
            return;
        }

        if (isOtherOption(option)) {
            // Render as an inline row: label + text input + send button
            const row = document.createElement("div");
            row.className = "ai-other-option-row";
            row.setAttribute("role", "group");

            const label = document.createElement("label");
            label.className = "ai-other-option-label";
            label.textContent = "Other:";
            const suffix = Math.random().toString(36).slice(2, 8);
            const inputId = "ai-other-input-" + suffix;
            const labelId = "ai-other-label-" + suffix;
            label.id = labelId;
            label.setAttribute("for", inputId);

            const input = document.createElement("input");
            input.type = "text";
            input.id = inputId;
            input.className = "ai-other-option-input";
            input.placeholder = "Describe...";
            input.setAttribute("aria-label", "Custom answer");
            // font-size 16px set via CSS class to prevent iOS zoom

            const sendBtn = document.createElement("button");
            sendBtn.type = "button";
            sendBtn.className = "ai-other-option-send";
            sendBtn.setAttribute("aria-label", "Send custom answer");
            sendBtn.textContent = "Send";

            // aria-labelledby wires the group to the visible "Other:" label so
            // screen readers announce the group context ("Other:").
            row.setAttribute("aria-labelledby", labelId);

            const submitOther = async () => {
                const customText = input.value.trim();
                if (!customText) return;           // no empty/whitespace answers
                if (otherSubmitting || activeQuestionOptions !== optionsDiv) return;
                if (aiConversationState.isProcessing) return;
                otherSubmitting = true;
                sendBtn.disabled = true;
                input.disabled = true;
                input.value = "";
                // Show the user's actual typed answer in the conversation.
                addChatMessage("user", customText);
                optionsDiv.remove();
                activeQuestionOptions = null;
                try {
                    // Send the custom text (NOT the word "Other") to the AI.
                    const accepted = await sendOptionSelection(customText);
                    if (accepted) return;
                } catch (err) {
                    console.error("Custom option request failed:", err);
                }
                // The request failed. Restore the same current question for a retry.
                otherSubmitting = false;
                input.value = customText;
                input.disabled = false;
                sendBtn.disabled = false;
                activeQuestionOptions = optionsDiv;
                chatMessages.appendChild(optionsDiv);
            };

            input.addEventListener("input", () => {
                sendBtn.disabled = !input.value.trim() || otherSubmitting || aiConversationState.isProcessing;
            });
            sendBtn.disabled = true;

            input.addEventListener("keydown", function(e) {
                if (e.key === "Enter") {
                    e.preventDefault(); // prevent accidental page/form submission
                    submitOther();
                }
            });

            sendBtn.addEventListener("click", submitOther);

            row.appendChild(label);
            row.appendChild(input);
            row.appendChild(sendBtn);
            optionsDiv.appendChild(row);
        } else {
            const button = document.createElement("button");
            button.className = "ai-option-btn";
            button.textContent = optionText;
            button.onclick = () => selectOption(optionValue, optionsDiv);
            optionsDiv.appendChild(button);
        }
    });
    chatMessages.appendChild(optionsDiv);
    scrollChatToBottom(shouldAutoScroll);
}

function selectOption(value, optionsContainer) {
    // Ignore a response from an older question or a duplicate click.
    if (optionsContainer !== activeQuestionOptions || aiConversationState.isProcessing) return;
    activeQuestionOptions = null;
    addChatMessage("user", value);
    optionsContainer.remove();
    void sendOptionSelection(value);
}

async function sendOptionSelection(value) {
    // Validate the value before sending
    if (!value || value === 'undefined' || value === 'null') {
        console.error("[DoseBuddy AI] Invalid choice value received.");
        addChatMessage("assistant", "There was an issue with your selection. Please try choosing an option again.", "error");
        return;
    }

    const requestGeneration = aiConversationGeneration;

    aiConversationState.isProcessing = true;
    updateSendButton();

    if (!Array.isArray(aiConversationState.history)) {
        aiConversationState.history = [];
    }
    aiConversationState.history.push({ role: "user", content: String(value) });
    if (aiConversationState.history.length > 20) {
        aiConversationState.history = aiConversationState.history.slice(-20);
    }

    if (!aiConversationState.conversationId) {
        aiConversationState.conversationId = "chat_" + Date.now() + "_" + Math.random().toString(36).substr(2, 9);
    }
    saveAiConversationLocally();

    // Show a thinking indicator while we wait for the assistant's reply
    showChatThinking();

    try {
        const immediateEmergency = await assessImmediateEmergency(String(value));
        if (requestGeneration !== aiConversationGeneration) return false;
        if (immediateEmergency) {
            const guidance = "This may be an emergency. Call emergency services now. Emergency Help is open with calling and caregiver options.";
            addChatMessage("assistant", guidance);
            aiConversationState.history.push({ role: "assistant", content: guidance });
            saveAiConversationLocally();
            if (document.getElementById("emergency-help")?.hidden !== false) void openEmergencyHelp(null, true);
            return true;
        }
        const response = await authFetch(`${API_BASE}/ai/chat`, {
            timeout: 30000,
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                message: String(value), // Ensure it's a string
                conversationId: aiConversationState.conversationId,
                conversationState: aiConversationState.state,
                history: aiConversationState.history,
                isOptionSelection: true
            })
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();
        if (requestGeneration !== aiConversationGeneration) return false;

        if (!data.success) {
            throw new Error(data.error || "Unknown error");
        }

        if (data.conversationId) {
            aiConversationState.conversationId = data.conversationId;
        }
        // Validate response data before using
        if (data.conversationState) {
            aiConversationState.state = data.conversationState;
        }
        if (data.message) {
            aiConversationState.history.push({ role: "assistant", content: data.message });
            if (aiConversationState.history.length > 20) {
                aiConversationState.history = aiConversationState.history.slice(-20);
            }
        }

        handleAiResponse(data);
        saveAiConversationLocally();
        return true;

    } catch (error) {
        if (requestGeneration !== aiConversationGeneration) return false;
        console.error("Option selection error:", error);
        hideChatThinking();

        let errorMessage = "I'm having trouble processing your selection. Please try again.";

        if (error.message.includes('HTTP 500')) {
            errorMessage = "There's a server issue processing your selection. Please try again or type your answer instead.";
        } else if (error.message.includes('Failed to fetch')) {
            errorMessage = "Connection issue. Please check your internet and try selecting the option again.";
        }

        addChatMessage("assistant", errorMessage, "error");
        return false;
    } finally {
        if (requestGeneration === aiConversationGeneration) {
            hideChatThinking();
            aiConversationState.isProcessing = false;
            updateSendButton();
        }
    }
}

// Thinking / typing indicator shown while an assistant reply is being generated.
// The markup is static and fully controlled here, so no user/AI content is injected.
function showChatThinking() {
    const chatMessages = document.getElementById("ai-chat-messages");
    if (!chatMessages) return;
    const shouldAutoScroll = isChatNearBottom(chatMessages);

    // Never show more than one indicator at a time.
    hideChatThinking();

    const thinkingDiv = document.createElement("div");
    thinkingDiv.className = "ai-chat-message ai-chat-assistant ai-chat-thinking";
    thinkingDiv.id = "ai-chat-thinking";
    thinkingDiv.setAttribute("aria-live", "polite");
    thinkingDiv.setAttribute("aria-label", "Assistant is typing");
    thinkingDiv.innerHTML = `
        <div class="ai-avatar">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"/>
            </svg>
        </div>
        <div class="ai-message-content">
            <div class="ai-typing-indicator">
                <span class="ai-typing-dot"></span>
                <span class="ai-typing-dot"></span>
                <span class="ai-typing-dot"></span>
            </div>
        </div>
    `;

    chatMessages.appendChild(thinkingDiv);
    scrollChatToBottom(shouldAutoScroll);
}

function hideChatThinking() {
    const thinkingDiv = document.getElementById("ai-chat-thinking");
    if (thinkingDiv) {
        thinkingDiv.remove();
    }
}

function updateSendButton() {
    const chatSend = document.getElementById("ai-chat-send");
    const chatInput = document.getElementById("ai-chat-input");

    if (chatSend && chatInput) {
        chatSend.disabled = !chatInput.value.trim() || aiConversationState.isProcessing;
    }
}

function isChatNearBottom(chatMessages) {
    if (!chatMessages) return false;
    return chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 120;
}

function scrollChatToBottom(shouldScroll) {
    const chatMessages = document.getElementById("ai-chat-messages");
    if (!chatMessages) return;
    // Callers that append content pass a pre-append snapshot. The fallback
    // keeps this helper safe for direct callers that do not have one.
    const nearBottom = chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 120;
    if (shouldScroll === false) return;
    if (nearBottom) {
        chatMessages.scrollTop = chatMessages.scrollHeight;
    } else if (shouldScroll) {
        chatMessages.scrollTop = chatMessages.scrollHeight;
    }
}

async function searchAiMedicineInfo() {
    const input = document.getElementById("ai-med-search-input");
    const resultBox = document.getElementById("ai-med-search-result");

    if (!input || !resultBox) return;

    const name = input.value.trim();
    if (!name) {
        resultBox.textContent = "Please enter a medicine name.";
        return;
    }

    if (!_aiLock()) {
        resultBox.textContent = "Another AI request is in progress. Please wait a moment.";
        return;
    }

    resultBox.textContent = "Thinking with AI...";

    try {
        // FIX: use authFetch so the JWT Authorization header is included.
        // Raw fetch() was sending the request without a token, causing the
        // backend to return 401 (Spring Security requires auth on all /api/**
        // endpoints except /api/auth/**), which the frontend displayed as
        // "Could not get information."
        const res = await authFetch(
            `${API_BASE}/medicine/ai-info?name=${encodeURIComponent(name)}&userId=${currentUser ? currentUser.id : ""}`
        );

        if (!res.ok) {
            resultBox.textContent = "Could not get information. Try again.";
            return;
        }

        const text = await res.text();
        resultBox.innerHTML = formatMedicineResponse(text);
    } catch (err) {
        console.error(err);
        resultBox.textContent = "Error connecting to server.";
    } finally {
        _aiUnlock();
    }
}

async function searchAiMedicineInfoView() {
    const input = document.getElementById("ai-query-view");
    const resultBox = document.getElementById("ai-response-view");
    const submitBtn = document.getElementById("ai-submit-view");

    if (!input || !resultBox) return;

    const query = input.value.trim();
    if (!query) {
        showToast("Please enter a question about medicines", "warning");
        return;
    }

    if (!_aiLock()) {
        resultBox.style.display = "block";
        resultBox.textContent = "Another AI request is in progress. Please wait a moment.";
        return;
    }

    resultBox.style.display = "block";
    resultBox.textContent = "Thinking with AI...";
    setButtonLoading(submitBtn, true, "Processing...");

    try {
        // FIX: use authFetch so the JWT Authorization header is included.
        // Raw fetch() was sending the request without a token, causing 401
        // which the frontend displayed as "Could not get information."
        const res = await authFetch(
            `${API_BASE}/medicine/ai-info?name=${encodeURIComponent(query)}&userId=${currentUser ? currentUser.id : ""}`
        );

        if (!res.ok) {
            resultBox.textContent = "Could not get information. Please try again.";
            return;
        }

        const text = await res.text();
        resultBox.innerHTML = formatMedicineResponse(text);
    } catch (err) {
        console.error(err);
        resultBox.textContent = "Error connecting to server.";
    } finally {
        setButtonLoading(submitBtn, false, "Ask AI");
        _aiUnlock();
    }
}

async function checkSymptomsView() {
    const input = document.getElementById("symptom-query-view");
    const resultBox = document.getElementById("symptom-response-view");
    const submitBtn = document.getElementById("symptom-submit-view");

    if (!input || !resultBox) return;

    const symptoms = input.value.trim();
    if (!symptoms) {
        showToast("Please describe your symptoms", "warning");
        return;
    }

    if (!_aiLock()) {
        resultBox.style.display = "block";
        resultBox.textContent = "Another AI request is in progress. Please wait a moment.";
        return;
    }

    resultBox.style.display = "block";
    resultBox.textContent = "Analyzing symptoms with AI...";
    setButtonLoading(submitBtn, true, "Analyzing...");

    try {
        const res = await authFetch(`${API_BASE}/medicine/symptom-check`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ symptoms: symptoms })
        });

        if (!res.ok) {
            resultBox.textContent = "Could not analyze symptoms. Please try again.";
            return;
        }

        const text = await res.text();
        resultBox.innerHTML = formatAiText(text);
    } catch (err) {
        console.error(err);
        resultBox.textContent = "Server error. Please try again.";
    } finally {
        setButtonLoading(submitBtn, false, "Check Symptoms");
        _aiUnlock();
    }
}

document.addEventListener("click", async function(e){

    if(e.target && e.target.id === "symptom-check-btn"){

        const input = document.getElementById("symptom-input");
        const result = document.getElementById("symptom-result");

        const symptoms = input.value.trim();

        if(!symptoms){
            result.textContent = "Please enter symptoms.";
            return;
        }

        if (!_aiLock()) {
            result.textContent = "Another AI request is in progress. Please wait a moment.";
            return;
        }

        result.textContent = "Analyzing symptoms with AI...";

        try{

            const res = await authFetch(`${API_BASE}/medicine/symptom-check`,{
                method:"POST",
                headers:{
                    "Content-Type":"application/json"
                },
                body: JSON.stringify({symptoms:symptoms})
            });

            if(!res.ok){
                result.textContent = "Could not analyze symptoms.";
                return;
            }

            const text = await res.text();

           result.innerHTML = formatAiText(text);

        }catch(err){
            console.error(err);
            result.textContent = "Server error.";
        } finally {
            _aiUnlock();
        }
    }

});

function setupBmiCalculator() {
    // Dashboard BMI calculator
    const calculateBtn = document.getElementById("calculate-bmi-btn");
    const heightInput = document.getElementById("bmi-height");
    const weightInput = document.getElementById("bmi-weight");

    if (calculateBtn) {
        calculateBtn.addEventListener("click", calculateBmi);
    }

    if (heightInput && weightInput) {
        heightInput.addEventListener("input", () => {
            if (heightInput.value && weightInput.value) {
                calculateBmiPreview();
            }
        });
        weightInput.addEventListener("input", () => {
            if (heightInput.value && weightInput.value) {
                calculateBmiPreview();
            }
        });
    }

    const calculateBtnView = document.getElementById("calculate-bmi-view-btn");
    const heightInputView = document.getElementById("bmi-height-view");
    const weightInputView = document.getElementById("bmi-weight-view");

    if (calculateBtnView) {
        calculateBtnView.addEventListener("click", calculateBmiView);
    }

    if (heightInputView && weightInputView) {
        heightInputView.addEventListener("input", () => {
            if (heightInputView.value && weightInputView.value) {
                calculateBmiPreviewView();
            }
        });
        weightInputView.addEventListener("input", () => {
            if (heightInputView.value && weightInputView.value) {
                calculateBmiPreviewView();
            }
        });
    }

    if (currentUser) {
        loadLatestBmi();
    }
}

function calculateBmiPreview() {
    const height = parseFloat(document.getElementById("bmi-height").value);
    const weight = parseFloat(document.getElementById("bmi-weight").value);

    if (!height || !weight || height <= 0 || weight <= 0) return;

    const heightInMeters = height / 100;
    const bmi = weight / (heightInMeters * heightInMeters);
    const bmiRounded = Math.round(bmi * 10) / 10;

    displayBmiResult({
        bmiValue: bmiRounded,
        bmiCategory: determineBmiCategory(bmiRounded),
        preview: true
    });
}

function calculateBmiPreviewView() {
    const height = parseFloat(document.getElementById("bmi-height-view").value);
    const weight = parseFloat(document.getElementById("bmi-weight-view").value);

    if (!height || !weight || height <= 0 || weight <= 0) return;

    const heightInMeters = height / 100;
    const bmi = weight / (heightInMeters * heightInMeters);
    const bmiRounded = Math.round(bmi * 10) / 10;

    displayBmiResultView({
        bmiValue: bmiRounded,
        bmiCategory: determineBmiCategory(bmiRounded),
        preview: true
    });
}

async function calculateBmi() {
    if (!currentUser) {
        showToast("Please login first", "error");
        return;
    }

    const heightInput = document.getElementById("bmi-height");
    const weightInput = document.getElementById("bmi-weight");
    const calculateBtn = document.getElementById("calculate-bmi-btn");

    const height = parseFloat(heightInput.value);
    const weight = parseFloat(weightInput.value);

    if (!height || !weight) {
        showToast("Please enter both height and weight", "warning");
        return;
    }

    if (height < 50 || height > 300) {
        showToast("Height must be between 50 and 300 cm", "warning");
        return;
    }

    if (weight < 20 || weight > 500) {
        showToast("Weight must be between 20 and 500 kg", "warning");
        return;
    }

    setButtonLoading(calculateBtn, true, "Calculating...");

    try {
        const response = await authFetch(`${API_BASE}/bmi/calculate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                userId: currentUser.id,
                height: height,
                weight: weight
            })
        });

        if (!response.ok) {
            const error = await response.json();
            showToast(error.message || "Failed to calculate BMI", "error");
            return;
        }

        const data = await response.json();
        displayBmiResult(data);
        displayHealthInsights(data);
        displayBmiResultView(data);
        displayHealthInsightsView(data);

        invalidateDataCache("/bmi/", "/activities/");
        _jsonCache.set(`${API_BASE}/bmi/latest/${currentUser.id}`, { data, at: Date.now() });

        showToast("BMI calculated successfully!", "success");
        try { await refreshActivityFeed(); } catch(e) {}

        const bmiVal = data.bmiValue ? data.bmiValue.toFixed(1) : "?";
        const bmiCat = data.bmiCategory || "";

    } catch (error) {
        console.error("BMI calculation error:", error);
        showToast("Failed to calculate BMI", "error");
    } finally {
        setButtonLoading(calculateBtn, false, "Calculate BMI");
    }
}

async function calculateBmiView() {
    if (!currentUser) {
        showToast("Please login first", "error");
        return;
    }

    const heightInput = document.getElementById("bmi-height-view");
    const weightInput = document.getElementById("bmi-weight-view");
    const calculateBtn = document.getElementById("calculate-bmi-view-btn");

    const height = parseFloat(heightInput.value);
    const weight = parseFloat(weightInput.value);


    if (!height || !weight) {
        showToast("Please enter both height and weight", "warning");
        return;
    }

    if (height < 50 || height > 300) {
        showToast("Height must be between 50 and 300 cm", "warning");
        return;
    }

    if (weight < 20 || weight > 500) {
        showToast("Weight must be between 20 and 500 kg", "warning");
        return;
    }

    setButtonLoading(calculateBtn, true, "Calculating...");

    try {
        const response = await authFetch(`${API_BASE}/bmi/calculate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                userId: currentUser.id,
                height: height,
                weight: weight
            })
        });

        if (!response.ok) {
            const error = await response.json();
            showToast(error.message || "Failed to calculate BMI", "error");
            return;
        }

        const data = await response.json();
        displayBmiResult(data);
        displayHealthInsights(data);
        displayBmiResultView(data);
        displayHealthInsightsView(data);

        invalidateDataCache("/bmi/", "/activities/");
        _jsonCache.set(`${API_BASE}/bmi/latest/${currentUser.id}`, { data, at: Date.now() });

        showToast("BMI calculated successfully!", "success");
        try { await refreshActivityFeed(); } catch(e) {}

    } catch (error) {
        console.error("BMI calculation error:", error);
        showToast("Failed to calculate BMI", "error");
    } finally {
        setButtonLoading(calculateBtn, false, "Calculate BMI");
    }
}

async function loadLatestBmi() {
    if (!currentUser) return;
    const accountId = currentUser.id;

    try {
        const data = await fetchJsonCached(`${API_BASE}/bmi/latest/${currentUser.id}`, 15000);
        if (currentUser?.id !== accountId) return;

        if (data) {
            const h = document.getElementById("bmi-height");
            const w = document.getElementById("bmi-weight");
            if (h && data.height) h.value = data.height;
            if (w && data.weight) w.value = data.weight;

            const hv = document.getElementById("bmi-height-view");
            const wv = document.getElementById("bmi-weight-view");
            if (hv && data.height) hv.value = data.height;
            if (wv && data.weight) wv.value = data.weight;

            displayBmiResult(data);
            displayHealthInsights(data);
            displayBmiResultView(data);
            displayHealthInsightsView(data);
        }
    } catch (error) {
    }
}

function displayBmiResult(data) {
    const resultSection = document.getElementById("bmi-result-section");
    const valueDisplay = document.getElementById("bmi-value-display");
    const statusBadge = document.getElementById("bmi-status-badge");
    const statusIcon = document.getElementById("bmi-status-icon");
    const statusText = document.getElementById("bmi-status-text");

    if (!resultSection) return;

    resultSection.style.display = "block";
    valueDisplay.textContent = data.bmiValue.toFixed(1);

    const category = data.bmiCategory || determineBmiCategory(data.bmiValue);
    const categoryInfo = getBmiCategoryInfo(category);

    statusBadge.className = "bmi-status-badge " + categoryInfo.className;
    if (statusIcon) statusIcon.innerHTML = categoryInfo.iconSvg;
    if (statusText) statusText.textContent = categoryInfo.label;
}

function displayBmiResultView(data) {
    const resultSection = document.getElementById("bmi-result-section-view");
    const valueDisplay = document.getElementById("bmi-value-display-view");
    const statusBadge = document.getElementById("bmi-status-badge-view");
    const statusIcon = document.getElementById("bmi-status-icon-view");
    const statusText = document.getElementById("bmi-status-text-view");

    if (!resultSection) return;

    resultSection.style.display = "block";
    valueDisplay.textContent = data.bmiValue.toFixed(1);

    const category = data.bmiCategory || determineBmiCategory(data.bmiValue);
    const categoryInfo = getBmiCategoryInfo(category);

    statusBadge.className = "bmi-status-badge " + categoryInfo.className;
    if (statusIcon) statusIcon.innerHTML = categoryInfo.iconSvg;
    if (statusText) statusText.textContent = categoryInfo.label;
}

function displayHealthInsights(data) {
    const emptyContent = document.querySelector(".health-insights-empty");
    const suggestionsSection = document.getElementById("health-suggestions-section");
    const healthList = document.getElementById("health-suggestions-list");
    const dietList = document.getElementById("diet-recommendations-list");

    if (!suggestionsSection) return;
    if (emptyContent) emptyContent.style.display = "none";
    suggestionsSection.style.display = "flex";

    if (healthList && data.healthSuggestions) {
        healthList.innerHTML = "";
        data.healthSuggestions.forEach(suggestion => {
            const li = document.createElement("li");
            li.textContent = suggestion;
            healthList.appendChild(li);
        });
    }

    if (dietList && data.dietRecommendations) {
        dietList.innerHTML = "";
        data.dietRecommendations.forEach(recommendation => {
            const li = document.createElement("li");
            li.textContent = recommendation;
            dietList.appendChild(li);
        });
    }
}

function displayHealthInsightsView(data) {
    const contentDiv = document.getElementById("health-insights-content-view");

    if (!contentDiv) return;

    let insightsHTML = '<div class="health-insights-results">';

    if (data.healthSuggestions && data.healthSuggestions.length > 0) {
        insightsHTML += '<div class="insight-section">';
        insightsHTML += '<h4 class="insight-section-title">Health Suggestions</h4>';
        insightsHTML += '<ul class="insight-list">';
        data.healthSuggestions.forEach(suggestion => {
            insightsHTML += `<li>${escapeHtml(suggestion)}</li>`;
        });
        insightsHTML += '</ul></div>';
    }

    if (data.dietRecommendations && data.dietRecommendations.length > 0) {
        insightsHTML += '<div class="insight-section">';
        insightsHTML += '<h4 class="insight-section-title">Diet Recommendations</h4>';
        insightsHTML += '<ul class="insight-list">';
        data.dietRecommendations.forEach(recommendation => {
            insightsHTML += `<li>${escapeHtml(recommendation)}</li>`;
        });
        insightsHTML += '</ul></div>';
    }

    insightsHTML += '</div>';

    contentDiv.innerHTML = insightsHTML;
}

function determineBmiCategory(bmi) {
    if (bmi < 18.5) return "UNDERWEIGHT";
    if (bmi < 25.0) return "NORMAL";
    if (bmi < 30.0) return "OVERWEIGHT";
    return "OBESE";
}

function getBmiCategoryInfo(category) {
    const categories = {
        "UNDERWEIGHT": {
            label: "Underweight (< 18.5)",
            iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="14" height="14" style="display:inline-block;vertical-align:middle;margin-right:4px;"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/></svg>`,
            className: "status-underweight"
        },
        "NORMAL": {
            label: "Healthy Weight (18.5 – 24.9)",
            iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="14" height="14" style="display:inline-block;vertical-align:middle;margin-right:4px;"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`,
            className: "status-normal"
        },
        "OVERWEIGHT": {
            label: "Overweight (25 – 29.9)",
            iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="14" height="14" style="display:inline-block;vertical-align:middle;margin-right:4px;"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/></svg>`,
            className: "status-overweight"
        },
        "OBESE": {
            label: "Obese (≥ 30)",
            iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="14" height="14" style="display:inline-block;vertical-align:middle;margin-right:4px;"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/></svg>`,
            className: "status-obese"
        }
    };

    return categories[category] || categories["NORMAL"];
}

function setupThemeFromStorage() {
    const stored = localStorage.getItem("theme");
    const initial = stored === "dark" ? "dark" : "light";
    if (currentUser && getRefreshToken()) {
        applyTheme(initial);
    } else {
        document.body.classList.remove("dark-mode");
    }
    const btnMenu = document.getElementById("menu-theme-toggle");
    const checkbox = document.getElementById("theme-toggle-checkbox");

    if (btnMenu) {
        btnMenu.addEventListener("click", () => {
            const next = document.body.classList.contains("dark-mode")
                ? "light"
                : "dark";
            applyTheme(next);
        });
    }

    if (checkbox) {
        checkbox.addEventListener("change", () => {
            const next = checkbox.checked ? "dark" : "light";
            applyTheme(next);
        });
    }

    updateThemeButtons();
}

function applyTheme(mode) {
    if (mode === "dark") {
        document.body.classList.add("dark-mode");
    } else {
        document.body.classList.remove("dark-mode");
    }
    localStorage.setItem("theme", mode);
    updateThemeButtons();
    updateChartColors(mode === "dark");
}

function updateChartColors(isDark) {
    // Charts are optional CDN assets; a blocked CDN must not stop app startup.
    if (typeof Chart === "undefined") return;
    const takenBg     = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,161,155,0.18)";
    const takenBorder = isDark ? "#e8e8e8"                : "#00A19B";
    const missedBg    = isDark ? "rgba(248,113,113,0.15)" : "rgba(220,38,38,0.15)";
    const missedBorder= isDark ? "#f87171"                : "#dc2626";
    const gridColor   = isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)";
    const tickColor   = isDark ? "#b3b3b3"                : "#6b6259";

    Chart.instances && Object.values(Chart.instances).forEach(chart => {
        if (!chart || !chart.data || !chart.data.datasets) return;
        chart.data.datasets.forEach(ds => {
            if (ds.label === "Taken") {
                ds.backgroundColor = takenBg;
                ds.borderColor     = takenBorder;
            } else if (ds.label === "Missed") {
                ds.backgroundColor = missedBg;
                ds.borderColor     = missedBorder;
            }
        });
        if (chart.options.scales) {
            ["x","y"].forEach(axis => {
                if (chart.options.scales[axis]) {
                    if (chart.options.scales[axis].grid)
                        chart.options.scales[axis].grid.color = gridColor;
                    if (chart.options.scales[axis].ticks)
                        chart.options.scales[axis].ticks.color = tickColor;
                }
            });
        }
        if (chart.options.plugins?.legend?.labels)
            chart.options.plugins.legend.labels.color = isDark ? "#a8a8a8" : "#4a4540";
        chart.update("none");
    });

    if (missedMiniChart) {
        const miniBarBg     = isDark ? "rgba(248,113,113,0.55)" : "rgba(220,38,38,0.45)";
        const miniBarBorder = isDark ? "#f87171" : "#dc2626";
        const miniGrid      = isDark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.05)";
        const miniTick      = isDark ? "#b3b3b3" : "#6b6259";
        missedMiniChart.data.datasets[0].backgroundColor = miniBarBg;
        missedMiniChart.data.datasets[0].borderColor = miniBarBorder;
        if (missedMiniChart.options.scales) {
            ["x","y"].forEach(axis => {
                if (missedMiniChart.options.scales[axis]) {
                    if (missedMiniChart.options.scales[axis].grid)
                        missedMiniChart.options.scales[axis].grid.color = miniGrid;
                    if (missedMiniChart.options.scales[axis].ticks)
                        missedMiniChart.options.scales[axis].ticks.color = miniTick;
                }
            });
        }
        missedMiniChart.update("none");
    }
}

function updateThemeButtons() {
    const btnMenu  = document.getElementById("menu-theme-toggle");
    const checkbox = document.getElementById("theme-toggle-checkbox");
    const text     = document.getElementById("theme-toggle-text");
    const isDark   = document.body.classList.contains("dark-mode");

    if (checkbox) checkbox.checked = isDark;
    if (text)     text.textContent = isDark ? "Light mode" : "Dark mode";

    if (btnMenu) {
        const label = btnMenu.querySelector(".sidebar-theme-label");
        const pill  = btnMenu.querySelector(".sidebar-theme-pill");
        if (label) label.textContent = isDark ? "Light Mode" : "Dark Mode";
        if (pill)  pill.classList.toggle("pill-on", isDark);
    }
}

function setupNotificationsUI(){
    const bell  = document.getElementById("notification-bell");
    const panel = document.getElementById("notification-panel");
    if (!bell || !panel) return;

    const setOpen = (open, restoreFocus = false) => {
        panel.classList.toggle("notif-panel-open", open);
        panel.setAttribute("aria-hidden", String(!open));
        panel.inert = !open;
        bell.setAttribute("aria-expanded", String(open));
        if (open) {
            renderNotificationPanel();
            syncMissedNotificationHistory().catch(err => console.warn("[Notif] Missed history sync failed:", err));
        }
        else if (restoreFocus) bell.focus();
    };

    bell.addEventListener("click", (e) => {
        e.stopPropagation();
        setOpen(!panel.classList.contains("notif-panel-open"));
    });

    document.addEventListener("click", (e) => {
        if (!panel.contains(e.target) && e.target !== bell) {
            setOpen(false);
        }
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && panel.classList.contains("notif-panel-open") &&
            !document.querySelector(".modal.modal-open")) setOpen(false, true);
    });
}

// Section config for Medicine Assistant structured response
const MED_SECTIONS = [
    { key: "MEDICINE OVERVIEW",       icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z"/></svg>`, label: "Medicine Overview"       },
    { key: "DOSAGE INFORMATION",      icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>`, label: "Dosage Information"      },
    { key: "COMMON USES",             icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`, label: "Common Uses"             },
    { key: "WARNINGS & PRECAUTIONS",  icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/></svg>`, label: "Warnings & Precautions" },
    { key: "SIDE EFFECTS",            icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"/></svg>`, label: "Side Effects"            },
    { key: "WHEN TO CONSULT A DOCTOR",icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M21 8.25c0-2.485-2.099-4.5-4.688-4.5-1.935 0-3.597 1.126-4.312 2.733-.715-1.607-2.377-2.733-4.313-2.733C5.1 3.75 3 5.765 3 8.25c0 7.22 9 12 9 12s9-4.78 9-12z"/></svg>`, label: "When to Consult a Doctor"},
];

// escapeHtml and renderMarkdown are imported from ./markdown.js (single source of truth,
// also used by tests). renderMarkdown escapes input before formatting so no raw HTML
// reaches the DOM.

function formatMedicineResponse(text) {
    if (!text) return "";
    return renderMarkdown(text);
}

function formatAiText(text) {
    if (!text) return "";
    return renderMarkdown(text);
}

function setupPrescriptionUpload() {
    const fileInput     = document.getElementById("prescription-file-input");
    const browseBtn     = document.getElementById("prescription-browse-btn");
    const dropZone      = document.getElementById("prescription-drop-zone");
    const filesListEl   = document.getElementById("prescription-files-list");
    const autofillBtn   = document.getElementById("prescription-autofill-btn");
    const errorEl       = document.getElementById("prescription-error");
    const infoEl        = document.getElementById("prescription-info");

    const reviewSection = null; // removed — now uses modal
    const countEl       = null; // removed — now uses #prx-modal-count
    const metaBar       = null; // removed — now uses #prx-modal-meta
    const medsListEl    = null; // removed — now uses #prx-modal-body
    const saveAllBtn    = null; // removed — now uses #prx-modal-add-btn
    const cancelBtn     = null; // removed — now uses #prx-modal-cancel-btn

    if (!fileInput || !browseBtn || !dropZone || !autofillBtn) {
        console.warn("[Prescription] Setup skipped — elements not found in DOM.");
        return;
    }

    // State: multiple uploaded files
    let uploadedFiles = [];
    let currentExtractedMeds = [];

    function formatFileSize(bytes) {
        if (!bytes || bytes <= 0) return "0 B";
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
        return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    }

    function clearAllUploadedFiles() {
        uploadedFiles = [];
        currentExtractedMeds = [];
        if (fileInput) fileInput.value = "";
        renderFileList();
        if (errorEl) errorEl.textContent = "";
        if (infoEl) {
            infoEl.textContent = "";
            infoEl.style.color = "";
        }
        // Close modal if open (defined later in this scope — safe optional call)
        if (typeof closePrescriptionModal === "function") closePrescriptionModal();
    }

    function removeFileById(fileId) {
        uploadedFiles = uploadedFiles.filter(f => f.id !== fileId);
        renderFileList();
        if (errorEl) errorEl.textContent = "";
        if (uploadedFiles.length === 0) {
            if (fileInput) fileInput.value = "";
            if (infoEl) {
                infoEl.textContent = "";
                infoEl.style.color = "";
            }
        } else {
            if (infoEl) {
                infoEl.textContent = `${uploadedFiles.length} file(s) selected`;
                infoEl.style.color = "var(--text-secondary)";
            }
        }
    }

    function renderFileList() {
        if (!filesListEl) return;
        if (uploadedFiles.length === 0) {
            filesListEl.style.display = "none";
            filesListEl.innerHTML = "";
            return;
        }

        filesListEl.style.display = "flex";
        filesListEl.innerHTML = uploadedFiles.map(f => {
            const thumbHtml = f.isImage && f.thumbUrl
                ? `<img src="${f.thumbUrl}" alt="Prescription thumbnail" class="upload-file-thumb" />`
                : `<div class="upload-file-doc-icon">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="20" height="20">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"/>
                    </svg>
                   </div>`;

            return `
                <div class="upload-file-card" data-id="${f.id}">
                    <div class="upload-file-left">
                        ${thumbHtml}
                        <div class="upload-file-meta">
                            <span class="upload-file-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
                            <span class="upload-file-size">${formatFileSize(f.size)}</span>
                        </div>
                    </div>
                    <button type="button" class="upload-file-remove-btn" data-id="${f.id}" title="Remove file" aria-label="Remove ${escapeHtml(f.name)}">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" width="14" height="14">
                            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/>
                        </svg>
                    </button>
                </div>
            `;
        }).join("");

        // Attach individual remove handlers
        filesListEl.querySelectorAll(".upload-file-remove-btn").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const id = btn.getAttribute("data-id");
                removeFileById(id);
            });
        });
    }

    browseBtn.addEventListener("click", () => fileInput.click());

    fileInput.addEventListener("change", () => {
        if (fileInput.files && fileInput.files.length > 0) {
            handleFilesSelect(Array.from(fileInput.files));
        }
    });

    dropZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        dropZone.classList.add("drag-over");
    });
    dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drag-over"));
    dropZone.addEventListener("drop", (e) => {
        e.preventDefault();
        dropZone.classList.remove("drag-over");
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            handleFilesSelect(Array.from(e.dataTransfer.files));
        }
    });

    async function handleFilesSelect(files) {
        if (!files || files.length === 0) return;
        errorEl.textContent = "";
        infoEl.textContent = "";
        infoEl.style.color = "";
        if (typeof closePrescriptionModal === "function") closePrescriptionModal();

        for (const file of files) {
            // Check for duplicate by name and size
            const alreadyExists = uploadedFiles.some(f => f.name === file.name && f.size === file.size);
            if (alreadyExists) continue;

            const isImage = file.type.startsWith("image/");
            const fileItem = {
                id: `prx_file_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
                file: file,
                name: file.name,
                size: file.size,
                type: file.type || "application/octet-stream",
                isImage: isImage,
                thumbUrl: null,
                preprocessedBase64: null
            };

            if (isImage) {
                try {
                    const res = await preprocessImageAutoOrient(file);
                    fileItem.preprocessedBase64 = res.base64;
                    fileItem.thumbUrl = res.base64;
                } catch (imgErr) {
                    console.warn("[Prescription] Image preprocessing fallback:", imgErr);
                    fileItem.thumbUrl = URL.createObjectURL(file);
                }
            }

            uploadedFiles.push(fileItem);
        }

        renderFileList();

        if (uploadedFiles.length > 0) {
            infoEl.textContent = `${uploadedFiles.length} file(s) attached and ready for AI extraction.`;
            infoEl.style.color = "var(--text-secondary)";
        }
    }

    /**
     * Reads EXIF orientation from a JPEG/HEIC file.
     * Returns 1–8 per EXIF spec, or 1 (no rotation) on failure.
     */
    function readExifOrientation(file) {
        return new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = (e) => {
                try {
                    const buf = e.target.result;
                    const view = new DataView(buf);
                    // Must start with JPEG SOI marker
                    if (view.getUint16(0) !== 0xFFD8) { resolve(1); return; }
                    let offset = 2;
                    while (offset < view.byteLength - 2) {
                        const marker = view.getUint16(offset);
                        offset += 2;
                        if (marker === 0xFFE1) { // APP1 (EXIF)
                            // Check for "Exif\0\0"
                            if (view.getUint32(offset + 2) !== 0x45786966 || view.getUint16(offset + 6) !== 0x0000) {
                                resolve(1); return;
                            }
                            const tiffStart = offset + 8;
                            const littleEndian = view.getUint16(tiffStart) === 0x4949;
                            const ifdOffset = view.getUint32(tiffStart + 4, littleEndian);
                            const ifdEntries = view.getUint16(tiffStart + ifdOffset, littleEndian);
                            for (let i = 0; i < ifdEntries; i++) {
                                const entryOffset = tiffStart + ifdOffset + 2 + i * 12;
                                if (view.getUint16(entryOffset, littleEndian) === 0x0112) {
                                    resolve(view.getUint16(entryOffset + 8, littleEndian));
                                    return;
                                }
                            }
                            resolve(1); return;
                        } else if ((marker & 0xFF00) !== 0xFF00) {
                            resolve(1); return;
                        } else {
                            offset += view.getUint16(offset);
                        }
                    }
                    resolve(1);
                } catch (ex) {
                    resolve(1);
                }
            };
            reader.onerror = () => resolve(1);
            // Only read first 128KB — EXIF is always at the start
            reader.readAsArrayBuffer(file.slice(0, 131072));
        });
    }

    /**
     * Automatic image orientation detection via EXIF + canvas rotation.
     * createImageBitmap with imageOrientation:"from-image" only applies
     * EXIF rotation visually in some browsers — it does NOT rotate the raw
     * pixel data drawn to canvas. We must read EXIF manually and apply the
     * correct canvas transform so Gemini receives an upright image.
     */
    function preprocessImageAutoOrient(file) {
        return new Promise(async (resolve) => {
            try {
                // Step 1: Read EXIF orientation
                const orientation = await readExifOrientation(file);

                // Step 2: Decode image to bitmap (no orientation correction here)
                const dataUrl = await new Promise((r) => {
                    const reader = new FileReader();
                    reader.onload = (e) => r(e.target.result);
                    reader.onerror = () => r(null);
                    reader.readAsDataURL(file);
                });
                if (!dataUrl) { resolve({ base64: null }); return; }

                const img = new Image();
                await new Promise((r) => {
                    img.onload = () => r(true);
                    img.onerror = () => r(false);
                    img.src = dataUrl;
                });

                const srcW = img.naturalWidth || img.width;
                const srcH = img.naturalHeight || img.height;
                if (!srcW || !srcH) { resolve({ base64: null }); return; }

                // Step 3: Determine output dimensions after rotation
                // EXIF orientations 5-8 swap width/height (90° or 270° rotation)
                const swapped = orientation >= 5;
                const maxDim = 2400;
                let drawW = srcW, drawH = srcH;
                if (srcW > maxDim || srcH > maxDim) {
                    if (srcW > srcH) { drawH = Math.round(srcH * maxDim / srcW); drawW = maxDim; }
                    else             { drawW = Math.round(srcW * maxDim / srcH); drawH = maxDim; }
                }
                const canvasW = swapped ? drawH : drawW;
                const canvasH = swapped ? drawW : drawH;

                const canvas = document.createElement("canvas");
                canvas.width  = canvasW;
                canvas.height = canvasH;
                const ctx = canvas.getContext("2d", { willReadFrequently: true });
                if (!ctx) { resolve({ base64: null }); return; }

                // Step 4: Apply EXIF rotation transform before drawing
                ctx.save();
                // Transform matrix per EXIF orientation spec
                switch (orientation) {
                    case 2: ctx.transform(-1,  0,  0,  1, canvasW,      0); break;
                    case 3: ctx.transform(-1,  0,  0, -1, canvasW, canvasH); break;
                    case 4: ctx.transform( 1,  0,  0, -1,       0, canvasH); break;
                    case 5: ctx.transform( 0,  1,  1,  0,       0,       0); break;
                    case 6: ctx.transform( 0,  1, -1,  0, canvasH,       0); break;
                    case 7: ctx.transform( 0, -1, -1,  0, canvasH, canvasW); break;
                    case 8: ctx.transform( 0, -1,  1,  0,       0, canvasW); break;
                    default: break; // orientation 1 — no transform needed
                }
                ctx.drawImage(img, 0, 0, drawW, drawH);
                ctx.restore();

                // Step 5: Adaptive contrast enhancement for OCR readability
                // Only apply if the image has low contrast (e.g. faded/dim scans)
                try {
                    const imgData = ctx.getImageData(0, 0, canvasW, canvasH);
                    const d = imgData.data;
                    let minLum = 255, maxLum = 0;
                    // Sample every 8th pixel for speed
                    for (let i = 0; i < d.length; i += 32) {
                        const lum = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
                        if (lum < minLum) minLum = lum;
                        if (lum > maxLum) maxLum = lum;
                    }
                    const spread = maxLum - minLum;
                    // Only stretch contrast if image is noticeably low-contrast
                    // (spread < 180) — avoid degrading already-clear prescriptions
                    if (spread > 35 && spread < 180 && (minLum > 20 || maxLum < 230)) {
                        const factor = 255 / spread;
                        for (let i = 0; i < d.length; i += 4) {
                            d[i]     = Math.min(255, Math.max(0, (d[i]     - minLum) * factor));
                            d[i + 1] = Math.min(255, Math.max(0, (d[i + 1] - minLum) * factor));
                            d[i + 2] = Math.min(255, Math.max(0, (d[i + 2] - minLum) * factor));
                        }
                        ctx.putImageData(imgData, 0, 0);
                    }
                } catch (contrastErr) {
                    console.warn("[Prescription] Contrast filter skipped:", contrastErr);
                }

                // Step 6: Export at high quality for vision model
                const optimizedDataUrl = canvas.toDataURL("image/jpeg", 0.95);
                resolve({ base64: optimizedDataUrl });

            } catch (err) {
                console.warn("[Prescription] Preprocessing failed, sending raw:", err);
                // Last-resort fallback: send raw file bytes
                const reader = new FileReader();
                reader.onload = (e) => resolve({ base64: e.target.result });
                reader.onerror = () => resolve({ base64: null });
                reader.readAsDataURL(file);
            }
        });
    }

    // Single authoritative processing flag — prevents double-click duplicate requests
    let _prxProcessing = false;

    autofillBtn.addEventListener("click", async () => {
        // Double-click / re-entry guard
        if (_prxProcessing) return;

        errorEl.textContent = "";
        infoEl.textContent  = "";
        infoEl.style.color  = "";

        if (uploadedFiles.length === 0) {
            errorEl.textContent = "Please select or drop at least one prescription file first.";
            return;
        }
        if (!currentUser) {
            errorEl.textContent = "Please login first.";
            return;
        }
        if (currentUser.role === "CAREGIVER") {
            errorEl.textContent = "Caregivers cannot add medicines. Login as patient.";
            return;
        }

        // Enter processing state — ONE loading indicator only (the button)
        _prxProcessing = true;
        const originalBtnText = autofillBtn.innerHTML;
        autofillBtn.innerHTML = `
            <svg class="btn-spinner" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" width="16" height="16" style="animation: spin 1s linear infinite; flex-shrink:0;">
                <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" style="opacity:0.25;"></circle>
                <path fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" style="opacity:0.75;"></path>
            </svg>
            Analyzing Prescription...
        `;
        autofillBtn.disabled = true;

        try {
            let uploadRes;
            const allImagesWithBase64 = uploadedFiles.every(f => f.isImage && f.preprocessedBase64);

            if (allImagesWithBase64) {
                // Multi-image batch JSON request with auto-oriented and contrast-enhanced base64 payloads
                const imagesPayload = uploadedFiles.map(f => ({
                    image: f.preprocessedBase64,
                    mimeType: "image/jpeg",
                    fileName: f.name
                }));

                uploadRes = await authFetch(`${API_BASE}/prescription/upload`, {
                    timeout: 60000, // AI extraction can take up to ~20s; 60s gives ample headroom
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        images: imagesPayload,
                        userId: currentUser.id
                    })
                });
            } else {
                // Multi-file FormData request supporting PDF, DOCX, TXT, images
                const formData = new FormData();
                formData.append("userId", currentUser.id);
                uploadedFiles.forEach(f => {
                    formData.append("files", f.file);
                });
                // Also append single 'file' fallback for backward compatibility
                if (uploadedFiles[0]) {
                    formData.append("file", uploadedFiles[0].file);
                }

                uploadRes = await authFetch(`${API_BASE}/prescription/upload`, {
                    timeout: 60000, // AI extraction can take up to ~20s; 60s gives ample headroom
                    method: "POST",
                    body: formData
                });
            }

            if (!uploadRes.ok) {
                const errData = await uploadRes.json().catch(() => ({}));
                const status = uploadRes.status;
                if (status === 401 || status === 403) {
                    errorEl.textContent = "Authentication error. Please log out and log in again.";
                } else if (status === 400) {
                    errorEl.textContent = errData.message || "Invalid file. Please check the file and try again.";
                } else if (status >= 500) {
                    errorEl.textContent = "The prescription analysis service is temporarily unavailable. Please try again.";
                } else {
                    errorEl.textContent = errData.message || "Failed to parse prescription. Please try again.";
                }
                return;
            }

            const responseData = await uploadRes.json();
            const medicines = responseData.medicines || (Array.isArray(responseData) ? responseData : []);

            if (!Array.isArray(medicines) || medicines.length === 0) {
                const failMsg = "No medication could be identified in this prescription. Please ensure the image is clear, well-lit, and shows the medicine list.";
                errorEl.textContent = failMsg;
                infoEl.textContent = "";
                showToast(failMsg, "warning");
                return;
            }

            currentExtractedMeds = medicines.map((m, idx) => ({
                id: `prx_item_${Date.now()}_${idx}`,
                brandName: m.brandName || m.name || m.medicineName || "",
                genericName: m.genericName || "",
                name: m.name || m.medicineName || m.brandName || "",
                strength: m.strength || "",
                dosage: m.dosage || "",
                form: m.form || "",
                foodInstruction: m.foodInstruction || m.food_instruction || m.instructions || "",
                startDate: m.startDate || "",
                endDate: m.endDate || "",
                duration: m.duration || "",
                durationDays: m.durationDays ?? null,
                totalQuantity: m.totalQuantity ?? null,
                quantityPerDose: m.quantityPerDose ?? null,
                quantityUnit: m.quantityUnit || "",
                refillInstructions: m.refillInstructions || "",
                stockEnabled: false,
                morning: Boolean(m.morning || (m.times && m.times.includes("08:00"))),
                afternoon: Boolean(m.afternoon || (m.times && (m.times.includes("13:00") || m.times.includes("14:00")))),
                evening: Boolean(m.evening || (m.times && m.times.includes("18:00"))),
                night: Boolean(m.night || (m.times && (m.times.includes("20:00") || m.times.includes("21:00")))),
                times: Array.isArray(m.times) ? m.times : [],
                confidence: typeof m.confidence === "number" ? m.confidence : 0.9,
                nameConfidence: typeof m.nameConfidence === "number" ? m.nameConfidence : (typeof m.name_confidence === "number" ? m.name_confidence : 0.9),
                strengthConfidence: typeof m.strengthConfidence === "number" ? m.strengthConfidence : 0.9,
                scheduleConfidence: typeof m.scheduleConfidence === "number" ? m.scheduleConfidence : 0.9,
                durationConfidence: typeof m.durationConfidence === "number" ? m.durationConfidence : 0.9,
                needsVerification: Boolean(responseData.documentIncomplete || m.needsVerification || m.needs_confirmation || (m.confidence && m.confidence < 0.65) || !m.name || !m.startDate || !m.endDate || (m.duration && !m.durationDays)),
                possibleAlternatives: Array.isArray(m.possibleAlternatives) ? m.possibleAlternatives : [],
                sourceText: m.sourceText || m.source_text || "",
                sourcePage: Number.isInteger(Number(m.sourcePage)) && Number(m.sourcePage) > 0 ? Number(m.sourcePage) : null
            }));

            // Open prescription review modal
            openPrescriptionModal(responseData);

            infoEl.style.color = "var(--success)";
            infoEl.textContent = `${currentExtractedMeds.length} medicine(s) detected. Review in popup.`;

        } catch (err) {
            console.error("[Prescription] Extraction error:", err);
            if (err && err.message && err.message.toLowerCase().includes("fetch")) {
                errorEl.textContent = "Could not reach the prescription analysis service. Please check your connection.";
            } else {
                errorEl.textContent = "Prescription analysis failed. Please try again.";
            }
        } finally {
            // Always reset — no matter how the operation ended
            _prxProcessing = false;
            autofillBtn.disabled = false;
            autofillBtn.innerHTML = originalBtnText;
        }
    });

    // ─── PRESCRIPTION REVIEW MODAL ────────────────────────────────────────────

    const _prxModal        = document.getElementById("prx-modal-overlay");
    const _prxModalBody    = document.getElementById("prx-modal-body");
    const _prxModalCount   = document.getElementById("prx-modal-count");
    const _prxModalMeta    = document.getElementById("prx-modal-meta");
    const _prxModalAddBtn  = document.getElementById("prx-modal-add-btn");
    const _prxModalAddLbl  = document.getElementById("prx-modal-add-label");
    const _prxModalClose   = document.getElementById("prx-modal-close-btn");
    const _prxModalCancel  = document.getElementById("prx-modal-cancel-btn");

    function getTimesFromSchedule(item) {
        const times = [];
        if (item.morning)   times.push("08:00");
        if (item.afternoon) times.push("13:00");
        if (item.evening)   times.push("18:00");
        if (item.night)     times.push("21:00");
        return times;
    }

    function closePrescriptionModal() {
        if (_prxModal) {
            _prxModal.classList.remove("prx-modal-open");
            setTimeout(() => { _prxModal.style.display = "none"; }, 280);
        }
        document.body.style.overflow = "";
    }

    function updateModalAddBtn() {
        const accepted = currentExtractedMeds.filter(m => !m._rejected);
        if (_prxModalAddLbl) {
            _prxModalAddLbl.textContent = accepted.length === 1
                ? "Add 1 medicine to DoseBuddy"
                : `Add ${accepted.length} medicines to DoseBuddy`;
        }
        if (_prxModalAddBtn) _prxModalAddBtn.disabled = accepted.length === 0;
    }

    function getNormalizedFoodInstruction(instruction) {
        if (!instruction) return "As directed";
        const lower = String(instruction).toLowerCase();
        if (/after\s+(breakfast|lunch|dinner)/.test(lower)) {
            const meal = lower.match(/after\s+(breakfast|lunch|dinner)/)[1];
            return `After ${meal[0].toUpperCase() + meal.slice(1)}`;
        }
        if (/before\s+(breakfast|lunch|dinner)/.test(lower)) {
            const meal = lower.match(/before\s+(breakfast|lunch|dinner)/)[1];
            return `Before ${meal[0].toUpperCase() + meal.slice(1)}`;
        }
        if (lower.includes("after")) return "After meal";
        if (lower.includes("with") || lower.includes("during")) return "With meal";
        if (lower.includes("empty")) return "Empty stomach";
        if (lower.includes("before")) return "Before meal";
        if (lower.includes("as directed")) return "As directed";
        return instruction;
    }

    function renderModalCard(item, index) {
        if (item._isEditing) {
            const foodVal = getNormalizedFoodInstruction(item.foodInstruction);
            return `
            <div class="prx-med-card prx-med-card--editing" id="prxmc_${item.id}">
                <div class="prx-edit-header">
                    <div class="prx-edit-header-left">
                        <div class="prx-med-card-num">${index + 1}</div>
                        <div class="prx-edit-header-text">
                            <span class="prx-edit-title">Edit Medicine #${index + 1}</span>
                            <span class="prx-edit-subtitle">Review & adjust detected details</span>
                        </div>
                    </div>
                    <button type="button" class="prx-edit-cancel-icon-btn" data-id="${item.id}" title="Discard changes and cancel" aria-label="Discard changes">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.2" stroke="currentColor" width="16" height="16">
                            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/>
                        </svg>
                    </button>
                </div>

                <form class="prx-edit-form" id="prx-form-${item.id}" onsubmit="return false;">
                    <div class="prx-edit-grid">
                        <div class="prx-edit-field prx-edit-field--full">
                            <label for="prx-name-${item.id}" class="prx-edit-label">
                                Medicine Name <span class="prx-required">*</span>
                            </label>
                            <input type="text" id="prx-name-${item.id}" class="prx-input" value="${escapeHtml(item.brandName || item.name || "")}" placeholder="e.g. Paracetamol, Amoxicillin" required>
                        </div>

                        <div class="prx-edit-field">
                            <label for="prx-generic-${item.id}" class="prx-edit-label">
                                Generic / Active Ingredient
                            </label>
                            <input type="text" id="prx-generic-${item.id}" class="prx-input" value="${escapeHtml(item.genericName || "")}" placeholder="e.g. Acetaminophen">
                        </div>

                        <div class="prx-edit-field">
                            <label for="prx-dosage-${item.id}" class="prx-edit-label">
                                Dosage / Strength <span class="prx-required">*</span>
                            </label>
                            <input type="text" id="prx-dosage-${item.id}" class="prx-input" value="${escapeHtml(item.strength || item.dosage || "")}" placeholder="e.g. 500mg, 1 tablet" required>
                        </div>

                        <div class="prx-edit-field">
                            <label for="prx-food-${item.id}" class="prx-edit-label">
                                Meal Instructions
                            </label>
                            <select id="prx-food-${item.id}" class="prx-select">
                                ${!["Before meal", "After meal", "With meal", "Empty stomach", "As directed", "Before Breakfast", "Before Lunch", "Before Dinner", "After Breakfast", "After Lunch", "After Dinner"].includes(foodVal) ? `<option value="${escapeHtml(foodVal)}" selected>${escapeHtml(foodVal)}</option>` : ""}
                                <option value="Before meal" ${foodVal === "Before meal" ? "selected" : ""}>Before meal</option>
                                ${["Before Breakfast", "Before Lunch", "Before Dinner", "After Breakfast", "After Lunch", "After Dinner"].map(label => `<option value="${label}" ${foodVal === label ? "selected" : ""}>${label}</option>`).join("")}
                                <option value="After meal" ${foodVal === "After meal" ? "selected" : ""}>After meal</option>
                                <option value="With meal" ${foodVal === "With meal" ? "selected" : ""}>With meal</option>
                                <option value="Empty stomach" ${foodVal === "Empty stomach" ? "selected" : ""}>Empty stomach</option>
                                <option value="As directed" ${foodVal === "As directed" ? "selected" : ""}>As directed</option>
                            </select>
                        </div>

                        <div class="prx-edit-field">
                            <label for="prx-duration-${item.id}" class="prx-edit-label">Duration (Days, if stated)${item.duration && !item.durationDays ? ` · Prescribed: ${escapeHtml(item.duration)}` : ""}</label>
                            <input type="number" id="prx-duration-${item.id}" class="prx-input" min="1" max="365" value="${item.durationDays ?? ""}" placeholder="Leave blank if unknown">
                        </div>
                        <div class="prx-edit-field"><label for="prx-start-${item.id}" class="prx-edit-label">Course start date <span class="prx-required">*</span></label><input type="date" id="prx-start-${item.id}" class="prx-input" value="${escapeHtml(item.startDate || "")}"></div>
                        <div class="prx-edit-field"><label for="prx-end-${item.id}" class="prx-edit-label">Course end date (or enter duration)</label><input type="date" id="prx-end-${item.id}" class="prx-input" value="${escapeHtml(item.endDate || "")}"></div>
                        <div class="prx-edit-field"><label for="prx-total-${item.id}" class="prx-edit-label">Prescribed quantity (if stated)</label><input type="number" id="prx-total-${item.id}" class="prx-input" min="0.001" step="0.001" value="${item.totalQuantity ?? ""}"></div>
                        <div class="prx-edit-field"><label for="prx-unit-${item.id}" class="prx-edit-label">Quantity unit</label><select id="prx-unit-${item.id}" class="prx-input"><option value="">Not specified</option>${["TABLET","CAPSULE","ML","BOTTLE","SACHET","DROP"].map(unit => `<option value="${unit}" ${item.quantityUnit === unit ? "selected" : ""}>${unit}</option>`).join("")}</select></div>
                        <div class="prx-edit-field"><label for="prx-per-dose-${item.id}" class="prx-edit-label">Quantity per dose (if stated)</label><input type="number" id="prx-per-dose-${item.id}" class="prx-input" min="0.001" step="0.001" value="${item.quantityPerDose ?? ""}"></div>
                        <div class="prx-edit-field"><label class="prx-edit-label" for="prx-track-${item.id}">Track this prescribed stock</label><input type="checkbox" id="prx-track-${item.id}" ${item.stockEnabled ? "checked" : ""}></div>
                        <div class="prx-edit-field prx-edit-field--full"><label for="prx-refill-${item.id}" class="prx-edit-label">Refill instruction (if stated)</label><input id="prx-refill-${item.id}" class="prx-input" maxlength="500" value="${escapeHtml(item.refillInstructions || "")}"></div>
                    </div>

                    <div class="prx-edit-times-section">
                        <div class="prx-edit-label-row">
                            <span class="prx-edit-label">Intake Times <span class="prx-required">*</span></span>
                            <span class="prx-edit-hint">(select at least one)</span>
                        </div>
                        <div class="prx-time-chips">
                            <label class="prx-time-toggle ${item.morning ? "active" : ""}">
                                <input type="checkbox" id="prx-time-morning-${item.id}" ${item.morning ? "checked" : ""}>
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="13" height="13"><path stroke-linecap="round" stroke-linejoin="round" d="M12 3v2.25m6.364.386l-1.591 1.591M21 12h-2.25m-.386 6.364l-1.591-1.591M12 18.75V21m-4.773-4.227l-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0z"/></svg>
                                <span>Morning (08:00)</span>
                            </label>
                            <label class="prx-time-toggle ${item.afternoon ? "active" : ""}">
                                <input type="checkbox" id="prx-time-afternoon-${item.id}" ${item.afternoon ? "checked" : ""}>
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="13" height="13"><path stroke-linecap="round" stroke-linejoin="round" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"/></svg>
                                <span>Afternoon (13:00)</span>
                            </label>
                            <label class="prx-time-toggle ${item.evening ? "active" : ""}">
                                <input type="checkbox" id="prx-time-evening-${item.id}" ${item.evening ? "checked" : ""}>
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="13" height="13"><path stroke-linecap="round" stroke-linejoin="round" d="M21.752 15.002A9.718 9.718 0 0118 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 003 11.25C3 16.635 7.365 21 12.75 21a9.753 9.753 0 009.002-5.998z"/></svg>
                                <span>Evening (18:00)</span>
                            </label>
                            <label class="prx-time-toggle ${item.night ? "active" : ""}">
                                <input type="checkbox" id="prx-time-night-${item.id}" ${item.night ? "checked" : ""}>
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="13" height="13"><path stroke-linecap="round" stroke-linejoin="round" d="M21.752 15.002A9.718 9.718 0 0118 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 003 11.25C3 16.635 7.365 21 12.75 21a9.753 9.753 0 009.002-5.998z"/></svg>
                                <span>Night (21:00)</span>
                            </label>
                        </div>
                    </div>

                    <div class="prx-edit-error" id="prx-error-${item.id}" style="display:none;" role="alert"></div>

                    <div class="prx-edit-actions">
                        <button type="button" class="prx-btn-secondary prx-edit-cancel-btn" data-id="${item.id}">Cancel</button>
                        <button type="button" class="prx-btn-primary prx-edit-save-btn" data-id="${item.id}">Save Changes</button>
                    </div>
                </form>
            </div>`;
        }

        const schedSlots = [
            { key: "morning",   label: "Morning",   time: "08:00" },
            { key: "afternoon", label: "Afternoon", time: "13:00" },
            { key: "evening",   label: "Evening",   time: "18:00" },
            { key: "night",     label: "Night",     time: "21:00" }
        ];
        const activeSlots = schedSlots.filter(s => item[s.key]);
        const schedHtml = activeSlots.length > 0
            ? activeSlots.map(s => `<span class="prx-chip prx-chip-time">${s.label}</span>`).join("")
            : `<span class="prx-chip prx-chip-muted">No schedule set</span>`;

        const foodLabel = item.foodInstruction || "As directed";

        return `
        <div class="prx-med-card ${item._rejected ? "prx-med-card--rejected" : ""}" id="prxmc_${item.id}">
            <div class="prx-med-card-top">
                <div class="prx-med-card-num">${index + 1}</div>
                <div class="prx-med-card-info">
                    <div class="prx-med-card-name-row">
                        <div class="prx-med-card-name">${escapeHtml(item.brandName || item.name || "Unknown")}</div>
                        ${item._edited ? `<span class="prx-chip prx-chip-edited" title="Edited by user">Edited</span>` : ""}
                    </div>
                    ${item.genericName ? `<div class="prx-med-card-generic">${escapeHtml(item.genericName)}</div>` : ""}
                </div>
                <div class="prx-med-card-strength">${escapeHtml(item.strength || item.dosage || "")}</div>
                <div class="prx-med-card-actions">
                    ${!item._rejected ? `
                    <button type="button" class="prx-med-card-edit-btn" data-id="${item.id}" title="Edit this medicine" aria-label="Edit this medicine">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="14" height="14">
                            <path stroke-linecap="round" stroke-linejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487zm0 0L19.5 7.125"/>
                        </svg>
                    </button>
                    ` : ""}
                    <button type="button" class="prx-med-card-reject-btn" data-id="${item.id}" title="${item._rejected ? "Undo remove" : "Remove this medicine"}" aria-label="${item._rejected ? "Undo remove" : "Remove this medicine"}">
                        ${item._rejected
                            ? `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" width="15" height="15"><path stroke-linecap="round" stroke-linejoin="round" d="M9 15L3 9m0 0l6-6M3 9h12a6 6 0 010 12h-3"/></svg>`
                            : `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" width="15" height="15"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>`
                        }
                    </button>
                </div>
            </div>
            ${item._rejected ? `<div class="prx-med-card-rejected-label">Removed — click undo to restore</div>` : `
            <div class="prx-med-card-details">
                <div class="prx-med-card-row">
                    <span class="prx-chip-group">${schedHtml}</span>
                </div>
                <div class="prx-med-card-row prx-med-card-meta">
                    <span class="prx-chip prx-chip-food">${escapeHtml(foodLabel)}</span>
                    <span class="prx-chip prx-chip-duration">${item.durationDays ? `${item.durationDays} days` : item.duration ? escapeHtml(item.duration) : "Duration not stated"}</span>
                    <span class="prx-chip">${item.startDate ? escapeHtml(item.startDate) : "Start date needed"} → ${item.endDate ? escapeHtml(item.endDate) : "End date needed"}</span>
                </div>
                ${item.sourceText ? `<details class="prx-source-excerpt"><summary>Source wording${item.sourcePage ? ` · page ${item.sourcePage}` : ""}</summary><p>${escapeHtml(item.sourceText)}</p></details>` : ""}
            </div>
            `}
        </div>`;
    }

    function openPrescriptionModal(data) {
        if (!_prxModal || !_prxModalBody) return;

        // Reset rejection and edit states
        currentExtractedMeds.forEach(m => {
            m._rejected = false;
            m._isEditing = false;
        });

        // Populate meta bar
        if (_prxModalMeta) {
            const patient = data.patientName || data.patient_name || "";
            const doctor  = data.doctorName  || data.doctor_name  || "";
            const date    = data.visitDate   || data.visit_date   || "";
            const parts   = [];
            if (patient) parts.push(`<strong>Patient:</strong> ${escapeHtml(patient)}`);
            if (doctor)  parts.push(`<strong>Doctor:</strong> ${escapeHtml(doctor)}`);
            if (date)    parts.push(`<strong>Visit:</strong> ${escapeHtml(date)}`);
            if (parts.length > 0) {
                _prxModalMeta.innerHTML = parts.join("<span class='prx-meta-divider'>|</span>");
                _prxModalMeta.style.display = "flex";
            } else {
                _prxModalMeta.style.display = "none";
            }
        }
        const sourceList = document.getElementById("prx-modal-sources");
        if (sourceList) sourceList.innerHTML = uploadedFiles.map((_, index) =>
            `<button type="button" class="prx-source-button" data-source-index="${index}">View uploaded source ${index + 1}</button>`).join("");
        const incompleteNotice = document.getElementById("prx-modal-incomplete");
        if (incompleteNotice) incompleteNotice.hidden = data.documentIncomplete !== true;

        // Render cards
        _prxModalBody.innerHTML = currentExtractedMeds.map((m, i) => renderModalCard(m, i)).join("");

        // Count & add button
        if (_prxModalCount) _prxModalCount.textContent = currentExtractedMeds.length;
        updateModalAddBtn();

        // Show modal
        document.body.style.overflow = "hidden";
        _prxModal.style.display = "flex";
        requestAnimationFrame(() => _prxModal.classList.add("prx-modal-open"));
        // BATCH2: backdrop click closes prescription modal
        _prxModal.onclick = (ev) => { if (ev.target === _prxModal) closePrescriptionModal(); };

        showToast(`${currentExtractedMeds.length} medicines detected from prescription`, "info");
    }

    // Modal card actions: Edit, Save, Cancel, Time Toggles, and Reject (via event delegation)
    if (_prxModalBody) {
        _prxModalBody.addEventListener("change", (e) => {
            const checkbox = e.target.closest(".prx-time-toggle input[type='checkbox']");
            if (checkbox) {
                const label = checkbox.closest(".prx-time-toggle");
                if (label) label.classList.toggle("active", checkbox.checked);
            }
        });

        _prxModalBody.addEventListener("click", (e) => {
            // 1. Edit button
            const editBtn = e.target.closest(".prx-med-card-edit-btn");
            if (editBtn) {
                const item = currentExtractedMeds.find(m => m.id === editBtn.dataset.id);
                if (!item) return;
                item._isEditing = true;
                const idx = currentExtractedMeds.indexOf(item);
                const cardEl = document.getElementById(`prxmc_${item.id}`);
                if (cardEl) {
                    cardEl.outerHTML = renderModalCard(item, idx);
                    const nameInput = document.getElementById(`prx-name-${item.id}`);
                    if (nameInput) nameInput.focus();
                }
                return;
            }

            // 2. Cancel edit
            const cancelBtn = e.target.closest(".prx-edit-cancel-btn, .prx-edit-cancel-icon-btn");
            if (cancelBtn) {
                const item = currentExtractedMeds.find(m => m.id === cancelBtn.dataset.id);
                if (!item) return;
                item._isEditing = false;
                const idx = currentExtractedMeds.indexOf(item);
                const cardEl = document.getElementById(`prxmc_${item.id}`);
                if (cardEl) cardEl.outerHTML = renderModalCard(item, idx);
                return;
            }

            // 3. Save edit
            const saveBtn = e.target.closest(".prx-edit-save-btn");
            if (saveBtn) {
                const item = currentExtractedMeds.find(m => m.id === saveBtn.dataset.id);
                if (!item) return;

                const nameInput = document.getElementById(`prx-name-${item.id}`);
                const genericInput = document.getElementById(`prx-generic-${item.id}`);
                const dosageInput = document.getElementById(`prx-dosage-${item.id}`);
                const foodSelect = document.getElementById(`prx-food-${item.id}`);
                const durationInput = document.getElementById(`prx-duration-${item.id}`);
                const morningCheck = document.getElementById(`prx-time-morning-${item.id}`);
                const afternoonCheck = document.getElementById(`prx-time-afternoon-${item.id}`);
                const eveningCheck = document.getElementById(`prx-time-evening-${item.id}`);
                const nightCheck = document.getElementById(`prx-time-night-${item.id}`);
                const errorEl = document.getElementById(`prx-error-${item.id}`);

                const newName = nameInput ? nameInput.value.trim() : "";
                const newGeneric = genericInput ? genericInput.value.trim() : "";
                const newDosage = dosageInput ? dosageInput.value.trim() : "";
                const newFood = foodSelect ? foodSelect.value : "Before meal";
                const durationText = durationInput?.value.trim() || "";
                const newDuration = durationText ? Number(durationText) : null;
                const newStart = document.getElementById(`prx-start-${item.id}`)?.value || "";
                const enteredEnd = document.getElementById(`prx-end-${item.id}`)?.value || "";
                const calculatedEnd = newStart && newDuration ? medicationEndDate(newStart, newDuration) : "";
                const newEnd = enteredEnd || calculatedEnd;
                const totalText = document.getElementById(`prx-total-${item.id}`)?.value || "";
                const perDoseText = document.getElementById(`prx-per-dose-${item.id}`)?.value || "";
                const totalQuantity = totalText ? Number(totalText) : null;
                const quantityPerDose = perDoseText ? Number(perDoseText) : null;
                const quantityUnit = document.getElementById(`prx-unit-${item.id}`)?.value || "";
                const stockEnabled = Boolean(document.getElementById(`prx-track-${item.id}`)?.checked);
                const refillInstructions = document.getElementById(`prx-refill-${item.id}`)?.value.trim() || "";

                const newMorning = Boolean(morningCheck?.checked);
                const newAfternoon = Boolean(afternoonCheck?.checked);
                const newEvening = Boolean(eveningCheck?.checked);
                const newNight = Boolean(nightCheck?.checked);

                // Validation
                if (!newName) {
                    if (errorEl) {
                        errorEl.textContent = "Medicine name is required.";
                        errorEl.style.display = "block";
                    }
                    nameInput?.focus();
                    return;
                }

                if (!newDosage) {
                    if (errorEl) {
                        errorEl.textContent = "Dosage / strength is required.";
                        errorEl.style.display = "block";
                    }
                    dosageInput?.focus();
                    return;
                }

                if (newDuration !== null && (!Number.isInteger(newDuration) || newDuration < 1 || newDuration > 365)) {
                    if (errorEl) {
                        errorEl.textContent = "Duration must be between 1 and 365 days.";
                        errorEl.style.display = "block";
                    }
                    durationInput?.focus();
                    return;
                }

                if (!newStart || !newEnd || newEnd < newStart || (enteredEnd && calculatedEnd && enteredEnd !== calculatedEnd)) {
                    if (errorEl) { errorEl.textContent = "Enter a start date and an end date that agrees with the duration, or leave duration blank if it was not stated."; errorEl.style.display = "block"; }
                    return;
                }
                if (stockEnabled && (!(totalQuantity > 0) || !(quantityPerDose > 0) || !quantityUnit)) {
                    if (errorEl) { errorEl.textContent = "To track stock, verify the total quantity, unit and quantity per dose."; errorEl.style.display = "block"; }
                    return;
                }

                if (!newMorning && !newAfternoon && !newEvening && !newNight) {
                    if (errorEl) {
                        errorEl.textContent = "Please select at least one intake time (Morning, Afternoon, Evening, or Night).";
                        errorEl.style.display = "block";
                    }
                    return;
                }

                // Apply validated updates
                item.name = newName;
                item.brandName = newName;
                item.genericName = newGeneric;
                item.strength = newDosage;
                item.dosage = newDosage;
                item.foodInstruction = newFood;
                item.durationDays = newDuration;
                item.duration = newDuration ? `${newDuration} Days` : (item.duration || "");
                item.startDate = newStart;
                item.endDate = newEnd;
                item.totalQuantity = totalQuantity;
                item.quantityPerDose = quantityPerDose;
                item.quantityUnit = quantityUnit;
                item.stockEnabled = stockEnabled;
                item.refillInstructions = refillInstructions;
                item.morning = newMorning;
                item.afternoon = newAfternoon;
                item.evening = newEvening;
                item.night = newNight;
                item.times = getTimesFromSchedule(item);
                item._edited = true;
                item._isEditing = false;

                const idx = currentExtractedMeds.indexOf(item);
                const cardEl = document.getElementById(`prxmc_${item.id}`);
                if (cardEl) cardEl.outerHTML = renderModalCard(item, idx);

                updateModalAddBtn();
                showToast(`✓ Updated ${item.name}`, "success");
                return;
            }

            // 4. Reject / Undo Reject button
            const rejectBtn = e.target.closest(".prx-med-card-reject-btn");
            if (rejectBtn) {
                const item = currentExtractedMeds.find(m => m.id === rejectBtn.dataset.id);
                if (!item) return;
                if (item._isEditing) item._isEditing = false;
                item._rejected = !item._rejected;
                const idx = currentExtractedMeds.indexOf(item);
                const cardEl = document.getElementById(`prxmc_${item.id}`);
                if (cardEl) cardEl.outerHTML = renderModalCard(item, idx);
                updateModalAddBtn();
                return;
            }
        });
    }

    // Close on overlay click
    if (_prxModal) {
        _prxModal.addEventListener("click", (e) => {
            const sourceButton = e.target.closest("[data-source-index]");
            if (sourceButton) {
                const source = uploadedFiles[Number(sourceButton.dataset.sourceIndex)]?.file;
                if (source) {
                    const objectUrl = URL.createObjectURL(source);
                    window.open(objectUrl, "_blank", "noopener,noreferrer");
                    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
                }
                return;
            }
            if (e.target === _prxModal) closePrescriptionModal();
        });
    }

    // Close button
    if (_prxModalClose) _prxModalClose.addEventListener("click", closePrescriptionModal);

    // Cancel button
    if (_prxModalCancel) {
        _prxModalCancel.addEventListener("click", () => {
            closePrescriptionModal();
            currentExtractedMeds = [];
            clearAllUploadedFiles();
            infoEl.textContent  = "";
            errorEl.textContent = "";
        });
    }

    // ESC key closes modal
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && _prxModal && _prxModal.style.display !== "none") {
            closePrescriptionModal();
        }
    });

    // Add button — save accepted medicines
    if (_prxModalAddBtn) {
        _prxModalAddBtn.addEventListener("click", async () => {
            const toSave = currentExtractedMeds.filter(m => !m._rejected);
            if (toSave.length === 0) {
                showToast("No medicines selected to add.", "warning");
                return;
            }
            const incomplete = toSave.find(item => (item.needsVerification && !item._edited) || !item.startDate || !item.endDate || item.endDate < item.startDate ||
                !(item.dosage || item.strength) || getTimesFromSchedule(item).length === 0 ||
                (item.durationDays && medicationEndDate(item.startDate, item.durationDays) !== item.endDate));
            if (incomplete) {
                showToast("Review this medicine's dosage, dates and intake times before saving.", "warning");
                const edit = document.querySelector(`#prxmc_${CSS.escape(incomplete.id)} .prx-med-card-edit-btn`);
                edit?.click();
                return;
            }

            _prxModalAddBtn.disabled = true;
            if (_prxModalAddLbl) _prxModalAddLbl.textContent = "Saving...";

            let savedCount = 0, failCount = 0;

            for (const item of toSave) {
                const brand = (item.brandName || item.name || "").trim();
                const gen   = (item.genericName || "").trim();
                const fullName = brand + (gen && !brand.toLowerCase().includes(gen.toLowerCase()) ? ` (${gen})` : "");
                if (!fullName.trim()) { failCount++; continue; }

                const payload = {
                    userId:       currentUser.id,
                    name:         fullName,
                    dosage:       item.dosage || item.strength,
                    instructions: item.foodInstruction || "",
                    startDate:    item.startDate,
                    endDate:      item.endDate,
                    courseStartDate: item.startDate,
                    courseEndDate: item.endDate,
                    durationDays: item.durationDays,
                    refillInstructions: item.refillInstructions || null,
                    times:        getTimesFromSchedule(item),
                    ...(item.stockEnabled ? { stock: { enabled: true, initialQuantity: item.totalQuantity,
                        unit: item.quantityUnit, quantityPerDose: item.quantityPerDose } } : {})
                };

                try {
                    const res = await authFetch(`${API_BASE}/medications/add`, {
                        method:  "POST",
                        headers: { "Content-Type": "application/json" },
                        body:    JSON.stringify(payload)
                    });
                    if (res.ok) savedCount++; else failCount++;
                } catch (e) {
                    console.error("[Prescription] Save error:", e);
                    failCount++;
                }
            }

            _prxModalAddBtn.disabled = false;
            updateModalAddBtn();

            if (savedCount > 0) {
                closePrescriptionModal();
                currentExtractedMeds = [];
                clearAllUploadedFiles();
                infoEl.textContent  = "";
                errorEl.textContent = "";

                showToast(`✓ ${savedCount} medicine${savedCount > 1 ? "s" : ""} added to your DoseBuddy schedule!`, "success");
                // In-app notification for prescription extraction completing
                addNotification(
                    "ai",
                    "Prescription processed",
                    `${savedCount} medicine${savedCount > 1 ? "s" : ""} added to your schedule from prescription.`
                );
                resetMedicineForm();
                invalidateDataCache("/medications/", "/logs/summary/", "/logs/adherence/", "/streaks/");
                try { await renderDashboard();     } catch(e) { console.warn("Dashboard refresh failed"); }
                try { await refreshActivityFeed(); } catch(e) { console.warn("Activity refresh failed"); }
            } else {
                showToast("Could not save medicines. Please try again.", "error");
            }
        });
    }
    function resetMedicineForm() {
        const medForm = document.getElementById("medicine-form");
        if (medForm) medForm.reset();
        const startInput = document.getElementById("med-start-date");
        const endInput   = document.getElementById("med-end-date");
        const successText = document.getElementById("med-success");
        const errorText   = document.getElementById("med-error");
        const _now = new Date();
        const todayStr = reminderLocalParts(_now, reminderZone()).date;
        if (startInput) { startInput.value = todayStr; startInput.min = todayStr; }
        if (endInput)   { endInput.value   = todayStr; endInput.min   = todayStr; }
        if (successText) successText.textContent = "";
        if (errorText)   errorText.textContent   = "";
        ["time-1", "time-2", "time-3"].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = "";
        });
    }

    function fillMedicineForm(result) {
        if (!result) return;
        const nameEl  = document.getElementById("med-name");
        const doseEl  = document.getElementById("med-dosage");
        const instrEl = document.getElementById("med-instructions");
        const startEl = document.getElementById("med-start-date");
        const endEl   = document.getElementById("med-end-date");

        if (nameEl)  nameEl.value  = result.medicineName || result.name || result.brandName || "";
        if (doseEl)  doseEl.value  = result.strength || result.dosage || "";
        if (instrEl) instrEl.value = result.foodInstruction || result.food_instruction || result.instructions || "";

        const _now = new Date();
        const todayStr = reminderLocalParts(_now, reminderZone()).date;

        if (startEl) startEl.value = result.startDate || todayStr;

        if (endEl) {
            const days = result.durationDays ?? result.duration_days;
            endEl.value = result.endDate || (days && result.startDate ? medicationEndDate(result.startDate, days) : "");
        }

        // Map schedule slots to the three fixed time fields:
        // time-1 = Morning (08:00), time-2 = Afternoon (13:00), time-3 = Evening/Night
        // Use the boolean morning/afternoon/evening/night flags from the extracted result
        // so the mapping is semantic, not positional.
        const slotMap = [
            { field: "time-1", flagKey: "morning",   fallback: "08:00" },
            { field: "time-2", flagKey: "afternoon",  fallback: "13:00" },
            { field: "time-3", flagKey: "evening",    fallback: "18:00", altKey: "night", altFallback: "21:00" }
        ];

        // Build a set of scheduled times from the result
        const scheduledTimes = Array.isArray(result.times) ? result.times.map(normalizeTime).filter(Boolean) : [];

        slotMap.forEach(({ field, flagKey, fallback, altKey, altFallback }) => {
            const el = document.getElementById(field);
            if (!el) return;

            const flagOn    = Boolean(result[flagKey]);
            const altFlagOn = altKey ? Boolean(result[altKey]) : false;

            if (flagOn) {
                // Prefer the actual extracted time matching this slot's range
                const matchedTime = scheduledTimes.find(t => {
                    const h = parseInt(t.split(":")[0], 10);
                    if (flagKey === "morning")   return h >= 5  && h < 12;
                    if (flagKey === "afternoon") return h >= 12 && h < 17;
                    if (flagKey === "evening")   return h >= 17 && h < 21;
                    return false;
                });
                el.value = matchedTime || fallback;
            } else if (altFlagOn && altKey) {
                // Night slot overflows into time-3 if evening is empty
                const nightTime = scheduledTimes.find(t => parseInt(t.split(":")[0], 10) >= 20);
                el.value = nightTime || altFallback;
            } else {
                el.value = "";
            }
        });
    }

    function normalizeTime(t) {
        if (!t) return "";
        t = t.trim();
        if (/^\d{2}:\d{2}$/.test(t)) return t;       // already HH:mm
        if (/^\d:\d{2}$/.test(t))    return "0" + t; // H:mm → 0H:mm
        return t;
    }
}

const PROFILE_PREFS_KEY = "dosebuddy_profile_prefs";
const NOTIF_PREFS_KEY   = "dosebuddy_notif_prefs";
const NOTIF_PERMISSION_PROMPT_KEY = "dosebuddy_notif_prompt_dismissed";
const NOTIF_PERMISSION_PROMPT_COOLDOWN_MS = 7 * 24 * 60 * 60_000;
let _notifPermissionPromptTimer = null;

function notificationPermissionPromptSuppressed() {
    if (!currentUser) return true;
    const dismissed = loadFromLS(NOTIF_PERMISSION_PROMPT_KEY, {});
    const dismissedAt = Number(dismissed?.[String(currentUser.id)]) || 0;
    return dismissedAt > 0 && Date.now() - dismissedAt < NOTIF_PERMISSION_PROMPT_COOLDOWN_MS;
}

function suppressNotificationPermissionPrompt() {
    if (!currentUser) return;
    const dismissed = loadFromLS(NOTIF_PERMISSION_PROMPT_KEY, {});
    dismissed[String(currentUser.id)] = Date.now();
    saveToLS(NOTIF_PERMISSION_PROMPT_KEY, dismissed);
}

function scheduleNotificationPermissionPrompt(delayMs = 2000) {
    if (_notifPermissionPromptTimer !== null) return;
    _notifPermissionPromptTimer = setTimeout(() => {
        _notifPermissionPromptTimer = null;
        showNotifPermissionBanner();
    }, delayMs);
}

// ─── Notification Permission Utilities ───────────────────────────────────────
// Shows a non-intrusive banner asking the user to enable notifications.
// This is called ONLY when permission is "default" (not yet decided).
// We never auto-request — the browser requires a real user click.
function showNotifPermissionBanner() {
    // Don't show if user is not logged in yet
    if (!currentUser) return;
    // Don't show if already handled
    if (!("Notification" in window)) return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    if (Notification.permission !== "default") return;
    if (notificationPermissionPromptSuppressed()) return;
    if (loadFromLS(NOTIF_PREFS_KEY, {})["medicine-reminders"] === false) return;
    // Don't show if we already have a banner
    if (document.getElementById("notif-permission-banner")) return;

    const banner = document.createElement("div");
    banner.id = "notif-permission-banner";
    banner.setAttribute("role", "alert");
    banner.innerHTML = `
        <div class="notif-banner-content">
            <span class="notif-banner-icon">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="18" height="18"><path stroke-linecap="round" stroke-linejoin="round" d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75v-.7V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0"/></svg>
            </span>
            <p class="notif-banner-text">Enable browser notifications to get dose reminders on time.</p>
            <div class="notif-banner-actions">
                <button class="notif-banner-allow" id="notif-banner-allow-btn">Enable Notifications</button>
                <button class="notif-banner-dismiss" id="notif-banner-dismiss-btn" aria-label="Dismiss">✕</button>
            </div>
        </div>
    `;

    document.body.appendChild(banner);

    // Animate in
    requestAnimationFrame(() => banner.classList.add("notif-banner-visible"));

    document.getElementById("notif-banner-allow-btn").addEventListener("click", async event => {
        const button = event.currentTarget;
        button.disabled = true;
        // This click is the user's opt-in attempt. If permission or server
        // registration fails, keep the banner from nagging on every page load;
        // the explicit recovery control remains available in Notification Preferences.
        suppressNotificationPermissionPrompt();
        try {
            await enableDoseBuddyPush();
            banner.classList.remove("notif-banner-visible");
            setTimeout(() => banner.remove(), 300);
            showToast("Background push subscription is active on this device.", "success", 5000);
            scheduleMedicineReminders();
        } catch (error) {
            if (Notification.permission !== "default") {
                banner.classList.remove("notif-banner-visible");
                setTimeout(() => banner.remove(), 300);
            }
            showToast(error.message || "Could not enable background notifications.", "warning", 8000);
        } finally {
            button.disabled = false;
        }
    });

    document.getElementById("notif-banner-dismiss-btn").addEventListener("click", () => {
        suppressNotificationPermissionPrompt();
        banner.classList.remove("notif-banner-visible");
        setTimeout(() => banner.remove(), 300);
    });
}

// Requests notification permission — must be called from a user gesture.
function requestNotificationPermission() {
    if (!("Notification" in window)) {
        return Promise.resolve("denied");
    }
    if (Notification.permission === "granted") {
        return Promise.resolve("granted");
    }
    // Notification.requestPermission returns a Promise in modern browsers
    // and uses a callback in old Safari. We normalise both here.
    return new Promise(resolve => {
        const result = Notification.requestPermission(permission => resolve(permission));
        if (result && typeof result.then === "function") {
            result.then(resolve).catch(() => resolve("denied"));
        }
    });
}

function decodeVapidPublicKey(value) {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
    return Uint8Array.from(binary, char => char.charCodeAt(0));
}

// ── Notification health status resolver ──────────────────────────────────────
// SINGLE SOURCE OF TRUTH for the notification-health status enum (design §5.2).
// Pure and DOM-free so it can be sliced out and unit-tested; FEAT-003 wires it to
// the health panel. The server (GET /api/notifications/health/{userId}) returns
// EVIDENCE ONLY and never emits one of these statuses — the status is resolved
// here, where the browser facts (permission, live subscription) are known.
//
// Argument object:
//   permission       Notification.permission ("granted" | "denied" | "default")
//   hasBrowserSub    boolean — PushManager.getSubscription() returned a live sub
//   serverAggregate  the §5.1 evidence payload, or null/undefined when the health
//                    fetch failed (→ CONNECTION_UNAVAILABLE)
//   supported        optional boolean (default true) — Notification + PushManager
//                    exist in this browser; pass false for UNSUPPORTED
//   prefsEnabled     optional boolean (default true) — the medicine-reminders /
//                    sound-alerts preferences are on; pass false for DISABLED
//
// Returns { status, action } where status is one of the §5.2 strings and action is
// the machine-readable next-step key FEAT-003 maps to a button/affordance.
// Resolution order is first-match-wins exactly as listed in §5.2. Only lastDispatch
// (REMINDER/MISSED) participates — a TEST attempt (lastTest) never flips the status.
// ACTIVE / PROVIDER_ACCEPTED require BOTH a live browser subscription AND server-known
// evidence (an active row / a real-reminder SENT), so no green state appears without it.
function resolveNotificationStatus({ permission, hasBrowserSub, serverAggregate, supported = true, prefsEnabled = true } = {}) {
    if (!supported) {
        return { status: "UNSUPPORTED", action: "SUPPORTED_BROWSERS" };
    }
    if (!prefsEnabled) {
        return { status: "DISABLED", action: "OPEN_PREFERENCES" };
    }
    if (permission === "denied") {
        return { status: "PERMISSION_DENIED", action: "UNBLOCK_STEPS" };
    }
    if (permission === "default") {
        return { status: "PERMISSION_REQUIRED", action: "ENABLE" };
    }
    // permission === "granted" (or anything else) from here on.

    const subCount = serverAggregate && serverAggregate.subscription
        ? Number(serverAggregate.subscription.count) || 0
        : 0;
    const lastOutcome = serverAggregate && serverAggregate.lastDispatch
        ? serverAggregate.lastDispatch.outcome
        : null;

    // A server count or SENT outcome can belong to another device. This browser
    // cannot receive background push without its own PushManager subscription.
    if (!hasBrowserSub) {
        return { status: "SUBSCRIPTION_MISSING", action: "ENABLE" };
    }
    if (!serverAggregate) {
        return { status: "CONNECTION_UNAVAILABLE", action: "RETRY" };
    }
    if (subCount === 0 || lastOutcome === "EXPIRED") {
        return { status: "SUBSCRIPTION_NEEDS_RECOVERY", action: "RESUBSCRIBE" };
    }
    if (lastOutcome === "FAILED") {
        return { status: "DISPATCH_FAILED", action: "TEST_PUSH" };
    }
    if (lastOutcome === "UNCERTAIN") {
        return { status: "DISPATCH_UNCERTAIN", action: "TEST_PUSH" };
    }
    if (lastOutcome === "CLAIMED" || lastOutcome === "RETRY") {
        // A pending medicine delivery must not hide the independent per-device
        // server test. It is the quickest way to distinguish provider failure
        // from a delayed scheduler attempt on this browser.
        return { status: "DISPATCH_PENDING", action: "TEST_PUSH" };
    }
    if (lastOutcome === "SENT") {
        return { status: "PROVIDER_ACCEPTED", action: "TEST_PUSH" };
    }
    const recentFailures = serverAggregate && Array.isArray(serverAggregate.recentFailures)
        ? serverAggregate.recentFailures
        : [];
    if (hasBrowserSub && subCount >= 1 && recentFailures.length === 0) {
        return { status: "ACTIVE", action: "TEST_PUSH" };
    }
    // Granted + live sub + server-known sub, but an unmapped/ambiguous dispatch
    // state or lingering failures — surface a safe recovery rather than a false green.
    return { status: "SUBSCRIPTION_NEEDS_RECOVERY", action: "RESUBSCRIBE" };
}

// Shared subscribe + POST routine. Returns the active PushSubscription.
// Reuses the browser subscription and repairs its authenticated server registration.
// Must be reachable from a user gesture because some browsers require transient
// activation for PushManager.subscribe() even when permission is already granted.
// Sets hasActivePushSubscription on success. Throws on failure so callers can decide
// whether to swallow (ensurePushSubscription) or surface (gesture handlers) the error.
// Revoke only this browser endpoint before clearing the authenticated session.
async function disconnectBrowserPush() {
    if (currentUser) currentUser.notificationLogoutPending = true;
    hasActivePushSubscription = false;
    _pushEnsureUserId = null;
    _pushEnsureAttemptAt = 0;
    if (!("serviceWorker" in navigator)) return;
    try {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        if (!subscription) return;
        const endpoint = subscription.endpoint;
        // Try both cleanup paths. A local unsubscribe failure must not leave a
        // live server row delivering private reminders to a signed-out device.
        let localRevoked = false;
        let serverRevoked = false;
        try { localRevoked = await subscription.unsubscribe(); } catch { /* Continue with endpoint revocation. */ }
        try {
            const response = await authFetch(`${API_BASE}/push/unsubscribe`, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ endpoint }), signal: AbortSignal.timeout(5000)
            });
            if (!response.ok) throw new Error("Server revocation failed");
            serverRevoked = true;
        } catch {
            if (localRevoked) console.warn("[DoseBuddy Push] Browser unsubscribed; server cleanup awaits provider expiry.");
        }
        if (!localRevoked && !serverRevoked) throw new Error("Push subscription could not be revoked");
    } catch {
        showToast("Could not disable this browser's notifications. Block notifications in site settings before using a shared device.", "warning", 8000);
    }
}

async function subscribeToPush() {
    const sessionUser = currentUser;
    if (!sessionUser || sessionUser.notificationLogoutPending) throw new Error("Please sign in before enabling notifications.");
    // Profile refresh replaces currentUser with a new object for the same
    // account. That must not cancel a registration in progress. Sign-out marks
    // the original object before clearing it, so a real session change still
    // cancels the operation and never registers for another account.
    const samePushSession = () => currentUser && String(currentUser.id) === String(sessionUser.id)
        && !sessionUser.notificationLogoutPending && !currentUser.notificationLogoutPending;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
        throw new Error("Background push is not supported by this browser.");
    }
    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    const keyResponse = await authFetch(`${API_BASE}/push/vapid-key`);
    const keyData = await keyResponse.json().catch(() => ({}));
    if (!keyResponse.ok || !keyData.publicKey) {
        throw new Error(keyData.message || "Push notifications are not configured on the server yet.");
    }
    if (!samePushSession()) throw new Error("Notification registration cancelled because the session changed.");
    const applicationServerKey = decodeVapidPublicKey(keyData.publicKey);
    if (subscription) {
        const oldKey = subscription.options?.applicationServerKey;
        if (oldKey && (new Uint8Array(oldKey).length !== applicationServerKey.length || new Uint8Array(oldKey).some((value, i) => value !== applicationServerKey[i]))) {
            // A VAPID rotation invalidates this browser's old subscription. Renew
            // only this endpoint; the server will retire its old row when the
            // push provider reports it expired. Other devices stay subscribed.
            if (!await subscription.unsubscribe()) throw new Error("Could not renew this device's notification subscription.");
            subscription = null;
        }
    }
    if (!subscription) {
        subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    }
    if (!samePushSession()) {
        await subscription.unsubscribe();
        throw new Error("Notification registration cancelled because the session changed.");
    }
    const zone = sessionUser.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const response = await authFetch(`${API_BASE}/push/subscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscription: subscription.toJSON(), timeZone: zone })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        if (data.schedulingAvailable === false || data.needsTimeZoneSetup) {
            currentUser.schedulingAvailable = false;
            currentUser.schedulingStatusMessage = data.message;
        }
        throw new Error(data.message || `Could not register push subscription (${response.status}).`);
    }
    if (!samePushSession()) {
        await subscription.unsubscribe();
        throw new Error("Notification registration cancelled because the session changed.");
    }
    hasActivePushSubscription = true;
    return subscription;
}

// Must be invoked from an explicit user gesture so permission prompts and
// PushManager.subscribe are allowed by browsers.
async function enableDoseBuddyPush() {
    if (!currentUser) throw new Error("Please sign in before enabling reminders.");
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
        throw new Error("Background push is not supported by this browser.");
    }
    const permission = await requestNotificationPermission();
    if (permission !== "granted") throw new Error(permission === "denied"
        ? "Notifications are blocked in browser settings. Allow them for this site first."
        : "Notification permission was not granted.");

    return subscribeToPush();
}

// Best-effort automatic subscription on dashboard load. Guarantees that a user who
// has already granted permission gets an active push_subscriptions row without having
// to hunt for the opt-in button — this is the core background-delivery fix. It never
// throws: a gesture-less subscribe() rejection (e.g. NotAllowedError on browsers that
// require transient activation) is swallowed, leaving the gesture fallback in
// updateNotifPermissionStatus()/the banner as the recovery path.
let _pushEnsureUserId = null;
let _pushEnsureAttemptAt = 0;
let _pushEnsurePromise = null;
async function ensurePushSubscription() {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    if (!currentUser) return;
    if (_pushEnsurePromise) {
        return _pushEnsureUserId === currentUser.id
            ? _pushEnsurePromise
            : _pushEnsurePromise.then(() => ensurePushSubscription());
    }
    // Successful registrations can be checked infrequently. Failed attempts must
    // recover much sooner: a transient network/API failure at login should not
    // leave this device unregistered for five minutes while the user is active.
    const recheckMs = hasActivePushSubscription ? 15 * 60_000 : 30_000;
    if (_pushEnsureUserId === currentUser.id && Date.now() - _pushEnsureAttemptAt < recheckMs) return;
    _pushEnsureUserId = currentUser.id;
    _pushEnsureAttemptAt = Date.now();
    _pushEnsurePromise = subscribeToPush()
        .catch(() => {
            // A browser may require a user gesture. The settings action can retry.
            hasActivePushSubscription = false;
        })
        .finally(() => { _pushEnsurePromise = null; });
    return _pushEnsurePromise;
}

// Updates the permission status row inside the Notification Preferences modal.
// For the granted case it queries the real PushManager subscription so the UI never
// claims background delivery is active when no push_subscriptions row exists, and it
// keeps the hasActivePushSubscription flag truthful for the foreground sound gate.
async function updateNotifPermissionStatus() {
    const statusRow   = document.getElementById("notif-perm-status-row");
    const statusText  = document.getElementById("notif-perm-status-text");
    const enableBtn   = document.getElementById("notif-perm-enable-btn");
    if (!statusRow || !statusText || !enableBtn) return;

    if (currentUser?.schedulingAvailable === false) {
        statusText.textContent = currentUser.schedulingStatusMessage ||
            "Medication reminders cannot be scheduled until time-zone setup is completed.";
        statusText.className = "notif-perm-text notif-perm-denied";
        enableBtn.style.display = "none";
        return;
    }

    if (!("Notification" in window)) {
        statusText.textContent  = "Not supported in this browser.";
        statusText.className    = "notif-perm-text notif-perm-unsupported";
        enableBtn.style.display = "none";
        return;
    }

    const perm = Notification.permission;
    if (perm === "granted") {
        // Chrome may discard a push subscription while retaining permission.
        // Re-register before presenting a recovery button. This does not ask
        // for browser permission again; a gesture-only browser can still use
        // the explicit button below if automatic registration is rejected.
        await ensurePushSubscription();
        let subscription = null;
        if ("serviceWorker" in navigator && "PushManager" in window) {
            try {
                const registration = await navigator.serviceWorker.ready;
                subscription = await registration.pushManager.getSubscription();
            } catch {
                // The permission row below shows the recovery action.
            }
        }
        if (subscription) {
            hasActivePushSubscription = true;
            // Browser-permission fact only. This row no longer claims delivery is
            // "working" — the evidence-based verdict (which needs server confirmation
            // of an active subscription row and recent dispatch outcomes) is rendered
            // by the Reminder Delivery Health panel via resolveNotificationStatus().
            statusText.textContent  = "Permission granted and this device is subscribed. See Reminder Delivery Health below.";
            statusText.className    = "notif-perm-text notif-perm-granted";
            enableBtn.style.display = "none";
        } else {
            hasActivePushSubscription = false;
            statusText.textContent  = "Permission granted. Tap to finish enabling background reminders on this device.";
            statusText.className    = "notif-perm-text notif-perm-granted";
            enableBtn.style.display = "inline-flex";
        }
    } else if (perm === "denied") {
        hasActivePushSubscription = false;
        statusText.textContent  = "✕ Blocked — enable notifications in your browser settings to receive dose reminders.";
        statusText.className    = "notif-perm-text notif-perm-denied";
        enableBtn.style.display = "none";
    } else {
        hasActivePushSubscription = false;
        statusText.textContent  = "⚠ Permission required — click Enable Notifications to get started.";
        statusText.className    = "notif-perm-text notif-perm-default";
        enableBtn.style.display = "inline-flex";
    }
}

// ── Reminder Delivery Health panel ────────────────────────────────────────────
// Per-status presentation (design §5.2): human copy, a short badge label, the
// badge severity class, and the button label for the single next action. The
// status + action come from resolveNotificationStatus() — this map only turns the
// machine-readable status/action into on-screen text, it NEVER re-derives status.
const NOTIF_HEALTH_PRESENTATION = {
    UNSUPPORTED:                 { badge: "Unsupported", severity: "bad",     copy: "This browser can't show reminders." },
    DISABLED:                    { badge: "Off",         severity: "neutral", copy: "Reminders are turned off in preferences." },
    PERMISSION_DENIED:           { badge: "Blocked",     severity: "bad",     copy: "Notifications are blocked in browser settings." },
    PERMISSION_REQUIRED:         { badge: "Action needed",severity: "warn",   copy: "Turn on notifications to get reminders." },
    SUBSCRIPTION_MISSING:        { badge: "Action needed",severity: "warn",   copy: "Finish enabling background reminders on this device." },
    SUBSCRIPTION_NEEDS_RECOVERY: { badge: "Needs recovery",severity: "warn",  copy: "This device needs to re-register for reminders." },
    CONNECTION_UNAVAILABLE:      { badge: "Unknown",     severity: "neutral", copy: "Can't reach DoseBuddy to check reminder status." },
    DISPATCH_FAILED:             { badge: "Delivery failed",severity: "bad",  copy: "A recent reminder could not be delivered." },
    DISPATCH_UNCERTAIN:          { badge: "Unconfirmed", severity: "warn",    copy: "A reminder was sent but delivery couldn't be confirmed." },
    DISPATCH_PENDING:            { badge: "Queued",      severity: "neutral", copy: "A reminder is queued and will be delivered shortly." },
    PROVIDER_ACCEPTED:           { badge: "Delivering",  severity: "ok",      copy: "Reminders are being delivered (display isn't guaranteed when the browser is closed)." },
    ACTIVE:                      { badge: "On",          severity: "ok",      copy: "Background reminders are on for this device (display isn't guaranteed when the browser is closed)." },
};

// Button label for each machine-readable action key from resolveNotificationStatus().
// NONE means no button is shown.
const NOTIF_HEALTH_ACTION_LABEL = {
    SUPPORTED_BROWSERS: "View supported browsers",
    OPEN_PREFERENCES:   "Open reminder preferences",
    UNBLOCK_STEPS:      "How to unblock notifications",
    ENABLE:             "Enable notifications",
    RESUBSCRIBE:        "Re-register this device",
    RETRY:              "Retry",
    TEST_PUSH:          "Test server push on this device",
    NONE:               null,
};

// Reads the live browser facts + fetches the evidence-only server aggregate, then
// renders the resolved status. Never throws out of the modal-open path. A failed or
// slow health fetch degrades to a null aggregate → resolveNotificationStatus returns
// CONNECTION_UNAVAILABLE (so we never paint a false green on a fetch error).
async function renderNotificationHealthPanel() {
    const panel     = document.getElementById("notif-health-panel");
    const badgeEl    = document.getElementById("notif-health-badge");
    const copyEl     = document.getElementById("notif-health-copy");
    const actionRow  = document.getElementById("notif-health-action-row");
    const actionBtn  = document.getElementById("notif-health-action-btn");
    if (!panel || !badgeEl || !copyEl || !actionRow || !actionBtn) return;

    // Browser capability + permission facts.
    const supported = ("Notification" in window) && ("serviceWorker" in navigator) && ("PushManager" in window);
    const permission = ("Notification" in window) ? Notification.permission : "default";

    // Preference facts: reminders must be enabled for the push channel to matter.
    const prefs = loadFromLS(NOTIF_PREFS_KEY, { "medicine-reminders": true, "sound-alerts": true });
    const prefsEnabled = prefs["medicine-reminders"] !== false;

    // Live browser subscription fact.
    let hasBrowserSub = false;
    if (supported) {
        try {
            if (permission === "granted") await ensurePushSubscription();
            const registration = await navigator.serviceWorker.ready;
            hasBrowserSub = !!(await registration.pushManager.getSubscription());
        } catch {
            hasBrowserSub = false;
        }
    }

    // Evidence-only server aggregate. null on any failure/timeout → CONNECTION_UNAVAILABLE.
    let serverAggregate = null;
    if (currentUser?.id) {
        try {
            const res = await authFetch(`${API_BASE}/notifications/health/${currentUser.id}`);
            if (res.ok) {
                serverAggregate = await res.json().catch(() => null);
            }
        } catch {
            serverAggregate = null;
        }
    }

    const { status, action } = resolveNotificationStatus({
        permission, hasBrowserSub, serverAggregate, supported, prefsEnabled,
    });
    const presentation = NOTIF_HEALTH_PRESENTATION[status]
        || { badge: "Unknown", severity: "neutral", copy: "Reminder status is unavailable right now." };

    // Status copy + badge.
    copyEl.textContent  = presentation.copy;
    badgeEl.textContent = presentation.badge;
    badgeEl.className   = `notif-health-badge notif-health-badge-${presentation.severity}`;

    // Single next-action button.
    const actionLabel = Object.prototype.hasOwnProperty.call(NOTIF_HEALTH_ACTION_LABEL, action)
        ? NOTIF_HEALTH_ACTION_LABEL[action]
        : null;
    if (actionLabel) {
        actionBtn.textContent = actionLabel;
        actionBtn.dataset.action = action;
        actionRow.style.display = "flex";
    } else {
        actionBtn.removeAttribute("data-action");
        actionRow.style.display = "none";
    }

}

// Runs the single next-action resolved for the current health status. Routes each
// action key to the existing affordance — no new delivery paths are introduced.
async function runNotificationHealthAction(action) {
    switch (action) {
        case "ENABLE":
        case "RESUBSCRIBE": {
            try {
                await enableDoseBuddyPush();
                showToast("Background push subscription is active on this device.", "success", 5000);
            } catch (error) {
                showToast(error.message || "Could not enable background notifications.", "warning", 8000);
            }
            await updateNotifPermissionStatus();
            await renderNotificationHealthPanel();
            break;
        }
        case "TEST_PUSH":
            if (typeof window.testDoseBuddyPushServer === "function") {
                await window.testDoseBuddyPushServer();
            } else {
                showToast("Server push test is unavailable. Refresh the page and try again.", "error", 5000);
            }
            break;
        case "RETRY":
            await renderNotificationHealthPanel();
            break;
        case "OPEN_PREFERENCES":
            // Already inside the preferences modal; nudge focus to the reminders toggle.
            document.querySelector('.toggle-switch[data-pref="medicine-reminders"]')?.focus();
            break;
        case "UNBLOCK_STEPS":
            showToast("Open your browser's site settings for DoseBuddy and set Notifications to Allow, then reopen this panel.", "info", 10000);
            break;
        case "SUPPORTED_BROWSERS":
            showToast("Background reminders need a recent Chrome, Edge, Firefox, or Safari. iOS requires installing DoseBuddy to the Home Screen.", "info", 10000);
            break;
        default:
            break;
    }
}

function openModal(id) {
    const modal    = document.getElementById(id);
    const backdrop = document.getElementById("modal-backdrop");
    if (!modal || !backdrop) return;
    if (!document.querySelector(".modal.modal-open")) storeFocusBeforeModal();
    if (_activeFocusTrap) _activeFocusTrap();
    backdrop.classList.add("backdrop-visible");
    modal.classList.add("modal-open");
    modal.setAttribute("aria-hidden", "false");
    _activeFocusTrap = createFocusTrap(modal);
    document.body.style.overflow = "hidden";
    const first = modal.querySelector("button, input, select, [tabindex]");
    if (first) setTimeout(() => {
        if (modal.classList.contains("modal-open")) first.focus();
    }, 50);
}

function closeModal(id) {
    const modal    = document.getElementById(id);
    const backdrop = document.getElementById("modal-backdrop");
    if (!modal) return;
    if (modal.dataset.submitting === "true") return;
    if (id === "modal-profile" && profileFormIsDirty() && !confirm("Discard unsaved profile changes?")) return;
    modal.classList.remove("modal-open");
    modal.setAttribute("aria-hidden", "true");
    if (_activeFocusTrap) { _activeFocusTrap(); _activeFocusTrap = null; }
    const remaining = Array.from(document.querySelectorAll(".modal.modal-open"));
    if (remaining.length) {
        const top = remaining[remaining.length - 1];
        _activeFocusTrap = createFocusTrap(top);
        top.querySelector("button, input, select, [tabindex]")?.focus();
    } else {
        if (backdrop) backdrop.classList.remove("backdrop-visible");
        document.body.style.overflow = "";
        restoreFocusAfterModal();
    }
}

function closeAllModals() {
    if (document.getElementById("modal-delete-conversation")?.classList.contains("modal-open")) return;
    if (document.getElementById("doctor-report-modal")?.classList.contains("modal-open") && doctorReportDirty) return;
    if (document.getElementById("modal-profile")?.classList.contains("modal-open") && profileFormIsDirty() && !confirm("Discard unsaved profile changes?")) return;
    document.querySelectorAll(".modal.modal-open").forEach(m => {
        if (m.dataset.submitting !== "true") {
            m.classList.remove("modal-open");
            m.setAttribute("aria-hidden", "true");
        }
    });
    if (document.querySelector(".modal.modal-open")) return;
    if (_activeFocusTrap) { _activeFocusTrap(); _activeFocusTrap = null; }
    const backdrop = document.getElementById("modal-backdrop");
    if (backdrop) backdrop.classList.remove("backdrop-visible");
    document.body.style.overflow = "";
    restoreFocusAfterModal();
}

const QUICK_SYMPTOM_MODAL_ID = "quick-symptom-modal";
let quickSymptomSubmitInFlight = false;
let quickSymptomEditId = null;
let quickSymptomEditZone = null;
let selectedQuickSymptom = null;

function quickSymptomZone() {
    const zone = String(currentUser?.timeZone || currentUser?.time_zone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); return zone; }
    catch { return "UTC"; }
}

function setQuickSymptomStatus(message, isError = false) {
    const status = document.getElementById("quick-capture-status");
    if (!status) return;
    status.textContent = message;
    status.classList.toggle("is-error", isError);
}

function setQuickSymptomLocalNow() {
    const zone = quickSymptomZone();
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date());
    const get = type => parts.find(part => part.type === type)?.value || "00";
    const onset = document.getElementById("quick-symptom-onset");
    if (onset) onset.value = `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
    const zoneNote = document.getElementById("quick-symptom-zone-note");
    if (zoneNote) zoneNote.textContent = `Times are entered in ${zone} and stored as UTC.`;
}

async function loadQuickSymptomMedications(selectedId = null, selectedName = null) {
    const select = document.getElementById("quick-symptom-medication");
    if (!select) return;
    select.replaceChildren(new Option("None selected", ""));
    try {
        const date = reminderLocalParts(new Date(), quickSymptomZone()).date;
        let medications = Array.isArray(medsCache) ? medsCache : [];
        if (!medications.length && currentUser?.id) {
            const response = await authFetch(`${API_BASE}/medications/today/${encodeURIComponent(currentUser.id)}?date=${encodeURIComponent(date)}`);
            if (response.ok) medications = await response.json();
        }
        for (const medication of medications) {
            const option = new Option(String(medication.name || "Medication"), String(medication.id));
            select.add(option);
        }
        if (selectedId != null) {
            if (![...select.options].some(option => option.value === String(selectedId))) {
                select.add(new Option(String(selectedName || "Previously selected medication"), String(selectedId)));
            }
            select.value = String(selectedId);
        }
    } catch (error) {
        console.warn("Could not load optional symptom medication choices", error);
        if (selectedId != null) {
            select.add(new Option(String(selectedName || "Previously selected medication"), String(selectedId)));
            select.value = String(selectedId);
        }
        setQuickSymptomStatus("Medication choices could not be loaded. You can still save without selecting one.", true);
    }
}

function openQuickSymptomModal(editEntry = null) {
    if (!currentUser || currentUser.role?.toUpperCase() !== "PATIENT") return;
    const form = document.getElementById("quick-symptom-capture");
    if (!form) return;
    form.reset();
    quickSymptomSubmitInFlight = false;
    quickSymptomEditId = editEntry ? Number(editEntry.id) : null;
    quickSymptomEditZone = editEntry?.timeZone || null;
    const modal = document.getElementById(QUICK_SYMPTOM_MODAL_ID);
    if (modal) modal.dataset.submitting = "false";
    const severity = document.getElementById("quick-symptom-severity");
    if (severity) severity.value = "5";
    const severityValue = document.getElementById("quick-symptom-severity-value");
    if (severityValue) severityValue.value = "5";
    const noteCount = document.getElementById("quick-symptom-notes-count");
    if (noteCount) noteCount.textContent = "0 / 500";
    setQuickSymptomStatus("");
    setQuickSymptomLocalNow();
    const title = document.getElementById("quick-symptom-title");
    if (title) title.textContent = editEntry ? "Edit symptom" : "Log a symptom";
    const save = document.getElementById("quick-symptom-save");
    if (save) save.textContent = editEntry ? "Save changes" : "Save symptom";
    if (editEntry) {
        document.getElementById("quick-symptom-text").value = String(editEntry.symptom || "");
        if (severity) severity.value = String(editEntry.severity);
        if (severityValue) severityValue.value = String(editEntry.severity);
        document.getElementById("quick-symptom-onset").value = formatWallDateTime(editEntry.onsetAt, quickSymptomEditZone || quickSymptomZone());
        document.getElementById("quick-symptom-notes").value = String(editEntry.notes || "");
        if (noteCount) noteCount.textContent = `${String(editEntry.notes || "").length} / 500`;
        const zoneNote = document.getElementById("quick-symptom-zone-note");
        if (zoneNote) zoneNote.textContent = `Times are entered in ${quickSymptomEditZone || quickSymptomZone()} and stored as UTC.`;
    }
    openModal(QUICK_SYMPTOM_MODAL_ID);
    setTimeout(() => document.getElementById("quick-symptom-text")?.focus(), 60);
    loadQuickSymptomMedications(editEntry?.medicationId, editEntry?.medicationName);
}

function formatQuickSymptomTime(value, zone) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "Time unavailable";
    try {
        return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: zone || "UTC" }).format(date);
    } catch {
        return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(date);
    }
}

async function refreshQuickSymptomSection() {
    const section = document.getElementById("quick-symptom-recent");
    const content = document.getElementById("quick-symptom-recent-content");
    if (!section || !content) return;
    const isPatient = currentUser?.role?.toUpperCase() === "PATIENT";
    section.hidden = !isPatient;
    if (!isPatient) return;
    content.setAttribute("aria-busy", "true");
    content.replaceChildren(Object.assign(document.createElement("p"), { className: "quick-symptom-muted", textContent: "Loading recent records…" }));
    try {
        const response = await authFetch(`${API_BASE}/quick-symptoms`);
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || "Could not load recent symptom records.");
        const entries = await response.json();
        content.replaceChildren();
        if (!Array.isArray(entries) || entries.length === 0) {
            content.append(Object.assign(document.createElement("p"), { className: "quick-symptom-muted", textContent: "No symptoms recorded yet." }));
            return;
        }
        const list = document.createElement("ul");
        list.className = "quick-symptom-list";
        for (const entry of entries.slice(0, 3)) {
            const item = document.createElement("li");
            const summary = document.createElement("div");
            summary.className = "quick-symptom-summary";
            const title = document.createElement("strong");
            title.textContent = String(entry.symptom || "Symptom");
            const detail = document.createElement("span");
            detail.textContent = `Severity ${Number(entry.severity)}/10 · ${formatQuickSymptomTime(entry.onsetAt, entry.timeZone)}`;
            summary.append(title, detail);
            if (entry.medicationName) {
                const medication = document.createElement("span");
                medication.className = "quick-symptom-muted";
                medication.textContent = `Medication selected: ${entry.medicationName}`;
                summary.append(medication);
            }
            const actions = document.createElement("div");
            actions.className = "quick-symptom-actions";
            const detailsBtn = document.createElement("button");
            detailsBtn.type = "button";
            detailsBtn.className = "quick-symptom-icon quick-symptom-details";
            detailsBtn.textContent = "i";
            detailsBtn.setAttribute("aria-label", `View full details for ${String(entry.symptom || "symptom")} record`);
            detailsBtn.setAttribute("title", "View symptom details");
            detailsBtn.addEventListener("click", () => openSymptomDetail(Number(entry.id)));
            const deleteBtn = document.createElement("button");
            deleteBtn.type = "button";
            deleteBtn.className = "quick-symptom-icon quick-symptom-delete";
            deleteBtn.innerHTML = DELETE_ICON_SVG;
            deleteBtn.setAttribute("aria-label", `Delete ${String(entry.symptom || "symptom")} record`);
            deleteBtn.setAttribute("title", "Delete symptom record");
            deleteBtn.addEventListener("click", () => confirmQuickSymptomDelete(Number(entry.id)));
            actions.append(detailsBtn, deleteBtn);
            item.append(summary, actions);
            list.append(item);
        }
        content.append(list);
    } catch (error) {
        content.replaceChildren();
        const message = document.createElement("p");
        message.className = "quick-symptom-muted is-error";
        message.textContent = error.message || "Could not load recent symptom records.";
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "btn btn-secondary quick-symptom-retry";
        retry.textContent = "Retry";
        retry.addEventListener("click", refreshQuickSymptomSection, { once: true });
        content.append(message, retry);
    } finally {
        content.setAttribute("aria-busy", "false");
    }
}

let symptomDetailRequestId = 0;
async function openSymptomDetail(id) {
    const body = document.getElementById("symptom-detail-body");
    const modal = document.getElementById("symptom-detail-modal");
    if (!body || !modal) { showToast("Symptom details are unavailable on this page. Please refresh and try again.", "error"); return; }
    if (!Number.isSafeInteger(id) || id < 1) { showToast("Invalid symptom record.", "error"); return; }
    const requestId = ++symptomDetailRequestId;
    selectedQuickSymptom = null;
    const editButton = document.getElementById("symptom-detail-edit");
    if (editButton) editButton.disabled = true;
    body.setAttribute("aria-busy", "true");
    body.replaceChildren(Object.assign(document.createElement("p"), { className: "quick-symptom-muted", textContent: "Loading…" }));
    openModal("symptom-detail-modal");
    try {
        const response = await authFetch(`${API_BASE}/quick-symptoms/${id}`);
        if (requestId !== symptomDetailRequestId) return;
        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            if (requestId !== symptomDetailRequestId) return;
            body.replaceChildren(Object.assign(document.createElement("p"), { className: "quick-symptom-muted is-error", textContent: err.message || "Could not load symptom record." }));
            return;
        }
        const entry = await response.json();
        if (requestId !== symptomDetailRequestId) return;
        selectedQuickSymptom = entry;
        body.replaceChildren();
        const dl = document.createElement("dl");
        dl.className = "symptom-detail-list";
        const addRow = (term, value) => {
            if (value == null || value === "") return;
            const dt = document.createElement("dt");
            dt.textContent = term;
            const dd = document.createElement("dd");
            dd.textContent = String(value);
            dl.append(dt, dd);
        };
        addRow("Symptom", entry.symptom);
        addRow("Severity", `${Number(entry.severity)} / 10`);
        addRow("Started", formatQuickSymptomTime(entry.onsetAt, entry.timeZone));
        if (entry.medicationName) addRow("Medication", entry.medicationName);
        if (entry.notes) addRow("Notes", entry.notes);
        body.append(dl);
        if (editButton) editButton.disabled = false;
    } catch (error) {
        if (requestId === symptomDetailRequestId) body.replaceChildren(Object.assign(document.createElement("p"), { className: "quick-symptom-muted is-error", textContent: error.message || "Could not load symptom record." }));
    } finally {
        if (requestId === symptomDetailRequestId) body.setAttribute("aria-busy", "false");
    }
}

function editSelectedQuickSymptom() {
    if (!selectedQuickSymptom) return;
    const entry = selectedQuickSymptom;
    closeModal("symptom-detail-modal");
    openQuickSymptomModal(entry);
}

function confirmQuickSymptomDelete(id) {
    if (!Number.isSafeInteger(id) || id < 1) return;
    selectedQuickSymptom = { id };
    const status = document.getElementById("symptom-delete-status");
    if (status) status.textContent = "";
    openModal("symptom-delete-modal");
}

let quickSymptomDeleteInFlight = false;
async function deleteSelectedQuickSymptom() {
    const id = Number(selectedQuickSymptom?.id);
    if (quickSymptomDeleteInFlight || !Number.isSafeInteger(id) || id < 1) return;
    const button = document.getElementById("symptom-delete-confirm");
    const modal = document.getElementById("symptom-delete-modal");
    const status = document.getElementById("symptom-delete-status");
    quickSymptomDeleteInFlight = true;
    if (modal) modal.dataset.submitting = "true";
    if (button) button.disabled = true;
    if (status) status.textContent = "Deleting…";
    try {
        const response = await authFetch(`${API_BASE}/quick-symptoms/${id}`, { method: "DELETE" });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || "Could not delete symptom record.");
        if (modal) modal.dataset.submitting = "false";
        closeModal("symptom-delete-modal");
        selectedQuickSymptom = null;
        showToast("Symptom record deleted.", "success");
        refreshQuickSymptomSection();
    } catch (error) {
        if (status) status.textContent = error.message || "Could not delete symptom record.";
    } finally {
        quickSymptomDeleteInFlight = false;
        if (modal) modal.dataset.submitting = "false";
        if (button) button.disabled = false;
    }
}


async function submitQuickSymptom(event) {
    event.preventDefault();
    if (quickSymptomSubmitInFlight) return;
    const symptomField = document.getElementById("quick-symptom-text");
    const severityField = document.getElementById("quick-symptom-severity");
    const onsetField = document.getElementById("quick-symptom-onset");
    const medicationField = document.getElementById("quick-symptom-medication");
    const notesField = document.getElementById("quick-symptom-notes");
    const symptom = symptomField?.value.trim() || "";
    const severity = Number(severityField?.value);
    if (!symptom || symptom.length > 120) { setQuickSymptomStatus("Enter a symptom using 1 to 120 characters.", true); symptomField?.focus(); return; }
    if (!Number.isInteger(severity) || severity < 1 || severity > 10) { setQuickSymptomStatus("Choose a severity from 1 to 10.", true); severityField?.focus(); return; }
    let onsetAt;
    try {
        onsetAt = wallTimeToIso(onsetField?.value || "", quickSymptomEditZone || quickSymptomZone());
    } catch (error) {
        setQuickSymptomStatus(error.message || "Choose a valid start date and time.", true);
        onsetField?.focus();
        return;
    }
    const saveButton = document.getElementById("quick-symptom-save");
    const modal = document.getElementById(QUICK_SYMPTOM_MODAL_ID);
    const form = document.getElementById("quick-symptom-capture");
    quickSymptomSubmitInFlight = true;
    if (modal) modal.dataset.submitting = "true";
    if (saveButton) { saveButton.disabled = true; saveButton.textContent = "Saving…"; }
    form?.querySelectorAll("button, input, select, textarea").forEach(control => { control.disabled = true; });
    setQuickSymptomStatus("Saving your record…");
    try {
        const response = await authFetch(`${API_BASE}/quick-symptoms${quickSymptomEditId ? `/${quickSymptomEditId}` : ""}`, {
            method: quickSymptomEditId ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ symptom, severity, onsetAt, timeZone: quickSymptomEditZone || quickSymptomZone(), medicationId: medicationField?.value ? Number(medicationField.value) : null, notes: notesField?.value || null })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.message || "Your symptom record could not be saved. Try again.");
        if (modal) modal.dataset.submitting = "false";
        closeModal(QUICK_SYMPTOM_MODAL_ID);
        showToast(quickSymptomEditId ? "Symptom record updated." : "Symptom record saved.", "success");
        quickSymptomEditId = null;
        quickSymptomEditZone = null;
        refreshQuickSymptomSection();
    } catch (error) {
        setQuickSymptomStatus(`${error.message || "Save failed."} Your entries are still here; you can retry.`, true);
    } finally {
        quickSymptomSubmitInFlight = false;
        if (modal) modal.dataset.submitting = "false";
        form?.querySelectorAll("button, input, select, textarea").forEach(control => { control.disabled = false; });
        if (saveButton) { saveButton.disabled = false; saveButton.textContent = quickSymptomEditId ? "Save changes" : "Save symptom"; }
    }
}

function setupQuickSymptomLogging() {
    document.querySelectorAll("[data-open-quick-symptom]").forEach(button => button.addEventListener("click", () => openQuickSymptomModal()));
    document.getElementById("symptom-detail-edit")?.addEventListener("click", editSelectedQuickSymptom);
    document.getElementById("symptom-delete-confirm")?.addEventListener("click", deleteSelectedQuickSymptom);
    document.getElementById("quick-symptom-capture")?.addEventListener("submit", submitQuickSymptom);
    document.getElementById("quick-symptom-severity")?.addEventListener("input", event => {
        const value = document.getElementById("quick-symptom-severity-value");
        if (value) value.value = event.currentTarget.value;
    });
    document.getElementById("quick-symptom-notes")?.addEventListener("input", event => {
        const count = document.getElementById("quick-symptom-notes-count");
        if (count) count.textContent = `${event.currentTarget.value.length} / 500`;
    });
    document.querySelectorAll(`#${QUICK_SYMPTOM_MODAL_ID} [data-modal]`).forEach(button => button.addEventListener("click", () => closeModal(QUICK_SYMPTOM_MODAL_ID)));
    document.querySelectorAll("#symptom-detail-modal [data-modal], #symptom-delete-modal [data-modal]").forEach(button => button.addEventListener("click", () => closeModal(button.dataset.modal)));
}

function setupProfileDropdown() {
    const avatarBtn  = document.getElementById("nav-user-avatar");
    const dropdown   = document.getElementById("profile-dropdown");
    if (!avatarBtn || !dropdown) return;

    const setOpen = (open, restoreFocus = false) => {
        dropdown.classList.toggle("pd-open", open);
        dropdown.setAttribute("aria-hidden", String(!open));
        dropdown.inert = !open;
        avatarBtn.setAttribute("aria-expanded", String(open));
        if (open) setTimeout(() => {
            if (dropdown.classList.contains("pd-open")) dropdown.querySelector('[role="menuitem"]')?.focus();
        }, 0);
        else if (restoreFocus) avatarBtn.focus();
    };

    avatarBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        setOpen(!dropdown.classList.contains("pd-open"));
    });

    document.addEventListener("click", (e) => {
        if (!dropdown.contains(e.target) && e.target !== avatarBtn) {
            setOpen(false);
        }
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && dropdown.classList.contains("pd-open")) setOpen(false, true);
    });

    const backdrop = document.getElementById("modal-backdrop");
    if (backdrop) backdrop.addEventListener("click", closeAllModals);

    document.querySelectorAll(".modal-close, [data-modal]").forEach(btn => {
        btn.addEventListener("click", () => {
            const target = btn.dataset.modal;
            if (target) closeModal(target);
        });
    });

    document.getElementById("pd-profile-btn")?.addEventListener("click", () => {
        setOpen(false, true);
        openProfileSettingsModal();
    });

    document.getElementById("pd-notif-btn")?.addEventListener("click", () => {
        setOpen(false, true);
        openNotifPrefsModal();
    });

    document.getElementById("pd-help-btn")?.addEventListener("click", () => {
        setOpen(false, true);
        openModal("modal-help");
    });

    document.getElementById("pd-privacy-btn")?.addEventListener("click", () => {
        setOpen(false, true);
        openPrivacyModal();
    });

    document.getElementById("pd-care-safety-btn")?.addEventListener("click", () => {
        setOpen(false, true);
        openCareSafetyModal();
    });

    document.getElementById("pd-logout-btn")?.addEventListener("click", () => {
        setOpen(false, true);
        openModal("modal-logout");
    });

    document.getElementById("confirm-logout-btn")?.addEventListener("click", () => {
        closeAllModals();
        doLogoutAction();
    });

    document.getElementById("help-copy-email")?.addEventListener("click", () => {
        navigator.clipboard.writeText("dosebuddySupport@gmail.com").then(() => {
            showToast("Email copied to clipboard!", "success", 2000);
        }).catch(() => {
            showToast("dosebuddySupport@gmail.com", "info", 3000);
        });
    });
}

async function doLogoutAction() {
    try { await disconnectBrowserPush(); } catch { /* Continue signing out. */ }
    if (getAccessToken()) await authFetch(`${API_BASE}/auth/logout`, { method: "POST" }).catch(() => {});
    stopReminderAudio(); // Stop any active reminder audio (mirrors doLogout in setupNav)
    currentUser = null;
    caregiverChatReset();
    stopEmergencyLocationWatch();
    clearCachedUserData();
    _notifSyncEpoch++;
    resetAiConversationForSession();
    saveToLS(LS_CURRENT_USER_KEY, null);
    clearTokens(); // Clear JWT tokens
    // Clear all notification dedup state so the next login starts fresh
    firedReminderKeys.clear();
    firedMissedAlertKeys.clear();
    _lastScheduledDate = "";
    clearScheduledTimeouts();
    clearMissTimeouts(); // Stop any pending 5-min miss-window timers
    // Stop the checkReminders safety-net interval — it is restarted on next login
    if (_reminderIntervalId) { clearInterval(_reminderIntervalId); _reminderIntervalId = null; }
    // Clear in-app notification panel from memory (localStorage stays for next login)
    notifStore = [];
    refreshNotifBadge();
    medsCache = [];
    medsCacheDate = null;
    showAuthView();
}

function updateProfileDropdown() {
    if (!currentUser) return;
    const name  = currentUser.name  || "User";
    const email = currentUser.email || "";
    const role  = currentUser.role  || "";

    const pdAvatar = document.getElementById("pd-avatar");
    const pdName   = document.getElementById("pd-name");
    const pdEmail  = document.getElementById("pd-email");
    const pdRole   = document.getElementById("pd-role");

    if (pdAvatar) pdAvatar.textContent = name.charAt(0).toUpperCase();
    if (pdName)   pdName.textContent   = name;
    if (pdEmail)  pdEmail.textContent  = email;
    if (pdRole)   pdRole.textContent   =
        role === "PATIENT"   ? "Patient" :
        role === "CAREGIVER" ? "Caregiver" : role;
}

function normalizeDateInput(val) {
    if (!val) return "";
    if (typeof val === "string") {
        const trimmed = val.trim();
        const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
        if (match) return match[1];
        const d = new Date(trimmed);
        if (!isNaN(d.getTime())) {
            const year = d.getUTCFullYear();
            const month = String(d.getUTCMonth() + 1).padStart(2, "0");
            const day = String(d.getUTCDate()).padStart(2, "0");
            return `${year}-${month}-${day}`;
        }
        return "";
    }
    if (val instanceof Date && !isNaN(val.getTime())) {
        const year = val.getFullYear();
        const month = String(val.getMonth() + 1).padStart(2, "0");
        const day = String(val.getDate()).padStart(2, "0");
        return `${year}-${month}-${day}`;
    }
    return "";
}

const profileFormFields = ["ps-name", "ps-phone", "ps-dob", "ps-gender", "ps-emergency"];
let profileFormBaseline = "";
function profileFormSnapshot() {
    return JSON.stringify(profileFormFields.map(id => document.getElementById(id)?.value ?? ""));
}
function setupLanguageControls() {
    const authSelect = document.getElementById("auth-language");
    const profileSelect = document.getElementById("language-select");
    const search = document.getElementById("language-search");
    const status = document.getElementById("language-save-status");
    const optionLabel = language => `${language.nativeName} (${language.name})${language.status === "pending" ? ` — ${translate("profile.translationPending")}` : ""}`;
    const populate = (select, query = "") => {
        if (!select) return;
        const chosen = getLanguage();
        select.replaceChildren(...languages.filter(language =>
            (language.status !== "pending" || language.code === chosen) &&
            (`${language.nativeName} ${language.name} ${language.code}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()) || language.code === chosen)
        ).map(language => new Option(optionLabel(language), language.code)));
        select.value = chosen;
    };
    populate(authSelect);
    populate(profileSelect);
    search?.addEventListener("input", () => populate(profileSelect, search.value.trim()));
    document.addEventListener("dosebuddy:languagechange", () => {
        populate(authSelect);
        populate(profileSelect, search?.value.trim());
        const otpForm = document.getElementById("otp-verify-form");
        if (otpForm?.style.display === "block" && pendingOtpEmail) {
            document.getElementById("otp-subtitle").textContent = translate("auth.checkEmailAddress", { email: pendingOtpEmail });
        }
        if (currentUser) {
            updateGreeting();
            waterTracker.refreshLanguage();
            if (lastStreakData) applyStreakToUI(lastStreakData, false);
            if (weeklyChart) {
                weeklyChart.data.datasets[0].label = translate("dashboard.taken");
                weeklyChart.data.datasets[1].label = translate("dashboard.missed");
                weeklyChart.update("none");
            }
        }
    });
    authSelect?.addEventListener("change", () => setLanguage(authSelect.value).catch(() => {}));
    profileSelect?.addEventListener("change", async () => {
        if (!currentUser) return;
        languagePreferenceRevision++;
        const accountId = currentUser.id;
        const previous = getLanguage();
        const selected = profileSelect.value;
        if (!currentUser.languageSyncAvailable) {
            await setLanguage(selected);
            currentUser.language = selected;
            saveToLS(LS_CURRENT_USER_KEY, currentUser);
            if (status) status.textContent = translate("profile.deviceOnly");
            return;
        }
        languageSavePending = true;
        profileSelect.disabled = true;
        try {
            await setLanguage(selected);
            if (status) status.textContent = translate("profile.saving");
            const response = await authFetch(`${API_BASE}/user/language`, {
                method: "PUT", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ language: selected })
            });
            if (!response.ok) {
                const problem = await response.json().catch(() => ({}));
                if (response.status === 503 && problem.code === "LANGUAGE_MIGRATION_REQUIRED") {
                    if (currentUser?.id !== accountId) return;
                    currentUser.languageSyncAvailable = false;
                    currentUser.language = selected;
                    saveToLS(LS_CURRENT_USER_KEY, currentUser);
                    if (status) status.textContent = translate("profile.deviceOnly");
                    return;
                }
                throw new Error("Language save failed");
            }
            const saved = await response.json().catch(() => ({}));
            if (saved.language !== selected || currentUser?.id !== accountId) throw new Error("Language save was not confirmed");
            currentUser.language = selected;
            _profileFetchedAt = Date.now();
            saveToLS(LS_CURRENT_USER_KEY, currentUser);
            if (status) status.textContent = translate("profile.languageSaved");
        } catch (error) {
            if (currentUser?.id !== accountId) return;
            await setLanguage(previous);
            if (status) status.textContent = translate("profile.languageSaveFailed");
        } finally {
            languageSavePending = false;
            profileSelect.disabled = false;
        }
    });
}
function profileFormIsDirty() {
    return Boolean(profileFormBaseline && profileFormSnapshot() !== profileFormBaseline);
}

async function openProfileSettingsModal() {
    if (!currentUser || !currentUser.id) {
        showToast("Please log in first.", "error");
        return;
    }

    // FIX Issue 2: Populate the modal immediately from the in-memory
    // currentUser (already enriched on login/page-load via fetchFullProfile).
    // This makes the profile settings appear instantly — no network wait.
    // A background refresh then silently updates the form if anything changed
    // since the last fetch.
    function _populateProfileForm(profile) {
        const preview = document.getElementById("profile-avatar-preview");
        const pName   = document.getElementById("profile-avatar-name");
        const pRole   = document.getElementById("profile-avatar-role");

        const name = profile.name || "";
        if (preview) preview.textContent = (name || "U").charAt(0).toUpperCase();
        if (pName)   pName.textContent   = name || "User";
        if (pRole)   pRole.textContent   = profile.role === "CAREGIVER" ? "Caregiver" : "Patient";

        const textFields = {
            "ps-name":      profile.name            || "",
            "ps-email":     profile.email           || "",
            "ps-phone":     profile.phone           || "",
            "ps-dob":       normalizeDateInput(profile.dob),
            "ps-emergency": profile.emergencyContact || ""
        };
        Object.entries(textFields).forEach(([id, val]) => {
            const el = document.getElementById(id);
            if (el) el.value = val;
        });

        const genderEl = document.getElementById("ps-gender");
        if (genderEl) {
            const normalized = normalizeGenderValue(profile.gender || "");
            genderEl.value = normalized;
            if (normalized && genderEl.value !== normalized) {
                console.warn("Gender value not found in options:", normalized);
                genderEl.value = "";
            }
        }

        const nameInput = document.getElementById("ps-name");
        if (nameInput) {
            const fresh = nameInput.cloneNode(true);
            nameInput.parentNode.replaceChild(fresh, nameInput);
            fresh.addEventListener("input", () => {
                const v = fresh.value.trim();
                if (preview) preview.textContent = (v || "U").charAt(0).toUpperCase();
                if (pName)   pName.textContent   = v || "User";
            });
        }
        profileFormBaseline = profileFormSnapshot();
    }

    // Step 1 — show immediately from cached currentUser (zero latency)
    _populateProfileForm(currentUser);
    document.getElementById("language-search").value = "";
    document.getElementById("language-save-status").textContent = "";
    openModal("modal-profile");

    if (Date.now() - _profileFetchedAt < 60000) return;

    // Step 2 — background refresh: silently re-fetch and update the form
    // if the server has newer data. Never blocks the modal from opening.
    const profileAccountId = currentUser.id;
    const languageRevisionAtFetch = languagePreferenceRevision;
    try {
        const res = await authFetch(`${API_BASE}/user/profile/${profileAccountId}`);
        if (!res.ok) return; // stale data already shown — that's fine
        const profile = await res.json();
        if (currentUser?.id !== profileAccountId) return;
        _profileFetchedAt = Date.now();

        currentUser = { ...currentUser, ...profile,
            language: languageSavePending || languageRevisionAtFetch !== languagePreferenceRevision
                ? currentUser.language : profile.languageSyncAvailable ? profile.language : initialLanguage() };
        if (!languageSavePending && languageRevisionAtFetch === languagePreferenceRevision) setLanguage(currentUser.language).catch(() => {});
        saveToLS(LS_CURRENT_USER_KEY, currentUser);

        // Only update the form if the modal is still open
        if (document.getElementById("modal-profile")?.classList.contains("modal-open") && !profileFormIsDirty()) {
            _populateProfileForm(profile);
        }
    } catch (err) {
        // Background refresh failed — user is still looking at cached data, fine
        console.warn("[Profile] Background refresh failed (non-fatal):", err.message);
    }
}

function normalizeGenderValue(raw) {
    if (!raw) return "";
    const map = {
        "male":              "Male",
        "female":            "Female",
        "other":             "Other",
        "prefer-not":        "Prefer not to say",
        "prefer not to say": "Prefer not to say",
        "Male":              "Male",
        "Female":            "Female",
        "Other":             "Other",
        "Prefer not to say": "Prefer not to say"
    };
    return map[raw] || raw;
}

document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("ps-save-btn")?.addEventListener("click", async () => {
        if (!currentUser || !currentUser.id) {
            showToast("Please log in first.", "error");
            return;
        }

        const name  = document.getElementById("ps-name")?.value.trim();
        const email = document.getElementById("ps-email")?.value.trim();

        if (!name) { showToast("Please enter your full name.", "error"); return; }
        if (email && !email.includes("@")) { showToast("Please enter a valid email.", "error"); return; }

        const updateData = {
            name,
            phone:            document.getElementById("ps-phone")?.value.trim()     || "",
            dob:              normalizeDateInput(document.getElementById("ps-dob")?.value),
            gender:           document.getElementById("ps-gender")?.value            || "",
            emergencyContact: document.getElementById("ps-emergency")?.value.trim()  || ""
        };

        const saveBtn = document.getElementById("ps-save-btn");
        if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Saving..."; }

        try {
            const res = await authFetch(`${API_BASE}/user/profile/${currentUser.id}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(updateData)
            });

            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                throw new Error(data.message || "Failed to update profile");
            }

            const updatedProfile = await res.json();

            currentUser = { ...currentUser, ...updatedProfile };
            saveToLS(LS_CURRENT_USER_KEY, currentUser);

            updateUserMenuInfo();
            updateProfileDropdown();

            profileFormBaseline = profileFormSnapshot();
            closeModal("modal-profile");
            showToast("Profile updated successfully!", "success");
        } catch (err) {
            console.error("Error updating profile:", err);
            showToast(err.message || "Failed to update profile.", "error");
        } finally {
            if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "Save Changes"; }
        }
    });
});

function openNotifPrefsModal() {
    const waterRow = document.getElementById("notif-water-row");
    if (waterRow) waterRow.hidden = currentUser?.role?.toUpperCase() !== "PATIENT";
    const saved = loadFromLS(NOTIF_PREFS_KEY, {
        "medicine-reminders": true,
        "missed-alerts":      true,
        "daily-summary":      false,
        "sound-alerts":       true,
    });

    document.querySelectorAll(".toggle-switch[data-pref]").forEach(btn => {
        const pref = btn.dataset.pref;
        const on   = saved[pref] !== undefined ? saved[pref] : btn.classList.contains("active");
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-checked", String(on));
    });

    // Refresh the live permission status row each time the modal opens
    updateNotifPermissionStatus();

    // Refresh the evidence-based Reminder Delivery Health panel (async; never throws).
    renderNotificationHealthPanel();

    // Reset previous test output messages
    const soundResultEl = document.getElementById("notif-test-sound-result");
    if (soundResultEl) soundResultEl.style.display = "none";
    const notifResultEl = document.getElementById("notif-test-notification-result") || document.getElementById("notif-test-result");
    if (notifResultEl) notifResultEl.style.display = "none";

    // Update sound status text if element exists (for legacy/test harness compatibility)
    const soundStatusEl = document.getElementById("notif-sound-status-text");
    if (soundStatusEl) {
        if (audioUnlocked) {
            soundStatusEl.textContent = "Sound unlocked — use Test Sound to confirm";
        } else {
            soundStatusEl.textContent = "Tap Test Sound to unlock reminder sounds in this browser";
        }
    }

    openModal("modal-notif");
}

document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll(".toggle-switch[data-pref]").forEach(btn => {
        btn.addEventListener("click", () => {
            const isOn = btn.classList.toggle("active");
            btn.setAttribute("aria-checked", String(isOn));
        });
    });

    waterTracker.init();
    document.getElementById("notif-water-settings-btn")?.addEventListener("click", () => {
        closeModal("modal-notif");
        switchView("dashboard-view");
        waterTracker.openSettings();
    });

    document.getElementById("notif-save-btn")?.addEventListener("click", async () => {
        const prefs = {};
        document.querySelectorAll(".toggle-switch[data-pref]").forEach(btn => {
            prefs[btn.dataset.pref] = btn.classList.contains("active");
        });
        saveToLS(NOTIF_PREFS_KEY, prefs);
        // Saving this panel is not consent to another browser prompt. Keep a
        // pending opt-in banner from reappearing as soon as the modal closes;
        // users can still enable push explicitly from the permission row.
        if ("Notification" in window && Notification.permission === "default") {
            suppressNotificationPermissionPrompt();
            const banner = document.getElementById("notif-permission-banner");
            if (banner) { banner.classList.remove("notif-banner-visible"); setTimeout(() => banner.remove(), 300); }
        }
        closeModal("modal-notif");
        showToast("Notification preferences saved!", "success");
    });

    // "Enable Notifications" button inside the preferences modal
    document.getElementById("notif-perm-enable-btn")?.addEventListener("click", async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
            await enableDoseBuddyPush();
            updateNotifPermissionStatus();
            renderNotificationHealthPanel();
            showToast("Background push subscription is active on this device.", "success", 5000);
            const banner = document.getElementById("notif-permission-banner");
            if (banner) { banner.classList.remove("notif-banner-visible"); setTimeout(() => banner.remove(), 300); }
            scheduleMedicineReminders();
        } catch (error) {
            updateNotifPermissionStatus();
            renderNotificationHealthPanel();
            showToast(error.message || "Could not enable background notifications.", "warning", 8000);
        } finally {
            button.disabled = false;
        }
    });

    // Reminder Delivery Health panel — single next-action button. The action key is
    // set by renderNotificationHealthPanel() from resolveNotificationStatus().
    document.getElementById("notif-health-action-btn")?.addEventListener("click", async event => {
        const button = event.currentTarget;
        const action = button.dataset.action;
        if (!action) return;
        button.disabled = true;
        try {
            await runNotificationHealthAction(action);
        } finally {
            button.disabled = false;
        }
    });

    // Helper to preserve backward compatibility for automated tests and gesture priming
    function _enableSoundLegacy() {
        playReminderSound("Enable sound");
    }

    // ── "Test Sound" button ────────────────────────────────────────────────
    // Plays the actual reminder sound used by DoseBuddy, respects sound preference,
    // handles autoplay policies gracefully via primeAudioElement().
    document.getElementById("notif-test-sound-btn")?.addEventListener("click", async () => {
        const resultEl = document.getElementById("notif-test-sound-result");
        const btn      = document.getElementById("notif-test-sound-btn");
        function showResult(msg, color) {
            if (!resultEl) return;
            resultEl.textContent = msg;
            resultEl.style.color = color;
            resultEl.style.display = "block";
            setTimeout(() => { if (resultEl) resultEl.style.display = "none"; }, 5000);
        }

        // Respect the Sound Alerts preference (check live modal toggle or saved settings)
        const soundToggle = document.querySelector('.toggle-switch[data-pref="sound-alerts"]');
        const soundAlertsOn = soundToggle
            ? soundToggle.classList.contains("active")
            : (loadFromLS(NOTIF_PREFS_KEY, { "sound-alerts": true })["sound-alerts"] !== false);

        if (!soundAlertsOn) {
            showResult("⚠ Sound alerts are turned off. Enable Sound Alerts above to hear reminders.", "var(--warning, #d97706)");
            return;
        }

        if (btn) {
            btn.disabled = true;
            btn.textContent = "Playing…";
        }

        try {
            await primeAudioElement(); // Prime the HTML audio element on this user gesture
            const played = _playNotifSound("Test sound");
            if (played) {
                showResult("✓ Reminder sound played successfully!", "var(--success, #16a34a)");
            } else {
                showResult("⚠ Audio playback blocked by browser. Tap 'Test Sound' again to allow sound.", "var(--warning, #d97706)");
            }
        } catch (e) {
            showResult(`❌ Sound error: ${e.message}`, "var(--error, #e53e3e)");
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = "Test Sound";
            }
        }
    });

    // ── "Test Browser Notification" button ─────────────────────────────────
    // Requests browser notification permission if not yet granted, sends a real
    // test browser notification if granted, explains how to unblock if denied,
    // handles unsupported browsers gracefully, and distinguishes from background push.
    const testNotifBtn = document.getElementById("notif-test-notification-btn") || document.getElementById("notif-test-btn");
    testNotifBtn?.addEventListener("click", async () => {
        const resultEl = document.getElementById("notif-test-notification-result") || document.getElementById("notif-test-result");
        const btn      = document.getElementById("notif-test-notification-btn") || document.getElementById("notif-test-btn");

        function showResult(msg, color, timeoutMs = 8000) {
            if (!resultEl) return;
            resultEl.textContent = msg;
            resultEl.style.color = color;
            resultEl.style.display = "block";
            if (timeoutMs > 0) {
                setTimeout(() => { if (resultEl) resultEl.style.display = "none"; }, timeoutMs);
            }
        }

        // 1. Browser support check
        if (!("Notification" in window)) {
            showResult("❌ Browser notifications are not supported in this browser. DoseBuddy in-app alerts and sounds will still work.", "var(--error, #e53e3e)", 10000);
            return;
        }

        // 2. Permission check
        let perm = Notification.permission;
        if (perm === "denied") {
            showResult("⚠ Notifications are blocked. To enable them, click the lock or site settings icon next to the URL in your browser's address bar and set Notifications to 'Allow'.", "var(--warning, #d97706)", 10000);
            return;
        }

        if (btn) {
            btn.disabled = true;
            btn.textContent = "Testing…";
        }

        try {
            // Request permission if not yet granted
            if (perm !== "granted") {
                try {
                    perm = await Notification.requestPermission();
                } catch (reqErr) {
                    console.warn("[DoseBuddy] Notification.requestPermission error:", reqErr);
                }
                if (typeof updateNotifPermissionStatus === "function") {
                    updateNotifPermissionStatus();
                }
            }

            if (perm === "denied") {
                showResult("⚠ Notifications are blocked. To enable them, click the lock or site settings icon next to the URL in your browser's address bar and set Notifications to 'Allow'.", "var(--warning, #d97706)", 10000);
                return;
            }

            if (perm !== "granted") {
                showResult("⚠ Notification permission was not granted. Please allow notification permission to receive reminders.", "var(--warning, #d97706)", 8000);
                return;
            }

            // 3. Send real test browser notification
            const notifTitle = "DoseBuddy Reminder Test ✓";
            const notifOptions = {
                body: "Browser notifications are working! You will receive your scheduled dose reminders.",
                tag: "dosebuddy-test-" + Date.now(),
            };

            const result = await showDoseBuddySystemNotification(notifTitle, notifOptions);
            if (result && result.ok) {
                const methodLabel = result.method === "service-worker" ? "via Service Worker" : "directly";
                showResult(`✓ Test notification sent successfully (${methodLabel})! Check your notification area.`, "var(--success, #16a34a)", 6000);
            } else if (result && result.reason === "permission-denied") {
                showResult("⚠ Notifications are blocked. To allow them, click the lock icon in your browser's address bar and allow notifications.", "var(--warning, #d97706)", 10000);
            } else if (result && result.reason === "unsupported") {
                showResult("❌ Notifications are not supported in this browser.", "var(--error, #e53e3e)", 8000);
            } else {
                showResult(`⚠ Browser notification could not be shown (${result?.reason || 'restricted'}). In-app reminders and sound alerts will still work.`, "var(--warning, #d97706)", 8000);
            }
        } catch (err) {
            console.error("[DoseBuddy] Notification test failed:", err);
            showResult(`❌ Error testing notification: ${err.message}`, "var(--error, #e53e3e)", 7000);
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = "Test browser alert";
            }
        }
    });

    // Retain background push test function for dev tools and health action without cluttering the main UI
    async function testBackgroundPushDirect() {
        if (!currentUser) {
            showToast("Sign in before testing background push.", "warning", 4000);
            return;
        }
        try {
            const registration = await navigator.serviceWorker?.getRegistration();
            const subscription = await registration?.pushManager.getSubscription();
            if (!subscription?.endpoint) {
                showToast("Enable notifications on this device before testing server push.", "warning", 5000);
                return;
            }
            const response = await authFetch(`${API_BASE}/push/test`, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ endpoint: subscription.endpoint })
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                showToast(data.message || `Background push test failed (${response.status}).`, "error", 5000);
                return;
            }
            const accepted = Number(data.providerAcceptedCount || 0);
            showToast(accepted > 0
                ? "Push service accepted the test for this device. Check its notification area."
                : (data.message || "The push service did not accept the test."),
                accepted > 0 ? "success" : "warning", 6000);
        } catch (error) {
            showToast(`Background push test could not reach server: ${error.message}`, "error", 5000);
        }
    }
    window.testDoseBuddyPushServer = testBackgroundPushDirect;

    // ── Dev-only "Test Missed Dose Alert" button ──────────────────────────
    // Only visible when localStorage["dosebuddy_dev"] === "1". Never shown in
    // production. Simulates a PENDING→MISSED transition: plays the missed-dose
    // alert sound once, creates a missed in-app notification, and reports the
    // result — without requiring the user to wait for a real missed dose.
    (function setupDevMissedDoseTest() {
        const devSection = document.getElementById("notif-dev-section");
        if (!devSection) return;
        try {
            if (localStorage.getItem("dosebuddy_dev") === "1") {
                devSection.style.display = "block";
            }
        } catch (e) { /* ignore */ }

        document.getElementById("notif-test-missed-btn")?.addEventListener("click", () => {
            const resultEl = document.getElementById("notif-missed-test-result");
            const btn      = document.getElementById("notif-test-missed-btn");
            function showResult(msg, color) {
                if (!resultEl) return;
                resultEl.textContent   = msg;
                resultEl.style.color   = color;
                resultEl.style.display = "block";
                setTimeout(() => { if (resultEl) resultEl.style.display = "none"; }, 6000);
            }

            if (!currentUser) {
                showResult("⚠ Log in first to test the missed-dose alert.", "var(--warning, #d97706)");
                return;
            }

            // Deterministic key for the simulated event (unique per click via Date.now)
            const simKey = `missed-${currentUser.id}-devsim-${Date.now()}`;
            // Use the same dedup gate as the real transition so it honours
            // firedMissedAlertKeys exactly like production behaviour.
            if (firedMissedAlertKeys.has(simKey)) {
                showResult("⚠ Simulated alert already fired. Click again to re-run.", "var(--warning, #d97706)");
                return;
            }
            firedMissedAlertKeys.add(simKey);

            addNotification(
                "missed",
                "Missed dose: Test Medicine",
                "Scheduled at 10:00 — not taken. (dev simulation)"
            );
            playMissedDoseAlert();
            if (btn) { btn.textContent = "Played ✓"; setTimeout(() => { if (btn) btn.textContent = "Simulate Miss"; }, 2000); }
            showResult("✓ Missed-dose alert simulated: notification created + sound played once.", "var(--success, #16a34a)");
        });
    })();
});

function openPrivacyModal() {
    ["sec-current-pw","sec-new-pw","sec-confirm-pw"].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = "";
    });
    const errEl = document.getElementById("sec-pw-error");
    if (errEl) errEl.textContent = "";
    const wrap = document.getElementById("pw-strength-wrap");
    if (wrap) wrap.style.display = "none";
    openModal("modal-privacy");
    void loadExistingEmailVerification();
    // Returning users may not have visited the sign-in screen this session.
    void setupGoogleSignIn();
}

function openCareSafetyModal() {
    const familyAccess = document.getElementById("profile-family-access");
    const emergencyAccess = document.getElementById("profile-emergency-access");
    if (familyAccess) familyAccess.open = true;
    if (emergencyAccess) emergencyAccess.hidden = String(currentUser?.role || "").toUpperCase() !== "PATIENT";
    prefillPendingCaregiverEmail();
    openModal("modal-care-safety");
    void loadCaregiverSupport();
    if (emergencyAccess?.open && !emergencyAccess.hidden) void loadEmergencySettings();
}

document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll(".pw-toggle-btn").forEach(btn => {
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            const input = document.getElementById(btn.dataset.target);
            if (!input) return;
            const isPassword = input.type === "password";
            input.type = isPassword ? "text" : "password";
            btn.setAttribute("aria-label", isPassword ? "Hide password" : "Show password");
            btn.setAttribute("aria-pressed", String(isPassword));
            btn.innerHTML = isPassword
                ? `<svg class="pw-eye" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88"/></svg>`
                : `<svg class="pw-eye" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z"/><path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/></svg>`;
        });
    });
    document.getElementById("security-password-form")?.addEventListener("submit", event => {
        event.preventDefault();
        document.getElementById("sec-save-btn")?.click();
    });
    document.getElementById("google-link-form")?.addEventListener("submit", event => event.preventDefault());

    document.getElementById("sec-new-pw")?.addEventListener("input", (e) => {
        const val  = e.target.value;
        const wrap = document.getElementById("pw-strength-wrap");
        const fill = document.getElementById("pw-strength-fill");
        const lbl  = document.getElementById("pw-strength-label");
        if (!wrap || !fill || !lbl) return;

        if (!val) { wrap.style.display = "none"; return; }
        wrap.style.display = "flex";

        let score = 0;
        if (val.length >= 8)          score++;
        if (/[A-Z]/.test(val))        score++;
        if (/[0-9]/.test(val))        score++;
        if (/[^A-Za-z0-9]/.test(val)) score++;

        const levels = [
            { pct: "25%",  color: "#ef4444", label: "Weak"      },
            { pct: "50%",  color: "#f59e0b", label: "Fair"      },
            { pct: "75%",  color: "#00A19B", label: "Good"      },
            { pct: "100%", color: "#22c55e", label: "Strong"    },
        ];
        const lvl = levels[Math.max(0, score - 1)];
        fill.style.width      = lvl.pct;
        fill.style.background = lvl.color;
        lbl.textContent       = lvl.label;
        lbl.style.color       = lvl.color;
    });

    document.getElementById("sec-save-btn")?.addEventListener("click", async () => {
        if (!currentUser || !currentUser.id) {
            showToast("Please log in first.", "error");
            return;
        }

        const current = document.getElementById("sec-current-pw")?.value;
        const newPw   = document.getElementById("sec-new-pw")?.value;
        const confirm = document.getElementById("sec-confirm-pw")?.value;
        const errEl   = document.getElementById("sec-pw-error");

        if (!current) { if (errEl) errEl.textContent = "Please enter your current password."; return; }
        if (!newPw || newPw.length < 8) { if (errEl) errEl.textContent = "New password must be at least 8 characters."; return; }
        if (newPw !== confirm) { if (errEl) errEl.textContent = "Passwords do not match."; return; }

        if (errEl) errEl.textContent = "";

        const saveBtn = document.getElementById("sec-save-btn");
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = "Changing...";
        }

        try {
            const res = await authFetch(`${API_BASE}/user/change-password/${currentUser.id}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    currentPassword: current,
                    newPassword: newPw
                })
            });

            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                throw new Error(data.message || "Failed to change password");
            }

            ["sec-current-pw", "sec-new-pw", "sec-confirm-pw"].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.value = "";
            });

            closeModal("modal-privacy");
            await doLogoutAction();
            showToast("Password changed. Please sign in with your new password.", "success", 4000);
        } catch (err) {
            console.error("Error changing password:", err);
            if (errEl) errEl.textContent = err.message || "Failed to change password.";
        } finally {
            if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.textContent = "Save Password";
            }
        }
    });
});

document.addEventListener("DOMContentLoaded", () => {
    setupProfileDropdown();
});

let notifStore = [];
let _notifSyncEpoch = 0;
const _pendingNotifWrites = new Set();

// localStorage key for per-user in-app notifications (scoped by userId)
function _notifStoreKey(userId) {
    return `dosebuddy_notif_store_${userId}`;
}

function notificationSignature(item) {
    if (!item || !item.title || !item.desc) return null;
    if (item.type === "missed") return `missed:${item.title}:${item.desc}`;
    if (item.type === "reminder" && Number.isFinite(Number(item.ts))) {
        return `reminder:${new Date(item.ts).toDateString()}:${item.title}:${item.desc}`;
    }
    return null;
}

function dedupeNotificationItems(items) {
    const seen = new Set();
    return items.filter(item => {
        if (!item || typeof item !== "object") return false;
        const identity = item.type === "missed" ? notificationSignature(item) : null;
        const key = identity || item.eventKey || item.eventId ||
            (item.serverId ? `${item.source}:${item.serverId}` : item.id);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** Load this user's notifications from localStorage into notifStore. */
function loadNotifStore(userId) {
    // A previous sync may still be reading the same account's older snapshot
    // after a logout and sign-in. Keep it out of the new session.
    _notifSyncEpoch++;
    if (!userId) { notifStore = []; return; }
    try {
        const raw = localStorage.getItem(_notifStoreKey(userId));
        const stored = raw ? JSON.parse(raw) : [];
        notifStore = Array.isArray(stored) ? dedupeNotificationItems(stored) : [];
    } catch (e) {
        notifStore = [];
    }
}

/** Persist the current notifStore for this user to localStorage. */
function saveNotifStore(userId) {
    if (!userId) return;
    try {
        localStorage.setItem(_notifStoreKey(userId), JSON.stringify(notifStore.slice(0, 50)));
    } catch (e) {
        console.warn("[Notif] Could not persist notifications:", e.message);
    }
}

/** Fetching history never dispatches push. Server read state wins across devices. */
async function syncMissedNotificationHistory() {
    const sessionUserId = currentUser?.id;
    if (!sessionUserId) return false;
    const epoch = _notifSyncEpoch;
    const [missedResult, inAppResult] = await Promise.allSettled([
        authFetch(`${API_BASE}/notifications/missed`),
        authFetch(`${API_BASE}/notifications/in-app`)
    ]);
    const missedResponse = missedResult.status === "fulfilled" ? missedResult.value : null;
    const inAppResponse = inAppResult.status === "fulfilled" ? inAppResult.value : null;
    const missedRows = missedResponse?.ok ? await missedResponse.json() : null;
    const inAppRows = inAppResponse?.ok ? await inAppResponse.json() : null;
    if (currentUser?.id !== sessionUserId || epoch !== _notifSyncEpoch) return false;
    if (!Array.isArray(missedRows) && !Array.isArray(inAppRows)) return false;
    const missedSource = Array.isArray(missedRows) ? missedRows : notifStore.filter(item => item.source === "missed");
    const missedItems = missedSource.filter(row => !row.dismissedAt).map(row => row.source === "missed" ? row : ({
        id: `missed-server-${row.id}`, serverId: Number(row.id), eventId: row.eventId,
        source: "missed",
        type: "missed", title: row.title, desc: row.body,
        // Backfilled missed doses are history, not newly delivered alerts.
        unread: !row.readAt && row.pushOutcome !== "HISTORICAL",
        ts: Date.parse(row.createdAt) || Date.now()
    }));
    const inAppSource = Array.isArray(inAppRows) ? inAppRows : notifStore.filter(item => item.source === "in-app");
    const persistedKeys = new Set(inAppSource.map(item => item.eventKey));
    const inAppItems = inAppSource.filter(row => !row.dismissedAt).map(row => row.source === "in-app" ? row : ({
        id: `in-app-server-${row.id}`, serverId: Number(row.id), eventKey: row.eventKey,
        source: "in-app", type: row.type, title: row.title, desc: row.body,
        unread: !row.readAt, ts: Date.parse(row.createdAt) || Date.now()
    }));
    // A local alert may have been read while its original write or history
    // fetch was unavailable. Carry that decision onto the matching account
    // record instead of restoring the server's older unread snapshot.
    const locallyRead = notifStore.filter(item => !item.unread);
    const pendingReads = [...missedItems, ...inAppItems].filter(item => item.unread && locallyRead.some(local =>
        (local.eventKey && local.eventKey === item.eventKey) ||
        (item.type === "missed" && notificationSignature(item) &&
            notificationSignature(local) === notificationSignature(item))));
    await Promise.all(pendingReads.map(async item => {
        item.unread = false;
        item.readPending = true;
        try {
            const response = await authFetch(`${API_BASE}/notifications/${item.source}/${item.serverId}/read`, { method: "POST" });
            if (response.ok) item.readPending = false;
        } catch { /* Keep the local read decision and retry it on the next sync. */ }
    }));
    if (currentUser?.id !== sessionUserId || epoch !== _notifSyncEpoch) return false;
    const dismissedMissed = missedSource.filter(row => row.dismissedAt).map(row => ({
        type: "missed", title: row.title, desc: row.body
    }));
    const serverSignatures = new Set([...missedItems, ...inAppItems, ...dismissedMissed]
        .map(notificationSignature).filter(Boolean));
    const uniqueLocalItems = notifStore.filter(item => !item.serverId && !persistedKeys.has(item.eventKey) &&
        !((item.type === "missed" || !item.eventKey) && serverSignatures.has(notificationSignature(item))));
    notifStore = dedupeNotificationItems([...missedItems, ...inAppItems, ...uniqueLocalItems])
        .sort((a, b) => b.ts - a.ts).slice(0, 100);
    saveNotifStore(sessionUserId);
    refreshNotifBadge();
    if (document.getElementById("notification-panel")?.classList.contains("notif-panel-open")) renderNotificationPanel();
    return true;
}

async function showMissedInApp(med, date, time) {
    try {
        if (await syncMissedNotificationHistory()) return;
    } catch (error) { console.warn("[Notif] Missed history sync failed:", error); }
    // Compatibility for a server that has not installed the separate migration.
    addNotification("missed", "Medicine Missed",
        `You missed ${med.name} — ${med.dosage}, scheduled for ${time} on ${date}.`,
        `missed:${currentUser.id}:${med.id}:${date}:${time}`);
}

/** Dismiss account history before removing the local projection. */
async function clearNotifStore(userId) {
    if (!userId || currentUser?.id !== userId) return false;
    const sessionEpoch = _jsonSessionEpoch;
    await Promise.allSettled([..._pendingNotifWrites]);
    if (currentUser?.id !== userId || _jsonSessionEpoch !== sessionEpoch) return false;
    const routes = ["/notifications/missed/dismiss-all", "/notifications/in-app/dismiss-all"];
    for (const route of routes) {
        const response = await authFetch(`${API_BASE}${route}`, { method: "POST" });
        if (!response.ok) throw new Error("Could not dismiss notifications");
        if (currentUser?.id !== userId || _jsonSessionEpoch !== sessionEpoch) return false;
    }
    if (currentUser?.id !== userId) return false;
    _notifSyncEpoch++;
    notifStore = [];
    if (userId) {
        try { localStorage.removeItem(_notifStoreKey(userId)); } catch (e) {}
    }
    refreshNotifBadge();
    renderNotificationPanel();
    return true;
}

const NOTIF_ICONS = {
    missed:      { iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`, color: "notif-icon-orange" },
    reminder:    { iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z"/></svg>`, color: "notif-icon-blue"   },
    adherence:   { iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M16.5 18.75h-9m9 0a3 3 0 013 3h-15a3 3 0 013-3m9 0v-3.375c0-.621-.504-1.125-1.125-1.125h-.871M7.5 18.75v-3.375c0-.621.504-1.125 1.125-1.125h.872m5.003 0H9.497m5.003 0A3.375 3.375 0 0017.875 12V6.375c0-.621-.504-1.125-1.125-1.125H7.25c-.621 0-1.125.504-1.125 1.125V12a3.375 3.375 0 003.375 3.375m6.375-7.5h2.25a2.25 2.25 0 012.25 2.25v.75a2.25 2.25 0 01-2.25 2.25h-2.25m-9-5.25H4.875A2.25 2.25 0 002.625 9.75v.75a2.25 2.25 0 002.25 2.25h2.25"/></svg>`, color: "notif-icon-green"  },
    ai:          { iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456z"/></svg>`, color: "notif-icon-purple" },
    info:        { iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="16" height="16"><path stroke-linecap="round" stroke-linejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z"/></svg>`, color: "notif-icon-blue"   },
};

function timeAgo(ts) {
    const diff = Math.floor((Date.now() - ts) / 1000);
    if (diff < 60)   return "just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400)return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
}

function renderNotificationPanel() {
    const list      = document.getElementById("notification-list");
    const emptyEl   = document.getElementById("notif-empty-state");
    if (!list || !emptyEl) return;

    list.innerHTML = "";

    if (notifStore.length === 0) {
        emptyEl.style.display = "flex";
        return;
    }
    emptyEl.style.display = "none";

    notifStore.forEach(item => {
        const sessionUserId = currentUser?.id;
        const sessionEpoch = _jsonSessionEpoch;
        const icon = NOTIF_ICONS[item.type] || NOTIF_ICONS.info;
        const div  = document.createElement("div");
        div.className = `notif-item${item.unread ? " notif-item-unread" : ""}`;
        div.setAttribute("tabindex", "0"); div.setAttribute("role", "button");
        div.dataset.id = item.id;
        div.innerHTML = `
            <div class="notif-item-icon ${icon.color}">${icon.iconSvg}</div>
            <div class="notif-item-body">
                <p class="notif-item-title">${escapeHtml(item.title)}</p>
                <p class="notif-item-desc">${escapeHtml(item.desc)}</p>
                <span class="notif-item-time">${timeAgo(item.ts)}</span>
            </div>
            ${item.unread ? '<span class="notif-item-dot"></span>' : ""}
        `;
        const markRead = async () => {
            await Promise.allSettled([..._pendingNotifWrites]);
            if (currentUser?.id !== sessionUserId || _jsonSessionEpoch !== sessionEpoch) return;
            const persisted = item.eventKey
                ? notifStore.find(row => row.eventKey === item.eventKey && row.serverId)
                : item;
            const target = persisted || item;
            if (target.serverId && target.unread) {
                try {
                    const source = target.source === "in-app" ? "in-app" : "missed";
                    const response = await authFetch(`${API_BASE}/notifications/${source}/${target.serverId}/read`, { method: "POST" });
                    if (!response.ok) throw new Error("Could not save read state");
                } catch { showToast("Could not mark this notification as read. Try again.", "error"); return; }
                if (currentUser?.id !== sessionUserId || _jsonSessionEpoch !== sessionEpoch) return;
            }
            target.unread = false; item.unread = false; div.classList.remove("notif-item-unread"); div.querySelector(".notif-item-dot")?.remove();
            if (!target.serverId) target.readPending = true;
            saveNotifStore(currentUser?.id); refreshNotifBadge();
            if (!target.serverId) syncMissedNotificationHistory().catch(() => {});
        };
        div.addEventListener("click", markRead);
        div.addEventListener("keydown", (ke) => { if (ke.key === "Enter" || ke.key === " ") { ke.preventDefault(); markRead(); } });
        list.appendChild(div);
    });
}

function refreshNotifBadge() {
    const unread  = notifStore.filter(n => n.unread).length;
    const countEl = document.getElementById("notification-count");
    const badge   = document.getElementById("notif-unread-badge");
    if (countEl) { countEl.textContent = unread; countEl.style.display = unread > 0 ? "flex" : "none"; }
    if (badge)   { badge.textContent   = unread; badge.style.display   = unread > 0 ? "inline-flex" : "none"; }
}

function addNotification(type, title, desc, eventKey = null) {
    const userId = currentUser?.id;
    if (!userId) return;
    const sessionEpoch = _jsonSessionEpoch;
    const key = String(eventKey || `${type}:${userId}:${crypto.randomUUID()}`)
        .replace(/[^a-zA-Z0-9:_-]/g, "_").slice(0, 191);
    if (notifStore.some(n => n.eventKey === key || n.id === `local-${key}`)) return;

    notifStore.unshift({ id: `local-${key}`, eventKey: key, type, title, desc, unread: true, ts: Date.now() });
    notifStore = notifStore.slice(0, 50);
    saveNotifStore(userId);
    refreshNotifBadge();
    // Live-update the panel if it's currently open
    const panel = document.getElementById("notification-panel");
    if (panel && panel.classList.contains("notif-panel-open")) {
        renderNotificationPanel();
    }
    if (type !== "missed") {
        const write = authFetch(`${API_BASE}/notifications/in-app`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ eventKey: key, type, title, body: desc })
        }).then(async response => {
            if (!response.ok || currentUser?.id !== userId || _jsonSessionEpoch !== sessionEpoch) return;
            const result = await response.json();
            if (currentUser?.id !== userId || _jsonSessionEpoch !== sessionEpoch) return;
            if (result.dismissed) {
                notifStore = notifStore.filter(item => item.eventKey !== key);
                saveNotifStore(userId); refreshNotifBadge(); renderNotificationPanel();
            } else await syncMissedNotificationHistory();
        }).catch(error => console.warn("[Notif] Could not save notification:", error.message));
        _pendingNotifWrites.add(write);
        write.finally(() => _pendingNotifWrites.delete(write));
    }
}

document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("notif-mark-all-btn")?.addEventListener("click", async () => {
        const sessionUserId = currentUser?.id;
        const sessionEpoch = _jsonSessionEpoch;
        await Promise.allSettled([..._pendingNotifWrites]);
        if (!sessionUserId || currentUser?.id !== sessionUserId || _jsonSessionEpoch !== sessionEpoch) return;
        if (notifStore.some(n => n.unread)) {
            try {
                for (const source of ["missed", "in-app"]) {
                    const response = await authFetch(`${API_BASE}/notifications/${source}/read-all`, { method: "POST" });
                    if (!response.ok) throw new Error("Could not save read state");
                    if (currentUser?.id !== sessionUserId || _jsonSessionEpoch !== sessionEpoch) return;
                }
            } catch { showToast("Could not mark missed notifications as read. Try again.", "error"); return; }
        }
        notifStore.forEach(n => { n.unread = false; if (!n.serverId) n.readPending = true; });
        saveNotifStore(currentUser?.id);
        renderNotificationPanel();
        refreshNotifBadge();
    });

    document.getElementById("notif-clear-btn")?.addEventListener("click", () => {
        clearNotifStore(currentUser?.id).catch(() => showToast("Could not clear notifications. Try again.", "error"));
    });
});


const ONBOARDING_KEY = "dosebuddy_onboarding_done";

const ONBOARDING_STEPS = [
    {
        title:  "Welcome to DoseBuddy",
        desc:   "Your personal medicine reminder and health companion. Let us show you around in a few quick steps.",
        target: null,
        pos:    "center",
    },
    {
        title:  "Sidebar Navigation",
        desc:   "Use the sidebar to switch between Dashboard, Add Medicine, Reports, History, and AI tools.",
        target: "#user-menu",
        pos:    "right",
    },
    {
        title:  "Add Your Medicines",
        desc:   "Click Add Medicine to set up your medication schedule. You can also upload a prescription to auto-fill.",
        target: "[data-view='add-medicine-view']",
        pos:    "right",
    },
    {
        title:  "Notification Bell",
        desc:   "Click the bell to see missed doses, reminders, and health tips. The badge shows unread count.",
        target: "#notification-bell",
        pos:    "bottom",
    },
    {
        title:  "Your Profile",
        desc:   "Click your avatar for Profile Settings, Privacy & Security, Notification Preferences, Care & Safety, Help, and Sign Out.",
        target: "#nav-user-avatar",
        pos:    "bottom",
    },
    {
        title:  "Dark Mode",
        desc:   "Toggle dark mode anytime using the button at the bottom of the sidebar. Your preference is saved.",
        target: "#menu-theme-toggle",
        pos:    "right",
    },
];

let obStep = 0;
let obOpenedMenu = false;
let obLayoutFrame = 0;

function onboardingTarget(data, step) {
    // The full sidebar occupies the viewport when collapsed. Spotlight its
    // first navigation control so the step has a useful, visible target.
    const selector = window.matchMedia("(max-width: 1024px)").matches && step === 1
        ? ".sidebar-nav .nav-btn[data-view='dashboard-view']"
        : data.target;
    return selector ? document.querySelector(selector) : null;
}

function layoutOnboardingStep() {
    const tooltip = document.getElementById("onboarding-tooltip");
    const spotlight = document.getElementById("onboarding-spotlight");
    if (!tooltip || !spotlight || tooltip.style.display === "none") return;
    const data = ONBOARDING_STEPS[obStep];
    const target = onboardingTarget(data, obStep);
    if (target) {
        const r = target.getBoundingClientRect();
        const pad = 6;
        spotlight.style.cssText = `display:block;top:${r.top - pad}px;left:${r.left - pad}px;width:${r.width + pad * 2}px;height:${r.height + pad * 2}px;`;
    } else {
        spotlight.style.display = "none";
    }
    positionTooltip(tooltip, data, target);
}

function queueOnboardingLayout() {
    if (document.getElementById("onboarding-tooltip")?.style.display === "none") return;
    if (obLayoutFrame) cancelAnimationFrame(obLayoutFrame);
    obLayoutFrame = requestAnimationFrame(() => {
        obLayoutFrame = 0;
        layoutOnboardingStep();
    });
}

function startOnboarding() {
    if (localStorage.getItem(ONBOARDING_KEY)) return;
    // A first-run tour must never cover a dialog the user has already opened.
    // The Help menu can launch it later, and it remains available on reload.
    if (document.querySelector(".modal.modal-open, .prx-modal-open, .stock-modal-overlay:not([hidden])")) return;
    obStep = 0;
    showOnboardingStep(0);
}

function showOnboardingStep(step) {
    obStep = step;
    const overlay  = document.getElementById("onboarding-overlay");
    const tooltip  = document.getElementById("onboarding-tooltip");
    const titleEl  = document.getElementById("ob-title");
    const descEl   = document.getElementById("ob-desc");
    const stepEl   = document.getElementById("ob-step-indicator");
    const nextBtn  = document.getElementById("ob-next-btn");

    if (!overlay || !tooltip) return;

    const data = ONBOARDING_STEPS[step];
    if (!data) { finishOnboarding(); return; }

    titleEl.textContent = data.title;
    descEl.textContent  = data.desc;
    stepEl.textContent  = `Step ${step + 1} of ${ONBOARDING_STEPS.length}`;
    nextBtn.textContent = step === ONBOARDING_STEPS.length - 1 ? "Finish" : "Next";

    overlay.style.display  = "block";
    tooltip.style.display  = "block";

    const needsMenu = window.matchMedia("(max-width: 1024px)").matches && [1, 2, 5].includes(step);
    if (needsMenu && !userMenuOpen) { openUserMenu(); obOpenedMenu = true; }
    if (!needsMenu && obOpenedMenu) { closeUserMenu(); obOpenedMenu = false; }

    const target = onboardingTarget(data, step);
    overlay.classList.toggle("ob-centered", !target);
    if (target && step !== 1) {
        const r = target.getBoundingClientRect();
        if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
            target.scrollIntoView({ block: "center", inline: "nearest" });
        }
    }
    layoutOnboardingStep();
    // The sidebar slides in over 280 ms. Measure again after its transition.
    if (needsMenu) setTimeout(queueOnboardingLayout, 320);

    tooltip.classList.remove("ob-visible");
    requestAnimationFrame(() => tooltip.classList.add("ob-visible"));
    nextBtn.focus();
}

function positionTooltip(tooltip, data, el = onboardingTarget(data, obStep)) {
    tooltip.style.top    = "50%";
    tooltip.style.left   = "50%";
    tooltip.style.bottom = "auto";
    tooltip.style.right  = "auto";
    tooltip.style.transform = "translate(-50%, -50%)";

    if (!el) return;

    const r = el.getBoundingClientRect();
    const gap = 14;
    const padding = 16;

    // Dynamically measure tooltip size instead of hardcoding
    const tw = tooltip.offsetWidth || 280;
    const th = tooltip.offsetHeight || 160;

    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let preferredPos = data.pos || "bottom";

    const spaceTop = r.top;
    const spaceBottom = vh - r.bottom;
    const spaceLeft = r.left;
    const spaceRight = vw - r.right;

    // Smart positioning logic if preferred side doesn't have enough space
    if (preferredPos === "right" && spaceRight < tw + gap + padding) {
        if (spaceLeft >= tw + gap + padding) preferredPos = "left";
        else if (spaceBottom >= th + gap + padding) preferredPos = "bottom";
        else if (spaceTop >= th + gap + padding) preferredPos = "top";
        else preferredPos = spaceLeft > spaceRight ? "left" : "right";
    } else if (preferredPos === "bottom" && spaceBottom < th + gap + padding) {
        if (spaceTop >= th + gap + padding) preferredPos = "top";
        else if (spaceRight >= tw + gap + padding) preferredPos = "right";
        else if (spaceLeft >= tw + gap + padding) preferredPos = "left";
        else preferredPos = spaceTop > spaceBottom ? "top" : "bottom";
    }

    let top, left;

    if (preferredPos === "right") {
        top = Math.min(r.top, vh - th - padding);
        top = Math.max(padding, top);
        left = r.right + gap;
    } else if (preferredPos === "left") {
        top = Math.min(r.top, vh - th - padding);
        top = Math.max(padding, top);
        left = r.left - tw - gap;
    } else if (preferredPos === "top") {
        top = r.top - th - gap;
        left = r.left + r.width / 2 - tw / 2;
    } else {
        // bottom fallback
        top = r.bottom + gap;
        left = r.left + r.width / 2 - tw / 2;
    }

    // Final boundary clamp to guarantee tooltip is visible within viewport
    top = Math.max(padding, Math.min(top, vh - th - padding));
    left = Math.max(padding, Math.min(left, vw - tw - padding));

    tooltip.style.top = `${top}px`;
    tooltip.style.left = `${left}px`;
    tooltip.style.transform = "none";
}

function finishOnboarding() {
    localStorage.setItem(ONBOARDING_KEY, "1");
    if (obOpenedMenu) { closeUserMenu(); obOpenedMenu = false; }
    if (obLayoutFrame) { cancelAnimationFrame(obLayoutFrame); obLayoutFrame = 0; }
    const overlay = document.getElementById("onboarding-overlay");
    const tooltip = document.getElementById("onboarding-tooltip");
    if (overlay) overlay.style.display = "none";
    if (tooltip) { tooltip.classList.remove("ob-visible"); tooltip.style.display = "none"; }
}

document.addEventListener("DOMContentLoaded", () => {
    window.addEventListener("resize", () => {
        if (document.getElementById("onboarding-tooltip")?.style.display !== "none") showOnboardingStep(obStep);
    });
    document.addEventListener("scroll", queueOnboardingLayout, true);
    document.getElementById("replay-tour-btn")?.addEventListener("click", () => {
        closeModal("modal-help");
        localStorage.removeItem(ONBOARDING_KEY);
        startOnboarding();
    });
    document.getElementById("ob-next-btn")?.addEventListener("click", () => {
        obStep++;
        if (obStep >= ONBOARDING_STEPS.length) { finishOnboarding(); return; }
        showOnboardingStep(obStep);
    });

    document.getElementById("ob-skip-btn")?.addEventListener("click", finishOnboarding);

    document.addEventListener("keydown", (e) => {
        const tooltip = document.getElementById("onboarding-tooltip");
        if (!tooltip || tooltip.style.display === "none") return;
        if (e.key === "Escape") finishOnboarding();
        if (e.key === "Enter")  document.getElementById("ob-next-btn")?.click();
    });
});


let vitalsBpChart    = null;
let vitalsSugarChart = null;
let vitalsWeightChart = null;
let currentVitalsPeriod = "week";
let vitalsRenderId = 0;
let vitalsTrendRequestId = 0;

function setupVitals() {
    document.querySelectorAll(".vitals-period-btn").forEach(btn => {
        btn.addEventListener("click", () => {
            document.querySelectorAll(".vitals-period-btn").forEach(b => b.classList.remove("active"));
            btn.classList.add("active");
            currentVitalsPeriod = btn.dataset.period;
            const label = document.getElementById("vitals-chart-period-label");
            if (label) {
                label.textContent = currentVitalsPeriod === "week" ? "Last 7 days"
                    : currentVitalsPeriod === "month" ? "Last 30 days" : "All time";
            }
            loadVitalsTrend(currentVitalsPeriod, vitalsRenderId);
        });
    });
    const form = document.getElementById("vitals-form");
    if (form) {
        form.addEventListener("submit", async (e) => {
            e.preventDefault();
            await submitVitals();
        });
        form.addEventListener("input", () => {
            const measurementIds = ["vf-bp-sys", "vf-bp-dia", "vf-sugar", "vf-weight", "vf-hr", "vf-temp"];
            if (measurementIds.some(id => document.getElementById(id)?.value.trim())) {
                const generalError = document.getElementById("vf-general-err");
                if (generalError?.textContent === "Please enter at least one vital measurement.") generalError.textContent = "";
            }
        });
    }
}

async function renderVitalsView() {
    if (!currentUser) return;
    const renderId = ++vitalsRenderId;
    await Promise.all([
        loadVitalsLatest(renderId),
        loadVitalsHistory(renderId),
        loadVitalsTrend(currentVitalsPeriod, renderId)
    ]);
}

async function loadVitalsLatest(renderId) {
    if (!currentUser) return;
    const accountId = currentUser.id;
    try {
        const data = await fetchJsonCached(`${API_BASE}/vitals/latest/${currentUser.id}`, 15000);
        if (renderId !== vitalsRenderId || currentUser?.id !== accountId) return;
        if (!data) {
            clearVitalsSummaryCards();
            return;
        }
        renderVitalsSummaryCards(data);
        checkVitalsAlerts(data);
    } catch (e) {
        if (renderId !== vitalsRenderId || currentUser?.id !== accountId) return;
        clearVitalsSummaryCards();
    }
}

async function loadVitalsHistory(renderId) {
    if (!currentUser) return;
    const accountId = currentUser.id;
    try {
        const data = await fetchJsonCached(`${API_BASE}/vitals/history/${currentUser.id}`, 15000);
        if (renderId !== vitalsRenderId || currentUser?.id !== accountId) return;
        const records = Array.isArray(data) ? data : [];
        renderVitalsTable(records);
        renderVitalsInsights(records);
    } catch (e) {
        if (renderId !== vitalsRenderId || currentUser?.id !== accountId) return;
        renderVitalsTable([]);
        renderVitalsInsights([]);
    }
}

async function loadVitalsTrend(period, renderId) {
    if (!currentUser) return;
    const accountId = currentUser.id;
    const trendRequestId = ++vitalsTrendRequestId;
    try {
        const [data, charts] = await Promise.all([
            fetchJsonCached(`${API_BASE}/vitals/trend/${currentUser.id}?period=${period}`, 15000),
            ensureCharts().catch(() => null)
        ]);
        if (renderId !== vitalsRenderId || trendRequestId !== vitalsTrendRequestId || currentVitalsPeriod !== period || currentUser?.id !== accountId) return;
        if (!charts) return;
        const records = Array.isArray(data) ? data : [];
        renderVitalsCharts(records);
    } catch (e) {
        if (renderId !== vitalsRenderId || trendRequestId !== vitalsTrendRequestId || currentVitalsPeriod !== period || currentUser?.id !== accountId) return;
        renderVitalsCharts([]);
    }
}

async function submitVitals() {
    if (!currentUser) { showToast("Please login first", "error"); return; }

    clearVitalsFormErrors();

    const bpSys  = document.getElementById("vf-bp-sys").value.trim();
    const bpDia  = document.getElementById("vf-bp-dia").value.trim();
    const sugar  = document.getElementById("vf-sugar").value.trim();
    const weight = document.getElementById("vf-weight").value.trim();
    const hr     = document.getElementById("vf-hr").value.trim();
    const temp   = document.getElementById("vf-temp").value.trim();
    const notes  = document.getElementById("vf-notes").value.trim();

    if (!bpSys && !bpDia && !sugar && !weight && !hr && !temp) {
        document.getElementById("vf-general-err").textContent = "Please enter at least one vital measurement.";
        return;
    }

    let hasError = false;
    if (bpSys && (Number(bpSys) < 50 || Number(bpSys) > 300)) {
        document.getElementById("vf-bp-sys-err").textContent = "Must be 50–300 mmHg";
        hasError = true;
    }
    if (bpDia && (Number(bpDia) < 30 || Number(bpDia) > 200)) {
        document.getElementById("vf-bp-dia-err").textContent = "Must be 30–200 mmHg";
        hasError = true;
    }
    if (sugar && (Number(sugar) < 20 || Number(sugar) > 600)) {
        document.getElementById("vf-sugar-err").textContent = "Must be 20–600 mg/dL";
        hasError = true;
    }
    if (weight && (Number(weight) < 10 || Number(weight) > 500)) {
        document.getElementById("vf-weight-err").textContent = "Must be 10–500 kg";
        hasError = true;
    }
    if (hr && (Number(hr) < 20 || Number(hr) > 300)) {
        document.getElementById("vf-hr-err").textContent = "Must be 20–300 bpm";
        hasError = true;
    }
    if (temp && (Number(temp) < 30 || Number(temp) > 45)) {
        document.getElementById("vf-temp-err").textContent = "Must be 30–45 °C";
        hasError = true;
    }
    if (hasError) return;

    const body = {
        userId:      currentUser.id,
        bpSystolic:  bpSys  ? parseInt(bpSys)    : null,
        bpDiastolic: bpDia  ? parseInt(bpDia)    : null,
        bloodSugar:  sugar  ? parseFloat(sugar)  : null,
        weight:      weight ? parseFloat(weight) : null,
        heartRate:   hr     ? parseInt(hr)       : null,
        temperature: temp   ? parseFloat(temp)   : null,
        notes:       notes  || null
    };

    const btn = document.getElementById("vitals-submit-btn");
    setButtonLoading(btn, true, "Saving...");

    try {
        const res = await authFetch(`${API_BASE}/vitals/add`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });
        if (!res.ok) {
            const err = await res.json();
            document.getElementById("vf-general-err").textContent = err.message || "Failed to save vitals.";
            return;
        }
        invalidateDataCache("/vitals/", "/activities/");
        showToast("Vitals saved successfully!", "success");
        document.getElementById("vitals-form").reset();
        await renderVitalsView();
        await refreshActivityFeed();
    } catch (e) {
        document.getElementById("vf-general-err").textContent = "Connection error. Please try again.";
    } finally {
        setButtonLoading(btn, false, "Save Vitals");
    }
}

function clearVitalsFormErrors() {
    ["vf-bp-sys-err","vf-bp-dia-err","vf-sugar-err","vf-weight-err","vf-hr-err","vf-temp-err","vf-general-err"]
        .forEach(id => { const el = document.getElementById(id); if (el) el.textContent = ""; });
}

function renderVitalsSummaryCards(d) {
    const bpEl = document.getElementById("vc-bp");
    const bpSt = document.getElementById("vc-bp-status");
    if (bpEl) bpEl.textContent = (d.bpSystolic && d.bpDiastolic) ? `${d.bpSystolic}/${d.bpDiastolic}` : "—";
    if (bpSt) { bpSt.textContent = formatVitalStatus(d.bpStatus); bpSt.className = "vitals-card-status " + vitalStatusClass(d.bpStatus); }

    const sgEl = document.getElementById("vc-sugar");
    const sgSt = document.getElementById("vc-sugar-status");
    if (sgEl) sgEl.textContent = d.bloodSugar != null ? d.bloodSugar : "—";
    if (sgSt) { sgSt.textContent = formatVitalStatus(d.sugarStatus); sgSt.className = "vitals-card-status " + vitalStatusClass(d.sugarStatus); }


    const wtEl = document.getElementById("vc-weight");
    if (wtEl) wtEl.textContent = d.weight != null ? d.weight : "—";
    const wtSt = document.getElementById("vc-weight-status");
    if (wtSt) { wtSt.textContent = ""; wtSt.className = "vitals-card-status"; }


    const hrEl = document.getElementById("vc-hr");
    const hrSt = document.getElementById("vc-hr-status");
    if (hrEl) hrEl.textContent = d.heartRate != null ? d.heartRate : "—";
    if (hrSt) { hrSt.textContent = formatVitalStatus(d.heartRateStatus); hrSt.className = "vitals-card-status " + vitalStatusClass(d.heartRateStatus); }


    const tpEl = document.getElementById("vc-temp");
    const tpSt = document.getElementById("vc-temp-status");
    if (tpEl) tpEl.textContent = d.temperature != null ? d.temperature : "—";
    if (tpSt) { tpSt.textContent = formatVitalStatus(d.tempStatus); tpSt.className = "vitals-card-status " + vitalStatusClass(d.tempStatus); }
}

function clearVitalsSummaryCards() {
    ["vc-bp","vc-sugar","vc-weight","vc-hr","vc-temp"].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = "—";
    });
    ["vc-bp-status","vc-sugar-status","vc-weight-status","vc-hr-status","vc-temp-status"].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.textContent = ""; el.className = "vitals-card-status"; }
    });
}

function formatVitalStatus(status) {
    if (!status) return "";
    const map = {
        NORMAL: "Normal", ELEVATED: "Elevated", HIGH: "High",
        HIGH_STAGE1: "High", HIGH_STAGE2: "Very High",
        LOW: "Low", FEVER: "Fever", LOW_FEVER: "Low Fever", HYPOTHERMIA: "Low"
    };
    return map[status] || status;
}

function vitalStatusClass(status) {
    if (!status) return "";
    if (status === "NORMAL")  return "vcs-normal";
    if (status === "LOW")     return "vcs-low";
    if (status === "ELEVATED" || status === "HIGH_STAGE1" || status === "LOW_FEVER") return "vcs-elevated";
    if (status === "HIGH" || status === "HIGH_STAGE2" || status === "FEVER") return "vcs-high";
    if (status === "HYPOTHERMIA") return "vcs-hypothermia";
    return "";
}

function checkVitalsAlerts(d) {
    const banner = document.getElementById("vitals-alert-banner");
    const text   = document.getElementById("vitals-alert-text");
    if (!banner || !text) return;

    const alerts = [];
    if (d.bpStatus === "HIGH_STAGE2") alerts.push("Blood pressure is critically high — consult a doctor.");
    else if (d.bpStatus === "HIGH_STAGE1") alerts.push("Blood pressure is elevated.");
    if (d.bpStatus === "LOW") alerts.push("Blood pressure is low.");
    if (d.sugarStatus === "HIGH") alerts.push("Blood sugar is high.");
    if (d.sugarStatus === "LOW")  alerts.push("Blood sugar is low — risk of hypoglycemia.");
    if (d.tempStatus === "FEVER") alerts.push("Fever detected — temperature above 38.5°C.");
    if (d.heartRateStatus === "HIGH") alerts.push("Heart rate is elevated.");
    if (d.heartRateStatus === "LOW")  alerts.push("Heart rate is low (bradycardia).");

    if (alerts.length > 0) {
        text.textContent = alerts.join("  |  ");
        banner.style.display = "flex";
    } else {
        banner.style.display = "none";
    }
}

function renderVitalsTable(records) {
    const tbody = document.getElementById("vitals-table-body");
    const empty = document.getElementById("vitals-table-empty");
    const count = document.getElementById("vitals-record-count");
    if (!tbody) return;

    tbody.innerHTML = "";
    if (count) count.textContent = `${records.length} record${records.length !== 1 ? "s" : ""}`;

    if (!records || records.length === 0) {
        if (empty) empty.style.display = "flex";
        return;
    }
    if (empty) empty.style.display = "none";

    records.forEach(r => {
        const tr = document.createElement("tr");

        const dt = new Date(r.recordedAt);
        const dateStr = dt.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
        const timeStr = dt.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

        tr.innerHTML = `
            <td style="white-space:nowrap;font-size:0.78rem;">${dateStr}<br><span style="color:var(--text-muted);font-size:0.72rem;">${timeStr}</span></td>
            <td>${buildBpCell(r)}</td>
            <td>${buildValueCell(r.bloodSugar, r.sugarStatus)}</td>
            <td>${r.weight != null ? r.weight : "—"}</td>
            <td>${buildValueCell(r.heartRate, r.heartRateStatus)}</td>
            <td>${buildValueCell(r.temperature, r.tempStatus)}</td>
            <td class="vitals-notes-cell" title="${r.notes || ""}">${r.notes || "—"}</td>
            <td><button class="vitals-delete-btn" data-id="${r.id}">Delete</button></td>
        `;
        tbody.appendChild(tr);
    });

    tbody.querySelectorAll(".vitals-delete-btn").forEach(btn => {
        btn.addEventListener("click", async () => {
            if (!confirm("Delete this vitals record?")) return;
            await deleteVitalRecord(btn.dataset.id);
        });
    });
}

function buildBpCell(r) {
    if (r.bpSystolic == null || r.bpDiastolic == null) return "—";
    const dot = r.bpStatus ? `<span class="vitals-status-dot ${dotClass(r.bpStatus)}"></span>` : "";
    return `${dot}<span class="vitals-bp-pill">${r.bpSystolic}/${r.bpDiastolic}</span>`;
}

function buildValueCell(val, status) {
    if (val == null) return "—";
    const dot = status ? `<span class="vitals-status-dot ${dotClass(status)}"></span>` : "";
    return `${dot}${val}`;
}

function dotClass(status) {
    if (!status) return "";
    if (status === "NORMAL") return "dot-normal";
    if (status === "LOW" || status === "HYPOTHERMIA") return "dot-low";
    if (status === "ELEVATED" || status === "HIGH_STAGE1" || status === "LOW_FEVER") return "dot-elevated";
    return "dot-high";
}

async function deleteVitalRecord(id) {
    try {
        const res = await authFetch(`${API_BASE}/vitals/${id}`, { method: "DELETE" });
        if (res.ok || res.status === 204) {
            invalidateDataCache("/vitals/");
            showToast("Record deleted", "success");
            await renderVitalsView();
        } else {
            showToast("Failed to delete record", "error");
        }
    } catch (e) {
        showToast("Connection error", "error");
    }
}

function renderVitalsCharts(records) {
    const emptyEl = document.getElementById("vitals-chart-empty");
    const isDark = document.body.classList.contains("dark-mode");

    if (!records || records.length === 0) {
        if (emptyEl) emptyEl.style.display = "block";
        destroyVitalsCharts();
        return;
    }
    if (emptyEl) emptyEl.style.display = "none";

    const labels = records.map(r => {
        const d = new Date(r.recordedAt);
        return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    });
    const timestamps = records.map(r => {
        const d = new Date(r.recordedAt);
        return Number.isNaN(d.getTime()) ? "Date unavailable" : d.toLocaleString(undefined, {
            year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
        });
    });

    const gridColor = isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)";
    const tickColor = isDark ? "#555555" : "#8c8278";

    const baseOptions = (yLabel) => ({
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
            legend: { display: false },
            tooltip: { mode: "index", intersect: false, callbacks: { title: items => timestamps[items[0]?.dataIndex] || "" } }
        },
        scales: {
            x: {
                grid: { display: false },
                ticks: { color: tickColor, font: { size: 9 }, maxTicksLimit: 8 }
            },
            y: {
                beginAtZero: false,
                grid: { color: gridColor },
                ticks: { color: tickColor, font: { size: 9 } }
            }
        }
    });

    const bpCtx = document.getElementById("vitals-bp-chart");
    if (bpCtx) {
        if (vitalsBpChart) vitalsBpChart.destroy();
        const sysData = records.map(r => r.bpSystolic);
        const diaData = records.map(r => r.bpDiastolic);
        vitalsBpChart = new Chart(bpCtx, {
            type: "line",
            data: {
                labels,
                datasets: [
                    {
                        label: "Systolic",
                        data: sysData,
                        borderColor: isDark ? "#f87171" : "#ef4444",
                        backgroundColor: isDark ? "rgba(248,113,113,0.1)" : "rgba(239,68,68,0.08)",
                        borderWidth: 2,
                        pointRadius: 3,
                        tension: 0.3,
                        fill: true,
                        spanGaps: true
                    },
                    {
                        label: "Diastolic",
                        data: diaData,
                        borderColor: isDark ? "#fbbf24" : "#f59e0b",
                        backgroundColor: "transparent",
                        borderWidth: 2,
                        pointRadius: 3,
                        tension: 0.3,
                        borderDash: [4, 3],
                        spanGaps: true
                    }
                ]
            },
            options: {
                ...baseOptions("mmHg"),
                plugins: {
                    legend: { display: true, labels: { color: tickColor, font: { size: 10 }, boxWidth: 12 } },
                    tooltip: { mode: "index", intersect: false, callbacks: { title: items => timestamps[items[0]?.dataIndex] || "" } }
                }
            }
        });
    }

    const sgCtx = document.getElementById("vitals-sugar-chart");
    if (sgCtx) {
        if (vitalsSugarChart) vitalsSugarChart.destroy();
        vitalsSugarChart = new Chart(sgCtx, {
            type: "line",
            data: {
                labels,
                datasets: [{
                    label: "Blood Sugar",
                    data: records.map(r => r.bloodSugar),
                    borderColor: isDark ? "#fbbf24" : "#f59e0b",
                    backgroundColor: isDark ? "rgba(251,191,36,0.1)" : "rgba(245,158,11,0.08)",
                    borderWidth: 2,
                    pointRadius: 3,
                    tension: 0.3,
                    fill: true,
                    spanGaps: true
                }]
            },
            options: baseOptions("mg/dL")
        });
    }

    const wtCtx = document.getElementById("vitals-weight-chart");
    if (wtCtx) {
        if (vitalsWeightChart) vitalsWeightChart.destroy();
        vitalsWeightChart = new Chart(wtCtx, {
            type: "line",
            data: {
                labels,
                datasets: [{
                    label: "Weight",
                    data: records.map(r => r.weight),
                    borderColor: isDark ? "#60a5fa" : "#3b82f6",
                    backgroundColor: isDark ? "rgba(96,165,250,0.1)" : "rgba(59,130,246,0.08)",
                    borderWidth: 2,
                    pointRadius: 3,
                    tension: 0.3,
                    fill: true,
                    spanGaps: true
                }]
            },
            options: baseOptions("kg")
        });
    }
}

function destroyVitalsCharts() {
    if (vitalsBpChart)     { vitalsBpChart.destroy();     vitalsBpChart = null; }
    if (vitalsSugarChart)  { vitalsSugarChart.destroy();  vitalsSugarChart = null; }
    if (vitalsWeightChart) { vitalsWeightChart.destroy();  vitalsWeightChart = null; }
}

function renderVitalsInsights(records) {
    const container = document.getElementById("vitals-insights-list");
    if (!container) return;

    if (!records || records.length === 0) {
        container.innerHTML = `<div class="empty-state" style="padding: 1.5rem; text-align: center; color: var(--text-muted);">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="margin-bottom: 0.5rem; display: block; margin-left: auto; margin-right: auto; opacity: 0.7;"><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41M12 6a6 6 0 0 0-6 6c0 2.22 1.21 4.16 3 5.2V19a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1v-1.8c1.79-1.04 3-2.98 3-5.2a6 6 0 0 0-6-6z"/></svg>
            <p style="margin: 0; font-size: 0.875rem;">Log vitals to see personalized health insights.</p>
        </div>`;
        return;
    }

    const insights = generateVitalsInsights(records);
    if (insights.length === 0) {
        container.innerHTML = `<div class="empty-state" style="padding: 1.5rem; text-align: center; color: var(--text-muted);">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="margin-bottom: 0.5rem; display: block; margin-left: auto; margin-right: auto; opacity: 0.7;"><polyline points="20 6 9 17 4 12"/></svg>
            <p style="margin: 0; font-size: 0.875rem;">All vitals look normal. Keep it up!</p>
        </div>`;
        return;
    }

    container.innerHTML = insights.map(i =>
        `<div class="vitals-insight-item insight-${i.type}">
            <span class="vitals-insight-icon">${i.iconSvg || '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>'}</span>
            <span class="vitals-insight-text">${escapeHtml(i.text)}</span>
        </div>`
    ).join("");
}

function generateVitalsInsights(records) {
    const insights = [];
    const recent7 = records.slice(0, Math.min(records.length, 7));

    const alertSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
    const trendUpSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></svg>';
    const trendDownSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 18 13.5 8.5 8.5 13.5 1 6"/><polyline points="17 18 23 18 23 12"/></svg>';
    const checkSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>';
    const scaleSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v18M3 7l9-4 9 4M6 10l-3 6h6l-3-6zM18 10l-3 6h6l-3-6z"/></svg>';
    const heartSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';
    const tempSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"/></svg>';
    const sugarSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>';

    const bpRecords = recent7.filter(r => r.bpSystolic != null && r.bpDiastolic != null);
    if (bpRecords.length > 0) {
        const avgSys = bpRecords.reduce((s, r) => s + r.bpSystolic, 0) / bpRecords.length;
        const avgDia = bpRecords.reduce((s, r) => s + r.bpDiastolic, 0) / bpRecords.length;
        if (avgSys >= 140 || avgDia >= 90) {
            insights.push({ type: "alert", iconSvg: alertSvg, text: `Blood pressure has been consistently high this week (avg ${Math.round(avgSys)}/${Math.round(avgDia)} mmHg). Consider consulting a doctor.` });
        } else if (avgSys >= 130) {
            insights.push({ type: "warning", iconSvg: trendUpSvg, text: `BP slightly elevated this week (avg ${Math.round(avgSys)}/${Math.round(avgDia)} mmHg). Monitor closely.` });
        } else if (avgSys < 90) {
            insights.push({ type: "warning", iconSvg: trendDownSvg, text: `Blood pressure appears low this week. Stay hydrated and consult a doctor if symptoms persist.` });
        } else {
            insights.push({ type: "good", iconSvg: checkSvg, text: `Blood pressure is within normal range this week (avg ${Math.round(avgSys)}/${Math.round(avgDia)} mmHg).` });
        }
    }

    const sugarRecords = recent7.filter(r => r.bloodSugar != null);
    if (sugarRecords.length >= 2) {
        const avgSugar = sugarRecords.reduce((s, r) => s + r.bloodSugar, 0) / sugarRecords.length;
        const maxSugar = Math.max(...sugarRecords.map(r => r.bloodSugar));
        const minSugar = Math.min(...sugarRecords.map(r => r.bloodSugar));
        const fluctuation = maxSugar - minSugar;
        if (avgSugar > 200) {
            insights.push({ type: "alert", iconSvg: sugarSvg, text: `Blood sugar is consistently high (avg ${Math.round(avgSugar)} mg/dL). Seek medical advice.` });
        } else if (fluctuation > 80) {
            insights.push({ type: "warning", iconSvg: alertSvg, text: `Sugar levels fluctuating frequently (range: ${Math.round(minSugar)}–${Math.round(maxSugar)} mg/dL). Maintain consistent meal timing.` });
        } else if (avgSugar < 70) {
            insights.push({ type: "alert", iconSvg: alertSvg, text: `Blood sugar is low on average (${Math.round(avgSugar)} mg/dL). Risk of hypoglycemia — consult your doctor.` });
        } else {
            insights.push({ type: "good", iconSvg: checkSvg, text: `Blood sugar levels are stable this week (avg ${Math.round(avgSugar)} mg/dL).` });
        }
    }

    const weightRecords = records.filter(r => r.weight != null).slice(0, 7);
    if (weightRecords.length >= 2) {
        const first = weightRecords[weightRecords.length - 1].weight;
        const last  = weightRecords[0].weight;
        const diff  = Math.abs(last - first);
        if (diff < 0.5) {
            insights.push({ type: "info", iconSvg: scaleSvg, text: `Weight stable over last ${weightRecords.length} readings (${last} kg).` });
        } else if (last > first) {
            insights.push({ type: "info", iconSvg: trendUpSvg, text: `Weight increased by ${diff.toFixed(1)} kg over recent readings.` });
        } else {
            insights.push({ type: "info", iconSvg: trendDownSvg, text: `Weight decreased by ${diff.toFixed(1)} kg over recent readings.` });
        }
    }

    const hrRecords = recent7.filter(r => r.heartRate != null);
    if (hrRecords.length > 0) {
        const avgHr = hrRecords.reduce((s, r) => s + r.heartRate, 0) / hrRecords.length;
        if (avgHr > 100) {
            insights.push({ type: "warning", iconSvg: heartSvg, text: `Heart rate elevated this week (avg ${Math.round(avgHr)} bpm). Consider reducing stress and caffeine.` });
        } else if (avgHr < 55) {
            insights.push({ type: "info", iconSvg: heartSvg, text: `Resting heart rate is low (avg ${Math.round(avgHr)} bpm). This may be normal for athletes.` });
        }
    }

    const tempRecords = recent7.filter(r => r.temperature != null);
    if (tempRecords.length > 0) {
        const maxTemp = Math.max(...tempRecords.map(r => r.temperature));
        if (maxTemp > 38.5) {
            insights.push({ type: "alert", iconSvg: tempSvg, text: `Fever recorded (${maxTemp}°C). Rest, stay hydrated, and consult a doctor if it persists.` });
        } else if (maxTemp > 37.5) {
            insights.push({ type: "warning", iconSvg: tempSvg, text: `Slightly elevated temperature recorded (${maxTemp}°C). Monitor closely.` });
        }
    }

    return insights;
}

const announcedStreakBadges = new Set();
let lastStreakData = null;
function announceStreakBadge(data) {
    const key = data?.newlyUnlockedBadge;
    const identity = `${currentUser?.id}:${key}`;
    if (!key || announcedStreakBadges.has(identity)) return;
    const badge = (data.allBadges || []).find(item => item.key === key);
    if (!badge) return;
    announcedStreakBadges.add(identity);
    showBadgeUnlockToast(badge);
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) triggerConfetti();
}

async function renderStreakPanel() {
    if (!currentUser) return;
    const accountId = currentUser.id;
    const status = document.getElementById("streak-load-status");
    const retry = document.getElementById("streak-retry");
    if (status) { status.hidden = false; status.textContent = translate("dashboard.updatingStreak"); }
    if (retry) retry.hidden = true;

    try {
        // GET recomputes from owned occurrence evidence. fetchJsonCached shares
        // this in-flight request with the reports view and avoids duplicate DB work.
        const data = await fetchJsonCached(`${API_BASE}/streaks/${currentUser.id}`, 10000);
        if (currentUser?.id !== accountId) return;
        if (!data || !Array.isArray(data.weekDays)) throw new Error("Streak response unavailable");
        applyStreakToUI(data, false);
        announceStreakBadge(data);
        if (status) { status.textContent = ""; status.hidden = true; }
    } catch (err) {
        console.warn("Streak panel load failed:", err);
        if (currentUser?.id !== accountId) return;
        if (status) { status.hidden = false; status.textContent = translate("dashboard.streakUnavailable"); }
        if (retry) retry.hidden = false;
    }
}

document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("streak-retry")?.addEventListener("click", () => {
        invalidateDataCache("/streaks/");
        renderStreakPanel();
    });
});

function applyStreakToUI(data, animate) {
    lastStreakData = data;
    const currentStreak  = data.currentStreak  || 0;
    const longestStreak  = Math.max(data.longestStreak || 0, currentStreak);
    const perfectWeek    = data.perfectDaysThisWeek  || 0;
    const perfectMonth   = data.perfectDaysThisMonth || 0;
    const allBadges      = data.allBadges || [];
    const unlockedBadges = data.unlockedBadges || [];

    const countEl = document.getElementById("streak-current");
    const bestEl  = document.getElementById("streak-longest");
    const subEl   = document.getElementById("streak-sub-text");
    const fireEl  = document.getElementById("streak-fire-icon");

    if (countEl) {
        countEl.textContent = currentStreak;
        if (animate) countEl.style.animation = "none",
            requestAnimationFrame(() => { countEl.style.animation = "streakCountUp 0.4s ease"; });
    }
    if (bestEl)  bestEl.textContent  = longestStreak;
    const unitEl = document.querySelector("#streak-main-card .streak-unit");
    if (unitEl) unitEl.textContent = translate(currentStreak === 1 ? "dashboard.day" : "dashboard.days");
    if (subEl) {
        const progress = data.todayProgress;
        if (progress && progress.total > 0) {
            const note = progress.missed || progress.skipped
                ? translate("dashboard.streakMissedNote")
                : progress.pending || progress.unknown ? translate("dashboard.streakPendingNote") : translate("dashboard.streakCompleteNote");
            subEl.textContent = translate("dashboard.streakTakenProgress", { taken: progress.taken, total: progress.total, note });
        } else if (currentStreak === 0) {
            subEl.textContent = translate("dashboard.streakNoDoses");
        } else if (currentStreak > 0) {
            subEl.textContent = translate("dashboard.streakRestDay");
        }
    }
    if (fireEl) {
        fireEl.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="22" height="22"><path stroke-linecap="round" stroke-linejoin="round" d="M15.362 5.214A8.252 8.252 0 0112 21 8.25 8.25 0 016.038 7.048 8.287 8.287 0 009 9.6a8.983 8.983 0 013.361-6.867 8.21 8.21 0 003 2.48z"/></svg>';
    }

    const weekCount = document.getElementById("streak-week-count");
    if (weekCount) weekCount.textContent = translate("dashboard.perfectDays", { count: perfectWeek });

    const dotsRow = document.getElementById("streak-dots-row");
    if (dotsRow) {
        const dots = dotsRow.querySelectorAll(".streak-dot");
        const weekDays = Array.isArray(data.weekDays) ? data.weekDays : [];
        dots.forEach((dot, i) => {
            dot.classList.remove("dot-perfect", "dot-missed", "dot-today");
            const day = weekDays[i];
            if (!day) { dot.title = "Not available"; return; }
            if (day.state === "perfect") dot.classList.add("dot-perfect");
            else if (day.state === "failed") dot.classList.add("dot-missed");
            if (day.date === data.today) dot.classList.add("dot-today");
            dot.title = `${day.date}: ${day.state}`;
        });
    }

    setMilestoneBar("ms-3day-bar",  "ms-3day-pct",  currentStreak, 3);
    setMilestoneBar("ms-7day-bar",  "ms-7day-pct",  currentStreak, 7);
    setMilestoneBar("ms-30day-bar", "ms-30day-pct", currentStreak, 30);
    setMilestoneBar("ms-week-bar",  "ms-week-pct",  perfectWeek,   7);

    renderBadgesGrid("badges-grid", allBadges, data.newlyUnlockedBadge);

    const badgesCountEl = document.getElementById("badges-unlocked-count");
    if (badgesCountEl) badgesCountEl.textContent = translate(unlockedBadges.length === 1 ? "dashboard.badgesEarnedOne" : "dashboard.badgesEarned", { count: unlockedBadges.length });
}

function setMilestoneBar(barId, pctId, current, target) {
    const bar = document.getElementById(barId);
    const pct = document.getElementById(pctId);
    if (!bar || !pct) return;
    const progress = Math.max(0, Math.min(100, Math.round((current / target) * 100)));
    bar.style.width = progress + "%";
    pct.textContent = progress >= 100 ? "100%" : progress + "%";
}

function streakBadgeSvg(key) {
    const paths = {
        first_day: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z"/>',
        three_day: '<path d="M12 21c4 0 7-3.1 7-7.1 0-2.3-1.1-4.4-3.2-6.1.2 2-1 3.3-2 3.7.3-3.5-1.5-6.5-4-8.5.2 3.2-1.5 4.8-3 6.7A7 7 0 0 0 12 21Z"/>',
        week_warrior: '<path d="M7 4h10v7a5 5 0 0 1-10 0V4ZM7 6H4v2a4 4 0 0 0 4 4m9-6h3v2a4 4 0 0 1-4 4m-4 4v4m-4 0h8"/>',
        month_master: '<circle cx="12" cy="9" r="5"/><path d="m8 13-2 8 6-3 6 3-2-8"/>'
    };
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[key] || paths.first_day}</svg>`;
}

function renderBadgesGrid(containerId, allBadges, newlyUnlocked) {
    const grid = document.getElementById(containerId);
    if (!grid || !allBadges) return;

    grid.innerHTML = allBadges.map(badge => {
        const isNew = badge.key === newlyUnlocked;
        const cls = badge.unlocked
            ? `badge-unlocked${isNew ? " badge-new-unlock" : ""}`
            : "badge-locked";
        return `
            <div class="badge-item ${cls}" title="${escapeHtml(badge.description)}">
                ${!badge.unlocked ? '<span class="badge-lock-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" width="14" height="14"><path stroke-linecap="round" stroke-linejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z"/></svg></span>' : ""}
                <span class="badge-icon badge-icon-${badge.key}" aria-hidden="true">${streakBadgeSvg(badge.key)}</span>
                <span class="badge-title">${escapeHtml(badge.title)}</span>
                <span class="badge-desc">${escapeHtml(badge.description)}</span>
            </div>`;
    }).join("");
}


async function renderReportsStreak() {
    if (!currentUser) return null;

    try {
        const data = await fetchJsonCached(`${API_BASE}/streaks/${currentUser.id}`, 10000);

        const currentStreak = data.currentStreak  || 0;
        const longestStreak = data.longestStreak  || 0;
        const perfectWeek   = data.perfectDaysThisWeek  || 0;
        const perfectMonth  = data.perfectDaysThisMonth || 0;
        const unlockedBadges = (data.allBadges || []).filter(b => b.unlocked);

        const rptCurrent = document.getElementById("rpt-current-streak");
        const rptLongest = document.getElementById("rpt-longest-streak");
        const rptWeek    = document.getElementById("rpt-perfect-week");
        const rptMonth   = document.getElementById("rpt-perfect-month");

        if (rptCurrent) rptCurrent.textContent = currentStreak;
        if (rptLongest) rptLongest.textContent = longestStreak;
        if (rptWeek)    rptWeek.textContent    = `${perfectWeek}/7`;
        if (rptMonth)   rptMonth.textContent   = `${perfectMonth}/${data.daysInMonth || 30}`;

        const insightEl  = document.getElementById("rpt-ai-insight");
        const insightText = document.getElementById("rpt-ai-text");
        if (insightEl && insightText) {
            const msg = generateAiInsight(currentStreak, longestStreak, perfectWeek, unlockedBadges.length);
            insightText.textContent = msg;
            insightEl.style.display = "flex";
        }

        const badgesGrid = document.getElementById("rpt-badges-grid");
        if (badgesGrid) {
            if (unlockedBadges.length === 0) {
                badgesGrid.innerHTML = '<p class="empty-state" style="font-size:0.8rem;">No badges yet — keep taking your doses!</p>';
            } else {
                badgesGrid.innerHTML = unlockedBadges.map(b =>
                    `<div class="rpt-badge-chip">
                        <span class="rpt-badge-chip-icon" aria-hidden="true">${streakBadgeSvg(b.key)}</span>
                        <span>${escapeHtml(b.title)}</span>
                    </div>`
                ).join("");
            }
        }

        applyStreakToUI(data, false);
        announceStreakBadge(data);
        // Reuse this same response in the analytics dashboard.
        return data;
    } catch (err) {
        console.warn("Reports streak load failed:", err);
        return null;
    }
}

function generateAiInsight(streak, longest, perfectWeek, badgeCount) {
    if (streak === 0 && longest === 0) {
        return "Start taking your doses consistently to build your first streak. Even one perfect day is a great beginning!";
    }
    if (streak === 0 && longest > 0) {
        return `You had a best streak of ${longest} days. Don't give up — restart today and beat your record!`;
    }
    if (streak >= 30) {
        return `Outstanding! A ${streak}-day streak shows exceptional dedication to your health. You're an Adherence Master!`;
    }
    if (streak >= 14) {
        return `Excellent work maintaining a ${streak}-day streak! You're building a powerful health habit.`;
    }
    if (streak >= 7) {
        return `Great job maintaining a ${streak}-day streak! Consistency like this significantly improves treatment outcomes.`;
    }
    if (streak >= 3) {
        return `You're on a ${streak}-day streak — keep going! ${7 - streak} more days to earn the Week Warrior badge.`;
    }
    if (perfectWeek >= 5) {
        return `${perfectWeek} out of 7 days this week were perfect. You're improving adherence consistency!`;
    }
    if (badgeCount > 0) {
        return `You've earned ${badgeCount} achievement badge${badgeCount > 1 ? "s" : ""}. Keep up the great work!`;
    }
    return "You're building a healthy habit. Take all scheduled doses today to grow your streak!";
}

function showBadgeUnlockToast(badge) {
    const container = document.getElementById("toast-container");
    if (!container) return;

    const toast = document.createElement("div");
    toast.className = "toast toast-success";
    toast.setAttribute("role", "alert");
    toast.innerHTML = `
        <span class="toast-icon streak-toast-icon" aria-hidden="true">${streakBadgeSvg(badge.key)}</span>
        <div style="flex:1;">
            <div style="font-weight:700;font-size:0.82rem;">Badge Unlocked: ${escapeHtml(badge.title)}</div>
            <div style="font-size:0.72rem;color:var(--text-muted);margin-top:1px;">${escapeHtml(badge.description)}</div>
        </div>
        <button class="toast-close" aria-label="Dismiss">&times;</button>
    `;
    container.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add("toast-visible"));

    const dismiss = () => {
        toast.classList.remove("toast-visible");
        toast.classList.add("toast-hiding");
        setTimeout(() => toast.remove(), 300);
    };
    toast.querySelector(".toast-close").addEventListener("click", dismiss);
    setTimeout(dismiss, 5000);
}

function triggerConfetti() {
    const colors = ["#00A19B", "#f97316", "#22c55e", "#7c3aed", "#f59e0b", "#ef4444"];
    const container = document.createElement("div");
    container.className = "confetti-container";
    document.body.appendChild(container);

    for (let i = 0; i < 28; i++) {
        const piece = document.createElement("div");
        piece.className = "confetti-piece";
        piece.style.cssText = `
            left: ${Math.random() * 100}%;
            background: ${colors[Math.floor(Math.random() * colors.length)]};
            animation-delay: ${Math.random() * 0.5}s;
            animation-duration: ${1.0 + Math.random() * 0.8}s;
            transform: rotate(${Math.random() * 360}deg);
            width: ${6 + Math.random() * 6}px;
            height: ${6 + Math.random() * 6}px;
            border-radius: ${Math.random() > 0.5 ? "50%" : "2px"};
        `;
        container.appendChild(piece);
    }

    setTimeout(() => container.remove(), 2500);
}

// ─────────────────────────────────────────────────────────────────────────────
//  SINGLE SOURCE OF TRUTH: period filter helper
//
//  Replaces the old duplicate adashFilterByPeriod / filterByPeriod functions.
//  Both call sites now use this one function.
//
//  @param {Array}  items      - array of objects to filter
//  @param {string|number} period
//                 "all" → return everything
//                 number or numeric string → return items from last N days
//  @param {string} dateField  - key on each item whose value is a date string
//  @returns {Array} filtered subset
// ─────────────────────────────────────────────────────────────────────────────
function filterByPeriod(items, period, dateField) {
    if (period === "all" || !period) return items;
    const days = parseInt(period, 10);
    if (isNaN(days) || days <= 0) return items;
    // Start of the cutoff day (midnight, local time).
    // "days=7" covers today + the 6 preceding calendar days.
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - (days - 1));
    cutoff.setHours(0, 0, 0, 0);

    // Build a "YYYY-MM-DD" string for the cutoff so we can compare date
    // strings directly.  Using string comparison on ISO dates avoids the
    // UTC-vs-local pitfall: new Date("2026-06-07") is parsed as UTC midnight,
    // so comparing it to a local-midnight Date object fails for UTC+ zones —
    // today's logs would be incorrectly excluded.
    const cutoffStr = [
        cutoff.getFullYear(),
        String(cutoff.getMonth() + 1).padStart(2, "0"),
        String(cutoff.getDate()).padStart(2, "0")
    ].join("-"); // "YYYY-MM-DD"

    return items.filter(item => {
        const dateStr = (item[dateField] || "").substring(0, 10); // "YYYY-MM-DD"
        return dateStr >= cutoffStr;
    });
}

function fmtDateTime(d) {
    if (!d) return "—";
    const dt = d instanceof Date ? d : new Date(d);
    return dt.toLocaleString("en-GB", {
        day: "2-digit", month: "short", year: "numeric",
        hour: "2-digit", minute: "2-digit"
    });
}

function fmtDate(d) {
    if (!d) return "—";
    const dt = d instanceof Date ? d : new Date(d);
    return dt.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
}

function setExportLoading(btn, loadingText) {
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span style="opacity:0.7">${loadingText}</span>`;
    return () => { btn.disabled = false; btn.innerHTML = orig; };
}

const PDF_BRAND   = [0, 161, 155];   // --primary #00A19B
const PDF_DARK    = [26, 23, 20];    // --text-primary
const PDF_MUTED   = [140, 130, 120]; // --text-muted
const PDF_BORDER  = [207, 200, 190]; // --border
const PDF_SUCCESS = [45, 164, 78];   // --success
const PDF_DANGER  = [220, 38, 38];   // --danger
const PDF_LIGHT   = [245, 241, 236]; // --surface

function pdfHeader(doc, title, subtitle) {
    const W = doc.internal.pageSize.getWidth();

    // Teal header bar
    doc.setFillColor(...PDF_BRAND);
    doc.rect(0, 0, W, 20, "F");

    // White brand pill (left)
    doc.setFillColor(255, 255, 255);
    doc.roundedRect(10, 4, 36, 12, 3, 3, "F");

    // Brand name — ASCII-safe, no emoji
    doc.setTextColor(...PDF_BRAND);
    doc.setFontSize(10);
    doc.setFont("helvetica", "bold");
    doc.text("DoseBuddy", 14, 12);

    // Centered report title
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(11);
    doc.setFont("helvetica", "bold");
    doc.text(title, W / 2, 12, { align: "center" });

    // Right-aligned subtitle (date)
    doc.setFontSize(7);
    doc.setFont("helvetica", "normal");
    doc.text(subtitle, W - 10, 12, { align: "right" });

    // Thin accent line below header
    doc.setDrawColor(...PDF_BRAND);
    doc.setLineWidth(0.5);
    doc.line(0, 20, W, 20);

    doc.setTextColor(...PDF_DARK);
    return 26;
}

function pdfSection(doc, y, text) {
    const W = doc.internal.pageSize.getWidth();
    doc.setFillColor(...PDF_LIGHT);
    doc.rect(10, y, W - 20, 8, "F");
    doc.setDrawColor(...PDF_BORDER);
    doc.rect(10, y, W - 20, 8, "S");
    doc.setFontSize(9);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(...PDF_BRAND);
    doc.text(text.toUpperCase(), 14, y + 5.5);
    doc.setTextColor(...PDF_DARK);
    doc.setFont("helvetica", "normal");
    return y + 12;
}

function pdfInfoRow(doc, y, label, value) {
    doc.setFontSize(8.5);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(...PDF_MUTED);
    doc.text(label + ":", 14, y);
    doc.setFont("helvetica", "normal");
    doc.setTextColor(...PDF_DARK);
    doc.text(String(value ?? "—"), 60, y);
    return y + 6;
}

function pdfFooter(doc) {
    const W = doc.internal.pageSize.getWidth();
    const H = doc.internal.pageSize.getHeight();
    const pages = doc.internal.getNumberOfPages();
    for (let i = 1; i <= pages; i++) {
        doc.setPage(i);
        doc.setDrawColor(...PDF_BORDER);
        doc.line(10, H - 12, W - 10, H - 12);
        doc.setFontSize(7);
        doc.setTextColor(...PDF_MUTED);
        doc.text("DoseBuddy — Confidential Medical Report", 14, H - 7);
        doc.text(`Page ${i} of ${pages}`, W - 14, H - 7, { align: "right" });
    }
}

async function fetchAllHistoryPages(userId, maxRecords = 5000) {
    const size = 500;
    const records = [];
    for (let page = 0; records.length < maxRecords; page++) {
        const res = await authFetch(`${API_BASE}/logs/history/${userId}?page=${page}&size=${size}`);
        if (!res.ok) throw new Error("Failed to fetch history");
        const batch = await res.json();
        records.push(...batch);
        if (batch.length < size) break;
    }
    return records.slice(0, maxRecords);
}

let doctorHealthReport = null;
let doctorReportDirty = false;
let doctorReportRequest = 0;
let doctorReportBusy = false;
function doctorReportSections() {
    return Object.fromEntries(Array.from(document.querySelectorAll("[data-report-section]"), input => [input.dataset.reportSection, input.checked]));
}
function invalidateDoctorHealthReport() {
    doctorReportRequest++;
    doctorHealthReport = null;
    doctorReportDirty = true;
    const preview = document.getElementById("doctor-report-preview");
    if (preview) { preview.replaceChildren(); preview.hidden = true; }
    const shareAction = document.getElementById("share-health-report");
    if (shareAction) shareAction.disabled = true;
    const status = document.getElementById("doctor-report-status");
    if (status) status.textContent = "Configuration changed. Preview or download the updated report.";
}
function setupDoctorHealthReport() {
    const period = document.getElementById("doctor-report-period");
    const custom = document.getElementById("doctor-report-custom-range");
    document.getElementById("export-reports-pdf")?.addEventListener("click", () => {
        const today = doctorReportTodayDate();
        for (const id of ["doctor-report-from", "doctor-report-to"]) document.getElementById(id).max = today;
        openModal("doctor-report-modal");
    });
    document.getElementById("doctor-report-modal")?.addEventListener("click", event => {
        if (event.target === event.currentTarget && !doctorReportDirty) closeModal("doctor-report-modal");
    });
    period?.addEventListener("change", () => { custom.hidden = period.value !== "custom"; invalidateDoctorHealthReport(); });
    for (const id of ["doctor-report-from", "doctor-report-to"]) document.getElementById(id)?.addEventListener("change", invalidateDoctorHealthReport);
    document.querySelectorAll("[data-report-section]").forEach(input => input.addEventListener("change", invalidateDoctorHealthReport));
    document.getElementById("preview-health-report")?.addEventListener("click", loadDoctorHealthReport);
    document.getElementById("download-health-report")?.addEventListener("click", downloadDoctorHealthReport);
    document.getElementById("share-health-report")?.addEventListener("click", shareDoctorHealthReport);
}

function doctorReportRange() {
    const end = new Date(`${doctorReportTodayDate()}T00:00:00Z`);
    const period = document.getElementById("doctor-report-period")?.value || "7";
    let start = new Date(end);
    if (period === "custom") {
        const fromValue = document.getElementById("doctor-report-from")?.value;
        const toValue = document.getElementById("doctor-report-to")?.value;
        if (!fromValue || !toValue) throw new Error("Choose both dates for your custom range.");
        start = new Date(`${fromValue}T00:00:00Z`);
        const selectedEnd = new Date(`${toValue}T00:00:00Z`);
        if (!doctorIsValidDate(fromValue) || !doctorIsValidDate(toValue) || Number.isNaN(start.getTime()) || Number.isNaN(selectedEnd.getTime()) || start > selectedEnd) throw new Error("The start date must be before or the same as end date, using valid calendar dates.");
        if (selectedEnd > end) throw new Error("The report end date cannot be in the future.");
        if ((selectedEnd - start) / 86400000 > 365) throw new Error("Choose a range of 366 days or less.");
        return {from:fromValue,to:toValue};
    }
    if (period === "all") return {from:"all",to:doctorLocalDateString(end)};
    start.setUTCDate(start.getUTCDate()-Number(period)+1);
    return {from:doctorLocalDateString(start),to:doctorLocalDateString(end)};
}

function doctorReportTodayDate() {
    const zone=currentUser?.timeZone;
    if(zone){
        try{
            const parts=new Intl.DateTimeFormat("en-CA",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
            const part=type=>parts.find(item=>item.type===type)?.value;
            return `${part("year")}-${part("month")}-${part("day")}`;
        }catch(_){/* Use the device's local calendar if the stored zone is invalid. */}
    }
    const today=new Date();
    const pad=n=>String(n).padStart(2,"0");
    return `${today.getFullYear()}-${pad(today.getMonth()+1)}-${pad(today.getDate())}`;
}

function doctorIsValidDate(value) {
    if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
    const date=new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime())&&date.toISOString().slice(0,10)===value;
}

function doctorLocalDateString(date) {
    const pad = n => String(n).padStart(2,"0");
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth()+1)}-${pad(date.getUTCDate())}`;
}

async function prepareDoctorHealthReport() {
    if (!currentUser) throw new Error("Please sign in to generate a report.");
    if (currentUser.role?.toUpperCase() !== "PATIENT") throw new Error("Doctor health reports are prepared by the patient from their own account.");
    const range = doctorReportRange(), sections = doctorReportSections();
    if (!Object.values(sections).some(Boolean)) throw new Error("Select at least one section to include.");
    const requestId = ++doctorReportRequest;
    const response = await authFetch(`${API_BASE}/health-reports?${new URLSearchParams(range)}`);
    const body = await response.json().catch(() => ({}));
    if (requestId !== doctorReportRequest) throw new Error("Report settings changed. Please try again.");
    if (!response.ok) throw new Error(body.message || "Could not prepare this report.");
    return {...normalizeDoctorHealthReport(body), sections};
}

async function loadDoctorHealthReport() {
    if (doctorReportBusy) return;
    const status = document.getElementById("doctor-report-status"), preview = document.getElementById("doctor-report-preview");
    doctorReportBusy = true;
    const button = document.getElementById("preview-health-report");
    button.disabled = true;
    status.textContent = "Preparing your preview…";
    try {
        const report = await prepareDoctorHealthReport();
        renderDoctorHealthReportPreview(report);
        doctorHealthReport = report;
        preview.hidden = false;
        doctorReportDirty = true;
        document.getElementById("share-health-report").disabled = false;
        status.textContent = `Report preview ready for ${report.from} to ${report.to}.`;
    } catch (error) {
        doctorHealthReport = null;
        preview.replaceChildren(); preview.hidden = true;
        document.getElementById("share-health-report").disabled = true;
        status.textContent = error.message || "Could not prepare this report. Please try again.";
    } finally { doctorReportBusy = false; button.disabled = false; }
}

function normalizeDoctorHealthReport(source) {
    if (source && Object.prototype.hasOwnProperty.call(source,"doseSummary")) {
        return {
            patientName:source.patientName||null,patientAge:Number.isFinite(source.patientAge)?source.patientAge:null,
            generatedAtUtc:source.generatedAtUtc,from:source.from,to:source.to,
            medications:(source.medications||[]).map(m=>({...m,schedule:m.schedule||m.times||[]})),
            doseSummary:source.doseSummary||{},trendGranularity:source.trendGranularity||"day",dailyTrend:(source.dailyTrend||[]).map(d=>({...d,pending:d.pending??Math.max(0,(d.scheduled||0)-(d.taken||0)-(d.skipped||0)-(d.missed||0))})),
            doseHistory:source.doseHistory||[],todayDate:source.todayDate,todayTimeZone:source.todayTimeZone,todayMedicines:source.todayMedicines||[],
            symptoms:source.symptoms||[],water:source.water||{goalMl:null,totalMl:0,daily:[],entries:[]},vitals:source.vitals||[],bmi:source.bmi||[],
            dataNotes:source.dataNotes||[],disclaimer:source.disclaimer||"This report summarizes information recorded by the user in DoseBuddy. It is intended to support discussions with healthcare professionals and is not a medical diagnosis."
        };
    }
    const dob=source.patient?.dateOfBirth;
    let age=null;
    if(dob){const born=new Date(`${dob}T00:00:00Z`),now=new Date();let years=now.getUTCFullYear()-born.getUTCFullYear();if(now.getUTCMonth()<born.getUTCMonth()||(now.getUTCMonth()===born.getUTCMonth()&&now.getUTCDate()<born.getUTCDate()))years--;if(years>=0&&years<=125)age=years;}
    const doses=source.doses||{};
    return {
        patientName:source.patient?.name||null,patientAge:age,generatedAtUtc:source.generatedAt,
        from:source.period?.from,to:source.period?.to,
        medications:(source.medications||[]).map(m=>({id:m.id,name:m.name,dosage:m.dosage,instructions:m.instructions||null,startDate:m.startDate,endDate:m.endDate,schedule:m.times||[]})),
        doseSummary:{scheduled:doses.scheduled||0,taken:doses.taken||0,skipped:doses.skipped||0,missed:doses.missed||0,pending:doses.pending||0,adherencePercentage:doses.adherencePercentage||0},
        dailyTrend:(doses.daily||[]).map(d=>({date:d.date,scheduled:d.scheduled||0,taken:d.taken||0,skipped:d.skipped||0,missed:d.missed||0,pending:Math.max(0,(d.scheduled||0)-(d.taken||0)-(d.skipped||0)-(d.missed||0))})),
        doseHistory:source.doseHistory||[],
        symptoms:source.symptoms||[],water:source.water||{goalMl:null,totalMl:0,daily:[],entries:[]},
        vitals:(source.vitals||[]).map(v=>({recordedAt:v.recordedAt,bpSystolic:v.bpSystolic,bpDiastolic:v.bpDiastolic,bloodSugar:v.bloodSugar,weightKg:v.weight,heartRate:v.heartRate,temperatureC:v.temperature,notes:v.notes})),
        bmi:(source.bmi||[]).map(b=>({recordedAt:b.createdAt,bmi:b.bmiValue,category:b.bmiCategory,heightCm:b.height,weightKg:b.weight})),
        dataNotes:source.dataNotes||[],disclaimer:"This report summarizes information recorded by the user in DoseBuddy. It is intended to support discussions with healthcare professionals and is not a medical diagnosis."
    };
}

function doctorPreviewTable(title, headers, rows, emptyMessage="No records in this period.") {
    const section=document.createElement("section"); section.className="doctor-preview-section";
    const heading=document.createElement("h4"); heading.textContent=title; section.append(heading);
    if(!rows.length){const p=document.createElement("p");p.className="doctor-preview-muted";p.textContent=emptyMessage;section.append(p);return section;}
    const wrap=document.createElement("div");wrap.className="doctor-preview-table-wrap";
    const table=document.createElement("table");const thead=document.createElement("thead"),hr=document.createElement("tr");
    headers.forEach(h=>{const th=document.createElement("th");th.scope="col";th.textContent=h;hr.append(th);});thead.append(hr);table.append(thead);
    const tbody=document.createElement("tbody");rows.forEach(row=>{const tr=document.createElement("tr");row.forEach(value=>{const td=document.createElement("td");td.textContent=value==null||value===""?"—":String(value);tr.append(td);});tbody.append(tr);});table.append(tbody);wrap.append(table);section.append(wrap);return section;
}

function renderDoctorHealthReportPreview(report) {
    const root=document.getElementById("doctor-report-preview");root.replaceChildren();
    const s=report.sections;
    const header=document.createElement("div");header.className="doctor-preview-header";
    const title=document.createElement("h3");title.textContent="DoseBuddy Health Summary";
    const period=document.createElement("p");period.textContent=`${report.from} to ${report.to} · Generated ${doctorReportDateTime(report.generatedAtUtc,report.todayTimeZone)}`;header.append(title,period);root.append(header);
    if(s.profile){const patient=document.createElement("p");patient.className="doctor-preview-patient";patient.textContent=`Patient: ${report.patientName||"Not provided"}${report.patientAge==null?"":` · Age ${report.patientAge}`}`;root.append(patient);}
    const d=report.doseSummary||{};
    if(s.medications)root.append(doctorPreviewTable("Medication list and instructions",["Medicine","Dosage","Instructions","Start","End"],(report.medications||[]).map(m=>[m.name,m.dosage,m.instructions,m.startDate,m.endDate])));
    if(s.schedule)root.append(doctorPreviewTable("Medication schedule",["Medicine","Scheduled times","Period"],(report.medications||[]).map(m=>[m.name,(m.schedule||[]).map(t=>String(t).slice(0,5)).join(", "),`${m.startDate||"—"} – ${m.endDate||"—"}`])));
    if(s.today)root.append(doctorPreviewTable(`Today's Medicines · ${report.todayDate} (${report.todayTimeZone})`,["Medicine","Dosage","Time","Instructions","Status"],(report.todayMedicines||[]).map(m=>[m.name,m.dosage,m.scheduledTime,m.instructions,m.status]),"No medicines scheduled for today."));
    if(s.summary){const stats=document.createElement("p");stats.className="doctor-preview-stats";stats.textContent=`Doses scheduled: ${d.scheduled??0} · Taken: ${d.taken??0} · Skipped: ${d.skipped??0} · Missed: ${d.missed??0} · Pending: ${d.pending??0} · Adherence: ${d.adherencePercentage??0}%`;root.append(stats);}
    if(s.trends){root.append(doctorPreviewTable(report.trendGranularity==="month"?"Monthly dose trend":"Daily dose trend",["Date","Scheduled","Taken","Skipped","Missed","Pending"],(report.dailyTrend||[]).map(x=>[x.date,x.scheduled,x.taken,x.skipped,x.missed,x.pending])));
        const chart=document.createElement("div");chart.className="doctor-preview-chart";chart.setAttribute("role","img");chart.setAttribute("aria-label","Daily taken doses compared with scheduled doses");
        (report.dailyTrend||[]).forEach(day=>{const item=document.createElement("div");item.className="doctor-preview-chart-item";const bar=document.createElement("span");bar.className="doctor-preview-chart-bar";bar.style.height=`${Math.max(3,Math.round(48*(day.scheduled?day.taken/day.scheduled:0)))}px`;bar.title=`${day.date}: ${day.taken} taken of ${day.scheduled} scheduled`;const label=document.createElement("small");label.textContent=String(day.date).slice(5);item.append(bar,label);chart.append(item);});root.append(chart);}
    if(s.history)root.append(doctorPreviewTable("Dose history",["Date","Time","Medicine","Dosage","Status"],(report.doseHistory||[]).map(x=>[x.date,x.time,x.medicationName,x.dosage,x.status])));
    if(s.symptoms)root.append(doctorPreviewTable("Recorded symptoms",["Onset","Symptom","Severity (0–10)","Notes"],(report.symptoms||[]).map(x=>[doctorReportDateTime(x.onsetAt,report.todayTimeZone),x.symptom,x.severity,x.notes])));
    if(s.water){const water=report.water||{};const summary=document.createElement("p");summary.className="doctor-preview-stats";summary.textContent=`Water consumed: ${water.totalMl??0} ml · Current daily goal: ${water.goalMl==null?"Not set":`${water.goalMl} ml`} · Days goal reached: ${water.daysGoalReached??"Unknown"}`;root.append(summary);
        root.append(doctorPreviewTable("Daily water intake",["Date","Consumed","Goal completion"],(water.daily||[]).map(day=>[day.date,`${day.amountMl} ml`,day.goalPercentage==null?"—":`${day.goalPercentage}%`]),"No water intake recorded in this period."));
        root.append(doctorPreviewTable("Water entries",["Logged","Amount"],(water.entries||[]).map(entry=>[doctorReportDateTime(entry.loggedAt,report.todayTimeZone),`${entry.amountMl} ml`]),"No water entries recorded in this period."));}
    if(s.vitals){root.append(doctorPreviewTable("Vitals",["Recorded","Blood pressure","Glucose","Weight","Heart rate","Temperature","Notes"],(report.vitals||[]).map(x=>[doctorReportDateTime(x.recordedAt,report.todayTimeZone),x.bpSystolic==null?"":`${x.bpSystolic}/${x.bpDiastolic??"—"} mmHg`,x.bloodSugar==null?"":`${x.bloodSugar} mg/dL`,x.weightKg==null?"":`${x.weightKg} kg`,x.heartRate==null?"":`${x.heartRate} bpm`,x.temperatureC==null?"":`${x.temperatureC} °C`,x.notes])));
        root.append(doctorPreviewTable("BMI records",["Recorded","BMI","Category","Height","Weight"],(report.bmi||[]).map(x=>[doctorReportDateTime(x.recordedAt,report.todayTimeZone),x.bmi,x.category,x.heightCm==null?"":`${x.heightCm} cm`,x.weightKg==null?"":`${x.weightKg} kg`])));}
    const notes=document.createElement("p");notes.className="doctor-preview-muted";notes.textContent=(report.dataNotes||[]).join(" ");root.append(notes);
    const disclaimer=document.createElement("p");disclaimer.className="doctor-report-disclaimer";disclaimer.textContent=report.disclaimer;root.append(disclaimer);
}

function doctorReportDateTime(value,zone) {
    if(!value)return "—";const normalized=String(value).replace(" ","T");const date=new Date(/[zZ]|[+-]\d\d:\d\d$/.test(normalized)?normalized:`${normalized}Z`);
    return Number.isNaN(date.getTime())?String(value):new Intl.DateTimeFormat("en-GB",{timeZone:zone||undefined,dateStyle:"medium",timeStyle:"short"}).format(date);
}

function buildDoctorHealthReportPdf(report) {
    if(!window.jspdf?.jsPDF) throw new Error("PDF tools are unavailable. Refresh the page and try again.");
    const {jsPDF}=window.jspdf,doc=new jsPDF({orientation:"portrait",unit:"mm",format:"a4"}),W=doc.internal.pageSize.getWidth();
    let y=pdfHeader(doc,"Doctor-ready Health Report",`Period: ${report.from} to ${report.to} · Generated: ${doctorReportDateTime(report.generatedAtUtc,report.todayTimeZone)}`);
    const s=report.sections;
    const section=(name,needed=20)=>{if(y+needed>278){doc.addPage();y=pdfHeader(doc,"Health Report (continued)",`Period: ${report.from} to ${report.to}`);}y=pdfSection(doc,y,name);};
    const table=(title,head,body,emptyMessage="None recorded in this period")=>{section(title);if(!body.length){y=pdfInfoRow(doc,y,"Records",emptyMessage);return;}doc.autoTable({startY:y,margin:{left:10,right:10},head:[head],body,styles:{fontSize:7,cellPadding:2,overflow:"linebreak"},headStyles:{fillColor:PDF_BRAND,textColor:255}});y=doc.lastAutoTable.finalY+4;};
    if(s.profile){section("Patient information");y=pdfInfoRow(doc,y,"Name",report.patientName||"Not provided");if(report.patientAge!=null)y=pdfInfoRow(doc,y,"Age",`${report.patientAge} years`);y=pdfInfoRow(doc,y,"Report period",`${report.from} to ${report.to}`);y+=2;}
    if(s.medications)table("Medication list and instructions",["Medicine","Dosage","Instructions","Start","End"],(report.medications||[]).map(m=>[m.name||"—",m.dosage||"—",m.instructions||"—",m.startDate||"—",m.endDate||"—"]));
    if(s.schedule)table("Medication schedule",["Medicine","Scheduled times","Start","End"],(report.medications||[]).map(m=>[m.name||"—",(m.schedule||[]).map(t=>String(t).slice(0,5)).join(", ")||"—",m.startDate||"—",m.endDate||"—"]));
    if(s.today)table(`Today's Medicines — ${report.todayDate} (${report.todayTimeZone})`,["Medicine","Dosage","Time","Instructions","Status"],(report.todayMedicines||[]).map(m=>[m.name||"—",m.dosage||"—",m.scheduledTime||"—",m.instructions||"—",m.status]),"No medicines scheduled for today.");
    if(s.summary){section("Medication adherence",32);const d=report.doseSummary||{};for(const [label,value] of [["Scheduled",d.scheduled??0],["Taken",d.taken??0],["Skipped",d.skipped??0],["Missed",d.missed??0],["Pending",d.pending??0],["Adherence",`${d.adherencePercentage??0}%`]])y=pdfInfoRow(doc,y,label,value);y+=2;}
    if(s.trends){section(report.trendGranularity==="month"?"Monthly adherence trend":"Daily adherence trend",55);const trend=report.dailyTrend||[];if(trend.length){const chartLeft=20,chartWidth=W-40,barGap=chartWidth/trend.length,maximum=Math.max(1,...trend.map(x=>x.scheduled||0));trend.forEach((day,index)=>{const x=chartLeft+index*barGap+1,bh=30*(day.taken||0)/maximum;doc.setFillColor(...PDF_BRAND);doc.rect(x,y+32-bh,Math.max(1,barGap-2),bh,"F");if(trend.length<=14){doc.setFontSize(5.5);doc.setTextColor(...PDF_MUTED);doc.text(String(day.date).slice(5),x,y+36,{angle:45});}});doc.setFontSize(7);doc.setTextColor(...PDF_DARK);doc.text("Taken doses (bar height relative to scheduled doses)",20,y+44);y+=50;}else{doc.setFontSize(8);doc.text("No scheduled doses in this period.",14,y+4);y+=10;}}
    if(s.history)table("Dose history",["Date","Time","Medicine","Dosage","Status"],(report.doseHistory||[]).map(x=>[x.date,x.time,x.medicationName,x.dosage||"—",x.status]));
    if(s.symptoms)table("Recorded symptoms",["Onset","Symptom","Severity (0–10)","Notes"],(report.symptoms||[]).map(x=>[doctorReportDateTime(x.onsetAt,report.todayTimeZone),x.symptom,x.severity??"—",x.notes||"—"]));
    if(s.water){const water=report.water||{};section("Water intake");y=pdfInfoRow(doc,y,"Consumed",`${water.totalMl??0} ml`);y=pdfInfoRow(doc,y,"Current daily goal",water.goalMl==null?"Not set":`${water.goalMl} ml`);y=pdfInfoRow(doc,y,"Days goal reached",water.daysGoalReached??"Unknown");
        table("Daily water intake",["Date","Consumed","Goal completion"],(water.daily||[]).map(day=>[day.date,`${day.amountMl} ml`,day.goalPercentage==null?"—":`${day.goalPercentage}%`]));
        table("Water entries",["Logged","Amount"],(water.entries||[]).map(entry=>[doctorReportDateTime(entry.loggedAt,report.todayTimeZone),`${entry.amountMl} ml`]));}
    if(s.vitals){table("Vitals",["Recorded","BP (mmHg)","Glucose","Weight","Heart rate","Temp"],(report.vitals||[]).map(x=>[doctorReportDateTime(x.recordedAt,report.todayTimeZone),x.bpSystolic==null?"—":`${x.bpSystolic}/${x.bpDiastolic??"—"}`,x.bloodSugar==null?"—":`${x.bloodSugar} mg/dL`,x.weightKg==null?"—":`${x.weightKg} kg`,x.heartRate==null?"—":`${x.heartRate} bpm`,x.temperatureC==null?"—":`${x.temperatureC} °C`]));
        table("BMI records",["Recorded","BMI","Category","Height","Weight"],(report.bmi||[]).map(x=>[doctorReportDateTime(x.recordedAt,report.todayTimeZone),x.bmi??"—",x.category||"—",x.heightCm==null?"—":`${x.heightCm} cm`,x.weightKg==null?"—":`${x.weightKg} kg`]));}
    section("Notes");doc.setFontSize(8);doc.setTextColor(...PDF_DARK);(report.dataNotes||[]).forEach(n=>{if(y>275){doc.addPage();y=pdfHeader(doc,"Health Report (continued)",`Period: ${report.from} to ${report.to}`);}const lines=doc.splitTextToSize(`• ${n}`,W-28);doc.text(lines,14,y);y+=lines.length*4+2;});
    if(y>260){doc.addPage();y=pdfHeader(doc,"Health Report (continued)",`Period: ${report.from} to ${report.to}`);}section("Disclaimer",20);doc.setFontSize(8);doc.setTextColor(...PDF_DARK);doc.text(doc.splitTextToSize(report.disclaimer||"This report summarizes information recorded by the user in DoseBuddy. It is intended to support discussions with healthcare professionals and is not a medical diagnosis.",W-28),14,y+2);
    pdfFooter(doc);return doc;
}

function drawDoctorReportLineChart(doc,y,points,label,pageWidth) {
    const left=24,right=pageWidth-14,top=y+4,bottom=y+39,values=points.map(p=>p.value),min=Math.min(...values),max=Math.max(...values),span=max-min||1;
    doc.setDrawColor(...PDF_BORDER);doc.line(left,bottom,right,bottom);doc.line(left,top,left,bottom);doc.setDrawColor(...PDF_BRAND);doc.setFillColor(...PDF_BRAND);
    const coords=points.map((p,i)=>({x:left+(right-left)*(points.length===1?0:i/(points.length-1)),y:bottom-((p.value-min)/span)*(bottom-top)}));
    for(let i=1;i<coords.length;i++)doc.line(coords[i-1].x,coords[i-1].y,coords[i].x,coords[i].y);
    coords.forEach(c=>doc.circle(c.x,c.y,0.8,"F"));doc.setFontSize(6.5);doc.setTextColor(...PDF_MUTED);doc.text(`Range: ${min}–${max}`,left,top-1);doc.text(label,left,bottom+6);return y+49;
}

async function downloadDoctorHealthReport() {
    if (doctorReportBusy) return;
    const status = document.getElementById("doctor-report-status"), button = document.getElementById("download-health-report");
    doctorReportBusy = true; button.disabled = true; status.textContent = "Preparing your PDF…";
    try {
        await ensurePdfTools();
        const report = await prepareDoctorHealthReport();
        const doc = buildDoctorHealthReportPdf(report);
        doc.save(`DoseBuddy_Health_Report_${report.from}_${report.to}.pdf`);
        status.textContent = "Your PDF report has been downloaded.";
    } catch (error) { status.textContent = error.message || "Could not create the PDF."; }
    finally { doctorReportBusy = false; button.disabled = false; }
}

async function shareDoctorHealthReport() {
    const status=document.getElementById("doctor-report-status");if(!doctorHealthReport){status.textContent="Preview the report before sharing.";return;}
    try{await ensurePdfTools();const doc=buildDoctorHealthReportPdf(doctorHealthReport);const blob=doc.output("blob");const file=new File([blob],`DoseBuddy_Health_Report_${doctorHealthReport.from}_${doctorHealthReport.to}.pdf`,{type:"application/pdf"});
        if(navigator.canShare?.({files:[file]})&&navigator.share){await navigator.share({title:"DoseBuddy Health Report",text:"Health information recorded in DoseBuddy.",files:[file]});status.textContent="Report shared.";}
        else{doc.save(file.name);status.textContent="Native sharing is unavailable here. The PDF was downloaded so you can share it.";}
    }catch(e){if(e.name==="AbortError")return;status.textContent=e.message||"Could not share the report.";}
}


async function exportReportsPDF() {
    if (!currentUser) { showToast("Please log in first", "error"); return; }
    const btn = document.getElementById("export-reports-pdf");
    const restore = setExportLoading(btn, "Generating…");

    try {
        await ensurePdfTools();
        const period = adashCurrentPeriod !== undefined
            ? (adashCurrentPeriod === "all" ? "all" : String(adashCurrentPeriod))
            : "all";
        const now = new Date();

        const statsDays = period === "all" ? 0 : Number(period);
        const [history, statsRes, bmi, vitalsRes, streakRes] = await Promise.all([
            fetchAllHistoryPages(currentUser.id),
            authFetch(`${API_BASE}/logs/adherence/stats/${currentUser.id}?days=${statsDays}`),
            fetchJsonCached(`${API_BASE}/bmi/latest/${currentUser.id}`, 15000).catch(() => null),
            authFetch(`${API_BASE}/vitals/recent/${currentUser.id}?limit=100`),
            // Use recalculate (POST) not the read-only GET endpoint.
            // The GET endpoint always returns perfectDaysThisWeek/Month = 0
            // because it returns the last persisted snapshot, not a live value.
            authFetch(`${API_BASE}/streaks/recalculate/${currentUser.id}`, { method: "POST" })
        ]);

        const stats    = statsRes.ok ? await statsRes.json() : {};
        const vitals   = vitalsRes.ok ? await vitalsRes.json() : [];
        const streak   = streakRes.ok ? await streakRes.json() : {};

        const filtered = filterByPeriod(history, period, "date");

        const { jsPDF } = window.jspdf;
        const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
        const W = doc.internal.pageSize.getWidth();
        const periodLabel = period === "all" ? "All Time" : `Last ${period} Days`;

        let y = pdfHeader(doc, "Medical Report", `Generated: ${fmtDateTime(now)}`);

        y = pdfSection(doc, y, "1. Patient Information");
        y = pdfInfoRow(doc, y, "Name",        currentUser.name  || "—");
        y = pdfInfoRow(doc, y, "Email",       currentUser.email || "—");
        y = pdfInfoRow(doc, y, "Account Type", currentUser.role  || "PATIENT");
        y = pdfInfoRow(doc, y, "Report Period", periodLabel);
        y = pdfInfoRow(doc, y, "Export Date",  fmtDateTime(now));
        y += 4;

        y = pdfSection(doc, y, "2. Medication Summary");
        const taken    = stats.takenDoses   ?? 0;
        const missed   = stats.missedDoses  ?? 0;
        const total    = stats.totalDoses   ?? 0;
        const adherPct = stats.adherencePercentage ?? 0;
        y = pdfInfoRow(doc, y, "Total Doses",    total);
        y = pdfInfoRow(doc, y, "Doses Taken",    taken);
        y = pdfInfoRow(doc, y, "Doses Missed",   missed);
        y = pdfInfoRow(doc, y, "Adherence Rate", `${adherPct}%`);
        y = pdfInfoRow(doc, y, "Most Missed",    stats.mostMissedMedicine || "—");
        y += 4;

        y = pdfSection(doc, y, "3. Streak & Achievements");
        y = pdfInfoRow(doc, y, "Current Streak",  `${streak.currentStreak ?? 0} days`);
        y = pdfInfoRow(doc, y, "Best Streak",     `${streak.longestStreak ?? 0} days`);
        const earnedBadges = (streak.allBadges || []).filter(b => b.unlocked).map(b => b.title).join(", ") || "None yet";
        y = pdfInfoRow(doc, y, "Badges Earned",   earnedBadges);
        y += 4;

        y = pdfSection(doc, y, "4. Medicine History");
        if (filtered.length === 0) {
            doc.setFontSize(8.5); doc.setTextColor(...PDF_MUTED);
            doc.text("No history records for the selected period.", 14, y + 4);
            y += 10;
        } else {
            doc.autoTable({
                startY: y,
                margin: { left: 10, right: 10 },
                head: [["Date", "Time", "Medicine", "Dosage", "Status"]],
                body: filtered.map(l => [
                    l.date || "—",
                    l.time || "—",
                    l.medicineName || "—",
                    l.dosage || "—",
                    l.status || "—"
                ]),
                styles: { fontSize: 8, cellPadding: 2.5, font: "helvetica" },
                headStyles: { fillColor: PDF_BRAND, textColor: 255, fontStyle: "bold", fontSize: 8 },
                alternateRowStyles: { fillColor: [250, 248, 245] },
                columnStyles: {
                    4: {
                        fontStyle: "bold",
                        textColor: (cell) => cell.raw === "TAKEN" ? PDF_SUCCESS : cell.raw === "MISSED" ? PDF_DANGER : PDF_MUTED
                    }
                },
                didParseCell(data) {
                    if (data.column.index === 4 && data.section === "body") {
                        const v = data.cell.raw;
                        data.cell.styles.textColor = v === "TAKEN" ? PDF_SUCCESS : v === "MISSED" ? PDF_DANGER : PDF_MUTED;
                    }
                }
            });
            y = doc.lastAutoTable.finalY + 6;
        }

        if (y > 240) { doc.addPage(); y = pdfHeader(doc, "Medical Report (cont.)", `Generated: ${fmtDateTime(now)}`); }
        y = pdfSection(doc, y, "5. BMI Information");
        if (bmi) {
            y = pdfInfoRow(doc, y, "BMI Value",    bmi.bmiValue?.toFixed(1) ?? "—");
            y = pdfInfoRow(doc, y, "Category",     bmi.bmiCategory ?? "—");
            y = pdfInfoRow(doc, y, "Height",       bmi.height ? `${bmi.height} cm` : "—");
            y = pdfInfoRow(doc, y, "Weight",       bmi.weight ? `${bmi.weight} kg` : "—");
            if (bmi.healthSuggestions?.length) {
                y += 2;
                doc.setFontSize(8); doc.setFont("helvetica", "bold"); doc.setTextColor(...PDF_MUTED);
                doc.text("Health Suggestions:", 14, y); y += 5;
                doc.setFont("helvetica", "normal"); doc.setTextColor(...PDF_DARK);
                bmi.healthSuggestions.slice(0, 3).forEach(s => {
                    doc.text(`• ${s}`, 16, y, { maxWidth: W - 30 }); y += 5;
                });
            }
        } else {
            doc.setFontSize(8.5); doc.setTextColor(...PDF_MUTED);
            doc.text("No BMI data recorded.", 14, y + 4); y += 10;
        }
        y += 4;

        if (y > 220) { doc.addPage(); y = pdfHeader(doc, "Medical Report (cont.)", `Generated: ${fmtDateTime(now)}`); }
        y = pdfSection(doc, y, "6. Vitals Log");
        const filteredVitals = filterByPeriod(vitals, period, "recordedAt");
        if (filteredVitals.length === 0) {
            doc.setFontSize(8.5); doc.setTextColor(...PDF_MUTED);
            doc.text("No vitals recorded for the selected period.", 14, y + 4); y += 10;
        } else {
            doc.autoTable({
                startY: y,
                margin: { left: 10, right: 10 },
                head: [["Date", "BP (mmHg)", "Sugar (mg/dL)", "Weight (kg)", "HR (bpm)", "Temp (°C)"]],
                body: filteredVitals.slice(0, 50).map(v => [
                    fmtDate(v.recordedAt),
                    (v.bpSystolic && v.bpDiastolic) ? `${v.bpSystolic}/${v.bpDiastolic}` : "—",
                    v.bloodSugar ?? "—",
                    v.weight     ?? "—",
                    v.heartRate  ?? "—",
                    v.temperature ?? "—"
                ]),
                styles: { fontSize: 7.5, cellPadding: 2, font: "helvetica" },
                headStyles: { fillColor: PDF_BRAND, textColor: 255, fontStyle: "bold", fontSize: 8 },
                alternateRowStyles: { fillColor: [250, 248, 245] }
            });
            y = doc.lastAutoTable.finalY + 6;
        }

        if (y > 240) { doc.addPage(); y = pdfHeader(doc, "Medical Report (cont.)", `Generated: ${fmtDateTime(now)}`); }
        y = pdfSection(doc, y, "7. Health Insights & Recommendations");
        const insight = generateAiInsight(
            streak.currentStreak ?? 0,
            streak.longestStreak ?? 0,
            streak.perfectDaysThisWeek ?? 0,
            (streak.allBadges || []).filter(b => b.unlocked).length
        );
        doc.setFontSize(8.5); doc.setFont("helvetica", "italic"); doc.setTextColor(...PDF_DARK);
        doc.text(`"${insight}"`, 14, y + 4, { maxWidth: W - 28 }); y += 12;
        doc.setFont("helvetica", "normal");
        if (adherPct < 70) {
            doc.setTextColor(...PDF_DANGER);
            doc.text(`[!] Adherence is ${adherPct}% - below the recommended 70% threshold. Please consult your healthcare provider.`, 14, y, { maxWidth: W - 28 });
            y += 8;
        } else {
            doc.setTextColor(...PDF_SUCCESS);
            doc.text(`[OK] Adherence is ${adherPct}% - above the 70% threshold. Keep up the great work!`, 14, y, { maxWidth: W - 28 });
            y += 8;
        }
        doc.setTextColor(...PDF_MUTED);
        doc.setFontSize(7.5);
        doc.text("Disclaimer: This report is generated by DoseBuddy for informational purposes only. Always consult a qualified healthcare professional.", 14, y + 4, { maxWidth: W - 28 });

        pdfFooter(doc);
        doc.save(`DoseBuddy_Report_${currentUser.name?.replace(/\s+/g, "_") || "User"}_${now.toISOString().slice(0,10)}.pdf`);
        showToast("Medical report downloaded successfully", "success");
    } catch (err) {
        console.error("PDF export error:", err);
        showToast("Failed to generate PDF. Please try again.", "error");
    } finally {
        restore();
    }
}


async function exportHistoryPDF() {
    if (!currentUser) { showToast("Please log in first", "error"); return; }
    const btn = document.getElementById("export-history-pdf");
    const restore = setExportLoading(btn, "Generating…");

    try {
        await ensurePdfTools();
        const [history, stats] = await Promise.all([
            fetchAllHistoryPages(currentUser.id),
            fetchJsonCached(`${API_BASE}/logs/adherence/stats/${currentUser.id}?days=0`, 10000)
        ]);
        const now = new Date();

        const { jsPDF } = window.jspdf;
        const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
        const W = doc.internal.pageSize.getWidth();

        let y = pdfHeader(doc, "Dose History Report", `Generated: ${fmtDateTime(now)}`);

        y = pdfSection(doc, y, "Patient Information");
        y = pdfInfoRow(doc, y, "Name",  currentUser.name  || "—");
        y = pdfInfoRow(doc, y, "Email", currentUser.email || "—");
        y = pdfInfoRow(doc, y, "Date",  fmtDateTime(now));
        y += 4;

        const taken   = stats.takenDoses || 0;
        const missed  = stats.missedDoses || 0;
        const total   = stats.totalDoses || 0;
        const adh     = stats.adherencePercentage || 0;

        y = pdfSection(doc, y, "Summary");
        y = pdfInfoRow(doc, y, "Total Records", total);
        y = pdfInfoRow(doc, y, "Taken",         taken);
        y = pdfInfoRow(doc, y, "Missed",        missed);
        y = pdfInfoRow(doc, y, "Adherence",     `${adh}%`);
        y += 4;

        y = pdfSection(doc, y, "Complete Dose History");
        if (history.length === 0) {
            doc.setFontSize(8.5); doc.setTextColor(...PDF_MUTED);
            doc.text("No history records found.", 14, y + 4);
        } else {
            doc.autoTable({
                startY: y,
                margin: { left: 10, right: 10 },
                head: [["Date", "Time", "Medicine", "Dosage", "Status"]],
                body: history.map(l => [l.date || "—", l.time || "—", l.medicineName || "—", l.dosage || "—", l.status || "—"]),
                styles: { fontSize: 8, cellPadding: 2.5 },
                headStyles: { fillColor: PDF_BRAND, textColor: 255, fontStyle: "bold" },
                alternateRowStyles: { fillColor: [250, 248, 245] },
                didParseCell(data) {
                    if (data.column.index === 4 && data.section === "body") {
                        const v = data.cell.raw;
                        data.cell.styles.textColor = v === "TAKEN" ? PDF_SUCCESS : v === "MISSED" ? PDF_DANGER : PDF_MUTED;
                        data.cell.styles.fontStyle = "bold";
                    }
                }
            });
        }

        pdfFooter(doc);
        doc.save(`DoseBuddy_History_${currentUser.name?.replace(/\s+/g, "_") || "User"}_${now.toISOString().slice(0,10)}.pdf`);
        showToast("History report downloaded", "success");
    } catch (err) {
        console.error("History PDF error:", err);
        showToast("Failed to generate history PDF.", "error");
    } finally {
        restore();
    }
}

async function exportVitalsPDF() {
    if (!currentUser) { showToast("Please log in first", "error"); return; }
    const btn = document.getElementById("export-vitals-pdf");
    const restore = setExportLoading(btn, "Generating…");

    try {
        await ensurePdfTools();
        const [vitalsRes, bmi] = await Promise.all([
            authFetch(`${API_BASE}/vitals/recent/${currentUser.id}?limit=100`),
            fetchJsonCached(`${API_BASE}/bmi/latest/${currentUser.id}`, 15000).catch(() => null)
        ]);
        const vitals = vitalsRes.ok ? await vitalsRes.json() : [];
        const now    = new Date();

        const { jsPDF } = window.jspdf;
        const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
        const W = doc.internal.pageSize.getWidth();

        let y = pdfHeader(doc, "Vitals & Health Metrics Report", `Generated: ${fmtDateTime(now)}`);

        y = pdfSection(doc, y, "Patient Information");
        y = pdfInfoRow(doc, y, "Name",  currentUser.name  || "—");
        y = pdfInfoRow(doc, y, "Email", currentUser.email || "—");
        y = pdfInfoRow(doc, y, "Date",  fmtDateTime(now));
        y += 4;

        y = pdfSection(doc, y, "BMI Summary");
        if (bmi) {
            y = pdfInfoRow(doc, y, "BMI Value",  bmi.bmiValue?.toFixed(1) ?? "—");
            y = pdfInfoRow(doc, y, "Category",   bmi.bmiCategory ?? "—");
            y = pdfInfoRow(doc, y, "Height",     bmi.height ? `${bmi.height} cm` : "—");
            y = pdfInfoRow(doc, y, "Weight",     bmi.weight ? `${bmi.weight} kg` : "—");
        } else {
            doc.setFontSize(8.5); doc.setTextColor(...PDF_MUTED);
            doc.text("No BMI data recorded.", 14, y + 4);
        }
        y += 6;

        y = pdfSection(doc, y, "Vitals History");
        if (vitals.length === 0) {
            doc.setFontSize(8.5); doc.setTextColor(...PDF_MUTED);
            doc.text("No vitals recorded yet.", 14, y + 4);
        } else {
            doc.autoTable({
                startY: y,
                margin: { left: 10, right: 10 },
                head: [["Date & Time", "BP (mmHg)", "Sugar (mg/dL)", "Weight (kg)", "HR (bpm)", "Temp (°C)", "Notes"]],
                body: vitals.map(v => [
                    fmtDateTime(v.recordedAt),
                    (v.bpSystolic && v.bpDiastolic) ? `${v.bpSystolic}/${v.bpDiastolic}` : "—",
                    v.bloodSugar  ?? "—",
                    v.weight      ?? "—",
                    v.heartRate   ?? "—",
                    v.temperature ?? "—",
                    v.notes       || "—"
                ]),
                styles: { fontSize: 7.5, cellPadding: 2 },
                headStyles: { fillColor: PDF_BRAND, textColor: 255, fontStyle: "bold", fontSize: 8 },
                alternateRowStyles: { fillColor: [250, 248, 245] },
                columnStyles: { 6: { cellWidth: 30, fontSize: 7 } }
            });
        }

        pdfFooter(doc);
        doc.save(`DoseBuddy_Vitals_${currentUser.name?.replace(/\s+/g, "_") || "User"}_${now.toISOString().slice(0,10)}.pdf`);
        showToast("Vitals report downloaded", "success");
    } catch (err) {
        console.error("Vitals PDF error:", err);
        showToast("Failed to generate vitals PDF.", "error");
    } finally {
        restore();
    }
}

document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("export-history-pdf")
        ?.addEventListener("click", exportHistoryPDF);
    document.getElementById("export-vitals-pdf")
        ?.addEventListener("click", exportVitalsPDF);
});

/* ═══════════════════════════════════════════════════════════════
   BATCH 3: KEYBOARD ACCESSIBILITY & FOCUS MANAGEMENT (Phase 3)
   JavaScript accessibility enhancements
   ═══════════════════════════════════════════════════════════════ */

/**
 * Focus trap for modal dialogs
 * Keeps Tab/Shift+Tab cycling within the modal
 */
function createFocusTrap(modalElement) {
    if (!modalElement) return () => {};

    const focusableSelectors = [
        'button:not([disabled])',
        'input:not([disabled])',
        'select:not([disabled])',
        'textarea:not([disabled])',
        'a[href]',
        '[tabindex]:not([tabindex="-1"])',
        '[role="button"]:not([aria-disabled="true"])',
        '[role="option"]:not([aria-disabled="true"])',
        '[role="menuitem"]:not([aria-disabled="true"])'
    ].join(',');

    const handleKeyDown = (e) => {
        if (e.key !== 'Tab') return;

        const focusableElements = Array.from(modalElement.querySelectorAll(focusableSelectors))
            .filter(el => el.offsetParent !== null); // Exclude hidden elements

        if (focusableElements.length === 0) return;

        const firstElement = focusableElements[0];
        const lastElement = focusableElements[focusableElements.length - 1];

        if (e.shiftKey && document.activeElement === firstElement) {
            e.preventDefault();
            lastElement.focus();
        } else if (!e.shiftKey && document.activeElement === lastElement) {
            e.preventDefault();
            firstElement.focus();
        }
    };

    modalElement.addEventListener('keydown', handleKeyDown);

    // Return cleanup function
    return () => {
        modalElement.removeEventListener('keydown', handleKeyDown);
    };
}

/**
 * Store focus before opening modal, restore after closing
 */
let _previousActiveElement = null;

function storeFocusBeforeModal() {
    _previousActiveElement = document.activeElement;
}

function restoreFocusAfterModal() {
    const previous = _previousActiveElement;
    _previousActiveElement = null;
    if (previous && typeof previous.focus === 'function') {
        if (!document.querySelector('.modal.modal-open') && previous.isConnected) previous.focus();
    }
}

let _activeFocusTrap = null;
// The core openModal/closeModal functions manage focus and dialog state.
window.openModal = openModal;
window.closeModal = closeModal;

/**
 * Add keyboard navigation to notification items
 */
document.addEventListener('DOMContentLoaded', () => {
    const notifPanel = document.getElementById('notification-panel');
    if (notifPanel) {
        notifPanel.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                const items = Array.from(notifPanel.querySelectorAll('.notif-item'));
                const currentIndex = items.indexOf(document.activeElement);

                if (currentIndex === -1) {
                    if (e.key === 'ArrowDown' && items.length > 0) {
                        e.preventDefault();
                        items[0].focus();
                    }
                } else {
                    e.preventDefault();
                    const nextIndex = e.key === 'ArrowDown'
                        ? Math.min(currentIndex + 1, items.length - 1)
                        : Math.max(currentIndex - 1, 0);
                    items[nextIndex].focus();
                }
            }
        });

        // renderNotificationPanel already gives every item its role, tab stop,
        // and Enter/Space handler. A second handler would activate it twice.
    }
});

/**
 * Add keyboard navigation to profile dropdown
 */
document.addEventListener('DOMContentLoaded', () => {
    const profileDropdown = document.getElementById('profile-dropdown');
    const userAvatarBtn = document.querySelector('.user-avatar-btn');

    if (profileDropdown && userAvatarBtn) {
        profileDropdown.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                return;
            }

            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                const items = Array.from(profileDropdown.querySelectorAll('[role="menuitem"]'));
                const currentIndex = items.indexOf(document.activeElement);

                if (currentIndex === -1) {
                    if (e.key === 'ArrowDown' && items.length > 0) {
                        e.preventDefault();
                        items[0].focus();
                    }
                } else {
                    e.preventDefault();
                    const nextIndex = e.key === 'ArrowDown'
                        ? (currentIndex + 1) % items.length
                        : (currentIndex - 1 + items.length) % items.length;
                    items[nextIndex].focus();
                }
            }
        });

    }
});

/**
 * Add Enter/Space activation to custom interactive elements
 */
document.addEventListener('DOMContentLoaded', () => {
    // Activity items with data-view
    document.querySelectorAll('[data-view][role="button"]').forEach(el => {
        if (!el.hasAttribute('tabindex')) {
            el.setAttribute('tabindex', '0');
        }
    });

    // Hospital result cards
    const observer = new MutationObserver(() => {
        document.querySelectorAll('.hospital-result-card').forEach(card => {
            if (!card.hasAttribute('tabindex')) {
                card.setAttribute('tabindex', '0');
            }
            if (!card.hasAttribute('role')) {
                card.setAttribute('role', 'button');
            }

            const hasKeyHandler = card.dataset.a11yKeyHandler === 'true';
            if (!hasKeyHandler) {
                card.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        card.click();
                    }
                });
                card.dataset.a11yKeyHandler = 'true';
            }
        });
    });

    const resultsContainer = document.getElementById('hospital-results');
    if (resultsContainer) {
        observer.observe(resultsContainer, { childList: true, subtree: true });
    }
});

/**
 * Add aria-label to icon-only buttons
 */
document.addEventListener('DOMContentLoaded', () => {
    // Password toggle buttons
    document.querySelectorAll('.pw-toggle-btn:not([aria-label])').forEach(btn => {
        btn.setAttribute('aria-label', 'Toggle password visibility');
    });

    // Modal close buttons
    document.querySelectorAll('.modal-close:not([aria-label])').forEach(btn => {
        btn.setAttribute('aria-label', 'Close');
    });

    // Add descriptive labels to action buttons
    document.querySelectorAll('.action-btn').forEach(btn => {
        if (!btn.hasAttribute('aria-label') && !btn.textContent.trim()) {
            const text = btn.getAttribute('title') || 'Action';
            btn.setAttribute('aria-label', text);
        }
    });
});

/**
 * Announce dynamic content changes to screen readers
 */
function announceToScreenReader(message, priority = 'polite') {
    const announcer = document.createElement('div');
    announcer.setAttribute('role', priority === 'assertive' ? 'alert' : 'status');
    announcer.setAttribute('aria-live', priority);
    announcer.setAttribute('aria-atomic', 'true');
    announcer.className = 'sr-only';
    announcer.textContent = message;

    document.body.appendChild(announcer);

    setTimeout(() => {
        document.body.removeChild(announcer);
    }, 1000);
}

/**
 * Enhance form field error announcements
 */
document.addEventListener('DOMContentLoaded', () => {
    const observer = new MutationObserver((mutations) => {
        mutations.forEach((mutation) => {
            mutation.addedNodes.forEach((node) => {
                if (node.nodeType === 1 && (node.classList?.contains('field-error') || node.classList?.contains('error-text'))) {
                    const errorText = node.textContent.trim();
                    if (errorText) {
                        announceToScreenReader(`Error: ${errorText}`, 'assertive');

                        // Link error to form field
                        const formGroup = node.closest('.form-group');
                        if (formGroup) {
                            const input = formGroup.querySelector('input, select, textarea');
                            if (input && !input.hasAttribute('aria-invalid')) {
                                input.setAttribute('aria-invalid', 'true');
                                if (!input.hasAttribute('aria-describedby')) {
                                    const errorId = `error-${Math.random().toString(36).substr(2, 9)}`;
                                    node.id = errorId;
                                    input.setAttribute('aria-describedby', errorId);
                                }
                            }
                        }
                    }
                }
            });
        });
    });

    observer.observe(document.body, {
        childList: true,
        subtree: true
    });
});

/**
 * Clear aria-invalid when user starts correcting the field
 */
document.addEventListener('DOMContentLoaded', () => {
    document.addEventListener('input', (e) => {
        const input = e.target;
        if (input.hasAttribute('aria-invalid')) {
            input.setAttribute('aria-invalid', 'false');

            // Clear associated error message
            const errorId = input.getAttribute('aria-describedby');
            if (errorId) {
                const errorEl = document.getElementById(errorId);
                if (errorEl && errorEl.classList.contains('field-error')) {
                    errorEl.textContent = '';
                }
            }
        }
    });
});

/**
 * Add skip navigation functionality
 */
document.addEventListener('DOMContentLoaded', () => {
    const skipLink = document.querySelector('.skip-link');
    const authView = document.getElementById('auth-view');
    const mainContent = document.getElementById('main-content');

    if (skipLink && authView && mainContent) {
        skipLink.addEventListener('click', (e) => {
            e.preventDefault();
            const target = authView.classList.contains('active') ? authView : mainContent;
            target.setAttribute('tabindex', '-1');
            target.focus();
            target.addEventListener('blur', () => {
                target.removeAttribute('tabindex');
            }, { once: true });
        });
    }
});

/**
 * Ensure charts have accessible labels
 */
document.addEventListener('DOMContentLoaded', () => {
    const chartObserver = new MutationObserver(() => {
        document.querySelectorAll('.chart-container canvas').forEach((canvas) => {
            if (!canvas.hasAttribute('role')) {
                canvas.setAttribute('role', 'img');
            }
            if (!canvas.hasAttribute('aria-label')) {
                const container = canvas.closest('.card');
                const title = container?.querySelector('.card-title')?.textContent?.trim();
                if (title) {
                    canvas.setAttribute('aria-label', `Chart: ${title}`);
                } else {
                    canvas.setAttribute('aria-label', 'Data visualization chart');
                }
            }
        });
    });

    document.querySelectorAll('.chart-container').forEach(container => {
        chartObserver.observe(container, { childList: true, subtree: true });
    });
});

/**
 * Loading state announcements
 */
const _originalShowToast = window.showToast;
if (typeof _originalShowToast === 'function') {
    window.showToast = function(message, type = 'info') {
        _originalShowToast(message, type);

        // Announce important messages
        if (type === 'success' || type === 'error') {
            announceToScreenReader(message, type === 'error' ? 'assertive' : 'polite');
        }
    };
}

/* ═══════════════════════════════════════════════════════════════
   END BATCH 3 ACCESSIBILITY ADDITIONS
   ═══════════════════════════════════════════════════════════════ */
