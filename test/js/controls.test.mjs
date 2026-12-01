// Unit tests for the events of HoloMap.Control.Geolocate and
// HoloMap.Control.Fullscreen in lib/holo_map/js/runtime.mjs, and for
// HoloMap.API.trigger_geolocate/1, against the fake maplibre-gl (see
// support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  dispatched,
  geolocationPosition,
  geolocationPositionError,
  invoke,
  logged,
  maplibre,
  mountMap,
  nextFrame,
  nextTask,
  settle,
  unmountAll,
} from "./support/harness.mjs";

const SANTIAGO = {
  longitude: -70.69,
  latitude: 19.45,
  accuracy: 25,
  altitude: 180,
  altitudeAccuracy: 10,
  heading: null,
  speed: 0,
};

const TIMESTAMP = 1700000000000;

const handler = (action) => ({ action, target: "page", params: {} });

// What the runtime sends for SANTIAGO: GeolocationCoordinates' fields, in
// snake case.
const LOCATED = {
  coords: {
    longitude: -70.69,
    latitude: 19.45,
    accuracy: 25,
    altitude: 180,
    altitude_accuracy: 10,
    heading: null,
    speed: 0,
  },
  timestamp: TIMESTAMP,
};

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;
  maplibre.eventData.ownOnly = false;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

const geolocateDef = (events, spec = {}, position = "top-right") => ({
  kind: "control",
  key: `control:geolocate:${position}`,
  spec: { control: "geolocate", position, ...spec },
  events,
});

const fullscreenDef = (events) => ({
  kind: "control",
  key: "control:fullscreen:top-right",
  spec: { control: "fullscreen", position: "top-right" },
  events,
});

// A map with `defs`, its style loaded and its geolocate controls set up.
async function mapWith(defs) {
  const handle = mountMap({ defs });
  handle.map.loadStyle();
  await nextTask();
  return handle;
}

// The geolocate control on the map, the last added.
const geolocateOn = (map) =>
  map.controls.map(({ control }) => control).findLast((control) => control.trigger);

const position = (coords = SANTIAGO) => geolocationPosition({ coords, timestamp: TIMESTAMP });

const actions = () => dispatched.map(([action]) => action);

describe("geolocate control events", () => {
  // MapLibre GL JS 6.19.0 builds the events with the position's fields, and
  // 6.20.0 without them (see the fake's eventData), so both are played.
  for (const [version, ownOnly] of [
    ["6.19.0", false],
    ["6.20.0", true],
  ]) {
    test(`on_geolocate receives the position as coords and timestamp, as built by ${version}`, async () => {
      maplibre.eventData.ownOnly = ownOnly;
      const handle = await mapWith([geolocateDef({ geolocate: handler("located") })]);
      const control = geolocateOn(handle.map);

      control.trigger();
      control.answer(position());

      assert.deepEqual(dispatched, [["located", "page", LOCATED]]);
    });

    test(`on_error receives the error's code and message, as built by ${version}`, async () => {
      maplibre.eventData.ownOnly = ownOnly;
      const handle = await mapWith([geolocateDef({ error: handler("failed") })]);
      const control = geolocateOn(handle.map);

      control.trigger();
      control.fail(geolocationPositionError(1, "User denied Geolocation"));

      assert.deepEqual(dispatched, [
        ["failed", "page", { code: 1, message: "User denied Geolocation" }],
      ]);
    });

    test(`on_out_of_max_bounds receives the position outside them, as built by ${version}`, async () => {
      maplibre.eventData.ownOnly = ownOnly;
      const handle = await mapWith([geolocateDef({ outofmaxbounds: handler("outside") })]);
      handle.map.setMaxBounds([-85, 10, -60, 27]);
      const control = geolocateOn(handle.map);

      control.trigger();
      control.answer(position({ longitude: 2.35, latitude: 48.85, accuracy: 10 }));

      assert.deepEqual(dispatched, [
        [
          "outside",
          "page",
          {
            coords: {
              longitude: 2.35,
              latitude: 48.85,
              accuracy: 10,
              altitude: null,
              altitude_accuracy: null,
              heading: null,
              speed: null,
            },
            timestamp: TIMESTAMP,
          },
        ],
      ]);
    });
  }

  test("a position MapLibre handed over in its event is read from the event", async () => {
    const handle = await mapWith([geolocateDef({ geolocate: handler("located") })]);
    const control = geolocateOn(handle.map);

    // As a plugin, or a later MapLibre, fires the event with its data.
    control.fire("geolocate", {
      type: "geolocate",
      coords: { longitude: 1, latitude: 2, accuracy: 3 },
      timestamp: 4,
    });

    assert.deepEqual(dispatched, [
      [
        "located",
        "page",
        {
          coords: {
            longitude: 1,
            latitude: 2,
            accuracy: 3,
            altitude: null,
            altitude_accuracy: null,
            heading: null,
            speed: null,
          },
          timestamp: 4,
        },
      ],
    ]);
  });

  test("tracking the user reports its start, end, focus and lost focus, with no payload", async () => {
    const events = {
      trackuserlocationstart: handler("tracking"),
      trackuserlocationend: handler("stopped"),
      userlocationfocus: handler("focused"),
      userlocationlostfocus: handler("unfocused"),
    };
    const handle = await mapWith([geolocateDef(events, { trackUserLocation: true })]);
    const control = geolocateOn(handle.map);

    control.trigger();
    control.answer(position());
    // The user drags the map away.
    handle.map.jumpTo({ center: [10, 10] });
    control.trigger();
    control.trigger();

    assert.deepEqual(dispatched, [
      ["tracking", "page", {}],
      ["stopped", "page", {}],
      ["unfocused", "page", {}],
      ["tracking", "page", {}],
      ["focused", "page", {}],
      ["stopped", "page", {}],
    ]);
  });

  test("static params are merged under the payload", async () => {
    const located = { action: "located", target: "sidebar", params: { source: "gps", timestamp: 0 } };
    const handle = await mapWith([geolocateDef({ geolocate: located })]);
    const control = geolocateOn(handle.map);

    control.trigger();
    control.answer(position());

    assert.deepEqual(dispatched, [["located", "sidebar", { source: "gps", ...LOCATED }]]);
  });

  test("listeners move to the control a prop change puts in place", async () => {
    const handle = await mapWith([geolocateDef({ geolocate: handler("located") })]);
    const before = geolocateOn(handle.map);

    handle.setSpec("control:geolocate:top-right", {
      control: "geolocate",
      position: "top-right",
      trackUserLocation: true,
    });
    await settle();
    await nextTask();

    const after = geolocateOn(handle.map);
    assert.notEqual(after, before);
    assert.equal(before.listenerCount("geolocate"), 0);
    assert.equal(after.listenerCount("geolocate"), 1);

    after.trigger();
    after.answer(position());

    assert.deepEqual(actions(), ["located"]);
  });

  test("a change to the handlers alone rebinds them on the same control", async () => {
    const handle = await mapWith([geolocateDef({ geolocate: handler("located") })]);
    const control = geolocateOn(handle.map);
    handle.map.calls.length = 0;

    handle
      .def("control:geolocate:top-right")
      .setAttribute("data-hm-events", JSON.stringify({ geolocate: handler("found") }));
    await settle();

    assert.equal(geolocateOn(handle.map), control);
    assert.deepEqual(handle.map.callsTo("removeControl"), []);
    assert.equal(control.listenerCount("geolocate"), 1);

    control.trigger();
    control.answer(position());

    assert.deepEqual(actions(), ["found"]);
  });

  test("a handler taken away detaches its listener", async () => {
    const events = { geolocate: handler("located"), error: handler("failed") };
    const handle = await mapWith([geolocateDef(events)]);
    const control = geolocateOn(handle.map);

    handle
      .def("control:geolocate:top-right")
      .setAttribute("data-hm-events", JSON.stringify({ error: handler("failed") }));
    await settle();

    assert.equal(control.listenerCount("geolocate"), 0);
    assert.equal(control.listenerCount("error"), 1);
  });

  test("a removed control's listeners are detached", async () => {
    const handle = await mapWith([geolocateDef({ geolocate: handler("located") })]);
    const control = geolocateOn(handle.map);

    handle.remove("control:geolocate:top-right");
    await settle();

    assert.equal(control.listenerCount("geolocate"), 0);
  });

  test("an answer arriving after the map has gone is not dispatched", async () => {
    const handle = await mapWith([geolocateDef({ geolocate: handler("located") })]);
    const control = geolocateOn(handle.map);
    control.trigger();

    handle.wrapper.remove();
    await settle();
    control.fire("geolocate", { type: "geolocate", coords: SANTIAGO, timestamp: TIMESTAMP });

    assert.deepEqual(dispatched, []);
  });
});

describe("fullscreen control events", () => {
  test("on_enter and on_exit report the change, with no payload", async () => {
    const events = { fullscreenstart: handler("entered"), fullscreenend: handler("left") };
    const handle = await mapWith([fullscreenDef(events)]);
    const [control] = handle.map.controlsIn("top-right");

    control.toggle();
    control.toggle();

    assert.deepEqual(dispatched, [
      ["entered", "page", {}],
      ["left", "page", {}],
    ]);
  });
});

// HoloMap.Control.Fullscreen's container names an element by its id, which
// the runtime hands MapLibre as the element.
describe("fullscreen control options", () => {
  const fullscreen = (spec) => ({
    kind: "control",
    key: "control:fullscreen:top-right",
    spec: { control: "fullscreen", position: "top-right", ...spec },
  });

  test("makes the element container names fullscreen, pseudo or not", () => {
    const dashboard = document.createElement("div");
    dashboard.id = "dashboard";
    document.body.appendChild(dashboard);

    try {
      const handle = mountMap({ defs: [fullscreen({ container: "dashboard", pseudo: true })] });
      const [control] = handle.map.controlsIn("top-right");

      assert.equal(control.container, dashboard);
      assert.equal(control.pseudo, true);
      assert.deepEqual(logged.warnings, []);
    } finally {
      dashboard.remove();
    }
  });

  test("makes the map fullscreen for a container no element has, warning once", async () => {
    const handle = mountMap({ defs: [fullscreen({ container: "missing" })] });
    const [control] = handle.map.controlsIn("top-right");

    assert.equal(control.container, handle.map.getContainer());
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /fullscreen control of the map "map\d+"/);
    assert.match(logged.warnings[0], /no element with the id "missing"/);
    assert.match(logged.warnings[0], /makes the map's own container fullscreen/);

    // Built again for another prop, it warns no more.
    handle.setSpec(
      "control:fullscreen:top-right",
      { control: "fullscreen", position: "top-right", container: "missing", pseudo: true },
    );
    await settle();
    assert.equal(logged.warnings.length, 1);
  });
});

describe("navigation and logo controls", () => {
  test("hand MapLibre visualizeRoll and compact", () => {
    const handle = mountMap({
      defs: [
        {
          kind: "control",
          key: "control:navigation:top-right",
          spec: { control: "navigation", position: "top-right", visualizeRoll: false },
        },
        {
          kind: "control",
          key: "control:logo:bottom-left",
          spec: { control: "logo", position: "bottom-left", compact: true },
        },
      ],
    });
    const [navigation] = handle.map.controlsIn("top-right");
    const [logo] = handle.map.controlsIn("bottom-left");

    assert.ok(navigation instanceof maplibre.NavigationControl);
    assert.deepEqual(navigation.options, { visualizeRoll: false });
    assert.ok(logo instanceof maplibre.LogoControl);
    assert.deepEqual(logo.options, { compact: true });
  });

  test("a map built with maplibreLogo shows MapLibre's logo in logoPosition", () => {
    const handle = mountMap({
      spec: { style: "https://tiles.test/style.json", maplibreLogo: true, logoPosition: "top-left" },
    });
    const [logo] = handle.map.controlsIn("top-left");

    assert.ok(logo instanceof maplibre.LogoControl);
    assert.equal(handle.map.options.maplibreLogo, true);
  });
});

describe("trigger_geolocate", () => {
  test("triggers the map's geolocate control, once the style has loaded", async () => {
    const handle = mountMap({ defs: [geolocateDef({})] });
    await nextTask();
    const control = geolocateOn(handle.map);

    invoke(handle.cid, "triggerGeolocate");
    assert.equal(control.request, null);

    handle.map.loadStyle();

    assert.notEqual(control.request, null);
    assert.deepEqual(logged.warnings, []);
  });

  test("waits for a control MapLibre has not finished setting up", async () => {
    const handle = mountMap({ defs: [geolocateDef({})] });
    handle.map.loadStyle();
    const control = geolocateOn(handle.map);

    invoke(handle.cid, "triggerGeolocate");
    assert.equal(control.request, null);

    await nextTask();
    nextFrame();

    assert.notEqual(control.request, null);
    assert.deepEqual(logged.warnings, []);
  });

  test("gives up with a warning on a control that is never set up", async () => {
    const handle = mountMap({ defs: [geolocateDef({})] });
    handle.map.loadStyle();
    const control = geolocateOn(handle.map);
    control.trigger = () => false;

    invoke(handle.cid, "triggerGeolocate");

    for (let frame = 0; frame < 60; frame += 1) {
      nextFrame();
    }

    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /geolocate control .* "map\d+" .* not set up/);
  });

  test("warns, and does nothing, on a map with no geolocate control", async () => {
    const handle = await mapWith([fullscreenDef({})]);

    invoke(handle.cid, "triggerGeolocate");

    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /no HoloMap\.Control\.Geolocate/);
  });

  test("triggers the first declared of several, and warns once that it did", async () => {
    const handle = await mapWith([
      geolocateDef({}, {}, "bottom-left"),
      geolocateDef({}, {}, "top-left"),
    ]);
    const [first] = handle.map.controlsIn("bottom-left");
    const [second] = handle.map.controlsIn("top-left");

    invoke(handle.cid, "triggerGeolocate");
    first.request = null;
    invoke(handle.cid, "triggerGeolocate");

    assert.notEqual(first.request, null);
    assert.equal(second.request, null);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /2 geolocate controls/);
    assert.match(logged.warnings[0], /bottom-left/);
  });
});
