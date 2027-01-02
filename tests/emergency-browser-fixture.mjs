// Browser fixture: serves the built frontend with two synthetic sessions.
// It never forwards requests to production or stores real patient data.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { detectEmergencyRisk } from "../cloudflare-worker/emergency-risk.ts";

const root = resolve(fileURLToPath(new URL("../DoseBuddy_frontend/", import.meta.url)));
const messages = [];
const events = new Map();
const log = [];
let messageId = 1;
const names = { patient: "Fixture Patient", caregiver: "Fixture Caregiver" };
const relationship = { relationshipId: 10, patientId: 1, caregiverId: 2, patientName: names.patient, caregiverName: names.caregiver };
const send = (res, status, body) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
const readBody = async req => { let raw = ""; for await (const part of req) raw += part; try { return JSON.parse(raw || "{}"); } catch { return {}; } };

function api(req, res, role, url, body) {
  const path = url.pathname, actor = role === "caregiver" ? 2 : 1;
  log.push({ role, method: req.method, path, query: url.search, at: Date.now() });
  if (log.length > 500) log.shift();
  if (path === "/api/auth/refresh") return send(res, 200, { accessToken: `fixture-${role}`, refreshToken: `fixture-refresh-${role}`, expiresIn: 3600 });
  if (path === "/api/user/time-zone") return send(res, 200, { timeZone: "Asia/Kolkata" });
  if (path === "/api/emergency/region") return send(res, 200, { region: { name: "India (fixture)", emergency: "112", ambulance: "108" } });
  if (path === "/api/emergency/assess") return send(res, 200, { possibleEmergency: Boolean(detectEmergencyRisk(body.message)) });
  if (path === "/api/emergency/settings") return send(res, 200, { settings: { enabled: 1, shareLocation: 1 } });
  if (path === "/api/caregiver/patients") return send(res, 200, role === "caregiver" ? [{ ...relationship,
    patientTimeZone: "Asia/Kolkata", viewMedicationSchedule: false, viewAdherenceHistory: false,
    viewSymptoms: false, viewWaterIntake: false }] : []);
  if (path === "/api/caregiver/chat/threads") return send(res, 200, { threads: [{ ...relationship,
    unreadCount: messages.filter(m => m.senderId !== actor && !m.readAt).length,
    lastMessageId: messages.at(-1)?.id || null }] });
  const chat = /^\/api\/caregiver\/chat\/threads\/(\d+)(?:\/(messages|read))?$/.exec(path);
  if (chat) {
    if (Number(chat[1]) !== relationship.relationshipId) return send(res, 404, { message: "Conversation unavailable" });
    if (chat[2] === "messages" && req.method === "GET") return send(res, 200, { messages: messages.slice(-100) });
    if (chat[2] === "messages" && req.method === "POST") {
      let item = messages.find(m => m.clientMessageId === body.requestId && m.senderId === actor);
      if (!item) { item = { id: messageId++, senderId: actor, clientMessageId: body.requestId, body: body.message,
        createdAt: new Date().toISOString(), readAt: null }; messages.push(item); }
      return send(res, 201, { message: item });
    }
    if (chat[2] === "read" && req.method === "POST") {
      for (const item of messages) if (item.senderId !== actor) item.readAt = new Date().toISOString();
      return send(res, 200, { marked: 1 });
    }
  }
  if (path === "/api/emergency/events" && req.method === "POST") {
    const existing = [...events.values()].find(e => e.status === "ACTIVE");
    if (existing) return send(res, 200, { eventId: existing.id, caregivers: 1 });
    const event = { id: body.requestId, patientId: 1, patientName: names.patient, status: "ACTIVE", createdAt: new Date().toISOString(),
      shareLocation: 1, locationSharingActive: true, sharingExpiresAt: new Date(Date.now() + 3600000).toISOString(),
      latitude: body.location?.latitude ?? null, longitude: body.location?.longitude ?? null,
      locationUpdatedAt: body.location ? new Date().toISOString() : null,
      delivery: [{ caregiverId: 2, responseStatus: "PENDING" }] };
    events.set(event.id, event);
    return send(res, 200, { eventId: event.id, caregivers: 1 });
  }
  if (path === "/api/emergency/events" && req.method === "GET") return send(res, 200, { events: [...events.values()] });
  const eventPath = /^\/api\/emergency\/events\/([^/]+)(?:\/(location|stop-sharing|resolve|respond))?$/.exec(path);
  if (eventPath) {
    const event = events.get(eventPath[1]);
    if (!event) return send(res, 404, { message: "Event unavailable" });
    if (eventPath[2] === "location") { event.latitude = body.location?.latitude; event.longitude = body.location?.longitude; event.locationUpdatedAt = new Date().toISOString(); return send(res, 200, { updated: true }); }
    if (eventPath[2] === "stop-sharing") { event.locationSharingActive = false; event.latitude = null; event.longitude = null; return send(res, 200, { updated: true }); }
    if (eventPath[2] === "resolve") { event.status = "RESOLVED"; event.locationSharingActive = false; return send(res, 200, { updated: true }); }
    if (eventPath[2] === "respond") return send(res, 200, { updated: true });
    return send(res, 200, { event });
  }
  if (path === "/api/locations/hospitals") return send(res, 200, { hospitals: [{ name: "Fixture Hospital — synthetic", address: "Test address", latitude: 13.01, longitude: 80.01, distanceKm: 1.6 }], provider: "fixture" });
  if (path === "/api/ai/chat") return send(res, 200, { success: true, message: "Fixture educational response", conversationState: {}, conversationId: body.conversationId });
  if (path === "/api/health") return send(res, 200, { status: "fixture" });
  return send(res, 200, { medications: [], logs: [], records: [], events: [], notifications: [], data: [], today: [], total: 0 });
}

async function serve(req, res, role) {
  const url = new URL(req.url || "/", "http://localhost");
  if (url.pathname === "/fixture/log") return send(res, 200, { log, messages, events: [...events.values()] });
  if (url.pathname.startsWith("/api/")) return api(req, res, role, url, await readBody(req));
  const path = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const target = resolve(root, path);
  if (relative(root, target).startsWith("..")) return send(res, 403, { message: "Forbidden" });
  try {
    let data = await readFile(target);
    if (path === "index.html") {
      const session = `<script>localStorage.setItem("dosebuddy_current_user",JSON.stringify({id:${role === "caregiver" ? 2 : 1},role:"${role.toUpperCase()}",name:"${names[role]}",timeZone:"Asia/Kolkata",language:"en",languageSyncAvailable:true}));localStorage.setItem("dosebuddy_access_token","fixture-${role}");localStorage.setItem("dosebuddy_refresh_token","fixture-refresh-${role}");localStorage.setItem("dosebuddy_token_expires",String(Date.now()+3600000));localStorage.setItem("theme",new URLSearchParams(location.search).get("theme")||"dark");Object.defineProperty(navigator,"geolocation",{configurable:true,value:{getCurrentPosition(ok){ok({timestamp:Date.now(),coords:{latitude:13,longitude:80,accuracy:15}})},watchPosition(ok){ok({timestamp:Date.now(),coords:{latitude:13,longitude:80,accuracy:15}});return 1},clearWatch(){}}});if(navigator.permissions)navigator.permissions.query=async()=>({state:"granted"});</script>`;
      data = Buffer.from(data.toString().replace('"http://127.0.0.1:8787"', "window.location.origin").replace('<script type="module" src="app.min.js', `${session}<script type="module" src="app.min.js`));
    }
    const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" }[extname(path)] || "application/octet-stream";
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" }); res.end(data);
  } catch { send(res, 404, { message: "Asset unavailable" }); }
}

for (const [port, role] of [[8798, "patient"], [8799, "caregiver"]])
  createServer((req, res) => void serve(req, res, role)).listen(port, "127.0.0.1", () => console.log(`EMERGENCY_BROWSER_FIXTURE ${role} http://127.0.0.1:${port}`));
