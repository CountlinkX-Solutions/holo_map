# Registering JavaScript

Some of what MapLibre takes is code, not data. A protocol for `pmtiles://`
URLs is a function. A custom WebGL layer and a control of your own are objects
with methods. A request transform and a resolver for missing images are
functions MapLibre calls back. None of them can travel through a component
prop, which carries JSON.

So the application provides that JavaScript once, under a name, and refers to
the name from Elixir.

## Registering

Push a callback onto `window.HoloMap.registry`. It is called with the
`register` functions:

```javascript
window.HoloMap = window.HoloMap || {};
(window.HoloMap.registry ||= []).push((register) => {
  register.protocol("cached", cachedLoad);
  register.function("signedRequests", signRequest);
});
```

| Function | Registers | Used by |
| -------- | --------- | ------- |
| `register.protocol(scheme, load)` | A load function for URLs starting with `scheme://` | Any source, sprite or glyph URL with that scheme |
| `register.function(name, fn)` | A function MapLibre calls back | `HoloMap.Map`'s `transform_request` and `missing_image_resolver` |

Each kind has names of its own. A registration without a name, or without a
function, is ignored with a console warning, and so is anything pushed that is
not a function. A callback that throws is logged, and the others still run.

The registry works before the runtime has loaded. Until then
`window.HoloMap.registry` is a plain list that your script fills. The runtime
runs every callback in it once it loads, and puts in its place a registry
whose `push` runs a callback at once, so the same line works whichever comes
first.

Registrations last for the page: they survive Hologram's navigations, and
nothing unregisters them.

### A name registered twice

The second registration replaces the first, and the browser console warns
about it once for each name. A protocol takes effect from MapLibre's next
request, and a function from MapLibre's next call. Registering the same
function again under the same name does nothing.

### A name registered late

A prop can name a function before it is registered. The browser console warns
once for each name on each map, and the map goes on as it would without the
prop. The name is looked up each time MapLibre calls, so a function
registered later is used from then on, with no reload.

## Loading your script

Put the script in your layout's `<head>`, as a plain `<script>` before
Hologram's `<Runtime />`:

```elixir
def template do
  ~HOLO"""
  <!DOCTYPE html>
  <html>
    <head>
      <link rel="stylesheet" href="/assets/maplibre-gl.css" />
      <script src="/assets/holo_map_extensions.js"></script>
      <Runtime />
    </head>
    <body>
      <slot />
    </body>
  </html>
  """
end
```

and serve the file from your `Plug.Static`, as the
[Installation guide](installation.html) does for MapLibre's worker. The
browser runs a plain script in `<head>` before it goes on reading the page,
and `<Runtime />` loads Hologram's runtime and the page's bundle with `async`,
so your registrations are in place before the first map boots.

The script cannot `import`: it is a classic script, not a module. A library it
needs, such as three.js, comes from its own `<script>` tag before it, or is
bundled into the file with your own tooling.

Hologram keeps a script element with the same `src` through its navigations,
and does not run it again. A page that uses another layout without the script
removes it, and a page that brings it back runs it again: the names are then
registered a second time, which replaces them, with a warning (see above).

### Why not `js_import`

A module imported with `Hologram.JS`'s `js_import` would run too, but
Hologram builds one bundle per page, and each bundle carries its own copy of
the module. It runs again for every page the browser loads, and registers
every name again each time. Keep registrations in one script the layout
loads.

The same holds for `HoloMap`'s own runtime and for MapLibre: each page bundle
carries a copy. The registry belongs to the page rather than to a copy, so a
copy a later page brings finds every name registered before it.

## Protocols

```javascript
(window.HoloMap.registry ||= []).push((register) => {
  register.protocol("cached", async (params, abortController) => {
    const response = await fetch(params.url.replace("cached://", "https://"), {
      signal: abortController.signal,
    });
    return { data: await response.arrayBuffer() };
  });
});
```

The load function is MapLibre's `addProtocol` load function: it receives the
request parameters, `url` among them, and an `AbortController`, and returns
a promise of `{data}`. MapLibre calls it for every URL with that scheme,
whichever source, sprite or glyph request it is for: a source written as

```elixir
<HoloMap.Source.Vector id="area" url="cached://tiles.example.com/area.json" />
```

loads through it.

MapLibre keeps protocols for the whole page, not per map. Each copy of
MapLibre does, and as each page bundle carries its own copy, the runtime adds
every registered protocol to each copy as it loads, and a protocol registered
later to every copy already loaded. A protocol is never removed.

A request MapLibre made before its protocol was registered has already failed,
and MapLibre reported it through `on_error`. It is not made again: register
protocols before the first map boots, as the layout script does.

## Request transform

`HoloMap.Map`'s `transform_request` names a function MapLibre calls just
before each request it makes. It receives MapLibre's two arguments, the URL
and the kind of resource (`"Style"`, `"Source"`, `"Tile"`, `"Glyphs"`,
`"SpriteImage"`, `"SpriteJSON"`, `"Image"`), and a third, `{map, cid}`. It
answers the request to make instead, with `url`, `headers` and
`credentials`, or nothing to leave the request as it is:

```javascript
(window.HoloMap.registry ||= []).push((register) => {
  register.function("signedRequests", (url, resourceType, { cid }) => {
    if (url.startsWith("https://tiles.example.com/")) {
      return { url, headers: { Authorization: `Bearer ${window.tileToken}` } };
    }
  });
});
```

```elixir
<HoloMap.Map cid="explorer" style={@style} transform_request="signedRequests" />
```

The map is built with it, so the style's own request goes through it: `map`
is `null` for that one, as MapLibre makes it while it builds the map. A
change to the prop applies with MapLibre's `setTransformRequest`, and `nil`
takes the transform away.

An error the function throws fails the request MapLibre was making, which
MapLibre reports through the map's `error` event, and so `on_error`: a
request the function was to sign does not go out unsigned.

## Missing images

`missing_image_resolver` names a function MapLibre calls for each image a
tile needs that the style lacks, with the image's id and `{map, cid}`.
MapLibre waits for the promise it returns before it reports the image as
missing, so the function can fetch or draw the image and add it:

```javascript
(window.HoloMap.registry ||= []).push((register) => {
  register.function("drawDots", (id, { map }) => {
    const match = /^dot-([0-9a-f]{6})$/.exec(id);
    if (!match) return;

    const size = 24;
    const canvas = new OffscreenCanvas(size, size);
    const context = canvas.getContext("2d");
    context.fillStyle = `#${match[1]}`;
    context.beginPath();
    context.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2);
    context.fill();
    map.addImage(id, context.getImageData(0, 0, size, size));
  });
});
```

```elixir
<HoloMap.Map cid="explorer" style={@style} missing_image_resolver="drawDots">
  <HoloMap.Layer.Symbol id="stops" source="stops" layout={%{icon_image: "dot-0f766e"}} />
</HoloMap.Map>
```

The map keeps the resolver through every style change, and a style built
from scratch, which starts without the images it added, asks for them again.

The function is not asked for an image a `HoloMap.Image` declares, even while
the image is still loading: the component adds it. `on_style_image_missing`
fires only for an image still missing once the function is done. An error it
throws, or a promise of its that rejects, is reported through `on_error`,
and the image stays missing.
