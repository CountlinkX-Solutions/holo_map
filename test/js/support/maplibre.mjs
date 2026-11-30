// Stands in for maplibre-gl in the runtime unit tests.
//
// It models MapLibre GL JS 6.19.0, the oldest version HoloMap supports. The
// files named below are in that version's src/, and 6.20.0 behaves the same in
// every method modelled here.
//
// Every class records the calls the runtime makes and keeps just the state
// those calls imply (the sources, the layer stack, images, controls in their
// corners, the camera and its limits, markers and popups on the map, a
// marker's popup and alignment, a popup's options and classes), so a test can
// assert both on what was asked and on what a real map would now hold.
// Nothing here renders, fetches or parses.
//
// MapLibre's events are driven by hand: `map.loadStyle()` plays a style
// arriving, which replaces the style-scoped state and emits `style.load`, and
// `fire()` emits any other event. Clicks can also go through the DOM: one
// dispatched on a marker's element bubbles to the map's canvas container,
// which turns it into the map's `click` as MapLibre does. The camera methods
// fire their own events, synchronously, as MapLibre does.
//
// As in MapLibre, the style methods throw "Style is not done loading." until
// a style has loaded, and again while setStyle rebuilds the style.

// Every Map constructed, oldest first.
export const maps = [];

export let workerUrl = null;

export function setWorkerUrl(url) {
  workerUrl = url;
}

// The package version, as maplibre-gl 6.19.0 returns it (getVersion in its
// src/index.ts reads it from package.json).
export function getVersion() {
  return "6.19.0";
}

// Whether the browser can give a map a WebGL2 context. A test that sets it to
// false makes every Map constructed until it is set back fail as MapLibre's
// does on such a browser.
export const webgl = { available: true };

// What the Map constructor throws when it cannot create a WebGL2 context, with
// MapLibre's message (src/util/gpu_initialization_error.ts).
export class GPUInitializationError extends Error {
  constructor(requestedAttributes, creationEvent) {
    super(
      "WebGL2 is required to display this map. We are sorry, but it seems that your browser " +
        "does not support WebGL2, a technology for rendering 3D graphics on the web. Read more " +
        "on https://wiki.openstreetmap.org/wiki/This_map_requires_WebGL",
    );
    this.name = "GPUInitializationError";
    this.requestedAttributes = requestedAttributes;
    this.statusMessage = creationEvent?.statusMessage ?? null;
  }
}

class Evented {
  constructor() {
    this.handlers = [];
  }

  // A listener already added for the type is not added again, and the call
  // returns a subscription rather than the emitter (on and _addEventListener
  // in src/util/evented.ts).
  on(type, listener) {
    const added = this.handlers.some(
      (handler) => handler.type === type && handler.listener === listener,
    );

    if (!added) {
      this.handlers.push({ type, listener });
    }

    return { unsubscribe: () => this.off(type, listener) };
  }

  off(type, listener) {
    this.handlers = this.handlers.filter(
      (handler) => handler.type !== type || handler.listener !== listener,
    );

    return this;
  }

  // Calls the listeners of `type` in the order they were added, as MapLibre
  // does. One added by another listener first hears the next event.
  fire(type, event = {}) {
    this.handlers
      .filter((handler) => handler.type === type)
      .forEach((handler) => handler.listener(event));
  }

  listenerCount(type) {
    return this.handlers.filter((handler) => handler.type === type).length;
  }
}

// The camera limits MapLibre falls back to (src/ui/map.ts).
const DEFAULT_LIMITS = { minZoom: -2, maxZoom: 22, minPitch: 0, maxPitch: 60 };
const MAX_PITCH_THRESHOLD = 180;

// The interaction handlers a map exposes as properties of the same names that
// its `interactive` option covers, and the defaults their options and
// `interactive` take (createMapHandlers in src/ui/handler/create_map_handlers.ts,
// defaultOptions in src/ui/map.ts).
export const INTERACTIVE_HANDLERS = [
  "boxZoom",
  "doubleClickZoom",
  "dragPan",
  "dragRotate",
  "keyboard",
  "scrollZoom",
  "touchPitch",
  "touchZoomRotate",
];

const HANDLER_DEFAULTS = {
  interactive: true,
  cooperativeGestures: false,
  ...Object.fromEntries(INTERACTIVE_HANDLERS.map((name) => [name, true])),
};

// One of a map's interaction handlers, such as map.dragPan: on or off, and
// what enable() was last given, which the handlers that take settings keep
// (dragPan's inertia, scrollZoom's `around`). The calls made once the map is
// built are recorded on it as "<handler>.enable" and "<handler>.disable".
class Handler {
  constructor(map, name) {
    this.map = map;
    this.name = name;
    this.enabled = false;
    this.settings = undefined;
  }

  enable(settings) {
    this.map.record(`${this.name}.enable`, settings);
    this.enabled = true;
    this.settings = settings;
  }

  disable() {
    this.map.record(`${this.name}.disable`);
    this.enabled = false;
  }

  isEnabled() {
    return this.enabled;
  }
}

class FakeMap extends Evented {
  // As MapLibre's constructor does: the options are checked before anything
  // else, the camera jumps to the one they describe, and the container is set
  // up before the WebGL2 context is asked for. Since 6.7.0 a context that
  // cannot be created throws GPUInitializationError, once the container has
  // been returned to its state before the constructor (_cleanupContainer).
  constructor(options) {
    super();
    checkLimits(options);
    this.options = options;
    this.calls = [];
    this.sources = new Map();
    this.layers = [];
    // Registered images by name. MapLibre keeps them on the style object, so
    // a style that setStyle rebuilds starts without them.
    this.images = new Map();
    this.imageSizes = {};
    this.heldImages = null;
    this.terrain = null;
    // The style given to the constructor is still on its way.
    this.styleLoaded = false;
    this.styleRequest = { diff: false };
    this.controls = [];
    this.markers = new Set();
    this.popups = new Set();
    this.removed = false;

    this.limits = {};
    Object.entries(DEFAULT_LIMITS).forEach(([name, value]) => {
      this.limits[name] = options[name] ?? value;
    });
    this.maxBounds = options.maxBounds ? boundsOf(options.maxBounds) : null;
    this.renderWorldCopies = worldCopies(
      "renderWorldCopies" in options ? options.renderWorldCopies : true,
    );
    // The pixel ratio the options override the device's with, if any
    // (_overridePixelRatio).
    this.pixelRatio = options.pixelRatio;
    this.camera = this.constrain({
      center: lngLatOf(options.center ?? [0, 0]),
      zoom: options.zoom ?? 0,
      bearing: options.bearing ?? 0,
      pitch: options.pitch ?? 0,
    });

    // Features a test places under the pointer, by layer id, for the layer
    // events a click delegates.
    this.featuresUnderPointer = {};
    // The listeners added for a layer, each with the delegate MapLibre adds
    // as a listener of the map in its place.
    this.delegates = [];

    const resolved = { ...HANDLER_DEFAULTS, ...options };
    this.setupContainer(options.container, resolved.interactive);

    if (!webgl.available) {
      this.cleanupContainer();
      throw new GPUInitializationError({ alpha: true, depth: true, stencil: true }, null);
    }

    this.createHandlers(resolved);

    // Unless the options turn it off, a map starts with MapLibre's attribution
    // control in its default corner. A key given as undefined turns it off, as
    // it does in MapLibre, whose defaults the options are spread over.
    const { attributionControl } = { attributionControl: {}, ...options };

    if (attributionControl) {
      this.placeControl(new AttributionControl(), "bottom-right");
    }

    maps.push(this);
  }

  // What _setupContainer builds inside the container. MapLibre puts marker
  // elements in the canvas container, and makes its own `click` from DOM
  // clicks that bubble up to it, through a listener in the bubble phase. An
  // interactive map's canvas container has the class that gives it a grab
  // cursor, and its canvas a place in the tab order. The control container
  // holds one element per corner, with MapLibre's class names.
  setupContainer(container, interactive) {
    this.container = container;
    this.canvasContainer = document.createElement("div");
    this.canvasContainer.className = interactive
      ? "maplibregl-canvas-container maplibregl-interactive"
      : "maplibregl-canvas-container";
    this.canvasContainer.addEventListener("click", (event) => this.click(event));
    container.appendChild(this.canvasContainer);

    this.canvas = document.createElement("canvas");
    this.canvas.className = "maplibregl-canvas";
    this.canvas.setAttribute("tabindex", interactive ? "0" : "-1");
    this.canvasContainer.appendChild(this.canvas);

    this.controlContainer = document.createElement("div");
    this.controlContainer.className = "maplibregl-control-container";
    this.corners = {};

    ["top-left", "top-right", "bottom-left", "bottom-right"].forEach((position) => {
      const corner = document.createElement("div");
      corner.className = `maplibregl-ctrl-${position} `;
      this.controlContainer.appendChild(corner);
      this.corners[position] = corner;
    });

    container.appendChild(this.controlContainer);
  }

  // _cleanupContainer, which both a failed constructor and remove() run.
  cleanupContainer() {
    this.canvasContainer.remove();
    this.controlContainer.remove();
  }

  getCanvasContainer() {
    return this.canvasContainer;
  }

  getCanvas() {
    return this.canvas;
  }

  // As createMapHandlers builds them: a handler `interactive` covers is
  // enabled with its option when the map is interactive and the option is
  // truthy, and cooperative gestures whenever their option is.
  createHandlers(options) {
    INTERACTIVE_HANDLERS.forEach((name) => {
      this[name] = new Handler(this, name);

      if (options.interactive && options[name]) {
        this[name].enabled = true;
        this[name].settings = options[name];
      }
    });

    this.cooperativeGestures = new Handler(this, "cooperativeGestures");
    this.cooperativeGestures.enabled = Boolean(options.cooperativeGestures);
  }

  // The map `click` MapLibre fires, synchronously, for a DOM click that
  // reached the canvas container. Its listeners run in the order they were
  // added, layer listeners among them. Nothing is projected: every click
  // lands on the camera's centre.
  click(originalEvent) {
    const event = {
      type: "click",
      originalEvent,
      point: { x: originalEvent.clientX ?? 0, y: originalEvent.clientY ?? 0 },
      lngLat: this.camera.center,
    };

    this.fire("click", event);
  }

  // MapLibre's on(type, layerId, listener) adds a delegate as an ordinary
  // listener of the map, so a layer's listener runs among the map's own, in
  // the order each was added. The delegate calls it only while features of
  // the layer are under the pointer, with those features put on the event
  // for the call and taken off again. MapLibre makes `mouseenter` and
  // `mouseleave` from other events; that is not modelled.
  on(type, ...rest) {
    if (rest.length === 1) {
      return super.on(type, rest[0]);
    }

    const [layer, listener] = rest;

    const delegate = (event) => {
      const features = this.getLayer(layer) ? this.featuresUnderPointer[layer] || [] : [];

      if (features.length > 0) {
        event.features = features;
        listener(event);
        delete event.features;
      }
    };

    this.delegates.push({ type, layer, listener, delegate });
    super.on(type, delegate);

    return { unsubscribe: () => this.off(type, layer, listener) };
  }

  off(type, ...rest) {
    if (rest.length === 1) {
      return super.off(type, rest[0]);
    }

    const [layer, listener] = rest;
    const found = this.delegates.find(
      (each) => each.type === type && each.layer === layer && each.listener === listener,
    );

    if (found) {
      this.delegates = this.delegates.filter((each) => each !== found);
      super.off(type, found.delegate);
    }

    return this;
  }

  // Emits `type`, or with `layer`, hands `event` straight to that layer's
  // listeners, as though the features it carries were under the pointer.
  fire(type, event = {}, layer = null) {
    if (layer === null) {
      super.fire(type, event);
      return;
    }

    this.delegates
      .filter((each) => each.type === type && each.layer === layer)
      .forEach((each) => each.listener(event));
  }

  // The listeners added for `layer`, or without one.
  listenerCount(type, layer = null) {
    if (layer !== null) {
      return this.delegates.filter((each) => each.type === type && each.layer === layer).length;
    }

    const delegates = new Set(this.delegates.map((each) => each.delegate));

    return this.handlers.filter(
      (handler) => handler.type === type && !delegates.has(handler.listener),
    ).length;
  }

  record(name, ...args) {
    this.calls.push([name, ...args]);
  }

  // The calls made to `name`, as argument lists.
  callsTo(name) {
    return this.calls.filter(([called]) => called === name).map(([, ...args]) => args);
  }

  // Plays a style arriving: the map's first style, or the response to the
  // setStyle call before it. A style that setStyle diffs is applied as diff()
  // describes. Any other replaces whatever the previous style held with its
  // own sources and layers, and no terrain, and `style.load` fires.
  loadStyle(style = {}) {
    const request = this.styleRequest;
    this.styleRequest = null;

    if (request && request.diff) {
      this.diff(style);
      return;
    }

    const { sources = {}, layers = [] } = style;

    this.sources = new Map(
      Object.entries(sources).map(([id, spec]) => [id, this.sourceObject(id, spec)]),
    );
    this.layers = layers.map((layer) => ({ ...layer }));
    this.terrain = null;
    this.styleLoaded = true;
    this.fire("style.load");
  }

  // MapLibre's diff: the current style, with the sources and layers added to
  // it since it loaded, is compared with `style`. What `style` lacks goes,
  // what it adds comes, a source it leaves unchanged stays the same object,
  // and `style.load` fires, but only if anything changed. A change MapLibre
  // cannot diff (a new sprite or glyphs) makes it rebuild instead; no test
  // depends on that, so it is not modelled.
  diff({ sources = {}, layers = [] } = {}) {
    const current = Object.fromEntries(
      Array.from(this.sources, ([id, source]) => [id, source.spec]),
    );

    if (
      JSON.stringify(current) === JSON.stringify(sources) &&
      JSON.stringify(this.layers) === JSON.stringify(layers)
    ) {
      return;
    }

    this.sources = new Map(
      Object.entries(sources).map(([id, spec]) => {
        const kept = this.sources.get(id);
        const same = kept && JSON.stringify(kept.spec) === JSON.stringify(spec);
        return [id, same ? kept : this.sourceObject(id, spec)];
      }),
    );
    this.layers = layers.map((layer) => ({ ...layer }));
    this.fire("style.load");
  }

  // What MapLibre's style methods check first.
  checkLoaded() {
    if (!this.styleLoaded) {
      throw new Error("Style is not done loading.");
    }
  }

  layerIds() {
    return this.layers.map((layer) => layer.id);
  }

  sourceObject(id, spec) {
    return {
      type: spec.type,
      spec,
      setData: (data) => this.record("setData", id, data),
      updateImage: (options) => this.record("updateImage", id, options),
    };
  }

  // --- style ---------------------------------------------------------------

  // MapLibre diffs the new style against the current one, unless the options
  // say `diff: false` or no style has loaded yet. Otherwise it builds a new
  // style object, which holds no source, layer or image and takes no work
  // until it has loaded; the terrain stays until then. A style given by URL
  // is fetched first either way, and loadStyle() plays the response
  // arriving. An object to diff is diffed at once.
  setStyle(style, options) {
    this.record("setStyle", style, options);

    if ((!options || options.diff !== false) && this.styleLoaded) {
      if (typeof style === "string") {
        this.styleRequest = { diff: true };
      } else {
        this.diff(style);
      }

      return;
    }

    this.styleLoaded = false;
    this.styleRequest = { diff: false };
    this.sources = new Map();
    this.layers = [];
    this.images = new Map();
  }

  // A source id that is taken is thrown (addSource in src/style/style.ts).
  addSource(id, spec) {
    this.record("addSource", id, spec);
    this.checkLoaded();

    if (this.sources.has(id)) {
      throw new Error(`Source "${id}" already exists.`);
    }

    this.sources.set(id, this.sourceObject(id, spec));
  }

  getSource(id) {
    return this.sources.get(id);
  }

  // A source the style does not hold is thrown, and one a layer still draws
  // from is reported as an error and stays (removeSource in
  // src/style/style.ts).
  removeSource(id) {
    this.record("removeSource", id);
    this.checkLoaded();

    if (!this.sources.has(id)) {
      throw new Error(`There is no source with this ID=${id}`);
    }

    const user = this.layers.find((layer) => layer.source === id);

    if (user) {
      this.reportError(
        new Error(`Source "${id}" cannot be removed while layer "${user.id}" is using it.`),
      );
      return;
    }

    this.sources.delete(id);
  }

  // MapLibre validates a layer against the style before adding it. A layer
  // that fails, or whose id is taken, is reported as an error and left off
  // the map, not thrown (addLayer in src/style/style.ts).
  addLayer(layer, before) {
    this.record("addLayer", layer, before);
    this.checkLoaded();

    if (this.getLayer(layer.id)) {
      this.reportError(new Error(`Layer "${layer.id}" already exists on this map.`));
      return;
    }

    const invalid = this.layerError(layer);

    if (invalid) {
      this.reportError(new Error(`layers.${layer.id}: ${invalid}`));
      return;
    }

    // Without `before` the layer goes on top. A `before` naming no layer is
    // an error, and the layer is left off the map.
    const at = before ? this.layers.findIndex((each) => each.id === before) : this.layers.length;

    if (at === -1) {
      this.reportError(
        new Error(`Cannot add layer "${layer.id}" before non-existing layer "${before}".`),
      );
      return;
    }

    this.layers.splice(at, 0, { ...layer, paint: { ...layer.paint }, layout: { ...layer.layout } });
  }

  // Why MapLibre's layer validation would refuse `layer`, or null. Only two of
  // its checks are modelled: a source the style does not hold, and a vector
  // source with no `source-layer` to read from.
  layerError(layer) {
    if (layer.type === "background" || layer.source === undefined) {
      return null;
    }

    const source = this.getSource(layer.source);

    if (!source) {
      return `source "${layer.source}" not found`;
    }

    if (source.type === "vector" && !layer["source-layer"]) {
      return `layer "${layer.id}" must specify a "source-layer"`;
    }

    return null;
  }

  // MapLibre fires an `error` event rather than throwing, and logs the error
  // with console.error when nothing listens for it.
  reportError(error) {
    if (this.listenerCount("error") > 0) {
      this.fire("error", { error });
    } else {
      console.error(error);
    }
  }

  getLayer(id) {
    return this.layers.find((layer) => layer.id === id);
  }

  // A layer the style does not hold is reported as an error (removeLayer in
  // src/style/style.ts).
  removeLayer(id) {
    this.record("removeLayer", id);
    this.checkLoaded();

    if (!this.getLayer(id)) {
      this.reportError(new Error(`Cannot remove non-existing layer "${id}".`));
      return;
    }

    this.layers = this.layers.filter((layer) => layer.id !== id);
  }

  // The layer ids, bottom to top.
  getLayersOrder() {
    return this.layerIds();
  }

  // Since 6.8.0 MapLibre looks for `before` while the layer is still in its
  // stack, so a `before` naming no layer is reported as an error and leaves
  // the stack as it was (moveLayer in src/style/style.ts, the check at lines
  // 1262-1265). Before 6.8.0 the layer was taken out first and left out.
  moveLayer(id, before) {
    this.record("moveLayer", id, before);
    this.checkLoaded();
    const layer = this.getLayer(id);

    if (!layer) {
      this.reportError(
        new Error(`The layer '${id}' does not exist in the map's style and cannot be moved.`),
      );
      return;
    }

    if (id === before) {
      return;
    }

    if (before && !this.getLayer(before)) {
      this.reportError(
        new Error(`Cannot move layer "${id}" before non-existing layer "${before}".`),
      );
      return;
    }

    this.layers = this.layers.filter((each) => each !== layer);
    const at = before ? this.layers.findIndex((each) => each.id === before) : this.layers.length;
    this.layers.splice(at, 0, layer);
  }

  // The layer setters report a layer the style does not hold as an error
  // (setPaintProperty, setLayoutProperty, setFilter and setLayerZoomRange in
  // src/style/style.ts).
  layerToChange(id, message) {
    const layer = this.getLayer(id);

    if (!layer) {
      this.reportError(new Error(message));
    }

    return layer;
  }

  setPaintProperty(id, name, value) {
    this.record("setPaintProperty", id, name, value);
    this.checkLoaded();
    const layer = this.layerToChange(id, `Cannot style non-existing layer "${id}".`);

    if (layer) {
      layer.paint[name] = value;
    }
  }

  setLayoutProperty(id, name, value) {
    this.record("setLayoutProperty", id, name, value);
    this.checkLoaded();
    const layer = this.layerToChange(id, `Cannot style non-existing layer "${id}".`);

    if (layer) {
      layer.layout[name] = value;
    }
  }

  setFilter(id, filter) {
    this.record("setFilter", id, filter);
    this.checkLoaded();
    const layer = this.layerToChange(id, `Cannot filter non-existing layer "${id}".`);

    if (layer) {
      layer.filter = filter;
    }
  }

  // A null or undefined end of the range leaves that end as it was.
  setLayerZoomRange(id, minzoom, maxzoom) {
    this.record("setLayerZoomRange", id, minzoom, maxzoom);
    this.checkLoaded();
    const layer = this.layerToChange(
      id,
      `Cannot set the zoom range of non-existing layer "${id}".`,
    );

    if (layer && minzoom != null) {
      layer.minzoom = minzoom;
    }

    if (layer && maxzoom != null) {
      layer.maxzoom = maxzoom;
    }
  }

  // MapLibre's terrain holds on to the source object it was given, so it
  // goes on using that one if the source is removed or replaced. A source id
  // the style does not hold is thrown, not reported.
  setTerrain(terrain) {
    this.record("setTerrain", terrain);
    this.checkLoaded();

    if (!terrain) {
      this.terrain = null;
      return;
    }

    const source = this.sources.get(terrain.source);

    if (!source) {
      throw new Error(
        `cannot load terrain, because there exists no source with ID: ${terrain.source}`,
      );
    }

    this.terrain = { options: terrain, source };
  }

  getTerrain() {
    return this.terrain ? this.terrain.options : null;
  }

  // --- images --------------------------------------------------------------

  // Resolves the way MapLibre's image request does, with the image under
  // `data`. Nothing is fetched: the image stands in as its URL and its size,
  // 32 by 32 pixels unless a test sets another in `imageSizes`. Once a test
  // sets `heldImages` to an array, each request waits there for its
  // `finish()`, so responses can arrive in any order, as they do over a
  // network.
  loadImage(url) {
    this.record("loadImage", url);
    const { width, height } = this.imageSizes[url] || { width: 32, height: 32 };
    const response = { data: { url, width, height } };

    if (!this.heldImages) {
      return Promise.resolve(response);
    }

    return new Promise((resolve) => {
      this.heldImages.push({ url, finish: () => resolve(response) });
    });
  }

  // An empty id is reported as an error (hasImage in src/ui/map.ts).
  hasImage(id) {
    if (!id) {
      this.reportError(new Error("Missing required image id"));
      return false;
    }

    return this.images.has(id);
  }

  // The registered image as MapLibre describes it: its pixels under `data`,
  // with their size, and its options.
  getImage(id) {
    const registered = this.images.get(id);

    if (!registered) {
      return undefined;
    }

    const { width, height } = registered.image;
    return { data: { width, height }, ...registered.options };
  }

  // Both report a name that is taken, or missing, as an error event.
  addImage(id, image, options = {}) {
    this.record("addImage", id, image, options);

    if (this.images.has(id)) {
      this.reportError(new Error(`An image named "${id}" already exists.`));
      return;
    }

    this.images.set(id, { image, options });
  }

  // Replaces the pixels of a registered image, keeping its options. An image
  // of another size is reported as an error and leaves the old one in place.
  updateImage(id, image) {
    this.record("updateImage", id, image);
    const registered = this.images.get(id);

    if (!registered) {
      this.reportError(
        new Error(
          "The map has no image with that id. If you are adding a new image use " +
            "`map.addImage(...)` instead.",
        ),
      );
      return;
    }

    if (image.width !== registered.image.width || image.height !== registered.image.height) {
      this.reportError(
        new Error(
          "The width and height of the updated image must be that same as the previous " +
            "version of the image",
        ),
      );
      return;
    }

    registered.image = image;
  }

  removeImage(id) {
    this.record("removeImage", id);

    if (!this.images.has(id)) {
      this.reportError(new Error(`An image named "${id}" does not exist.`));
      return;
    }

    this.images.delete(id);
  }

  setSky(sky) {
    this.record("setSky", sky);
    this.checkLoaded();
  }

  // --- overlays ------------------------------------------------------------

  // MapLibre appends the control's element to a top corner and puts it first
  // in a bottom one, so each control added lands farthest from the map's edge.
  // Without a position, the control's default corner is used, or the top
  // right (addControl in src/ui/map.ts).
  addControl(control, position) {
    this.record("addControl", control, position);
    this.placeControl(control, position ?? control.getDefaultPosition?.() ?? "top-right");
  }

  placeControl(control, position) {
    const element = control.onAdd(this);
    this.controls.push({ control, position });

    const corner = this.corners[position];

    if (position.includes("bottom")) {
      corner.insertBefore(element, corner.firstElementChild);
    } else {
      corner.appendChild(element);
    }
  }

  removeControl(control) {
    this.record("removeControl", control);
    this.controls = this.controls.filter((each) => each.control !== control);
    control.onRemove(this);
  }

  // The controls in a corner as the page shows them, top to bottom.
  controlsIn(position) {
    return this.corners[position].children.map(
      (element) => this.controls.find(({ control }) => control.element === element).control,
    );
  }

  // --- camera --------------------------------------------------------------
  //
  // Nothing is projected. The viewport is a box around the centre, 20 degrees
  // wide and 10 high at zoom 0 and half that at each zoom level up, and
  // getBounds reports it. MapLibre keeps the camera within its limits: the
  // zoom and pitch between their minimum and maximum, and the viewport inside
  // the max bounds, by zooming in until it fits and then moving the centre as
  // little as that takes.

  // The camera `camera` becomes within the map's limits.
  constrain(camera) {
    const { minZoom, maxZoom, minPitch, maxPitch } = this.limits;
    let zoom = Math.min(Math.max(camera.zoom, minZoom), maxZoom);
    let { lng, lat } = camera.center;

    if (this.maxBounds) {
      const [[west, south], [east, north]] = this.maxBounds;
      zoom = Math.max(zoom, Math.log2(20 / (east - west)), Math.log2(10 / (north - south)));

      const [halfWidth, halfHeight] = viewportHalf(zoom);
      lng = Math.min(Math.max(lng, west + halfWidth), east - halfWidth);
      lat = Math.min(Math.max(lat, south + halfHeight), north - halfHeight);
    }

    const pitch = Math.min(Math.max(camera.pitch, minPitch), maxPitch);
    return { ...camera, center: { lng, lat }, zoom, pitch };
  }

  // Fires each of `types` with an event of its own carrying `eventData`.
  fireAll(types, eventData = {}) {
    types.forEach((type) => this.fire(type, { type, target: this, ...eventData }));
  }

  // MapLibre fires the events of a jump synchronously, each carrying the
  // event data it was given: a move, and the start, during and end events of
  // each of zoom, bearing and pitch that changed (jumpTo in src/ui/camera.ts,
  // delivered by fireAfterQueued in src/ui/camera_movement_scheduler.ts).
  jumpTo(camera, eventData = {}) {
    this.record("jumpTo", camera, eventData);
    const before = this.camera;
    const next = { ...before };

    if (camera.center !== undefined) {
      next.center = lngLatOf(camera.center);
    }

    ["zoom", "bearing", "pitch"].forEach((name) => {
      if (camera[name] !== undefined) {
        next[name] = +camera[name];
      }
    });

    this.camera = this.constrain(next);

    const axes = [
      ["zoom", "zoom"],
      ["bearing", "rotate"],
      ["pitch", "pitch"],
    ].filter(([name]) => this.camera[name] !== before[name]);

    this.fireAll(
      [
        "movestart",
        "move",
        ...axes.flatMap(([, axis]) => [`${axis}start`, axis, `${axis}end`]),
        "moveend",
      ],
      eventData,
    );
  }

  // Animated moves (easeTo and flyTo in src/ui/camera.ts). Nothing animates
  // here: the call is recorded with the options as MapLibre receives them, an
  // `easing` among them, and the camera stays where it is.
  easeTo(options, eventData = {}) {
    this.record("easeTo", options, eventData);
  }

  flyTo(options, eventData = {}) {
    this.record("flyTo", options, eventData);
  }

  // Since 6.18.0, new max bounds that move the camera fire its zoom events, if
  // the zoom changed, then its move events, synchronously and with no event
  // data (setMaxBounds in src/ui/map.ts, lines 1829-1852). Before 6.18.0 the
  // camera moved without any event.
  setMaxBounds(bounds) {
    this.record("setMaxBounds", bounds);
    const before = this.camera;
    this.maxBounds = bounds ? boundsOf(bounds) : null;
    this.camera = this.constrain(this.camera);

    const zoomChanged = this.camera.zoom !== before.zoom;
    const centerChanged =
      this.camera.center.lng !== before.center.lng || this.camera.center.lat !== before.center.lat;

    if (zoomChanged) {
      this.fireAll(["zoomstart", "zoom", "zoomend"]);
    }

    if (zoomChanged || centerChanged) {
      this.fireAll(["movestart", "move", "moveend"]);
    }
  }

  // A new limit that moves the camera fires the start, during and end events
  // of the zoom or the pitch, then those of a move, synchronously and with no
  // event data. A limit out of range is thrown (setMinZoom, setMaxZoom,
  // setMinPitch and setMaxPitch in src/ui/map.ts).
  setLimit(name, value, axis) {
    const before = this.camera;
    this.limits[name] = value;
    this.camera = this.constrain(this.camera);

    if (this.camera[axis] !== before[axis]) {
      this.fireAll([`${axis}start`, axis, `${axis}end`, "movestart", "move", "moveend"]);
    }
  }

  setMinZoom(zoom) {
    this.record("setMinZoom", zoom);
    const minZoom = zoom ?? DEFAULT_LIMITS.minZoom;

    if (minZoom < DEFAULT_LIMITS.minZoom || minZoom > this.limits.maxZoom) {
      throw new Error("minZoom must be between -2 and the current maxZoom, inclusive");
    }

    this.setLimit("minZoom", minZoom, "zoom");
  }

  setMaxZoom(zoom) {
    this.record("setMaxZoom", zoom);
    const maxZoom = zoom ?? DEFAULT_LIMITS.maxZoom;

    if (maxZoom < this.limits.minZoom) {
      throw new Error("maxZoom must be greater than the current minZoom");
    }

    this.setLimit("maxZoom", maxZoom, "zoom");
  }

  setMinPitch(pitch) {
    this.record("setMinPitch", pitch);
    const minPitch = pitch ?? DEFAULT_LIMITS.minPitch;

    if (minPitch < DEFAULT_LIMITS.minPitch) {
      throw new Error("minPitch must be greater than or equal to 0");
    }

    if (minPitch > this.limits.maxPitch) {
      throw new Error("minPitch must be between 0 and the current maxPitch, inclusive");
    }

    this.setLimit("minPitch", minPitch, "pitch");
  }

  setMaxPitch(pitch) {
    this.record("setMaxPitch", pitch);
    const maxPitch = pitch ?? DEFAULT_LIMITS.maxPitch;

    if (maxPitch > MAX_PITCH_THRESHOLD) {
      throw new Error(`maxPitch must be less than or equal to ${MAX_PITCH_THRESHOLD}`);
    }

    if (maxPitch < this.limits.minPitch) {
      throw new Error("maxPitch must be greater than the current minPitch");
    }

    this.setLimit("maxPitch", maxPitch, "pitch");
  }

  // Whether the world is drawn again beyond 180 degrees of longitude.
  // MapLibre takes undefined for true and null for false (setRenderWorldCopies
  // in src/camera/camera_updates.ts).
  setRenderWorldCopies(renderWorldCopies) {
    this.record("setRenderWorldCopies", renderWorldCopies);
    this.renderWorldCopies = worldCopies(renderWorldCopies);
  }

  getRenderWorldCopies() {
    return this.renderWorldCopies;
  }

  // A pixel ratio overrides the device's until it is set to null, and the
  // map resizes (setPixelRatio and getPixelRatio in src/ui/map.ts). The test
  // DOM has no devicePixelRatio; it is taken as 1.
  setPixelRatio(pixelRatio) {
    this.record("setPixelRatio", pixelRatio);
    this.pixelRatio = pixelRatio;
    this.resize();
  }

  getPixelRatio() {
    return this.pixelRatio ?? 1;
  }

  // The canvas takes its container's size, which nothing here has, and since
  // no move is ever in progress here, the events of one fire synchronously,
  // `resize` among them, each carrying `eventData` (resize in src/ui/map.ts).
  resize(eventData = {}) {
    this.record("resize", eventData);
    this.fireAll(["movestart", "move", "resize", "moveend"], eventData);
  }

  getCenter() {
    return this.camera.center;
  }

  getZoom() {
    return this.camera.zoom;
  }

  getBearing() {
    return this.camera.bearing;
  }

  getPitch() {
    return this.camera.pitch;
  }

  getBounds() {
    const { lng, lat } = this.camera.center;
    const [halfWidth, halfHeight] = viewportHalf(this.camera.zoom);

    return {
      getWest: () => lng - halfWidth,
      getSouth: () => lat - halfHeight,
      getEast: () => lng + halfWidth,
      getNorth: () => lat + halfHeight,
    };
  }

  // Every control's onRemove, then the container returned to its state
  // before the constructor, then `remove` (remove in src/ui/map.ts).
  remove() {
    this.record("remove");
    this.controls.forEach(({ control }) => control.onRemove(this));
    this.controls = [];
    this.cleanupContainer();
    this.removed = true;
    this.fire("remove", { type: "remove", target: this });
  }
}

// The checks MapLibre's constructor makes of the options before anything else.
function checkLimits({ minZoom, maxZoom, minPitch, maxPitch }) {
  if (minZoom != null && maxZoom != null && minZoom > maxZoom) {
    throw new Error("maxZoom must be greater than or equal to minZoom");
  }

  if (minPitch != null && maxPitch != null && minPitch > maxPitch) {
    throw new Error("maxPitch must be greater than or equal to minPitch");
  }

  if (minPitch != null && minPitch < DEFAULT_LIMITS.minPitch) {
    throw new Error("minPitch must be greater than or equal to 0");
  }

  if (maxPitch != null && maxPitch > MAX_PITCH_THRESHOLD) {
    throw new Error(`maxPitch must be less than or equal to ${MAX_PITCH_THRESHOLD}`);
  }
}

// renderWorldCopies as MapLibre resolves it: undefined is true, null false.
function worldCopies(value) {
  if (value === undefined) {
    return true;
  }

  return value === null ? false : value;
}

// Half the viewport's width and height, in degrees, at `zoom`.
function viewportHalf(zoom) {
  const scale = 2 ** zoom;
  return [10 / scale, 5 / scale];
}

// A LngLatLike as LngLat.convert takes it: [lng, lat] or { lng, lat }.
function lngLatOf(value) {
  return Array.isArray(value)
    ? { lng: value[0], lat: value[1] }
    : { lng: value.lng, lat: value.lat };
}

// A LngLatBoundsLike as LngLatBounds.convert takes it: [[w, s], [e, n]] or
// [w, s, e, n].
function boundsOf(value) {
  return value.length === 4
    ? [
        [value[0], value[1]],
        [value[2], value[3]],
      ]
    : value.map((corner) => [lngLatOf(corner).lng, lngLatOf(corner).lat]);
}

export { FakeMap as Map };

// The offset, by anchor, that setPopup gives the popup of a marker drawn with
// MapLibre's default pin, so that the popup clears the pin.
const PIN_HEIGHT = 41 - 5.8 / 2;
const PIN_RADIUS = 13.5;
const PIN_LINEAR = PIN_RADIUS / Math.SQRT2;
const DEFAULT_PIN_POPUP_OFFSET = {
  top: [0, 0],
  "top-left": [0, 0],
  "top-right": [0, 0],
  bottom: [0, -PIN_HEIGHT],
  "bottom-left": [PIN_LINEAR, (PIN_HEIGHT - PIN_RADIUS + PIN_LINEAR) * -1],
  "bottom-right": [-PIN_LINEAR, (PIN_HEIGHT - PIN_RADIUS + PIN_LINEAR) * -1],
  left: [PIN_RADIUS, (PIN_HEIGHT - PIN_RADIUS) * -1],
  right: [-PIN_RADIUS, (PIN_HEIGHT - PIN_RADIUS) * -1],
};

// MapLibre resolves an unset or "auto" pitch alignment to the rotation
// alignment, both when it builds a marker and in setPitchAlignment.
function pitchAlignmentFor(alignment, rotationAlignment) {
  return alignment && alignment !== "auto" ? alignment : rotationAlignment;
}

// A class name as DOMTokenList takes it: MapLibre hands names straight to
// classList, which throws on an empty one or one holding whitespace.
function classToken(name) {
  if (name === "" || /\s/.test(name)) {
    throw new Error(`classList refuses the class name ${JSON.stringify(name)}`);
  }

  return name;
}

export class Marker extends Evented {
  constructor(options = {}) {
    super();
    this.options = options;
    this.element = options.element || document.createElement("div");
    this.lngLat = null;
    this.map = null;
    this.popup = null;
    this.calls = [];

    // What the setters below change, starting where MapLibre's constructor
    // leaves it.
    this.opacity = options.opacity === undefined ? "1" : String(options.opacity);
    this.rotationAlignment = options.rotationAlignment || "auto";
    this.pitchAlignment = pitchAlignmentFor(options.pitchAlignment, this.rotationAlignment);
    this.subpixelPositioning = options.subpixelPositioning || false;
    // MapLibre lifts its default pin so that the tip, not the middle, is on
    // the coordinate. An element of the marker's own is not moved.
    this.offset = options.offset || (options.element ? [0, 0] : [0, -14]);

    // The classes MapLibre adds to the element: `className` split on single
    // spaces, so two spaces in a row reach classList as an empty name.
    const names = options.className ? options.className.split(" ") : [];
    this.classes = new Set(names.map(classToken));
  }

  // The marker's popup moves with it (setLngLat in src/ui/marker.ts).
  setLngLat(lngLat) {
    this.calls.push(["setLngLat", lngLat]);
    this.lngLat = lngLatOf(lngLat);

    if (this.popup) {
      this.popup.setLngLat(this.lngLat);
    }

    return this;
  }

  getLngLat() {
    return this.lngLat;
  }

  getElement() {
    return this.element;
  }

  // MapLibre takes the marker off any map first, puts the element in the
  // canvas container, and toggles the marker's popup from the map's own
  // `click`, not from the element's (addTo in src/ui/marker.ts).
  addTo(map) {
    this.remove();
    this.map = map;
    map.markers.add(this);
    map.getCanvasContainer().appendChild(this.element);
    map.on("click", this.onMapClick);
    return this;
  }

  // Takes the marker's element and popup off the map with it.
  remove() {
    if (this.map) {
      this.map.off("click", this.onMapClick);
      this.map.markers.delete(this);
    }

    this.map = null;
    this.element.remove();

    if (this.popup) {
      this.popup.remove();
    }

    return this;
  }

  // MapLibre's _onMapClick: a map click that started on this marker's element
  // toggles its popup.
  onMapClick = (event) => {
    if (this.popup && this.element.contains(event.originalEvent.target)) {
      this.togglePopup();
    }
  };

  // Replacing or clearing the popup closes the one attached before. A popup
  // without an offset of its own is given one that clears the marker: for
  // MapLibre's default pin, one per anchor, and otherwise the marker's own
  // offset (setPopup in src/ui/marker.ts).
  setPopup(popup) {
    if (this.popup) {
      this.popup.remove();
      this.popup = null;
    }

    if (popup) {
      if (!("offset" in popup.options)) {
        popup.options.offset = this.options.element ? this.offset : DEFAULT_PIN_POPUP_OFFSET;
      }

      this.popup = popup;
    }

    return this;
  }

  getPopup() {
    return this.popup;
  }

  togglePopup() {
    if (!this.popup) {
      return this;
    }

    if (this.popup.isOpen()) {
      this.popup.remove();
    } else {
      this.popup.setLngLat(this.lngLat);
      this.popup.addTo(this.map);
    }

    return this;
  }

  setOffset(offset) {
    this.calls.push(["setOffset", offset]);
    this.offset = offset;
    return this;
  }

  setDraggable(draggable) {
    this.calls.push(["setDraggable", draggable]);
    return this;
  }

  setRotation(rotation) {
    this.calls.push(["setRotation", rotation]);
    return this;
  }

  // Called with no opacity, MapLibre resets it to its default.
  setOpacity(opacity) {
    this.calls.push(["setOpacity", opacity]);
    this.opacity = opacity === undefined ? "1" : String(opacity);
    return this;
  }

  setRotationAlignment(alignment) {
    this.calls.push(["setRotationAlignment", alignment]);
    this.rotationAlignment = alignment || "auto";
    return this;
  }

  setPitchAlignment(alignment) {
    this.calls.push(["setPitchAlignment", alignment]);
    this.pitchAlignment = pitchAlignmentFor(alignment, this.rotationAlignment);
    return this;
  }

  setSubpixelPositioning(value) {
    this.calls.push(["setSubpixelPositioning", value]);
    this.subpixelPositioning = value;
    return this;
  }
}

export class Popup extends Evented {
  constructor(options = {}) {
    super();
    // MapLibre copies the options it is given, and its setters write to the
    // copy.
    this.options = { ...options };
    this.lngLat = null;
    this.html = null;
    this.map = null;
    this.calls = [];
    // The classes on the popup's container, which exists only while the
    // popup is open.
    this.classes = null;
  }

  setLngLat(lngLat) {
    this.lngLat = lngLat;
    return this;
  }

  // MapLibre replaces the content node's children, which loses whatever the
  // user had scrolled or selected in it, and with `focusAfterOpen` moves
  // focus to its first focusable element.
  setHTML(html) {
    this.calls.push(["setHTML", html]);
    this.html = html;
    return this;
  }

  // MapLibre fires `open` at the very end of addTo, synchronously, so a
  // listener attached once addTo has returned never hears it.
  addTo(map) {
    if (this.map) {
      this.remove();
    }

    this.map = map;
    map.popups.add(this);

    // MapLibre closes a popup on its own on a map click unless the options
    // turn `closeOnClick` off, on a camera move if they turn `closeOnMove` on,
    // and when the map is removed (addTo in src/ui/popup.ts). Its close button
    // is not modelled.
    if (!("closeOnClick" in this.options) || this.options.closeOnClick) {
      map.on("click", this.onClose);
    }

    if (this.options.closeOnMove) {
      map.on("move", this.onClose);
    }

    map.on("remove", this.onClose);

    // MapLibre splits `className` on single spaces when it builds the
    // container, so two spaces in a row reach classList as an empty name.
    const names = this.options.className ? this.options.className.split(" ") : [];
    this.classes = new Set(names.map(classToken));
    this.fire("open");
    return this;
  }

  isOpen() {
    return this.map !== null;
  }

  // `close` fires only when the popup was on a map.
  remove() {
    if (this.map) {
      ["click", "move", "remove"].forEach((type) => this.map.off(type, this.onClose));
      this.map.popups.delete(this);
      this.map = null;
      this.classes = null;
      this.fire("close");
    }

    return this;
  }

  onClose = () => {
    this.remove();
  };

  setMaxWidth(maxWidth) {
    this.options.maxWidth = maxWidth;
    return this;
  }

  setOffset(offset) {
    this.options.offset = offset;
    return this;
  }

  // Returns nothing in MapLibre, unlike the other setters.
  setSubpixelPositioning(value) {
    this.options.subpixelPositioning = value;
  }

  // Both work on the container, so they do nothing while the popup is closed.
  addClassName(name) {
    if (this.classes) {
      this.classes.add(classToken(name));
    }

    return this;
  }

  removeClassName(name) {
    if (this.classes) {
      this.classes.delete(classToken(name));
    }

    return this;
  }
}

// MapLibre's controls build an element when added to a map and take it out of
// the page when removed.
class Control {
  constructor(options = {}) {
    this.options = options;
    this.element = null;
  }

  onAdd() {
    this.element = document.createElement("div");
    this.element.className = "maplibregl-ctrl";
    return this.element;
  }

  onRemove() {
    this.element.remove();
  }
}

export class NavigationControl extends Control {}
export class GeolocateControl extends Control {}
export class FullscreenControl extends Control {}
export class GlobeControl extends Control {}
export class TerrainControl extends Control {}

// The two controls the runtime builds that name a corner of their own
// (getDefaultPosition in src/ui/control/scale_control.ts and
// attribution_control.ts).
export class ScaleControl extends Control {
  getDefaultPosition() {
    return "bottom-left";
  }
}

export class AttributionControl extends Control {
  getDefaultPosition() {
    return "bottom-right";
  }
}
