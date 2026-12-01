// Unit tests for GeoJSON data applied as a diff, in lib/holo_map/js/runtime.mjs:
// HoloMap.Source.GeoJSON's `incremental`, which hands MapLibre's updateData
// the features that changed, and what the source holds through a style
// change, a style built from scratch and a lost WebGL context, against the
// fake maplibre-gl (see the fake's GeoJSON updateData in maplibre.test.mjs).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { invoke, logged, mountMap, settle, unmountAll } from "./support/harness.mjs";

const DARK = "https://tiles.test/dark.json";
const BASEMAP = { layers: [{ id: "background", type: "background" }] };

const vehicle = (id, coordinates, properties = { name: `vehicle ${id}` }) => ({
  type: "Feature",
  id,
  properties,
  geometry: { type: "Point", coordinates },
});

const collection = (...features) => ({ type: "FeatureCollection", features });

// A vehicle whose feature has no id.
const anonymous = (coordinates) => {
  const { id: _id, ...feature } = vehicle(0, coordinates);
  return feature;
};

const FLEET = collection(vehicle(1, [0, 0]), vehicle(2, [1, 1]), vehicle(3, [2, 2]));

const fleetSource = (spec = {}) => ({
  kind: "source",
  key: "fleet",
  spec: { type: "geojson", data: FLEET, incremental: true, ...spec },
});

const DOTS = { kind: "layer", key: "dots", spec: { type: "circle", source: "fleet" } };

const REBUILD = ["removeLayer", "removeSource", "addSource", "addLayer"];

// A map with the fleet source, `spec` over its incremental one, and a layer
// on it, its style loaded and its call log cleared.
function fleetMap(spec = {}, extra = []) {
  const handle = mountMap({ defs: [fleetSource(spec), DOTS, ...extra] });
  handle.map.loadStyle();
  handle.map.calls.length = 0;
  return handle;
}

// Renders the fleet source again with `data`, `spec` over the rest, and lets
// the runtime reconcile it.
async function render(handle, data, spec = {}) {
  handle.setSpec("fleet", { ...fleetSource(spec).spec, data }, "source");
  await settle();
}

// The calls among `names`, as [name, id] pairs, in the order they were made.
function sequence(map, names) {
  return map.calls
    .filter(([name]) => names.includes(name))
    .map(([name, target]) => [name, typeof target === "string" ? target : target.id]);
}

const dataOf = (map) => map.getStyle().sources.fleet.data;

afterEach(() => {
  unmountAll();
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

describe("an incremental GeoJSON source", () => {
  test("hands a changed feature to updateData, not setData, leaving the source and its layer", async () => {
    const handle = fleetMap();
    const source = handle.map.getSource("fleet");
    const moved = { type: "Point", coordinates: [5, 5] };

    await render(handle, collection(vehicle(1, [0, 0]), vehicle(2, [5, 5]), vehicle(3, [2, 2])));

    assert.deepEqual(handle.map.callsTo("updateData"), [
      ["fleet", { update: [{ id: 2, newGeometry: moved }] }],
    ]);
    assert.deepEqual(handle.map.callsTo("setData"), []);
    assert.deepEqual(sequence(handle.map, REBUILD), []);
    assert.equal(handle.map.getSource("fleet"), source);

    source.applyUpdates();

    assert.deepEqual(dataOf(handle.map).features[1], vehicle(2, [5, 5]));
  });

  test("sends the features removed, added and changed as one diff", async () => {
    const handle = fleetMap();
    const fourth = vehicle(4, [3, 3]);

    await render(
      handle,
      collection(vehicle(2, [1, 1], { name: "vehicle 2", speed: 7 }), vehicle(3, [2, 2], {}), fourth),
    );

    assert.deepEqual(handle.map.callsTo("updateData"), [
      [
        "fleet",
        {
          remove: [1],
          add: [fourth],
          update: [
            { id: 2, addOrUpdateProperties: [{ key: "speed", value: 7 }] },
            { id: 3, removeProperties: ["name"] },
          ],
        },
      ],
    ]);

    handle.map.getSource("fleet").applyUpdates();

    assert.deepEqual(dataOf(handle.map), {
      type: "FeatureCollection",
      features: [vehicle(2, [1, 1], { name: "vehicle 2", speed: 7 }), vehicle(3, [2, 2], {}), fourth],
    });
  });

  // updateData changes a feature's geometry and properties, and an added
  // feature replaces the one with its id; a geometry taken away has no
  // update (applySourceDiff skips a newGeometry that is null).
  test("replaces a feature whose other members change or whose geometry goes", async () => {
    const handle = fleetMap();
    const boxed = { ...vehicle(1, [0, 0]), bbox: [0, 0, 0, 0] };
    const placeless = { ...vehicle(2, [1, 1]), geometry: null };
    const nameless = { ...vehicle(3, [2, 2]), properties: null };

    await render(handle, collection(boxed, placeless, nameless));

    assert.deepEqual(handle.map.callsTo("updateData"), [
      ["fleet", { add: [boxed, placeless, nameless] }],
    ]);
  });

  test("sends nothing when no feature changed", async () => {
    const handle = fleetMap();

    await render(handle, { ...FLEET, bbox: [0, 0, 2, 2] });
    const reordered = { ...vehicle(1, [0, 0]), geometry: { coordinates: [0, 0], type: "Point" } };

    await render(handle, { ...FLEET, features: [reordered, ...FLEET.features.slice(1)] });

    assert.deepEqual(handle.map.callsTo("updateData"), []);
    assert.deepEqual(handle.map.callsTo("setData"), []);
  });

  test("knows a feature by the property promote_id names", async () => {
    const tagged = (vid, coordinates) => ({
      type: "Feature",
      properties: { vid },
      geometry: { type: "Point", coordinates },
    });
    const handle = fleetMap({ data: collection(tagged("a", [0, 0])), promoteId: "vid" });

    await render(handle, collection(tagged("a", [1, 1]), tagged("b", [2, 2])), { promoteId: "vid" });

    assert.deepEqual(handle.map.callsTo("updateData"), [
      [
        "fleet",
        {
          add: [tagged("b", [2, 2])],
          update: [{ id: "a", newGeometry: { type: "Point", coordinates: [1, 1] } }],
        },
      ],
    ]);
  });

  test("diffs from the data it holds when it was rendered with features that lack ids", async () => {
    const handle = fleetMap({ data: collection(anonymous([0, 0])) });

    await render(handle, FLEET);
    await render(handle, collection(vehicle(1, [0, 0]), vehicle(2, [1, 1])));

    assert.deepEqual(handle.map.callsTo("setData"), [["fleet", FLEET]]);
    assert.deepEqual(handle.map.callsTo("updateData"), [["fleet", { remove: [3] }]]);
    assert.deepEqual(logged.warnings, []);
  });

  test("sets data whose features lack ids or share one whole, warning once", async () => {
    const handle = fleetMap();
    const unnamed = collection(vehicle(1, [0, 0]), anonymous([1, 1]));
    const shared = collection(vehicle(1, [0, 0]), vehicle(1, [1, 1]));

    await render(handle, unnamed);
    await render(handle, shared);

    assert.deepEqual(handle.map.callsTo("setData"), [
      ["fleet", unnamed],
      ["fleet", shared],
    ]);
    assert.deepEqual(handle.map.callsTo("updateData"), []);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /incremental GeoJSON source "fleet"/);
    assert.match(logged.warnings[0], /without an id or with an id another feature has/);
    assert.match(logged.warnings[0], /setData/);
  });

  // generateId numbers the features in the worker, so an id in the data
  // names no feature there.
  test("sets the data whole with generate_id, warning once", async () => {
    const handle = fleetMap({ generateId: true });

    await render(handle, collection(vehicle(1, [9, 9])), { generateId: true });
    await render(handle, collection(vehicle(1, [8, 8])), { generateId: true });

    assert.equal(handle.map.callsTo("setData").length, 2);
    assert.deepEqual(handle.map.callsTo("updateData"), []);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /generate_id/);
  });

  test("sets data that is not a FeatureCollection given inline whole, warning about none", async () => {
    const handle = fleetMap({ data: "https://tiles.test/fleet.geojson" });

    await render(handle, "https://tiles.test/fleet-2.geojson");
    await render(handle, FLEET);
    await render(handle, vehicle(1, [4, 4]));

    assert.deepEqual(handle.map.callsTo("setData"), [
      ["fleet", "https://tiles.test/fleet-2.geojson"],
      ["fleet", FLEET],
      ["fleet", vehicle(1, [4, 4])],
    ]);
    assert.deepEqual(handle.map.callsTo("updateData"), []);
    assert.deepEqual(logged.warnings, []);
  });

  test("hands MapLibre no incremental key, and changes nothing when it alone changes", async () => {
    const handle = mountMap({ defs: [fleetSource(), DOTS] });
    handle.map.loadStyle();

    assert.deepEqual(handle.map.callsTo("addSource"), [["fleet", { type: "geojson", data: FLEET }]]);

    handle.map.calls.length = 0;
    await render(handle, FLEET, { incremental: false });
    await render(handle, collection(vehicle(1, [9, 9])), { incremental: false });

    assert.deepEqual(sequence(handle.map, [...REBUILD, "updateData"]), []);
    assert.deepEqual(handle.map.callsTo("setData"), [["fleet", collection(vehicle(1, [9, 9]))]]);

    // A rebuilt source is added without it too.
    handle.map.calls.length = 0;
    await render(handle, FLEET, { buffer: 64 });

    assert.deepEqual(handle.map.callsTo("addSource"), [
      ["fleet", { type: "geojson", data: FLEET, buffer: 64 }],
    ]);
  });

  // setClusterOptions queues a refresh of the clusters, which a diff that
  // follows joins, so the worker applies the diff and then clusters again.
  test("re-clusters before sending the diff, when both change", async () => {
    const handle = fleetMap();

    await render(handle, collection(...FLEET.features.slice(1)), { cluster: true });

    assert.deepEqual(sequence(handle.map, ["setClusterOptions", "updateData", "setData"]), [
      ["setClusterOptions", "fleet"],
      ["updateData", "fleet"],
    ]);
  });
});

describe("an incremental GeoJSON source through a style change", () => {
  const MOVED = collection(vehicle(1, [0, 0]), vehicle(2, [5, 5]), vehicle(3, [2, 2]));

  // The diff carries the source over as serialize() reports it, which leaves
  // the source as it is, so a diff the worker has not applied yet still
  // lands on it.
  test("keeps the same source through a style MapLibre diffs, a diff in flight landing on it", async () => {
    const handle = fleetMap();
    const source = handle.map.getSource("fleet");

    await render(handle, MOVED);
    invoke(handle.cid, "setStyle", [DARK, { diff: true }]);
    handle.map.loadStyle(BASEMAP);
    await settle();
    source.applyUpdates();

    assert.equal(handle.map.getSource("fleet"), source);
    assert.deepEqual(dataOf(handle.map), MOVED);
    assert.deepEqual(handle.map.layerIds(), ["background", "dots"]);
  });

  test("adds the source again with the data it was last given, for a style built from scratch", async () => {
    const handle = fleetMap();

    await render(handle, MOVED);
    handle.map.calls.length = 0;
    invoke(handle.cid, "setStyle", [DARK, { diff: false }]);
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.callsTo("addSource"), [["fleet", { type: "geojson", data: MOVED }]]);
    assert.deepEqual(dataOf(handle.map), MOVED);
  });

  // MapLibre builds the style again from what serialize() reported when the
  // context was lost, which leaves out a diff its worker had not applied.
  test("sets the data again on a source MapLibre builds again from a snapshot taken with a diff in flight", async () => {
    const handle = fleetMap();

    await render(handle, MOVED);
    handle.map.calls.length = 0;
    handle.map.loseContext();
    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();

    assert.deepEqual(handle.map.callsTo("setData"), [["fleet", MOVED]]);
    assert.deepEqual(dataOf(handle.map), MOVED);
    assert.deepEqual(handle.map.layerIds(), ["dots"]);
  });

  test("leaves a source MapLibre builds again from a snapshot that holds its diffs as it is", async () => {
    const handle = fleetMap();

    await render(handle, MOVED);
    handle.map.getSource("fleet").applyUpdates();
    await settle();
    handle.map.calls.length = 0;
    handle.map.loseContext();
    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();

    assert.deepEqual(handle.map.callsTo("setData"), []);
    assert.deepEqual(dataOf(handle.map), MOVED);
  });
});
