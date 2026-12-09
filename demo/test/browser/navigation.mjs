import { chromium } from "playwright";

// Regression test for: navigating away from a map page raised
// FunctionClauseError on the *destination* page, because the old map kept
// emitting `moveend` and dispatching :camera_moved at "page".
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

// Every WebGL context the document creates, so that a map left running after
// its page has gone shows up as a context nobody lost. MapLibre loses its
// context on purpose when a map is removed (remove() in src/ui/map.ts).
await context.addInitScript(() => {
  const contexts = (window.__holoMapGLContexts = []);
  const getContext = HTMLCanvasElement.prototype.getContext;

  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    const created = getContext.call(this, type, ...rest);

    if (created && /webgl/.test(type) && !contexts.includes(created)) {
      contexts.push(created);
    }

    return created;
  };
});

const page = await context.newPage();

const errors = [];
page.on("pageerror", (e) => errors.push(e.message.split("\n").find((l) => l.trim()) || e.message));
page.on("console", (m) => { const t = m.text(); if (m.type() === "error" && !t.includes("GL Driver")) errors.push("console: " + t.slice(0, 200)); });

const BASE = process.env.HOLO_MAP_DEMO_URL || "http://localhost:4000";
await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });

// Click through the nav the way a person does, several times, pausing long
// enough for tiles to start and for a camera event to be in flight.
const links = ["Basic", "GeoJSON", "Global state", "Projection", "Events", "Markers", "Controls", "Clustering", "Colour relief", "Camera", "JavaScript", "PMTiles", "Basic", "GeoJSON", "Index", "Basic", "Camera", "GeoJSON"];

for (const name of links) {
  await page.getByRole("link", { name, exact: true }).click();
  await page.waitForTimeout(1800);
}

// And the reported path specifically: interact with the basic map first, so a
// camera event is genuinely pending when the navigation happens.
await page.getByRole("link", { name: "Basic", exact: true }).click();
await page.waitForTimeout(2500);
await page.locator(".controls button", { hasText: "Toggle tilt" }).click();
await page.getByRole("link", { name: "GeoJSON", exact: true }).click();
await page.waitForTimeout(2500);

const live = await page.evaluate(() => window.HoloMap.cids());
const canvases = await page.evaluate(() => document.querySelectorAll("canvas.maplibregl-canvas").length);

console.log(`live maps after ${links.length + 2} navigations: ` + JSON.stringify(live));
console.log("canvases in the document: " + canvases);

// --- Back and Forward ---------------------------------------------------------
//
// Hologram restores a page from its history snapshot without running its
// components' `init`, so a map comes back only if something else boots it
// (issue #129). Each restored map must work as on a first load: a canvas in
// its container, listed by HoloMap.cids(), reached by HoloMap.API, and its
// events reaching the page's actions.

const failures = [];
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);

  if (!ok) {
    failures.push(label);
  }
};

const link = async (name) => {
  await page.getByRole("link", { name, exact: true }).click();
  await page.waitForTimeout(1800);
};

const back = async () => {
  await page.goBack();
  await page.waitForTimeout(1800);
};

const forward = async () => {
  await page.goForward();
  await page.waitForTimeout(1800);
};

// Waits for MapLibre to have loaded the map's style and tiles.
const waitForMap = (cid) =>
  page
    .waitForFunction((cid) => Boolean(window.HoloMap?.map?.(cid)?.loaded?.()), cid, { timeout: 20000 })
    .then(() => true, () => false);

const mapState = (cid) =>
  page.evaluate((cid) => {
    const container = document.getElementById(`hm--${cid}`);

    return {
      listed: (window.HoloMap?.cids?.() ?? []).includes(cid),
      canvases: container ? container.querySelectorAll("canvas.maplibregl-canvas").length : 0,
      mapClass: Boolean(container?.classList.contains("maplibregl-map")),
    };
  }, cid);

const expectMap = async (label, cid) => {
  const loaded = await waitForMap(cid);
  const state = await mapState(cid);

  check(
    `${label}: "${cid}" is a live map with one canvas in its container`,
    loaded && state.listed && state.canvases === 1 && state.mapClass,
    JSON.stringify({ loaded, ...state }),
  );

  return loaded;
};

// The live maps every copy of the runtime holds, counted by the WebGL
// contexts they keep, and the canvases in the document.
const liveCounts = () =>
  page.evaluate(() => ({
    contexts: window.__holoMapGLContexts.filter((gl) => !gl.isContextLost()).length,
    canvases: document.querySelectorAll("canvas.maplibregl-canvas").length,
    cids: window.HoloMap?.cids?.() ?? [],
  }));

// The GeoJSON page: HoloMap.API.request/4 reaches the map and its reply
// reaches the page, and a click on a city reaches the page's action.
const cities = [
  ["Bogotá", -74.07, 4.71],
  ["Santo Domingo", -69.93, 18.48],
  ["Havana", -82.38, 23.13],
  ["Quito", -78.47, -0.18],
  ["Santiago", -70.7, 19.45],
];
let round = 0;

const expectCitiesWorks = async (label) => {
  if (!(await expectMap(label, "cities"))) {
    return;
  }

  round += 1;
  const lng = -70 - round;
  const lat = 10 + round / 4;

  await page.evaluate(([lng, lat]) => window.HoloMap.map("cities").jumpTo({ center: [lng, lat] }), [lng, lat]);
  await page.locator(".controls button", { hasText: "Read the centre" }).click();

  const wanted = `Centre: ${lng.toFixed(2)}, ${lat.toFixed(2)}`;
  const answered = await page
    .waitForFunction((wanted) => document.getElementById("cities-centre")?.textContent.trim() === wanted, wanted, { timeout: 5000 })
    .then(() => true, () => false);

  check(`${label}: HoloMap.API.request/4 reaches "cities" and its reply reaches the page`, answered, wanted);

  // Back where the definitions put the camera, so the city is on screen.
  await page.evaluate(() => window.HoloMap.map("cities").jumpTo({ center: [-74.0, 10.0], zoom: 3 }));
  await page.waitForTimeout(300);

  const [name, cityLng, cityLat] = cities[(round - 1) % cities.length];
  await page.locator("#hm--cities").scrollIntoViewIfNeeded();
  const point = await page.evaluate(([lng, lat]) => {
    const map = window.HoloMap.map("cities");
    const { x, y } = map.project([lng, lat]);
    const box = map.getContainer().getBoundingClientRect();
    return { x: box.left + x, y: box.top + y };
  }, [cityLng, cityLat]);

  await page.mouse.click(point.x, point.y);

  const clicked = await page
    .waitForFunction((name) => document.body.innerText.includes(`Clicked: ${name}`), name, { timeout: 5000 })
    .then(() => true, () => false);

  check(`${label}: a click on ${name} reaches the page's on_click action`, clicked);
};

// The camera page: three maps, and HoloMap.API.zoom_in/2 reaching one.
const expectCameraWorks = async (label) => {
  for (const cid of ["camera", "stale", "turntable"]) {
    await expectMap(label, cid);
  }

  const before = await page.evaluate(() => window.HoloMap.map("camera")?.getZoom() ?? null);
  await page.locator(".controls button", { hasText: "Zoom in a level" }).click();
  await page.waitForTimeout(900);
  const after = await page.evaluate(() => window.HoloMap.map("camera")?.getZoom() ?? null);

  check(
    `${label}: HoloMap.API.zoom_in/2 reaches "camera"`,
    before !== null && after !== null && Math.abs(after - before - 1) < 0.01,
    `${before} -> ${after}`,
  );
};

// The basic page: the map is built from the state Hologram restored, a
// change to that state reaches it, and a drag reaches the page's
// on_move_end.
const expectBasicWorks = async (label) => {
  if (!(await expectMap(label, "basic"))) {
    return;
  }

  const shown = async () =>
    page.evaluate(() => {
      const text = Array.from(document.querySelectorAll(".controls span")).map((s) => s.textContent).join(" ");
      return Number(text.match(/zoom (\d+)/)?.[1]);
    });

  const stateZoom = await shown();
  const mapZoom = await page.evaluate(() => window.HoloMap.map("basic").getZoom());
  check(`${label}: "basic" is built at the zoom the restored state holds`, Math.abs(mapZoom - stateZoom) < 0.01, `${stateZoom} / ${mapZoom}`);

  await page.locator(".controls button", { hasText: "Zoom in" }).first().click();
  const followed = await page
    .waitForFunction((zoom) => Math.abs(window.HoloMap.map("basic").getZoom() - zoom) < 0.01, stateZoom + 1, { timeout: 5000 })
    .then(() => true, () => false);
  check(`${label}: a state change reaches "basic"`, followed);

  const entries = () => page.locator("ul.log li").count();
  const before = await entries();
  await page.locator("#hm--basic").scrollIntoViewIfNeeded();
  const box = await page.locator("#hm--basic").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 40, { steps: 8 });
  await page.mouse.up();

  const reported = await page
    .waitForFunction((before) => document.querySelectorAll("ul.log li").length > before, before, { timeout: 5000 })
    .then(() => true, () => false);
  check(`${label}: a drag reaches the page's on_move_end`, reported, `${before} entries before`);
};

// Map page -> map page -> Back -> Forward.
await page.goto(BASE + "/basic", { waitUntil: "domcontentloaded" });
await expectMap("load /basic", "basic");
await link("GeoJSON");
await expectMap("link to GeoJSON", "cities");
await back();
await expectBasicWorks("Back to /basic from /geojson");
await forward();
await expectCitiesWorks("Forward to /geojson from /basic");

// Map page -> page with no map -> Back.
await link("Index");
await back();
await expectCitiesWorks("Back to /geojson from the index");

// A page with three maps, left for another map page and come back to.
await link("Camera");
await expectCameraWorks("link to Camera");
await link("GeoJSON");
await back();
await expectCameraWorks("Back to /camera from /geojson");
await forward();
await expectCitiesWorks("Forward to /geojson from /camera");

// Several rounds of Back and Forward over the four entries, then the live
// maps: as many as the page on screen has, and no other.
await link("Index");
await link("Basic");

for (let at = 0; at < 3; at++) {
  await back(); // index
  await back(); // geojson
  await back(); // camera
  await forward(); // geojson
  await forward(); // index
  await forward(); // basic
}

await expectBasicWorks("Basic after three rounds of Back and Forward");
const counts = await liveCounts();
check(
  "after three rounds: one live map, one canvas and one live WebGL context in the document",
  counts.contexts === 1 && counts.canvases === 1 && counts.cids.length === 1,
  JSON.stringify(counts),
);

// Back from a document outside the app: the browser loads the entry's page
// again, unless it kept it in its back/forward cache, and Hologram restores
// the entry's snapshot into it, again without running `init`.
await page.goto(BASE + "/assets/app.css");
await page.goBack({ waitUntil: "domcontentloaded" });
await expectBasicWorks("Back to /basic from outside the app");

console.log("errors: " + errors.length);
errors.slice(0, 6).forEach((e) => console.log("  " + e.slice(0, 220)));
console.log(`Back and Forward checks failed: ${failures.length}`);

await browser.close();
process.exit(errors.length === 0 && live.length === 1 && canvases === 1 && failures.length === 0 ? 0 : 1);
