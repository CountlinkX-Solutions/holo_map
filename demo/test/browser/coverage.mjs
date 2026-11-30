// Covers the components that unit tests cannot reach.
//
// A unit test asserts that `min_zoom` becomes `"minzoom"` — the key this
// library chose. Nothing there proves MapLibre *accepts* that key. Only a
// browser does, so every source and layer type gets exercised against a real
// map here, against data published by MapLibre's own documentation.

import { chromium } from "playwright";

const BASE = process.env.HOLO_MAP_DEMO_URL || "http://localhost:4000";
const results = [];
let failures = 0;

function record(name, ok, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

const errors = [];
page.on("pageerror", (e) => errors.push(e.message.split(String.fromCharCode(10))[0]));
page.on("console", (m) => {
  const t = m.text();
  if (m.type() === "error" && !t.includes("GL Driver") && !t.includes("Failed to load resource"))
    errors.push("console: " + t.slice(0, 160));
});

async function open(route, cid) {
  await page.goto(BASE + route, { waitUntil: "domcontentloaded" });
  await page.waitForFunction((c) => window.HoloMap?.map?.(c), cid, { timeout: 25000 });
  // Wait for the style to parse, which is when sources and layers land.
  await page.waitForFunction((c) => window.HoloMap.map(c).isStyleLoaded(), cid, { timeout: 30000 })
    .catch(() => {});
  await page.waitForTimeout(2500);
}

const inspect = (cid, fn) => page.evaluate(({ cid, body }) => {
  const map = window.HoloMap.map(cid);
  return new Function("map", body)(map);
}, { cid, body: `return (${fn})(map);` });

// The colour MapLibre drew at a coordinate, read from the canvas in the same
// task as the frame it drew, while WebGL still holds it.
const pixelAt = (cid, lngLat) => page.evaluate(({ cid, lngLat }) => new Promise((resolve) => {
  const map = window.HoloMap.map(cid);
  map.once("render", () => {
    const canvas = map.getCanvas();
    const ratio = canvas.width / canvas.clientWidth;
    const point = map.project(lngLat);
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext("2d");
    context.drawImage(canvas, 0, 0);
    const [red, green, blue] =
      context.getImageData(Math.round(point.x * ratio), Math.round(point.y * ratio), 1, 1).data;
    resolve([red, green, blue]);
  });
  map.triggerRepaint();
}), { cid, lngLat });

const near = (colour, [red, green, blue]) =>
  Math.abs(colour[0] - red) < 30 && Math.abs(colour[1] - green) < 30 && Math.abs(colour[2] - blue) < 30;

// The most two colours differ by in any one channel.
const apart = (one, other) => Math.max(...one.map((value, at) => Math.abs(value - other[at])));

let colour;

// --- vector source, fill and line layers, attribution control ---------------
await open("/vector", "vector");
let r = await inspect("vector", (map) => ({
  source: map.getSource("demo")?.type ?? null,
  fill: map.getLayer("demo-fill")?.type ?? null,
  line: map.getLayer("demo-outline")?.type ?? null,
  sourceLayer: map.getStyle().layers.find((l) => l.id === "demo-fill")?.["source-layer"] ?? null,
  lineCap: map.getLayoutProperty("demo-outline", "line-cap"),
  encoding: map.getStyle().sources.demo?.encoding ?? null,
}));
record("vector: HoloMap.Source.Vector reached MapLibre", r.source === "vector", String(r.source));
record("vector: HoloMap.Layer.Fill reached MapLibre", r.fill === "fill", String(r.fill));
record("vector: HoloMap.Layer.Line reached MapLibre", r.line === "line", String(r.line));
record("vector: source_layer arrived as \"source-layer\"", r.sourceLayer === "countries", String(r.sourceLayer));
record("vector: layout props dasherized (line_cap)", r.lineCap === "round", String(r.lineCap));
record("vector: the source's encoding reached MapLibre", r.encoding === "mvt", String(r.encoding));
record("vector: HoloMap.Control.Attribution attached",
  (await page.locator(".maplibregl-ctrl-attrib").count()) > 0);
record("vector: exactly one attribution control, not two",
  (await page.locator(".maplibregl-ctrl-attrib").count()) === 1);

// GlobeControl is new in MapLibre 6 and takes no options of its own.
//
// Its button swaps class between `maplibregl-ctrl-globe` and
// `-globe-enabled` as the projection changes, so it is addressed by a
// substring rather than by either exact class.
const globeButton = page.locator("button[class*=maplibregl-ctrl-globe]");

record("vector: HoloMap.Control.Globe attached", (await globeButton.count()) === 1);

await globeButton.click();
await page.waitForTimeout(2500);
record("vector: the globe button switched the projection to a globe",
  (await inspect("vector", (map) => map.getProjection?.()?.type ?? "mercator")) === "globe");

await globeButton.click();
await page.waitForTimeout(2000);
record("vector: and switched it back to mercator",
  (await inspect("vector", (map) => map.getProjection?.()?.type ?? "mercator")) === "mercator");

// Asserting that the filter *reached* the layer is not enough: a filter naming
// a property the tiles do not carry reaches the layer perfectly and hides
// every feature. The count is what proves it filtered rather than emptied.
const drawn = () => inspect("vector", (map) => map.queryRenderedFeatures({ layers: ["demo-fill"] }).length);

const unfiltered = await drawn();
record("vector: the fill layer draws features to begin with", unfiltered > 20, `${unfiltered} drawn`);

await page.getByRole("button", { name: "Filter to Europe" }).click();
await page.waitForTimeout(1500);
const filtered = await drawn();
record("vector: filter change reached the live layer",
  JSON.stringify(await inspect("vector", (map) => map.getFilter("demo-fill"))) ===
    JSON.stringify(["==", ["get", "CONTINENT"], "Europe"]));
record("vector: the filter narrowed the map instead of emptying it",
  filtered > 0 && filtered < unfiltered, `${filtered} of ${unfiltered} drawn`);

await page.getByRole("button", { name: "Show all countries" }).click();
await page.waitForTimeout(1200);

// The imperative API duplicates what props already do, so it needs its own
// coverage: a wrong MapLibre method name is a silent no-op otherwise.
await page.getByRole("button", { name: "Flash amber (imperative)" }).click();
await page.waitForTimeout(700);
record("vector: HoloMap.API.set_paint_property reached the layer",
  (await inspect("vector", (map) => map.getPaintProperty("demo-fill", "fill-color"))) === "#b45309");

await page.getByRole("button", { name: "Hide outline (imperative)" }).click();
await page.waitForTimeout(700);
record("vector: HoloMap.API.set_layout_property reached the layer",
  (await inspect("vector", (map) => map.getLayoutProperty("demo-outline", "visibility"))) === "none");

await page.getByRole("button", { name: "Filter to Asia (imperative)" }).click();
await page.waitForTimeout(1500);
record("vector: HoloMap.API.set_filter reached the layer",
  JSON.stringify(await inspect("vector", (map) => map.getFilter("demo-fill")))
    === JSON.stringify(["==", ["get", "CONTINENT"], "Asia"]));
const asian = await drawn();
record("vector: the imperative filter also narrowed rather than emptied",
  asian > 0 && asian < unfiltered, `${asian} drawn`);

// MapLibre diffs the new style against the map, which on its own would take
// off every source and layer the new style does not carry; the runtime
// carries the ones it owns into the new style.
await page.getByRole("button", { name: "Swap style (imperative)" }).click();
await page.waitForTimeout(5000);
record("vector: HoloMap.API.set_style replaced the style",
  (await inspect("vector", (map) => map.getStyle().layers.length)) > 3);
record("vector: the components' source and layers are on the map after the swap",
  await inspect("vector", (map) =>
    Boolean(map.getSource("demo") && map.getLayer("demo-fill") && map.getLayer("demo-outline"))));
// The incoming style carries layers of its own. If an id collided, the
// component would end up driving the style's layer instead of its own. The
// imperative amber set above is gone: the layer is back to its props.
record("vector: the layer is the component's, back to its props, not the new style's",
  (await inspect("vector", (map) => map.getPaintProperty("demo-fill", "fill-color"))) === "#334155",
  String(await inspect("vector", (map) => map.getPaintProperty("demo-fill", "fill-color"))).slice(0, 40));

// --- raster source, image source, raster layers -----------------------------
await open("/raster", "raster");
r = await inspect("raster", (map) => {
  const style = map.getStyle();
  return {
    osm: map.getSource("osm")?.type ?? null,
    radar: map.getSource("radar")?.type ?? null,
    osmLayer: map.getLayer("osm-layer")?.type ?? null,
    radarLayer: map.getLayer("radar-layer")?.type ?? null,
    tileSize: style.sources.osm.tileSize,
    radarUrl: style.sources.radar.url,
    coordinates: style.sources.radar.coordinates,
    opacity: map.getPaintProperty("radar-layer", "raster-opacity"),
  };
});
record("raster: HoloMap.Source.Raster reached MapLibre", r.osm === "raster", String(r.osm));
record("raster: tile_size arrived as \"tileSize\"", r.tileSize === 256, String(r.tileSize));
record("raster: HoloMap.Source.Image reached MapLibre", r.radar === "image", String(r.radar));
record("raster: image corners normalised to [lng, lat] pairs",
  Array.isArray(r.coordinates) && r.coordinates.length === 4 && r.coordinates[0].length === 2,
  JSON.stringify(r.coordinates?.[0]));
record("raster: two HoloMap.Layer.Raster reached MapLibre",
  r.osmLayer === "raster" && r.radarLayer === "raster");
record("raster: raster_opacity dasherized", r.opacity === 0.85, String(r.opacity));

const before = r.radarUrl;
await page.getByRole("button", { name: "Next radar frame" }).click();
await page.waitForTimeout(1200);
const after = await inspect("raster", (map) => map.getStyle().sources.radar.url);
record("raster: changing the image url updated the source in place", after !== before, after?.slice(-12));

await page.getByRole("button", { name: "Hide radar" }).click();
await page.waitForTimeout(800);
record("raster: visible={false} became layout visibility none",
  (await inspect("raster", (map) => map.getLayoutProperty("radar-layer", "visibility"))) === "none");

// --- heatmap layer, geolocate control ---------------------------------------
await open("/heatmap", "quakes");
r = await inspect("quakes", (map) => ({
  source: map.getSource("earthquakes")?.type ?? null,
  heat: map.getLayer("earthquakes-heat")?.type ?? null,
  points: map.getLayer("earthquakes-points")?.type ?? null,
  weight: map.getPaintProperty("earthquakes-heat", "heatmap-weight"),
  features: map.querySourceFeatures("earthquakes").length,
}));
record("heatmap: GeoJSON loaded from a URL", r.source === "geojson" && r.features > 0, `${r.features} features`);
record("heatmap: HoloMap.Layer.Heatmap reached MapLibre", r.heat === "heatmap", String(r.heat));
record("heatmap: companion circle layer reached MapLibre", r.points === "circle", String(r.points));
record("heatmap: heatmap_weight expression arrived intact", Array.isArray(r.weight));
record("heatmap: HoloMap.Control.Geolocate attached",
  (await page.locator(".maplibregl-ctrl-geolocate").count()) > 0);

// --- registered images, and the symbol layer that names one -----------------
await page.goto(BASE + "/markers", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.HoloMap?.map?.("symbols"), null, { timeout: 30000 });
await page.waitForTimeout(6000);

r = await inspect("symbols", (map) => ({
  sprite: map.getStyle().sprite ?? null,
  images: map.listImages(),
  hasOurs: map.hasImage("place-pin"),
  layer: map.getLayer("places-icons")?.type ?? null,
  rendered: map.queryRenderedFeatures({ layers: ["places-icons"] }).length,
  iconSize: map.getLayoutProperty("places-icons", "icon-size"),
  canvasFillsContainer: (() => {
    const c = document.getElementById("hm--symbols");
    return c.querySelector("canvas.maplibregl-canvas").clientWidth === c.clientWidth;
  })(),
}));
// The premise of the whole component: this style carries no sprite, so an icon
// name is resolvable only because HoloMap.Image registered one.
record("image: the style ships no sprite of its own", r.sprite === null, String(r.sprite));
record("image: HoloMap.Image registered the icon", r.hasOurs && r.images.includes("place-pin"),
  JSON.stringify(r.images));
record("image: the symbol layer resolved icon_image and drew", r.layer === "symbol" && r.rendered > 3,
  `${r.rendered} icons`);
record("image: icon_size arrived dasherized", r.iconSize === 0.5, String(r.iconSize));
record("image: the canvas fills its container", r.canvasFillsContainer);

await page.locator("#hm--symbols").scrollIntoViewIfNeeded();
await page.getByRole("button", { name: "Large icons" }).click();
await page.waitForTimeout(1200);
record("image: resizing the icons reached the live layer",
  (await inspect("symbols", (map) => map.getLayoutProperty("places-icons", "icon-size"))) === 0.9);

// --- raster-dem source, terrain, hillshade, sky ------------------------------
await open("/terrain", "relief");
await page.waitForFunction(() => window.HoloMap.map("user-relief"), null, { timeout: 30000 });
await page.waitForTimeout(4000);

record("terrain: the declared map and the user-controlled map both run",
  (await page.evaluate(() => window.HoloMap.cids().sort().join(","))) === "relief,user-relief");
r = await inspect("relief", (map) => ({
  dem: map.getSource("dem")?.type ?? null,
  encoding: map.getStyle().sources.dem.encoding,
  terrain: map.getTerrain(),
  hillshade: map.getLayer("relief-shade")?.type ?? null,
  sky: map.getSky(),
  pitch: map.getPitch(),
}));
record("terrain: HoloMap.Source.RasterDEM reached MapLibre", r.dem === "raster-dem", String(r.dem));
record("terrain: encoding passed through", r.encoding === "terrarium", String(r.encoding));
record("terrain: HoloMap.Terrain set the terrain", r.terrain !== null && r.terrain?.source === "dem",
  JSON.stringify(r.terrain));
record("terrain: exaggeration reached MapLibre", r.terrain?.exaggeration === 1.4, String(r.terrain?.exaggeration));
record("terrain: HoloMap.Layer.Hillshade reached MapLibre", r.hillshade === "hillshade", String(r.hillshade));
record("terrain: HoloMap.Sky set the sky", r.sky != null && r.sky["sky-color"] === "#199EF3",
  JSON.stringify(r.sky).slice(0, 60));

await page.getByRole("button", { name: "Hide sky" }).click();
await page.waitForTimeout(900);
record("terrain: removing the Sky component cleared it",
  (await inspect("relief", (map) => map.getSky())) == null);

await page.getByRole("button", { name: "Flat" }).click();
await page.waitForTimeout(900);
record("terrain: flattening the camera left the terrain in place",
  (await inspect("relief", (map) => map.getTerrain() !== null)));

await page.getByRole("button", { name: "Hide hillshade" }).click();
await page.waitForTimeout(900);
record("terrain: removing the Hillshade component removed the layer",
  (await inspect("relief", (map) => map.getLayer("relief-shade") ?? null)) === null);

// HoloMap.Control.Terrain is the opposite of HoloMap.Terrain: the map starts
// flat and the user decides. Its button swaps class the way the globe's does.
record("terrain: HoloMap.Control.Terrain starts flat",
  (await inspect("user-relief", (map) => map.getTerrain())) == null);

await page.locator("#hm--user-relief").scrollIntoViewIfNeeded();
await page.locator("button[class*=maplibregl-ctrl-terrain]").last().click();
await page.waitForTimeout(3000);
// Compared field by field: JSON.stringify preserves insertion order, and
// MapLibre returns the keys in its own.
const userTerrain = await inspect("user-relief", (map) => map.getTerrain());
record("terrain: the button turned terrain on with the declared exaggeration",
  userTerrain?.source === "dem" && userTerrain?.exaggeration === 1.5,
  JSON.stringify(userTerrain));

// --- fill-extrusion, over a basemap, and two maps on one page --------------
await page.goto(BASE + "/extrusion", { waitUntil: "domcontentloaded" });
await page.waitForFunction(
  () => window.HoloMap?.map?.("buildings") && window.HoloMap.map("blocks"),
  null,
  { timeout: 30000 },
);
await page.waitForTimeout(9000);

record("extrusion: two maps run side by side on one page",
  (await page.evaluate(() => window.HoloMap.cids().sort().join(","))) === "blocks,buildings");
record("extrusion: each map got its own canvas",
  (await page.evaluate(() => document.querySelectorAll("canvas.maplibregl-canvas").length)) === 2);

// The context MapLibre created, asked for again: getContext returns the same
// one. `antialias` is set on the buildings map only.
const antialiased = (cid) => inspect(cid, (map) =>
  map.getCanvas().getContext("webgl2").getContextAttributes().antialias);
record("extrusion: antialias gave the buildings map an antialiased context",
  (await antialiased("buildings")) === true, String(await antialiased("buildings")));
record("extrusion: the blocks map, without it, kept MapLibre's default",
  (await antialiased("blocks")) === false, String(await antialiased("blocks")));

r = await inspect("buildings", (map) => {
  const ids = map.getStyle().layers.map((l) => l.id);
  return {
    layer: map.getLayer("osm-buildings")?.type ?? null,
    rendered: map.queryRenderedFeatures({ layers: ["osm-buildings"] }).length,
    beforeLabels: ids.indexOf("osm-buildings") < ids.indexOf("waterway_line_label"),
    height: map.getPaintProperty("osm-buildings", "fill-extrusion-height"),
  };
});
record("extrusion: FillExtrusion on a source the style owns", r.layer === "fill-extrusion", String(r.layer));
record("extrusion: real OpenStreetMap buildings rendered", r.rendered > 100, `${r.rendered} buildings`);
record("extrusion: before_id placed the layer beneath the labels", r.beforeLabels);
record("extrusion: zoom-driven height expression arrived intact", Array.isArray(r.height));

r = await inspect("blocks", (map) => ({
  layer: map.getLayer("blocks-3d")?.type ?? null,
  raster: map.getLayer("osm-base")?.type ?? null,
  rendered: map.queryRenderedFeatures({ layers: ["blocks-3d"] }).length,
  gradient: map.getPaintProperty("blocks-3d", "fill-extrusion-vertical-gradient"),
  height: map.getPaintProperty("blocks-3d", "fill-extrusion-height"),
}));
record("extrusion: FillExtrusion on application-owned GeoJSON", r.layer === "fill-extrusion", String(r.layer));
record("extrusion: it sits over a raster basemap", r.raster === "raster", String(r.raster));
record("extrusion: the application's own polygons rendered", r.rendered > 10, `${r.rendered} blocks`);
record("extrusion: multi-word paint key dasherized correctly", r.gradient === true, String(r.gradient));
record("extrusion: height expression arrived intact",
  JSON.stringify(r.height) === JSON.stringify(["*", ["get", "height"], 1]), JSON.stringify(r.height));

await page.getByRole("button", { name: "×6" }).click();
await page.waitForTimeout(900);
record("extrusion: changing the multiplier reached the live layer",
  JSON.stringify(await inspect("blocks", (map) => map.getPaintProperty("blocks-3d", "fill-extrusion-height")))
    === JSON.stringify(["*", ["get", "height"], 6]));

// --- HoloMap.Light, shading the blocks ---------------------------------------
//
// A block near the map's centre: its walls stand where its base is projected.
const BLOCK = [-69.93185, 18.47225];
const lightOf = () => inspect("blocks", (map) => map.getLight());

await page.locator("#hm--blocks").scrollIntoViewIfNeeded();
await page.waitForTimeout(1500);
const unlit = await pixelAt("blocks", BLOCK);
r = await lightOf();
record("light: the blocks start under the style's light, which sets nothing",
  JSON.stringify(r) === "{}", JSON.stringify(r));

await page.getByRole("button", { name: "Warm light" }).click();
await page.waitForTimeout(1500);
const warm = await pixelAt("blocks", BLOCK);
r = await lightOf();
record("light: HoloMap.Light set its light with setLight",
  JSON.stringify(r) === JSON.stringify({ anchor: "map", position: [1.5, 135, 50], color: "#fbbf24", intensity: 0.8 }),
  JSON.stringify(r));
record("light: and the block's shading changed with it", apart(warm, unlit) > 30,
  JSON.stringify({ unlit, warm }));

await page.getByRole("button", { name: "Cool light" }).click();
await page.waitForTimeout(1500);
const cool = await pixelAt("blocks", BLOCK);
r = await lightOf();
record("light: a change to its props reached the live light",
  r.color === "#93c5fd" && r.intensity === 0.3 && r.anchor === "viewport", JSON.stringify(r));
record("light: and shaded the block again", apart(cool, warm) > 30, JSON.stringify({ warm, cool }));

await page.getByRole("button", { name: "Style's light" }).click();
await page.waitForTimeout(1500);
const reset = await pixelAt("blocks", BLOCK);
r = await lightOf();
record("light: removing the component returned the light to the style's, MapLibre's default",
  JSON.stringify(r) === JSON.stringify({ anchor: "viewport", position: [1.15, 210, 30], color: "#ffffff", intensity: 0.5 }),
  JSON.stringify(r));
record("light: and the block's shading to what it was", apart(reset, unlit) < 12,
  JSON.stringify({ unlit, reset }));

// --- background and colour relief, on a style with no layers -----------------
await open("/relief", "colour-relief");
r = await inspect("colour-relief", (map) => {
  const layers = map.getStyle().layers;
  const spec = (id) => layers.find((layer) => layer.id === id) || {};
  return {
    order: layers.map((layer) => layer.id),
    paper: map.getLayer("paper")?.type ?? null,
    paperSource: spec("paper").source ?? null,
    relief: map.getLayer("relief")?.type ?? null,
    reliefSource: spec("relief").source ?? null,
  };
});
record("relief: HoloMap.Layer.Background reached MapLibre, with no source",
  r.paper === "background" && r.paperSource === null, JSON.stringify(r));
record("relief: HoloMap.Layer.ColorRelief reached MapLibre on the DEM source",
  r.relief === "color-relief" && r.reliefSource === "dem", JSON.stringify(r));
record("relief: the background lies beneath the relief",
  JSON.stringify(r.order) === JSON.stringify(["paper", "relief"]), JSON.stringify(r.order));

// Innsbruck, on the valley floor at about 575 m: green on the terrain ramp,
// dark blue on the ice ramp.
const INNSBRUCK = [11.39, 47.27];
colour = await pixelAt("colour-relief", INNSBRUCK);
record("relief: the terrain ramp drew the valley green, over the paper",
  colour[1] > colour[0] + 30 && colour[1] > colour[2] + 30, JSON.stringify(colour));

await page.getByRole("button", { name: "Ice ramp" }).click();
await page.waitForTimeout(1500);
const ice = await pixelAt("colour-relief", INNSBRUCK);
record("relief: a new color_relief_color reached the live layer and drew it blue",
  ice[2] > ice[0] + 30 && ice[2] > ice[1] + 30
    && (await inspect("colour-relief", (map) => map.getPaintProperty("relief", "color-relief-color")[4])) === "#08306b",
  JSON.stringify(ice));

await page.getByRole("button", { name: "Hide relief" }).click();
await page.waitForTimeout(1500);
colour = await pixelAt("colour-relief", INNSBRUCK);
record("relief: with the relief hidden, the background drew the light paper",
  near(colour, [248, 250, 252]), JSON.stringify(colour));

await page.getByRole("button", { name: "Dark paper" }).click();
await page.waitForTimeout(1500);
colour = await pixelAt("colour-relief", INNSBRUCK);
record("relief: a new background_color reached the live layer and drew the dark paper",
  near(colour, [30, 41, 59])
    && (await inspect("colour-relief", (map) => map.getPaintProperty("paper", "background-color"))) === "#1e293b",
  JSON.stringify(colour));

// --- the camera page's two least obvious options -------------------------
await page.goto(BASE + "/camera", { waitUntil: "domcontentloaded" });
await page.waitForFunction(
  () => window.HoloMap?.map?.("camera") && window.HoloMap.map("stale"),
  null,
  { timeout: 30000 },
);
await page.waitForTimeout(5000);

const attitude = () => inspect("camera", (map) => ({
  bearing: Math.round(map.getBearing()), pitch: Math.round(map.getPitch()),
}));

// The tilt eases in and out over 900 ms. Its bearing, read on every frame of
// the move, should follow CSS's ease-in-out curve, from 0 to 45 degrees.
await inspect("camera", (map) => {
  window.easingSamples = [];
  const sample = () => window.easingSamples.push([performance.now(), map.getBearing()]);
  map.once("movestart", () => { window.easingStart = performance.now(); });
  map.on("move", sample);
  map.once("moveend", () => map.off("move", sample));
});

await page.getByRole("button", { name: "Tilt and rotate" }).click();
await page.waitForTimeout(2000);
r = await attitude();
record("camera: ease_to tilted and rotated the map", r.bearing === 45 && r.pitch === 60,
  JSON.stringify(r));

// cubic-bezier(0.42, 0, 0.58, 1), solved for the time by bisection.
const easeInOut = (x) => {
  const at = (s, a, b) => 3 * (1 - s) ** 2 * s * a + 3 * (1 - s) * s * s * b + s ** 3;
  let [low, high] = [0, 1];
  for (let step = 0; step < 60; step++) {
    const mid = (low + high) / 2;
    if (at(mid, 0.42, 0.58) < x) low = mid; else high = mid;
  }
  return at((low + high) / 2, 0, 1);
};
const curve = await page.evaluate(() => ({ start: window.easingStart, samples: window.easingSamples }));
const inside = curve.samples
  .map(([time, bearing]) => [(time - curve.start) / 900, bearing / 45])
  .filter(([t]) => t > 0.05 && t < 0.95);
const offCurve = Math.max(...inside.map(([t, p]) => Math.abs(p - easeInOut(t))));
const offLinear = Math.max(...inside.map(([t, p]) => Math.abs(p - t)));
record("camera: the :ease_in_out easing shaped the move as named",
  inside.length >= 5 && offCurve < 0.05 && offLinear > 0.1,
  `${inside.length} frames, off the curve by ${offCurve.toFixed(3)} at most, off linear by ${offLinear.toFixed(3)}`);

await page.getByRole("button", { name: "Ease north-up" }).click();
await page.waitForTimeout(2000);
r = await attitude();
record("camera: ease_to brought it back to north-up", r.bearing === 0 && r.pitch === 0,
  JSON.stringify(r));

// resize/1 is a no-op unless track_resize is off, which is the whole point of
// the second map: its canvas goes stale until the call is made.
const staleSizes = () => page.evaluate(() => {
  const c = document.getElementById("hm--stale");
  return { container: c.clientWidth, canvas: c.querySelector("canvas").clientWidth };
});

await page.locator("#hm--stale").scrollIntoViewIfNeeded();
const wide = await staleSizes();
await page.getByRole("button", { name: "Narrow the container" }).click();
await page.waitForTimeout(2000);
const narrowed = await staleSizes();
record("camera: with track_resize off the canvas goes stale",
  narrowed.container < wide.container && narrowed.canvas === wide.canvas,
  JSON.stringify(narrowed));

await page.getByRole("button", { name: "Resize" }).click();
await page.waitForTimeout(1500);
const resized = await staleSizes();
record("camera: HoloMap.API.resize brought the canvas back in line",
  resized.canvas === resized.container, JSON.stringify(resized));

// --- the camera methods, one step at a time ------------------------------
// Each button's action calls one HoloMap.API camera method; what MapLibre's
// camera holds once the move has ended says whether it reached MapLibre.
const cameraState = () => inspect("camera", (map) => ({
  center: map.getCenter().toArray(),
  zoom: map.getZoom(),
  bearing: map.getBearing(),
  pitch: map.getPitch(),
  roll: map.getRoll(),
  padding: map.getPadding(),
  moving: map.isMoving(),
}));
const close = (a, b, tolerance = 0.01) => Math.abs(a - b) < tolerance;
const pressAndSettle = async (name, ms = 1200) => {
  await page.getByRole("button", { name, exact: true }).click();
  await page.waitForTimeout(ms);
};

await page.locator("#hm--camera").scrollIntoViewIfNeeded();
let was = await cameraState();
await pressAndSettle("Zoom in a level");
let now = await cameraState();
record("camera: zoom_in zoomed in by one level", close(now.zoom, was.zoom + 1),
  `${was.zoom} -> ${now.zoom}`);

await pressAndSettle("Zoom out a level");
now = await cameraState();
record("camera: zoom_out zoomed back out by one level", close(now.zoom, was.zoom),
  `${was.zoom} -> ${now.zoom}`);

// The coordinate 200 pixels right of the centre is the centre once the pan
// has ended.
was = await cameraState();
const east = await inspect("camera", (map) => {
  const canvas = map.getCanvas();
  return map.unproject([canvas.clientWidth / 2 + 200, canvas.clientHeight / 2]).toArray();
});
await pressAndSettle("Pan east");
now = await cameraState();
record("camera: pan_by brought what lay 200 pixels east to the centre",
  close(now.center[0], east[0], 0.05) && close(now.center[1], east[1], 0.05),
  `${JSON.stringify(east)} -> ${JSON.stringify(now.center)}`);

await pressAndSettle("Rotate to 90°");
now = await cameraState();
record("camera: rotate_to turned the map east up", close(now.bearing, 90), String(now.bearing));

await pressAndSettle("Roll 20°");
now = await cameraState();
record("camera: ease_to's :roll rolled the camera", close(now.roll, 20) && close(now.pitch, 40),
  JSON.stringify({ roll: now.roll, pitch: now.pitch }));

await pressAndSettle("Reset north and level");
now = await cameraState();
record("camera: reset_north_pitch turned it north up and levelled it",
  close(now.bearing, 0) && close(now.pitch, 0) && close(now.roll, 0),
  JSON.stringify({ bearing: now.bearing, pitch: now.pitch, roll: now.roll }));

// A twelve-second flight stopped after a second: the camera stays where the stop
// left it, short of Sydney.
await page.getByRole("button", { name: "Fly to Sydney slowly", exact: true }).click();
await page.waitForTimeout(1000);
const flying = await cameraState();
await page.getByRole("button", { name: "Stop", exact: true }).click();
await page.waitForTimeout(500);
const stopped = await cameraState();
await page.waitForTimeout(1000);
const later = await cameraState();
record("camera: stop ended the flight where it was, short of its destination",
  flying.moving && !stopped.moving
    && close(later.center[0], stopped.center[0], 1e-6) && close(later.zoom, stopped.zoom, 1e-6)
    && !close(stopped.center[0], 151.21, 1),
  JSON.stringify({ flying: flying.moving, stopped: stopped.center, zoom: stopped.zoom }));

await pressAndSettle("Open a side panel", 800);
now = await cameraState();
record("camera: set_padding set the left padding and kept the others",
  now.padding.left === 320 && now.padding.top === 0, JSON.stringify(now.padding));

await pressAndSettle("Close the side panel", 800);
now = await cameraState();
record("camera: set_padding cleared it again", now.padding.left === 0, JSON.stringify(now.padding));

// absolute_padding: the fit replaces the map's padding with the one given,
// which the map keeps once the move has ended.
await pressAndSettle("Fit the Caribbean beside the panel", 2000);
now = await cameraState();
const caribbean = await inspect("camera", (map) => {
  const canvas = map.getCanvas();
  const corner = (lngLat) => map.project(lngLat);
  return { width: canvas.clientWidth, west: corner([-85, 10]).x, east: corner([-60, 27]).x };
});
record("camera: fit_bounds with absolute_padding kept the padding and fitted the box beside it",
  now.padding.left === 320 && now.padding.right === 20
    && caribbean.west >= 320 - 2 && caribbean.east <= caribbean.width - 20 + 2,
  JSON.stringify({ padding: now.padding, ...caribbean }));

// --- a sprite, glyphs and font faces -----------------------------------------
// Santo Domingo, whose icon is the sprite's red pin.
const SANTO_DOMINGO = [-69.93, 18.48];
const PIN_RED = [220, 38, 38];

await open("/resources", "resources");
r = await inspect("resources", (map) => ({
  sprite: map.getSprite(),
  icons: ["demo:pin", "demo:square", "demo:triangle"].map((id) => map.hasImage(id)),
  drawn: map.queryRenderedFeatures({ layers: ["landmarks"] }).length,
  glyphs: map.getGlyphs(),
  fontFaces: map.getFontFaces(),
}));
record("resources: HoloMap.Sprite added the demo's sprite, its URL resolved against the page",
  JSON.stringify(r.sprite) === JSON.stringify([{ id: "demo", url: BASE + "/assets/sprites/demo" }]),
  JSON.stringify(r.sprite));
record("resources: MapLibre loaded the sprite's three icons under its id",
  r.icons.every(Boolean), JSON.stringify(r.icons));
record("resources: the symbol layer placed every landmark", r.drawn === 4, `${r.drawn} drawn`);
colour = await pixelAt("resources", SANTO_DOMINGO);
record("resources: the icon \"demo:pin\" from the sprite drew its red at the landmark",
  near(colour, PIN_RED), JSON.stringify(colour));
record("resources: without glyphs or font faces the map has the style's, none",
  r.glyphs === null && r.fontFaces === null, JSON.stringify([r.glyphs, r.fontFaces]));

await page.getByRole("button", { name: "Remove the sprite" }).click();
await page.waitForTimeout(1500);
r = await inspect("resources", (map) => ({ sprite: map.getSprite(), pin: map.hasImage("demo:pin") }));
colour = await pixelAt("resources", SANTO_DOMINGO);
record("resources: removing the component took the sprite and its icons off the map",
  r.sprite.length === 0 && !r.pin && !near(colour, PIN_RED), JSON.stringify({ ...r, colour }));

await page.getByRole("button", { name: "Add the sprite" }).click();
await page.waitForTimeout(2500);
colour = await pixelAt("resources", SANTO_DOMINGO);
record("resources: rendering it again brought the icon back", near(colour, PIN_RED),
  JSON.stringify(colour));

await page.getByRole("button", { name: "OpenFreeMap glyphs" }).click();
await page.waitForTimeout(1500);
record("resources: the glyphs prop reached setGlyphs",
  (await inspect("resources", (map) => map.getGlyphs()))
    === "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf");

await page.getByRole("button", { name: "Add the font face" }).click();
await page.waitForTimeout(1500);
record("resources: the font_faces prop reached setFontFaces",
  JSON.stringify(await inspect("resources", (map) => map.getFontFaces()))
    === JSON.stringify({ "Noto Sans Regular": "/assets/fonts/geist.woff2" }));

await page.getByRole("button", { name: "Remove the font face" }).click();
await page.getByRole("button", { name: "Device fonts" }).click();
await page.waitForTimeout(1500);
r = await inspect("resources", (map) => ({
  glyphs: map.getGlyphs(), fontFaces: map.getFontFaces(),
  drawn: map.queryRenderedFeatures({ layers: ["landmarks"] }).length,
}));
record("resources: set back to nil, both went back to the style's, none",
  r.glyphs === null && r.fontFaces === null, JSON.stringify(r));
record("resources: and the labels still drew", r.drawn === 4, `${r.drawn} drawn`);

// --- feature state -----------------------------------------------------------
await open("/geojson", "cities");
const target = await page.evaluate(() => {
  const map = window.HoloMap.map("cities");
  // Santo Domingo, one of the features the page renders.
  const p = map.project([-69.93, 18.48]);
  const rect = document.getElementById("hm--cities").getBoundingClientRect();
  return { x: rect.left + p.x, y: rect.top + p.y };
});

await page.mouse.move(target.x - 30, target.y - 30);
await page.waitForTimeout(200);
await page.mouse.move(target.x, target.y);
await page.waitForTimeout(1500);

const hovered = await inspect("cities", (map) =>
  map.querySourceFeatures("cities").some(
    (f) => map.getFeatureState({ source: "cities", id: f.id })?.hover === true,
  ));

record("geojson: HoloMap.API.set_feature_state marked a hovered feature", hovered,
  hovered ? "" : "no feature carries hover state (pointer may not have crossed one)");

record("no uncaught errors across all pages", errors.length === 0, errors.slice(0, 3).join(" | "));

await browser.close();
console.log(results.join(String.fromCharCode(10)));
console.log(`${results.length - failures}/${results.length} checks passed`);
process.exit(failures ? 1 : 0);
