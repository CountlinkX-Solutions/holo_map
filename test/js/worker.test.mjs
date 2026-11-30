// Unit tests for how lib/holo_map/js/runtime.mjs points MapLibre at its worker
// when a map names the worker URL.
//
// MapLibre keeps one worker URL for the whole page, and runtime.mjs sets it
// once, for the first map that boots. Each test file runs in a process of its
// own, so this file is a page on which every map names its worker URL, and its
// tests run in order on that one page. runtime.test.mjs covers the default.

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { logged, maplibre, mountMap, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";

afterEach(() => {
  unmountAll();
  logged.warnings.length = 0;
  assert.deepEqual(logged.errors.splice(0), [], "the runtime logged errors");
});

describe("a worker URL the map names", () => {
  test("is given to MapLibre as it is, and kept out of the map's options", () => {
    const { map, container } = mountMap({
      spec: { style: STYLE, workerUrl: "/static/js/maplibre-gl-worker.mjs" },
    });

    assert.equal(maplibre.workerUrl, "/static/js/maplibre-gl-worker.mjs");
    assert.deepEqual(map.options, { style: STYLE, container });
  });
});
