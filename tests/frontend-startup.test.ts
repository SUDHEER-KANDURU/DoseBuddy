import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const frontend = fileURLToPath(new URL("../DoseBuddy_frontend/", import.meta.url));

test("frontend entry JavaScript parses before any UI handlers run", () => {
  for (const name of ["app.js", "hospital-ui.js", "location-search.js", "optional-assets.js", "polish-interactions.js", "vendor/leaflet/leaflet.js"]) {
    const file = path.join(frontend, name);
    assert.ok(existsSync(file), `${name} is missing`);
    const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
});

test("frontend entry and Leaflet assets resolve within the deployed asset directory", () => {
  const html = readFileSync(path.join(frontend, "index.html"), "utf8");
  const localAssets = [
    ...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g),
    ...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/g),
  ].map(match => match[1]).filter(url => !/^https?:\/\//.test(url));
  assert.ok(localAssets.includes("vendor/leaflet/leaflet.css"));
  assert.ok(localAssets.includes("polish.css"));
  assert.match(readFileSync(path.join(frontend, "optional-assets.js"), "utf8"), /vendor\/leaflet\/leaflet\.js/);
  for (const url of localAssets) {
    const file = path.join(frontend, url.split("?")[0]);
    assert.ok(existsSync(file), `index.html references missing asset ${url}`);
  }
  const leafletDir = path.join(frontend, "vendor/leaflet");
  const css = readFileSync(path.join(leafletDir, "leaflet.css"), "utf8");
  const js = readFileSync(path.join(leafletDir, "leaflet.js"), "utf8");
  for (const match of css.matchAll(/url\(images\/([^)]+)\)/g)) {
    assert.ok(existsSync(path.join(leafletDir, "images", match[1])), `Leaflet image ${match[1]} is missing`);
  }
  for (const name of ["marker-icon-2x.png", "marker-shadow.png", "leaflet.js.map"]) {
    assert.ok(existsSync(path.join(leafletDir, name.endsWith(".map") ? name : `images/${name}`)), `Leaflet asset ${name} is missing`);
  }
  assert.match(js, /Leaflet 1\.9\.4/);
});
