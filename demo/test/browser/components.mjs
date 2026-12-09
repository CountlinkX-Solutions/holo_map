import { readFileSync } from "node:fs";
import { chromium, firefox } from "playwright";

const BASE = process.env.HOLO_MAP_DEMO_URL || "http://localhost:4000";
const results = [];
let failures = 0;

function record(name, ok, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
}

async function step(name, fn) {
  try {
    await fn();
  } catch (error) {
    record(name, false, String(error.message).split(String.fromCharCode(10))[0]);
  }
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

const consoleErrors = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));

// What the page's Content Security Policy refused, for each document the page
// loads. Hologram sends a strict one with every page.
await page.addInitScript(() => {
  window.__cspViolations = [];
  document.addEventListener("securitypolicyviolation", (event) =>
    window.__cspViolations.push(`${event.effectiveDirective}: ${(event.sample || event.blockedURI || "").slice(0, 80)}`));
});

// Report what MapLibre actually built, read from the live map instance.
async function mapReport(cid) {
  return page.evaluate(async (cid) => {
    const el = document.getElementById(`hm--${cid}`);
    if (!el) return { error: "no container" };
    // The canvas MapLibre injects is the proof the instance exists and rendered.
    const canvas = el.querySelector("canvas.maplibregl-canvas");
    return {
      hasCanvas: Boolean(canvas),
      canvasSize: canvas ? [canvas.clientWidth, canvas.clientHeight] : null,
      controls: el.querySelectorAll(".maplibregl-ctrl").length,
      markers: document.querySelectorAll(".maplibregl-marker").length,
      popups: document.querySelectorAll(".maplibregl-popup").length,
    };
  }, cid);
}

async function waitForMap(cid, ms = 20000) {
  await page.waitForFunction(
    (cid) => {
      const el = document.getElementById(`hm--${cid}`);
      return el && el.querySelector("canvas.maplibregl-canvas");
    },
    cid,
    { timeout: ms },
  );
}

// --- basic page: map boots, controls attach, state drives the camera --------
await page.goto(`${BASE}/basic`, { waitUntil: "domcontentloaded" });
await waitForMap("basic");
let r = await mapReport("basic");
record("basic: MapLibre canvas exists", r.hasCanvas);
record("basic: canvas has non-zero size", r.canvasSize && r.canvasSize[0] > 100 && r.canvasSize[1] > 100,
  JSON.stringify(r.canvasSize));
record("basic: three controls attached", r.controls >= 3, `found ${r.controls}`);
record("basic: the map is reachable from plain JavaScript",
  await page.evaluate(() => Boolean(window.HoloMap?.map?.("basic"))));

// --- basic page: the settings MapLibre keeps for the whole page -------------
// The basic page's map sets worker_count={2} and prewarm, among others, which
// the browser runtime hands MapLibre before it builds the map. The page here
// is a fresh one, whose MapLibre starts its workers for this map: the
// workers it constructs are counted as the page's scripts make them.
await step("page settings: MapLibre started the workers worker_count asks for", async () => {
  const fresh = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await fresh.addInitScript(() => {
    const Native = window.Worker;
    window.__workers = 0;
    window.Worker = class extends Native {
      constructor(...args) {
        super(...args);
        window.__workers += 1;
      }
    };
  });
  await fresh.goto(`${BASE}/basic`, { waitUntil: "domcontentloaded" });
  await fresh.waitForFunction(() => window.HoloMap?.map?.("basic")?.loaded(), null, { timeout: 20000 });
  const workers = await fresh.evaluate(() => window.__workers);
  record("page settings: MapLibre started two workers, as worker_count asks", workers === 2,
    `${workers} workers`);
  await fresh.close();
});

// Hologram sends every page its own Content Security Policy, scripts by
// nonce. An application enforces Trusted Types by adding two directives to it
// with config :hologram, :content_security_policy: require_trusted_types_for:
// [:script], and trusted_types: ["holo-map"], to which Hologram adds the name
// of its own policy, "hologram". The pages' responses get those two
// directives here, added to the policy Hologram sent with its nonce.
//
// MapLibre's worker URL and its attribution's markup need a policy, which
// trusted_types_policy="holo-map" has the browser runtime create before
// MapLibre builds the map. Hologram's code and bundles need none of the
// page's: Hologram creates its own, which a client-side navigation uses to
// load the next page's bundle.
//
// A document Playwright fulfils has no address space of its own, and
// Chromium's Local Network Access checks then refuse its requests to
// localhost, the runtime's WebSocket among them. These pages run in a browser
// without those checks.
const TRUSTED_TYPES = "require-trusted-types-for 'script'; trusted-types hologram holo-map";
const trustedTypesBrowser = await chromium.launch({
  args: ["--disable-features=LocalNetworkAccessChecks"],
});

async function trustedTypesPage(path, directives, initScript = null) {
  const strict = await trustedTypesBrowser.newPage({ viewport: { width: 1280, height: 900 } });
  await strict.addInitScript(() => {
    window.__violations = [];
    document.addEventListener("securitypolicyviolation", (event) =>
      window.__violations.push(`${event.violatedDirective}: ${(event.sample || "").slice(0, 60)}`));
  });
  if (initScript) await strict.addInitScript(initScript);
  await strict.route(`${BASE}${path}`, async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    headers["content-security-policy"] = `${headers["content-security-policy"]}; ${directives}`;
    await route.fulfill({ response, headers });
  });
  await strict.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded" });
  return strict;
}

await step("page settings: the map draws on a page that enforces Trusted Types", async () => {
  const strict = await trustedTypesPage("/basic", TRUSTED_TYPES);
  const drawn = await strict.waitForFunction(() => {
    const map = window.HoloMap?.map?.("basic");
    return map && map.isStyleLoaded() && map.areTilesLoaded();
  }, null, { timeout: 20000 }).then(() => true, () => false);
  const violations = await strict.evaluate(() => window.__violations);
  record("page settings: under Trusted Types, the map loaded its style and its tiles through its workers",
    drawn, String(drawn));
  record("page settings: under Trusted Types, nothing was refused", violations.length === 0,
    violations.slice(0, 2).join(" | "));

  await strict.getByRole("link", { name: "Index", exact: true }).click();
  const arrived = await strict.waitForFunction(() => location.pathname === "/", null, { timeout: 15000 })
    .then(() => true, () => false);
  await strict.waitForTimeout(1000);
  const afterNavigation = await strict.evaluate(() => ({
    heading: document.querySelector("h1")?.textContent,
    violations: window.__violations,
  }));
  record("page settings: under Trusted Types, Hologram's own policy loads the next page's bundle",
    arrived && afterNavigation.heading === "HoloMap" && afterNavigation.violations.length === 0,
    JSON.stringify(afterNavigation));
  await strict.close();
});

// The components' own markup is the page's to allow: a marker's slot content,
// which the browser runtime clones with innerHTML, and a popup's slot content,
// which MapLibre's setHTML inserts. Both go through the page's default
// policy, which an application creates in a script its layout loads, and
// names in the trusted-types directive. The markers page's maps name
// holo-map too.
await step("trusted types: a marker's and a popup's slot markup go through the page's default policy", async () => {
  const strict = await trustedTypesPage("/markers", `${TRUSTED_TYPES} default`, () => {
    trustedTypes.createPolicy("default", { createHTML: (html) => html });
  });
  await strict.waitForFunction(() => ["markers", "symbols"].every((cid) => {
    const map = window.HoloMap?.map?.(cid);
    return map && map.isStyleLoaded() && map.areTilesLoaded();
  }), null, { timeout: 30000 });
  const chip = await strict.evaluate(() => document.querySelector(".maplibregl-marker .chip")?.textContent);
  record("trusted types: the chip marker's slot markup is on the map", chip === "Punta Cana", String(chip));
  await strict.locator(".maplibregl-marker", { has: strict.locator(".chip") }).click({ timeout: 5000 });
  const heading = await strict
    .waitForFunction(() => document.querySelector(".maplibregl-popup-content h3")?.textContent, null, { timeout: 5000 })
    .then((handle) => handle.jsonValue(), () => null);
  record("trusted types: the details popup shows its slot content", heading === "Punta Cana", String(heading));
  const violations = await strict.evaluate(() => window.__violations);
  record("trusted types: with the page's default policy, the markers page had nothing refused",
    violations.length === 0, violations.slice(0, 2).join(" | "));
  await strict.close();
});

await trustedTypesBrowser.close();

// --- basic page: a limit set and lifted from state, the map locked ----------
// What the page logs is what on_move_end reported, so an unchanged log means
// no move reached the application.
const basicLog = () => page.locator(".log").innerText();
const basicCamera = () => page.evaluate(() => {
  const map = window.HoloMap.map("basic");
  const center = map.getCenter();
  return {
    lng: center.lng, lat: center.lat, zoom: map.getZoom(),
    bounds: map.getMaxBounds() ? map.getMaxBounds().toArray() : null,
  };
});
const inCaribbean = (c) => c.lng >= -85 && c.lng <= -60 && c.lat >= 10 && c.lat <= 27;

// Drags the map leftwards the way a person does, by `dx` pixels from three
// quarters of its width, and waits for the inertia that follows to end and its
// moveend to be reported. The pointer stays over the map: in this Chromium a
// drag released outside it does not end until the next pointer event.
async function dragBasic(dx) {
  const box = await page.locator("#hm--basic").boundingBox();
  const [x, y] = [box.x + box.width * 0.75, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + 20, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  await page.waitForFunction(() => !window.HoloMap.map("basic").isMoving(), null, { timeout: 10000 });
  await page.waitForTimeout(800);
}

await page.waitForTimeout(1500);
let logBefore = await basicLog();
const free = await basicCamera();

await page.getByRole("button", { name: "Limit to the Caribbean" }).click();
await page.waitForTimeout(1500);
let cam = await basicCamera();
record("basic: max_bounds reached MapLibre",
  JSON.stringify(cam.bounds) === JSON.stringify([[-85, 10], [-60, 27]]), JSON.stringify(cam.bounds));
record("basic: the limit moved the camera into the Caribbean",
  inCaribbean(cam) && cam.zoom > free.zoom, JSON.stringify(cam));
record("basic: the move the limit forced was not reported", (await basicLog()) === logBefore);

await dragBasic(-400);
cam = await basicCamera();
record("basic: a drag towards Africa stayed inside the limit", inCaribbean(cam), JSON.stringify(cam));
record("basic: the user's drag was reported", (await basicLog()) !== logBefore);

logBefore = await basicLog();
await page.getByRole("button", { name: "Lift the limit" }).click();
await page.waitForTimeout(1200);
cam = await basicCamera();
record("basic: max_bounds={nil} lifted the limit", cam.bounds === null, JSON.stringify(cam.bounds));
record("basic: lifting the limit reported no move", (await basicLog()) === logBefore);

await dragBasic(-400);
await dragBasic(-400);
cam = await basicCamera();
record("basic: once lifted, a drag takes the camera out of the Caribbean", !inCaribbean(cam),
  JSON.stringify(cam));

const handlers = () => page.evaluate(() => {
  const map = window.HoloMap.map("basic");
  return {
    on: ["dragPan", "scrollZoom", "keyboard", "doubleClickZoom", "boxZoom", "dragRotate",
      "touchZoomRotate", "touchPitch"].filter((name) => map[name].isEnabled()),
    grab: map.getCanvasContainer().classList.contains("maplibregl-interactive"),
    tabindex: map.getCanvas().getAttribute("tabindex"),
  };
});

await page.getByRole("button", { name: "Lock the map" }).click();
await page.waitForTimeout(800);
let h = await handlers();
record("basic: interactive={false} turned every handler off", h.on.length === 0, h.on.join(", "));
record("basic: and took the grab cursor and the tab stop away",
  !h.grab && h.tabindex === "-1", JSON.stringify(h));
const locked = await basicCamera();
logBefore = await basicLog();
await dragBasic(-300);
cam = await basicCamera();
record("basic: a locked map does not move under a drag",
  cam.lng === locked.lng && cam.lat === locked.lat && (await basicLog()) === logBefore,
  JSON.stringify(cam));

await page.getByRole("button", { name: "Unlock the map" }).click();
await page.waitForTimeout(800);
h = await handlers();
record("basic: interactive back on turned the handlers on", h.on.length === 8, h.on.join(", "));
record("basic: and gave the grab cursor and the tab stop back",
  h.grab && h.tabindex === "0", JSON.stringify(h));
await dragBasic(-300);
cam = await basicCamera();
record("basic: an unlocked map moves under a drag again", cam.lng !== locked.lng, JSON.stringify(cam));

// --- geojson page: source + layers reach MapLibre ----------------------------
await page.goto(`${BASE}/geojson`, { waitUntil: "domcontentloaded" });
await waitForMap("cities");
await page.waitForTimeout(2500);

// Assert on what MapLibre actually built, not on what the DOM looks like.
const layerState = await page.evaluate(() => {
  const map = window.HoloMap.map("cities");
  const style = map.getStyle();
  return {
    hasSource: Boolean(map.getSource("cities")),
    layers: ["cities-circles", "cities-labels"].filter((id) => Boolean(map.getLayer(id))),
    circleColour: map.getPaintProperty("cities-circles", "circle-color"),
    filter: map.getFilter("cities-circles") || null,
    styleLayerCount: style.layers.length,
  };
});
record("geojson: the source reached MapLibre", layerState.hasSource);
record("geojson: both layers reached MapLibre", layerState.layers.length === 2,
  layerState.layers.join(", "));
record("geojson: paint arrived dasherized", layerState.circleColour === "#2563eb",
  String(layerState.circleColour));
record("geojson: no filter while the region is \"all\"", layerState.filter === null,
  JSON.stringify(layerState.filter));

// Changing paint state must not rebuild anything — the canvas node stays put.
const canvasBefore = await page.evaluate(() =>
  document.querySelector("#hm--cities canvas.maplibregl-canvas").getAttribute("width"));
await page.getByRole("button", { name: "Red" }).click();
await page.waitForTimeout(800);
const canvasAfter = await page.evaluate(() =>
  document.querySelector("#hm--cities canvas.maplibregl-canvas").getAttribute("width"));
record("geojson: paint change kept the same canvas", canvasBefore === canvasAfter);
record("geojson: paint change reached the live layer",
  (await page.evaluate(() => window.HoloMap.map("cities").getPaintProperty("cities-circles", "circle-color"))) === "#dc2626");

await page.getByRole("button", { name: "Andes" }).click();
await page.waitForTimeout(800);
record("geojson: filter change reached the live layer",
  JSON.stringify(await page.evaluate(() => window.HoloMap.map("cities").getFilter("cities-circles")))
    === JSON.stringify(["==", ["get", "region"], "andes"]));

// --- geojson page: a question answered in an action --------------------------
// The page asks MapLibre which cities it rendered, with
// HoloMap.API.query_rendered_features/2 and `limit: 5`, and its reply action
// lists the names it received. What it lists must be what MapLibre itself
// finds, in MapLibre's order, cut at five, and the page must say so when
// MapLibre found more.
await page.getByRole("button", { name: "All" }).click();
await page.waitForTimeout(1200);
const renderedCities = await page.evaluate(() =>
  window.HoloMap.map("cities")
    .queryRenderedFeatures({ layers: ["cities-circles"] })
    .map((feature) => feature.properties.name));
await step("geojson: a query's features reached the reply action", async () => {
  await page.getByRole("button", { name: "List the cities in view" }).click({ timeout: 5000 });
  const listed = page.locator("#cities-in-view");
  await listed.waitFor({ timeout: 5000 });
  const names = await listed.locator("li").allInnerTexts();
  record("geojson: a query's features reached the reply action",
    renderedCities.length > 0 && JSON.stringify(names) === JSON.stringify(renderedCities.slice(0, 5)),
    `listed ${JSON.stringify(names)}, MapLibre found ${JSON.stringify(renderedCities)}`);
  const more = await page.locator("#cities-truncated").count();
  record("geojson: the reply says when the limit left features out",
    (more === 1) === (renderedCities.length > 5),
    `${renderedCities.length} found, notice shown: ${more === 1}`);
});

// HoloMap.API.request/4 with getCenter: the LngLat MapLibre returns has to
// arrive as [lng, lat], which needs the runtime to recognise the LngLat class
// of the MapLibre the page bundled.
await step("geojson: a getter's answer reached the reply action", async () => {
  await page.getByRole("button", { name: "Read the centre" }).click({ timeout: 5000 });
  const shown = page.locator("#cities-centre");
  await shown.waitFor({ timeout: 5000 });
  const text = await shown.innerText();
  const expected = await page.evaluate(() => {
    const center = window.HoloMap.map("cities").getCenter();
    return `${center.lng.toFixed(2)}, ${center.lat.toFixed(2)}`;
  });
  record("geojson: a getter's answer reached the reply action", text.includes(expected),
    `shown "${text}", MapLibre's centre ${expected}`);
});

// The runtime answers a request with the error MapLibre reports through its
// `error` event while the method runs, so that event has to come during the
// call, as it does in the unit tests' fake.
record("geojson: MapLibre reports a query for a missing layer while the query runs",
  await page.evaluate(() => {
    const map = window.HoloMap.map("cities");
    let heard = null;
    const listener = (event) => { heard = event.error.message; };
    map.on("error", listener);
    const found = map.queryRenderedFeatures({ layers: ["no-such-layer"] });
    map.off("error", listener);
    return found.length === 0 && /no-such-layer/.test(heard || "");
  }));

// --- geojson page: the WebGL context lost and restored -----------------------
// MapLibre builds the style it had again once the context is back, with the
// page's source and layers in it. They must still be the page's: no warning
// that the style already defines them, a colour picked while the context was
// lost applied once it is back, and one picked after applied at once.
await step("geojson: the source and layers stay the page's through a context restore", async () => {
  const warnings = [];
  const onConsole = (message) => {
    if (message.type() === "warning" && message.text().includes("[HoloMap")) warnings.push(message.text());
  };
  page.on("console", onConsole);

  const colour = () =>
    page.evaluate(() => window.HoloMap.map("cities").getPaintProperty("cities-circles", "circle-color"));
  await page.evaluate(() => {
    const map = window.HoloMap.map("cities");
    window.__citiesRestored = false;
    map.once("webglcontextrestored", () =>
      map.once("style.load", () => { window.__citiesRestored = true; }));
    window.__citiesContext = map.painter.context.gl.getExtension("WEBGL_lose_context");
    window.__citiesContext.loseContext();
  });
  await page.waitForFunction(() => !window.HoloMap.map("cities").style, null, { timeout: 10000 });
  await page.getByRole("button", { name: "Blue" }).click();
  await page.waitForTimeout(500);
  await page.evaluate(() => window.__citiesContext.restoreContext());
  await page.waitForFunction(() => window.__citiesRestored, null, { timeout: 10000 });
  await page.waitForTimeout(500);

  const restored = await page.evaluate(() => {
    const map = window.HoloMap.map("cities");
    return {
      source: Boolean(map.getSource("cities")),
      layers: map.getLayersOrder().filter((id) => id.startsWith("cities-")),
    };
  });
  record("geojson: the source and both layers are on the rebuilt style",
    restored.source && JSON.stringify(restored.layers) === JSON.stringify(["cities-circles", "cities-labels"]),
    JSON.stringify(restored));
  const blue = await colour();
  record("geojson: a colour picked while the context was lost reached the rebuilt style",
    blue === "#2563eb", String(blue));

  await page.getByRole("button", { name: "Red" }).click();
  await page.waitForTimeout(800);
  const red = await colour();
  record("geojson: a colour picked after the restore reached the live layer", red === "#dc2626", String(red));
  record("geojson: no warning that the rebuilt style already defines the page's ids",
    warnings.length === 0, warnings.slice(0, 2).join(" | "));
  page.off("console", onConsole);
});
record("geojson: nothing errored", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));

// --- markers page: markers, custom slot content, popup from state -----------
await page.goto(`${BASE}/markers`, { waitUntil: "domcontentloaded" });
await waitForMap("markers");
await page.waitForTimeout(1500);
r = await mapReport("markers");
record("markers: five markers on the map", r.markers === 5, `found ${r.markers}`);
record("markers: custom slot markup was cloned into a marker",
  await page.locator(".maplibregl-marker .chip").count() === 1);

await step("markers: clicking a marker opened a state-driven popup", async () => {
  await page.locator(".maplibregl-marker .chip").click({ timeout: 5000 });
  await page.waitForTimeout(900);
  const rr = await mapReport("markers");
  record("markers: clicking a marker opened a state-driven popup", rr.popups === 1, `found ${rr.popups}`);
});


// The popup's lifecycle against MapLibre closing it on its own.
//
// MapLibre closes a popup for reasons this runtime never hears about — the
// close button, a click on the map, a camera move. Left unreported, the
// component that opened it still believes it is open, so clicking the same
// thing again changes no state, re-renders nothing, and the popup never comes
// back. `on_close` is what keeps the declaration and the screen in agreement.
const popupCount = () => page.evaluate(() => document.querySelectorAll(".maplibregl-popup").length);

await page.locator(".maplibregl-popup-close-button").first().click();
await page.waitForTimeout(1200);
record("popup: the close button removed it", (await popupCount()) === 0);
record("popup: on_close cleared the state that opened it",
  (await page.evaluate(() => document.querySelectorAll('[data-hm="popup"]').length)) === 0);

await page.locator(".maplibregl-marker .chip").click();
await page.waitForTimeout(1200);
record("popup: clicking the same marker opens it again", (await popupCount()) === 1);

// Any path reaching addPopup twice would stack two identical popups on one
// coordinate, which is invisible in the count of anything except popups.
let mostPopups = 0;
for (const act of [
  () => page.locator(".maplibregl-marker .chip").click(),
  () => page.locator(".maplibregl-marker .chip").dblclick(),
  async () => { await page.locator(".maplibregl-marker svg").first().click({ force: true });
                await page.locator(".maplibregl-marker .chip").click(); },
]) {
  await act();
  await page.waitForTimeout(1300);
  mostPopups = Math.max(mostPopups, await popupCount());
}
record("popup: repeated and overlapping opens never stack two", mostPopups === 1, `saw ${mostPopups}`);

// Dragging, with all three handlers live and on_drag writing the position back
// into state on every frame — which means a re-render and a setLngLat back into
// the marker MapLibre is currently dragging. The gap between marker and cursor
// is what would show that fight.
const dragStart = await page.evaluate(() => {
  const rect = document.querySelector(".maplibregl-marker-draggable").getBoundingClientRect();
  return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
});

await page.mouse.move(dragStart.x, dragStart.y);
await page.mouse.down();

const dragGaps = [];
for (let i = 1; i <= 10; i++) {
  const cx = dragStart.x + i * 12;
  const cy = dragStart.y + i * 5;
  await page.mouse.move(cx, cy);
  await page.waitForTimeout(70);
  const rect = await page.evaluate(() =>
    document.querySelector(".maplibregl-marker-draggable").getBoundingClientRect());
  dragGaps.push(Math.round(Math.hypot(rect.left + rect.width / 2 - cx, rect.top + rect.height / 2 - cy)));
}

await page.mouse.up();
await page.waitForTimeout(1500);

const dragText = await page.locator(".controls span").first().innerText();
record("markers: on_drag fired on every move", /[1-9]\d* drag events/.test(dragText), dragText);
record("markers: on_drag_start and on_drag_end bracketed it", dragText.includes("idle"), dragText);
record("markers: the marker tracked the cursor exactly while state was rewritten",
  Math.max(...dragGaps) === 0, `max gap ${Math.max(...dragGaps)}px`);
record("markers: the dragged position reached component state",
  !dragText.includes("-69.93, 18.48"), dragText);

// --- markers page: popup text shows as text, never as markup ----------------
// The visitor's note holds a <b> and an img whose onerror would set
// window.holoMapInjected. Through MapLibre's setText both stay characters:
// the popup holds no element of the note's, and the handler never runs.
//
// The page's Content Security Policy refuses an inline handler whatever
// inserted it, so the handler not running proves nothing on its own. What
// proves the note stayed text is the popup's DOM, which holds the note's
// characters and none of its elements, and the policy having nothing to
// refuse: markup that reached the page as elements would have had its handler
// refused and reported, as the last check here shows it would.
const FIRST_NOTE = '<img src=x onerror="window.holoMapInjected = true"> <b>Best beach</b> on the island';
const SECOND_NOTE = '<b>Changed:</b> the reef <img src=x onerror="window.holoMapInjected = true">';

const popupNote = (popupClass) => page.evaluate((popupClass) => {
  const popups = document.querySelectorAll(`.maplibregl-popup.${popupClass}`);
  const content = popups[0] && popups[0].querySelector(".maplibregl-popup-content");
  return content && {
    popups: popups.length,
    text: content.textContent,
    elements: content.querySelectorAll("img, b").length,
    injected: window.holoMapInjected === true,
  };
}, popupClass);

const recordNote = (name, note, expected) =>
  record(name,
    Boolean(note) && note.popups === 1 && note.text.includes(expected) &&
      note.elements === 0 && !note.injected,
    JSON.stringify(note));

await page.evaluate(() => { window.holoMapInjected = false; });

await step("popup text: a marker's popup_text shows its markup as characters", async () => {
  await page.locator(".maplibregl-marker.note-pin").click({ timeout: 5000 });
  await page.waitForTimeout(900);
  recordNote("popup text: a marker's popup_text shows its markup as characters",
    await popupNote("note-pin-popup"), FIRST_NOTE);
});

await step("popup text: a new popup_text replaces the text of the open popup", async () => {
  await page.getByRole("button", { name: "Change the note" }).click();
  await page.waitForTimeout(900);
  recordNote("popup text: a new popup_text replaces the text of the open popup",
    await popupNote("note-pin-popup"), SECOND_NOTE);
});

await step("popup text: HoloMap.Popup's text shows its markup as characters", async () => {
  await page.getByRole("button", { name: "Note in a popup" }).click();
  await page.waitForTimeout(900);
  recordNote("popup text: HoloMap.Popup's text shows its markup as characters",
    await popupNote("note-popup"), SECOND_NOTE);
});

await step("popup text: a new text replaces the text of the open HoloMap.Popup", async () => {
  await page.getByRole("button", { name: "Change the note" }).click();
  await page.waitForTimeout(900);
  recordNote("popup text: a new text replaces the text of the open HoloMap.Popup",
    await popupNote("note-popup"), FIRST_NOTE);
});

const noteViolations = await page.evaluate(() => window.__cspViolations.slice());
record("popup text: no handler of the note's reached the page, which had nothing to refuse",
  noteViolations.length === 0, noteViolations.slice(0, 2).join(" | "));

// The control: the same note inserted as markup, as a popup taking it for
// HTML would, makes the note's elements, and the page's policy refuses the
// img's handler and reports it. In a page of its own, since the browser logs
// the refusal as a console error.
await step("popup text: the page's policy refuses and reports a handler that reaches the page", async () => {
  const other = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await other.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) =>
      window.__cspViolations.push(`${event.effectiveDirective}: ${(event.sample || event.blockedURI || "").slice(0, 80)}`));
  });
  await other.goto(`${BASE}/markers`, { waitUntil: "domcontentloaded" });
  const control = await other.evaluate((note) => new Promise((resolve) => {
    const before = window.__cspViolations.length;
    const holder = document.createElement("div");
    holder.hidden = true;
    holder.innerHTML = note;
    document.body.appendChild(holder);
    setTimeout(() => {
      const result = {
        elements: holder.querySelectorAll("img, b").length,
        injected: window.holoMapInjected === true,
        violations: window.__cspViolations.slice(before),
      };
      holder.remove();
      resolve(result);
    }, 1500);
  }), FIRST_NOTE);
  record("popup text: the note inserted as markup makes its elements, and the policy refuses its handler",
    control.elements === 2 && !control.injected &&
      control.violations.some((violation) => violation.startsWith("script-src")),
    JSON.stringify(control));
  await other.close();
});

record("popup text: nothing errored on the markers page", consoleErrors.length === 0,
  consoleErrors.slice(0, 2).join(" | "));

// --- markers page: keyboard focus and a popup reopened on a rebuild ---------
// MapLibre moves focus into a popup it opens with focus_after_open, its
// default. A popup the user opens takes it; the purple pin's popup, opened
// again because the pin or the popup was built again, leaves it on the
// button that changed them.
const notePinPopups = () =>
  page.evaluate(() => document.querySelectorAll(".maplibregl-popup.note-pin-popup").length);
const focused = () => page.evaluate(() => {
  const active = document.activeElement;
  return {
    inPopup: Boolean(active && active.closest(".maplibregl-popup.note-pin-popup")),
    what: active ? (active.getAttribute("aria-label") || active.textContent || active.tagName).trim() : null,
  };
});

await step("popup focus: the user's open, and a pin or popup built again", async () => {
  const pin = page.locator(".maplibregl-marker.note-pin");

  if (await notePinPopups()) {
    await pin.click({ timeout: 5000 });
    await page.waitForTimeout(600);
  }

  const closed = await notePinPopups();
  await pin.click({ timeout: 5000 });
  await page.waitForTimeout(600);
  const opened = await focused();
  record("popup focus: a marker's popup the user opens takes keyboard focus",
    closed === 0 && (await notePinPopups()) === 1 && opened.inPopup, JSON.stringify(opened));

  for (const name of ["Recolour the note pin", "Widen the note's popup"]) {
    await page.getByRole("button", { name }).click();
    await page.waitForTimeout(900);
    const after = await focused();
    record(`popup focus: "${name}" opens the popup again and leaves focus on the button`,
      (await notePinPopups()) === 1 && !after.inPopup && after.what === name, JSON.stringify(after));
  }

  const width = await page.evaluate(() =>
    document.querySelector(".maplibregl-popup.note-pin-popup").style.maxWidth);
  record("popup focus: the popup opened again with the new width", width === "320px", width);
});

// The note's HoloMap.Popup, opened by the page's state, takes focus; turned
// over to another anchor, it is built again and opens again, and focus stays
// on the button.
const notePopup = () => page.evaluate(() => {
  const popups = document.querySelectorAll(".maplibregl-popup.note-popup");
  const active = document.activeElement;
  return {
    popups: popups.length,
    top: popups.length === 1 && popups[0].classList.contains("maplibregl-popup-anchor-top"),
    inPopup: Boolean(active && active.closest(".maplibregl-popup.note-popup")),
    what: active ? (active.getAttribute("aria-label") || active.textContent || active.tagName).trim() : null,
  };
});

await step("popup focus: a HoloMap.Popup the state opens, and one built again", async () => {
  const toggle = page.getByRole("button", { name: "Note in a popup", exact: true });

  if ((await notePopup()).popups) {
    await toggle.click();
    await page.waitForTimeout(600);
  }

  const closed = (await notePopup()).popups;
  await toggle.click();
  await page.waitForTimeout(900);
  const opened = await notePopup();
  record("popup focus: a HoloMap.Popup the page's state opens takes keyboard focus",
    closed === 0 && opened.popups === 1 && opened.inPopup, JSON.stringify(opened));

  await page.getByRole("button", { name: "Turn the note over", exact: true }).click();
  await page.waitForTimeout(900);
  const turned = await notePopup();
  record('popup focus: "Turn the note over" opens the HoloMap.Popup again and leaves focus on the button',
    turned.popups === 1 && turned.top && !turned.inPopup && turned.what === "Turn the note over",
    JSON.stringify(turned));
});

// --- markers page: a popup that follows the pointer --------------------------
// HoloMap.Popup's track_pointer hands MapLibre trackPointer(): the popup
// moves with the pointer over the map, by as much as the pointer moves, and
// MapLibre's stylesheet hides it once the pointer leaves the map. It takes no
// keyboard focus, with focus_after_open={false}.
//
// MapLibre hears the pointer through its canvas container, so a pointer over
// a popup, this one included, moves nothing. The pointer goes down and to the
// right, away from this popup, which opens above it, through the west of the
// map, where none of the popups opened above is.
const pointerPopup = () => page.evaluate(() => {
  const popups = document.querySelectorAll(".maplibregl-popup.pointer-popup");
  const tip = popups[0] && popups[0].querySelector(".maplibregl-popup-tip");
  const box = tip && tip.getBoundingClientRect();
  const active = document.activeElement;
  return {
    popups: popups.length,
    display: popups[0] ? getComputedStyle(popups[0]).display : null,
    tracking: document.querySelector("#hm--markers .maplibregl-canvas-container")
      .classList.contains("maplibregl-track-pointer"),
    tip: box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null,
    text: popups[0] ? popups[0].textContent : null,
    what: active ? (active.textContent || active.tagName).trim() : null,
  };
});

await step("pointer popup: a track_pointer popup follows the pointer over the map", async () => {
  await page.getByRole("button", { name: "Popup follows the pointer", exact: true }).click();
  await page.waitForTimeout(900);

  // Both positions must be in the viewport, where the browser sends the
  // pointer's moves, and the popup is read once it has had the last one.
  await page.locator("#hm--markers").scrollIntoViewIfNeeded();
  const box = await page.locator("#hm--markers").boundingBox();
  const first = { x: Math.round(box.x + box.width * 0.15), y: Math.round(box.y + box.height * 0.45) };
  const second = { x: first.x + 130, y: first.y + 70 };
  const reaches = (point) => page.waitForFunction((point) => {
    const tip = document.querySelector(".maplibregl-popup.pointer-popup .maplibregl-popup-tip");
    const box = tip && tip.getBoundingClientRect();
    return box && Math.hypot(box.left + box.width / 2 - point.x, box.top + box.height / 2 - point.y) < 12;
  }, point, { timeout: 3000 }).catch(() => null);

  await page.mouse.move(first.x, first.y, { steps: 4 });
  await reaches(first);
  const atFirst = await pointerPopup();
  await page.mouse.move(second.x, second.y, { steps: 4 });
  await reaches(second);
  const atSecond = await pointerPopup();

  const moved = atFirst.tip && atSecond.tip && {
    x: Math.round(atSecond.tip.x - atFirst.tip.x),
    y: Math.round(atSecond.tip.y - atFirst.tip.y),
  };

  record("pointer popup: one popup, shown while the pointer is over the map",
    atFirst.popups === 1 && atFirst.display !== "none" && atFirst.tracking &&
      atFirst.text === "Following the pointer",
    JSON.stringify(atFirst));
  record("pointer popup: it moved as far as the pointer did",
    Boolean(moved) && Math.abs(moved.x - 130) <= 2 && Math.abs(moved.y - 70) <= 2,
    JSON.stringify(moved));
  record("pointer popup: its tip stays by the pointer",
    Boolean(atSecond.tip) && Math.hypot(atSecond.tip.x - second.x, atSecond.tip.y - second.y) < 12,
    JSON.stringify({ tip: atSecond.tip, pointer: second }));
  record("pointer popup: keyboard focus stayed on the button that rendered it",
    atSecond.what === "Stop the pointer popup", String(atSecond.what));

  await page.mouse.move(box.x + box.width / 2, box.y - 40);
  await page.waitForTimeout(300);
  const away = await pointerPopup();
  record("pointer popup: MapLibre hides it once the pointer leaves the map",
    away.popups === 1 && away.display === "none", JSON.stringify(away));

  await page.getByRole("button", { name: "Stop the pointer popup", exact: true }).click();
  await page.waitForTimeout(900);
  const stopped = await pointerPopup();
  record("pointer popup: taken out of the page, it leaves the map and the canvas's class",
    stopped.popups === 0 && !stopped.tracking, JSON.stringify(stopped));
});

// --- markers page: a marker's popup opened from state -----------------------
// popup_open opens the blue pin's popup with MapLibre's togglePopup when it
// changes, taking focus as focus_after_open says, and closes it; a click on
// the pin still toggles it in between.
const depotPopup = () => page.evaluate(() => {
  const popups = document.querySelectorAll(".maplibregl-popup.depot-popup");
  const active = document.activeElement;
  return {
    popups: popups.length,
    inPopup: Boolean(active && active.closest(".maplibregl-popup.depot-popup")),
  };
});

await step("popup_open: the depot's popup opens and closes from state", async () => {
  const button = (name) => page.getByRole("button", { name, exact: true });

  await button("Open the depot's popup").click();
  await page.waitForTimeout(900);
  const opened = await depotPopup();
  record("popup_open: true opens the marker's popup, which takes keyboard focus",
    opened.popups === 1 && opened.inPopup, JSON.stringify(opened));

  await button("Close the depot's popup").click();
  await page.waitForTimeout(900);
  const closed = await depotPopup();
  record("popup_open: false closes it", closed.popups === 0, JSON.stringify(closed));

  await page.locator(".maplibregl-marker.depot-pin").click({ timeout: 5000 });
  await page.waitForTimeout(600);
  const clicked = await depotPopup();
  await button("Open the depot's popup").click();
  await page.waitForTimeout(900);
  const asked = await depotPopup();
  record("popup_open: a click on the pin still opens it, and true over it opens no second one",
    clicked.popups === 1 && asked.popups === 1, JSON.stringify({ clicked, asked }));

  await button("Close the depot's popup").click();
  await page.waitForTimeout(900);
  record("popup_open: false closes the popup the user opened", (await depotPopup()).popups === 0);
});

record("markers: nothing errored on the markers page", consoleErrors.length === 0,
  consoleErrors.slice(0, 2).join(" | "));

// --- vector page: MapLibre's debug views switched from state ----------------
// show_tile_boundaries and show_collision_boxes are MapLibre map properties
// the browser runtime assigns as they change. Tile boundaries draw in red,
// which nothing else on the page is, so the red pixels read back from the
// canvas show them drawn and gone.
const redPixels = (cid) => page.evaluate((cid) => new Promise((resolve) => {
  const map = window.HoloMap.map(cid);
  map.once("render", () => {
    const canvas = map.getCanvas();
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext("2d");
    context.drawImage(canvas, 0, 0);
    const { data } = context.getImageData(0, 0, copy.width, copy.height);
    let red = 0;
    for (let at = 0; at < data.length; at += 4) {
      if (data[at] > 180 && data[at + 1] < 80 && data[at + 2] < 80) red += 1;
    }
    resolve(red);
  });
  map.triggerRepaint();
}), cid);

const debugState = () => page.evaluate(() => {
  const map = window.HoloMap.map("vector");
  return [map.showTileBoundaries, map.showCollisionBoxes, map.showOverdrawInspector, map.showPadding];
});

await step("debug views: tile boundaries and collision boxes switch live", async () => {
  await page.goto(`${BASE}/vector`, { waitUntil: "domcontentloaded" });
  await waitForMap("vector");
  await page.waitForFunction(() => window.HoloMap.map("vector").loaded(), null, { timeout: 20000 });
  const errorsBefore = consoleErrors.length;
  await page.evaluate(() => { window.__vectorCanvas = window.HoloMap.map("vector").getCanvas(); });
  const before = await redPixels("vector");

  await page.getByRole("button", { name: "Show debug views", exact: true }).click();
  await page.waitForTimeout(1500);
  const on = await debugState();
  const shown = await redPixels("vector");
  const sameCanvas = await page.evaluate(
    () => window.HoloMap.map("vector").getCanvas() === window.__vectorCanvas);

  await page.getByRole("button", { name: "Hide debug views", exact: true }).click();
  await page.waitForTimeout(1500);
  const off = await debugState();
  const hidden = await redPixels("vector");

  record("debug views: both toggles reached the live map, and the other two stayed off",
    JSON.stringify(on) === JSON.stringify([true, true, false, false]), JSON.stringify(on));
  record("debug views: the tile boundaries drew on the canvas",
    shown > before + 500, `red pixels ${before} -> ${shown}`);
  record("debug views: turned off, both left the map and the canvas",
    JSON.stringify(off) === JSON.stringify([false, false, false, false]) && hidden <= before + 50,
    `${JSON.stringify(off)}, red pixels ${hidden}`);
  record("debug views: the map was not rebuilt", sameCanvas === true, String(sameCanvas));
  record("debug views: nothing errored", consoleErrors.length === errorsBefore,
    consoleErrors.slice(errorsBefore, errorsBefore + 2).join(" | "));
});

// --- vector page: the view as an image --------------------------------------
// download_image/2 saves the next frame MapLibre draws as a file, and
// export_image/2 hands it to an action as a data URL, measured against its
// cap in the browser. MapLibre's canvas keeps a frame only until the browser
// shows it, so an image read at the wrong time is blank: each image's pixel
// over Germany must match the live frame's, read in a `render` event, and be
// opaque.
const GERMANY = [10.0, 48.0];
const livePixel = (target, cid, lngLat) => target.evaluate(({ cid, lngLat }) => new Promise((resolve) => {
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
    const x = Math.round(point.x * ratio);
    const y = Math.round(point.y * ratio);
    resolve({ at: [x, y], size: [canvas.width, canvas.height], rgba: Array.from(context.getImageData(x, y, 1, 1).data) });
  });
  map.triggerRepaint();
}), { cid, lngLat });

const imagePixel = (target, url, [x, y]) => target.evaluate(async ({ url, x, y }) => {
  const image = new Image();
  image.src = url;
  await image.decode();
  const copy = document.createElement("canvas");
  copy.width = image.width;
  copy.height = image.height;
  const context = copy.getContext("2d");
  context.drawImage(image, 0, 0);
  return { size: [image.width, image.height], rgba: Array.from(context.getImageData(x, y, 1, 1).data) };
}, { url, x, y });

const sameColour = (a, b, tolerance) => a.every((value, at) => Math.abs(value - b[at]) <= tolerance);

// Clicks the page's Download PNG button and checks the file the browser
// saved: a PNG of the canvas's size whose pixel over Germany is the live
// frame's. `label` names the browser.
async function checkDownload(target, label) {
  const live = await livePixel(target, "vector", GERMANY);
  const [download] = await Promise.all([
    target.waitForEvent("download", { timeout: 15000 }),
    target.getByRole("button", { name: "Download PNG", exact: true }).click(),
  ]);
  const bytes = readFileSync(await download.path());
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const size = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  const saved = await imagePixel(target, `data:image/png;base64,${bytes.toString("base64")}`, live.at);

  record(`download_image (${label}): the browser saved vector-map.png, a PNG of the canvas's size`,
    download.suggestedFilename() === "vector-map.png" && png &&
      JSON.stringify(size) === JSON.stringify(live.size),
    `${download.suggestedFilename()}, png ${png}, ${size.join("x")} for a ${live.size.join("x")} canvas`);
  record(`download_image (${label}): the file holds the frame, opaque, as the live map draws it`,
    saved.rgba[3] === 255 && sameColour(saved.rgba, live.rgba, 8),
    `file ${saved.rgba} live ${live.rgba}`);
}

await step("export: download_image saves the view as a PNG", () => checkDownload(page, "Chromium"));

await step("export: export_image answers with a bounded JPEG data URL", async () => {
  const live = await livePixel(page, "vector", GERMANY);
  await page.getByRole("button", { name: "Export JPEG", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".snapshot img")?.getAttribute("src")?.startsWith("data:image/jpeg;base64,"),
    null, { timeout: 15000 });
  const url = await page.locator(".snapshot img").getAttribute("src");
  const status = await page.locator(".export-status").innerText();
  const image = await imagePixel(page, url, live.at);

  record("export: the action received a JPEG data URL within its max_bytes",
    url.length <= 2_000_000 && status.startsWith(`image/jpeg, ${live.size[0]}×${live.size[1]} px, ${url.length} bytes`),
    `${status} (data URL ${url.length} bytes)`);
  record("export: the exported image holds the frame as the live map draws it",
    JSON.stringify(image.size) === JSON.stringify(live.size) && sameColour(image.rgba, live.rgba, 20),
    `image ${image.rgba} live ${live.rgba}`);
});

await step("export: an image over max_bytes is answered with an error, and not sent", async () => {
  const before = await page.locator(".snapshot img").getAttribute("src");
  await page.getByRole("button", { name: "Export with a 1 kB cap", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".export-status")?.textContent.startsWith("Not exported"),
    null, { timeout: 15000 });
  const status = await page.locator(".export-status").innerText();
  const after = await page.locator(".snapshot img").getAttribute("src");

  record("export: the action received an error naming the size and the cap",
    /is \d+ bytes as a data URL, more than max_bytes, 1000, so it was not sent/.test(status), status);
  record("export: the image shown is still the one exported before", after === before);
});

// --- clustering: a cluster radius change made in place ----------------------
// The radius goes through setClusterOptions, so the source and its three
// layers must be the same objects MapLibre held before, and the source must
// cluster with the new radius. A rebuild would make new ones.
await page.goto(`${BASE}/clustering`, { waitUntil: "domcontentloaded" });
await waitForMap("clusters");
await page.waitForTimeout(2500);
const before = consoleErrors.length;
await page.evaluate(() => {
  const map = window.HoloMap.map("clusters");
  window.__clusterObjects = [map.getSource("points"),
    ...["cluster-circles", "cluster-counts", "single-points"].map((id) => map.getLayer(id))];
});
await page.getByRole("button", { name: "Radius 90" }).click();
await page.waitForTimeout(1500);
record("clustering: cluster radius change made nothing error",
  consoleErrors.length === before, consoleErrors.slice(before, before + 2).join(" | "));
record("clustering: map still rendering after the change", (await mapReport("clusters")).hasCanvas);
const clusterState = await page.evaluate(() => {
  const map = window.HoloMap.map("clusters");
  const now = [map.getSource("points"),
    ...["cluster-circles", "cluster-counts", "single-points"].map((id) => map.getLayer(id))];
  return {
    kept: now.every((object, at) => object && object === window.__clusterObjects[at]),
    radius: map.getSource("points").getClusterOptions().clusterRadius,
    clusters: map.queryRenderedFeatures({ layers: ["cluster-circles"] }).length,
  };
});
record("clustering: the source and its three layers stayed the same objects",
  clusterState.kept, JSON.stringify(clusterState));
record("clustering: the new cluster radius reached the source", clusterState.radius === 90,
  String(clusterState.radius));
record("clustering: the source still draws clusters", clusterState.clusters > 0,
  String(clusterState.clusters));

// --- clustering: a click zooms in on a cluster and lists its points ---------
// The cluster layer has expand_cluster_on_click, and an on_click that asks
// for the cluster's leaves. What the click should do is read from MapLibre
// first: the expansion zoom and the first ten leaves of the biggest cluster
// drawn well inside the map. At zoom 7 the clusters hold more than ten
// points, so the answer is cut at ten.
await step("clustering: a click on a cluster zoomed in to where it breaks apart", async () => {
  await page.waitForTimeout(1500);
  const errorsBefore = consoleErrors.length;

  await page.evaluate(() => new Promise((done) => {
    const map = window.HoloMap.map("clusters");
    map.once("idle", done);
    map.jumpTo({ zoom: 7 });
  }));

  const target = await page.evaluate(async () => {
    const map = window.HoloMap.map("clusters");
    const { width, height } = map.getCanvas().getBoundingClientRect();
    const MARGIN = 60;
    const [cluster] = map
      .queryRenderedFeatures({ layers: ["cluster-circles"] })
      .map((feature) => ({ feature, at: map.project(feature.geometry.coordinates) }))
      .filter(({ at }) =>
        at.x > MARGIN && at.x < width - MARGIN && at.y > MARGIN && at.y < height - MARGIN)
      .sort((a, b) => b.feature.properties.point_count - a.feature.properties.point_count);
    const id = cluster.feature.properties.cluster_id;
    const source = map.getSource("points");
    const leaves = await source.getClusterLeaves(id, 10, 0);
    const box = map.getContainer().getBoundingClientRect();

    return {
      x: box.left + cluster.at.x,
      y: box.top + cluster.at.y,
      center: cluster.feature.geometry.coordinates,
      size: cluster.feature.properties.point_count,
      zoom: await source.getClusterExpansionZoom(id),
      leaves: leaves.map((leaf) => `Point ${leaf.properties.id}`),
    };
  });

  await page.mouse.click(target.x, target.y);
  await page.waitForFunction((zoom) => {
    const map = window.HoloMap.map("clusters");
    return !map.isMoving() && Math.abs(map.getZoom() - zoom) < 1e-6;
  }, target.zoom, { timeout: 5000 });

  const camera = await page.evaluate(() => {
    const map = window.HoloMap.map("clusters");
    return { center: map.getCenter().toArray(), zoom: map.getZoom() };
  });
  record("clustering: a click on a cluster zoomed in to where it breaks apart",
    Math.abs(camera.zoom - target.zoom) < 1e-6 &&
      Math.abs(camera.center[0] - target.center[0]) < 1e-6 &&
      Math.abs(camera.center[1] - target.center[1]) < 1e-6,
    `zoom ${target.zoom}, ${JSON.stringify(camera)}`);

  await page.locator("#cluster-leaves li").first().waitFor({ timeout: 5000 });
  const listed = await page.locator("#cluster-leaves li").allInnerTexts();
  const size = await page.locator("#cluster-size").innerText();
  const truncated = await page.locator("#cluster-leaves-truncated").count();
  record("clustering: on_click listed the cluster's first ten points, as MapLibre holds them",
    JSON.stringify(listed) === JSON.stringify(target.leaves) &&
      size.includes(`${target.size} points`) &&
      truncated === (target.size > 10 ? 1 : 0),
    `${target.size} points, listed ${listed.length}, truncated note ${truncated}`);
  record("clustering: nothing errored while expanding and listing",
    consoleErrors.length === errorsBefore, consoleErrors.slice(errorsBefore, errorsBefore + 2).join(" | "));
});

// --- live data: incremental GeoJSON and update_geojson/3 ---------------------
// With `incremental`, a move of fifty vehicles must reach MapLibre's
// updateData as fifty updates, with no setData, on the same source, and the
// source must then hold what the page's state says. A feed update through
// HoloMap.API.update_geojson/3 must reach updateData without changing the
// page's data, and the next move through state must put every vehicle back
// where the state has it. Without `incremental`, the move goes through
// setData.
await page.goto(`${BASE}/live`, { waitUntil: "domcontentloaded" });
await waitForMap("fleet");
await page.waitForFunction(() => window.HoloMap.map("fleet")?.loaded(), null, { timeout: 30000 });
await page.waitForTimeout(1500);
const liveBefore = consoleErrors.length;

// Records what the runtime hands the source, and resolves once the source
// reports its new content and the map is at rest again.
await page.evaluate(() => {
  const map = window.HoloMap.map("fleet");
  const source = map.getSource("fleet");
  window.__liveSource = source;
  window.__liveCalls = [];

  for (const method of ["setData", "updateData"]) {
    const original = source[method];
    source[method] = function (argument) {
      window.__liveCalls.push(
        method === "setData"
          ? ["setData", argument.features.length]
          : ["updateData", ["remove", "add", "update"].map((key) => (argument[key] || []).length)],
      );
      return original.apply(this, arguments);
    };
  }

  window.__liveSettled = () =>
    new Promise((resolve) => {
      const onData = (event) => {
        if (event.sourceId === "fleet" && event.sourceDataType === "content") {
          map.off("sourcedata", onData);
          map.once("idle", resolve);
        }
      };
      map.on("sourcedata", onData);
    });
});

// What the source holds against what the page declares, vehicle by vehicle.
const liveState = () =>
  page.evaluate(async () => {
    const map = window.HoloMap.map("fleet");
    const element = document.querySelector('[data-hm="source"][data-hm-map="fleet"]');
    const declared = JSON.parse(element.getAttribute("data-hm-spec")).data.features;
    const held = new Map((await map.getSource("fleet").getData()).features.map((f) => [f.id, f]));
    const differ = declared.filter(
      (feature) =>
        JSON.stringify(held.get(feature.id)?.geometry.coordinates) !==
        JSON.stringify(feature.geometry.coordinates),
    );
    const calls = window.__liveCalls.splice(0);

    return {
      calls,
      same: map.getSource("fleet") === window.__liveSource,
      declared: declared.length,
      held: held.size,
      differ: differ.length,
      drawn: map.queryRenderedFeatures({ layers: ["vehicles"] }).length,
    };
  });

async function liveClick(name) {
  const settled = page.evaluate(() => window.__liveSettled());
  await page.getByRole("button", { name, exact: true }).click();
  await settled;
  return liveState();
}

await step("live data: incremental and update_geojson/3", async () => {
  const moved = await liveClick("Move 50 vehicles");
  record("live data: a move of fifty vehicles reaches updateData as fifty updates, with no setData",
    JSON.stringify(moved.calls) === JSON.stringify([["updateData", [0, 0, 50]]]), JSON.stringify(moved.calls));
  record("live data: the source stays the same object and holds the state's vehicles",
    moved.same && moved.held === 1500 && moved.differ === 0, JSON.stringify(moved));
  record("live data: the vehicles still draw", moved.drawn > 0, String(moved.drawn));

  const fed = await liveClick("Send a feed update");
  record("live data: a feed update reaches updateData as fifty updates",
    JSON.stringify(fed.calls) === JSON.stringify([["updateData", [0, 0, 50]]]), JSON.stringify(fed.calls));
  record("live data: the feed moves fifty vehicles away from the page's data, which stays",
    fed.differ === 50 && fed.declared === 1500 && fed.held === 1500, JSON.stringify(fed));

  // The move picks up vehicles 100 to 149, and the feed moved 75 to 124:
  // 75 updates, the feed's vehicles outside the move going back.
  const back = await liveClick("Move 50 vehicles");
  record("live data: the next move through state wins, with one diff from what the source held",
    JSON.stringify(back.calls) === JSON.stringify([["updateData", [0, 0, 75]]]), JSON.stringify(back.calls));
  record("live data: every vehicle is back where the state has it", back.differ === 0 && back.held === 1500,
    JSON.stringify(back));

  await page.getByRole("button", { name: "Turn incremental off", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#live-mode")?.textContent.includes("off"));
  const whole = await liveClick("Move 50 vehicles");
  record("live data: without incremental a move goes through setData",
    JSON.stringify(whole.calls) === JSON.stringify([["setData", 1500]]), JSON.stringify(whole.calls));
  record("live data: the source holds the state's vehicles", whole.differ === 0 && whole.same,
    JSON.stringify(whole));

  // The WebGL context lost while MapLibre's worker has a diff: the snapshot
  // MapLibre builds the style again from is what serialize() reported at the
  // loss, which leaves the diff out, and the runtime sets the state's data
  // again on the rebuilt source. The context goes as soon as updateData
  // returns, before the worker can answer.
  await page.getByRole("button", { name: "Turn incremental on", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#live-mode")?.textContent.includes("on"));
  await page.evaluate(() => {
    const map = window.HoloMap.map("fleet");
    const source = map.getSource("fleet");
    const original = source.updateData;
    window.__liveContext = map.painter.context.gl.getExtension("WEBGL_lose_context");
    window.__liveRestored = false;
    map.once("webglcontextrestored", () => map.once("idle", () => { window.__liveRestored = true; }));

    source.updateData = function () {
      source.updateData = original;
      const result = original.apply(this, arguments);
      window.__liveContext.loseContext();
      return result;
    };
  });
  await page.getByRole("button", { name: "Move 50 vehicles", exact: true }).click();
  await page.waitForFunction(() => !window.HoloMap.map("fleet").style, null, { timeout: 10000 });

  // How many of the state's vehicles the snapshot has somewhere else.
  const snapshotDiffers = await page.evaluate(() => {
    const element = document.querySelector('[data-hm="source"][data-hm-map="fleet"]');
    const declared = JSON.parse(element.getAttribute("data-hm-spec")).data.features;
    const snapshot = window.HoloMap.map("fleet")._lostContextSnapshot.style.sources.fleet.data;
    const held = new Map(snapshot.features.map((feature) => [feature.id, feature]));

    return declared.filter(
      (feature) =>
        JSON.stringify(held.get(feature.id)?.geometry.coordinates) !==
        JSON.stringify(feature.geometry.coordinates),
    ).length;
  });
  record("live data: MapLibre's snapshot at the loss left out the fifty moves in flight",
    snapshotDiffers === 50, String(snapshotDiffers));

  await page.evaluate(() => window.__liveContext.restoreContext());
  await page.waitForFunction(() => window.__liveRestored, null, { timeout: 15000 });
  const restored = await liveState();
  record("live data: the source MapLibre built again holds the state's vehicles",
    !restored.same && restored.held === 1500 && restored.differ === 0 && restored.drawn > 0,
    JSON.stringify(restored));
});
record("live data: nothing logged an error", consoleErrors.length === liveBefore,
  consoleErrors.slice(liveBefore, liveBefore + 2).join(" | "));

// --- raster: tile URLs changed in place --------------------------------------
// The tile buttons change the raster source's `tiles`, which goes through
// setTiles: the source and its layer must be the objects MapLibre held
// before, and the source must hold the new URL, then the old one again.
await step("raster: a tiles change set the source's tiles in place", async () => {
  await page.goto(`${BASE}/raster`, { waitUntil: "domcontentloaded" });
  await waitForMap("raster");
  await page.waitForTimeout(2000);
  const objects = () => page.evaluate(() => {
    const map = window.HoloMap.map("raster");
    return { tiles: map.getSource("osm").tiles, layers: map.getLayersOrder() };
  });
  await page.evaluate(() => {
    const map = window.HoloMap.map("raster");
    window.__rasterObjects = [map.getSource("osm"), map.getLayer("osm-layer")];
  });
  const kept = () => page.evaluate(() => {
    const map = window.HoloMap.map("raster");
    return map.getSource("osm") === window.__rasterObjects[0] &&
      map.getLayer("osm-layer") === window.__rasterObjects[1];
  });
  const start = await objects();

  await page.getByRole("button", { name: "Topographic tiles" }).click();
  await page.waitForTimeout(1000);
  const topographic = await objects();
  const keptOnce = await kept();
  await page.getByRole("button", { name: "Standard tiles" }).click();
  await page.waitForTimeout(1000);
  const standard = await objects();

  record("raster: the new tile URL reached the source",
    JSON.stringify(topographic.tiles) === JSON.stringify(["https://tile.opentopomap.org/{z}/{x}/{y}.png"]),
    JSON.stringify(topographic.tiles));
  record("raster: the source and its layer stayed the same objects, in their order",
    keptOnce && await kept() && JSON.stringify(standard.layers) === JSON.stringify(start.layers),
    JSON.stringify(standard.layers));
  record("raster: the first tile URL came back", JSON.stringify(standard.tiles) === JSON.stringify(start.tiles),
    JSON.stringify(standard.tiles));
});

// --- camera: the imperative API reaches MapLibre ----------------------------
await page.goto(`${BASE}/camera`, { waitUntil: "domcontentloaded" });
await waitForMap("camera");
await page.waitForTimeout(1500);
await page.getByRole("button", { name: "Kyoto" }).click();
await page.waitForTimeout(3000);
const flew = await page.locator(".controls span").first().innerText();
record("camera: fly_to ran and the action updated state", flew.includes("Kyoto"), flew);

// --- camera page: handler settings on the turntable map ---------------------
// drag_rotate={%{around: @pivot}}: a right-button drag turns the map about the
// point under the pointer where the drag starts, which keeps its place on
// screen, and about the centre, the same drag carries that point away. Each
// drag is held still before its release, so no glide follows it.
await page.waitForFunction(() => window.HoloMap.map("turntable")?.isStyleLoaded(), null,
  { timeout: 30000 });

const turntable = (target, fn, arg = null) => target.evaluate(({ body, arg }) =>
  new Function("map", "arg", body)(window.HoloMap.map("turntable"), arg),
{ body: `return (${fn})(map, arg);`, arg });
const turnedBy = (from, to) => Math.abs(((to - from + 540) % 360) - 180);
const level = (target) => turntable(target, (map) => map.jumpTo({ bearing: 0, pitch: 0 }));

async function dragFrom(offset) {
  await page.locator("#hm--turntable").scrollIntoViewIfNeeded();
  await level(page);
  const box = await page.locator("#hm--turntable").boundingBox();
  const start = { x: box.x + offset.x, y: box.y + offset.y };
  const pivot = await turntable(page, (map, at) => map.unproject([at.x, at.y]).toArray(), offset);

  await page.mouse.move(start.x, start.y);
  await page.mouse.down({ button: "right" });
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(start.x + step * 10, start.y);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(300);
  await page.mouse.up({ button: "right" });
  await page.waitForTimeout(800);

  return turntable(page, (map, { pivot, offset }) => {
    const now = map.project(pivot);
    return { drift: Math.hypot(now.x - offset.x, now.y - offset.y), bearing: map.getBearing() };
  }, { pivot, offset });
}

await step("turntable: drag_rotate around the pointer", async () => {
  const box = await page.locator("#hm--turntable").boundingBox();
  const offset = { x: box.width * 0.25, y: box.height / 2 };

  const aboutPointer = await dragFrom(offset);
  record("turntable: drag_rotate around the pointer turned the map about the drag's start",
    turnedBy(0, aboutPointer.bearing) > 10 && aboutPointer.drift < 3,
    JSON.stringify(aboutPointer));

  await page.getByRole("button", { name: "Turn about the centre" }).click();
  await page.waitForTimeout(800);
  const aboutCentre = await dragFrom(offset);
  record("turntable: around the centre, the same drag carried that point away",
    turnedBy(0, aboutCentre.bearing) > 10 && aboutCentre.drift > 20,
    JSON.stringify(aboutCentre));
});

// keyboard={%{rotation: false}}: Shift with an arrow key turns nothing, and
// the arrow keys still pan. Rotation let back in, the same keys turn it.
const keyboardTurn = async (target, key) => {
  await target.locator("#hm--turntable canvas").focus();
  const before = await turntable(target, (map) => ({
    bearing: map.getBearing(), center: map.getCenter().toArray(),
  }));
  await target.keyboard.press(key);
  await target.waitForTimeout(800);
  const after = await turntable(target, (map) => ({
    bearing: map.getBearing(), center: map.getCenter().toArray(),
  }));
  return {
    turned: turnedBy(before.bearing, after.bearing),
    panned: Math.abs(after.center[0] - before.center[0]),
  };
};

await step("turntable: keyboard rotation", async () => {
  await level(page);
  const shifted = await keyboardTurn(page, "Shift+ArrowRight");
  const arrow = await keyboardTurn(page, "ArrowRight");
  record("turntable: keyboard={%{rotation: false}} kept Shift and an arrow from turning the map",
    shifted.turned < 0.01, JSON.stringify(shifted));
  record("turntable: the arrow keys still panned it", arrow.panned > 0.1 && arrow.turned < 0.01,
    JSON.stringify(arrow));

  await page.getByRole("button", { name: "Let keyboard turn the map" }).click();
  await page.waitForTimeout(800);
  const turned = await keyboardTurn(page, "Shift+ArrowRight");
  record("turntable: with rotation let back in, Shift and an arrow turned it by MapLibre's step",
    Math.abs(turned.turned - 15) < 0.5, JSON.stringify(turned));
});

// touch_zoom_rotate={%{rotation: false}}: two fingers turning about the
// map's centre turn nothing, in a page that has touch, through the touch
// events Chromium dispatches for CDP's Input.dispatchTouchEvent. Rotation
// let back in for touch alone, the same gesture turns the map while the
// keyboard still does not.
await step("turntable: touch rotation", async () => {
  const touchContext = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    hasTouch: true,
  });
  const touchPage = await touchContext.newPage();
  touchPage.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));
  await touchPage.goto(`${BASE}/camera`, { waitUntil: "domcontentloaded" });
  await touchPage.waitForFunction(() => window.HoloMap?.map?.("turntable")?.isStyleLoaded(), null,
    { timeout: 30000 });
  await touchPage.locator("#hm--turntable").scrollIntoViewIfNeeded();
  await touchPage.waitForTimeout(1000);
  const cdp = await touchContext.newCDPSession(touchPage);

  // Two fingers 160 pixels apart, turned 45 degrees about the map's centre.
  const twoFingerTurn = async () => {
    await level(touchPage);
    const box = await touchPage.locator("#hm--turntable").boundingBox();
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    const fingers = (angle) => [0, Math.PI].map((side, id) => ({
      x: x + 80 * Math.cos(angle + side), y: y + 80 * Math.sin(angle + side), id,
    }));
    const before = await turntable(touchPage, (map) => map.getBearing());
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(0) });
    for (let step = 1; step <= 15; step++) {
      await cdp.send("Input.dispatchTouchEvent",
        { type: "touchMove", touchPoints: fingers((Math.PI / 4) * (step / 15)) });
      await touchPage.waitForTimeout(16);
    }
    await touchPage.waitForTimeout(300);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await touchPage.waitForTimeout(800);
    return turnedBy(before, await turntable(touchPage, (map) => map.getBearing()));
  };

  const offTurn = await twoFingerTurn();
  record("turntable: touch_zoom_rotate={%{rotation: false}} kept two fingers from turning the map",
    offTurn < 0.01, `${offTurn.toFixed(2)} degrees`);

  await touchPage.getByRole("button", { name: "Let touch turn the map" }).click();
  await touchPage.waitForTimeout(800);
  const onTurn = await twoFingerTurn();
  const keyboard = await keyboardTurn(touchPage, "Shift+ArrowRight");
  record("turntable: touch rotation let in on its own turned the map, the keyboard still did not",
    onTurn > 10 && keyboard.turned < 0.01,
    `touch ${onTurn.toFixed(2)} degrees, keyboard ${keyboard.turned.toFixed(2)}`);

  await touchContext.close();
});

// --- styles: a style change keeps what the components declared -------------
// Bright and Positron share their sprite, glyphs and sources, so MapLibre
// diffs one into the other, and the runtime carries the page's own sources
// and layers into the new style. The plain style sets `centerAltitude`, which
// MapLibre cannot diff, so it builds that style from scratch and the runtime
// declares everything again; HoloMap.API.set_style/3 with `diff: false` asks
// for the same.
const requested = [];
const noteRequest = (request) => requested.push(request.url());
const styleWarnings = [];
const noteWarning = (m) => { if (m.type() === "warning") styleWarnings.push(m.text()); };
page.on("request", noteRequest);
page.on("console", noteWarning);

// The requests for the basemaps' sprite and glyphs, from the `from`th on.
const sharedRequests = (from = 0) => requested.slice(from).filter((url) =>
  url.startsWith("https://tiles.openfreemap.org/sprites/") ||
  url.startsWith("https://tiles.openfreemap.org/fonts/"));

// Notes the map's sources as they are now, so a later read tells whether they
// are the same objects, puts feature state on a station, and counts from the
// first call on the styles MapLibre starts building from scratch, which
// MapLibre announces with `styledataloading` and a diff does not.
const probeStyles = () => page.evaluate(() => {
  const map = window.HoloMap.map("styles");
  if (!window.__styleProbe) {
    window.__styleProbe = { rebuilds: 0 };
    map.on("styledataloading", () => { window.__styleProbe.rebuilds += 1; });
  }
  window.__styleProbe.sources = {
    stations: map.getSource("stations"),
    dem: map.getSource("dem"),
    openmaptiles: map.getSource("openmaptiles"),
  };
  map.setFeatureState({ source: "stations", id: 1 }, { picked: true });
});

const stylesState = () => page.evaluate(() => {
  const map = window.HoloMap.map("styles");
  const { rebuilds, sources } = window.__styleProbe;
  return {
    rebuilds,
    order: map.getLayersOrder(),
    sameStations: map.getSource("stations") === sources.stations,
    sameDem: map.getSource("dem") === sources.dem,
    sameBasemap: map.getSource("openmaptiles") === sources.openmaptiles,
    image: map.hasImage("station"),
    terrain: map.getTerrain(),
    sky: map.getSky(),
    picked: map.getFeatureState({ source: "stations", id: 1 }).picked === true,
  };
});

// Waits until the map holds the basemap layer `layer`, or with none the plain
// style, and everything the page declared.
const settledOn = (layer) => page.waitForFunction((layer) => {
  const map = window.HoloMap.map("styles");
  const basemap = layer ? map.getLayer(layer) : map.getLayersOrder().length === 3;
  return Boolean(basemap && map.getLayer("stations-halo") && map.getLayer("stations-label") &&
    map.hasImage("station") && map.getTerrain() && map.getSky());
}, layer, { timeout: 30000 });

// The halo directly beneath `anchor`, the station labels on top.
const placed = (order, anchor) =>
  order.indexOf("stations-halo") === order.indexOf(anchor) - 1 && order.at(-1) === "stations-label";
const declared = (state) => state.image && state.terrain?.source === "dem" &&
  state.sky?.["sky-color"] === "#199EF3";

await step("styles: the page loads", async () => {
  await page.goto(`${BASE}/styles`, { waitUntil: "domcontentloaded" });
  await waitForMap("styles");
  await settledOn("waterway_line_label");
  // The sprite and the glyphs the first view needs.
  await page.waitForTimeout(4000);
  await probeStyles();
});

await step("styles: Bright to Positron", async () => {
  const before = sharedRequests();
  const from = requested.length;
  await page.getByRole("button", { name: "Positron" }).click();
  await settledOn("highway_major_inner");
  await page.waitForTimeout(4000);
  const state = await stylesState();
  const again = sharedRequests(from).filter((url) => before.includes(url));
  record("styles: MapLibre diffed Bright into Positron, building no new style",
    state.rebuilds === 0, `${state.rebuilds} built`);
  record("styles: the declared and the shared sources stayed the same objects",
    state.sameStations && state.sameDem && state.sameBasemap,
    JSON.stringify([state.sameStations, state.sameDem, state.sameBasemap]));
  record("styles: no sprite or glyph requested before the change was requested again",
    before.length > 0 && again.length === 0,
    `${before.length} before, ${sharedRequests(from).length} after, ${again.length} again ${again.slice(0, 2).join(" ")}`);
  record("styles: the halo is beneath waterway_line_label and the labels on top",
    placed(state.order, "waterway_line_label"), state.order.slice(-4).join(", "));
  record("styles: the image, terrain and sky stayed", declared(state),
    JSON.stringify([state.image, state.terrain, state.sky]).slice(0, 120));
  record("styles: feature state on a declared source survived the diff", state.picked);
});

await step("styles: Positron to the plain style", async () => {
  const from = requested.length;
  await page.getByRole("button", { name: "Plain (built from scratch)" }).click();
  await settledOn(null);
  await page.waitForTimeout(3000);
  const state = await stylesState();
  record("styles: MapLibre could not diff the plain style and built it from scratch",
    state.rebuilds === 1 && styleWarnings.some((text) => text.includes("Unimplemented: setCenterAltitude")),
    `${state.rebuilds} built; ${styleWarnings.slice(-1)[0]?.slice(0, 80)}`);
  record("styles: the declared sources were declared again, as new objects",
    !state.sameStations && !state.sameDem);
  record("styles: the declared layers were declared again, in order",
    JSON.stringify(state.order) === JSON.stringify(["background", "stations-halo", "stations-label"]),
    state.order.join(", "));
  record("styles: the image, terrain and sky were declared again", declared(state),
    JSON.stringify([state.image, state.terrain, state.sky]).slice(0, 120));
  record("styles: a style built from scratch requested the shared sprite again",
    sharedRequests(from).some((url) => url.includes("/sprites/")), `${sharedRequests(from).length} requests`);
});

await step("styles: the plain style to Bright, then a reload with diff: false", async () => {
  await probeStyles();
  await page.getByRole("button", { name: "Bright" }).click();
  await settledOn("waterway_line_label");
  await page.waitForTimeout(2500);
  let state = await stylesState();
  record("styles: MapLibre diffed the plain style into Bright, the halo beneath waterway_line_label",
    state.rebuilds === 1 && state.sameStations && placed(state.order, "waterway_line_label"),
    `${state.rebuilds} built; ${state.order.slice(-4).join(", ")}`);

  await page.getByRole("button", { name: "Reload from scratch (imperative)" }).click();
  await page.waitForFunction(() => window.__styleProbe.rebuilds === 2, null, { timeout: 15000 });
  await settledOn("waterway_line_label");
  await page.waitForTimeout(2500);
  state = await stylesState();
  record("styles: set_style/3 with diff: false built the style from scratch and declared everything again",
    state.rebuilds === 2 && !state.sameStations && placed(state.order, "waterway_line_label") && declared(state),
    `${state.rebuilds} built; ${state.order.slice(-4).join(", ")}`);
});

// The 404 is held back a moment, so that MapLibre can report an error of its
// own while the change waits: a layer removed that the style does not hold.
// The page has no on_error, so both reach the console, the runtime logging
// what MapLibre would have logged without its listener.
const MISSING_STYLE = "**/styles/missing.json";
const haloColor = () =>
  page.evaluate(() => window.HoloMap.map("styles").getPaintProperty("stations-halo", "circle-color"));

await step("styles: a style that is not there", async () => {
  const from = consoleErrors.length;
  await page.route(MISSING_STYLE, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fulfill({ status: 404, contentType: "text/plain", body: "not here" });
  });

  await page.getByRole("button", { name: "A style that is not there" }).click();
  await page.waitForTimeout(400);
  const during = await haloColor();
  // Read in the page as the error is fired: Playwright hands the evaluation
  // back only once the held-back 404 has been answered.
  const stillHeld = await page.evaluate(() => {
    const map = window.HoloMap.map("styles");
    const before = map.getPaintProperty("stations-halo", "circle-color");
    map.removeLayer("no-such-layer");
    return map.getPaintProperty("stations-halo", "circle-color") === before;
  });
  await page.waitForTimeout(200);
  const unrelatedLogged = consoleErrors.slice(from)
    .filter((text) => text.includes('Cannot remove non-existing layer "no-such-layer"')).length;

  await page.waitForFunction(() =>
    window.HoloMap.map("styles").getPaintProperty("stations-halo", "circle-color") === "#16a34a",
  null, { timeout: 10000 });
  const after = await page.evaluate(() => {
    const map = window.HoloMap.map("styles");
    return { basemap: Boolean(map.getLayer("waterway_line_label")), order: map.getLayersOrder() };
  });
  const logged = consoleErrors.splice(from);
  await page.unroute(MISSING_STYLE);

  record("styles: a change made with a style that fails to load waits for it, then reaches the basemap the map kept",
    during === "#f59e0b" && stillHeld && after.basemap && placed(after.order, "waterway_line_label"),
    JSON.stringify({ during, stillHeld, basemap: after.basemap }));
  record("styles: MapLibre's 404 for the style reached the console",
    logged.some((text) => text.includes("AJAXError") && text.includes("404")),
    (logged.find((text) => text.includes("AJAXError")) || logged.join(" | ")).slice(0, 120));
  record("styles: an error unrelated to the style change was logged once while the change waited",
    unrelatedLogged === 1, `${unrelatedLogged} logged`);
});

// Positron, Bright and Positron again, asked for in quick succession, with
// Bright's style answered last. MapLibre aborts the first request when the
// second change comes, and the aborted request then forgets the second one,
// so the third change aborts nothing and MapLibre diffs Bright whenever it
// arrives (_diffStyle in src/ui/map.ts). The map must end on Positron, the
// last style asked for, with the page's sources and layers in place.
const QUICK_STYLES = /tiles\.openfreemap\.org\/styles\/(positron|bright)$/;

await step("styles: three quick changes, the second answered last", async () => {
  await probeStyles();
  const rebuildsBefore = (await stylesState()).rebuilds;
  const held = { positron: [300, 200], bright: [2500] };
  const answered = [];

  await page.route(QUICK_STYLES, async (route) => {
    const name = route.request().url().endsWith("/positron") ? "positron" : "bright";
    const delay = held[name].shift() ?? 0;
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, delay));
    // MapLibre has aborted the first request by then.
    await route.fulfill({ response }).catch(() => {});
    answered.push(name);
  });

  const forgot = [];
  for (const [name, wait] of [["Positron", 100], ["Bright", 400], ["Positron", 0]]) {
    await page.getByRole("button", { name, exact: true }).click();
    await page.waitForTimeout(wait);
    forgot.push(await page.evaluate(() => window.HoloMap.map("styles")._diffStyleRequest === null));
  }

  for (let waited = 0; answered.length < 3 && waited < 15000; waited += 250) {
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(2500);
  await page.unroute(QUICK_STYLES);

  const end = await page.evaluate(() => {
    const map = window.HoloMap.map("styles");
    return {
      positron: Boolean(map.getLayer("landuse_residential")),
      bright: Boolean(map.getLayer("landuse-residential")),
      asked: document.querySelector(".controls span")?.textContent.trim(),
    };
  });
  const state = await stylesState();

  record("styles: MapLibre forgot the second change's request once the first one's ended",
    JSON.stringify(forgot) === JSON.stringify([false, true, false]), JSON.stringify(forgot));
  record("styles: three quick changes end on Positron, the last asked for, though Bright arrived last",
    answered.length === 3 && answered.at(-1) === "bright" && end.positron && !end.bright &&
      end.asked === "style positron",
    JSON.stringify({ answered, ...end }));
  record("styles: through them the page's sources stayed the same objects, its layers in place",
    state.rebuilds === rebuildsBefore && state.sameStations && state.sameDem &&
      placed(state.order, "waterway_line_label") && declared(state),
    `${state.rebuilds - rebuildsBefore} built; ${state.order.slice(-4).join(", ")}`);
});

page.off("request", noteRequest);
page.off("console", noteWarning);

// --- global state: one value restyles every layer that reads it -------------
// The circles and labels read `theme` and `min_population` with the
// `global-state` expression, and their paint and filter never change. So a
// state change has to reach MapLibre as one setGlobalStateProperty call and
// nothing else, and MapLibre has to draw the result: the circles' colour as a
// queried feature reports it, and the cities its filter lets through. Each
// basemap declares its own default for `min_population`, 0 and 10 million.
const LIGHT = [29, 78, 216];
const DARK = [251, 191, 36];

// Counts the calls that change the map's style, from here on.
const watchStateCalls = () => page.evaluate(() => {
  const map = window.HoloMap.map("state");
  window.__stateCalls = [];
  for (const name of ["setGlobalStateProperty", "setPaintProperty", "setLayoutProperty", "setFilter"]) {
    const original = map[name].bind(map);
    map[name] = (...args) => { window.__stateCalls.push([name, ...args]); return original(...args); };
  }
  window.__stateRebuilds = 0;
  map.on("styledataloading", () => { window.__stateRebuilds += 1; });
});

const globalState = () => page.evaluate(() => {
  const map = window.HoloMap.map("state");
  const features = map.queryRenderedFeatures({ layers: ["cities-circles"] });
  const color = features[0]?.layer.paint["circle-color"];
  return {
    state: { ...map.getGlobalState() },
    cities: new Set(features.map((feature) => feature.properties.name)).size,
    color: color ? [color.r, color.g, color.b].map((c) => Math.round(c * 255)) : null,
    paint: map.getPaintProperty("cities-circles", "circle-color"),
    filter: map.getFilter("cities-circles"),
    calls: window.__stateCalls,
    rebuilds: window.__stateRebuilds,
    slate: map.getPaintProperty("borders", "line-width") === 1.5,
  };
});

// Waits until the map draws `cities` cities in `color`, with `state` held.
const drawn = (state, cities, color) => page.waitForFunction(({ state, cities, color }) => {
  const map = window.HoloMap.map("state");
  const features = map.queryRenderedFeatures({ layers: ["cities-circles"] });
  const painted = features[0]?.layer.paint["circle-color"];
  const held = map.getGlobalState();
  return Object.entries(state).every(([name, value]) => held[name] === value) &&
    new Set(features.map((feature) => feature.properties.name)).size === cities &&
    painted && [painted.r, painted.g, painted.b].every((c, i) => Math.round(c * 255) === color[i]);
}, { state, cities, color }, { timeout: 15000 });

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

await step("global state: the page draws with its global state on first render", async () => {
  await page.goto(`${BASE}/state`, { waitUntil: "domcontentloaded" });
  await waitForMap("state");
  await drawn({ theme: "light", min_population: 5_000_000 }, 14, LIGHT);
  const s = await globalState();
  record("global state: the first render filtered the cities over 5 million and drew them light",
    s.cities === 14 && same(s.color, LIGHT), `${s.cities} cities, ${JSON.stringify(s.color)}`);
  await watchStateCalls();
});

await step("global state: a theme change", async () => {
  const paint = (await globalState()).paint;
  await page.getByRole("button", { name: "Dark", exact: true }).click();
  await drawn({ theme: "dark" }, 14, DARK);
  const s = await globalState();
  record("global state: Dark reached MapLibre as one setGlobalStateProperty and nothing else",
    same(s.calls, [["setGlobalStateProperty", "theme", "dark"]]), JSON.stringify(s.calls));
  record("global state: the circles were drawn dark with their paint left as it was",
    same(s.color, DARK) && same(s.paint, paint), JSON.stringify([s.color, s.paint]));
});

await step("global state: a threshold change, then the style's default", async () => {
  await page.getByRole("button", { name: "Over 20 million" }).click();
  await drawn({ min_population: 20_000_000 }, 6, DARK);
  let s = await globalState();
  record("global state: Over 20 million filtered the cities without a setFilter",
    s.cities === 6 && same(s.calls.slice(1), [["setGlobalStateProperty", "min_population", 20_000_000]]),
    `${s.cities} cities, ${JSON.stringify(s.calls.slice(1))}`);

  await page.getByRole("button", { name: "Style default" }).click();
  await drawn({ min_population: 0 }, 17, DARK);
  s = await globalState();
  record("global state: taking min_population out set it back to the basemap's default of 0",
    s.cities === 17 && same(s.calls.slice(2), [["setGlobalStateProperty", "min_population", null]]),
    `${s.cities} cities, ${JSON.stringify(s.calls.slice(2))}`);
});

await step("global state: through a style change", async () => {
  await page.getByRole("button", { name: "Slate basemap" }).click();
  await page.waitForFunction(() => window.HoloMap.map("state").getPaintProperty("borders", "line-width") === 1.5,
    null, { timeout: 15000 });
  await drawn({ theme: "dark", min_population: 10_000_000 }, 10, DARK);
  let s = await globalState();
  record("global state: MapLibre diffed Slate in, which kept the theme and took its own default threshold",
    s.rebuilds === 0 && s.slate && s.cities === 10 && same(s.color, DARK),
    `${s.rebuilds} built, ${s.cities} cities, ${JSON.stringify(s.state)}`);

  await page.getByRole("button", { name: "Over 5 million" }).click();
  await drawn({ min_population: 5_000_000 }, 14, DARK);
  await page.getByRole("button", { name: "Paper basemap" }).click();
  await page.waitForFunction(() => window.HoloMap.map("state").getPaintProperty("borders", "line-width") === undefined,
    null, { timeout: 15000 });
  await drawn({ theme: "dark", min_population: 5_000_000 }, 14, DARK);
  s = await globalState();
  record("global state: back on Paper, the theme and the threshold the page set held",
    !s.slate && s.cities === 14 && same(s.color, DARK), `${s.cities} cities, ${JSON.stringify(s.state)}`);
  record("global state: no paint, layout or filter was sent through it all",
    s.calls.every(([name]) => name === "setGlobalStateProperty"), JSON.stringify(s.calls.map(([name]) => name)));
});

// --- projection: the prop, the globe button, and a style change -------------
// The page writes each on_projection_transition into its status line, so
// the count there is how many reports reached the application. Whether the
// map draws a globe is read from MapLibre's own projection object, as no
// public method says so.
const projectionState = () => page.evaluate(() => {
  const map = window.HoloMap.map("projection");
  return {
    type: map.getProjection()?.type ?? null,
    globe: map.style.projection.useGlobeRendering,
    status: document.querySelector(".projection-status").innerText,
    sky: Boolean(map.getSky()),
    setStyles: window.__projectionProbe.setStyles,
    rebuilds: window.__projectionProbe.rebuilds,
  };
});

// The number of reports the status line counts, and the last one.
const reports = (s) => Number(/(\d+) reports/.exec(s.status)?.[1] ?? -1);
const lastReport = (s) => /Last reported: ([^,]+),/.exec(s.status)?.[1];

const reportsReach = (count) => page.waitForFunction((count) => {
  const status = document.querySelector(".projection-status").innerText;
  return status.includes(`, ${count} reports.`);
}, count, { timeout: 15000 });

await step("projection: the first projection", async () => {
  await page.goto(`${BASE}/projection`, { waitUntil: "domcontentloaded" });
  await waitForMap("projection");
  await reportsReach(1);
  await page.evaluate(() => {
    const map = window.HoloMap.map("projection");
    window.__projectionProbe = { setStyles: 0, rebuilds: 0 };
    const setStyle = map.setStyle.bind(map);
    map.setStyle = (...args) => { window.__projectionProbe.setStyles += 1; return setStyle(...args); };
    map.on("styledataloading", () => { window.__projectionProbe.rebuilds += 1; });
  });
  await page.waitForTimeout(1500);
  const s = await projectionState();
  record("projection: projection=\"globe\" drew a globe once the first style loaded",
    s.type === "globe" && s.globe, JSON.stringify([s.type, s.globe]));
  record("projection: the first projection was reported once, as the globe", reports(s) === 1 &&
    lastReport(s) === "globe", s.status);
});

await step("projection: the prop changes", async () => {
  await page.getByRole("button", { name: "Mercator" }).click();
  await reportsReach(2);
  let s = await projectionState();
  record("projection: Mercator switched the projection with no style reload, and was reported",
    s.type === "mercator" && !s.globe && s.setStyles === 0 && s.rebuilds === 0 && lastReport(s) === "mercator",
    `${s.type}, ${s.setStyles} setStyle, ${s.status}`);

  await page.getByRole("button", { name: "Globe until zoom 5" }).click();
  await reportsReach(3);
  s = await projectionState();
  record("projection: an expression was accepted, drawing a globe at zoom 1.6",
    Array.isArray(s.type) && s.type[0] === "step" && s.globe, JSON.stringify(s.type));

  await page.evaluate(() => window.HoloMap.map("projection").jumpTo({ zoom: 7 }));
  await page.waitForTimeout(800);
  s = await projectionState();
  const flat = !s.globe;

  // MapLibre keeps an expression's projection when asked for "globe".
  await page.getByRole("button", { name: "Globe", exact: true }).click();
  await reportsReach(4);
  await page.waitForTimeout(800);
  s = await projectionState();
  record("projection: from the expression, flat at zoom 7, Globe drew a real globe, reported once",
    flat && s.type === "globe" && s.globe && reports(s) === 4, `${flat}, ${s.globe}, ${s.status}`);
});

await step("projection: the globe button, then a style change", async () => {
  await page.locator(".maplibregl-ctrl-globe-enabled").click();
  await reportsReach(5);
  let s = await projectionState();
  record("projection: a click on Control.Globe switched to mercator and was reported",
    s.type === "mercator" && lastReport(s) === "mercator" && s.status.startsWith("Prop: globe"), s.status);

  await page.getByRole("button", { name: "Style with its own projection" }).click();
  await reportsReach(6);
  await page.waitForFunction(() => Boolean(window.HoloMap.map("projection").getLayer("borders")), null,
    { timeout: 15000 });
  s = await projectionState();
  record("projection: MapLibre diffed in a style declaring vertical-perspective, and the prop's globe won",
    s.rebuilds === 0 && s.type === "globe" && s.globe && lastReport(s) === "globe" && s.sky,
    `${s.rebuilds} built, ${s.type}, ${s.status}`);

  await page.getByRole("button", { name: "Style's own" }).click();
  await reportsReach(7);
  s = await projectionState();
  record("projection: taking the prop away put the style's own vertical-perspective in place",
    s.type === "vertical-perspective" && lastReport(s) === "vertical-perspective", s.status);
});

await step("projection: styles built from scratch", async () => {
  await page.getByRole("button", { name: "Rebuild from scratch (imperative)" }).click();
  await reportsReach(8);
  let s = await projectionState();
  record("projection: without the prop, a style built from scratch reported its own projection once",
    s.rebuilds === 1 && s.type === "vertical-perspective" && lastReport(s) === "vertical-perspective",
    `${s.rebuilds} built, ${s.status}`);

  await page.getByRole("button", { name: "Globe", exact: true }).click();
  await reportsReach(9);
  await page.getByRole("button", { name: "Rebuild from scratch (imperative)" }).click();
  await reportsReach(10);
  await page.waitForTimeout(1500);
  s = await projectionState();
  record("projection: with the prop, a style built from scratch was put back on the globe, reported once",
    s.rebuilds === 2 && s.type === "globe" && s.globe && reports(s) === 10 && lastReport(s) === "globe" && s.sky,
    `${s.rebuilds} built, ${s.type}, ${s.status}`);
});

// --- controls: geolocation and fullscreen reported as actions ---------------
// The browser's geolocation is Playwright's: a context granted the permission
// answers with the position it was given, and one that was not refuses. The
// page logs each event it receives, newest first, and shows the position.
const SANTIAGO = { longitude: -70.69, latitude: 19.45, accuracy: 25 };
const located = await browser.newContext({
  viewport: { width: 1280, height: 900 }, geolocation: SANTIAGO, permissions: ["geolocation"],
});
const controlsPage = await located.newPage();
controlsPage.on("console", (m) => { if (m.type() === "error") consoleErrors.push("controls: " + m.text()); });
controlsPage.on("pageerror", (e) => consoleErrors.push("controls pageerror: " + e.message));

const controlsLog = () => controlsPage.locator(".log").innerText();
const controlsCamera = () => controlsPage.evaluate(() => {
  const map = window.HoloMap.map("controls");
  return { lng: map.getCenter().lng, lat: map.getCenter().lat, zoom: map.getZoom(), moving: map.isMoving() };
});
const logReads = (pattern) => controlsPage.waitForFunction(
  (source) => new RegExp(source).test(document.querySelector(".log").innerText), pattern.source,
  { timeout: 15000 });
const settled = () => controlsPage.waitForFunction(
  () => !window.HoloMap.map("controls").isMoving(), null, { timeout: 15000 });
const near = (camera, { longitude, latitude }) =>
  Math.abs(camera.lng - longitude) < 0.01 && Math.abs(camera.lat - latitude) < 0.01;

await step("controls: geolocation from an action", async () => {
  await controlsPage.goto(`${BASE}/controls`, { waitUntil: "domcontentloaded" });
  await controlsPage.waitForFunction(() => window.HoloMap?.map?.("controls")?.isStyleLoaded(), null,
    { timeout: 20000 });

  await controlsPage.getByRole("button", { name: "Locate me" }).click();
  await logReads(/geolocate · -70\.69, 19\.45 ±25 m\ntrack start/);
  await settled();
  await controlsPage.waitForTimeout(500);
  const camera = await controlsCamera();
  const status = await controlsPage.locator(".controls-status").innerText();
  record("controls: trigger_geolocate started following and on_geolocate carried the mocked position",
    status.includes("Position: -70.69, 19.45 ±25 m") && status.includes("Following: yes"), status);
  record("controls: the control moved the camera to the position, zoomed to its accuracy",
    near(camera, SANTIAGO) && camera.zoom > 12, JSON.stringify(camera));

  // A watch reports each new position.
  await located.setGeolocation({ longitude: -70.7, latitude: 19.46, accuracy: 40 });
  await logReads(/^geolocate · -70\.7, 19\.46 ±40 m/);
  record("controls: a new position while following was reported again", true);
});

await step("controls: the button stops following", async () => {
  await controlsPage.locator("button.maplibregl-ctrl-geolocate").click();
  await logReads(/^track end/);
  const status = await controlsPage.locator(".controls-status").innerText();
  record("controls: a click on the geolocate button reported on_track_end", status.includes("Following: no"),
    status);
});

await step("controls: a prop change rebuilds the control, and its events still arrive", async () => {
  await controlsPage.evaluate(() => {
    document.querySelector("button.maplibregl-ctrl-geolocate").dataset.probe = "before";
  });
  await controlsPage.getByRole("button", { name: "Stop zooming to the accuracy" }).click();
  await controlsPage.waitForFunction(() => {
    const button = document.querySelector("button.maplibregl-ctrl-geolocate");
    return button && !button.dataset.probe && !button.disabled;
  }, null, { timeout: 10000 });

  await controlsPage.evaluate(() => window.HoloMap.map("controls").jumpTo({ zoom: 6 }));
  const before = (await controlsLog()).split("\n").length;
  await located.setGeolocation(SANTIAGO);
  await controlsPage.getByRole("button", { name: "Locate me" }).click();
  await logReads(/^geolocate · -70\.69, 19\.45 ±25 m\ntrack start/);
  await settled();
  await controlsPage.waitForTimeout(500);
  const camera = await controlsCamera();
  const after = (await controlsLog()).split("\n").length;
  record("controls: the rebuilt control reported on_track_start and on_geolocate",
    after === before + 2, `${before} -> ${after} entries`);
  record("controls: zoom_to_user_accuracy={false} moved the centre and kept the zoom",
    near(camera, SANTIAGO) && Math.abs(camera.zoom - 6) < 0.01, JSON.stringify(camera));
});

await step("controls: fullscreen", async () => {
  await controlsPage.locator("button.maplibregl-ctrl-fullscreen").click();
  await logReads(/^fullscreen enter/);
  // The control's container names the element that holds the status line
  // and the map, which goes fullscreen in place of the map's container.
  const entered = await controlsPage.evaluate(() => {
    const frame = document.getElementById("controls-frame");
    return document.fullscreenElement === frame && frame.contains(document.getElementById("hm--controls"));
  });
  await controlsPage.locator("button.maplibregl-ctrl-shrink").click();
  await logReads(/^fullscreen exit/);
  const left = await controlsPage.evaluate(() => document.fullscreenElement === null);
  record("controls: the fullscreen button made its container fullscreen, reporting on_enter, then on_exit",
    entered && left, `entered ${entered}, left ${left}`);
});

await step("controls: MapLibre's logo", async () => {
  const logo = await controlsPage.evaluate(() => {
    const anchors = document.querySelectorAll("#hm--controls .maplibregl-ctrl-bottom-left a.maplibregl-ctrl-logo");
    return {
      logos: anchors.length,
      compact: anchors.length === 1 && anchors[0].classList.contains("maplibregl-compact"),
      href: anchors[0]?.href ?? null,
    };
  });
  record("controls: HoloMap.Control.Logo put one compact MapLibre logo in the bottom-left corner",
    logo.logos === 1 && logo.compact && logo.href === "https://maplibre.org/", JSON.stringify(logo));
});
await located.close();

await step("controls: a refused permission", async () => {
  const refused = await browser.newContext({ viewport: { width: 1280, height: 900 }, geolocation: SANTIAGO });
  const refusedPage = await refused.newPage();
  await refusedPage.goto(`${BASE}/controls`, { waitUntil: "domcontentloaded" });
  await refusedPage.waitForFunction(() => window.HoloMap?.map?.("controls")?.isStyleLoaded(), null,
    { timeout: 20000 });
  await refusedPage.getByRole("button", { name: "Locate me" }).click();
  const notice = await refusedPage.getByRole("alert").innerText({ timeout: 15000 });
  record("controls: a refused permission reached on_error with code 1 and the browser's message",
    notice.includes("(code 1)") && /denied/i.test(notice), notice);
  await refused.close();
});

// --- events: a throttled move, loading per source, a missing icon, a context -
// The page writes what each handler received into its status lines. MapLibre's
// own `move` events are counted by a listener the check adds, to compare with
// the actions the throttle let through.
const eventsText = (selector) => page.locator(selector).innerText();

await step("events: loading per source and a missing icon", async () => {
  await page.goto(`${BASE}/events`, { waitUntil: "domcontentloaded" });
  await waitForMap("events");
  await page.waitForFunction(() => {
    const text = document.querySelector(".events-sources").innerText;
    return /Loading: none\./.test(text) && /Loaded: .*ports/.test(text) && /maplibre/.test(text);
  }, null, { timeout: 20000 });
  const sources = await eventsText(".events-sources");
  record("events: on_source_data_loading and on_source_data left every source loaded, the page's own among them",
    sources.includes("Loading: none.") && /Loaded: .*maplibre.*ports/.test(sources), sources);

  await page.waitForFunction(() => document.querySelector(".events-images").innerText.includes("harbour-pin"),
    null, { timeout: 15000 });
  record("events: on_style_image_missing named the icon no image provides",
    (await eventsText(".events-images")) === "Missing images: harbour-pin.", await eventsText(".events-images"));
});

await step("events: a throttled on_move during a drag", async () => {
  await page.evaluate(() => {
    window.__moveProbe = { count: 0, first: 0, last: 0 };
    window.HoloMap.map("events").on("move", () => {
      const probe = window.__moveProbe;
      const now = performance.now();
      probe.count += 1;
      probe.first = probe.first || now;
      probe.last = now;
    });
  });
  const before = Number(/Move actions: (\d+)/.exec(await eventsText(".events-camera"))[1]);
  const box = await page.locator("#hm--events").boundingBox();
  const [x, y] = [box.x + box.width * 0.6, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 300, y + 40, { steps: 40 });
  await page.mouse.up();
  await page.waitForFunction(() => !window.HoloMap.map("events").isMoving(), null, { timeout: 10000 });
  await page.waitForTimeout(800);

  const probe = await page.evaluate(() => window.__moveProbe);
  const camera = await eventsText(".events-camera");
  const actions = Number(/Move actions: (\d+)/.exec(camera)[1]) - before;
  const moving = /Last on_move: ([^.]+\.\d+, [-\d.]+)\./.exec(camera)?.[1];
  const settled = /Last on_move_end: ([^.]+\.\d+, [-\d.]+)\./.exec(camera)?.[1];
  const center = await page.evaluate(() => {
    const c = window.HoloMap.map("events").getCenter();
    return `${Math.round(c.lng * 1e4) / 1e4}, ${Math.round(c.lat * 1e4) / 1e4}`;
  });
  const most = Math.floor((probe.last - probe.first) / 250) + 2;
  record("events: throttle: 250 let at most one on_move through per 250 ms of MapLibre's moves",
    actions >= 2 && actions < probe.count && actions <= most,
    `${actions} actions for ${probe.count} moves over ${Math.round(probe.last - probe.first)} ms, at most ${most}`);
  record("events: the last on_move carried where the camera stopped, as on_move_end did",
    moving === center && settled === center, `${moving} / ${settled} / ${center}`);
});

await step("events: the WebGL context lost and restored", async () => {
  await page.evaluate(() => {
    const gl = window.HoloMap.map("events").painter.context.gl;
    window.__loseContext = gl.getExtension("WEBGL_lose_context");
    window.__loseContext.loseContext();
  });
  await page.waitForFunction(() => document.querySelector(".log").innerText.includes("context lost"), null,
    { timeout: 10000 });
  await page.evaluate(() => window.__loseContext.restoreContext());
  await page.waitForFunction(() => document.querySelector(".log").innerText.includes("context restored"), null,
    { timeout: 10000 });
  record("events: on_webgl_context_lost, then on_webgl_context_restored",
    (await eventsText(".log")) === "context restored\ncontext lost", await eventsText(".log"));
});

// --- javascript: registered layer, control, protocol, transform, resolver ---
// The demo's holo_map_extensions.js, which the layout loads before Hologram's
// runtime, registers a custom WebGL layer, a control, the demo:// protocol, a
// request transform that signs demo:// requests and a resolver that draws
// dots; the page names each from Elixir. The layer's colour is read back
// from the canvas, as the coverage suite reads its layers'.
await page.goto(`${BASE}/javascript`, { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.HoloMap?.map?.("javascript")?.isStyleLoaded(), null,
  { timeout: 30000 });
await page.waitForTimeout(2500);

// Inside the area, away from the towns' dots, and outside it.
const AREA = [-71.3, 18.2];
const OFF_AREA = [-73.5, 18.8];
const TEAL = [15, 118, 110];
const ORANGE = [234, 88, 12];

const extensionPixel = (lngLat) => page.evaluate((lngLat) => new Promise((resolve) => {
  const map = window.HoloMap.map("javascript");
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
}), lngLat);

const closeTo = (colour, [red, green, blue]) =>
  Math.abs(colour[0] - red) < 12 && Math.abs(colour[1] - green) < 12 && Math.abs(colour[2] - blue) < 12;

const extensionState = () => page.evaluate(() => {
  const map = window.HoloMap.map("javascript");
  const legend = document.querySelector("#hm--javascript .demo-legend");
  return {
    order: map.getLayersOrder(),
    type: map.getLayer("area")?.type ?? null,
    same: map.getLayer("area") === window.__areaLayer,
    legend: legend ? legend.textContent : null,
    sameLegend: legend === window.__legendElement,
  };
});

await step("javascript: the registered layer, control, protocol, transform and resolver", async () => {
  await page.evaluate(() => {
    window.__areaLayer = window.HoloMap.map("javascript").getLayer("area");
    window.__legendElement = document.querySelector("#hm--javascript .demo-legend");
  });

  let state = await extensionState();
  record("javascript: HoloMap.Layer.Custom reached MapLibre as a custom layer, beneath the towns",
    state.type === "custom" && JSON.stringify(state.order) === JSON.stringify(["paper", "area", "towns"]),
    JSON.stringify(state));
  let inside = await extensionPixel(AREA);
  record("javascript: the custom layer drew its colour in raw WebGL", closeTo(inside, TEAL),
    JSON.stringify(inside));

  const served = await page.evaluate(() => ({
    seen: window.holoMapDemo,
    towns: window.HoloMap.map("javascript").queryRenderedFeatures({ layers: ["towns"] }).length,
    dot: window.HoloMap.map("javascript").hasImage("dot-1e293b"),
  }));
  record("javascript: transform_request was called for the demo:// source, and signed it",
    served.seen.transformed.some(([url, type]) => url === "demo://towns" && type === "Source")
      && served.seen.requests.some(({ url, signature }) => url === "demo://towns" && signature === "holo_map"),
    JSON.stringify(served.seen));
  record("javascript: the demo:// protocol served the towns, which the map draws",
    served.towns === 6, String(served.towns));
  record("javascript: the missing_image_resolver drew the towns' dot", served.dot);
  record("javascript: HoloMap.Control.Custom appeared with its component",
    state.legend === "Area: teal", String(state.legend));

  await page.getByRole("button", { name: "Colour: teal" }).click();
  await page.waitForTimeout(800);
  state = await extensionState();
  inside = await extensionPixel(AREA);
  record("javascript: a new colour reached the layer's update(), the same object, and was drawn",
    state.same && closeTo(inside, ORANGE), JSON.stringify({ inside, same: state.same }));
  record("javascript: and the control's update(), which kept its element",
    state.legend === "Area: orange" && state.sameLegend, JSON.stringify(state));

  await page.getByRole("button", { name: "Dark style" }).click();
  await page.waitForTimeout(1500);
  state = await extensionState();
  inside = await extensionPixel(AREA);
  const outside = await extensionPixel(OFF_AREA);
  record("javascript: the custom layer stayed, the same object in its place, through a diffed style",
    state.same && JSON.stringify(state.order) === JSON.stringify(["night", "area", "towns"])
      && closeTo(inside, ORANGE) && closeTo(outside, [30, 41, 59]),
    JSON.stringify({ state, inside, outside }));

  await page.getByRole("button", { name: "Build the style from scratch" }).click();
  await page.waitForTimeout(2000);
  state = await extensionState();
  inside = await extensionPixel(AREA);
  record("javascript: a style built from scratch got the custom layer again, drawing",
    state.type === "custom" && JSON.stringify(state.order) === JSON.stringify(["night", "area", "towns"])
      && closeTo(inside, ORANGE), JSON.stringify({ state, inside }));

  // MapLibre warns that it cannot restore a custom layer, which the runtime
  // then adds again on the restored context.
  const warnings = [];
  const onWarning = (message) => { if (message.type() === "warning") warnings.push(message.text()); };
  page.on("console", onWarning);
  await page.evaluate(() => {
    const map = window.HoloMap.map("javascript");
    window.__extensionsRestored = false;
    map.once("webglcontextrestored", () =>
      map.once("style.load", () => { window.__extensionsRestored = true; }));
    window.__extensionsContext = map.painter.context.gl.getExtension("WEBGL_lose_context");
    window.__extensionsContext.loseContext();
  });
  await page.waitForFunction(() => !window.HoloMap.map("javascript").style, null, { timeout: 10000 });
  await page.evaluate(() => window.__extensionsContext.restoreContext());
  await page.waitForFunction(() => window.__extensionsRestored, null, { timeout: 10000 });
  await page.waitForTimeout(800);
  page.off("console", onWarning);
  state = await extensionState();
  inside = await extensionPixel(AREA);
  record("javascript: the custom layer was added again once the WebGL context was back, drawing",
    state.type === "custom" && JSON.stringify(state.order) === JSON.stringify(["night", "area", "towns"])
      && closeTo(inside, ORANGE)
      && warnings.some((text) => text.includes("Custom layer with id 'area' cannot be restored")),
    JSON.stringify({ state, inside, warned: warnings.length }));

  await page.getByRole("button", { name: "Hide legend" }).click();
  await page.waitForTimeout(500);
  const hidden = await extensionState();
  await page.getByRole("button", { name: "Show legend" }).click();
  await page.waitForTimeout(500);
  const shown = await extensionState();
  record("javascript: the control left with its component, and came back with it",
    hidden.legend === null && shown.legend === "Area: orange",
    JSON.stringify({ hidden: hidden.legend, shown: shown.legend }));
});
record("javascript: nothing errored, and on_error heard nothing",
  consoleErrors.length === 0 && (await page.getByRole("alert").count()) === 0,
  consoleErrors.slice(0, 2).join(" | "));

// --- pmtiles: an archive the demo serves, and request rules -----------------
// The zones come from zones.pmtiles through PMTiles' protocol, which the
// layout's pmtiles.js and holo_map_extensions.js register. The map's
// request_rules add X-Demo-Key to MapLibre's requests under /assets/data/.
// The requests are read from the browser context, which sees the fetches
// MapLibre's worker makes as well as the page's.
const dataRequests = [];
const onDataRequest = async (request) => {
  const path = new URL(request.url()).pathname;
  if (path.startsWith("/assets/data/") || path.startsWith("/assets/sprites/")) {
    const response = await request.response().catch(() => null);
    const headers = await request.allHeaders();
    dataRequests.push({
      path,
      key: headers["x-demo-key"] ?? null,
      range: headers.range ?? null,
      status: response ? response.status() : null,
    });
  }
};
page.context().on("requestfinished", onDataRequest);
const errorsBeforePMTiles = consoleErrors.length;

await page.goto(`${BASE}/pmtiles`, { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.HoloMap?.map?.("pmtiles")?.isStyleLoaded(), null,
  { timeout: 30000 });
await page.waitForFunction(() =>
  window.HoloMap.map("pmtiles").queryRenderedFeatures({ layers: ["zones"] }).length > 0,
  null, { timeout: 20000 }).catch(() => {});
await page.waitForTimeout(1000);

// The middle of the Cibao zone, away from the towns, and its colour,
// #2563eb at 0.55 over the paper's #f8fafc.
const CIBAO = [-69.95, 19.45];
const CIBAO_COLOUR = [132, 167, 243];

await step("pmtiles: the archive, the rules and a new key", async () => {
  const drawn = await page.evaluate(() => {
    const map = window.HoloMap.map("pmtiles");
    return {
      zones: [...new Set(map.queryRenderedFeatures({ layers: ["zones"] })
        .map((feature) => feature.properties.name))].sort(),
      towns: map.queryRenderedFeatures({ layers: ["towns"] }).length,
      url: map.getSource("zones").url,
    };
  });
  record("pmtiles: the zones of the demo's PMTiles archive reached MapLibre through pmtiles://",
    JSON.stringify(drawn.zones) === JSON.stringify(["Cibao", "Northwest", "Southeast", "Southwest"])
      && drawn.url === "pmtiles:///assets/data/zones.pmtiles",
    JSON.stringify(drawn));

  const cibao = await page.evaluate((lngLat) => new Promise((resolve) => {
    const map = window.HoloMap.map("pmtiles");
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
  }), CIBAO);
  record("pmtiles: a zone drew its colour from the archive's tiles", closeTo(cibao, CIBAO_COLOUR),
    JSON.stringify(cibao));

  const archive = dataRequests.filter(({ path }) => path === "/assets/data/zones.pmtiles");
  record("pmtiles: PMTiles read the archive with range requests the demo's server answered",
    archive.length >= 2 && archive.every(({ range, status }) => range && [200, 206].includes(status))
      && archive.some(({ status }) => status === 206),
    JSON.stringify(archive));

  const towns = dataRequests.filter(({ path }) => path === "/assets/data/towns.geojson");
  record("pmtiles: the request rule's header reached the matching request, the towns' GeoJSON",
    towns.length === 1 && towns[0].key === "demo-key-1" && drawn.towns === 6,
    JSON.stringify({ towns, drawn: drawn.towns }));

  const sprite = dataRequests.filter(({ path }) => path.startsWith("/assets/sprites/"));
  record("pmtiles: and not the sprite's, which no rule matches, nor PMTiles' own archive reads",
    sprite.length >= 2 && sprite.every(({ key }) => key === null)
      && archive.every(({ key }) => key === null),
    JSON.stringify(sprite));

  await page.getByRole("button", { name: "New key (now demo-key-1)" }).click();
  await page.waitForTimeout(800);
  const before = dataRequests.length;
  await page.evaluate(() =>
    window.HoloMap.map("pmtiles").getSource("towns").setData("/assets/data/towns.geojson"));
  await page.waitForTimeout(1500);
  const again = dataRequests.slice(before).filter(({ path }) => path === "/assets/data/towns.geojson");
  const transformed = await page.evaluate(() => window.HoloMap.map("pmtiles")
    .getTransformRequest()(new URL("/assets/data/towns.geojson", location.href).href, "Source"));
  record("pmtiles: a new key reached MapLibre's next request, the map not built again",
    again.length === 1 && again[0].key === "demo-key-2"
      && transformed.headers["X-Demo-Key"] === "demo-key-2",
    JSON.stringify({ again, transformed }));
});
page.context().off("requestfinished", onDataRequest);
record("pmtiles: nothing errored, and on_error heard nothing",
  consoleErrors.length === errorsBeforePMTiles && (await page.getByRole("alert").count()) === 0,
  consoleErrors.slice(errorsBeforePMTiles, errorsBeforePMTiles + 2).join(" | "));

// --- stacking: layers and markers rendered in a {%for} follow the list -------
// The stacking page renders three fill layers and three markers from one list
// in its state, bottom first. Hologram keys the loop's items by their :id and
// moves their elements when the list is reordered, and the browser runtime
// reconciles the definitions by data-hm-key: the layers must then stack in
// MapLibre as the list does, and the markers' elements follow it among the
// map's markers, the last one drawn over the others. Each layer and each
// marker is tagged on the first reading, so a layer or marker taken off the
// map and built again would show as untagged.
await step("stacking: layers and markers in a {%for} follow the list", async () => {
  const errorsBefore = consoleErrors.length;
  await page.goto(`${BASE}/stacking`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.HoloMap?.map?.("stacking")?.loaded(), null, { timeout: 20000 });
  await page.waitForFunction(
    () => document.querySelectorAll("#hm--stacking .maplibregl-marker.stack-chip").length === 3,
    null, { timeout: 10000 });

  const reading = () => page.evaluate(() => {
    const map = window.HoloMap.map("stacking");
    const markers = Array.from(document.querySelectorAll("#hm--stacking .maplibregl-marker.stack-chip"));
    const swatchOf = (element) =>
      Array.from(element.classList).find((name) => name.startsWith("stack-chip-")).slice("stack-chip-".length);
    return {
      layers: map.getLayersOrder().filter((id) => id.startsWith("square-")).map((id) => id.slice("square-".length)),
      markers: markers.map(swatchOf),
      sameLayers: ["amber", "teal", "violet"].every((id) => map.getLayer(`square-${id}`)?.__stackTag === id),
      sameMarkers: markers.every((element) => element.__stackTag === swatchOf(element)),
      list: document.getElementById("stacking-order").textContent.trim(),
    };
  });

  await page.evaluate(() => {
    const map = window.HoloMap.map("stacking");
    ["amber", "teal", "violet"].forEach((id) => { map.getLayer(`square-${id}`).__stackTag = id; });
    document.querySelectorAll("#hm--stacking .maplibregl-marker.stack-chip").forEach((element) => {
      element.__stackTag = Array.from(element.classList)
        .find((name) => name.startsWith("stack-chip-")).slice("stack-chip-".length);
    });
  });

  const first = await reading();
  record("stacking: the layers stack as the list is ordered, the first at the bottom",
    first.layers.join() === "amber,teal,violet", JSON.stringify(first));
  record("stacking: the markers' elements follow the list, the last one on top",
    first.markers.join() === "amber,teal,violet", JSON.stringify(first));

  const reorder = async (button, list, expected, what) => {
    await page.getByRole("button", { name: button }).click();
    await page.waitForFunction((list) =>
      document.getElementById("stacking-order").textContent.trim() === list, list, { timeout: 5000 });
    await page.waitForTimeout(800);
    const after = await reading();
    record(`stacking: ${what}, the layers moved in MapLibre's stack`,
      after.layers.join() === expected, JSON.stringify(after));
    record(`stacking: ${what}, the markers' elements moved with the list`,
      after.markers.join() === expected, JSON.stringify(after));
    record(`stacking: ${what}, every layer and marker is the object it was`,
      after.sameLayers && after.sameMarkers, JSON.stringify(after));
  };

  await reorder("Reverse the list", "Violet, Teal, Amber", "violet,teal,amber", "reversed");
  await reorder("Bring the bottom one to the top", "Teal, Amber, Violet", "teal,amber,violet",
    "the bottom one raised");

  // A marker holding keyboard focus while the list is reordered: the bottom
  // marker's element is made focusable and focused, and the button is
  // clicked from script, which moves no focus, as a reorder the page makes
  // by itself does. Raising the bottom item moves that marker's element. The
  // browser keeps focus on an element Element.moveBefore moves; without it,
  // as in a browser that lacks it, the runtime gives focus back after
  // insertBefore, and the element hears blur and focus on the way.
  const focusedReorder = async (list, withoutMoveBefore) => page.evaluate(async ({ list, withoutMoveBefore }) => {
    const container = window.HoloMap.map("stacking").getCanvasContainer();
    const bottom = document.querySelector("#hm--stacking .maplibregl-marker.stack-chip");
    const events = [];
    bottom.setAttribute("tabindex", "0");
    bottom.focus();
    const focusedBefore = document.activeElement === bottom;
    ["blur", "focus"].forEach((type) => bottom.addEventListener(type, () => events.push(type)));

    if (withoutMoveBefore) {
      container.moveBefore = undefined;
    }

    const button = Array.from(document.querySelectorAll("button"))
      .find((each) => each.textContent.trim() === "Bring the bottom one to the top");
    button.click();

    const deadline = Date.now() + 5000;
    while (document.getElementById("stacking-order").textContent.trim() !== list && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));

    const markers = Array.from(document.querySelectorAll("#hm--stacking .maplibregl-marker.stack-chip"));
    const result = {
      browserHasMoveBefore: typeof Element.prototype.moveBefore === "function",
      list: document.getElementById("stacking-order").textContent.trim(),
      focusedBefore,
      movedToTop: markers[markers.length - 1] === bottom,
      keptFocus: document.activeElement === bottom,
      events: [...events],
    };

    delete container.moveBefore;
    bottom.removeAttribute("tabindex");
    bottom.blur();
    return result;
  }, { list, withoutMoveBefore });

  const kept = await focusedReorder("Amber, Violet, Teal", false);
  record("stacking: a focused marker the reorder moves keeps focus, with no blur, through moveBefore",
    kept.browserHasMoveBefore && kept.focusedBefore && kept.movedToTop && kept.keptFocus &&
      kept.events.length === 0, JSON.stringify(kept));

  const restored = await focusedReorder("Violet, Teal, Amber", true);
  record("stacking: without moveBefore, the runtime gives focus back to the marker it moved",
    restored.focusedBefore && restored.movedToTop && restored.keptFocus, JSON.stringify(restored));

  record("stacking: nothing errored", consoleErrors.length === errorsBefore,
    consoleErrors.slice(errorsBefore, errorsBefore + 2).join(" | "));
});

// --- teardown: navigating away must dispose the WebGL context ---------------
await page.goto(`${BASE}/basic`, { waitUntil: "domcontentloaded" });
await waitForMap("basic");
await page.waitForTimeout(1000);
await page.getByRole("link", { name: "Index" }).click();
await page.waitForTimeout(1500);
const leaked = await page.evaluate(() => document.querySelectorAll("canvas.maplibregl-canvas").length);
record("teardown: leaving the page removed the map canvas", leaked === 0, `${leaked} left`);
record("teardown: the map was unregistered, not just hidden",
  (await page.evaluate(() => window.HoloMap.cids().length)) === 0);

await page.screenshot({ path: process.env.SHOT || "shot.png", fullPage: false });

await browser.close();

// --- no WebGL: a map MapLibre cannot build says why and breaks nothing ------
// MapLibre's constructor throws GPUInitializationError on a browser that
// cannot create a WebGL2 context. The basic page shows what its on_error
// received; the camera page has two maps and no on_error, so each is logged.
const noWebGL = await chromium.launch({ args: ["--disable-3d-apis", "--disable-webgl"] });
const blank = await noWebGL.newPage();
const uncaught = [];
const logged = [];
blank.on("pageerror", (e) => uncaught.push(e.message.slice(0, 120)));
blank.on("console", (m) => { if (m.type() === "error") logged.push(m.text()); });

await blank.goto(`${BASE}/basic`, { waitUntil: "domcontentloaded" });
await step("no WebGL: the basic page shows why its map is blank", async () => {
  const notice = await blank.getByRole("alert").innerText({ timeout: 20000 });
  record("no WebGL: on_error reached the page with MapLibre's message",
    notice.includes("WebGL2 is required to display this map"), notice.slice(0, 80));
});
record("no WebGL: the runtime holds no map for the page",
  (await blank.evaluate(() => window.HoloMap.cids().length)) === 0);
record("no WebGL: the container holds nothing MapLibre left behind",
  (await blank.evaluate(() => document.getElementById("hm--basic").children.length)) === 0);

await blank.goto(`${BASE}/camera`, { waitUntil: "domcontentloaded" });
await blank.waitForTimeout(3000);
const reported = ["camera", "stale"].filter((cid) =>
  logged.some((text) => text.includes(`[HoloMap:${cid}]`) && text.includes("WebGL2")));
record("no WebGL: each of two maps on a page reported its own failure",
  reported.length === 2, reported.join(", ") || "none");
record("no WebGL: nothing was thrown uncaught", uncaught.length === 0, uncaught.slice(0, 1).join(""));
await noWebGL.close();

// --- Firefox: download_image saves the view as a PNG -------------------------
// The same check in Firefox, when Playwright's Firefox is installed. Without
// it, the check is skipped and says so, rather than failing the suite.
let gecko = null;

try {
  gecko = await firefox.launch();
} catch (error) {
  console.log(`SKIP  download_image (Firefox): Playwright's Firefox is not installed — ${String(error.message).split("\n")[0]}`);
}

if (gecko) {
  const fox = await gecko.newPage({ viewport: { width: 1280, height: 900 } });
  const foxErrors = [];
  fox.on("pageerror", (e) => foxErrors.push(e.message.slice(0, 120)));

  await step("download_image (Firefox): the vector page", async () => {
    await fox.goto(`${BASE}/vector`, { waitUntil: "domcontentloaded" });
    await fox.waitForFunction(() => window.HoloMap?.map?.("vector")?.loaded(), null, { timeout: 30000 });
    await checkDownload(fox, "Firefox");
  });

  record("download_image (Firefox): nothing was thrown uncaught", foxErrors.length === 0,
    foxErrors.slice(0, 1).join(""));
  await gecko.close();
}

console.log(results.join("\n"));
console.log(`\n${results.length - failures}/${results.length} checks passed`);
if (consoleErrors.length) {
  console.log("\nconsole errors:\n" + consoleErrors.slice(0, 8).join("\n"));
}
process.exit(failures ? 1 : 0);
