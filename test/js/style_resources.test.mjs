// Unit tests for HoloMap.Sprite and HoloMap.Map's glyphs and font_faces in
// lib/holo_map/js/runtime.mjs: a sprite added once the style has loaded and
// taken off with its component, the declared glyphs and font faces put in
// place over the style's own, and all three kept through the three ways the
// style changes (a diff, a style built from scratch, and a WebGL context
// restored), against the fake maplibre-gl (see support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { dispatched, invoke, logged, mountMap, settle, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";
const DARK = "https://tiles.test/dark.json";

const BRAND = "https://cdn.test/sprites/brand";
const BRAND_SPRITE = { kind: "sprite", key: "brand", spec: { url: BRAND } };

const STYLE_GLYPHS = "https://tiles.test/fonts/{fontstack}/{range}.pbf";
const GLYPHS = "https://fonts.test/{fontstack}/{range}.pbf";
const FACES = { "Noto Sans Arabic": "https://fonts.test/noto-arabic.woff2" };

// A style with its own sprite and glyphs, and one with neither.
const BASEMAP = {
  sprite: "https://tiles.test/sprite",
  glyphs: STYLE_GLYPHS,
  layers: [{ id: "background", type: "background" }],
};
const BARE = { layers: [{ id: "land", type: "background" }] };

// A style MapLibre cannot diff, so builds from scratch (see runtime.test.mjs).
const UNDIFFABLE = { ...BARE, centerAltitude: 0 };

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

// A map with `defs` and the map definition `spec`, its first style `style`
// loaded and its call log cleared.
async function loadedMap({ defs = [], spec = {}, style = BASEMAP } = {}) {
  const handle = mountMap({ spec: { style: STYLE, ...spec }, defs });
  handle.map.loadStyle(style);
  await settle();
  handle.map.calls.length = 0;
  handle.map.requests.length = 0;
  return handle;
}

// Renders the map definition again with `spec`, and lets the runtime act on
// it.
async function render(handle, spec) {
  handle.setSpec("map", { style: STYLE, ...spec });
  await settle();
}

// Changes the style to `json` through a diff, the JSON of a style URL new to
// the map arriving, and returns the URL.
let styles = 0;

async function diffTo(handle, json, spec = {}) {
  styles += 1;
  const url = `https://tiles.test/style-${styles}.json`;
  await render(handle, { style: url, ...spec });
  handle.map.loadStyle(json);
  await settle();
  return url;
}

// Takes the WebGL context away, runs `meanwhile`, and gives it back, the
// style MapLibre builds again loaded.
async function loseAndRestore(handle, meanwhile = async () => {}) {
  handle.map.loseContext();
  await meanwhile();
  handle.map.restoreContext();
  handle.map.loadStyle();
  await settle();
}

const spriteIds = (map) => map.getSprite().map(({ id }) => id);

describe("HoloMap.Sprite", () => {
  test("adds its sprite once the style has loaded", async () => {
    const handle = mountMap({ defs: [BRAND_SPRITE] });

    assert.deepEqual(handle.map.callsTo("addSprite"), []);

    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.callsTo("addSprite"), [["brand", BRAND]]);
    assert.deepEqual(spriteIds(handle.map), ["default", "brand"]);
  });

  // MapLibre refuses a sprite URL that is not absolute.
  test("resolves a URL relative to the page against it", async () => {
    const handle = await loadedMap({
      defs: [
        { kind: "sprite", key: "pins", spec: { url: "/sprites/pins" } },
        { kind: "sprite", key: "flags", spec: { url: "flags" } },
      ],
    });

    assert.deepEqual(handle.map.getSprite().slice(1), [
      { id: "pins", url: "https://app.test/sprites/pins" },
      { id: "flags", url: "https://app.test/maps/flags" },
    ]);
  });

  test("loads its new URL when it changes, and is taken off with its component", async () => {
    const handle = await loadedMap({ defs: [BRAND_SPRITE] });

    handle.setSpec("brand", { url: "https://cdn.test/sprites/brand-2" });
    await settle();

    assert.deepEqual(handle.map.calls, [
      ["removeSprite", "brand"],
      ["addSprite", "brand", "https://cdn.test/sprites/brand-2"],
    ]);
    assert.deepEqual(handle.map.getSprite()[1], {
      id: "brand",
      url: "https://cdn.test/sprites/brand-2",
    });

    handle.map.calls.length = 0;
    handle.remove("brand");
    await settle();

    assert.deepEqual(handle.map.calls, [["removeSprite", "brand"]]);
    assert.deepEqual(spriteIds(handle.map), ["default"]);
  });

  test("leaves an id the style's sprite uses to the style, with a warning", async () => {
    const own = { id: "brand", url: "https://tiles.test/brand" };
    const handle = await loadedMap({
      defs: [BRAND_SPRITE, { kind: "sprite", key: "default", spec: { url: BRAND } }],
      style: { ...BARE, sprite: [{ id: "default", url: "https://tiles.test/sprite" }, own] },
    });

    assert.equal(logged.warnings.length, 2);
    assert.match(logged.warnings[0], /the style already defines a sprite called "brand"/);
    assert.match(logged.warnings[1], /the style already defines a sprite called "default"/);

    handle.setSpec("brand", { url: "https://cdn.test/sprites/brand-2" });
    handle.remove("default", "sprite");
    await settle();

    assert.deepEqual(handle.map.calls, []);
    assert.deepEqual(handle.map.getSprite()[1], own);
  });

  test("leaves an id to the style when it renders after the style holds it", async () => {
    const handle = await loadedMap({ style: { ...BARE, sprite: "https://tiles.test/sprite" } });

    handle.add({ kind: "sprite", key: "default", spec: { url: BRAND } });
    await settle();

    assert.deepEqual(handle.map.calls, []);
    assert.match(logged.warnings[0], /the style already defines a sprite called "default"/);
  });

  test("keeps its sprite through a diffed change, loading nothing again", async () => {
    const handle = await loadedMap({ defs: [BRAND_SPRITE] });

    await diffTo(handle, { ...BASEMAP, layers: BARE.layers });

    assert.deepEqual(handle.map.layerIds(), ["land"]);
    assert.deepEqual(handle.map.callsTo("addSprite"), []);
    assert.deepEqual(spriteIds(handle.map), ["default", "brand"]);
    assert.deepEqual(handle.map.requests, []);
    assert.deepEqual(logged.warnings, []);
  });

  // The diff sets the whole sprite list when the style's own sprite changes,
  // and MapLibre then loads every sprite in it again.
  test("keeps its sprite after the new style's own when the diff changes the sprite", async () => {
    const handle = await loadedMap({ defs: [BRAND_SPRITE] });

    await diffTo(handle, { ...BASEMAP, sprite: "https://tiles.test/other-sprite" });

    assert.deepEqual(handle.map.getSprite(), [
      { id: "default", url: "https://tiles.test/other-sprite" },
      { id: "brand", url: BRAND },
    ]);

    await diffTo(handle, BARE);

    assert.deepEqual(handle.map.getSprite(), [{ id: "brand", url: BRAND }]);
    assert.deepEqual(handle.map.callsTo("addSprite"), []);
    assert.deepEqual(logged.warnings, []);
  });

  test("leaves its id to a new style that uses it, and takes it back from the next", async () => {
    const own = { id: "brand", url: "https://tiles.test/brand" };
    const handle = await loadedMap({ defs: [BRAND_SPRITE] });

    await diffTo(handle, { ...BARE, sprite: [own] });

    assert.deepEqual(handle.map.getSprite(), [own]);
    assert.match(logged.warnings[0], /the new style already defines a sprite called "brand"/);

    handle.map.calls.length = 0;
    await diffTo(handle, BASEMAP);

    assert.deepEqual(handle.map.callsTo("addSprite"), [["brand", BRAND]]);
    assert.deepEqual(handle.map.getSprite()[1], { id: "brand", url: BRAND });
  });

  // Carried, the sprite would make the new style fail validation, and the
  // style would not change at all.
  test("lets a new style that loads its URL under another id change the style", async () => {
    const handle = await loadedMap({ defs: [BRAND_SPRITE] });

    await diffTo(handle, { ...BARE, sprite: [{ id: "icons", url: BRAND }] });

    assert.deepEqual(handle.map.layerIds(), ["land"]);
    assert.deepEqual(handle.map.getSprite(), [{ id: "icons", url: BRAND }]);
    assert.match(
      logged.errors.splice(0).join("\n"),
      /all the sprites' URLs must be unique, but https:\/\/cdn.test\/sprites\/brand is duplicated/,
    );
  });

  test("adds its sprite again to a style built from scratch", async () => {
    const handle = await loadedMap({ defs: [BRAND_SPRITE] });

    await diffTo(handle, UNDIFFABLE);
    handle.map.loadStyle();
    await settle();

    assert.deepEqual(handle.map.callsTo("addSprite"), [["brand", BRAND]]);
    assert.deepEqual(handle.map.getSprite(), [{ id: "brand", url: BRAND }]);

    handle.map.calls.length = 0;
    invoke(handle.cid, "setStyle", [STYLE, { diff: false }]);
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.callsTo("addSprite"), [["brand", BRAND]]);
  });

  test("keeps its sprite through a context loss, adding it nowhere again", async () => {
    const handle = await loadedMap({ defs: [BRAND_SPRITE] });

    await loseAndRestore(handle);

    assert.deepEqual(handle.map.callsTo("addSprite"), []);
    assert.deepEqual(spriteIds(handle.map), ["default", "brand"]);
    assert.deepEqual(logged.warnings, []);

    handle.remove("brand");
    await settle();

    assert.deepEqual(spriteIds(handle.map), ["default"]);
  });

  test("waits for the style MapLibre builds again when it renders while the context is lost", async () => {
    const handle = await loadedMap();

    await loseAndRestore(handle, async () => {
      handle.add(BRAND_SPRITE);
      await settle();

      assert.deepEqual(handle.map.callsTo("addSprite"), []);
    });

    assert.deepEqual(handle.map.callsTo("addSprite"), [["brand", BRAND]]);
  });
});

describe("glyphs and font faces", () => {
  const glyphCalls = (map) => map.callsTo("setGlyphs");
  const faceCalls = (map) => map.callsTo("setFontFaces");

  // MapLibre has no option for either, and throws for both until a style
  // has loaded.
  test("are put in place once the first style has loaded", async () => {
    const handle = mountMap({ spec: { style: STYLE, glyphs: GLYPHS, fontFaces: FACES } });

    assert.equal(handle.map.options.glyphs, undefined);
    assert.equal(handle.map.options.fontFaces, undefined);
    assert.deepEqual(glyphCalls(handle.map), []);

    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(glyphCalls(handle.map), [[GLYPHS]]);
    assert.deepEqual(faceCalls(handle.map), [[FACES]]);
    assert.equal(handle.map.getGlyphs(), GLYPHS);
    assert.deepEqual(handle.map.getFontFaces(), FACES);
  });

  test("put nothing in place when the style has them, or none is declared", async () => {
    for (const spec of [{ style: STYLE, glyphs: STYLE_GLYPHS }, { style: STYLE }]) {
      const handle = mountMap({ spec });
      handle.map.loadStyle(BASEMAP);
      await settle();

      assert.deepEqual(glyphCalls(handle.map), []);
      assert.deepEqual(faceCalls(handle.map), []);
    }
  });

  test("apply as they change, and go back to the style's own when taken away", async () => {
    const handle = await loadedMap();

    await render(handle, { glyphs: GLYPHS, fontFaces: FACES });

    assert.equal(handle.map.getGlyphs(), GLYPHS);
    assert.deepEqual(handle.map.getFontFaces(), FACES);

    await render(handle, {});

    assert.deepEqual(glyphCalls(handle.map), [[GLYPHS], [STYLE_GLYPHS]]);
    assert.deepEqual(faceCalls(handle.map), [[FACES], [null]]);
    assert.equal(handle.map.getGlyphs(), STYLE_GLYPHS);
    assert.equal(handle.map.getFontFaces(), null);
    assert.deepEqual(logged.warnings, []);
  });

  test("unset the glyphs when taken away from a style that has none", async () => {
    const handle = await loadedMap({ spec: { glyphs: GLYPHS }, style: BARE });

    assert.equal(handle.map.getGlyphs(), GLYPHS);

    await render(handle, {});

    assert.equal(handle.map.getGlyphs(), null);
  });

  test("leave the style's glyphs for a URL MapLibre refuses, reporting it", async () => {
    const handle = await loadedMap();

    await render(handle, { glyphs: "https://fonts.test/{fontstack}.pbf" });

    assert.match(logged.errors.splice(0).join("\n"), /must include a "\{range\}" token/);
    assert.equal(handle.map.getGlyphs(), STYLE_GLYPHS);
  });

  test("hold through a diffed change, and go back to the new style's own", async () => {
    const handle = await loadedMap({ spec: { glyphs: GLYPHS, fontFaces: FACES } });
    const other = "https://other.test/{fontstack}/{range}.pbf";
    const otherFaces = { Unifont: "https://other.test/unifont.woff2" };

    const style = await diffTo(handle, { ...BARE, glyphs: other, "font-faces": otherFaces }, {
      glyphs: GLYPHS,
      fontFaces: FACES,
    });

    assert.deepEqual(handle.map.layerIds(), ["land"]);
    assert.equal(handle.map.getGlyphs(), GLYPHS);
    assert.deepEqual(handle.map.getFontFaces(), FACES);

    await render(handle, { style });

    assert.equal(handle.map.getGlyphs(), other);
    assert.deepEqual(handle.map.getFontFaces(), otherFaces);
  });

  test("leave a style change alone when MapLibre refuses the declared glyphs", async () => {
    const handle = await loadedMap();
    await render(handle, { glyphs: "https://fonts.test/{range}.pbf" });
    logged.errors.splice(0);

    await diffTo(handle, BARE, { glyphs: "https://fonts.test/{range}.pbf" });

    assert.deepEqual(handle.map.layerIds(), ["land"]);
    assert.match(logged.errors.splice(0).join("\n"), /must include a "\{fontstack\}" token/);
  });

  test("hold through a style built from scratch", async () => {
    const handle = await loadedMap({ spec: { glyphs: GLYPHS, fontFaces: FACES } });

    const style = await diffTo(handle, UNDIFFABLE, { glyphs: GLYPHS, fontFaces: FACES });
    handle.map.loadStyle({ ...UNDIFFABLE, glyphs: STYLE_GLYPHS });
    await settle();

    assert.equal(handle.map.getGlyphs(), GLYPHS);
    assert.deepEqual(handle.map.getFontFaces(), FACES);

    await render(handle, { style });

    assert.equal(handle.map.getGlyphs(), STYLE_GLYPHS);
    assert.equal(handle.map.getFontFaces(), null);
  });

  test("apply a change made while a new style loads once it has loaded", async () => {
    const handle = await loadedMap();

    await render(handle, { style: DARK, glyphs: GLYPHS });

    assert.deepEqual(glyphCalls(handle.map), []);

    handle.map.loadStyle(BARE);
    await settle();

    assert.equal(handle.map.getGlyphs(), GLYPHS);
  });

  test("hold through a context loss, set nowhere again, and go back to the style's own after", async () => {
    const handle = await loadedMap({ spec: { glyphs: GLYPHS, fontFaces: FACES } });

    await loseAndRestore(handle);

    assert.deepEqual(glyphCalls(handle.map), []);
    assert.deepEqual(faceCalls(handle.map), []);
    assert.equal(handle.map.getGlyphs(), GLYPHS);

    await render(handle, {});

    assert.equal(handle.map.getGlyphs(), STYLE_GLYPHS);
    assert.equal(handle.map.getFontFaces(), null);
  });

  test("apply a change made while the context is lost on its return", async () => {
    const handle = await loadedMap();

    await loseAndRestore(handle, async () => {
      await render(handle, { glyphs: GLYPHS });
      assert.deepEqual(glyphCalls(handle.map), []);
    });

    assert.deepEqual(glyphCalls(handle.map), [[GLYPHS]]);
    assert.deepEqual(logged.warnings, []);
  });
});
