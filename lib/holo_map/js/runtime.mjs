// HoloMap browser runtime.
//
// Hologram gives components an `init` hook but no "props changed" or "about to
// unmount" hook, and its JS interop only runs inside action handlers. A map
// library needs all three: it has to build an instance on mount, push every
// prop change into it, and tear it down when the page moves on.
//
// So HoloMap does not drive MapLibre from Elixir call sites. Every child
// component renders one hidden marker element carrying a JSON specification,
// and this file reconciles those elements against a live MapLibre instance:
//
//   * a marker element appears   -> add the source / layer / marker / control
//   * its `data-hm-spec` changes -> apply the narrowest MapLibre update
//   * it disappears              -> remove the corresponding map object
//   * the container leaves the DOM -> map.remove()
//
// Hologram's virtual DOM writes the attributes; a MutationObserver reads them.
// That covers mount, update and unmount without any framework hook, and it
// works with the vDOM rather than against it — Hologram already preserves
// JS-managed children of an element that stays in the template.

// MapLibre GL JS 6 exposes named exports only — the default export that
// version 4 shipped is gone, and importing it fails the bundle outright.
import {
  addProtocol,
  ErrorEvent,
  getVersion,
  prewarm,
  setMaxParallelImageRequests,
  setTrustedTypesPolicy,
  setWorkerCount,
  setWorkerUrl,
  Map as MapLibreMap,
  Marker as MapLibreMarker,
  Popup as MapLibrePopup,
  NavigationControl,
  ScaleControl,
  GeolocateControl,
  FullscreenControl,
  AttributionControl,
  GlobeControl,
  TerrainControl,
  LogoControl,
  LngLat,
  LngLatBounds,
  Point,
} from "maplibre-gl";

// cid -> MapEntry
const registry = new Map();

const DEF_SELECTOR = "[data-hm]";

// Control kind -> MapLibre constructor. Kept as a table so an unknown control
// fails loudly at the one place that knows the full set.
const CONTROL_CLASSES = {
  navigation: NavigationControl,
  scale: ScaleControl,
  geolocate: GeolocateControl,
  fullscreen: FullscreenControl,
  attribution: AttributionControl,
  globe: GlobeControl,
  terrain: TerrainControl,
  logo: LogoControl,
};

// Layer specification keys that MapLibre cannot change in place. Any of these
// moving forces a remove-and-re-add of the layer.
const LAYER_IMMUTABLE_KEYS = ["type", "source", "source-layer"];

// Marker options whose change replaces the marker, as a change to the slot
// content does. MapLibre reads `color`, `scale`, `anchor` and `clickTolerance`
// only while building the marker, with no setter to change them afterwards,
// and `color` and `scale` only shape the default pin. `className` does have
// setters (`addClassName`, `removeClassName`, `toggleClassName`), but a change
// to it replaces the marker all the same, so the new classes are applied the
// way the first ones were, while MapLibre builds the marker.
const MARKER_REBUILD_KEYS = ["color", "scale", "className", "anchor", "clickTolerance"];

// Popup options MapLibre reads only while building or opening a popup, with no
// setter to change them afterwards. A change to any of them replaces the popup.
// MapLibre reads locationOccludedOpacity on every update, but has no setter
// for it either, and leaves the container's opacity as it last set it once
// the option is taken away.
const POPUP_REBUILD_KEYS = [
  "anchor",
  "closeButton",
  "closeOnClick",
  "closeOnMove",
  "focusAfterOpen",
  "locationOccludedOpacity",
];

// Definition kinds that live inside the style, and so cannot be applied until
// MapLibre has parsed one. Markers, popups and controls are plain DOM overlays
// that attach to the map object itself and need no style at all — queueing
// them would mean a map whose controls never appear if a tile server is slow
// or unreachable.
const STYLE_SCOPED = new Set(["source", "layer", "terrain", "sky", "light", "image", "sprite"]);

// Marks the MapLibre events that this runtime caused, so they are not reported
// back to the application as if the user had done it.
const RECONCILED = { holoMapReconciled: true };

// The key of a layer's events that asks the runtime to expand a clicked
// cluster (a layer's expand_cluster_on_click; see bindClusterExpansion). It
// names no MapLibre event, so it is not bound as one.
const EXPAND_CLUSTER = "expand_cluster_on_click";

class MapEntry {
  constructor(cid, container, defs) {
    this.cid = cid;
    this.container = container;
    this.defs = defs;
    this.map = null;
    // Whether the style takes work: false until the first one has loaded,
    // and again while a style change is loading the next one.
    this.styleReady = false;
    // Whether MapLibre's style has loaded, so that a style change can be
    // diffed against it: from `style.load` until MapLibre starts building a
    // new style. It stays true while a change MapLibre is to diff fetches the
    // next style.
    this.styleLoaded = false;
    // The style change this runtime asked MapLibre to diff, until it ends.
    this.styleChange = null;
    // How many style changes this runtime has asked MapLibre for: the number
    // of the last one (see carryOver).
    this.styleChanges = 0;
    // The `error` listener that hears of a style MapLibre fails to load,
    // while the runtime waits for one, and MapLibre's message for the last
    // style that failed while the map has no other (see watchStyle).
    this.styleWatch = null;
    this.styleFailure = null;
    // Whether a style has loaded before, so that the next `style.load`
    // follows a style change.
    this.hadStyle = false;
    // Style-scoped work queued while MapLibre is still parsing the style. A
    // page renders its whole component tree before the first byte of style
    // arrives, so the first reconcile always lands early.
    this.pending = [];
    // "kind:id" -> { kind, id, spec, events, encoded, object }. See readDef
    // for why the kind is part of the key.
    this.entities = new Map();
    // Live MapLibre listeners, so they can be detached on teardown.
    this.listeners = [];
    this.observer = null;
    this.disposed = false;
    // True while applyLiveOptions sets options such as the camera's limits.
    this.settingOptions = false;
    // What this map has warned about with warnOnce.
    this.warned = new Set();
    // The message of the error MapLibre's constructor threw, for a map it
    // could not build (see failBoot).
    this.failure = null;
    // The requests made of this map that it has not answered yet (see
    // request).
    this.requests = new Set();
    // The global state the map definition declares, which every new style
    // is handed (see setStyle).
    this.globalState = {};
    // The global state the map was built with, which MapLibre hands the
    // style it builds again after a WebGL context loss (see loseContext).
    this.builtGlobalState = {};
    // What this runtime held on the map when the browser took the WebGL
    // context away, until MapLibre has built the style again (see
    // loseContext).
    this.lostContext = null;
    // The projection type the map definition declares, if any, and the
    // projection the style on the map declares itself (see applyProjection).
    this.projection = undefined;
    this.styleProjection = undefined;
    // Reports a projection a style put in place while it was being built,
    // until the style has loaded (see bindMapEvents).
    this.heldProjection = null;
    // True while applyProjection puts mercator in place on the way to a
    // globe.
    this.replacingProjection = false;
    // The glyphs URL and the font faces the map definition declares, if
    // any, and the style's own, which a declared one set back to nil
    // returns to (see applyGlyphs).
    this.glyphs = undefined;
    this.fontFaces = undefined;
    this.styleGlyphs = null;
    this.styleFontFaces = null;
    // The names of the registered functions the map definition declares as
    // its transform_request and missing_image_resolver, and the functions
    // MapLibre is handed in their place, which look each name up when
    // MapLibre calls them (see transformRequest and resolveMissingImage).
    // The request rules it declares, each prefix resolved against the page,
    // go through the same transform, before the function.
    this.transformRequest = null;
    this.requestRules = [];
    this.missingImageResolver = null;
    this.requestTransform = (url, resourceType) => transformRequest(this, url, resourceType);
    this.imageResolver = (id) => resolveMissingImage(this, id);
  }
}

// --- public API, imported by HoloMap.Runtime on the Elixir side ------------

// Boots the map for `cid`, or re-attaches to it if it is already running.
//
// Called from HoloMap.Map's mount action. It is safe to call more than once:
// Hologram may re-run the action for a component that is already live, and a
// client-side navigation back to the same page produces a brand new container
// element under the same cid.
export function boot(cid) {
  // A map is on its way for the cid again, so calls made while it waits for
  // its container are held for it.
  destroyed.delete(cid);
  tryBoot(cid, 1);
}

// How many frames boot waits for a map's container and its definition: about
// a second at 60 frames per second.
const BOOT_ATTEMPTS = 60;

function tryBoot(cid, attempt) {
  const container = document.getElementById(containerId(cid));
  const defs = document.getElementById(defsId(cid));
  // While Hologram morphs one page into another, the map definition can still
  // name the outgoing map (see readDefs). A map built then would get neither
  // its options nor, ever after, its style.
  const mapDef = defs ? readMapDef(defs, cid) : null;

  if (!container || !mapDef) {
    // The action fired before the DOM settled. Hologram patches synchronously,
    // so one frame is usually enough; retrying rather than throwing keeps a
    // slow first paint from turning into a hard error. A page that moves on
    // first leaves nothing to wait for, so the wait is bounded.
    if (attempt < BOOT_ATTEMPTS) {
      requestAnimationFrame(() => tryBoot(cid, attempt + 1));
      return;
    }

    let missing = `a map definition for it in #${defsId(cid)}`;

    if (!container) {
      missing = `#${containerId(cid)}`;
    } else if (!defs) {
      missing = `#${defsId(cid)}`;
    }

    warn(`gave up booting the map "${cid}": ${missing} did not appear within ${attempt} frames`);
    return;
  }

  // MapLibre could not build this map on this container, and would fail the
  // same way again (see failBoot). A container rendered for it since is a new
  // map's.
  if (failed.get(cid)?.container === container) {
    return;
  }

  failed.delete(cid);
  const existing = registry.get(cid);

  if (existing && !existing.disposed) {
    if (existing.container === container) {
      // Same live map, same node — just make sure it is in sync.
      reconcile(existing);
      return;
    }

    // The cid was re-rendered onto a new node (client-side navigation). The
    // old MapLibre instance is bound to a detached container and must go.
    dispose(existing);
  }

  // Anything already inside the container was left behind by a previous map
  // whose disposal the morph outran. Constructing on top of it would stack a
  // second canvas over the first.
  clearOrphanedCanvas(container);

  const entry = new MapEntry(cid, container, defs);
  registry.set(cid, entry);
  publishGlobalAPI();

  // MapLibre has no projection, glyphs or font faces option; they are put in
  // place once the style has loaded. The request transform and the missing
  // image resolver are named, and the functions they name are looked up when
  // MapLibre calls them. The request rules are the runtime's own. The worker
  // URL, the worker count, the image requests, the Trusted Types policy and
  // prewarming hold for the whole page (see configurePage), and the debug
  // toggles are properties of the map.
  const {
    workerUrl,
    workerCount,
    maxParallelImageRequests,
    trustedTypesPolicy,
    prewarm: prewarmed,
    projection,
    glyphs,
    fontFaces,
    transformRequest: transformName,
    requestRules,
    missingImageResolver,
    showTileBoundaries,
    showCollisionBoxes,
    showOverdrawInspector,
    showPadding,
    ...mapOptions
  } = mapDef.spec;
  entry.globalState = declaredGlobalState(mapDef.spec);
  entry.projection = projection;
  entry.glyphs = glyphs;
  entry.fontFaces = fontFaces;
  entry.transformRequest = transformName ?? null;
  entry.requestRules = compileRequestRules(requestRules);
  entry.missingImageResolver = missingImageResolver ?? null;

  if (mapOptions.globalState !== undefined) {
    mapOptions.globalState = entry.globalState;
  }

  entry.builtGlobalState = mapOptions.globalState ?? {};

  // An option, since MapLibre asks for the style while it builds the map.
  if (wantsRequestTransform(entry)) {
    mapOptions.transformRequest = entry.requestTransform;
  }

  configurePage(cid, mapDef.spec);

  try {
    entry.map = new MapLibreMap({ ...mapOptions, container });
  } catch (error) {
    failBoot(entry, mapDef, error);
    return;
  }

  // MapLibre has no option for it. The map keeps it, and hands it to every
  // style it builds; none has asked for an image yet.
  if (entry.missingImageResolver !== null) {
    entry.map.setMissingStyleImageResolver(entry.imageResolver);
  }

  // MapLibre's constructor hands the handlers' settings to enable(), which
  // reads only some of them; the others go through setters.
  applyHandlerSetters(entry, mapOptions, {});

  // MapLibre has no option for them.
  applyDebugToggles(entry, mapDef.spec, {});

  // `style.load` is the point MapLibre will accept addSource/addLayer. The
  // `load` event is later and stricter — it also waits for the first complete
  // render, which never arrives if a tile request hangs, and gating on it
  // meant a map that renders but stays permanently empty.
  //
  // A diffed style change fires it too, while the style it changed is still
  // loaded, with what this runtime owns carried into the new style (see
  // setStyle). A new style fires `styledataloading` as soon as MapLibre
  // starts building it (loadURL and loadJSON in src/style/style.ts), and
  // `style.load` once it has loaded.
  entry.map.on("styledataloading", () => {
    entry.styleLoaded = false;
    releaseCustomLayers(entry);
  });

  // A WebGL context loss takes the style away until MapLibre builds it again
  // from a snapshot, once the context is back, and that ends in `style.load`
  // (see loseContext).
  entry.map.on("webglcontextlost", () => loseContext(entry));
  entry.map.on("webglcontextrestored", () => {
    if (entry.lostContext) {
      entry.lostContext.restored = true;
    }
  });

  entry.map.on("style.load", () => {
    const lost = entry.lostContext;

    // A style MapLibre built while the context was lost, which the style it
    // builds again once the context is back replaces.
    if (lost && !lost.restored) {
      return;
    }

    entry.lostContext = null;
    unwatchStyle(entry);
    entry.styleFailure = null;
    const carried = entry.styleLoaded && entry.styleChange ? entry.styleChange.carried : null;
    entry.styleChange = null;
    entry.styleLoaded = true;
    entry.styleReady = true;

    // Before the sources are declared, so their tiles load in it. A diff
    // was handed the declared projection in place of the style's own, and
    // a style built again after a context loss holds what the map had.
    const held = entry.heldProjection;
    entry.heldProjection = null;

    if (lost) {
      entry.styleProjection = lost.styleProjection;
    } else {
      entry.styleProjection = carried ? carried.styleProjection : entry.map.getProjection();
    }

    let replaced = false;
    runGuarded(entry, () => {
      replaced = applyProjection(entry);
    });

    if (held && !replaced) {
      held();
    }

    // Before the sources as well, so their labels are laid out once. The
    // style's own are read before the declared ones replace them, unless
    // the style is the one MapLibre built again, which holds the declared
    // ones already.
    if (lost) {
      entry.styleGlyphs = lost.styleGlyphs;
      entry.styleFontFaces = lost.styleFontFaces;
    } else {
      entry.styleGlyphs = entry.map.getGlyphs();
      entry.styleFontFaces = entry.map.getFontFaces();
    }

    runGuarded(entry, () => applyGlyphs(entry));
    runGuarded(entry, () => applyFontFaces(entry));

    if (lost) {
      keepThroughRestore(entry, lost);
    } else if (carried) {
      keepCarried(entry, carried);
    } else {
      // Before anything is added: the ids the style uses itself are its own.
      leaveTakenIdsToStyle(entry, entry.hadStyle ? "new style" : "style");
    }

    if (entry.hadStyle) {
      // A new style discards every source and layer MapLibre knew about, so
      // the ones this runtime owns have to be declared again from scratch.
      // After a diff, or a context loss, this adds only what the style does
      // not hold already.
      redeclareStyleScoped(entry);
    }

    // The custom layers a diff left where its commands put them.
    if (carried) {
      runGuarded(entry, () => restackLayers(entry));
    }

    entry.hadStyle = true;

    // A style asked for while the context was lost is diffed against the
    // one MapLibre built again, and the work below waits for it.
    if (lost && lost.style) {
      setStyle(entry, lost.style.style, lost.style.options);
    }

    // Then the work that waited for this style, in the order it came: on a
    // swap, definitions that changed while it loaded and HoloMap.API calls.
    flush(entry);
    reconcile(entry);
  });

  // Until the first style loads, or MapLibre reports that it could not load
  // it.
  if (mapOptions.style) {
    watchStyle(entry);
  }

  startObserver(entry);
  ensureLivenessObserver();
  reconcile(entry);

  // After the work for the definitions, so the calls find the sources and
  // layers they name.
  releaseHeldCalls(entry);
}

// cid -> the entry of a map whose MapLibre instance could not be built, while
// its container stays on the page. Once a page moves the container away, the
// liveness observer forgets the entry, as it does a destroyed one.
const failed = new Map();

// MapLibre's Map constructor throws when it cannot build the map: since 6.7.0
// with GPUInitializationError when the browser cannot create a WebGL2
// context, and for camera limits it refuses, such as a minimum zoom above the
// maximum. Uncaught, the error would escape the boot action, and the
// application would never hear why its map stayed blank.
//
// It is reported once, through `on_error`, the way MapLibre reports an error
// event, or logged when nothing listens. There is no map to read a camera
// from, so the payload carries `error` alone. MapLibre has already taken out
// what it put in the container. Booting again on the same container would
// fail the same way, so tryBoot leaves the map alone until its cid is
// rendered onto another container.
//
// HoloMap.API calls made for the map have nothing to wait for any more. The
// ones held for its boot are dropped now, and invoke drops a later one at
// once, each time with a warning naming the failure (failedCallWarning).
function failBoot(entry, mapDef, error) {
  registry.delete(entry.cid);
  entry.failure = errorPayload({ error }).message;
  failed.set(entry.cid, entry);
  ensureLivenessObserver();
  dropHeldCalls(entry);

  const handler = (mapDef.events || {}).error;

  if (handler) {
    dispatch(entry, handler, { error: errorPayload({ error }) });
  } else {
    console.error(`[HoloMap:${entry.cid}] MapLibre could not build the map`, error);
  }
}

// Returns the live MapLibre instance for `cid`, or null. This is the seam the
// imperative API (HoloMap.API) goes through.
export function instance(cid) {
  const entry = registry.get(cid);
  return entry && !entry.disposed ? entry.map : null;
}

// A MapLibre plugin — a draw control, a geocoder, a deck.gl overlay — needs the
// raw `maplibregl.Map`, and there is no way to hand it one from Elixir. Every
// booted map is therefore reachable from ordinary JavaScript:
//
//   window.HoloMap.map("explorer").addControl(new MapboxDraw());
//
// It is also what makes a browser test able to assert on what MapLibre actually
// built, rather than on what the DOM happens to look like.
function publishGlobalAPI() {
  if (typeof window === "undefined") {
    return;
  }

  window.HoloMap = window.HoloMap || {};
  window.HoloMap.map = instance;
  window.HoloMap.destroy = destroy;
  window.HoloMap.cids = () =>
    Array.from(registry.entries())
      .filter(([, entry]) => !entry.disposed)
      .map(([cid]) => cid);

  attachRegistry();
}

// --- registered JavaScript -------------------------------------------------
//
// Some of what MapLibre takes is code, not data: a custom WebGL layer, a
// control of the application's own, a protocol's load function, a request
// transform, a resolver for missing images. JSON cannot carry a function, so
// the application provides each once, from JavaScript, under a name, and a
// component or a prop names it:
//
//   window.HoloMap = window.HoloMap || {};
//   (window.HoloMap.registry ||= []).push((register) => {
//     register.layer("buildings3d", (options, context) => new BuildingsLayer(options));
//     register.control("legend", (options, context) => new LegendControl(options));
//     register.protocol("cached", cachedLoad);
//     register.function("signedRequests", (url, resourceType, context) => ({ url }));
//   });
//
// A page can fill `window.HoloMap.registry` before this runtime loads, as a
// plain list of callbacks. The runtime runs them once it loads, and puts in
// the list's place a registry whose push() runs each callback at once, so a
// script that runs later registers the same way.
//
// Hologram builds one bundle per page, and each bundle carries its own copy of
// this runtime and of MapLibre. The registrations belong to the page, not to
// a copy: they live in the registry on `window`, and each copy that loads
// joins it rather than starting another. MapLibre keeps protocols in its
// module, so each copy adds every protocol to its own MapLibre, those
// registered before it loaded and those registered after.

// Where the registry keeps what is registered, shared by every copy of the
// runtime the page loads.
const REGISTRY_STATE = Symbol.for("holo_map.registry");

// What `register` can define, each kind under names of its own.
const REGISTRATION_KINDS = ["layer", "control", "protocol", "function"];

// The registry's state, once this copy has joined it.
let registered = null;

// Joins the page's registry, making it if this is the first copy of the
// runtime to load, and running the callbacks the page queued for it.
function attachRegistry() {
  if (typeof window === "undefined") {
    return;
  }

  const holoMap = (window.HoloMap = window.HoloMap || {});
  const existing = holoMap.registry;
  let queued = [];

  if (!existing || !existing[REGISTRY_STATE]) {
    queued = Array.isArray(existing) ? existing : [];
    holoMap.registry = createRegistry();
  }

  const state = holoMap.registry[REGISTRY_STATE];
  registered = state;

  if (!state.copies.has(onRegistered)) {
    state.copies.add(onRegistered);
    state.definitions.protocol.forEach((load, scheme) => addProtocol(scheme, load));
  }

  if (queued.length > 0) {
    holoMap.registry.push(...queued);
  }
}

function createRegistry() {
  const state = {
    definitions: Object.fromEntries(REGISTRATION_KINDS.map((kind) => [kind, new Map()])),
    // Each copy of the runtime's onRegistered.
    copies: new Set(),
    // The names registered again, which have been warned about.
    replaced: new Set(),
  };

  const register = Object.fromEntries(
    REGISTRATION_KINDS.map((kind) => [kind, (name, value) => define(state, kind, name, value)]),
  );

  const registry = {
    push(...callbacks) {
      callbacks.forEach((callback) => runRegistration(register, callback));
      return callbacks.length;
    },
  };

  Object.defineProperty(registry, REGISTRY_STATE, { value: state });
  return registry;
}

// One callback of the page's must not keep the others from registering.
function runRegistration(register, callback) {
  if (typeof callback !== "function") {
    warn(
      "window.HoloMap.registry.push() takes functions, each called with the register " +
        `functions, so it ignored ${describe(callback)}`,
    );
    return;
  }

  try {
    callback(register);
  } catch (error) {
    console.error("[HoloMap] a registration callback threw", error);
  }
}

// Registers `value` as the `kind` called `name`, in place of one registered
// under the name before, and tells every copy of the runtime.
function define(state, kind, name, value) {
  if (typeof name !== "string" || name === "" || typeof value !== "function") {
    warn(
      `register.${kind}() takes a name and a function, so it ignored the registration of ` +
        describe(name),
    );
    return;
  }

  const definitions = state.definitions[kind];
  const previous = definitions.get(name);

  if (previous === value) {
    return;
  }

  if (previous && !state.replaced.has(`${kind}:${name}`)) {
    state.replaced.add(`${kind}:${name}`);
    warn(
      `register.${kind}("${name}") replaces the ${kind} registered under that name before. ` +
        REPLACED[kind],
    );
  }

  definitions.set(name, value);
  state.copies.forEach((onRegisteredInCopy) => onRegisteredInCopy(kind, name, value));
}

// What a registration that replaces another changes, by kind.
const REPLACED = {
  layer: "A custom layer it built stays until the layer is built again.",
  control: "A custom control it built stays until the control is built again.",
  protocol: "MapLibre uses the new one from its next request.",
  function: "The maps use the new one from its next call.",
};

// This copy's part of a registration: a protocol goes into its MapLibre, and
// a factory builds what its maps were waiting for it to build.
function onRegistered(kind, name, value) {
  if (kind === "protocol") {
    addProtocol(name, value);
    return;
  }

  registry.forEach((entry) => {
    if (!entry.disposed) {
      applyRegistration(entry, kind, name);
    }
  });
}

// Adds each custom layer or control of `entry` that names the factory `name`
// and is not on the map, because no factory was registered under the name
// until now. One built by a factory registered before under the name stays.
function applyRegistration(entry, kind, name) {
  entry.entities.forEach((entity, key) => {
    const current = () => entry.entities.get(key) === entity;

    if (kind === "control" && isCustomControl(entity) && entity.spec.factory === name) {
      if (!entity.object) {
        schedule(entry, "control", () => {
          if (!entity.object && current()) {
            addControl(entry, key, entity);
          }
        });
      }
    }

    if (kind === "layer" && isCustomLayer(entity) && entity.spec.factory === name) {
      if (!entity.custom && !entity.yielded) {
        schedule(entry, "layer", () => {
          if (!entity.custom && !entity.yielded && current()) {
            addLayer(entry, entity.id, entity);
          }
        });
      }
    }
  });
}

// A value an application handed over, as a warning names it.
function describe(value) {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

// The function registered as the `kind` called `name`, if any.
function lookUp(kind, name) {
  return registered ? registered.definitions[kind].get(name) : undefined;
}

// What a registered function is handed after MapLibre's own arguments: the
// map, which is null while MapLibre builds it, and its cid.
function functionContext(entry) {
  return { map: entry.map, cid: entry.cid };
}

// The function registered under `name` for the map's `prop`, or undefined,
// with a warning once for each name on each map, for one not registered yet.
// The name is looked up each time, so a function registered later is used
// from then on.
function registeredFunction(entry, prop, name, meanwhile) {
  const fn = lookUp("function", name);

  if (!fn) {
    warnOnce(
      entry,
      `function:${prop}:${name}`,
      `the map "${entry.cid}" names "${name}" as its ${prop}, which no JavaScript has ` +
        `registered with register.function, so ${meanwhile} until it is registered`,
    );
  }

  return fn;
}

// Reports an error that JavaScript the application registered threw, as
// MapLibre reports its own: an `error` event on the map, which `on_error`
// hears, or the browser console when nothing listens. `what` says which
// piece of it threw, and the error itself is the reported error's cause.
function reportError(entry, what, error) {
  const message = `${what}: ${errorPayload({ error }).message}`;

  if (entry.map && !entry.disposed) {
    entry.map.fire(new ErrorEvent(new Error(message, { cause: error })));
    return;
  }

  console.error(`[HoloMap:${entry.cid}] ${message}`, error);
}

// --- custom layers and controls --------------------------------------------
//
// HoloMap.Layer.Custom and HoloMap.Control.Custom name a factory registered
// with register.layer or register.control. The factory builds the object
// MapLibre takes, from the component's options. MapLibre is handed a proxy
// in its place, which reads and writes the object itself and calls its
// methods with the object as `this`, so the object needs nothing from the
// runtime. The proxy reports what the object's methods throw (see
// guardedObject): a custom layer's render() runs on every frame, inside
// MapLibre's, and a control's onRemove() inside map.remove(), where an error
// would stop the map from being torn down.

// Whether `entity` is a HoloMap.Control.Custom.
function isCustomControl(entity) {
  return entity.kind === "control" && entity.spec.control === "custom";
}

// Whether `entity` is a HoloMap.Layer.Custom.
function isCustomLayer(entity) {
  return entity.kind === "layer" && entity.spec.type === "custom";
}

// How a message names a custom layer or control.
function describeCustom(entry, entity) {
  return entity.kind === "control"
    ? `the custom control "${entity.spec.id}" of the map "${entry.cid}"`
    : `the custom layer "${entity.id}" of the map "${entry.cid}"`;
}

// Builds the object of `entity`, a custom layer or control, with the factory
// its spec names, from a copy of its options. Returns {factory, object}, or
// null for a factory not registered yet, which warns once for each name on
// each map, and for one that throws or builds nothing, which is reported.
function buildCustom(entry, entity) {
  const kind = entity.kind;
  const name = entity.spec.factory;
  const factory = lookUp(kind, name);

  if (!factory) {
    warnOnce(
      entry,
      `factory:${kind}:${name}`,
      `${describeCustom(entry, entity)} names the factory "${name}", which no JavaScript has ` +
        `registered with register.${kind}, so it stays off the map until one is`,
    );
    return null;
  }

  const context = { map: entry.map, cid: entry.cid, id: customId(entity) };
  let object;

  try {
    object = factory(customOptions(entity), context);
  } catch (error) {
    reportError(entry, `${describeCustom(entry, entity)} threw in its factory "${name}"`, error);
    return null;
  }

  if (!object || (typeof object !== "object" && typeof object !== "function")) {
    reportError(
      entry,
      `${describeCustom(entry, entity)} could not be built`,
      new Error(`its factory "${name}" returned ${describe(object)}, not a ${kind}`),
    );
    return null;
  }

  return { factory, object };
}

// The id a custom layer or control's factory is told: the layer's, or the
// control's `id` prop, which defaults to its factory's name.
function customId(entity) {
  return entity.kind === "control" ? entity.spec.id : entity.id;
}

// A copy of the options a custom layer or control declares, for the
// application's JavaScript to keep: the spec stays as the runtime compares it.
function customOptions(entity) {
  return structuredClone(entity.spec.options ?? {});
}

// Calls a custom layer or control's update(options) with its new options,
// when it has one, and says whether it did. What it throws is reported, and
// the object stays as it is.
function updateCustom(entry, entity) {
  const { object } = entity.custom;

  if (typeof object.update !== "function") {
    return false;
  }

  try {
    object.update(customOptions(entity));
  } catch (error) {
    reportError(entry, `${describeCustom(entry, entity)} threw in update()`, error);
  }

  return true;
}

// A proxy for `object`, which MapLibre is handed in its place. It answers
// `fixed` keys itself, reads and writes every other on the object, and calls
// each method `guarded` names through the function given for it, which
// receives the object's method, bound to the object, and the arguments.
function guardedObject(object, fixed, guarded) {
  const methods = new Map();

  return new Proxy(
    {},
    {
      get(_target, key) {
        if (Object.hasOwn(fixed, key)) {
          return fixed[key];
        }

        const value = object[key];

        if (typeof value !== "function" || !Object.hasOwn(guarded, key)) {
          return value;
        }

        if (!methods.has(key)) {
          methods.set(key, (...args) => guarded[key]((...given) => object[key](...given), args));
        }

        return methods.get(key);
      },
      has(_target, key) {
        return Object.hasOwn(fixed, key) || key in object;
      },
      set(_target, key, value) {
        object[key] = value;
        return true;
      },
    },
  );
}

// A custom control's proxy: its onRemove reports what it throws, so that
// neither removeControl nor map.remove(), which calls it, stops halfway.
function controlProxy(entry, entity, object) {
  return guardedObject(
    object,
    {},
    {
      onRemove: (onRemove, args) => {
        try {
          return onRemove(...args);
        } catch (error) {
          reportError(entry, `${describeCustom(entry, entity)} threw in onRemove()`, error);
          return undefined;
        }
      },
    },
  );
}

// A custom layer's proxy, the layer's `id` and of type "custom" whatever its
// object says. It keeps whether the object is on the map, between the onAdd
// MapLibre calls once the layer is in the stack and the onRemove after it,
// so that the runtime can call the onRemove MapLibre owes and does not call
// (see releaseCustomLayers), and never calls it twice. MapLibre calls render,
// prerender and renderToTerrainTile on every frame: the first error each
// throws is reported, and the frame goes on.
function customLayer(entry, entity, built) {
  const custom = { ...built, onMap: false, reported: new Set(), proxy: null };

  const lifecycle = (method) => (call, args) => {
    try {
      return call(...args);
    } catch (error) {
      reportError(entry, `${describeCustom(entry, entity)} threw in ${method}()`, error);
      return undefined;
    }
  };

  const frame = (method) => (call, args) => {
    try {
      return call(...args);
    } catch (error) {
      if (!custom.reported.has(method)) {
        custom.reported.add(method);
        reportError(entry, `${describeCustom(entry, entity)} threw in ${method}()`, error);
      }

      return undefined;
    }
  };

  custom.proxy = guardedObject(
    built.object,
    { id: entity.id, type: "custom" },
    {
      onAdd: lifecycle("onAdd"),
      onRemove: (call, args) => {
        if (!custom.onMap) {
          return undefined;
        }

        custom.onMap = false;
        return lifecycle("onRemove")(call, args);
      },
      render: frame("render"),
      prerender: frame("prerender"),
      renderToTerrainTile: frame("renderToTerrainTile"),
    },
  );

  return custom;
}

// The canvas's WebGL context, which MapLibre hands a custom layer. A canvas
// answers getContext with the context it has.
function webglContext(entry) {
  try {
    return entry.map.getCanvas().getContext("webgl2");
  } catch (error) {
    return null;
  }
}

// Calls the onRemove of each custom layer MapLibre took off the map without
// it: a style built from scratch drops the layers of the style it replaces
// (_updateStyle in src/ui/map.ts: Style#_remove calls no onRemove), and so
// does map.remove(). A WebGL context loss does call it (Style#destroy).
function releaseCustomLayers(entry) {
  entry.entities.forEach((entity) => {
    const custom = isCustomLayer(entity) ? entity.custom : null;

    if (custom && custom.onMap) {
      const { onRemove } = custom.proxy;

      if (typeof onRemove === "function") {
        onRemove(entry.map, webglContext(entry));
      }

      custom.onMap = false;
    }
  });
}

// --- request_rules, transform_request and missing_image_resolver -----------
//
// HoloMap.Map's transform_request names a function MapLibre calls just
// before each request it makes, with the URL and the kind of resource, and
// which answers the request to make instead: a URL, headers, credentials
// (RequestManager in src/util/request_manager.ts), or a promise of one, which
// MapLibre awaits. MapLibre asks for the style while it builds the map, so
// the map is built with it, and a change sets another with
// setTransformRequest (since 6.19.0). What the function throws fails the one
// request MapLibre was making, which MapLibre reports through the map's
// `error` event: a request it was asked to sign does not go out unsigned.
//
// request_rules go through the same transform, before the function: the
// first rule whose URL prefix the request's URL starts with adds its headers
// and credentials, and the function is handed the request that makes, to
// sign it or to answer another. Both URLs are compared resolved against the
// page, as MapLibre resolves some URLs and not others (a GeoJSON source's
// data is resolved, a tile URL is not), and so a prefix that names a host
// ends at it: "https://tiles.example.com" is "https://tiles.example.com/",
// which "https://tiles.example.com.attacker.net/" does not start with.
//
// missing_image_resolver names a function MapLibre calls for each image a
// tile needs that the style lacks, and awaits before it reports the image as
// missing with `styleimagemissing` (setMissingStyleImageResolver in
// src/ui/map.ts, _getImagesForIds in src/render/image_manager.ts). The
// function adds the image with the map's addImage. MapLibre has no option
// for it; the map keeps it, and hands it to every style it builds.

// Whether the map definition asks for a request transform.
function wantsRequestTransform(entry) {
  return entry.transformRequest !== null || entry.requestRules.length > 0;
}

function applyRequestTransform(entry) {
  entry.map.setTransformRequest(wantsRequestTransform(entry) ? entry.requestTransform : null);
}

// The request rules of a map definition, as the transform matches them.
function compileRequestRules(rules) {
  return (Array.isArray(rules) ? rules : []).map((rule) => ({
    prefix: absoluteUrl(rule.urlPrefix),
    headers: rule.headers ?? null,
    credentials: rule.credentials ?? null,
  }));
}

// The request the first rule matching `url` makes of it, or undefined for a
// URL no rule matches. Each is a new object, which MapLibre may write into.
function applyRequestRules(entry, url) {
  if (entry.requestRules.length === 0) {
    return undefined;
  }

  const resolved = absoluteUrl(url);
  const rule = entry.requestRules.find((each) => resolved.startsWith(each.prefix));

  if (!rule) {
    return undefined;
  }

  const request = { url };

  if (rule.headers) {
    request.headers = { ...rule.headers };
  }

  if (rule.credentials) {
    request.credentials = rule.credentials;
  }

  return request;
}

// MapLibre awaits the transform inside a try wherever it calls it, and fails
// the request with what the transform throws, or with what a promise it
// answers with rejects with, as an `error` event (loadURL in
// src/style/style.ts, _diffStyle in src/ui/map.ts, and every other caller).
// A throw is caught before MapLibre's call returns, and the style's first
// request is made while MapLibre builds the map, so its failure would be
// reported before the runtime, or `on_error`, could listen for it. A
// rejected promise fails the request the same way, once the map is built.
function transformRequest(entry, url, resourceType) {
  try {
    return transformedRequest(entry, url, resourceType);
  } catch (error) {
    return Promise.reject(error);
  }
}

function transformedRequest(entry, url, resourceType) {
  const ruled = applyRequestRules(entry, url);

  if (entry.transformRequest === null) {
    return ruled;
  }

  const transform = registeredFunction(
    entry,
    "transform_request",
    entry.transformRequest,
    entry.requestRules.length > 0
      ? "its requests go out as its request_rules make them"
      : "its requests go out as MapLibre makes them",
  );

  if (!transform) {
    return ruled;
  }

  // The function's own copy, which it may change and answer with.
  const request = ruled ? copyRequest(ruled) : { url };
  const answer = transform(url, resourceType, { ...functionContext(entry), request });

  // MapLibre takes nothing for the request as it is, but awaits a promise
  // and reads the URL of what it resolves to.
  if (answer && typeof answer.then === "function") {
    return answer.then((resolved) => resolved || ruled || { url });
  }

  return answer || ruled;
}

// A copy of a request, its headers included.
function copyRequest(request) {
  return request.headers ? { ...request, headers: { ...request.headers } } : { ...request };
}

// MapLibre calls every resolver of a tile's images inside one Array.from,
// so one that throws would fail every image of the tile, and it settles a
// promise that rejects without a word. Both are reported, and the image
// stays missing. An image a HoloMap.Image declares is the component's to
// add, once it has loaded, and the function is not asked for it.
function resolveMissingImage(entry, id) {
  if (entry.entities.has(keyFor("image", id))) {
    return undefined;
  }

  const name = entry.missingImageResolver;
  const resolve = registeredFunction(
    entry,
    "missing_image_resolver",
    name,
    "MapLibre reports the images it lacks as missing",
  );

  if (!resolve) {
    return undefined;
  }

  const failed = (error) =>
    reportError(
      entry,
      `the missing_image_resolver "${name}" of the map "${entry.cid}" failed for the image "${id}"`,
      error,
    );

  try {
    const result = resolve(id, functionContext(entry));
    return result && typeof result.then === "function" ? result.then(undefined, failed) : result;
  } catch (error) {
    failed(error);
    return undefined;
  }
}

// Calls a method on the MapLibre instance for `cid`, queueing the call if the
// map has not booted or its style has not finished loading, and dropping it
// with a warning if destroy/1 tore the map down or MapLibre could not build
// it. HoloMap.Runtime.call/3 sends the call as one JSON string, as requests
// travel, so that no atom in it reaches Hologram's interop, which would read
// an atom that names a global, such as :top, as that global:
//
//   { "method": "setFeatureState", "args": [...] }
export function invoke(cid, encoded) {
  const call = readCall(cid, encoded);

  if (!call) {
    return;
  }

  const { method, args } = call;
  const entry = registry.get(cid);

  if (destroyed.has(cid)) {
    warn(`the map with cid "${cid}" was destroyed, so ${method}() is ignored`);
    return;
  }

  if (failed.has(cid)) {
    warn(failedCallWarning(failed.get(cid), `so ${method}() is ignored`));
    return;
  }

  if (!entry || entry.disposed) {
    holdUntilBoot(cid, method, args);
    return;
  }

  invokeOn(entry, method, args);
}

// The method and arguments of the call `encoded` describes, or null, with a
// warning, when it names no method or its arguments are not a list.
function readCall(cid, encoded) {
  let spec = null;

  try {
    spec = JSON.parse(encoded);
  } catch (error) {
    spec = null;
  }

  if (!spec || typeof spec.method !== "string" || !Array.isArray(spec.args)) {
    warn(
      `ignored a call for the map "${cid}" that names no method or whose arguments are not a ` +
        `list: ${encoded}`,
    );
    return null;
  }

  return { method: spec.method, args: spec.args };
}

// cid -> the entry of a map that destroy/1 tore down while its container
// stayed on the page. Nothing is going to boot for a call made for it, so the
// call is not held. Once a page moves the container away, by removing it or
// by patching it into an element of its own, the map can come back under the
// cid, and the liveness observer forgets the entry.
const destroyed = new Map();

// cid -> { calls, timer }: the calls made for a map that has not booted yet.
//
// Hologram runs the actions components put in place from `init` once the
// page has rendered, one component after another. A page's own action (cid
// "page") can therefore run before the boot of a map, and a call it makes for
// that map arrives first. Calls for a map that does not boot in time are
// dropped, so none reaches a map of the same cid rendered later by another
// page.
const unbooted = new Map();
const UNBOOTED_CALL_TIMEOUT = 5000;

// Holds a call, or with `record` a request (see request), until the map
// boots.
function holdUntilBoot(cid, method, args, record = null) {
  let held = unbooted.get(cid);

  if (!held) {
    held = { calls: [], timer: null };
    unbooted.set(cid, held);

    held.timer = setTimeout(() => {
      unbooted.delete(cid);
      const seconds = UNBOOTED_CALL_TIMEOUT / 1000;
      const reason = `no map with cid "${cid}" booted within ${seconds} seconds`;
      const dropped = answerHeldRequests(held.calls, reason);

      if (dropped.length > 0) {
        warn(`${reason}, so the calls made for it were dropped: ${callNames(dropped)}`);
      }
    }, UNBOOTED_CALL_TIMEOUT);
  }

  held.calls.push([method, args, record]);
}

// Hands the calls made before `entry`'s map booted to it, in order.
function releaseHeldCalls(entry) {
  const held = takeHeldCalls(entry.cid);

  if (held) {
    held.calls.forEach(([method, args, record]) => {
      if (record) {
        requestOn(entry, record);
      } else {
        invokeOn(entry, method, args);
      }
    });
  }
}

// Drops the calls made before `entry`'s map failed to build, and answers the
// requests among them with MapLibre's error.
function dropHeldCalls(entry) {
  const held = takeHeldCalls(entry.cid);

  if (held) {
    const dropped = answerHeldRequests(held.calls, failureMessage(entry));

    if (dropped.length > 0) {
      const names = callNames(dropped);
      warn(failedCallWarning(entry, `so the calls made for it were dropped: ${names}`));
    }
  }
}

// Answers each request among held `calls` with an error saying `reason`, and
// returns the calls nobody heard about: the calls that are not requests, and
// the requests whose page has gone.
function answerHeldRequests(calls, reason) {
  return calls.filter(([, , record]) => !record || !answerError(record, reason));
}

function callNames(calls) {
  return calls.map(([name]) => `${name}()`).join(", ");
}

// The calls held for `cid`'s boot, no longer held.
function takeHeldCalls(cid) {
  const held = unbooted.get(cid);

  if (held) {
    clearTimeout(held.timer);
    unbooted.delete(cid);
  }

  return held;
}

function failedCallWarning(entry, consequence) {
  return `${failureMessage(entry)}, ${consequence}`;
}

function failureMessage(entry) {
  return `MapLibre could not build the map "${entry.cid}" (${entry.failure})`;
}

function invokeOn(entry, method, args) {
  // A map whose style failed to load has nothing to wait for, and a new
  // style needs no style before it (see failNewStyle).
  if (method === "setStyle" && entry.styleFailure !== null) {
    runGuarded(entry, () => setStyle(entry, ...args));
    return;
  }

  const work = () => {
    const target = entry.map;

    if (method === "setStyle") {
      setStyle(entry, ...args);
      return;
    }

    // HoloMap.API.expand_cluster/4: no MapLibre method of its own, as it
    // asks a source and then moves the map.
    if (method === "expandCluster") {
      expandCluster(entry, ...args);
      return;
    }

    // HoloMap.API.trigger_geolocate/1, a method of a control.
    if (method === "triggerGeolocate") {
      triggerGeolocate(entry);
      return;
    }

    // HoloMap.API.update_geojson/3, a method of a source.
    if (method === "updateGeoJSON") {
      updateGeoJSON(entry, ...args);
      return;
    }

    // HoloMap.API.download_image/2, which reads the canvas.
    if (method === "downloadImage") {
      downloadImage(entry, ...args);
      return;
    }

    if (typeof target[method] !== "function") {
      warn(`maplibregl.Map has no method "${method}()"`);
      return;
    }

    target[method](...withEasing(method, args));
  };

  // What failNewStyle looks for among the work held for a style.
  work.restyles = method === "setStyle";
  schedule(entry, "layer", work);
}

// --- requests --------------------------------------------------------------

// The most features a reply carries for a request that names no limit of its
// own. HoloMap.API sends its own default, which is the same.
const DEFAULT_FEATURE_LIMIT = 100;

// The map methods whose answer is a list of features. A reply carries at most
// the request's `limit` of them, each as serializeFeature makes it, and says
// whether it left any out. Each entry gives what MapLibre leaves off the
// features it finds: querySourceFeatures returns them with no source or
// source layer, which its arguments name.
const FEATURE_ANSWERS = new Map([
  ["queryRenderedFeatures", () => ({})],
  [
    "querySourceFeatures",
    ([source, parameters]) => ({ source, sourceLayer: parameters && parameters.sourceLayer }),
  ],
]);

// The source methods whose answer is a list of features, which a reply
// carries as it carries the map's, each feature with the source asked as its
// source. Each entry gives the arguments to call the method with. A
// clustered GeoJSON source's getClusterLeaves(clusterId, limit, offset)
// pages through a cluster's points: the request's limit takes the place of
// its own, which HoloMap.API.get_cluster_leaves/4 sends as the same number,
// and the runtime asks for one point more, to tell whether the answer left
// any out. An offset that is not a non-negative integer is 0.
const SOURCE_FEATURE_ANSWERS = new Map([
  [
    "getClusterLeaves",
    ([clusterId, , offset], limit) => [
      clusterId,
      limit + 1,
      Number.isInteger(offset) && offset >= 0 ? offset : 0,
    ],
  ],
  ["getClusterChildren", (args) => args],
]);

// How the request's method finds features, or null for a method that does
// not: the arguments to call it with, and what MapLibre leaves off the
// features it finds.
function featureQuery(record) {
  if (record.source === null) {
    const origin = FEATURE_ANSWERS.get(record.method);
    return origin ? { args: record.args, found: origin(record.args) } : null;
  }

  const argsFor = SOURCE_FEATURE_ANSWERS.get(record.method);

  return argsFor
    ? { args: argsFor(record.args, record.limit), found: { source: record.source } }
    : null;
}

// Asks the map for `cid`, or one of its sources, for something, and
// dispatches the answer to the request's reply action. HoloMap.Runtime
// sends the request as one JSON string, as component specifications travel,
// so that no atom in it reaches Hologram's interop, which would read an atom
// that names a global, such as :top, as that global:
//
//   { "method": "queryRenderedFeatures", "args": [...],
//     "reply": { "action": ..., "target": ..., "params": {...} },
//     "source": null, "limit": 100, "geometry": true }
//
// A request is queued with the calls invoke queues, in order, and answered
// once: with `result`, or with `error` when the call throws, MapLibre reports
// an error while it answers, a promise it returns rejects, or the map is not
// there to answer. A request for a map that has not booted waits for it, as
// a call does, and one for a map destroy/1 tore down or MapLibre could not
// build is answered with an error at once. The reply reaches the application
// only while the container the request was made for is on the page: once the
// page has moved on, nobody is waiting for it.
export function request(cid, encoded) {
  const record = readRequest(cid, encoded);

  if (!record) {
    return;
  }

  if (destroyed.has(cid)) {
    if (!answerError(record, `the map "${cid}" was destroyed`)) {
      warn(`the map with cid "${cid}" was destroyed, so ${record.method}() is ignored`);
    }

    return;
  }

  if (failed.has(cid)) {
    const entry = failed.get(cid);

    if (!answerError(record, failureMessage(entry))) {
      warn(failedCallWarning(entry, `so ${record.method}() is ignored`));
    }

    return;
  }

  const entry = registry.get(cid);

  if (!entry || entry.disposed) {
    holdUntilBoot(cid, record.method, record.args, record);
    return;
  }

  requestOn(entry, record);
}

// The request `encoded` describes, or null, with a warning, when it names no
// method or no reply action.
function readRequest(cid, encoded) {
  let spec = null;

  try {
    spec = JSON.parse(encoded);
  } catch (error) {
    spec = null;
  }

  const reply = spec && spec.reply;

  if (!spec || typeof spec.method !== "string" || !reply || typeof reply.action !== "string") {
    warn(`ignored a request for the map "${cid}" that names no method or reply action: ${encoded}`);
    return null;
  }

  return {
    cid,
    method: spec.method,
    args: Array.isArray(spec.args) ? spec.args : [],
    source: typeof spec.source === "string" ? spec.source : null,
    limit: Number.isInteger(spec.limit) && spec.limit > 0 ? spec.limit : DEFAULT_FEATURE_LIMIT,
    geometry: spec.geometry !== false,
    reply,
    // The container on the page when the request was made. The reply goes
    // only to the page that holds it. A request made before the map's
    // container rendered takes the container of the map that answers it.
    container: document.getElementById(containerId(cid)),
    entry: null,
    answered: false,
  };
}

function requestOn(entry, record) {
  record.entry = entry;
  record.container = record.container || entry.container;

  // Nothing answers it until the map is asked for another style (see
  // failNewStyle).
  if (entry.styleFailure !== null) {
    answerError(record, styleFailureMessage(entry));
    return;
  }

  entry.requests.add(record);
  schedule(entry, "layer", () => runRequest(entry, record));
}

function runRequest(entry, record) {
  if (record.answered) {
    return;
  }

  // No longer held for a style (see failNewStyle).
  record.ran = true;

  let outcome;

  try {
    outcome = callForAnswer(entry, record);
  } catch (error) {
    answer(record, { error: errorPayload({ error }) });
    return;
  }

  const { value, reported } = outcome;

  if (reported) {
    answer(record, { error: errorPayload(reported) });
  } else if (value && typeof value.then === "function") {
    value.then(
      (result) => answerWith(record, result),
      (error) => answer(record, { error: errorPayload({ error }) }),
    );
  } else {
    answerWith(record, value);
  }
}

// Calls the request's method, listening meanwhile for the `error` event by
// which MapLibre reports most of what its style methods refuse: a query for a
// layer the style lacks, feature state for a source it lacks. Such a method
// returns an empty answer, so the error is the answer. The map's `on_error`
// hears it as well.
//
// setStyle is refused: it changes the style, which set_style/3 does, and
// called here it would bypass what the runtime does around a style change.
function callForAnswer(entry, record) {
  if (record.method === "setStyle" && record.source === null) {
    throw new Error(
      "setStyle() changes the map rather than answering; use HoloMap.API.set_style/3",
    );
  }

  // HoloMap.API.export_image/2, which reads the canvas, in a promise.
  if (record.method === "exportImage" && record.source === null) {
    return { value: exportImage(entry, record.args[0] || {}), reported: null };
  }

  const target = requestTarget(entry, record);
  const query = featureQuery(record);
  const args = query ? query.args : record.args;
  let reported = null;
  const listener = (event) => {
    reported = reported || event;
  };

  entry.map.on("error", listener);
  let value;

  try {
    value = target[record.method](...args);
  } finally {
    entry.map.off("error", listener);
  }

  return { value, reported };
}

// The map, or the source the request names, if it has the method asked for.
function requestTarget(entry, record) {
  if (record.source === null) {
    if (typeof entry.map[record.method] !== "function") {
      throw new Error(`maplibregl.Map has no method "${record.method}()"`);
    }

    return entry.map;
  }

  const source = entry.map.getSource(record.source);

  if (!source) {
    throw new Error(`the map "${entry.cid}" has no source "${record.source}"`);
  }

  if (typeof source[record.method] !== "function") {
    throw new Error(`the source "${record.source}" has no method "${record.method}()"`);
  }

  return source;
}

function answerWith(record, value) {
  if (record.answered) {
    return;
  }

  let payload;

  try {
    payload = replyPayload(record, value);
  } catch (error) {
    payload = { error: errorPayload({ error }) };
  }

  answer(record, payload);
}

// What the reply carries for `value`: the features, bounded, for a method
// that finds features, and plain data for anything else. A source that
// answers a question for features with null, as one that is not clustered
// answers its cluster methods, is answered with an error.
function replyPayload(record, value) {
  const query = featureQuery(record);

  if (!query) {
    return { result: plainAnswer(value, record.method) };
  }

  if (value === null && record.source !== null) {
    throw new Error(
      `the source "${record.source}" is not clustered, so ${record.method}() found nothing`,
    );
  }

  const features = Array.isArray(value) ? value : [];
  const { found } = query;

  return {
    result: features.slice(0, record.limit).map((feature) => {
      const serialized = serializeFeature(feature, { geometry: record.geometry });
      serialized.source = serialized.source || found.source || null;
      serialized.source_layer = serialized.source_layer || found.sourceLayer || null;
      return plainAnswer(serialized, record.method);
    }),
    truncated: features.length > record.limit,
  };
}

// `value` as data that can cross into Elixir: what JSON.stringify would make
// of it, except that MapLibre's LngLat and Point become [lng, lat] and [x, y],
// and a LngLatBounds [[west, south], [east, north]], as event payloads carry
// them. So undefined and a number that is not finite become nil, and an
// object drops its undefined and function values. Any other object that is
// not plain data, such as a DOM element or a MapLibre object, has no place in
// an action's params, and is refused with a TypeError naming its type.
function plainAnswer(value, method) {
  if (value === null || value === undefined) {
    return null;
  }

  switch (typeof value) {
    case "number":
      return Number.isFinite(value) ? value : null;
    case "string":
    case "boolean":
      return value;
    case "function":
    case "symbol":
      return null;
    default:
      break;
  }

  if (value instanceof LngLat) {
    return toLngLat(value);
  }

  if (value instanceof Point) {
    return [value.x, value.y];
  }

  if (value instanceof LngLatBounds) {
    return [
      [value.getWest(), value.getSouth()],
      [value.getEast(), value.getNorth()],
    ];
  }

  if (Array.isArray(value)) {
    return value.map((item) => plainAnswer(item, method));
  }

  const prototype = Object.getPrototypeOf(value);

  if (prototype !== Object.prototype && prototype !== null) {
    const type = (value.constructor && value.constructor.name) || typeof value;
    throw new TypeError(
      `${method}() returned an object of type ${type}, which cannot be sent to Elixir`,
    );
  }

  const plain = {};

  Object.entries(value).forEach(([key, item]) => {
    if (item !== undefined && typeof item !== "function" && typeof item !== "symbol") {
      plain[key] = plainAnswer(item, method);
    }
  });

  return plain;
}

// Dispatches `payload` to the request's reply action, over the reply's
// params, unless the request has been answered. Returns whether the reply
// reached the page that made the request: false once that page has gone.
function answer(record, payload) {
  if (record.answered) {
    return false;
  }

  record.answered = true;

  if (record.entry) {
    record.entry.requests.delete(record);
  }

  const { container } = record;

  if (!container || !container.isConnected || container.id !== containerId(record.cid)) {
    return false;
  }

  return sendAction(record.reply, payload);
}

function answerError(record, message) {
  return answer(record, { error: { message } });
}

// --- the view as an image ---------------------------------------------------
//
// HoloMap.API.download_image/2 and export_image/2 read the map's canvas.
// MapLibre asks for a WebGL context that keeps its drawing buffer only until
// the browser shows the frame, unless the map's canvasContextAttributes ask
// for preserveDrawingBuffer (the Map constructor in src/ui/map.ts), so a read
// at any other time can find the canvas blank. MapLibre fires `render` once
// it has drawn a frame, within that frame (_render), so the runtime asks for
// a frame with triggerRepaint() and reads the canvas in the `render` that
// follows. The canvas holds what WebGL drew: markers, popups, controls and
// the attribution are elements of the page, and are not in it.

// How long a blob: URL handed to a download link lives. Firefox drops a
// download whose URL is revoked as soon as the link is clicked.
const DOWNLOAD_URL_LIFETIME = 10000;

// The data URL a browser makes of a canvas it makes no image of, such as one
// of no pixels.
const NO_IMAGE = "data:,";

// Resolves with what `read` makes of the canvas in the next frame MapLibre
// draws, or rejects with what it throws.
function readCanvas(entry, read) {
  return new Promise((resolve, reject) => {
    entry.map.once("render", () => {
      try {
        resolve(read(entry.map.getCanvas()));
      } catch (error) {
        reject(error);
      }
    });

    entry.map.triggerRepaint();
  });
}

function noImage(entry) {
  return new Error(`the browser made no image of the map "${entry.cid}", whose canvas has no pixels`);
}

// Saves the next frame as a file, through a link the browser downloads from,
// as it would for a link the user clicked. toBlob reads the canvas when it
// is called, and hands over the image a task later. A failure is reported
// through on_error, or logged.
function downloadImage(entry, { filename, format = "image/png", quality } = {}) {
  readCanvas(
    entry,
    (canvas) =>
      new Promise((resolve, reject) => {
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(noImage(entry))), format, quality);
      }),
  )
    .then((blob) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.setAttribute("href", url);
      link.setAttribute("download", filename || `${entry.cid}.png`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME);
    })
    .catch((error) => {
      if (!entry.disposed) {
        reportError(entry, `HoloMap.API.download_image/2 could not save the map "${entry.cid}"`, error);
      }
    });
}

// The default of HoloMap.API.export_image/2's max_bytes.
const DEFAULT_MAX_IMAGE_BYTES = 1000000;

// Answers with the next frame as a data URL, measured before anything is
// sent: one longer than `maxBytes` is answered with an error, and stays in
// the browser. A data URL is ASCII, so its length is its size in bytes. The
// browser writes a PNG for a format it cannot write, and the answer says
// which it wrote.
function exportImage(entry, { format = "image/png", quality, maxBytes } = {}) {
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_IMAGE_BYTES;

  return readCanvas(entry, (canvas) => {
    const url = canvas.toDataURL(format, quality);

    if (url === NO_IMAGE || !url.startsWith("data:image/")) {
      throw noImage(entry);
    }

    if (url.length > limit) {
      throw new Error(
        `the image of the map "${entry.cid}" is ${url.length} bytes as a data URL, more than ` +
          `max_bytes, ${limit}, so it was not sent`,
      );
    }

    return {
      data_url: url,
      format: url.slice("data:".length, url.indexOf(";")),
      width: canvas.width,
      height: canvas.height,
    };
  });
}

// MapLibre takes a camera move's `easing` as a function of time, which JSON
// cannot carry, so HoloMap.API sends the name of one of these curves, or the
// control points of a cubic Bézier curve as CSS's cubic-bezier() takes them,
// and the function is built here. The named curves are CSS's timing keywords.
const EASINGS = {
  linear: (t) => t,
  "ease-in": cubicBezier(0.42, 0, 1, 1),
  "ease-out": cubicBezier(0, 0, 0.58, 1),
  "ease-in-out": cubicBezier(0.42, 0, 0.58, 1),
};

// Replaces the `easing` of a camera call's options with its function. MapLibre
// would call anything else inside an animation frame, where nothing catches
// what it throws, so an easing that names no curve is left out, and MapLibre
// eases the move its own way.
function withEasing(method, args) {
  return args.map((arg) => {
    if (!arg || typeof arg !== "object" || Array.isArray(arg) || !("easing" in arg)) {
      return arg;
    }

    const { easing, ...options } = arg;
    const curve = easingCurve(easing);

    if (curve) {
      return { ...options, easing: curve };
    }

    warn(
      `${method}() was given an easing that names no curve, ${JSON.stringify(easing)}, ` +
        "so MapLibre eases the move its own way",
    );
    return options;
  });
}

function easingCurve(easing) {
  if (typeof easing === "string") {
    return Object.prototype.hasOwnProperty.call(EASINGS, easing) ? EASINGS[easing] : null;
  }

  if (!Array.isArray(easing) || easing.length !== 5 || easing[0] !== "cubic-bezier") {
    return null;
  }

  const [, x1, y1, x2, y2] = easing;
  const valid =
    [x1, y1, x2, y2].every(Number.isFinite) && x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1;

  return valid ? cubicBezier(x1, y1, x2, y2) : null;
}

// The curve of a CSS cubic-bezier(x1, y1, x2, y2) timing function, from
// (0, 0) to (1, 1): x is the time, y the progress. The time is solved for the
// curve's parameter with Newton's method, and by bisection where that does not
// converge, as @mapbox/unitbezier, which MapLibre's own bezier() uses, solves
// it.
function cubicBezier(x1, y1, x2, y2) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;

  const curveX = (s) => ((ax * s + bx) * s + cx) * s;
  const curveY = (s) => ((ay * s + by) * s + cy) * s;
  const slopeX = (s) => (3 * ax * s + 2 * bx) * s + cx;
  const EPSILON = 1e-7;

  const solve = (x) => {
    let s = x;

    for (let step = 0; step < 8; step += 1) {
      const error = curveX(s) - x;

      if (Math.abs(error) < EPSILON) {
        return s;
      }

      const slope = slopeX(s);

      if (Math.abs(slope) < EPSILON) {
        break;
      }

      s -= error / slope;
    }

    let low = 0;
    let high = 1;
    s = x;

    while (high - low > EPSILON) {
      if (curveX(s) < x) {
        low = s;
      } else {
        high = s;
      }

      s = (low + high) / 2;
    }

    return s;
  };

  return (t) => {
    if (t <= 0) {
      return 0;
    }

    return t >= 1 ? 1 : curveY(solve(t));
  };
}

// Tears the map down explicitly. Ordinarily the container observer does this,
// but a caller that knows the map is finished can reclaim the WebGL context
// immediately rather than waiting for the next DOM mutation.
export function destroy(cid) {
  const entry = registry.get(cid);

  if (entry) {
    dispose(entry);
    destroyed.set(cid, entry);
  }
}

// --- reconciliation --------------------------------------------------------

// One observer for every map, watching the document for the removal of a
// container.
//
// The per-map observer below cannot see this: it is aimed at the definitions
// element, and removing an *ancestor* of that element mutates the ancestor's
// parent, not the element itself — so no callback fires and the map keeps its
// WebGL context after Hologram has navigated the page away. Browsers hand out a
// small, fixed number of those contexts, so a leak per navigation is a map that
// eventually refuses to render at all.
//
// The callback is coalesced into one animation frame and then only reads a
// boolean per live map, so it stays cheap on a busy document.
let livenessObserver = null;

function ensureLivenessObserver() {
  if (livenessObserver || typeof MutationObserver === "undefined") {
    return;
  }

  livenessObserver = new MutationObserver(() => {
    // Disposal runs in the observer callback itself rather than a frame later.
    // MutationObserver callbacks are microtasks, so this lands immediately
    // after Hologram's DOM patch and well before the next paint — the window
    // in which a detached map can still emit is as small as it can be made.
    // Reading `isConnected` per live map is cheap enough to do eagerly.
    registry.forEach((entry) => {
      if (!entry.disposed && isStale(entry)) {
        dispose(entry);
      }
    });

    [destroyed, failed].forEach((entries) =>
      entries.forEach((entry, cid) => {
        if (isStale(entry)) {
          entries.delete(cid);
        }
      }),
    );

    if (registry.size === 0 && destroyed.size === 0 && failed.size === 0 && livenessObserver) {
      livenessObserver.disconnect();
      livenessObserver = null;
    }
  });

  livenessObserver.observe(document.documentElement, { childList: true, subtree: true });
}

function startObserver(entry) {
  const observer = new MutationObserver(() => {
    if (entry.disposed) {
      return;
    }

    if (!entry.container.isConnected) {
      // Hologram replaced the page under this map. Nothing will call back into
      // this runtime again, so this is the only chance to free the context.
      dispose(entry);
      return;
    }

    reconcile(entry);
  });

  observer.observe(entry.defs, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-hm", "data-hm-key", "data-hm-spec", "data-hm-events"],
  });

  entry.observer = observer;
}

function reconcile(entry) {
  if (entry.disposed) {
    return;
  }

  const desired = readDefs(entry);
  const seen = new Set();
  const taken = [];
  const reordered = reorderedKinds(entry, desired);

  // Every known definition takes its new position before any work runs. Work
  // on a map whose style is ready runs inside the loop below, and a layer or
  // a control is placed by where the others are now declared.
  desired.forEach((def, index) => {
    const known = entry.entities.get(def.key);

    if (known) {
      known.index = index;
    }
  });

  desired.forEach((def, index) => {
    if (def.kind === "map") {
      applyMapDef(entry, def);
      return;
    }

    seen.add(def.key);
    const previous = entry.entities.get(def.key);

    // A definition whose kind changes has a new key, so it is a replacement:
    // the new object is added here and the old one removed below, each from
    // its own record, so neither step can act on the other object.
    if (!previous) {
      const entity = {
        kind: def.kind,
        id: def.id,
        spec: def.spec,
        events: def.events,
        encoded: def.encoded,
        element: def.element,
        index,
        object: null,
      };

      entry.entities.set(def.key, entity);

      // While the style takes work, the entity is added at once, so whether
      // the style uses its id is decided now. Otherwise the next `style.load`
      // decides it (see leaveTakenIdsToStyle).
      if (entry.styleReady && heldByStyle(entry, entity)) {
        entity.yielded = true;
        taken.push(entity);
      }

      schedule(entry, def.kind, () => addEntity(entry, def.key));
      return;
    }

    const specChanged = previous.encoded.spec !== def.encoded.spec;
    const contentChanged = previous.encoded.content !== def.encoded.content;
    const eventsChanged = previous.encoded.events !== def.encoded.events;

    previous.element = def.element;

    if (specChanged || contentChanged) {
      const before = { spec: previous.spec, content: previous.encoded.content };

      // A slot that changed alone leaves the spec as it was, unparsed.
      if (specChanged) {
        previous.spec = def.spec;
        previous.encoded.spec = def.encoded.spec;
      }

      previous.encoded.content = def.encoded.content;
      schedule(entry, def.kind, () => updateEntity(entry, def.key, before));
    }

    if (eventsChanged) {
      previous.events = def.events;
      previous.encoded.events = def.encoded.events;
      schedule(entry, def.kind, () => bindEvents(entry, def.key));
    }
  });

  // Once every definition is known, so a source's warning names all its
  // layers.
  warnTaken(entry, taken, "style");

  // Every removed definition is marked before any is taken off the map, so a
  // source removed with its terrain does not warn that the terrain lost it.
  const removed = Array.from(entry.entities).filter(([key]) => !seen.has(key));

  removed.forEach(([, record]) => {
    record.removed = true;
  });

  removed.forEach(([key, record]) => {
    entry.entities.delete(key);
    schedule(entry, record.kind, () => removeEntity(entry, key, record));
  });

  if (reordered.has("layer")) {
    schedule(entry, "layer", () => stackOwnedLayers(entry, ownedLayersOnMap(entry)));
  }

  if (reordered.has("marker")) {
    schedule(entry, "marker", () => restackMarkers(entry));
  }
}

// The kinds, among layers and markers, whose known definitions `desired`
// puts in another order than they had: the items of a keyed {%for} that
// Hologram moved when its list was reordered. A definition that is new, or
// changed kind, has no place to keep yet.
function reorderedKinds(entry, desired) {
  const kinds = new Set();

  ["layer", "marker"].forEach((kind) => {
    const known = desired.filter(
      (def) => def.kind === kind && entry.entities.get(def.key)?.kind === kind,
    );
    const before = [...known].sort(
      (a, b) => entry.entities.get(a.key).index - entry.entities.get(b.key).index,
    );

    if (known.some((def, at) => def !== before[at])) {
      kinds.add(kind);
    }
  });

  return kinds;
}

// Definitions are matched by ownership, not merely by position.
//
// Hologram does not tear the old page's DOM down and build the new one — it
// *morphs* one into the other, patching attributes in place. So during a
// navigation the outgoing map's definition elements briefly carry the incoming
// page's values, and a reconciler that trusted containment alone would read
// them as prop changes on the live map: a camera jump, layers swapped, events
// rebound, all on a map that is about to be discarded.
//
// Every definition therefore names the cid it belongs to in `data-hm-map`, and
// anything that does not name this one is ignored until the dust settles.
function readDefs(entry) {
  return Array.from(entry.defs.querySelectorAll(DEF_SELECTOR))
    .map(readDef)
    .filter((def) => def && def.mapCid === entry.cid);
}

function readMapDef(defs, cid) {
  const element = defs.querySelector('[data-hm="map"]');
  const def = element ? readDef(element) : null;

  return def && def.mapCid === cid ? def : null;
}

function readDef(element) {
  const kind = element.getAttribute("data-hm");

  if (!kind) {
    return null;
  }

  const rawSpec = element.getAttribute("data-hm-spec") || "{}";
  const rawEvents = element.getAttribute("data-hm-events") || "{}";

  const content = contentOf(element);
  const id = element.getAttribute("data-hm-key") || kind;

  const def = {
    kind,
    mapCid: element.getAttribute("data-hm-map"),
    // MapLibre keeps sources, layers and images in separate namespaces, and a
    // source and the layer drawing it commonly share an id. Definitions are
    // told apart by kind as well, so those never stand for one another; `id`
    // alone is what MapLibre is given.
    key: keyFor(kind, id),
    id,
    encoded: { spec: rawSpec, events: rawEvents, content },
    element,
  };

  // Every render reconciles every definition, and a source's spec can carry
  // megabytes of GeoJSON. The attribute strings tell what changed, so `spec`
  // and `events` are parsed only once something reads them, and reconcile
  // reads them only for a definition new to the map or one whose attribute
  // changed. Nothing parsed is kept from one read of the DOM to the next, so
  // no two entities share a value: what MapLibre writes into an object it is
  // handed, as Style#addSource writes `collectResourceTiming` into a source's
  // spec, stays with the entity that handed it over.
  parseOnRead(def, "spec", rawSpec);
  parseOnRead(def, "events", rawEvents);

  return def;
}

// Gives `def` a `name` that holds `raw` parsed, parsed the first time it is
// read.
function parseOnRead(def, name, raw) {
  Object.defineProperty(def, name, {
    configurable: true,
    enumerable: true,
    get() {
      const value = parseJSON(raw, {});
      Object.defineProperty(def, name, { value, enumerable: true, writable: true });
      return value;
    },
  });
}

function keyFor(kind, id) {
  return `${kind}:${id}`;
}

// Slot markup for markers and popups, or null when the slot is empty. The
// emptiness check is what decides whether a marker gets MapLibre's default pin
// or a custom element, so it must ignore the whitespace Hologram indents with.
function contentOf(element) {
  const holder = element.querySelector("[data-hm-content]");

  if (!holder) {
    return null;
  }

  const html = holder.innerHTML;
  return html.trim() === "" ? null : html;
}

// --- map-level props -------------------------------------------------------

function applyMapDef(entry, def) {
  const previous = entry.mapEncoded;
  entry.mapEncoded = def.encoded.spec;

  if (previous === undefined) {
    // First pass: these values were already handed to the constructor.
    entry.mapEventsEncoded = def.encoded.events;
    entry.mapEvents = def.events;
    schedule(entry, "map", () => bindMapEvents(entry));
    return;
  }

  if (previous !== def.encoded.spec) {
    schedule(entry, "map", () => applyMapOptions(entry, def.spec, parseJSON(previous, {})));
  }

  // Told apart by the attribute, as every other definition's are. The parsed
  // events written out again need not match it: HoloMap.JSON writes the float
  // 1.0 where JSON.stringify writes 1.
  if (entry.mapEventsEncoded !== def.encoded.events) {
    entry.mapEventsEncoded = def.encoded.events;
    entry.mapEvents = def.events;
    schedule(entry, "map", () => bindMapEvents(entry));
  }
}

// The map options that describe the camera, each an option MapLibre's
// constructor jumps to and a key of jumpTo's camera (jumpTo in
// src/ui/camera.ts). A change jumps the camera to it.
const CAMERA_OPTIONS = ["center", "zoom", "bearing", "pitch", "roll", "elevation"];

function applyMapOptions(entry, spec, previous) {
  const map = entry.map;
  const globalState = declaredGlobalState(spec);
  const previousGlobalState = declaredGlobalState(previous);

  // Before the style changes, so that the new style is handed them, or has
  // them put in place once it has loaded.
  entry.globalState = globalState;
  entry.projection = spec.projection;
  entry.glyphs = spec.glyphs;
  entry.fontFaces = spec.fontFaces;
  entry.transformRequest = spec.transformRequest ?? null;
  entry.requestRules = compileRequestRules(spec.requestRules);
  entry.missingImageResolver = spec.missingImageResolver ?? null;

  // Before the style changes, so that the new style's request goes through
  // the transform and the rules the definition declares.
  if (
    !sameValue(spec.transformRequest, previous.transformRequest) ||
    !sameValue(spec.requestRules, previous.requestRules)
  ) {
    runGuarded(entry, () => applyRequestTransform(entry));
  }

  if (!sameValue(spec.missingImageResolver, previous.missingImageResolver)) {
    runGuarded(entry, () =>
      map.setMissingStyleImageResolver(
        entry.missingImageResolver !== null ? entry.imageResolver : null,
      ),
    );
  }

  // By value: an inline style is parsed into a new object on every render.
  if (spec.style !== undefined && !sameValue(spec.style, previous.style)) {
    setStyle(entry, spec.style);
  }

  const camera = {};
  CAMERA_OPTIONS.forEach((key) => {
    if (spec[key] !== undefined && !sameValue(spec[key], previous[key])) {
      camera[key] = spec[key];
    }
  });

  if (Object.keys(camera).length > 0) {
    // A declarative camera change is an assignment, not an animation. Callers
    // who want easing reach for HoloMap.API.fly_to/2 instead.
    //
    // The marker rides along on the events MapLibre emits for this move, so
    // `on_move_end` is not told about a move the application just made itself.
    // Without it, writing `zoom` from state echoes straight back into an
    // action — a feedback loop at best, and at worst an action arriving on
    // whichever page is mounted by the time it runs.
    map.jumpTo(camera, RECONCILED);
  }

  applyLiveOptions(entry, spec, previous);
  applyHandlers(entry, spec, previous);
  applyDebugToggles(entry, spec, previous);
  warnBuildOnly(entry, spec, previous);

  // MapLibre keeps the global state on the style, so it waits for a style
  // that takes work, as a layer does.
  if (!sameValue(globalState, previousGlobalState)) {
    schedule(entry, "layer", () => applyGlobalState(entry, globalState, previousGlobalState));
  }

  // The projection belongs to the style as well. A change made while a new
  // style loads is put in place once it has loaded, and this finds it there.
  if (!sameValue(spec.projection, previous.projection)) {
    schedule(entry, "layer", () => applyProjection(entry));
  }

  // And so do the glyphs and the font faces.
  if (!sameValue(spec.glyphs, previous.glyphs)) {
    schedule(entry, "layer", () => applyGlyphs(entry));
  }

  if (!sameValue(spec.fontFaces, previous.fontFaces)) {
    schedule(entry, "layer", () => applyFontFaces(entry));
  }
}

// --- glyphs and font faces -------------------------------------------------
//
// HoloMap.Map's glyphs and font_faces are the style's `glyphs` and
// `font-faces`, which MapLibre has no option for and keeps on the style
// (setGlyphs and setFontFaces in src/style/style.ts). Each setter throws until
// the style has loaded, fires no event, and drops every glyph drawn so far, so
// the tiles that draw text are laid out again. setGlyphs reports a URL without
// its {fontstack} and {range} tokens and keeps the glyphs it had; setFontFaces
// validates nothing.
//
// A declared one wins over the style's own. It is put in place once a style
// has loaded, before the sources are declared, and as it changes. Set back to
// nil, the style's own returns, or none for a style without: MapLibre then
// draws text with local fonts.
//
// A style change sets the new style's own, the diff included, so `style.load`
// reads them as the style's and puts the declared ones in place again, before
// anything is drawn. They are not carried into the next style as the sources
// are: the diff validates the whole style, and a value MapLibre refuses would
// make it refuse the style change as well. The style MapLibre builds again
// after a context loss holds the declared ones from its snapshot, and the
// style's own are the ones the style had before (see loseContext).

// Puts the glyphs URL the map is to have in place, unless it has it.
function applyGlyphs(entry) {
  const wanted = entry.glyphs !== undefined ? entry.glyphs : entry.styleGlyphs;

  if (!sameValue(entry.map.getGlyphs(), wanted ?? null)) {
    entry.map.setGlyphs(wanted ?? null);
  }
}

// Puts the font faces the map is to have in place, unless it has them.
function applyFontFaces(entry) {
  const wanted = entry.fontFaces !== undefined ? entry.fontFaces : entry.styleFontFaces;

  if (!sameValue(entry.map.getFontFaces(), wanted ?? null)) {
    entry.map.setFontFaces(wanted ?? null);
  }
}

// --- projection ------------------------------------------------------------
//
// HoloMap.Map's projection is the `type` of MapLibre's projection: a name or
// an expression. MapLibre has no projection option and keeps the projection
// on the style: a style puts its own `projection` in place as it loads, and
// a diff puts a changed one in place (setProjection and _load in
// src/style/style.ts), each time firing `projectiontransition`.
//
// A declared projection wins over the style's. It is put in place once a
// style has loaded, and as it changes, with setProjection; composeStyle
// hands a diff the declared projection in place of the new style's own, so
// the diff leaves it. Set back to nil, the style's own projection returns.
// Control.Globe, or anything else that calls setProjection, switches it
// until the prop changes or the style does, as a user's camera move holds
// until a camera prop changes.
//
// Every projection MapLibre puts in place is reported to
// on_projection_transition, the ones the prop asks for among them: the
// report carries the projection the prop is set to, so an action that writes
// it back into state changes nothing. A style being built puts its own in
// place before `style.load`, which may replace it with the declared one, so
// that report is held until then, and made only if the projection stays.

// Puts the projection the map is to have in place, unless the map has it:
// the declared one, else the style's own, else mercator. Returns whether it
// put one in place.
function applyProjection(entry) {
  const map = entry.map;
  const wanted =
    entry.projection !== undefined
      ? { type: entry.projection }
      : entry.styleProjection || { type: "mercator" };
  const current = projectionType(entry);

  if (sameValue(wanted.type, current)) {
    return false;
  }

  // MapLibre names the projection an expression makes "globe", and keeps it
  // when asked for "globe", which would then draw as the expression does.
  // Mercator in between makes it build a globe; nothing reports it.
  if (wanted.type === "globe" && Array.isArray(current)) {
    entry.replacingProjection = true;

    try {
      map.setProjection({ type: "mercator" });
    } finally {
      entry.replacingProjection = false;
    }
  }

  map.setProjection(wanted);
  return true;
}

// The type of the projection the style on the map has, MapLibre's mercator
// for one that declares none.
function projectionType(entry) {
  const projection = entry.map.getProjection();
  return projection && projection.type !== undefined ? projection.type : "mercator";
}

// --- global state ----------------------------------------------------------
//
// HoloMap.Map's global_state is MapLibre's global state, which the style's
// `global-state` expressions read (setGlobalStateProperty and setGlobalState
// in src/style/style.ts). MapLibre keeps it on the style object, and a style
// sets it as it loads: each name the style's `state` declares or the initial
// state holds takes its initial value, else its default, else null. The
// initial state is the `globalState` given to setStyle, or else the one the
// map was built with. A diffed style sets it only for a change to `state`,
// and keeps every other name as it was; a style built from scratch starts
// with nothing.
//
// So the map is built with the definition's global state, and every new
// style is handed the one the definition holds when it is asked for (see
// setStyle). A change sets each name that changed with setGlobalStateProperty,
// once the style takes work: a change made while a new style loads is set
// once it has loaded, over the state it was handed. setGlobalStateProperty
// fires no event, so nothing it does is reported.

// The global state a map definition declares. A name that holds null, which
// `options` can carry, is left out: MapLibre fails to load a style without
// `state` when its initial state holds null, and a name the definition leaves
// out is set back to the style's default anyway.
function declaredGlobalState(spec) {
  const state = spec.globalState;

  if (!state || typeof state !== "object" || Array.isArray(state)) {
    return {};
  }

  return Object.fromEntries(Object.entries(state).filter(([, value]) => value !== null));
}

// Sets each name of `state` that changed since `previous`, unless the map
// holds it already, as a new style handed it does, and sets each name that
// `state` left out back to the style's default: setGlobalStateProperty takes
// null for that, and an undefined value would be set as it is.
function applyGlobalState(entry, state, previous) {
  const map = entry.map;
  const held = map.getGlobalState();

  Object.keys(previous)
    .filter((name) => !Object.hasOwn(state, name))
    .forEach((name) => runGuarded(entry, () => map.setGlobalStateProperty(name, null)));

  Object.entries(state)
    .filter(([name, value]) => !sameValue(value, previous[name]) && !sameValue(value, held[name]))
    .forEach(([name, value]) => runGuarded(entry, () => map.setGlobalStateProperty(name, value)));
}

// The interaction handlers MapLibre's `interactive` option covers, by the map
// property that holds each, which is also the name of the option that turns
// it on (createMapHandlers in src/ui/handler/create_map_handlers.ts).
// touchPitch has no HoloMap.Map prop; `options` reaches it.
const INTERACTIVE_HANDLERS = [
  "boxZoom",
  "doubleClickZoom",
  "dragPan",
  "dragRotate",
  "keyboard",
  "scrollZoom",
  "touchPitch",
  "touchZoomRotate",
];

// What MapLibre hands a handler's enable() while it builds `spec`'s map, or
// false for a handler it leaves off: each is on when the map is interactive
// and its own option is not false, both true unless set, and is given its
// option, true or an object of settings such as scrollZoom's `around`.
function handlerSetting(spec, name) {
  const interactive = spec.interactive ?? true;
  const setting = spec[name] ?? true;

  return interactive && setting ? setting : false;
}

// The settings a handler's option holds that MapLibre's enable() does not
// read, each with the setter of the handler's that sets it, handed MapLibre's
// default for a setting the option leaves out. scrollZoom's setters take no
// undefined, so its defaults are given (defaultZoomRate and wheelZoomRate in
// src/ui/handler/scroll_zoom.ts); touchZoomRotate's restore their own for
// undefined (setZoomRate and setZoomThreshold in
// src/ui/handler/two_fingers_touch.ts). Rotation stays on unless a setting
// turns it off, and the switch holds while the handler turns off and on
// (disableRotation and enableRotation in src/ui/handler/keyboard.ts and
// src/ui/handler/shim/two_fingers_touch.ts).
const setRotation = (handler, rotation) =>
  rotation === false ? handler.disableRotation() : handler.enableRotation();

const HANDLER_SETTERS = {
  scrollZoom: {
    zoomRate: (handler, rate) => handler.setZoomRate(rate ?? 1 / 100),
    wheelZoomRate: (handler, rate) => handler.setWheelZoomRate(rate ?? 1 / 450),
  },
  touchZoomRotate: {
    rotation: setRotation,
    zoomRate: (handler, rate) => handler.setZoomRate(rate ?? undefined),
    zoomThreshold: (handler, threshold) => handler.setZoomThreshold(threshold ?? undefined),
  },
  keyboard: { rotation: setRotation },
};

// The settings a handler's option holds: an object of them, or none for
// true, false and an option left out.
function handlerSettings(option) {
  return option && typeof option === "object" && !Array.isArray(option) ? option : {};
}

// The settings of a handler's option that enable() reads.
function enableSettings(name, option) {
  const setters = HANDLER_SETTERS[name] || {};

  return Object.fromEntries(
    Object.entries(handlerSettings(option)).filter(([key]) => !Object.hasOwn(setters, key)),
  );
}

// Sets each setting of HANDLER_SETTERS that changed since `previous`, which
// is empty for a map MapLibre has just built.
function applyHandlerSetters(entry, spec, previous) {
  Object.entries(HANDLER_SETTERS).forEach(([name, setters]) => {
    const settings = handlerSettings(spec[name]);
    const before = handlerSettings(previous[name]);

    Object.entries(setters).forEach(([key, setter]) => {
      if (!sameValue(settings[key], before[key])) {
        runGuarded(entry, () => setter(entry.map[name], settings[key]));
      }
    });
  });
}

// `interactive` has no setter in MapLibre: the constructor reads it once, to
// decide which handlers to enable, and to give the canvas container its grab
// cursor and the canvas its place in the tab order (_setupContainer in
// src/ui/map.ts). A change to it, or to a handler's own prop, makes those same
// decisions again, so turning `interactive` back on leaves off a handler whose
// prop is false. Cooperative gestures are not among them: MapLibre enables
// them whenever their option is set, interactive or not.
//
// A handler that stays on is handed new settings when those enable() reads
// change: it is turned off and on again, since scrollZoom's enable() does
// nothing while it is on (enable in src/ui/handler/scroll_zoom.ts). The
// settings its setters take are set as they change (applyHandlerSetters),
// whether the handler is on or off.
function applyHandlers(entry, spec, previous) {
  const map = entry.map;

  INTERACTIVE_HANDLERS.forEach((name) => {
    const setting = handlerSetting(spec, name);
    const before = handlerSetting(previous, name);

    if (Boolean(setting) !== Boolean(before)) {
      runGuarded(entry, () => (setting ? map[name].enable(setting) : map[name].disable()));
    } else if (setting && !sameValue(enableSettings(name, setting), enableSettings(name, before))) {
      runGuarded(entry, () => {
        map[name].disable();
        map[name].enable(setting);
      });
    }
  });

  applyHandlerSetters(entry, spec, previous);

  const cooperative = Boolean(spec.cooperativeGestures);

  if (cooperative !== Boolean(previous.cooperativeGestures)) {
    runGuarded(entry, () =>
      cooperative ? map.cooperativeGestures.enable() : map.cooperativeGestures.disable(),
    );
  }

  const interactive = Boolean(spec.interactive ?? true);

  if (interactive !== Boolean(previous.interactive ?? true)) {
    map.getCanvasContainer().classList.toggle("maplibregl-interactive", interactive);
    map.getCanvas().setAttribute("tabindex", interactive ? "0" : "-1");
  }
}

// The map options MapLibre lets a built map change, each with the setter that
// changes it. An option the definition leaves out, because its prop was set
// back to nil, returns to what a map built without it has: MapLibre's limit
// setters take null for no limit (setMaxBounds, setMinZoom, setMaxZoom,
// setMinPitch and setMaxPitch in src/ui/map.ts), and setPixelRatio null for
// the device's pixel ratio. setRenderWorldCopies takes null for false
// (src/camera/camera_updates.ts), so its default is given as true.
//
// setZoomSnap takes 0 for no snapping, setAnisotropicFilterPitch null for its
// default, and setCenterClampedToGround is given its default, true. MapLibre
// has no setter for cancelPendingTileRequestsWhileZooming, but keeps it as a
// property of the map that src/tile/tile_manager.ts reads on each update, so
// the property is set; its default is true too.
const LIVE_OPTIONS = {
  maxBounds: (map, value) => map.setMaxBounds(value ?? null),
  minZoom: (map, value) => map.setMinZoom(value ?? null),
  maxZoom: (map, value) => map.setMaxZoom(value ?? null),
  minPitch: (map, value) => map.setMinPitch(value ?? null),
  maxPitch: (map, value) => map.setMaxPitch(value ?? null),
  renderWorldCopies: (map, value) => map.setRenderWorldCopies(value ?? true),
  pixelRatio: (map, value) => map.setPixelRatio(value ?? null),
  zoomSnap: (map, value) => map.setZoomSnap(value ?? 0),
  anisotropicFilterPitch: (map, value) => map.setAnisotropicFilterPitch(value ?? null),
  centerClampedToGround: (map, value) => map.setCenterClampedToGround(value ?? true),
  cancelPendingTileRequestsWhileZooming: (map, value) => {
    map.cancelPendingTileRequestsWhileZooming = value ?? true;
  },
};

// The two ends of each range LIVE_OPTIONS sets, with how to read the maximum
// the map holds.
const LIMIT_RANGES = [
  ["minZoom", "maxZoom", (map) => map.getMaxZoom()],
  ["minPitch", "maxPitch", (map) => map.getMaxPitch()],
];

// The keys of LIVE_OPTIONS in the order to apply them in. MapLibre refuses a
// minimum above the maximum in force and a maximum below the minimum in force
// (setMinZoom, setMaxZoom, setMinPitch and setMaxPitch in src/ui/map.ts), so
// when both ends of a range change, one order can fail where the other does
// not. A range whose new minimum stands above the maximum the map holds has
// moved up past it: its maximum goes first, and is then at or above both
// minimums. Any other range takes its minimum first, which is then at or
// below both maximums; a cleared minimum, MapLibre's lowest, always is. A
// range the application gives the wrong way round is refused either way.
function liveOptionOrder(map, spec) {
  const keys = Object.keys(LIVE_OPTIONS);

  LIMIT_RANGES.forEach(([min, max, maxInForce]) => {
    if (spec[min] != null && spec[min] > maxInForce(map)) {
      keys.splice(keys.indexOf(min), 1);
      keys.splice(keys.indexOf(max) + 1, 0, min);
    }
  });

  return keys;
}

// Applies the options of LIVE_OPTIONS that changed, each on its own, so one
// MapLibre refuses leaves the others applied, the two ends of a range in an
// order MapLibre accepts (liveOptionOrder).
//
// A limit the camera is outside of moves it: MapLibre zooms, pitches or pans
// it back within them and fires the events of that move synchronously, with
// no event data to mark them by. Its zoom and pitch setters did so already in
// 6.5.0, and setMaxBounds has since 6.18.0, where it used to move the camera
// without an event. setPixelRatio resizes the map, and resize fires the
// events of a move too, unless one is in progress. Those moves are the
// runtime's as much as a jump is, so the map's listeners ignore every event
// but `error` while the options are set (see bindMapEvents).
function applyLiveOptions(entry, spec, previous) {
  const map = entry.map;
  entry.settingOptions = true;

  try {
    liveOptionOrder(map, spec).forEach((key) => {
      if (!sameValue(spec[key], previous[key])) {
        runGuarded(entry, () => LIVE_OPTIONS[key](map, spec[key]));
      }
    });
  } finally {
    entry.settingOptions = false;
  }
}

// HoloMap.Map's debug toggles are properties of MapLibre's map, false unless
// set, with no constructor option and no setter method: each is assigned, and
// MapLibre draws again (showTileBoundaries and the others in src/ui/map.ts).
// Turning showCollisionBoxes on generates the boxes for the tiles of the
// style, which throws while the map has none, as while the WebGL context is
// lost, so it waits for a style that takes work, as a layer does.
const DEBUG_TOGGLES = [
  "showTileBoundaries",
  "showCollisionBoxes",
  "showOverdrawInspector",
  "showPadding",
];

const STYLE_TOGGLES = new Set(["showCollisionBoxes"]);

function applyDebugToggles(entry, spec, previous) {
  DEBUG_TOGGLES.forEach((name) => {
    const value = Boolean(spec[name]);

    if (value !== Boolean(previous[name])) {
      schedule(entry, STYLE_TOGGLES.has(name) ? "layer" : "map", () => {
        entry.map[name] = value;
      });
    }
  });
}

// The options applyMapOptions applies to a built map. MapLibre reads every
// other option only while it builds the map, with no setter to change it
// afterwards: `hash`, `fadeDuration`, `canvasContextAttributes`, `locale`,
// `workerUrl` and the rest, a key of HoloMap.Map's `options` among them.
const APPLIED_OPTIONS = new Set([
  "style",
  "globalState",
  "projection",
  "glyphs",
  "fontFaces",
  "transformRequest",
  "requestRules",
  "missingImageResolver",
  ...CAMERA_OPTIONS,
  "interactive",
  "cooperativeGestures",
  ...INTERACTIVE_HANDLERS,
  ...Object.keys(LIVE_OPTIONS),
  ...DEBUG_TOGGLES,
]);

// A change to one of those leaves the map as it was built. It is said once
// for each option on each map, not on every render that carries it.
function warnBuildOnly(entry, spec, previous) {
  new Set([...Object.keys(previous), ...Object.keys(spec)]).forEach((key) => {
    if (!APPLIED_OPTIONS.has(key) && !sameValue(spec[key], previous[key])) {
      warnOnce(entry, `option:${key}`, buildOnlyWarning(entry, key));
    }
  });
}

// The worker URL has always been warned about as the other options are. The
// settings for the whole page that came after it are taken once per page
// (see configurePage).
function buildOnlyWarning(entry, key) {
  if (key !== "workerUrl" && PAGE_SETTINGS.some(([setting]) => setting === key)) {
    return (
      `MapLibre takes ${key} once per page, before it builds the first map, so the map ` +
      `"${entry.cid}" runs with the page's. HoloMap.Map's documentation lists the settings ` +
      "for the whole page."
    );
  }

  return (
    `MapLibre reads ${key} only when it builds a map, so the map "${entry.cid}" keeps ` +
    `the ${key} it was built with. HoloMap.Map's documentation lists the props that ` +
    `apply only then.`
  );
}

// Replaces the style, for the `style` prop and HoloMap.API.set_style/3.
//
// MapLibre diffs the new style against the one on the map (setState in
// src/style/style.ts). On its own the diff takes off everything this runtime
// declared, since the new style does not carry it, so the runtime hands
// MapLibre a transformStyle that carries its sources, layers and sprites into
// the new style (carryOver), and the diff leaves them where they are. The map
// does not go blank, and a sprite and glyphs both styles use are not
// requested again.
// A style given by URL is fetched first.
//
// A diff that changes anything fires `style.load`. One that changes nothing,
// and a new style that fails validation, fire nothing and leave the style as
// it was (see settleStyleChange). A change the diff cannot make has MapLibre
// build the new style from scratch instead, as `diff: false` does, which ends
// in `style.load`, where this runtime declares what it owns again. Until the
// change is made, style-scoped work and HoloMap.API calls wait, as they do
// for the first style. A style MapLibre cannot load ends the change as well
// (see watchStyle).
//
// MapLibre cannot diff against a style that has not loaded, and given a
// transform it waits for that style to load before it builds the next one
// (_updateStyle in src/ui/map.ts), which a style that failed to load never
// does. So a change made then builds the new style from scratch.
function setStyle(entry, style, options = {}) {
  // Every change is numbered, the ones built from scratch too, so that one a
  // later change replaced is known when MapLibre diffs it all the same (see
  // carryOver).
  entry.styleChanges += 1;

  // MapLibre would build it on a map that has no style, and then build the
  // style it had over it once the context is back (see loseContext).
  if (entry.lostContext) {
    entry.lostContext.style = { style, options };
    return;
  }

  // Before MapLibre is asked: it diffs a style object at once, and reports
  // what that style fails validation for before setStyle returns.
  watchStyle(entry);
  entry.styleReady = false;

  // What the definition declares, in place of the global state the map was
  // built with, which MapLibre would hand the new style otherwise.
  const globalState = entry.globalState;

  if (options.diff === false || !entry.styleLoaded) {
    entry.styleChange = null;
    entry.map.setStyle(style, { ...options, diff: false, globalState });
    return;
  }

  // What was asked for, which a context loss before the change is made
  // asks for again (see loseContext).
  const change = { carried: null, request: { style, options }, number: entry.styleChanges };
  entry.styleChange = change;
  entry.map.setStyle(style, {
    ...options,
    diff: true,
    globalState,
    transformStyle: (previous, next) => carryOver(entry, change, previous, next),
  });
}

// The transformStyle of a style change: the next style, with what this
// runtime owns carried into it from the style on the map.
//
// MapLibre calls it from setState to diff, and calls it again when it builds
// the new style from scratch after all (_updateDiff in src/ui/map.ts). By
// then a new style has started loading, and it takes the next style as it
// is: this runtime declares its own on `style.load`, as on any new style.
//
// A change a later one replaced keeps the style the map has. MapLibre aborts
// the request of a style to diff when another change comes, but the request
// it aborted then sets _diffStyleRequest back to null, although the field
// holds the newer request by then, so the change after that aborts nothing,
// and MapLibre diffs the style of the change before it whenever it arrives
// (_diffStyle in src/ui/map.ts, 6.19.0 and 6.20.0). Handed the style the map
// has, its diff changes nothing, and the map ends on the last style asked
// for, which this runtime goes on waiting for.
function carryOver(entry, change, previous, next) {
  if (change.number !== entry.styleChanges && previous) {
    return previous;
  }

  if (!entry.styleLoaded || !previous || !next) {
    return next;
  }

  // A change the runtime took for one whose request failed, which MapLibre
  // diffs after all: MapLibre forgets the request in flight when one a later
  // setStyle replaced settles (_diffStyleRequest in _diffStyle, src/ui/map.ts),
  // and an error of the map's own then reads as its failure (see
  // heardWhileWatching). It is the change in flight again.
  if (entry.styleChange !== change) {
    watchStyle(entry);
    entry.styleChange = change;
    entry.styleReady = false;
  }

  const { style, carried } = composeStyle(entry, previous, next);
  change.carried = carried;

  // A custom layer is in neither style the diff compares (serialize() leaves
  // it out), so the diff would leave it on the map, and refuse the new
  // style's layer of the same id. It is the new style's id, as on any new
  // style, and the layer comes off, with its object's onRemove.
  carried.yielded.forEach((key) => {
    const entity = entry.entities.get(key);
    const layer = entity && isCustomLayer(entity) ? entry.map.getLayer(entity.id) : null;

    if (layer && layer.type === "custom") {
      entry.map.removeLayer(entity.id);
    }
  });

  // setState fires `style.load` before it returns when the diff changed
  // anything, and MapLibre starts building a new style before then when it
  // could not diff. Otherwise the style stayed as it was.
  queueMicrotask(() => settleStyleChange(entry, change));

  return style;
}

// `next` with this runtime's sources, layers and sprites added as MapLibre's
// serialize() describes them in `previous`, the style on the map. What it
// carries is what MapLibre accepted, so it cannot make the style fail
// validation.
//
// A source, layer or sprite whose id `next` uses is the new style's, as on
// any new style (see leaveTakenIdsToStyle), and so is a layer on such a
// source. A layer whose source `next` lacks waits for it. The carried layers
// go where declaredStack would put them on `next`'s layers, and the carried
// sprites after `next`'s own. This runtime's terrain and sky replace `next`'s
// while they are on the map; otherwise `style.load` applies them.
//
// Returns the style, and what keepCarried needs once the diff is made: the
// keys whose ids `next` took, and each carried layer as it was on the map.
function composeStyle(entry, previous, next) {
  const entities = styleScopedEntities(entry);
  const nextSources = next.sources || {};
  const nextLayers = next.layers || [];
  const nextLayerIds = new Set(nextLayers.map((layer) => layer.id));
  const nextSprites = spriteList(next.sprite);
  const nextSpriteIds = new Set(nextSprites.map((sprite) => sprite.id));

  const yielded = new Set(
    entities
      .filter(
        ([, entity]) =>
          (entity.kind === "source" && Object.hasOwn(nextSources, entity.id)) ||
          (entity.kind === "layer" && nextLayerIds.has(entity.id)) ||
          (entity.kind === "sprite" && nextSpriteIds.has(entity.id)),
      )
      .map(([key]) => key),
  );

  // On the map as this runtime's, and staying this runtime's. A definition
  // that rendered while the style was changing has not been added yet, and a
  // source or layer the old style held the id of was the old style's.
  const carries = ([key, entity]) => entity.added && !entity.yielded && !yielded.has(key);

  const sources = { ...nextSources };
  const previousSources = previous.sources || {};

  entities
    .filter(([, entity]) => entity.kind === "source")
    .filter(carries)
    .forEach(([, entity]) => {
      if (previousSources[entity.id]) {
        sources[entity.id] = previousSources[entity.id];
      }
    });

  const previousLayers = new Map((previous.layers || []).map((layer) => [layer.id, layer]));
  const drawable = (layer) =>
    typeof layer.source !== "string" ||
    (Object.hasOwn(sources, layer.source) && !yielded.has(keyFor("source", layer.source)));

  const layers = entities
    .filter(([, entity]) => entity.kind === "layer")
    .filter(carries)
    .map(([key, entity]) => [key, entity, previousLayers.get(entity.id)])
    .filter(([, , layer]) => layer && drawable(layer));

  const byId = new Map(nextLayers.map((layer) => [layer.id, layer]));
  layers.forEach(([, entity, layer]) => byId.set(entity.id, layer));

  const stack = stackLayers(
    nextLayers.map((layer) => layer.id),
    layers.map(([, entity]) => entity),
  );

  const style = { ...next, sources, layers: stack.map((id) => byId.get(id)) };

  // In the order the map holds them, so a diff that leaves the style's own
  // sprite as it was finds the sprite unchanged, and loads nothing again.
  // MapLibre refuses a sprite list that repeats a URL, so one `next` loads
  // under another id is left to `style.load`, where MapLibre reports it.
  const carriedSprites = new Set(
    entities
      .filter(([, entity]) => entity.kind === "sprite")
      .filter(carries)
      .map(([, entity]) => entity.id),
  );
  const nextSpriteUrls = new Set(nextSprites.map((sprite) => sprite.url));
  const sprites = spriteList(previous.sprite).filter(
    (sprite) => carriedSprites.has(sprite.id) && !nextSpriteUrls.has(sprite.url),
  );

  if (sprites.length > 0) {
    style.sprite = [...nextSprites, ...sprites];
  }

  // A map has one terrain, and the declared one wins. MapLibre's terrain
  // holds the source object it was given, and its diff does not set an
  // unchanged terrain again on a source it replaces, so the terrain is
  // carried only onto a source the diff leaves alone.
  const terrain = terrainOf(entry);

  if (terrain) {
    const source = terrain.spec.source;
    const onMap = terrain.added && sameValue(previous.terrain, terrain.spec);

    if (onMap && sameValue(previousSources[source], sources[source])) {
      style.terrain = previous.terrain;
    } else {
      delete style.terrain;
    }
  }

  const sky = skyOf(entry);

  if (sky && sky.added && sameValue(previous.sky, sky.spec)) {
    style.sky = previous.sky;
  }

  // The declared projection wins over the style's (see applyProjection).
  if (entry.projection !== undefined) {
    style.projection = { type: entry.projection };
  }

  return {
    style,
    carried: {
      yielded,
      layers: new Map(layers.map(([key, , layer]) => [key, layer])),
      styleProjection: next.projection,
    },
  };
}

// Ends a style change MapLibre diffed. The ids the new style uses are its
// own from now on, and the layers carried into it go back to their props,
// as they would on a new style: MapLibre kept each as it was on the map, with
// whatever HoloMap.API had set on it.
function keepCarried(entry, carried) {
  leaveTakenIdsToStyle(entry, "new style", carried.yielded);

  carried.layers.forEach((layer, key) => {
    const entity = entry.entities.get(key);

    if (entity) {
      runGuarded(entry, () => updateLayer(entry, entity.id, entity, layer));
    }
  });
}

// Ends a style change MapLibre left as it was: the diff had nothing to change,
// the new style failed validation, or its request failed, which MapLibre
// reports as an error. None fires `style.load`, and the map still holds
// everything this runtime declared, so the work that waited runs on it.
function settleStyleChange(entry, change) {
  // `style.load` ended it, or a later change replaced it, or MapLibre is
  // building the new style from scratch, which ends in `style.load`.
  if (entry.disposed || entry.styleChange !== change || !entry.styleLoaded) {
    return;
  }

  unwatchStyle(entry);
  entry.styleChange = null;
  entry.styleReady = true;
  flush(entry);
  reconcile(entry);
}

// --- a style that fails to load --------------------------------------------
//
// MapLibre reports a style it could not load through the map's `error` event,
// and with nothing else: no `style.load` comes, and the work held for the
// style would wait for ever. A style fails before MapLibre has any of it when
// its request fails: a response that is not ok, a request the browser could
// not make, a body that is not JSON, a request transform that throws. It
// fails once MapLibre has it when it fails validation. (loadURL, _load and
// setState in src/style/style.ts, _diffStyle in src/ui/map.ts.)
//
// A change MapLibre diffs leaves the style on the map until the new one is
// diffed into it. Its request fails in _diffStyle, which fires the error on
// the map itself, and the change ends as one the diff left as it was
// (settleStyleChange): the work held for it runs on the style the map kept.
//
// A new style, built from scratch, the map's first among them, fails in
// loadURL or _load, which fire the error on the new style object, so that it
// reaches the map carrying that style as `style`. The style object never
// loads, and the map has no style (failNewStyle).
//
// The runtime listens for `error` only while it waits for a style: MapLibre
// logs an error nothing listens to, and stops once anything does. So the
// listener logs what nothing else hears, as MapLibre would without it, the
// failure itself among them.

// Listens for the failure of the style MapLibre is asked for next, in place
// of any style it was waiting for.
function watchStyle(entry) {
  unwatchStyle(entry);
  entry.styleFailure = null;

  const listener = (event) => {
    logUnheard(entry, listener, event);
    heardWhileWatching(entry, listener, event);
  };

  entry.styleWatch = listener;
  entry.map.on("error", listener);
}

function unwatchStyle(entry) {
  if (entry.styleWatch !== null) {
    entry.map.off("error", entry.styleWatch);
    entry.styleWatch = null;
  }
}

// Logs `event`'s error when nothing but `listener` listens, as MapLibre's
// fire logs an ErrorEvent nothing listens to (src/util/evented.ts). MapLibre
// hands each event to the listeners it had when it fired, so taking this one
// off and back on hands it the event once.
function logUnheard(entry, listener, event) {
  entry.map.off("error", listener);
  const heard = entry.map.listens("error");
  entry.map.on("error", listener);

  if (!heard && event instanceof ErrorEvent) {
    console.error(event.error);
  }
}

function heardWhileWatching(entry, listener, event) {
  const fromStyle = Boolean(event && event.style);

  // A change MapLibre is to diff, the style on the map loaded. Its request
  // failed when MapLibre has none in flight any more (_diffStyleRequest, set
  // back to null before the failure is reported) and has not handed the
  // runtime the new style (carryOver). An error of the style on the map, such
  // as a tile's, carries that style.
  if (entry.styleLoaded) {
    const change = entry.styleChange;

    if (change && change.carried === null && !fromStyle && !entry.map._diffStyleRequest) {
      settleStyleChange(entry, change);
    }

    return;
  }

  // A new style that has not loaded. What it reports before it has loaded
  // fails it, unless `style.load` follows, as it does in the same task when
  // _load reports something it sets up, such as terrain on a source the
  // style lacks, and loads all the same.
  if (fromStyle) {
    queueMicrotask(() => {
      if (!entry.disposed && entry.styleWatch === listener && !entry.styleLoaded) {
        failNewStyle(entry, event);
      }
    });
  }
}

// Ends the wait for a new style that never loads, leaving the map with no
// style. A request held for it is answered with the error, and so is each
// one made until the map is asked for another style (see requestOn): nothing
// could answer it. The definitions and the other HoloMap.API calls wait for
// that style, as they wait for the first. A set_style call held for the style
// asks for the next one, which it need not wait for, and so does one made
// meanwhile (see invokeOn).
function failNewStyle(entry, event) {
  unwatchStyle(entry);
  entry.styleChange = null;
  entry.styleFailure = errorPayload(event).message;

  const message = styleFailureMessage(entry);

  Array.from(entry.requests)
    .filter((record) => !record.ran)
    .forEach((record) => answerError(record, message));

  const restyle = entry.pending.findIndex((work) => work.restyles);

  if (restyle !== -1) {
    runGuarded(entry, entry.pending.splice(restyle, 1)[0]);
  }
}

function styleFailureMessage(entry) {
  return `MapLibre could not load the style of the map "${entry.cid}" (${entry.styleFailure})`;
}

// --- WebGL context loss ----------------------------------------------------
//
// When the browser takes the map's WebGL context away, MapLibre destroys the
// style. Until the context is back the map has none: what reaches for it
// throws or does nothing, and adding a source, a layer or an image builds an
// empty style (_contextLost and _lazyInitEmptyStyle in src/ui/map.ts). So
// style-scoped work and HoloMap.API calls wait, as they do while a style
// loads, and so does an image that arrives.
//
// Once the context is back, MapLibre builds the style again from scratch,
// from a snapshot taken at the loss: the style as serialize() describes it,
// with this runtime's sources and layers, sprites, terrain, sky, projection,
// glyphs and font faces in it, and the images (_restoreStyleSnapshot); the
// light it holds is the style's own (see applyLight). That is the style the
// map had, not a new one, so what was this runtime's stays its own and what
// was the style's stays the style's (keepThroughRestore). A style change
// asked for in between, or one MapLibre was still fetching to diff, would be
// lost under the snapshot, so it waits and is then diffed against it (see
// setStyle).
//
// A style that had not loaded leaves no snapshot, and MapLibre builds nothing
// again, so there is nothing to keep.
//
// The style is gone, and MapLibre reports nothing more of a style it was
// loading. A change it is fetching to diff is asked for again once the
// context is back, and its failure, if it fails, is heard of then.
function loseContext(entry) {
  unwatchStyle(entry);

  if (entry.lostContext || !entry.styleLoaded) {
    return;
  }

  const entities = styleScopedEntities(entry);
  const keys = (test) => new Set(entities.filter(([, entity]) => test(entity)).map(([key]) => key));

  entry.lostContext = {
    restored: false,
    owned: keys((entity) => entity.added && !entity.yielded),
    yielded: keys((entity) => entity.yielded),
    // GeoJSON sources with a diff their worker had not applied, which the
    // snapshot MapLibre took leaves out (see setGeoJSONData).
    diffing: keys((entity) => entity.diffsInFlight > 0),
    styleProjection: entry.styleProjection,
    styleGlyphs: entry.styleGlyphs,
    styleFontFaces: entry.styleFontFaces,
    style: entry.styleChange ? entry.styleChange.request : null,
  };

  entry.styleChange = null;
  entry.styleLoaded = false;
  entry.styleReady = false;
}

// Decides, as the style MapLibre built again loads, which sources, layers and
// sprites are the style's. Those this runtime had added stay its own, and
// those it had left to the style stay the style's, without warning again. One
// rendered in between is decided as on a new style.
//
// MapLibre hands the rebuilt style the global state the map was built with,
// as setStyle does when given none, so the one the definition holds is set
// again. The style's own projection is still the one it had before the loss:
// the snapshot holds the declared one in its place (see applyProjection).
// So are the cluster options of a GeoJSON source set in place, which its
// serialize() leaves out (see updateGeoJSONInPlace), and its data, when the
// snapshot left out a diff the source's worker had not applied (see
// setGeoJSONData). Feature state is gone with the old style, as on any new
// style.
function keepThroughRestore(entry, lost) {
  const taken = [];

  styleScopedEntities(entry).forEach(([key, entity]) => {
    const yielded = !lost.owned.has(key) && heldByStyle(entry, entity);

    if (yielded && !lost.yielded.has(key)) {
      taken.push(entity);
    }

    entity.yielded = yielded;

    if (!yielded && entity.kind === "source" && entity.spec.type === "geojson") {
      runGuarded(entry, () => restoreClusterOptions(entry, entity));

      if (lost.diffing.has(key)) {
        runGuarded(entry, () => restoreGeoJSONData(entry, entity));
      }
    }
  });

  warnTaken(entry, taken, "style");
  runGuarded(entry, () => applyGlobalState(entry, entry.globalState, entry.builtGlobalState));
}

// Sets the cluster options `entity` declares again on its GeoJSON source, if
// the source MapLibre built again from the snapshot has others.
function restoreClusterOptions(entry, entity) {
  const source = entry.map.getSource(entity.id);

  if (!source || typeof source.setClusterOptions !== "function") {
    return;
  }

  const rebuilt = source.serialize();

  if (CLUSTER_KEYS.some((key) => !sameValue(entity.spec[key], rebuilt[key]))) {
    source.setClusterOptions(clusterOptions(entity.spec));
  }
}

// Sets the data `entity`'s GeoJSON source holds, as sourceSpec gives it,
// again on the source MapLibre built again from a snapshot that left out a
// diff in flight.
function restoreGeoJSONData(entry, entity) {
  const source = entry.map.getSource(entity.id);

  if (source && typeof source.setData === "function") {
    source.setData(sourceSpec(entity).data);
    keepGiven(entity);
  }
}

// --- entity lifecycle ------------------------------------------------------

function addEntity(entry, key) {
  const entity = entry.entities.get(key);

  if (!entity) {
    return;
  }

  // What a style change can carry into the next style (see composeStyle).
  entity.added = true;

  switch (entity.kind) {
    case "image":
      addImage(entry, entity.id, entity);
      break;
    case "source":
      addSource(entry, entity.id, entity);
      break;
    case "layer":
      addLayer(entry, entity.id, entity);
      break;
    case "marker":
      addMarker(entry, key, entity);
      break;
    case "popup":
      addPopup(entry, key, entity);
      break;
    case "control":
      addControl(entry, key, entity);
      break;
    case "terrain":
      applyTerrain(entry, entity);
      break;
    case "sky":
      applySky(entry, entity);
      break;
    case "light":
      applyLight(entry, entity);
      break;
    case "sprite":
      addSprite(entry, entity.id, entity);
      break;
    default:
      warn(`unknown definition kind "${entity.kind}"`);
      return;
  }

  bindEvents(entry, key);
}

function updateEntity(entry, key, previous) {
  const entity = entry.entities.get(key);

  // A source or layer that a new style took over is the style's to change
  // (see redeclareStyleScoped).
  if (!entity || entity.yielded) {
    return;
  }

  const previousSpec = previous.spec;

  switch (entity.kind) {
    case "image":
      updateImage(entry, entity.id, entity, previousSpec);
      break;
    case "source":
      updateSource(entry, entity.id, entity, previousSpec);
      break;
    case "layer":
      updateLayer(entry, entity.id, entity, previousSpec);
      break;
    case "marker": {
      const before = entity.object;
      updateMarker(entry, key, entity, previousSpec, previous.content);

      // A replaced marker is a new element and a new emitter, and the old
      // listeners left with the old ones. In-place updates keep them, so a
      // drag writing its position back on every frame rebinds nothing.
      if (entity.object !== before) {
        bindEvents(entry, key);
      }

      break;
    }
    case "popup":
      // Any popup put in place of the old one is bound inside updatePopup.
      updatePopup(entry, key, entity, previousSpec, previous.content);
      break;
    case "control":
      // A custom control with update() takes its new options in place.
      if (updateCustomControl(entry, entity, previousSpec)) {
        break;
      }

      // Other controls carry no updatable state worth diffing — replace
      // outright. The new control is a new emitter, and the listeners go to
      // it.
      takeControlOff(entry, entity);
      addControl(entry, key, entity);
      bindEvents(entry, key);
      break;
    case "terrain":
      applyTerrain(entry, entity);
      break;
    case "sky":
      applySky(entry, entity);
      break;
    case "light":
      applyLight(entry, entity);
      break;
    case "sprite":
      updateSprite(entry, entity.id, entity, previousSpec);
      break;
  }
}

function removeEntity(entry, key, record = entry.entities.get(key)) {
  if (!record) {
    return;
  }

  unbindEvents(entry, key);

  // Nor does its component remove it.
  if (record.yielded) {
    return;
  }

  switch (record.kind) {
    case "image":
      if (entry.map.hasImage(record.id)) {
        entry.map.removeImage(record.id);
      }

      break;
    case "source":
      removeSource(entry, record.id);
      break;
    case "layer":
      if (entry.map.getLayer(record.id)) {
        entry.map.removeLayer(record.id);
      }
      break;
    case "marker":
    case "popup":
      if (record.object) {
        record.object.remove();
      }
      break;
    case "control":
      takeControlOff(entry, record);
      break;
    case "terrain":
      entry.map.setTerrain(undefined);
      break;
    case "sky":
      // `undefined`, not `null`. MapLibre validates the argument before acting
      // on it, and rejects null with "sky: object expected, null found" — the
      // sky is still cleared, but a console error is logged every time a Sky
      // component is removed. `undefined` takes the same clearing path without
      // tripping the validator.
      entry.map.setSky(undefined);
      break;
    case "light":
      entry.map.setLight(styleLight(entry));
      break;
    case "sprite":
      if (spriteOnMap(entry, record.id)) {
        entry.map.removeSprite(record.id);
      }

      break;
  }
}

// --- images ----------------------------------------------------------------
//
// A symbol layer's `icon-image` names an image, it does not fetch one. The name
// has to already exist: either in the sprite the style ships, or registered
// here. Referencing one that is registered nowhere is a quiet failure —
// MapLibre emits `styleimagemissing` and draws nothing at all.
//
// Loading is asynchronous, and deliberately not ordered against the layers that
// use the image. MapLibre re-resolves a missing icon on later renders, so a
// layer declared before its image simply starts drawing once the image lands.

function addImage(entry, id, entity) {
  const { url, ...options } = entity.spec;

  if (!url) {
    warn(`image "${id}" has no url`);
    return;
  }

  // The image can still be registered when the re-declaration pass that
  // follows `style.load` reaches it: a new style starts without images, but
  // one MapLibre diffed into place keeps them. Adding it again would hit "an
  // image with this name already exists".
  if (entry.map.hasImage(id)) {
    return;
  }

  loadImage(entry, entity, url, (image) => {
    if (!entry.map.hasImage(id)) {
      entry.map.addImage(id, image, options);
    }
  });
}

function updateImage(entry, id, entity, previousSpec) {
  const { url, ...options } = entity.spec;
  const { url: previousUrl, ...previousOptions } = previousSpec;

  // Metadata — pixel ratio, sdf, the stretch regions — is fixed when the image
  // is registered, so a change there means registering it again.
  if (!sameValue(options, previousOptions)) {
    if (entry.map.hasImage(id)) {
      entry.map.removeImage(id);
    }

    addImage(entry, id, entity);
    return;
  }

  if (url !== previousUrl) {
    loadImage(entry, entity, url, (image) => {
      const registered = entry.map.getImage(id);

      // MapLibre's updateImage replaces only the pixels, and refuses an image
      // of another size. One of another size is registered again instead.
      if (
        registered &&
        registered.data.width === image.width &&
        registered.data.height === image.height
      ) {
        entry.map.updateImage(id, image);
        return;
      }

      if (registered) {
        entry.map.removeImage(id);
      }

      entry.map.addImage(id, image, options);
    });
  }
}

// Loads `url` for the image `entity` and hands the result to `apply`, if the
// image still wants it when it arrives. Responses come back in any order: a
// slow one for an earlier URL would replace the image of a later one, and one
// for a removed image would register it again with nothing left to remove it.
function loadImage(entry, entity, url, apply) {
  const load = {};
  entity.load = load;

  entry.map
    .loadImage(url)
    .then((result) => {
      // The map can be gone by the time a slow image arrives, and so can the
      // definition, or a later load can have started for it.
      const applyIfWanted = () => {
        if (!entry.disposed && entry.map && !entity.removed && entity.load === load) {
          apply(result.data);
        }
      };

      // While the WebGL context is lost the map has no style to hold the
      // image, and it waits for the one MapLibre builds again (see
      // loseContext).
      if (entry.lostContext) {
        entry.pending.push(applyIfWanted);
      } else {
        applyIfWanted();
      }
    })
    .catch((error) => {
      console.error(
        `[HoloMap:${entry.cid}] could not load image "${entity.id}" from ${url}`,
        error,
      );
    });
}

// --- sprites ---------------------------------------------------------------
//
// HoloMap.Sprite adds a sprite next to the style's own, and its icons are
// named "<id>:<icon>" (addSprite, removeSprite and getSprite in
// src/style/style.ts). MapLibre keeps the sprites in the stylesheet's
// `sprite` list, after the style's own, and loads the one added; it reports a
// list that repeats an id or a URL, and a sprite it fails to load, as errors,
// and fires `styledata` once the icons have arrived. Its setters throw until
// the style has loaded.
//
// A sprite whose id the style's sprite uses is the style's, as a source or a
// layer is (see leaveTakenIdsToStyle). A diffed style change carries this
// runtime's sprites into the new style's list (see composeStyle), and the
// style MapLibre builds again after a context loss holds them; a style built
// from scratch has them added again.

// MapLibre refuses a sprite URL that is not absolute (normalizeSpriteURL in
// src/style/load_sprite.ts), so one relative to the page is resolved against
// it, as the browser resolves an image's.
function addSprite(entry, id, entity) {
  const { url } = entity.spec;

  if (!url) {
    warn(`sprite "${id}" has no url`);
    return;
  }

  if (spriteOnMap(entry, id)) {
    return;
  }

  entry.map.addSprite(id, absoluteUrl(url));
}

// MapLibre has no setter for one sprite's URL, so a new one replaces the
// sprite. Its icons are gone until the new ones arrive.
function updateSprite(entry, id, entity, previousSpec) {
  if (entity.spec.url === previousSpec.url) {
    return;
  }

  if (spriteOnMap(entry, id)) {
    entry.map.removeSprite(id);
  }

  addSprite(entry, id, entity);
}

// Whether the style on the map has a sprite called `id`.
function spriteOnMap(entry, id) {
  return entry.map.getSprite().some((sprite) => sprite.id === id);
}

// A style's `sprite` as a list of {id, url}: a sprite given as one URL is the
// one called "default" (coerceSpriteToArray in src/util/style.ts).
function spriteList(sprite) {
  if (typeof sprite === "string") {
    return [{ id: "default", url: sprite }];
  }

  return Array.isArray(sprite) ? sprite : [];
}

function absoluteUrl(url) {
  try {
    return new URL(url, document.baseURI).href;
  } catch (error) {
    return url;
  }
}

// --- sources ---------------------------------------------------------------

function addSource(entry, id, entity) {
  if (entry.map.getSource(id)) {
    return;
  }

  warnUnregisteredProtocols(entry, id, entity.spec);

  // A copy: on a map built with `collectResourceTiming`, MapLibre writes it
  // into the spec it is given (addSource in src/style/style.ts), and the
  // spec kept here is what the next one is compared with (updateSource).
  entry.map.addSource(id, sourceSpec(entity));
  keepGiven(entity);

  // Any layer of this source not on the map was waiting for it: written above
  // it in the template, rendered while it was not, or taken off with it. So
  // can the terrain be.
  ownedLayersFor(entry, id).forEach((layer) => addLayer(entry, layer.id, layer));

  const terrain = terrainOf(entry);

  if (terrain && terrain.waiting && terrain.spec.source === id) {
    applyTerrain(entry, terrain);
  }
}

// What MapLibre is given to add `entity`'s source: its spec, with the data
// HoloMap.API.update_geojson/3 has changed in place of the declared one, and
// without `incremental`, which is this runtime's and which MapLibre's
// validation refuses as a key it does not know.
function sourceSpec(entity) {
  const { incremental: _incremental, ...spec } = entity.spec;

  if (entity.updated) {
    spec.data = updatedData(entity.updated);
  }

  return spec;
}

function updateSource(entry, id, entity, previousSpec) {
  const source = entry.map.getSource(id);

  // What HoloMap.API.update_geojson/3 changed, which a new `data` replaces:
  // whatever path takes the new data to MapLibre, the source holds that data
  // afterwards. A diff from what the source holds still needs it.
  const updated = entity.updated;

  if (updated && !sameValue(entity.spec.data, previousSpec.data)) {
    entity.updated = null;
  }

  if (!source) {
    addSource(entry, id, entity);
    return;
  }

  warnUnregisteredProtocols(entry, id, entity.spec);

  if (updateSourceInPlace(entry, entity, source, previousSpec, updated)) {
    return;
  }

  // Anything else is a structural change. MapLibre refuses to remove a source
  // that still has layers attached, so the dependent layers this runtime owns
  // come off first and go back on afterwards, in their declared order. The
  // terrain on it, whether HoloMap.Terrain's or the terrain control's, does
  // the same.
  const dependents = ownedLayersFor(entry, id);
  const terrain = detachTerrain(entry, id);

  dependents.forEach((layer) => {
    if (entry.map.getLayer(layer.id)) {
      entry.map.removeLayer(layer.id);
    }
  });

  entry.map.removeSource(id);
  addSource(entry, id, entity);

  if (terrain) {
    entry.map.setTerrain(terrain);
  }
}

function removeSource(entry, id) {
  const detached = detachTerrain(entry, id);
  const terrain = terrainOf(entry);

  if (detached && terrain && !terrain.removed && terrain.spec.source === id) {
    terrain.waiting = true;
    warn(
      `the source "${id}" that the terrain draws from was removed, so the map has no ` +
        `terrain until the source is rendered again`,
    );
  }

  ownedLayersFor(entry, id).forEach((layer) => {
    if (entry.map.getLayer(layer.id)) {
      entry.map.removeLayer(layer.id);
    }
  });

  if (entry.map.getSource(id)) {
    entry.map.removeSource(id);
  }
}

// The scheme of a URL MapLibre hands to a protocol rather than loading it
// itself: one that is not http, https or file (makeRequest in
// src/util/ajax.ts). A blob: or data: URL has no "//" after its scheme.
const PROTOCOL_SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;
const MAPLIBRE_SCHEMES = new Set(["http", "https", "file"]);

// Warns, once for each scheme on each map, about a source whose URLs name a
// scheme no protocol is registered for. MapLibre fails each of their
// requests with a fetch error that does not say a protocol is missing, and a
// protocol registered later does not make them again. The warning names the
// scheme and not the URL, which may carry a token.
function warnUnregisteredProtocols(entry, id, spec) {
  const urls = [spec.url, spec.data, ...(Array.isArray(spec.tiles) ? spec.tiles : [])];

  urls.forEach((url) => {
    const scheme = typeof url === "string" ? PROTOCOL_SCHEME.exec(url)?.[1] : undefined;

    if (!scheme || MAPLIBRE_SCHEMES.has(scheme.toLowerCase()) || lookUp("protocol", scheme)) {
      return;
    }

    warnOnce(
      entry,
      `protocol:${scheme}`,
      `the source "${id}" of the map "${entry.cid}" has ${scheme}:// URLs, and no JavaScript ` +
        `has called register.protocol("${scheme}", load), so MapLibre cannot load them. ` +
        `Register the protocol in a script the layout loads before Hologram's runtime (see ` +
        `the Registering JavaScript guide)`,
    );
  });
}

// --- sources changed in place ------------------------------------------------
//
// MapLibre can change some of a source's keys on the source itself, leaving
// its layers, its place under the terrain and the tiles it has until new
// ones arrive (6.19.0 and 6.20.0):
//
//   * a GeoJSON source's `data`, with setData, or with updateData for an
//     `incremental` one (see setGeoJSONData);
//   * a GeoJSON source's `cluster`, `clusterRadius` and `clusterMaxZoom`,
//     with setClusterOptions, which builds its clusters again;
//   * a vector, raster or raster-dem source's `tiles` and `url`, with
//     setTiles and setUrl, which request its tiles again (setSourceProperty
//     in src/source/vector_tile_source.ts and raster_tile_source.ts);
//   * an image source's `url` and `coordinates`, with updateImage.
//
// A change to any other key, or to a source of another type, rebuilds the
// source (updateSource).

// The keys setClusterOptions takes (src/source/geojson_source.ts).
const CLUSTER_KEYS = ["cluster", "clusterRadius", "clusterMaxZoom"];

// The setter of a tiled source for each key it changes in place, in the order
// they are called.
const TILE_SETTERS = [
  ["tiles", "setTiles"],
  ["url", "setUrl"],
];

const TILED_SOURCES = new Set(["vector", "raster", "raster-dem"]);

// Changes `source` from `previous` to `entity`'s spec in place, when MapLibre
// can, and says whether it did. `updated` is what update_geojson/3 had
// changed of the data. `incremental` is this runtime's, and changes nothing
// on the source.
function updateSourceInPlace(entry, entity, source, previous, updated) {
  const spec = entity.spec;
  const keys = new Set([...Object.keys(spec), ...Object.keys(previous)]);
  const changed = Array.from(keys).filter(
    (key) => key !== "incremental" && !sameValue(spec[key], previous[key]),
  );

  if (changed.length === 0) {
    return true;
  }

  if (changed.includes("type")) {
    return false;
  }

  if (spec.type === "geojson") {
    // A change of promoteId rebuilds the source, so the key is the same.
    const held = () => heldFeatures(entity, updated, featureIdKey(spec));

    return updateGeoJSONInPlace(entry, entity, source, changed, held);
  }

  if (TILED_SOURCES.has(spec.type)) {
    return updateTilesInPlace(source, spec, changed);
  }

  if (spec.type === "image" && typeof source.updateImage === "function") {
    source.updateImage({ url: spec.url, coordinates: spec.coordinates });
    return true;
  }

  return false;
}

// setClusterOptions sets `cluster` to what it is given, and the radius and
// the maximum zoom only when given, so one taken away, which would go back to
// MapLibre's default, rebuilds the source. The data comes second, so the new
// data is clustered with the new options: a diff updateData sends joins the
// refresh of the clusters setClusterOptions queued, and the worker applies
// the diff first (updateData and _getWaitingWorkerChange in
// src/source/geojson_source.ts, loadAndProcessGeoJSON in
// src/source/geojson_worker_source.ts). `held` gives the features the source
// holds.
function updateGeoJSONInPlace(entry, entity, source, changed, held) {
  const spec = entity.spec;
  const clustering = changed.filter((key) => CLUSTER_KEYS.includes(key));
  const inPlace =
    changed.every((key) => key === "data" || CLUSTER_KEYS.includes(key)) &&
    clustering.every((key) => key === "cluster" || spec[key] !== undefined) &&
    (clustering.length === 0 || typeof source.setClusterOptions === "function");

  if (!inPlace) {
    return false;
  }

  if (clustering.length > 0) {
    source.setClusterOptions(clusterOptions(spec));
  }

  if (changed.includes("data")) {
    setGeoJSONData(entry, entity, source, held);
  }

  return true;
}

// --- GeoJSON diffs -----------------------------------------------------------
//
// MapLibre's GeoJSONSource#updateData(diff) changes some features of a source
// instead of replacing them all (6.19.0 and 6.20.0, src/source/
// geojson_source.ts and geojson_source_diff.ts; the worker's half is
// geojson-vt's updateData). The diff names features by id: the property
// `promoteId` names, when it is a string, and each feature's own `id`
// otherwise. It removes (`removeAll`, or `remove`, a list of ids), then adds
// (`add`, features, each replacing the one with its id where it was), then
// updates (`update`, each an `id` with a `newGeometry`, the
// `removeProperties` to take away and the `addOrUpdateProperties` to set);
// an id the source lacks is skipped. The worker re-tiles only what changed.
//
// The source's own copy of its data, which getStyle() and getData() report,
// takes the diff once the worker has answered. MapLibre turns it into
// features by id then, and throws, reporting an error, if a feature lacks an
// id or shares one; by then the worker has applied the diff, so what the map
// draws and what the source reports part ways. A source whose data is a URL
// takes the diff only after the worker has sent back what it loaded. A
// source with `generateId` has ids the worker numbered, which the data does
// not know. So this runtime sends a diff only to a source whose data is a
// FeatureCollection given inline, whose features all have ids of their own,
// a number or a string each, none twice.
//
// The worker keeps the features a diff added or changed after the others,
// so they draw above them in a layer that does not sort its features, and
// the source's copy keeps each feature it had in its place and adds new ones
// at the end: neither need follow the order of the declared features.

// The property MapLibre's updateData knows the features of a source with
// `spec` by, or null for their own `id` (_promoteIdKey in
// src/source/geojson_source.ts).
function featureIdKey(spec) {
  return typeof spec.promoteId === "string" ? spec.promoteId : null;
}

function featureId(feature, key) {
  if (!feature || typeof feature !== "object") {
    return undefined;
  }

  return key === null ? feature.id : feature.properties?.[key];
}

function validFeatureId(id) {
  return typeof id === "string" || typeof id === "number";
}

function isFeatureCollection(data) {
  return Boolean(data) && data.type === "FeatureCollection" && Array.isArray(data.features);
}

// The features of `data` by id, in their order, or null when `data` is not a
// FeatureCollection, or one of its features has no id or shares one.
function featuresById(data, key) {
  if (!isFeatureCollection(data)) {
    return null;
  }

  const features = new Map();

  for (const feature of data.features) {
    const id = featureId(feature, key);

    if (!validFeatureId(id) || features.has(id)) {
      return null;
    }

    features.set(id, feature);
  }

  return features;
}

// Takes `entity`'s new data to its GeoJSON source: with `incremental`, as a
// diff from the features the source holds, which `held` gives, through
// updateData; otherwise, or when MapLibre could not apply a diff, whole,
// through setData. A diff with nothing in it is not sent.
function setGeoJSONData(entry, entity, source, held) {
  const data = entity.spec.data;
  const diff =
    entity.spec.incremental && typeof source.updateData === "function"
      ? incrementalDiff(entry, entity, held, data)
      : null;

  // Either way, the source holds `data` from here on.
  keepGiven(entity);

  if (diff) {
    if (Object.keys(diff).length > 0) {
      sendDiff(entity, source, diff);
    }

    return;
  }

  source.setData(data);
}

// Keeps, as `entity.given`, the declared data the runtime hands `entity`'s
// GeoJSON source: what the source holds, or will once its worker has
// answered, unless update_geojson/3 has changed it since (see heldFeatures).
// It need not be the spec's: a definition rendered while the map waits for a
// style, or for a lost context, changes the spec at once, but its data
// reaches the source only when the work that waited runs, after any
// update_geojson/3 call made before the render.
function keepGiven(entity) {
  if (entity.spec.type === "geojson") {
    entity.given = entity.spec.data;
  }
}

// The features `entity`'s GeoJSON source holds, or will once its worker has
// answered, by the id `key` names, or null when they cannot be told apart:
// those update_geojson/3 left in `updated`, or else those of the declared
// data the source was last handed.
function heldFeatures(entity, updated, key) {
  return updated ? updatedFeatures(updated, key) : featuresById(entity.given, key);
}

// The diff that takes the features `held()` gives to those of `data`, or null
// when MapLibre could not apply one. Data that is not a FeatureCollection
// given inline, such as a URL, is set whole as a matter of course; ids that
// cannot name the features are warned about, once for each source.
function incrementalDiff(entry, entity, held, data) {
  if (!isFeatureCollection(data)) {
    return null;
  }

  const subject = `the incremental GeoJSON source "${entity.id}" of the map "${entry.cid}"`;

  if (entity.spec.generateId) {
    warnOnce(
      entry,
      `incremental:${entity.id}`,
      `${subject} has generate_id, whose ids MapLibre's worker gives the features itself, so ` +
        "its data is set whole with setData. Give each feature an id of its own, or point " +
        "promote_id at a property that tells them apart, in place of generate_id",
    );
    return null;
  }

  const before = held();
  const after = featuresById(data, featureIdKey(entity.spec));

  if (before === null && after !== null) {
    return null;
  }

  if (after === null) {
    warnOnce(
      entry,
      `incremental:${entity.id}`,
      `${subject} has features without an id or with an id another feature has, so MapLibre's ` +
        "updateData cannot change them, and the data is set whole with setData. Give each " +
        "feature a unique id, a number or a string, or point promote_id at a property that " +
        "tells them apart",
    );
    return null;
  }

  return featuresDiff(before, after);
}

// The diff from the features `before` to those `after`, both by id, with the
// lists that hold nothing left out.
function featuresDiff(before, after) {
  const remove = Array.from(before.keys()).filter((id) => !after.has(id));
  const add = [];
  const update = [];

  after.forEach((feature, id) => {
    const previous = before.get(id);

    if (previous === undefined) {
      add.push(feature);
    } else if (!equalJSON(previous, feature)) {
      const change = featureUpdate(id, previous, feature);

      if (change === null) {
        add.push(feature);
      } else if (Object.keys(change).length > 1) {
        update.push(change);
      }
    }
  });

  return Object.fromEntries(
    Object.entries({ remove, add, update }).filter(([, list]) => list.length > 0),
  );
}

// The update that turns `previous` into `feature`, or null when updateData's
// update cannot: a member other than the geometry and the properties
// changed, the geometry went (applySourceDiff skips a `newGeometry` that is
// not there), or the properties are not an object on either side.
function featureUpdate(id, previous, feature) {
  const members = new Set([...Object.keys(previous), ...Object.keys(feature)]);

  for (const member of members) {
    const own = member !== "geometry" && member !== "properties";

    if (own && !equalJSON(previous[member], feature[member])) {
      return null;
    }
  }

  const update = { id };

  if (!equalJSON(previous.geometry, feature.geometry)) {
    if (!feature.geometry) {
      return null;
    }

    update.newGeometry = feature.geometry;
  }

  const was = previous.properties;
  const is = feature.properties;

  if (!isPlainObject(was) || !isPlainObject(is)) {
    return equalJSON(was, is) ? update : null;
  }

  const removed = Object.keys(was).filter((name) => !Object.hasOwn(is, name));
  const set = Object.keys(is).filter(
    (name) => !Object.hasOwn(was, name) || !equalJSON(was[name], is[name]),
  );

  if (removed.length > 0) {
    update.removeProperties = removed;
  }

  if (set.length > 0) {
    update.addOrUpdateProperties = set.map((name) => ({ key: name, value: is[name] }));
  }

  return update;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Whether two values parsed from JSON hold the same, whatever the order of
// their objects' keys. A key whose value is undefined, which JSON cannot
// carry, counts as absent.
function equalJSON(a, b) {
  if (a === b) {
    return true;
  }

  if (!a || !b || typeof a !== "object" || typeof b !== "object") {
    return false;
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, at) => equalJSON(value, b[at]))
    );
  }

  const keys = Object.keys(a).filter((key) => a[key] !== undefined);

  return (
    keys.length === Object.keys(b).filter((key) => b[key] !== undefined).length &&
    keys.every((key) => Object.hasOwn(b, key) && equalJSON(a[key], b[key]))
  );
}

// Hands `diff` to the source's updateData, and keeps count of the diffs its
// worker has not answered yet (see keepThroughRestore).
function sendDiff(entity, source, diff) {
  entity.diffsInFlight = (entity.diffsInFlight || 0) + 1;

  const landed = () => {
    entity.diffsInFlight -= 1;
  };

  Promise.resolve(source.updateData(diff)).then(landed, landed);
}

// The features update_geojson/3 left in `updated`, by the id `key` names.
function updatedFeatures(updated, key) {
  return updated.key === key ? updated.features : featuresById(updatedData(updated), key);
}

// The data update_geojson/3 left in `updated`, as the FeatureCollection
// MapLibre's serialize() reports: the features in their order.
function updatedData(updated) {
  return { type: "FeatureCollection", features: Array.from(updated.features.values()) };
}

// HoloMap.API.update_geojson/3: hands `diff` to the updateData of the
// GeoJSON source `sourceId` declares, and keeps what the source then holds
// as `entity.updated`, by id, so that the source is added again with it
// (see sourceSpec) and the next `data` change starts from it (see
// updateSource). The diff applies to what the source holds (see
// heldFeatures), which a definition rendered after the call, while both
// waited for the style, has not changed yet. A source MapLibre could not
// apply the diff to, and a diff that names a feature without an id, which
// MapLibre's worker would draw and its source drop, change nothing and are
// warned about.
function updateGeoJSON(entry, sourceId, diff) {
  const entity = entry.entities.get(keyFor("source", sourceId));
  const source = entry.map.getSource(sourceId);
  const refuse = (reason) => warn(`${reason}, so update_geojson/3 changes nothing`);

  if (
    !entity ||
    entity.yielded ||
    entity.spec.type !== "geojson" ||
    !source ||
    typeof source.updateData !== "function"
  ) {
    refuse(`the map "${entry.cid}" has no HoloMap.Source.GeoJSON "${sourceId}"`);
    return;
  }

  const subject = `the GeoJSON source "${sourceId}" of the map "${entry.cid}"`;
  const key = featureIdKey(entity.spec);

  if (!entity.updated && !isFeatureCollection(entity.given)) {
    refuse(`the data of ${subject} is not a FeatureCollection given inline, such as a URL`);
    return;
  }

  if (entity.spec.generateId) {
    refuse(`${subject} has generate_id, whose ids MapLibre's worker gives the features itself`);
    return;
  }

  const features = heldFeatures(entity, entity.updated, key);

  if (features === null) {
    refuse(`${subject} has features without an id or with an id another feature has`);
    return;
  }

  const refusal = diffRefusal(diff, key);

  if (refusal) {
    refuse(`the diff for ${subject} ${refusal}`);
    return;
  }

  applyFeatureDiff(features, diff, key);
  entity.updated = { key, features };
  sendDiff(entity, source, diff);
}

// Why MapLibre could not apply `diff` to a source whose features `key`
// names, or null.
function diffRefusal(diff, key) {
  if (!isPlainObject(diff)) {
    return "is not a diff";
  }

  if ((diff.add || []).some((feature) => !validFeatureId(featureId(feature, key)))) {
    return "adds a feature without an id";
  }

  const ids = [...(diff.remove || []), ...(diff.update || []).map((update) => update?.id)];

  if (!ids.every(validFeatureId)) {
    return "names a feature by something other than an id, a number or a string";
  }

  return null;
}

// What MapLibre's source does to its features, by id, with `diff`
// (applySourceDiff in src/source/geojson_source_diff.ts): removeAll or the
// removals, then the additions, each replacing the feature with its id where
// it was, then the updates, which change a copy of their feature, its
// geometry, then the properties taken away, then those set. An id the
// features lack is skipped. No feature object is changed.
function applyFeatureDiff(features, diff, key) {
  if (diff.removeAll) {
    features.clear();
  } else {
    (diff.remove || []).forEach((id) => features.delete(id));
  }

  (diff.add || []).forEach((feature) => features.set(featureId(feature, key), feature));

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

// What setClusterOptions is given for `spec`: `cluster` always, false when
// the spec leaves it out, as MapLibre's default is, and the radius and the
// maximum zoom the spec gives.
function clusterOptions(spec) {
  const options = { cluster: Boolean(spec.cluster) };

  ["clusterRadius", "clusterMaxZoom"]
    .filter((key) => spec[key] !== undefined)
    .forEach((key) => {
      options[key] = spec[key];
    });

  return options;
}

// setTiles and setUrl set the value they are given, and a key the spec no
// longer gives would stay in the source's options, so taking one away
// rebuilds the source.
function updateTilesInPlace(source, spec, changed) {
  const setters = TILE_SETTERS.filter(([key]) => changed.includes(key));
  const inPlace =
    setters.length === changed.length &&
    setters.every(
      ([key, setter]) => spec[key] !== undefined && typeof source[setter] === "function",
    );

  if (!inPlace) {
    return false;
  }

  setters.forEach(([key, setter]) => source[setter](spec[key]));
  return true;
}

// The layer entities drawing from source `sourceId`, in declared order. A
// layer whose id a new style took over is the style's, whatever its component
// says it draws from.
function ownedLayersFor(entry, sourceId) {
  return Array.from(entry.entities.values())
    .filter(
      (entity) =>
        entity.kind === "layer" && !entity.yielded && entity.spec.source === sourceId,
    )
    .sort((a, b) => a.index - b.index);
}

// --- terrain ---------------------------------------------------------------
//
// MapLibre throws for terrain on a source it does not hold, and its terrain
// goes on drawing from the source object it was given after that source is
// removed or replaced. So terrain waits for its DEM source, as a layer does,
// and comes off before the source does.

// A terrain already on the map as declared, as a diffed style change leaves
// it, is not set again: MapLibre would build it anew.
function applyTerrain(entry, entity) {
  entity.waiting = !entry.map.getSource(entity.spec.source);

  if (!entity.waiting) {
    if (!sameValue(entry.map.getTerrain(), entity.spec)) {
      entry.map.setTerrain(entity.spec);
    }
  } else if (entry.map.getTerrain()) {
    // The terrain on the map is not the one declared.
    entry.map.setTerrain(undefined);
  }
}

// The HoloMap.Terrain entity, if one is declared. A map has one terrain.
function terrainOf(entry) {
  return Array.from(entry.entities.values()).find((entity) => entity.kind === "terrain");
}

// --- sky -------------------------------------------------------------------

// Like terrain, a sky already on the map as declared is not set again.
function applySky(entry, entity) {
  if (!sameValue(entry.map.getSky(), entity.spec)) {
    entry.map.setSky(entity.spec);
  }
}

// The HoloMap.Sky entity, if one is declared. A map has one sky.
function skyOf(entry) {
  return Array.from(entry.entities.values()).find((entity) => entity.kind === "sky");
}

// --- light -----------------------------------------------------------------
//
// HoloMap.Light is the style's `light`, which shades fill-extrusion layers.
// MapLibre's setLight takes the properties it is given over the light's and
// keeps the others, moving to the new values over the style's transition,
// 300 ms unless the style says otherwise; it throws until the style has
// loaded, and getLight reads the light back (setLight and getLight in
// src/style/style.ts and src/style/light.ts). A light it refuses changes
// nothing, and is logged rather than reported: MapLibre's light has no
// evented parent, so its error reaches no listener of the map.
//
// The light setLight sets is not the stylesheet's `light`, which keeps the
// style's own: serialize() describes that one, so getStyle() reads the
// style's own light, a diff sets the new style's own light over the one on
// the map, and the snapshot MapLibre builds the style again from after a
// WebGL context loss holds the style's own. So the declared light is not
// carried into a new style as the sky is: every new style, diffed, built
// from scratch or built again, has it set again once it has loaded.
//
// The runtime sets all four properties each time, so that one the component
// stops setting goes back to the style's own, or to MapLibre's default.

// MapLibre's light where neither the style nor the component sets a property
// (light in the style spec's src/reference/v8.json).
const LIGHT_DEFAULTS = {
  anchor: "viewport",
  position: [1.15, 210, 30],
  color: "#ffffff",
  intensity: 0.5,
};

// Sets the declared light over the style's own, unless the map has it.
function applyLight(entry, entity) {
  const wanted = { ...styleLight(entry), ...entity.spec };
  const current = entry.map.getLight() || {};

  if (Object.keys(wanted).some((key) => !sameValue(current[key], wanted[key]))) {
    entry.map.setLight(wanted);
  }
}

// The style's own light, each property it leaves out at MapLibre's default.
function styleLight(entry) {
  const style = entry.map.getStyle();
  return { ...LIGHT_DEFAULTS, ...((style && style.light) || {}) };
}

// Turns off the terrain drawing from source `id`, if any, and returns it.
function detachTerrain(entry, id) {
  const terrain = entry.map.getTerrain();

  if (!terrain || terrain.source !== id) {
    return null;
  }

  entry.map.setTerrain(undefined);
  return terrain;
}

// --- layers ----------------------------------------------------------------

function addLayer(entry, id, entity) {
  if (entry.map.getLayer(id)) {
    return;
  }

  if (isCustomLayer(entity)) {
    addCustomLayer(entry, entity);
    return;
  }

  // `beforeId` is not a layer key: layerBefore reads it to place the layer.
  const { beforeId: _beforeId, ...spec } = entity.spec;

  // MapLibre refuses a layer whose source it does not hold, and reports an
  // error. The layer waits instead, and adding the source adds it. A layer
  // whose source the style took over waits for the next style.
  if (
    typeof spec.source === "string" &&
    (!entry.map.getSource(spec.source) || sourceYielded(entry, entity))
  ) {
    return;
  }

  entry.map.addLayer({ id, ...spec }, layerBefore(entry, entity));

  if (entry.map.getLayer(id)) {
    placeLayersBeneath(entry, entity);
  }
}

function updateLayer(entry, id, entity, previousSpec) {
  if (isCustomLayer(entity) || previousSpec.type === "custom") {
    updateCustomLayer(entry, entity, previousSpec);
    return;
  }

  if (!entry.map.getLayer(id)) {
    addLayer(entry, id, entity);
    return;
  }

  const structural = LAYER_IMMUTABLE_KEYS.some(
    (specKey) => !sameValue(entity.spec[specKey], previousSpec[specKey]),
  );

  if (structural) {
    entry.map.removeLayer(id);
    addLayer(entry, id, entity);
    return;
  }

  if (!sameValue(entity.spec.beforeId, previousSpec.beforeId)) {
    placeLayer(entry, entity);
  }

  diffProperties(entity.spec.paint, previousSpec.paint).forEach((property) => {
    entry.map.setPaintProperty(id, property, valueOf(entity.spec.paint, property));
  });

  diffProperties(entity.spec.layout, previousSpec.layout).forEach((property) => {
    entry.map.setLayoutProperty(id, property, valueOf(entity.spec.layout, property));
  });

  if (!sameValue(entity.spec.filter, previousSpec.filter)) {
    entry.map.setFilter(id, entity.spec.filter || null);
  }

  if (
    !sameValue(entity.spec.minzoom, previousSpec.minzoom) ||
    !sameValue(entity.spec.maxzoom, previousSpec.maxzoom)
  ) {
    entry.map.setLayerZoomRange(id, entity.spec.minzoom ?? 0, entity.spec.maxzoom ?? 24);
  }
}

// --- custom layers ---------------------------------------------------------
//
// HoloMap.Layer.Custom: the object its factory builds, which MapLibre draws
// with on every frame (CustomStyleLayer in
// src/style/style_layer/custom_style_layer.ts). It is a style layer like the
// others, placed in the stack as they are, but MapLibre cannot describe it as
// JSON: the style's serialize() leaves it out, so neither a diff, nor the
// snapshot MapLibre builds the style again from after a WebGL context loss,
// knows about it. Each way the style changes needs its own care:
//
//   * A diff leaves the layer on the map, the same object, wherever the
//     diff's commands for the other layers leave it, and the runtime puts it
//     back in its place (restackLayers). One whose id the new style uses
//     comes off first (see carryOver).
//   * A style built from scratch drops it without onRemove, which the runtime
//     calls once MapLibre starts building the new style (see
//     releaseCustomLayers), and the same object goes on the new style.
//   * A WebGL context loss calls onRemove, and the same object goes on the
//     style built again once the context is back, with the new context.
//
// The object is built once, and again only for new options it has no
// update() for, a new factory, or a factory registered again under its name.

function addCustomLayer(entry, entity) {
  const current = lookUp("layer", entity.spec.factory);

  if (!entity.custom || entity.custom.factory !== current) {
    const built = buildCustom(entry, entity);

    if (!built) {
      return;
    }

    entity.custom = customLayer(entry, entity, built);
  }

  entry.map.addLayer(entity.custom.proxy, layerBefore(entry, entity));

  if (entry.map.getLayer(entity.id)) {
    entity.custom.onMap = true;
    placeLayersBeneath(entry, entity);
  }
}

// A custom layer whose factory stays takes new options through its object's
// update(), and moves for a new before_id. Anything else builds it again in
// its place: new options it has no update() for, another factory, a layer
// that stops or starts being custom, and one not on the map.
function updateCustomLayer(entry, entity, previousSpec) {
  const id = entity.id;
  const onMap = Boolean(entry.map.getLayer(id));
  const kept =
    onMap &&
    entity.custom &&
    isCustomLayer(entity) &&
    previousSpec.type === "custom" &&
    entity.spec.factory === previousSpec.factory;

  if (kept && !sameValue(entity.spec.options, previousSpec.options)) {
    if (!updateCustom(entry, entity)) {
      rebuildLayer(entry, entity);
      return;
    }

    entry.map.triggerRepaint();
  }

  if (kept) {
    if (!sameValue(entity.spec.beforeId, previousSpec.beforeId)) {
      placeLayer(entry, entity);
    }

    return;
  }

  rebuildLayer(entry, entity);
}

// Takes the layer off the map, with its object's onRemove, and adds it
// again in its place, built anew.
function rebuildLayer(entry, entity) {
  if (entry.map.getLayer(entity.id)) {
    entry.map.removeLayer(entity.id);
  }

  entity.custom = null;
  addLayer(entry, entity.id, entity);
}

// Moves each layer this runtime holds on the map to its place in the
// template, after a diff left the custom layers where its commands for the
// other layers did. Only the layers out of place move (see stackOwnedLayers),
// and the layers this runtime does not hold do not. A map without custom
// layers is left to composeStyle, which placed every layer it carried.
function restackLayers(entry) {
  const owned = ownedLayersOnMap(entry);

  if (!owned.some(isCustomLayer)) {
    return;
  }

  stackOwnedLayers(entry, owned);
}

// The layers this runtime owns that are on the map, in declared order.
function ownedLayersOnMap(entry) {
  return Array.from(entry.entities.values())
    .filter(
      (entity) => entity.kind === "layer" && !entity.yielded && entry.map.getLayer(entity.id),
    )
    .sort((a, b) => a.index - b.index);
}

// Moves the layers in `owned`, this runtime's on the map in declared order,
// to where the template stacks them (see stackLayers). Only the layers out of
// place move (see inPlace), one moveLayer each, and the layers this runtime
// does not own keep their places. Working down from the top of the stack the
// template describes, a layer that moves goes directly beneath the one above
// it there, which is in its place by then, or to the top.
function stackOwnedLayers(entry, owned) {
  const ids = new Set(owned.map((layer) => layer.id));
  const current = entry.map.getLayersOrder();
  const wanted = stackLayers(current.filter((id) => !ids.has(id)), owned);
  const kept = inPlace(current, wanted, (id) => ids.has(id));

  for (let at = wanted.length - 1; at >= 0; at -= 1) {
    if (!kept.has(wanted[at])) {
      entry.map.moveLayer(wanted[at], wanted[at + 1]);
    }
  }
}

// The items of `current` that keep their places when it is put in the order
// of `wanted`, which holds the same items: as many as can be, all of them
// already in `wanted`'s order among themselves. Moving every other item, and
// nothing else, puts `current` in that order with the fewest moves, and none
// when it is in that order already. Items `movable` refuses (a layer this
// runtime does not own) cannot move, and are in the same order in both lists:
// an item that can move keeps its place only if it lies between the same
// fixed items in both, and then every fixed item is in order with it, so the
// items kept are sure to include all the fixed ones.
//
// The items kept are a longest increasing run of `wanted` positions, read in
// `current`'s order, found by patience sorting in O(n log n): `ends[k]` is the
// item that ends, at the lowest position, a run of k + 1 items, and each item
// remembers the item before it in its run.
function inPlace(current, wanted, movable = () => true) {
  const fixedBelow = (list) => {
    const counts = new Map();
    let fixed = 0;

    list.forEach((item) => {
      counts.set(item, fixed);

      if (!movable(item)) {
        fixed += 1;
      }
    });

    return counts;
  };

  const position = new Map(wanted.map((item, at) => [item, at]));
  const fixedBefore = fixedBelow(current);
  const fixedAfter = fixedBelow(wanted);
  const ends = [];
  const previous = new Map();

  current
    .filter((item) => fixedBefore.get(item) === fixedAfter.get(item))
    .forEach((item) => {
      const at = position.get(item);
      let low = 0;
      let high = ends.length;

      while (low < high) {
        const middle = (low + high) >> 1;

        if (position.get(ends[middle]) < at) {
          low = middle + 1;
        } else {
          high = middle;
        }
      }

      previous.set(item, ends[low - 1]);
      ends[low] = item;
    });

  const kept = new Set();

  for (let item = ends[ends.length - 1]; item !== undefined; item = previous.get(item)) {
    kept.add(item);
  }

  return kept;
}

// Returns every property name that differs between two paint/layout maps,
// including ones that were dropped (so they can be reset to their default).
function diffProperties(current = {}, previous = {}) {
  const names = new Set([...Object.keys(current || {}), ...Object.keys(previous || {})]);

  return Array.from(names).filter((name) => !sameValue((current || {})[name], (previous || {})[name]));
}

function valueOf(source, property) {
  const value = (source || {})[property];
  // `undefined` tells MapLibre to fall back to the specification default,
  // which is exactly what removing a property from the map should mean.
  return value === undefined ? undefined : value;
}

// --- layer order -----------------------------------------------------------
//
// Layers stack in template order, and `before_id` puts a layer beneath the one
// it names instead. MapLibre can only put a new layer on top or beneath a
// layer it already holds, so a layer reaching the map late (rendered
// conditionally, re-added by a structural change, or waiting for its source)
// is placed beneath the layer that follows it in the stack the template
// describes. Layers this runtime does not own keep their places.

// Layer ids bottom to top as the template stacks them: the layers this
// runtime does not own (the style's, a plugin's) where they are, then its own
// layers that are on the map, and `adding`, each placed in declared order as
// it would have been at first load. A `before_id` naming a layer declared
// further down the template takes effect once that layer is placed; one
// naming a layer not on the map is ignored until the layer appears.
function declaredStack(entry, adding) {
  const layers = Array.from(entry.entities.values())
    .filter(
      (entity) =>
        entity.kind === "layer" && (entity === adding || entry.map.getLayer(entity.id)),
    )
    .sort((a, b) => a.index - b.index);

  const owned = new Set(layers.map((layer) => layer.id));
  return stackLayers(entry.map.getLayersOrder().filter((id) => !owned.has(id)), layers);
}

// Layer ids bottom to top: the ids in `base`, of layers this runtime does not
// own, as they are, and `layers`, this runtime's in declared order, each
// placed as declaredStack describes.
function stackLayers(base, layers) {
  const owned = new Set(layers.map((layer) => layer.id));
  const stack = [...base];
  const placed = new Set();
  const waiting = new Map();

  const place = (layer) => {
    if (placed.has(layer.id)) {
      return;
    }

    placed.add(layer.id);
    const at = stack.indexOf(layer.spec.beforeId);
    stack.splice(at === -1 ? stack.length : at, 0, layer.id);
    (waiting.get(layer.id) || []).forEach(place);
  };

  layers.forEach((layer) => {
    const anchor = layer.spec.beforeId;

    if (owned.has(anchor) && !placed.has(anchor)) {
      waiting.set(anchor, [...(waiting.get(anchor) || []), layer]);
    } else {
      place(layer);
    }
  });

  // Layers whose `before_id`s name each other in a cycle are still waiting.
  layers.forEach(place);

  return stack;
}

// The id of the layer `layer` belongs directly beneath, or undefined for the
// top of the stack.
function layerBefore(entry, layer) {
  const stack = declaredStack(entry, layer);
  return stack[stack.indexOf(layer.id) + 1];
}

// Moves a layer on the map to its place in the template unless it is there
// already, then the layers whose `before_id` names it.
function placeLayer(entry, layer, placed = new Set()) {
  if (placed.has(layer.id)) {
    return;
  }

  placed.add(layer.id);

  const before = layerBefore(entry, layer);
  const stack = entry.map.getLayersOrder();

  if (stack[stack.indexOf(layer.id) + 1] !== before) {
    entry.map.moveLayer(layer.id, before);
  }

  placeLayersBeneath(entry, layer, placed);
}

// Places the layers on the map whose `before_id` names `layer`: layers that
// were waiting for it, or that have to follow it. The last declared goes
// first, directly beneath `layer`, and each earlier one beneath the one after
// it. A layer a new style took over stays where the style put it.
function placeLayersBeneath(entry, layer, placed = new Set([layer.id])) {
  Array.from(entry.entities.values())
    .filter(
      (other) =>
        other.kind === "layer" &&
        !other.yielded &&
        other.spec.beforeId === layer.id &&
        entry.map.getLayer(other.id),
    )
    .sort((a, b) => b.index - a.index)
    .forEach((other) => placeLayer(entry, other, placed));
}

// --- markers and popups ----------------------------------------------------

function addMarker(entry, key, entity) {
  entity.object = buildMarker(entry, entity);

  // popup_open asks for the popup open: an open of the application's, which
  // takes focus as focus_after_open says.
  settleMarkerPopup(entity.object, { open: entity.spec.popup?.open === true, asked: true });
}

function buildMarker(entry, entity) {
  const { lngLat, popup, ...options } = entity.spec;
  const element = markerElement(entity);

  const marker = new MapLibreMarker(
    withClassNames({ ...options, ...(element ? { element } : {}) }),
  );
  marker.setLngLat(lngLat).addTo(entry.map);

  if (popup) {
    warnTextOverHTML(entry, entity, popup);
    marker.setPopup(markerPopup(popup));
  }

  return marker;
}

function updateMarker(entry, key, entity, previousSpec, previousContent) {
  const marker = entity.object;
  const spec = entity.spec;

  if (!marker) {
    addMarker(entry, key, entity);
    return;
  }

  // Any of these changing means a new marker.
  const structural =
    entity.encoded.content !== previousContent ||
    MARKER_REBUILD_KEYS.some((name) => !sameValue(spec[name], previousSpec[name]));

  if (structural) {
    // MapLibre takes the marker's popup off the map with the marker, so a
    // popup the user has open is opened again on the new marker, unless
    // popup_open changes in the same render. It is a new popup, which the new
    // marker gives the offset that suits it, and which is opened after the
    // marker is on the map, as a click opens it: a click on the marker then
    // still closes it.
    const popup = marker.getPopup();
    const open = popupOpen(spec, previousSpec, Boolean(popup && popup.isOpen()));

    marker.remove();
    entity.object = buildMarker(entry, entity);
    settleMarkerPopup(entity.object, open);

    return;
  }

  if (!sameValue(spec.lngLat, previousSpec.lngLat)) {
    marker.setLngLat(spec.lngLat);
  }

  if (!sameValue(spec.offset, previousSpec.offset)) {
    marker.setOffset(spec.offset || defaultMarkerOffset(entity));
  }

  if (!sameValue(spec.draggable, previousSpec.draggable)) {
    marker.setDraggable(Boolean(spec.draggable));
  }

  if (!sameValue(spec.rotation, previousSpec.rotation)) {
    marker.setRotation(spec.rotation || 0);
  }

  if (
    !sameValue(spec.opacity, previousSpec.opacity) ||
    !sameValue(spec.opacityWhenCovered, previousSpec.opacityWhenCovered)
  ) {
    // MapLibre's setOpacity changes only the opacities it is given, and puts
    // both back to its defaults when given neither (setOpacity in
    // src/ui/marker.ts). Put back first, the one taken out returns to its
    // default.
    marker.setOpacity();

    if (spec.opacity !== undefined || spec.opacityWhenCovered !== undefined) {
      marker.setOpacity(spec.opacity, spec.opacityWhenCovered);
    }
  }

  if (
    !sameValue(spec.rotationAlignment, previousSpec.rotationAlignment) ||
    !sameValue(spec.pitchAlignment, previousSpec.pitchAlignment)
  ) {
    // Rotation first: an unset pitch alignment takes whatever the rotation
    // alignment is when it is set, as it does when MapLibre builds the marker.
    marker.setRotationAlignment(spec.rotationAlignment);
    marker.setPitchAlignment(spec.pitchAlignment);
  }

  if (!sameValue(spec.subpixelPositioning, previousSpec.subpixelPositioning)) {
    marker.setSubpixelPositioning(Boolean(spec.subpixelPositioning));
  }

  if (!sameValue(spec.popup, previousSpec.popup)) {
    warnTextOverHTML(entry, entity, spec.popup);
    updateMarkerPopup(marker, spec, previousSpec);
  }
}

// Puts the markers' elements in declared order, each after the elements of
// the markers declared before it, so that it is drawn over them, as at first
// load. MapLibre appends a marker's element to the map's canvas container when
// the marker is added, and has no way to move it, so the element moves among
// its siblings. Only the elements out of place move (see inPlace), one DOM
// move each. Working down from the top, an element that moves goes directly
// before the next marker's, which is in its place by then, and the top one
// directly after the highest element that stays.
//
// A moved element keeps keyboard focus, on it or on a control in its slot
// content, where the browser has Element.moveBefore (see moveElement).
// Elsewhere insertBefore takes the element out of the document and puts it
// back, which takes focus from it, and the element that had focus gets it
// back once the markers are in place.
function restackMarkers(entry) {
  const container = entry.map.getCanvasContainer();
  const wanted = Array.from(entry.entities.values())
    .filter((entity) => entity.kind === "marker" && entity.object)
    .sort((a, b) => a.index - b.index)
    .map((entity) => entity.object.getElement())
    .filter((element) => element.parentNode === container);
  const ours = new Set(wanted);
  const current = Array.from(container.children).filter((element) => ours.has(element));
  const kept = inPlace(current, wanted);
  const highest = current.filter((element) => kept.has(element)).pop();
  const focused = document.activeElement;
  let focusMoved = false;

  for (let at = wanted.length - 1; at >= 0; at -= 1) {
    const element = wanted[at];

    if (!kept.has(element)) {
      const next = at + 1 < wanted.length ? wanted[at + 1] : highest.nextSibling;
      focusMoved = focusMoved || element.contains(focused);
      moveElement(container, element, next);
    }
  }

  if (focusMoved && document.activeElement !== focused && focused.isConnected) {
    focused.focus({ preventScroll: true });
  }
}

// Moves `element` among `container`'s children to just before `next`, or
// last. Element.moveBefore moves it without taking it out of the document, so
// it keeps what it holds, keyboard focus among it. A browser without it, or a
// move it refuses, such as one in a container the document no longer holds,
// gets insertBefore.
function moveElement(container, element, next) {
  if (typeof container.moveBefore === "function") {
    try {
      container.moveBefore(element, next);
      return;
    } catch (_error) {
      // insertBefore below.
    }
  }

  container.insertBefore(element, next);
}

// The offset MapLibre gives a marker built without one. Its default pin is
// lifted so that the tip, not the middle, is on the coordinate; an element of
// the marker's own, which slot content makes (see markerElement), is not moved.
function defaultMarkerOffset(entity) {
  return entity.encoded.content ? [0, 0] : [0, -14];
}

function markerPopup(popup) {
  const built = new MapLibrePopup(withClassNames(popup.options || {}));
  showPopupContent(built, popupContent(popup, null));
  return built;
}

// Only the content changing is an in-place setText or setHTML, which MapLibre
// follows by moving focus into a popup that is open. New options need a new
// popup, since MapLibre reads most of them only while building or opening
// one, and the replacement is reopened if the user had the old one open.
// Then popup_open opens or closes the popup, if it changed.
function updateMarkerPopup(marker, spec, previousSpec) {
  const popup = spec.popup;
  const previous = previousSpec.popup;
  const current = marker.getPopup();

  if (!popup) {
    marker.setPopup(null);
    return;
  }

  const open = popupOpen(spec, previousSpec, Boolean(current && current.isOpen()));

  if (current && previous && sameValue(popup.options, previous.options)) {
    const content = popupContent(popup, null);

    if (!sameValue(content, popupContent(previous, null))) {
      showPopupContent(current, content);
    }
  } else {
    marker.setPopup(markerPopup(popup));
  }

  settleMarkerPopup(marker, open);
}

// Whether a marker's popup is to be open once `spec` replaces `previousSpec`,
// and whether the application asked for it: as popup_open says when it
// changes to true or false, and otherwise as the popup was, which the user's
// clicks decide, whether popup_open is set or not.
function popupOpen(spec, previousSpec, wasOpen) {
  const open = spec.popup?.open;

  if (typeof open === "boolean" && open !== previousSpec.popup?.open) {
    return { open, asked: true };
  }

  return { open: wasOpen, asked: false };
}

// Opens or closes the popup of `marker`, as popupOpen decided. An open the
// application asked for goes through togglePopup, as a click does, and takes
// focus as focus_after_open says; a popup the runtime built in place of one
// that was open opens without taking it (see reopenMarkerPopup). MapLibre's
// togglePopup does nothing while terrain covers the marker.
function settleMarkerPopup(marker, { open, asked }) {
  const popup = marker.getPopup();

  if (!popup || popup.isOpen() === open) {
    return;
  }

  if (!open) {
    popup.remove();
  } else if (asked) {
    marker.togglePopup();
  } else {
    reopenMarkerPopup(marker);
  }
}

// Opens the popup the runtime gave `marker` in place of one the user had
// open, without moving keyboard focus (see openWithoutFocus).
function reopenMarkerPopup(marker) {
  openWithoutFocus(marker.getPopup(), () => marker.togglePopup());
}

// Runs `open`, which opens `popup`, a popup the runtime built in place of one
// that was open, so nobody opened anything. MapLibre moves keyboard focus into
// a popup it opens when its `focusAfterOpen` is on, as it is by default, and
// reads the option from the popup's options each time it opens it
// (_focusFirstElement in src/ui/popup.ts). So the option is off for this one
// open, and back as the application set it for the next.
function openWithoutFocus(popup, open) {
  const { options } = popup;
  const given = "focusAfterOpen" in options;
  const focusAfterOpen = options.focusAfterOpen;

  options.focusAfterOpen = false;

  try {
    open();
  } finally {
    if (given) {
      options.focusAfterOpen = focusAfterOpen;
    } else {
      delete options.focusAfterOpen;
    }
  }
}

// Markers with custom content get a *clone* of the slot markup, not the node
// Hologram rendered. MapLibre moves a marker's element into its own overlay
// container, and moving a node out from under the virtual DOM would corrupt
// the next patch. The cost is that Hologram event bindings inside the slot do
// not fire — use the marker's own `on_click` prop instead.
function markerElement(entity) {
  const content = entity.encoded.content;

  if (!content) {
    return null;
  }

  const element = document.createElement("div");
  element.className = ["holo-map-marker", ...classNames(entity.spec.className)].join(" ");
  element.innerHTML = content;

  return element;
}

function addPopup(entry, key, entity) {
  // Whatever was here goes first. Without this, any path that reaches addPopup
  // while an instance is still on the map leaves two identical popups stacked
  // on the same coordinate.
  if (entity.object) {
    entity.object.remove();
    entity.object = null;
  }

  warnTextOverHTML(entry, entity, entity.spec);
  const popup = buildPopup(entity);

  // MapLibre fires `open` from inside addTo, so the listeners go on first.
  // Bound any later, `on_open` would never fire.
  entity.object = popup;
  bindEvents(entry, key);
  popup.addTo(entry.map);
}

function buildPopup(entity) {
  const { lngLat, html, text, trackPointer, ...options } = entity.spec;
  const popup = new MapLibrePopup(withClassNames(options));

  positionPopup(popup, entity.spec);
  showPopupContent(popup, popupContent(entity.spec, entity.encoded.content));

  return popup;
}

// HoloMap.Popup's track_pointer: MapLibre's trackPointer() makes the popup
// follow the pointer over the map in place of its coordinate, and setLngLat()
// anchors it to the coordinate again, each replacing the other (trackPointer
// and setLngLat in src/ui/popup.ts). trackPointer() starts the popup over
// from the next pointer move, so a popup that follows the pointer already is
// left to it.
function positionPopup(popup, spec, previous = {}) {
  if (!spec.trackPointer) {
    popup.setLngLat(spec.lngLat);
  } else if (!previous.trackPointer) {
    popup.trackPointer();
  }
}

function updatePopup(entry, key, entity, previousSpec, previousContent) {
  const popup = entity.object;
  const spec = entity.spec;

  // MapLibre closes a popup on its own for reasons this runtime never hears
  // about: the close button, a click on the map, a camera move. The definition
  // still says the popup should be there, so a changed declaration re-asserts
  // it rather than quietly writing to something that is no longer on screen.
  if (!popup || !popup.isOpen()) {
    addPopup(entry, key, entity);
    return;
  }

  if (POPUP_REBUILD_KEYS.some((name) => !sameValue(spec[name], previousSpec[name]))) {
    // Swapped for a popup built with the new options. The declaration says
    // open throughout, so this is neither a close nor an open: the listeners
    // come off before and go back on after, neither event is reported, and
    // keyboard focus stays where it is.
    unbindEvents(entry, key);
    popup.remove();
    const rebuilt = buildPopup(entity);
    entity.object = rebuilt;
    openWithoutFocus(rebuilt, () => rebuilt.addTo(entry.map));
    bindEvents(entry, key);
    return;
  }

  positionPopup(popup, spec, previousSpec);
  warnTextOverHTML(entry, entity, spec);

  // setHTML and setText rebuild the content, losing what the user scrolled or
  // selected in it, and with `focus_after_open` move focus back into it. A
  // popup that follows a moving feature would do so on every move.
  const content = popupContent(spec, entity.encoded.content);

  if (!sameValue(content, popupContent(previousSpec, previousContent))) {
    showPopupContent(popup, content);
  }

  if (!sameValue(spec.maxWidth, previousSpec.maxWidth)) {
    // MapLibre's own default. Given nothing, it leaves the old width in place.
    popup.setMaxWidth(spec.maxWidth || "240px");
  }

  if (!sameValue(spec.offset, previousSpec.offset)) {
    popup.setOffset(spec.offset);
  }

  if (!sameValue(spec.className, previousSpec.className)) {
    classNames(previousSpec.className).forEach((name) => popup.removeClassName(name));
    classNames(spec.className).forEach((name) => popup.addClassName(name));
  }

  if (!sameValue(spec.subpixelPositioning, previousSpec.subpixelPositioning)) {
    popup.setSubpixelPositioning(Boolean(spec.subpixelPositioning));
  }

  // MapLibre's setPadding takes nothing for no padding.
  if (!sameValue(spec.padding, previousSpec.padding)) {
    popup.setPadding(spec.padding);
  }
}

// MapLibre's class setters take one name at a time.
function classNames(className) {
  return (className || "").split(/\s+/).filter(Boolean);
}

// Marker or popup options with their `className` as MapLibre reads it while
// building the object: split on single spaces, every piece handed to
// classList.add, which throws for an empty one. Spaces around the names or
// several in a row would keep the marker or popup off the map.
function withClassNames(options) {
  if (options.className === undefined) {
    return options;
  }

  return { ...options, className: classNames(options.className).join(" ") };
}

// What a popup shows, as the MapLibre setter that shows it and the string to
// give that setter. MapLibre's setText puts its string in a text node, and
// setHTML parses its string as markup (src/ui/popup.ts). A popup's `text`,
// or a marker popup's, goes to setText, even when `html` is given as well;
// otherwise its `html`, or else its slot content, goes to setHTML. The slot
// content is the markup Hologram rendered, in which a value it rendered as
// text, such as `{@name}`, is escaped.
function popupContent(spec, content) {
  if (spec.text !== undefined && spec.text !== null) {
    return ["setText", String(spec.text)];
  }

  return ["setHTML", spec.html || content || ""];
}

function showPopupContent(popup, [setter, value]) {
  popup[setter](value);
}

// A popup cannot show both its `text` and its `html`. Showing the html would
// silently drop the choice of text, the one that keeps markup out of the
// page, so the text wins, and the application hears about the html it left
// out, once per popup. `popup` is the popup's part of `entity`'s spec: the
// spec of a HoloMap.Popup, the `popup` of a HoloMap.Marker's.
function warnTextOverHTML(entry, entity, popup) {
  if (!popup || popupContent(popup, null)[0] !== "setText" || !popup.html) {
    return;
  }

  const [what, props, shows] =
    entity.kind === "marker"
      ? ["marker", "popup_text and popup_html", "its popup shows"]
      : ["popup", "text and html", "it shows"];

  warnOnce(
    entry,
    `text-over-html:${entity.kind}:${entity.id}`,
    `the ${what} "${entity.id}" on the map "${entry.cid}" was given both ${props}, so ` +
      `${shows} the text and leaves the html out. Give it one of them.`,
  );
}

// --- controls --------------------------------------------------------------

function addControl(entry, key, entity) {
  const { control, position, deprecated, ...options } = entity.spec;

  if (control === "custom") {
    addCustomControl(entry, entity, position || "top-right");
    return;
  }

  const Constructor = CONTROL_CLASSES[control];

  if (!Constructor) {
    warn(`unknown control "${control}"`);
    return;
  }

  // Props a control still accepts but no longer hands to MapLibre, such as
  // HoloMap.Control.Geolocate's show_user_heading, which MapLibre GL JS 6 has
  // no option for. Their names come instead of their values.
  (deprecated || []).forEach((name) =>
    warnOnce(
      entry,
      `control:${control}:${name}`,
      `the ${control} control's ${name} prop is deprecated and does nothing on the map ` +
        `"${entry.cid}": MapLibre GL JS 6 has no such option. Remove it; a later release ` +
        `of HoloMap drops it.`,
    ),
  );

  const corner = position || "top-right";
  const controlInstance = new Constructor(controlOptions(entry, control, options));

  if (control === "geolocate") {
    keepGeolocationAnswers(controlInstance);
  }

  entry.map.addControl(controlInstance, corner);
  entity.object = controlInstance;
  placeControl(entry, entity, corner);
}

// HoloMap.Control.Fullscreen's container names by its id the element to make
// fullscreen, since a prop cannot carry an element. MapLibre takes the element
// itself, and warns about anything else, making the map's container
// fullscreen as it does without one (the constructor in
// src/ui/control/fullscreen_control.ts). An id no element on the page has is
// left out, with a warning of the runtime's that names it.
function controlOptions(entry, control, options) {
  if (control !== "fullscreen" || options.container === undefined) {
    return options;
  }

  const { container, ...rest } = options;
  const element = document.getElementById(container);

  if (element) {
    return { ...rest, container: element };
  }

  warnOnce(
    entry,
    `control:fullscreen:container:${container}`,
    `the fullscreen control of the map "${entry.cid}" names a container, and the page has ` +
      `no element with the id "${container}", so the control makes the map's own container ` +
      "fullscreen",
  );

  return rest;
}

// HoloMap.Control.Custom: the control its factory builds, added in its
// corner as a built-in one is (addControl and removeControl in
// src/ui/map.ts). MapLibre calls onAdd, keeps the control, and then places
// the element onAdd returned, which throws for one that is not an element:
// such a control is taken off again, and either failure is reported.
function addCustomControl(entry, entity, corner) {
  const built = buildCustom(entry, entity);

  if (!built) {
    return;
  }

  const proxy = controlProxy(entry, entity, built.object);

  try {
    entry.map.addControl(proxy, corner);
  } catch (error) {
    if (entry.map.hasControl(proxy)) {
      entry.map.removeControl(proxy);
      reportError(entry, `${describeCustom(entry, entity)} returned no element from onAdd()`, error);
    } else {
      reportError(entry, `${describeCustom(entry, entity)} threw in onAdd()`, error);
    }

    return;
  }

  // MapLibre refuses an object without onAdd or onRemove, and says so.
  if (!entry.map.hasControl(proxy)) {
    return;
  }

  entity.object = proxy;
  entity.custom = built;
  placeControl(entry, entity, corner);
}

// A custom control whose options alone changed, and which has update(),
// takes the new options in place. Says whether it did.
function updateCustomControl(entry, entity, previousSpec) {
  return (
    Boolean(entity.object) &&
    isCustomControl(entity) &&
    previousSpec.control === "custom" &&
    entity.spec.factory === previousSpec.factory &&
    updateCustom(entry, entity)
  );
}

// Takes a control off the map. A custom control's onRemove may leave its
// element in the corner, or throw before it takes it out; its component is
// gone, and so is the element.
function takeControlOff(entry, record) {
  const control = record.object;

  if (!control) {
    return;
  }

  record.object = null;
  entry.map.removeControl(control);

  if (record.custom && record.controlElement && record.controlElement.parentNode) {
    record.controlElement.remove();
  }

  record.custom = null;
}

// MapLibre GL JS 6.20.0 builds an event from its data with Object.entries
// (setEventData in src/util/evented.ts), which sees only the data's own
// fields, where 6.19.0 copied every enumerable field with for...in (extend in
// src/util/util.ts). A GeolocationPosition and a GeolocationPositionError
// hold their fields as accessors on their prototype, so in 6.20.0 the
// geolocate control's `geolocate`, `outofmaxbounds` and `error` events carry
// no coords, timestamp, code or message.
//
// The control hands what the browser answered to its _onSuccess and
// _onError, which fire those events, and trigger() hands the browser those
// two functions as the control holds them when it is called. Each is wrapped
// here to hold the answer while the events it fires are heard, for the
// listeners to read when the event carries nothing (see geolocationAnswer).
function keepGeolocationAnswers(control) {
  ["_onSuccess", "_onError"].forEach((name) => {
    const handle = control[name];

    if (typeof handle !== "function") {
      return;
    }

    control[name] = (answer) => {
      control.holoMapAnswer = answer;

      try {
        return handle(answer);
      } finally {
        control.holoMapAnswer = null;
      }
    };
  });
}

// HoloMap.API.trigger_geolocate/1: what a click on the geolocate control's
// button does (trigger in src/ui/control/geolocate_control.ts). The control
// is found by kind. A map with several triggers the first declared, with a
// warning, once per map, naming its corner, and a map with none warns.
//
// MapLibre sets the control up once the browser has said whether it
// supports geolocation, asynchronously, and trigger() does nothing until
// then, returning false. The trigger is tried again on each animation frame,
// as a boot waits for its container, for about a second.
function triggerGeolocate(entry, attempt = 1) {
  const controls = Array.from(entry.entities.values())
    .filter((entity) => entity.kind === "control" && entity.spec.control === "geolocate")
    .filter((entity) => entity.object && typeof entity.object.trigger === "function")
    .sort((a, b) => a.index - b.index);

  if (controls.length === 0) {
    warn(
      `the map "${entry.cid}" has no HoloMap.Control.Geolocate, so ` +
        "HoloMap.API.trigger_geolocate/1 did nothing",
    );
    return;
  }

  const [first] = controls;
  const corner = first.spec.position || "top-right";

  if (controls.length > 1) {
    warnOnce(
      entry,
      "trigger_geolocate:several",
      `the map "${entry.cid}" has ${controls.length} geolocate controls, and ` +
        `HoloMap.API.trigger_geolocate/1 triggers the first declared, in the ${corner} corner`,
    );
  }

  if (first.object.trigger() !== false) {
    return;
  }

  if (attempt < BOOT_ATTEMPTS) {
    requestAnimationFrame(() => {
      if (!entry.disposed) {
        triggerGeolocate(entry, attempt + 1);
      }
    });
    return;
  }

  warn(
    `the geolocate control of the map "${entry.cid}" in the ${corner} corner was not set up ` +
      `within ${attempt} frames, so HoloMap.API.trigger_geolocate/1 did nothing`,
  );
}

// MapLibre adds a control at the end of its corner away from the map's edge:
// last in a top corner, first in a bottom one. A control that reaches the map
// after others declared below it in the template, because it was rendered
// conditionally or an update replaced it, is moved back next to the nearest of
// them, so the corner keeps the declared order. Moving its element, rather
// than removing and adding the controls after it, leaves their state alone: a
// geolocate control that is following the user goes on following.
function placeControl(entry, entity, corner) {
  const cornerElement = entry.container.querySelector(`.maplibregl-ctrl-${corner}`);

  if (!cornerElement) {
    return;
  }

  const bottom = corner.startsWith("bottom");
  entity.controlElement = bottom ? cornerElement.firstElementChild : cornerElement.lastElementChild;

  const [next] = Array.from(entry.entities.values())
    .filter(
      (other) =>
        other.kind === "control" &&
        other.index > entity.index &&
        other.controlElement &&
        other.controlElement.parentNode === cornerElement,
    )
    .sort((a, b) => a.index - b.index);

  if (next) {
    // Declared order runs away from the edge: down a top corner, up a bottom
    // one.
    const reference = bottom ? next.controlElement.nextSibling : next.controlElement;
    cornerElement.insertBefore(entity.controlElement, reference);
  }
}

// --- events ----------------------------------------------------------------

function bindMapEvents(entry) {
  unbindEvents(entry, "__map__");

  Object.entries(entry.mapEvents || {}).forEach(([name, handler]) => {
    // This listener is added when the map boots, so MapLibre runs it before
    // the listener of any popup that closes on the same click.
    const limit = rateLimited(handler, (payload) =>
      name === "click"
        ? dispatchAfterClick(entry, handler, payload)
        : dispatch(entry, handler, payload),
    );

    const listener = (event) => {
      // A camera move the runtime made: a jump it marked, or a move MapLibre
      // made while the runtime set the map's options (see applyLiveOptions).
      if ((event && event.holoMapReconciled) || (entry.settingOptions && name !== "error")) {
        return;
      }

      if (reportedByMarker(event)) {
        return;
      }

      // Mercator on the way to a globe, and a style's own projection while
      // the style is built (see applyProjection).
      if (name === "projectiontransition") {
        if (entry.replacingProjection) {
          return;
        }

        // To the handler the map has by the time the style has loaded.
        if (!entry.styleLoaded) {
          entry.heldProjection = () =>
            dispatch(entry, (entry.mapEvents || {})[name], mapEventPayload(entry, name, event));
          return;
        }
      }

      limit.deliver(mapEventPayload(entry, name, event));
    };
    entry.map.on(name, listener);
    entry.listeners.push({ key: "__map__", name, layer: null, listener, cancel: limit.cancel });
  });
}

function bindEvents(entry, key) {
  const entity = entry.entities.get(key);

  if (!entity) {
    return;
  }

  unbindEvents(entry, key);

  // MapLibre looks a layer listener's layer up by id when an event comes, so
  // the listeners of a layer whose id the style uses would hear the style's
  // layer. They are bound again once a style leaves the id free.
  if (entity.yielded) {
    return;
  }

  const events = entity.events || {};

  if (entity.kind === "layer") {
    const { [EXPAND_CLUSTER]: expandsClusters, ...handlers } = events;

    Object.entries(handlers).forEach(([name, handler]) => {
      // MapLibre runs the map's `click` listeners in the order they were
      // added, and a popup that opened after this layer's listener closes
      // after it: a click would select a feature before the popup's
      // `on_close` cleared the selection.
      const limit = rateLimited(handler, (payload) =>
        name === "click"
          ? dispatchAfterClick(entry, handler, payload)
          : dispatch(entry, handler, payload),
      );

      const listener = (event) => {
        if (reportedByMarker(event)) {
          return;
        }

        // Read now: MapLibre takes the features off the event once the
        // listener returns.
        limit.deliver(layerPayload(entry, entity.id, event));
      };

      entry.map.on(name, entity.id, listener);
      entry.listeners.push({ key, name, layer: entity.id, listener, cancel: limit.cancel });
    });

    // After the layer's own `click` listener, so on_click is dispatched first.
    if (expandsClusters === true) {
      bindClusterExpansion(entry, key, entity);
    }

    return;
  }

  if (entity.kind === "popup" && entity.object) {
    Object.entries(events).forEach(([name, handler]) => {
      const limit = rateLimited(handler, (payload) => dispatch(entry, handler, payload));
      const listener = () => limit.deliver({});
      entity.object.on(name, listener);
      entry.listeners.push({ key, name, emitter: entity.object, listener, cancel: limit.cancel });
    });

    return;
  }

  // The geolocate and fullscreen controls are evented; the others are not.
  // A control a prop change replaced is bound again (see updateEntity).
  if (entity.kind === "control" && entity.object && typeof entity.object.on === "function") {
    const control = entity.object;

    Object.entries(events).forEach(([name, handler]) => {
      const limit = rateLimited(handler, (payload) => dispatch(entry, handler, payload));
      const listener = (event) => limit.deliver(controlPayload(control, name, event));
      control.on(name, listener);
      entry.listeners.push({ key, name, emitter: control, listener, cancel: limit.cancel });
    });

    return;
  }

  if (entity.kind === "marker" && entity.object) {
    Object.entries(events).forEach(([name, handler]) => {
      const element = entity.object.getElement();

      if (name === "dragend" || name === "drag" || name === "dragstart") {
        const limit = rateLimited(handler, (payload) => dispatch(entry, handler, payload));
        const listener = () => limit.deliver({ lng_lat: toLngLat(entity.object.getLngLat()) });
        entity.object.on(name, listener);
        entry.listeners.push({ key, name, emitter: entity.object, listener, cancel: limit.cancel });
        return;
      }

      const limit = rateLimited(handler, (payload) => dispatchAfterClick(entry, handler, payload));

      const listener = (event) => {
        // Marked, not stopped. MapLibre makes the map's own `click` from this
        // DOM event once it bubbles up to the canvas container, and opens the
        // marker's popup and closes `close_on_click` popups from that map
        // event. The mark keeps the map's and the layers' handlers from
        // reporting this click a second time.
        event.holoMapMarker = true;

        limit.deliver({ lng_lat: toLngLat(entity.object.getLngLat()) });
      };

      element.addEventListener(name, listener);
      entry.listeners.push({ key, name, element, listener, cancel: limit.cancel });
    });
  }
}

// expand_cluster_on_click: a click on a cluster the layer draws eases the
// camera to the cluster, at the zoom where it breaks apart, with no round trip
// to Elixir. A click on a feature that is not a cluster, one with no
// `cluster_id`, does nothing more. Like the layer's on_click, the expansion
// waits for the click to finish propagating, and its timer is set after
// on_click's, so on_click is dispatched first; the camera starts to move once
// the source's worker has answered (see expandCluster).
function bindClusterExpansion(entry, key, entity) {
  const listener = (event) => {
    if (reportedByMarker(event)) {
      return;
    }

    // Read now: MapLibre takes the features off the event once the listener
    // returns.
    const cluster = clickedCluster(entity, event);

    if (cluster) {
      setTimeout(() => {
        if (!entry.disposed) {
          expandCluster(entry, cluster.source, cluster.clusterId, { center: cluster.center });
        }
      }, 0);
    }
  };

  entry.map.on("click", entity.id, listener);
  entry.listeners.push({ key, name: "click", layer: entity.id, listener });
}

// The cluster a layer click landed on, if the top feature under the pointer
// is one: its id, its source, and its point, or where the click was for a
// feature with no point.
function clickedCluster(entity, event) {
  const [feature] = event.features || [];
  const clusterId = feature && feature.properties ? feature.properties.cluster_id : undefined;

  if (!Number.isInteger(clusterId)) {
    return null;
  }

  const { geometry } = feature;
  const center =
    geometry && geometry.type === "Point" ? [...geometry.coordinates] : toLngLat(event.lngLat);

  return { clusterId, source: feature.source || entity.spec.source, center };
}

// Eases the camera to the zoom at which a cluster of the GeoJSON source
// `sourceId` breaks apart, as its getClusterExpansionZoom answers, with
// `options`, such as the cluster's `center`, for the rest of the move. The
// answer comes from the source's worker, so the camera moves once it arrives,
// unless the map has gone by then. The move is the user's, as far as the
// map's move events go. A source the map lacks, one that finds no expansion
// zoom (MapLibre answers null for a source that is not clustered) and one
// that refuses the question are warned about, and the camera stays put.
function expandCluster(entry, sourceId, clusterId, options = {}) {
  const cluster = `cluster ${clusterId} of the source "${sourceId}"`;
  const source = entry.map.getSource(sourceId);

  if (!source || typeof source.getClusterExpansionZoom !== "function") {
    warn(`the map "${entry.cid}" has no GeoJSON source to expand the ${cluster} of`);
    return;
  }

  source.getClusterExpansionZoom(clusterId).then(
    (zoom) => {
      if (entry.disposed) {
        return;
      }

      if (!Number.isFinite(zoom)) {
        warn(
          `the map "${entry.cid}" found no expansion zoom for the ${cluster}, which may not ` +
            "be clustered, so the camera stays put",
        );
        return;
      }

      const [camera] = withEasing("easeTo", [options]);
      entry.map.easeTo({ ...camera, zoom });
    },
    (error) => {
      if (!entry.disposed) {
        const { message } = errorPayload({ error });
        warn(`the map "${entry.cid}" could not expand the ${cluster}: ${message}`);
      }
    },
  );
}

// A handler can carry a rate limit, in milliseconds (see HoloMap.Event), and
// `send` dispatches it, after the runtime's own filters have let an event
// through. Returns `deliver`, which takes each event's payload, read when the
// event came, and `cancel`, which drops what a limit holds, for a listener
// taken off.
//
// With `throttle`, the first event goes at once and opens an interval. The
// events that come during it are held, the latest replacing the one before,
// and the one held when it ends goes then and opens the next interval. So at
// most one action goes per interval, and the last event always goes, at most
// one interval late. With `debounce`, each event replaces the one held and
// restarts the wait, and the one held goes once the wait ends with no new
// event. A limit of 0, or none, sends every event at once.
function rateLimited(handler, send) {
  const throttle = millisecondsOf(handler.throttle);
  const debounce = millisecondsOf(handler.debounce);
  let timer = null;
  let held = null;

  const cancel = () => {
    clearTimeout(timer);
    timer = null;
    held = null;
  };

  if (throttle > 0) {
    const endInterval = () => {
      timer = null;

      if (held) {
        const { payload } = held;
        held = null;
        send(payload);
        timer = setTimeout(endInterval, throttle);
      }
    };

    const deliver = (payload) => {
      if (timer === null) {
        send(payload);
        timer = setTimeout(endInterval, throttle);
      } else {
        held = { payload };
      }
    };

    return { deliver, cancel };
  }

  if (debounce > 0) {
    const deliver = (payload) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        send(payload);
      }, debounce);
    };

    return { deliver, cancel };
  }

  return { deliver: send, cancel };
}

function millisecondsOf(value) {
  return Number.isInteger(value) && value > 0 ? value : 0;
}

// Reports a click on a marker, a layer or the map once the click has finished
// propagating, so after the `on_close` of any popup it closed. Hologram runs
// actions in the order they are dispatched, and a popup that clears the
// selection on close would otherwise undo the selection this click makes. A
// microtask is not late enough: the browser runs microtasks between the
// listeners of a user's click. A timer is a task of its own, and runs after
// the whole dispatch.
function dispatchAfterClick(entry, handler, payload) {
  setTimeout(() => dispatch(entry, handler, payload), 0);
}

// Whether a map or layer event comes from a DOM event that a marker's own
// handler has already reported.
function reportedByMarker(event) {
  return Boolean(event && event.originalEvent && event.originalEvent.holoMapMarker);
}

function unbindEvents(entry, key) {
  const kept = [];

  entry.listeners.forEach((record) => {
    if (record.key !== key) {
      kept.push(record);
      return;
    }

    if (record.cancel) {
      record.cancel();
    }

    if (record.element) {
      record.element.removeEventListener(record.name, record.listener);
    } else if (record.emitter) {
      record.emitter.off(record.name, record.listener);
    } else if (record.layer) {
      entry.map.off(record.name, record.layer, record.listener);
    } else {
      entry.map.off(record.name, record.listener);
    }
  });

  entry.listeners = kept;
}

function dispatch(entry, handler, payload) {
  if (!handler || !handler.action) {
    return;
  }

  // The decisive guard against an event outliving its map.
  //
  // Hologram replaces the whole DOM on navigation, and MapLibre keeps emitting
  // for a beat afterwards — a detaching container alone produces a `moveend`.
  // Dispatching that reaches the action handler of whichever page is mounted
  // *now*, which raises FunctionClauseError on a page that never asked for it.
  // Nothing downstream can tell such an event apart from a real one, so it is
  // stopped here. A container the next page's morph patched into one of its
  // own elements is still in the document, under another id, and the map is
  // as stale as one whose container went (see isStale). Until the liveness
  // observer disposes of it, MapLibre goes on firing for it: in a browser, a
  // navigation away from a page with on_source_data reported the page's
  // GeoJSON source in the moment between the patch and the disposal.
  if (entry.disposed || !entry.container || isStale(entry)) {
    return;
  }

  sendAction(handler, payload);
}

// Dispatches `handler`'s action with `payload` over its params. Returns
// whether Hologram was there to take it.
function sendAction(handler, payload) {
  const hologram = window.Hologram;

  if (!hologram || typeof hologram.dispatchAction !== "function") {
    warn("Hologram.dispatchAction is unavailable — dropping map event");
    return false;
  }

  // Runtime data wins over static params: a caller who set `params: %{id: 1}`
  // still gets the real feature id when the event carries one.
  hologram.dispatchAction(handler.action, handler.target || "page", {
    ...(handler.params || {}),
    ...payload,
  });

  return true;
}

// The map events about data loading: a source's, or the style's (see
// dataPayload).
const DATA_EVENTS = new Set([
  "data",
  "dataloading",
  "dataabort",
  "sourcedata",
  "sourcedataloading",
  "sourcedataabort",
  "styledata",
]);

// The payload of the map's `name` event: the camera, and what the event
// adds. Each addition is a few plain values, read from the event: nothing
// MapLibre hangs on it, such as a source's specification, a tile or the
// browser's own event, crosses into Elixir.
function mapEventPayload(entry, name, event) {
  const payload = mapPayload(entry, event);

  if (name === "error") {
    payload.error = errorPayload(event);
  }

  if (name === "projectiontransition") {
    payload.projection = projectionType(entry);
  }

  if (DATA_EVENTS.has(name)) {
    Object.assign(payload, dataPayload(event));
  }

  if (name === "styleimagemissing") {
    payload.id = event && event.id != null ? String(event.id) : null;
  }

  if (name === "cooperativegestureprevented") {
    payload.gesture_type = (event && event.gestureType) || null;
  }

  if (name === "terrain") {
    payload.terrain = terrainPayload(event && event.terrain);
  }

  return payload;
}

// What a data event says: whether it is about the style or a source, and
// for a source, its id, whether it has no request left outstanding, and what
// changed: "metadata", "content", "visibility" or "idle", or nil for a tile
// that loaded (MapSourceDataEvent in src/ui/events.ts).
function dataPayload(event) {
  const dataType = (event && event.dataType) || null;

  if (dataType !== "source") {
    return { data_type: dataType };
  }

  return {
    data_type: dataType,
    source_id: typeof event.sourceId === "string" ? event.sourceId : null,
    is_source_loaded: Boolean(event.isSourceLoaded),
    source_data_type: event.sourceDataType || null,
  };
}

// The terrain setTerrain was given, as HoloMap.Terrain's props name it, or
// null for none. An exaggeration left out is MapLibre's default, 1.
function terrainPayload(terrain) {
  if (!terrain || typeof terrain.source !== "string") {
    return null;
  }

  const { exaggeration } = terrain;
  return { source: terrain.source, exaggeration: Number.isFinite(exaggeration) ? exaggeration : 1 };
}

function mapPayload(entry, event) {
  const center = entry.map.getCenter();
  const bounds = entry.map.getBounds();

  const payload = {
    center: [center.lng, center.lat],
    zoom: entry.map.getZoom(),
    bearing: entry.map.getBearing(),
    pitch: entry.map.getPitch(),
    bounds: [
      [bounds.getWest(), bounds.getSouth()],
      [bounds.getEast(), bounds.getNorth()],
    ],
  };

  if (event && event.lngLat) {
    payload.lng_lat = toLngLat(event.lngLat);
    payload.point = [event.point.x, event.point.y];
  }

  return payload;
}

// What an `error` event says failed. MapLibre hands over an Error, for a
// failed request one carrying the HTTP status and URL, and for a source's
// error the source id and possibly the tile. Error and tile objects cannot
// cross into Elixir, so only those plain values are carried over.
function errorPayload(event) {
  const error = event && event.error;
  const message = error && typeof error === "object" ? error.message : error;
  const payload = { message: message === undefined || message === null ? "" : String(message) };

  if (error && typeof error.status === "number") {
    payload.status = error.status;
  }

  if (error && typeof error.url === "string") {
    payload.url = error.url;
  }

  if (event && typeof event.sourceId === "string") {
    payload.source_id = event.sourceId;
  }

  return payload;
}

function layerPayload(entry, layerKey, event) {
  return {
    layer: layerKey,
    lng_lat: toLngLat(event.lngLat),
    point: [event.point.x, event.point.y],
    features: (event.features || []).map((feature) => serializeFeature(feature)),
  };
}

// The payload of a control's `name` event. The geolocate control's position
// events carry the GeolocationPosition, as `coords` and `timestamp`, and its
// `error` the GeolocationPositionError's `code` and `message`. Its other
// events, and the fullscreen control's, carry nothing.
function controlPayload(control, name, event) {
  switch (name) {
    case "geolocate":
    case "outofmaxbounds":
      return positionPayload(geolocationAnswer(control, event, "coords"));
    case "error": {
      const { code, message } = geolocationAnswer(control, event, "code");
      return { code: finiteOrNull(code), message: message == null ? "" : String(message) };
    }
    default:
      return {};
  }
}

// What the browser answered, read from the event when MapLibre built it
// with the answer's fields, and otherwise from the answer the control was
// handed (see keepGeolocationAnswers).
function geolocationAnswer(control, event, field) {
  if (event && event[field] !== undefined) {
    return event;
  }

  return control.holoMapAnswer || event || {};
}

// A GeolocationPosition as plain data. Its fields are accessors, which
// neither JSON nor Hologram's interop reads, so each is read here, and a
// value the device could not give, such as `heading` when standing still, is
// null.
function positionPayload(position) {
  const coords = position.coords || {};

  return {
    coords: {
      longitude: finiteOrNull(coords.longitude),
      latitude: finiteOrNull(coords.latitude),
      accuracy: finiteOrNull(coords.accuracy),
      altitude: finiteOrNull(coords.altitude),
      altitude_accuracy: finiteOrNull(coords.altitudeAccuracy),
      heading: finiteOrNull(coords.heading),
      speed: finiteOrNull(coords.speed),
    },
    timestamp: finiteOrNull(position.timestamp),
  };
}

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// MapLibre feature objects hold back-references to their source and tile,
// which cannot cross into Elixir. Only the parts a handler can act on are
// carried over. A request can leave the geometry out, which MapLibre then
// does not have to read from the tile.
function serializeFeature(feature, { geometry = true } = {}) {
  return {
    id: feature.id === undefined ? null : feature.id,
    source: feature.source || null,
    source_layer: feature.sourceLayer || null,
    properties: { ...(feature.properties || {}) },
    geometry: geometry ? feature.geometry || null : null,
  };
}

function toLngLat(lngLat) {
  return [lngLat.lng, lngLat.lat];
}

// --- plumbing --------------------------------------------------------------

// Runs `fn` now, or queues it until the style is ready when it is style-scoped
// work. `kind` is the definition kind the work belongs to; anything outside
// STYLE_SCOPED runs immediately.
function schedule(entry, kind, fn) {
  if (entry.styleReady || !STYLE_SCOPED.has(kind)) {
    runGuarded(entry, fn);
  } else {
    entry.pending.push(fn);
  }
}

// Runs the queued work in order while the style takes it. Work that changes
// the style ends the run, and the rest waits for the next `style.load`.
function flush(entry) {
  while (entry.styleReady && entry.pending.length > 0) {
    runGuarded(entry, entry.pending.shift());
  }
}

// Re-adds every style-scoped object this runtime owns, in declared order, after
// a style swap has wiped them from MapLibre. Adding a source, layer or sprite
// whose id the new style uses does nothing (see addSource, addLayer and
// addSprite).
function redeclareStyleScoped(entry) {
  styleScopedEntities(entry).forEach(([key]) => {
    runGuarded(entry, () => addEntity(entry, key));
  });
}

// The style-scoped entities in declared order, as [key, entity] pairs.
function styleScopedEntities(entry) {
  return Array.from(entry.entities.entries())
    .filter(([, entity]) => STYLE_SCOPED.has(entity.kind))
    .sort((a, b) => a[1].index - b[1].index);
}

// Decides, as a new style loads, which sources, layers and sprites of this
// runtime the style uses the ids of. Nothing on the map is this runtime's then: a new
// style starts without anything it owned, and before the first style it had
// added nothing. So anything answering to one of its ids is the style's. That
// is decided before anything is added: adding a source adds its layers.
//
// After a diff, the map holds this runtime's sources, layers and sprites next
// to the style's, so composeStyle decides it from the style MapLibre was
// given, and hands over the keys it `decided` the style took.
function leaveTakenIdsToStyle(entry, style, decided = null) {
  const entities = styleScopedEntities(entry);
  const taken = decided
    ? entities.filter(([key]) => decided.has(key))
    : entities.filter(([, entity]) => heldByStyle(entry, entity));
  const takenKeys = new Set(taken.map(([key]) => key));

  entities.forEach(([key, entity]) => {
    // A source, layer or sprite the style holds is the style's until the style
    // changes again: its component neither changes nor removes it (see
    // updateEntity and removeEntity) nor listens to it (see bindEvents), and
    // a source's layers stay off the map as well (see addLayer). On the
    // style's source they would draw the style's data, and a vector source
    // refuses them outright.
    entity.yielded = takenKeys.has(key);
  });

  warnTaken(entry, taken.map(([, entity]) => entity), style);
}

// Whether the map has a source, layer or sprite answering to `entity`'s id,
// asked while nothing of this runtime's can answer to it.
function heldByStyle(entry, entity) {
  return Boolean(
    (entity.kind === "layer" && entry.map.getLayer(entity.id)) ||
      (entity.kind === "source" && entry.map.getSource(entity.id)) ||
      (entity.kind === "sprite" && spriteOnMap(entry, entity.id)),
  );
}

// Warns, for each of `entities`, that the style uses its id, naming the
// layers of a source that stay off the map with it. Without the warning the
// component would quietly do nothing. A layer already on the map was added
// before its source's component rendered, and draws from the style's source.
function warnTaken(entry, entities, style) {
  entities.forEach((entity) => {
    const layers =
      entity.kind === "source"
        ? ownedLayersFor(entry, entity.id).filter((layer) => !entry.map.getLayer(layer.id))
        : [];
    const left = layers.length > 0 ? `, and its layers ${quoted(layers)} stay off the map` : "";

    warn(
      `the ${style} already defines a ${entity.kind} called "${entity.id}", so the ` +
        `component of that id has nothing to add${left}. Give it an id the style does not use.`,
    );
  });
}

// Whether `layer` draws from a source of this runtime that the style took over.
function sourceYielded(entry, layer) {
  const source = entry.entities.get(keyFor("source", layer.spec.source));
  return Boolean(source && source.yielded);
}

function quoted(entities) {
  return entities.map((entity) => `"${entity.id}"`).join(", ");
}

// One failing definition must not take the rest of the map with it. A bad
// paint expression should leave a console error and a map missing one layer,
// not a blank page.
function runGuarded(entry, fn) {
  try {
    fn();
  } catch (error) {
    console.error(`[HoloMap:${entry.cid}]`, error);
  }
}

function dispose(entry) {
  if (entry.disposed) {
    return;
  }

  entry.disposed = true;

  if (entry.observer) {
    entry.observer.disconnect();
  }

  // map.remove() drops the custom layers without onRemove, and leaves the
  // WebGL context gone, so their objects are told while it is there.
  if (entry.map) {
    releaseCustomLayers(entry);
  }

  // Markers and popups. map.remove() below takes the controls off, with
  // their onRemove: a custom control's own remove(), if it has one, is not
  // the runtime's to call.
  entry.entities.forEach((entity) => {
    if ((entity.kind === "marker" || entity.kind === "popup") && entity.object) {
      try {
        entity.object.remove();
      } catch (error) {
        // The map is going away regardless.
      }
    }
  });

  entry.entities.clear();

  // A request the map has not answered never will be. The page that made it
  // hears so while it is still there, as after destroy/1.
  Array.from(entry.requests).forEach((record) =>
    answerError(record, `the map "${entry.cid}" was destroyed before it answered`),
  );

  // Detaching has to go through map.off / removeEventListener. Emptying the
  // bookkeeping array only loses track of the listeners; it leaves them
  // attached and firing, which is how a torn-down map went on dispatching.
  detachAllListeners(entry);

  if (entry.map) {
    unwatchStyle(entry);
    entry.map.remove();
    entry.map = null;
  }

  if (registry.get(entry.cid) === entry) {
    registry.delete(entry.cid);
  }
}

// Points MapLibre at its own worker file.
//
// MapLibre starts its tile-parsing worker from `./maplibre-gl-worker.mjs`
// resolved against `import.meta.url`. That works when the library is loaded as
// its own module, but Hologram bundles it into a page bundle under
// `/hologram/`, so the resolved URL points at a file that is not there. The
// style is fetched, the map paints its background, and no tile is ever parsed.
// MapLibre reports the worker that failed to load through the map's `error`
// event, which is how `on_error` hears of it.
//
// Setting the URL explicitly is MapLibre's supported answer. It is global
// rather than per-map, so it is set once, before the first map is constructed.
// A map that names no URL gets the default; a URL the map names is used as it
// is, so an application that serves the worker its own way keeps control.
//
// A later map that asks for another URL still runs on the page's worker, so
// the runtime warns, once for each other URL, rather than drop it silently.
// --- settings for the whole page --------------------------------------------
//
// MapLibre keeps a few settings in its module, for every map its copy builds,
// and takes each before it builds the first map: the worker URL and the
// worker count before it starts its workers, which the first map does, and
// the Trusted Types policy before it creates a worker. prewarm() starts the
// workers early, and keeps them once the last map is gone, so it comes after
// those (setWorkerUrl, setWorkerCount, setMaxParallelImageRequests,
// setTrustedTypesPolicy and prewarm in src/index.ts, src/util/trusted_types.ts
// and src/util/global_worker_pool.ts).
//
// So the first map to boot on the page applies them, before MapLibre builds
// it, and a later map runs with the page's. One that asks for another value
// of a setting is warned about, once for each value. A map that leaves a
// setting out asks for nothing, except the worker URL, whose default is a URL
// of its own (see defaultWorkerUrl). The page's settings live in this module:
// a page bundle that brings another copy of the runtime brings another copy
// of MapLibre too, with settings of its own.

// Each setting by its key in the map definition, with the prop that sets it,
// which the warnings name, and how to apply it, in the order they are
// applied.
const PAGE_SETTINGS = [
  ["workerUrl", "worker_url", (value) => setWorkerUrl(value)],
  ["workerCount", "worker_count", (value) => setWorkerCount(value)],
  [
    "maxParallelImageRequests",
    "max_parallel_image_requests",
    (value) => setMaxParallelImageRequests(value),
  ],
  ["trustedTypesPolicy", "trusted_types_policy", (value, cid) => applyTrustedTypes(value, cid)],
  ["prewarm", "prewarm", (value) => value && prewarm()],
];

// The settings the page runs with, from the first map that booted, or null
// before one has.
let pageSettings = null;
const warnedPageSettings = new Set();

function configurePage(cid, spec) {
  const requested = Object.fromEntries(PAGE_SETTINGS.map(([key]) => [key, spec[key]]));
  requested.workerUrl = spec.workerUrl || defaultWorkerUrl();

  if (pageSettings === null) {
    pageSettings = requested;

    PAGE_SETTINGS.forEach(([key, , apply]) => {
      if (requested[key] !== undefined) {
        apply(requested[key], cid);
      }
    });

    return;
  }

  PAGE_SETTINGS.forEach(([key, prop]) => {
    const value = requested[key];
    const said = `${key}:${JSON.stringify(value)}`;

    if (value === undefined || sameValue(value, pageSettings[key]) || warnedPageSettings.has(said)) {
      return;
    }

    warnedPageSettings.add(said);
    warn(pageSettingWarning(cid, key, prop, value));
  });
}

function pageSettingWarning(cid, key, prop, value) {
  if (key === "workerUrl") {
    return (
      `the map "${cid}" asks for the worker URL "${value}", but MapLibre keeps one ` +
      `worker URL per page and this page uses "${pageSettings.workerUrl}", so the map runs on ` +
      `that worker. Give every map on the page the same worker_url.`
    );
  }

  return (
    `the map "${cid}" asks for ${prop} ${JSON.stringify(value)}, but MapLibre takes it once ` +
    "per page, before it builds the first map, and this page uses " +
    `${describePageSetting(pageSettings[key])}, so the map runs with that. Give every map on ` +
    `the page the same ${prop}.`
  );
}

function describePageSetting(value) {
  return value === undefined ? "MapLibre's default" : JSON.stringify(value);
}

// HoloMap.Map's trusted_types_policy names the Trusted Types policy MapLibre
// creates its trusted values with, which this runtime creates, under that
// name, for a page that enforces Trusted Types. MapLibre hands the policy two
// things (createTrustedHTML and createTrustedScriptURL in
// src/util/trusted_types.ts): a source's attribution, which it parses with a
// DOMParser and sanitizes before it shows it, so it passes as it is, and the
// URL it starts its workers from, which is the worker URL, or a blob: URL it
// made from the worker's code when the worker is on another origin
// (createWorker in src/util/web_worker.ts). The policy passes a URL of the
// page's own origin, which a blob: URL the page made has, and refuses any
// other, so MapLibre starts no worker from anywhere else.
//
// Each Hologram page bundle carries a copy of this runtime and of MapLibre,
// and a browser refuses a second policy of one name unless the page's
// trusted-types directive says 'allow-duplicates'. So the copies keep the
// policies they create on the window, by name, and a copy hands its MapLibre
// the one the page has.
//
// A browser without Trusted Types enforces nothing, and needs no policy. One
// that refuses the name, because the page's Content Security Policy does not
// allow it, is warned about, and MapLibre goes on without a policy, which
// such a page then blocks.
const TRUSTED_TYPES_POLICIES = Symbol.for("holo_map.trusted_types_policies");

function applyTrustedTypes(name, cid) {
  const factory = globalThis.trustedTypes;

  if (!factory || typeof factory.createPolicy !== "function") {
    return;
  }

  globalThis[TRUSTED_TYPES_POLICIES] ||= new Map();
  const policies = globalThis[TRUSTED_TYPES_POLICIES];

  if (policies.has(name)) {
    setTrustedTypesPolicy(policies.get(name));
    return;
  }

  let policy;

  try {
    policy = factory.createPolicy(name, {
      createHTML: (html) => html,
      createScriptURL: (url) => {
        if (pageOrigin(url) === pageOrigin(document.baseURI)) {
          return url;
        }

        throw new TypeError(
          `HoloMap's Trusted Types policy "${name}" refuses the script URL ${url}: it lets ` +
            "MapLibre start its workers only from the page's own origin",
        );
      },
    });
  } catch (error) {
    warn(
      `the map "${cid}" asks for the Trusted Types policy "${name}", which the browser refused ` +
        `to create (${error.message}), so MapLibre has none. List the name in the page's ` +
        "trusted-types directive.",
    );
    return;
  }

  policies.set(name, policy);
  setTrustedTypesPolicy(policy);
}

// The origin of `url`, resolved against the page: for a blob: URL, the origin
// of the page that made it. null for a URL with no origin, such as a data:
// URL, or one that does not parse.
function pageOrigin(url) {
  try {
    const { origin } = new URL(url, document.baseURI);
    return origin === "null" ? null : origin;
  } catch (error) {
    return null;
  }
}

// Where HoloMap.Map's documentation tells an application to serve the worker.
const DEFAULT_WORKER_PATH = "/assets/maplibre-gl-worker.mjs";

// The default worker URL carries the version of the MapLibre that is running
// as a `v` query parameter, as MapLibre's own default has since 6.13.0
// (defaultWorkerUrl in its src/util/web_worker.ts). Upgrading MapLibre changes
// the URL, so no cache can hand the new library the worker of the old one. The
// version comes from the library that loaded, which an application upgrades,
// so it cannot fall behind it as a version written down here would.
function defaultWorkerUrl() {
  return `${DEFAULT_WORKER_PATH}?v=${encodeURIComponent(getVersion())}`;
}

// A map's container is stale once it has left the document — or once Hologram
// has morphed it into a *different* map's container.
//
// The second case is the one that is easy to miss. Navigating between two
// pages that each hold a map patches the outgoing `<div id="hm--basic">` into
// `<div id="hm--cities">` in place: the node never leaves the document, so
// `isConnected` stays true and a liveness check built on it alone would let
// the old MapLibre instance live forever. Its canvas is a JS-managed child, so
// Hologram faithfully preserves it, and the new map is constructed alongside
// it — one leaked WebGL context per navigation, against a browser limit of
// roughly sixteen.
function isStale(entry) {
  return !entry.container.isConnected || entry.container.id !== containerId(entry.cid);
}

function detachAllListeners(entry) {
  entry.listeners.forEach((record) => {
    if (record.cancel) {
      record.cancel();
    }

    try {
      if (record.element) {
        record.element.removeEventListener(record.name, record.listener);
      } else if (record.emitter) {
        record.emitter.off(record.name, record.listener);
      } else if (record.layer) {
        entry.map.off(record.name, record.layer, record.listener);
      } else {
        entry.map.off(record.name, record.listener);
      }
    } catch (error) {
      // The map is being torn down; a listener that cannot be detached is
      // going away with it.
    }
  });

  entry.listeners = [];
}

function clearOrphanedCanvas(container) {
  container.querySelectorAll(".maplibregl-canvas-container, .maplibregl-control-container")
    .forEach((node) => node.remove());
}

function containerId(cid) {
  return `hm--${cid}`;
}

function defsId(cid) {
  return `hm--${cid}--defs`;
}

function parseJSON(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    console.error("[HoloMap] malformed specification attribute", raw, error);
    return fallback;
  }
}

function sameValue(a, b) {
  if (a === b) {
    return true;
  }

  if (a === undefined || b === undefined || a === null || b === null) {
    return false;
  }

  if (typeof a !== "object" || typeof b !== "object") {
    return false;
  }

  return JSON.stringify(a) === JSON.stringify(b);
}

function warn(message) {
  console.warn(`[HoloMap] ${message}`);
}

// Warns about `key` the first time this map runs into it. A definition that
// renders again, or a control an update replaces, says nothing new.
function warnOnce(entry, key, message) {
  if (!entry.warned.has(key)) {
    entry.warned.add(key);
    warn(message);
  }
}

// The global API, the registry with it, as soon as the runtime loads: a
// page's own script may have made window.HoloMap already, to queue its
// registrations, and code that finds it there looks for the rest. The page
// may have queued registrations before this copy loaded. Last in the module,
// so everything they reach is defined.
publishGlobalAPI();
