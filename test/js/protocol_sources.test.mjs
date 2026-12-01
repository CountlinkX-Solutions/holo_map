// Unit tests for the warning lib/holo_map/js/runtime.mjs gives about a
// source whose URLs name a scheme no protocol is registered for, such as a
// pmtiles:// source on a page whose layout does not load the script that
// registers PMTiles' protocol. MapLibre's own message for those requests is a
// failed fetch, which does not say what is missing. Against the fake
// maplibre-gl (see support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { logged, mountMap, settle, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";
const BASEMAP = { layers: [{ id: "background", type: "background" }] };

afterEach(() => {
  unmountAll();
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

const source = (key, spec) => ({ kind: "source", key, spec });

async function loadedMap(defs) {
  const handle = mountMap({ spec: { style: STYLE }, defs });
  handle.map.loadStyle(BASEMAP);
  await settle();
  return handle;
}

describe("a source whose URLs name a scheme no protocol is registered for", () => {
  test("is warned about once for each scheme on each map, by its id and the scheme, not its URL", async () => {
    const handle = await loadedMap([
      source("zones", {
        type: "vector",
        url: "unregistered://https://cdn.test/zones.pmtiles?key=secret",
      }),
      source("roads", { type: "vector", tiles: ["unregistered://cdn.test/{z}/{x}/{y}"] }),
    ]);

    assert.ok(handle.map.getSource("zones"), "the source is added all the same");
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /the source "zones" of the map "map\d+"/);
    assert.match(logged.warnings[0], /unregistered:\/\//);
    assert.match(logged.warnings[0], /register\.protocol\("unregistered"/);
    assert.doesNotMatch(logged.warnings[0], /secret|cdn\.test/);
  });

  test("is warned about for a GeoJSON source's data and a source's tiles", async () => {
    await loadedMap([
      source("towns", { type: "geojson", data: "nodata://towns" }),
      source("relief", { type: "raster-dem", tiles: ["https://dem.test/{z}.png", "notiles://dem/{z}"] }),
    ]);

    assert.equal(logged.warnings.length, 2);
    assert.match(logged.warnings[0], /the source "towns".*nodata:\/\//);
    assert.match(logged.warnings[1], /the source "relief".*notiles:\/\//);
  });

  test("is warned about when a source's URL changes to one", async () => {
    const handle = await loadedMap([
      source("zones", { type: "vector", url: "https://tiles.test/zones.json" }),
    ]);
    assert.deepEqual(logged.warnings, []);

    handle.setSpec("zones", { type: "vector", url: "later://zones" }, "source");
    await settle();

    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /the source "zones".*later:\/\//);
  });

  test("says nothing of the URLs MapLibre loads itself, nor of a scheme registered with register.protocol", async () => {
    window.HoloMap.registry.push((register) =>
      register.protocol("known", async () => ({ data: new ArrayBuffer(0) })),
    );

    await loadedMap([
      source("a", { type: "vector", url: "https://tiles.test/a.json" }),
      source("b", { type: "vector", tiles: ["http://tiles.test/{z}/{x}/{y}.pbf"] }),
      source("c", { type: "vector", url: "file:///tiles/c.json" }),
      source("d", { type: "vector", url: "/tiles/d.json" }),
      source("e", { type: "geojson", data: "blob:https://app.test/0b6a" }),
      source("f", { type: "geojson", data: { type: "FeatureCollection", features: [] } }),
      source("g", { type: "vector", url: "known://tiles/g.json" }),
    ]);

    assert.deepEqual(logged.warnings, []);
  });
});
