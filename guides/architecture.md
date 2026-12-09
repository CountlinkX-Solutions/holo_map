# Architecture

Why `HoloMap` is built the way it is, and what that costs you.

## The problem

A map library needs three hooks from its framework:

1. **Mount**: build a `maplibregl.Map` once the container is in the DOM.
2. **Update**: push every prop change into that long-lived object.
3. **Unmount**: call `map.remove()` and release the WebGL context.

Hologram 0.13 offers one and a half, as 0.12 did. `init/2` and `init/3` run once per
component instance, and `put_action/2` can schedule client-side work from there
which covers mount, except on a page restored from history, where `init` does
not run (see "Pages restored from history" below). There is no "props changed"
hook and no unmount hook. And
JavaScript interop runs **only inside action handlers**: it is a no-op during
server-side rendering and inside `init` itself.

An imperative design would therefore need every component to fire an action on
every render just to check whether anything changed. That is both impossible
(there is no such hook) and wrong (it would fight the virtual DOM).

## The approach

`HoloMap` does not drive MapLibre from Elixir call sites at all. Every child
component renders **one hidden element carrying its MapLibre specification as
JSON**, and a reconciler in the browser watches those elements:

```
   <HoloMap.Layer.Fill id="parcels-fill" paint={%{fill_color: @colour}} />
                    │
                    │  Hologram renders, and re-renders, this
                    ▼
   <div data-hm="layer"
        data-hm-key="parcels-fill"
        data-hm-map="explorer"
        data-hm-spec='{"type":"fill","paint":{"fill-color":"#3b82f6"}}'
        data-hm-events='{"click":{"action":"parcel_clicked","target":"page","params":{}}}'>
                    │
                    │  MutationObserver sees the attribute change
                    ▼
   map.setPaintProperty("parcels-fill", "fill-color", "#ef4444")
```

Mount, update and unmount all fall out of that:

| Event | What the reconciler does |
| ----- | ------------------------ |
| An element appears | Add the source / layer / marker / control |
| `data-hm-spec` changes | Apply the narrowest MapLibre call that covers the difference |
| `data-hm-events` changes | Rebind listeners |
| An element disappears | Remove the corresponding object |
| The container goes stale | `map.remove()` |

Crucially, this works *with* Hologram's virtual DOM rather than against it.
Hologram already preserves JavaScript-managed children of an element that stays
in the template, which is exactly what MapLibre's canvas is.

## Where the pieces live

```
lib/holo_map/
├── json.ex          A JSON encoder that survives compilation to JavaScript
├── spec.ex          Props → MapLibre specification keys
├── event.ex         Event-handler props → dispatch descriptors
├── def.ex           The shared body of every definition component
├── map.ex           The container; the only stateful component
├── source/          What data comes from
├── layer/           How it looks
├── marker.ex        DOM overlays
├── popup.ex
├── control/         MapLibre's built-in controls
├── terrain.ex       Map-level 3D properties
├── sky.ex
├── api.ex           The imperative escape hatch
├── runtime.ex       The only module that touches JavaScript
└── js/runtime.mjs   The reconciler
```

The shape is deliberate: everything except `runtime.ex` and `runtime.mjs` is
pure Elixir that builds JSON. Since Hologram's interop cannot be reached from
ExUnit, keeping the JavaScript surface to four functions is what makes the rest
of the library testable at all.

## The DOM protocol

| Attribute | Meaning |
| --------- | ------- |
| `data-hm` | Kind: `map`, `source`, `layer`, `image`, `marker`, `popup`, `control`, `terrain`, `sky` |
| `data-hm-key` | Identity, unique among definitions of the same kind: a source and a layer may share one. Stable across re-renders; changing it is a remove plus an add |
| `data-hm-map` | The cid of the owning map |
| `data-hm-spec` | The MapLibre specification, JSON-encoded |
| `data-hm-events` | Event name → dispatch descriptor, JSON-encoded. A layer adds `"expand_cluster_on_click": true` for its `expand_cluster_on_click` |

Definitions render inside `#hm--<cid>--defs`, a hidden sibling of the canvas
container. MapLibre owns `#hm--<cid>`; Hologram owns the defs. Keeping them
apart means MapLibre's DOM and Hologram's DOM never contend for the same node.

A definition's place among the others is its template order. When a
`{%for}` list is reordered, Hologram 0.13 moves the elements of its keyed
items, those with an `:id` or a `$key`, and writes unkeyed items into the
elements at their new places. Either way the runtime, which matches
definitions by `data-hm-key`, reads the same keys in a new order: it moves
the layers in MapLibre's stack and the markers' elements to match, only the
ones out of place, and keeps every object.

## Readiness

MapLibre will not accept `addSource` or `addLayer` before it has parsed a style,
and a page renders its whole component tree before the first byte of style
arrives. So style-scoped work (sources, layers, images, sprites, terrain, sky,
light) is queued and flushed on **`style.load`**.

Not on `load`. MapLibre's `load` event also waits for the first complete render,
which never arrives if a tile request hangs; gating on it produced a map that
rendered its background and stayed permanently empty.

A style change asks MapLibre to diff the new style against the one on the map,
with a `transformStyle` that carries the runtime's own sources, layers and
sprites into the new style, so the diff leaves them where they are. The map
does not go blank, sources both styles share keep their tiles, and a sprite
and glyphs both styles use are not requested again. The carried layers keep
their template order and their `before_id`, and go back to their props. The
runtime's sources keep their feature state, and its images, terrain and sky
stay as declared. The declared `glyphs` and `font_faces` are not carried: the
diff sets the new style's own, and `style.load` puts the declared ones in
place again before anything is drawn, so a value MapLibre refuses cannot make
it refuse the whole style. Nor is the light: MapLibre's `setLight` leaves the
style's own light in the stylesheet, which is what the diff compares, so the
runtime sets the declared light again over the new style's own. Style-scoped
work and `HoloMap.API` calls made meanwhile wait until MapLibre has made the
change.

A change the diff cannot make, such as a style that sets `centerAltitude`,
makes MapLibre build the new style from scratch, and so does
`HoloMap.API.set_style/3` with `diff: false` and a change made before the
first style has loaded. That returns the map to the state above: the runtime
declares everything it owns again on the next `style.load`, and the work that
waited runs after it.

A style MapLibre cannot load fires no `style.load`: MapLibre reports it
through the map's `error` event, and nothing else. So the runtime listens for
`error` while it waits for a style, and only then. A listener stops MapLibre
logging the errors nothing listens to, so this one logs what nothing else
hears, the failure among them. A change MapLibre was to diff, whose request
fails before any JSON arrives, ends as a diff that changed nothing does: the
work that waited runs on the style the map kept. A new style, the first among
them, fails on the style object MapLibre built for it, whose errors carry it,
and leaves the map with no style: the requests that waited are answered with
an error, and the rest waits for the next style.

A WebGL context loss takes the style away: MapLibre destroys it, and once the
browser gives the context back, builds it again from a snapshot taken at the
loss, which holds the runtime's own sources, layers, sprites, terrain, sky,
glyphs, font faces and images, but the style's own light, so the runtime sets
the declared light again. Style-scoped work and `HoloMap.API` calls made in
between wait, and the
`style.load` of the rebuilt style is not a new style's: what the runtime had
added stays its own, an id it had left to the style stays the style's, and
only a definition rendered in between is decided as on a new style. The
runtime sets the declared global state again, which MapLibre replaces with
the one the map was built with, and diffs a style change asked for in between
against the rebuilt style, which would otherwise replace it.

Markers, popups and controls wait for nothing. They attach to the map object,
not to the style, and queueing them would mean controls that never appear when a
tile server is slow.

## Update costs

Not every prop change costs the same. In rough order:

| Change | Cost |
| ------ | ---- |
| A paint or layout property | `setPaintProperty` / `setLayoutProperty`. Free |
| A layer filter | `setFilter`. Free |
| A layer zoom range | `setLayerZoomRange`. Free |
| A layer's `before_id` | `moveLayer`. Free |
| A GeoJSON source's `data` | `setData`. Free; no layer is disturbed |
| A GeoJSON source's `cluster`, `cluster_radius` or `cluster_max_zoom` | `setClusterOptions`. The clusters are built again; no layer is disturbed |
| A vector, raster or raster-dem source's `tiles` or `url` | `setTiles` / `setUrl`. The tiles are requested again; no layer or terrain is disturbed |
| An image source's `url` or `coordinates` | `updateImage`. Free |
| The map's `center` / `zoom` / `bearing` / `pitch` | `jumpTo`. Free |
| A layer's `type`, `source` or `source_layer` | Remove and re-add the layer, at its place |
| Any other source key, or `tiles`, `url`, `cluster_radius` or `cluster_max_zoom` taken away | Detach the dependent layers and terrain, rebuild the source, re-add the layers at their places and the terrain |
| A `HoloMap.Sprite`'s `url` | `removeSprite` and `addSprite`. Its icons are requested again and draw nothing until they arrive |
| The map's `glyphs` or `font_faces` | `setGlyphs` / `setFontFaces`. Every label is laid out again with the new glyphs |
| `HoloMap.Light`'s props | `setLight`. The extrusions move to the new shading over the style's transition, 300 ms by default |
| The map's `style` | MapLibre diffs the basemap; the runtime's sources, layers, images, sprites, terrain and sky stay, and its light is set again. A change to the style's own sprite loads the added sprites again. A change the diff cannot make discards everything and declares it again on the next `style.load` |
| A control's props | Remove and re-add the control, at its place in its corner |

The practical guidance: put frequently-changing data in a GeoJSON source's
`data` prop and frequently-changing appearance in `paint`. Both are free. A
tile set that follows state belongs in `tiles` or `url`, and clustering that
follows state in the cluster props.

A source changed in place is compared with the spec the component gave
before, not with what MapLibre holds: on a map built with
`collectResourceTiming`, MapLibre writes that flag into the spec `addSource`
is given, so the runtime hands it a copy.

## Two consequences of DOM morphing

Hologram does **not** tear the old page's DOM down and build the new one on
client-side navigation. It *morphs* one into the other, patching attributes in
place. Any library reconciling DOM state against a long-lived JavaScript object
has to account for that, and `HoloMap` learned both the hard way.

**Definitions must be matched by ownership, not containment.** During a
navigation the outgoing map's definition elements briefly carry the incoming
page's values. A reconciler trusting containment reads that as prop changes on a
live map, moving its camera and dispatching the resulting `moveend` through
`Hologram.dispatchAction`, which is deferred and therefore lands on whichever
page is mounted by then. That surfaced as `FunctionClauseError` in the
*destination* page's `action/3`. Hence `data-hm-map`, and hence camera moves the
reconciler initiates carrying an event marker so they are never reported back.

**Staleness is not `isConnected`.** The outgoing container is patched into the
incoming one rather than removed, so it never stops being connected to the
document. Disposal keyed on `isConnected` alone leaked one WebGL context per
navigation, against a browser limit of roughly sixteen. Staleness is decided by
the container's `id` as well, for disposal and for every action the runtime
dispatches: MapLibre goes on firing for the outgoing map in the moment between
the patch and its disposal, and a `sourcedata` it fired then reached the
destination page's `action/3` until the dispatch guard used the same test.

## Pages restored from history

When the browser goes Back or Forward, Hologram restores the page from a
snapshot of its components' state, taken when the page was left, and runs no
`init`. The boot action `init` puts in place on a first load never comes, and
the container would stay empty. So `HoloMap.Map` renders, after its
definitions, a script that dispatches the same boot action through
`Hologram.dispatchAction`. Hologram runs a script when it puts it in the page:
on a first load, on a navigation and on a restore. It keys a script by its
code, which names the cid, so a render that keeps the script does not run it
again. On a first load and on a navigation both boots come, and the second
finds the map built on its container and only reconciles it. The script
carries the cid as the text of two JavaScript strings, which Hologram escapes
for a string inside a script, on the server and in the browser alike, so a
cid built from text a user wrote can end neither the string nor the element.

The boot goes through an action, rather than from the script straight into
the runtime, because of where the runtime lives. Hologram builds one bundle per
page, and each carries its own copy of `runtime.mjs`, with its own registry of
maps. Hologram keeps one set of JavaScript bindings per Elixir module, which
the page bundle that loaded last sets, so `HoloMap.Runtime` reaches that
bundle's copy whatever page is on screen, and a page restored without loading
its bundle again leaves the bindings as they are. A boot through
`HoloMap.Runtime` lands in the copy that every `HoloMap.API` call and request
reaches as well.

`Hologram.dispatchAction` runs the action in a task of its own, after the
MutationObserver callbacks of the render that put the restored page in. When
the page left held a map in the same place, that render patched its container
into the restored map's, and the copy of the runtime that built the left map
has removed it by the time the restored map is built on the same element.

## Testing

Three suites, because the library has two halves and only one of them runs on
the BEAM:

- `mix test` covers everything that builds JSON. Component tests render through
  Hologram's own renderer and assert on the attributes each component emits.
- `test/js/` unit-tests `runtime.mjs` with Node's own test runner, against a
  fake `maplibre-gl` and a minimal DOM, both in `test/js/support/`. The tests
  change definition attributes the way Hologram does and assert on what the
  reconciler asked MapLibre for: which call a prop change becomes, what waits
  for `style.load`, what a style change keeps and what it declares again,
  and what ends a style that fails to load. `test/js/maplibre.test.mjs`
  checks the fake's model of a style change, and of the ways a style fails,
  against MapLibre's. The tests need Node.js 22.15 or later and nothing else,
  so no npm install, browser or network:

  ```console
  $ node --test "test/js/**/*.test.mjs"
  ```

- `demo/test/browser/` drives a real MapLibre instance through Playwright and
  asserts on what MapLibre actually built, through `getLayer`,
  `getPaintProperty` and `getFilter`, reached via `window.HoloMap.map/1`.

The split is forced: Hologram's JS interop is a no-op on the server, so no
amount of ExUnit reaches `runtime.mjs`. The unit tests run on every push to
`main` and on every pull request; only the browser suite shows that MapLibre
accepts what the reconciler hands it. Both navigation bugs above were found by
the browser suite and are pinned there. Its navigation script also goes Back
and Forward between pages with and without maps, and checks that each
restored map works as on a first load and that no map outlives its page.
