// Unit tests for a style that fails to load, in lib/holo_map/js/runtime.mjs:
// a style change MapLibre diffs, a style it builds from scratch and the map's
// first style, each failing as MapLibre reports it (see the fake's failed
// style requests in maplibre.test.mjs), against the fake maplibre-gl (see
// support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  dispatched,
  invoke,
  logged,
  maplibre,
  mountMap,
  runtime,
  settle,
  unmountAll,
} from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";
const DARK = "https://tiles.test/dark.json";
const MISSING = "https://tiles.test/missing.json";

// What a style URL serves when a test plays it arriving.
const BASEMAP = { layers: [{ id: "background", type: "background" }] };

const POINTS = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name: "Santo Domingo" },
      geometry: { type: "Point", coordinates: [-69.9, 18.5] },
    },
  ],
};

const SOURCE = { kind: "source", key: "cities", spec: { type: "geojson", data: POINTS } };
const CIRCLES = {
  kind: "layer",
  key: "cities-circles",
  spec: { type: "circle", source: "cities", paint: { "circle-radius": 4 } },
};
const HALO = { kind: "layer", key: "cities-halo", spec: { type: "circle", source: "cities" } };

const REPLY = { action: "answered", target: "page", params: {} };
const ON_ERROR = { error: { action: "map_error", target: "page", params: {} } };

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

const registerFunction = (name, fn) =>
  window.HoloMap.registry.push((register) => register.function(name, fn));

// The error MapLibre fails a style's fetch with for a 404.
const notFound = (url = MISSING) => new maplibre.AJAXError(404, "Not Found", url, new Blob());

// The message a request held for a style that failed is answered with.
const failedStyle = (cid, message) =>
  `MapLibre could not load the style of the map "${cid}" (${message})`;

// Sends a request as HoloMap.Runtime.request/2 does.
function ask(cid, method, args = []) {
  runtime.request(cid, JSON.stringify({ method, args, reply: REPLY, limit: 100, geometry: true }));
}

// The params of each reply the runtime dispatched, in order.
function answers() {
  return dispatched.filter(([action]) => action === "answered").map(([, , params]) => params);
}

// The errors `on_error` heard, in order.
function reported() {
  return dispatched
    .filter(([action]) => action === "map_error")
    .map(([, , params]) => params.error);
}

// What the runtime and MapLibre logged as errors since the last call, in one
// string, the log emptied.
function loggedErrors() {
  return logged.errors.splice(0).join("\n");
}

// A map with a GeoJSON source and a circle layer on it, its first style
// loaded and its call log cleared. `spec` adds to the map definition.
async function loadedMap({ spec = {}, events } = {}) {
  const handle = mountMap({ spec: { style: STYLE, ...spec }, events, defs: [SOURCE, CIRCLES] });
  handle.map.loadStyle(BASEMAP);
  await settle();
  handle.map.calls.length = 0;
  return handle;
}

// Renders the map definition again with `spec`, and lets the runtime act on
// it.
async function render(handle, spec) {
  handle.setSpec("map", { style: STYLE, ...spec });
  await settle();
}

// Renders a layer, a HoloMap.API call and a request while the style is
// changing, so that each waits for it.
async function holdWork(handle) {
  handle.add(HALO);
  await settle();
  invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);
  ask(handle.cid, "getLayersOrder");
}

describe("a style change MapLibre diffs, whose style fails to load", () => {
  test("ends with the work it held run on the style the map kept", async () => {
    const handle = await loadedMap();
    await render(handle, { style: MISSING });
    await holdWork(handle);

    assert.equal(handle.map.getLayer("cities-halo"), undefined);
    assert.deepEqual(handle.map.callsTo("setPaintProperty"), []);
    assert.deepEqual(answers(), []);

    handle.map.failStyle(notFound());
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-halo"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
    assert.deepEqual(answers(), [{ result: ["background", "cities-circles", "cities-halo"] }]);
    // Nothing listens, so the failure is logged, as MapLibre logs it.
    assert.match(
      loggedErrors(),
      /AJAXError: Not Found \(404\): https:\/\/tiles\.test\/missing\.json/,
    );

    // And the map takes work at once again.
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 2]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 2);
  });

  test("reports the failure through on_error, with its status and URL, and logs nothing", async () => {
    const handle = await loadedMap({ events: ON_ERROR });
    await render(handle, { style: MISSING });

    handle.map.failStyle(notFound());
    await settle();

    assert.deepEqual(reported(), [
      { message: `AJAXError: Not Found (404): ${MISSING}`, status: 404, url: MISSING },
    ]);
  });

  test("ends the same way for a style that is not JSON", async () => {
    const handle = await loadedMap();
    await render(handle, { style: MISSING });
    await holdWork(handle);

    handle.map.failStyle(
      new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"),
    );
    await settle();

    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
    assert.deepEqual(answers(), [{ result: ["background", "cities-circles", "cities-halo"] }]);
    assert.match(loggedErrors(), /is not valid JSON/);
  });

  test("ends the same way for a style whose request the transform_request function throws for", async () => {
    registerFunction("refuses-missing", (url) => {
      if (url === MISSING) {
        throw new Error("no token for this style");
      }
    });
    const spec = { transformRequest: "refuses-missing" };
    const handle = await loadedMap({ spec, events: ON_ERROR });
    await render(handle, { ...spec, style: MISSING });
    await holdWork(handle);
    await settle();

    assert.deepEqual(reported(), [{ message: "no token for this style" }]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
    assert.deepEqual(answers(), [{ result: ["background", "cities-circles", "cities-halo"] }]);
  });

  test("still logs MapLibre's other errors while it waits, and stops listening once it ends", async () => {
    const handle = await loadedMap();
    assert.equal(handle.map.listenerCount("error"), 0);

    await render(handle, { style: MISSING });
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);

    // A tile of the style on the map, and a refusal of the map's own.
    handle.map.fire(
      new maplibre.ErrorEvent(new Error("a tile failed"), {
        style: handle.map.style,
        sourceId: "cities",
      }),
    );
    handle.map.fire(new maplibre.ErrorEvent(new Error("a control refused")));

    const errors = logged.errors.splice(0);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /a tile failed/);
    assert.match(errors[1], /a control refused/);
    // Neither is the style's failure: the change goes on.
    assert.deepEqual(handle.map.callsTo("setPaintProperty"), []);

    handle.map.failStyle(notFound());
    await settle();
    loggedErrors();

    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
    assert.equal(handle.map.listenerCount("error"), 0);
  });

  test("leaves MapLibre's other errors to on_error while it waits, and logs none", async () => {
    const handle = await loadedMap({ events: ON_ERROR });
    await render(handle, { style: MISSING });

    handle.map.fire(new maplibre.ErrorEvent(new Error("a control refused")));

    assert.deepEqual(reported(), [{ message: "a control refused" }]);
  });

  test("leaves the style prop as it was rendered: the same value again asks for nothing, set_style asks again", async () => {
    const handle = await loadedMap();
    await render(handle, { style: MISSING });
    handle.map.failStyle(notFound());
    await settle();
    loggedErrors();
    handle.map.calls.length = 0;

    // Rendered again, with another prop changed: the style is the one the
    // prop already named.
    await render(handle, { style: MISSING, zoom: 3 });

    assert.deepEqual(handle.map.callsTo("setStyle"), []);

    invoke(handle.cid, "setStyle", [MISSING, { diff: true }]);

    assert.deepEqual(
      handle.map.callsTo("setStyle").map(([style, options]) => [style, options.diff]),
      [[MISSING, true]],
    );

    handle.map.failStyle(notFound());
    await settle();
    loggedErrors();
  });

  test("diffs the previous style again when the prop goes back to it, against the style the map kept", async () => {
    const handle = await loadedMap();
    await render(handle, { style: MISSING });
    handle.map.failStyle(notFound());
    await settle();
    loggedErrors();
    handle.map.calls.length = 0;

    await render(handle, { style: STYLE });
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);

    assert.deepEqual(
      handle.map.callsTo("setStyle").map(([style, options]) => [style, options.diff]),
      [[STYLE, true]],
    );

    // The style it already holds: the diff has nothing to change.
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  // _diffStyle (src/ui/map.ts) sets _diffStyleRequest to null for a request a
  // later setStyle aborted once its transform answers, the later request's
  // handle with it. An error of the map's own then looks like the failure of
  // the request in flight, which goes on and arrives.
  test("takes the change up again when MapLibre diffs its style after all", async () => {
    const handle = await loadedMap();
    await render(handle, { style: DARK });
    Object.defineProperty(handle.map, "_diffStyleRequest", { value: null, configurable: true });
    handle.map.fire(new maplibre.ErrorEvent(new Error("a control refused")));
    loggedErrors();
    delete handle.map._diffStyleRequest;

    handle.map.loadStyle({ layers: [{ id: "land", type: "background" }] });
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["land", "cities-circles"]);
    // The source and the layer are still the components', not the style's.
    assert.deepEqual(logged.warnings, []);
    handle.setSpec("cities-circles", { ...CIRCLES.spec, paint: { "circle-radius": 9 } }, "layer");
    await settle();
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  test("is asked for again once a WebGL context lost meanwhile is back, and ends then", async () => {
    const handle = await loadedMap();
    await render(handle, { style: MISSING });

    // MapLibre goes on fetching through the loss, and the failure comes then.
    handle.map.loseContext();
    handle.map.failStyle(notFound());
    await settle();
    loggedErrors();
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);

    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();

    // The style the map had, built again; the change is asked for again.
    assert.deepEqual(handle.map.callsTo("setStyle").at(-1)[0], MISSING);
    assert.deepEqual(handle.map.callsTo("setPaintProperty"), []);

    handle.map.failStyle(notFound());
    await settle();
    loggedErrors();

    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });
});

describe("a style that fails to load with no style left on the map", () => {
  test("answers the requests held for it with an error, and the ones made until the next style", async () => {
    const handle = await loadedMap({ events: ON_ERROR });
    invoke(handle.cid, "setStyle", [MISSING, { diff: false }]);
    await holdWork(handle);

    handle.map.failStyle(notFound());
    await settle();

    const message = failedStyle(handle.cid, `AJAXError: Not Found (404): ${MISSING}`);
    assert.deepEqual(answers(), [{ error: { message } }]);
    assert.deepEqual(reported(), [
      { message: `AJAXError: Not Found (404): ${MISSING}`, status: 404, url: MISSING },
    ]);

    ask(handle.cid, "getZoom");

    assert.deepEqual(answers(), [{ error: { message } }, { error: { message } }]);
  });

  test("holds definitions and HoloMap.API calls for the next style that loads", async () => {
    const handle = await loadedMap();
    invoke(handle.cid, "setStyle", [MISSING, { diff: false }]);
    await holdWork(handle);
    handle.map.failStyle(notFound());
    await settle();
    loggedErrors();
    dispatched.length = 0;

    await render(handle, { style: DARK });

    // MapLibre cannot diff against a style that has not loaded.
    assert.deepEqual(handle.map.callsTo("setStyle").at(-1), [
      DARK,
      { diff: false, globalState: {} },
    ]);

    ask(handle.cid, "getLayersOrder");
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-halo"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
    assert.deepEqual(answers(), [{ result: ["background", "cities-circles", "cities-halo"] }]);
  });

  test("ends a new style that fails validation the same way", async () => {
    const handle = await loadedMap();
    const invalid = { layers: [{ id: "lost", type: "circle", source: "nowhere" }] };
    invoke(handle.cid, "setStyle", [invalid, { diff: false }]);
    ask(handle.cid, "getZoom");

    handle.map.loadStyle();
    await settle();

    const message = failedStyle(handle.cid, 'layers.lost: source "nowhere" not found');
    assert.deepEqual(answers(), [{ error: { message } }]);
    assert.match(loggedErrors(), /layers\.lost: source "nowhere" not found/);
  });

  // MapLibre's _load can report what it sets up as the style loads, such as
  // terrain on a source the style lacks, and then fire `style.load`.
  test("leaves a new style that reports an error and loads all the same to load", async () => {
    const handle = await loadedMap();
    invoke(handle.cid, "setStyle", [DARK, { diff: false }]);
    ask(handle.cid, "getZoom");
    handle.map.once("styledata", () =>
      handle.map.fire(
        new maplibre.ErrorEvent(new Error("terrain source not found"), { style: handle.map.style }),
      ),
    );

    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(answers(), [{ result: 0 }]);
    assert.match(loggedErrors(), /terrain source not found/);
  });

  test("starts a set_style call held for it on the style it asks for", async () => {
    const handle = await loadedMap();
    invoke(handle.cid, "setStyle", [MISSING, { diff: false }]);
    invoke(handle.cid, "setStyle", [DARK, { diff: true }]);
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);

    handle.map.failStyle(notFound());
    await settle();
    loggedErrors();

    assert.deepEqual(handle.map.callsTo("setStyle").at(-1), [
      DARK,
      { diff: false, globalState: {} },
    ]);

    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  test("starts a set_style call made meanwhile at once", async () => {
    const handle = await loadedMap();
    invoke(handle.cid, "setStyle", [MISSING, { diff: false }]);
    handle.map.failStyle(notFound());
    await settle();
    loggedErrors();

    invoke(handle.cid, "setStyle", [DARK, { diff: true }]);

    assert.deepEqual(handle.map.callsTo("setStyle").at(-1), [
      DARK,
      { diff: false, globalState: {} },
    ]);
  });
});

describe("a first style that fails to load", () => {
  test("ends the wait for it: requests are answered with an error, the rest waits for a style that loads", async () => {
    const handle = mountMap({
      spec: { style: MISSING },
      defs: [SOURCE, CIRCLES],
      events: ON_ERROR,
    });
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);
    ask(handle.cid, "getZoom");
    assert.equal(handle.map.listenerCount("error"), 2);

    handle.map.failStyle(notFound());
    await settle();

    const message = failedStyle(handle.cid, `AJAXError: Not Found (404): ${MISSING}`);
    assert.deepEqual(answers(), [{ error: { message } }]);
    assert.equal(reported().length, 1);
    // on_error's listener alone.
    assert.equal(handle.map.listenerCount("error"), 1);

    await render(handle, { style: STYLE });
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  // MapLibre makes the first style's request while it builds the map, before
  // anything can listen to it.
  test("is reported through on_error when the transform_request function throws for it", async () => {
    registerFunction("refuses-styles", (url, resourceType) => {
      if (resourceType === "Style") {
        throw new Error("no token for styles");
      }
    });
    const handle = mountMap({
      spec: { style: STYLE, transformRequest: "refuses-styles" },
      events: ON_ERROR,
    });
    ask(handle.cid, "getZoom");
    await settle();

    assert.deepEqual(reported(), [{ message: "no token for styles" }]);
    assert.deepEqual(answers(), [
      { error: { message: failedStyle(handle.cid, "no token for styles") } },
    ]);
  });
});
