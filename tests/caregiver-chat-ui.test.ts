import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");

test("dashboard, navigation, and emergency Chat cards use one conversation view", () => {
  assert.match(html, /id="caregiver-chat-dashboard"/);
  assert.match(html, /data-view="caregiver-chat-view"/);
  assert.match(html, /id="caregiver-chat-view"/);
  assert.equal((html.match(/data-chat-open/g) || []).length, 2);
  assert.doesNotMatch(html, /Open full chat|id="emergency-location-retry"|id="emergency-location-note"/);
  assert.match(app, /switchView\("caregiver-chat-view"\)/);
});

test("shared chat renders sender and receiver text safely with timestamps", () => {
  const source = app.slice(app.indexOf("function renderCaregiverChatMessages()"), app.indexOf("async function loadCaregiverChatMessages("));
  assert.ok(source.startsWith("function renderCaregiverChatMessages()"));
  const root = { scrollHeight: 0, scrollTop: 0, clientHeight: 300, children: [] as any[], textContent: "",
    replaceChildren() { this.children = []; this.textContent = ""; }, append(child: any) { this.children.push(child); } };
  const createElement = () => ({ className: "", textContent: "", children: [] as any[], append(...children: any[]) { this.children.push(...children); } });
  const context = vm.createContext({ document: { createElement }, caregiverChatNode: () => root,
    caregiverChatThreads: [{ relationshipId: 10 }], caregiverChatSelectedId: 10, caregiverChatPending: null,
    caregiverChatMessages: [
      { id: 1, senderId: 1, body: "<script>unsafe</script>", createdAt: "2027-01-01T08:00:00.000Z", readAt: null },
      { id: 2, senderId: 2, body: "I am here", createdAt: "2027-01-01T08:01:00.000Z", readAt: null }
    ], currentUser: { id: 1 } });
  vm.runInContext(`${source}; renderCaregiverChatMessages()`, context);
  assert.equal(root.children.length, 2);
  assert.match(root.children[0].className, /own/);
  assert.match(root.children[1].className, /peer/);
  assert.equal(root.children[0].children[0].textContent, "<script>unsafe</script>");
  assert.match(root.children[0].children[1].textContent, /Sent/);
  assert.match(root.children[1].children[1].textContent, /2027/);
});
