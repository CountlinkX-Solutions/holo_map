// Unit tests for lib/holo_map/js/runtime.mjs, the reconciler between
// HoloMap's definition elements and a MapLibre map.
//
// They run under `node --test` against a fake maplibre-gl and a small DOM
// (see support/), with no browser and no network. Each test renders a map's
// definitions, lets the runtime reconcile them, and asserts on what the fake
// map was asked to do and what it now holds. Definitions change the way
// Hologram changes them, through attributes, so updates travel through the
// runtime's own MutationObserver.

import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";

import {
  dispatched,
  invoke,
  logged,
  maplibre,
  mountMap,
  nextFrame,
  nextTask,
  pendingFrames,
  runtime,
  settle,
  unmountAll,
} from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";

const point = (name, coordinates) => ({
  type: "Feature",
  properties: { name },
  geometry: { type: "Point", coordinates },
});

const POINTS = {
  type: "FeatureCollection",
  features: [point("Santo Domingo", [-69.9, 18.5])],
};

const MORE_POINTS = {
  type: "FeatureCollection",
  features: [...POINTS.features, point("Santiago", [-70.7, 19.5])],
};

const SOURCE = { kind: "source", key: "cities", spec: { type: "geojson", data: POINTS } };

const CIRCLES = {
  kind: "layer",
  key: "cities-circles",
  spec: {
    type: "circle",
    source: "cities",
    paint: { "circle-radius": 4, "circle-opacity": 0.5 },
  },
};

const LABELS = {
  kind: "layer",
  key: "cities-labels",
  spec: { type: "symbol", source: "cities", layout: { "text-field": ["get", "name"] } },
};

// A map with one GeoJSON source and two layers on it, its style loaded and
// its call log cleared, so a test sees only what its own change caused.
function loadedCitiesMap(extra = []) {
  const handle = mountMap({ defs: [SOURCE, CIRCLES, LABELS, ...extra] });
  handle.map.loadStyle();
  handle.map.calls.length = 0;
  return handle;
}

// The calls among `names`, as [name, id] pairs, in the order they were made.
// addLayer receives a whole layer, so its id is read from it.
function sequence(map, names) {
  return map.calls
    .filter(([name]) => names.includes(name))
    .map(([name, target]) => [name, typeof target === "string" ? target : target.id]);
}

const DRAG_EVENTS = ["dragstart", "drag", "dragend"];

const MARKER_EVENTS = {
  click: { action: "picked", target: "page" },
  dragstart: { action: "drag_started", target: "page" },
  drag: { action: "dragged", target: "page" },
  dragend: { action: "dropped", target: "page" },
};

// Clicks `element` the way the user does, and waits for the task after the
// click, which is where the runtime reports a click on a marker.
async function userClick(element) {
  await element.dispatchUserEvent({ type: "click" });
  await nextTask();
}

// Clicks a marker and plays a drag on it, each the way MapLibre reports it: a
// DOM click on the marker's element, drag events on the marker itself.
async function clickAndDrag(marker) {
  await userClick(marker.getElement());
  DRAG_EVENTS.forEach((name) => marker.fire(name));
}

// A popup whose opening and closing are reported.
const INFO = {
  kind: "popup",
  key: "info",
  spec: { lngLat: [0, 0], html: "<p>One</p>" },
  events: {
    open: { action: "shown", target: "page" },
    close: { action: "closed", target: "page" },
  },
};

// The runtime's listeners still attached to a marker: on its element and on
// the marker as an emitter.
function markerListeners(marker) {
  const element = marker.getElement().listeners.filter(({ name }) => name === "click").length;
  const emitter = DRAG_EVENTS.reduce((count, name) => count + marker.listenerCount(name), 0);

  return element + emitter;
}

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  // runtime.mjs catches whatever a definition throws and logs it, so a test
  // whose work failed would otherwise pass on what it never checked.
  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

describe("boot", () => {
  test("constructs MapLibre from the map definition", () => {
    const { map, container } = mountMap({
      spec: { style: STYLE, center: [-69.9, 18.5], zoom: 6 },
    });

    assert.deepEqual(map.options, { style: STYLE, center: [-69.9, 18.5], zoom: 6, container });
  });

  // No map in this file names a worker URL, so the first one to boot sets the
  // default for the page. test/js/worker.test.mjs covers a URL the map names.
  test("points MapLibre at the default worker URL, versioned by the MapLibre that loaded", () => {
    mountMap();

    assert.equal(maplibre.workerUrl, "/assets/maplibre-gl-worker.mjs?v=6.19.0");
  });

  test("makes the live map reachable through instance/1", () => {
    const { cid, map } = mountMap();

    assert.equal(runtime.instance(cid), map);
  });

  // Boot waits for what it needs a frame at a time, but not forever.
  function runFrames(count) {
    for (let frame = 0; frame < count; frame += 1) {
      nextFrame();
    }
  }

  test("stops waiting for a container that never appears, with one warning", () => {
    const maps = maplibre.maps.length;

    runtime.boot("absent");
    runFrames(30);

    assert.deepEqual(logged.warnings, []);
    assert.equal(pendingFrames(), 1);

    runFrames(100);

    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /"absent"/);
    assert.match(logged.warnings[0], /#hm--absent/);
    assert.equal(pendingFrames(), 0);
    assert.equal(maplibre.maps.length, maps);
  });

  test("builds the map only once its definition names it, with its options", () => {
    const handle = mountMap({ boot: false });
    const element = handle.def("map", "map");

    // Mid-morph, the definition still belongs to the outgoing page's map.
    element.setAttribute("data-hm-map", "outgoing");
    handle.boot();
    runFrames(3);

    assert.equal(handle.map, undefined);

    element.setAttribute("data-hm-map", handle.cid);
    nextFrame();

    assert.deepEqual(handle.map.options, { style: STYLE, container: handle.container });
  });

  test("stops waiting for a definition that never names the map, with one warning", () => {
    const handle = mountMap({ boot: false });
    handle.def("map", "map").setAttribute("data-hm-map", "outgoing");

    handle.boot();
    runFrames(100);

    assert.equal(handle.map, undefined);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /map definition/);
    assert.equal(pendingFrames(), 0);
  });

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

  const FAILED = { error: { action: "failed", target: "page", params: { map: "explorer" } } };

  test("reports a map MapLibre cannot build through on_error, throwing nothing", () => {
    const handle = mountMap({ boot: false, events: FAILED });

    assert.doesNotThrow(() => bootWithoutWebGL(handle));

    // With no map there is no camera to read, so the error comes alone.
    const { message } = new maplibre.GPUInitializationError({}, null);
    assert.deepEqual(dispatched, [["failed", "page", { map: "explorer", error: { message } }]]);
    assert.equal(handle.map, undefined);
    assert.equal(runtime.instance(handle.cid), null);
    assert.ok(!window.HoloMap.cids().includes(handle.cid));
    // MapLibre took out what it had put in the container.
    assert.equal(handle.container.children.length, 0);
    assert.equal(pendingFrames(), 0);
  });

  test("reports camera options MapLibre refuses the same way", () => {
    const handle = mountMap({
      boot: false,
      spec: { style: STYLE, minZoom: 12, maxZoom: 4 },
      events: FAILED,
    });

    assert.doesNotThrow(() => handle.boot());
    assert.deepEqual(dispatched, [
      [
        "failed",
        "page",
        { map: "explorer", error: { message: "maxZoom must be greater than or equal to minZoom" } },
      ],
    ]);
    assert.equal(runtime.instance(handle.cid), null);
  });

  test("does not build a map again on the container MapLibre failed on", () => {
    const handle = mountMap({ boot: false, events: FAILED });
    bootWithoutWebGL(handle);

    // Hologram runs the boot action again, with WebGL there or not.
    handle.boot();
    bootWithoutWebGL(handle);

    assert.equal(handle.map, undefined);
    assert.equal(dispatched.length, 1);
  });

  test("builds the map once the page patched the failed container away and back", async () => {
    const handle = mountMap({ boot: false, events: FAILED });
    bootWithoutWebGL(handle);

    handle.container.id = "page-header";
    handle.wrapper.appendChild(document.createElement("p"));
    await settle();

    handle.container.id = `hm--${handle.cid}`;
    handle.boot();

    assert.ok(handle.map);
    assert.equal(runtime.instance(handle.cid), handle.map);
  });

  test("logs a failure no on_error hears, and leaves the other maps on the page working", () => {
    const failing = mountMap({ boot: false });
    const working = mountMap({ boot: false, defs: [SOURCE, CIRCLES] });

    bootWithoutWebGL(failing);
    working.boot();
    working.map.loadStyle();

    assert.deepEqual(working.map.layerIds(), ["cities-circles"]);
    assert.deepEqual(window.HoloMap.cids(), [working.cid]);

    const errors = logged.errors.splice(0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], new RegExp(`\\[HoloMap:${failing.cid}\\]`));
    assert.match(errors[0], /WebGL2 is required to display this map/);
  });

  // Nothing is going to boot on the container MapLibre failed on, so a
  // HoloMap.API call for that map has nothing to wait for.
  test("drops at once a call for a map MapLibre could not build, naming the failure", () => {
    mock.timers.enable({ apis: ["setTimeout"] });

    try {
      const handle = mountMap({ boot: false, events: FAILED });
      bootWithoutWebGL(handle);

      invoke(handle.cid, "jumpTo", [{ zoom: 4 }]);

      assert.equal(logged.warnings.length, 1);
      assert.match(logged.warnings[0], new RegExp(`could not build the map "${handle.cid}"`));
      assert.match(logged.warnings[0], /WebGL2 is required to display this map/);
      assert.match(logged.warnings[0], /jumpTo\(\)/);

      // Nothing is held to be reported again later.
      mock.timers.tick(5000);
      assert.equal(logged.warnings.length, 1);
    } finally {
      mock.timers.reset();
    }
  });

  test("drops the calls held for a map once MapLibre fails to build it, naming the failure", () => {
    mock.timers.enable({ apis: ["setTimeout"] });

    try {
      const handle = mountMap({
        boot: false,
        spec: { style: STYLE, minZoom: 12, maxZoom: 4 },
        events: FAILED,
      });

      invoke(handle.cid, "jumpTo", [{ zoom: 4 }]);
      invoke(handle.cid, "setPitch", [30]);
      handle.boot();

      assert.equal(logged.warnings.length, 1);
      assert.match(logged.warnings[0], new RegExp(`could not build the map "${handle.cid}"`));
      assert.match(logged.warnings[0], /maxZoom must be greater than or equal to minZoom/);
      assert.match(logged.warnings[0], /jumpTo\(\), setPitch\(\)/);

      mock.timers.tick(5000);
      assert.equal(logged.warnings.length, 1);
    } finally {
      mock.timers.reset();
    }
  });

  // As for a map torn down with destroy/1, a page that renders the map again
  // runs its own `init` action before the map's boot.
  test("holds the calls for a map built once the page patched its failed container away and back", async () => {
    const handle = mountMap({ boot: false, events: FAILED });
    bootWithoutWebGL(handle);

    handle.container.id = "page-header";
    handle.wrapper.appendChild(document.createElement("p"));
    await settle();

    handle.container.id = `hm--${handle.cid}`;
    invoke(handle.cid, "jumpTo", [{ zoom: 4 }]);
    handle.boot();
    handle.map.loadStyle();

    assert.deepEqual(handle.map.callsTo("jumpTo"), [[{ zoom: 4 }, {}]]);
    assert.deepEqual(logged.warnings, []);
  });
});

describe("add", () => {
  test("queues sources and layers until the style loads, then adds them in template order", () => {
    const { map } = mountMap({ defs: [SOURCE, CIRCLES, LABELS] });

    assert.deepEqual(map.callsTo("addSource"), []);
    assert.deepEqual(map.callsTo("addLayer"), []);

    map.loadStyle();

    assert.deepEqual(sequence(map, ["addSource", "addLayer"]), [
      ["addSource", "cities"],
      ["addLayer", "cities-circles"],
      ["addLayer", "cities-labels"],
    ]);
    assert.deepEqual(map.callsTo("addSource"), [["cities", { type: "geojson", data: POINTS }]]);
    assert.deepEqual(
      map.callsTo("addLayer").map(([layer]) => layer),
      [
        { id: "cities-circles", ...CIRCLES.spec },
        { id: "cities-labels", ...LABELS.spec },
      ],
    );
    assert.deepEqual(map.layerIds(), ["cities-circles", "cities-labels"]);
  });

  test("adds markers and controls without waiting for the style", () => {
    const { map } = mountMap({
      defs: [
        { kind: "marker", key: "office", spec: { lngLat: [-69.9, 18.5], color: "#e11d48" } },
        {
          kind: "control",
          key: "nav",
          spec: { control: "navigation", position: "top-left", showCompass: false },
        },
      ],
    });

    const [marker] = map.markers;
    assert.equal(map.markers.size, 1);
    assert.deepEqual(marker.getLngLat(), { lng: -69.9, lat: 18.5 });
    assert.deepEqual(marker.options, { color: "#e11d48" });

    // Next to the attribution control every MapLibre map starts with.
    const [attribution, nav] = map.controls;
    assert.equal(map.controls.length, 2);
    assert.ok(attribution.control instanceof maplibre.AttributionControl);
    assert.ok(nav.control instanceof maplibre.NavigationControl);
    assert.equal(nav.position, "top-left");
    assert.deepEqual(nav.control.options, { showCompass: false });
  });

  // HoloMap.Control.Geolocate names show_user_heading in `deprecated`, since
  // MapLibre GL JS 6 has no showUserHeading option.
  test("warns once per map about a deprecated control prop, handing MapLibre none of it", async () => {
    const locate = {
      kind: "control",
      key: "locate",
      spec: {
        control: "geolocate",
        position: "top-right",
        trackUserLocation: true,
        deprecated: ["show_user_heading"],
      },
    };
    const handle = mountMap({ defs: [locate] });
    const geolocate = () =>
      handle.map.controls.find(({ control }) => control instanceof maplibre.GeolocateControl);

    assert.deepEqual(geolocate().control.options, { trackUserLocation: true });
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /the geolocate control's show_user_heading prop is deprecated/);
    assert.match(logged.warnings[0], /"map\d+"/);

    // An update replaces the control, which says nothing new.
    handle.setSpec("locate", { ...locate.spec, trackUserLocation: false });
    await settle();

    assert.deepEqual(geolocate().control.options, { trackUserLocation: false });
    assert.equal(logged.warnings.length, 1);

    // Another map warns for itself.
    mountMap({ defs: [locate] });
    assert.equal(logged.warnings.length, 2);
  });

  test("gives a marker a copy of its slot markup, or the default pin for a blank slot", () => {
    const { map, def } = mountMap({
      defs: [
        {
          kind: "marker",
          key: "hq",
          spec: { lngLat: [0, 0], className: "hq" },
          content: '<span class="badge">HQ</span>',
        },
        { kind: "marker", key: "plain", spec: { lngLat: [1, 1] }, content: "\n    " },
      ],
    });

    const [custom, plain] = map.markers;

    assert.equal(custom.options.element.innerHTML, '<span class="badge">HQ</span>');
    assert.equal(custom.options.element.className, "holo-map-marker hq");
    assert.notEqual(custom.options.element, def("hq").children[0]);
    assert.equal(plain.options.element, undefined);
  });

  test("opens a declared popup on the map", () => {
    const { map } = mountMap({
      defs: [
        {
          kind: "popup",
          key: "info",
          spec: { lngLat: [-69.9, 18.5], maxWidth: "240px" },
          content: "<p>Hello</p>",
        },
      ],
    });

    const [popup] = map.popups;
    assert.equal(map.popups.size, 1);
    assert.ok(popup.isOpen());
    assert.deepEqual(popup.lngLat, [-69.9, 18.5]);
    assert.equal(popup.html, "<p>Hello</p>");
    assert.deepEqual(popup.options, { maxWidth: "240px" });
  });

  // MapLibre splits a class name on single spaces and hands every piece to
  // classList.add, which throws for an empty one.
  test("builds markers and popups whose class_name has spaces around or between names", async () => {
    const className = "  depot   busy ";
    const popup = { html: "<p>Depot</p>", options: { className } };
    const { map } = mountMap({
      defs: [
        { kind: "marker", key: "pin", spec: { lngLat: [0, 0], className, popup } },
        { kind: "marker", key: "badge", spec: { lngLat: [1, 1], className }, content: "<b>3</b>" },
        { kind: "popup", key: "info", spec: { lngLat: [2, 2], html: "<p>Hi</p>", className } },
      ],
    });

    assert.equal(map.markers.size, 2);

    const [pin, badge] = map.markers;
    const [info] = map.popups;

    assert.deepEqual([...pin.classes], ["depot", "busy"]);
    assert.deepEqual([...badge.classes], ["depot", "busy"]);
    assert.equal(badge.getElement().className, "holo-map-marker depot busy");
    assert.deepEqual([...info.classes], ["depot", "busy"]);

    // The marker's own popup, from popup_options, opens on a click.
    await userClick(pin.getElement());
    assert.deepEqual([...pin.getPopup().classes], ["depot", "busy"]);
  });

  test("applies a definition that appears after the style loaded straight away", async () => {
    const handle = loadedCitiesMap();
    const regions = { type: "geojson", data: POINTS };

    handle.add({ kind: "source", key: "regions", spec: regions });
    await settle();

    assert.deepEqual(handle.map.callsTo("addSource"), [["regions", regions]]);
  });

  test("runs HoloMap.API calls made before the style loads once it has", () => {
    const { cid, map } = mountMap();

    invoke(cid, "jumpTo", [{ zoom: 4 }]);
    assert.deepEqual(map.callsTo("jumpTo"), []);

    map.loadStyle();
    assert.deepEqual(map.callsTo("jumpTo"), [[{ zoom: 4 }, {}]]);
  });

  // Hologram runs the actions components put in place from `init` in the
  // order of their cids, so a page's own action can run before the boot of a
  // map whose cid sorts after "page".
  test("runs HoloMap.API calls made before the map booted, in order, once its style loads", () => {
    mock.timers.enable({ apis: ["setTimeout"] });

    try {
      const handle = mountMap({ defs: [SOURCE, CIRCLES], boot: false });

      invoke(handle.cid, "jumpTo", [{ zoom: 4 }]);
      invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);
      invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 12]);
      handle.boot();
      handle.map.loadStyle();

      assert.deepEqual(handle.map.callsTo("jumpTo"), [[{ zoom: 4 }, {}]]);
      assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 12);

      // Booting ended the wait, so nothing is reported as dropped later.
      mock.timers.tick(5000);
      assert.deepEqual(logged.warnings, []);
    } finally {
      mock.timers.reset();
    }
  });

  test("drops calls for a map that has not booted within five seconds, with a warning", () => {
    mock.timers.enable({ apis: ["setTimeout"] });

    try {
      const handle = mountMap({ boot: false });

      invoke(handle.cid, "jumpTo", [{ zoom: 4 }]);
      mock.timers.tick(4999);
      assert.deepEqual(logged.warnings, []);

      mock.timers.tick(1);
      assert.equal(logged.warnings.length, 1);
      assert.match(logged.warnings[0], new RegExp(`"${handle.cid}"`));
      assert.match(logged.warnings[0], /jumpTo\(\)/);

      handle.boot();
      handle.map.loadStyle();

      assert.deepEqual(handle.map.callsTo("jumpTo"), []);
    } finally {
      mock.timers.reset();
    }
  });
});

// HoloMap.Runtime.call/3 sends a call as one JSON string. Through Hologram's
// interop, an atom named after a browser global, such as :top, would reach
// MapLibre as that global; in JSON it is its name.
describe("calls", () => {
  test("hands MapLibre the arguments the call's JSON holds, a global's name as a string", () => {
    const { cid, map } = loadedCitiesMap();

    runtime.invoke(
      cid,
      JSON.stringify({
        method: "setFeatureState",
        args: [
          { source: "cities", id: 7 },
          { mode: "top", by: "self", label: "name", at: "status", missing: null },
        ],
      }),
    );

    assert.deepEqual(map.getFeatureState({ source: "cities", id: 7 }), {
      mode: "top",
      by: "self",
      label: "name",
      at: "status",
      missing: null,
    });
    assert.deepEqual(logged.warnings, []);
  });

  test("ignores, with a warning, a call that names no method or whose arguments are no list", () => {
    const { cid, map } = loadedCitiesMap();

    runtime.invoke(cid, "{not json");
    runtime.invoke(cid, JSON.stringify({ args: [{ zoom: 4 }] }));
    runtime.invoke(cid, JSON.stringify({ method: "jumpTo", args: { zoom: 4 } }));

    assert.deepEqual(map.callsTo("jumpTo"), []);
    assert.equal(logged.warnings.length, 3);
    logged.warnings.forEach((warning) => assert.match(warning, new RegExp(`"${cid}"`)));
  });
});

// MapLibre takes a camera move's `easing` as a function of time, which JSON
// cannot carry. HoloMap.API sends the name of a preset or a cubic Bézier
// curve's control points, and the runtime builds the function.
describe("camera easing", () => {
  // The function MapLibre was handed by the last call to `method`.
  function easingOf(method, easing) {
    const handle = mountMap();
    handle.map.loadStyle();
    invoke(handle.cid, method, [{ zoom: 4, duration: 800, easing }]);

    const [[options]] = handle.map.callsTo(method);
    assert.equal(options.zoom, 4);
    assert.equal(options.duration, 800);
    return options.easing;
  }

  // Progress at 10%, 25%, 50%, 75% and 90% of the time: the curves of CSS's
  // timing keywords, solved independently of the runtime.
  const TIMES = [0.1, 0.25, 0.5, 0.75, 0.9];

  function assertCurve(easing, expected) {
    assert.equal(typeof easing, "function");
    assert.equal(easing(0), 0);
    assert.equal(easing(1), 1);
    TIMES.forEach((t, index) =>
      assert.ok(
        Math.abs(easing(t) - expected[index]) < 1e-4,
        `at ${t}: ${easing(t)}, not ${expected[index]}`,
      ),
    );
  }

  test("builds the named curves for flyTo and easeTo", () => {
    assertCurve(easingOf("flyTo", "linear"), TIMES);
    assertCurve(easingOf("easeTo", "ease-in"), [0.017027, 0.093465, 0.315357, 0.621862, 0.839428]);
    assertCurve(easingOf("flyTo", "ease-out"), [0.160572, 0.378138, 0.684643, 0.906535, 0.982973]);
    assertCurve(easingOf("easeTo", "ease-in-out"), [0.019722, 0.129162, 0.5, 0.870838, 0.980278]);
  });

  test("builds a cubic Bézier curve from its control points, overshoot included", () => {
    assertCurve(easingOf("flyTo", ["cubic-bezier", 0.25, 0.1, 0.25, 1]), [
      0.094796, 0.408511, 0.802403, 0.960459, 0.994316,
    ]);
    assertCurve(easingOf("easeTo", ["cubic-bezier", 0, -0.5, 1, 1.5]), [
      -0.0437, 0.135472, 0.5, 0.864528, 1.0437,
    ]);
  });

  // MapLibre would call a value that is not a function inside an animation
  // frame, where nothing catches what it throws.
  test("leaves MapLibre's own easing to a move whose easing it does not know, with a warning", () => {
    for (const easing of ["bounce", ["cubic-bezier", 2, 0, 0.5, 1], ["steps", 4], 7]) {
      logged.warnings.length = 0;
      const handle = mountMap();
      handle.map.loadStyle();
      invoke(handle.cid, "easeTo", [{ zoom: 4, easing }]);

      assert.deepEqual(handle.map.callsTo("easeTo"), [[{ zoom: 4 }, {}]]);
      assert.equal(logged.warnings.length, 1);
      assert.match(logged.warnings[0], /easeTo\(\)/);
      assert.match(logged.warnings[0], new RegExp(JSON.stringify(easing).replace(/[[\]]/g, "\\$&")));
    }
  });

  test("hands a call without an easing over as it is", () => {
    const handle = mountMap();
    handle.map.loadStyle();
    invoke(handle.cid, "flyTo", [{ zoom: 4, duration: 800 }]);

    assert.deepEqual(handle.map.callsTo("flyTo"), [[{ zoom: 4, duration: 800 }, {}]]);
  });

  // HoloMap.API's camera methods send their options after the method's own
  // arguments: panBy(offset, options), zoomIn(options),
  // fitScreenCoordinates(p0, p1, bearing, options).
  test("builds the easing of a camera method's options, wherever they come among its arguments", () => {
    const handle = mountMap();
    handle.map.loadStyle();

    invoke(handle.cid, "panBy", [[0, -200], { duration: 300, easing: "linear" }]);
    invoke(handle.cid, "zoomIn", [{ easing: "ease-in-out" }]);
    invoke(handle.cid, "fitScreenCoordinates", [
      [0, 0],
      [400, 200],
      45,
      { padding: 20, easing: ["cubic-bezier", 0.25, 0.1, 0.25, 1] },
    ]);

    const [[offset, panOptions]] = handle.map.callsTo("panBy");
    assert.deepEqual(offset, [0, -200]);
    assert.equal(panOptions.duration, 300);
    assertCurve(panOptions.easing, TIMES);

    const [[zoomOptions]] = handle.map.callsTo("zoomIn");
    assertCurve(zoomOptions.easing, [0.019722, 0.129162, 0.5, 0.870838, 0.980278]);

    const [[first, second, bearing, fitOptions]] = handle.map.callsTo("fitScreenCoordinates");
    assert.deepEqual([first, second, bearing, fitOptions.padding], [[0, 0], [400, 200], 45, 20]);
    assertCurve(fitOptions.easing, [0.094796, 0.408511, 0.802403, 0.960459, 0.994316]);
    assert.deepEqual(logged.warnings, []);
  });
});

// The camera methods HoloMap.API sends with no options: the setters and
// stop. Each reaches MapLibre as it is, and a move one makes is the
// application's, reported as one fly_to/2 makes is.
describe("camera methods", () => {
  const MOVES = {
    moveend: { action: "moved", target: "page" },
    rollend: { action: "rolled", target: "page" },
  };

  test("reports the moves the camera setters make to the map's move events", () => {
    const handle = mountMap({ events: MOVES });
    handle.map.loadStyle();

    invoke(handle.cid, "setRoll", [15]);
    invoke(handle.cid, "setPadding", [{ left: 320 }]);
    invoke(handle.cid, "setCenterElevation", [120]);
    invoke(handle.cid, "setVerticalFieldOfView", [30]);

    assert.equal(handle.map.getRoll(), 15);
    assert.deepEqual(handle.map.getPadding(), { top: 0, bottom: 0, left: 320, right: 0 });
    assert.equal(handle.map.getCenterElevation(), 120);
    assert.equal(handle.map.getVerticalFieldOfView(), 30);
    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["rolled", "moved", "moved", "moved", "moved"],
    );
  });

  test("hands stop and setCenterClampedToGround their arguments, and reports nothing", () => {
    const handle = mountMap({ events: MOVES });
    handle.map.loadStyle();

    invoke(handle.cid, "setCenterClampedToGround", [false]);
    invoke(handle.cid, "stop", []);

    assert.equal(handle.map.getCenterClampedToGround(), false);
    assert.deepEqual(handle.map.callsTo("stop"), [[]]);
    assert.deepEqual(dispatched, []);
  });
});

describe("update", () => {
  test("applies a paint change in place, resetting a dropped property to its default", async () => {
    const handle = loadedCitiesMap();

    handle.setSpec("cities-circles", {
      type: "circle",
      source: "cities",
      paint: { "circle-radius": 8, "circle-color": "#2563eb" },
    });
    await settle();

    const changed = Object.fromEntries(
      handle.map
        .callsTo("setPaintProperty")
        .map(([id, name, value]) => [`${id} ${name}`, value]),
    );

    assert.deepEqual(changed, {
      "cities-circles circle-radius": 8,
      "cities-circles circle-color": "#2563eb",
      "cities-circles circle-opacity": undefined,
    });
    assert.deepEqual(handle.map.callsTo("removeLayer"), []);
    assert.deepEqual(handle.map.callsTo("addLayer"), []);
  });

  test("applies filter, layout and zoom range changes in place", async () => {
    const handle = loadedCitiesMap();
    const filter = ["==", ["get", "name"], "Santiago"];

    handle.setSpec("cities-labels", {
      ...LABELS.spec,
      layout: { "text-field": ["get", "name"], visibility: "none" },
      filter,
      minzoom: 5,
    });
    await settle();

    assert.deepEqual(handle.map.callsTo("setLayoutProperty"), [
      ["cities-labels", "visibility", "none"],
    ]);
    assert.deepEqual(handle.map.callsTo("setFilter"), [["cities-labels", filter]]);
    assert.deepEqual(handle.map.callsTo("setLayerZoomRange"), [["cities-labels", 5, 24]]);

    handle.map.calls.length = 0;
    handle.setSpec("cities-labels", LABELS.spec);
    await settle();

    assert.deepEqual(handle.map.callsTo("setFilter"), [["cities-labels", null]]);
    assert.deepEqual(handle.map.callsTo("addLayer"), []);
  });

  test("replaces a layer whose type changes", async () => {
    const handle = loadedCitiesMap();

    handle.setSpec("cities-circles", { type: "heatmap", source: "cities" });
    await settle();

    assert.deepEqual(sequence(handle.map, ["removeLayer", "addLayer"]), [
      ["removeLayer", "cities-circles"],
      ["addLayer", "cities-circles"],
    ]);
    assert.deepEqual(
      handle.map.callsTo("addLayer").map(([layer]) => layer),
      [{ id: "cities-circles", type: "heatmap", source: "cities" }],
    );
    assert.equal(handle.map.getLayer("cities-circles").type, "heatmap");
  });

  test("hands new GeoJSON data to setData without rebuilding the source", async () => {
    const handle = loadedCitiesMap();

    handle.setSpec("cities", { type: "geojson", data: MORE_POINTS });
    await settle();

    assert.deepEqual(handle.map.callsTo("setData"), [["cities", MORE_POINTS]]);
    assert.deepEqual(handle.map.callsTo("removeSource"), []);
    assert.deepEqual(handle.map.callsTo("removeLayer"), []);
  });

  test("rebuilds a source whose structure changes, with the layers that use it", async () => {
    const handle = loadedCitiesMap();
    // MapLibre has no setter for a GeoJSON source's tile buffer.
    const buffered = { type: "geojson", data: POINTS, buffer: 64 };

    handle.setSpec("cities", buffered);
    await settle();

    const rebuild = sequence(handle.map, ["removeLayer", "removeSource", "addSource", "addLayer"]);

    assert.deepEqual(rebuild, [
      ["removeLayer", "cities-circles"],
      ["removeLayer", "cities-labels"],
      ["removeSource", "cities"],
      ["addSource", "cities"],
      ["addLayer", "cities-circles"],
      ["addLayer", "cities-labels"],
    ]);
    assert.deepEqual(handle.map.getSource("cities").spec, buffered);
    assert.deepEqual(handle.map.layerIds().sort(), ["cities-circles", "cities-labels"]);
  });

  describe("sources MapLibre changes in place", () => {
    const REBUILD = ["removeLayer", "removeSource", "addSource", "addLayer"];
    const TILES_A = ["https://a.test/{z}/{x}/{y}"];
    const TILES_B = ["https://b.test/{z}/{x}/{y}"];

    // A source of `type` with `spec`, and a layer drawing from it, loaded.
    function tiledMap(type, spec) {
      const layer = {
        vector: { type: "line", source: "tiled", "source-layer": "roads" },
        raster: { type: "raster", source: "tiled" },
        "raster-dem": { type: "hillshade", source: "tiled" },
      }[type];

      const handle = mountMap({
        defs: [
          { kind: "source", key: "tiled", spec: { type, ...spec } },
          { kind: "layer", key: "tiled-layer", spec: layer },
        ],
      });
      handle.map.loadStyle();
      handle.map.calls.length = 0;
      return handle;
    }

    // Renders the source again with `spec`, and returns what the runtime asked
    // of the source's setters and of the rebuild.
    async function change(handle, key, spec, kind = "source") {
      const source = handle.map.getSource(key);
      const layers = handle.map.layers.slice();
      handle.setSpec(key, spec, kind);
      await settle();

      return {
        source: handle.map.getSource(key) === source,
        layers: handle.map.layers.every((layer, at) => layer === layers[at]),
        rebuild: sequence(handle.map, REBUILD),
      };
    }

    for (const type of ["vector", "raster", "raster-dem"]) {
      test(`sets a ${type} source's tiles in place, leaving its layers`, async () => {
        const handle = tiledMap(type, { tiles: TILES_A, maxzoom: 14 });

        const changed = await change(handle, "tiled", { type, tiles: TILES_B, maxzoom: 14 });

        assert.deepEqual(changed, { source: true, layers: true, rebuild: [] });
        assert.deepEqual(handle.map.callsTo("setTiles"), [["tiled", TILES_B]]);
        assert.deepEqual(handle.map.getStyle().sources.tiled.tiles, TILES_B);
      });

      test(`sets a ${type} source's TileJSON URL in place, leaving its layers`, async () => {
        const handle = tiledMap(type, { url: "https://a.test/tiles.json" });

        const changed = await change(handle, "tiled", { type, url: "https://b.test/tiles.json" });

        assert.deepEqual(changed, { source: true, layers: true, rebuild: [] });
        assert.deepEqual(handle.map.callsTo("setUrl"), [["tiled", "https://b.test/tiles.json"]]);
        assert.equal(handle.map.getStyle().sources.tiled.url, "https://b.test/tiles.json");
      });
    }

    test("sets the tiles and the URL of a source that gives both in place", async () => {
      const handle = tiledMap("raster", { url: "https://a.test/tiles.json", tiles: TILES_A });

      const changed = await change(handle, "tiled", {
        type: "raster",
        url: "https://b.test/tiles.json",
        tiles: TILES_B,
      });

      assert.deepEqual(changed, { source: true, layers: true, rebuild: [] });
      assert.deepEqual(sequence(handle.map, ["setTiles", "setUrl"]), [
        ["setTiles", "tiled"],
        ["setUrl", "tiled"],
      ]);
      assert.deepEqual(handle.map.getStyle().sources.tiled, {
        type: "raster",
        url: "https://b.test/tiles.json",
        tiles: TILES_B,
      });
    });

    // setTiles and setUrl take a value, and leave the source's options
    // holding the key they no longer give; nothing else has a setter.
    test("rebuilds a tiled source whose tiles or URL go away, or whose other keys change", async () => {
      for (const [from, to] of [
        [{ tiles: TILES_A }, { url: "https://a.test/tiles.json" }],
        [{ url: "https://a.test/tiles.json" }, { tiles: TILES_A }],
        [{ tiles: TILES_A }, { tiles: TILES_B, tileSize: 256 }],
        [{ tiles: TILES_A }, { tiles: TILES_A, scheme: "tms" }],
      ]) {
        const handle = tiledMap("raster", from);

        const changed = await change(handle, "tiled", { type: "raster", ...to });

        assert.equal(changed.source, false);
        assert.deepEqual(changed.rebuild, [
          ["removeLayer", "tiled-layer"],
          ["removeSource", "tiled"],
          ["addSource", "tiled"],
          ["addLayer", "tiled-layer"],
        ]);
        assert.deepEqual(sequence(handle.map, ["setTiles", "setUrl"]), []);
        assert.deepEqual(handle.map.getStyle().sources.tiled, { type: "raster", ...to });
      }
    });

    test("keeps terrain on a DEM source whose tiles change, setting it nowhere again", async () => {
      const handle = mountMap({
        defs: [
          { kind: "source", key: "dem", spec: { type: "raster-dem", tiles: TILES_A } },
          { kind: "terrain", key: "terrain", spec: { source: "dem", exaggeration: 1.4 } },
        ],
      });
      handle.map.loadStyle();
      const dem = handle.map.getSource("dem");
      handle.map.calls.length = 0;

      handle.setSpec("dem", { type: "raster-dem", tiles: TILES_B }, "source");
      await settle();

      assert.deepEqual(sequence(handle.map, ["setTerrain", ...REBUILD]), []);
      assert.equal(handle.map.terrain.source, dem);
      assert.deepEqual(handle.map.getTerrain(), { source: "dem", exaggeration: 1.4 });
    });

    // setClusterOptions sets `cluster` to what it is given, so it is always
    // given, and the radius and maximum zoom only when given.
    test("re-clusters a GeoJSON source in place, leaving its layers", async () => {
      const handle = loadedCitiesMap();
      const clustered = { type: "geojson", data: POINTS, cluster: true, clusterRadius: 40 };

      const wide = { clusterRadius: 80, clusterMaxZoom: 9 };
      const on = await change(handle, "cities", clustered);
      const wider = await change(handle, "cities", { ...clustered, ...wide });
      const off = await change(handle, "cities", { ...clustered, ...wide, cluster: false });
      const unset = await change(handle, "cities", { type: "geojson", data: POINTS, ...wide });

      for (const changed of [on, wider, off, unset]) {
        assert.deepEqual(changed, { source: true, layers: true, rebuild: [] });
      }

      assert.deepEqual(handle.map.callsTo("setClusterOptions"), [
        ["cities", { cluster: true, clusterRadius: 40 }],
        ["cities", { cluster: true, clusterRadius: 80, clusterMaxZoom: 9 }],
        ["cities", { cluster: false, clusterRadius: 80, clusterMaxZoom: 9 }],
        ["cities", { cluster: false, clusterRadius: 80, clusterMaxZoom: 9 }],
      ]);
      assert.deepEqual(handle.map.getSource("cities").getClusterOptions(), {
        cluster: false,
        clusterRadius: 80,
        clusterMaxZoom: 9,
      });
      assert.deepEqual(handle.map.callsTo("setData"), []);
    });

    test("re-clusters a GeoJSON source before handing it new data, when both change", async () => {
      const handle = loadedCitiesMap();

      const changed = await change(handle, "cities", {
        type: "geojson",
        data: MORE_POINTS,
        cluster: true,
      });

      assert.deepEqual(changed, { source: true, layers: true, rebuild: [] });
      assert.deepEqual(sequence(handle.map, ["setClusterOptions", "setData"]), [
        ["setClusterOptions", "cities"],
        ["setData", "cities"],
      ]);
      assert.deepEqual(handle.map.getSource("cities").data, MORE_POINTS);
    });

    test("rebuilds a GeoJSON source whose radius or maximum zoom goes away, or whose other cluster keys change", async () => {
      const clustered = {
        type: "geojson",
        data: POINTS,
        cluster: true,
        clusterRadius: 40,
        clusterMaxZoom: 9,
      };

      for (const to of [
        { ...clustered, clusterRadius: undefined },
        { ...clustered, clusterMaxZoom: undefined },
        { ...clustered, clusterMinPoints: 3 },
        { ...clustered, clusterProperties: { sum: ["+", 1] } },
      ]) {
        const handle = mountMap({ defs: [{ ...SOURCE, spec: clustered }, CIRCLES] });
        handle.map.loadStyle();
        handle.map.calls.length = 0;

        const changed = await change(handle, "cities", to);

        assert.equal(changed.source, false);
        assert.deepEqual(changed.rebuild, [
          ["removeLayer", "cities-circles"],
          ["removeSource", "cities"],
          ["addSource", "cities"],
          ["addLayer", "cities-circles"],
        ]);
        assert.deepEqual(handle.map.callsTo("setClusterOptions"), []);
      }
    });

    // MapLibre writes `collectResourceTiming` into the spec addSource is
    // given, on a map built with it (#89).
    test("compares a source's specs as the component gave them, on a map that collects resource timing", async () => {
      const handle = mountMap({
        spec: { style: STYLE, collectResourceTiming: true },
        defs: [
          SOURCE,
          CIRCLES,
          { kind: "source", key: "tiled", spec: { type: "raster", tiles: TILES_A } },
        ],
      });
      handle.map.loadStyle();
      handle.map.calls.length = 0;

      const data = await change(handle, "cities", { type: "geojson", data: MORE_POINTS });
      const tiles = await change(handle, "tiled", { type: "raster", tiles: TILES_B });

      assert.deepEqual(data, { source: true, layers: true, rebuild: [] });
      assert.deepEqual(tiles, { source: true, layers: true, rebuild: [] });
      assert.deepEqual(handle.map.callsTo("setData"), [["cities", MORE_POINTS]]);
      assert.deepEqual(handle.map.callsTo("setTiles"), [["tiled", TILES_B]]);
    });

    // MapLibre builds the style again from what serialize() reports, which
    // leaves out cluster options set in place.
    test("puts cluster options set in place back on a source MapLibre builds again after a context loss", async () => {
      const handle = mountMap({
        defs: [{ ...SOURCE, spec: { ...SOURCE.spec, cluster: true, clusterRadius: 40 } }, CIRCLES],
      });
      handle.map.loadStyle();
      handle.setSpec("cities", { ...SOURCE.spec, cluster: true, clusterRadius: 80 }, "source");
      await settle();

      handle.map.loseContext();
      handle.map.restoreContext();
      handle.map.loadStyle();
      await settle();

      assert.equal(handle.map.getSource("cities").getClusterOptions().clusterRadius, 80);
      assert.deepEqual(handle.map.layerIds(), ["cities-circles"]);
    });
  });

  test("moves a marker in place", async () => {
    const handle = mountMap({ defs: [{ kind: "marker", key: "pin", spec: { lngLat: [0, 0] } }] });
    const [marker] = handle.map.markers;

    handle.setSpec("pin", { lngLat: [2, 3], draggable: true });
    await settle();

    assert.deepEqual([...handle.map.markers], [marker]);
    assert.deepEqual(marker.getLngLat(), { lng: 2, lat: 3 });
    assert.deepEqual(marker.calls.slice(1), [
      ["setLngLat", [2, 3]],
      ["setDraggable", true],
    ]);
  });

  // MapLibre lifts its default pin so that its tip is on the coordinate.
  test("gives a marker whose offset is removed the offset MapLibre gave it", async () => {
    const offset = [4, 8];
    const handle = mountMap({
      defs: [
        { kind: "marker", key: "pin", spec: { lngLat: [0, 0], offset } },
        { kind: "marker", key: "badge", spec: { lngLat: [1, 1], offset }, content: "<b>3</b>" },
      ],
    });
    const [pin, badge] = handle.map.markers;

    handle.setSpec("pin", { lngLat: [0, 0] });
    handle.setSpec("badge", { lngLat: [1, 1] });
    await settle();

    assert.deepEqual([...handle.map.markers], [pin, badge]);
    assert.deepEqual(pin.offset, [0, -14]);
    assert.deepEqual(badge.offset, [0, 0]);
  });

  test("replaces a marker whose colour changes", async () => {
    const handle = mountMap({
      defs: [{ kind: "marker", key: "pin", spec: { lngLat: [0, 0], color: "#e11d48" } }],
    });
    const [before] = handle.map.markers;

    handle.setSpec("pin", { lngLat: [0, 0], color: "#2563eb" });
    await settle();

    const [after] = handle.map.markers;
    assert.equal(handle.map.markers.size, 1);
    assert.notEqual(after, before);
    assert.equal(after.options.color, "#2563eb");
    assert.equal(before.map, null);
  });

  test("applies a marker's opacity, alignment and subpixel changes in place", async () => {
    const handle = mountMap({
      defs: [{ kind: "marker", key: "pin", spec: { lngLat: [0, 0], opacity: "1" } }],
    });
    const [marker] = handle.map.markers;

    handle.setSpec("pin", {
      lngLat: [0, 0],
      opacity: "0.4",
      rotationAlignment: "map",
      subpixelPositioning: true,
    });
    await settle();

    assert.deepEqual([...handle.map.markers], [marker]);
    assert.equal(marker.opacity, "0.4");
    assert.equal(marker.rotationAlignment, "map");
    // An unset pitch alignment follows the rotation alignment, as it does
    // when MapLibre builds the marker.
    assert.equal(marker.pitchAlignment, "map");
    assert.equal(marker.subpixelPositioning, true);

    handle.setSpec("pin", { lngLat: [0, 0], pitchAlignment: "viewport" });
    await settle();

    assert.deepEqual([...handle.map.markers], [marker]);
    assert.equal(marker.opacity, "1");
    assert.equal(marker.rotationAlignment, "auto");
    assert.equal(marker.pitchAlignment, "viewport");
    assert.equal(marker.subpixelPositioning, false);
  });

  // MapLibre's setOpacity changes only the opacities it is given, and puts
  // both back to its defaults when given neither.
  test("applies a marker's opacity_when_covered in place, back to MapLibre's default once taken out", async () => {
    const handle = mountMap({
      defs: [{ kind: "marker", key: "pin", spec: { lngLat: [0, 0], opacityWhenCovered: "0.3" } }],
    });
    const [marker] = handle.map.markers;
    assert.deepEqual([marker.opacity, marker.opacityWhenCovered], ["1", "0.3"]);

    handle.setSpec("pin", { lngLat: [0, 0], opacity: "0.8", opacityWhenCovered: "0.5" });
    await settle();

    assert.deepEqual([...handle.map.markers], [marker]);
    assert.deepEqual([marker.opacity, marker.opacityWhenCovered], ["0.8", "0.5"]);

    handle.setSpec("pin", { lngLat: [0, 0], opacityWhenCovered: "0.5" });
    await settle();
    assert.deepEqual([marker.opacity, marker.opacityWhenCovered], ["1", "0.5"]);

    handle.setSpec("pin", { lngLat: [0, 0], opacity: "0.8" });
    await settle();
    assert.deepEqual([marker.opacity, marker.opacityWhenCovered], ["0.8", "0.2"]);
    assert.deepEqual([...handle.map.markers], [marker]);
  });

  test("attaches, updates and detaches a marker's popup as its html changes", async () => {
    const handle = mountMap({ defs: [{ kind: "marker", key: "pin", spec: { lngLat: [0, 0] } }] });
    const [marker] = handle.map.markers;

    handle.setSpec("pin", { lngLat: [0, 0], popup: { html: "<p>One</p>", options: {} } });
    await settle();

    const popup = marker.getPopup();
    assert.equal(popup.html, "<p>One</p>");

    handle.setSpec("pin", { lngLat: [0, 0], popup: { html: "<p>Two</p>", options: {} } });
    await settle();

    assert.equal(marker.getPopup(), popup);
    assert.equal(popup.html, "<p>Two</p>");

    handle.setSpec("pin", { lngLat: [0, 0] });
    await settle();

    assert.equal(marker.getPopup(), null);
    assert.deepEqual([...handle.map.markers], [marker]);
  });

  // MapLibre's setText puts the string in a text node, so nothing in it is
  // markup (setText in src/ui/popup.ts).
  test("shows a popup's text as text, and updates it in place as it changes", async () => {
    const text = '<img src=x onerror="alert(1)"> <b>Santo Domingo</b>';
    const handle = mountMap({
      defs: [{ kind: "popup", key: "note", spec: { lngLat: [0, 0], text }, content: "<p>Slot</p>" }],
    });
    const [popup] = handle.map.popups;

    assert.deepEqual(popup.calls, [["setText", text]]);
    assert.equal(popup.html, null);

    handle.setSpec("note", { lngLat: [0, 0], text: "<i>Santiago</i>" });
    await settle();

    assert.deepEqual([...handle.map.popups], [popup]);
    assert.equal(popup.text, "<i>Santiago</i>");

    // Without its text, the popup shows its slot, as markup, and with it
    // again, the text.
    handle.setSpec("note", { lngLat: [0, 0] });
    await settle();
    assert.equal(popup.html, "<p>Slot</p>");

    handle.setSpec("note", { lngLat: [0, 0], text: "Back" });
    await settle();
    assert.equal(popup.text, "Back");
    assert.deepEqual(
      popup.calls.map(([name]) => name),
      ["setText", "setText", "setHTML", "setText"],
    );
  });

  // A popup cannot show both. Showing the html would drop the choice of text,
  // the one that keeps markup out, so the text wins, with a warning.
  test("shows a popup's text over its html, warning once", async () => {
    const spec = { lngLat: [0, 0], html: "<b>Hi</b>", text: "Hi" };
    const handle = mountMap({ defs: [{ kind: "popup", key: "note", spec }] });
    const [popup] = handle.map.popups;

    assert.deepEqual(popup.calls, [["setText", "Hi"]]);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /the popup "note" .* both text and html/);
    assert.match(logged.warnings[0], /shows the text/);

    handle.setSpec("note", { ...spec, text: "Hello" });
    await settle();

    assert.equal(popup.text, "Hello");
    assert.equal(logged.warnings.length, 1);
  });

  test("shows a marker's popup text as text, over its html, updating it in place", async () => {
    const pin = (popup) => ({ lngLat: [0, 0], popup: { ...popup, options: {} } });
    const handle = mountMap({
      defs: [{ kind: "marker", key: "pin", spec: pin({ text: "<b>One</b>" }) }],
    });
    const [marker] = handle.map.markers;
    const popup = marker.getPopup();

    assert.equal(popup.text, "<b>One</b>");
    assert.equal(popup.html, null);

    handle.setSpec("pin", pin({ html: "<b>Two</b>", text: "Two" }));
    await settle();

    assert.equal(marker.getPopup(), popup);
    assert.equal(popup.text, "Two");
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /the marker "pin" .* both popup_text and popup_html/);

    handle.setSpec("pin", pin({ html: "<b>Three</b>" }));
    await settle();

    assert.equal(marker.getPopup(), popup);
    assert.equal(popup.html, "<b>Three</b>");
    assert.equal(popup.text, null);
  });

  test("replaces a marker's popup whose options change, keeping it open", async () => {
    const popup = (options) => ({ html: "<p>Depot</p>", options });
    const handle = mountMap({
      defs: [{ kind: "marker", key: "pin", spec: { lngLat: [0, 0], popup: popup({}) } }],
    });
    const [marker] = handle.map.markers;
    const before = marker.getPopup();

    // The user clicks the marker.
    marker.togglePopup();
    handle.setSpec("pin", { lngLat: [0, 0], popup: popup({ maxWidth: "320px" }) });
    await settle();

    const after = marker.getPopup();
    assert.notEqual(after, before);
    assert.equal(after.options.maxWidth, "320px");
    assert.equal(after.html, "<p>Depot</p>");
    assert.ok(after.isOpen());
    assert.ok(!before.isOpen());
    assert.deepEqual([...handle.map.popups], [after]);
  });

  // MapLibre takes a marker's popup off the map with the marker, and a marker
  // whose slot content or colour follows state is replaced on every change.
  test("keeps a replaced marker's popup open or closed, as the user left it", async () => {
    const popup = { html: "<p>Depot</p>", options: {} };
    const spec = { lngLat: [0, 0], color: "#e11d48", popup };
    const handle = mountMap({
      defs: [
        {
          kind: "marker",
          key: "pin",
          spec,
          events: { click: { action: "picked", target: "page" } },
        },
      ],
    });

    handle.setSpec("pin", { ...spec, color: "#2563eb" });
    await settle();

    const [closed] = handle.map.markers;
    assert.ok(!closed.getPopup().isOpen());

    await userClick(closed.getElement());
    dispatched.length = 0;
    handle.setSpec("pin", { ...spec, color: "#16a34a" });
    await settle();

    const [after] = handle.map.markers;
    assert.notEqual(after, closed);
    assert.ok(after.getPopup().isOpen());
    assert.equal(after.getPopup().html, "<p>Depot</p>");
    assert.deepEqual([...handle.map.popups], [after.getPopup()]);
    assert.deepEqual(dispatched, []);

    // It is the new marker's popup: a click on the marker still closes it.
    await userClick(after.getElement());
    assert.ok(!after.getPopup().isOpen());
  });

  // MapLibre moves focus into a popup it opens with `focusAfterOpen`, which
  // it reads from the popup's options each time it opens it.
  describe("keyboard focus", () => {
    // A marker with a popup the user has opened, as a click opens it.
    async function openedMarker(options) {
      const spec = { lngLat: [0, 0], color: "#e11d48", popup: { html: "<p>Depot</p>", options } };
      const handle = mountMap({ defs: [{ kind: "marker", key: "pin", spec }] });
      const [marker] = handle.map.markers;
      await userClick(marker.getElement());
      return { handle, spec, marker };
    }

    // The popup the marker on the map now has.
    const popupOf = (handle) => [...handle.map.markers][0].getPopup();

    // The user closes the popup and opens it again, with two clicks.
    async function reopenByHand(handle) {
      const [marker] = handle.map.markers;
      await userClick(marker.getElement());
      assert.ok(!marker.getPopup().isOpen());
      await userClick(marker.getElement());
      assert.ok(marker.getPopup().isOpen());
    }

    test("goes into a marker's popup the user opens", async () => {
      const { marker } = await openedMarker({});

      assert.equal(marker.getPopup().focusMoves, 1);
    });

    test("stays where it is when a replaced marker reopens its popup, and goes in on the user's next open", async () => {
      const { handle, spec } = await openedMarker({});

      handle.setSpec("pin", { ...spec, color: "#2563eb" });
      await settle();

      const reopened = popupOf(handle);
      assert.ok(reopened.isOpen());
      assert.equal(reopened.focusMoves, 0);
      // The default, as the application left it.
      assert.equal("focusAfterOpen" in reopened.options, false);

      await reopenByHand(handle);
      assert.equal(reopened.focusMoves, 1);
    });

    test("stays where it is when a popup_options change replaces the open popup", async () => {
      const { handle, spec } = await openedMarker({});

      handle.setSpec("pin", {
        ...spec,
        popup: { ...spec.popup, options: { maxWidth: "320px", focusAfterOpen: true } },
      });
      await settle();

      const reopened = popupOf(handle);
      assert.ok(reopened.isOpen());
      assert.equal(reopened.options.maxWidth, "320px");
      assert.equal(reopened.focusMoves, 0);
      assert.equal(reopened.options.focusAfterOpen, true);

      await reopenByHand(handle);
      assert.equal(reopened.focusMoves, 1);
    });

    test("keeps focus_after_open off when the application turned it off", async () => {
      const { handle, spec, marker } = await openedMarker({ focusAfterOpen: false });
      assert.equal(marker.getPopup().focusMoves, 0);

      handle.setSpec("pin", { ...spec, color: "#2563eb" });
      await settle();

      const reopened = popupOf(handle);
      assert.ok(reopened.isOpen());
      assert.equal(reopened.options.focusAfterOpen, false);

      await reopenByHand(handle);
      assert.equal(reopened.focusMoves, 0);
    });
  });

  // popup_open opens and closes a marker's popup from the application's
  // state, with MapLibre's togglePopup, when it changes. A click on the
  // marker still toggles the popup, as the user's choice, until popup_open
  // changes again.
  describe("a marker's popup_open", () => {
    const pin = (open, extra = {}) => ({
      lngLat: [0, 0],
      color: "#e11d48",
      popup: { html: "<p>Depot</p>", options: {}, ...(open === undefined ? {} : { open }) },
      ...extra,
    });

    const mountPin = (open) =>
      mountMap({ defs: [{ kind: "marker", key: "pin", spec: pin(open) }] });

    const popupOf = (handle) => [...handle.map.markers][0].getPopup();

    test("opens the popup of a marker built with it, taking focus as an open of the application's", () => {
      const handle = mountPin(true);
      const popup = popupOf(handle);

      assert.ok(popup.isOpen());
      assert.equal(popup.focusMoves, 1);
      assert.deepEqual([...handle.map.popups], [popup]);
    });

    test("opens and closes the popup in place as it changes", async () => {
      const handle = mountPin(false);
      const [marker] = handle.map.markers;
      const popup = marker.getPopup();
      assert.ok(!popup.isOpen());

      handle.setSpec("pin", pin(true));
      await settle();

      assert.deepEqual([...handle.map.markers], [marker]);
      assert.equal(marker.getPopup(), popup);
      assert.ok(popup.isOpen());
      assert.equal(popup.focusMoves, 1);
      // The content is not written again, which would move focus once more.
      assert.deepEqual(popup.calls, [["setHTML", "<p>Depot</p>"]]);

      handle.setSpec("pin", pin(false));
      await settle();

      assert.equal(marker.getPopup(), popup);
      assert.ok(!popup.isOpen());
      assert.equal(popup.focusMoves, 1);
    });

    test("leaves the user's clicks alone until it changes", async () => {
      const handle = mountPin(true);
      const [marker] = handle.map.markers;

      await userClick(marker.getElement());
      assert.ok(!marker.getPopup().isOpen());

      handle.setSpec("pin", pin(true, { lngLat: [1, 1] }));
      await settle();
      assert.ok(!marker.getPopup().isOpen());

      handle.setSpec("pin", pin(false, { lngLat: [1, 1] }));
      await settle();
      await userClick(marker.getElement());
      assert.ok(marker.getPopup().isOpen());

      // Taken out, it leaves the popup as it is.
      handle.setSpec("pin", pin(undefined, { lngLat: [1, 1] }));
      await settle();
      assert.ok(marker.getPopup().isOpen());

      // Set to true over a popup the user opened, it opens nothing again.
      const moves = marker.getPopup().focusMoves;
      handle.setSpec("pin", pin(true, { lngLat: [1, 1] }));
      await settle();
      assert.ok(marker.getPopup().isOpen());
      assert.equal(marker.getPopup().focusMoves, moves);
    });

    test("keeps a marker built again as its popup was, without moving focus, when it does not change", async () => {
      const handle = mountPin(true);
      const before = [...handle.map.markers][0];

      handle.setSpec("pin", pin(true, { color: "#2563eb" }));
      await settle();

      const [after] = handle.map.markers;
      assert.notEqual(after, before);
      assert.ok(after.getPopup().isOpen());
      assert.equal(after.getPopup().focusMoves, 0);

      // A popup the user closed stays closed on the next marker.
      await userClick(after.getElement());
      handle.setSpec("pin", pin(true, { color: "#16a34a" }));
      await settle();
      assert.ok(!popupOf(handle).isOpen());
    });

    test("opens or closes the popup of a marker built again in the render that changes it", async () => {
      const handle = mountPin(false);

      handle.setSpec("pin", pin(true, { color: "#2563eb" }));
      await settle();

      assert.ok(popupOf(handle).isOpen());
      assert.equal(popupOf(handle).focusMoves, 1);

      handle.setSpec("pin", pin(false, { color: "#16a34a" }));
      await settle();
      assert.ok(!popupOf(handle).isOpen());
      assert.deepEqual([...handle.map.popups], []);
    });

    test("opens a popup given new options in the render that sets it, and keeps one open without focus otherwise", async () => {
      const handle = mountPin(false);
      const withOptions = (open, options) => ({
        ...pin(open),
        popup: { ...pin(open).popup, options },
      });

      handle.setSpec("pin", withOptions(true, { maxWidth: "320px" }));
      await settle();

      const opened = popupOf(handle);
      assert.ok(opened.isOpen());
      assert.equal(opened.options.maxWidth, "320px");
      assert.equal(opened.focusMoves, 1);

      handle.setSpec("pin", withOptions(true, { maxWidth: "400px" }));
      await settle();

      const rebuilt = popupOf(handle);
      assert.notEqual(rebuilt, opened);
      assert.ok(rebuilt.isOpen());
      assert.equal(rebuilt.focusMoves, 0);
      assert.deepEqual([...handle.map.popups], [rebuilt]);
    });

    test("opens a popup the marker is given in the render that sets it", async () => {
      const handle = mountMap({ defs: [{ kind: "marker", key: "pin", spec: { lngLat: [0, 0] } }] });

      handle.setSpec("pin", pin(true));
      await settle();

      assert.ok(popupOf(handle).isOpen());
      assert.equal(popupOf(handle).focusMoves, 1);
    });
  });

  test("applies a popup's width, offset, class and subpixel changes in place", async () => {
    const spec = { lngLat: [0, 0], html: "<p>Hi</p>" };
    const handle = mountMap({
      defs: [{ ...INFO, spec: { ...spec, maxWidth: "200px", className: "info wide" } }],
    });
    const [popup] = handle.map.popups;
    dispatched.length = 0;

    handle.setSpec("info", {
      ...spec,
      maxWidth: "320px",
      offset: 12,
      className: "info narrow",
      subpixelPositioning: true,
    });
    await settle();

    assert.deepEqual([...handle.map.popups], [popup]);
    assert.equal(popup.options.maxWidth, "320px");
    assert.equal(popup.options.offset, 12);
    assert.deepEqual([...popup.classes].sort(), ["info", "narrow"]);
    assert.equal(popup.options.subpixelPositioning, true);

    handle.setSpec("info", spec);
    await settle();

    assert.deepEqual([...handle.map.popups], [popup]);
    // MapLibre's own default; without a value its container keeps the old one.
    assert.equal(popup.options.maxWidth, "240px");
    assert.equal(popup.options.offset, undefined);
    assert.deepEqual([...popup.classes], []);
    assert.equal(popup.options.subpixelPositioning, false);
    assert.deepEqual(dispatched, []);
  });

  // MapLibre's setPadding sets the padding the popup keeps from the map's
  // edges as it picks its anchor, and takes nothing for none.
  test("sets a popup's padding in place as it changes", async () => {
    const spec = { lngLat: [0, 0], html: "<p>Hi</p>" };
    const handle = mountMap({ defs: [{ ...INFO, spec: { ...spec, padding: { top: 8 } } }] });
    const [popup] = handle.map.popups;
    dispatched.length = 0;

    assert.deepEqual(popup.options.padding, { top: 8 });

    handle.setSpec("info", { ...spec, padding: { left: 24, right: 24 } });
    await settle();

    assert.deepEqual([...handle.map.popups], [popup]);
    assert.deepEqual(popup.options.padding, { left: 24, right: 24 });

    handle.setSpec("info", spec);
    await settle();

    assert.deepEqual([...handle.map.popups], [popup]);
    assert.equal(popup.options.padding, undefined);
    assert.equal(popup.focusMoves, 1);
    assert.deepEqual(dispatched, []);
  });

  // MapLibre has no setter for locationOccludedOpacity, the opacity of a
  // popup whose coordinate is behind the globe.
  test("replaces an open popup whose location_occluded_opacity changes, reporting no close or open", async () => {
    const handle = mountMap({ defs: [INFO] });
    const [before] = handle.map.popups;
    dispatched.length = 0;

    handle.setSpec("info", { ...INFO.spec, locationOccludedOpacity: 0.3 });
    await settle();

    const [after] = handle.map.popups;
    assert.notEqual(after, before);
    assert.ok(after.isOpen());
    assert.equal(after.options.locationOccludedOpacity, 0.3);
    assert.equal(after.focusMoves, 0);
    assert.deepEqual(dispatched, []);
  });

  // trackPointer() makes a popup follow the pointer in place of its
  // coordinate, and setLngLat() anchors it again, each in place (trackPointer
  // and setLngLat in src/ui/popup.ts).
  describe("a popup that follows the pointer", () => {
    const HOVER = { trackPointer: true, html: "<p>Hover</p>" };
    const trackPointerCalls = (popup) => popup.calls.filter(([name]) => name === "trackPointer");

    test("follows the pointer, and hands MapLibre no trackPointer option", () => {
      const handle = mountMap({ defs: [{ kind: "popup", key: "hover", spec: HOVER }] });
      const [popup] = handle.map.popups;

      assert.ok(popup.isOpen());
      assert.equal(popup.tracking, true);
      assert.equal(popup.html, "<p>Hover</p>");
      assert.deepEqual(popup.options, {});
      assert.ok(handle.map.getCanvasContainer().classList.contains("maplibregl-track-pointer"));
    });

    test("goes on following it through changes to its content and coordinate", async () => {
      const handle = mountMap({ defs: [{ kind: "popup", key: "hover", spec: HOVER }] });
      const [popup] = handle.map.popups;

      handle.setSpec("hover", {
        ...HOVER,
        lngLat: [3, 4],
        html: "<p>Moved</p>",
        padding: { top: 8 },
      });
      await settle();

      assert.deepEqual([...handle.map.popups], [popup]);
      assert.equal(popup.tracking, true);
      assert.equal(popup.html, "<p>Moved</p>");
      assert.equal(trackPointerCalls(popup).length, 1);
    });

    test("goes to its coordinate without track_pointer, and back to the pointer with it, in place", async () => {
      const handle = mountMap({ defs: [{ kind: "popup", key: "hover", spec: HOVER }] });
      const [popup] = handle.map.popups;

      handle.setSpec("hover", { lngLat: [3, 4], html: "<p>Hover</p>" });
      await settle();

      assert.deepEqual([...handle.map.popups], [popup]);
      assert.equal(popup.tracking, false);
      assert.deepEqual(popup.lngLat, [3, 4]);

      handle.setSpec("hover", { ...HOVER, lngLat: [3, 4] });
      await settle();

      assert.deepEqual([...handle.map.popups], [popup]);
      assert.equal(popup.tracking, true);
      assert.equal(trackPointerCalls(popup).length, 2);
      assert.equal(popup.focusMoves, 1);
    });

    test("built again for new options, follows the pointer still, and leaves focus where it is", async () => {
      const handle = mountMap({ defs: [{ ...INFO, key: "info", spec: HOVER }] });
      const [before] = handle.map.popups;
      dispatched.length = 0;

      handle.setSpec("info", { ...HOVER, closeOnClick: false, closeButton: false });
      await settle();

      const [after] = handle.map.popups;
      assert.notEqual(after, before);
      assert.ok(after.isOpen());
      assert.equal(after.tracking, true);
      assert.equal(after.focusMoves, 0);
      assert.deepEqual(after.options, { closeOnClick: false, closeButton: false });
      assert.deepEqual(dispatched, []);
    });
  });

  // setHTML rebuilds the content, so a popup following a moving feature would
  // lose its scroll position and take focus back on every move.
  test("rewrites an open popup's content only when its content changes", async () => {
    const handle = mountMap({
      defs: [{ kind: "popup", key: "info", spec: { lngLat: [0, 0] }, content: "<p>One</p>" }],
    });
    const [popup] = handle.map.popups;
    popup.calls.length = 0;

    handle.setSpec("info", { lngLat: [1, 1], maxWidth: "320px" });
    await settle();

    assert.deepEqual([...handle.map.popups], [popup]);
    assert.deepEqual(popup.lngLat, [1, 1]);
    assert.deepEqual(popup.calls, []);

    handle.def("info").querySelector("[data-hm-content]").innerHTML = "<p>Two</p>";
    await settle();
    handle.setSpec("info", { lngLat: [1, 1], maxWidth: "320px", html: "<p>Three</p>" });
    await settle();
    // `html` wins over the slot, so a slot change leaves the content as it is.
    handle.def("info").querySelector("[data-hm-content]").innerHTML = "<p>Four</p>";
    await settle();

    assert.deepEqual([...handle.map.popups], [popup]);
    assert.deepEqual(popup.calls, [
      ["setHTML", "<p>Two</p>"],
      ["setHTML", "<p>Three</p>"],
    ]);
  });

  test("replaces an open popup whose close options change, reporting no close or open", async () => {
    const handle = mountMap({ defs: [INFO] });
    const [before] = handle.map.popups;
    dispatched.length = 0;

    handle.setSpec("info", { ...INFO.spec, closeButton: false, closeOnClick: false });
    await settle();

    const [after] = handle.map.popups;
    assert.equal(handle.map.popups.size, 1);
    assert.notEqual(after, before);
    assert.ok(after.isOpen());
    assert.deepEqual(after.options, { closeButton: false, closeOnClick: false });
    assert.equal(after.html, "<p>One</p>");
    assert.deepEqual(dispatched, []);

    // Its events now come from the new popup, and only from it.
    after.remove();
    assert.deepEqual(dispatched, [["closed", "page", {}]]);
    assert.equal(before.listenerCount("close") + before.listenerCount("open"), 0);
  });

  // MapLibre moves focus into a popup it opens with `focusAfterOpen`, which
  // it reads from the popup's options each time it opens it. A popup built
  // again for new options opens again although nothing asked for an open.
  describe("a standalone popup and keyboard focus", () => {
    test("goes into a popup the application's state opens", () => {
      const handle = mountMap({ defs: [INFO] });
      const [popup] = handle.map.popups;

      assert.equal(popup.focusMoves, 1);
    });

    test("stays where it is when a popup built again for new options opens again, and goes in on the application's next open", async () => {
      for (const options of [{}, { focusAfterOpen: true }, { focusAfterOpen: false }]) {
        const spec = { ...INFO.spec, ...options };
        const handle = mountMap({ defs: [{ ...INFO, spec }] });

        handle.setSpec("info", { ...spec, anchor: "top" });
        await settle();

        const [rebuilt] = handle.map.popups;
        assert.ok(rebuilt.isOpen(), JSON.stringify(options));
        assert.equal(rebuilt.focusMoves, 0, JSON.stringify(options));
        // The options as the application gave them.
        assert.deepEqual(rebuilt.options, { ...options, anchor: "top" });

        // MapLibre closes it, and the next change opens it again.
        rebuilt.remove();
        handle.setSpec("info", { ...spec, anchor: "top", html: "<p>Two</p>" });
        await settle();

        const [reopened] = handle.map.popups;
        assert.ok(reopened.isOpen(), JSON.stringify(options));
        assert.equal(reopened.focusMoves, options.focusAfterOpen === false ? 0 : 1);
        unmountAll();
      }
    });
  });

  test("updates an open popup, and reopens one MapLibre closed when it changes", async () => {
    const handle = mountMap({
      defs: [{ kind: "popup", key: "info", spec: { lngLat: [0, 0], html: "<p>One</p>" } }],
    });
    const [first] = handle.map.popups;

    handle.setSpec("info", { lngLat: [1, 1], html: "<p>Two</p>" });
    await settle();

    assert.deepEqual([...handle.map.popups], [first]);
    assert.equal(first.html, "<p>Two</p>");

    // The close button, a map click or a camera move.
    first.remove();
    handle.setSpec("info", { lngLat: [1, 1], html: "<p>Three</p>" });
    await settle();

    const [reopened] = handle.map.popups;
    assert.equal(handle.map.popups.size, 1);
    assert.ok(reopened.isOpen());
    assert.equal(reopened.html, "<p>Three</p>");
  });

  test("moves the camera without animating when a camera prop changes", async () => {
    const handle = mountMap({ spec: { style: STYLE, center: [0, 0], zoom: 3 } });

    handle.setSpec("map", { style: STYLE, center: [10, 20], zoom: 3 });
    await settle();

    assert.deepEqual(handle.map.callsTo("jumpTo"), [
      [{ center: [10, 20] }, { holoMapReconciled: true }],
    ]);
    assert.deepEqual(handle.map.callsTo("setStyle"), []);
  });

  // roll and elevation are camera props as center, zoom, bearing and pitch
  // are: MapLibre is built with them, and a change jumps the camera, marked
  // as the runtime's own move, so no camera event reports it.
  test("jumps to a new roll and elevation, reporting neither move", async () => {
    const spec = { style: STYLE, roll: 10, elevation: 50 };
    const handle = mountMap({
      spec,
      events: {
        moveend: { action: "moved", target: "page" },
        rollend: { action: "rolled", target: "page" },
      },
    });
    assert.deepEqual([handle.map.getRoll(), handle.map.getCenterElevation()], [10, 50]);

    handle.setSpec("map", { ...spec, roll: 25 });
    await settle();
    handle.setSpec("map", { ...spec, roll: 25, elevation: 300 });
    await settle();

    assert.deepEqual(handle.map.callsTo("jumpTo"), [
      [{ roll: 25 }, { holoMapReconciled: true }],
      [{ elevation: 300 }, { holoMapReconciled: true }],
    ]);
    assert.deepEqual([handle.map.getRoll(), handle.map.getCenterElevation()], [25, 300]);
    assert.deepEqual(dispatched, []);
    assert.deepEqual(logged.warnings, []);

    // The user's next roll is reported.
    handle.map.jumpTo({ roll: 5 });
    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["rolled", "moved"],
    );
  });

  // Like the other camera props, one set back to nil leaves the camera
  // where it is.
  test("leaves the roll and the elevation as they are when their props are set back to nil", async () => {
    const handle = mountMap({ spec: { style: STYLE, roll: 10, elevation: 50 } });

    handle.setSpec("map", { style: STYLE });
    await settle();

    assert.deepEqual(handle.map.callsTo("jumpTo"), []);
    assert.deepEqual([handle.map.getRoll(), handle.map.getCenterElevation()], [10, 50]);
  });

  // Every render that changes one definition reconciles them all. The drag
  // pattern HoloMap.Marker documents writes the marker's position back on
  // every drag event, while a source's GeoJSON, however large, stays as it
  // was, so only what changed is parsed.
  describe("parsing", () => {
    // The strings JSON.parse was handed while `change` ran and settled.
    async function parsedWhile(change) {
      const parse = mock.method(JSON, "parse");

      try {
        change();
        await settle();
        return parse.mock.calls.map((call) => call.arguments[0]);
      } finally {
        parse.mock.restore();
      }
    }

    test("parses only the definitions whose attributes changed", async () => {
      const depot = {
        kind: "marker",
        key: "depot",
        spec: { lngLat: [0, 0] },
        events: MARKER_EVENTS,
      };
      const handle = loadedCitiesMap([depot]);
      const [marker] = handle.map.markers;

      const parsed = await parsedWhile(() => handle.setSpec("depot", { lngLat: [1, 1] }));

      assert.deepEqual(parsed, [JSON.stringify({ lngLat: [1, 1] })]);
      assert.deepEqual(marker.getLngLat(), { lng: 1, lat: 1 });
    });

    test("parses nothing when only a definition's slot changes", async () => {
      const handle = mountMap({
        defs: [{ kind: "popup", key: "info", spec: { lngLat: [0, 0] }, content: "<p>One</p>" }],
      });
      const [popup] = handle.map.popups;

      const parsed = await parsedWhile(() => {
        handle.def("info").querySelector("[data-hm-content]").innerHTML = "<p>Two</p>";
      });

      assert.deepEqual(parsed, []);
      assert.equal(popup.html, "<p>Two</p>");
    });

    // HoloMap.JSON writes a float the way Elixir prints it, 1.0, where
    // JSON.stringify writes 1, so the map's events are told apart by the
    // attribute they came in, as every other definition's are.
    test("does not parse the map's events again while their attribute stays as it was", async () => {
      const handle = loadedCitiesMap();
      const events = '{"click":{"action":"picked","params":{"zoom":1.0},"target":"page"}}';
      handle.def("map", "map").setAttribute("data-hm-events", events);
      await settle();

      const circles = { ...CIRCLES.spec, paint: { "circle-radius": 6 } };
      const parsed = await parsedWhile(() => handle.setSpec("cities-circles", circles));

      assert.deepEqual(parsed, [JSON.stringify(circles)]);

      // The click is still heard, once, in the task after it.
      handle.map.fire("click", { lngLat: { lng: 1, lat: 2 }, point: { x: 3, y: 4 } });
      await nextTask();
      assert.deepEqual(dispatched.map(([action]) => action), ["picked"]);
    });
  });
});

describe("remove", () => {
  test("removes a layer whose definition goes away, keeping its source", async () => {
    const handle = loadedCitiesMap();

    handle.remove("cities-labels");
    await settle();

    assert.deepEqual(handle.map.callsTo("removeLayer"), [["cities-labels"]]);
    assert.deepEqual(handle.map.layerIds(), ["cities-circles"]);
    assert.ok(handle.map.getSource("cities"));
  });

  test("takes a source's layers off before the source itself", async () => {
    const handle = loadedCitiesMap();

    handle.remove("cities");
    handle.remove("cities-circles");
    handle.remove("cities-labels");
    await settle();

    assert.deepEqual(sequence(handle.map, ["removeLayer", "removeSource"]), [
      ["removeLayer", "cities-circles"],
      ["removeLayer", "cities-labels"],
      ["removeSource", "cities"],
    ]);
    assert.deepEqual(handle.map.layerIds(), []);
    assert.equal(handle.map.getSource("cities"), undefined);
  });

  test("takes markers, popups and controls off the map", async () => {
    const handle = mountMap({
      defs: [
        { kind: "marker", key: "pin", spec: { lngLat: [0, 0] } },
        { kind: "popup", key: "info", spec: { lngLat: [0, 0], html: "<p>Hi</p>" } },
        { kind: "control", key: "scale", spec: { control: "scale" } },
      ],
    });
    const controlNames = () => handle.map.controls.map(({ control }) => control.constructor.name);
    const { control } = handle.map.controls.find(
      (each) => each.control instanceof maplibre.ScaleControl,
    );

    handle.remove("pin");
    handle.remove("info");
    handle.remove("scale");
    await settle();

    assert.equal(handle.map.markers.size, 0);
    assert.equal(handle.map.popups.size, 0);
    assert.deepEqual(handle.map.callsTo("removeControl"), [[control]]);
    // MapLibre's own attribution control is not the runtime's to remove.
    assert.deepEqual(controlNames(), ["AttributionControl"]);
  });
});

// A reordered {%for} brings the definitions in a new order with nothing in
// them changed: Hologram moves the elements of keyed items, and writes each
// unkeyed item's attributes into the element at its new place. Layers stack in
// template order, and so do markers: each marker's element comes after, and is
// drawn over, those of the markers declared before it.
describe("definitions that move to another place in the template", () => {
  const HALO = {
    kind: "layer",
    key: "cities-halo",
    spec: { type: "circle", source: "cities", paint: { "circle-radius": 8 } },
  };

  // Moves the definition keyed `key` to just before the one keyed `before`,
  // or to the end, as Hologram moves a keyed loop item's element.
  const move = (handle, key, before) => {
    const element = handle.def(key);
    element.parentNode.insertBefore(element, before === undefined ? null : handle.def(before));
  };

  const markerOrder = (handle) => {
    const markers = [...handle.map.markers];
    return [...handle.map.getCanvasContainer().children]
      .map((element) => markers.find((marker) => marker.getElement() === element))
      .filter(Boolean)
      .map((marker) => marker.getLngLat().lng);
  };

  test("restacks the layers as the template now orders them, keeping each layer", async () => {
    const handle = loadedCitiesMap([HALO]);
    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-labels", "cities-halo"]);

    move(handle, "cities-halo", "cities-circles");
    move(handle, "cities-circles");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["cities-halo", "cities-labels", "cities-circles"]);
    assert.deepEqual(handle.map.callsTo("removeLayer"), []);
    assert.deepEqual(handle.map.callsTo("addLayer"), []);

    move(handle, "cities-halo");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["cities-labels", "cities-circles", "cities-halo"]);
    assert.deepEqual(handle.map.callsTo("removeLayer"), []);
  });

  // An unkeyed item's element stays where it is, and takes the attributes of
  // the item now at its place: the definitions carry their keys to new
  // elements, and arrive in the new order all the same.
  test("restacks a reorder written into the definitions' elements in place", async () => {
    const handle = loadedCitiesMap([HALO]);
    const [circles, labels, halo] = ["cities-circles", "cities-labels", "cities-halo"].map(
      (key) => handle.def(key),
    );
    const attributes = (element) =>
      ["data-hm-key", "data-hm-spec"].map((name) => [name, element.getAttribute(name)]);
    const [circlesAttributes, haloAttributes] = [circles, halo].map(attributes);

    haloAttributes.forEach(([name, value]) => circles.setAttribute(name, value));
    circlesAttributes.forEach(([name, value]) => halo.setAttribute(name, value));
    await settle();

    assert.equal(handle.def("cities-labels"), labels);
    assert.deepEqual(handle.map.layerIds(), ["cities-halo", "cities-labels", "cities-circles"]);
    assert.deepEqual(handle.map.callsTo("removeLayer"), []);
    assert.deepEqual(handle.map.callsTo("addLayer"), []);
    assert.equal(handle.map.callsTo("moveLayer").length, 2);
  });

  test("moves no layer when only a source moves", async () => {
    const handle = loadedCitiesMap();

    move(handle, "cities");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-labels"]);
    assert.deepEqual(handle.map.callsTo("moveLayer"), []);
  });

  test("moves the markers' elements as the template now orders them, keeping each marker", async () => {
    const handle = mountMap({
      defs: ["a", "b", "c"].map((key, at) => ({ kind: "marker", key, spec: { lngLat: [at, at] } })),
    });
    const markers = [...handle.map.markers];
    assert.deepEqual(markerOrder(handle), [0, 1, 2]);

    move(handle, "c", "a");
    move(handle, "a");
    await settle();

    assert.deepEqual(markerOrder(handle), [2, 1, 0]);
    assert.equal(handle.map.markers.size, 3);
    assert.ok(markers.every((marker) => handle.map.markers.has(marker)));

    move(handle, "c");
    await settle();

    assert.deepEqual(markerOrder(handle), [1, 0, 2]);
    assert.ok(markers.every((marker) => handle.map.markers.has(marker)));
  });

  // A circle layer on the cities source, keyed `key`.
  const dots = (key, spec = {}) => ({
    kind: "layer",
    key,
    spec: { type: "circle", source: "cities", paint: { "circle-radius": 4 }, ...spec },
  });

  const keys = (count, prefix) => Array.from({ length: count }, (_, at) => `${prefix}${at}`);

  // Counts the times the map reads its stack, which copies it.
  const countReads = (map) => {
    const reads = { count: 0 };
    const read = map.getLayersOrder.bind(map);

    map.getLayersOrder = () => {
      reads.count += 1;
      return read();
    };

    return reads;
  };

  // The elements taken out and put back among the canvas container's
  // children, in the order they were moved. Assert on what they stand for,
  // never on the elements: a failed assertion prints both sides, and each
  // element leads to the whole document, which it prints again from every
  // node it reaches.
  const watchMoves = (container) => {
    const moved = [];
    let depth = 0;

    ["insertBefore", "moveBefore", "appendChild"].forEach((name) => {
      const original = container[name];

      if (typeof original === "function") {
        container[name] = (node, ...rest) => {
          // insertBefore appends through appendChild: one move.
          if (depth === 0) {
            moved.push(node);
          }

          depth += 1;

          try {
            return original.call(container, node, ...rest);
          } finally {
            depth -= 1;
          }
        };
      }
    });

    return moved;
  };

  test("moves one layer, with one read of the stack, when one of fifty moves", async () => {
    const ids = keys(50, "l");
    const handle = mountMap({ defs: [SOURCE, ...ids.map((key) => dots(key))] });
    handle.map.loadStyle();
    assert.deepEqual(handle.map.layerIds(), ids);

    const reads = countReads(handle.map);
    handle.map.calls.length = 0;
    move(handle, "l49", "l0");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["l49", ...ids.slice(0, 49)]);
    assert.deepEqual(handle.map.callsTo("moveLayer"), [["l49", "l0"]]);
    assert.equal(reads.count, 1);

    reads.count = 0;
    handle.map.calls.length = 0;
    move(handle, "l49");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ids);
    assert.deepEqual(handle.map.callsTo("moveLayer"), [["l49", undefined]]);
    assert.equal(reads.count, 1);

    handle.map.calls.length = 0;
    move(handle, "l0");
    await settle();

    assert.deepEqual(handle.map.layerIds(), [...ids.slice(1), "l0"]);
    assert.deepEqual(handle.map.callsTo("moveLayer"), [["l0", undefined]]);

    handle.map.calls.length = 0;
    move(handle, "l0", "l1");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ids);
    assert.deepEqual(handle.map.callsTo("moveLayer"), [["l0", "l1"]]);
    assert.deepEqual(handle.map.callsTo("removeLayer"), []);
    assert.deepEqual(handle.map.callsTo("addLayer"), []);
  });

  test("moves one marker's element when one of fifty moves", async () => {
    const ids = keys(50, "m");
    const handle = mountMap({
      defs: ids.map((key, at) => ({ kind: "marker", key, spec: { lngLat: [at, 0] } })),
    });
    const markers = [...handle.map.markers];
    const moved = watchMoves(handle.map.getCanvasContainer());
    // The longitude of each marker whose element moved, which is its place
    // in the first order.
    const movedMarkers = () =>
      moved.map((element) => markers.find((marker) => marker.getElement() === element)?.getLngLat().lng);
    const first = ids.map((_, at) => at);

    move(handle, "m0");
    await settle();

    assert.deepEqual(markerOrder(handle), [...first.slice(1), 0]);
    assert.deepEqual(movedMarkers(), [0]);

    moved.length = 0;
    move(handle, "m0", "m1");
    await settle();

    assert.deepEqual(markerOrder(handle), first);
    assert.deepEqual(movedMarkers(), [0]);

    moved.length = 0;
    move(handle, "m49", "m0");
    await settle();

    assert.deepEqual(markerOrder(handle), [49, ...first.slice(0, 49)]);
    assert.deepEqual(movedMarkers(), [49]);
    assert.ok(markers.every((marker) => handle.map.markers.has(marker)));
  });

  // Each `before_id` names a layer of the template's: c, and a beneath it.
  // Reordered, the template stacks them as they are, and nothing moves.
  test("moves no layer when the reordered template stacks them as they are", async () => {
    const handle = mountMap({
      defs: [SOURCE, dots("a", { beforeId: "c" }), dots("b"), dots("c")],
    });
    handle.map.loadStyle();
    assert.deepEqual(handle.map.layerIds(), ["b", "a", "c"]);

    handle.map.calls.length = 0;
    move(handle, "b", "a");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["b", "a", "c"]);
    assert.deepEqual(handle.map.callsTo("moveLayer"), []);

    move(handle, "c", "b");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["a", "c", "b"]);
    assert.deepEqual(handle.map.callsTo("moveLayer"), [["b", undefined]]);
    assert.deepEqual(logged.errors, []);
  });

  test("keeps the layers beneath the base style's layer their before_id names", async () => {
    const handle = mountMap({
      defs: [
        SOURCE,
        dots("a", { beforeId: "places" }),
        dots("b", { beforeId: "places" }),
        dots("c"),
      ],
    });
    handle.map.loadStyle({
      layers: [
        { id: "water", type: "background" },
        { id: "places", type: "background" },
      ],
    });
    assert.deepEqual(handle.map.layerIds(), ["water", "a", "b", "places", "c"]);

    handle.map.calls.length = 0;
    move(handle, "b", "a");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["water", "b", "a", "places", "c"]);
    assert.equal(handle.map.callsTo("moveLayer").length, 1);

    handle.map.calls.length = 0;
    move(handle, "c", "b");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["water", "b", "a", "places", "c"]);
    assert.deepEqual(handle.map.callsTo("moveLayer"), []);
    assert.deepEqual(logged.errors, []);
  });

  test("leaves a layer the style took over where the style has it", async () => {
    const handle = mountMap({ defs: [SOURCE, dots("a"), dots("b"), dots("c")] });
    handle.map.loadStyle();
    handle.setSpec("map", { style: "https://tiles.test/other.json" });
    await settle();
    handle.map.loadStyle({
      layers: [
        { id: "b", type: "background" },
        { id: "land", type: "background" },
      ],
    });
    await settle();
    assert.deepEqual(handle.map.layerIds(), ["b", "land", "a", "c"]);

    handle.map.calls.length = 0;
    move(handle, "c", "a");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["b", "land", "c", "a"]);
    assert.deepEqual(handle.map.callsTo("moveLayer"), [["a", undefined]]);
  });

  test("restacks a reorder made while a new style loads once it has loaded", async () => {
    const handle = mountMap({ defs: [SOURCE, dots("a"), dots("b"), dots("c")] });
    handle.map.loadStyle();
    handle.setSpec("map", { style: "https://tiles.test/other.json" });
    await settle();

    move(handle, "c", "a");
    await settle();
    handle.map.loadStyle({ layers: [{ id: "land", type: "background" }] });
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["land", "c", "a", "b"]);
    assert.deepEqual(logged.errors, []);
  });

  test("restacks a reorder made while the WebGL context is lost once it is back", async () => {
    const handle = mountMap({ defs: [SOURCE, dots("a"), dots("b"), dots("c")] });
    handle.map.loadStyle();
    handle.map.loseContext();

    move(handle, "c", "a");
    await settle();
    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["c", "a", "b"]);
    assert.deepEqual(logged.errors, []);
  });

  test("restacks a reorder that comes with an added and a removed layer", async () => {
    const handle = mountMap({ defs: [SOURCE, dots("a"), dots("b"), dots("c")] });
    handle.map.loadStyle();
    handle.map.calls.length = 0;

    handle.remove("b");
    handle.add(dots("x"), "a");
    move(handle, "c", "x");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["c", "x", "a"]);
    assert.deepEqual(sequence(handle.map, ["addLayer", "removeLayer"]), [
      ["addLayer", "x"],
      ["removeLayer", "b"],
    ]);
    assert.deepEqual(logged.errors, []);
  });

  test("puts a layer that waited for its source in its place after a reorder", async () => {
    const waiting = { ...dots("w"), spec: { ...dots("w").spec, source: "later" } };
    const handle = mountMap({ defs: [SOURCE, dots("a"), waiting, dots("b")] });
    handle.map.loadStyle();

    move(handle, "b", "a");
    await settle();
    assert.deepEqual(handle.map.layerIds(), ["b", "a"]);

    handle.add({ kind: "source", key: "later", spec: { type: "geojson", data: POINTS } });
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["b", "a", "w"]);
    assert.deepEqual(logged.errors, []);
  });

  // Thirty reorders of ten layers, some beneath base-style layers and some
  // beneath each other: after each one, the stack is the one a map loading
  // the template in its new order builds, and no layer was taken off.
  test("ends each of many reorders with the stack a fresh map builds", async () => {
    const template = [
      dots("a"),
      dots("b", { beforeId: "places" }),
      dots("c", { beforeId: "f" }),
      dots("d"),
      dots("e", { beforeId: "water" }),
      dots("f"),
      dots("g", { beforeId: "places" }),
      dots("h", { beforeId: "c" }),
      dots("i"),
      dots("j"),
    ];
    const style = {
      layers: [
        { id: "water", type: "background" },
        { id: "roads", type: "background" },
        { id: "places", type: "background" },
      ],
    };
    const handle = mountMap({ defs: [SOURCE, ...template] });
    handle.map.loadStyle(style);

    let seed = 7;
    const random = (below) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % below;
    };

    for (let round = 0; round < 30; round += 1) {
      const order = handle.def("a").parentNode.children
        .map((element) => element.getAttribute("data-hm-key"))
        .filter((key) => key !== "map" && key !== "cities");
      const key = order[random(order.length)];
      const before = order[random(order.length)];
      move(handle, key, before === key ? undefined : before);
      await settle();

      const now = handle.def("a").parentNode.children
        .map((element) => element.getAttribute("data-hm-key"))
        .filter((each) => each !== "map" && each !== "cities");
      const fresh = mountMap({
        defs: [SOURCE, ...now.map((each) => template.find((def) => def.key === each))],
      });
      fresh.map.loadStyle(style);

      assert.deepEqual(handle.map.layerIds(), fresh.map.layerIds(), `round ${round}: ${now}`);
    }

    assert.deepEqual(handle.map.callsTo("removeLayer"), []);
    assert.deepEqual(logged.errors, []);
  });

  test("keeps each marker's popup through a reorder", async () => {
    const handle = mountMap({
      defs: [0, 1, 2].map((at) => ({
        kind: "marker",
        key: `m${at}`,
        spec: { lngLat: [at, 0], popup: { html: `<p>${at}</p>`, options: {} } },
      })),
    });
    const markers = [...handle.map.markers];
    const popups = markers.map((marker) => marker.getPopup());

    move(handle, "m2", "m0");
    await settle();

    assert.deepEqual(markerOrder(handle), [2, 0, 1]);
    assert.ok(popups.every(Boolean));
    assert.ok(markers.every((marker, at) => marker.getPopup() === popups[at]));
  });

  // Only a reorder restacks: what else changes leaves the stack as it is,
  // where a script of the page's or a late arrival put something.
  test("leaves a layer the page's script moved where it is until the list is reordered", async () => {
    const handle = loadedCitiesMap([HALO]);
    window.HoloMap.map(handle.cid).moveLayer("cities-halo", "cities-circles");
    assert.deepEqual(handle.map.layerIds(), ["cities-halo", "cities-circles", "cities-labels"]);

    handle.setSpec("cities-labels", { ...LABELS.spec, paint: { "text-color": "#333333" } });
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["cities-halo", "cities-circles", "cities-labels"]);

    move(handle, "cities-circles");
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["cities-labels", "cities-halo", "cities-circles"]);
  });

  // A marker the user is on, or a control in its slot content, holds keyboard
  // focus, which the browser takes from an element taken out of the document.
  // `focusInMovedMarker` puts a button inside the first of three markers'
  // elements, applies `prepare` to the canvas container, focuses the button,
  // or what `focus` returns, and moves that marker to the end of the list.
  const focusInMovedMarker = async (prepare = () => {}, focus = (button) => button) => {
    const handle = mountMap({
      defs: ["a", "b", "c"].map((key, at) => ({ kind: "marker", key, spec: { lngLat: [at, 0] } })),
    });
    const container = handle.map.getCanvasContainer();
    const [first] = handle.map.markers;
    const button = document.createElement("button");
    first.getElement().appendChild(button);
    prepare(container);
    focus(button).focus();

    move(handle, "a");
    await settle();

    assert.deepEqual(markerOrder(handle), [1, 2, 0]);
    return { button, container };
  };

  test("keeps focus in a marker's element a reorder moves", async () => {
    let moves = 0;
    const { button } = await focusInMovedMarker((container) => {
      const moveBefore = container.moveBefore;
      container.moveBefore = (...args) => {
        moves += 1;
        return moveBefore.apply(container, args);
      };
    });

    assert.equal(moves, 1);
    assert.ok(document.activeElement === button, "the button has focus");
  });

  test("gives focus back to the element in a moved marker that had it, without moveBefore", async () => {
    const { button } = await focusInMovedMarker((container) => {
      container.moveBefore = undefined;
    });

    assert.ok(document.activeElement === button, "the button has focus");
  });

  test("moves a marker's element with insertBefore when moveBefore refuses it", async () => {
    const { button } = await focusInMovedMarker((container) => {
      container.moveBefore = () => {
        throw new DOMException("refused", "HierarchyRequestError");
      };
    });

    assert.ok(document.activeElement === button, "the button has focus");
    assert.deepEqual(logged.errors, []);
  });

  test("leaves focus outside the moved markers where it is", async () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);

    const { button } = await focusInMovedMarker(
      (container) => {
        container.moveBefore = undefined;
      },
      () => outside,
    );

    assert.ok(document.activeElement === outside, "the outside button has focus");
    assert.ok(document.activeElement !== button);
    outside.remove();
  });

  test("leaves a marker added after the others on top until the list is reordered", async () => {
    const pin = (key, lng) => ({ kind: "marker", key, spec: { lngLat: [lng, 0] } });
    const handle = mountMap({ defs: [pin("a", 0), pin("c", 2)] });

    handle.add(pin("b", 1), "c");
    await settle();

    assert.deepEqual(markerOrder(handle), [0, 2, 1]);

    handle.setSpec("a", { lngLat: [0, 1] });
    await settle();

    assert.deepEqual(markerOrder(handle), [0, 2, 1]);

    move(handle, "a");
    await settle();

    assert.deepEqual(markerOrder(handle), [1, 2, 0]);
  });
});

// MapLibre refuses a layer whose source it does not hold. The runtime holds
// the layer back instead, and adds it when the source appears.
describe("layers waiting for their source", () => {
  test("adds a layer written above its source once the source is added", () => {
    const { map } = mountMap({ defs: [CIRCLES, SOURCE, LABELS] });

    map.loadStyle();

    assert.deepEqual(map.layerIds(), ["cities-circles", "cities-labels"]);
  });

  test("adds layers rendered without their source once the source is rendered", async () => {
    const handle = mountMap({ defs: [CIRCLES, LABELS] });
    handle.map.loadStyle();

    assert.deepEqual(handle.map.layerIds(), []);

    handle.add(SOURCE);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-labels"]);
  });

  test("restores a source's layers in declared order when it is rendered again", async () => {
    const handle = loadedCitiesMap();

    handle.remove("cities");
    await settle();

    assert.deepEqual(handle.map.layerIds(), []);
    assert.equal(handle.map.getSource("cities"), undefined);

    handle.add(SOURCE);
    await settle();

    assert.ok(handle.map.getSource("cities"));
    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-labels"]);
  });
});

// MapLibre's terrain draws from the source object it was given and throws for
// a source it does not hold. Terrain follows its DEM source instead.
describe("terrain and its source", () => {
  const DEM = {
    kind: "source",
    key: "dem",
    spec: { type: "raster-dem", tiles: ["https://dem.test/a/{z}/{x}/{y}.png"] },
  };

  const TERRAIN = { kind: "terrain", key: "terrain", spec: { source: "dem", exaggeration: 1.4 } };

  // Whether the map's terrain draws from the source the map now holds.
  function attached(map) {
    return Boolean(map.terrain) && map.terrain.source === map.getSource("dem");
  }

  test("keeps terrain on its DEM source when a structural change rebuilds the source", async () => {
    const handle = mountMap({ defs: [DEM, TERRAIN] });
    handle.map.loadStyle();

    handle.setSpec("dem", { ...DEM.spec, tileSize: 256 }, "source");
    await settle();

    assert.deepEqual(handle.map.callsTo("removeSource"), [["dem"]]);
    assert.equal(handle.map.getSource("dem").spec.tileSize, 256);
    assert.deepEqual(handle.map.getTerrain(), TERRAIN.spec);
    assert.ok(attached(handle.map));
  });

  test("keeps terrain turned on by the terrain control through a rebuild too", async () => {
    const handle = mountMap({ defs: [DEM] });
    handle.map.loadStyle();
    // What MapLibre's TerrainControl does when the user turns terrain on.
    handle.map.setTerrain({ source: "dem" });

    handle.setSpec("dem", { ...DEM.spec, encoding: "terrarium" }, "source");
    await settle();

    assert.deepEqual(handle.map.getTerrain(), { source: "dem" });
    assert.ok(attached(handle.map));
  });

  test("turns terrain off with a warning while its source is gone, and back on with it", async () => {
    const handle = mountMap({ defs: [DEM, TERRAIN] });
    handle.map.loadStyle();

    handle.remove("dem", "source");
    await settle();

    assert.equal(handle.map.getTerrain(), null);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /terrain/);
    assert.match(logged.warnings[0], /"dem"/);

    handle.add(DEM);
    await settle();

    assert.deepEqual(handle.map.getTerrain(), TERRAIN.spec);
    assert.ok(attached(handle.map));
  });

  test("takes terrain and its source off together without a warning", async () => {
    const handle = mountMap({ defs: [DEM, TERRAIN] });
    handle.map.loadStyle();

    handle.remove("dem", "source");
    handle.remove("terrain", "terrain");
    await settle();

    assert.equal(handle.map.getTerrain(), null);
    assert.equal(handle.map.getSource("dem"), undefined);
    assert.deepEqual(logged.warnings, []);
  });

  test("applies terrain written above its DEM source once the source is added", async () => {
    const handle = mountMap({ defs: [TERRAIN, DEM] });
    handle.map.loadStyle();

    assert.deepEqual(handle.map.getTerrain(), TERRAIN.spec);
    assert.ok(attached(handle.map));

    // And again on every new style, in the same order.
    handle.setSpec("map", { style: "https://tiles.test/dark.json" });
    await settle();
    handle.map.loadStyle();

    assert.deepEqual(handle.map.getTerrain(), TERRAIN.spec);
    assert.ok(attached(handle.map));
  });

  test("applies terrain rendered without its DEM source once the source is rendered", async () => {
    const handle = mountMap({ defs: [TERRAIN] });
    handle.map.loadStyle();

    assert.equal(handle.map.getTerrain(), null);

    handle.add(DEM);
    await settle();

    assert.deepEqual(handle.map.getTerrain(), TERRAIN.spec);
    assert.ok(attached(handle.map));
  });

  test("turns terrain off while it names a source that is not rendered", async () => {
    const handle = mountMap({ defs: [DEM, TERRAIN] });
    handle.map.loadStyle();

    const other = { source: "dem-2", exaggeration: 1.4 };
    handle.setSpec("terrain", other, "terrain");
    await settle();

    assert.equal(handle.map.getTerrain(), null);

    handle.add({ ...DEM, key: "dem-2" });
    await settle();

    assert.deepEqual(handle.map.getTerrain(), other);
    assert.equal(handle.map.terrain.source, handle.map.getSource("dem-2"));
  });
});

// An image loads asynchronously, and its responses can come back in any order.
describe("image loads", () => {
  const icon = (name) => `https://tiles.test/${name}.png`;

  // A map whose image requests wait for the test to finish them.
  function mapWithImage(url) {
    const handle = mountMap({ defs: [{ kind: "image", key: "pin", spec: { url } }] });
    handle.map.heldImages = [];
    handle.map.loadStyle();
    return handle;
  }

  test("keeps the image of the URL requested last, whatever order the loads finish in", async () => {
    const handle = mapWithImage(icon("a"));

    handle.setSpec("pin", { url: icon("b") }, "image");
    await settle();
    handle.setSpec("pin", { url: icon("c") }, "image");
    await settle();

    const [a, b, c] = handle.map.heldImages;
    a.finish();
    await settle();
    c.finish();
    await settle();
    b.finish();
    await settle();

    assert.equal(handle.map.images.get("pin").image.url, icon("c"));
  });

  // MapLibre's updateImage refuses an image whose size differs from the one
  // registered, and leaves that one in place.
  test("updates an image whose new URL has the same size, and replaces one of another", async () => {
    const options = { pixelRatio: 2 };
    const handle = mountMap({
      defs: [{ kind: "image", key: "pin", spec: { url: icon("a"), ...options } }],
    });
    handle.map.imageSizes[icon("wide")] = { width: 64, height: 32 };
    handle.map.loadStyle();
    await settle();

    const changes = ["addImage", "updateImage", "removeImage"];
    handle.map.calls.length = 0;
    handle.setSpec("pin", { url: icon("b"), ...options }, "image");
    await settle();

    assert.deepEqual(sequence(handle.map, changes), [["updateImage", "pin"]]);
    assert.equal(handle.map.images.get("pin").image.url, icon("b"));

    handle.map.calls.length = 0;
    handle.setSpec("pin", { url: icon("wide"), ...options }, "image");
    await settle();

    assert.equal(handle.map.images.get("pin").image.url, icon("wide"));
    assert.deepEqual(handle.map.images.get("pin").options, options);
    assert.deepEqual(sequence(handle.map, changes), [
      ["removeImage", "pin"],
      ["addImage", "pin"],
    ]);
  });

  test("does not register an image whose definition was removed while it loaded", async () => {
    const handle = mapWithImage(icon("a"));

    handle.remove("pin", "image");
    await settle();
    handle.map.heldImages[0].finish();
    await settle();

    assert.equal(handle.map.hasImage("pin"), false);

    // Rendered again, it loads for its new definition alone.
    handle.add({ kind: "image", key: "pin", spec: { url: icon("b") } });
    await settle();
    handle.map.heldImages[1].finish();
    await settle();

    assert.equal(handle.map.images.get("pin").image.url, icon("b"));
  });
});

// Layers stack in template order, `before_id` aside, and controls stack in a
// corner in declared order, however late each one reaches the map.
describe("order", () => {
  const HIGHLIGHT = {
    kind: "layer",
    key: "cities-highlight",
    spec: { type: "circle", source: "cities", paint: { "circle-radius": 9 } },
  };

  const HALO = { kind: "layer", key: "cities-halo", spec: { type: "circle", source: "cities" } };

  // Circles beneath the labels, which are declared after them.
  const CIRCLES_UNDER_LABELS = {
    ...CIRCLES,
    spec: { ...CIRCLES.spec, beforeId: "cities-labels" },
  };

  test("adds a layer rendered later at its place in the template", async () => {
    const handle = loadedCitiesMap();

    handle.add(HIGHLIGHT, "cities-labels");
    await settle();

    assert.deepEqual(handle.map.layerIds(), [
      "cities-circles",
      "cities-highlight",
      "cities-labels",
    ]);
  });

  test("re-adds a layer whose type changes at its place", async () => {
    const handle = loadedCitiesMap();

    handle.setSpec("cities-circles", { type: "heatmap", source: "cities" });
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-labels"]);
  });

  test("keeps the layers of a rebuilt source where they were", async () => {
    const handle = mountMap({
      defs: [
        SOURCE,
        CIRCLES,
        { kind: "source", key: "roads", spec: { type: "geojson", data: POINTS } },
        { kind: "layer", key: "roads-lines", spec: { type: "line", source: "roads" } },
        LABELS,
      ],
    });
    handle.map.loadStyle();

    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "roads-lines", "cities-labels"]);

    handle.setSpec("cities", { type: "geojson", data: POINTS, buffer: 64 });
    await settle();

    assert.deepEqual(handle.map.callsTo("removeSource"), [["cities"]]);
    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "roads-lines", "cities-labels"]);
  });

  test("moves a layer when its before_id changes", async () => {
    const handle = mountMap({ defs: [SOURCE, CIRCLES, LABELS] });
    handle.map.loadStyle({
      layers: [
        { id: "water", type: "background" },
        { id: "places", type: "background" },
      ],
    });

    handle.setSpec("cities-circles", { ...CIRCLES.spec, beforeId: "places" });
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["water", "cities-circles", "places", "cities-labels"]);

    handle.setSpec("cities-circles", CIRCLES.spec);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["water", "places", "cities-circles", "cities-labels"]);
    assert.deepEqual(handle.map.callsTo("removeLayer"), []);
  });

  test("puts a layer beneath a before_id layer declared after it", () => {
    const { map } = mountMap({ defs: [SOURCE, CIRCLES_UNDER_LABELS, HALO, LABELS] });

    map.loadStyle();

    assert.deepEqual(map.layerIds(), ["cities-halo", "cities-circles", "cities-labels"]);
  });

  test("puts a layer beneath its before_id layer once that layer is rendered", async () => {
    const handle = mountMap({ defs: [SOURCE, CIRCLES_UNDER_LABELS, HALO] });
    handle.map.loadStyle();

    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-halo"]);

    handle.add(LABELS);
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["cities-halo", "cities-circles", "cities-labels"]);
  });

  test("puts layers that share a before_id beneath it in declared order", async () => {
    const underLabels = (layer) => ({
      ...layer,
      spec: { ...layer.spec, beforeId: "cities-labels" },
    });
    const handle = mountMap({ defs: [SOURCE, CIRCLES_UNDER_LABELS, underLabels(HALO), HIGHLIGHT] });
    handle.map.loadStyle();

    handle.add(LABELS);
    await settle();

    assert.deepEqual(handle.map.layerIds(), [
      "cities-highlight",
      "cities-circles",
      "cities-halo",
      "cities-labels",
    ]);
  });

  const control =(key, name, position, options = {}) => ({
    kind: "control",
    key,
    spec: { control: name, position, ...options },
  });

  // The controls in a corner, top to bottom, by class.
  const corner = (map, position) =>
    map.controlsIn(position).map((each) => each.constructor.name);

  test("keeps a control's place in its corner when an update replaces it", async () => {
    const handle = mountMap({
      defs: [
        control("nav", "navigation", "top-right"),
        control("full", "fullscreen", "top-right"),
        control("scale", "scale", "bottom-left"),
        control("attribution", "attribution", "bottom-left"),
      ],
    });

    // A bottom corner stacks upwards: the first declared sits at the edge.
    assert.deepEqual(corner(handle.map, "top-right"), ["NavigationControl", "FullscreenControl"]);
    assert.deepEqual(corner(handle.map, "bottom-left"), ["AttributionControl", "ScaleControl"]);

    handle.setSpec("nav", { control: "navigation", position: "top-right", showCompass: false });
    handle.setSpec("scale", { control: "scale", position: "bottom-left", unit: "imperial" });
    await settle();

    assert.deepEqual(corner(handle.map, "top-right"), ["NavigationControl", "FullscreenControl"]);
    assert.deepEqual(corner(handle.map, "bottom-left"), ["AttributionControl", "ScaleControl"]);
    assert.deepEqual(handle.map.controlsIn("top-right")[0].options, { showCompass: false });
    assert.deepEqual(handle.map.controlsIn("bottom-left")[1].options, { unit: "imperial" });
  });

  test("adds a control rendered later at its place in its corner", async () => {
    const handle = mountMap({
      defs: [
        control("nav", "navigation", "top-right"),
        control("locate", "geolocate", "top-right"),
        control("scale", "scale", "bottom-left"),
        control("attribution", "attribution", "bottom-left"),
      ],
    });

    handle.add(control("full", "fullscreen", "top-right"), "locate");
    handle.add(control("globe", "globe", "bottom-left"), "attribution");
    await settle();

    assert.deepEqual(corner(handle.map, "top-right"), [
      "NavigationControl",
      "FullscreenControl",
      "GeolocateControl",
    ]);
    assert.deepEqual(corner(handle.map, "bottom-left"), [
      "AttributionControl",
      "GlobeControl",
      "ScaleControl",
    ]);
  });
});

describe("kind change", () => {
  test("replaces the object when a key is reused for a different kind", async () => {
    const handle = mountMap({ defs: [{ kind: "marker", key: "spot", spec: { lngLat: [0, 0] } }] });
    handle.map.loadStyle();

    const element = handle.def("spot");
    element.setAttribute("data-hm", "popup");
    element.setAttribute("data-hm-spec", JSON.stringify({ lngLat: [0, 0], html: "<p>Spot</p>" }));
    await settle();

    assert.equal(handle.map.markers.size, 0);
    assert.equal(handle.map.popups.size, 1);
    assert.equal([...handle.map.popups][0].html, "<p>Spot</p>");
  });

  test("keeps the new object when a key changes kind before the style has loaded", async () => {
    const handle = mountMap({
      defs: [{ kind: "source", key: "spot", spec: { type: "geojson", data: POINTS } }],
    });

    const element = handle.def("spot");
    element.setAttribute("data-hm", "marker");
    element.setAttribute("data-hm-spec", JSON.stringify({ lngLat: [1, 2] }));
    element.setAttribute(
      "data-hm-events",
      JSON.stringify({ click: { action: "spotted", target: "page" } }),
    );
    await settle();
    handle.map.loadStyle();

    const [marker] = handle.map.markers;
    assert.equal(handle.map.markers.size, 1);
    assert.equal(handle.map.getSource("spot"), undefined);

    await userClick(marker.getElement());
    assert.deepEqual(dispatched, [["spotted", "page", { lng_lat: [1, 2] }]]);

    handle.remove("spot");
    await settle();

    assert.equal(handle.map.markers.size, 0);
  });
});

// MapLibre keeps sources, layers and images apart, so one id can name one of
// each, and terrain and sky are not named at all.
describe("shared ids", () => {
  const PARCELS = {
    kind: "source",
    key: "parcels",
    spec: { type: "geojson", data: POINTS },
  };

  const PARCELS_FILL = {
    kind: "layer",
    key: "parcels",
    spec: { type: "fill", source: "parcels", paint: { "fill-color": "#3b82f6" } },
  };

  const REBUILDS = ["addSource", "removeSource", "addLayer", "removeLayer"];

  test("keeps a source and a layer that share an id, across re-renders", async () => {
    const handle = mountMap({ defs: [PARCELS, PARCELS_FILL] });
    handle.map.loadStyle();

    assert.deepEqual(handle.map.getSource("parcels").spec, PARCELS.spec);
    assert.deepEqual(handle.map.layerIds(), ["parcels"]);

    handle.map.calls.length = 0;
    const red = { ...PARCELS_FILL.spec, paint: { "fill-color": "#ef4444" } };
    handle.setSpec("parcels", red, "layer");
    handle.setSpec("parcels", { type: "geojson", data: MORE_POINTS }, "source");
    await settle();

    assert.deepEqual(sequence(handle.map, REBUILDS), []);
    assert.deepEqual(handle.map.callsTo("setPaintProperty"), [
      ["parcels", "fill-color", "#ef4444"],
    ]);
    assert.deepEqual(handle.map.callsTo("setData"), [["parcels", MORE_POINTS]]);
    assert.deepEqual(handle.map.layerIds(), ["parcels"]);
  });

  test("keeps an image, a source and a layer that share an id", async () => {
    const handle = mountMap({
      defs: [
        { kind: "image", key: "stops", spec: { url: "https://tiles.test/stop.png" } },
        { kind: "source", key: "stops", spec: { type: "geojson", data: POINTS } },
        {
          kind: "layer",
          key: "stops",
          spec: { type: "symbol", source: "stops", layout: { "icon-image": "stops" } },
        },
      ],
    });
    handle.map.loadStyle();
    await settle();

    assert.equal(handle.map.images.get("stops").image.url, "https://tiles.test/stop.png");
    assert.ok(handle.map.getSource("stops"));
    assert.deepEqual(handle.map.layerIds(), ["stops"]);
  });

  test("keeps layers called terrain and sky next to the Terrain and Sky components", async () => {
    const terrain = { source: "dem", exaggeration: 1.4 };
    const sky = { "sky-color": "#199EF3" };
    const handle = mountMap({
      defs: [
        { kind: "source", key: "dem", spec: { type: "raster-dem", tiles: ["https://dem.test"] } },
        { kind: "layer", key: "terrain", spec: { type: "hillshade", source: "dem" } },
        { kind: "terrain", key: "terrain", spec: terrain },
        { kind: "layer", key: "sky", spec: { type: "background" } },
        { kind: "sky", key: "sky", spec: sky },
      ],
    });
    handle.map.loadStyle();

    assert.deepEqual(handle.map.callsTo("setTerrain"), [[terrain]]);
    assert.deepEqual(handle.map.callsTo("setSky"), [[sky]]);
    assert.deepEqual(handle.map.layerIds(), ["terrain", "sky"]);

    handle.map.calls.length = 0;
    handle.setSpec("terrain", { ...terrain, exaggeration: 2 }, "terrain");
    await settle();

    assert.deepEqual(handle.map.callsTo("setTerrain"), [[{ ...terrain, exaggeration: 2 }]]);
    assert.deepEqual(sequence(handle.map, REBUILDS), []);
    assert.deepEqual(handle.map.layerIds(), ["terrain", "sky"]);
  });
});

describe("style reload", () => {
  const DARK = "https://tiles.test/dark.json";

  // What a style URL serves when a test plays it arriving.
  const BASEMAP = { layers: [{ id: "background", type: "background" }] };

  // MapLibre's serialize() leaves `centerAltitude` out and setState has no
  // operation for setCenterAltitude, so a style that sets it is never diffed:
  // MapLibre rebuilds it from scratch.
  const UNDIFFABLE = { ...BASEMAP, centerAltitude: 0 };

  const PIN = { kind: "image", key: "pin", spec: { url: "https://tiles.test/pin.png" } };
  const DEM = {
    kind: "source",
    key: "dem",
    spec: { type: "raster-dem", tiles: ["https://dem.test/{z}/{x}/{y}.png"] },
  };
  const TERRAIN = { kind: "terrain", key: "terrain", spec: { source: "dem", exaggeration: 1.4 } };
  const SKY = { kind: "sky", key: "sky", spec: { "sky-color": "#199EF3" } };

  // Changes the map's `style` prop, and lets the runtime act on it.
  async function changeStyle(handle, style = DARK) {
    handle.setSpec("map", { style });
    await settle();
  }

  // A map with everything style-scoped a page can declare, its first style
  // and its image loaded.
  async function loadedEverythingMap() {
    const handle = mountMap({ defs: [SOURCE, CIRCLES, LABELS, PIN, DEM, TERRAIN, SKY] });
    handle.map.loadStyle();
    await settle();
    handle.map.calls.length = 0;
    return handle;
  }

  test("asks MapLibre to diff the new style, and keeps its own sources and layers", async () => {
    const handle = loadedCitiesMap([{ kind: "marker", key: "pin", spec: { lngLat: [0, 0] } }]);
    const [marker] = handle.map.markers;
    const source = handle.map.getSource("cities");
    const circles = handle.map.getLayer("cities-circles");

    await changeStyle(handle);
    const [[style, options], ...more] = handle.map.callsTo("setStyle");

    assert.equal(style, DARK);
    assert.equal(options.diff, true);
    assert.equal(typeof options.transformStyle, "function");
    assert.deepEqual(more, []);

    handle.map.calls.length = 0;
    handle.map.loadStyle(BASEMAP);

    // MapLibre kept them, so nothing is declared again.
    assert.deepEqual(
      sequence(handle.map, ["addSource", "addLayer", "removeSource", "removeLayer", "moveLayer"]),
      [],
    );
    assert.equal(handle.map.getSource("cities"), source);
    assert.equal(handle.map.getLayer("cities-circles"), circles);
    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-labels"]);
    assert.deepEqual([...handle.map.markers], [marker]);
    assert.deepEqual(handle.map.warnings, []);
  });

  test("places its layers in the new style in template order, beneath their before_id", async () => {
    const circles = { ...CIRCLES, spec: { ...CIRCLES.spec, beforeId: "water" } };
    // The new style has no "roads", so these labels go on top.
    const labels = { ...LABELS, spec: { ...LABELS.spec, beforeId: "roads" } };
    const halo = {
      kind: "layer",
      key: "cities-halo",
      spec: { type: "circle", source: "cities", beforeId: "cities-labels" },
    };
    const handle = mountMap({ defs: [SOURCE, circles, labels, halo] });
    handle.map.loadStyle({
      layers: [
        { id: "water", type: "background" },
        { id: "roads", type: "background" },
      ],
    });

    assert.deepEqual(handle.map.layerIds(), [
      "cities-circles",
      "water",
      "cities-halo",
      "cities-labels",
      "roads",
    ]);

    await changeStyle(handle);
    handle.map.loadStyle({
      layers: [
        { id: "background", type: "background" },
        { id: "water", type: "background" },
        { id: "place-labels", type: "background" },
      ],
    });

    assert.deepEqual(handle.map.layerIds(), [
      "background",
      "cities-circles",
      "water",
      "place-labels",
      "cities-halo",
      "cities-labels",
    ]);
  });

  test("keeps its images, terrain and sky through a diffed change, setting none again", async () => {
    const handle = await loadedEverythingMap();
    const dem = handle.map.getSource("dem");

    await changeStyle(handle);
    handle.map.calls.length = 0;
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(
      sequence(handle.map, ["loadImage", "addImage", "removeImage", "setTerrain", "setSky"]),
      [],
    );
    assert.ok(handle.map.hasImage("pin"));
    assert.equal(handle.map.getSource("dem"), dem);
    assert.deepEqual(handle.map.getTerrain(), TERRAIN.spec);
    assert.equal(handle.map.terrain.source, dem);
    assert.deepEqual(handle.map.getSky(), SKY.spec);
    assert.deepEqual(logged.warnings, []);
  });

  test("keeps a layer's events bound through a diffed change", async () => {
    const picked = { click: { action: "picked", target: "page" } };
    const handle = mountMap({ defs: [SOURCE, { ...CIRCLES, events: picked }] });
    handle.map.loadStyle();
    handle.map.featuresUnderPointer = { "cities-circles": [{ id: 1, properties: {} }] };

    await changeStyle(handle);
    handle.map.loadStyle(BASEMAP);
    await userClick(handle.map.getCanvasContainer());

    assert.equal(handle.map.listenerCount("click", "cities-circles"), 1);
    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["picked"],
    );
  });

  // As a rebuild does: the rendered props are the source of truth.
  test("sets its layers back to their props after a diffed change", async () => {
    const handle = loadedCitiesMap();
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);
    invoke(handle.cid, "setLayoutProperty", ["cities-labels", "visibility", "none"]);
    invoke(handle.cid, "setFilter", ["cities-labels", ["has", "name"]]);

    await changeStyle(handle);
    handle.map.loadStyle(BASEMAP);

    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 4);
    assert.equal(handle.map.getLayer("cities-labels").layout.visibility, undefined);
    assert.ok(!handle.map.getLayer("cities-labels").filter);
  });

  // MapLibre's terrain holds the source object it was given, and its diff
  // does not set an unchanged terrain again when it replaces that source.
  test("puts terrain back on a style's source that the new style changes", async () => {
    const dem = { type: "raster-dem", tiles: ["https://dem.test/{z}/{x}/{y}.png"] };
    const handle = mountMap({ defs: [TERRAIN] });
    handle.map.loadStyle({ sources: { dem } });

    await changeStyle(handle);
    handle.map.loadStyle({ sources: { dem: { ...dem, tileSize: 512 } } });

    assert.deepEqual(handle.map.getTerrain(), TERRAIN.spec);
    assert.equal(handle.map.terrain.source, handle.map.getSource("dem"));
  });

  test("leaves off a layer on a source the new style lacks, until a style brings it", async () => {
    const tiles = { type: "vector", url: "https://tiles.test/basemap.json" };
    const buildings = {
      kind: "layer",
      key: "buildings",
      spec: { type: "fill", source: "basemap", "source-layer": "building" },
    };
    const handle = mountMap({ defs: [SOURCE, CIRCLES, buildings] });
    handle.map.loadStyle({ sources: { basemap: tiles } });

    await changeStyle(handle);
    handle.map.loadStyle(BASEMAP);

    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles"]);

    await changeStyle(handle, STYLE);
    handle.map.loadStyle({ sources: { basemap: tiles }, layers: BASEMAP.layers });

    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "buildings"]);
    assert.deepEqual(logged.warnings, []);
  });

  test("diffs only the style asked for last when the style changes again while it is fetched", async () => {
    const handle = loadedCitiesMap();

    await changeStyle(handle);
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);
    await changeStyle(handle, "https://tiles.test/light.json");

    assert.deepEqual(
      handle.map.callsTo("setStyle").map(([style, options]) => [style, options.diff]),
      [
        [DARK, true],
        ["https://tiles.test/light.json", true],
      ],
    );
    assert.deepEqual(handle.map.callsTo("setPaintProperty"), []);

    handle.map.loadStyle(BASEMAP);

    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-labels"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  test("goes on with the work it held when the diff leaves the style as it was", async () => {
    const handle = loadedCitiesMap();

    await changeStyle(handle);
    handle.add({ kind: "layer", key: "cities-halo", spec: { type: "circle", source: "cities" } });
    await settle();
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);

    assert.equal(handle.map.getLayer("cities-halo"), undefined);

    // The same style again: MapLibre has nothing to change and says nothing.
    handle.map.loadStyle({});
    await settle();

    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-labels", "cities-halo"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  test("goes on with the work it held on the old style when the new one fails validation", async () => {
    const handle = loadedCitiesMap();

    await changeStyle(handle);
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);
    handle.map.loadStyle({ layers: [{ id: "lost", type: "circle", source: "nowhere" }] });
    await settle();

    assert.match(logged.errors.splice(0).join("\n"), /layers\.lost: source "nowhere" not found/);
    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-labels"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  test("declares everything again in template order when MapLibre cannot diff the new style", async () => {
    const handle = await loadedEverythingMap();

    await changeStyle(handle);
    handle.map.loadStyle(UNDIFFABLE);

    assert.match(handle.map.warnings[0], /Unimplemented: setCenterAltitude/);
    assert.deepEqual(sequence(handle.map, ["addSource", "addLayer"]), []);

    handle.map.calls.length = 0;
    // The rebuilt style arrives.
    handle.map.loadStyle();
    await settle();

    assert.deepEqual(sequence(handle.map, ["addSource", "addLayer"]), [
      ["addSource", "cities"],
      ["addLayer", "cities-circles"],
      ["addLayer", "cities-labels"],
      ["addSource", "dem"],
    ]);
    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-labels"]);
    assert.ok(handle.map.hasImage("pin"));
    assert.deepEqual(handle.map.callsTo("setTerrain"), [[TERRAIN.spec]]);
    assert.equal(handle.map.terrain.source, handle.map.getSource("dem"));
    assert.deepEqual(handle.map.callsTo("setSky"), [[SKY.spec]]);
    assert.deepEqual(logged.warnings, []);
  });

  test("builds the new style from scratch while the first one is still loading", async () => {
    const handle = mountMap({ defs: [SOURCE, CIRCLES, LABELS] });

    await changeStyle(handle);

    // MapLibre cannot diff against a style it has not loaded.
    assert.deepEqual(handle.map.callsTo("setStyle"), [[DARK, { diff: false, globalState: {} }]]);

    handle.map.loadStyle(BASEMAP);

    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-labels"]);
  });

  test("leaves an id the new style already uses to that style, with a warning", () => {
    // Only the source is declared. Layers on it would be re-added to the
    // style's vector source, which refuses a layer with no "source-layer".
    const handle = mountMap({ defs: [SOURCE] });
    handle.map.loadStyle();
    handle.map.calls.length = 0;

    handle.map.loadStyle({
      sources: { cities: { type: "vector", url: "https://tiles.test/cities.json" } },
    });

    assert.deepEqual(handle.map.callsTo("addSource"), []);
    assert.equal(handle.map.getSource("cities").type, "vector");
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /the new style already defines a source called "cities"/);
  });

  test("leaves an unchanged inline style alone when another map prop changes", async () => {
    const inline = { version: 8, sources: {}, layers: [{ id: "background", type: "background" }] };
    const handle = mountMap({ spec: { style: inline, zoom: 3 }, defs: [SOURCE, CIRCLES, LABELS] });
    handle.map.loadStyle(inline);
    handle.map.calls.length = 0;

    handle.setSpec("map", { style: inline, zoom: 5 });
    await settle();

    // Set again, MapLibre would diff it against the map and take off every
    // source and layer the style itself does not carry.
    assert.deepEqual(handle.map.callsTo("setStyle"), []);
    assert.deepEqual(sequence(handle.map, ["addSource", "addLayer"]), []);
    assert.deepEqual(handle.map.callsTo("jumpTo"), [[{ zoom: 5 }, { holoMapReconciled: true }]]);
    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-labels"]);

    const changed = { ...inline, layers: [{ id: "land", type: "background" }] };
    handle.setSpec("map", { style: changed, zoom: 5 });
    await settle();

    // An inline style is diffed at once.
    assert.deepEqual(
      handle.map.callsTo("setStyle").map(([style, options]) => [style, options.diff]),
      [[changed, true]],
    );
    assert.deepEqual(handle.map.layerIds(), ["land", "cities-circles", "cities-labels"]);
  });

  test("holds definitions and HoloMap.API calls that come while a new style loads", async () => {
    const handle = loadedCitiesMap();

    handle.setSpec("map", { style: DARK });
    await settle();
    handle.add({ kind: "layer", key: "cities-halo", spec: { type: "circle", source: "cities" } });
    await settle();
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);

    handle.map.loadStyle(BASEMAP);

    assert.deepEqual(handle.map.layerIds(), [
      "background",
      "cities-circles",
      "cities-labels",
      "cities-halo",
    ]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  test("changes the style for HoloMap.API.set_style/2 the same way", () => {
    const handle = loadedCitiesMap();

    invoke(handle.cid, "setStyle", [DARK, { diff: true }]);
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);

    assert.deepEqual(
      handle.map.callsTo("setStyle").map(([style, options]) => [style, options.diff]),
      [[DARK, true]],
    );
    assert.deepEqual(handle.map.callsTo("setPaintProperty"), []);

    handle.map.loadStyle(BASEMAP);

    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-labels"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  test("builds the new style from scratch for set_style/3 with diff: false", () => {
    const handle = loadedCitiesMap();

    invoke(handle.cid, "setStyle", [DARK, { diff: false }]);
    invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);

    assert.deepEqual(handle.map.callsTo("setStyle"), [[DARK, { diff: false, globalState: {} }]]);

    handle.map.calls.length = 0;
    handle.map.loadStyle(BASEMAP);

    assert.deepEqual(sequence(handle.map, ["addSource", "addLayer"]), [
      ["addSource", "cities"],
      ["addLayer", "cities-circles"],
      ["addLayer", "cities-labels"],
    ]);
    assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-labels"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  test("runs the calls queued after a set_style/2 on the style it asked for", () => {
    const { cid, map } = mountMap({ defs: [SOURCE, CIRCLES, LABELS] });

    invoke(cid, "setStyle", [DARK, { diff: true }]);
    invoke(cid, "setPaintProperty", ["cities-circles", "circle-radius", 9]);
    map.loadStyle();

    assert.deepEqual(map.callsTo("setPaintProperty"), []);

    map.loadStyle({ layers: [{ id: "background", type: "background" }] });

    assert.deepEqual(map.layerIds(), ["background", "cities-circles", "cities-labels"]);
    assert.equal(map.getLayer("cities-circles").paint["circle-radius"], 9);
  });

  test("leaves the layers of a source the new style took over off the map, naming them", async () => {
    const handle = loadedCitiesMap();

    handle.setSpec("map", { style: DARK });
    await settle();
    handle.map.calls.length = 0;
    // A basemap's vector source refuses a layer with no "source-layer".
    handle.map.loadStyle({
      sources: { cities: { type: "vector", url: "https://tiles.test/cities.json" } },
    });

    assert.deepEqual(handle.map.callsTo("addLayer"), []);
    assert.deepEqual(handle.map.layerIds(), []);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /the new style already defines a source called "cities"/);
    assert.match(logged.warnings[0], /"cities-circles", "cities-labels"/);

    // Nor does a later change to one of them put it on the style's source.
    handle.setSpec("cities-circles", { ...CIRCLES.spec, paint: { "circle-radius": 6 } });
    await settle();

    assert.deepEqual(handle.map.layerIds(), []);
  });

  // The id stays the style's until the style changes again, so nothing the
  // component of that id does reaches the style's source.
  test("leaves a source the new style took over to it when its component changes or goes", async () => {
    const handle = mountMap({ defs: [SOURCE] });
    handle.map.loadStyle();
    handle.setSpec("map", { style: DARK });
    await settle();
    handle.map.loadStyle({ sources: { cities: { type: "geojson", data: POINTS, maxzoom: 12 } } });
    const theirs = handle.map.getSource("cities");
    handle.map.calls.length = 0;

    handle.setSpec("cities", { type: "geojson", data: MORE_POINTS }, "source");
    await settle();
    handle.setSpec("cities", { type: "geojson", data: MORE_POINTS, cluster: true }, "source");
    await settle();
    handle.remove("cities", "source");
    await settle();

    assert.deepEqual(sequence(handle.map, ["setData", "removeSource", "addSource"]), []);
    assert.equal(handle.map.getSource("cities"), theirs);
  });

  test("leaves a layer the new style took over to it, whatever its component does", async () => {
    const circles = { ...CIRCLES, spec: { ...CIRCLES.spec, beforeId: "water" } };
    const labels = { ...LABELS, spec: { ...LABELS.spec, beforeId: "cities-circles" } };
    const handle = mountMap({ defs: [SOURCE, circles, labels] });
    handle.map.loadStyle();
    handle.setSpec("map", { style: DARK });
    await settle();

    const theirs = { id: "cities-labels", type: "background", paint: {}, layout: {} };
    handle.map.loadStyle({ layers: [{ id: "water", type: "background" }, theirs] });

    // Its component's before_id does not move it.
    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "water", "cities-labels"]);

    handle.map.calls.length = 0;
    const layout = { "text-field": ["get", "name"], "text-size": 14 };
    handle.setSpec("cities-labels", { ...labels.spec, layout }, "layer");
    await settle();
    // A structural change to the source takes its own layers off and back on.
    handle.setSpec("cities", { ...SOURCE.spec, buffer: 64 }, "source");
    await settle();
    handle.remove("cities-labels", "layer");
    await settle();

    const touched = handle.map.calls.filter(
      ([, target]) => target === "cities-labels" || (target && target.id === "cities-labels"),
    );
    assert.deepEqual(touched, []);
    assert.equal(handle.map.getLayer("cities-labels").type, "background");
    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "water", "cities-labels"]);
  });
});

describe("ids the style already holds", () => {
  const DARK = "https://tiles.test/dark.json";
  const PICKED = { click: { action: "picked", target: "page" } };

  const WATER = {
    kind: "layer",
    key: "water",
    spec: { type: "fill", source: "cities" },
    events: PICKED,
  };

  // A style with a GeoJSON source called "cities" and a layer called "water".
  const THEIRS = {
    sources: { cities: { type: "geojson", data: POINTS } },
    layers: [{ id: "water", type: "background" }],
  };

  // The source and the "water" layer are the style's: their components warn
  // once each, listen to nothing, and change or remove nothing on the map.
  async function assertLeftToStyle(handle) {
    const source = handle.map.getSource("cities");

    assert.equal(logged.warnings.length, 2);
    assert.match(logged.warnings[0], /the style already defines a source called "cities"/);
    // On the style's source a layer would draw the style's data.
    assert.match(logged.warnings[0], /its layers "cities-circles" stay off the map/);
    assert.match(logged.warnings[1], /the style already defines a layer called "water"/);
    assert.deepEqual(handle.map.layerIds(), ["water"]);
    assert.equal(handle.map.listenerCount("click", "water"), 0);

    handle.map.calls.length = 0;
    handle.setSpec("cities", { type: "geojson", data: MORE_POINTS }, "source");
    handle.setSpec("water", { ...WATER.spec, paint: { "fill-opacity": 0.5 } });
    await settle();
    handle.setSpec("cities", { type: "geojson", data: MORE_POINTS, cluster: true }, "source");
    handle.setSpec("water", { ...WATER.spec, type: "line" });
    await settle();
    handle.remove("water");
    handle.remove("cities", "source");
    await settle();

    assert.deepEqual(handle.map.calls, []);
    assert.equal(handle.map.getSource("cities"), source);
    assert.equal(handle.map.getLayer("water").type, "background");
    assert.equal(logged.warnings.length, 2);
  }

  test("leaves a source and a layer to the first style when it holds their ids", async () => {
    const handle = mountMap({ defs: [SOURCE, CIRCLES, WATER] });
    handle.map.loadStyle(THEIRS);

    await assertLeftToStyle(handle);
  });

  test("leaves a source and a layer to the style when they render after it holds their ids", async () => {
    const handle = mountMap();
    handle.map.loadStyle(THEIRS);

    [SOURCE, CIRCLES, WATER].forEach((def) => handle.add(def));
    await settle();

    await assertLeftToStyle(handle);
  });

  // A layer can draw from a source of the style's, and one that did before
  // the source's component rendered is still on the map.
  test("names only the layers that stay off the map when a later source's id is the style's", async () => {
    const handle = mountMap({ defs: [CIRCLES] });
    handle.map.loadStyle({ sources: THEIRS.sources });

    handle.add(SOURCE, "cities-circles");
    handle.add(LABELS);
    await settle();

    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /, and its layers "cities-labels" stay off the map\./);
    assert.deepEqual(handle.map.layerIds(), ["cities-circles"]);
  });

  test("unbinds a layer's events while a new style holds its id, and binds them once it is free", async () => {
    const handle = mountMap({ defs: [SOURCE, { ...CIRCLES, events: PICKED }] });
    handle.map.loadStyle();
    handle.map.featuresUnderPointer = {
      "cities-circles": [{ id: 1, properties: {}, geometry: null }],
    };

    handle.setSpec("map", { style: DARK });
    await settle();
    handle.map.loadStyle({ layers: [{ id: "cities-circles", type: "background" }] });

    assert.equal(handle.map.listenerCount("click", "cities-circles"), 0);

    // Nor does a change to its events bind them to the style's layer.
    const chosen = { click: { action: "chosen", target: "page" } };
    handle.def("cities-circles", "layer").setAttribute("data-hm-events", JSON.stringify(chosen));
    await settle();
    await userClick(handle.map.getCanvasContainer());

    assert.equal(handle.map.listenerCount("click", "cities-circles"), 0);
    assert.deepEqual(dispatched, []);
    assert.equal(logged.warnings.length, 1);

    // A style that leaves the id free gets the component's layer back, and
    // its events with it.
    handle.setSpec("map", { style: STYLE });
    await settle();
    handle.map.loadStyle();
    await userClick(handle.map.getCanvasContainer());

    assert.equal(handle.map.getLayer("cities-circles").type, "circle");
    assert.equal(handle.map.listenerCount("click", "cities-circles"), 1);
    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["chosen"],
    );
  });
});

// When the browser takes the WebGL context away, MapLibre destroys the style,
// and once the context is back it builds the style again from a snapshot that
// holds what the runtime had added (see the fake's loseContext and
// restoreContext). The rebuilt style is the one the map had, not a new one.
describe("WebGL context restore", () => {
  const DARK = "https://tiles.test/dark.json";
  const BASEMAP = { layers: [{ id: "background", type: "background" }] };
  const PIN = { kind: "image", key: "pin", spec: { url: "https://tiles.test/pin.png" } };
  const DEM = {
    kind: "source",
    key: "dem",
    spec: { type: "raster-dem", tiles: ["https://dem.test/{z}/{x}/{y}.png"] },
  };
  const TERRAIN = { kind: "terrain", key: "terrain", spec: { source: "dem", exaggeration: 1.4 } };
  const SKY = { kind: "sky", key: "sky", spec: { "sky-color": "#199EF3" } };
  const HALO = { kind: "layer", key: "cities-halo", spec: { type: "circle", source: "cities" } };
  const TOWNS = { kind: "source", key: "towns", spec: { type: "geojson", data: POINTS } };

  const STYLE_WORK = [
    "addSource",
    "removeSource",
    "addLayer",
    "removeLayer",
    "setPaintProperty",
    "setData",
    "addImage",
    "updateImage",
    "setTerrain",
    "setSky",
  ];

  // Takes the WebGL context away, runs `meanwhile`, and gives the context
  // back, the style MapLibre builds again loaded.
  async function loseAndRestore(handle, meanwhile = async () => {}) {
    handle.map.loseContext();
    await meanwhile();
    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();
  }

  const radius = (value) => ({ ...CIRCLES.spec, paint: { ...CIRCLES.spec.paint, "circle-radius": value } });

  test("keeps its sources and layers, warning about none, and applies the changes made after", async () => {
    const handle = loadedCitiesMap();

    await loseAndRestore(handle);

    assert.deepEqual(logged.warnings, []);
    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-labels"]);

    handle.map.calls.length = 0;
    handle.setSpec("cities-circles", radius(8));
    handle.setSpec("cities", { type: "geojson", data: MORE_POINTS }, "source");
    handle.remove("cities-labels");
    await settle();

    assert.deepEqual(sequence(handle.map, STYLE_WORK), [
      ["setData", "cities"],
      ["setPaintProperty", "cities-circles"],
      ["removeLayer", "cities-labels"],
    ]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 8);
    assert.deepEqual(handle.map.getSource("cities").data, MORE_POINTS);
    assert.deepEqual(handle.map.layerIds(), ["cities-circles"]);
  });

  test("holds the changes and calls made while the context is lost, and makes them on its return", async () => {
    const handle = loadedCitiesMap();

    await loseAndRestore(handle, async () => {
      handle.setSpec("cities-circles", radius(8));
      handle.remove("cities-labels");
      handle.add(HALO);
      handle.add(TOWNS);
      invoke(handle.cid, "setPaintProperty", ["cities-circles", "circle-opacity", 1]);
      await settle();

      // A map with no style would build an empty one to take any of them.
      assert.deepEqual(sequence(handle.map, STYLE_WORK), []);
    });

    assert.deepEqual(logged.warnings, []);
    assert.deepEqual(handle.map.layerIds(), ["cities-circles", "cities-halo"]);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-radius"], 8);
    assert.equal(handle.map.getLayer("cities-circles").paint["circle-opacity"], 1);
    assert.ok(handle.map.getSource("towns"));
  });

  test("keeps its image, terrain and sky, setting none again, and applies the changes made after", async () => {
    const handle = mountMap({ defs: [SOURCE, CIRCLES, PIN, DEM, TERRAIN, SKY] });
    handle.map.loadStyle();
    await settle();
    handle.map.calls.length = 0;

    await loseAndRestore(handle);

    assert.deepEqual(logged.warnings, []);
    assert.deepEqual(sequence(handle.map, [...STYLE_WORK, "loadImage"]), []);
    assert.ok(handle.map.hasImage("pin"));
    assert.deepEqual(handle.map.getTerrain(), TERRAIN.spec);
    assert.equal(handle.map.terrain.source, handle.map.getSource("dem"));
    assert.deepEqual(handle.map.getSky(), SKY.spec);

    handle.setSpec("terrain", { ...TERRAIN.spec, exaggeration: 2 });
    handle.setSpec("sky", { "sky-color": "#000000" });
    handle.setSpec("dem", { ...DEM.spec, tileSize: 512 }, "source");
    await settle();

    assert.deepEqual(handle.map.getTerrain(), { ...TERRAIN.spec, exaggeration: 2 });
    assert.equal(handle.map.terrain.source, handle.map.getSource("dem"));
    assert.equal(handle.map.getSource("dem").spec.tileSize, 512);
    assert.deepEqual(handle.map.getSky(), { "sky-color": "#000000" });
  });

  test("puts an image whose new URL loaded while the context was lost in place on its return", async () => {
    const handle = mountMap({ defs: [PIN] });
    handle.map.loadStyle();
    await settle();
    handle.map.heldImages = [];
    handle.setSpec("pin", { url: "https://tiles.test/pin-2.png" });
    await settle();

    await loseAndRestore(handle, async () => {
      handle.map.heldImages[0].finish();
      await settle();
    });

    assert.equal(handle.map.images.get("pin").image.url, "https://tiles.test/pin-2.png");
  });

  test("leaves an id the style held before the loss to it, without warning again", async () => {
    const handle = mountMap({ defs: [SOURCE, CIRCLES] });
    handle.map.loadStyle({ sources: { cities: { type: "geojson", data: POINTS } }, layers: [] });
    assert.equal(logged.warnings.length, 1);

    await loseAndRestore(handle);
    handle.map.calls.length = 0;
    handle.setSpec("cities", { type: "geojson", data: MORE_POINTS }, "source");
    await settle();

    assert.equal(logged.warnings.length, 1);
    assert.deepEqual(sequence(handle.map, STYLE_WORK), []);
    assert.deepEqual(handle.map.getSource("cities").data, POINTS);
    assert.deepEqual(handle.map.layerIds(), []);
  });

  test("leaves an id the style holds to it for a component rendered while the context was lost", async () => {
    const handle = mountMap({ defs: [] });
    handle.map.loadStyle({ sources: { towns: { type: "vector", url: "https://tiles.test/t.json" } } });

    await loseAndRestore(handle, async () => {
      handle.add(TOWNS);
      await settle();
    });

    assert.deepEqual(sequence(handle.map, STYLE_WORK), []);
    assert.equal(handle.map.getSource("towns").type, "vector");
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /the style already defines a source called "towns"/);
  });

  // MapLibre would build the style asked for while the context is lost, and
  // then the snapshot over it; a style it was still fetching to diff is
  // dropped once it builds the snapshot.
  test("diffs a style change made while the context was lost against the style it builds again", async () => {
    for (const { lose, before } of [
      {
        before: 0,
        lose: async (handle) => {
          handle.map.loseContext();
          handle.setSpec("map", { style: DARK });
          await settle();
        },
      },
      {
        before: 1,
        lose: async (handle) => {
          handle.setSpec("map", { style: DARK });
          await settle();
          handle.map.loseContext();
        },
      },
    ]) {
      const handle = loadedCitiesMap();

      await lose(handle);
      handle.map.restoreContext();
      handle.map.loadStyle();
      await settle();

      const calls = handle.map.callsTo("setStyle");
      const [restored, changed] = calls.slice(before);
      assert.equal(calls.length, before + 2);
      assert.deepEqual(restored[1], { diff: false });
      assert.equal(changed[0], DARK);
      assert.equal(changed[1].diff, true);

      handle.map.loadStyle(BASEMAP);

      assert.deepEqual(handle.map.layerIds(), ["background", "cities-circles", "cities-labels"]);
      assert.deepEqual(logged.warnings, []);
    }
  });
});

describe("events", () => {
  test("dispatches map events with the camera, except for moves the runtime made", async () => {
    const handle = mountMap({
      spec: { style: STYLE, zoom: 3 },
      events: { moveend: { action: "moved", target: "page", params: { from: "map" } } },
    });

    handle.map.fire("moveend", {});

    // The camera MapLibre built from the options.
    assert.deepEqual(dispatched, [
      [
        "moved",
        "page",
        {
          from: "map",
          center: [0, 0],
          zoom: 3,
          bearing: 0,
          pitch: 0,
          bounds: [
            [-1.25, -0.625],
            [1.25, 0.625],
          ],
        },
      ],
    ]);

    dispatched.length = 0;
    handle.setSpec("map", { style: STYLE, zoom: 7 });
    await settle();

    assert.equal(handle.map.callsTo("jumpTo").length, 1);
    assert.deepEqual(dispatched, []);
  });

  const CAMERA_EVENTS = {
    movestart: { action: "move_started", target: "page" },
    moveend: { action: "moved", target: "page" },
    zoomend: { action: "zoomed", target: "page" },
    pitchend: { action: "pitched", target: "page" },
  };

  // What the application hears of the camera, as [action, center, zoom, pitch].
  const heard = () =>
    dispatched.map(([action, , params]) => [action, params.center, params.zoom, params.pitch]);

  // Since MapLibre 6.18.0, setMaxBounds fires move and zoom events, with no
  // event data, when the new bounds move the camera.
  test("reports no move or zoom when a max_bounds change moves the camera", async () => {
    const spec = { style: STYLE, center: [0, 0], zoom: 0 };
    const handle = mountMap({ spec, events: CAMERA_EVENTS });
    const caribbean = [
      [-75, 15],
      [-65, 20],
    ];

    handle.setSpec("map", { ...spec, maxBounds: caribbean });
    await settle();

    // Bounds half as wide as the viewport: MapLibre zoomed in a level and
    // moved the centre into them.
    assert.deepEqual(handle.map.callsTo("setMaxBounds"), [[caribbean]]);
    assert.deepEqual(handle.map.getCenter().toArray(), [-70, 17.5]);
    assert.equal(handle.map.getZoom(), 1);
    assert.deepEqual(dispatched, []);

    // The user's next move is reported, from where the bounds left the camera.
    handle.map.fire("moveend", {});
    assert.deepEqual(heard(), [["moved", [-70, 17.5], 1, 0]]);
  });

  // MapLibre fires the same events when a new zoom or pitch limit moves the
  // camera.
  test("reports no move, zoom or pitch when a zoom or pitch limit moves the camera", async () => {
    const spec = { style: STYLE, zoom: 3, pitch: 50 };
    const handle = mountMap({ spec, events: CAMERA_EVENTS });

    handle.setSpec("map", { ...spec, minZoom: 5, maxPitch: 30 });
    await settle();

    assert.equal(handle.map.getZoom(), 5);
    assert.equal(handle.map.getPitch(), 30);
    assert.deepEqual(dispatched, []);

    handle.map.fire("moveend", {});
    assert.deepEqual(heard(), [["moved", [0, 0], 5, 30]]);
  });

  test("gives on_error what failed, as plain values, next to the camera", () => {
    const handle = mountMap({ events: { error: { action: "failed", target: "page" } } });
    const camera = {
      center: [0, 0],
      zoom: 0,
      bearing: 0,
      pitch: 0,
      bounds: [
        [-10, -5],
        [10, 5],
      ],
    };

    // A tile request that failed, as MapLibre reports it: an AJAXError, with
    // the source's id and the tile, which refers back to its own source.
    const url = "https://dem.test/1/0/0.png";
    const error = Object.assign(new Error(`AJAXError: Not Found (404): ${url}`), {
      status: 404,
      statusText: "Not Found",
      url,
      body: new Blob([]),
    });
    const tile = { tileID: { z: 1, x: 0, y: 0 } };
    tile.self = tile;

    handle.map.fire("error", { type: "error", error, sourceId: "dem", tile });
    // A style that failed validation reports a message alone.
    handle.map.fire("error", { type: "error", error: new Error("layers.x: unknown type") });

    assert.deepEqual(dispatched, [
      [
        "failed",
        "page",
        {
          ...camera,
          error: { message: error.message, status: 404, url, source_id: "dem" },
        },
      ],
      ["failed", "page", { ...camera, error: { message: "layers.x: unknown type" } }],
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(dispatched)), dispatched);
  });

  test("binds layer events to their layer and unbinds them with it", async () => {
    const handle = mountMap({
      defs: [SOURCE, { ...CIRCLES, events: { click: { action: "picked", target: "page" } } }],
    });
    handle.map.loadStyle();

    assert.equal(handle.map.listenerCount("click", "cities-circles"), 1);

    const feature = {
      id: 7,
      source: "cities",
      properties: { name: "Santo Domingo" },
      geometry: POINTS.features[0].geometry,
    };

    handle.map.fire(
      "click",
      { lngLat: { lng: -69.9, lat: 18.5 }, point: { x: 120, y: 80 }, features: [feature] },
      "cities-circles",
    );
    // A click is reported once the DOM click has finished.
    await nextTask();

    assert.deepEqual(dispatched, [
      [
        "picked",
        "page",
        {
          layer: "cities-circles",
          lng_lat: [-69.9, 18.5],
          point: [120, 80],
          features: [{ ...feature, source_layer: null }],
        },
      ],
    ]);

    handle.remove("cities-circles");
    await settle();

    assert.equal(handle.map.listenerCount("click", "cities-circles"), 0);
  });

  // Each of these makes the runtime replace the MapLibre marker, and the new
  // one comes with a new element and a new emitter to bind the events to.
  const DEPOT = { lngLat: [-69.9, 18.5], color: "#e11d48", scale: 1, className: "depot" };

  const rebuilds = {
    "slot content": (handle) => {
      handle.def("depot").querySelector("[data-hm-content]").innerHTML = "<b>3 pending</b>";
    },
    color: (handle) => handle.setSpec("depot", { ...DEPOT, color: "#2563eb" }),
    scale: (handle) => handle.setSpec("depot", { ...DEPOT, scale: 1.5 }),
    "class name": (handle) => handle.setSpec("depot", { ...DEPOT, className: "depot busy" }),
    // MapLibre has no setter for these two.
    anchor: (handle) => handle.setSpec("depot", { ...DEPOT, anchor: "bottom" }),
    "click tolerance": (handle) => handle.setSpec("depot", { ...DEPOT, clickTolerance: 5 }),
  };

  Object.entries(rebuilds).forEach(([change, apply]) => {
    test(`keeps a marker's events bound when a change to its ${change} replaces it`, async () => {
      const handle = mountMap({
        defs: [
          {
            kind: "marker",
            key: "depot",
            spec: DEPOT,
            events: MARKER_EVENTS,
            content: "<b>2 pending</b>",
          },
        ],
      });
      const [before] = handle.map.markers;

      apply(handle);
      await settle();

      const [after] = handle.map.markers;
      assert.equal(handle.map.markers.size, 1);
      assert.notEqual(after, before);

      await clickAndDrag(after);

      assert.deepEqual(
        dispatched.map(([action]) => action),
        ["picked", "drag_started", "dragged", "dropped"],
      );
      assert.deepEqual(dispatched[0][2], { lng_lat: [-69.9, 18.5] });
      assert.equal(markerListeners(before), 0, "listeners left on the discarded marker");
    });
  });

  const OFFICE = {
    kind: "marker",
    key: "office",
    spec: { lngLat: [-70.66, 19.45], popup: { html: "<p>Office</p>", options: {} } },
    events: { click: { action: "office_clicked", target: "page" } },
  };

  test("opens a marker's popup on click, as well as dispatching its on_click", async () => {
    const { map } = mountMap({ defs: [OFFICE] });
    const [marker] = map.markers;

    await userClick(marker.getElement());

    assert.deepEqual(dispatched, [["office_clicked", "page", { lng_lat: [-70.66, 19.45] }]]);
    assert.ok(marker.getPopup().isOpen());
  });

  test("closes a close_on_click popup when a marker with on_click is clicked", async () => {
    const { map } = mountMap({ defs: [INFO, { ...OFFICE, spec: { lngLat: [-70.66, 19.45] } }] });
    const [popup] = map.popups;
    const [marker] = map.markers;
    dispatched.length = 0;

    await userClick(marker.getElement());

    assert.ok(!popup.isOpen());
    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["closed", "office_clicked"],
    );
  });

  // The pattern HoloMap.Popup documents and the markers demo follows: a click
  // on a marker selects it, and the popup showing the selection clears it when
  // MapLibre closes it. Hologram runs actions in the order they are dispatched,
  // so a click on another marker leaves that marker selected only if the close
  // it causes is reported first.
  test("reports a marker click after the close of the popup that click dismisses", async () => {
    const place = (key, name, lngLat) => ({
      kind: "marker",
      key,
      spec: { lngLat },
      events: { click: { action: "select", target: "page", params: { name } } },
    });

    const { map } = mountMap({
      defs: [
        place("santiago", "Santiago", [-70.7, 19.45]),
        place("punta-cana", "Punta Cana", [-68.37, 18.58]),
        {
          kind: "popup",
          key: "details",
          spec: { lngLat: [-70.7, 19.45] },
          events: { close: { action: "clear", target: "page" } },
          content: "<h3>Santiago</h3>",
        },
      ],
    });
    const [popup] = map.popups;
    const [, puntaCana] = map.markers;

    await userClick(puntaCana.getElement());

    assert.ok(!popup.isOpen());
    assert.deepEqual(dispatched, [
      ["clear", "page", {}],
      ["select", "page", { name: "Punta Cana", lng_lat: [-68.37, 18.58] }],
    ]);
  });

  // The same pattern with features: the popup opens once a feature has been
  // selected, so after the layer's listener was added, and MapLibre runs the
  // listeners of the map's `click` in the order they were added.
  test("reports a layer click after the close of the popup that click dismisses", async () => {
    const handle = mountMap({
      defs: [SOURCE, { ...CIRCLES, events: { click: { action: "select", target: "page" } } }],
    });
    handle.map.loadStyle();
    handle.add({
      kind: "popup",
      key: "details",
      spec: { lngLat: [-69.9, 18.5] },
      events: { close: { action: "clear", target: "page" } },
      content: "<h3>Santo Domingo</h3>",
    });
    await settle();

    const [popup] = handle.map.popups;
    const santiago = { id: 2, properties: { name: "Santiago" }, geometry: null };
    handle.map.featuresUnderPointer = { "cities-circles": [santiago] };

    await userClick(handle.map.getCanvasContainer());

    assert.ok(!popup.isOpen());
    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["clear", "select"],
    );
    assert.deepEqual(dispatched[1][2].features, [
      { id: 2, source: null, source_layer: null, properties: { name: "Santiago" }, geometry: null },
    ]);
  });

  // The map's own listener is added when the map boots, before any popup, so
  // MapLibre runs it before the listener that closes the popup.
  test("reports a map click after the close of the popup that click dismisses", async () => {
    const handle = mountMap({
      events: { click: { action: "select", target: "page" } },
      defs: [
        {
          kind: "popup",
          key: "details",
          spec: { lngLat: [-69.9, 18.5] },
          events: { close: { action: "clear", target: "page" } },
          content: "<h3>Santo Domingo</h3>",
        },
      ],
    });
    const [popup] = handle.map.popups;

    await userClick(handle.map.getCanvasContainer());

    assert.ok(!popup.isOpen());
    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["clear", "select"],
    );
    assert.deepEqual(dispatched[1][2].lng_lat, [0, 0]);
    assert.deepEqual(dispatched[1][2].point, [0, 0]);
  });

  test("reports a marker click to the marker alone, not to the map or a layer under it", async () => {
    const handle = mountMap({
      events: { click: { action: "map_clicked", target: "page" } },
      defs: [
        SOURCE,
        { ...CIRCLES, events: { click: { action: "picked", target: "page" } } },
        OFFICE,
      ],
    });
    handle.map.loadStyle();
    handle.map.featuresUnderPointer = {
      "cities-circles": [{ id: 7, source: "cities", properties: {}, geometry: null }],
    };
    const [marker] = handle.map.markers;

    await userClick(marker.getElement());

    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["office_clicked"],
    );

    // A click anywhere else on the map still reaches both.
    dispatched.length = 0;
    handle.map.getCanvasContainer().dispatchEvent({ type: "click" });
    await nextTask();

    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["map_clicked", "picked"],
    );
  });

  test("dispatches on_open when a popup first renders and when a change reopens it", async () => {
    const handle = mountMap({ defs: [INFO] });
    const [popup] = handle.map.popups;

    assert.deepEqual(dispatched, [["shown", "page", {}]]);

    // The close button, a map click or a camera move.
    popup.remove();
    handle.setSpec("info", { lngLat: [1, 1], html: "<p>Two</p>" });
    await settle();

    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["shown", "closed", "shown"],
    );
  });

  test("dispatches on_close when MapLibre closes a popup, not when it stops being rendered", async () => {
    const handle = mountMap({ defs: [INFO] });
    const [popup] = handle.map.popups;
    dispatched.length = 0;

    popup.remove();
    assert.deepEqual(dispatched, [["closed", "page", {}]]);

    dispatched.length = 0;
    handle.setSpec("info", { lngLat: [1, 1], html: "<p>Two</p>" });
    await settle();
    dispatched.length = 0;

    handle.remove("info");
    await settle();

    assert.equal(handle.map.popups.size, 0);
    assert.deepEqual(dispatched, []);
  });
});

// Map options that change after the map is built. Hologram renders a prop
// set back to nil, like one never set, as a key the definition leaves out.
describe("map options after boot", () => {
  const CAMERA_EVENTS = {
    movestart: { action: "move_started", target: "page" },
    moveend: { action: "moved", target: "page" },
    zoomend: { action: "zoomed", target: "page" },
    pitchend: { action: "pitched", target: "page" },
  };

  const CARIBBEAN = [
    [-75, 15],
    [-65, 20],
  ];

  test("lifts max_bounds set back to nil, reporting no move", async () => {
    const spec = { style: STYLE, center: [-70, 17.5], zoom: 1 };
    const handle = mountMap({ spec: { ...spec, maxBounds: CARIBBEAN }, events: CAMERA_EVENTS });

    handle.setSpec("map", spec);
    await settle();

    assert.deepEqual(handle.map.callsTo("setMaxBounds"), [[null]]);
    assert.equal(handle.map.maxBounds, null);
    assert.deepEqual(dispatched, []);

    // Nothing holds the camera in the Caribbean any more.
    handle.map.jumpTo({ center: [100, 50], zoom: 0 });
    assert.deepEqual(handle.map.getCenter().toArray(), [100, 50]);
    assert.equal(handle.map.getZoom(), 0);
  });

  test("lifts zoom and pitch limits set back to nil, reporting no move", async () => {
    const spec = { style: STYLE, zoom: 6, pitch: 20 };
    const limits = { minZoom: 5, maxZoom: 8, minPitch: 10, maxPitch: 30 };
    const handle = mountMap({ spec: { ...spec, ...limits }, events: CAMERA_EVENTS });

    handle.setSpec("map", spec);
    await settle();

    ["setMinZoom", "setMaxZoom", "setMinPitch", "setMaxPitch"].forEach((name) =>
      assert.deepEqual(handle.map.callsTo(name), [[null]], name),
    );
    // MapLibre's own limits.
    assert.deepEqual(handle.map.limits, { minZoom: -2, maxZoom: 22, minPitch: 0, maxPitch: 60 });
    assert.deepEqual(dispatched, []);

    handle.map.jumpTo({ zoom: 1, pitch: 50 });
    assert.equal(handle.map.getZoom(), 1);
    assert.equal(handle.map.getPitch(), 50);
  });

  test("sets a limit given again after it was lifted", async () => {
    const spec = { style: STYLE, zoom: 6 };
    const handle = mountMap({ spec: { ...spec, maxZoom: 8 } });

    handle.setSpec("map", spec);
    await settle();
    handle.setSpec("map", { ...spec, maxZoom: 7 });
    await settle();

    assert.deepEqual(handle.map.callsTo("setMaxZoom"), [[null], [7]]);
    assert.equal(handle.map.limits.maxZoom, 7);
  });

  // MapLibre refuses a minimum above the maximum in force and a maximum below
  // the minimum, so when both ends of a range change in one render, the order
  // they are set in decides whether the new range is the one the map ends
  // with.
  describe("both ends of a zoom and a pitch range changed in one render", () => {
    const spec = { style: STYLE, zoom: 3, pitch: 15 };

    async function changeLimits(from, to) {
      const handle = mountMap({ spec: { ...spec, ...from } });
      handle.setSpec("map", { ...spec, ...to });
      await settle();
      return handle;
    }

    test("apply a range moved up past its old maximum", async () => {
      const handle = await changeLimits(
        { minZoom: 2, maxZoom: 4, minPitch: 10, maxPitch: 20 },
        { minZoom: 8, maxZoom: 12, minPitch: 40, maxPitch: 50 },
      );

      assert.deepEqual(handle.map.limits, { minZoom: 8, maxZoom: 12, minPitch: 40, maxPitch: 50 });
    });

    test("apply a range moved down below its old minimum", async () => {
      const handle = await changeLimits(
        { minZoom: 8, maxZoom: 12, minPitch: 40, maxPitch: 50 },
        { minZoom: 2, maxZoom: 4, minPitch: 10, maxPitch: 20 },
      );

      assert.deepEqual(handle.map.limits, { minZoom: 2, maxZoom: 4, minPitch: 10, maxPitch: 20 });
    });

    test("apply a minimum raised past the old maximum while that maximum is cleared", async () => {
      const handle = await changeLimits(
        { minZoom: 2, maxZoom: 4, minPitch: 10, maxPitch: 20 },
        { minZoom: 8, minPitch: 50 },
      );

      // MapLibre's own maxima, 22 and 60, stand for the cleared ones.
      assert.deepEqual(handle.map.limits, { minZoom: 8, maxZoom: 22, minPitch: 50, maxPitch: 60 });
    });

    test("apply a maximum lowered past the old minimum while that minimum is cleared", async () => {
      const handle = await changeLimits(
        { minZoom: 8, maxZoom: 12, minPitch: 40, maxPitch: 50 },
        { maxZoom: 4, maxPitch: 20 },
      );

      assert.deepEqual(handle.map.limits, { minZoom: -2, maxZoom: 4, minPitch: 0, maxPitch: 20 });
    });
  });

  test("turns world copies off and on, back to MapLibre's default when set back to nil", async () => {
    const handle = mountMap();

    handle.setSpec("map", { style: STYLE, renderWorldCopies: false });
    await settle();
    assert.equal(handle.map.getRenderWorldCopies(), false);

    // MapLibre takes null for false, so the default is given as true.
    handle.setSpec("map", { style: STYLE });
    await settle();

    assert.deepEqual(handle.map.callsTo("setRenderWorldCopies"), [[false], [true]]);
    assert.equal(handle.map.getRenderWorldCopies(), true);
  });

  // setPixelRatio resizes the map, and MapLibre's resize fires the events of
  // a move, with no event data, when no move is in progress.
  test("overrides the pixel ratio, and gives the device's back when set back to nil, reporting no move", async () => {
    const handle = mountMap({ events: CAMERA_EVENTS });

    handle.setSpec("map", { style: STYLE, pixelRatio: 2 });
    await settle();
    assert.equal(handle.map.getPixelRatio(), 2);

    handle.setSpec("map", { style: STYLE });
    await settle();

    assert.deepEqual(handle.map.callsTo("setPixelRatio"), [[2], [null]]);
    assert.equal(handle.map.getPixelRatio(), 1);
    assert.equal(handle.map.callsTo("resize").length, 2);
    assert.deepEqual(dispatched, []);
  });

  // The handlers MapLibre's `interactive` option covers, the seven HoloMap.Map
  // has props for and touchPitch, which only `options` reaches.
  const HANDLERS = maplibre.INTERACTIVE_HANDLERS;

  const enabled = (map) => HANDLERS.filter((name) => map[name].isEnabled());

  // The calls made to the handlers, as [handler, method, argument]: enable
  // and disable, and the setters of their settings.
  const handlerCalls = (map) =>
    map.calls
      .filter(([name]) => /^\w+\.(enable|disable|set\w+|\w+Rotation)$/.test(name))
      .map(([name, ...args]) => [...name.split("."), ...args]);

  // How MapLibre's constructor leaves an interactive map, or one that is not.
  function assertInteractive(map, interactive) {
    const canvasContainer = map.getCanvasContainer();
    assert.equal(canvasContainer.classList.contains("maplibregl-interactive"), interactive);
    assert.equal(map.getCanvas().getAttribute("tabindex"), interactive ? "0" : "-1");
  }

  test("turns each interaction handler off and on as its prop changes", async () => {
    const handle = mountMap();

    for (const name of HANDLERS) {
      handle.map.calls.length = 0;
      handle.setSpec("map", { style: STYLE, [name]: false });
      await settle();

      assert.equal(handle.map[name].isEnabled(), false, name);
      assert.deepEqual(enabled(handle.map), HANDLERS.filter((each) => each !== name));

      // Set back to nil, MapLibre's default: on, given true as MapLibre gives it.
      handle.setSpec("map", { style: STYLE });
      await settle();

      assert.deepEqual(handlerCalls(handle.map), [
        [name, "disable"],
        [name, "enable", true],
      ]);
    }

    assert.deepEqual(enabled(handle.map), HANDLERS);
  });

  // createMapHandlers enables those handlers only on an interactive map;
  // cooperative gestures do not depend on it.
  test("turns off every handler interactive covers, cooperative gestures aside", async () => {
    const spec = { style: STYLE, cooperativeGestures: true, keyboard: false };
    const handle = mountMap({ spec });
    assertInteractive(handle.map, true);

    handle.setSpec("map", { ...spec, interactive: false });
    await settle();

    assert.deepEqual(enabled(handle.map), []);
    // The keyboard handler was off already.
    assert.deepEqual(
      handlerCalls(handle.map).map(([name]) => name),
      HANDLERS.filter((name) => name !== "keyboard"),
    );
    assert.equal(handle.map.cooperativeGestures.isEnabled(), true);
    assertInteractive(handle.map, false);
  });

  test("turns back on, with their settings, the handlers whose own prop is not false", async () => {
    const spec = { style: STYLE, dragPan: false, scrollZoom: { around: "center" } };
    const handle = mountMap({ spec: { ...spec, interactive: false } });
    assert.deepEqual(enabled(handle.map), []);
    assertInteractive(handle.map, false);

    // A handler prop that changes while the map is not interactive changes
    // nothing yet.
    handle.setSpec("map", { ...spec, interactive: false, boxZoom: false });
    await settle();
    assert.deepEqual(handlerCalls(handle.map), []);

    handle.setSpec("map", { ...spec, boxZoom: false });
    await settle();

    assert.deepEqual(
      enabled(handle.map),
      HANDLERS.filter((name) => name !== "dragPan" && name !== "boxZoom"),
    );
    assert.deepEqual(handle.map.scrollZoom.settings, { around: "center" });
    assert.ok(handlerCalls(handle.map).every(([, call]) => call === "enable"));
    assertInteractive(handle.map, true);
  });

  // A handler prop takes the handler's settings as well as true. MapLibre
  // hands them to enable() as it builds the map; the runtime hands them again
  // when they change while the handler stays on, turning it off and on, since
  // scrollZoom's enable() ignores them while it is on.
  test("hands a handler new settings while it stays on, turning it off and on", async () => {
    const spec = { style: STYLE, dragRotate: { around: "center" }, scrollZoom: true };
    const handle = mountMap({ spec });
    assert.deepEqual(handle.map.dragRotate.settings, { around: "center" });

    handle.setSpec("map", {
      ...spec,
      dragRotate: { around: "pointer" },
      scrollZoom: { around: "center" },
    });
    await settle();

    assert.deepEqual(handlerCalls(handle.map), [
      ["dragRotate", "disable"],
      ["dragRotate", "enable", { around: "pointer" }],
      ["scrollZoom", "disable"],
      ["scrollZoom", "enable", { around: "center" }],
    ]);
    assert.deepEqual(handle.map.dragRotate.settings, { around: "pointer" });
    assert.deepEqual(handle.map.scrollZoom.settings, { around: "center" });
    assert.deepEqual(enabled(handle.map), HANDLERS);

    // Settings that stay as they were leave the handler alone, and so does a
    // change to settings a setter takes.
    handle.map.calls.length = 0;
    handle.setSpec("map", {
      ...spec,
      dragRotate: { around: "pointer" },
      scrollZoom: { around: "center", zoomRate: 0.02 },
    });
    await settle();
    assert.deepEqual(handlerCalls(handle.map), [["scrollZoom", "setZoomRate", 0.02]]);
  });

  // MapLibre's enable() reads `around`, `movement` and the inertia. The other
  // settings it takes through the handlers' setters, which its constructor
  // does not call.
  test("sets the settings the handlers' setters take once the map is built", () => {
    const handle = mountMap({
      spec: {
        style: STYLE,
        scrollZoom: { zoomRate: 0.02, wheelZoomRate: 0.005 },
        touchZoomRotate: { rotation: false, zoomRate: 0.5, zoomThreshold: 0.2 },
        keyboard: { rotation: false },
      },
    });
    const { scrollZoom, touchZoomRotate, keyboard } = handle.map;

    assert.deepEqual([scrollZoom.zoomRate, scrollZoom.wheelZoomRate], [0.02, 0.005]);
    assert.deepEqual([touchZoomRotate.zoomRate, touchZoomRotate.zoomThreshold], [0.5, 0.2]);
    assert.equal(touchZoomRotate.rotationDisabled, true);
    assert.equal(keyboard.rotationDisabled, true);
    // Each handler is on, its rotation aside.
    assert.deepEqual(enabled(handle.map), HANDLERS);
  });

  test("sets each setting a setter takes as it changes, back to MapLibre's default as it leaves", async () => {
    const spec = {
      style: STYLE,
      scrollZoom: { zoomRate: 0.02, wheelZoomRate: 0.005 },
      touchZoomRotate: { rotation: false, zoomRate: 0.5, zoomThreshold: 0.2 },
      keyboard: { rotation: false },
    };
    const handle = mountMap({ spec });

    handle.setSpec("map", { ...spec, keyboard: { rotation: true } });
    await settle();
    assert.equal(handle.map.keyboard.rotationDisabled, false);

    handle.map.calls.length = 0;
    handle.setSpec("map", { style: STYLE });
    await settle();

    assert.deepEqual(handlerCalls(handle.map), [
      ["scrollZoom", "setZoomRate", 1 / 100],
      ["scrollZoom", "setWheelZoomRate", 1 / 450],
      ["touchZoomRotate", "enableRotation"],
      ["touchZoomRotate", "setZoomRate", undefined],
      ["touchZoomRotate", "setZoomThreshold", undefined],
      // rotation: true taken out is a change too, to MapLibre's default.
      ["keyboard", "enableRotation"],
    ]);
    assert.deepEqual([handle.map.touchZoomRotate.zoomRate, handle.map.scrollZoom.zoomRate], [
      1,
      1 / 100,
    ]);
    assert.equal(handle.map.touchZoomRotate.rotationDisabled, false);
  });

  // A handler that is off keeps its rotation switch, and turns on with it.
  test("keeps a handler's rotation off while the map is not interactive, and after", async () => {
    const spec = { style: STYLE, keyboard: { rotation: false }, touchZoomRotate: { rotation: false } };
    const handle = mountMap({ spec: { ...spec, interactive: false } });
    assert.deepEqual(enabled(handle.map), []);

    handle.setSpec("map", spec);
    await settle();

    assert.ok(handle.map.keyboard.isEnabled() && handle.map.touchZoomRotate.isEnabled());
    assert.equal(handle.map.keyboard.rotationDisabled, true);
    assert.equal(handle.map.touchZoomRotate.rotationDisabled, true);
  });

  test("turns cooperative gestures on and off, off when set back to nil", async () => {
    const handle = mountMap();
    assert.equal(handle.map.cooperativeGestures.isEnabled(), false);

    handle.setSpec("map", { style: STYLE, cooperativeGestures: true });
    await settle();
    assert.equal(handle.map.cooperativeGestures.isEnabled(), true);

    handle.setSpec("map", { style: STYLE });
    await settle();
    assert.equal(handle.map.cooperativeGestures.isEnabled(), false);
    assert.deepEqual(handlerCalls(handle.map), [
      ["cooperativeGestures", "enable", undefined],
      ["cooperativeGestures", "disable"],
    ]);
    assert.deepEqual(enabled(handle.map), HANDLERS);
  });

  // zoom_snap, anisotropic_filter_pitch and center_clamped_to_ground have
  // setters, and cancel_pending_tile_requests_while_zooming is a property of
  // the map that MapLibre reads on each tile update.
  test("applies the constructor options a built map changes, back to MapLibre's defaults for nil", async () => {
    const handle = mountMap();
    const live = {
      zoomSnap: 0.5,
      anisotropicFilterPitch: 45,
      centerClampedToGround: false,
      cancelPendingTileRequestsWhileZooming: false,
    };
    const held = (map) => [
      map.getZoomSnap(),
      map.getAnisotropicFilterPitch(),
      map.getCenterClampedToGround(),
      map.cancelPendingTileRequestsWhileZooming,
    ];

    handle.setSpec("map", { style: STYLE, ...live });
    await settle();
    assert.deepEqual(held(handle.map), [0.5, 45, false, false]);

    handle.setSpec("map", { style: STYLE });
    await settle();
    assert.deepEqual(held(handle.map), [0, 20, true, true]);
    assert.deepEqual(handle.map.callsTo("setZoomSnap"), [[0.5], [0]]);
    assert.deepEqual(handle.map.callsTo("setAnisotropicFilterPitch"), [[45], [null]]);
    assert.deepEqual(handle.map.callsTo("setCenterClampedToGround"), [[false], [true]]);
    assert.deepEqual(logged.warnings, []);
  });

  test("warns once for each constructor option that has no setter", async () => {
    const built = {
      bounds: [
        [0, 0],
        [10, 10],
      ],
      fitBoundsOptions: { padding: 20 },
      rotateSpeed: 1,
      pitchSpeed: -1,
      reduceMotion: true,
      rollEnabled: true,
      clickTolerance: 5,
      maxCanvasSize: [2048, 2048],
      maxTileCacheZoomLevels: 3,
      zoomLevelsToOverscale: 2,
      terrainSkirtLength: "none",
      crossSourceCollisions: false,
      refreshExpiredTiles: false,
    };
    const handle = mountMap({ spec: { style: STYLE } });

    handle.setSpec("map", { style: STYLE, ...built });
    await settle();

    const named = logged.warnings.map((warning) => warning.match(/MapLibre reads (\w+)/)[1]);
    assert.deepEqual(named.sort(), Object.keys(built).sort());
  });

  test("warns once per option and map when one MapLibre reads only to build the map changes", async () => {
    const spec = { style: STYLE, hash: true, fadeDuration: 300, maxCanvasSize: [4096, 4096] };
    const handle = mountMap({ spec });

    handle.setSpec("map", { ...spec, fadeDuration: 0 });
    await settle();

    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /MapLibre reads fadeDuration only when it builds a map/);
    assert.match(logged.warnings[0], new RegExp(`"${handle.cid}"`));

    // The same option again says nothing; one set back to nil, a key of
    // `options` and the antialias attribute each warn once.
    handle.setSpec("map", { ...spec, fadeDuration: 100 });
    await settle();
    handle.setSpec("map", {
      style: STYLE,
      fadeDuration: 100,
      maxCanvasSize: [2048, 2048],
      canvasContextAttributes: { antialias: true },
    });
    await settle();
    handle.setSpec("map", { style: STYLE, canvasContextAttributes: { antialias: false } });
    await settle();

    const named = logged.warnings.map((warning) => warning.match(/MapLibre reads (\w+)/)[1]);
    assert.deepEqual(named, ["fadeDuration", "hash", "maxCanvasSize", "canvasContextAttributes"]);

    // The map was built as it was.
    assert.equal(handle.map.options.fadeDuration, 300);

    // Another map warns for itself.
    const other = mountMap({ spec });
    other.setSpec("map", { ...spec, fadeDuration: 0 });
    await settle();
    assert.equal(logged.warnings.length, 5);
  });

  test("says nothing about the options a built map takes as they change", async () => {
    const handle = mountMap();

    handle.setSpec("map", {
      style: "https://tiles.test/dark.json",
      center: [10, 20],
      zoom: 4,
      bearing: 30,
      pitch: 20,
      minZoom: 1,
      maxZoom: 18,
      minPitch: 0,
      maxPitch: 50,
      maxBounds: CARIBBEAN,
      interactive: false,
      cooperativeGestures: true,
      renderWorldCopies: false,
      pixelRatio: 2,
      showTileBoundaries: true,
      showCollisionBoxes: true,
      showOverdrawInspector: true,
      showPadding: true,
      ...Object.fromEntries(HANDLERS.map((name) => [name, false])),
    });
    await settle();
    handle.setSpec("map", { style: STYLE });
    await settle();

    assert.deepEqual(logged.warnings, []);
  });

  // MapLibre's debug toggles are properties of the map, with no option: each
  // is assigned, as it changes.
  describe("debug toggles", () => {
    const TOGGLES = [
      "showTileBoundaries",
      "showCollisionBoxes",
      "showOverdrawInspector",
      "showPadding",
    ];
    const toggles = (map) => TOGGLES.map((name) => map[name]);
    const debugCalls = (map) =>
      map.calls.filter(([name]) => TOGGLES.includes(name) || name === "generateCollisionBoxes");

    test("are set on a map built with them, the collision boxes once its style has loaded", () => {
      const spec = { style: STYLE, showTileBoundaries: true, showCollisionBoxes: true };
      const handle = mountMap({ spec });

      assert.deepEqual(toggles(handle.map), [true, false, false, false]);
      assert.equal("showTileBoundaries" in handle.map.options, false);
      assert.equal("showCollisionBoxes" in handle.map.options, false);

      handle.map.loadStyle();

      assert.deepEqual(toggles(handle.map), [true, true, false, false]);
      assert.deepEqual(debugCalls(handle.map), [
        ["showTileBoundaries", true],
        ["showCollisionBoxes", true],
        ["generateCollisionBoxes"],
      ]);
    });

    test("switch on and off as they change, without a warning", async () => {
      const handle = mountMap();
      handle.map.loadStyle();

      handle.setSpec("map", { style: STYLE, showOverdrawInspector: true, showPadding: true });
      await settle();
      assert.deepEqual(toggles(handle.map), [false, false, true, true]);

      handle.setSpec("map", { style: STYLE, showCollisionBoxes: true, showPadding: false });
      await settle();
      assert.deepEqual(toggles(handle.map), [false, true, false, false]);

      // Rendered again as they are, they are not set again.
      handle.map.calls.length = 0;
      handle.setSpec("map", { style: STYLE, showCollisionBoxes: true, zoom: 3 });
      await settle();
      assert.deepEqual(debugCalls(handle.map), []);

      handle.setSpec("map", { style: STYLE });
      await settle();
      assert.deepEqual(toggles(handle.map), [false, false, false, false]);
      assert.deepEqual(logged.warnings, []);
    });

    // MapLibre generates collision boxes from the style's tiles, and the map
    // has no style while the WebGL context is lost.
    test("turn the collision boxes on once a lost WebGL context is back", async () => {
      const handle = mountMap();
      handle.map.loadStyle();
      handle.map.loseContext();

      handle.setSpec("map", { style: STYLE, showCollisionBoxes: true, showTileBoundaries: true });
      await settle();
      assert.deepEqual(toggles(handle.map), [true, false, false, false]);

      handle.map.restoreContext();
      handle.map.loadStyle();
      assert.deepEqual(toggles(handle.map), [true, true, false, false]);
    });
  });
});

describe("teardown", () => {
  test("destroy/1 removes the map and detaches its listeners", () => {
    const handle = mountMap({ events: { moveend: { action: "moved" } } });

    runtime.destroy(handle.cid);

    assert.ok(handle.map.removed);
    assert.equal(runtime.instance(handle.cid), null);
    assert.equal(handle.map.listenerCount("moveend"), 0);
  });

  test("tears the map down when its container leaves the document", async () => {
    const handle = mountMap();

    handle.wrapper.remove();
    await settle();

    assert.ok(handle.map.removed);
    assert.equal(runtime.instance(handle.cid), null);
  });

  // destroy/1 is for a map whose container stays on the page, so nothing is
  // going to boot for a call made after it.
  test("warns at once about a call for a destroyed map, and keeps nothing", () => {
    mock.timers.enable({ apis: ["setTimeout"] });

    try {
      const handle = mountMap();
      runtime.destroy(handle.cid);

      invoke(handle.cid, "jumpTo", [{ zoom: 4 }]);

      assert.equal(logged.warnings.length, 1);
      assert.match(logged.warnings[0], new RegExp(`"${handle.cid}" was destroyed`));
      assert.match(logged.warnings[0], /jumpTo\(\)/);

      // No later warning, and the map booted again does not get the call,
      // only the ones made for it.
      mock.timers.tick(5000);
      handle.boot();
      invoke(handle.cid, "jumpTo", [{ zoom: 6 }]);
      handle.map.loadStyle();

      assert.equal(logged.warnings.length, 1);
      assert.deepEqual(handle.map.callsTo("jumpTo"), [[{ zoom: 6 }, {}]]);
    } finally {
      mock.timers.reset();
    }
  });

  // A page that renders the map again runs its own `init` action before the
  // map's boot, as on the first visit.
  test("holds the calls for a map rendered again under the cid of a destroyed one", async () => {
    const first = mountMap();
    runtime.destroy(first.cid);
    first.wrapper.remove();
    await settle();

    const again = mountMap({ cid: first.cid, boot: false });
    invoke(again.cid, "jumpTo", [{ zoom: 4 }]);
    again.boot();
    again.map.loadStyle();

    assert.deepEqual(again.map.callsTo("jumpTo"), [[{ zoom: 4 }, {}]]);
    assert.deepEqual(logged.warnings, []);
  });

  // Hologram patches elements in place, so the next page can turn the same
  // element into something else and a later one turn it back into the map's.
  test("holds the calls for a destroyed map whose container a page patched away and back", async () => {
    const handle = mountMap();
    runtime.destroy(handle.cid);

    handle.container.id = "page-header";
    handle.wrapper.appendChild(document.createElement("p"));
    await settle();

    handle.container.id = `hm--${handle.cid}`;
    invoke(handle.cid, "jumpTo", [{ zoom: 4 }]);
    handle.boot();
    handle.map.loadStyle();

    assert.deepEqual(handle.map.callsTo("jumpTo"), [[{ zoom: 4 }, {}]]);
    assert.deepEqual(logged.warnings, []);
  });
});
