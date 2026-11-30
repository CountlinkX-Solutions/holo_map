// Unit tests for how lib/holo_map/js/runtime.mjs points MapLibre at its worker
// when a map names the worker URL.
//
// MapLibre keeps one worker URL for the whole page, and runtime.mjs sets it
// once, for the first map that boots. Each test file runs in a process of its
// own, so this file is a page on which the first map names its worker URL, and
// its tests run in order on that one page. runtime.test.mjs covers the default.

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { logged, maplibre, mountMap, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";

// The worker URL the first map names, and so the page's.
const PAGE_WORKER = "/static/js/maplibre-gl-worker.mjs";
const OTHER_WORKER = "/other/maplibre-gl-worker.mjs";

afterEach(() => {
  unmountAll();
  logged.warnings.length = 0;
  assert.deepEqual(logged.errors.splice(0), [], "the runtime logged errors");
});

describe("a worker URL the map names", () => {
  test("is given to MapLibre as it is, and kept out of the map's options", () => {
    const { map, container } = mountMap({ spec: { style: STYLE, workerUrl: PAGE_WORKER } });

    assert.equal(maplibre.workerUrl, PAGE_WORKER);
    assert.deepEqual(map.options, { style: STYLE, container });
  });

  test("stays the page's when a later map asks for another, with one warning per other URL", () => {
    const warning = (cid, url) =>
      `[HoloMap] the map "${cid}" asks for the worker URL "${url}", but MapLibre keeps one ` +
      `worker URL per page and this page uses "${PAGE_WORKER}", so the map runs on that ` +
      `worker. Give every map on the page the same worker_url.`;

    mountMap({ cid: "same", spec: { style: STYLE, workerUrl: PAGE_WORKER } });
    mountMap({ cid: "other", spec: { style: STYLE, workerUrl: OTHER_WORKER } });
    mountMap({ cid: "again", spec: { style: STYLE, workerUrl: OTHER_WORKER } });
    mountMap({ cid: "default", spec: { style: STYLE } });

    assert.equal(maplibre.workerUrl, PAGE_WORKER);
    assert.deepEqual(logged.warnings, [
      warning("other", OTHER_WORKER),
      warning("default", "/assets/maplibre-gl-worker.mjs?v=6.19.0"),
    ]);
  });
});
