// Unit tests for HoloMap.Map's projection and on_projection_transition in
// lib/holo_map/js/runtime.mjs: the declared projection put in place once a
// style has loaded, as it changes and after every style change, and the
// projections MapLibre puts in place reported, against the fake maplibre-gl
// (see support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { dispatched, invoke, logged, mountMap, settle, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";
const DARK = "https://tiles.test/dark.json";

const BASEMAP = { layers: [{ id: "background", type: "background" }] };
const OTHER = { layers: [{ id: "land", type: "background" }] };

const STEP = ["step", ["zoom"], "vertical-perspective", 11, "mercator"];

const PROJECTED = { projectiontransition: { action: "projected", target: "page" } };

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

// A map whose definition declares `projection` and hears its transitions.
function projectedMap(projection) {
  return mountMap({ spec: { style: STYLE, projection }, events: PROJECTED });
}

// The same, its first style loaded, its call log and its reports cleared.
async function loadedMap(projection, style = BASEMAP) {
  const handle = projectedMap(projection);
  handle.map.loadStyle(style);
  await settle();
  handle.map.calls.length = 0;
  dispatched.length = 0;
  return handle;
}

// Renders the map definition again with `spec`, and lets the runtime act on
// it.
async function render(handle, spec) {
  handle.setSpec("map", { style: STYLE, ...spec });
  await settle();
}

const projectionCalls = (map) => map.callsTo("setProjection");

// The projection each report carried, in order.
const reported = () =>
  dispatched
    .filter(([action]) => action === "projected")
    .map(([, , params]) => params.projection);

describe("the projection when the map is built", () => {
  // MapLibre has no projection option, and throws for setProjection until
  // a style has loaded.
  test("is put in place once the first style has loaded", async () => {
    const handle = projectedMap("globe");

    assert.equal(handle.map.options.projection, undefined);
    assert.deepEqual(projectionCalls(handle.map), []);

    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(projectionCalls(handle.map), [[{ type: "globe" }]]);
    assert.deepEqual(handle.map.getProjection(), { type: "globe" });
  });

  test("is reported once, as the projection the map ends up with", async () => {
    projectedMap("globe").map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(reported(), ["globe"]);
  });

  test("without one, the style's is reported once, with the camera", async () => {
    projectedMap(undefined).map.loadStyle({ ...BASEMAP, projection: { type: STEP } });
    await settle();

    const [[, target, params]] = dispatched;

    assert.equal(target, "page");
    assert.deepEqual(params.projection, STEP);
    assert.deepEqual(Object.keys(params).sort(), [
      "bearing",
      "bounds",
      "center",
      "pitch",
      "projection",
      "zoom",
    ]);
    assert.deepEqual(reported(), [STEP]);
  });

  test("puts nothing in place when the style has the declared projection", async () => {
    const handle = projectedMap("globe");

    handle.map.loadStyle({ ...BASEMAP, projection: { type: "globe" } });
    await settle();

    assert.deepEqual(projectionCalls(handle.map), []);
    assert.deepEqual(reported(), ["globe"]);
  });
});

describe("the projection after the map is built", () => {
  test("switches when it changes, without a style change, and is reported", async () => {
    const handle = await loadedMap("globe");

    await render(handle, { projection: "mercator" });
    await render(handle, { projection: STEP });

    assert.deepEqual(projectionCalls(handle.map), [[{ type: "mercator" }], [{ type: STEP }]]);
    assert.deepEqual(handle.map.callsTo("setStyle"), []);
    assert.deepEqual(reported(), ["mercator", STEP]);
  });

  test("goes back to the style's own when it is taken away", async () => {
    const handle = await loadedMap("globe", { ...BASEMAP, projection: { type: STEP } });

    await render(handle, {});

    assert.deepEqual(projectionCalls(handle.map), [[{ type: STEP }]]);

    const mercator = await loadedMap("globe");
    await render(mercator, {});

    assert.deepEqual(projectionCalls(mercator.map), [[{ type: "mercator" }]]);
  });

  test("sets nothing when the map renders again with the same projection", async () => {
    const handle = await loadedMap(STEP);

    await render(handle, { projection: STEP, zoom: 4 });

    assert.deepEqual(projectionCalls(handle.map), []);
  });

  // As Control.Globe does: the prop is put in place as it changes, and not
  // again on every render.
  test("reports a projection set another way, and is not put back until it changes", async () => {
    const handle = await loadedMap("mercator");

    handle.map.setProjection({ type: "globe" });
    await render(handle, { projection: "mercator", zoom: 3 });

    assert.deepEqual(reported(), ["globe"]);
    assert.deepEqual(handle.map.getProjection(), { type: "globe" });

    await render(handle, { projection: "globe", zoom: 3 });

    // The map already has it.
    assert.deepEqual(projectionCalls(handle.map), [[{ type: "globe" }]]);
  });

  // MapLibre names an expression's projection "globe", and keeps it when
  // asked for "globe" (setProjection in src/style/style.ts), so the globe
  // asked for would draw as the expression does.
  test("switches from an expression to globe, through mercator, reporting globe", async () => {
    const handle = await loadedMap(STEP);

    await render(handle, { projection: "globe" });

    assert.deepEqual(projectionCalls(handle.map), [[{ type: "mercator" }], [{ type: "globe" }]]);
    assert.equal(handle.map.projection, "globe");
    assert.deepEqual(reported(), ["globe"]);
  });

  test("applies without the warning of an option read only when the map is built", async () => {
    const handle = await loadedMap("globe");

    await render(handle, { projection: "mercator" });

    assert.deepEqual(logged.warnings, []);
  });

  test("changed before the first style has loaded, is put in place once it has", async () => {
    const handle = projectedMap("globe");

    await render(handle, { projection: "vertical-perspective" });
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(projectionCalls(handle.map), [[{ type: "vertical-perspective" }]]);
    assert.deepEqual(reported(), ["vertical-perspective"]);
  });
});

describe("the projection through a style change", () => {
  test("is carried into a style MapLibre diffs, which puts nothing in place", async () => {
    const handle = await loadedMap("globe");

    await render(handle, { style: DARK, projection: "globe" });
    handle.map.loadStyle({ ...OTHER, projection: { type: "vertical-perspective" } });
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["land"]);
    assert.deepEqual(handle.map.getProjection(), { type: "globe" });
    assert.equal(handle.map.projection, "globe");
    assert.deepEqual(projectionCalls(handle.map), []);
    assert.deepEqual(reported(), []);
  });

  test("goes back to the prop after Control.Globe switched it", async () => {
    const handle = await loadedMap("globe");
    handle.map.setProjection({ type: "mercator" });
    dispatched.length = 0;

    await render(handle, { style: DARK, projection: "globe" });
    handle.map.loadStyle(OTHER);
    await settle();

    assert.deepEqual(handle.map.getProjection(), { type: "globe" });
    assert.deepEqual(reported(), ["globe"]);
  });

  test("without one, a diffed style's own projection is reported", async () => {
    const handle = await loadedMap(undefined);

    await render(handle, { style: DARK });
    handle.map.loadStyle({ ...OTHER, projection: { type: "globe" } });
    await settle();

    assert.deepEqual(reported(), ["globe"]);

    // Taken away later, the projection goes back to this style's.
    await render(handle, { style: DARK, projection: "vertical-perspective" });
    await render(handle, { style: DARK });

    assert.deepEqual(handle.map.getProjection(), { type: "globe" });
  });

  test("is put in place again on a style built from scratch, reported once", async () => {
    const handle = await loadedMap("globe");

    invoke(handle.cid, "setStyle", [DARK, { diff: false }]);
    handle.map.loadStyle({ ...OTHER, projection: { type: "vertical-perspective" } });
    await settle();

    assert.deepEqual(projectionCalls(handle.map), [[{ type: "globe" }]]);
    assert.deepEqual(handle.map.getProjection(), { type: "globe" });
    assert.deepEqual(reported(), ["globe"]);

    // And the projection that style declares is its own.
    await render(handle, {});

    assert.deepEqual(handle.map.getProjection(), { type: "vertical-perspective" });
  });

  test("changed while the new style loads, is put in place once it has loaded", async () => {
    const handle = await loadedMap("globe");

    await render(handle, { style: DARK, projection: "globe" });
    await render(handle, { style: DARK, projection: "mercator" });

    assert.deepEqual(projectionCalls(handle.map), []);

    handle.map.loadStyle(OTHER);
    await settle();

    assert.deepEqual(handle.map.getProjection(), { type: "mercator" });
    assert.deepEqual(reported(), ["mercator"]);
  });
});

// MapLibre builds the style it had again once the WebGL context is back, with
// the projection the map had in it (see the fake's loseContext and
// restoreContext).
describe("the projection through a WebGL context restore", () => {
  async function loseAndRestore(handle) {
    handle.map.loseContext();
    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();
  }

  test("stays as it was, reported once as the rebuilt style puts it in place", async () => {
    const handle = await loadedMap("globe");

    await loseAndRestore(handle);

    assert.deepEqual(projectionCalls(handle.map), []);
    assert.deepEqual(handle.map.getProjection(), { type: "globe" });
    assert.deepEqual(reported(), ["globe"]);
  });

  test("goes back to the style's own when it is taken away after the restore", async () => {
    const handle = await loadedMap("globe", { ...BASEMAP, projection: { type: STEP } });
    const mercator = await loadedMap("globe");

    await loseAndRestore(handle);
    await loseAndRestore(mercator);
    await render(handle, {});
    await render(mercator, {});

    assert.deepEqual(handle.map.getProjection(), { type: STEP });
    assert.deepEqual(mercator.map.getProjection(), { type: "mercator" });
  });

  test("changed while the context is lost, is put in place on its return", async () => {
    const handle = await loadedMap("globe");

    handle.map.loseContext();
    await render(handle, { projection: "vertical-perspective" });
    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();

    assert.deepEqual(projectionCalls(handle.map), [[{ type: "vertical-perspective" }]]);
    assert.deepEqual(handle.map.getProjection(), { type: "vertical-perspective" });
  });
});
