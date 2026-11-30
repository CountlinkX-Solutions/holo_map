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
