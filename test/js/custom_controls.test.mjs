// Unit tests for HoloMap.Control.Custom in lib/holo_map/js/runtime.mjs: a
// control built by a factory registered with register.control, added and
// removed with its component, updated or rebuilt as its options change, and
// guarded against what the application's JavaScript throws, against the fake
// maplibre-gl (see support/).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { dispatched, logged, mountMap, settle, unmountAll } from "./support/harness.mjs";

const STYLE = "https://tiles.test/style.json";
const BASEMAP = { layers: [{ id: "background", type: "background" }] };
const DARK = { layers: [{ id: "land", type: "background" }] };

const handler = (action) => ({ action, target: "page", params: {} });

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;

  const errors = logged.errors.splice(0);
  assert.deepEqual(errors, [], "the runtime logged errors");
});

let factories = 0;

// Registers a factory under a name of its own, for a control like MapLibre's
// built-in ones: its element built in onAdd and taken out in onRemove. Each
// control it builds keeps what was called on it. `change` adjusts a control
// before it is handed over.
function registerControl({ update = true, change = (control) => control } = {}) {
  factories += 1;
  const name = `control-factory-${factories}`;
  const built = [];

  const factory = (options, context) => {
    const control = {
      options,
      context,
      calls: [],
      element: null,
      onAdd(map) {
        this.calls.push(["onAdd", map]);
        this.element = document.createElement("div");
        this.element.className = "maplibregl-ctrl";
        this.element.setAttribute("data-title", String(this.options.title));
        return this.element;
      },
      onRemove(map) {
        this.calls.push(["onRemove", map]);
        this.element.remove();
      },
    };

    if (update) {
      control.update = function (next) {
        this.calls.push(["update", next]);
        this.options = next;
        this.element.setAttribute("data-title", String(next.title));
      };
    }

    built.push(control);
    return change(control);
  };

  window.HoloMap.registry.push((register) => register.control(name, factory));
  return { name, built, factory };
}

const customControl = (factory, { options = { title: "Zones" }, position = "bottom-left", id } = {}) => ({
  kind: "control",
  key: `control:custom:${id || factory}:${position}`,
  spec: { control: "custom", position, factory, id: id || factory, options },
});

const navigation = (position = "bottom-left") => ({
  kind: "control",
  key: `control:navigation:${position}`,
  spec: { control: "navigation", position },
});

async function mapWith(defs, events) {
  const handle = mountMap({ spec: { style: STYLE }, defs, events });
  handle.map.loadStyle(BASEMAP);
  await settle();
  return handle;
}

// The elements in a corner, top to bottom.
const corner = (handle, position = "bottom-left") => handle.map.corners[position].children;

const errorMessages = () =>
  dispatched.filter(([action]) => action === "map_error").map(([, , params]) => params.error.message);

describe("HoloMap.Control.Custom", () => {
  test("adds the control its factory builds to its corner, and keeps it through a style change", async () => {
    const legend = registerControl();
    const handle = await mapWith([customControl(legend.name, { options: { title: "Zones", n: [1, 2] } })]);
    const [control] = legend.built;

    assert.equal(legend.built.length, 1);
    assert.deepEqual(control.options, { title: "Zones", n: [1, 2] });
    assert.deepEqual(control.context, { map: handle.map, cid: handle.cid, id: legend.name });
    assert.deepEqual(control.calls, [["onAdd", handle.map]]);
    assert.deepEqual(corner(handle), [control.element]);

    handle.setSpec("map", { style: "https://tiles.test/dark.json" });
    await settle();
    handle.map.loadStyle(DARK);
    await settle();

    assert.equal(legend.built.length, 1);
    assert.deepEqual(corner(handle), [control.element]);
  });

  test("removes the control with its component, onRemove called once", async () => {
    const legend = registerControl();
    const handle = await mapWith([customControl(legend.name), navigation()]);
    const [control] = legend.built;

    handle.remove(`control:custom:${legend.name}:bottom-left`);
    await settle();

    assert.deepEqual(
      control.calls.map(([call]) => call),
      ["onAdd", "onRemove"],
    );
    assert.equal(corner(handle).length, 1);
    assert.ok(!handle.map.controls.some(({ control: each }) => each.element === control.element));
  });

  test("takes the control's element out of its corner when onRemove leaves it there", async () => {
    const legend = registerControl({
      change: (control) => {
        control.onRemove = function (map) {
          this.calls.push(["onRemove", map]);
        };
        return control;
      },
    });
    const handle = await mapWith([customControl(legend.name)]);
    assert.deepEqual(corner(handle), [legend.built[0].element]);

    handle.remove(`control:custom:${legend.name}:bottom-left`);
    await settle();

    assert.deepEqual(corner(handle), []);
  });

  test("hands an options change to update(), keeping the control", async () => {
    const legend = registerControl();
    const handle = await mapWith([customControl(legend.name)]);
    const [control] = legend.built;
    handle.map.calls.length = 0;

    handle.setSpec(
      `control:custom:${legend.name}:bottom-left`,
      customControl(legend.name, { options: { title: "Districts" } }).spec,
    );
    await settle();

    assert.equal(legend.built.length, 1);
    assert.deepEqual(control.calls.at(-1), ["update", { title: "Districts" }]);
    assert.equal(control.element.getAttribute("data-title"), "Districts");
    assert.deepEqual(handle.map.callsTo("removeControl"), []);
  });

  test("rebuilds a control without update() in its place, and one whose factory changes", async () => {
    const plain = registerControl({ update: false });
    const other = registerControl();
    const handle = await mapWith([customControl(plain.name, { id: "legend" }), navigation()]);
    const key = "control:custom:legend:bottom-left";

    handle.setSpec(key, customControl(plain.name, { id: "legend", options: { title: "B" } }).spec);
    await settle();

    assert.equal(plain.built.length, 2);
    assert.deepEqual(plain.built[0].calls.at(-1)[0], "onRemove");
    assert.equal(plain.built[1].options.title, "B");
    assert.deepEqual(corner(handle)[1], plain.built[1].element);

    handle.setSpec(key, customControl(other.name, { id: "legend", options: { title: "B" } }).spec);
    await settle();

    assert.equal(other.built.length, 1);
    assert.deepEqual(plain.built[1].calls.at(-1)[0], "onRemove");
    assert.deepEqual(corner(handle)[1], other.built[0].element);
  });

  test("warns once while its factory is not registered, and adds the control in its place once it is", async () => {
    const later = { position: "top-left" };
    const handle = await mapWith([customControl("legend-later", later), navigation("top-left")]);

    assert.equal(corner(handle, "top-left").length, 1);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /names the factory "legend-later"/);
    assert.match(logged.warnings[0], /register\.control/);

    handle.setSpec(
      "control:custom:legend-later:top-left",
      customControl("legend-later", { ...later, options: { title: "Later" } }).spec,
    );
    await settle();
    assert.equal(logged.warnings.length, 1);

    const built = [];
    window.HoloMap.registry.push((register) =>
      register.control("legend-later", (options) => {
        const control = {
          onAdd() {
            this.element = document.createElement("div");
            this.element.setAttribute("data-title", options.title);
            return this.element;
          },
          onRemove() {
            this.element.remove();
          },
        };
        built.push(control);
        return control;
      }),
    );

    assert.equal(built.length, 1);
    // Declared before the navigation control, in a top corner: above it.
    const [first, second] = corner(handle, "top-left");
    assert.deepEqual([first, second.className], [built[0].element, "maplibregl-ctrl"]);
    assert.equal(built[0].element.getAttribute("data-title"), "Later");
  });

  test("reports a factory that throws, or builds no control, and the other controls are added", async () => {
    window.HoloMap.registry.push((register) => {
      register.control("throwing-factory", () => {
        throw new Error("no legend");
      });
      register.control("empty-factory", () => null);
    });
    const handle = await mapWith(
      [customControl("throwing-factory"), customControl("empty-factory"), navigation()],
      { error: handler("map_error") },
    );

    assert.equal(corner(handle).length, 1);
    const messages = errorMessages();
    assert.equal(messages.length, 2);
    assert.match(messages[0], /custom control "throwing-factory".*factory.*no legend/);
    assert.match(messages[1], /custom control "empty-factory".*returned null/);
  });

  test("reports an onAdd that throws, or returns no element, leaving neither control on the map", async () => {
    const throwing = registerControl({
      change: (control) => {
        control.onAdd = () => {
          throw new Error("cannot draw");
        };
        return control;
      },
    });
    const empty = registerControl({
      change: (control) => {
        control.onAdd = () => undefined;
        control.onRemove = () => {};
        return control;
      },
    });
    const handle = await mapWith([customControl(throwing.name), customControl(empty.name)], {
      error: handler("map_error"),
    });

    const messages = errorMessages();
    assert.equal(messages.length, 2);
    assert.match(messages[0], new RegExp(`"${throwing.name}".*onAdd\\(\\).*cannot draw`));
    assert.match(messages[1], new RegExp(`"${empty.name}".*onAdd\\(\\)`));
    assert.deepEqual(handle.map.controls.map(({ position }) => position), ["bottom-right"]);
  });

  test("reports an update() or onRemove that throws, and the control still goes, with the map", async () => {
    const fragile = registerControl({
      change: (control) => {
        control.update = () => {
          throw new Error("update failed");
        };
        control.onRemove = () => {
          throw new Error("remove failed");
        };
        return control;
      },
    });
    const handle = await mapWith(
      [customControl(fragile.name), customControl(fragile.name, { id: "second" })],
      { error: handler("map_error") },
    );
    const key = `control:custom:${fragile.name}:bottom-left`;

    handle.setSpec(key, customControl(fragile.name, { options: { title: "B" } }).spec);
    await settle();
    handle.remove(key);
    await settle();

    const messages = errorMessages();
    assert.equal(messages.length, 2);
    assert.match(messages[0], /update\(\).*update failed/);
    assert.match(messages[1], /onRemove\(\).*remove failed/);
    assert.equal(corner(handle).length, 1);

    // The map's own teardown calls the second control's onRemove, which
    // throws too: it is logged, and the map is removed all the same.
    const map = handle.map;
    unmountAll();

    assert.ok(map.removed);
    assert.equal(logged.errors.length, 1);
    assert.match(logged.errors[0], /onRemove\(\).*remove failed/);
    logged.errors.length = 0;
  });

  test("builds the controls built from then on with a factory registered again under its name", async () => {
    const first = registerControl({ update: false });
    const handle = await mapWith([customControl(first.name)]);
    const replaced = [];

    window.HoloMap.registry.push((register) =>
      register.control(first.name, (options) => {
        const control = {
          onAdd: () => document.createElement("div"),
          onRemove() {},
        };
        replaced.push([options, control]);
        return control;
      }),
    );

    assert.equal(replaced.length, 0);
    assert.equal(logged.warnings.length, 1);
    assert.match(logged.warnings[0], /replaces the control registered under that name before/);

    handle.setSpec(
      `control:custom:${first.name}:bottom-left`,
      customControl(first.name, { options: { title: "B" } }).spec,
    );
    await settle();

    assert.equal(first.built.length, 1);
    assert.deepEqual(
      replaced.map(([options]) => options),
      [{ title: "B" }],
    );
  });

  test("tears down with the map through onRemove, never calling the control's own remove()", async () => {
    const legend = registerControl({
      change: (control) => {
        control.remove = function () {
          this.calls.push(["remove"]);
        };
        return control;
      },
    });
    await mapWith([customControl(legend.name)]);

    unmountAll();

    assert.deepEqual(
      legend.built[0].calls.map(([call]) => call),
      ["onAdd", "onRemove"],
    );
  });
});
