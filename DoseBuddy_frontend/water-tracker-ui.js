export function createWaterTracker({ apiBase, authFetch, getUser, enablePush, openModal, closeModal }) {
    let state = null, initialized = false, busy = false, pending = null, stateUserId = null, loadGeneration = 0;
    const el = id => document.getElementById(id);
    const card = () => el("water-card");
    const currentPatientId = () => {
        const user = getUser();
        return user && String(user.role).toUpperCase() === "PATIENT" ? String(user.id) : null;
    };
    const sameUser = id => id !== null && currentPatientId() === id;
    const syncUser = () => {
        const id = currentPatientId();
        if (id !== stateUserId) {
            stateUserId = id; state = null; pending = null;
            if (card()) {
                el("water-total").textContent = "— ml";
                el("water-goal").textContent = "— ml";
                el("water-goal-source").textContent = "";
                el("water-reminder-badge").textContent = "Loading";
                el("water-glass-percent").textContent = "0%";
                el("water-fill").style.height = "0%";
                el("water-progress-fill").style.width = "0%";
                el("water-progress-text").textContent = "Loading daily progress…";
                el("water-remaining").textContent = "";
                el("water-next-reminder").textContent = "";
                el("water-history-content").textContent = "Open to load history.";
                el("water-undo").disabled = true;
                el("water-settings-open").disabled = true;
            }
        }
        return id;
    };
    const pendingKey = () => `dosebuddy-water-pending-${getUser()?.id || "none"}`;
    const setStatus = (message, kind = "info") => {
        const node = el("water-status");
        if (node) { node.textContent = message; node.dataset.kind = kind; }
        const settingsStatus = el("water-settings-status");
        if (settingsStatus && el("water-settings-modal")?.classList.contains("modal-open")) {
            settingsStatus.textContent = message;
            settingsStatus.dataset.kind = kind;
        }
    };
    const setBusy = value => {
        busy = value;
        card()?.classList.toggle("is-loading", value);
        card()?.querySelectorAll("[data-water-add],#water-custom-form button").forEach(button => { button.disabled = value; });
        el("water-settings-form")?.querySelectorAll("#water-reset-goal,.water-save").forEach(button => { button.disabled = value; });
        if (el("water-settings-open")) el("water-settings-open").disabled = value || !state;
        if (el("water-undo")) el("water-undo").disabled = value || !state?.entries?.length;
        if (el("water-refresh")) el("water-refresh").disabled = value;
        card()?.querySelector(".water-body")?.setAttribute("aria-busy", String(value));
    };
    const request = async (path, options) => {
        const response = await authFetch(`${apiBase}${path}`, options);
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || "Water records are unavailable. Please try again.");
        return data;
    };
    const jsonOptions = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const render = (animate = false) => {
        if (!state) return;
        const goal = Number(state.preferences.dailyGoalMl);
        const total = Number(state.totalMl);
        const isLimit = state.preferences.clinicianLimit;
        const percent = Math.round(total / goal * 100);
        const visualPercent = Math.min(100, Math.max(0, total / goal * 100));
        el("water-total").textContent = `${total} ml`;
        el("water-goal").textContent = `${goal} ml`;
        el("water-goal-source").textContent = isLimit ? "Clinician-provided limit" : state.goalCustomized ? "Your chosen goal" : "Editable starting estimate";
        el("water-glass-percent").textContent = `${percent}%`;
        el("water-progress-text").textContent = `${percent}% of your ${isLimit ? "clinician-provided limit" : "daily goal"}`;
        el("water-remaining").textContent = isLimit
            ? total >= goal ? "At or above your recorded limit" : `${goal - total} ml before your recorded limit`
            : total >= goal ? "Your chosen goal is reached" : `${goal - total} ml remaining`;
        el("water-fill").style.height = `${visualPercent}%`;
        el("water-progress-fill").style.width = `${visualPercent}%`;
        const progress = card().querySelector(".water-progress");
        progress.setAttribute("aria-label", isLimit ? "Clinician-provided water limit" : "Daily water goal");
        progress.setAttribute("aria-valuenow", String(Math.round(visualPercent)));
        progress.setAttribute("aria-valuetext", `${total} of ${goal} milliliters ${isLimit ? "recorded limit" : "goal"}`);
        card().querySelector(".water-visual").setAttribute("aria-label", `Water glass, ${percent} percent of ${isLimit ? "recorded limit" : "daily goal"}`);
        const p = state.preferences;
        el("water-reminder-badge").textContent = p.clinicianLimit ? "Clinician limit" : p.remindersEnabled ? p.pausedLocalDate === state.localDate ? "Paused today" : "Reminders on" : "Reminders off";
        const snoozed = p.snoozedUntil && Date.parse(p.snoozedUntil) > Date.now();
        const next = state.nextReminderAt ? new Date(state.nextReminderAt) : null;
        el("water-next-reminder").textContent = p.clinicianLimit ? "Reminders stay off for a clinician-provided fluid limit." :
            !p.remindersEnabled ? "Water reminders are off." : total >= goal ? "Goal reached; no more reminders today." :
            p.pausedLocalDate === state.localDate ? "Reminders paused for today." :
            snoozed ? `Snoozed until ${new Date(p.snoozedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.` :
            next && !Number.isNaN(next.getTime()) ? `Next planned reminder: ${next.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}.` : "No reminder is scheduled in this waking window.";
        el("water-snooze").disabled = busy || !p.remindersEnabled || p.clinicianLimit;
        el("water-snooze").textContent = snoozed ? "Resume reminders" : "Snooze reminders for 1 hour";
        if (!el("water-settings-modal")?.classList.contains("modal-open")) {
            el("water-goal-input").value = String(goal);
            el("water-goal-input").min = p.clinicianLimit ? "50" : "250";
            el("water-clinician-limit").checked = p.clinicianLimit;
            el("water-reminders-enabled").checked = p.remindersEnabled;
            el("water-interval").value = String(p.intervalMinutes);
            el("water-wake-start").value = p.wakeStart;
            el("water-wake-end").value = p.wakeEnd;
            el("water-quiet-start").value = p.quietStart;
            el("water-quiet-end").value = p.quietEnd;
            el("water-advanced-settings").open = p.intervalMinutes !== 180 || p.quietStart !== p.quietEnd;
            el("water-pause-today").checked = p.pausedLocalDate === state.localDate;
        }
        el("water-undo").disabled = busy || !state.entries.length;
        if (animate) {
            card().classList.remove("water-ripple");
            void card().offsetWidth;
            card().classList.add("water-ripple");
            setTimeout(() => card()?.classList.remove("water-ripple"), 700);
        }
    };
    const load = async (force = false) => {
        init();
        const userId = syncUser();
        if (!card()) return;
        if (!userId) { card().hidden = true; return; }
        card().hidden = false;
        if (busy && !force && state) return;
        const generation = ++loadGeneration;
        setBusy(true);
        setStatus("Loading your water records…");
        try {
            const result = await request("/water/today");
            if (!sameUser(userId) || generation !== loadGeneration) return;
            state = result;
            render();
            const stored = sessionStorage.getItem(pendingKey());
            pending = stored ? JSON.parse(stored) : null;
            if (pending && state.entries.some(entry => entry.requestId === pending.requestId)) {
                pending = null; sessionStorage.removeItem(pendingKey());
            }
            if (pending && pending.localDate !== state.localDate) {
                pending = null; sessionStorage.removeItem(pendingKey());
            }
            setStatus(pending ? `A previous add could not be confirmed. Tap +${pending.amountMl} ml again to retry safely.` : state.entries.length ? "Your water log is up to date." : "No water logged today. Add an amount when you wish.");
        } catch (error) {
            if (sameUser(userId) && generation === loadGeneration) setStatus(error.message || "Water records are unavailable.", "error");
        } finally { if (generation === loadGeneration) setBusy(false); }
    };
    const add = async amountMl => {
        const userId = syncUser();
        if (busy || !state || !userId) return;
        if (!Number.isInteger(amountMl) || amountMl < 1 || amountMl > 2000) { setStatus("Enter a whole amount from 1 to 2000 ml.", "error"); return; }
        if (pending && pending.amountMl !== amountMl) { setStatus(`First resolve the previous +${pending.amountMl} ml entry.`, "error"); return; }
        const requestId = pending?.requestId || crypto.randomUUID();
        pending = { requestId, amountMl, localDate: state.localDate };
        sessionStorage.setItem(pendingKey(), JSON.stringify(pending));
        setBusy(true);
        try {
            const result = await request("/water/entries", jsonOptions("POST", { amountMl, requestId }));
            if (!sameUser(userId)) return;
            state = result.state;
            pending = null; sessionStorage.removeItem(pendingKey());
            render(true);
            setStatus(result.duplicate ? "That water entry was already saved." : `${amountMl} ml added to today's water log.`, "success");
        } catch (error) {
            if (!sameUser(userId)) return;
            setStatus("Could not confirm the add. Checking your saved log…", "error");
            try {
                const result = await request("/water/today");
                if (!sameUser(userId)) return;
                state = result; render();
                if (state.entries.some(entry => entry.requestId === requestId)) {
                    pending = null; sessionStorage.removeItem(pendingKey());
                    setStatus(`${amountMl} ml was saved.`, "success");
                } else setStatus(`Could not confirm this add. Tap +${amountMl} ml again to retry safely.`, "error");
            } catch { setStatus(`Could not confirm this add. Tap +${amountMl} ml again to retry safely.`, "error"); }
        } finally { if (sameUser(userId)) setBusy(false); }
    };
    const undo = async () => {
        const userId = syncUser();
        if (busy || !state?.entries?.length || !userId) return;
        const id = state.entries[0].id;
        setBusy(true);
        try {
            const result = await request(`/water/entries/${id}`, { method: "DELETE" });
            if (!sameUser(userId)) return;
            state = result.state; render(true); setStatus("Latest water entry removed.", "success");
        } catch (error) { if (sameUser(userId)) { setStatus(error.message, "error"); await load(true); } }
        finally { if (sameUser(userId)) setBusy(false); }
    };
    const saveSettings = async event => {
        event.preventDefault();
        const userId = syncUser();
        if (busy || !state || !userId) return;
        const body = {
            dailyGoalMl: Number(el("water-goal-input").value),
            clinicianLimit: el("water-clinician-limit").checked,
            remindersEnabled: el("water-reminders-enabled").checked,
            wakeStart: el("water-wake-start").value, wakeEnd: el("water-wake-end").value,
            pauseToday: el("water-pause-today").checked
        };
        if (el("water-advanced-settings").open) {
            body.intervalMinutes = Number(el("water-interval").value);
            body.quietStart = el("water-quiet-start").value;
            body.quietEnd = el("water-quiet-end").value;
        }
        if (!Number.isInteger(body.dailyGoalMl) || body.dailyGoalMl < (body.clinicianLimit ? 50 : 250) || body.dailyGoalMl > 6000) { setStatus("Choose a valid daily goal or clinician limit.", "error"); return; }
        if (body.clinicianLimit && body.remindersEnabled) { setStatus("Turn off water reminders when using a clinician fluid limit.", "error"); return; }
        if (body.wakeStart === body.wakeEnd) { setStatus("Wake from and wake until must differ.", "error"); return; }
        setBusy(true);
        try {
            if (body.remindersEnabled && !state.preferences.remindersEnabled) await enablePush();
            if (!sameUser(userId)) return;
            const result = await request("/water/preferences", jsonOptions("PUT", body));
            if (!sameUser(userId)) return;
            state = result.state; render(); closeModal?.("water-settings-modal"); setStatus("Water settings saved.", "success");
        } catch (error) { if (sameUser(userId)) setStatus(error.message || "Could not save water settings.", "error"); }
        finally { if (sameUser(userId)) setBusy(false); }
    };
    const snooze = async () => {
        const userId = syncUser();
        if (busy || !state || !userId) return;
        setBusy(true);
        try {
            const minutes = state.preferences.snoozedUntil && Date.parse(state.preferences.snoozedUntil) > Date.now() ? 0 : 60;
            const result = await request("/water/reminders/snooze", jsonOptions("POST", { minutes }));
            if (!sameUser(userId)) return;
            state = result.state; render(); setStatus(minutes ? "Water reminders snoozed for one hour." : "Water reminders resumed.", "success");
        } catch (error) { if (sameUser(userId)) setStatus(error.message || "Could not change water snooze.", "error"); }
        finally { if (sameUser(userId)) setBusy(false); }
    };
    const loadHistory = async () => {
        const userId = syncUser();
        if (!userId) return;
        const content = el("water-history-content");
        content.textContent = "Loading…";
        try {
            const result = await request("/water/history?days=7");
            if (!sameUser(userId)) return;
            content.replaceChildren();
            if (!result.days.length) { content.textContent = "No water logged in the last 7 days."; return; }
            content.classList.add("water-history-list");
            for (const day of result.days) {
                const row = document.createElement("div"); row.className = "water-history-row";
                const date = document.createElement("time"); date.dateTime = day.localDate;
                const parsedDate = new Date(`${day.localDate}T12:00:00`);
                date.textContent = Number.isNaN(parsedDate.getTime()) ? day.localDate : parsedDate.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
                const volume = document.createElement("strong"); volume.textContent = `${day.totalMl} ml`;
                if (Number(day.entryCount) > 0) {
                    const count = document.createElement("small");
                    count.textContent = `${day.entryCount} ${Number(day.entryCount) === 1 ? "entry" : "entries"}`;
                    volume.append(count);
                }
                row.append(date, volume); content.append(row);
            }
        } catch (error) { if (sameUser(userId)) content.textContent = error.message || "Could not load water history."; }
    };
    const init = () => {
        if (initialized || !card()) return;
        initialized = true;
        card().querySelectorAll("[data-water-add]").forEach(button => button.addEventListener("click", () => add(Number(button.dataset.waterAdd))));
        el("water-undo").addEventListener("click", undo);
        el("water-refresh").addEventListener("click", () => load(true));
        el("water-custom-open").addEventListener("click", () => { el("water-custom-form").hidden = false; el("water-custom-amount").focus(); });
        el("water-custom-cancel").addEventListener("click", () => { el("water-custom-form").hidden = true; el("water-custom-amount").value = ""; });
        el("water-custom-form").addEventListener("submit", event => { event.preventDefault(); add(Number(el("water-custom-amount").value)); el("water-custom-form").hidden = true; el("water-custom-amount").value = ""; });
        el("water-reset-goal").addEventListener("click", () => { if (state) el("water-goal-input").value = String(state.suggestedGoalMl); });
        el("water-settings-open").addEventListener("click", openSettings);
        el("water-clinician-limit").addEventListener("change", () => {
            const limited = el("water-clinician-limit").checked;
            el("water-goal-input").min = limited ? "50" : "250";
            if (limited) el("water-reminders-enabled").checked = false;
        });
        el("water-settings-form").addEventListener("submit", saveSettings);
        el("water-snooze").addEventListener("click", snooze);
        el("water-history").addEventListener("toggle", () => { if (el("water-history").open) loadHistory(); });
    };
    const openSettings = async () => {
        syncUser();
        if (!state) await load(true);
        if (!state || !card() || card().hidden) return;
        render();
        el("water-settings-status").textContent = "";
        openModal?.("water-settings-modal");
    };
    return { init, load, openSettings };
}
