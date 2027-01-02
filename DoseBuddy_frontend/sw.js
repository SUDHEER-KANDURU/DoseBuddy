
const DOSEBUDDY_URL = self.location.origin;

// Branded fallback icon as an inline data: SVG. There is no /favicon.ico asset,
// so defaulting push icon/badge to it caused a failing fetch for every push
// notification. Keep data.icon/data.badge overrides working.
const NOTIFICATION_ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%2300A19B'/%3E%3Cg transform='translate(16%2C16) scale(0.9) translate(-12%2C-12)'%3E%3Cpath d='M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z' fill='none' stroke='white' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/g%3E%3C/svg%3E";

self.addEventListener("install", () => {
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
});

// Serialize retries of the same event, while allowing a medicine and water
// reminder due together to display independently. A single global queue could
// hold the second alert behind a slow IndexedDB/showNotification call.
// A receipt proves showNotification resolved, not that a person saw an OS banner.
const pushQueues = new Map();
let receiptStorageWarningShown = false;
async function displayPush(data, options) {
    // The Worker keeps reminder-specific metadata in the notification `data`
    // object. Read expiry from there (with a top-level fallback for older
    // payloads) so a queued water reminder cannot show after its slot expires.
    const expiresAt = data.data?.expiresAt ?? data.expiresAt;
    if (expiresAt != null && (!Number.isFinite(Number(expiresAt)) || Number(expiresAt) <= Date.now())) return;
    // Dose and water retries reuse a stable delivery identity. Persisting both
    // receipt types prevents a provider timeout from making a retry show twice.
    const id = data.data?.doseId || data.data?.notificationId;
    let db;
    try {
        try {
        if (id && typeof indexedDB !== "undefined") {
            db = await new Promise((resolve, reject) => {
                const request = indexedDB.open("dosebuddy-notification-receipts", 1);
                request.onupgradeneeded = () => request.result.createObjectStore("receipts");
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
                request.onblocked = () => reject(new Error("Receipt storage blocked"));
            });
            const previous = await new Promise((resolve, reject) => {
                const request = db.transaction("receipts").objectStore("receipts").get(id);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            if (previous) return;
        }
        } catch {
            db?.close(); db = null;
            if (!receiptStorageWarningShown) {
                receiptStorageWarningShown = true;
                console.warn("[DoseBuddy SW] Receipt storage unavailable; using notification tag coalescing.");
            }
        }
        await self.registration.showNotification(data.title || "DoseBuddy", options);
        if (db) await new Promise((resolve, reject) => {
            const tx = db.transaction("receipts", "readwrite");
            const store = tx.objectStore("receipts");
            store.put(Date.now(), id);
            const cursor = store.openCursor();
            cursor.onsuccess = () => {
                const entry = cursor.result;
                if (!entry) return;
                if (entry.value < Date.now() - 7 * 86400000) entry.delete();
                entry.continue();
            };
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } finally { db?.close(); }
}

self.addEventListener("push", (event) => {
    if (!event.data) return;
    let data;
    try {
        data = event.data.json();
    } catch {
        // A payload that is not valid JSON is never rendered — showing a blank
        // or garbage notification would be worse than showing nothing.
        console.warn("[DoseBuddy SW] Invalid push payload; notification skipped.");
        return;
    }
    // Only a non-null, non-array object carries addressable notification fields.
    // A string/number/boolean/null/array payload is malformed; render nothing so
    // the patient never sees a blank or garbage reminder.
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
        console.warn("[DoseBuddy SW] Invalid push payload; notification skipped.");
        return;
    }
    if (data.data?.eventType === "caregiver-possible-emergency" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.data.eventId || "")) {
        event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(clients => {
            for (const client of clients) if (new URL(client.url).origin === DOSEBUDDY_URL)
                client.postMessage({ type: "dosebuddy-emergency", eventId: data.data.eventId });
        }));
    }
    // Older Worker builds sent /favicon.ico even though the frontend does
    // not ship that file. Replace that stale path with the bundled icon so
    // an otherwise valid background push is not paired with a broken asset.
    const icon = data.icon && data.icon !== "/favicon.ico" ? data.icon : NOTIFICATION_ICON;
    const badge = data.badge && data.badge !== "/favicon.ico" ? data.badge : NOTIFICATION_ICON;
    // Valid object: coerce every field to a safe default so a missing/odd field
    // never produces a blank title or an undefined tag.
    const key = String(data.data?.doseId || data.data?.notificationId || data.tag || "dosebuddy-push");
    const previous = pushQueues.get(key) || Promise.resolve();
    const completion = previous.catch(() => {}).then(() => displayPush(data, {
            body:  data.body  || "",
            icon,
            badge,
            tag:   data.tag   || "dosebuddy-push",
            data:  data.data  || {},
            renotify: false,
            requireInteraction: data.requireInteraction === true,
            timestamp: Number.isFinite(Number(data.timestamp)) ? Number(data.timestamp) : Date.now(),
        }));
    pushQueues.set(key, completion);
    completion.catch(() => {
        console.error("[DoseBuddy SW] Push notification display failed.");
    }).finally(() => {
        if (pushQueues.get(key) === completion) pushQueues.delete(key);
    });
    event.waitUntil(completion);
});

// ── Notification click ───────────────────────────────────────────────────────
self.addEventListener("notificationclick", (event) => {
    event.notification.close();

    // Only honor a data.url that resolves to the DoseBuddy origin. A cross-origin
    // (or unparseable) url falls back to the app origin so a tampered/stale payload
    // can never redirect a click off-site.
    let targetUrl = DOSEBUDDY_URL;
    const rawUrl = event.notification.data && event.notification.data.url;
    if (rawUrl) {
        try {
            const resolved = new URL(rawUrl, DOSEBUDDY_URL);
            if (resolved.origin === DOSEBUDDY_URL) {
                targetUrl = resolved.href;
            }
        } catch (e) {
            // Unparseable url — keep the origin fallback.
        }
    }

    event.waitUntil(
        self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
            // Emergency alerts must open their authenticated event page even
            // when a DoseBuddy tab is already open on another screen.
            for (const client of clientList) {
                if (client.url.startsWith(DOSEBUDDY_URL) && "focus" in client) {
                    if (targetUrl !== DOSEBUDDY_URL && "navigate" in client) {
                        return client.navigate(targetUrl).then(navigated => navigated?.focus());
                    }
                    return client.focus();
                }
            }
            // Otherwise open a new tab
            if (self.clients.openWindow) {
                return self.clients.openWindow(targetUrl);
            }
        })
    );
});
