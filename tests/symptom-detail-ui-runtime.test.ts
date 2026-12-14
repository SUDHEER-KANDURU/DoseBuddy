import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");

class Element {
  children: Element[] = [];
  textContent = "";
  className = "";
  hidden = false;
  attributes = new Map<string, string>();
  listeners = new Map<string, () => void>();
  tag: string;
  constructor(tag = "div") { this.tag = tag; }
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  addEventListener(name: string, listener: () => void) { this.listeners.set(name, listener); }
}

function documentWith(elements: Record<string, Element>) {
  return { getElementById: (id: string) => elements[id] || null, createElement: (tag: string) => new Element(tag) };
}

test("Recent Symptoms renders a Details control bound to the selected record ID", async () => {
  const section = new Element(), content = new Element();
  let requestedId: number | null = null;
  const code = source.slice(source.indexOf("async function refreshQuickSymptomSection()"), source.indexOf("let symptomDetailRequestId = 0;"));
  const refresh = runInNewContext(`${code}\nrefreshQuickSymptomSection`, {
    document: documentWith({ "quick-symptom-recent": section, "quick-symptom-recent-content": content }),
    currentUser: { role: "PATIENT" }, API_BASE: "/api",
    authFetch: async () => ({ ok: true, json: async () => [{ id: 37, symptom: "<img src=x>", severity: 4, onsetAt: "2026-12-14T09:00:00Z", timeZone: "UTC", notes: "<script>unsafe</script>" }] }),
    formatQuickSymptomTime: () => "recorded time", openSymptomDetail: (id: number) => { requestedId = id; }
  }) as () => Promise<void>;
  await refresh();
  assert.equal(section.hidden, false);
  assert.equal(content.children[0]?.tag, "ul", JSON.stringify(content.children));
  const item = content.children[0]?.children[0];
  const details = item?.children.find(node => node.tag === "button");
  assert.equal(details?.textContent, "Details");
  details?.listeners.get("click")?.();
  assert.equal(requestedId, 37);
  assert.equal(item?.children[0].textContent, "<img src=x>", "symptom text stays text, not markup");
});

test("Details loads through the authenticated route, renders notes as text, and handles missing markup", async () => {
  const body = new Element(), modal = new Element();
  const urls: string[] = [], toasts: string[] = [], opened: string[] = [];
  const elements: Record<string, Element> = { "symptom-detail-body": body, "symptom-detail-modal": modal };
  const code = source.slice(source.indexOf("let symptomDetailRequestId = 0;"), source.indexOf("async function submitQuickSymptom"));
  const open = runInNewContext(`${code}\nopenSymptomDetail`, {
    document: documentWith(elements), API_BASE: "/api",
    authFetch: async (url: string) => { urls.push(url); return { ok: true, json: async () => ({ id: 37, symptom: "Headache", severity: 4, onsetAt: "2026-12-14T09:00:00Z", timeZone: "UTC", notes: "<script>unsafe</script>" }) }; },
    formatQuickSymptomTime: () => "recorded time", openModal: (id: string) => opened.push(id),
    showToast: (message: string) => toasts.push(message)
  }) as (id: number) => Promise<void>;
  await open(37);
  assert.deepEqual(urls, ["/api/quick-symptoms/37"]);
  assert.deepEqual(opened, ["symptom-detail-modal"]);
  const note = body.children[0]?.children.find(node => node.tag === "dd" && node.textContent.includes("<script>"));
  assert.equal(note?.textContent, "<script>unsafe</script>");
  assert.equal(body.attributes.get("aria-busy"), "false");
  delete elements["symptom-detail-modal"];
  await open(37);
  assert.equal(urls.length, 1, "missing modal must not send a request");
  assert.match(toasts[0], /unavailable/);
});
