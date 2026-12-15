import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../DoseBuddy_frontend/style.css", import.meta.url), "utf8");
const responsive = readFileSync(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8");

test("dashboard exposes a single accessible symptom action in the recent symptoms card", () => {
  assert.doesNotMatch(html, /quick-symptom-open/);
  assert.doesNotMatch(app, /quick-symptom-open/);
  assert.match(html, /class="btn btn-secondary quick-symptom-add" type="button" data-open-quick-symptom aria-haspopup="dialog"/);
  assert.match(html, /id="quick-symptom-recent"[^>]*aria-labelledby="quick-symptom-recent-title"/);
  assert.match(html, /Recent Symptoms/);
  assert.match(html, /id="quick-symptom-recent-content" aria-live="polite"/);
  assert.match(app, /entries\.slice\(0, 3\)/);
  assert.match(app, /textContent = String\(entry\.symptom/);
  assert.match(css, /\.quick-symptom-add, \.quick-symptom-retry \{ min-height:\s*44px; \}/);
  assert.match(css, /\.quick-symptom-add \{[\s\S]*?background: var\(--primary\); color: #ffffff;/);
  assert.match(css, /body\.dark-mode \.quick-symptom-add \{[\s\S]*?background: #00A19B/);
});

test("quick symptom form includes bounded fields, neutral copy, privacy, and save feedback", () => {
  assert.match(html, /maxlength="120"[^>]*required/);
  assert.match(html, /type="range" min="1" max="10" step="1" value="5"/);
  assert.match(html, /maxlength="500"/);
  assert.match(html, /does not determine the medical cause/);
  assert.match(html, /not sent to the AI assistant or notifications/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(app, /Your entries are still here; you can retry/);
  assert.match(app, /if \(quickSymptomSubmitInFlight\) return/);
  assert.match(app, /modal\.dataset\.submitting = "true"/);
});

test("quick symptom save sends only the authenticated endpoint payload and preserves text safely", () => {
  assert.match(app, /authFetch\(`\$\{API_BASE\}\/quick-symptoms`/);
  assert.match(app, /JSON\.stringify\(\{ symptom, severity, onsetAt, timeZone:/);
  assert.doesNotMatch(app, /JSON\.stringify\(\{[^}]*userId[^}]*symptom/);
  assert.match(app, /item\.append\(summary, actions\)/);
});

test("recent symptoms card renders a small accessible info control for each symptom entry", () => {
  assert.match(app, /quick-symptom-details/);
  assert.match(app, /openSymptomDetail\(Number\(entry\.id\)\)/);
  assert.match(app, /aria-label.*View full details/);
  assert.match(css, /\.quick-symptom-details \{/);
  assert.match(app, /detailsBtn\.textContent = "i"/);
  assert.match(html, /id="symptom-detail-edit"/);
  assert.doesNotMatch(html, /id="symptom-detail-delete"/);
  assert.match(html, /id="symptom-delete-confirm"/);
  assert.match(app, /actions\.append\(detailsBtn, deleteBtn\)/);
  assert.match(app, /confirmQuickSymptomDelete\(Number\(entry\.id\)\)/);
  assert.match(app, /method: quickSymptomEditId \? "PUT" : "POST"/);
  assert.match(app, /method: "DELETE"/);
});

test("symptom detail modal exists in HTML with correct structure and accessibility", () => {
  assert.match(html, /id="symptom-detail-modal"/);
  assert.match(html, /aria-labelledby="symptom-detail-title"/);
  assert.match(html, /id="symptom-detail-body"/);
  assert.match(html, /id="symptom-detail-title"/);
  assert.match(html, /data-modal="symptom-detail-modal"/);
  const footer = html.slice(html.indexOf('id="symptom-detail-modal"'), html.indexOf('id="symptom-delete-modal"'));
  assert.match(footer, /id="symptom-detail-edit"/);
  assert.match(footer, />Close<\/button>/);
  assert.doesNotMatch(footer, />Delete<\/button>/);
});

test("symptom actions stay at the right and modal backdrop leaves the dashboard visible", () => {
  assert.match(css, /\.quick-symptom-actions\s*\{[^}]*margin-left:\s*auto/);
  assert.match(css, /\.quick-symptom-icon\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px/);
  assert.match(css, /\.modal-backdrop\s*\{[^}]*rgba\(0, 0, 0, 0\.55\)/);
  assert.doesNotMatch(responsive, /body:has\(\.modal\.modal-open\) \.main-content > \*:not\(\.modal\)/);
  assert.doesNotMatch(css, /\.modal\.modal-open\s*\{[^}]*opacity:/);
  assert.match(css, /\.modal-box\s*\{[^}]*background:\s*var\(--surface\)/);
});

test("openSymptomDetail function fetches the authenticated detail endpoint", () => {
  assert.match(app, /authFetch\(`\$\{API_BASE\}\/quick-symptoms\/\$\{id\}`\)/);
  assert.match(app, /symptom-detail-modal/);
  assert.match(app, /symptom-detail-body/);
  assert.match(app, /formatQuickSymptomTime\(entry\.onsetAt/);
  assert.match(app, /is-error/);
});

test("symptom detail CSS provides detail list layout", () => {
  assert.match(css, /\.symptom-detail-list \{/);
  assert.match(css, /\.symptom-detail-list dt \{/);
  assert.match(css, /\.symptom-detail-list dd \{/);
});
