// Unit tests for HoloMap.Light in lib/holo_map/js/runtime.mjs: the declared
// light set over the style's own once the style has loaded, as it changes,
// back to the style's own when the component goes, and again after each of
// the three ways the style changes (a diff, a style built from scratch, and
// a WebGL context restored), against the fake maplibre-gl (see support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { dispatched, logged, mountMap, settle, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";

// MapLibre's light where neither the style nor the component sets a property
// (light in the style spec's src/reference/v8.json).
const DEFAULTS = { anchor: "viewport", position: [1.15, 210, 30], color: "#ffffff", intensity: 0.5 };

// A style with a light of its own, and one without.
const LIT = { light: { anchor: "map", color: "#fef3c7" }, layers: [] };
const DARK = { layers: [{ id: "land", type: "background" }] };

const LIGHT = { kind: "light", key: "light", spec: { intensity: 0.4, position: [1.5, 90, 80] } };

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

// A map with `defs`, its first style `style` loaded and its call log cleared.
async function loadedMap(defs = [LIGHT], style = LIT) {
  const handle = mountMap({ defs });
  handle.map.loadStyle(style);
  await settle();
  handle.map.calls.length = 0;
  return handle;
}

// Changes the style to `json` through a diff, the JSON of a style URL new to
// the map arriving.
let styles = 0;

async function diffTo(handle, json) {
  styles += 1;
  handle.setSpec("map", { style: `https://tiles.test/style-${styles}.json` });
  await settle();
  handle.map.loadStyle(json);
  await settle();
}

const lightCalls = (map) => map.callsTo("setLight");

describe("HoloMap.Light", () => {
  test("sets its light over the style's own once the style has loaded", async () => {
    const handle = mountMap({ defs: [LIGHT] });

    assert.deepEqual(lightCalls(handle.map), []);

    handle.map.loadStyle(LIT);
    await settle();

    const light = { ...DEFAULTS, ...LIT.light, ...LIGHT.spec };
    assert.deepEqual(lightCalls(handle.map), [[light]]);
    assert.deepEqual(handle.map.getLight(), light);
  });

  test("sets the change as its props change", async () => {
    const handle = await loadedMap();

    handle.setSpec("light", { ...LIGHT.spec, intensity: 0.8 }, "light");
    await settle();

    assert.equal(lightCalls(handle.map).length, 1);
    assert.equal(handle.map.getLight().intensity, 0.8);
  });

  test("returns a property it stops setting to the style's own, or MapLibre's default", async () => {
    const handle = await loadedMap([{ ...LIGHT, spec: { anchor: "viewport", intensity: 0.4 } }]);

    handle.setSpec("light", {}, "light");
    await settle();

    assert.deepEqual(handle.map.getLight(), { ...DEFAULTS, ...LIT.light });
  });

  test("returns the light to the style's own when the component goes", async () => {
    const handle = await loadedMap();

    handle.remove("light", "light");
    await settle();

    assert.deepEqual(lightCalls(handle.map), [[{ ...DEFAULTS, ...LIT.light }]]);
    assert.deepEqual(handle.map.getLight(), { ...DEFAULTS, ...LIT.light });
  });

  test("sets nothing when the map has its light already", async () => {
    const handle = await loadedMap();

    handle.setSpec("light", { position: [1.5, 90, 80], intensity: 0.4 }, "light");
    await settle();

    assert.deepEqual(lightCalls(handle.map), []);
  });

  // The diff sets the new style's own light over the light on the map.
  test("holds through a diffed change, over the new style's own light", async () => {
    const handle = await loadedMap();

    await diffTo(handle, { ...DARK, light: { color: "#bfdbfe", intensity: 0.1 } });

    assert.deepEqual(handle.map.layerIds(), ["land"]);
    assert.deepEqual(handle.map.getLight(), {
      ...DEFAULTS,
      color: "#bfdbfe",
      ...LIGHT.spec,
    });

    await diffTo(handle, DARK);

    assert.deepEqual(handle.map.getLight(), { ...DEFAULTS, ...LIGHT.spec });
  });

  test("holds through a style built from scratch", async () => {
    const handle = await loadedMap();

    await diffTo(handle, { ...DARK, centerAltitude: 0 });
    handle.map.loadStyle();
    await settle();

    assert.deepEqual(handle.map.getLight(), { ...DEFAULTS, ...LIGHT.spec });
  });

  // MapLibre's snapshot holds the style's own light, not the one setLight
  // set, so the style it builds again draws with the style's own.
  test("is set again once MapLibre builds the style again after a context loss", async () => {
    const handle = await loadedMap();

    handle.map.loseContext();
    handle.setSpec("light", { ...LIGHT.spec, intensity: 0.9 }, "light");
    await settle();

    assert.deepEqual(lightCalls(handle.map), []);

    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();

    assert.deepEqual(handle.map.getLight(), {
      ...DEFAULTS,
      ...LIT.light,
      ...LIGHT.spec,
      intensity: 0.9,
    });
    assert.deepEqual(logged.warnings, []);
  });

  test("leaves the light as it is for one MapLibre refuses, which MapLibre logs", async () => {
    const handle = await loadedMap();

    handle.setSpec("light", { anchor: "sideways" }, "light");
    await settle();

    assert.match(logged.errors.splice(0).join("\n"), /expected one of \[map, viewport\]/);
    assert.deepEqual(handle.map.getLight(), { ...DEFAULTS, ...LIT.light, ...LIGHT.spec });
  });
});
