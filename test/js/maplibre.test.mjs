// Unit tests for the fake maplibre-gl's style changes (support/maplibre.mjs).
//
// The runtime's style-change tests are only as good as the fake's model of
// setStyle, so the model is checked here against what MapLibre GL JS 6.19.0
// does: when it diffs and when it rebuilds, what it hands `transformStyle`,
// which events fire, and what each path keeps. The files named are in that
// version's src/.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  geolocationPosition,
  geolocationPositionError,
  logged,
  maplibre,
  nextTask,
} from "./support/harness.mjs";

const BACKGROUND = { id: "background", type: "background" };
const POINTS = { type: "FeatureCollection", features: [] };

// The style the map starts with: a GeoJSON source, a layer on it, a sprite
// and glyphs.
const FIRST = {
  version: 8,
  sprite: "https://tiles.test/sprite",
  glyphs: "https://tiles.test/fonts/{fontstack}/{range}.pbf",
  sources: { places: { type: "geojson", data: POINTS } },
  layers: [BACKGROUND, { id: "places", type: "circle", source: "places" }],
};

// The same sprite, glyphs and source, and another layer stack.
const SECOND = {
  ...FIRST,
  layers: [{ id: "land", type: "background" }, { id: "places", type: "circle", source: "places" }],
};

// A map whose first style has loaded, and every event of `types` it fires.
function loadedMap(types = ["styledataloading", "style.load"]) {
  const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
  const events = [];
  types.forEach((type) => map.on(type, () => events.push(type)));
  map.loadStyle();
  events.length = 0;
  map.requests.length = 0;
  map.addImage("pin", { width: 32, height: 32 });
  return { map, events };
}

describe("the fake's setStyle", () => {
  test("diffs a style object into the current one and fires style.load at once", () => {
    const { map, events } = loadedMap();
    const source = map.getSource("places");
    const layer = map.getLayer("places");

    map.setStyle(SECOND);

    assert.deepEqual(events, ["style.load"]);
    assert.deepEqual(map.getLayersOrder(), ["land", "places"]);
    // What the diff leaves alone is the same object, and nothing is fetched.
    assert.equal(map.getSource("places"), source);
    assert.equal(map.getLayer("places"), layer);
    assert.ok(map.hasImage("pin"));
    assert.deepEqual(map.requests, []);
  });

  test("fires nothing for a diff with nothing to change", () => {
    const { map, events } = loadedMap();

    map.setStyle({ ...FIRST, name: "renamed", zoom: 4 });

    assert.deepEqual(events, []);
  });

  test("hands transformStyle the current style as serialized, and diffs what it returns", () => {
    const { map } = loadedMap();
    map.addLayer({ id: "mine", type: "circle", source: "places" });
    const seen = [];

    map.setStyle(SECOND, {
      transformStyle: (previous, next) => {
        seen.push(previous);
        return { ...next, layers: [...next.layers, previous.layers.at(-1)] };
      },
    });

    assert.deepEqual(seen[0].layers.map((layer) => layer.id), ["background", "places", "mine"]);
    assert.deepEqual(seen[0].sources.places, FIRST.sources.places);
    assert.equal(seen[0].sprite, FIRST.sprite);
    assert.deepEqual(map.getLayersOrder(), ["land", "places", "mine"]);
  });

  test("fetches a style URL to diff, and diffs it once its JSON arrives", () => {
    const { map, events } = loadedMap();

    map.setStyle("https://tiles.test/second.json");

    assert.deepEqual(events, []);
    assert.deepEqual(map.getLayersOrder(), ["background", "places"]);

    map.loadStyle(SECOND);

    assert.deepEqual(events, ["style.load"]);
    assert.deepEqual(map.getLayersOrder(), ["land", "places"]);
  });

  // serialize() leaves `centerAltitude` out, and setState has no operation
  // for setCenterAltitude, so a style that sets it is never diffed.
  test("rebuilds a style it cannot diff, handing the transform the style before the change", () => {
    const { map, events } = loadedMap();
    const source = map.getSource("places");
    const seen = [];
    const transformStyle = (previous, next) => {
      seen.push([previous && previous.layers.length, next.centerAltitude]);
      return next;
    };

    map.setStyle({ ...SECOND, centerAltitude: 120 }, { transformStyle });

    assert.deepEqual(events, ["styledataloading"]);
    assert.match(map.warnings[0], /Unimplemented: setCenterAltitude/);
    assert.throws(() => map.addLayer(BACKGROUND), /Style is not done loading/);

    map.loadStyle();

    assert.deepEqual(events, ["styledataloading", "style.load"]);
    // Once for the diff, once for the new style.
    assert.deepEqual(seen, [
      [2, 120],
      [2, 120],
    ]);
    assert.notEqual(map.getSource("places"), source);
    assert.equal(map.hasImage("pin"), false);
    assert.deepEqual(map.requests, [
      ["sprite", FIRST.sprite],
      ["glyphs", FIRST.glyphs],
    ]);
  });

  test("builds a new style for diff: false, emptied until it loads", () => {
    const { map, events } = loadedMap();

    map.setStyle(SECOND, { diff: false });

    assert.deepEqual(events, ["styledataloading"]);
    assert.deepEqual(map.getLayersOrder(), []);

    map.loadStyle();

    assert.deepEqual(events, ["styledataloading", "style.load"]);
    assert.deepEqual(map.getLayersOrder(), ["land", "places"]);
    assert.equal(map.hasImage("pin"), false);
  });

  test("keeps the current style when the one to diff fails validation", () => {
    const { map, events } = loadedMap(["styledataloading", "style.load", "error"]);
    const invalid = { ...SECOND, layers: [{ id: "lost", type: "circle", source: "nowhere" }] };

    map.setStyle(invalid);

    assert.deepEqual(events, ["error"]);
    assert.deepEqual(map.getLayersOrder(), ["background", "places"]);
  });

  test("requests a sprite the diff changes, and keeps the glyphs it does not", () => {
    const { map } = loadedMap();

    map.setStyle({ ...SECOND, sprite: "https://tiles.test/other-sprite" });

    assert.deepEqual(map.requests, [["sprite", "https://tiles.test/other-sprite"]]);
  });

  // MapLibre's terrain holds the source object it was given. The diff does
  // not set an unchanged terrain again when its source is replaced.
  test("leaves terrain on the old object of a source the diff replaces", () => {
    const { map } = loadedMap();
    const dem = { type: "raster-dem", tiles: ["https://dem.test/{z}/{x}/{y}.png"] };
    const terrain = { source: "dem" };
    map.setStyle({ ...FIRST, sources: { ...FIRST.sources, dem }, terrain });
    const old = map.getSource("dem");

    const larger = { ...dem, tileSize: 512 };
    map.setStyle({ ...FIRST, sources: { ...FIRST.sources, dem: larger }, terrain });

    assert.notEqual(map.getSource("dem"), old);
    assert.equal(map.terrain.source, old);
  });
});

// A style can fail before MapLibre has any of it to diff or load: the request
// transform throws, or its promise rejects; the fetch fails, with an
// AJAXError for a status that is not ok, or with status 0 for a network error
// (makeFetchRequest in src/util/ajax.ts); or the body is not JSON, and
// response.json() rejects with a SyntaxError. A URL setStyle is fetching to
// diff fails in _diffStyle (src/ui/map.ts), which fires the error on the map
// and leaves the style on it as it was. A new style's URL, the first style's
// among them, fails in loadURL (src/style/style.ts), which fires it on the new
// style object, so that it reaches the map carrying that style as `style`, and
// the style object stays empty and never loads. A new style that fails
// validation is reported by that style object too, in _load.
describe("the fake's failed style requests", () => {
  const MISSING = "https://tiles.test/missing.json";
  const notFound = () => new maplibre.AJAXError(404, "Not Found", MISSING, new Blob());
  const TYPES = ["styledataloading", "style.load", "error"];

  // Each error event `map` fires from now on.
  function errorsOf(map) {
    const heard = [];
    map.on("error", (event) => heard.push(event));
    return heard;
  }

  test("builds an AJAXError with MapLibre's message, status and URL", () => {
    const error = notFound();

    assert.ok(error instanceof Error);
    assert.equal(error.message, `AJAXError: Not Found (404): ${MISSING}`);
    assert.equal(error.status, 404);
    assert.equal(error.statusText, "Not Found");
    assert.equal(error.url, MISSING);
  });

  test("fails a URL it was fetching to diff, keeping the style on the map", () => {
    const { map, events } = loadedMap(TYPES);
    const heard = errorsOf(map);
    const error = notFound();

    map.setStyle(MISSING);
    assert.ok(map._diffStyleRequest);

    map.failStyle(error);

    assert.deepEqual(events, ["error"]);
    assert.equal(heard[0].error, error);
    assert.equal(heard[0].style, undefined);
    assert.equal(map._diffStyleRequest, null);
    assert.deepEqual(map.getLayersOrder(), ["background", "places"]);
    assert.ok(map.hasImage("pin"));
    // Loaded as it was: the style methods work.
    map.addLayer({ id: "more", type: "circle", source: "places" });
  });

  test("fails a new style's URL, leaving an empty style object that never loads", () => {
    const { map, events } = loadedMap(TYPES);
    const heard = errorsOf(map);

    map.setStyle(MISSING, { diff: false });
    const style = map.style;
    assert.equal(map._diffStyleRequest, null);

    map.failStyle(new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"));

    assert.deepEqual(events, ["styledataloading", "error"]);
    assert.ok(style);
    assert.equal(heard[0].style, style);
    assert.match(heard[0].error.message, /is not valid JSON/);
    assert.deepEqual(map.getLayersOrder(), []);
    assert.throws(() => map.addLayer(BACKGROUND), /Style is not done loading/);
    assert.throws(() => map.failStyle(notFound()), /no style request/);
  });

  test("fails the first style's URL the same way", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: MISSING });
    const heard = errorsOf(map);

    map.failStyle(notFound());

    assert.equal(heard.length, 1);
    assert.equal(heard[0].style, map.style);
    assert.throws(() => map.addLayer(BACKGROUND), /Style is not done loading/);
  });

  test("reports a new style that fails validation with that style object", () => {
    const { map, events } = loadedMap(TYPES);
    const heard = errorsOf(map);

    map.setStyle({ ...SECOND, layers: [{ id: "lost", type: "circle", source: "nowhere" }] }, {
      diff: false,
    });
    map.loadStyle();

    assert.deepEqual(events, ["styledataloading", "error"]);
    assert.ok(heard[0].style);
    assert.equal(heard[0].style, map.style);
    assert.throws(() => map.addLayer(BACKGROUND), /Style is not done loading/);
  });

  // A diff's validation is the style object's as well (setState).
  test("reports a diff that fails validation with the style on the map", () => {
    const { map } = loadedMap();
    const heard = errorsOf(map);

    map.setStyle({ ...SECOND, layers: [{ id: "lost", type: "circle", source: "nowhere" }] });

    assert.ok(heard[0].style);
    assert.equal(heard[0].style, map.style);
  });

  // Both await the transform inside their try, so what it throws is caught
  // before they return, and reported then.
  test("fails a style's request at once, before setStyle returns, for a transform that throws", () => {
    for (const diff of [true, false]) {
      const { map, events } = loadedMap(TYPES);
      const heard = errorsOf(map);
      map.setTransformRequest(() => {
        throw new Error("no token");
      });

      map.setStyle(MISSING, { diff });

      assert.deepEqual(events, diff ? ["error"] : ["styledataloading", "error"]);
      assert.equal(heard[0].error.message, "no token");
      assert.equal(heard[0].style, diff ? undefined : map.style);
      assert.equal(map._diffStyleRequest, null);
      assert.equal(map.styleRequest, null);
    }
  });

  // The map's own listeners are added once the constructor has returned.
  test("fails the first style's request inside the constructor, before anything listens, for a transform that throws", () => {
    const map = new maplibre.Map({
      container: document.createElement("div"),
      style: MISSING,
      transformRequest: () => {
        throw new Error("no token");
      },
    });

    assert.equal(logged.errors.length, 1);
    assert.match(logged.errors[0], /no token/);
    logged.errors.length = 0;
    assert.equal(map.styleRequest, null);
  });

  test("fails a style's request once the promise the transform answers with rejects", async () => {
    const rejects = () => Promise.reject(new Error("token expired"));
    const first = new maplibre.Map({
      container: document.createElement("div"),
      style: MISSING,
      transformRequest: rejects,
    });
    const heardFirst = errorsOf(first);

    await nextTask();

    assert.deepEqual(
      heardFirst.map((event) => [event.error.message, event.style === first.style]),
      [["token expired", true]],
    );

    const { map } = loadedMap();
    const heard = errorsOf(map);
    map.setTransformRequest(rejects);
    map.setStyle(MISSING);

    assert.deepEqual(heard, []);
    assert.ok(map._diffStyleRequest);

    await nextTask();

    assert.deepEqual(
      heard.map((event) => [event.error.message, event.style]),
      [["token expired", undefined]],
    );
    assert.equal(map._diffStyleRequest, null);
    assert.deepEqual(map.getLayersOrder(), ["background", "places"]);
  });

  // loadURL leaves a failure it hears of after a newer request replaced its
  // own unreported (abortController.signal.aborted).
  test("leaves unreported a rejection for a style request another has replaced", async () => {
    const { map, events } = loadedMap(TYPES);
    map.setTransformRequest((url) =>
      url === MISSING ? Promise.reject(new Error("token expired")) : { url },
    );

    map.setStyle(MISSING, { diff: false });
    map.setStyle(FIRST, { diff: false });
    await nextTask();

    assert.deepEqual(events, ["styledataloading", "styledataloading"]);

    map.loadStyle();

    assert.deepEqual(events, ["styledataloading", "styledataloading", "style.load"]);
  });

  test("hands the style's request to the transform each time setStyle asks for a URL", () => {
    const { map } = loadedMap();
    map.transformed.length = 0;

    map.setStyle(MISSING);
    map.setStyle("https://tiles.test/other.json", { diff: false });
    map.setStyle(SECOND);

    assert.deepEqual(
      map.transformed.map(([url, resourceType]) => [url, resourceType]),
      [
        [MISSING, "Style"],
        ["https://tiles.test/other.json", "Style"],
      ],
    );
  });
});

// _diffStyle in src/ui/map.ts, the same in 6.19.0 and 6.20.0: a URL setStyle
// aborts the request _diffStyleRequest holds and holds its own. The request it
// aborted ends in its catch, or at its check of the abort signal once the
// transform has answered, and either sets _diffStyleRequest back to null,
// whatever request the field holds by then, and reports nothing. A setStyle
// after that aborts nothing, so the request before it goes on, and MapLibre
// diffs its JSON when it arrives, after the later style's if it is slower.
// _updateStyle aborts the request the field holds as well.
describe("the fake's overlapping style requests", () => {
  const RED = "https://tiles.test/red.json";
  const GREEN = "https://tiles.test/green.json";
  const BLUE = "https://tiles.test/blue.json";
  const styleOf = (name) => ({ ...FIRST, layers: [{ id: name, type: "background" }] });

  test("forgets the request in flight once the request it aborted has ended", async () => {
    const { map, events } = loadedMap(["styledataloading", "style.load", "error"]);

    map.setStyle(RED);
    const red = map._diffStyleRequest;
    map.setStyle(GREEN);

    assert.ok(map._diffStyleRequest);
    assert.notEqual(map._diffStyleRequest, red);

    await Promise.resolve();

    assert.equal(map._diffStyleRequest, null);
    assert.deepEqual(events, []);
  });

  test("diffs the JSON of a request a later setStyle could not abort when it arrives, after the later style's", async () => {
    const { map, events } = loadedMap();

    map.setStyle(RED);
    map.setStyle(GREEN);
    await Promise.resolve();
    map.setStyle(BLUE);

    assert.ok(map._diffStyleRequest);

    map.loadStyle(styleOf("blue"));

    assert.deepEqual(map.getLayersOrder(), ["blue"]);

    map.loadStyle(styleOf("green"), GREEN);

    assert.deepEqual(events, ["style.load", "style.load"]);
    assert.deepEqual(map.getLayersOrder(), ["green"]);
    // The request it aborted never answers.
    assert.throws(() => map.loadStyle(styleOf("red"), RED), /no style request for .*red\.json/);
  });

  test("aborts the request it holds when it builds a new style", async () => {
    const { map } = loadedMap();

    map.setStyle(RED);
    map.setStyle(SECOND, { diff: false });

    assert.equal(map._diffStyleRequest, null);

    await Promise.resolve();
    map.loadStyle();

    assert.deepEqual(map.getLayersOrder(), ["land", "places"]);
    assert.throws(() => map.loadStyle(styleOf("red"), RED), /no style request for .*red\.json/);
  });
});

// The runtime's global_state rests on where MapLibre keeps the style's global
// state and when it resets it (setGlobalStateProperty, setGlobalState,
// _setGlobalStateValues, _load and setState in src/style/style.ts, and the
// options setStyle defaults in src/ui/map.ts).
describe("the fake's global state", () => {
  // A style that declares two state properties, with their defaults.
  const STATEFUL = { ...FIRST, state: { theme: { default: "light" }, min: { default: 0 } } };

  function statefulMap(options = {}) {
    const map = new maplibre.Map({
      container: document.createElement("div"),
      style: STATEFUL,
      ...options,
    });
    map.loadStyle();
    return map;
  }

  test("starts from the defaults the style declares, overridden by the map's globalState", () => {
    assert.deepEqual(statefulMap().getGlobalState(), { theme: "light", min: 0 });
    assert.deepEqual(statefulMap({ globalState: { theme: "dark", extra: 1 } }).getGlobalState(), {
      theme: "dark",
      min: 0,
      extra: 1,
    });
  });

  test("throws for a property set before the style has loaded", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: STATEFUL });

    assert.throws(() => map.setGlobalStateProperty("theme", "dark"), /Style is not done loading/);
  });

  test("sets a property, and sets one given null to the style's default, or to null", () => {
    const map = statefulMap({ globalState: { theme: "dark" } });

    map.setGlobalStateProperty("theme", "sepia");
    map.setGlobalStateProperty("undeclared", 5);

    assert.deepEqual(map.getGlobalState(), { theme: "sepia", min: 0, undeclared: 5 });

    // To the style's default, not to the map's globalState.
    map.setGlobalStateProperty("theme", null);
    map.setGlobalStateProperty("undeclared", null);

    assert.deepEqual(map.getGlobalState(), { theme: "light", min: 0, undeclared: null });
    assert.deepEqual(map.callsTo("setGlobalStateProperty"), [
      ["theme", "sepia"],
      ["undeclared", 5],
      ["theme", null],
      ["undeclared", null],
    ]);
  });

  test("keeps every property through a diff that leaves the style's state as it was", () => {
    const map = statefulMap();
    map.setGlobalStateProperty("theme", "sepia");
    map.setGlobalStateProperty("undeclared", 5);

    map.setStyle({ ...SECOND, state: STATEFUL.state }, { globalState: { theme: "dark" } });

    assert.deepEqual(map.getLayersOrder(), ["land", "places"]);
    assert.deepEqual(map.getGlobalState(), { theme: "sepia", min: 0, undeclared: 5 });
  });

  test("sets a diffed style's new state from the globalState given, else its defaults", () => {
    const map = statefulMap({ globalState: { min: 3 } });
    map.setGlobalStateProperty("theme", "sepia");
    map.setGlobalStateProperty("undeclared", 5);
    const state = { theme: { default: "night" }, min: { default: 1 } };

    // The map's globalState stands in for one setStyle is not given.
    map.setStyle({ ...SECOND, state });

    assert.deepEqual(map.getGlobalState(), { theme: "night", min: 3, undeclared: 5 });

    map.setStyle({ ...SECOND, state: { theme: { default: "dusk" } } }, { globalState: {} });

    // Only the keys of the new state and of the globalState given are set.
    assert.deepEqual(map.getGlobalState(), { theme: "dusk", min: 3, undeclared: 5 });
  });

  test("starts a rebuilt style from the globalState given, else the map's, over its defaults", () => {
    const map = statefulMap({ globalState: { min: 3 } });
    map.setGlobalStateProperty("theme", "sepia");

    map.setStyle(STATEFUL, { diff: false, globalState: { theme: "dark" } });

    // A new style object, with nothing set yet.
    assert.deepEqual(map.getGlobalState(), {});

    map.loadStyle();

    assert.deepEqual(map.getGlobalState(), { theme: "dark", min: 0 });

    map.setStyle(STATEFUL, { diff: false });
    map.loadStyle();

    assert.deepEqual(map.getGlobalState(), { theme: "light", min: 3 });
  });

  // setGlobalState reads the style's state only for a key whose initial value
  // is null or missing, and a style without state has none to read.
  test("fails to load a style without state when the globalState given holds null", () => {
    const map = new maplibre.Map({
      container: document.createElement("div"),
      style: FIRST,
      globalState: { theme: null },
    });

    assert.throws(() => map.loadStyle(), TypeError);
  });
});

// The runtime's projection prop and on_projection_transition rest on when
// MapLibre puts a projection in place and says so (setProjection, _load,
// setState and _applyProjection in src/style/style.ts, migrateProjection in
// src/ui/map.ts, createProjectionFromName in
// src/geo/projection/projection_factory.ts).
describe("the fake's projection", () => {
  const GLOBE = { type: "globe" };
  const STEP = { type: ["step", ["zoom"], "vertical-perspective", 11, "mercator"] };

  // A map with `style`, and the `newProjection` of every projectiontransition
  // it fires, with `style.load` among them.
  function projectionMap(style = FIRST) {
    const map = new maplibre.Map({ container: document.createElement("div"), style });
    const events = [];
    map.on("projectiontransition", (event) => events.push(event.newProjection));
    map.on("style.load", () => events.push("style.load"));
    return { map, events };
  }

  test("puts a loading style's projection in place before style.load, else mercator", () => {
    const { map, events } = projectionMap();

    map.loadStyle();

    assert.deepEqual(events, ["mercator", "style.load"]);
    assert.equal(map.getProjection(), undefined);

    const globe = projectionMap({ ...FIRST, projection: GLOBE });
    globe.map.loadStyle();

    assert.deepEqual(globe.events, ["globe", "style.load"]);
    assert.deepEqual(globe.map.getProjection(), GLOBE);
  });

  test("throws for a projection set before the style has loaded", () => {
    const { map } = projectionMap();

    assert.throws(() => map.setProjection(GLOBE), /Style is not done loading/);
  });

  test("sets a projection and says so, and says nothing for the one in place", () => {
    const { map, events } = projectionMap();
    map.loadStyle();
    events.length = 0;

    map.setProjection(GLOBE);
    map.setProjection({ type: "globe" });
    map.setProjection({ type: "vertical-perspective" });

    assert.deepEqual(events, ["globe", "vertical-perspective"]);
    assert.deepEqual(map.getProjection(), { type: "vertical-perspective" });
    assert.deepEqual(map.callsTo("setProjection"), [
      [GLOBE],
      [{ type: "globe" }],
      [{ type: "vertical-perspective" }],
    ]);

    // Undefined is mercator, and leaves the style without a projection.
    map.setProjection(undefined);

    assert.deepEqual(events, ["globe", "vertical-perspective", "mercator"]);
    assert.equal(map.getProjection(), undefined);
  });

  // An expression makes a globe projection, which MapLibre names "globe" and
  // builds again for every expression. Asked for "globe" while one is in
  // place, it keeps it, though the style now says "globe".
  test("names an expression's projection globe, and keeps it when asked for globe", () => {
    const { map, events } = projectionMap();
    map.loadStyle();
    events.length = 0;

    map.setProjection(STEP);
    map.setProjection(STEP);
    map.setProjection(GLOBE);

    assert.deepEqual(events, ["globe", "globe"]);
    assert.deepEqual(map.getProjection(), GLOBE);
    assert.deepEqual(map.projection, STEP.type);
  });

  test("puts a diffed style's projection in place only when it changed", () => {
    const { map, events } = projectionMap();
    map.loadStyle();
    events.length = 0;

    map.setStyle({ ...SECOND, projection: GLOBE });
    map.setStyle({ ...FIRST, projection: GLOBE });

    assert.deepEqual(events, ["globe", "style.load", "style.load"]);

    map.setStyle(FIRST);

    assert.deepEqual(events, ["globe", "style.load", "style.load", "mercator", "style.load"]);
  });

  test("puts the projection of a style built from scratch in place, whatever it was", () => {
    const { map, events } = projectionMap({ ...FIRST, projection: GLOBE });
    map.loadStyle();
    events.length = 0;

    map.setStyle({ ...SECOND, projection: GLOBE }, { diff: false });
    map.loadStyle();

    assert.deepEqual(events, ["globe", "style.load"]);
  });
});

// The runtime keeps what it owns through a WebGL context loss by what
// MapLibre does then: it destroys the style and keeps a snapshot of it, and
// once the context is back it builds the style again from that snapshot, as
// a new style (_contextLost, _contextRestored, _takeStyleSnapshot and
// _restoreStyleSnapshot in src/ui/map.ts; the same in 6.20.0). Between the
// two the map has no style object (_lazyInitEmptyStyle and the methods that
// reach this.style in src/ui/map.ts).
describe("the fake's WebGL context loss", () => {
  const STATEFUL = { ...FIRST, state: { theme: { default: "light" } } };
  const TYPES = [
    "webglcontextlost",
    "styledataloading",
    "webglcontextrestored",
    "projectiontransition",
    "terrain",
    "style.load",
  ];

  // A loaded map holding a source, a layer, an image, terrain, a sky, a
  // projection and a global state set after it loaded, each added the way
  // the runtime adds them, and every event of TYPES it fires from then on.
  function decoratedMap() {
    const map = new maplibre.Map({
      container: document.createElement("div"),
      style: STATEFUL,
      globalState: { theme: "dark" },
    });
    map.loadStyle();
    map.addSource("dem", { type: "raster-dem", url: "https://dem.test/tiles.json" });
    map.addLayer({ id: "dots", type: "circle", source: "places", paint: { "circle-radius": 4 } });
    map.setPaintProperty("dots", "circle-radius", 9);
    map.addImage("pin", { width: 32, height: 32 }, { pixelRatio: 2 });
    map.setTerrain({ source: "dem", exaggeration: 1.5 });
    map.setSky({ "sky-color": "#199EF3" });
    map.setProjection({ type: "globe" });
    map.setGlobalStateProperty("theme", "sepia");

    const events = [];
    TYPES.forEach((type) => map.on(type, () => events.push(type)));
    map.calls.length = 0;
    return { map, events };
  }

  test("destroys the style and fires webglcontextlost, leaving the map without a style", () => {
    const { map, events } = decoratedMap();

    map.loseContext();

    assert.deepEqual(events, ["webglcontextlost"]);
    // Reached through this.style?. as nothing.
    assert.equal(map.getSource("places"), undefined);
    assert.equal(map.getLayer("dots"), undefined);
    assert.deepEqual(map.getLayersOrder(), []);
    assert.equal(map.getStyle(), undefined);
    map.setPaintProperty("dots", "circle-radius", 3);
    map.setFilter("dots", ["has", "name"]);
    // Reached through this.style. as a TypeError.
    assert.throws(() => map.hasImage("pin"), TypeError);
    assert.throws(() => map.getImage("pin"), TypeError);
    assert.throws(() => map.removeLayer("dots"), TypeError);
    assert.throws(() => map.removeSource("places"), TypeError);
    assert.throws(() => map.setLayoutProperty("dots", "visibility", "none"), TypeError);
    assert.throws(() => map.setGlobalStateProperty("theme", "dark"), TypeError);
    assert.throws(() => map.getGlobalState(), TypeError);
    assert.throws(() => map.getSky(), TypeError);
    assert.throws(() => map.getProjection(), TypeError);
    assert.throws(() => map.setTerrain(null), TypeError);
    // The map's terrain object is left as it was.
    assert.deepEqual(map.getTerrain(), { source: "dem", exaggeration: 1.5 });
    assert.deepEqual(events, ["webglcontextlost"]);
  });

  // _lazyInitEmptyStyle: a new style object, loaded at once from an empty
  // style, before the call goes on.
  test("builds an empty style at once for a source, layer, image, sky or projection added meanwhile", () => {
    for (const add of [
      (map) => map.addSource("more", { type: "geojson", data: POINTS }),
      (map) => map.addLayer(BACKGROUND),
      (map) => map.addImage("dot", { width: 8, height: 8 }),
      (map) => map.setSky({ "sky-color": "#000000" }),
      (map) => map.setProjection({ type: "globe" }),
    ]) {
      const { map, events } = decoratedMap();
      map.loseContext();

      add(map);

      // setProjection then puts its own projection in place.
      assert.deepEqual(events.slice(0, 5), [
        "webglcontextlost",
        "styledataloading",
        "projectiontransition",
        "terrain",
        "style.load",
      ]);
      assert.equal(map.getSource("places"), undefined);
      assert.deepEqual(map.getGlobalState(), {});
    }
  });

  test("builds the style again from its snapshot once the context is restored", () => {
    const { map, events } = decoratedMap();
    const snapshot = map.getStyle();
    map.loseContext();

    map.restoreContext();

    // A new style object, built from scratch, with the snapshot's images from
    // the start. The style itself arrives a frame later.
    assert.deepEqual(events, ["webglcontextlost", "styledataloading", "webglcontextrestored"]);
    assert.deepEqual(map.callsTo("setStyle"), [[snapshot, { diff: false }]]);
    assert.ok(map.hasImage("pin"));
    assert.deepEqual(map.getImage("pin"), { data: { width: 32, height: 32 }, pixelRatio: 2 });
    assert.deepEqual(map.getLayersOrder(), []);

    map.loadStyle();

    assert.deepEqual(events, TYPES);
    assert.deepEqual(map.getStyle(), snapshot);
    assert.deepEqual(map.getLayersOrder(), ["background", "places", "dots"]);
    assert.equal(map.getLayer("dots").paint["circle-radius"], 9);
    assert.deepEqual(map.getTerrain(), { source: "dem", exaggeration: 1.5 });
    assert.equal(map.terrain.source, map.getSource("dem"));
    assert.deepEqual(map.getSky(), { "sky-color": "#199EF3" });
    assert.deepEqual(map.getProjection(), { type: "globe" });
    assert.equal(map.projection, "globe");
    // From the map's globalState over the style's defaults: what was set
    // after the style loaded is gone.
    assert.deepEqual(map.getGlobalState(), { theme: "dark" });
    // And the snapshot is used once.
    map.restoreContext();
    assert.deepEqual(map.callsTo("setStyle").length, 1);
  });

  // serialize() answers undefined for a style that has not loaded, so the
  // snapshot holds no style and nothing is built again.
  test("builds nothing again for a context lost while the style was loading", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const events = [];
    TYPES.forEach((type) => map.on(type, () => events.push(type)));

    map.loseContext();
    map.restoreContext();

    assert.deepEqual(events, ["webglcontextlost", "webglcontextrestored"]);
    assert.deepEqual(map.callsTo("setStyle"), []);
    assert.equal(map.getStyle(), undefined);
  });

  // _updateStyle aborts the style request setStyle was fetching to diff.
  test("drops a style URL it was fetching to diff once it builds the style again", () => {
    const { map, events } = decoratedMap();
    map.setStyle("https://tiles.test/dark.json");
    map.loseContext();

    map.restoreContext();
    map.loadStyle();

    assert.deepEqual(events, TYPES);
    assert.deepEqual(map.getLayersOrder(), ["background", "places", "dots"]);
  });
});

// The runtime changes a source's tiles, its TileJSON URL and its cluster
// options in place, with the setters MapLibre gives a source of each type
// (setTiles and setUrl in src/source/vector_tile_source.ts and
// src/source/raster_tile_source.ts, which raster-dem inherits;
// setClusterOptions, getClusterOptions and serialize in
// src/source/geojson_source.ts; addSource in src/style/style.ts). The same in
// 6.20.0.
describe("the fake's source setters", () => {
  const POINT_DATA = {
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } }],
  };

  function sourceMap(options = {}) {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST, ...options });
    map.loadStyle();
    map.calls.length = 0;
    return map;
  }

  test("sets a tiled source's tiles or URL on the same object, as serialize() then says", () => {
    for (const type of ["vector", "raster", "raster-dem"]) {
      const map = sourceMap();
      map.addSource("tiled", { type, tiles: ["https://a.test/{z}/{x}/{y}"], maxzoom: 14 });
      const source = map.getSource("tiled");

      assert.equal(source.setTiles(["https://b.test/{z}/{x}/{y}"]), source);
      assert.equal(source.setUrl("https://b.test/tiles.json"), source);

      assert.equal(map.getSource("tiled"), source);
      assert.deepEqual(map.getStyle().sources.tiled, {
        type,
        tiles: ["https://b.test/{z}/{x}/{y}"],
        url: "https://b.test/tiles.json",
        maxzoom: 14,
      });
      assert.deepEqual(map.calls.slice(1), [
        ["setTiles", "tiled", ["https://b.test/{z}/{x}/{y}"]],
        ["setUrl", "tiled", "https://b.test/tiles.json"],
      ]);
      assert.equal(source.setClusterOptions, undefined);
    }
  });

  // setClusterOptions sets `cluster` to what it is given, and each of the
  // other two only when given. MapLibre keeps them where serialize() does not
  // read them, so getStyle() goes on describing the options the source was
  // added with.
  test("sets a GeoJSON source's cluster options, which serialize() does not report", async () => {
    const map = sourceMap();
    const spec = { type: "geojson", data: POINT_DATA, cluster: true, clusterRadius: 40, maxzoom: 14 };
    map.addSource("points", spec);
    const source = map.getSource("points");

    assert.deepEqual(source.getClusterOptions(), {
      cluster: true,
      clusterRadius: 40,
      clusterMaxZoom: 13,
    });

    await source.setClusterOptions({ cluster: true, clusterRadius: 80, clusterMaxZoom: 9 });

    assert.deepEqual(source.getClusterOptions(), {
      cluster: true,
      clusterRadius: 80,
      clusterMaxZoom: 9,
    });
    assert.deepEqual(map.getStyle().sources.points, spec);

    await source.setClusterOptions({ clusterRadius: 60 });

    assert.deepEqual(source.getClusterOptions(), {
      cluster: undefined,
      clusterRadius: 60,
      clusterMaxZoom: 9,
    });
    assert.equal(await source.getClusterExpansionZoom(1), null);
    assert.equal(map.getSource("points"), source);
    assert.deepEqual(map.callsTo("setClusterOptions"), [
      ["points", { cluster: true, clusterRadius: 80, clusterMaxZoom: 9 }],
      ["points", { clusterRadius: 60 }],
    ]);
    assert.equal(source.setTiles, undefined);
    assert.equal(source.setUrl, undefined);
  });

  test("starts a GeoJSON source with MapLibre's cluster defaults", () => {
    const map = sourceMap();
    map.addSource("points", { type: "geojson", data: POINT_DATA });

    assert.deepEqual(map.getSource("points").getClusterOptions(), {
      cluster: false,
      clusterRadius: 50,
      clusterMaxZoom: 17,
    });
  });

  // Since before 6.19.0, `if (this.map?._collectResourceTiming)
  // source.collectResourceTiming = true` in addSource.
  test("writes collectResourceTiming into the source it is given, on a map built with it", () => {
    const timed = sourceMap({ collectResourceTiming: true });
    const untimed = sourceMap();
    const given = { type: "geojson", data: POINT_DATA };
    const other = { type: "geojson", data: POINT_DATA };

    timed.addSource("points", given);
    untimed.addSource("points", other);

    assert.equal(given.collectResourceTiming, true);
    assert.equal(timed.getStyle().sources.points.collectResourceTiming, true);
    assert.equal(Object.hasOwn(other, "collectResourceTiming"), false);
  });
});

// The runtime hands a GeoJSON source a diff with updateData, and carries the
// source through a style change, a style built again and a lost context from
// what serialize() reports. So the fake applies a diff as MapLibre does
// (updateData, _onWorkerUpdateResult, _applyDiffToSource and serialize in
// src/source/geojson_source.ts; toUpdateable and applySourceDiff in
// src/source/geojson_source_diff.ts), the same in 6.20.0: the source's own
// copy of the data changes once its worker has answered, removals first,
// then additions, then updates.
describe("the fake's GeoJSON updateData", () => {
  const vehicle = (id, coordinates, properties = {}) => ({
    type: "Feature",
    id,
    properties,
    geometry: { type: "Point", coordinates },
  });

  const FLEET = {
    type: "FeatureCollection",
    features: [
      vehicle(1, [0, 0], { name: "one" }),
      vehicle(2, [1, 1], { name: "two", speed: 3 }),
      vehicle(3, [2, 2], { name: "three" }),
    ],
  };

  function fleetMap(spec = {}) {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    map.loadStyle();
    map.addSource("fleet", { type: "geojson", data: FLEET, ...spec });
    map.calls.length = 0;
    return { map, source: map.getSource("fleet") };
  }

  const dataOf = (map) => map.getStyle().sources.fleet.data;

  test("applies a diff once its worker answers, as serialize() then says", async () => {
    const { map, source } = fleetMap();
    const diff = {
      remove: [1],
      add: [vehicle(4, [3, 3], { name: "four" })],
      update: [
        {
          id: 2,
          newGeometry: { type: "Point", coordinates: [5, 5] },
          removeProperties: ["name"],
          addOrUpdateProperties: [{ key: "speed", value: 9 }],
        },
      ],
    };

    const done = source.updateData(diff);

    assert.deepEqual(dataOf(map), FLEET);

    source.applyUpdates();
    await done;

    assert.deepEqual(dataOf(map), {
      type: "FeatureCollection",
      features: [
        vehicle(2, [5, 5], { speed: 9 }),
        vehicle(3, [2, 2], { name: "three" }),
        vehicle(4, [3, 3], { name: "four" }),
      ],
    });
    assert.deepEqual(await source.getData(), dataOf(map));
    assert.deepEqual(map.callsTo("updateData"), [["fleet", diff]]);
    assert.deepEqual(FLEET.features[1], vehicle(2, [1, 1], { name: "two", speed: 3 }));
  });

  // An added feature whose id the data holds replaces it where it is; an
  // update or a removal of an id the data lacks does nothing; removeAll
  // comes before the additions.
  test("replaces a feature added again in its place, and ignores ids it lacks", async () => {
    const { map, source } = fleetMap();

    source.updateData({
      add: [vehicle(1, [9, 9])],
      remove: [7],
      update: [{ id: 8, newGeometry: { type: "Point", coordinates: [0, 0] } }],
    });
    source.applyUpdates();

    assert.deepEqual(
      dataOf(map).features.map((feature) => [feature.id, feature.geometry.coordinates]),
      [
        [1, [9, 9]],
        [2, [1, 1]],
        [3, [2, 2]],
      ],
    );

    source.updateData({ removeAll: true, add: [vehicle(5, [4, 4])] });
    source.applyUpdates();

    assert.deepEqual(dataOf(map), { type: "FeatureCollection", features: [vehicle(5, [4, 4])] });
  });

  test("knows a feature by the property promoteId names, when it is a string", async () => {
    const byProperty = (vid, coordinates) => ({
      type: "Feature",
      properties: { vid },
      geometry: { type: "Point", coordinates },
    });
    const { map, source } = fleetMap({
      data: { type: "FeatureCollection", features: [byProperty("a", [0, 0])] },
      promoteId: "vid",
    });

    source.updateData({
      add: [byProperty("b", [1, 1])],
      update: [{ id: "a", newGeometry: { type: "Point", coordinates: [2, 2] } }],
    });
    source.applyUpdates();

    assert.deepEqual(dataOf(map).features, [byProperty("a", [2, 2]), byProperty("b", [1, 1])]);
  });

  // _applyDiffToSource throws, and the source reports it through the map's
  // `error` event; its data stays as it was.
  test("reports data whose features lack an id or share one, and keeps it", async () => {
    for (const features of [
      [vehicle(1, [0, 0]), { ...vehicle(2, [1, 1]), id: undefined }],
      [vehicle(1, [0, 0]), vehicle(1, [1, 1])],
    ]) {
      const data = { type: "FeatureCollection", features };
      const { map, source } = fleetMap({ data });
      const errors = [];
      map.on("error", (event) => errors.push([event.error.message, event.sourceId]));

      source.updateData({ remove: [1] });
      source.applyUpdates();

      assert.deepEqual(errors, [
        ['GeoJSONSource "fleet": GeoJSON data is not compatible with updateData', "fleet"],
      ]);
      assert.deepEqual(dataOf(map), data);
    }
  });

  // A source whose data is a URL has none of its own until the worker sends
  // back what it loaded, which here never happens.
  test("leaves data given as a URL as it is", () => {
    const { map, source } = fleetMap({ data: "https://tiles.test/fleet.geojson" });

    source.updateData({ remove: [1] });
    source.applyUpdates();

    assert.equal(dataOf(map), "https://tiles.test/fleet.geojson");
  });

  // setData replaces the updates waiting to be sent, and marks the one being
  // sent as replaced, whose diff is then not applied (UpdateQueue#replace in
  // src/util/update_queue.ts).
  test("drops a diff that setData replaced before the worker answered", async () => {
    const { map, source } = fleetMap();
    const replacement = { type: "FeatureCollection", features: [vehicle(9, [9, 9])] };

    const done = source.updateData({ remove: [1, 2] });
    source.setData(replacement);
    source.applyUpdates();
    await done;

    assert.deepEqual(dataOf(map), replacement);
  });
});

// The runtime orders the two ends of a zoom or pitch range by what the map
// holds, so the fake refuses the same limits MapLibre does and reports the
// limits in force as MapLibre does (setMinZoom, setMaxZoom, setMinPitch,
// setMaxPitch and their getters in src/ui/map.ts).
describe("the fake's zoom and pitch limits", () => {
  const limitedMap = () =>
    new maplibre.Map({
      container: document.createElement("div"),
      style: FIRST,
      minZoom: 2,
      maxZoom: 4,
      minPitch: 10,
      maxPitch: 20,
    });

  test("reports the limits in force, MapLibre's own for one cleared", () => {
    const map = limitedMap();

    assert.equal(map.getMaxZoom(), 4);
    assert.equal(map.getMaxPitch(), 20);

    map.setMaxZoom(null);
    map.setMaxPitch(null);

    assert.equal(map.getMaxZoom(), 22);
    assert.equal(map.getMaxPitch(), 60);
  });

  test("refuses a minimum above the maximum in force, and a maximum below the minimum", () => {
    const map = limitedMap();

    assert.throws(() => map.setMinZoom(8), /minZoom must be between -2 and the current maxZoom/);
    assert.throws(() => map.setMaxZoom(1), /maxZoom must be greater than the current minZoom/);
    assert.throws(() => map.setMinPitch(30), /minPitch must be between 0 and the current maxPitch/);
    assert.throws(() => map.setMaxPitch(5), /maxPitch must be greater than the current minPitch/);

    // A refused limit leaves the one in force.
    assert.deepEqual(map.limits, { minZoom: 2, maxZoom: 4, minPitch: 10, maxPitch: 20 });
  });
});

// The camera's roll, centre elevation, padding and field of view, and the
// camera methods HoloMap.API sends: jumpTo, setPadding, setRoll,
// setCenterElevation and setVerticalFieldOfView in src/ui/camera.ts, setFov
// and setPadding in src/camera/camera_updates.ts, interpolatePadding in
// src/camera/camera_view_state.ts.
describe("the fake's camera", () => {
  const cameraMap = (options = {}) =>
    new maplibre.Map({ container: document.createElement("div"), style: FIRST, ...options });

  // The events `map` fires, by type, while `fn` runs.
  function eventsDuring(map, fn) {
    const types = ["movestart", "move", "moveend", "rollstart", "roll", "rollend", "zoomend"];
    const fired = [];
    const listeners = types.map((type) => [type, () => fired.push(type)]);
    listeners.forEach(([type, listener]) => map.on(type, listener));
    fn();
    listeners.forEach(([type, listener]) => map.off(type, listener));
    return fired;
  }

  test("starts with the roll and the elevation it is built with, no padding, and MapLibre's field of view", () => {
    const map = cameraMap({ roll: 12, elevation: 300 });

    assert.equal(map.getRoll(), 12);
    assert.equal(map.getCenterElevation(), 300);
    assert.deepEqual(map.getPadding(), { top: 0, bottom: 0, left: 0, right: 0 });
    assert.ok(Math.abs(map.getVerticalFieldOfView() - 36.8699) < 1e-4);
    assert.equal(map.getCenterClampedToGround(), true);
    assert.equal(cameraMap({ centerClampedToGround: false }).getCenterClampedToGround(), false);
  });

  test("jumps to a roll with its events, and to an elevation and a padding with a move's alone", () => {
    const map = cameraMap();

    assert.deepEqual(
      eventsDuring(map, () => map.jumpTo({ roll: 20 })),
      ["movestart", "move", "rollstart", "roll", "rollend", "moveend"],
    );
    assert.deepEqual(
      eventsDuring(map, () => map.jumpTo({ elevation: 120, padding: { left: 300 } })),
      ["movestart", "move", "moveend"],
    );
    assert.deepEqual([map.getRoll(), map.getCenterElevation()], [20, 120]);
  });

  test("sets the padding's sides given, keeps the others, and hands out a copy", () => {
    const map = cameraMap();

    map.setPadding({ left: 300, top: 40 });
    map.setPadding({ top: 10 });

    const padding = map.getPadding();
    assert.deepEqual(padding, { top: 10, bottom: 0, left: 300, right: 0 });
    padding.left = 0;
    assert.equal(map.getPadding().left, 300);
  });

  test("sets the roll and the centre elevation as jumps do, with the event data given", () => {
    const map = cameraMap();
    const data = [];
    map.on("rollend", (event) => data.push(event.holoMapReconciled));

    map.setRoll(15, { holoMapReconciled: true });
    map.setCenterElevation(80);

    assert.deepEqual(
      map.callsTo("jumpTo").map(([camera]) => camera),
      [{ roll: 15 }, { elevation: 80 }],
    );
    assert.deepEqual(data, [true]);
  });

  test("keeps the field of view between 0.1 and 150 degrees, with a move only for another value", () => {
    const map = cameraMap();

    assert.deepEqual(eventsDuring(map, () => map.setVerticalFieldOfView(30)), [
      "movestart",
      "move",
      "moveend",
    ]);
    assert.equal(map.getVerticalFieldOfView(), 30);
    assert.deepEqual(
      eventsDuring(map, () => map.setVerticalFieldOfView(30)),
      [],
    );

    map.setVerticalFieldOfView(200);
    assert.equal(map.getVerticalFieldOfView(), 150);
    map.setVerticalFieldOfView(0);
    assert.equal(map.getVerticalFieldOfView(), 0.1);
  });

  test("records the animated moves with their arguments, and leaves the camera where it is", () => {
    const map = cameraMap({ center: [10, 20], zoom: 3 });
    const easing = (t) => t;
    map.calls.length = 0;

    map.panBy([0, -200], { easing });
    map.panTo([1, 2], { duration: 300 });
    map.zoomTo(5, { around: [10, 20] });
    map.rotateTo(90);
    map.zoomIn();
    map.zoomOut({ duration: 0 });
    map.resetNorth();
    map.resetNorthPitch();
    map.snapToNorth();
    map.fitScreenCoordinates([0, 0], [100, 100], 45, { padding: 20 });
    map.stop();

    assert.deepEqual(
      map.calls.map(([name, ...args]) => [name, ...args.slice(0, -1)]),
      [
        ["panBy", [0, -200], { easing }],
        ["panTo", [1, 2], { duration: 300 }],
        ["zoomTo", 5, { around: [10, 20] }],
        ["rotateTo", 90, undefined],
        ["zoomIn", undefined],
        ["zoomOut", { duration: 0 }],
        ["resetNorth", undefined],
        ["resetNorthPitch", undefined],
        ["snapToNorth", undefined],
        ["fitScreenCoordinates", [0, 0], [100, 100], 45, { padding: 20 }],
        ["stop"],
      ],
    );
    assert.deepEqual(map.getCenter().toArray(), [10, 20]);
    assert.equal(map.getZoom(), 3);
  });

  test("keeps whether the centre is clamped to the ground, which moves nothing", () => {
    const map = cameraMap();

    assert.deepEqual(
      eventsDuring(map, () => map.setCenterClampedToGround(false)),
      [],
    );
    assert.equal(map.getCenterClampedToGround(), false);
  });
});

// The constructor options a built map can change: setZoomSnap and
// setAnisotropicFilterPitch in src/ui/map.ts, and the map's
// cancelPendingTileRequestsWhileZooming property, which
// src/tile/tile_manager.ts reads on each update.
describe("the fake's options a built map changes", () => {
  const optionsMap = (options = {}) =>
    new maplibre.Map({ container: document.createElement("div"), style: FIRST, ...options });

  test("starts with MapLibre's defaults, or the options it is built with", () => {
    const map = optionsMap();
    assert.deepEqual(
      [map.getZoomSnap(), map.getAnisotropicFilterPitch(), map.cancelPendingTileRequestsWhileZooming],
      [0, 20, true],
    );

    const built = optionsMap({
      zoomSnap: 0.5,
      anisotropicFilterPitch: 40,
      cancelPendingTileRequestsWhileZooming: false,
    });
    assert.deepEqual(
      [
        built.getZoomSnap(),
        built.getAnisotropicFilterPitch(),
        built.cancelPendingTileRequestsWhileZooming,
      ],
      [0.5, 40, false],
    );
  });

  test("sets the zoom snap and the anisotropic filter pitch, the pitch's default for null", () => {
    const map = optionsMap();

    map.setZoomSnap(0.25);
    map.setAnisotropicFilterPitch(45);
    assert.deepEqual([map.getZoomSnap(), map.getAnisotropicFilterPitch()], [0.25, 45]);

    map.setAnisotropicFilterPitch(null);
    assert.equal(map.getAnisotropicFilterPitch(), 20);
  });

  test("refuses an anisotropic filter pitch outside 0 to 180, keeping the one it has", () => {
    const map = optionsMap({ anisotropicFilterPitch: 40 });

    assert.throws(
      () => map.setAnisotropicFilterPitch(200),
      /anisotropicFilterPitch must be less than or equal to 180/,
    );
    assert.throws(
      () => map.setAnisotropicFilterPitch(-1),
      /anisotropicFilterPitch must be greater than or equal to 0/,
    );
    assert.equal(map.getAnisotropicFilterPitch(), 40);
  });
});

// The handler settings HoloMap.Map's handler props send: scrollZoom's
// enable(), which does nothing while the handler is on, and its rates
// (src/ui/handler/scroll_zoom.ts); touchZoomRotate's rotation switch, rate
// and threshold (src/ui/handler/shim/two_fingers_touch.ts and
// src/ui/handler/two_fingers_touch.ts); the keyboard's rotation switch
// (src/ui/handler/keyboard.ts).
describe("the fake's interaction handlers", () => {
  const handlerMap = (options = {}) =>
    new maplibre.Map({ container: document.createElement("div"), style: FIRST, ...options });

  test("keeps scroll zoom's settings while it is on, as MapLibre's enable() does", () => {
    const map = handlerMap({ scrollZoom: { around: "center" } });

    map.scrollZoom.enable({ around: "pointer" });
    assert.deepEqual(map.scrollZoom.settings, { around: "center" });

    map.scrollZoom.disable();
    map.scrollZoom.enable({ around: "pointer" });
    assert.deepEqual(map.scrollZoom.settings, { around: "pointer" });

    // The other handlers take new settings while they are on.
    map.dragRotate.enable({ around: "pointer" });
    assert.deepEqual(map.dragRotate.settings, { around: "pointer" });
  });

  test("sets the scroll and pinch rates, a pinch's back to MapLibre's default for undefined", () => {
    const map = handlerMap();

    assert.deepEqual([map.scrollZoom.zoomRate, map.scrollZoom.wheelZoomRate], [1 / 100, 1 / 450]);
    assert.deepEqual([map.touchZoomRotate.zoomRate, map.touchZoomRotate.zoomThreshold], [1, 0.1]);

    map.scrollZoom.setZoomRate(1 / 50);
    map.scrollZoom.setWheelZoomRate(1 / 300);
    map.touchZoomRotate.setZoomRate(0.5);
    map.touchZoomRotate.setZoomThreshold(0.3);
    assert.deepEqual([map.scrollZoom.zoomRate, map.scrollZoom.wheelZoomRate], [1 / 50, 1 / 300]);
    assert.deepEqual([map.touchZoomRotate.zoomRate, map.touchZoomRotate.zoomThreshold], [0.5, 0.3]);

    map.touchZoomRotate.setZoomRate(undefined);
    map.touchZoomRotate.setZoomThreshold(undefined);
    assert.deepEqual([map.touchZoomRotate.zoomRate, map.touchZoomRotate.zoomThreshold], [1, 0.1]);
  });

  test("turns keyboard and touch rotation off and on, through the handler turning off and on", () => {
    const map = handlerMap();

    map.keyboard.disableRotation();
    map.touchZoomRotate.disableRotation();
    map.keyboard.disable();
    map.keyboard.enable();
    map.touchZoomRotate.disable();
    map.touchZoomRotate.enable(true);

    assert.deepEqual([map.keyboard.rotationDisabled, map.touchZoomRotate.rotationDisabled], [
      true,
      true,
    ]);
    // Rotation aside, both are on.
    assert.ok(map.keyboard.isEnabled() && map.touchZoomRotate.isEnabled());

    map.keyboard.enableRotation();
    map.touchZoomRotate.enableRotation();
    assert.deepEqual([map.keyboard.rotationDisabled, map.touchZoomRotate.rotationDisabled], [
      false,
      false,
    ]);
    assert.deepEqual(
      map.calls.map(([name]) => name).filter((name) => /Rotation$/.test(name)),
      [
        "keyboard.disableRotation",
        "touchZoomRotate.disableRotation",
        "keyboard.enableRotation",
        "touchZoomRotate.enableRotation",
      ],
    );
  });
});

// The runtime's reply channel turns what these return into plain data for
// Elixir, so the fake returns MapLibre's own types where MapLibre does
// (LngLat in src/geo/lng_lat.ts, LngLatBounds in src/geo/lng_lat_bounds.ts,
// Point from @mapbox/point-geometry), and answers at the edges as MapLibre
// does: queryRenderedFeatures in src/ui/map.ts and src/style/style.ts,
// querySourceFeatures, queryTerrainElevation and cameraForBounds in
// src/ui/map.ts and src/ui/camera.ts, getFeatureState and setFeatureState in
// src/style/style.ts, getData in src/source/geojson_source.ts.
describe("the fake's queries and camera math", () => {
  const PLACE = {
    type: "Feature",
    id: 1,
    properties: { name: "Plaza" },
    geometry: { type: "Point", coordinates: [10, 20] },
  };

  // A map centred on [10, 20] at zoom 0, whose viewport, 800 by 400 pixels,
  // spans [0, 15] to [20, 25], with the first style loaded.
  function cameraMap(options = {}) {
    const map = new maplibre.Map({
      container: document.createElement("div"),
      style: {
        ...FIRST,
        sources: { places: { type: "geojson", data: { ...POINTS, features: [PLACE] } } },
      },
      center: [10, 20],
      zoom: 0,
      ...options,
    });
    map.loadStyle();
    return map;
  }

  // What the map reported through its `error` event.
  function errorsOf(map) {
    const errors = [];
    map.on("error", (event) => errors.push(event.error.message));
    return errors;
  }

  test("reports the camera as a LngLat and a LngLatBounds", () => {
    const map = cameraMap();

    const center = map.getCenter();
    assert.ok(center instanceof maplibre.LngLat);
    assert.deepEqual(center.toArray(), [10, 20]);

    const bounds = map.getBounds();
    assert.ok(bounds instanceof maplibre.LngLatBounds);
    assert.deepEqual(bounds.toArray(), [
      [0, 15],
      [20, 25],
    ]);
    assert.deepEqual(
      [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()],
      [0, 15, 20, 25],
    );
  });

  test("refuses a LngLat MapLibre's constructor refuses", () => {
    assert.throws(() => new maplibre.LngLat(Number.NaN, 0), /Invalid LngLat object: \(NaN, 0\)/);
    assert.throws(() => new maplibre.LngLat(0, 91), /latitude value: must be between -90 and 90/);
  });

  test("projects a coordinate to a Point in the container, and unprojects one back", () => {
    const map = cameraMap();

    const middle = map.project([10, 20]);
    assert.ok(middle instanceof maplibre.Point);
    assert.deepEqual([middle.x, middle.y], [400, 200]);

    const corner = map.project({ lng: 0, lat: 25 });
    assert.deepEqual([corner.x, corner.y], [0, 0]);

    const lngLat = map.unproject([800, 400]);
    assert.ok(lngLat instanceof maplibre.LngLat);
    assert.deepEqual(lngLat.toArray(), [20, 15]);
    assert.deepEqual(map.unproject(new maplibre.Point(400, 200)).toArray(), [10, 20]);
  });

  test("finds the features a test rendered, on the layers asked for", () => {
    const map = cameraMap();
    const onPlaces = { ...PLACE, layer: { id: "places" }, source: "places" };
    const onBackground = { ...PLACE, id: 2, layer: { id: "background" }, source: "places" };
    map.renderedFeatures = [onPlaces, onBackground];

    assert.deepEqual(map.queryRenderedFeatures(), [onPlaces, onBackground]);
    assert.deepEqual(map.queryRenderedFeatures({ layers: ["places"] }), [onPlaces]);
    assert.deepEqual(map.queryRenderedFeatures([10, 10], { layers: ["background"] }), [
      onBackground,
    ]);
    assert.deepEqual(map.callsTo("queryRenderedFeatures"), [
      [undefined, undefined],
      [{ layers: ["places"] }, undefined],
      [[10, 10], { layers: ["background"] }],
    ]);
  });

  test("reports a layer the style does not hold as an error, and finds nothing", () => {
    const map = cameraMap();
    const errors = errorsOf(map);
    map.renderedFeatures = [{ ...PLACE, layer: { id: "places" }, source: "places" }];

    assert.deepEqual(map.queryRenderedFeatures({ layers: ["places", "missing"] }), []);
    assert.deepEqual(errors, [
      "The layer 'missing' does not exist in the map's style and cannot be queried for features.",
    ]);
  });

  test("finds no rendered features on a map with no style", () => {
    const map = new maplibre.Map({ container: document.createElement("div") });
    map.renderedFeatures = [{ ...PLACE, layer: { id: "places" }, source: "places" }];

    assert.deepEqual(map.queryRenderedFeatures(), []);
  });

  test("finds a GeoJSON source's features, without a source, and none for a missing source", () => {
    const map = cameraMap();

    const [found, ...rest] = map.querySourceFeatures("places", { filter: ["has", "name"] });

    assert.deepEqual(rest, []);
    assert.deepEqual(
      { type: found.type, id: found.id, properties: found.properties, geometry: found.geometry },
      PLACE,
    );
    assert.equal(found.source, undefined);
    assert.deepEqual(map.querySourceFeatures("missing"), []);
  });

  test("finds no terrain elevation without terrain", () => {
    const map = cameraMap();

    assert.equal(map.queryTerrainElevation([10, 20]), null);
  });

  // MapLibre gives up, with undefined, only when the padding is wider or
  // taller than the viewport (cameraForBoxAndBearing in
  // src/camera/mercator_camera_motions.ts).
  test("fits bounds into a camera around a LngLat, or none when padding leaves no room", () => {
    const map = cameraMap();

    const camera = map.cameraForBounds([
      [0, 0],
      [20, 10],
    ]);
    assert.ok(camera.center instanceof maplibre.LngLat);
    assert.deepEqual(
      { center: camera.center.toArray(), zoom: camera.zoom, bearing: camera.bearing },
      { center: [10, 5], zoom: 0, bearing: 0 },
    );

    const turned = map.cameraForBounds([0, 0, 5, 2.5], { bearing: 30, maxZoom: 1.5 });
    assert.deepEqual([turned.zoom, turned.bearing], [1.5, 30]);

    assert.equal(map.cameraForBounds([0, 0, 20, 10], { padding: 500 }), undefined);
  });

  // The box fits inside the viewport less the padding given and the map's
  // own padding, or with absolutePadding less the padding given alone, which
  // the camera then carries, every side of it (_cameraForBoxAndBearing in
  // src/ui/camera.ts).
  test("fits bounds within the map's padding too, unless absolutePadding replaces it", () => {
    const map = cameraMap();
    map.setPadding({ left: 400 });

    // Half the viewport's width left, so the box fits a level further out.
    const added = map.cameraForBounds([0, 0, 20, 10]);
    assert.equal(added.zoom, -1);
    assert.equal(added.padding, undefined);

    const replaced = map.cameraForBounds([0, 0, 20, 10], {
      padding: { top: 10 },
      absolutePadding: true,
    });
    assert.ok(replaced.zoom < 0 && replaced.zoom > -1, String(replaced.zoom));
    assert.deepEqual(replaced.padding, { top: 10, bottom: 0, left: 0, right: 0 });
  });

  test("keeps feature state per feature, and reports a source it lacks as an error", () => {
    const map = cameraMap();
    const errors = errorsOf(map);

    map.setFeatureState({ source: "places", id: 1 }, { hover: true });
    map.setFeatureState({ source: "places", id: 1 }, { selected: true });

    assert.deepEqual(map.getFeatureState({ source: "places", id: 1 }), {
      hover: true,
      selected: true,
    });
    assert.deepEqual(map.getFeatureState({ source: "places", id: 2 }), {});
    assert.equal(map.getFeatureState({ source: "missing", id: 1 }), undefined);
    assert.deepEqual(errors, ["The source 'missing' does not exist in the map's style."]);
  });

  test("throws for feature state before the style has loaded", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });

    assert.throws(
      () => map.getFeatureState({ source: "places", id: 1 }),
      /Style is not done loading/,
    );
  });

  test("hands a GeoJSON source's data over in a promise", async () => {
    const map = cameraMap();
    const pending = map.getSource("places").getData();

    assert.ok(pending instanceof Promise);
    assert.deepEqual(await pending, { ...POINTS, features: [PLACE] });
  });
});

// A clustered GeoJSON source answers questions about its clusters in promises,
// from the index its worker built (getClusterExpansionZoom, getClusterChildren
// and getClusterLeaves in src/source/geojson_source.ts and
// src/source/geojson_worker_source.ts of 6.20.0, and ClusterTileIndex in
// @maplibre/geojson-vt's src/cluster-tile-index.ts). A test describes the
// index in the source's `clusters`.
describe("the fake's cluster index", () => {
  const leaf = (id) => ({
    type: "Feature",
    id,
    properties: { name: `Stop ${id}` },
    geometry: { type: "Point", coordinates: [id, id] },
  });

  const LEAVES = Array.from({ length: 12 }, (_, index) => leaf(index + 1));
  const CHILD = {
    type: "Feature",
    id: 389,
    properties: { cluster: true, cluster_id: 389, point_count: 11 },
    geometry: { type: "Point", coordinates: [6, 6] },
  };

  // A map with a GeoJSON source of the twelve leaves, clustered unless
  // `cluster` is false, whose index holds cluster 4012: it breaks apart at
  // zoom 7 into one leaf and cluster 389.
  function clusteredMap({ cluster = true } = {}) {
    const map = new maplibre.Map({
      container: document.createElement("div"),
      style: {
        ...FIRST,
        sources: { stops: { type: "geojson", data: { ...POINTS, features: LEAVES }, cluster } },
        layers: [BACKGROUND, { id: "stops", type: "circle", source: "stops" }],
      },
    });
    map.loadStyle();
    map.getSource("stops").clusters = {
      4012: { zoom: 7, children: [LEAVES[0], CHILD], leaves: LEAVES },
    };
    return map;
  }

  test("answers a cluster's expansion zoom, its children and its leaves in promises", async () => {
    const source = clusteredMap().getSource("stops");
    const zoom = source.getClusterExpansionZoom(4012);

    assert.ok(zoom instanceof Promise);
    assert.equal(await zoom, 7);
    assert.deepEqual(await source.getClusterChildren(4012), [LEAVES[0], CHILD]);
    assert.deepEqual(await source.getClusterLeaves(4012, 3, 2), LEAVES.slice(2, 5));
  });

  // getLeaves in src/cluster-tile-index.ts: `limit = limit || 10`.
  test("pages leaves by limit and offset, ten of them for a limit of none or zero", async () => {
    const source = clusteredMap().getSource("stops");

    assert.deepEqual(await source.getClusterLeaves(4012), LEAVES.slice(0, 10));
    assert.deepEqual(await source.getClusterLeaves(4012, 0, 0), LEAVES.slice(0, 10));
    assert.deepEqual(await source.getClusterLeaves(4012, 5, 10), LEAVES.slice(10));
    assert.deepEqual(await source.getClusterLeaves(4012, Infinity, 0), LEAVES);
  });

  test("hands over copies, as features come from the worker", async () => {
    const source = clusteredMap().getSource("stops");
    const [first] = await source.getClusterLeaves(4012, 1, 0);

    first.properties.name = "changed";
    assert.deepEqual(await source.getClusterLeaves(4012, 1, 0), [LEAVES[0]]);
  });

  // getChildren throws for an id it cannot find, and getLeaves through it;
  // getClusterExpansionZoom only decodes the id: (id - points) % 32.
  test("rejects the children and leaves of an id that names no cluster", async () => {
    const source = clusteredMap().getSource("stops");

    await assert.rejects(source.getClusterChildren(7), /No cluster with the specified id: 7/);
    await assert.rejects(source.getClusterLeaves(7, 10, 0), /No cluster with the specified id: 7/);
    assert.equal(await source.getClusterExpansionZoom(7), -5);
  });

  // TileIndex answers null for each, and the worker hands null over.
  test("answers null from a source that is not clustered", async () => {
    const source = clusteredMap({ cluster: false }).getSource("stops");

    assert.equal(await source.getClusterExpansionZoom(4012), null);
    assert.equal(await source.getClusterChildren(4012), null);
    assert.equal(await source.getClusterLeaves(4012, 10, 0), null);
  });
});

// A marker has two opacities, one in clear view and one while terrain or the
// globe covers it, "1" and "0.2" unless its options say otherwise. setOpacity
// changes the ones it is given, as strings, and given neither, puts both back
// to those defaults (setOpacity in src/ui/marker.ts, which the constructor
// calls with the options' two).
describe("the fake's marker opacity", () => {
  test("starts from the options, or MapLibre's defaults", () => {
    const plain = new maplibre.Marker();
    const given = new maplibre.Marker({ opacity: 0.8, opacityWhenCovered: 0.5 });

    assert.deepEqual([plain.opacity, plain.opacityWhenCovered], ["1", "0.2"]);
    assert.deepEqual([given.opacity, given.opacityWhenCovered], ["0.8", "0.5"]);
  });

  test("changes the opacities setOpacity is given, and puts both back given neither", () => {
    const marker = new maplibre.Marker();

    assert.equal(marker.setOpacity(undefined, 0.4), marker);
    assert.deepEqual([marker.opacity, marker.opacityWhenCovered], ["1", "0.4"]);

    marker.setOpacity("0.6");
    assert.deepEqual([marker.opacity, marker.opacityWhenCovered], ["0.6", "0.4"]);

    marker.setOpacity();
    assert.deepEqual([marker.opacity, marker.opacityWhenCovered], ["1", "0.2"]);
    assert.deepEqual(marker.calls, [
      ["setOpacity", undefined, 0.4],
      ["setOpacity", "0.6", undefined],
      ["setOpacity", undefined, undefined],
    ]);
  });
});

// MapLibre's setHTML parses its string as markup, and setText puts its string
// in a text node. Either replaces whatever the popup showed (setHTML,
// setText and setDOMContent in src/ui/popup.ts), so the fake keeps the one
// set last.
describe("the fake's popup content", () => {
  test("keeps the text or the markup set last", () => {
    const popup = new maplibre.Popup();

    assert.equal(popup.setText("<b>One</b>"), popup);
    assert.equal(popup.text, "<b>One</b>");
    assert.equal(popup.html, null);

    popup.setHTML("<b>Two</b>");
    assert.equal(popup.html, "<b>Two</b>");
    assert.equal(popup.text, null);

    popup.setText("Three");
    assert.equal(popup.text, "Three");
    assert.equal(popup.html, null);
    assert.deepEqual(popup.calls, [
      ["setText", "<b>One</b>"],
      ["setHTML", "<b>Two</b>"],
      ["setText", "Three"],
    ]);
  });
});

// _focusFirstElement in src/ui/popup.ts moves keyboard focus to the first
// focusable element of an open popup, its close button among them, when the
// popup opens (addTo) and when its content is set (setDOMContent, which
// setHTML and setText go through). It reads `focusAfterOpen` from the
// popup's options each time, true unless the options say otherwise
// (defaultOptions), and does nothing for a popup that is not open.
describe("the fake's popup focus", () => {
  test("moves focus into a popup as it opens, and as its content is set while open", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const popup = new maplibre.Popup().setHTML("<a href='#'>Depot</a>");

    assert.equal(popup.focusMoves, 0);

    popup.setLngLat([0, 0]).addTo(map);
    assert.equal(popup.focusMoves, 1);

    popup.setText("Depot");
    assert.equal(popup.focusMoves, 2);

    popup.remove();
    popup.setHTML("<p>Closed</p>");
    assert.equal(popup.focusMoves, 2);
  });

  test("reads focusAfterOpen from the popup's options each time", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const popup = new maplibre.Popup({ focusAfterOpen: false });

    popup.setLngLat([0, 0]).addTo(map);
    assert.equal(popup.focusMoves, 0);

    popup.options.focusAfterOpen = true;
    popup.setHTML("<p>Open</p>");
    assert.equal(popup.focusMoves, 1);

    popup.options.focusAfterOpen = false;
    popup.remove();
    popup.addTo(map);
    assert.equal(popup.focusMoves, 1);
  });
});

// A popup follows the pointer from trackPointer() until setLngLat() anchors it
// to a coordinate again, each replacing the other (trackPointer and setLngLat
// in src/ui/popup.ts). While a popup that follows the pointer is open, the
// canvas container carries `maplibregl-track-pointer`, which MapLibre's
// stylesheet uses to show the popup only while the pointer is over the map.
// setPadding writes the popup's padding option and returns nothing.
describe("the fake's popup position", () => {
  test("follows the pointer from trackPointer() until setLngLat()", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const popup = new maplibre.Popup();
    const tracking = () => map.getCanvasContainer().classList.contains("maplibregl-track-pointer");

    assert.equal(popup.trackPointer(), popup);
    assert.equal(popup.tracking, true);

    popup.addTo(map);
    assert.equal(tracking(), true);

    popup.setLngLat([1, 2]);
    assert.equal(popup.tracking, false);
    assert.deepEqual(popup.lngLat, [1, 2]);
    assert.equal(tracking(), false);

    popup.trackPointer();
    assert.equal(tracking(), true);

    popup.remove();
    assert.equal(tracking(), false);
  });

  test("keeps the padding setPadding gives it in its options", () => {
    const popup = new maplibre.Popup({ padding: { top: 4 } });

    assert.equal(popup.setPadding({ left: 12 }), undefined);
    assert.deepEqual(popup.options.padding, { left: 12 });

    popup.setPadding(undefined);
    assert.equal(popup.options.padding, undefined);
  });
});

// setTerrain fires `terrain` with the terrain it was given, or null, whether
// it puts terrain in place or takes it away, and a style that loads or a diff
// that changes the terrain go through it (setTerrain in src/ui/map.ts, _load
// and setState in src/style/style.ts).
describe("the fake's terrain event", () => {
  const DEM = { type: "raster-dem", url: "https://tiles.test/dem.json" };

  test("fires for each terrain put in place or taken away, by the map or the style", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const fired = [];
    map.on("terrain", (event) => fired.push(event.terrain));

    map.loadStyle({ ...FIRST, sources: { ...FIRST.sources, dem: DEM } });
    map.setTerrain({ source: "dem", exaggeration: 2 });
    map.setTerrain(null);
    map.setStyle({ ...FIRST, sources: { ...FIRST.sources, dem: DEM }, terrain: { source: "dem" } });

    assert.deepEqual(fired, [null, { source: "dem", exaggeration: 2 }, null, { source: "dem" }]);
  });
});

// The runtime adds sprites and sets glyphs and font faces with the map's
// setters (addSprite, removeSprite, getSprite, setGlyphs, getGlyphs,
// setFontFaces and getFontFaces in src/ui/map.ts and src/style/style.ts),
// and relies on where MapLibre keeps them: in the stylesheet, which
// serialize() describes, a diff replaces and a context loss snapshots. The
// same in 6.20.0.
describe("the fake's sprites, glyphs and font faces", () => {
  const BRAND = "https://tiles.test/sprites/brand";
  const GLYPHS = "https://fonts.test/{fontstack}/{range}.pbf";
  const FACES = { "Noto Sans Arabic": "https://fonts.test/noto-arabic.woff2" };

  // A map whose first style has loaded, and the errors it reports.
  function resourcefulMap(style = FIRST) {
    const map = new maplibre.Map({ container: document.createElement("div"), style });
    const errors = [];
    map.on("error", (event) => errors.push(event.error.message));
    map.loadStyle();
    map.requests.length = 0;
    return { map, errors };
  }

  test("throws for each setter before the style has loaded", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });

    for (const set of [
      () => map.addSprite("brand", BRAND),
      () => map.removeSprite("brand"),
      () => map.setGlyphs(GLYPHS),
      () => map.setFontFaces(FACES),
    ]) {
      assert.throws(set, /Style is not done loading/);
    }
  });

  // A sprite given as one URL is the sprite called "default"
  // (coerceSpriteToArray in src/util/style.ts).
  test("adds a sprite after the style's own, loading only the one added", () => {
    const { map } = resourcefulMap();

    map.addSprite("brand", BRAND);

    assert.deepEqual(map.getSprite(), [
      { id: "default", url: FIRST.sprite },
      { id: "brand", url: BRAND },
    ]);
    assert.deepEqual(map.getStyle().sprite, map.getSprite());
    assert.deepEqual(map.requests, [["sprite", [{ id: "brand", url: BRAND }]]]);
  });

  test("reports a sprite id or URL the style holds already, adding nothing", () => {
    const { map, errors } = resourcefulMap();

    map.addSprite("default", BRAND);
    map.addSprite("brand", FIRST.sprite);

    assert.deepEqual(errors, [
      "sprite: all the sprites' ids must be unique, but default is duplicated",
      `sprite: all the sprites' URLs must be unique, but ${FIRST.sprite} is duplicated`,
    ]);
    assert.deepEqual(map.getSprite(), [{ id: "default", url: FIRST.sprite }]);
    assert.deepEqual(map.requests, []);
  });

  test("removes a sprite, the last one leaving the style without, and reports one it lacks", () => {
    const { map, errors } = resourcefulMap({ ...FIRST, sprite: undefined });
    map.addSprite("brand", BRAND);

    map.removeSprite("brand");
    map.removeSprite("brand");

    assert.deepEqual(map.getSprite(), []);
    assert.equal(map.getStyle().sprite, undefined);
    assert.deepEqual(errors, ['Sprite "brand" doesn\'t exists on this map.']);
  });

  test("sets glyphs, unsets them with null, and reports a URL without its tokens", () => {
    const { map, errors } = resourcefulMap();

    map.setGlyphs("https://fonts.test/{fontstack}.pbf");

    assert.deepEqual(errors, ['glyphs: "glyphs" url must include a "{range}" token']);
    assert.equal(map.getGlyphs(), FIRST.glyphs);

    map.setGlyphs(GLYPHS);

    assert.equal(map.getGlyphs(), GLYPHS);
    assert.equal(map.getStyle().glyphs, GLYPHS);
    assert.deepEqual(map.requests, [["glyphs", GLYPHS]]);

    map.setGlyphs(null);

    // serialize() leaves out only what is undefined.
    assert.equal(map.getGlyphs(), null);
    assert.equal(map.getStyle().glyphs, null);
  });

  // setFontFaces validates nothing.
  test("sets font faces as given, and unsets them with null", () => {
    const { map, errors } = resourcefulMap();

    assert.equal(map.getFontFaces(), null);

    map.setFontFaces(FACES);

    assert.deepEqual(map.getFontFaces(), FACES);
    assert.deepEqual(map.getStyle()["font-faces"], FACES);

    map.setFontFaces({ Unifont: 42 });

    assert.deepEqual(map.getFontFaces(), { Unifont: 42 });

    map.setFontFaces(null);

    assert.equal(map.getFontFaces(), null);
    assert.deepEqual(errors, []);
  });

  // The diff sets the next style's sprite, glyphs and font faces in place of
  // the ones the style holds, whatever set them.
  test("replaces what was set with the next style's own through a diff", () => {
    const { map } = resourcefulMap();
    map.addSprite("brand", BRAND);
    map.setGlyphs(GLYPHS);
    map.setFontFaces(FACES);
    map.requests.length = 0;

    map.setStyle(SECOND);

    assert.deepEqual(map.getSprite(), [{ id: "default", url: FIRST.sprite }]);
    assert.equal(map.getGlyphs(), FIRST.glyphs);
    assert.equal(map.getFontFaces(), null);
    assert.deepEqual(map.requests, [
      ["sprite", FIRST.sprite],
      ["glyphs", FIRST.glyphs],
    ]);
  });

  test("refuses a style whose sprite repeats an id or a URL", () => {
    const { map, errors } = resourcefulMap();
    const repeated = [
      { id: "default", url: FIRST.sprite },
      { id: "brand", url: FIRST.sprite },
    ];

    map.setStyle({ ...SECOND, sprite: repeated });

    assert.deepEqual(errors, [
      `sprite: all the sprites' URLs must be unique, but ${FIRST.sprite} is duplicated`,
    ]);
    assert.deepEqual(map.getLayersOrder(), ["background", "places"]);
  });

  test("builds what was set again with the style after a context loss", () => {
    const { map } = resourcefulMap();
    map.addSprite("brand", BRAND);
    map.setGlyphs(GLYPHS);
    map.setFontFaces(FACES);

    map.loseContext();

    assert.throws(() => map.getSprite(), TypeError);
    assert.throws(() => map.getGlyphs(), TypeError);
    assert.throws(() => map.getFontFaces(), TypeError);

    map.restoreContext();
    map.loadStyle();

    assert.deepEqual(map.getSprite(), [
      { id: "default", url: FIRST.sprite },
      { id: "brand", url: BRAND },
    ]);
    assert.equal(map.getGlyphs(), GLYPHS);
    assert.deepEqual(map.getFontFaces(), FACES);
  });
});

// The runtime sets HoloMap.Light's light with setLight and reads it back with
// getLight (src/ui/map.ts, setLight and getLight in src/style/style.ts and
// src/style/light.ts), and relies on what MapLibre does with it: the light
// takes the properties given and keeps the others, it is not the
// stylesheet's `light`, which serialize() describes and a context loss
// snapshots, and a diff sets the next style's own light over it. The same in
// 6.20.0.
describe("the fake's light", () => {
  const LIT = { ...FIRST, light: { anchor: "map", intensity: 0.2 } };

  function litMap(style = LIT) {
    const map = new maplibre.Map({ container: document.createElement("div"), style });
    map.loadStyle();
    return map;
  }

  test("throws for the light before the style has loaded", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: LIT });

    assert.throws(() => map.setLight({ intensity: 0.5 }), /Style is not done loading/);
    assert.throws(() => map.getLight(), TypeError);
  });

  test("starts with the style's light, and sets the properties given over it", () => {
    const map = litMap();

    assert.deepEqual(map.getLight(), { anchor: "map", intensity: 0.2 });

    map.setLight({ color: "#ff0000", intensity: 0.8 });

    assert.deepEqual(map.getLight(), { anchor: "map", intensity: 0.8, color: "#ff0000" });
    assert.deepEqual(map.getStyle().light, LIT.light);
  });

  test("starts a style without a light with none set", () => {
    assert.deepEqual(litMap(FIRST).getLight(), {});
  });

  // MapLibre's light fires its validation errors with no map to hear them,
  // so they reach the console (fire in src/util/evented.ts).
  test("logs a light it refuses, and changes nothing", () => {
    const map = litMap();

    map.setLight({ anchor: "sideways", intensity: 0.9 });
    map.setLight({ brightness: 2 });

    assert.deepEqual(
      logged.errors.splice(0).map((error) => error.split("\n")[0]),
      [
        'Error: anchor: expected one of [map, viewport], "sideways" found',
        'Error: brightness: unknown property "brightness"',
      ],
    );
    assert.deepEqual(map.getLight(), { anchor: "map", intensity: 0.2 });
  });

  test("sets the next style's own light over the light through a diff", () => {
    const map = litMap();
    map.setLight({ color: "#ff0000", intensity: 0.8 });

    map.setStyle({ ...LIT, light: { intensity: 0.4 } });

    assert.deepEqual(map.getLight(), { anchor: "map", intensity: 0.4, color: "#ff0000" });

    // undefined, with no property to set, leaves the light as it was.
    map.setStyle(SECOND);

    assert.deepEqual(map.getLight(), { anchor: "map", intensity: 0.4, color: "#ff0000" });
    assert.equal(map.getStyle().light, undefined);
  });

  test("builds a style's own light again for a new style and after a context loss", () => {
    const map = litMap();
    map.setLight({ color: "#ff0000" });

    map.setStyle(LIT, { diff: false });
    map.loadStyle();

    assert.deepEqual(map.getLight(), LIT.light);

    map.setLight({ color: "#ff0000" });
    map.loseContext();
    map.restoreContext();
    map.loadStyle();

    assert.deepEqual(map.getLight(), LIT.light);
  });
});

// The geolocate control (src/ui/control/geolocate_control.ts) asks the browser
// whether geolocation is supported once it is added to a map, and trigger()
// returns false, doing nothing, until the answer has come (_finishSetupUI).
// trigger() hands the browser the control's _onSuccess and _onError as they
// are at that moment, which the runtime relies on to read what the browser
// answered.
describe("the fake's geolocate control", () => {
  const SANTIAGO = { longitude: -70.69, latitude: 19.45, accuracy: 25 };

  // A geolocate control with `options` on a map, set up unless `ready` is
  // false, and every event of `types` it fires.
  async function addedControl(options = {}, { ready = true, types = [] } = {}) {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const control = new maplibre.GeolocateControl(options);
    const events = [];
    types.forEach((type) => control.on(type, (event) => events.push([type, event])));
    map.addControl(control, "top-right");

    if (ready) {
      await nextTask();
    }

    return { map, control, events };
  }

  const position = (coords = SANTIAGO) => geolocationPosition({ coords, timestamp: 1700000000000 });

  test("does nothing until it knows whether geolocation is supported", async () => {
    const { control } = await addedControl({}, { ready: false });

    assert.equal(control.trigger(), false);
    assert.equal(control.request, null);

    await nextTask();

    assert.equal(control.trigger(), true);
    assert.notEqual(control.request, null);
  });

  test("hands the browser its _onSuccess and _onError as they are when triggered", async () => {
    const { control } = await addedControl();
    const heard = [];
    control._onSuccess = (answer) => heard.push(["success", answer]);
    control._onError = (answer) => heard.push(["error", answer]);
    control.trigger();

    const answer = position();
    const error = geolocationPositionError(2, "Position unavailable");
    control.answer(answer);
    control.trigger();
    control.fail(error);

    assert.deepEqual(heard, [
      ["success", answer],
      ["error", error],
    ]);
  });

  test("fires geolocate for a position, and error for a failure", async () => {
    const { control, events } = await addedControl({}, { types: ["geolocate", "error"] });

    control.trigger();
    control.answer(position());
    control.trigger();
    control.fail(geolocationPositionError(3, "Timeout expired"));

    assert.deepEqual(
      events.map(([type]) => type),
      ["geolocate", "error"],
    );
    assert.equal(events[0][1].coords.longitude, -70.69);
    assert.equal(events[0][1].timestamp, 1700000000000);
    assert.equal(events[1][1].code, 3);
    assert.equal(events[1][1].message, "Timeout expired");
  });

  // 6.19.0 copies an event's data with for...in (extend in src/util/util.ts),
  // which finds the fields a GeolocationPosition holds on its prototype.
  // 6.20.0 copies only the data's own fields (setEventData in
  // src/util/evented.ts), so the events carry none of them.
  test("copies only the answer's own fields into its event when told to, as 6.20.0 does", async () => {
    const { control, events } = await addedControl({}, { types: ["geolocate", "error"] });
    maplibre.eventData.ownOnly = true;

    try {
      control.trigger();
      control.answer(position());
      control.trigger();
      control.fail(geolocationPositionError(1, "User denied Geolocation"));
    } finally {
      maplibre.eventData.ownOnly = false;
    }

    assert.equal(events[0][1].type, "geolocate");
    assert.equal(events[0][1].coords, undefined);
    assert.equal(events[0][1].timestamp, undefined);
    assert.equal(events[1][1].code, undefined);
    assert.equal(events[1][1].message, undefined);
  });

  test("fires outofmaxbounds for a position outside the map's max bounds", async () => {
    const { map, control, events } = await addedControl(
      {},
      { types: ["geolocate", "outofmaxbounds"] },
    );
    map.setMaxBounds([-85, 10, -60, 27]);

    control.trigger();
    control.answer(position({ longitude: 2.35, latitude: 48.85, accuracy: 10 }));

    assert.deepEqual(
      events.map(([type]) => type),
      ["outofmaxbounds"],
    );
    assert.equal(events[0][1].coords.latitude, 48.85);
  });

  test("tracks the user: a trigger starts and stops, a camera move loses them", async () => {
    const types = [
      "trackuserlocationstart",
      "trackuserlocationend",
      "userlocationfocus",
      "userlocationlostfocus",
      "geolocate",
    ];
    const { map, control, events } = await addedControl({ trackUserLocation: true }, { types });
    const fired = () => events.splice(0).map(([type]) => type);

    control.trigger();
    assert.deepEqual(fired(), ["trackuserlocationstart"]);

    // A watch answers every time the position changes.
    control.answer(position());
    control.answer(position());
    assert.deepEqual(fired(), ["geolocate", "geolocate"]);

    // A move the control made itself carries geolocateSource, and leaves it
    // following (_onMoveStart).
    map.jumpTo({ zoom: 9 }, { geolocateSource: true });
    assert.deepEqual(fired(), []);

    map.jumpTo({ zoom: 10 });
    assert.deepEqual(fired(), ["trackuserlocationend", "userlocationlostfocus"]);

    control.trigger();
    assert.deepEqual(fired(), ["trackuserlocationstart", "userlocationfocus"]);

    control.trigger();
    assert.deepEqual(fired(), ["trackuserlocationend"]);
    assert.equal(control.request, null);
  });

  test("ignores an answer that arrives once it has left the map", async () => {
    const { map, control, events } = await addedControl({}, { types: ["geolocate"] });

    control.trigger();
    map.removeControl(control);
    control.answer(position());

    assert.deepEqual(events, []);
  });
});

// The fullscreen control (src/ui/control/fullscreen_control.ts) fires
// fullscreenstart when its container goes fullscreen and fullscreenend when
// it leaves, with no data of their own (_handleFullscreenChange). A test
// plays the browser's change with toggle().
describe("the fake's fullscreen control", () => {
  test("fires fullscreenstart, then fullscreenend", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const control = new maplibre.FullscreenControl();
    const fired = [];
    ["fullscreenstart", "fullscreenend"].forEach((type) =>
      control.on(type, (event) => fired.push(event.type)),
    );
    map.addControl(control, "top-left");

    control.toggle();
    control.toggle();

    assert.deepEqual(fired, ["fullscreenstart", "fullscreenend"]);
  });

  // The constructor keeps a container that is an element, and warns about
  // one that is not, making the map's container fullscreen instead, as it
  // does without one (the constructor and onAdd in
  // src/ui/control/fullscreen_control.ts). `pseudo` is false unless given.
  test("makes its container fullscreen, an element given or the map's own, pseudo or not", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const dashboard = document.createElement("div");
    const warnings = logged.warnings.length;

    const given = new maplibre.FullscreenControl({ container: dashboard, pseudo: true });
    const plain = new maplibre.FullscreenControl();
    const named = new maplibre.FullscreenControl({ container: "dashboard" });
    [given, plain, named].forEach((control) => map.addControl(control));

    assert.deepEqual([given.container, given.pseudo], [dashboard, true]);
    assert.deepEqual([plain.container, plain.pseudo], [map.getContainer(), false]);
    assert.equal(named.container, map.getContainer());
    assert.deepEqual(logged.warnings.slice(warnings), [
      "Full screen control 'container' must be a DOM element.",
    ]);
    logged.warnings.length = warnings;
  });
});

// MapLibre keeps the worker URL, the worker count, the most image requests at
// a time and the Trusted Types policy in its module, for every map its copy
// builds, and prewarm() starts the workers early (src/index.ts,
// src/util/trusted_types.ts and src/util/global_worker_pool.ts). The fake
// records each call, and each Map it builds, in `globalCalls`, in order.
describe("the fake's settings for the whole page", () => {
  test("keeps each setting, and records the calls with the maps built", () => {
    const calls = maplibre.globalCalls.length;
    const policy = { createHTML: (html) => html, createScriptURL: (url) => url };

    maplibre.setWorkerCount(3);
    maplibre.setMaxParallelImageRequests(24);
    maplibre.setTrustedTypesPolicy(policy);
    maplibre.prewarm();
    new maplibre.Map({ container: document.createElement("div"), style: FIRST });

    assert.equal(maplibre.getWorkerCount(), 3);
    assert.equal(maplibre.getMaxParallelImageRequests(), 24);
    assert.equal(maplibre.trustedTypesPolicy, policy);
    assert.deepEqual(maplibre.globalCalls.slice(calls), [
      ["setWorkerCount", 3],
      ["setMaxParallelImageRequests", 24],
      ["setTrustedTypesPolicy", policy],
      ["prewarm"],
      ["Map"],
    ]);
  });

  test("starts from MapLibre's defaults outside Safari", async () => {
    const copy = await import(`./support/maplibre.mjs?defaults`);

    assert.equal(copy.getWorkerCount(), 1);
    assert.equal(copy.getMaxParallelImageRequests(), 16);
    assert.equal(copy.trustedTypesPolicy, undefined);
  });
});

// MapLibre draws a frame, and fires `render` once it has, within the frame
// (_render in src/ui/map.ts). Its WebGL context keeps its drawing buffer only
// until the browser shows the frame, unless the options' canvasContextAttributes
// ask for preserveDrawingBuffer, so the canvas reads as blank at any other
// time. toDataURL answers with the format it was asked for, if the browser
// writes it, and toBlob hands its callback the image a task later, read when
// toBlob was called.
describe("the fake's canvas", () => {
  const imageOf = (url) => url.slice(url.indexOf(",") + 1);

  test("holds the frame while render fires for it, and reads as blank otherwise", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const canvas = map.getCanvas();
    const read = [];
    map.on("render", () => read.push(canvas.toDataURL("image/jpeg", 0.8)));

    const before = canvas.toDataURL();
    map.renderFrame();
    const after = canvas.toDataURL();

    assert.equal(before, "data:image/png;base64,");
    assert.equal(read.length, 1);
    assert.match(read[0], /^data:image\/jpeg;base64,./);
    assert.equal(after, before);
    assert.deepEqual([canvas.width, canvas.height], [800, 400]);
  });

  test("keeps the frame with preserveDrawingBuffer", () => {
    const map = new maplibre.Map({
      container: document.createElement("div"),
      style: FIRST,
      canvasContextAttributes: { preserveDrawingBuffer: true },
    });

    map.renderFrame();
    assert.notEqual(imageOf(map.getCanvas().toDataURL()), "");
  });

  test("writes a PNG for a format the browser cannot write, as big as imageBytes says", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const canvas = map.getCanvas();
    let read = null;
    map.imageBytes = 300;
    map.unsupportedImageTypes = ["image/webp"];
    map.on("render", () => {
      read = canvas.toDataURL("image/webp");
    });

    map.renderFrame();

    assert.match(read, /^data:image\/png;base64,/);
    assert.equal(imageOf(read).length, 400);
  });

  test("hands toBlob's callback the image read when it was called, a task later", async () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const canvas = map.getCanvas();
    let blob = null;
    map.on("render", () => canvas.toBlob((made) => (blob = made), "image/png"));

    map.renderFrame();
    assert.equal(blob, null);

    await nextTask();
    assert.equal(blob.type, "image/png");
    assert.ok(blob.size > 0);
  });
});

// The debug toggles are properties of the map, false unless set, with no
// option and no setter method. Each assignment of a new value draws again,
// and turning showCollisionBoxes on generates the boxes for the style's
// tiles, which throws while the map has no style, as after a WebGL context
// loss, once the property is set (showTileBoundaries, showPadding,
// showCollisionBoxes and showOverdrawInspector in src/ui/map.ts).
describe("the fake's debug toggles", () => {
  const TOGGLES = ["showTileBoundaries", "showCollisionBoxes", "showOverdrawInspector", "showPadding"];

  test("are false until set, and record each new value", () => {
    const { map } = loadedMap();
    map.calls.length = 0;

    TOGGLES.forEach((name) => assert.equal(map[name], false, name));

    TOGGLES.forEach((name) => {
      map[name] = true;
      map[name] = true;
    });
    map.showPadding = false;

    TOGGLES.forEach((name) => assert.equal(map[name], name !== "showPadding", name));
    assert.deepEqual(map.calls, [
      ["showTileBoundaries", true],
      ["showCollisionBoxes", true],
      ["generateCollisionBoxes"],
      ["showOverdrawInspector", true],
      ["showPadding", true],
      ["showPadding", false],
    ]);
  });

  test("throw turning collision boxes on while the map has no style, having set the property", () => {
    const { map } = loadedMap();
    map.loseContext();

    assert.throws(() => {
      map.showCollisionBoxes = true;
    }, TypeError);
    assert.equal(map.showCollisionBoxes, true);

    map.showCollisionBoxes = false;
    assert.equal(map.showCollisionBoxes, false);
  });
});

// MapLibre's LogoControl names the bottom-left corner as its own, and the map
// adds one there, or in `logoPosition`, when it is built with `maplibreLogo`
// (getDefaultPosition in src/ui/control/logo_control.ts, the Map constructor
// in src/ui/map.ts).
describe("the fake's logo", () => {
  test("is added in its own corner, or where the control is put", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const logo = new maplibre.LogoControl({ compact: true });
    const other = new maplibre.LogoControl();

    map.addControl(logo);
    map.addControl(other, "top-right");

    assert.deepEqual(logo.options, { compact: true });
    assert.deepEqual(map.controlsIn("bottom-left"), [logo]);
    assert.deepEqual(map.controlsIn("top-right"), [other]);
  });

  test("is added by a map built with maplibreLogo, in logoPosition or the bottom left", () => {
    const logos = (map, corner) =>
      map.controlsIn(corner).filter((control) => control instanceof maplibre.LogoControl);
    const build = (options) =>
      new maplibre.Map({ container: document.createElement("div"), style: FIRST, ...options });

    assert.equal(logos(build({}), "bottom-left").length, 0);
    assert.equal(logos(build({ maplibreLogo: true }), "bottom-left").length, 1);
    assert.equal(
      logos(build({ maplibreLogo: true, logoPosition: "top-left" }), "top-left").length,
      1,
    );
  });
});

// addProtocol and removeProtocol (src/source/protocol_crud.ts) keep a load
// function per scheme in the module's config (config.REGISTERED_PROTOCOLS in
// src/util/config.ts), for every map the module builds, and a request whose
// URL starts with "<scheme>://" is answered by it (getProtocol, which
// makeRequest in src/util/ajax.ts asks for every URL that is not http, https
// or file).
describe("the fake's protocols", () => {
  test("keeps one load function per scheme, the last added, until it is removed", () => {
    const first = async () => ({ data: new ArrayBuffer(1) });
    const second = async () => ({ data: new ArrayBuffer(2) });

    maplibre.addProtocol("fake-tiles", first);
    assert.equal(maplibre.getProtocol("fake-tiles://a/1/2/3"), first);

    maplibre.addProtocol("fake-tiles", second);
    assert.equal(maplibre.protocols["fake-tiles"], second);
    assert.equal(maplibre.getProtocol("fake-tiles://a/1/2/3"), second);
    assert.equal(maplibre.getProtocol("other://a"), undefined);

    maplibre.removeProtocol("fake-tiles");
    assert.equal(maplibre.getProtocol("fake-tiles://a/1/2/3"), undefined);
  });
});

// The request manager (src/util/request_manager.ts) calls the map's request
// transform, the `transformRequest` option or the one setTransformRequest put
// in its place, just before each request, and takes what it returns, or
// {url} for nothing. The constructor builds it before it asks for the style
// (src/ui/map.ts), so a style given by URL is the first request it sees.
describe("the fake's request transform", () => {
  test("hands each request to the transform the map was built with, the style's first", () => {
    const calls = [];
    const transformRequest = (url, resourceType) => {
      calls.push([url, resourceType]);
      return url.startsWith("https://tiles.test/") ? { url: `${url}?key=1` } : undefined;
    };
    const map = new maplibre.Map({
      container: document.createElement("div"),
      style: "https://tiles.test/style.json",
      transformRequest,
    });

    assert.deepEqual(calls, [["https://tiles.test/style.json", "Style"]]);
    assert.deepEqual(map.transformed, [
      ["https://tiles.test/style.json", "Style", { url: "https://tiles.test/style.json?key=1" }],
    ]);
    assert.equal(map.getTransformRequest(), transformRequest);
    assert.deepEqual(map.transform("https://other.test/a.png", "Image"), {
      url: "https://other.test/a.png",
    });
  });

  test("uses the transform setTransformRequest gives, and none after null", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const transformRequest = (url) => ({ url, headers: { Authorization: "Bearer 1" } });

    assert.equal(map.getTransformRequest(), null);
    map.setTransformRequest(transformRequest);
    assert.deepEqual(map.transform("https://tiles.test/1/2/3.pbf", "Tile"), {
      url: "https://tiles.test/1/2/3.pbf",
      headers: { Authorization: "Bearer 1" },
    });

    map.setTransformRequest(null);
    assert.equal(map.getTransformRequest(), null);
    assert.deepEqual(map.transform("https://tiles.test/1/2/3.pbf", "Tile"), {
      url: "https://tiles.test/1/2/3.pbf",
    });
    assert.deepEqual(map.callsTo("setTransformRequest"), [[transformRequest], [null]]);
  });
});

// The image manager (_getImagesForIds in src/render/image_manager.ts) hands
// every id a tile needs that the style lacks to the map's missing image
// resolver (setMissingStyleImageResolver in src/ui/map.ts), one call per id
// inside Array.from, and waits for all of them with Promise.allSettled. An id
// still missing afterwards fires `styleimagemissing`. A promise that rejects
// is settled like one that resolves; a resolver that throws as it is called
// throws inside the async function, so the whole request rejects.
describe("the fake's missing image resolver", () => {
  test("awaits the resolver before it reports an image as missing", async () => {
    const { map } = loadedMap();
    const missing = [];
    map.on("styleimagemissing", (event) => missing.push(event.id));
    map.setMissingStyleImageResolver(async (id) => {
      if (id === "dot") {
        map.addImage("dot", { width: 2, height: 2 });
      }
    });

    const found = await map.requestImages(["pin", "dot", "cross"]);

    assert.deepEqual(found, ["pin", "dot"]);
    assert.deepEqual(missing, ["cross"]);
    assert.deepEqual(map.callsTo("setMissingStyleImageResolver").length, 1);
  });

  test("settles a rejected promise like any other, and rejects for a resolver that throws", async () => {
    const { map } = loadedMap();
    const missing = [];
    map.on("styleimagemissing", (event) => missing.push(event.id));

    map.setMissingStyleImageResolver(() => Promise.reject(new Error("no icon")));
    assert.deepEqual(await map.requestImages(["cross"]), []);
    assert.deepEqual(missing, ["cross"]);

    map.setMissingStyleImageResolver(() => {
      throw new Error("broken");
    });
    await assert.rejects(map.requestImages(["cross"]), /broken/);

    map.setMissingStyleImageResolver(null);
    assert.deepEqual(await map.requestImages(["pin", "cross"]), ["pin"]);
  });
});

// MapLibre's Evented.fire (src/util/evented.ts) hands an event object to the
// listeners of its type, and logs an ErrorEvent nobody listens to with
// console.error, so that no error is dropped.
describe("the fake's error events", () => {
  test("reaches the error listeners with the error, or the console without one", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const error = new Error("from the application");

    map.fire(new maplibre.ErrorEvent(error));
    assert.equal(logged.errors.length, 1);
    assert.match(logged.errors[0], /from the application/);
    logged.errors.length = 0;

    const heard = [];
    map.on("error", (event) => heard.push(event));
    map.fire(new maplibre.ErrorEvent(error));

    assert.equal(heard.length, 1);
    assert.equal(heard[0].type, "error");
    assert.equal(heard[0].error, error);
    assert.deepEqual(logged.errors, []);
  });

  // Evented.listens, which fire asks before it hands an event over.
  test("says whether anything listens for a type", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    const listener = () => {};

    assert.equal(map.listens("error"), false);
    map.on("error", listener);
    assert.equal(map.listens("error"), true);
    map.off("error", listener);
    assert.equal(map.listens("error"), false);
    map.once("error", listener);
    assert.equal(map.listens("error"), true);
  });

  // What the style object reports reaches the map as an ErrorEvent, logged
  // when nothing listens, as any other.
  test("reports what the style refuses as an ErrorEvent, logged when nothing listens", () => {
    const map = new maplibre.Map({ container: document.createElement("div"), style: FIRST });
    map.loadStyle();

    map.removeLayer("nowhere");

    assert.equal(logged.errors.length, 1);
    assert.match(logged.errors[0], /Cannot remove non-existing layer "nowhere"/);
    logged.errors.length = 0;

    const heard = [];
    map.on("error", (event) => heard.push(event));
    map.removeLayer("nowhere");

    assert.ok(heard[0] instanceof maplibre.ErrorEvent);
    assert.deepEqual(logged.errors, []);
  });
});

// addControl, removeControl, hasControl and remove in src/ui/map.ts. A
// control without onAdd, or without onRemove, is refused with an error
// event. addControl calls onAdd, keeps the control, and only then puts the
// element it returned in its corner, which throws for something that is not
// an element, the control kept. remove() calls every control's onRemove in a
// for...of, before anything else it tears down.
describe("the fake's controls", () => {
  const container = () => document.createElement("div");

  test("refuses a control without onAdd or onRemove, with an error", () => {
    const map = new maplibre.Map({ container: container(), style: FIRST });
    const errors = [];
    map.on("error", (event) => errors.push(event.error.message));

    map.addControl({ onRemove() {} }, "top-left");
    map.removeControl({ onAdd() {} });

    assert.equal(errors.length, 2);
    assert.match(errors[0], /Invalid argument to map\.addControl\(\)/);
    assert.match(errors[1], /Invalid argument to map\.removeControl\(\)/);
    assert.deepEqual(map.corners["top-left"].children, []);
  });

  test("keeps a control whose onAdd returns no element, and throws placing it", () => {
    const map = new maplibre.Map({ container: container(), style: FIRST });
    const control = { onAdd: () => undefined, onRemove() {} };

    assert.throws(() => map.addControl(control, "top-left"), TypeError);
    assert.equal(map.hasControl(control), true);
  });

  test("tells whether it holds a control", () => {
    const map = new maplibre.Map({ container: container(), style: FIRST });
    const control = new maplibre.NavigationControl();

    assert.equal(map.hasControl(control), false);
    map.addControl(control, "top-right");
    assert.equal(map.hasControl(control), true);
    map.removeControl(control);
    assert.equal(map.hasControl(control), false);
  });

  test("stops removing the map at a control whose onRemove throws", () => {
    const map = new maplibre.Map({ container: container(), style: FIRST });
    map.addControl({
      onAdd: () => document.createElement("div"),
      onRemove() {
        throw new Error("stuck");
      },
    });

    assert.throws(() => map.remove(), /stuck/);
    assert.equal(map.removed, false);
  });
});

// Custom layers (CustomStyleLayer in src/style/style_layer/custom_style_layer.ts).
// The map keeps the object it is given as the layer's `implementation`, after
// validating it (validateCustomStyleLayer), and calls its onAdd with the map
// and the WebGL context (map.painter.context.gl) once it is in the stack,
// and its onRemove when the layer is removed (addLayer and removeLayer in
// src/style/style.ts). A custom layer cannot be serialized, so the style's
// serialize() leaves it out (_serializedAllLayers): a diff sees neither side
// of it and leaves it in the stack, wherever the commands for the other
// layers leave it (diffLayers in the style spec's src/diff.ts). A style built
// from scratch drops it without onRemove (_remove), and so does the map's
// remove(). A WebGL context loss calls onRemove (Style.destroy) after warning
// that the layer cannot be restored (_warnAboutUnrestorableLayers in
// src/ui/map.ts), and the style built again from the snapshot lacks it.
describe("the fake's custom layers", () => {
  const BASE = { version: 8, sources: {}, layers: [{ id: "background", type: "background" }] };

  // A custom layer keeping what was called on it, and with which `this`.
  function customLayer(id, extra = {}) {
    const calls = [];
    const layer = {
      id,
      type: "custom",
      calls,
      onAdd(map, gl) {
        calls.push(["onAdd", map, gl, this]);
      },
      onRemove(map, gl) {
        calls.push(["onRemove", map, gl, this]);
      },
      render(gl, options) {
        calls.push(["render", gl, options, this]);
      },
      ...extra,
    };

    return layer;
  }

  function mapWith(style = BASE) {
    const map = new maplibre.Map({ container: document.createElement("div"), style });
    map.loadStyle();
    return map;
  }

  test("keeps the object as the layer's implementation, onAdd once it is in the stack, onRemove as it goes", () => {
    const map = mapWith();
    const gl = map.getCanvas().getContext("webgl2");
    const layer = customLayer("three");

    map.addLayer(layer, "background");

    assert.ok(gl);
    assert.equal(map.getLayer("three").type, "custom");
    assert.equal(map.getLayer("three").implementation, layer);
    assert.deepEqual(map.getLayersOrder(), ["three", "background"]);
    assert.deepEqual(layer.calls, [["onAdd", map, gl, layer]]);

    map.removeLayer("three");

    assert.equal(map.getLayer("three"), undefined);
    assert.deepEqual(layer.calls.at(-1), ["onRemove", map, gl, layer]);
  });

  test("refuses a custom layer without an id or render, or with another rendering mode", () => {
    const map = mapWith();
    const errors = [];
    map.on("error", (event) => errors.push(event.error.message));

    map.addLayer({ id: "a", type: "custom" });
    map.addLayer({ id: "b", type: "custom", render() {}, renderingMode: "4d" });
    map.addLayer({ type: "custom", render() {} });

    assert.deepEqual(errors, [
      'layers.a: missing required method "render"',
      'layers.b: property "renderingMode" must be either "2d" or "3d"',
      'layers.undefined: missing required property "id"',
    ]);
    assert.deepEqual(map.getLayersOrder(), ["background"]);
  });

  test("leaves custom layers out of the style it describes, and a diff leaves them where it does", () => {
    const map = mapWith();
    const layer = customLayer("three");
    map.addLayer(layer);
    map.addLayer({ id: "over", type: "background" });
    const kept = map.getLayer("three");

    assert.deepEqual(
      map.serialize().layers.map(({ id }) => id),
      ["background", "over"],
    );

    // The diff removes "background" and adds "land" beneath "over": the custom
    // layer stays where the stack had it, under the new style's layers.
    map.setStyle({ ...BASE, layers: [{ id: "land", type: "background" }, { id: "over", type: "background" }] });

    assert.deepEqual(map.getLayersOrder(), ["three", "land", "over"]);
    assert.equal(map.getLayer("three"), kept);
    assert.deepEqual(
      layer.calls.map(([call]) => call),
      ["onAdd"],
    );
  });

  test("drops custom layers without onRemove for a style built from scratch, and when the map is removed", () => {
    const map = mapWith();
    const rebuilt = customLayer("rebuilt");
    map.addLayer(rebuilt);

    map.setStyle(BASE, { diff: false });

    assert.equal(map.getLayer("rebuilt"), undefined);
    assert.deepEqual(
      rebuilt.calls.map(([call]) => call),
      ["onAdd"],
    );

    map.loadStyle();
    const removed = customLayer("removed");
    map.addLayer(removed);
    map.remove();

    assert.deepEqual(
      removed.calls.map(([call]) => call),
      ["onAdd"],
    );
  });

  test("calls onRemove at a WebGL context loss, warning that the layer is not restored", () => {
    const map = mapWith();
    const gl = map.getCanvas().getContext("webgl2");
    const layer = customLayer("three");
    map.addLayer(layer);

    map.loseContext();

    assert.deepEqual(layer.calls.at(-1), ["onRemove", map, gl, layer]);
    assert.deepEqual(map.warnings, [
      "Custom layer with id 'three' cannot be restored after WebGL context loss. You will " +
        "need to re-add it manually after context restoration.",
    ]);

    map.restoreContext();
    map.loadStyle();

    assert.equal(map.getLayer("three"), undefined);
    assert.equal(map.getCanvas().getContext("webgl2"), gl);
  });

  test("plays a frame: every custom layer's prerender, then every render, each called on its object", () => {
    const map = mapWith();
    const order = [];
    const first = customLayer("first", {
      prerender() {
        order.push(["prerender first", this]);
      },
      render() {
        order.push(["render first", this]);
      },
    });
    const second = customLayer("second", {
      render(gl, options) {
        order.push(["render second", this, gl, Object.keys(options).sort()]);
      },
    });
    map.addLayer(first);
    map.addLayer(second);
    map.triggerRepaint();

    map.renderFrame();

    const gl = map.getCanvas().getContext("webgl2");
    assert.deepEqual(order, [
      ["prerender first", first],
      ["render first", first],
      ["render second", second, gl, ["defaultProjectionData", "modelViewProjectionMatrix"]],
    ]);
    assert.deepEqual(map.callsTo("triggerRepaint"), [[]]);
  });
});
