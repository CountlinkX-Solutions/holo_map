// Unit tests for HoloMap.Map's global_state in lib/holo_map/js/runtime.mjs:
// the map definition's `globalState` handed to MapLibre's constructor, set
// name by name with setGlobalStateProperty as it changes, and handed to every
// new style, against the fake maplibre-gl (see support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { dispatched, invoke, logged, mountMap, settle, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";
const DARK = "https://tiles.test/dark.json";

// What the style URLs serve when a test plays them arriving: a background,
// and the state names the style declares, with their defaults.
const STATEFUL = {
  layers: [{ id: "background", type: "background" }],
  state: { theme: { default: "light" }, min: { default: 0 } },
};

// Another style, which declares other defaults.
const OTHER = {
  layers: [{ id: "land", type: "background" }],
  state: { theme: { default: "sepia" }, min: { default: 10 } },
};

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

// A map whose definition holds `globalState`, its first style loaded and its
// call log cleared.
function loadedMap(globalState, style = STATEFUL) {
  const handle = mountMap({ spec: { style: STYLE, globalState } });
  handle.map.loadStyle(style);
  handle.map.calls.length = 0;
  return handle;
}

// Renders the map definition again with `spec`, and lets the runtime act on
// it.
async function render(handle, spec) {
  handle.setSpec("map", { style: STYLE, ...spec });
  await settle();
}

const stateCalls = (map) => map.callsTo("setGlobalStateProperty");

describe("global state when the map is built", () => {
  test("is handed to MapLibre's constructor, over the defaults the style declares", () => {
    const { map } = loadedMap({ theme: "dark" });

    assert.deepEqual(map.options.globalState, { theme: "dark" });
    assert.deepEqual(map.getGlobalState(), { theme: "dark", min: 0 });
  });

  // MapLibre fails to load a style without `state` when its initial global
  // state holds null, and `options` can carry one.
  test("leaves out a name that holds null", () => {
    const handle = mountMap({ spec: { style: STYLE, globalState: { theme: null, min: 3 } } });

    assert.deepEqual(handle.map.options.globalState, { min: 3 });

    handle.map.loadStyle({ layers: [] });

    assert.deepEqual(handle.map.getGlobalState(), { min: 3 });
  });
});

describe("global state after the map is built", () => {
  test("sets each name that changed with one call, and no other", async () => {
    const handle = loadedMap({ theme: "dark", min: 5 });

    await render(handle, { globalState: { theme: "dusk", min: 5 } });

    assert.deepEqual(stateCalls(handle.map), [["theme", "dusk"]]);
    assert.deepEqual(handle.map.getGlobalState(), { theme: "dusk", min: 5 });
  });

  test("sets a name added, and one taken away back to the style's default", async () => {
    const handle = loadedMap({ theme: "dark" });

    await render(handle, { globalState: { min: 7 } });

    assert.deepEqual(stateCalls(handle.map), [
      ["theme", null],
      ["min", 7],
    ]);
    assert.deepEqual(handle.map.getGlobalState(), { theme: "light", min: 7 });

    handle.map.calls.length = 0;
    await render(handle, {});

    assert.deepEqual(stateCalls(handle.map), [["min", null]]);
    assert.deepEqual(handle.map.getGlobalState(), { theme: "light", min: 0 });
  });

  test("sets nothing when the map renders again with the same state", async () => {
    const handle = loadedMap({ theme: "dark" });

    await render(handle, { globalState: { theme: "dark" }, zoom: 4 });

    assert.deepEqual(stateCalls(handle.map), []);
  });

  // MapLibre has setGlobalStateProperty for it, so it is not an option
  // MapLibre reads only when it builds the map.
  test("applies without the warning of an option read only when the map is built", async () => {
    const handle = loadedMap({ theme: "dark" });

    await render(handle, { globalState: { theme: "dusk" } });

    assert.deepEqual(logged.warnings, []);
  });

  test("waits for the first style, then sets what changed since the map was built", async () => {
    const handle = mountMap({ spec: { style: STYLE, globalState: { theme: "dark", min: 5 } } });

    await render(handle, { globalState: { theme: "dusk" } });

    assert.deepEqual(stateCalls(handle.map), []);

    handle.map.loadStyle(STATEFUL);
    await settle();

    assert.deepEqual(stateCalls(handle.map), [
      ["min", null],
      ["theme", "dusk"],
    ]);
    assert.deepEqual(handle.map.getGlobalState(), { theme: "dusk", min: 0 });
  });
});

describe("global state through a style change", () => {
  test("is handed to the new style, which MapLibre diffs, over its defaults", async () => {
    const handle = loadedMap({ theme: "dark" });
    await render(handle, { globalState: { theme: "dusk", min: 2 } });

    await render(handle, { style: DARK, globalState: { theme: "dusk", min: 2 } });
    const [[, options]] = handle.map.callsTo("setStyle");

    assert.deepEqual(options.globalState, { theme: "dusk", min: 2 });

    handle.map.loadStyle(OTHER);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["land"]);
    assert.deepEqual(handle.map.getGlobalState(), { theme: "dusk", min: 2 });
  });

  test("is handed to a new style MapLibre builds from scratch", async () => {
    const handle = loadedMap({ theme: "dark" });
    await render(handle, { globalState: { theme: "dusk", extra: true } });

    invoke(handle.cid, "setStyle", [DARK, { diff: false }]);
    handle.map.loadStyle(OTHER);
    await settle();

    assert.deepEqual(handle.map.getGlobalState(), { theme: "dusk", min: 10, extra: true });
  });

  test("set while the new style loads, is set once it has loaded", async () => {
    const handle = loadedMap({ theme: "dark", min: 5 });

    await render(handle, { style: DARK, globalState: { theme: "dark", min: 5 } });
    await render(handle, { style: DARK, globalState: { theme: "dusk" } });

    assert.deepEqual(stateCalls(handle.map), []);

    handle.map.loadStyle(OTHER);
    await settle();

    assert.deepEqual(handle.map.getGlobalState(), { theme: "dusk", min: 10 });
  });

  test("set while a new style is built from scratch, is set once it has loaded", async () => {
    const handle = loadedMap({ theme: "dark", min: 5 });

    invoke(handle.cid, "setStyle", [DARK, { diff: false }]);
    await render(handle, { globalState: { theme: "dusk" } });
    handle.map.loadStyle(OTHER);
    await settle();

    assert.deepEqual(handle.map.getGlobalState(), { theme: "dusk", min: 10 });
  });

  test("hands no name that holds null to a new style", async () => {
    const handle = loadedMap({ theme: "dark" });

    await render(handle, { style: DARK, globalState: { theme: null, min: 1 } });
    const [[, options]] = handle.map.callsTo("setStyle");

    assert.deepEqual(options.globalState, { min: 1 });
  });
});

// MapLibre builds the style it had again once the WebGL context is back, and
// hands it the global state the map was built with, as setStyle does when it
// is given none (see the fake's loseContext and restoreContext).
describe("global state through a WebGL context restore", () => {
  async function loseAndRestore(handle, meanwhile = async () => {}) {
    handle.map.loseContext();
    await meanwhile();
    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();
  }

  test("is the one the definition holds, not the one the map was built with", async () => {
    const handle = loadedMap({ theme: "dark", min: 5 });
    await render(handle, { globalState: { min: 7, extra: true } });

    await loseAndRestore(handle);

    assert.deepEqual(handle.map.getGlobalState(), { theme: "light", min: 7, extra: true });
  });

  test("changed while the context is lost, is set on its return", async () => {
    const handle = loadedMap({ theme: "dark" });

    await loseAndRestore(handle, () => render(handle, { globalState: { theme: "dusk" } }));

    assert.deepEqual(handle.map.getGlobalState(), { theme: "dusk", min: 0 });
  });
});
