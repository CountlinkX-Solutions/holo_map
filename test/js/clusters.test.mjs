// Unit tests for clusters in lib/holo_map/js/runtime.mjs: a layer's
// expand_cluster_on_click, which the runtime carries out with no round trip
// to Elixir.
//
// They run against the fake maplibre-gl and DOM in support/, as
// runtime.test.mjs does. The fake's GeoJSON source answers questions about
// its clusters from the index a test describes in its `clusters`.

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  dispatched,
  invoke,
  logged,
  mountMap,
  nextTask,
  runtime,
  settle,
  unmountAll,
} from "./support/harness.mjs";

const leaf = (id) => ({
  type: "Feature",
  id,
  properties: { name: `Stop ${id}` },
  geometry: { type: "Point", coordinates: [id, id] },
});

const LEAVES = Array.from({ length: 12 }, (_, index) => leaf(index + 1));

const STOPS = {
  kind: "source",
  key: "stops",
  spec: { type: "geojson", data: { type: "FeatureCollection", features: LEAVES }, cluster: true },
};

const EXPAND = { expand_cluster_on_click: true };
const PICKED = { click: { action: "picked", target: "page", params: {} } };

const clustersLayer = (events) => ({
  kind: "layer",
  key: "clusters",
  spec: { type: "circle", source: "stops", filter: ["has", "point_count"] },
  events,
});

// A cluster as a layer event carries it: what MapLibre read from the tile,
// with the source it was drawn from.
const clusterFeature = (clusterId, coordinates) => ({
  id: clusterId,
  source: "stops",
  properties: { cluster: true, cluster_id: clusterId, point_count: 12 },
  geometry: { type: "Point", coordinates },
});

// A map with the clustered stops drawn by the clusters layer, its style
// loaded, whose index holds cluster 4012, which breaks apart at zoom 7.
function clusteredMap(events = EXPAND, sourceSpec = STOPS.spec) {
  const handle = mountMap({ defs: [{ ...STOPS, spec: sourceSpec }, clustersLayer(events)] });
  handle.map.loadStyle();
  handle.map.getSource("stops").clusters = {
    4012: { zoom: 7, children: [LEAVES[0]], leaves: LEAVES },
  };
  handle.map.calls.length = 0;
  return handle;
}

// Clicks the map where `features` of the clusters layer are, and waits for
// the work the click starts to settle.
async function clickOn(handle, features) {
  handle.map.featuresUnderPointer = { clusters: features };
  await handle.map.getCanvasContainer().dispatchUserEvent({ type: "click" });
  await nextTask();
  await settle();
}

// Records, on each call to the source's getClusterExpansionZoom and the
// map's easeTo, how many actions had been dispatched by then.
function watchOrder(handle) {
  const order = [];
  const source = handle.map.getSource("stops");
  const ask = source.getClusterExpansionZoom;
  const ease = handle.map.easeTo.bind(handle.map);

  source.getClusterExpansionZoom = (clusterId) => {
    order.push(["getClusterExpansionZoom", dispatched.length]);
    return ask(clusterId);
  };
  handle.map.easeTo = (options, eventData) => {
    order.push(["easeTo", dispatched.length]);
    return ease(options, eventData);
  };

  return order;
}

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

describe("expand_cluster_on_click", () => {
  // A user's click moved the camera, so the move is reported to the map's
  // move events as any other is: the call carries no event data.
  test("eases to a clicked cluster's coordinates, at the zoom where it breaks apart", async () => {
    const handle = clusteredMap();

    await clickOn(handle, [clusterFeature(4012, [-70.1, 19.2])]);

    assert.deepEqual(handle.map.callsTo("easeTo"), [[{ center: [-70.1, 19.2], zoom: 7 }, {}]]);
    assert.deepEqual(logged.warnings, []);
  });

  test("does nothing for a clicked feature that is not a cluster", async () => {
    const handle = clusteredMap();
    const order = watchOrder(handle);

    await clickOn(handle, [leaf(3)]);

    assert.deepEqual(order, []);
    assert.deepEqual(logged.warnings, []);
  });

  // on_click hears the click as it would without the expansion, which starts
  // once the action has been dispatched.
  test("dispatches on_click first, then expands the cluster", async () => {
    const handle = clusteredMap({ ...PICKED, ...EXPAND });
    const order = watchOrder(handle);

    await clickOn(handle, [clusterFeature(4012, [-70.1, 19.2])]);

    assert.deepEqual(
      dispatched.map(([action, , params]) => [action, params.features[0].properties.cluster_id]),
      [["picked", 4012]],
    );
    assert.deepEqual(order, [
      ["getClusterExpansionZoom", 1],
      ["easeTo", 1],
    ]);
  });

  test("stops expanding once the layer no longer asks for it, and keeps its on_click", async () => {
    const handle = clusteredMap({ ...PICKED, ...EXPAND });
    handle.def("clusters", "layer").setAttribute("data-hm-events", JSON.stringify(PICKED));
    await settle();

    await clickOn(handle, [clusterFeature(4012, [-70.1, 19.2])]);

    assert.deepEqual(handle.map.callsTo("easeTo"), []);
    assert.deepEqual(
      dispatched.map(([action]) => action),
      ["picked"],
    );
    assert.equal(handle.map.listenerCount("click", "clusters"), 1);
  });

  test("starts expanding once a layer asks for it, and only once per click", async () => {
    const handle = clusteredMap({});
    handle.def("clusters", "layer").setAttribute("data-hm-events", JSON.stringify(EXPAND));
    await settle();
    handle.def("clusters", "layer").setAttribute("data-hm-events", JSON.stringify(EXPAND) + " ");
    await settle();

    await clickOn(handle, [clusterFeature(4012, [-70.1, 19.2])]);

    assert.equal(handle.map.callsTo("easeTo").length, 1);
  });

  // MapLibre answers null for a source that is not clustered.
  test("stays put, with a warning, when the source finds no expansion zoom", async () => {
    const handle = clusteredMap(EXPAND, { ...STOPS.spec, cluster: false });

    await clickOn(handle, [clusterFeature(4012, [-70.1, 19.2])]);

    assert.deepEqual(handle.map.callsTo("easeTo"), []);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /cluster 4012 of the source "stops"/);
    assert.match(logged.warnings[0], /no expansion zoom/);
  });

  test("stays put, with a warning, when the source refuses the question", async () => {
    const handle = clusteredMap();
    handle.map.getSource("stops").getClusterExpansionZoom = () =>
      Promise.reject(new Error("the worker is gone"));

    await clickOn(handle, [clusterFeature(4012, [-70.1, 19.2])]);

    assert.deepEqual(handle.map.callsTo("easeTo"), []);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /cluster 4012 of the source "stops"/);
    assert.match(logged.warnings[0], /the worker is gone/);
  });

  test("leaves alone a map torn down before the click's work runs", async () => {
    const handle = clusteredMap();
    const order = watchOrder(handle);
    handle.map.featuresUnderPointer = { clusters: [clusterFeature(4012, [-70.1, 19.2])] };

    await handle.map.getCanvasContainer().dispatchUserEvent({ type: "click" });
    runtime.destroy(handle.cid);
    await nextTask();
    await settle();

    assert.deepEqual(order, []);
  });

  test("leaves alone a map torn down before the expansion zoom arrives", async () => {
    const handle = clusteredMap();
    let answer;
    handle.map.getSource("stops").getClusterExpansionZoom = () =>
      new Promise((resolve) => {
        answer = resolve;
      });

    await clickOn(handle, [clusterFeature(4012, [-70.1, 19.2])]);
    assert.equal(typeof answer, "function", "the click asked for the expansion zoom");
    runtime.destroy(handle.cid);
    answer(7);
    await settle();

    assert.deepEqual(handle.map.callsTo("easeTo"), []);
    assert.deepEqual(logged.warnings, []);
  });
});

// HoloMap.API.expand_cluster/4 sends, through HoloMap.Runtime.call/3, the
// source id, the cluster id and the options of the move.
describe("expandCluster calls", () => {
  test("eases to a cluster's expansion zoom with the options of the move", async () => {
    const handle = clusteredMap({});

    invoke(handle.cid, "expandCluster", [
      "stops",
      4012,
      { center: [-70.1, 19.2], duration: 300, easing: "linear" },
    ]);
    await settle();

    const calls = handle.map.callsTo("easeTo");
    assert.equal(calls.length, 1);

    const [[options, eventData]] = calls;
    const { easing, ...camera } = options;

    assert.deepEqual(camera, { center: [-70.1, 19.2], duration: 300, zoom: 7 });
    assert.equal(easing(0.25), 0.25);
    assert.deepEqual(eventData, {});
  });

  test("zooms in about the current centre without a center", async () => {
    const handle = clusteredMap({});

    invoke(handle.cid, "expandCluster", ["stops", 4012, {}]);
    await settle();

    assert.deepEqual(handle.map.callsTo("easeTo"), [[{ zoom: 7 }, {}]]);
  });

  test("waits for the style to load, as any call does", async () => {
    const handle = mountMap({ defs: [STOPS, clustersLayer({})] });

    invoke(handle.cid, "expandCluster", ["stops", 4012, {}]);
    await settle();
    assert.deepEqual(handle.map.callsTo("easeTo"), []);

    // The call runs as the style loads, before a test could describe the
    // cluster, so the zoom is what the index decodes from the id.
    handle.map.loadStyle();
    await settle();
    const zoom = await handle.map.getSource("stops").getClusterExpansionZoom(4012);

    assert.deepEqual(handle.map.callsTo("easeTo"), [[{ zoom }, {}]]);
  });

  test("stays put, with a warning, for a source the map lacks or one that is not clustered", async () => {
    const handle = clusteredMap({}, { ...STOPS.spec, cluster: false });

    invoke(handle.cid, "expandCluster", ["missing", 4012, {}]);
    invoke(handle.cid, "expandCluster", ["stops", 4012, {}]);
    await settle();

    assert.deepEqual(handle.map.callsTo("easeTo"), []);
    assert.equal(logged.warnings.length, 2);
    assert.match(logged.warnings[0], /has no GeoJSON source to expand the cluster 4012 of/);
    assert.match(logged.warnings[0], /the source "missing"/);
    assert.match(logged.warnings[1], /found no expansion zoom for the cluster 4012/);
  });
});

const REPLY = { action: "answered", target: "page", params: {} };

// Sends a request to the stops source as HoloMap.Runtime.request/2 does.
function ask(cid, method, args, options = {}) {
  runtime.request(
    cid,
    JSON.stringify({
      method,
      args,
      reply: REPLY,
      source: "stops",
      limit: 100,
      geometry: true,
      ...options,
    }),
  );
}

// The params of each reply the runtime dispatched, in order.
function answers() {
  return dispatched.filter(([action]) => action === "answered").map(([, , params]) => params);
}

// A leaf as HoloMap's feature serialiser sends it, with the source asked.
function serialized(id) {
  return {
    id,
    source: "stops",
    source_layer: null,
    properties: { name: `Stop ${id}` },
    geometry: { type: "Point", coordinates: [id, id] },
  };
}

// Records the arguments each call to the source's `method` is given.
function watchSource(handle, method) {
  const calls = [];
  const source = handle.map.getSource("stops");
  const original = source[method];

  source[method] = (...args) => {
    calls.push(args);
    return original(...args);
  };

  return calls;
}

// HoloMap.API.get_cluster_leaves/4 and get_cluster_children/4 send these.
describe("cluster requests", () => {
  test("sends a page of a cluster's leaves through the feature serialiser", async () => {
    const handle = clusteredMap({});
    const calls = watchSource(handle, "getClusterLeaves");

    ask(handle.cid, "getClusterLeaves", [4012, 5, 0], { limit: 5 });
    await settle();

    assert.deepEqual(answers(), [{ result: [1, 2, 3, 4, 5].map(serialized), truncated: true }]);
    // One leaf more than the answer carries tells whether it left any out.
    assert.deepEqual(calls, [[4012, 6, 0]]);
  });

  test("pages through the leaves from the offset", async () => {
    const handle = clusteredMap({});
    const calls = watchSource(handle, "getClusterLeaves");

    ask(handle.cid, "getClusterLeaves", [4012, 5, 10], { limit: 5 });
    await settle();

    assert.deepEqual(answers(), [{ result: [11, 12].map(serialized), truncated: false }]);
    assert.deepEqual(calls, [[4012, 6, 10]]);
  });

  // HoloMap.API.request/4 can give getClusterLeaves a limit of its own.
  test("takes the request's limit in place of the limit argument, and an offset of 0 for none", async () => {
    const handle = clusteredMap({});
    const calls = watchSource(handle, "getClusterLeaves");

    ask(handle.cid, "getClusterLeaves", [4012, 2], { limit: 12 });
    ask(handle.cid, "getClusterLeaves", [4012, 2, -3], { limit: 11 });
    await settle();

    assert.deepEqual(answers(), [
      { result: LEAVES.map(({ id }) => serialized(id)), truncated: false },
      { result: LEAVES.slice(0, 11).map(({ id }) => serialized(id)), truncated: true },
    ]);
    assert.deepEqual(calls, [
      [4012, 13, 0],
      [4012, 12, 0],
    ]);
  });

  test("leaves the geometry out when asked", async () => {
    const handle = clusteredMap({});

    ask(handle.cid, "getClusterLeaves", [4012, 1, 0], { limit: 1, geometry: false });
    await settle();

    assert.deepEqual(answers(), [
      { result: [{ ...serialized(1), geometry: null }], truncated: true },
    ]);
  });

  test("sends a cluster's children, smaller clusters among them, as features", async () => {
    const handle = clusteredMap({});
    const child = clusterFeature(389, [6, 6]);
    handle.map.getSource("stops").clusters[4012].children = [LEAVES[0], child];

    ask(handle.cid, "getClusterChildren", [4012]);
    ask(handle.cid, "getClusterChildren", [4012], { limit: 1 });
    await settle();

    const cluster = {
      id: 389,
      source: "stops",
      source_layer: null,
      properties: { cluster: true, cluster_id: 389, point_count: 12 },
      geometry: { type: "Point", coordinates: [6, 6] },
    };

    assert.deepEqual(answers(), [
      { result: [serialized(1), cluster], truncated: false },
      { result: [serialized(1)], truncated: true },
    ]);
  });

  test("answers with an error for an id that names no cluster", async () => {
    const handle = clusteredMap({});

    ask(handle.cid, "getClusterLeaves", [7, 10, 0]);
    ask(handle.cid, "getClusterChildren", [7]);
    await settle();

    assert.deepEqual(answers(), [
      { error: { message: "No cluster with the specified id: 7" } },
      { error: { message: "No cluster with the specified id: 7" } },
    ]);
  });

  // MapLibre answers null for a source that is not clustered.
  test("answers with an error for a source that is not clustered", async () => {
    const handle = clusteredMap({}, { ...STOPS.spec, cluster: false });

    ask(handle.cid, "getClusterLeaves", [4012, 10, 0]);
    ask(handle.cid, "getClusterChildren", [4012]);
    await settle();

    assert.deepEqual(
      answers().map(({ error }) => error.message),
      ["getClusterLeaves", "getClusterChildren"].map(
        (method) => `the source "stops" is not clustered, so ${method}() found nothing`,
      ),
    );
  });

  test("answers a cluster's expansion zoom as the number it is", async () => {
    const handle = clusteredMap({});

    ask(handle.cid, "getClusterExpansionZoom", [4012]);
    await settle();

    assert.deepEqual(answers(), [{ result: 7 }]);
  });
});
