import { chromium } from "playwright";

// How long a GeoJSON data change takes in the browser with and without
// HoloMap.Source.GeoJSON's `incremental`, measured the same way for both.
// Not part of `npm test`: it prints numbers rather than asserting on them.
//
//   node measure_geojson.mjs
//
// Each step is timed from the change to the map at rest, in four marks:
//
//   change  the step starts: a click on the live data page, or the
//           definition's `data-hm-spec` set the way Hologram patches it;
//   call    the browser runtime calls the source's setData or updateData;
//   worker  the source reports its new content, once MapLibre's worker has
//           taken the data and answered (`sourcedata`, `content`);
//   idle    the map is at rest again, its tiles loaded and drawn (`idle`).
//
// Part one drives the runtime directly with a few thousand vehicles: each
// step writes a new spec into the source's definition, as Hologram's patch
// does, so it leaves out Hologram's render, which is the same in both modes
// and which cannot render that many features in the browser (see the live
// data page). Part two clicks the live data page's buttons, Hologram's
// render included, with the page's own fifteen hundred vehicles. In
// development Hologram logs every function an action runs to the console,
// 4,561 lines for one move on 0.13.0, and this script listens to the
// console, so part two silences console.log in the page.

const BASE = process.env.HOLO_MAP_DEMO_URL || "http://localhost:4000";
const WARM_UP = 3;
const STEPS = Number(process.env.STEPS || 30);
const PAGE_STEPS = Number(process.env.PAGE_STEPS || 12);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error" || message.text().includes("[HoloMap]")) {
    console.log(`page: ${message.text()}`);
  }
});

await page.goto(`${BASE}/live`, { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.HoloMap?.map?.("fleet")?.getSource?.("fleet"), null, {
  timeout: 30000,
});
await page.waitForFunction(() => window.HoloMap.map("fleet").loaded(), null, { timeout: 30000 });

// Hologram renders the page again once the map has booted, and the first
// style's tiles go on arriving: the steps start on a page at rest.
await page.waitForTimeout(3000);

// Marks each step's call, worker answer and idle map, and hands them back
// with the step's start. Run again on each page load.
async function arm() {
  await page.evaluate(() => {
    const map = window.HoloMap.map("fleet");

    window.timeStep = (start) =>
      new Promise((resolve, reject) => {
        const source = map.getSource("fleet");
        const marks = { method: null };
        const timeout = () => reject(new Error(`step timed out: ${JSON.stringify(marks)}`));
        const timer = setTimeout(timeout, 30000);

        const wrapped = ["setData", "updateData"].map((method) => {
          const original = source[method];
          source[method] = function (...args) {
            marks.call ??= performance.now();
            marks.method ??= method;
            return original.apply(this, args);
          };
          return [method, original];
        });

        const onData = (event) => {
          if (event.sourceId !== "fleet" || event.sourceDataType !== "content" || !marks.call) {
            return;
          }

          marks.worker = performance.now();
          map.off("sourcedata", onData);
          map.once("idle", () => {
            marks.idle = performance.now();
            clearTimeout(timer);
            wrapped.forEach(([method, original]) => {
              source[method] = original;
            });
            resolve(marks);
          });
        };

        map.on("sourcedata", onData);
        marks.change = performance.now();
        start();
      });

    // The live data page's scatter, for the runtime part.
    window.vehicle = (id, step) => ({
      type: "Feature",
      id,
      properties: { kind: id % 3 === 0 ? "bus" : "van" },
      geometry: {
        type: "Point",
        coordinates: [
          -72.0 + ((id * 37) % 400) / 100 + (step % 97) * 0.002,
          17.8 + ((id * 53) % 230) / 100,
        ],
      },
    });
  });
}

await arm();

const phases = (marks) => ({
  method: marks.method,
  render: marks.call - marks.change,
  worker: marks.worker - marks.call,
  draw: marks.idle - marks.worker,
  total: marks.idle - marks.change,
});

function summary(label, samples) {
  const pick = (name) => samples.map((sample) => sample[name]).sort((a, b) => a - b);
  const at = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const methods = [...new Set(samples.map((sample) => sample.method))].join("/");
  const cells = ["render", "worker", "draw", "total"].map((name) => {
    const sorted = pick(name);
    return `${at(sorted, 0.5).toFixed(1).padStart(7)} ${at(sorted, 0.9).toFixed(1).padStart(7)}`;
  });

  console.log(`${label.padEnd(44)} ${methods.padEnd(10)} ${cells.join("  ")}`);
}

const header =
  `${"".padEnd(44)} ${"method".padEnd(10)} ` +
  ["change→call", "call→worker", "worker→idle", "change→idle"]
    .map((name) => name.padStart(15))
    .join("  ");

// --- part one: the runtime, a few thousand vehicles -------------------------

async function runtimeSteps(size, moved, incremental) {
  // The whole fleet, given at once, as a page would render it first.
  await page.evaluate(
    async ({ size, incremental }) => {
      const element = document.querySelector('[data-hm="source"][data-hm-map="fleet"]');
      const features = Array.from({ length: size }, (_, id) => window.vehicle(id, 0));
      window.fleet = { type: "FeatureCollection", features };
      window.fleetStep = 0;
      window.fleetSpec = (data) => JSON.stringify({ type: "geojson", data, incremental });
      const spec = window.fleetSpec(window.fleet);
      await window.timeStep(() => element.setAttribute("data-hm-spec", spec));
    },
    { size, incremental },
  );

  const samples = [];

  for (let step = 0; step < WARM_UP + STEPS; step += 1) {
    const marks = await page.evaluate(async (moved) => {
      const element = document.querySelector('[data-hm="source"][data-hm-map="fleet"]');
      const step = (window.fleetStep += 1);
      const size = window.fleet.features.length;
      const first = (step * moved) % size;
      const features = window.fleet.features.map((feature) =>
        (feature.id - first + size) % size < moved ? window.vehicle(feature.id, step) : feature,
      );

      window.fleet = { type: "FeatureCollection", features };
      // Encoded before the clock starts: Hologram encodes it while it renders.
      const spec = window.fleetSpec(window.fleet);
      return window.timeStep(() => element.setAttribute("data-hm-spec", spec));
    }, moved);

    if (step >= WARM_UP) {
      samples.push(phases(marks));
    }
  }

  return samples;
}

const environment = await page.evaluate(() => {
  const gl = document.createElement("canvas").getContext("webgl2");
  const info = gl && gl.getExtension("WEBGL_debug_renderer_info");

  return {
    maplibre: window.HoloMap.map("fleet").version,
    browser: navigator.userAgent,
    renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : "unknown",
  };
});

console.log(`MapLibre ${environment.maplibre}`);
console.log(environment.browser);
console.log(`WebGL: ${environment.renderer}`);
console.log(`\nPart one: the runtime, ${STEPS} steps each, median and 90th percentile in ms`);
console.log(header);

for (const [size, moved] of [
  [3000, 50],
  [3000, 3000],
  [10000, 50],
]) {
  for (const incremental of [false, true]) {
    const label = `${size} vehicles, ${moved} move, incremental ${incremental ? "on" : "off"}`;
    summary(label, await runtimeSteps(size, moved, incremental));
  }
}

// --- part two: the live data page, Hologram's render included --------------

async function pageSteps(button) {
  const samples = [];

  for (let step = 0; step < WARM_UP + PAGE_STEPS; step += 1) {
    const marks = await page.evaluate((text) => {
      const target = Array.from(document.querySelectorAll(".controls button")).find((each) =>
        each.textContent.includes(text),
      );
      return window.timeStep(() => target.click());
    }, button);

    if (step >= WARM_UP) {
      samples.push(phases(marks));
    }
  }

  return samples;
}

// The page as Hologram rendered it, the runtime part's spec undone.
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.HoloMap?.map?.("fleet")?.loaded?.(), null, {
  timeout: 30000,
});
await page.waitForTimeout(3000);

console.log(`\nPart two: the live data page, 1500 vehicles, ${PAGE_STEPS} clicks each`);
console.log(header);

await arm();
await page.evaluate(() => {
  console.log = () => {};
});

summary("Move 50 vehicles, incremental on", await pageSteps("Move 50 vehicles"));
summary("Send a feed update (update_geojson/3)", await pageSteps("Send a feed update"));
await page.locator(".controls button", { hasText: "Turn incremental off" }).click();
await page.waitForFunction(() => document.querySelector("#live-mode")?.textContent.includes("off"));
summary("Move 50 vehicles, incremental off", await pageSteps("Move 50 vehicles"));

if (errors.length > 0) {
  console.log(`\nerrors on the page: ${JSON.stringify(errors)}`);
  process.exitCode = 1;
}

await browser.close();
