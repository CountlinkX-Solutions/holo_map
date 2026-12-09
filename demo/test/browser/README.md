# Browser tests

`HoloMap`'s Elixir half is covered by `mix test` in the library. Its browser half
cannot be: Hologram's JavaScript interop is a no-op on the server, so nothing in
`HoloMap.Runtime` or `runtime.mjs` is reachable from ExUnit. These scripts cover
that half against a real MapLibre instance in a real browser.

They assert on **what MapLibre actually built**, through `map.getLayer/1`,
`map.getPaintProperty/2` and `map.getFilter/1`, rather than on what the DOM happens
to look like, reaching the instance through `window.HoloMap.map(cid)`.

## Running

Start the demo in one terminal:

```console
$ cd demo && mix server
```

Then, in another:

```console
$ cd demo/test/browser
$ npm install
$ npx playwright install chromium   # first time only
$ npm test
```

`HOLO_MAP_DEMO_URL` overrides the base URL (default `http://localhost:4000`).

## What each covers

`coverage.mjs` covers every source and layer type, against data published by
MapLibre's own documentation: a vector source with fill and line layers and its
tile `encoding`, a
raster source over OpenStreetMap tiles, an image source stepping through radar
frames, a heatmap over six thousand earthquakes, a raster-DEM source driving
terrain and hillshade, a sky, fill-extrusion over both a basemap's own source
and application-owned GeoJSON, `antialias` reaching the WebGL context, two maps on one page,
`HoloMap.Light` shading the application's blocks, where the colour read back
from the canvas at a block must change with each light and return with the
style's light once the component goes, a `HoloMap.Layer.Background` with no
source beneath a `HoloMap.Layer.ColorRelief`, each read back from the canvas
as its colour, and each paint change reaching it, an image registered with `HoloMap.Image` and resolved by
a symbol layer's `icon_image`, a sprite the demo serves added with `HoloMap.Sprite`,
whose `"demo:pin"` icon must draw its red at its landmark, read back from the
canvas, and leave with the component, the `glyphs` and `font_faces` props
reaching `setGlyphs` and `setFontFaces` and, set back to `nil`, the style's
none, every control including
MapLibre 6's globe and terrain buttons, and each of the eleven `HoloMap.API`
functions, with an `:easing` preset whose curve the move is sampled against,
then the camera methods one step at a time, each read back from MapLibre's
camera once its move has ended: `zoom_in/2` and `zoom_out/2` by one level,
`pan_by/3` bringing what lay 200 pixels east to the centre, `rotate_to/3`,
`ease_to/2`'s `:roll`, `reset_north_pitch/2`, `stop/1` ending a long flight
short of its destination, `set_padding/2` setting one side and clearing it,
and `fit_bounds/3` with `:absolute_padding` keeping its padding and fitting
the box beside it.

This file exists because a unit test asserts that `min_zoom` becomes
`"minzoom"`, the key *this library chose*. Nothing there proves MapLibre
*accepts* that key. Only a browser does, and every component here is checked
against the live map rather than against the DOM: `map.getSource/1`,
`map.getLayer/1`, `map.getPaintProperty/2`, `map.getTerrain/0`, `map.getSky/0`.

`components.mjs` covers one map booting with a non-zero canvas and its controls;
the settings MapLibre keeps for the whole page, the basic page's map asking
for two workers, which MapLibre must start, counted as the page constructs
them, and, on a page whose Content Security Policy also enforces Trusted
Types, with the two directives Hologram's configuration adds to its own and no
`default` policy, its `trusted_types_policy` letting MapLibre start its
workers and show its attribution, so the map loads its style and tiles with
nothing refused, and a client-side navigation loading the next page's bundle
through Hologram's own policy; on the markers page under the same directives,
a marker's slot markup and a popup's slot content going through the page's
`default` policy, which the page names, with nothing refused;
`max_bounds` set from state holding the camera in, and set back to `nil` freeing
it, with neither move reported to `on_move_end` while the user's drags are;
`interactive` turning MapLibre's handlers off and on; a
GeoJSON source and its layers reaching MapLibre; a paint change arriving as
`setPaintProperty` without rebuilding the canvas; a filter change arriving as
`setFilter`; the WebGL context lost through `WEBGL_lose_context` and restored,
after which MapLibre's rebuilt style must hold the page's source and layers
as the page's, with no warning that it already defines them, and a colour
picked while the context was lost and one picked after must each reach the
layer; a question answered in an action, where the features
`HoloMap.API.query_rendered_features/2` delivers must be the ones MapLibre
itself finds, in its order, cut at the request's `limit` with the page saying
so, and `HoloMap.API.request/4`'s `getCenter` must arrive as `[lng, lat]`,
along with MapLibre reporting a query for a missing layer through its `error`
event while the query runs, which the runtime relies on to answer with an
error; markers including cloned slot markup; a visitor's note shown in a
marker's popup and in a `HoloMap.Popup` as characters, the popups holding none
of its elements and Hologram's Content Security Policy having nothing to
refuse, beside a control in which the same note inserted as markup has its
handler refused and reported; a popup opening from state;
keyboard focus moving into a marker's popup the user opens, and staying on
the button that rebuilt the marker, or gave its popup new options, while the
popup opens again, and moving into a `HoloMap.Popup` the page's state opens,
and staying on the button that turns it to another anchor while it opens
again; a `track_pointer` popup moving as far as the pointer moves over the
map, with its tip by the pointer, hidden once the pointer leaves the map and
taking no focus; a marker's popup opened, with focus, and closed through
`popup_open`, a click on the pin still opening it in between; on the vector
page, `show_tile_boundaries` and `show_collision_boxes` switched from a
button, the tile boundaries' red read back from the canvas as they come and
go, with the map not rebuilt; then `download_image/2` saving
`vector-map.png`, a PNG of the canvas's size whose pixel over Germany must
match the live frame's, read in a `render` event, `export_image/2` answering
with a JPEG data URL within its `max_bytes` that holds the same pixel, and an
export over a 1 kB cap answered with an error and nothing sent; a
cluster radius change made in place with `setClusterOptions`, the source and
its three layers kept as the same objects, then a mouse click on a cluster,
which `expand_cluster_on_click` must ease to the zoom and point MapLibre's
`getClusterExpansionZoom` and the cluster give, while the layer's `on_click`
lists the first ten points `HoloMap.API.get_cluster_leaves/4` delivers, which
must be the ones MapLibre's `getClusterLeaves` holds, in its order; on the
live data page, fifty of fifteen hundred vehicles moved through state
reaching `updateData` as fifty updates on the same source, with
`incremental`, a feed sent with `HoloMap.API.update_geojson/3` moving fifty
others away from the page's data, the next move putting every vehicle back
where the state has it with one diff, a move without `incremental` going
through `setData`, and the WebGL context lost while MapLibre's worker has a
diff, which MapLibre's snapshot leaves out and the source it builds again
must still hold; a raster
source's `tiles` switched to another tile server and back with `setTiles`,
the source and its layer kept as the same objects;
a style change between two OpenFreeMap basemaps that MapLibre diffs, keeping
the page's sources as the same objects, its layers in order beneath their
`before_id`, its image, terrain, sky and feature state, and requesting no
sprite or glyph a second time, then a style MapLibre cannot diff and a
`set_style/3` with `diff: false`, each declaring everything again, and a
style the demo does not serve, whose 404 ends the change: a halo colour
changed with it waits, then reaches the basemap the map kept, and an error
of MapLibre's own made while it waits still reaches the console, then
Positron, Bright and Positron asked for in quick succession, Bright's style
held back longest, where MapLibre forgets the second request once the first
has ended and the map must still end on Positron, its sources the same
objects and its layers in place; a
`global_state` change restyling the layers that read it, where a theme and a
population threshold must each reach MapLibre as one `setGlobalStateProperty`
call with no paint, layout or filter sent, the circles a queried feature
reports must take the new colour and the filter let through the expected
cities, a name taken out must fall back to the basemap's default, and the
values must hold through a style change MapLibre diffs; the `projection` prop
drawing a globe once the first style has loaded and switching to mercator,
to an expression and back to a real globe with no style reload, a click on
`HoloMap.Control.Globe`, a diffed style declaring its own projection that the
prop wins over, the style's own projection once the prop is taken away, and
two styles built from scratch, with `on_projection_transition` reporting
each projection the map ends up with exactly once; the geolocate control
answering `HoloMap.API.trigger_geolocate/1` in a context with a mocked
position, where `on_track_start` and `on_geolocate` must carry that
position, the camera must move to it zoomed to its accuracy, a new position
must be reported while following, a click on the button must report
`on_track_end`, a `zoom_to_user_accuracy` change must rebuild the control
with its events still arriving and the zoom kept, and in a context refused
the permission `on_error` must carry code 1 and the browser's message; the
fullscreen button making the element its `container` names fullscreen and
reporting `on_enter` and `on_exit`; `HoloMap.Control.Logo` putting one
compact MapLibre logo in its corner; on the events page,
`on_source_data_loading` and `on_source_data` leaving every source, the
page's own among them, loaded, `on_style_image_missing` naming the icon no
image provides, a drag where `on_move` with `throttle: 250` must dispatch at
most one action per 250 ms of MapLibre's own `move` events and the last must
carry where the camera stopped, as `on_move_end` does, and the WebGL context
lost and restored through `WEBGL_lose_context`, each reported;
`HoloMap.API.fly_to/2`; on the camera page's turntable map, handler
settings: a right-button drag with `drag_rotate={%{around: "pointer"}}` must
turn the map about the point where it started, which must keep its place on
screen, and the same drag about the centre must carry that point away;
`keyboard={%{rotation: false}}` must keep Shift and an arrow key from turning
the map while the arrow keys still pan it, and must turn it by MapLibre's 15
degrees once rotation is let back in; and in a context with touch, two
fingers turning 45 degrees, sent through CDP's `Input.dispatchTouchEvent`,
must not turn the map under `touch_zoom_rotate={%{rotation: false}}`, and must
turn it once rotation is let back in for touch alone, while the keyboard still
does not; on the JavaScript page, the JavaScript the layout's
`holo_map_extensions.js` registers: a `HoloMap.Layer.Custom` drawing its
colour in raw WebGL, read back from the canvas, a new colour reaching its
`update()`, and the same layer object staying in its place through a style
MapLibre diffs, drawing again after one built from scratch and after a WebGL
context loss, where MapLibre warns that it cannot restore it; a
`HoloMap.Control.Custom` appearing with its component, taking new options in
place and leaving with it; `transform_request` signing the request for the
`demo://` source, which the registered protocol serves only signed, the
towns it serves drawn, and `missing_image_resolver` drawing their dot;
on the PMTiles page, the four zones of `zones.pmtiles`, the archive the demo
writes at build time, reaching MapLibre through the `pmtiles://` protocol
the layout's `pmtiles.js` and `holo_map_extensions.js` register, a zone's
colour read back from the canvas, and the archive read with range requests
the demo's `Plug.Static` answers, then a `request_rules` header on the
towns' GeoJSON request and on no other, the sprite's and PMTiles' own reads
of the archive among them, read from the browser context, which sees the
requests MapLibre's worker makes, and a new key on MapLibre's next request;
on the stacking page, three fill layers and three markers rendered in a
`{%for}` from one list in state, MapLibre's stack and the markers' elements
following the list as it is reversed and its bottom item raised, each layer
and marker the object it was, and a marker holding keyboard focus keeping it
as a reorder moves its element, with no blur through `moveBefore`, and,
with `moveBefore` taken away as in a browser without it, given focus back by
the runtime;
teardown releasing the WebGL context; and, in a
Chromium started without WebGL, a map MapLibre cannot build reporting it
through `on_error`, each of two maps on a page reporting its own failure, and
nothing thrown uncaught; and, when Playwright's Firefox is installed, the
same `download_image/2` check in Firefox, which the suite reports as skipped
otherwise (`npx playwright install firefox` installs it).

`layers.mjs` asks whether every declared layer actually draws something. It
exists because of a bug the other suites could not see: a filter naming a
property the tiles did not carry. The expression reached the layer exactly as
written, every assertion passed, and the layer rendered nothing. Checking that a
value arrived is not the same as checking that it did anything.

`accessibility.mjs` covers every page in both colour schemes, audited with axe-core
against WCAG 2 A and AA. Contrast is the reason this is a tool and not a
calculation: Tailwind v4 emits `oklch()`, which a hand-written luminance
formula parses into nonsense. Two hand-rolled attempts here produced
contradictory numbers before axe-core gave the real answer.

`measure_geojson.mjs` is not part of `npm test`: it prints how long a
GeoJSON data change takes, from the change to the map at rest, with and
without `incremental`, measured the same way for both. It drives the browser
runtime directly with three and ten thousand vehicles, then clicks the live
data page's buttons, Hologram's render included.

`navigation.mjs` runs twenty page transitions in a row, asserting zero
uncaught errors and exactly one live map and one canvas at the end.

That second file exists because of two bugs that only appear when navigating.
Hologram does not tear the old page's DOM down and build the new one, it
*morphs* one into the other. So:

  * The outgoing map's definition elements briefly carry the incoming page's
    values, which the reconciler read as prop changes on the live map, moving
    its camera, and dispatching the resulting `moveend` to whichever page was
    mounted by the time the action ran. `data-hm-map` ownership checks and an
    event marker on reconciler-initiated camera moves fixed it.
  * The outgoing container is patched into the incoming one rather than
    removed, so it never stops being connected to the document, and a liveness
    check built on `isConnected` alone left one WebGL context leaked per
    navigation. Staleness is now decided by the container's id.

Neither is visible on a single page, and both are the sort of thing that only
shows up in a browser.

It then goes Back and Forward, because Hologram restores a page from history
without running its components' `init`, which left a restored page with an
empty container and no map (#129): from the GeoJSON page to the basic page and
back, from the index to the GeoJSON page, from the GeoJSON page to the camera
page with its three maps and back, and from a document outside the app to the
basic page. Each restored map must have one canvas in its container, be
listed by `HoloMap.cids()`, and work as on a first load: on the basic page it
is built at the zoom the restored state holds, follows a change to that state
and reports a drag to `on_move_end`; on the GeoJSON page
`HoloMap.API.request/4` reads the centre and a click on a city reaches
`on_click`; on the camera page `HoloMap.API.zoom_in/2` moves the map. After
three rounds of Back and Forward over four entries, the document must hold one
live map, one canvas and one live WebGL context.
