// Local visual fixture for the actual dashboard card and its controller.
// Its API is in-memory and never contacts the deployed Worker.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(resolve(root, "DoseBuddy_frontend/index.html"), "utf8");
const start = source.indexOf('<section id="water-card"');
const end = source.indexOf('<div class="streak-gamification-row"', start);
if (start < 0 || end < 0) throw new Error("Water card markup not found");
const card = source.slice(start, end);
const modalStart = source.indexOf('<div id="water-settings-modal"');
const modalEnd = source.indexOf('<!-- Past Conversations Modal', modalStart);
if (modalStart < 0 || modalEnd < 0) throw new Error("Water settings dialog markup not found");
const settingsModal = source.slice(modalStart, modalEnd);
const state = { localDate: "2026-12-21", timeZone: "UTC", totalMl: 0, entries: [], suggestedGoalMl: 2000, goalCustomized: false,
  preferences: { dailyGoalMl: 2000, clinicianLimit: false, remindersEnabled: false, intervalMinutes: 180,
    wakeStart: "07:00", wakeEnd: "21:00", quietStart: "21:00", quietEnd: "07:00", pausedLocalDate: null } };
let nextId = 1;
const send = (res, status, data) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(data)); };
const server = createServer(async (req, res) => {
  const path = new URL(req.url || "/", "http://127.0.0.1:8799").pathname;
  if (path === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/responsive.css"><link rel="stylesheet" href="/water-tracker.css"></head><body class="dark-mode"><main style="max-width:980px;margin:40px auto;padding:20px"><button id="theme" type="button">Toggle theme</button>${card}</main><div id="modal-backdrop" class="modal-backdrop" aria-hidden="true"></div>${settingsModal}<script type="module">import {createWaterTracker} from '/water-tracker-ui.js';const modal=document.getElementById('water-settings-modal'),backdrop=document.getElementById('modal-backdrop');const closeModal=()=>{modal.classList.remove('modal-open');modal.setAttribute('aria-hidden','true');backdrop.classList.remove('backdrop-visible');document.body.style.overflow='';document.getElementById('water-settings-open').focus()};const openModal=()=>{backdrop.classList.add('backdrop-visible');modal.classList.add('modal-open');modal.setAttribute('aria-hidden','false');document.body.style.overflow='hidden';modal.querySelector('.modal-close').focus()};const tracker=createWaterTracker({apiBase:'/api',authFetch:fetch,getUser:()=>({id:1,role:'PATIENT'}),enablePush:async()=>{},openModal,closeModal});tracker.load();document.querySelectorAll('[data-modal="water-settings-modal"]').forEach(button=>button.addEventListener('click',closeModal));backdrop.addEventListener('click',closeModal);document.addEventListener('keydown',e=>{if(e.key==='Escape'&&modal.classList.contains('modal-open'))closeModal()});document.getElementById('theme').onclick=()=>document.body.classList.toggle('dark-mode');</script></body></html>`);
    return;
  }
  const assets = new Set(["style.css", "responsive.css", "water-tracker.css", "water-tracker-ui.js"]);
  const asset = path.slice(1);
  if (assets.has(asset)) {
    res.writeHead(200, { "content-type": asset.endsWith(".js") ? "text/javascript" : "text/css" });
    res.end(readFileSync(resolve(root, "DoseBuddy_frontend", asset)));
    return;
  }
  if (path === "/api/water/today" && req.method === "GET") return send(res, 200, state);
  if (path === "/api/water/history" && req.method === "GET") return send(res, 200, { days: state.totalMl ? [{ localDate: state.localDate, totalMl: state.totalMl, entryCount: state.entries.length }] : [] });
  let input = {};
  if (req.method === "POST" || req.method === "PUT") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try { input = JSON.parse(raw); } catch { return send(res, 400, { message: "Invalid body" }); }
  }
  if (path === "/api/water/entries" && req.method === "POST") {
    const old = state.entries.find(entry => entry.requestId === input.requestId);
    if (old) return send(res, 200, { entryId: old.id, duplicate: true, state });
    const entry = { id: nextId++, amountMl: input.amountMl, requestId: input.requestId, localDate: state.localDate };
    state.entries.unshift(entry); state.totalMl += input.amountMl;
    return send(res, 201, { entryId: entry.id, duplicate: false, state });
  }
  if (/^\/api\/water\/entries\/\d+$/.test(path) && req.method === "DELETE") {
    if (!state.entries.length || Number(path.split("/").pop()) !== state.entries[0].id) return send(res, 404, { message: "No latest entry" });
    state.totalMl -= state.entries.shift().amountMl;
    return send(res, 200, { removed: true, state });
  }
  if (path === "/api/water/preferences" && req.method === "PUT") {
    Object.assign(state.preferences, input, { pausedLocalDate: input.pauseToday ? state.localDate : null });
    state.goalCustomized = true;
    return send(res, 200, { state });
  }
  send(res, 404, { message: "Not found" });
});
server.listen(8799, "127.0.0.1", () => console.log("WATER_BROWSER_FIXTURE http://127.0.0.1:8799"));
