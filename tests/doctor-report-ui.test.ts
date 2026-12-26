import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const reportCode = app.slice(app.indexOf("function doctorReportRange()"), app.indexOf("async function exportReportsPDF()"));

class Element {
  children: Element[] = [];
  textContent = "";
  className = "";
  style: Record<string, string> = {};
  title = "";
  append(...items: Element[]) { this.children.push(...items); }
  replaceChildren(...items: Element[]) { this.children = items; }
  setAttribute() {}
}
const texts = (node: Element): string[] => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);

function harness() {
  const preview = new Element();
  const controls: Record<string, any> = {
    "doctor-report-preview": preview,
    "doctor-report-period": { value: "7" },
    "doctor-report-from": { value: "" },
    "doctor-report-to": { value: "" }
  };
  const fixed = new Date("2026-12-15T12:00:00Z");
  class FixedDate extends Date {
    constructor(...args: any[]) { super(...(args.length ? args : [fixed.getTime()])); }
    static override now() { return fixed.getTime(); }
  }
  const headings: string[] = [];
  const tables: any[] = [];
  const doc: any = {
    internal: { pageSize: { getWidth: () => 210 } }, lastAutoTable: { finalY: 30 },
    autoTable: (options: any) => { tables.push(options); doc.lastAutoTable.finalY = options.startY + 8; },
    setFontSize() {}, setTextColor() {}, text() {}, splitTextToSize: (s: string) => [s],
    addPage() {}, setFillColor() {}, rect() {}, setDrawColor() {}, line() {}, circle() {}, setPage() {}
  };
  const context = vm.createContext({
    document: { getElementById: (id: string) => controls[id], createElement: () => new Element() },
    currentUser: { role: "PATIENT", timeZone: "UTC" }, Date: FixedDate, Intl, URLSearchParams,
    window: { jspdf: { jsPDF: class { constructor() { return doc; } } } },
    ensurePdfTools: async () => {},
    pdfHeader: () => 20, pdfSection: (_doc: any, y: number, heading: string) => { headings.push(heading); return y + 6; },
    pdfInfoRow: (_doc: any, y: number) => y + 4, pdfFooter: () => {},
    PDF_BRAND: [0, 150, 145], PDF_DARK: [20, 20, 20], PDF_MUTED: [100, 100, 100], PDF_BORDER: [200, 200, 200]
  });
  vm.runInContext(reportCode, context);
  return { context, controls, preview, headings, tables };
}

test("analytics report action opens a separate configuration modal with section choices", () => {
  const reports = html.slice(html.indexOf('<section id="reports-view"'), html.indexOf('<!-- Overview Statistics Cards'));
  assert.match(reports, /Doctor Health Report/);
  assert.doesNotMatch(reports, /doctor-report-builder/);
  assert.match(html, /id="doctor-report-modal"[^>]*aria-modal="true"/);
  assert.match(html, /data-report-section="today"/);
  assert.match(html, /data-report-section="symptoms"/);
  assert.match(html, /data-report-section="water"/);
  assert.match(html, /<option value="all">All time<\/option>/);
});

test("doctor preview and PDF include the same recorded water totals and days", () => {
  const { context, preview, headings, tables } = harness();
  const report = {
    from: "2026-12-01", to: "2026-12-10", todayTimeZone: "UTC", generatedAtUtc: "2026-12-15T12:00:00Z",
    doseSummary: {}, dailyTrend: [], medications: [], doseHistory: [], symptoms: [], vitals: [], bmi: [], dataNotes: [], disclaimer: "Recorded data only.",
    water: { goalMl: 1800, totalMl: 1900, daysGoalReached: 1,
      daily: [{ date: "2026-12-05", amountMl: 1900, goalPercentage: 105.6 }],
      entries: [{ loggedAt: "2026-12-05T09:00:00Z", amountMl: 1900 }] },
    sections: { water: true }
  };
  (context as any).report = report;
  vm.runInContext("renderDoctorHealthReportPreview(report); buildDoctorHealthReportPdf(report)", context);
  assert.ok(texts(preview).some(text => text.includes("Water consumed: 1900 ml")));
  assert.ok(texts(preview).includes("Daily water intake"));
  assert.ok(headings.includes("Water intake"));
  assert.ok(tables.some(table => table.body.some((row: string[]) => row[0] === "2026-12-05" && row[1] === "1900 ml")));
});

test("report date controls keep independent 7, 30, 90, all-time, and custom periods", () => {
  const { context, controls } = harness();
  for (const [period, expected] of [["7", "2026-12-09"], ["30", "2026-11-16"], ["90", "2026-09-17"]]) {
    controls["doctor-report-period"].value = period;
    assert.equal(vm.runInContext("doctorReportRange().from", context), expected);
  }
  controls["doctor-report-period"].value = "all";
  assert.equal(vm.runInContext("doctorReportRange().from", context), "all");
  controls["doctor-report-period"].value = "custom";
  assert.throws(() => vm.runInContext("doctorReportRange()", context), /Choose both dates/);
  controls["doctor-report-from"].value = "2026-12-10";
  controls["doctor-report-to"].value = "2026-12-12";
  assert.equal(vm.runInContext("doctorReportRange().to", context), "2026-12-12");
  controls["doctor-report-to"].value = "2026-12-09";
  assert.throws(() => vm.runInContext("doctorReportRange()", context), /start date/);
  controls["doctor-report-to"].value = "2026-12-16";
  assert.throws(() => vm.runInContext("doctorReportRange()", context), /future/);
});

test("preview and PDF use the same selected sections, including today's separate snapshot", () => {
  const { context, preview, headings, tables } = harness();
  const report = {
    from: "2026-12-01", to: "2026-12-10", todayDate: "2026-12-15", todayTimeZone: "UTC",
    generatedAtUtc: "2026-12-15T12:00:00Z", patientName: "Test", patientAge: null,
    medications: [], doseSummary: {}, dailyTrend: [], doseHistory: [], symptoms: [], vitals: [], bmi: [], dataNotes: [], disclaimer: "Recorded data only.",
    todayMedicines: [
      { name: "Example", dosage: "5mg", scheduledTime: "09:00", instructions: "After food", status: "TAKEN" },
      { name: "Example", dosage: "5mg", scheduledTime: "20:00", instructions: "After food", status: "UPCOMING" }
    ],
    sections: { profile: false, medications: false, schedule: false, today: true, history: false, summary: false, symptoms: false, vitals: false, trends: false }
  };
  (context as any).report = report;
  vm.runInContext("renderDoctorHealthReportPreview(report); buildDoctorHealthReportPdf(report)", context);
  const rendered = texts(preview);
  assert.ok(rendered.some(text => text.startsWith("Today's Medicines · 2026-12-15")));
  assert.equal(rendered.filter(text => text === "Example").length, 2);
  assert.ok(headings.some(text => text.startsWith("Today's Medicines — 2026-12-15")));
  assert.deepEqual(tables[0].body.map((row: string[]) => [row[0], row[2], row[4]]), [["Example", "09:00", "TAKEN"], ["Example", "20:00", "UPCOMING"]]);
  assert.equal(headings.some(text => text.includes("Recorded symptoms") || text.includes("Patient information")), false);
  assert.equal(rendered.some(text => text.includes("Recorded symptoms") || text.includes("Patient:")), false);
  report.todayMedicines = [];
  vm.runInContext("renderDoctorHealthReportPreview(report)", context);
  assert.ok(texts(preview).includes("No medicines scheduled for today."));
});

test("Download PDF fetches the selected report without Preview and ignores a second click", async () => {
  const { context, controls, preview, headings } = harness();
  const saved: string[] = [];
  const requested: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  controls["doctor-report-status"] = { textContent: "" };
  controls["download-health-report"] = { disabled: false };
  (context as any).document.querySelectorAll = () => [{ dataset: { reportSection: "today" }, checked: true }];
  (context as any).doctorReportSections = () => ({ today: true });
  (context as any).API_BASE = "/api";
  (context as any).authFetch = async (url: string) => {
    requested.push(url);
    await pending;
    return { ok: true, json: async () => ({
      from: "2026-12-09", to: "2026-12-15", todayDate: "2026-12-15", todayTimeZone: "UTC",
      generatedAtUtc: "2026-12-15T12:00:00Z", doseSummary: {},
      todayMedicines: [{ name: "Example", dosage: "5mg", scheduledTime: "09:00", status: "TAKEN" }]
    }) };
  };
  (context as any).window.jspdf.jsPDF = class {
    constructor() { return {
      internal: { pageSize: { getWidth: () => 210 } }, lastAutoTable: { finalY: 30 },
      autoTable() {}, setFontSize() {}, setTextColor() {}, text() {}, splitTextToSize: (s: string) => [s],
      addPage() {}, setFillColor() {}, rect() {}, setDrawColor() {}, line() {}, circle() {}, setPage() {},
      save: (name: string) => saved.push(name)
    }; }
  };
  vm.runInContext("let doctorReportRequest=0, doctorReportBusy=false, doctorHealthReport=null;", context);
  const first = vm.runInContext("downloadDoctorHealthReport()", context);
  const second = vm.runInContext("downloadDoctorHealthReport()", context);
  assert.equal(controls["download-health-report"].disabled, true);
  release();
  await Promise.all([first, second]);
  assert.equal(requested.length, 1, controls["doctor-report-status"].textContent);
  assert.match(requested[0], /\/api\/health-reports\?from=2026-12-09&to=2026-12-15/);
  assert.deepEqual(saved, ["DoseBuddy_Health_Report_2026-12-09_2026-12-15.pdf"]);
  assert.ok(headings.some(text => text.startsWith("Today's Medicines")));
  assert.equal(preview.children.length, 0);
  assert.equal(controls["download-health-report"].disabled, false);
});
