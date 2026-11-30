// Unit tests for HoloMap.Map's request_rules in lib/holo_map/js/runtime.mjs:
// the runtime compiles them into the request transform it hands MapLibre,
// which adds the headers and credentials of the first rule whose prefix a
// request's URL starts with, and hands the result to the transform_request
// function, if any, against the fake maplibre-gl (see support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { dispatched, logged, mountMap, settle, unmountAll } from "./support/harness.mjs";

// The test DOM's page is https://app.test/maps/ (see support/dom.mjs).
const STYLE = "https://tiles.test/style.json";
const BASEMAP = { layers: [{ id: "background", type: "background" }] };
const TOKEN = "Bearer secret-token-123";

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

// A map with `spec`, its first style loaded and its call log cleared.
async function loadedMap({ spec = {}, events } = {}) {
  const handle = mountMap({ spec: { style: STYLE, ...spec }, events });
  handle.map.loadStyle(BASEMAP);
  await settle();
  handle.map.calls.length = 0;
  return handle;
}

async function render(handle, spec) {
  handle.setSpec("map", { style: STYLE, ...spec });
  await settle();
}

const PRIVATE = {
  urlPrefix: "https://tiles.test/",
  headers: { Authorization: TOKEN },
  credentials: "include",
};

describe("request_rules", () => {
  test("builds the map with a transform that adds a matching rule's headers and credentials, from the style's request on", () => {
    const handle = mountMap({ spec: { style: STYLE, requestRules: [PRIVATE] } });
    const map = handle.map;

    assert.deepEqual(map.transformed, [
      [STYLE, "Style", { url: STYLE, headers: { Authorization: TOKEN }, credentials: "include" }],
    ]);
    assert.equal(typeof map.options.transformRequest, "function");
    assert.equal(map.options.requestRules, undefined);

    const tile = "https://tiles.test/3/4/5.pbf";
    assert.deepEqual(map.transform(tile, "Tile"), {
      url: tile,
      headers: { Authorization: TOKEN },
      credentials: "include",
    });
  });

  test("leaves a request no rule matches as MapLibre makes it", () => {
    const handle = mountMap({ spec: { style: STYLE, requestRules: [PRIVATE] } });
    const other = "https://cdn.test/icons.png";

    assert.deepEqual(handle.map.transform(other, "Image"), { url: other });
  });

  test("adds only what a rule names", () => {
    const handle = mountMap({
      spec: {
        style: STYLE,
        requestRules: [
          { urlPrefix: "https://cookies.test/", credentials: "include" },
          { urlPrefix: "https://keys.test/", headers: { "X-Key": "1" } },
        ],
      },
    });

    assert.deepEqual(handle.map.transform("https://cookies.test/a.pbf", "Tile"), {
      url: "https://cookies.test/a.pbf",
      credentials: "include",
    });
    assert.deepEqual(handle.map.transform("https://keys.test/a.pbf", "Tile"), {
      url: "https://keys.test/a.pbf",
      headers: { "X-Key": "1" },
    });
  });

  test("applies the first rule whose prefix the URL starts with, and only that one", () => {
    const handle = mountMap({
      spec: {
        style: STYLE,
        requestRules: [
          { urlPrefix: "https://tiles.test/public/" },
          { urlPrefix: "https://tiles.test/private/", headers: { "X-Private": "1" } },
          { urlPrefix: "https://tiles.test/", headers: { "X-Tiles": "1" } },
        ],
      },
    });
    const map = handle.map;

    assert.deepEqual(map.transform("https://tiles.test/public/1.pbf", "Tile"), {
      url: "https://tiles.test/public/1.pbf",
    });
    assert.deepEqual(map.transform("https://tiles.test/private/1.pbf", "Tile"), {
      url: "https://tiles.test/private/1.pbf",
      headers: { "X-Private": "1" },
    });
    assert.deepEqual(map.transform("https://tiles.test/1.pbf", "Tile"), {
      url: "https://tiles.test/1.pbf",
      headers: { "X-Tiles": "1" },
    });
  });

  // MapLibre hands the transform some URLs as written and others resolved
  // against the page, a GeoJSON source's data among them.
  test("compares URLs resolved against the page, so a relative prefix matches either way, and keeps the URL as MapLibre gave it", () => {
    const handle = mountMap({
      spec: {
        style: STYLE,
        requestRules: [{ urlPrefix: "/data/", headers: { "X-Key": "1" } }],
      },
    });
    const map = handle.map;

    assert.deepEqual(map.transform("https://app.test/data/towns.json", "Source"), {
      url: "https://app.test/data/towns.json",
      headers: { "X-Key": "1" },
    });
    assert.deepEqual(map.transform("/data/1/2/3.pbf", "Tile"), {
      url: "/data/1/2/3.pbf",
      headers: { "X-Key": "1" },
    });
    assert.deepEqual(map.transform("https://other.test/data/towns.json", "Source"), {
      url: "https://other.test/data/towns.json",
    });
  });

  // A prefix that names a host and stops there would otherwise match every
  // host whose name starts the same way, and hand it the rule's headers.
  test("ends a prefix that names a host at the host", () => {
    const handle = mountMap({
      spec: {
        style: STYLE,
        requestRules: [{ urlPrefix: "https://tiles.test", headers: { Authorization: TOKEN } }],
      },
    });
    const map = handle.map;

    assert.deepEqual(map.transform("https://tiles.test.attacker.test/1.pbf", "Tile"), {
      url: "https://tiles.test.attacker.test/1.pbf",
    });
    assert.deepEqual(map.transform("https://tiles.test/1.pbf", "Tile").headers, {
      Authorization: TOKEN,
    });
  });

  test("matches a URL of a registered protocol by its scheme", () => {
    const handle = mountMap({
      spec: {
        style: STYLE,
        requestRules: [{ urlPrefix: "pmtiles://", headers: { "X-Archive": "1" } }],
      },
    });

    assert.deepEqual(handle.map.transform("pmtiles://https://cdn.test/a.pmtiles", "Source"), {
      url: "pmtiles://https://cdn.test/a.pmtiles",
      headers: { "X-Archive": "1" },
    });
  });

  // MapLibre writes into the request it is handed (a GeoJSON source sets its
  // `collectResourceTiming`), so each request is one of its own.
  test("hands MapLibre a request of its own each time", () => {
    const handle = mountMap({ spec: { style: STYLE, requestRules: [PRIVATE] } });
    const tile = "https://tiles.test/1/1/1.pbf";

    const first = handle.map.transform(tile, "Tile");
    first.headers.Authorization = "changed";
    first.collectResourceTiming = true;

    assert.deepEqual(handle.map.transform(tile, "Tile"), {
      url: tile,
      headers: { Authorization: TOKEN },
      credentials: "include",
    });
  });

  test("apply as they change: to other rules, and to none", async () => {
    const handle = await loadedMap({ spec: { requestRules: [PRIVATE] } });
    const tile = "https://tiles.test/2/2/2.pbf";

    await render(handle, {
      requestRules: [{ urlPrefix: "https://tiles.test/", headers: { Authorization: "Bearer 2" } }],
    });
    assert.deepEqual(handle.map.transform(tile, "Tile"), {
      url: tile,
      headers: { Authorization: "Bearer 2" },
    });
    assert.equal(handle.map.callsTo("setTransformRequest").length, 1);

    await render(handle, {});
    assert.equal(handle.map.getTransformRequest(), null);
    assert.deepEqual(handle.map.transform(tile, "Tile"), { url: tile });

    await render(handle, { requestRules: [PRIVATE] });
    assert.equal(handle.map.transform(tile, "Tile").headers.Authorization, TOKEN);

    // Applied rather than left to the build, so nothing warns that it is not.
    assert.deepEqual(logged.warnings, []);
  });

  test("gives a map with no rules no transform", async () => {
    const handle = await loadedMap({ spec: { requestRules: [] } });

    assert.equal(handle.map.options.transformRequest, undefined);
    assert.equal(handle.map.getTransformRequest(), null);
  });
});

describe("request_rules with transform_request", () => {
  test("hands the registered function the request the rules made, and takes its answer", () => {
    const asked = [];
    registerFunction("sign-ruled", (url, resourceType, { map, cid, request }) => {
      asked.push([url, resourceType, cid, request]);
      return { ...request, headers: { ...request.headers, "X-Signature": `signed ${url}` } };
    });
    const handle = mountMap({
      spec: { style: STYLE, requestRules: [PRIVATE], transformRequest: "sign-ruled" },
    });
    const tile = "https://tiles.test/1/2/3.pbf";

    assert.deepEqual(handle.map.transform(tile, "Tile"), {
      url: tile,
      headers: { Authorization: TOKEN, "X-Signature": `signed ${tile}` },
      credentials: "include",
    });
    assert.deepEqual(asked.at(-1), [
      tile,
      "Tile",
      handle.cid,
      { url: tile, headers: { Authorization: TOKEN }, credentials: "include" },
    ]);
  });

  test("hands it the request as MapLibre makes it where no rule matches, or the map has none", () => {
    const asked = [];
    registerFunction("see-requests", (url, resourceType, { request }) => {
      asked.push(request);
    });
    const ruled = mountMap({
      spec: { style: STYLE, requestRules: [PRIVATE], transformRequest: "see-requests" },
    });
    const bare = mountMap({ spec: { style: STYLE, transformRequest: "see-requests" } });
    const other = "https://cdn.test/a.png";

    assert.deepEqual(ruled.map.transform(other, "Image"), { url: other });
    assert.deepEqual(bare.map.transform(other, "Image"), { url: other });
    assert.deepEqual(asked.slice(-2), [{ url: other }, { url: other }]);
  });

  test("keeps the rules' request when the function answers nothing, or a promise of nothing", async () => {
    registerFunction("answers-nothing", () => undefined);
    registerFunction("resolves-nothing", async () => undefined);
    const tile = "https://tiles.test/1/2/3.pbf";
    const ruledRequest = { url: tile, headers: { Authorization: TOKEN }, credentials: "include" };

    const sync = mountMap({
      spec: { style: STYLE, requestRules: [PRIVATE], transformRequest: "answers-nothing" },
    });
    assert.deepEqual(sync.map.transform(tile, "Tile"), ruledRequest);

    const async = mountMap({
      spec: { style: STYLE, requestRules: [PRIVATE], transformRequest: "resolves-nothing" },
    });
    assert.deepEqual(await async.map.transform(tile, "Tile"), ruledRequest);

    // MapLibre awaits the promise, and reads the URL of what it resolves to.
    const bare = mountMap({ spec: { style: STYLE, transformRequest: "resolves-nothing" } });
    assert.deepEqual(await bare.map.transform(tile, "Tile"), { url: tile });
  });

  test("uses the promise of a request the function answers with", async () => {
    registerFunction("signs-later", async (url, resourceType, { request }) => ({
      ...request,
      headers: { ...request.headers, "X-Later": "1" },
    }));
    const handle = mountMap({
      spec: { style: STYLE, requestRules: [PRIVATE], transformRequest: "signs-later" },
    });
    const tile = "https://tiles.test/1/2/3.pbf";

    assert.deepEqual(await handle.map.transform(tile, "Tile"), {
      url: tile,
      headers: { Authorization: TOKEN, "X-Later": "1" },
      credentials: "include",
    });
  });

  test("keeps the rules while no function is registered under the name, warning without their values", () => {
    const handle = mountMap({
      spec: { style: STYLE, requestRules: [PRIVATE], transformRequest: "signs-from-later" },
    });
    const tile = "https://tiles.test/1/1/1.pbf";

    assert.deepEqual(handle.map.transform(tile, "Tile"), {
      url: tile,
      headers: { Authorization: TOKEN },
      credentials: "include",
    });
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /names "signs-from-later" as its transform_request/);
    assert.doesNotMatch(logged.warnings[0], /secret-token|Authorization/);
  });

  // The function signs what the rules made. A request it cannot sign is not
  // made, rather than made with the rules' headers alone.
  test("lets an error the function throws fail the request, which on_error hears without the rules' values", async () => {
    registerFunction("cannot-sign", () => {
      throw new Error("no signing key");
    });
    const handle = mountMap({
      spec: { style: STYLE, requestRules: [PRIVATE], transformRequest: "cannot-sign" },
      events: { error: handler("map_error") },
    });
    await settle();

    assert.deepEqual(
      dispatched.map(([action, , params]) => [action, params.error.message]),
      [["map_error", "no signing key"]],
    );
    assert.doesNotMatch(JSON.stringify(dispatched), /secret-token/);
    await assert.rejects(
      handle.map.transform("https://tiles.test/1/1/1.pbf", "Tile"),
      /no signing key/,
    );
  });
});
