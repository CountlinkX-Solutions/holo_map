// Unit tests for window.HoloMap.registry in lib/holo_map/js/runtime.mjs: the
// queue a page fills before the runtime loads, the `register` functions the
// callbacks are handed, and protocols reaching MapLibre, against the fake
// maplibre-gl (see support/).
//
// The page's queue has to exist before the runtime is imported, so the
// harness, which imports it, is imported here once the queue is in place.

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

const queuedLoad = async () => ({ data: new ArrayBuffer(8) });
const seen = [];

globalThis.HoloMap = {
  registry: [
    (register) => {
      seen.push(register);
      register.protocol("queued", queuedLoad);
    },
  ],
};

const { loadRuntimeCopy, logged, maplibre } = await import("./support/harness.mjs");

afterEach(() => {
  logged.warnings.length = 0;
  logged.errors.length = 0;
});

// Runs `callback` through the registry, as a page does once the runtime is
// there.
const register = (callback) => window.HoloMap.registry.push(callback);

describe("window.HoloMap.registry", () => {
  test("runs the callbacks queued before the runtime loaded, handing each the register functions", () => {
    assert.equal(seen.length, 1);
    assert.deepEqual(Object.keys(seen[0]).sort(), ["control", "function", "layer", "protocol"]);
    assert.ok(Object.values(seen[0]).every((each) => typeof each === "function"));
    assert.equal(maplibre.getProtocol("queued://tiles/1/2/3"), queuedLoad);
  });

  // A page's script makes window.HoloMap to queue its registrations, so code
  // that waits for window.HoloMap.map must find it there once the runtime
  // has loaded, before any map boots.
  test("puts the rest of the global API next to the registry as the runtime loads", () => {
    assert.equal(typeof window.HoloMap.map, "function");
    assert.equal(typeof window.HoloMap.cids, "function");
    assert.equal(typeof window.HoloMap.destroy, "function");
    assert.deepEqual(window.HoloMap.cids(), []);
    assert.equal(window.HoloMap.map("not-booted"), null);
  });

  test("runs a callback pushed once the runtime has loaded at once", () => {
    let ran = 0;

    assert.ok(!Array.isArray(window.HoloMap.registry));
    register(() => {
      ran += 1;
    });

    assert.equal(ran, 1);
  });

  test("adds a protocol to MapLibre as it is registered", () => {
    const load = async () => ({ data: {} });

    register((r) => r.protocol("cached", load));

    assert.equal(maplibre.getProtocol("cached://tiles/1/2/3"), load);
  });

  test("ignores a registration without a name or a function, with a warning", () => {
    register((r) => {
      r.layer("", () => ({}));
      r.function("signed", "not a function");
      r.protocol(undefined, async () => ({}));
    });

    assert.equal(logged.warnings.length, 3);
    assert.match(logged.warnings[0], /register\.layer\(\) takes a name and a function/);
    assert.match(logged.warnings[1], /register\.function\(\) takes a name and a function/);
    assert.equal(maplibre.getProtocol("undefined://x"), undefined);
  });

  test("ignores something pushed that is not a function, with a warning", () => {
    register("buildings");

    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /window\.HoloMap\.registry\.push\(\) takes functions/);
  });

  test("logs a callback that throws, and still runs the others", () => {
    let ran = false;

    window.HoloMap.registry.push(
      () => {
        throw new Error("boom");
      },
      () => {
        ran = true;
      },
    );

    assert.ok(ran);
    assert.equal(logged.errors.length, 1);
    assert.match(logged.errors[0], /a registration callback threw/);
    assert.match(logged.errors[0], /boom/);
  });

  test("replaces a name registered again, warning once for it", () => {
    const first = async () => ({ data: 1 });
    const second = async () => ({ data: 2 });
    const third = async () => ({ data: 3 });

    register((r) => r.protocol("twice", first));
    register((r) => r.protocol("twice", first));
    assert.deepEqual(logged.warnings, []);

    register((r) => r.protocol("twice", second));
    register((r) => r.protocol("twice", third));

    assert.equal(maplibre.getProtocol("twice://a"), third);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /register\.protocol\("twice"\) replaces/);
  });

  // Hologram builds one bundle per page, and each carries its own copy of the
  // runtime and of MapLibre, whose protocols are its own (see the fake's
  // protocols).
  test("is joined by a copy of the runtime another page bundle carries, which adds every protocol to its MapLibre", async () => {
    const before = async () => ({ data: "before" });
    register((r) => r.protocol("before-copy", before));
    const registry = window.HoloMap.registry;

    const copy = await loadRuntimeCopy("second-page");

    assert.equal(window.HoloMap.registry, registry);
    assert.equal(copy.maplibre.getProtocol("queued://a"), queuedLoad);
    assert.equal(copy.maplibre.getProtocol("before-copy://a"), before);

    const after = async () => ({ data: "after" });
    register((r) => r.protocol("after-copy", after));

    assert.equal(maplibre.getProtocol("after-copy://a"), after);
    assert.equal(copy.maplibre.getProtocol("after-copy://a"), after);
  });
});
