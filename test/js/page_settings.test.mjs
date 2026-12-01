// Unit tests for how lib/holo_map/js/runtime.mjs applies the MapLibre
// settings that hold for the whole page: the worker count, the most image
// requests at a time, the Trusted Types policy and prewarming, next to the
// worker URL.
//
// MapLibre keeps each for every map its copy draws, and they must be in place
// before it builds the first map, so runtime.mjs applies them once, from the
// first map that boots, and warns about a later map that asks for others, as
// it does for the worker URL (see worker.test.mjs). Each test file runs in a
// process of its own, so this file is a page on which the first map sets all
// four, and its tests run in order on that one page. A copy of the runtime,
// as a second page bundle brings one, is a page of its own.

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  loadRuntimeCopy,
  logged,
  maplibre,
  mountMap,
  settle,
  unmountAll,
} from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";

// The browser's Trusted Types factory, which records the policies it creates
// (window.trustedTypes.createPolicy). A policy holds the rules it was
// created with, as a browser's does, and `refuse` makes the factory throw, as
// a browser does for a name the page's Content Security Policy does not
// allow.
const created = [];

function trustedTypesFactory({ refuse = null } = {}) {
  return {
    createPolicy(name, rules) {
      if (refuse) {
        throw new TypeError(refuse);
      }

      const policy = { name, ...rules };
      created.push(policy);
      return policy;
    },
  };
}

globalThis.trustedTypes = trustedTypesFactory();

const FIRST = {
  style: STYLE,
  workerCount: 2,
  maxParallelImageRequests: 32,
  trustedTypesPolicy: "holo-map",
  prewarm: true,
};

afterEach(() => {
  unmountAll();
  logged.warnings.length = 0;
  assert.deepEqual(logged.errors.splice(0), [], "the runtime logged errors");
});

describe("the settings of the first map to boot", () => {
  test("are applied before MapLibre builds it, prewarming last, and kept out of its options", () => {
    const { map, container } = mountMap({ cid: "first", spec: FIRST });

    assert.deepEqual(map.options, { style: STYLE, container });
    assert.deepEqual(
      maplibre.globalCalls.map(([name]) => name),
      [
        "setWorkerUrl",
        "setWorkerCount",
        "setMaxParallelImageRequests",
        "setTrustedTypesPolicy",
        "prewarm",
        "Map",
      ],
    );
    assert.equal(maplibre.getWorkerCount(), 2);
    assert.equal(maplibre.getMaxParallelImageRequests(), 32);
    assert.equal(maplibre.trustedTypesPolicy, created[0]);
    assert.equal(created[0].name, "holo-map");
    assert.deepEqual(logged.warnings, []);
  });

  // MapLibre hands the policy the URL it starts its workers from, a blob: URL
  // it made itself from a worker on another origin, and the attribution of a
  // source, which it sanitizes once the browser has parsed it
  // (src/util/trusted_types.ts, web_worker.ts and dom.ts).
  test("make a Trusted Types policy that lets through the page's own scripts and the attribution", () => {
    const policy = maplibre.trustedTypesPolicy;
    const origin = new URL(document.baseURI).origin;

    assert.equal(policy.createHTML("<a href='https://osm.org'>OSM</a>"), "<a href='https://osm.org'>OSM</a>");
    assert.equal(policy.createScriptURL("/assets/maplibre-gl-worker.mjs?v=6.19.0"), "/assets/maplibre-gl-worker.mjs?v=6.19.0");
    assert.equal(policy.createScriptURL(`${origin}/w.mjs`), `${origin}/w.mjs`);
    assert.equal(policy.createScriptURL(`blob:${origin}/6c9e`), `blob:${origin}/6c9e`);

    for (const url of ["https://cdn.test/w.mjs", "blob:https://cdn.test/6c9e", "data:text/javascript,1", "javascript:1"]) {
      assert.throws(() => policy.createScriptURL(url), /holo-map.*refuses the script URL/, url);
    }
  });
});

describe("a later map", () => {
  test("that asks for the page's settings, or leaves them out, says nothing", () => {
    mountMap({ cid: "same", spec: FIRST });
    mountMap({ cid: "silent", spec: { style: STYLE } });

    assert.deepEqual(logged.warnings, []);
  });

  test("that asks for others runs on the page's, with one warning naming each setting and value", () => {
    const later = {
      style: STYLE,
      workerCount: 4,
      maxParallelImageRequests: 16,
      trustedTypesPolicy: "maps",
      prewarm: false,
    };

    mountMap({ cid: "later", spec: later });
    mountMap({ cid: "again", spec: later });

    assert.equal(maplibre.getWorkerCount(), 2);
    assert.equal(maplibre.getMaxParallelImageRequests(), 32);
    assert.equal(created.length, 1);
    assert.equal(logged.warnings.length, 4);
    assert.match(logged.warnings[0], /the map "later" asks for worker_count 4/);
    assert.match(logged.warnings[0], /this page uses 2/);
    assert.match(logged.warnings[1], /max_parallel_image_requests 16/);
    assert.match(logged.warnings[2], /trusted_types_policy "maps"/);
    assert.match(logged.warnings[3], /prewarm false/);
    logged.warnings.forEach((warning) =>
      assert.match(warning, /once per page, before it builds the first map/),
    );
  });
});

describe("a change on a map that is built", () => {
  test("leaves the page's settings as they are, with one warning for each", async () => {
    const handle = mountMap({ cid: "changed", spec: FIRST });

    handle.setSpec("map", { ...FIRST, workerCount: 6, prewarm: false });
    await settle();
    handle.setSpec("map", { ...FIRST, workerCount: 8, prewarm: false });
    await settle();

    assert.equal(maplibre.getWorkerCount(), 2);
    assert.deepEqual(
      logged.warnings.map((warning) => warning.match(/MapLibre takes (\w+)/)?.[1]),
      ["workerCount", "prewarm"],
    );
    logged.warnings.forEach((warning) => {
      assert.match(warning, /once per page, before it builds the first map/);
      assert.match(warning, /the map "changed" runs with the page's/);
    });
  });
});

describe("on another page", () => {
  // A page whose first map sets none of them leaves MapLibre's own, and a
  // later map that sets one is told the page uses MapLibre's default.
  test("a first map that sets none leaves MapLibre's own", async () => {
    const copy = await loadRuntimeCopy("defaults");
    const handle = mountMap({ cid: "plain", spec: { style: STYLE }, boot: false });
    copy.runtime.boot(handle.cid);

    assert.deepEqual(
      copy.maplibre.globalCalls.map(([name]) => name),
      ["setWorkerUrl", "Map"],
    );

    const later = mountMap({ cid: "later-count", spec: { style: STYLE, workerCount: 3 }, boot: false });
    copy.runtime.boot(later.cid);

    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /worker_count 3/);
    assert.match(logged.warnings[0], /MapLibre's default/);
    copy.runtime.destroy(handle.cid);
    copy.runtime.destroy(later.cid);
  });

  test("a browser without Trusted Types gets no policy, and no warning", async () => {
    const copy = await loadRuntimeCopy("no-trusted-types");
    const factory = globalThis.trustedTypes;
    delete globalThis.trustedTypes;

    try {
      const handle = mountMap({ cid: "untyped", spec: FIRST, boot: false });
      copy.runtime.boot(handle.cid);

      assert.equal(copy.maplibre.trustedTypesPolicy, undefined);
      assert.ok(!copy.maplibre.globalCalls.some(([name]) => name === "setTrustedTypesPolicy"));
      assert.deepEqual(logged.warnings, []);
      copy.runtime.destroy(handle.cid);
    } finally {
      globalThis.trustedTypes = factory;
    }
  });

  // Each Hologram page bundle carries a copy of the runtime and of MapLibre,
  // and a browser enforcing Trusted Types refuses a second policy of one
  // name unless the page's trusted-types directive says 'allow-duplicates'.
  // So the copies share the policies they create.
  test("a page bundle's copy of the runtime hands its MapLibre the policy the page has", async () => {
    const copy = await loadRuntimeCopy("second-bundle");
    const handle = mountMap({ cid: "bundled", spec: FIRST, boot: false });
    copy.runtime.boot(handle.cid);

    assert.equal(created.length, 1);
    assert.equal(copy.maplibre.trustedTypesPolicy, maplibre.trustedTypesPolicy);
    assert.deepEqual(logged.warnings, []);
    copy.runtime.destroy(handle.cid);
  });

  test("a policy the browser refuses to create is warned about, and MapLibre goes on without one", async () => {
    const copy = await loadRuntimeCopy("refused");
    const factory = globalThis.trustedTypes;
    globalThis.trustedTypes = trustedTypesFactory({
      refuse: 'Policy "maps" disallowed.',
    });

    try {
      const handle = mountMap({
        cid: "refused",
        spec: { ...FIRST, trustedTypesPolicy: "maps" },
        boot: false,
      });
      copy.runtime.boot(handle.cid);

      assert.equal(copy.maplibre.trustedTypesPolicy, undefined);
      assert.equal(logged.warnings.length, 1);
      assert.match(logged.warnings[0], /the map "refused" asks for the Trusted Types policy "maps"/);
      assert.match(logged.warnings[0], /Policy "maps" disallowed/);
      assert.equal(copy.maplibre.maps.length, 1);
      copy.runtime.destroy(handle.cid);
    } finally {
      globalThis.trustedTypes = factory;
    }
  });
});
