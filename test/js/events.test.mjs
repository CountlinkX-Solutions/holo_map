// Unit tests for the rate limits a handler can carry (`throttle` and
// `debounce`) in lib/holo_map/js/runtime.mjs, against the fake maplibre-gl
// (see support/). Time is node:test's mocked setTimeout.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { dispatched, logged, mountMap, nextTask, settle, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";

afterEach(() => {
  mock.timers.reset();
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

const handler = (action, limit = {}) => ({ action, target: "page", params: {}, ...limit });

// A map hearing `events`, its style loaded.
function mapHearing(events, defs = []) {
  const handle = mountMap({ spec: { style: STYLE }, events, defs });
  handle.map.loadStyle();
  dispatched.length = 0;
  return handle;
}

// A pointer at `x` pixels across the map, as MapLibre's mouse events carry it.
const pointerAt = (x) => ({ point: { x, y: 0 }, lngLat: { lng: x, lat: 0 } });

// The `point` each dispatched action carried, which tells the events apart.
const points = (action) =>
  dispatched.filter(([name]) => name === action).map(([, , params]) => params.point[0]);

describe("throttle", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));

  test("dispatches the first event at once and the last of an interval at its end", () => {
    const { map } = mapHearing({ mousemove: handler("pointer", { throttle: 100 }) });

    [1, 2, 3, 4, 5].forEach((x) => map.fire("mousemove", pointerAt(x)));
    assert.deepEqual(points("pointer"), [1]);

    mock.timers.tick(99);
    assert.deepEqual(points("pointer"), [1]);

    mock.timers.tick(1);
    assert.deepEqual(points("pointer"), [1, 5]);

    // Nothing came in the next interval, so nothing more goes.
    mock.timers.tick(100);
    assert.deepEqual(points("pointer"), [1, 5]);

    // Once an interval has passed with nothing, the next event goes at once.
    map.fire("mousemove", pointerAt(6));
    assert.deepEqual(points("pointer"), [1, 5, 6]);
  });

  test("dispatches at most once per interval while events keep coming, and the last one", () => {
    const { map } = mapHearing({ mousemove: handler("pointer", { throttle: 100 }) });

    // One event every 10 ms for 350 ms.
    for (let x = 0; x <= 35; x += 1) {
      map.fire("mousemove", pointerAt(x));
      mock.timers.tick(10);
    }

    mock.timers.tick(100);

    // At 0, 100, 200 and 300 ms, each with the latest event, and the last.
    assert.deepEqual(points("pointer"), [0, 9, 19, 29, 35]);
  });

  test("of zero dispatches every event", () => {
    const { map } = mapHearing({ mousemove: handler("pointer", { throttle: 0 }) });

    [1, 2, 3].forEach((x) => map.fire("mousemove", pointerAt(x)));

    assert.deepEqual(points("pointer"), [1, 2, 3]);
  });

  test("leaves a move the runtime made out, so it neither goes nor starts an interval", () => {
    const { map } = mapHearing({ move: handler("moving", { throttle: 100 }) });

    map.fire("move", { holoMapReconciled: true });
    map.fire("move", {});
    mock.timers.tick(100);

    assert.equal(dispatched.length, 1);
  });

  test("reads a layer event's features when it comes, not when it goes", () => {
    const layer = {
      kind: "layer",
      key: "parcels",
      spec: { type: "fill", source: "parcels" },
      events: { mousemove: handler("hovered", { throttle: 100 }) },
    };
    const source = { kind: "source", key: "parcels", spec: { type: "geojson", data: {} } };
    const { map } = mapHearing({}, [source, layer]);
    const feature = (id) => ({ id, properties: {}, geometry: null });

    map.fire("mousemove", { ...pointerAt(1), features: [feature(1)] }, "parcels");
    map.fire("mousemove", { ...pointerAt(2), features: [feature(2)] }, "parcels");
    mock.timers.tick(100);

    assert.deepEqual(
      dispatched.map(([, , params]) => params.features.map(({ id }) => id)),
      [[1], [2]],
    );
  });

  test("drops what an interval held once the handler is taken away", async () => {
    const handle = mapHearing({ mousemove: handler("pointer", { throttle: 100 }) });

    handle.map.fire("mousemove", pointerAt(1));
    handle.map.fire("mousemove", pointerAt(2));
    handle.def("map").setAttribute("data-hm-events", "{}");
    await settle();
    mock.timers.tick(100);

    assert.deepEqual(points("pointer"), [1]);
  });

  test("drops what an interval held once the map is gone", () => {
    const handle = mapHearing({ mousemove: handler("pointer", { throttle: 100 }) });

    handle.map.fire("mousemove", pointerAt(1));
    handle.map.fire("mousemove", pointerAt(2));
    handle.unmount();
    mock.timers.tick(100);

    assert.deepEqual(points("pointer"), [1]);
  });

  test("limits a marker's drag, and the last position still arrives", () => {
    const marker = {
      kind: "marker",
      key: "pin",
      spec: { lngLat: [0, 0], draggable: true },
      events: { drag: handler("dragging", { throttle: 100 }) },
    };
    const { map } = mapHearing({}, [marker]);
    const pin = Array.from(map.markers)[0];

    [1, 2, 3].forEach((lng) => {
      pin.setLngLat([lng, 0]);
      pin.fire("drag");
    });
    mock.timers.tick(100);

    assert.deepEqual(
      dispatched.map(([, , params]) => params.lng_lat),
      [
        [1, 0],
        [3, 0],
      ],
    );
  });
});

describe("debounce", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));

  test("dispatches the last event once events have stopped for the interval", () => {
    const { map } = mapHearing({ mousemove: handler("pointer", { debounce: 250 }) });

    for (let x = 1; x <= 5; x += 1) {
      map.fire("mousemove", pointerAt(x));
      mock.timers.tick(100);
    }

    assert.deepEqual(points("pointer"), []);

    mock.timers.tick(149);
    assert.deepEqual(points("pointer"), []);

    mock.timers.tick(1);
    assert.deepEqual(points("pointer"), [5]);
  });

  test("of zero dispatches every event", () => {
    const { map } = mapHearing({ mousemove: handler("pointer", { debounce: 0 }) });

    [1, 2].forEach((x) => map.fire("mousemove", pointerAt(x)));

    assert.deepEqual(points("pointer"), [1, 2]);
  });
});

describe("a click with a rate limit", () => {
  test("still waits for the click to finish propagating", async () => {
    const { map } = mapHearing({ click: handler("clicked", { throttle: 100 }) });

    map.fire("click", pointerAt(1));
    assert.deepEqual(dispatched, []);

    await nextTask();
    assert.deepEqual(points("clicked"), [1]);
  });
});

// The camera every map event carries, for the fake's default camera.
const CAMERA = {
  center: [0, 0],
  zoom: 0,
  bearing: 0,
  pitch: 0,
};

// The payload `action` was dispatched with, less its camera.
function heard(action) {
  return dispatched
    .filter(([name]) => name === action)
    .map(([, , params]) => {
      const { center, zoom, bearing, pitch, bounds, ...rest } = params;
      assert.deepEqual({ center, zoom, bearing, pitch }, CAMERA, `${action} carries the camera`);
      assert.equal(bounds.length, 2, `${action} carries the bounds`);
      return rest;
    });
}

describe("source and style loading", () => {
  // As MapLibre fires them for a GeoJSON source: the source's own fields,
  // merged in as the event bubbles up (Style#addSource in
  // src/style/style.ts), and the event's: a tile and its coordinates for a
  // tile, or a sourceDataType (MapSourceDataEvent in src/ui/events.ts).
  const sourceEvent = (fields) => ({
    dataType: "source",
    sourceId: "parcels",
    isSourceLoaded: false,
    source: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
    tile: { state: "loaded" },
    coord: { canonical: { z: 3, x: 1, y: 2 } },
    ...fields,
  });

  test("on_source_data carries the source, whether it has loaded, and what changed", () => {
    const { map } = mapHearing({ sourcedata: handler("progress") });

    map.fire("sourcedata", sourceEvent({ sourceDataType: "metadata" }));
    map.fire("sourcedata", sourceEvent({}));
    map.fire("sourcedata", sourceEvent({ isSourceLoaded: true, sourceDataType: "idle" }));

    assert.deepEqual(heard("progress"), [
      {
        data_type: "source",
        source_id: "parcels",
        is_source_loaded: false,
        source_data_type: "metadata",
      },
      { data_type: "source", source_id: "parcels", is_source_loaded: false, source_data_type: null },
      { data_type: "source", source_id: "parcels", is_source_loaded: true, source_data_type: "idle" },
    ]);
  });

  test("the loading and abort events carry the same, with no tile, source or data", () => {
    const { map } = mapHearing({
      sourcedataloading: handler("loading"),
      sourcedataabort: handler("aborted"),
      dataloading: handler("anything_loading"),
      dataabort: handler("anything_aborted"),
    });
    const expected = {
      data_type: "source",
      source_id: "parcels",
      is_source_loaded: false,
      source_data_type: null,
    };

    ["sourcedataloading", "sourcedataabort", "dataloading", "dataabort"].forEach((type) =>
      map.fire(type, sourceEvent({})),
    );

    ["loading", "aborted", "anything_loading", "anything_aborted"].forEach((action) =>
      assert.deepEqual(heard(action), [expected], action),
    );
  });

  test("on_data and on_style_data tell the style's data from a source's", () => {
    const { map } = mapHearing({ data: handler("data"), styledata: handler("style") });

    map.fire("data", { dataType: "style" });
    map.fire("data", sourceEvent({ isSourceLoaded: true }));
    map.fire("styledata", { dataType: "style" });

    assert.deepEqual(heard("data"), [
      { data_type: "style" },
      { data_type: "source", source_id: "parcels", is_source_loaded: true, source_data_type: null },
    ]);
    assert.deepEqual(heard("style"), [{ data_type: "style" }]);
  });
});

describe("robustness events", () => {
  test("on_style_image_missing carries the id of the image", () => {
    const { map } = mapHearing({ styleimagemissing: handler("missing") });

    map.fire("styleimagemissing", { id: "harbour-15" });

    assert.deepEqual(heard("missing"), [{ id: "harbour-15" }]);
  });

  test("on_webgl_context_lost and on_webgl_context_restored carry the camera", () => {
    const { map } = mapHearing({
      webglcontextlost: handler("lost"),
      webglcontextrestored: handler("restored"),
    });

    // MapContextEvent in src/ui/events.ts: the browser's event, which stays
    // in the browser.
    map.fire("webglcontextlost", { originalEvent: { type: "webglcontextlost" } });
    map.fire("webglcontextrestored", { originalEvent: { type: "webglcontextrestored" } });

    assert.deepEqual(heard("lost"), [{}]);
    assert.deepEqual(heard("restored"), [{}]);
  });

  test("on_cooperative_gesture_prevented carries the gesture", () => {
    const { map } = mapHearing({ cooperativegestureprevented: handler("prevented") });

    map.fire("cooperativegestureprevented", { gestureType: "wheel_zoom", originalEvent: {} });
    map.fire("cooperativegestureprevented", { gestureType: "touch_pan", originalEvent: {} });

    assert.deepEqual(heard("prevented"), [
      { gesture_type: "wheel_zoom" },
      { gesture_type: "touch_pan" },
    ]);
  });

  // MapTerrainEvent carries the options setTerrain was given, or null
  // (setTerrain in src/ui/map.ts).
  test("on_terrain carries the terrain put in place, or nil", () => {
    const { map } = mapHearing({ terrain: handler("terrain") });

    map.fire("terrain", { terrain: { source: "dem", exaggeration: 1.5 } });
    map.fire("terrain", { terrain: { source: "dem" } });
    map.fire("terrain", { terrain: null });

    assert.deepEqual(heard("terrain"), [
      { terrain: { source: "dem", exaggeration: 1.5 } },
      { terrain: { source: "dem", exaggeration: 1 } },
      { terrain: null },
    ]);
  });

  // As on_projection_transition reports the projection prop's: the payload
  // is the terrain the props declare, so writing it back changes nothing.
  test("on_terrain reports the terrain a HoloMap.Terrain puts in place", async () => {
    const dem = { kind: "source", key: "dem", spec: { type: "raster-dem", url: "dem.json" } };
    const terrain = { kind: "terrain", key: "terrain", spec: { source: "dem", exaggeration: 2 } };
    const handle = mapHearing({ terrain: handler("terrain") }, [dem, terrain]);

    handle.setSpec("terrain", { source: "dem", exaggeration: 3 }, "terrain");
    await settle();

    assert.deepEqual(handle.map.getTerrain(), { source: "dem", exaggeration: 3 });
    assert.deepEqual(heard("terrain"), [{ terrain: { source: "dem", exaggeration: 3 } }]);
  });

  test("on_resize carries the camera", () => {
    const { map } = mapHearing({ resize: handler("resized") });

    map.fire("resize", {});

    assert.deepEqual(heard("resized"), [{}]);
  });
});

describe("gesture events", () => {
  test("touch events carry where the touch is, as mouse events do", () => {
    const events = {
      touchstart: handler("touch"),
      touchmove: handler("touch"),
      touchend: handler("touch"),
      touchcancel: handler("touch"),
      mousedown: handler("mouse"),
      mouseup: handler("mouse"),
      mouseover: handler("mouse"),
      mouseout: handler("mouse"),
    };
    const { map } = mapHearing(events);

    ["touchstart", "touchmove", "touchend", "touchcancel"].forEach((type, x) =>
      map.fire(type, { ...pointerAt(x), points: [], lngLats: [], originalEvent: {} }),
    );
    ["mousedown", "mouseup", "mouseover", "mouseout"].forEach((type, x) =>
      map.fire(type, { ...pointerAt(x), originalEvent: {} }),
    );

    const at = (x) => ({ lng_lat: [x, 0], point: [x, 0] });
    assert.deepEqual(heard("touch"), [at(0), at(1), at(2), at(3)]);
    assert.deepEqual(heard("mouse"), [at(0), at(1), at(2), at(3)]);
  });

  test("the camera's start and end events, the box zoom and the wheel carry the camera", () => {
    const names = [
      "dragstart",
      "dragend",
      "zoomstart",
      "rotatestart",
      "pitchstart",
      "rollstart",
      "rollend",
      "boxzoomstart",
      "boxzoomend",
      "boxzoomcancel",
      "wheel",
    ];
    const events = Object.fromEntries(names.map((name) => [name, handler(name)]));
    const { map } = mapHearing(events);

    names.forEach((name) => map.fire(name, { originalEvent: {} }));

    names.forEach((name) => assert.deepEqual(heard(name), [{}], name));
  });

  test("a jump the runtime makes for a camera prop reports none of the move's events", async () => {
    const names = ["movestart", "move", "zoomstart", "zoom", "zoomend", "moveend"];
    const events = Object.fromEntries(names.map((name) => [name, handler(name, { throttle: 0 })]));
    const handle = mapHearing(events);

    handle.setSpec("map", { style: STYLE, zoom: 4 });
    await settle();
    assert.equal(handle.map.getZoom(), 4);
    assert.deepEqual(dispatched, []);

    // The user's own zoom is reported.
    handle.map.jumpTo({ zoom: 5 });
    assert.deepEqual(
      dispatched.map(([name]) => name),
      names,
    );
  });
});

describe("layer events", () => {
  test("on_mouse_over, on_mouse_out and on_touch_cancel carry the layer's payload", () => {
    const layer = {
      kind: "layer",
      key: "parcels",
      spec: { type: "fill", source: "parcels" },
      events: {
        mouseover: handler("over"),
        mouseout: handler("out"),
        touchcancel: handler("cancelled"),
      },
    };
    const source = { kind: "source", key: "parcels", spec: { type: "geojson", data: {} } };
    const { map } = mapHearing({}, [source, layer]);
    const feature = { id: 7, source: "parcels", properties: { name: "Lot 7" }, geometry: null };

    map.fire("mouseover", { ...pointerAt(1), features: [feature] }, "parcels");
    // MapLibre's mouseout, as its mouseleave, carries no features.
    map.fire("mouseout", { ...pointerAt(2) }, "parcels");
    map.fire("touchcancel", { ...pointerAt(3), features: [feature] }, "parcels");

    const payload = (x, features) => ({ layer: "parcels", lng_lat: [x, 0], point: [x, 0], features });
    const lot = {
      id: 7,
      source: "parcels",
      source_layer: null,
      properties: { name: "Lot 7" },
      geometry: null,
    };

    assert.deepEqual(
      dispatched.map(([name, , params]) => [name, params]),
      [
        ["over", payload(1, [lot])],
        ["out", payload(2, [])],
        ["cancelled", payload(3, [lot])],
      ],
    );
  });
});

// Hologram morphs the page it leaves into the one it shows, patching the
// map's container into an element of the next page, which stays in the
// document under another id. Until the runtime notices and disposes of the
// map, MapLibre can go on firing, as a source does that the patched
// definitions take away, and Hologram would run the action on the next page.
describe("a map whose container the next page took over", () => {
  test("dispatches none of its events, though the container is still in the document", () => {
    const handle = mapHearing({
      sourcedata: handler("progress"),
      click: handler("clicked"),
    });

    handle.container.id = "hm--markers";
    handle.map.fire("sourcedata", { dataType: "source", sourceId: "ports", isSourceLoaded: true });

    assert.equal(handle.container.isConnected, true);
    assert.deepEqual(dispatched, []);
  });
});
