// Unit tests for a map on a page Hologram restores from its history snapshot,
// when the browser goes Back or Forward (issue #129), against the fake
// maplibre-gl and the test DOM (see support/).
//
// Hologram restores a page without running its components' `init`, so the
// boot action `init` puts in place never comes. HoloMap.Map's markup carries a
// script that dispatches the boot action instead. Hologram runs the script as
// the render of the restored page patches it in, and runs the action it
// dispatches in a task of its own (Hologram.dispatchAction schedules it with a
// timer), after the MutationObserver callbacks that patch set off. When the
// page left held a map in the same place, that patch has turned the left
// map's container into the restored map's, and the left map's own runtime
// removes it before the boot comes.
//
// The runtime needs nothing new for this: these tests pin the sequence the
// restore relies on.

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  dispatched,
  invoke,
  loadRuntimeCopy,
  logged,
  maplibre,
  mountMap,
  nextFrame,
  runtime,
  settle,
  unmountAll,
} from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";

const SOURCE = {
  kind: "source",
  key: "ports",
  spec: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
};

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

// Patches the page `handle`'s map is on into one holding the map `cid`, the way
// Hologram's patch does when the two maps sit in the same place: the same
// container and definitions element, under the next map's ids, the map
// definition the next map's, and the left map's other definitions replaced by
// the next map's `defs`.
function patchInto(handle, cid, defs = []) {
  const mapDef = handle.def("map", "map");
  const holder = mapDef.parentNode;

  holder.children.filter((element) => element !== mapDef).forEach((element) => element.remove());
  handle.container.id = `hm--${cid}`;
  holder.id = `hm--${cid}--defs`;
  mapDef.setAttribute("data-hm-map", cid);
  mapDef.setAttribute("data-hm-spec", JSON.stringify({ style: STYLE, zoom: 5 }));

  defs.forEach(({ kind, key, spec }) => {
    const element = document.createElement("div");
    element.setAttribute("data-hm", kind);
    element.setAttribute("data-hm-key", key);
    element.setAttribute("data-hm-map", cid);
    element.setAttribute("data-hm-spec", JSON.stringify(spec));
    holder.appendChild(element);
  });
}

// What MapLibre has set up on and in a container.
function setUp(container) {
  return {
    mapClass: container.classList.contains("maplibregl-map"),
    children: container.children.map((element) => element.className),
    scrollListeners: container.listeners.filter(({ name }) => name === "scroll").length,
  };
}

const ONE_MAP = {
  mapClass: true,
  children: ["maplibregl-canvas-container maplibregl-interactive", "maplibregl-control-container"],
  scrollListeners: 1,
};

describe("a map booted on a restored page", () => {
  test("is built on the container the left page's map was on, once that map is removed", async () => {
    const left = mountMap({ cid: "harbour", defs: [SOURCE] });
    const leftMap = left.map;
    leftMap.loadStyle();

    // The render that patches the restored page in, then its observers.
    patchInto(left, "fleet", [SOURCE]);
    await settle();

    assert.ok(leftMap.removed);
    assert.equal(runtime.instance("harbour"), null);

    // The boot the restored markup's script dispatched.
    runtime.boot("fleet");
    const restored = left.map;
    restored.loadStyle();

    assert.notEqual(restored, leftMap);
    assert.deepEqual(setUp(left.container), ONE_MAP);
    assert.deepEqual(window.HoloMap.cids(), ["fleet"]);
    assert.equal(restored.options.zoom, 5);
    assert.deepEqual(Array.from(restored.sources.keys()), ["ports"]);

    // HoloMap.API reaches it, and leaving the restored page tears it down.
    invoke("fleet", "jumpTo", [{ zoom: 7 }]);
    assert.deepEqual(restored.callsTo("jumpTo"), [[{ zoom: 7 }, {}]]);

    left.wrapper.remove();
    await settle();

    assert.ok(restored.removed);
    assert.deepEqual(window.HoloMap.cids(), []);
  });

  // Each Hologram page bundle carries a copy of the runtime, and the copy
  // HoloMap.Runtime calls is the one whose bundle loaded last. A page restored
  // in a document that had not loaded its bundle loads it, and that copy
  // boots the map where another copy's map was.
  test("is built where a map of another copy of the runtime was, once that copy removed it", async () => {
    const other = await loadRuntimeCopy("left-page");
    const left = mountMap({ cid: "quay", defs: [SOURCE], boot: false });

    other.runtime.boot("quay");
    const leftMap = other.maplibre.maps.at(-1);
    leftMap.loadStyle();

    patchInto(left, "pier");
    await settle();

    assert.ok(leftMap.removed);
    assert.equal(other.runtime.instance("quay"), null);

    runtime.boot("pier");
    const restored = left.map;

    assert.deepEqual(setUp(left.container), ONE_MAP);
    assert.equal(runtime.instance("pier"), restored);
  });
});

describe("a map both its init and its markup's script boot", () => {
  // On a first load and on a navigation, both run: the boot action `init`
  // puts in place and the one the script dispatches.
  test("is built once, whichever boot comes first", () => {
    const handle = mountMap({ boot: false });
    const before = maplibre.maps.length;

    handle.boot();
    handle.boot();

    assert.equal(maplibre.maps.length - before, 1);
    assert.deepEqual(setUp(handle.container), ONE_MAP);
  });

  test("is built once when both boots wait for its container", () => {
    const before = maplibre.maps.length;

    runtime.boot("anchorage");
    runtime.boot("anchorage");
    nextFrame();

    const handle = mountMap({ cid: "anchorage", boot: false });
    nextFrame();
    nextFrame();

    assert.equal(maplibre.maps.length - before, 1);
    assert.deepEqual(setUp(handle.container), ONE_MAP);
  });
});
