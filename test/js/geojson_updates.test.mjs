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

  // From data it holds by id, as from data that lacks them.
  test("sets data with a shared id whole after data it could diff, warning once", async () => {
    const handle = fleetMap();
    const shared = collection(vehicle(1, [0, 0]), vehicle(2, [1, 1]), vehicle(2, [5, 5]));

    await render(handle, shared);

    assert.deepEqual(handle.map.callsTo("setData"), [["fleet", shared]]);
    assert.deepEqual(handle.map.callsTo("updateData"), []);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /without an id or with an id another feature has/);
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

// HoloMap.API.update_geojson/3 sends ["fleet", diff], diff as MapLibre's
// updateData takes it.
describe("HoloMap.API.update_geojson/3", () => {
  const MOVE_TWO = { update: [{ id: 2, newGeometry: { type: "Point", coordinates: [5, 5] } }] };
  const ADD_FOUR = { add: [vehicle(4, [3, 3])] };

  // FLEET with vehicle 2 at [5, 5] and vehicle 4 added: what the source holds
  // once MOVE_TWO and ADD_FOUR have landed.
  const CHANGED = collection(vehicle(1, [0, 0]), vehicle(2, [5, 5]), vehicle(3, [2, 2]), vehicle(4, [3, 3]));

  async function update(handle, diff) {
    invoke(handle.cid, "updateGeoJSON", ["fleet", diff]);
    await settle();
  }

  test("hands the diff to updateData, leaving the declared data alone", async () => {
    const handle = fleetMap({ incremental: false });

    await update(handle, MOVE_TWO);
    await update(handle, ADD_FOUR);
    handle.map.getSource("fleet").applyUpdates();

    assert.deepEqual(handle.map.callsTo("updateData"), [
      ["fleet", MOVE_TWO],
      ["fleet", ADD_FOUR],
    ]);
    assert.deepEqual(handle.map.callsTo("setData"), []);
    assert.deepEqual(dataOf(handle.map), CHANGED);
    assert.deepEqual(logged.warnings, []);
  });

  test("knows a feature by the property promote_id names", async () => {
    const tagged = (vid, coordinates) => ({
      type: "Feature",
      properties: { vid },
      geometry: { type: "Point", coordinates },
    });
    const handle = fleetMap({ data: collection(tagged("a", [0, 0])), promoteId: "vid" });
    const diff = { add: [tagged("b", [1, 1])], remove: ["a"] };

    await update(handle, diff);

    assert.deepEqual(handle.map.callsTo("updateData"), [["fleet", diff]]);
    assert.deepEqual(logged.warnings, []);
  });

  test("waits for the style, as the other calls do", async () => {
    const handle = mountMap({ defs: [fleetSource(), DOTS] });

    await update(handle, MOVE_TWO);

    assert.deepEqual(handle.map.callsTo("updateData"), []);

    handle.map.loadStyle();
    await settle();

    assert.deepEqual(handle.map.callsTo("updateData"), [["fleet", MOVE_TWO]]);
  });

  // The declared data wins: the diff goes from what the source holds,
  // the call's changes included, to the new data.
  test("gives way to the next data change, which an incremental source sends as a diff from what it holds", async () => {
    const handle = fleetMap();
    const declared = collection(vehicle(1, [0, 0]), vehicle(2, [1, 1]), vehicle(3, [7, 7]));

    await update(handle, MOVE_TWO);
    await update(handle, ADD_FOUR);
    handle.map.calls.length = 0;
    await render(handle, declared);

    assert.deepEqual(handle.map.callsTo("updateData"), [
      [
        "fleet",
        {
          remove: [4],
          update: [
            { id: 2, newGeometry: { type: "Point", coordinates: [1, 1] } },
            { id: 3, newGeometry: { type: "Point", coordinates: [7, 7] } },
          ],
        },
      ],
    ]);

    handle.map.getSource("fleet").applyUpdates();

    assert.deepEqual(dataOf(handle.map), declared);

    // From there on, the declared data is what the source holds.
    handle.map.calls.length = 0;
    await render(handle, FLEET);

    assert.deepEqual(handle.map.callsTo("updateData"), [
      ["fleet", { update: [{ id: 3, newGeometry: { type: "Point", coordinates: [2, 2] } }] }],
    ]);
  });

  test("gives way to the next data change, which a source without incremental sets whole", async () => {
    const handle = fleetMap({ incremental: false });
    const declared = collection(vehicle(1, [0, 0]));

    await update(handle, ADD_FOUR);
    await render(handle, declared, { incremental: false });
    handle.map.getSource("fleet").applyUpdates();

    assert.deepEqual(handle.map.callsTo("setData"), [["fleet", declared]]);
    assert.deepEqual(dataOf(handle.map), declared);

    // A style built from scratch adds the declared data.
    handle.map.calls.length = 0;
    invoke(handle.cid, "setStyle", [DARK, { diff: false }]);
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.callsTo("addSource"), [["fleet", { type: "geojson", data: declared }]]);
  });

  test("keeps the change through a render that leaves the data, and a source rebuilt for another prop", async () => {
    const handle = fleetMap();

    await update(handle, MOVE_TWO);
    await update(handle, ADD_FOUR);
    handle.map.getSource("fleet").applyUpdates();
    handle.map.calls.length = 0;

    await render(handle, FLEET, { cluster: true });

    assert.deepEqual(sequence(handle.map, ["setData", "updateData", ...REBUILD]), []);
    assert.deepEqual(dataOf(handle.map), CHANGED);

    await render(handle, FLEET, { cluster: true, buffer: 64 });

    assert.deepEqual(sequence(handle.map, REBUILD), [
      ["removeLayer", "dots"],
      ["removeSource", "fleet"],
      ["addSource", "fleet"],
      ["addLayer", "dots"],
    ]);
    assert.deepEqual(dataOf(handle.map), CHANGED);
  });

  test("keeps the change through a style MapLibre diffs and one built from scratch", async () => {
    const handle = fleetMap();
    const source = handle.map.getSource("fleet");

    await update(handle, MOVE_TWO);
    await update(handle, ADD_FOUR);
    invoke(handle.cid, "setStyle", [DARK, { diff: true }]);
    handle.map.loadStyle(BASEMAP);
    await settle();
    source.applyUpdates();

    assert.equal(handle.map.getSource("fleet"), source);
    assert.deepEqual(dataOf(handle.map), CHANGED);

    handle.map.calls.length = 0;
    invoke(handle.cid, "setStyle", [DARK, { diff: false }]);
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.callsTo("addSource"), [["fleet", { type: "geojson", data: CHANGED }]]);
    assert.deepEqual(dataOf(handle.map), CHANGED);
  });

  // What the runtime keeps of the call is what MapLibre's source holds:
  // the geometry and the properties each update sets or takes away.
  test("keeps the properties an update sets and takes away, for the source added again and the next diff", async () => {
    const handle = fleetMap();
    const restyled = collection(
      vehicle(1, [0, 0], { speed: 4 }),
      vehicle(2, [5, 5], { name: "vehicle 2", speed: 9 }),
      vehicle(3, [2, 2], {}),
    );

    await update(handle, {
      update: [
        { id: 1, removeAllProperties: true, addOrUpdateProperties: [{ key: "speed", value: 4 }] },
        {
          id: 2,
          newGeometry: { type: "Point", coordinates: [5, 5] },
          addOrUpdateProperties: [{ key: "speed", value: 9 }],
        },
        { id: 3, removeProperties: ["name"] },
      ],
    });
    handle.map.calls.length = 0;
    invoke(handle.cid, "setStyle", [DARK, { diff: false }]);
    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.deepEqual(handle.map.callsTo("addSource"), [["fleet", { type: "geojson", data: restyled }]]);

    handle.map.calls.length = 0;
    await render(handle, collection(vehicle(1, [0, 0]), vehicle(2, [1, 1]), vehicle(3, [7, 7])));

    assert.deepEqual(handle.map.callsTo("updateData"), [
      [
        "fleet",
        {
          update: [
            {
              id: 1,
              removeProperties: ["speed"],
              addOrUpdateProperties: [{ key: "name", value: "vehicle 1" }],
            },
            {
              id: 2,
              newGeometry: { type: "Point", coordinates: [1, 1] },
              removeProperties: ["speed"],
            },
            {
              id: 3,
              newGeometry: { type: "Point", coordinates: [7, 7] },
              addOrUpdateProperties: [{ key: "name", value: "vehicle 3" }],
            },
          ],
        },
      ],
    ]);
  });

  // A call made while the style changes, or while the context is lost, waits
  // with the render that follows it, and runs first: the source then still
  // holds the data it had, which the call changes. The render's data wins.
  test("changes what the source holds when it waits with a render that follows, which then wins", async () => {
    const declared = collection(...FLEET.features, vehicle(4, [3, 3]));
    const interruptions = [
      [
        (handle) => invoke(handle.cid, "setStyle", [DARK, { diff: true }]),
        (handle) => handle.map.loadStyle(BASEMAP),
      ],
      [
        (handle) => handle.map.loseContext(),
        (handle) => {
          handle.map.restoreContext();
          handle.map.loadStyle();
        },
      ],
    ];

    for (const [interrupt, resume] of interruptions) {
      const handle = fleetMap();
      const source = handle.map.getSource("fleet");

      interrupt(handle);
      invoke(handle.cid, "updateGeoJSON", ["fleet", MOVE_TWO]);
      await render(handle, declared);
      resume(handle);
      await settle();
      handle.map.getSource("fleet").applyUpdates();
      source.applyUpdates();

      assert.deepEqual(dataOf(handle.map), declared);
      unmountAll();
    }
  });

  test("sets the change again on a source MapLibre builds again from a snapshot taken with it in flight", async () => {
    const handle = fleetMap();

    await update(handle, MOVE_TWO);
    await update(handle, ADD_FOUR);
    handle.map.calls.length = 0;
    handle.map.loseContext();
    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();

    assert.deepEqual(handle.map.callsTo("setData"), [["fleet", CHANGED]]);
    assert.deepEqual(dataOf(handle.map), CHANGED);
  });

  test("changes nothing, with a warning, where MapLibre could not apply the diff", async () => {
    const unnamed = collection(vehicle(1, [0, 0]), anonymous([1, 1]));
    const cases = [
      [{}, "lake", MOVE_TWO, /has no HoloMap.Source.GeoJSON "lake"/],
      [{ data: "https://tiles.test/fleet.geojson" }, "fleet", MOVE_TWO, /not a FeatureCollection given inline/],
      [{ generateId: true }, "fleet", MOVE_TWO, /generate_id/],
      [{ data: unnamed }, "fleet", MOVE_TWO, /without an id or with an id another feature has/],
      [{}, "fleet", { add: [anonymous([4, 4])] }, /adds a feature without an id/],
      [{}, "fleet", { remove: [null] }, /names a feature by something other than an id/],
    ];

    for (const [spec, id, diff, warning] of cases) {
      const handle = fleetMap(spec);

      invoke(handle.cid, "updateGeoJSON", [id, diff]);
      await settle();

      assert.deepEqual(handle.map.callsTo("updateData"), [], `${warning}`);
      assert.equal(logged.warnings.length, 1, `${warning}`);
      assert.match(logged.warnings[0], warning);
      assert.match(logged.warnings[0], /update_geojson\/3 changes nothing/);
      logged.warnings.length = 0;
    }
  });

  test("leaves a source the style took over to the style, with a warning", async () => {
    const handle = mountMap({ defs: [fleetSource(), DOTS] });
    handle.map.loadStyle({ sources: { fleet: { type: "geojson", data: FLEET } } });
    await settle();
    logged.warnings.length = 0;

    await update(handle, MOVE_TWO);

    assert.deepEqual(handle.map.callsTo("updateData"), []);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /has no HoloMap.Source.GeoJSON "fleet"/);
  });
});
