// Unit tests for HoloMap.API.download_image/2 and export_image/2 in
// lib/holo_map/js/runtime.mjs, against the fake maplibre-gl and DOM in
// support/.
//
// The fake's canvas holds the frame MapLibre draws only while `render` fires
// for it, as a WebGL canvas without preserveDrawingBuffer does, and reads as
// blank at any other time. A test plays the frame with map.renderFrame().

import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { afterEach, beforeEach, describe, test } from "node:test";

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

const STYLE = "https://tiles.test/style.json";
const REPLY = { action: "exported", target: "page", params: {} };

function loadedMap() {
  const handle = mountMap({ spec: { style: STYLE } });
  handle.map.loadStyle();
  return handle;
}

function exportImage(cid, options) {
  runtime.request(
    cid,
    JSON.stringify({ method: "exportImage", args: [options], reply: REPLY, limit: 100, geometry: true }),
  );
}

const replies = () => dispatched.filter(([action]) => action === "exported").map(([, , params]) => params);

afterEach(() => {
  unmountAll();
  dispatched.length = 0;
  logged.warnings.length = 0;
  assert.deepEqual(logged.errors.splice(0), [], "the runtime logged errors");
});

// The links the runtime clicks to save a file, as the browser sees each
// click: the URL, the file name, and the blob behind a blob: URL.
const saved = [];

document.body.addEventListener("click", (event) => {
  const link = event.target;

  if (link.getAttribute("download") !== null) {
    saved.push({
      href: link.getAttribute("href"),
      filename: link.getAttribute("download"),
      blob: resolveObjectURL(link.getAttribute("href")),
      onPage: link.isConnected,
    });
  }
});

describe("download_image", () => {
  // The runtime revokes a download's blob: URL some seconds after the click.
  // The timers that long are held here, for a test to run, rather than
  // keeping the process waiting for them.
  const held = [];
  const setTimeoutOfNode = globalThis.setTimeout;

  beforeEach(() => {
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (delay >= 1000) {
        held.push(callback);
        return 0;
      }

      return setTimeoutOfNode(callback, delay, ...args);
    };
  });

  afterEach(() => {
    globalThis.setTimeout = setTimeoutOfNode;
    held.length = 0;
    saved.length = 0;
  });

  test("saves the frame MapLibre draws next, under the file name, through a link", async () => {
    const handle = loadedMap();

    invoke(handle.cid, "downloadImage", [{ filename: "parcels.png", format: "image/png" }]);
    await settle();
    assert.deepEqual(handle.map.callsTo("triggerRepaint"), [[]]);
    assert.deepEqual(saved, []);

    handle.map.renderFrame();
    await nextTask();

    assert.equal(saved.length, 1);
    assert.equal(saved[0].filename, "parcels.png");
    assert.match(saved[0].href, /^blob:/);
    assert.equal(saved[0].blob.type, "image/png");
    // The frame, not the blank canvas a read outside it finds.
    assert.equal(saved[0].blob.size, 64);
    // The link leaves the page once it is clicked.
    assert.equal(saved[0].onPage, true);
    assert.ok(!document.body.children.some((child) => child.getAttribute("download") !== null));

    // And the URL is revoked later, once the browser has had it.
    assert.equal(held.length, 1);
    held[0]();
    assert.equal(resolveObjectURL(saved[0].href), undefined);
  });

  test("hands the browser the format and the quality", async () => {
    const handle = loadedMap();
    const asked = [];
    const toBlob = handle.map.getCanvas().toBlob;
    handle.map.getCanvas().toBlob = (callback, type, quality) => {
      asked.push([type, quality]);
      toBlob(callback, type, quality);
    };

    invoke(handle.cid, "downloadImage", [{ filename: "view.jpg", format: "image/jpeg", quality: 0.7 }]);
    await settle();
    handle.map.renderFrame();
    await nextTask();

    assert.deepEqual(asked, [["image/jpeg", 0.7]]);
    assert.equal(saved[0].blob.type, "image/jpeg");
  });

  test("waits for the style, as the other calls do", async () => {
    const handle = mountMap({ spec: { style: STYLE } });

    invoke(handle.cid, "downloadImage", [{ filename: "early.png", format: "image/png" }]);
    await settle();
    assert.deepEqual(handle.map.callsTo("triggerRepaint"), []);

    handle.map.loadStyle();
    handle.map.renderFrame();
    await nextTask();

    assert.equal(saved.length, 1);
  });

  test("reports a canvas the browser makes no image of through on_error", async () => {
    const handle = mountMap({
      spec: { style: STYLE },
      events: { error: { action: "failed", target: "page", params: {} } },
    });
    handle.map.loadStyle();
    handle.map.getCanvas().width = 0;

    invoke(handle.cid, "downloadImage", [{ filename: "none.png", format: "image/png" }]);
    await settle();
    handle.map.renderFrame();
    await nextTask();
    await settle();

    assert.deepEqual(saved, []);
    const [[action, , params]] = dispatched.filter(([name]) => name === "failed");
    assert.equal(action, "failed");
    assert.match(params.error.message, /download_image\/2 could not save the map/);
    assert.match(params.error.message, /made no image/);
  });
});

describe("export_image", () => {
  test("answers with the frame MapLibre draws next, as a data URL, with its format and size", async () => {
    const handle = loadedMap();

    exportImage(handle.cid, { format: "image/jpeg", quality: 0.8, maxBytes: 1000 });
    await settle();
    assert.deepEqual(replies(), []);

    handle.map.renderFrame();
    await settle();

    const [reply] = replies();
    assert.deepEqual(Object.keys(reply).sort(), ["result"]);
    assert.match(reply.result.data_url, /^data:image\/jpeg;base64,eHh4/);
    assert.equal(reply.result.format, "image/jpeg");
    assert.equal(reply.result.width, 800);
    assert.equal(reply.result.height, 400);
  });

  test("reports the PNG a browser writes for a format it cannot write", async () => {
    const handle = loadedMap();
    handle.map.unsupportedImageTypes = ["image/webp"];

    exportImage(handle.cid, { format: "image/webp", maxBytes: 1000 });
    await settle();
    handle.map.renderFrame();
    await settle();

    assert.equal(replies()[0].result.format, "image/png");
    assert.match(replies()[0].result.data_url, /^data:image\/png;base64,/);
  });

  // The cap is measured in the browser, and an image over it stays there.
  test("answers with an error, and no image, for a data URL over max_bytes", async () => {
    const handle = loadedMap();
    handle.map.imageBytes = 3000;

    exportImage(handle.cid, { format: "image/png", maxBytes: 2000 });
    await settle();
    handle.map.renderFrame();
    await settle();

    const [reply] = replies();
    assert.deepEqual(Object.keys(reply), ["error"]);
    assert.match(reply.error.message, /the image of the map "map\d+" is 4022 bytes as a data URL/);
    assert.match(reply.error.message, /more than max_bytes, 2000/);
    assert.ok(!JSON.stringify(reply).includes("eHh4"));
  });

  test("answers a data URL of exactly max_bytes", async () => {
    const handle = loadedMap();

    exportImage(handle.cid, { format: "image/png", maxBytes: 22 + 88 });
    await settle();
    handle.map.renderFrame();
    await settle();

    assert.equal(replies()[0].result.data_url.length, 110);
  });

  test("answers with an error for a canvas the browser makes no image of", async () => {
    const handle = loadedMap();
    handle.map.getCanvas().height = 0;

    exportImage(handle.cid, { format: "image/png", maxBytes: 1000 });
    await settle();
    handle.map.renderFrame();
    await settle();

    assert.match(replies()[0].error.message, /the browser made no image of the map "map\d+"/);
  });
});
