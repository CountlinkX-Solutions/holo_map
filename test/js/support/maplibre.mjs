// Stands in for maplibre-gl in the runtime unit tests.
//
// It models MapLibre GL JS 6.19.0, the oldest version HoloMap supports. The
// files named below are in that version's src/, and 6.20.0 behaves the same in
// every method modelled here.
//
// Every class records the calls the runtime makes and keeps just the state
// those calls imply (the sources, the layer stack, images, the style's global
// state, projection, sprite, glyphs and font faces, controls in their
// corners, the camera and its limits, markers and popups on the map, a
// marker's popup and alignment, a popup's options and classes), so a test can
// assert both on what was asked and on what a real map would now hold.
// Nothing here renders, fetches or parses.
//
// MapLibre's events are driven by hand: `map.loadStyle()` plays a style
// arriving, which either diffs it into the current style or loads it as a new
// one and emits `style.load`, and `fire()` emits any other event. Clicks can
// also go through the DOM: one dispatched on a marker's element bubbles to the
// map's canvas container, which turns it into the map's `click` as MapLibre
// does. The camera methods fire their own events, synchronously, as MapLibre
// does. The geolocate and fullscreen controls fire theirs when a test plays
// the browser answering or changing (see the controls at the end).
//
// As in MapLibre, the style methods throw "Style is not done loading." until
// a style has loaded, and again while setStyle rebuilds the style. setStyle
// diffs, rebuilds and calls `transformStyle` as MapLibre's does (see the style
// section below). `map.loseContext()` and `map.restoreContext()` play the
// browser taking the WebGL context away and giving it back, and what MapLibre
// does to the style then (see the WebGL context section below).
//
// A custom layer is kept as the object it is, out of what serialize()
// describes, and `map.renderFrame()` plays a frame calling its prerender and
// render (see addCustomLayer and diffedStack).
//
// `map.transform()` plays a request going through the map's request
// transform, and `map.requestImages()` a tile asking for its images, which
// reach the missing image resolver (see the requests and images section).
// `addProtocol` keeps a load function per scheme for the whole module, as
// MapLibre's does.
//
// The queries and the camera math answer with MapLibre's own types (LngLat,
// LngLatBounds, Point) over a fixed viewport, and find the features a test
// sets in `renderedFeatures` or puts in a GeoJSON source's data (see the
// queries section below).

// Every Map constructed, oldest first.
export const maps = [];

// The source types with setTiles and setUrl.
const TILED_SOURCES = ["vector", "raster", "raster-dem"];

// The light's properties, and the transitions of those that move to a new
// value over time (light in the style spec's src/reference/v8.json).
const LIGHT_PROPERTIES = [
  "anchor",
  ...["position", "color", "intensity"].flatMap((name) => [name, `${name}-transition`]),
];

// The settings MapLibre keeps in its module, for every map it builds, with
// its defaults outside Safari: one worker, and 16 image requests at a time
// (WorkerPool.workerCount in src/util/worker_pool.ts, config in
// src/util/config.ts, setTrustedTypesPolicy in src/util/trusted_types.ts).
// `globalCalls` records each call that sets one, prewarm() and each Map built,
// in order.
export const globalCalls = [];

export let workerUrl = null;
export let trustedTypesPolicy;
let workerCount = 1;
let maxParallelImageRequests = 16;

export function setWorkerUrl(url) {
  globalCalls.push(["setWorkerUrl", url]);
  workerUrl = url;
}

export function setWorkerCount(count) {
  globalCalls.push(["setWorkerCount", count]);
  workerCount = count;
}

export function getWorkerCount() {
  return workerCount;
}

export function setMaxParallelImageRequests(count) {
  globalCalls.push(["setMaxParallelImageRequests", count]);
  maxParallelImageRequests = count;
}

export function getMaxParallelImageRequests() {
  return maxParallelImageRequests;
}

export function setTrustedTypesPolicy(policy) {
  globalCalls.push(["setTrustedTypesPolicy", policy]);
  trustedTypesPolicy = policy;
}

// Starts the workers ahead of the first map, and keeps them once the last
// map is gone (prewarm in src/util/global_worker_pool.ts).
export function prewarm() {
  globalCalls.push(["prewarm"]);
}

// The package version, as maplibre-gl 6.19.0 returns it (getVersion in its
// src/index.ts reads it from package.json).
export function getVersion() {
  return "6.19.0";
}

// MapLibre's Event and ErrorEvent (src/util/evented.ts): an event of a type,
// with the data it is built from as fields of its own, and an `error` event
// carrying the error.
export class Event {
  constructor(type, data = {}) {
    Object.assign(this, data);
    this.type = type;
  }
}

export class ErrorEvent extends Event {
  constructor(error, data = {}) {
    super("error", { error, ...data });
  }
}

// The error a request whose response is not ok fails with, or one the
// browser could not make, with status 0 (AJAXError and makeFetchRequest in
// src/util/ajax.ts).
export class AJAXError extends Error {
  constructor(status, statusText, url, body) {
    super(`AJAXError: ${statusText} (${status}): ${url}`);
    this.status = status;
    this.statusText = statusText;
    this.url = url;
    this.body = body;
  }
}

// The load functions addProtocol registered, by scheme (addProtocol and
// removeProtocol in src/source/protocol_crud.ts). MapLibre keeps them in the
// module's config (config.REGISTERED_PROTOCOLS in src/util/config.ts), for
// every map the module builds: a second copy of the module, as a second page
// bundle carries, has protocols of its own.
export const protocols = {};

export function addProtocol(customProtocol, loadFn) {
  protocols[customProtocol] = loadFn;
}

export function removeProtocol(customProtocol) {
  delete protocols[customProtocol];
}

// The load function for a URL's scheme, the part before "://" (getProtocol,
// which makeRequest in src/util/ajax.ts asks for every URL that is not http,
// https or file). MapLibre does not export it; a test asks it what a request
// would reach.
export function getProtocol(url) {
  return protocols[url.substring(0, url.indexOf("://"))];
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

// MapLibre's LngLat (src/geo/lng_lat.ts). Its constructor refuses a NaN and a
// latitude beyond either pole.
export class LngLat {
  constructor(lng, lat) {
    if (Number.isNaN(Number(lng)) || Number.isNaN(Number(lat))) {
      throw new Error(`Invalid LngLat object: (${lng}, ${lat})`);
    }

    this.lng = Number(lng);
    this.lat = Number(lat);

    if (this.lat > 90 || this.lat < -90) {
      throw new Error("Invalid LngLat latitude value: must be between -90 and 90");
    }
  }

  toArray() {
    return [this.lng, this.lat];
  }

  // A LngLatLike: a LngLat, [lng, lat], or an object with `lng` (or `lon`)
  // and `lat`.
  static convert(input) {
    if (input instanceof LngLat) {
      return input;
    }

    if (Array.isArray(input)) {
      return new LngLat(input[0], input[1]);
    }

    return new LngLat("lng" in input ? input.lng : input.lon, input.lat);
  }
}

// MapLibre's LngLatBounds (src/geo/lng_lat_bounds.ts), built from its
// south-west and north-east corners.
export class LngLatBounds {
  constructor(southWest, northEast) {
    this._sw = LngLat.convert(southWest);
    this._ne = LngLat.convert(northEast);
  }

  getWest() {
    return this._sw.lng;
  }

  getSouth() {
    return this._sw.lat;
  }

  getEast() {
    return this._ne.lng;
  }

  getNorth() {
    return this._ne.lat;
  }

  toArray() {
    return [this._sw.toArray(), this._ne.toArray()];
  }
}

// The Point MapLibre exports, @mapbox/point-geometry's: a screen position in
// pixels from the container's top-left corner.
export class Point {
  constructor(x, y) {
    this.x = x;
    this.y = y;
  }

  // A PointLike: a Point, [x, y], or an object with `x` and `y`.
  static convert(input) {
    if (input instanceof Point) {
      return input;
    }

    if (Array.isArray(input)) {
      return new Point(Number(input[0]), Number(input[1]));
    }

    if (input && input.x !== undefined && input.y !== undefined) {
      return new Point(Number(input.x), Number(input.y));
    }

    throw new Error("Expected [x, y] or {x, y} point format");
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

  // A listener that is taken off once it has heard one event.
  once(type, listener) {
    const wrapper = (event) => {
      this.off(type, wrapper);
      listener(event);
    };

    this.handlers.push({ type, listener: wrapper });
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

  // Whether anything listens for `type`, a listener added with once among
  // them (listens in src/util/evented.ts).
  listens(type) {
    return this.handlers.some((handler) => handler.type === type);
  }
}

// The projection names MapLibre builds a projection for
// (createProjectionFromName in src/geo/projection/projection_factory.ts).
const PROJECTIONS = ["mercator", "globe", "vertical-perspective"];

// The camera limits MapLibre falls back to (src/ui/map.ts).
const DEFAULT_LIMITS = { minZoom: -2, maxZoom: 22, minPitch: 0, maxPitch: 60 };
const MAX_PITCH_THRESHOLD = 180;

// A camera's padding before anything sets it, and its vertical field of
// view, in degrees, which setVerticalFieldOfView keeps between 0.1 and 150
// (createCameraViewState in src/camera/camera_view_state.ts, setFov in
// src/camera/camera_updates.ts).
const NO_PADDING = { top: 0, bottom: 0, left: 0, right: 0 };
const DEFAULT_FOV = (0.6435011087932844 * 180) / Math.PI;
const FOV_RANGE = [0.1, 150];

// The pitch above which MapLibre filters raster layers anisotropically, and
// the range it takes (defaultAnisotropicFilterPitch, defaultMinPitch and
// maxPitchThreshold in src/ui/map.ts).
const DEFAULT_ANISOTROPIC_PITCH = 20;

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

// scrollZoom's enable() does nothing while the handler is on, so new settings
// reach it only through disable() first (enable in
// src/ui/handler/scroll_zoom.ts). Its trackpad and wheel zoom rates are set
// apart, and its setters take no default for undefined.
class ScrollZoomHandler extends Handler {
  constructor(map, name) {
    super(map, name);
    this.zoomRate = 1 / 100;
    this.wheelZoomRate = 1 / 450;
  }

  enable(settings) {
    if (this.enabled) {
      this.map.record(`${this.name}.enable`, settings);
      return;
    }

    super.enable(settings);
  }

  setZoomRate(zoomRate) {
    this.map.record(`${this.name}.setZoomRate`, zoomRate);
    this.zoomRate = zoomRate;
  }

  setWheelZoomRate(wheelZoomRate) {
    this.map.record(`${this.name}.setWheelZoomRate`, wheelZoomRate);
    this.wheelZoomRate = wheelZoomRate;
  }
}

// A handler whose rotation can be switched off on its own: the keyboard's
// Shift and arrow keys, and touchZoomRotate's two fingers, which still pan
// or zoom. The switch holds while the handler turns off and on
// (disableRotation and enableRotation in src/ui/handler/keyboard.ts and
// src/ui/handler/shim/two_fingers_touch.ts).
class RotatingHandler extends Handler {
  constructor(map, name) {
    super(map, name);
    this.rotationDisabled = false;
  }

  disableRotation() {
    this.map.record(`${this.name}.disableRotation`);
    this.rotationDisabled = true;
  }

  enableRotation() {
    this.map.record(`${this.name}.enableRotation`);
    this.rotationDisabled = false;
  }
}

// A pinch's zoom rate and the zoom it must reach before it zooms, each back
// to its default for undefined (setZoomRate and setZoomThreshold in
// src/ui/handler/two_fingers_touch.ts).
const TOUCH_ZOOM_RATE = 1;
const TOUCH_ZOOM_THRESHOLD = 0.1;

class TouchZoomRotateHandler extends RotatingHandler {
  constructor(map, name) {
    super(map, name);
    this.zoomRate = TOUCH_ZOOM_RATE;
    this.zoomThreshold = TOUCH_ZOOM_THRESHOLD;
  }

  setZoomRate(zoomRate) {
    this.map.record(`${this.name}.setZoomRate`, zoomRate);
    this.zoomRate = zoomRate ?? TOUCH_ZOOM_RATE;
  }

  setZoomThreshold(zoomThreshold) {
    this.map.record(`${this.name}.setZoomThreshold`, zoomThreshold);
    this.zoomThreshold = zoomThreshold ?? TOUCH_ZOOM_THRESHOLD;
  }
}

const HANDLER_CLASSES = {
  scrollZoom: ScrollZoomHandler,
  keyboard: RotatingHandler,
  touchZoomRotate: TouchZoomRotateHandler,
};

class FakeMap extends Evented {
  // As MapLibre's constructor does: the options are checked before anything
  // else, the camera jumps to the one they describe, and the container is set
  // up before the WebGL2 context is asked for. Since 6.7.0 a context that
  // cannot be created throws GPUInitializationError, once the container has
  // been returned to its state before the constructor (_cleanupContainer).
  constructor(options) {
    super();
    globalCalls.push(["Map"]);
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
    // The style's own top-level keys, such as its sprite, glyphs and sky, as
    // the style that loaded last gave them or a diff left them.
    this.stylesheet = null;
    // The globalState option, which setStyle hands a style it is not given
    // one for (_initialGlobalState in src/ui/map.ts).
    this.initialGlobalState = options.globalState;
    // The style object's global state, and the values it sets over the
    // defaults of the style's `state` (_globalState and _initialGlobalState
    // in src/style/style.ts). A new style object starts with both empty.
    this.globalState = {};
    this.styleInitialGlobalState = options.globalState ?? {};
    // The type the style object's projection was built from, a name or an
    // expression, or null while a new style object has none.
    this.projection = null;
    // The properties the style object's light has set, or null while a new
    // style object has no light (light in src/style/style.ts).
    this.light = null;
    // Whether the map has a style object, loaded or not. setStyle diffs only
    // then (setStyle in src/ui/map.ts).
    this.hasStyle = Boolean(options.style);
    // The style object itself (map.style), here a token for it, or null. The
    // errors the style object reports reach the map carrying it as `style`
    // (setEventedParent in _updateStyle, src/ui/map.ts).
    this.style = options.style ? {} : null;
    // The style given to the constructor is still on its way.
    this.styleLoaded = false;
    this.styleRequest = { diff: false, style: options.style, options: {} };
    // The requests for a style URL to diff that have not ended, the latest
    // last, and the one MapLibre holds to abort (see _diffStyleRequest).
    this.diffRequests = [];
    this.heldDiffRequest = null;
    // What the style asked the network for, as [resource, url]: its sprite
    // when it loads or a diff changes it, and its glyph URL when it comes
    // into use. MapLibre requests glyph ranges as tiles need them, from a
    // glyph manager each new style starts empty.
    this.requests = [];
    // The warnings MapLibre logs with warnOnce, once per page, kept here so a
    // test can read them.
    this.warnings = [];
    // The request transform (_requestManager), and every request it saw (see
    // transform).
    this.transformRequestFn = options.transformRequest ?? null;
    this.transformed = [];
    this.missingImageResolver = null;
    this.controls = [];
    this.markers = new Set();
    this.popups = new Set();
    this.removed = false;
    // The debug toggles that have been set (see showTileBoundaries).
    this.debug = {};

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
      roll: options.roll ?? 0,
      elevation: options.elevation ?? 0,
      padding: { ...NO_PADDING },
      fov: DEFAULT_FOV,
    });
    // Whether the camera keeps its centre on the ground, and how close to
    // north a bearing snaps back to it (defaultOptions in src/ui/map.ts).
    this.centerClampedToGround = options.centerClampedToGround ?? true;
    this.bearingSnap = options.bearingSnap ?? 7;
    // The options a built map changes with a setter, or a property of its
    // own, as MapLibre's constructor reads them (src/ui/map.ts).
    this.zoomSnap = options.zoomSnap ?? 0;
    this.anisotropicFilterPitch = options.anisotropicFilterPitch ?? DEFAULT_ANISOTROPIC_PITCH;
    this.cancelPendingTileRequestsWhileZooming =
      (options.cancelPendingTileRequestsWhileZooming ?? true) === true;

    // Features a test places under the pointer, by layer id, for the layer
    // events a click delegates.
    this.featuresUnderPointer = {};
    // The features a test has the map render, each with the `layer` it was
    // drawn in, for queryRenderedFeatures.
    this.renderedFeatures = [];
    // What queryTerrainElevation reports while the map has terrain.
    this.elevation = 0;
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

    // And with `maplibreLogo`, the logo, in `logoPosition` or the logo's own
    // corner.
    if (options.maplibreLogo) {
      this.placeControl(new LogoControl(), options.logoPosition ?? "bottom-left");
    }

    // The constructor asks for its style last, and a style given by URL goes
    // through the request transform before the constructor returns (see
    // requestStyle).
    if (typeof options.style === "string") {
      this.requestStyle(options.style);
    }

    maps.push(this);
  }

  // What _setupContainer builds inside the container. MapLibre gives the
  // container the class its stylesheet lays the map out with, and listens
  // for its `scroll`. It puts marker elements in the canvas container, and
  // makes its own `click` from DOM clicks that bubble up to it, through a
  // listener in the bubble phase. An interactive map's canvas container has
  // the class that gives it a grab cursor, and its canvas a place in the tab
  // order. The control container holds one element per corner, with
  // MapLibre's class names.
  setupContainer(container, interactive) {
    this.container = container;
    container.classList.add("maplibregl-map");
    this.onMapScroll = () => {};
    this.canvasContainer = document.createElement("div");
    this.canvasContainer.className = interactive
      ? "maplibregl-canvas-container maplibregl-interactive"
      : "maplibregl-canvas-container";
    this.canvasContainer.addEventListener("click", (event) => this.click(event));
    container.appendChild(this.canvasContainer);

    this.canvas = document.createElement("canvas");
    this.canvas.className = "maplibregl-canvas";
    // The canvas's WebGL2 context, which getContext answers with as a
    // browser's canvas does once it has one, and which MapLibre hands a
    // custom layer (map.painter.context.gl).
    this.gl = { canvas: this.canvas };
    this.canvas.getContext = (type) => (type === "webgl2" ? this.gl : null);
    this.canvas.setAttribute("tabindex", interactive ? "0" : "-1");
    this.canvasContainer.appendChild(this.canvas);
    this.setupCanvasImage();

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
    container.addEventListener("scroll", this.onMapScroll);
  }

  // What toDataURL and toBlob read from the canvas. MapLibre asks for a WebGL
  // context without preserveDrawingBuffer unless the options'
  // canvasContextAttributes ask for it, and the browser clears such a
  // canvas's drawing buffer once it has shown a frame, so a read outside the
  // frame finds it blank, here an image of no bytes. renderFrame() draws a
  // frame and fires `render` while it is there. `imageBytes` sizes the image
  // a read makes, and `unsupportedImageTypes` lists the formats the browser
  // does not write, for which it writes a PNG. A canvas of no pixels makes no
  // image: toDataURL answers "data:," and toBlob hands over null.
  setupCanvasImage() {
    const attributes = this.options.canvasContextAttributes || {};
    this.preserveDrawingBuffer = Boolean(attributes.preserveDrawingBuffer);
    this.drawn = false;
    this.imageBytes = 64;
    this.unsupportedImageTypes = [];
    this.canvas.width = 800;
    this.canvas.height = 400;
    this.canvas.toDataURL = (type, quality) => this.readCanvas(type, quality);
    this.canvas.toBlob = (callback, type, quality) => {
      const url = this.readCanvas(type, quality);
      const blob =
        url === "data:,"
          ? null
          : new Blob([Buffer.from(url.slice(url.indexOf(",") + 1), "base64")], {
              type: url.slice(5, url.indexOf(";")),
            });
      setTimeout(() => callback(blob), 0);
    };
  }

  readCanvas(type = "image/png") {
    if (this.canvas.width === 0 || this.canvas.height === 0) {
      return "data:,";
    }

    const written = this.unsupportedImageTypes.includes(type) ? "image/png" : type;
    const shown = this.drawn || this.preserveDrawingBuffer;
    const image = shown ? Buffer.from("x".repeat(this.imageBytes)).toString("base64") : "";

    return `data:${written};base64,${image}`;
  }

  // _cleanupContainer, which both a failed constructor and remove() run. It
  // takes the class and the listener off the container the map was built on,
  // whatever has been built on that container since.
  cleanupContainer() {
    this.canvasContainer.remove();
    this.controlContainer.remove();
    this.container.removeEventListener("scroll", this.onMapScroll);
    this.container.classList.remove("maplibregl-map");
  }

  // --- requests and images ---------------------------------------------------

  // transformRequest in src/util/request_manager.ts: what the map's request
  // transform answers for a request, or {url} when there is none or it
  // answers nothing. MapLibre calls it just before each request it makes; a
  // test plays one by calling this, and reads every call in `transformed`.
  transform(url, resourceType) {
    const params = (this.transformRequestFn && this.transformRequestFn(url, resourceType)) || {
      url,
    };
    this.transformed.push([url, resourceType, params]);
    return params;
  }

  setTransformRequest(transformRequest) {
    this.record("setTransformRequest", transformRequest);
    this.transformRequestFn = transformRequest;
    return this;
  }

  getTransformRequest() {
    return this.transformRequestFn;
  }

  // The map keeps the resolver, and hands it to every style it builds
  // (setMissingStyleImageResolver in src/ui/map.ts).
  setMissingStyleImageResolver(resolver) {
    this.record("setMissingStyleImageResolver", resolver);
    this.missingImageResolver = resolver;
    return this;
  }

  // _getImagesForIds in src/render/image_manager.ts, for a tile that needs
  // the images `ids`: the resolver is handed each one the style lacks, inside
  // Array.from, and awaited with Promise.allSettled, and each still missing
  // then fires `styleimagemissing`. Answers the ids the style holds.
  async requestImages(ids) {
    const resolver = this.missingImageResolver;
    const unresolved = ids.filter((id) => !this.images.has(id));

    if (resolver) {
      await Promise.allSettled(Array.from(unresolved, (id) => resolver(id)));
    }

    ids
      .filter((id) => !this.images.has(id))
      .forEach((id) => this.fire("styleimagemissing", { type: "styleimagemissing", id }));

    return ids.filter((id) => this.images.has(id));
  }

  // One frame MapLibre draws, ending in `render`, for its custom layers (drawCustom in
  // src/webgl/draw/draw_custom.ts): the offscreen pass calls each one's
  // prerender, on its object, and then the translucent pass its render, each
  // with the WebGL context and the frame's projection.
  renderFrame() {
    const custom = this.layers.filter((layer) => layer.type === "custom");
    const frame = {
      modelViewProjectionMatrix: IDENTITY,
      defaultProjectionData: { mainMatrix: IDENTITY },
    };

    custom.forEach(({ implementation }) => {
      const { prerender } = implementation;

      if (prerender) {
        prerender.call(implementation, this.gl, frame);
      }
    });

    custom.forEach(({ implementation }) => implementation.render(this.gl, frame));

    // MapLibre fires `render` once it has drawn the frame, while the canvas
    // still holds it.
    this.drawn = true;

    try {
      this.fire("render", { type: "render", target: this });
    } finally {
      this.drawn = false;
    }
  }

  triggerRepaint() {
    this.record("triggerRepaint");
  }

  getCanvasContainer() {
    return this.canvasContainer;
  }

  getContainer() {
    return this.container;
  }

  // --- debug toggles ---------------------------------------------------------
  //
  // Properties of the map, false until set, with no option and no setter
  // method (src/ui/map.ts). Each records a new value, which MapLibre draws
  // again for. Turning showCollisionBoxes on generates the boxes for the
  // style's tiles (style._generateCollisionBoxes), which throws a TypeError
  // while the map has no style, once the property is set.

  get showTileBoundaries() {
    return Boolean(this.debug.showTileBoundaries);
  }

  set showTileBoundaries(value) {
    this.toggleDebug("showTileBoundaries", value);
  }

  get showPadding() {
    return Boolean(this.debug.showPadding);
  }

  set showPadding(value) {
    this.toggleDebug("showPadding", value);
  }

  get showOverdrawInspector() {
    return Boolean(this.debug.showOverdrawInspector);
  }

  set showOverdrawInspector(value) {
    this.toggleDebug("showOverdrawInspector", value);
  }

  get showCollisionBoxes() {
    return Boolean(this.debug.showCollisionBoxes);
  }

  set showCollisionBoxes(value) {
    if (!this.toggleDebug("showCollisionBoxes", value) || !value) {
      return;
    }

    if (!this.style) {
      throw new TypeError("Cannot read properties of null (reading '_generateCollisionBoxes')");
    }

    this.record("generateCollisionBoxes");
  }

  // Sets a debug toggle to `value`, unless it holds it. Says whether it did.
  toggleDebug(name, value) {
    if (this.debug[name] === value) {
      return false;
    }

    this.debug[name] = value;
    this.record(name, value);
    return true;
  }

  getCanvas() {
    return this.canvas;
  }

  // As createMapHandlers builds them: a handler `interactive` covers is
  // enabled with its option when the map is interactive and the option is
  // truthy, and cooperative gestures whenever their option is.
  createHandlers(options) {
    INTERACTIVE_HANDLERS.forEach((name) => {
      this[name] = new (HANDLER_CLASSES[name] || Handler)(this, name);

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
  // Given an event object, as MapLibre's fire is, emits it under its own
  // type, and logs an ErrorEvent nobody listens to with console.error
  // (fire in src/util/evented.ts).
  fire(type, event = {}, layer = null) {
    if (typeof type === "object") {
      const fired = type;
      fired.target = this;

      if (this.handlers.some((handler) => handler.type === fired.type)) {
        super.fire(fired.type, fired);
      } else if (fired instanceof ErrorEvent) {
        console.error(fired.error);
      }

      return;
    }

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
  // setStyle call before it, `style` standing for the JSON. A URL setStyle was
  // to diff is diffed once its JSON arrives (_diffStyle in src/ui/map.ts).
  // Any other style is loaded as a new style (load below). In MapLibre a
  // style object to rebuild from arrives a frame after setStyle (loadJSON in
  // src/style/style.ts); here it arrives when a test plays it, and is the
  // object setStyle was given unless the test passes another. Given `url`, it
  // plays the JSON of the request for that URL to diff that is still on its
  // way, one a later setStyle could not abort (see _diffStyleRequest).
  loadStyle(style, url) {
    if (url !== undefined) {
      this.loadDiffRequest(style, url);
      return;
    }

    const request = this.styleRequest || {};
    this.styleRequest = null;
    const given = request.style && typeof request.style === "object" ? request.style : {};
    const json = style ?? given;

    if (request.diff) {
      this.endDiffRequest(request);
      this.updateDiff(json, request.options);
      return;
    }

    this.load(json, request.options || {}, request.previous);
  }

  loadDiffRequest(style, url) {
    const request = this.diffRequests.find((each) => each.style === url && !each.aborted);

    if (!request) {
      throw new Error(`loadStyle: no style request for ${url} is in flight`);
    }

    if (this.styleRequest === request) {
      this.styleRequest = null;
    }

    this.endDiffRequest(request);
    this.updateDiff(style, request.options);
  }

  // Plays the style request in flight failing with `error` before any JSON
  // arrives: an AJAXError for a response that is not ok, or with status 0
  // for a request the browser could not make, or a SyntaxError for a body
  // that is not JSON. A URL setStyle was fetching to diff fails in _diffStyle
  // (src/ui/map.ts), which fires the error on the map, with nothing else on
  // the event, and the style on the map stays as it was. Any other URL, the
  // first style's among them, fails in loadURL (src/style/style.ts), which
  // fires it on the new style object, so that it reaches the map carrying
  // the style, and the style object stays empty and never loads.
  failStyle(error) {
    const request = this.styleRequest;

    if (!request) {
      throw new Error("failStyle: no style request is in flight");
    }

    this.styleRequest = null;

    if (request.diff) {
      this.endDiffRequest(request);
    }

    this.reportError(error, request.diff ? {} : { style: this.style });
  }

  // The style request a URL setStyle is fetching to diff, or null
  // (_diffStyleRequest in src/ui/map.ts, the AbortController of that fetch).
  // MapLibre sets it back to null as the fetch ends, before it diffs the JSON
  // that arrived or reports the failure. It does so for whichever request
  // ends, so a request a later setStyle aborted clears the later one's.
  get _diffStyleRequest() {
    return this.heldDiffRequest;
  }

  // A request to diff ending: _diffStyle sets _diffStyleRequest back to null,
  // whatever request it holds.
  endDiffRequest(request) {
    const at = this.diffRequests.indexOf(request);

    if (at !== -1) {
      this.diffRequests.splice(at, 1);
    }

    this.heldDiffRequest = null;
  }

  // `this._diffStyleRequest?.abort()` in setStyle's _diffStyle and in
  // _updateStyle. The fetch of the request aborted rejects with an AbortError,
  // and the request ends in _diffStyle's catch, which reports nothing, a few
  // microtasks later, before anything else runs.
  abortDiffRequest() {
    const request = this.heldDiffRequest;

    if (!request) {
      return;
    }

    request.aborted = true;
    queueMicrotask(() => {
      if (this.diffRequests.includes(request)) {
        this.endDiffRequest(request);
      }
    });
  }

  // The request for a style `url`, which loadURL (src/style/style.ts) and
  // _diffStyle (src/ui/map.ts) each make through the request transform. Each
  // awaits the transform inside a try, so an error it throws is caught and
  // reported, as the request's failure, before setStyle or the constructor
  // returns; a promise it answers with that rejects is reported once it has.
  // loadURL leaves unreported the rejection of a request that a newer one
  // has replaced. (_diffStyle reports it all the same; that is not
  // modelled.)
  requestStyle(url) {
    const request = this.styleRequest;
    let params;

    try {
      params = this.transform(url, "Style");
    } catch (error) {
      this.failStyle(error);
      return;
    }

    if (params && typeof params.then === "function") {
      params.then(undefined, (error) => {
        if (this.styleRequest === request) {
          this.failStyle(error);
        }
      });
    }
  }

  // _load in src/style/style.ts: the style the transform returns, if one was
  // given, is validated, and one that fails is reported and never loads.
  // Otherwise its global state is set first, its projection, or mercator, is
  // put in place, which fires `projectiontransition` whatever the projection
  // was, and its sources, sprite, glyphs, layers, sky and terrain replace
  // whatever the previous style held, and `styledata` and `style.load` fire.
  load(json, options = {}, previous = undefined) {
    const next = options.transformStyle ? options.transformStyle(previous, json) : json;

    if (options.validate !== false && this.reportStyleErrors(next)) {
      return;
    }

    const { sources = {}, layers = [] } = next;

    this.stylesheet = { ...next };
    this.styleLoaded = true;
    this.light = withoutUndefined({ ...next.light });
    this.setGlobalState(next.state ?? null);
    this.putProjection(next.projection?.type || "mercator");
    this.sources = new Map(
      Object.entries(sources).map(([id, spec]) => [id, this.sourceObject(id, spec)]),
    );
    this.requestResources(next.sprite, next.glyphs);
    this.layers = layers.map(copyLayer);
    this.useTerrain(next.terrain);
    this.fire("styledata", { dataType: "style" });
    this.fire("style.load");
  }

  requestResources(sprite, glyphs) {
    if (sprite) {
      this.requests.push(["sprite", sprite]);
    }

    if (glyphs) {
      this.requests.push(["glyphs", glyphs]);
    }
  }

  // The map's style as getStyle() and setState see it (serialize in
  // src/style/style.ts): the stylesheet's top-level keys, each source and
  // layer as it is now, and the terrain on the map. MapLibre leaves out
  // `centerAltitude` and `roll`, so a diff sees a style that sets either as
  // changing it.
  serialize() {
    if (!this.styleLoaded) {
      return undefined;
    }

    const { centerAltitude: _altitude, roll: _roll, ...stylesheet } = this.stylesheet || {};
    const style = {
      ...stylesheet,
      sources: Object.fromEntries(
        Array.from(this.sources, ([id, source]) => [id, source.serialize()]),
      ),
      layers: this.layers.filter((layer) => layer.type !== "custom").map(serializeLayer),
      terrain: this.getTerrain() || undefined,
    };

    return withoutUndefined(style);
  }

  getStyle() {
    return this.serialize();
  }

  // What MapLibre's style methods check first. A map with no style object,
  // as while its WebGL context is lost, throws reaching for it instead.
  checkLoaded() {
    this.checkStyle();

    if (!this.styleLoaded) {
      throw new Error("Style is not done loading.");
    }
  }

  // The TypeError a map method that reaches this.style throws when the map
  // has no style object.
  checkStyle() {
    if (!this.hasStyle) {
      throw new TypeError("Cannot read properties of null (reading the map's style)");
    }
  }

  // A new style object, as setStyle or _lazyInitEmptyStyle builds one: it
  // holds no source, layer, image, global state or projection, and keeps the
  // globalState it is given, to set once it loads.
  newStyleObject(globalState) {
    this.hasStyle = true;
    this.style = {};
    this.styleLoaded = false;
    this.sources = new Map();
    this.layers = [];
    this.images = new Map();
    this.globalState = {};
    this.styleInitialGlobalState = globalState ?? {};
    this.projection = null;
    this.light = null;
  }

  // _lazyInitEmptyStyle in src/ui/map.ts: addSource, addLayer, addImage,
  // setSky, setProjection, addSprite, removeSprite, setGlyphs and
  // setFontFaces on a map with no style object build one from an empty
  // style, which loads at once (loadEmpty in src/style/style.ts) before the
  // call goes on, firing what any style that loads fires.
  lazyInitEmptyStyle() {
    if (this.hasStyle) {
      return;
    }

    this.newStyleObject({});
    this.fire("styledataloading", { dataType: "style" });
    this.load({ version: 8, sources: {}, layers: [] }, { validate: false });
  }

  layerIds() {
    return this.layers.map((layer) => layer.id);
  }

  // A source keeps a copy of the spec it was given as its options (_options),
  // which serialize() describes: a GeoJSON source with the data it has now,
  // which setData changes (serialize in src/source/geojson_source.ts), every
  // other type as its options are.
  //
  // A tiled source (vector, raster and raster-dem) has setTiles and setUrl,
  // which change its options and keep the source and its layers; MapLibre
  // then requests its tiles again. A GeoJSON source keeps its cluster options
  // apart from its options, where setClusterOptions changes them and
  // serialize() does not read them, starting from MapLibre's defaults: a
  // radius of 50 and a maximum zoom one below the source's, 18 unless given.
  //
  // MapLibre keeps feature state with the source's tiles, so a source the
  // style builds again starts without it. A GeoJSON source hands its data
  // over in a promise (getData), once data it fetches has arrived, which here
  // it never does.
  sourceObject(id, spec) {
    const source = {
      type: spec.type,
      spec: { ...spec },
      data: spec.data,
      featureState: new Map(),
      serialize: () =>
        source.type === "geojson" ? { ...source.spec, data: source.data } : { ...source.spec },
      setData: (data) => {
        this.record("setData", id, data);
        source.data = data;
        (source.updates || []).forEach((update) => {
          update.replaced = true;
        });
      },
      updateImage: (options) => this.record("updateImage", id, options),
    };

    if (TILED_SOURCES.includes(spec.type)) {
      source.setTiles = (tiles) => {
        this.record("setTiles", id, tiles);
        source.spec = { ...source.spec, tiles };
        return source;
      };

      source.setUrl = (url) => {
        this.record("setUrl", id, url);
        source.spec = { ...source.spec, url };
        return source;
      };
    }

    if (spec.type === "geojson") {
      // updateData in src/source/geojson_source.ts sends the diff to the
      // source's worker. The source's own copy of the data, which serialize()
      // and getData() describe, takes the diff only once the worker has
      // answered (_onWorkerUpdateResult), which here is when a test plays it
      // with applyUpdates(), and the promise updateData returned resolves
      // then. A setData before the answer replaces the diff, which is then
      // not applied (UpdateQueue#replace in src/util/update_queue.ts).
      source.updates = [];

      source.updateData = (diff) => {
        this.record("updateData", id, diff);
        return new Promise((resolve) => source.updates.push({ diff, resolve, replaced: false }));
      };

      source.applyUpdates = () => {
        source.updates.splice(0).forEach((update) => {
          if (!update.replaced) {
            this.applySourceDiff(id, source, update.diff);
          }

          update.resolve();
        });
      };

      source.getData = () =>
        source.data && typeof source.data === "object"
          ? Promise.resolve(source.data)
          : new Promise(() => {});

      const maxzoom = spec.maxzoom ?? 18;
      const clusterMaxZoom = (zoom) => (zoom ? Math.round(zoom) : maxzoom - 1);

      source.clusterOptions = {
        cluster: spec.cluster || false,
        clusterRadius: spec.clusterRadius || 50,
        clusterMaxZoom: clusterMaxZoom(spec.clusterMaxZoom),
      };

      source.getClusterOptions = () => ({ ...source.clusterOptions });

      source.setClusterOptions = (options) => {
        this.record("setClusterOptions", id, options);
        source.clusterOptions.cluster = options.cluster;

        if (options.clusterRadius !== undefined) {
          source.clusterOptions.clusterRadius = options.clusterRadius;
        }

        if (options.clusterMaxZoom !== undefined) {
          source.clusterOptions.clusterMaxZoom = clusterMaxZoom(options.clusterMaxZoom);
        }

        return Promise.resolve();
      };

      Object.assign(source, clusterIndex(source));
    }

    return source;
  }

  // _applyDiffToSource in src/source/geojson_source.ts, as the worker's answer
  // to a diff runs it: data from a URL MapLibre has not loaded stays as it
  // is; data whose features cannot be told apart by id throws, which the
  // source reports through the map's `error` event, and stays as it is;
  // otherwise the diff applies to the features by id (applySourceDiff in
  // src/source/geojson_source_diff.ts), which serialize() then reports as a
  // FeatureCollection in their order.
  applySourceDiff(id, source, diff) {
    if (typeof source.data === "string") {
      return;
    }

    const key = typeof source.spec.promoteId === "string" ? source.spec.promoteId : undefined;
    const features = toUpdateable(source.data, key);

    if (!features) {
      this.reportError(
        new Error(`GeoJSONSource "${id}": GeoJSON data is not compatible with updateData`),
        { sourceId: id },
      );
      return;
    }

    applyFeatureDiff(features, diff, key);
    source.data = { type: "FeatureCollection", features: Array.from(features.values()) };
  }

  // --- style ---------------------------------------------------------------

  // setStyle in src/ui/map.ts: a map that has a style diffs the new one
  // against it unless the options say `diff: false`, and otherwise builds a
  // new style (updateStyle). The URL of a style to diff is fetched first,
  // through the request transform (requestStyle), and loadStyle() plays its
  // JSON arriving, failStyle() its request failing; a new setStyle aborts the
  // request _diffStyleRequest holds (abortDiffRequest). A style object is
  // diffed at once (_diffStyle). Options it is not given default to the map's:
  // here only `globalState`.
  setStyle(style, given = {}) {
    this.record("setStyle", style, given);
    const options = { globalState: this.initialGlobalState, ...given };

    if (options.diff !== false && this.hasStyle && style) {
      this.abortDiffRequest();

      if (typeof style === "string") {
        const request = { diff: true, style, options, aborted: false };
        this.styleRequest = request;
        this.heldDiffRequest = request;
        this.diffRequests.push(request);
        this.requestStyle(style);
      } else {
        this.styleRequest = null;
        this.heldDiffRequest = null;
        this.updateDiff(style, options);
      }

      return this;
    }

    this.updateStyle(style, options);
    return this;
  }

  // _updateDiff in src/ui/map.ts: a diff setState throws for, because the
  // style has not loaded or the diff holds a change MapLibre has no operation
  // for, rebuilds the style from scratch instead, with the same options, and
  // a warning.
  updateDiff(style, options) {
    try {
      this.setState(style, options);
    } catch (error) {
      this.warnings.push(
        `Unable to perform style diff: ${error.message}.  Rebuilding the style from scratch.`,
      );
      this.updateStyle(style, options);
    }
  }

  // _updateStyle in src/ui/map.ts: the style object is replaced by a new one,
  // which holds no source, layer, image or global state and takes no work
  // until it has loaded; the terrain stays until then. The new style keeps
  // the globalState it is given, to set once it loads. Its loadURL or loadJSON fires
  // `styledataloading` at once (src/style/style.ts), and loadURL then makes
  // the style's request (requestStyle). A transform is handed
  // the style as it was before the change, so with one MapLibre first waits
  // for a style that has not loaded to load. (It waits on the style object's
  // own `style.load`, which reaches the style's listeners before the map's;
  // here it is a listener of the map like any other.)
  updateStyle(style, options = {}) {
    this.styleRequest = null;
    this.abortDiffRequest();
    this.heldDiffRequest = null;

    if (options.transformStyle && this.hasStyle && !this.styleLoaded) {
      this.once("style.load", () => this.updateStyle(style, options));
      return;
    }

    const previous = options.transformStyle ? this.serialize() : undefined;

    this.newStyleObject(options.globalState);
    this.styleRequest = { diff: false, style, options, previous };
    this.fire("styledataloading", { dataType: "style" });

    if (typeof style === "string") {
      this.requestStyle(style);
    }
  }

  // setState in src/style/style.ts. The transform, if one was given, is handed
  // the style as serialize() describes it. A style that fails validation is
  // reported and changes nothing. The diff of the two (diff in the style
  // spec's src/diff.ts) becomes operations, and a command with none is thrown
  // before any operation runs (_getOperationsToPerform). A diff with nothing
  // to do changes nothing and fires nothing. Otherwise the style takes the
  // globalState it is given as the values to set over its defaults, the
  // operations run, the style keeps its images and its global state, but for
  // the keys a change to its `state` sets, and `style.load` fires.
  setState(nextState, options = {}) {
    this.checkLoaded();

    const serialized = this.serialize();
    let next = options.transformStyle ? options.transformStyle(serialized, nextState) : nextState;

    if (options.validate !== false && this.reportStyleErrors(next)) {
      return false;
    }

    next = structuredClone(next);
    const { operations, unimplemented } = this.styleOperations(serialized, next);

    if (unimplemented.length > 0) {
      throw new Error(`Unimplemented: ${unimplemented.join(", ")}.`);
    }

    if (operations.length === 0) {
      return false;
    }

    this.styleInitialGlobalState = options.globalState ?? {};
    operations.forEach((operation) => operation());
    this.stylesheet = next;
    this.fire("style.load", { style: this });
    return true;
  }

  // The operations setState runs to turn `before` into `after`, and the
  // commands of the diff it has none for. Only what the runtime can observe is
  // modelled: which sources and layers stay the same objects, the layer stack,
  // the sprite and glyphs requested, the global state, the projection, the
  // terrain and the sky. The diff ignores the camera keys, `name`, `metadata` and a layer's
  // `metadata`. MapLibre moves a layer by removing it and adding it again,
  // and changes a layer's paint or layout on the same object; here a layer
  // stays the same object exactly when nothing about it changed.
  styleOperations(before, after) {
    const operations = [];
    const unimplemented = [];

    if (!deepEqual(before.version, after.version)) {
      return { operations, unimplemented: ["setStyle"] };
    }

    if (!deepEqual(before.centerAltitude, after.centerAltitude)) {
      unimplemented.push("setCenterAltitude");
    }

    if (!deepEqual(before.sprite, after.sprite)) {
      operations.push(() => this.requestResources(after.sprite, null));
    }

    if (!deepEqual(before.glyphs, after.glyphs)) {
      operations.push(() => this.requestResources(null, after.glyphs));
    }

    if (!deepEqual(before.state, after.state)) {
      operations.push(() => this.setGlobalState(after.state));
    }

    if (!deepEqual(before.projection, after.projection)) {
      operations.push(() => this.useProjection(after.projection));
    }

    // The diff hands the next style's light to setLight, which sets its
    // properties over the light's.
    if (!deepEqual(before.light, after.light)) {
      operations.push(() => this.mergeLight(after.light));
    }

    ["font-faces", "transition", "sky"].forEach((key) => {
      if (!deepEqual(before[key], after[key])) {
        operations.push(() => {});
      }
    });

    // Terrain is turned off before the sources change, and on once they have.
    const terrainChanged = !deepEqual(before.terrain, after.terrain);

    if (terrainChanged && !after.terrain) {
      operations.push(() => this.useTerrain(null));
    }

    const beforeSources = before.sources || {};
    const afterSources = after.sources || {};
    const replaced = new Set();
    const sources = new Map();

    Object.entries(afterSources).forEach(([id, spec]) => {
      const kept = this.sources.get(id);

      if (kept && deepEqual(beforeSources[id], spec)) {
        sources.set(id, kept);
      } else if (kept && dataOnlyChanged(beforeSources[id], spec)) {
        sources.set(id, kept);
        operations.push(() => {
          kept.data = spec.data;
        });
      } else {
        replaced.add(id);
        sources.set(id, this.sourceObject(id, spec));
      }
    });

    const removedSources = Object.keys(beforeSources).filter((id) => !(id in afterSources));

    if (replaced.size > 0 || removedSources.length > 0) {
      operations.push(() => {
        this.sources = sources;
      });
    }

    // Each of the next style's layers as the diff leaves it: the same object
    // when nothing about it changed, a new one otherwise.
    const objects = new Map(
      (after.layers || []).map((layer) => {
        const kept = this.getLayer(layer.id);
        const unchanged =
          kept &&
          kept.type !== "custom" &&
          !replaced.has(layer.source) &&
          sameLayer(serializeLayer(kept), layer);

        return [layer.id, unchanged ? kept : copyLayer(layer)];
      }),
    );

    // An id the next style lacks is a custom layer's, which stays as it is.
    const stack = this.diffedStack(before.layers || [], after.layers || [], [
      ...replaced,
      ...removedSources,
    ]);
    const layers = stack.map((id) => objects.get(id) || this.getLayer(id));

    const stackChanged =
      layers.length !== this.layers.length || layers.some((layer, at) => layer !== this.layers[at]);

    if (stackChanged) {
      operations.push(() => {
        this.layers = layers;
      });
    }

    if (terrainChanged && after.terrain) {
      operations.push(() => this.useTerrain(after.terrain));
    }

    return { operations, unimplemented };
  }

  // The layer ids, bottom to top, once the diff's layer commands have run
  // (diffStyles and diffLayers in the style spec's src/diff.ts): first a
  // removeLayer for each layer on a source the diff removes, or replaces,
  // then the removeLayer and addLayer commands that turn the rest of
  // `before` into `after`, each addLayer beneath the layer the commands
  // name. The commands are worked out from the serialized style, which has
  // no custom layer, and run on the style's stack, which does: a custom
  // layer stays where those commands leave it. A layer added with the id of
  // a custom layer is refused, as Style#addLayer refuses a taken id.
  diffedStack(before, after, goneSources) {
    const stack = this.layerIds();
    const gone = new Set(goneSources);
    const kept = before.filter((layer) => !gone.has(layer.source));

    before
      .filter((layer) => gone.has(layer.source))
      .forEach((layer) => stack.splice(stack.indexOf(layer.id), 1));

    layerOrderCommands(
      kept.map((layer) => layer.id),
      after.map((layer) => layer.id),
    ).forEach(([command, id, beneath]) => {
      if (command === "removeLayer") {
        stack.splice(stack.indexOf(id), 1);
        return;
      }

      if (stack.includes(id)) {
        this.reportError(new Error(`Layer "${id}" already exists on this map.`));
        return;
      }

      const at = beneath === undefined ? stack.length : stack.indexOf(beneath);
      stack.splice(at, 0, id);
    });

    return stack;
  }

  // The checks of MapLibre's style validation that matter here
  // (validateStyleAndEmit in src/style/validate_style.ts): the sprite repeats
  // no id and no URL, every layer's source is in the style, and a layer on a
  // vector source names its `source-layer`. Each failure is reported as an
  // error by the style object, so it carries the style, and the result says
  // whether there was one.
  reportStyleErrors(style) {
    const sources = style.sources || {};
    const spriteFailures = Array.isArray(style.sprite) ? spriteErrors(style.sprite) : [];
    const layerFailures = (style.layers || [])
      .map((layer) => {
        if (layer.type === "background" || typeof layer.source !== "string") {
          return null;
        }

        if (!sources[layer.source]) {
          return `layers.${layer.id}: source "${layer.source}" not found`;
        }

        if (sources[layer.source].type === "vector" && !layer["source-layer"]) {
          return `layers.${layer.id}: layer "${layer.id}" must specify a "source-layer"`;
        }

        return null;
      })
      .filter(Boolean);
    const errors = [...spriteFailures, ...layerFailures];

    errors.forEach((message) => this.reportError(new Error(message), { style: this.style }));
    return errors.length > 0;
  }

  // The terrain a style or a diff puts on the map, without going through
  // setTerrain, which records a call the runtime made. MapLibre's style goes
  // through the map's setTerrain, which fires `terrain`.
  useTerrain(terrain) {
    this.terrain = terrain ? { options: terrain, source: this.sources.get(terrain.source) } : null;
    this.fireTerrain(terrain);
  }

  // MapTerrainEvent, with the terrain setTerrain was given, or null.
  fireTerrain(terrain) {
    this.fire("terrain", { type: "terrain", target: this, terrain: terrain ?? null });
  }

  // A source id that is taken is thrown (addSource in src/style/style.ts).
  // On a map built with `collectResourceTiming`, MapLibre writes it into the
  // spec it is given before it builds the source.
  addSource(id, spec) {
    this.record("addSource", id, spec);
    this.lazyInitEmptyStyle();
    this.checkLoaded();

    if (this.sources.has(id)) {
      throw new Error(`Source "${id}" already exists.`);
    }

    if (this.options.collectResourceTiming) {
      spec.collectResourceTiming = true;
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
    this.lazyInitEmptyStyle();
    this.checkLoaded();

    if (this.getLayer(layer.id)) {
      this.reportError(new Error(`Layer "${layer.id}" already exists on this map.`));
      return;
    }

    if (layer.type === "custom") {
      this.addCustomLayer(layer, before);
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

  // A custom layer: validated (validateCustomStyleLayer), kept as the layer's
  // implementation, and handed the map and the WebGL context in onAdd once it
  // is in the stack, on its object.
  addCustomLayer(layer, before) {
    const errors = customLayerErrors(layer);

    if (errors.length > 0) {
      errors.forEach((message) => this.reportError(new Error(`layers.${layer.id}: ${message}`)));
      return;
    }

    const at = before ? this.layers.findIndex((each) => each.id === before) : this.layers.length;

    if (at === -1) {
      this.reportError(
        new Error(`Cannot add layer "${layer.id}" before non-existing layer "${before}".`),
      );
      return;
    }

    this.layers.splice(at, 0, { id: layer.id, type: "custom", implementation: layer });

    if (layer.onAdd) {
      layer.onAdd(this, this.gl);
    }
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

  // MapLibre fires an ErrorEvent rather than throwing, and logs the error
  // with console.error when nothing listens for it (see fire). `data` is what
  // the event carries besides the error: what the style object reports
  // carries the style object as `style`.
  reportError(error, data = {}) {
    this.fire(new ErrorEvent(error, data));
  }

  getLayer(id) {
    return this.layers.find((layer) => layer.id === id);
  }

  // A layer the style does not hold is reported as an error (removeLayer in
  // src/style/style.ts).
  removeLayer(id) {
    this.record("removeLayer", id);
    this.checkLoaded();

    const layer = this.getLayer(id);

    if (!layer) {
      this.reportError(new Error(`Cannot remove non-existing layer "${id}".`));
      return;
    }

    this.layers = this.layers.filter((each) => each !== layer);

    if (layer.type === "custom" && layer.implementation.onRemove) {
      layer.implementation.onRemove(this, this.gl);
    }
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
  // src/style/style.ts). On a map with no style object, setPaintProperty and
  // setFilter do nothing, as src/ui/map.ts reaches the style with `?.` for
  // them, and the other two throw.
  layerToChange(id, message) {
    const layer = this.getLayer(id);

    if (!layer) {
      this.reportError(new Error(message));
    }

    return layer;
  }

  setPaintProperty(id, name, value) {
    this.record("setPaintProperty", id, name, value);

    if (!this.hasStyle) {
      return;
    }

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

    if (!this.hasStyle) {
      return;
    }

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
  // the style does not hold is thrown, not reported. Terrain put in place or
  // taken away fires `terrain`.
  setTerrain(terrain) {
    this.record("setTerrain", terrain);
    this.checkLoaded();

    if (!terrain) {
      this.terrain = null;
      this.fireTerrain(terrain);
      return;
    }

    const source = this.sources.get(terrain.source);

    if (!source) {
      throw new Error(
        `cannot load terrain, because there exists no source with ID: ${terrain.source}`,
      );
    }

    this.terrain = { options: terrain, source };
    this.fireTerrain(terrain);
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

    this.checkStyle();
    return this.images.has(id);
  }

  // The registered image as MapLibre describes it: its pixels under `data`,
  // with their size, and its options.
  getImage(id) {
    this.checkStyle();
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
    this.lazyInitEmptyStyle();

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
    this.checkStyle();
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
    this.checkStyle();

    if (!this.images.has(id)) {
      this.reportError(new Error(`An image named "${id}" does not exist.`));
      return;
    }

    this.images.delete(id);
  }

  // A sky with nothing new in it changes nothing (setSky in
  // src/style/style.ts). A new one becomes the stylesheet's.
  setSky(sky) {
    this.record("setSky", sky);
    this.lazyInitEmptyStyle();
    this.checkLoaded();

    const current = this.getSky();

    if (!sky && !current) {
      return;
    }

    if (sky && current && Object.keys(sky).every((key) => deepEqual(sky[key], current[key]))) {
      return;
    }

    this.stylesheet = { ...this.stylesheet, sky };
  }

  getSky() {
    this.checkStyle();
    return this.stylesheet ? this.stylesheet.sky : undefined;
  }

  // --- light ---------------------------------------------------------------

  // setLight in src/style/style.ts and src/style/light.ts: unless none of the
  // properties given changes, the light validates them, and takes them over
  // its own, keeping the others (setValues in src/style/properties.ts). A
  // light it refuses changes nothing. MapLibre's light has no evented parent,
  // so its errors reach no listener of the map, and Evented logs them. The
  // stylesheet's `light`, which serialize() describes, stays the style's own.
  // MapLibre then moves to the new light over the style's transition, which
  // nothing here models.
  setLight(light) {
    this.record("setLight", light);
    this.lazyInitEmptyStyle();
    this.checkLoaded();
    this.mergeLight(light);
  }

  getLight() {
    this.loadedStylesheet();
    return { ...this.light };
  }

  // What setLight does once the style has loaded, which the diff does too.
  // An undefined light has no property to set.
  mergeLight(light) {
    const given = light || {};

    if (Object.keys(given).every((key) => deepEqual(given[key], this.light[key]))) {
      return;
    }

    const errors = lightErrors(given);

    if (errors.length > 0) {
      errors.forEach((message) => console.error(new Error(message)));
      return;
    }

    this.light = { ...this.light, ...given };
  }

  // --- sprites, glyphs and font faces --------------------------------------

  // addSprite and removeSprite in src/style/style.ts: the stylesheet's sprite
  // becomes a list, the style's own first, and a sprite given as one URL is
  // the one called "default" (coerceSpriteToArray in src/util/style.ts). A
  // list that repeats an id or a URL is reported and changes nothing.
  // MapLibre then loads only the sprite added, and fires `styledata` once it
  // has, which nothing here models. Its icons are named "<id>:<icon>".
  addSprite(id, url) {
    this.record("addSprite", id, url);
    this.lazyInitEmptyStyle();
    this.checkLoaded();

    const sprite = [...spriteList(this.stylesheet.sprite), { id, url }];
    const errors = spriteErrors(sprite);

    if (errors.length > 0) {
      errors.forEach((message) => this.reportError(new Error(message)));
      return;
    }

    this.stylesheet = { ...this.stylesheet, sprite };
    this.requests.push(["sprite", [{ id, url }]]);
  }

  // A sprite the style does not hold is reported. Taking the last one off
  // leaves the stylesheet without a sprite.
  removeSprite(id) {
    this.record("removeSprite", id);
    this.lazyInitEmptyStyle();
    this.checkLoaded();

    const sprite = spriteList(this.stylesheet.sprite);

    if (!sprite.some((entry) => entry.id === id)) {
      this.reportError(new Error(`Sprite "${id}" doesn't exists on this map.`));
      return;
    }

    const rest = sprite.filter((entry) => entry.id !== id);
    this.stylesheet = { ...this.stylesheet, sprite: rest.length > 0 ? rest : undefined };
  }

  // A style object that has not loaded has no stylesheet to read, and the
  // getters throw reaching into it.
  getSprite() {
    return spriteList(this.loadedStylesheet().sprite);
  }

  // setGlyphs in src/style/style.ts: a URL without its {fontstack} and
  // {range} tokens is reported and changes nothing; null unsets the glyphs,
  // and the style then draws text with local fonts.
  setGlyphs(url) {
    this.record("setGlyphs", url);
    this.lazyInitEmptyStyle();
    this.checkLoaded();

    if (url) {
      const errors = ["{fontstack}", "{range}"]
        .filter((token) => !url.includes(token))
        .map((token) => `glyphs: "glyphs" url must include a "${token}" token`);

      if (errors.length > 0) {
        errors.forEach((message) => this.reportError(new Error(message)));
        return;
      }
    }

    this.stylesheet = { ...this.stylesheet, glyphs: url };
    this.requestResources(null, url);
  }

  getGlyphs() {
    return this.loadedStylesheet().glyphs || null;
  }

  // setFontFaces in src/style/style.ts takes the font faces as they are,
  // validating nothing.
  setFontFaces(fontFaces) {
    this.record("setFontFaces", fontFaces);
    this.lazyInitEmptyStyle();
    this.checkLoaded();
    this.stylesheet = { ...this.stylesheet, "font-faces": fontFaces };
  }

  getFontFaces() {
    return this.loadedStylesheet()["font-faces"] || null;
  }

  // The stylesheet a getter reads, which a map with no style object, or a
  // style object still loading, does not have.
  loadedStylesheet() {
    this.checkStyle();

    if (!this.styleLoaded || !this.stylesheet) {
      throw new TypeError("Cannot read properties of null (reading the stylesheet)");
    }

    return this.stylesheet;
  }

  // --- global state --------------------------------------------------------

  // setGlobalStateProperty in src/style/style.ts: null sets the property to
  // the default the style's `state` declares for it, or to null, whatever
  // the map's globalState held. Any name is taken, declared or not. MapLibre
  // repaints the layers that read the property, which nothing here models;
  // it fires no event for it.
  setGlobalStateProperty(name, value) {
    this.record("setGlobalStateProperty", name, value);
    this.checkLoaded();

    const newValue = value === null ? (this.stylesheet.state?.[name]?.default ?? null) : value;
    this.setGlobalStateValues({ [name]: newValue });
  }

  // The style object's own state object, as MapLibre hands it out.
  getGlobalState() {
    this.checkStyle();
    return this.globalState;
  }

  // setGlobalState in src/style/style.ts, which a style runs as it loads and
  // a diff runs for a changed `state`: each key the state declares or the
  // style's initial values hold is set to its initial value, else to its
  // default, else to null. As in MapLibre, a style without state throws for
  // a key whose initial value is null.
  setGlobalState(newStylesheetState) {
    this.checkLoaded();

    const values = {};
    const propertyNames = new Set([
      ...Object.keys(newStylesheetState ?? {}),
      ...Object.keys(this.styleInitialGlobalState),
    ]);

    for (const propertyName of propertyNames) {
      values[propertyName] =
        this.styleInitialGlobalState[propertyName] ??
        newStylesheetState[propertyName]?.default ??
        null;
    }

    this.setGlobalStateValues(values);
  }

  // _setGlobalStateValues: only the keys whose value changed are set.
  setGlobalStateValues(values) {
    Object.entries(values).forEach(([name, value]) => {
      if (!deepEqual(value, this.globalState[name])) {
        this.globalState[name] = value;
      }
    });
  }

  // --- projection ----------------------------------------------------------

  // What MapLibre names the projection built from `type`
  // (createProjectionFromName): an expression makes a globe projection, and
  // a name it does not know makes mercator. Registered projections are not
  // modelled.
  projectionName(type) {
    if (Array.isArray(type)) {
      return "globe";
    }

    return PROJECTIONS.includes(type) ? type : "mercator";
  }

  // _applyProjection and migrateProjection: a new projection object is put
  // in place, and the map fires `projectiontransition` with its name, at
  // once.
  putProjection(type) {
    if (!Array.isArray(type) && !PROJECTIONS.includes(type)) {
      this.warnings.push(`Unknown projection name: ${type}. Falling back to mercator projection.`);
    }

    this.projection = type;
    this.fire("projectiontransition", { newProjection: this.projectionName(type) });
  }

  setProjection(projection) {
    this.record("setProjection", projection);
    this.lazyInitEmptyStyle();
    this.checkLoaded();
    this.useProjection(projection);
  }

  // setProjection in src/style/style.ts, which a diff runs for a changed
  // `projection` as well: the style takes the projection given, undefined
  // for mercator, and a new projection object is put in place unless the
  // one in place has the name asked for. An expression's projection is
  // named "globe", so asking for "globe" keeps it.
  useProjection(projection) {
    const resolved = projection ?? { type: "mercator" };
    this.stylesheet = { ...this.stylesheet, projection };

    if (this.projection !== null && this.projectionName(this.projection) === resolved.type) {
      return;
    }

    this.putProjection(resolved.type);
  }

  getProjection() {
    this.checkStyle();
    return this.stylesheet ? this.stylesheet.projection : undefined;
  }

  // --- WebGL context -------------------------------------------------------

  // _contextLost in src/ui/map.ts: the map keeps a snapshot of its style, as
  // serialize() describes it, with copies of its images, destroys the style
  // and fires `webglcontextlost`. Until the context is back the map has no
  // style object (see checkStyle and lazyInitEmptyStyle). A style that has
  // not loaded serializes as undefined, so its snapshot holds none. The style
  // it was loading is dropped with it, but a style URL setStyle is fetching
  // to diff is not (_diffStyleRequest). The map's terrain stays as it was.
  loseContext() {
    const images = Array.from(this.images, ([id, { image, options }]) => [
      id,
      { image: { ...image }, options: { ...options } },
    ]);
    this.lostContextSnapshot = { style: this.serialize() ?? null, images: new Map(images) };

    const custom = this.layers.filter((layer) => layer.type === "custom");

    custom.forEach(({ id }) =>
      this.warnings.push(
        `Custom layer with id '${id}' cannot be restored after WebGL context loss. You will ` +
          "need to re-add it manually after context restoration.",
      ),
    );

    custom.forEach(({ implementation }) => {
      if (implementation.onRemove) {
        implementation.onRemove(this, this.gl);
      }
    });

    this.hasStyle = false;
    this.style = null;
    this.styleLoaded = false;
    this.sources = new Map();
    this.layers = [];
    this.images = new Map();
    this.globalState = {};
    this.projection = null;
    this.light = null;
    this.stylesheet = null;

    if (this.styleRequest && !this.styleRequest.diff) {
      this.styleRequest = null;
    }

    this.fire("webglcontextlost", { type: "webglcontextlost", target: this, originalEvent: {} });
  }

  // _contextRestored and _restoreStyleSnapshot in src/ui/map.ts: a snapshot
  // that holds a style is built again from scratch with setStyle(style,
  // {diff: false}), which hands the new style the map's globalState option
  // and drops a style URL being fetched to diff (_updateStyle), and the new
  // style takes the snapshot's images at once. Then `webglcontextrestored`
  // fires. The style itself loads a frame later, when a test plays it with
  // loadStyle(), and fires what any new style fires: `projectiontransition`,
  // `terrain` and `style.load`.
  restoreContext() {
    const { style, images } = this.lostContextSnapshot || { style: null };
    this.lostContextSnapshot = null;

    if (style) {
      this.setStyle(style, { diff: false });
      this.images = images;
    }

    this.fire("webglcontextrestored", {
      type: "webglcontextrestored",
      target: this,
      originalEvent: {},
    });
  }

  // --- overlays ------------------------------------------------------------

  // MapLibre appends the control's element to a top corner and puts it first
  // in a bottom one, so each control added lands farthest from the map's edge.
  // Without a position, the control's default corner is used, or the top
  // right (addControl in src/ui/map.ts). A control without onAdd is refused
  // with an error. One whose onAdd throws is not kept; one whose onAdd returns
  // something that is not an element is kept, and placing it throws.
  addControl(control, position) {
    this.record("addControl", control, position);

    if (!control?.onAdd) {
      this.reportError(
        new Error(
          "Invalid argument to map.addControl(). Argument must be a control with onAdd and " +
            "onRemove methods.",
        ),
      );
      return;
    }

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

    if (!control?.onRemove) {
      this.reportError(
        new Error(
          "Invalid argument to map.removeControl(). Argument must be a control with onAdd and " +
            "onRemove methods.",
        ),
      );
      return;
    }

    this.controls = this.controls.filter((each) => each.control !== control);
    control.onRemove(this);
  }

  hasControl(control) {
    return this.controls.some((each) => each.control === control);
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
  // each of zoom, bearing, pitch and roll that changed (jumpTo in
  // src/ui/camera.ts, delivered by fireAfterQueued in
  // src/ui/camera_movement_scheduler.ts). The centre's elevation and the
  // padding have no events of their own. A padding sets the sides it holds
  // and keeps the others (interpolatePadding in
  // src/camera/camera_view_state.ts).
  jumpTo(camera, eventData = {}) {
    this.record("jumpTo", camera, eventData);
    const before = this.camera;
    const next = { ...before };

    if (camera.center !== undefined) {
      next.center = lngLatOf(camera.center);
    }

    ["zoom", "bearing", "pitch", "roll", "elevation"].forEach((name) => {
      if (camera[name] !== undefined) {
        next[name] = +camera[name];
      }
    });

    if (camera.padding != null) {
      next.padding = { ...before.padding };

      Object.keys(NO_PADDING)
        .filter((side) => camera.padding[side] != null)
        .forEach((side) => {
          next.padding[side] = camera.padding[side];
        });
    }

    this.camera = this.constrain(next);

    const axes = [
      ["zoom", "zoom"],
      ["bearing", "rotate"],
      ["pitch", "pitch"],
      ["roll", "roll"],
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

  // The animated moves MapLibre builds on easeTo and flyTo, each with its
  // arguments as MapLibre's Map takes them (src/ui/map.ts, delegating to
  // src/ui/camera.ts): panBy(offset, options), panTo(lngLat, options),
  // zoomTo(zoom, options), rotateTo(bearing, options), zoomIn(options),
  // zoomOut(options), resetNorth(options), resetNorthPitch(options),
  // snapToNorth(options) and fitScreenCoordinates(p0, p1, bearing, options).
  // As for easeTo, each call is recorded with its arguments, an `easing`
  // among the options, and the camera stays where it is.
  panBy(offset, options, eventData = {}) {
    this.record("panBy", offset, options, eventData);
    return this;
  }

  panTo(lngLat, options, eventData = {}) {
    this.record("panTo", lngLat, options, eventData);
    return this;
  }

  zoomTo(zoom, options, eventData = {}) {
    this.record("zoomTo", zoom, options, eventData);
    return this;
  }

  rotateTo(bearing, options, eventData = {}) {
    this.record("rotateTo", bearing, options, eventData);
    return this;
  }

  zoomIn(options, eventData = {}) {
    this.record("zoomIn", options, eventData);
    return this;
  }

  zoomOut(options, eventData = {}) {
    this.record("zoomOut", options, eventData);
    return this;
  }

  resetNorth(options, eventData = {}) {
    this.record("resetNorth", options, eventData);
    return this;
  }

  resetNorthPitch(options, eventData = {}) {
    this.record("resetNorthPitch", options, eventData);
    return this;
  }

  snapToNorth(options, eventData = {}) {
    this.record("snapToNorth", options, eventData);
    return this;
  }

  fitScreenCoordinates(p0, p1, bearing, options, eventData = {}) {
    this.record("fitScreenCoordinates", p0, p1, bearing, options, eventData);
    return this;
  }

  // Ends the animation in progress, of which there is none here (stop in
  // src/ui/camera.ts).
  stop() {
    this.record("stop");
    return this;
  }

  // Each is `jumpTo` with the one value (setPadding, setRoll and
  // setCenterElevation in src/ui/camera.ts).
  setPadding(padding, eventData = {}) {
    this.record("setPadding", padding, eventData);
    return this.jumpTo({ padding }, eventData);
  }

  setRoll(roll, eventData = {}) {
    this.record("setRoll", roll, eventData);
    return this.jumpTo({ roll }, eventData);
  }

  setCenterElevation(elevation, eventData = {}) {
    this.record("setCenterElevation", elevation, eventData);
    this.jumpTo({ elevation }, eventData);
    return this;
  }

  // The field of view, kept within its range, and a move's start, move and
  // end events, only when it changed (setVerticalFieldOfView in
  // src/ui/camera.ts, setFov in src/camera/camera_updates.ts).
  setVerticalFieldOfView(fov, eventData = {}) {
    this.record("setVerticalFieldOfView", fov, eventData);
    const [low, high] = FOV_RANGE;
    const clamped = Math.min(Math.max(fov, low), high);

    if (fov != this.camera.fov) {
      this.camera = { ...this.camera, fov: clamped };
      this.fireAll(["movestart", "move", "moveend"], eventData);
    }

    return this;
  }

  // The zoom levels a zoom snaps to multiples of, none for 0 (setZoomSnap in
  // src/ui/map.ts).
  setZoomSnap(zoomSnap) {
    this.record("setZoomSnap", zoomSnap);
    this.zoomSnap = zoomSnap;
    return this;
  }

  getZoomSnap() {
    return this.zoomSnap;
  }

  // MapLibre's default for null or undefined, and a pitch outside 0 to 180
  // thrown (setAnisotropicFilterPitch in src/ui/map.ts).
  setAnisotropicFilterPitch(pitch) {
    this.record("setAnisotropicFilterPitch", pitch);
    const value = pitch ?? DEFAULT_ANISOTROPIC_PITCH;

    if (value > MAX_PITCH_THRESHOLD) {
      throw new Error(
        `anisotropicFilterPitch must be less than or equal to ${MAX_PITCH_THRESHOLD}`,
      );
    }

    if (value < DEFAULT_LIMITS.minPitch) {
      throw new Error(
        `anisotropicFilterPitch must be greater than or equal to ${DEFAULT_LIMITS.minPitch}`,
      );
    }

    this.anisotropicFilterPitch = value;
    return this;
  }

  getAnisotropicFilterPitch() {
    return this.anisotropicFilterPitch;
  }

  // A setting the camera reads on its next move; nothing moves now.
  setCenterClampedToGround(centerClampedToGround) {
    this.record("setCenterClampedToGround", centerClampedToGround);
    this.centerClampedToGround = centerClampedToGround;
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
  // setMinPitch and setMaxPitch in src/ui/map.ts): a minimum above the
  // maximum in force, or a maximum below the minimum. getMaxZoom and
  // getMaxPitch report the maximum in force, MapLibre's default for one
  // cleared.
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

  getMaxZoom() {
    return this.limits.maxZoom;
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

  getMaxPitch() {
    return this.limits.maxPitch;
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

  // A new LngLat each time, as Camera#getCenter builds one.
  getCenter() {
    return new LngLat(this.camera.center.lng, this.camera.center.lat);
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

  getRoll() {
    return this.camera.roll;
  }

  getCenterElevation() {
    return this.camera.elevation;
  }

  // A copy, as Camera#getPadding makes.
  getPadding() {
    return { ...this.camera.padding };
  }

  getVerticalFieldOfView() {
    return this.camera.fov;
  }

  getCenterClampedToGround() {
    return this.centerClampedToGround;
  }

  getBounds() {
    const { lng, lat } = this.camera.center;
    const [halfWidth, halfHeight] = viewportHalf(this.camera.zoom);

    return new LngLatBounds(
      [lng - halfWidth, lat - halfHeight],
      [lng + halfWidth, lat + halfHeight],
    );
  }

  // --- queries and camera math --------------------------------------------
  //
  // The viewport is VIEWPORT's pixels laid over the bounds getBounds reports,
  // with no bearing, pitch or Mercator stretch: enough for project and
  // unproject to agree with each other and with the camera.

  project(lngLat) {
    const { lng, lat } = LngLat.convert(lngLat);
    const bounds = this.getBounds();

    return new Point(
      ((lng - bounds.getWest()) / (bounds.getEast() - bounds.getWest())) * VIEWPORT.width,
      ((bounds.getNorth() - lat) / (bounds.getNorth() - bounds.getSouth())) * VIEWPORT.height,
    );
  }

  unproject(point) {
    const { x, y } = Point.convert(point);
    const bounds = this.getBounds();

    return new LngLat(
      bounds.getWest() + (x / VIEWPORT.width) * (bounds.getEast() - bounds.getWest()),
      bounds.getNorth() - (y / VIEWPORT.height) * (bounds.getNorth() - bounds.getSouth()),
    );
  }

  // The features of `renderedFeatures` drawn in the layers asked for, or in
  // any layer. Nothing is hit-tested: where the query looks is recorded with
  // the call. As in MapLibre, a map with no style finds nothing, and a layer
  // the style does not hold is reported as an error and finds nothing.
  queryRenderedFeatures(geometryOrOptions, options) {
    this.record("queryRenderedFeatures", geometryOrOptions, options);

    if (!this.hasStyle) {
      return [];
    }

    const isGeometry = geometryOrOptions instanceof Point || Array.isArray(geometryOrOptions);
    const params = options || (isGeometry ? {} : geometryOrOptions) || {};

    if (params.layers) {
      const missing = params.layers.find((id) => !this.getLayer(id));

      if (missing !== undefined) {
        this.reportError(
          new Error(
            `The layer '${missing}' does not exist in the map's style and cannot be queried ` +
              "for features.",
          ),
        );
        return [];
      }
    }

    return this.renderedFeatures.filter(
      (feature) => !params.layers || params.layers.includes(feature.layer.id),
    );
  }

  // A GeoJSON source's features, as MapLibre's GeoJSONFeature objects carry
  // them: with no `source` or `sourceLayer`. A source the style lacks finds
  // nothing. The filter is not applied, and a source of any other type, whose
  // features would come from tiles, finds nothing here either.
  querySourceFeatures(sourceId, parameters) {
    this.record("querySourceFeatures", sourceId, parameters);
    const source = this.sources.get(sourceId);

    if (!source || source.type !== "geojson" || !source.data || typeof source.data !== "object") {
      return [];
    }

    return (source.data.features || []).map((feature) => ({
      type: "Feature",
      id: feature.id,
      properties: { ...feature.properties },
      geometry: feature.geometry,
    }));
  }

  queryTerrainElevation(lngLat) {
    this.record("queryTerrainElevation", lngLat);
    return this.terrain ? this.elevation : null;
  }

  // The camera that fits `bounds` in the viewport less the padding given and
  // the map's own: its centre, the highest zoom at which the box fits, up to
  // `maxZoom`, and the bearing asked for, which here does not turn the box.
  // With absolutePadding the padding given replaces the map's, and the
  // camera carries it, every side of it (_cameraForBoxAndBearing in
  // src/ui/camera.ts). Padding wider or taller than the viewport fits
  // nothing, and MapLibre returns undefined.
  cameraForBounds(bounds, options = {}) {
    this.record("cameraForBounds", bounds, options);
    const [[west, south], [east, north]] = boundsOf(bounds);
    const each = typeof options.padding === "number" ? options.padding : 0;
    const padding = { top: each, bottom: each, left: each, right: each };

    if (options.padding && typeof options.padding === "object") {
      Object.assign(padding, options.padding);
    }

    const mapPadding = options.absolutePadding ? NO_PADDING : this.camera.padding;
    const inset = (side) => padding[side] + mapPadding[side];
    const width = VIEWPORT.width - inset("left") - inset("right");
    const height = VIEWPORT.height - inset("top") - inset("bottom");

    if (width < 0 || height < 0) {
      return undefined;
    }

    const [fullWidth, fullHeight] = viewportHalf(0).map((half) => half * 2);
    const scale = Math.min(
      ((width / VIEWPORT.width) * fullWidth) / (east - west),
      ((height / VIEWPORT.height) * fullHeight) / (north - south),
    );

    const camera = {
      center: new LngLat((west + east) / 2, (south + north) / 2),
      zoom: Math.min(Math.log2(scale), options.maxZoom ?? this.limits.maxZoom),
      bearing: options.bearing || 0,
    };

    return options.absolutePadding ? { ...camera, padding } : camera;
  }

  // MapLibre keeps feature state by the id's string, and merges a new state
  // into the one the feature has. What it refuses it reports as an error.
  setFeatureState(target, state) {
    this.record("setFeatureState", target, state);
    this.checkLoaded();
    const source = this.featureStateSource(target, true);

    if (source) {
      const key = featureKey(target);
      source.featureState.set(key, { ...source.featureState.get(key), ...state });
    }

    return this;
  }

  // A copy of the feature's state, empty for a feature with none. A missing
  // id is reported, and the state read all the same.
  getFeatureState(target) {
    this.checkLoaded();
    const source = this.featureStateSource(target, false);

    return source ? { ...source.featureState.get(featureKey(target)) } : undefined;
  }

  // The source holding `target`'s state, or null once what MapLibre refuses
  // is reported (setFeatureState and getFeatureState in src/style/style.ts).
  featureStateSource(target, setting) {
    const source = this.sources.get(target.source);
    let refusal = null;

    if (!source) {
      refusal = `The source '${target.source}' does not exist in the map's style.`;
    } else if (setting && source.type === "geojson" && target.sourceLayer) {
      refusal = "GeoJSON sources cannot have a sourceLayer parameter.";
    } else if (source.type === "vector" && !target.sourceLayer) {
      refusal = "The sourceLayer parameter must be provided for vector source types.";
    }

    if (refusal) {
      this.reportError(new Error(refusal));
      return null;
    }

    if (target.id === undefined) {
      this.reportError(new Error("The feature id parameter must be provided."));
      return setting ? null : source;
    }

    return source;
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

// The size of the map's canvas, in pixels, for project and unproject.
const VIEWPORT = { width: 800, height: 400 };

// A feature's place in its source's feature state: its source layer, if any,
// and its id as a string, as MapLibre keys it (src/source/source_state.ts).
function featureKey(target) {
  return `${target.sourceLayer || ""}/${String(target.id)}`;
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

// A GeoJSON source's questions about its clusters, which MapLibre answers in
// promises from the index its worker built (getClusterExpansionZoom,
// getClusterChildren and getClusterLeaves in src/source/geojson_source.ts and
// src/source/geojson_worker_source.ts). A test describes that index in the
// source's `clusters`, cluster id -> { zoom, children, leaves }, which the
// fake hands over as copies, as features come from the worker.
//
// As in ClusterTileIndex (@maplibre/geojson-vt's src/cluster-tile-index.ts),
// the children and leaves of an id that names no cluster are refused, a
// limit of none or zero is ten leaves, and the expansion zoom is only decoded
// from the id: (id - number of points) % 32, a cluster or not. A source that
// is not clustered answers null to each (TileIndex in src/tile-index.ts).
function clusterIndex(source) {
  const clustered = () => Boolean(source.clusterOptions.cluster);
  const points = () => (source.data && source.data.features ? source.data.features.length : 0);

  const cluster = (clusterId) => {
    const found = (source.clusters || {})[clusterId];

    if (!found) {
      throw new Error(`No cluster with the specified id: ${clusterId}`);
    }

    return found;
  };

  const answer = (question) =>
    new Promise((resolve) => resolve(clustered() ? structuredClone(question()) : null));

  return {
    clusters: {},
    getClusterExpansionZoom: (clusterId) =>
      answer(() =>
        (source.clusters || {})[clusterId]
          ? source.clusters[clusterId].zoom
          : (clusterId - points()) % 32,
      ),
    getClusterChildren: (clusterId) => answer(() => cluster(clusterId).children),
    getClusterLeaves: (clusterId, limit, offset) =>
      answer(() => {
        const start = offset || 0;
        return cluster(clusterId).leaves.slice(start, start + (limit || 10));
      }),
  };
}

// A 4x4 identity matrix, the projection a frame hands a custom layer here.
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// What validateCustomStyleLayer in src/style/style_layer/custom_style_layer.ts
// says of a custom layer.
function customLayerErrors(layer) {
  const errors = [];

  if (layer.id === undefined) {
    errors.push('missing required property "id"');
  }

  if (layer.render === undefined) {
    errors.push('missing required method "render"');
  }

  if (layer.renderingMode && layer.renderingMode !== "2d" && layer.renderingMode !== "3d") {
    errors.push('property "renderingMode" must be either "2d" or "3d"');
  }

  return errors;
}

// The removeLayer and addLayer commands diffLayers in the style spec's
// src/diff.ts gives to turn the layer ids `before` into `after`, as
// ["removeLayer", id] and ["addLayer", id, the id of the layer it goes
// beneath, or undefined for the top]. Ported as it is: it walks `after` from
// the top, and moves only the layers out of place.
function layerOrderCommands(before, after) {
  const commands = [];
  const tracker = before.slice();
  const inBefore = new Set(before);
  const inAfter = new Set(after);

  for (let i = 0, d = 0; i < before.length; i += 1) {
    const id = before[i];

    if (!inAfter.has(id)) {
      commands.push(["removeLayer", id]);
      tracker.splice(tracker.indexOf(id, d), 1);
    } else {
      d += 1;
    }
  }

  for (let i = 0, d = 0; i < after.length; i += 1) {
    const id = after[after.length - 1 - i];

    if (tracker[tracker.length - 1 - i] === id) {
      continue;
    }

    if (inBefore.has(id)) {
      commands.push(["removeLayer", id]);
      tracker.splice(tracker.lastIndexOf(id, tracker.length - d), 1);
    } else {
      d += 1;
    }

    commands.push(["addLayer", id, tracker[tracker.length - i]]);
    tracker.splice(tracker.length - i, 0, id);
  }

  return commands;
}

// toUpdateable in src/source/geojson_source_diff.ts: GeoJSON's features by id,
// the property `key` names or each feature's own id, or undefined when a
// feature has none or shares one. Nothing, an empty object and a single
// feature with an id count too.
function toUpdateable(data, key) {
  const featureId = (feature) => (key ? feature.properties[key] : feature.id);
  const features = new Map();

  if (data == null || data.type == null) {
    return features;
  }

  if (data.type === "Feature") {
    const id = featureId(data);
    return id == null ? undefined : features.set(id, data);
  }

  if (data.type !== "FeatureCollection") {
    return undefined;
  }

  for (const feature of data.features) {
    const id = featureId(feature);

    if (id == null || features.has(id)) {
      return undefined;
    }

    features.set(id, feature);
  }

  return features;
}

// applySourceDiff in src/source/geojson_source_diff.ts: removeAll or the
// removals, then the additions, each keeping the place of a feature it
// replaces, then the updates, which change a copy of their feature: its
// geometry, then the properties taken away, then those added or changed.
// An id the features lack is skipped.
function applyFeatureDiff(features, diff, key) {
  if (diff.removeAll) {
    features.clear();
  } else {
    (diff.remove || []).forEach((id) => features.delete(id));
  }

  (diff.add || []).forEach((feature) => {
    const id = key ? feature.properties[key] : feature.id;

    if (id != null) {
      features.set(id, feature);
    }
  });

  (diff.update || []).forEach((update) => {
    const existing = features.get(update.id);
    const changesProperties =
      update.removeAllProperties ||
      update.removeProperties?.length > 0 ||
      update.addOrUpdateProperties?.length > 0;

    if (!existing || (!update.newGeometry && !changesProperties)) {
      return;
    }

    const feature = { ...existing };

    if (update.newGeometry) {
      feature.geometry = update.newGeometry;
    }

    if (changesProperties) {
      feature.properties = update.removeAllProperties ? {} : { ...(feature.properties || {}) };
      (update.removeProperties || []).forEach((name) => delete feature.properties[name]);
      (update.addOrUpdateProperties || []).forEach(({ key: name, value }) => {
        feature.properties[name] = value;
      });
    }

    features.set(update.id, feature);
  });
}

// A layer as the map keeps it, with paint and layout objects of its own for
// the setters to change.
function copyLayer(layer) {
  return { ...layer, paint: { ...layer.paint }, layout: { ...layer.layout } };
}

// A layer as MapLibre serializes it (serialize in src/style/style_layer.ts):
// no key that is undefined, and no empty paint or layout.
function serializeLayer(layer) {
  const { paint, layout, ...rest } = layer;
  return withoutUndefined({ ...rest, layout: nonEmpty(layout), paint: nonEmpty(paint) });
}

function nonEmpty(properties) {
  const set = withoutUndefined(properties || {});
  return Object.keys(set).length > 0 ? set : undefined;
}

function withoutUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

// Whether the diff leaves a layer as it is: it ignores the layer's
// `metadata`, and an empty paint or layout is no paint or layout.
function sameLayer(a, b) {
  const { metadata: _a, ...left } = serializeLayer(a);
  const { metadata: _b, ...right } = serializeLayer(b);
  return deepEqual(left, right);
}

// What the style spec's validateLight (src/validate/validate_light.ts) says
// of a light naming a property the light does not have, or an anchor that is
// neither of the two.
function lightErrors(light) {
  return Object.entries(light).flatMap(([key, value]) => {
    if (!LIGHT_PROPERTIES.includes(key)) {
      return [`${key}: unknown property "${key}"`];
    }

    if (key === "anchor" && typeof value === "string" && !["map", "viewport"].includes(value)) {
      return [`anchor: expected one of [map, viewport], ${JSON.stringify(value)} found`];
    }

    return [];
  });
}

// A style's sprite as a list of {id, url} (coerceSpriteToArray in
// src/util/style.ts): one URL is the sprite called "default", and none is an
// empty list.
function spriteList(sprite) {
  if (typeof sprite === "string") {
    return [{ id: "default", url: sprite }];
  }

  return (sprite || []).map(({ id, url }) => ({ id, url }));
}

// What the style spec's validateSprite (src/validate/validate_sprite.ts) says
// of a sprite list that repeats an id or a URL.
function spriteErrors(sprite) {
  const errors = [];
  const ids = [];
  const urls = [];

  sprite.forEach(({ id, url }) => {
    if (ids.includes(id)) {
      errors.push(`sprite: all the sprites' ids must be unique, but ${id} is duplicated`);
    }

    if (urls.includes(url)) {
      errors.push(`sprite: all the sprites' URLs must be unique, but ${url} is duplicated`);
    }

    ids.push(id);
    urls.push(url);
  });

  return errors;
}

// Whether a GeoJSON source changed in its `data` alone, which the diff applies
// with setGeoJSONSourceData (canUpdateGeoJSON in the style spec's src/diff.ts).
function dataOnlyChanged(before, after) {
  return (
    before.type === "geojson" &&
    after.type === "geojson" &&
    deepEqual({ ...before, data: null }, { ...after, data: null })
  );
}

// The style spec's deepEqual (src/util/deep_equal.ts): arrays item by item,
// objects key by key in any order, anything else by identity.
function deepEqual(a, b) {
  if (Array.isArray(a)) {
    return (
      Array.isArray(b) && a.length === b.length && a.every((item, at) => deepEqual(item, b[at]))
    );
  }

  if (typeof a === "object" && a !== null && b !== null) {
    if (typeof b !== "object" || Array.isArray(b)) {
      return false;
    }

    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => deepEqual(a[key], b[key]));
  }

  return a === b;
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
    // leaves it: it hands setOpacity the options' two opacities.
    this.opacity = undefined;
    this.opacityWhenCovered = undefined;
    this.applyOpacity(options.opacity, options.opacityWhenCovered);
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

  setOpacity(opacity, opacityWhenCovered) {
    this.calls.push(["setOpacity", opacity, opacityWhenCovered]);
    this.applyOpacity(opacity, opacityWhenCovered);
    return this;
  }

  // setOpacity in src/ui/marker.ts: the opacities it is given, as strings,
  // over MapLibre's defaults, "1" in clear view and "0.2" covered, which it
  // puts back when given neither, and starts from when the marker is built.
  applyOpacity(opacity, opacityWhenCovered) {
    if (this.opacity === undefined || (opacity === undefined && opacityWhenCovered === undefined)) {
      this.opacity = "1";
      this.opacityWhenCovered = "0.2";
    }

    if (opacity !== undefined) {
      this.opacity = String(opacity);
    }

    if (opacityWhenCovered !== undefined) {
      this.opacityWhenCovered = String(opacityWhenCovered);
    }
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
    // What the popup shows: the markup setHTML was given, or the text
    // setText was given, whichever came last.
    this.html = null;
    this.text = null;
    this.map = null;
    this.calls = [];
    // The classes on the popup's container, which exists only while the
    // popup is open.
    this.classes = null;
    // How many times MapLibre moved keyboard focus into the popup (see
    // focusFirstElement).
    this.focusMoves = 0;
    // Whether the popup follows the pointer rather than its coordinate.
    this.tracking = false;
  }

  // Anchors the popup to a coordinate, and stops it following the pointer
  // (setLngLat in src/ui/popup.ts).
  setLngLat(lngLat) {
    this.lngLat = lngLat;
    this.tracking = false;
    this.markTracking();
    return this;
  }

  // Makes the popup follow the pointer instead of its coordinate, which it
  // keeps (trackPointer in src/ui/popup.ts).
  trackPointer() {
    this.calls.push(["trackPointer"]);
    this.tracking = true;
    this.markTracking();
    return this;
  }

  // MapLibre puts `maplibregl-track-pointer` on the canvas container while a
  // popup that follows the pointer is open, and takes it off when the popup
  // stops following it or closes.
  markTracking() {
    if (this.map) {
      this.map.getCanvasContainer().classList.toggle("maplibregl-track-pointer", this.tracking);
    }
  }

  // Returns nothing in MapLibre, unlike most setters.
  setPadding(padding) {
    this.options.padding = padding;
  }

  // MapLibre replaces the content node's children, which loses whatever the
  // user had scrolled or selected in it, and with `focusAfterOpen` moves
  // focus to its first focusable element. setHTML parses its string as
  // markup; setText puts its string in a text node (setHTML, setText and
  // setDOMContent in src/ui/popup.ts).
  setHTML(html) {
    this.calls.push(["setHTML", html]);
    this.html = html;
    this.text = null;
    this.focusFirstElement();
    return this;
  }

  setText(text) {
    this.calls.push(["setText", text]);
    this.text = text;
    this.html = null;
    this.focusFirstElement();
    return this;
  }

  // _focusFirstElement in src/ui/popup.ts: with `focusAfterOpen`, read from
  // the options each time and true unless they say otherwise
  // (defaultOptions), focus goes to the first focusable element of a popup
  // that is open, its close button if nothing before it is. The fake counts
  // the moves.
  focusFirstElement() {
    const focusAfterOpen =
      "focusAfterOpen" in this.options ? Boolean(this.options.focusAfterOpen) : true;

    if (focusAfterOpen && this.map) {
      this.focusMoves += 1;
    }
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
    this.markTracking();
    this.focusFirstElement();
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
      this.map.getCanvasContainer().classList.remove("maplibregl-track-pointer");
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

// The two controls that are evented: the geolocate and fullscreen controls
// extend Evented, the others do not.
class EventedControl extends Evented {
  constructor(options = {}) {
    super();
    this.options = options;
    this.element = null;
  }
}

EventedControl.prototype.onAdd = Control.prototype.onAdd;
EventedControl.prototype.onRemove = Control.prototype.onRemove;

// How an event takes the fields of the data it is built from (the Event
// constructor in src/util/evented.ts). 6.19.0 copies every enumerable field,
// with for...in (extend in src/util/util.ts), which finds the fields a
// GeolocationPosition holds on its prototype. 6.20.0 copies only the data's
// own fields, with Object.entries (setEventData), and finds none of them. A
// test sets `ownOnly` to play 6.20.0.
export const eventData = { ownOnly: false };

function eventOf(type, data = {}) {
  const event = {};

  if (eventData.ownOnly) {
    Object.entries(data).forEach(([key, value]) => {
      event[key] = value;
    });
  } else {
    for (const key in data) {
      event[key] = data[key];
    }
  }

  event.type = type;
  return event;
}

// The geolocate control (src/ui/control/geolocate_control.ts). Once added to
// a map it asks the browser whether geolocation is supported, which the
// browser answers a task later here, and trigger() returns false, doing
// nothing, until the answer has come (_finishSetupUI). Then trigger() asks the browser for the position,
// once or, with `trackUserLocation`, as a watch, handing it the control's
// _onSuccess and _onError as they are at that moment. A test plays the
// browser answering the request with answer() and fail().
//
// _onSuccess fires `outofmaxbounds` for a position outside the map's max
// bounds, else `geolocate`; _onError fires `error`. Each event is built from
// what the browser handed over. With `trackUserLocation`, trigger() toggles
// following the user: `trackuserlocationstart` from off, and
// `trackuserlocationend` from following them, or `trackuserlocationstart`
// and `userlocationfocus` once a camera move has made the control stop
// following, which a move fires `trackuserlocationend` and
// `userlocationlostfocus` for, unless the control made the move itself and
// marked it `geolocateSource` (_onMoveStart). The control's own camera moves
// are left out here, as is the PERMISSION_DENIED answer turning the control
// off.
export class GeolocateControl extends EventedControl {
  constructor(options = {}) {
    super(options);
    this.map = null;
    this.setUp = false;
    // The browser request in flight: the callbacks trigger() handed over,
    // and whether it is a watch, which answers more than once.
    this.request = null;
    this.watchState = undefined;

    this._onSuccess = (position) => {
      if (!this.map) {
        return;
      }

      if (this.outOfMaxBounds(position)) {
        this.fire("outofmaxbounds", eventOf("outofmaxbounds", position));
        return;
      }

      if (this.options.trackUserLocation) {
        this.watchState = this.watchState.startsWith("BACKGROUND") ? "BACKGROUND" : "ACTIVE_LOCK";
      }

      this.fire("geolocate", eventOf("geolocate", position));
    };

    this._onError = (error) => {
      if (!this.map) {
        return;
      }

      this.fire("error", eventOf("error", error));
    };

    this.onMoveStart = (event) => {
      if (!event.geolocateSource && this.watchState === "ACTIVE_LOCK") {
        this.watchState = "BACKGROUND";
        this.fire("trackuserlocationend", eventOf("trackuserlocationend"));
        this.fire("userlocationlostfocus", eventOf("userlocationlostfocus"));
      }
    };
  }

  onAdd(map) {
    const element = super.onAdd(map);
    this.map = map;

    setTimeout(() => {
      if (!this.map) {
        return;
      }

      this.setUp = true;

      if (this.options.trackUserLocation) {
        this.watchState = "OFF";
        map.on("movestart", this.onMoveStart);
      }
    }, 0);

    return element;
  }

  // A watch is cleared, and a single request still answers, which the
  // control ignores once it has no map.
  onRemove() {
    super.onRemove();

    if (this.map) {
      this.map.off("movestart", this.onMoveStart);
    }

    this.map = null;

    if (this.request && this.request.watch) {
      this.request = null;
    }
  }

  trigger() {
    if (!this.setUp) {
      return false;
    }

    if (!this.options.trackUserLocation) {
      this.request = { success: this._onSuccess, error: this._onError, watch: false };
      return true;
    }

    switch (this.watchState) {
      case "OFF":
        this.watchState = "WAITING_ACTIVE";
        this.fire("trackuserlocationstart", eventOf("trackuserlocationstart"));
        break;
      case "BACKGROUND":
        this.watchState = "ACTIVE_LOCK";
        this.fire("trackuserlocationstart", eventOf("trackuserlocationstart"));
        this.fire("userlocationfocus", eventOf("userlocationfocus"));
        break;
      default:
        this.watchState = "OFF";
        this.fire("trackuserlocationend", eventOf("trackuserlocationend"));
    }

    if (this.watchState === "OFF") {
      this.request = null;
    } else if (!this.request) {
      this.request = { success: this._onSuccess, error: this._onError, watch: true };
    }

    return true;
  }

  // The browser answering the request in flight with a position, or with an
  // error. A watch goes on answering; a single request answers once.
  answer(position) {
    this.respond("success", position);
  }

  fail(error) {
    this.respond("error", error);
  }

  respond(outcome, value) {
    const { request } = this;

    if (!request.watch) {
      this.request = null;
    }

    request[outcome](value);
  }

  outOfMaxBounds({ coords }) {
    const bounds = this.map.maxBounds;

    if (!bounds) {
      return false;
    }

    const [[west, south], [east, north]] = bounds;

    return (
      coords.longitude < west ||
      coords.longitude > east ||
      coords.latitude < south ||
      coords.latitude > north
    );
  }
}

// The fullscreen control (src/ui/control/fullscreen_control.ts), which fires
// `fullscreenstart` when its container goes fullscreen and `fullscreenend`
// when it leaves, neither with data of its own (_handleFullscreenChange). A
// test plays the browser's change with toggle().
//
// Its container is the element the options give, and otherwise, once the
// control is added, the map's container; one that is not an element is warned
// about and left out (the constructor and onAdd). `pseudo` is false unless
// given.
export class FullscreenControl extends EventedControl {
  constructor(options = {}) {
    super(options);
    this.fullscreen = false;
    this.pseudo = options.pseudo ?? false;
    this.container = null;

    if (options.container) {
      if (typeof options.container === "object" && "tagName" in options.container) {
        this.container = options.container;
      } else {
        console.warn("Full screen control 'container' must be a DOM element.");
      }
    }
  }

  onAdd(map) {
    this.container ||= map.getContainer();
    return super.onAdd(map);
  }

  toggle() {
    this.fullscreen = !this.fullscreen;
    const type = this.fullscreen ? "fullscreenstart" : "fullscreenend";
    this.fire(type, eventOf(type));
  }
}

export class NavigationControl extends Control {}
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

// The logo (src/ui/control/logo_control.ts), whose corner is the bottom left.
export class LogoControl extends Control {
  getDefaultPosition() {
    return "bottom-left";
  }
}
