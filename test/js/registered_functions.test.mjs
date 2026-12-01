// Unit tests for HoloMap.Map's transform_request and missing_image_resolver in
// lib/holo_map/js/runtime.mjs: each names a function registered with
// register.function, which the runtime hands MapLibre in a function of its
// own, against the fake maplibre-gl (see support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { dispatched, logged, mountMap, settle, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";
const BASEMAP = { layers: [{ id: "background", type: "background" }] };

const handler = (action) => ({ action, target: "page", params: {} });

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

const registerFunction = (name, fn) =>
  window.HoloMap.registry.push((register) => register.function(name, fn));

// A function that answers `answer(url)` and keeps each call's arguments.
function recording(answer = () => undefined) {
  const calls = [];
  const fn = (...args) => {
    calls.push(args);
    return answer(...args);
  };

  return { fn, calls };
}

// A map with `spec`, its first style loaded and its call log cleared.
async function loadedMap({ spec = {}, events, defs = [] } = {}) {
  const handle = mountMap({ spec: { style: STYLE, ...spec }, events, defs });
  handle.map.loadStyle(BASEMAP);
  await settle();
  handle.map.calls.length = 0;
  return handle;
}

async function render(handle, spec) {
  handle.setSpec("map", { style: STYLE, ...spec });
  await settle();
}

describe("transform_request", () => {
  test("hands MapLibre a transform calling the registered function, from the style's request on", () => {
    const signed = recording((url) => ({ url: `${url}?token=1` }));
    registerFunction("sign-requests", signed.fn);

    const handle = mountMap({ spec: { style: STYLE, transformRequest: "sign-requests" } });
    const map = handle.map;

    // MapLibre asks for the style while it builds the map, before the
    // runtime has the map to hand over.
    assert.deepEqual(map.transformed, [[STYLE, "Style", { url: `${STYLE}?token=1` }]]);
    assert.deepEqual(signed.calls[0], [
      STYLE,
      "Style",
      { map: null, cid: handle.cid, request: { url: STYLE } },
    ]);
    assert.equal(map.options.transformRequest, map.getTransformRequest());

    const tile = "https://tiles.test/3/4/5.pbf";
    assert.deepEqual(map.transform(tile, "Tile"), { url: `${tile}?token=1` });
    assert.deepEqual(signed.calls[1], [
      tile,
      "Tile",
      { map, cid: handle.cid, request: { url: tile } },
    ]);
    assert.equal(typeof map.options.transformRequest, "function");
  });

  test("leaves requests as MapLibre makes them, warning once, until a function is registered under the name", () => {
    const handle = mountMap({ spec: { style: STYLE, transformRequest: "registered-late" } });
    const tile = "https://tiles.test/1/1/1.pbf";

    assert.deepEqual(handle.map.transform(tile, "Tile"), { url: tile });
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /names "registered-late" as its transform_request/);
    assert.match(logged.warnings[0], /register\.function/);

    const late = recording((url) => ({ url, headers: { "X-Late": "1" } }));
    registerFunction("registered-late", late.fn);

    assert.deepEqual(handle.map.transform(tile, "Tile"), { url: tile, headers: { "X-Late": "1" } });
    assert.equal(logged.warnings.length, 1);
  });

  test("applies as it changes: to another function, and to none", async () => {
    const first = recording((url) => ({ url: `${url}?first` }));
    const second = recording((url) => ({ url: `${url}?second` }));
    registerFunction("first-transform", first.fn);
    registerFunction("second-transform", second.fn);
    const handle = await loadedMap({ spec: { transformRequest: "first-transform" } });
    const tile = "https://tiles.test/2/2/2.pbf";

    await render(handle, { transformRequest: "second-transform" });
    assert.deepEqual(handle.map.transform(tile, "Tile"), { url: `${tile}?second` });

    await render(handle, {});
    assert.deepEqual(handle.map.transform(tile, "Tile"), { url: tile });
    assert.equal(handle.map.getTransformRequest(), null);

    await render(handle, { transformRequest: "first-transform" });
    assert.deepEqual(handle.map.transform(tile, "Tile"), { url: `${tile}?first` });

    // Applied rather than left to the build, so nothing warns that it is not.
    assert.deepEqual(logged.warnings, []);
  });

  test("gives MapLibre no transform for a map without the prop", async () => {
    const handle = await loadedMap();
    await render(handle, { zoom: 3 });

    assert.equal(handle.map.getTransformRequest(), null);
    assert.equal(handle.map.options.transformRequest, undefined);
    assert.deepEqual(handle.map.callsTo("setTransformRequest"), []);
  });

  // MapLibre awaits the transform in each of its requests, and reports what
  // it throws as the failure of that request, through the map's `error`
  // event: the request is not made without it. MapLibre makes the style's
  // request while it builds the map, before `on_error` can listen, so the
  // runtime hands it the error as a promise that rejects, which it reports
  // once the map is built.
  test("lets an error the function throws fail the request it was asked about, which on_error hears", async () => {
    registerFunction("throws-transform", () => {
      throw new Error("no token");
    });
    const handle = mountMap({
      spec: { style: STYLE, transformRequest: "throws-transform" },
      events: { error: handler("map_error") },
    });
    await settle();

    assert.deepEqual(
      dispatched.map(([action, , params]) => [action, params.error.message]),
      [["map_error", "no token"]],
    );
    await assert.rejects(handle.map.transform("https://tiles.test/1/1/1.pbf", "Tile"), /no token/);
  });
});

describe("missing_image_resolver", () => {
  test("hands MapLibre a resolver calling the registered function with the id, the map and the cid", async () => {
    const asked = [];
    registerFunction("draw-dots", (id, { map, cid }) => {
      asked.push([id, cid]);
      map.addImage(id, { width: 4, height: 4, data: new Uint8Array(64) });
    });
    const handle = await loadedMap({
      spec: { missingImageResolver: "draw-dots" },
      events: { styleimagemissing: handler("image_missing") },
    });

    const found = await handle.map.requestImages(["dot-red"]);

    assert.deepEqual(found, ["dot-red"]);
    assert.deepEqual(asked, [["dot-red", handle.cid]]);
    assert.deepEqual(dispatched, []);
  });

  test("leaves an image a HoloMap.Image declares to the component, which MapLibre reports until it loads", async () => {
    const asked = [];
    registerFunction("resolve-all", (id) => asked.push(id));
    const handle = mountMap({
      spec: { style: STYLE, missingImageResolver: "resolve-all" },
      events: { styleimagemissing: handler("image_missing") },
      defs: [{ kind: "image", key: "pin", spec: { url: "https://icons.test/pin.png" } }],
    });
    // The image is still loading when a tile asks for it.
    handle.map.heldImages = [];
    handle.map.loadStyle(BASEMAP);
    await settle();

    await handle.map.requestImages(["pin", "flag"]);

    assert.deepEqual(asked, ["flag"]);
    assert.deepEqual(
      dispatched.map(([action, , params]) => [action, params.id]),
      [
        ["image_missing", "pin"],
        ["image_missing", "flag"],
      ],
    );
  });

  test("reports a resolver that throws or rejects through on_error, and the other images still resolve", async () => {
    registerFunction("fragile-icons", (id, { map }) => {
      if (id === "thrown") {
        throw new Error("cannot draw it");
      }

      if (id === "rejected") {
        return Promise.reject(new Error("not found"));
      }

      map.addImage(id, { width: 1, height: 1, data: new Uint8Array(4) });
      return undefined;
    });
    const handle = await loadedMap({
      spec: { missingImageResolver: "fragile-icons" },
      events: { error: handler("map_error") },
    });

    const found = await handle.map.requestImages(["thrown", "rejected", "fine"]);

    assert.deepEqual(found, ["fine"]);
    const messages = dispatched
      .filter(([action]) => action === "map_error")
      .map(([, , params]) => params.error.message);
    assert.equal(messages.length, 2);
    assert.match(messages[0], /missing_image_resolver "fragile-icons".*"thrown".*cannot draw it/);
    assert.match(messages[1], /missing_image_resolver "fragile-icons".*"rejected".*not found/);
  });

  test("leaves images missing, warning once, until a function is registered under the name", async () => {
    const handle = await loadedMap({ spec: { missingImageResolver: "icons-later" } });

    assert.deepEqual(await handle.map.requestImages(["a"]), []);
    assert.deepEqual(await handle.map.requestImages(["b"]), []);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /names "icons-later" as its missing_image_resolver/);

    registerFunction("icons-later", (id, { map }) =>
      map.addImage(id, { width: 1, height: 1, data: new Uint8Array(4) }),
    );

    assert.deepEqual(await handle.map.requestImages(["c"]), ["c"]);
  });

  test("applies as it changes: to another function, and to none", async () => {
    const asked = [];
    registerFunction("resolver-one", (id) => asked.push(["one", id]));
    registerFunction("resolver-two", (id) => asked.push(["two", id]));
    const handle = await loadedMap({ spec: { missingImageResolver: "resolver-one" } });

    await handle.map.requestImages(["a"]);
    await render(handle, { missingImageResolver: "resolver-two" });
    await handle.map.requestImages(["b"]);
    await render(handle, {});
    await handle.map.requestImages(["c"]);

    assert.deepEqual(asked, [
      ["one", "a"],
      ["two", "b"],
    ]);
    assert.equal(handle.map.missingImageResolver, null);
    assert.deepEqual(logged.warnings, []);
  });

  test("sets no resolver on a map without the prop", async () => {
    const handle = mountMap({ spec: { style: STYLE } });
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.callsTo("setMissingStyleImageResolver"), []);
  });
});
