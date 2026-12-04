import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("doctor report controls and preview use theme-aware colors", async () => {
  const css = await readFile(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8");
  assert.match(css, /\.doctor-report-controls select,\.doctor-report-controls input\s*\{[^}]*color:\s*var\(--text-primary/);
  assert.match(css, /\.doctor-report-controls select,\.doctor-report-controls input\s*\{[^}]*background:\s*var\(--surface/);
  assert.match(css, /\.doctor-preview-table-wrap th\s*\{[^}]*background:\s*var\(--bg-secondary/);
  assert.match(css, /\.doctor-preview-table-wrap th\s*\{[^}]*color:\s*var\(--text-primary/);
  assert.match(css, /\.doctor-preview-stats\s*\{[^}]*background:\s*var\(--bg-secondary/);
  assert.match(css, /\.doctor-preview-stats\s*\{[^}]*color:\s*var\(--text-primary/);
  assert.match(css, /body\.dark-mode \.doctor-report-builder\s*\{\s*color-scheme:\s*dark/);
  assert.doesNotMatch(css, /var\(--surface-muted,#f5f7f7\)/);
});
