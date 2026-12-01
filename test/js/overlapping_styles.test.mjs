// Unit tests for style changes that follow each other before their styles
// arrive, in lib/holo_map/js/runtime.mjs, against the fake maplibre-gl (see
// the fake's overlapping style requests in maplibre.test.mjs).
//
// MapLibre aborts the style request it holds when a new style change comes,
// but the request it aborted then forgets the newer one (_diffStyle in
// src/ui/map.ts, 6.19.0 and 6.20.0). A third change aborts nothing, and the
// second one's style is diffed when it arrives, after the third one's if it
// is slower. The map has to end on the last style asked for.

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { invoke, logged, maplibre, mountMap, settle, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";
const RED = "https://tiles.test/red.json";
const GREEN = "https://tiles.test/green.json";
const BLUE = "https://tiles.test/blue.json";

// What each style URL serves: a basemap of one layer, named after it.
const basemap = (name) => ({ layers: [{ id: name, type: "background" }] });

const POINTS = { type: "FeatureCollection", features: [] };
const SOURCE = { kind: "source", key: "cities", spec: { type: "geojson", data: POINTS } };
const CIRCLES = {
  kind: "layer",
  key: "cities-circles",
  spec: { type: "circle", source: "cities", paint: { "circle-radius": 4 } },
};

afterEach(() => {
  unmountAll();
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

// A map with a GeoJSON source and a circle layer on it, its first style
// loaded.
async function loadedMap() {
  const handle = mountMap({ spec: { style: STYLE }, defs: [SOURCE, CIRCLES] });
  handle.map.loadStyle(basemap("first"));
  await settle();
  return handle;
}

async function render(handle, style) {
  handle.setSpec("map", { style });
  await settle();
}

// Red, then green, then blue: green aborts red, whose request then forgets
// green's, so blue aborts nothing and green's request goes on.
async function threeChanges(handle) {
  await render(handle, RED);
  await render(handle, GREEN);
  await render(handle, BLUE);
}

describe("style changes that overlap", () => {
  test("end on the last style asked for when a replaced style arrives after it", async () => {
    const handle = await loadedMap();
    const source = handle.map.getSource("cities");

    await threeChanges(handle);
    handle.map.loadStyle(basemap("blue"));
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["blue", "cities-circles"]);

    handle.map.loadStyle(basemap("green"), GREEN);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["blue", "cities-circles"]);
    assert.equal(handle.map.getSource("cities"), source);
    assert.deepEqual(logged.warnings, []);
  });

  test("keep waiting for the last style when a replaced style arrives first", async () => {
    const handle = await loadedMap();

    await threeChanges(handle);
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);
    handle.map.loadStyle(basemap("green"), GREEN);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["first", "cities-circles"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 4);

    handle.map.loadStyle(basemap("blue"));
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["blue", "cities-circles"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  // With no request held, an error of the map's own while green is on its
  // way reads as green's failure (see heardWhileWatching), and set_style/3
  // then builds blue from scratch at once. _updateStyle aborts the request
  // MapLibre holds, which by then is none, so green's style still arrives.
  test("end on a style built from scratch that a replaced style arrives after", async () => {
    const handle = await loadedMap();

    await render(handle, RED);
    await render(handle, GREEN);
    handle.map.fire(new maplibre.ErrorEvent(new Error("a refusal of the map's own")));
    await settle();
    assert.match(logged.errors.splice(0).join("\n"), /a refusal of the map's own/);

    invoke(handle.cid, "setStyle", [BLUE, { diff: false }]);
    handle.map.loadStyle(basemap("blue"));
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["blue", "cities-circles"]);

    handle.map.loadStyle(basemap("green"), GREEN);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["blue", "cities-circles"]);
  });
});
