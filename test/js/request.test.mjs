// Unit tests for the request and reply channel of
// lib/holo_map/js/runtime.mjs: HoloMap.API asks the map for something, and
// the answer comes back to the application as an action.
//
// They run against the fake maplibre-gl and DOM in support/, as
// runtime.test.mjs does. A request reaches request() the way
// HoloMap.Runtime.request/2 sends it, as one JSON string.

import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";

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

const POINTS = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: 7,
      properties: { name: "Santo Domingo" },
      geometry: { type: "Point", coordinates: [-69.9, 18.5] },
    },
  ],
};

const SOURCE = { kind: "source", key: "cities", spec: { type: "geojson", data: POINTS } };

const CIRCLES = {
  kind: "layer",
  key: "cities-circles",
  spec: { type: "circle", source: "cities" },
};

const REPLY = { action: "answered", target: "page", params: {} };

// Sends a request as HoloMap.Runtime.request/2 does. `options` overrides any
// part of it: the reply, the limit, geometry, or a source to ask.
function ask(cid, method, args = [], options = {}) {
  runtime.request(
    cid,
    JSON.stringify({ method, args, reply: REPLY, limit: 100, geometry: true, ...options }),
  );
}

// The params of each reply the runtime dispatched, in order.
function answers() {
  return dispatched.filter(([action]) => action === "answered").map(([, , params]) => params);
}

// A map with the cities source and a layer on it, its style loaded, centred
// on [10, 20] at zoom 0, so that its viewport spans [0, 15] to [20, 25].
function loadedMap(options = {}) {
  const handle = mountMap({
    spec: { style: "https://tiles.test/style.json", center: [10, 20], zoom: 0 },
    defs: [SOURCE, CIRCLES],
    ...options,
  });
  handle.map.loadStyle();
  handle.map.calls.length = 0;
  return handle;
}

// A feature as MapLibre's queryRenderedFeatures returns it: drawn in `layer`,
// and holding the tile feature it was read from, which cannot cross into
// Elixir.
function rendered(id, layer = "cities-circles") {
  return {
    type: "Feature",
    id,
    properties: { name: `City ${id}` },
    geometry: { type: "Point", coordinates: [id, id] },
    layer: { id: layer, type: "circle", source: "cities" },
    source: "cities",
    state: { hover: false },
    _vectorTileFeature: { loadGeometry: () => [] },
  };
}

// A feature as HoloMap's feature serialiser sends it.
function serialized(id) {
  return {
    id,
    source: "cities",
    source_layer: null,
    properties: { name: `City ${id}` },
    geometry: { type: "Point", coordinates: [id, id] },
  };
}

// Since MapLibre 6.7.0, the Map constructor throws GPUInitializationError
// when the browser cannot create a WebGL2 context.
function bootWithoutWebGL(handle) {
  maplibre.webgl.available = false;

  try {
    handle.boot();
  } finally {
    maplibre.webgl.available = true;
  }
}

const FAILED = { error: { action: "failed", target: "page", params: {} } };

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

describe("answers", () => {
  test("dispatches the answer as `result` to the reply's action, over the reply's params", () => {
    const { cid } = loadedMap();

    ask(cid, "getZoom", [], {
      reply: { action: "answered", target: "sidebar", params: { ref: 7, result: "mine" } },
    });

    assert.deepEqual(dispatched, [["answered", "sidebar", { ref: 7, result: 0 }]]);
  });

  test("sends a LngLat, a Point and a LngLatBounds as plain lists", () => {
    const { cid } = loadedMap();

    ask(cid, "getCenter");
    ask(cid, "project", [[10, 20]]);
    ask(cid, "unproject", [[0, 0]]);
    ask(cid, "getBounds");

    assert.deepEqual(answers(), [
      { result: [10, 20] },
      { result: [400, 200] },
      { result: [0, 25] },
      {
        result: [
          [0, 15],
          [20, 25],
        ],
      },
    ]);
  });

  test("sends a camera with its centre as a list, and nil for bounds that cannot fit", () => {
    const { cid } = loadedMap();

    ask(cid, "cameraForBounds", [
      [
        [0, 0],
        [20, 10],
      ],
    ]);
    ask(cid, "cameraForBounds", [[0, 0, 20, 10], { padding: 500 }]);

    assert.deepEqual(answers(), [
      { result: { center: [10, 5], zoom: 0, bearing: 0 } },
      { result: null },
    ]);
  });

  // HoloMap.API.camera_for_bounds/3 with absolute_padding.
  test("sends a camera fitted with absolute padding with the padding it fitted with", () => {
    const { cid } = loadedMap();

    ask(cid, "cameraForBounds", [
      [0, 0, 20, 10],
      { padding: { left: 400 }, absolutePadding: true },
    ]);

    assert.deepEqual(answers(), [
      {
        result: {
          center: [10, 5],
          zoom: -1,
          bearing: 0,
          padding: { top: 0, bottom: 0, left: 400, right: 0 },
        },
      },
    ]);
  });

  // The getters HoloMap.API.request/4 documents for the camera's state.
  test("sends the camera's roll, padding, centre elevation, field of view and clamping", () => {
    const { cid, map } = loadedMap();
    map.jumpTo({ roll: 12, elevation: 250, padding: { left: 320 } });

    ["getRoll", "getPadding", "getCenterElevation", "getCenterClampedToGround"].forEach((method) =>
      ask(cid, method),
    );
    ask(cid, "getVerticalFieldOfView");

    const [roll, padding, elevation, clamped, fov] = answers();
    assert.deepEqual(
      [roll, padding, elevation, clamped],
      [
        { result: 12 },
        { result: { top: 0, bottom: 0, left: 320, right: 0 } },
        { result: 250 },
        { result: true },
      ],
    );
    assert.ok(Math.abs(fov.result - 36.87) < 0.01, String(fov.result));
  });

  test("sends an answer MapLibre leaves empty as nil", () => {
    const { cid } = loadedMap();

    ask(cid, "queryTerrainElevation", [[10, 20]]);

    assert.deepEqual(answers(), [{ result: null }]);
  });

  test("sends plain data as JSON would, with lists for MapLibre's coordinate types", () => {
    const { cid, map } = loadedMap();
    map.describe = () => ({
      count: 2,
      missing: undefined,
      callback() {},
      ratio: Number.NaN,
      nested: [undefined, Number.POSITIVE_INFINITY, new maplibre.LngLat(1, 2), { at: [3, 4] }],
    });

    ask(cid, "describe");

    assert.deepEqual(answers(), [
      { result: { count: 2, ratio: null, nested: [null, null, [1, 2], { at: [3, 4] }] } },
    ]);
  });

  test("answers with an error for an answer that is not plain data", () => {
    const { cid } = loadedMap();

    ask(cid, "getCanvas");

    assert.equal(answers().length, 1);
    assert.deepEqual(Object.keys(answers()[0]), ["error"]);
    assert.match(answers()[0].error.message, /getCanvas\(\) returned an object of type Element/);
    assert.match(answers()[0].error.message, /cannot be sent to Elixir/);
  });

  test("sends the style MapLibre serialises as it is", () => {
    const { cid, map } = loadedMap();

    ask(cid, "getStyle");
    ask(cid, "getLayersOrder");

    assert.deepEqual(answers(), [{ result: map.getStyle() }, { result: ["cities-circles"] }]);
  });
});

describe("features", () => {
  test("sends rendered features through the feature serialiser, with truncated false", () => {
    const { cid, map } = loadedMap();
    map.renderedFeatures = [rendered(1), rendered(2)];

    ask(cid, "queryRenderedFeatures", [
      [
        [0, 0],
        [10, 10],
      ],
      { layers: ["cities-circles"] },
    ]);

    assert.deepEqual(answers(), [{ result: [serialized(1), serialized(2)], truncated: false }]);
    assert.deepEqual(map.callsTo("queryRenderedFeatures"), [
      [
        [
          [0, 0],
          [10, 10],
        ],
        { layers: ["cities-circles"] },
      ],
    ]);
  });

  test("keeps the first `limit` features, and says when it left any out", () => {
    const { cid, map } = loadedMap();
    map.renderedFeatures = [rendered(1), rendered(2), rendered(3)];

    ask(cid, "queryRenderedFeatures", [], { limit: 2 });
    ask(cid, "queryRenderedFeatures", [], { limit: 3 });

    assert.deepEqual(answers(), [
      { result: [serialized(1), serialized(2)], truncated: true },
      { result: [serialized(1), serialized(2), serialized(3)], truncated: false },
    ]);
  });

  test("keeps 100 features for a request that names no limit", () => {
    const { cid, map } = loadedMap();
    map.renderedFeatures = Array.from({ length: 101 }, (_, index) => rendered(index));

    runtime.request(
      cid,
      JSON.stringify({ method: "queryRenderedFeatures", args: [], reply: REPLY }),
    );

    const [answer] = answers();
    assert.equal(answer.result.length, 100);
    assert.deepEqual(answer.result[99], serialized(99));
    assert.equal(answer.truncated, true);
  });

  test("leaves the geometry out, without reading it, when asked", () => {
    const { cid, map } = loadedMap();
    const feature = rendered(1);
    let read = 0;
    Object.defineProperty(feature, "geometry", {
      get() {
        read += 1;
        return { type: "Point", coordinates: [1, 1] };
      },
    });
    map.renderedFeatures = [feature];

    ask(cid, "queryRenderedFeatures", [], { geometry: false });

    assert.deepEqual(answers(), [
      { result: [{ ...serialized(1), geometry: null }], truncated: false },
    ]);
    assert.equal(read, 0);
  });

  test("gives a source's features the source and source layer they were asked from", () => {
    const { cid } = loadedMap();

    ask(cid, "querySourceFeatures", ["cities", { filter: ["has", "name"] }]);
    ask(cid, "querySourceFeatures", ["cities", { sourceLayer: "places" }], { limit: 0 });

    assert.deepEqual(answers(), [
      {
        result: [
          {
            id: 7,
            source: "cities",
            source_layer: null,
            properties: { name: "Santo Domingo" },
            geometry: { type: "Point", coordinates: [-69.9, 18.5] },
          },
        ],
        truncated: false,
      },
      // A limit that is not a positive integer is the default.
      {
        result: [
          {
            id: 7,
            source: "cities",
            source_layer: "places",
            properties: { name: "Santo Domingo" },
            geometry: { type: "Point", coordinates: [-69.9, 18.5] },
          },
        ],
        truncated: false,
      },
    ]);
  });
});

describe("errors", () => {
  test("answers with the error a method throws", () => {
    const { cid, map } = loadedMap();
    map.explode = () => {
      throw new Error("boom");
    };

    ask(cid, "explode");

    assert.deepEqual(answers(), [{ error: { message: "boom" } }]);
  });

  test("answers with an error for a method the map lacks", () => {
    const { cid } = loadedMap();

    ask(cid, "flyToTheMoon");

    assert.deepEqual(answers(), [
      { error: { message: 'maplibregl.Map has no method "flyToTheMoon()"' } },
    ]);
  });

  test("answers with an error MapLibre reports while answering, rather than its answer", () => {
    const { cid } = loadedMap();

    ask(cid, "queryRenderedFeatures", [{ layers: ["missing"] }]);

    assert.deepEqual(answers(), [
      {
        error: {
          message:
            "The layer 'missing' does not exist in the map's style and cannot be queried " +
            "for features.",
        },
      },
    ]);
  });

  test("reports that error through on_error as well, and stops listening once answered", () => {
    const events = { error: { action: "map_failed", target: "page", params: {} } };
    const { cid, map } = loadedMap({ events });

    ask(cid, "getFeatureState", [{ source: "missing", id: 1 }]);
    const message = "The source 'missing' does not exist in the map's style.";

    assert.deepEqual(
      dispatched.map(([action, , params]) => [action, params.error]),
      [
        ["map_failed", { message }],
        ["answered", { message }],
      ],
    );
    assert.equal(map.listenerCount("error"), 1);
  });

  test("awaits a promise and sends what it resolves to", async () => {
    const { cid } = loadedMap();

    ask(cid, "getData", [], { source: "cities" });
    assert.deepEqual(answers(), []);

    await settle();
    assert.deepEqual(answers(), [{ result: POINTS }]);
  });

  test("answers with the error of a promise that rejects", async () => {
    const { cid, map } = loadedMap();
    map.later = () => Promise.reject(new Error("no answer"));

    ask(cid, "later");
    await settle();

    assert.deepEqual(answers(), [{ error: { message: "no answer" } }]);
  });

  test("answers with an error for a source the map lacks, or a method the source lacks", () => {
    const { cid } = loadedMap();

    ask(cid, "getData", [], { source: "missing" });
    ask(cid, "getClusterTree", [1], { source: "cities" });

    assert.deepEqual(answers(), [
      { error: { message: `the map "${cid}" has no source "missing"` } },
      { error: { message: 'the source "cities" has no method "getClusterTree()"' } },
    ]);
  });

  // set_style/3 changes the style, and the runtime prepares for that
  // (see setStyle in runtime.mjs), which a request would bypass.
  test("refuses setStyle, which changes the map rather than answering", () => {
    const { cid, map } = loadedMap();

    ask(cid, "setStyle", ["https://tiles.test/night.json"]);

    assert.deepEqual(map.callsTo("setStyle"), []);
    assert.equal(answers().length, 1);
    assert.match(answers()[0].error.message, /use HoloMap\.API\.set_style\/3/);
  });

  test("ignores, with a warning, a request that names no method or reply action", () => {
    const { cid } = loadedMap();

    runtime.request(cid, JSON.stringify({ method: "getZoom", args: [] }));
    runtime.request(cid, JSON.stringify({ args: [], reply: REPLY }));
    runtime.request(cid, "{not json");

    assert.deepEqual(dispatched, []);
    assert.equal(logged.warnings.length, 3);
    logged.warnings.forEach((warning) => assert.match(warning, /request/));
  });
});

describe("lifecycle", () => {
  test("answers a request made before the map booted once its style has loaded", () => {
    const handle = mountMap({ boot: false, defs: [SOURCE, CIRCLES] });

    ask(handle.cid, "getLayersOrder");
    handle.boot();
    assert.deepEqual(answers(), []);

    handle.map.loadStyle();
    assert.deepEqual(answers(), [{ result: ["cities-circles"] }]);
  });

  test("answers after the calls made before it, in order", () => {
    const handle = mountMap({ defs: [SOURCE, CIRCLES] });

    invoke(handle.cid, "setFeatureState", [{ source: "cities", id: 7 }, { hover: true }]);
    ask(handle.cid, "getFeatureState", [{ source: "cities", id: 7 }]);
    assert.deepEqual(answers(), []);

    handle.map.loadStyle();
    assert.deepEqual(answers(), [{ result: { hover: true } }]);
  });

  test("waits for a style change, and answers from the new style", () => {
    const { cid, map } = loadedMap();
    const night = { version: 8, sources: {}, layers: [{ id: "night", type: "background" }] };

    invoke(cid, "setStyle", [night, { diff: false }]);
    ask(cid, "getLayersOrder");
    assert.deepEqual(answers(), []);

    map.loadStyle();
    assert.deepEqual(answers(), [{ result: ["night", "cities-circles"] }]);
  });

  test("answers with an error when the map does not boot within five seconds", () => {
    mock.timers.enable({ apis: ["setTimeout"] });

    try {
      const handle = mountMap({ boot: false });

      ask(handle.cid, "getZoom");
      mock.timers.tick(4999);
      assert.deepEqual(answers(), []);

      mock.timers.tick(1);
      assert.deepEqual(answers(), [
        { error: { message: `no map with cid "${handle.cid}" booted within 5 seconds` } },
      ]);
      // The application heard of it, so nothing is left to warn about.
      assert.deepEqual(logged.warnings, []);
    } finally {
      mock.timers.reset();
    }
  });

  test("warns about a request for a cid no container on the page has, as about any call", () => {
    mock.timers.enable({ apis: ["setTimeout"] });

    try {
      ask("nowhere", "getZoom");
      invoke("nowhere", "jumpTo", [{ zoom: 4 }]);
      mock.timers.tick(5000);

      assert.deepEqual(answers(), []);
      assert.equal(logged.warnings.length, 1);
      assert.match(logged.warnings[0], /no map with cid "nowhere" booted within 5 seconds/);
      assert.match(logged.warnings[0], /getZoom\(\), jumpTo\(\)/);
    } finally {
      mock.timers.reset();
    }
  });

  test("answers at once with an error for a map MapLibre could not build", () => {
    const handle = mountMap({ boot: false, events: FAILED });
    bootWithoutWebGL(handle);

    ask(handle.cid, "getZoom");

    const { message } = new maplibre.GPUInitializationError({}, null);
    assert.deepEqual(answers(), [
      { error: { message: `MapLibre could not build the map "${handle.cid}" (${message})` } },
    ]);
    assert.deepEqual(logged.warnings, []);
  });

  test("answers the requests held for a map once MapLibre fails to build it", () => {
    mock.timers.enable({ apis: ["setTimeout"] });

    try {
      const handle = mountMap({
        boot: false,
        spec: { style: "https://tiles.test/style.json", minZoom: 12, maxZoom: 4 },
        events: FAILED,
      });

      ask(handle.cid, "getZoom");
      invoke(handle.cid, "jumpTo", [{ zoom: 4 }]);
      handle.boot();

      const message =
        `MapLibre could not build the map "${handle.cid}" ` +
        "(maxZoom must be greater than or equal to minZoom)";
      assert.deepEqual(answers(), [{ error: { message } }]);
      // The warning names only the call nobody heard about.
      assert.equal(logged.warnings.length, 1);
      assert.match(logged.warnings[0], /dropped: jumpTo\(\)$/);

      mock.timers.tick(5000);
      assert.equal(answers().length, 1);
    } finally {
      mock.timers.reset();
    }
  });

  test("answers with an error for a map torn down with destroy/1", () => {
    const { cid } = loadedMap();
    runtime.destroy(cid);

    ask(cid, "getZoom");

    assert.deepEqual(answers(), [{ error: { message: `the map "${cid}" was destroyed` } }]);
    assert.deepEqual(logged.warnings, []);
  });

  test("answers with an error a request still waiting when destroy/1 tears the map down", () => {
    const handle = mountMap({ defs: [SOURCE, CIRCLES] });

    ask(handle.cid, "getZoom");
    runtime.destroy(handle.cid);

    assert.deepEqual(answers(), [
      { error: { message: `the map "${handle.cid}" was destroyed before it answered` } },
    ]);
  });

  test("answers once, with an error, a promise pending when destroy/1 tears it down", async () => {
    const { cid, map } = loadedMap();
    let resolve;
    map.later = () =>
      new Promise((done) => {
        resolve = done;
      });

    ask(cid, "later");
    runtime.destroy(cid);
    resolve(42);
    await settle();

    assert.deepEqual(answers(), [
      { error: { message: `the map "${cid}" was destroyed before it answered` } },
    ]);
  });

  test("sends nothing once the page has taken the map away", async () => {
    const handle = mountMap({ defs: [SOURCE, CIRCLES] });
    const { map } = handle;
    let resolve;
    map.later = () =>
      new Promise((done) => {
        resolve = done;
      });

    ask(handle.cid, "getZoom");
    map.loadStyle();
    dispatched.length = 0;

    ask(handle.cid, "later");
    ask(handle.cid, "getCenter");
    // A style given by URL waits for its JSON, and the work after it with it.
    invoke(handle.cid, "setStyle", ["https://tiles.test/night.json"]);
    ask(handle.cid, "getZoom");

    handle.wrapper.remove();
    await settle();
    resolve(42);
    await settle();

    // Only the getCenter that ran before the style change answered.
    assert.deepEqual(answers(), [{ result: [0, 0] }]);
    assert.deepEqual(logged.warnings, []);
  });
});
