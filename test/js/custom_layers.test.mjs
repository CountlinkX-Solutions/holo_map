// Unit tests for HoloMap.Layer.Custom in lib/holo_map/js/runtime.mjs: a
// layer built by a factory registered with register.layer, placed among the
// other layers, kept through the three ways the style changes (a diff, a
// style built from scratch, and a WebGL context restored), updated or built
// again as its options change, and guarded against what the application's
// JavaScript throws, against the fake maplibre-gl (see support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  dispatched,
  invoke,
  logged,
  mountMap,
  settle,
  unmountAll,
} from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";
const NEXT = "https://tiles.test/next.json";
const BASEMAP = {
  layers: [
    { id: "background", type: "background" },
    { id: "labels", type: "background" },
  ],
};
const LAND = { layers: [{ id: "land", type: "background" }] };

const handler = (action) => ({ action, target: "page", params: {} });

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

let factories = 0;

// Registers a factory under a name of its own, for a custom layer that
// keeps what was called on it. `change` adjusts each object before it is
// handed over.
function registerLayer({ update = true, change = (layer) => layer } = {}) {
  factories += 1;
  const name = `layer-factory-${factories}`;
  const built = [];

  const factory = (options, context) => {
    const layer = {
      options,
      context,
      calls: [],
      onAdd(map, gl) {
        this.calls.push(["onAdd", map, gl]);
      },
      onRemove(map, gl) {
        this.calls.push(["onRemove", map, gl]);
      },
      render(gl) {
        this.calls.push(["render", gl]);
      },
    };

    if (update) {
      layer.update = function (next) {
        this.calls.push(["update", next]);
        this.options = next;
      };
    }

    built.push(layer);
    return change(layer);
  };

  window.HoloMap.registry.push((register) => register.layer(name, factory));
  return { name, built };
}

const customLayer = (id, factory, { options = { colour: "#f97316" }, beforeId } = {}) => ({
  kind: "layer",
  key: id,
  spec: { type: "custom", factory, options, ...(beforeId ? { beforeId } : {}) },
});

const background = (id, extra = {}) => ({
  kind: "layer",
  key: id,
  spec: { type: "background", ...extra },
});

async function mapWith(defs, events) {
  const handle = mountMap({ spec: { style: STYLE }, defs, events });
  handle.map.loadStyle(BASEMAP);
  await settle();
  return handle;
}

// Changes the map's style to `style`, which MapLibre diffs.
async function changeStyle(handle, style, url = NEXT) {
  handle.setSpec("map", { style: url });
  await settle();
  handle.map.loadStyle(style);
  await settle();
}

const callNames = (layer) => layer.calls.map(([call]) => call);
const glOf = (map) => map.getCanvas().getContext("webgl2");

const errorMessages = () =>
  dispatched.filter(([action]) => action === "map_error").map(([, , params]) => params.error.message);

describe("HoloMap.Layer.Custom", () => {
  test("adds the layer its factory builds once the style has loaded, in template order", async () => {
    const three = registerLayer();
    const handle = mountMap({
      spec: { style: STYLE },
      defs: [
        background("under"),
        customLayer("three", three.name, { options: { colour: "#f97316", heights: [1, 2] } }),
        background("over"),
      ],
    });

    assert.equal(three.built.length, 0);
    handle.map.loadStyle(BASEMAP);
    await settle();

    const map = handle.map;
    const [layer] = three.built;
    assert.deepEqual(map.getLayersOrder(), ["background", "labels", "under", "three", "over"]);
    assert.equal(map.getLayer("three").type, "custom");
    assert.deepEqual(layer.options, { colour: "#f97316", heights: [1, 2] });
    assert.deepEqual(layer.context, { map, cid: handle.cid, id: "three" });
    assert.deepEqual(layer.calls, [["onAdd", map, glOf(map)]]);

    map.renderFrame();
    assert.deepEqual(layer.calls.at(-1), ["render", glOf(map)]);
  });

  test("is the component's id and a custom layer to MapLibre, whatever the object says", async () => {
    const three = registerLayer({
      change: (layer) => Object.assign(layer, { id: "something-else", type: "fill" }),
    });
    const handle = await mapWith([customLayer("three", three.name)]);
    const implementation = handle.map.getLayer("three").implementation;

    assert.equal(handle.map.getLayer("something-else"), undefined);
    assert.equal(implementation.id, "three");
    assert.equal(implementation.type, "custom");
    assert.equal(implementation.render, implementation.render);
  });

  test("goes beneath the layer before_id names, and moves as before_id changes", async () => {
    const three = registerLayer();
    const handle = await mapWith([customLayer("three", three.name, { beforeId: "labels" })]);

    assert.deepEqual(handle.map.getLayersOrder(), ["background", "three", "labels"]);

    handle.setSpec("three", customLayer("three", three.name).spec, "layer");
    await settle();

    assert.deepEqual(handle.map.getLayersOrder(), ["background", "labels", "three"]);
    assert.deepEqual(callNames(three.built[0]), ["onAdd"]);
  });

  test("leaves the map with its component, MapLibre calling onRemove", async () => {
    const three = registerLayer();
    const handle = await mapWith([customLayer("three", three.name)]);

    handle.remove("three", "layer");
    await settle();

    assert.equal(handle.map.getLayer("three"), undefined);
    assert.deepEqual(three.built[0].calls.at(-1), ["onRemove", handle.map, glOf(handle.map)]);
  });

  test("hands an options change to update() and draws again, or builds an object without it again in its place", async () => {
    const updated = registerLayer();
    const rebuilt = registerLayer({ update: false });
    const handle = await mapWith([
      customLayer("updated", updated.name),
      customLayer("rebuilt", rebuilt.name),
      background("over"),
    ]);
    handle.map.calls.length = 0;

    handle.setSpec("updated", customLayer("updated", updated.name, { options: { colour: "red" } }).spec, "layer");
    handle.setSpec("rebuilt", customLayer("rebuilt", rebuilt.name, { options: { colour: "red" } }).spec, "layer");
    await settle();

    assert.equal(updated.built.length, 1);
    assert.deepEqual(updated.built[0].calls.at(-1), ["update", { colour: "red" }]);
    assert.deepEqual(handle.map.callsTo("triggerRepaint"), [[]]);

    assert.equal(rebuilt.built.length, 2);
    assert.deepEqual(callNames(rebuilt.built[0]), ["onAdd", "onRemove"]);
    assert.deepEqual(callNames(rebuilt.built[1]), ["onAdd"]);
    assert.deepEqual(rebuilt.built[1].options, { colour: "red" });
    assert.deepEqual(handle.map.getLayersOrder(), [
      "background",
      "labels",
      "updated",
      "rebuilt",
      "over",
    ]);
  });

  test("is built again in its place for another factory, and as it stops or starts being custom", async () => {
    const first = registerLayer();
    const second = registerLayer();
    const handle = await mapWith([customLayer("three", first.name), background("over")]);
    const order = ["background", "labels", "three", "over"];

    handle.setSpec("three", customLayer("three", second.name).spec, "layer");
    await settle();
    assert.deepEqual(callNames(first.built[0]), ["onAdd", "onRemove"]);
    assert.deepEqual(callNames(second.built[0]), ["onAdd"]);
    assert.deepEqual(handle.map.getLayersOrder(), order);

    handle.setSpec("three", { type: "background" }, "layer");
    await settle();
    assert.deepEqual(callNames(second.built[0]), ["onAdd", "onRemove"]);
    assert.equal(handle.map.getLayer("three").type, "background");
    assert.deepEqual(handle.map.getLayersOrder(), order);

    handle.setSpec("three", customLayer("three", first.name).spec, "layer");
    await settle();
    assert.equal(first.built.length, 2);
    assert.equal(handle.map.getLayer("three").type, "custom");
    assert.deepEqual(handle.map.getLayersOrder(), order);
  });

  // MapLibre's serialize() leaves custom layers out, so the diff neither
  // removes nor moves one: the layer stays where the diff's commands for the
  // other layers leave it (see the fake's custom layers), here beneath the
  // new style's.
  test("stays the same object through a style change MapLibre diffs, and goes back to its place", async () => {
    const three = registerLayer();
    const handle = await mapWith([customLayer("three", three.name), background("over")]);
    const layer = handle.map.getLayer("three");

    await changeStyle(handle, LAND);

    assert.deepEqual(handle.map.getLayersOrder(), ["land", "three", "over"]);
    assert.equal(handle.map.getLayer("three"), layer);
    assert.deepEqual(callNames(three.built[0]), ["onAdd"]);
    assert.deepEqual(logged.warnings, []);
  });

  test("keeps a layer whose before_id names it beneath it through a diff", async () => {
    const three = registerLayer();
    const handle = await mapWith([
      customLayer("three", three.name),
      background("over"),
      background("glow", { beforeId: "three" }),
    ]);
    assert.deepEqual(handle.map.getLayersOrder(), ["background", "labels", "glow", "three", "over"]);

    await changeStyle(handle, LAND);

    assert.deepEqual(handle.map.getLayersOrder(), ["land", "glow", "three", "over"]);
  });

  // A diff leaves a custom layer where it was, here where the page's script
  // moved it, just above the style's layer its before_id names. Putting it
  // back takes one move either way, and the one that moves is the runtime's.
  test("moves only its own layers to put one back beneath a style's layer after a diff", async () => {
    const three = registerLayer();
    const handle = await mapWith([
      customLayer("three", three.name, { beforeId: "labels" }),
      background("over"),
    ]);
    window.HoloMap.map(handle.cid).moveLayer("three", "over");
    assert.deepEqual(handle.map.getLayersOrder(), ["background", "labels", "three", "over"]);
    handle.map.calls.length = 0;

    await changeStyle(handle, { layers: [{ id: "land", type: "background" }, ...BASEMAP.layers] });

    assert.deepEqual(handle.map.getLayersOrder(), ["land", "background", "three", "labels", "over"]);
    assert.deepEqual(handle.map.callsTo("moveLayer"), [["three", "labels"]]);
  });

  // MapLibre drops the custom layers of a style it replaces without calling
  // their onRemove (_updateStyle in src/ui/map.ts), so the runtime does.
  test("calls onRemove for MapLibre on a style built from scratch, and adds the object again in its place", async () => {
    const three = registerLayer();
    const handle = await mapWith([customLayer("three", three.name), background("over")]);
    const gl = glOf(handle.map);

    invoke(handle.cid, "setStyle", [BASEMAP, { diff: false }]);
    await settle();

    assert.deepEqual(three.built[0].calls.at(-1), ["onRemove", handle.map, gl]);

    handle.map.loadStyle(BASEMAP);
    await settle();

    assert.equal(three.built.length, 1);
    assert.deepEqual(callNames(three.built[0]), ["onAdd", "onRemove", "onAdd"]);
    assert.deepEqual(handle.map.getLayersOrder(), ["background", "labels", "three", "over"]);
  });

  test("is added again in its place once a lost WebGL context is back, MapLibre having called onRemove", async () => {
    const three = registerLayer();
    const handle = await mapWith([customLayer("three", three.name), background("over")]);

    handle.map.loseContext();
    await settle();
    assert.deepEqual(callNames(three.built[0]), ["onAdd", "onRemove"]);
    assert.match(handle.map.warnings[0], /Custom layer with id 'three' cannot be restored/);

    handle.map.restoreContext();
    handle.map.loadStyle();
    await settle();

    assert.equal(three.built.length, 1);
    assert.deepEqual(callNames(three.built[0]), ["onAdd", "onRemove", "onAdd"]);
    assert.deepEqual(handle.map.getLayersOrder(), ["background", "labels", "three", "over"]);
  });

  test("leaves the map, with onRemove, for a new style whose layer has its id, and comes back once a style frees it", async () => {
    const three = registerLayer();
    const handle = await mapWith([customLayer("three", three.name)]);

    await changeStyle(handle, { layers: [{ id: "three", type: "background" }] });

    assert.equal(handle.map.getLayer("three").type, "background");
    assert.deepEqual(callNames(three.built[0]), ["onAdd", "onRemove"]);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /the new style already defines a layer called "three"/);

    await changeStyle(handle, LAND, "https://tiles.test/land.json");

    assert.equal(handle.map.getLayer("three").type, "custom");
    assert.deepEqual(callNames(three.built[0]), ["onAdd", "onRemove", "onAdd"]);
  });

  test("warns once while its factory is not registered, and is added in its place once it is", async () => {
    const handle = await mapWith([customLayer("three", "layer-later"), background("over")]);

    assert.equal(handle.map.getLayer("three"), undefined);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /custom layer "three".*names the factory "layer-later"/);
    assert.match(logged.warnings[0], /register\.layer/);

    const built = [];
    window.HoloMap.registry.push((register) =>
      register.layer("layer-later", (options) => {
        const layer = { options, render() {} };
        built.push(layer);
        return layer;
      }),
    );
    await settle();

    assert.equal(built.length, 1);
    assert.deepEqual(handle.map.getLayersOrder(), ["background", "labels", "three", "over"]);
  });

  test("reports a factory or onAdd that throws, the first error of each frame method, and an object MapLibre refuses", async () => {
    const noisy = registerLayer({
      change: (layer) =>
        Object.assign(layer, {
          render() {
            throw new Error("render failed");
          },
          prerender() {
            throw new Error("prerender failed");
          },
        }),
    });
    const badAdd = registerLayer({
      change: (layer) =>
        Object.assign(layer, {
          onAdd() {
            throw new Error("no shader");
          },
        }),
    });
    window.HoloMap.registry.push((register) => {
      register.layer("throwing-layer", () => {
        throw new Error("no scene");
      });
      register.layer("renderless-layer", () => ({ onAdd() {} }));
    });
    const handle = await mapWith(
      [
        customLayer("noisy", noisy.name),
        customLayer("bad-add", badAdd.name),
        customLayer("thrown", "throwing-layer"),
        customLayer("renderless", "renderless-layer"),
        background("over"),
      ],
      { error: handler("map_error") },
    );

    handle.map.renderFrame();
    handle.map.renderFrame();

    const messages = errorMessages();
    assert.equal(messages.length, 5);
    assert.match(messages[0], /custom layer "bad-add".*onAdd\(\).*no shader/);
    assert.match(messages[1], /custom layer "thrown".*factory "throwing-layer".*no scene/);
    assert.match(messages[2], /layers\.renderless: missing required method "render"/);
    assert.match(messages[3], /custom layer "noisy".*prerender\(\).*prerender failed/);
    assert.match(messages[4], /custom layer "noisy".*render\(\).*render failed/);
    assert.ok(handle.map.getLayer("over"));
  });

  test("reports update() and onRemove throwing, and the layer is still updated, replaced or removed", async () => {
    const fragile = registerLayer({
      change: (layer) =>
        Object.assign(layer, {
          update() {
            throw new Error("update failed");
          },
          onRemove() {
            throw new Error("remove failed");
          },
        }),
    });
    const handle = await mapWith([customLayer("three", fragile.name)], {
      error: handler("map_error"),
    });

    handle.setSpec("three", customLayer("three", fragile.name, { options: { colour: "red" } }).spec, "layer");
    await settle();
    handle.remove("three", "layer");
    await settle();

    const messages = errorMessages();
    assert.equal(messages.length, 2);
    assert.match(messages[0], /update\(\).*update failed/);
    assert.match(messages[1], /onRemove\(\).*remove failed/);
    assert.equal(handle.map.getLayer("three"), undefined);
  });

  test("is built from then on by a factory registered again under its name", async () => {
    const first = registerLayer({ update: false });
    const handle = await mapWith([customLayer("three", first.name)]);
    const replaced = [];

    window.HoloMap.registry.push((register) =>
      register.layer(first.name, (options) => {
        const layer = { render() {} };
        replaced.push(options);
        return layer;
      }),
    );
    await settle();

    assert.deepEqual(replaced, []);
    assert.deepEqual(callNames(first.built[0]), ["onAdd"]);

    handle.setSpec("three", customLayer("three", first.name, { options: { colour: "red" } }).spec, "layer");
    await settle();

    assert.deepEqual(replaced, [{ colour: "red" }]);
    assert.deepEqual(callNames(first.built[0]), ["onAdd", "onRemove"]);
  });

  // The runtime compares a layer's new options with the ones it declared, so
  // what the object does to the options it was handed changes nothing there.
  test("hands each call its own copy of the options", async () => {
    const three = registerLayer({
      change: (layer) => {
        layer.options.colour = "changed by the object";
        return layer;
      },
    });
    const handle = await mapWith([customLayer("three", three.name)]);

    handle.setSpec(
      "three",
      customLayer("three", three.name, { options: { colour: "changed by the object" } }).spec,
      "layer",
    );
    await settle();

    assert.deepEqual(three.built[0].calls.at(-1), ["update", { colour: "changed by the object" }]);
  });

  test("calls onRemove as the map is torn down, which MapLibre's remove() does not", async () => {
    const three = registerLayer();
    const handle = await mapWith([customLayer("three", three.name)]);
    const gl = glOf(handle.map);
    const map = handle.map;

    unmountAll();

    assert.deepEqual(three.built[0].calls.at(-1), ["onRemove", map, gl]);
    assert.deepEqual(callNames(three.built[0]), ["onAdd", "onRemove"]);
  });
});
