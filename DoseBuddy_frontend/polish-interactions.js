const MAGNETIC_SELECTORS = [
    "#auth-submit-btn",
    ".submit-med-btn",
    "#calculate-bmi-view-btn",
    "#vitals-submit-btn",
    "#ai-chat-send",
    "#ps-save-btn",
    "#notif-save-btn"
].join(",");

export function setupPolishInteractions() {
    const pointer = window.matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)");
    const actions = document.querySelectorAll(MAGNETIC_SELECTORS);
    actions.forEach(action => action.classList.add("magnetic-action"));
    let active = null;
    let frame = 0;
    let latest = null;

    const reset = () => {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        latest = null;
        if (!active) return;
        active.classList.remove("magnetic-active");
        active.style.removeProperty("--magnet-x");
        active.style.removeProperty("--magnet-y");
        active = null;
    };
    const schedule = () => {
        if (frame) return;
        frame = requestAnimationFrame(() => {
            frame = 0;
            if (!active || !latest || !pointer.matches) return;
            const rect = active.getBoundingClientRect();
            const x = Math.max(-4, Math.min(4, (latest.x - rect.left - rect.width / 2) * 8 / rect.width));
            const y = Math.max(-4, Math.min(4, (latest.y - rect.top - rect.height / 2) * 8 / rect.height));
            active.style.setProperty("--magnet-x", `${x.toFixed(2)}px`);
            active.style.setProperty("--magnet-y", `${y.toFixed(2)}px`);
        });
    };
    document.addEventListener("pointerover", event => {
        if (!pointer.matches || event.pointerType !== "mouse") return;
        const action = event.target.closest?.(".magnetic-action");
        if (!action || action.disabled || action === active) return;
        reset();
        active = action;
        active.classList.add("magnetic-active");
        latest = { x: event.clientX, y: event.clientY };
        schedule();
    });
    document.addEventListener("pointermove", event => {
        if (!active || event.pointerType !== "mouse" || !pointer.matches) return;
        latest = { x: event.clientX, y: event.clientY };
        schedule();
    }, { passive: true });
    document.addEventListener("pointerout", event => {
        if (active && !active.contains(event.relatedTarget) && active.contains(event.target)) reset();
    });
    window.addEventListener("blur", reset);
    pointer.addEventListener?.("change", () => { if (!pointer.matches) reset(); });
}
