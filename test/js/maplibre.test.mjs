// Unit tests for the fake maplibre-gl's style changes (support/maplibre.mjs).
//
// The runtime's style-change tests are only as good as the fake's model of
// setStyle, so the model is checked here against what MapLibre GL JS 6.19.0
// does: when it diffs and when it rebuilds, what it hands `transformStyle`,
// which events fire, and what each path keeps. The files named are in that
// version's src/.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { maplibre } from "./support/harness.mjs";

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
