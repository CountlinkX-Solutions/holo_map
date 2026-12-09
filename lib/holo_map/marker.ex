defmodule HoloMap.Marker do
  @moduledoc """
  A pin at a coordinate, rendered as a DOM element above the map.

      <HoloMap.Marker id="office" lng_lat={{-70.66, 19.45}} color="#ef4444" />

  With custom markup, given as slot content:

      <HoloMap.Marker id="office" lng_lat={{-70.66, 19.45}} on_click={:office_clicked}>
        <div class="rounded-full bg-white px-2 py-1 shadow">Head office</div>
      </HoloMap.Marker>

  ## Markers versus symbol layers

  A marker is a DOM node. That makes it easy to style with your own CSS and
  cheap to reason about, and expensive at scale. A few dozen is comfortable, a
  few thousand is not. Past that, put the points in a
  `HoloMap.Source.GeoJSON` and draw them with `HoloMap.Layer.Circle` or
  `HoloMap.Layer.Symbol`, which render on the GPU. `HoloMap.Image` is what lets
  that symbol layer use an icon of your own.

  ## Props

  | Prop | Type | Notes |
  | ---- | ---- | ----- |
  | `id` | string | **Required.** Identity across re-renders |
  | `lng_lat` | `{lng, lat}` | **Required.** Where the marker sits |
  | `color` | string | Fill colour of the default pin. Ignored when slot content is given |
  | `scale` | number | Size multiplier for the default pin |
  | `draggable` | boolean | Let the user move the marker |
  | `rotation` | number | Rotation in degrees |
  | `offset` | `[x, y]` | Pixel offset from the anchor point |
  | `anchor` | string | `"center"`, `"top"`, `"bottom"`, `"left"`, `"right"` and the corners |
  | `pitch_alignment` / `rotation_alignment` | string | `"map"`, `"viewport"` or `"auto"` |
  | `opacity` | string | CSS opacity |
  | `opacity_when_covered` | number or string | CSS opacity while 3D terrain or the globe covers the marker. MapLibre's default is `"0.2"` |
  | `class_name` | string | Extra classes on the marker element |
  | `popup_html` | string | Attach a popup that opens when the marker is clicked, its content inserted as markup |
  | `popup_text` | string | Attach that popup with plain text, never read as markup. Wins over `popup_html` |
  | `popup_options` | map | Options for that popup, in `HoloMap.Popup`'s vocabulary. String keys reach MapLibre unchanged |
  | `popup_open` | boolean | Open or close that popup from state. See [The popup](#module-the-popup) |

  ## The popup

  A click on the marker opens its popup and a second click closes it, as in
  MapLibre. With `focus_after_open`, which is on unless `popup_options` turns
  it off, MapLibre moves keyboard focus into a popup the user opens.

  `popup_open` opens the popup from the application's state, and closes it,
  as MapLibre's `togglePopup` does:

      <HoloMap.Marker id="depot" lng_lat={@depot} popup_text="Main depot"
                      popup_open={@selected == "depot"} />

  It applies when the marker is built with it set to `true`, and when its
  value changes. An open it asks for takes keyboard focus as
  `focus_after_open` says. In between, the marker's popup is the user's: a
  click on the marker still opens and closes it, and MapLibre still closes it
  on a map click, and a render that leaves `popup_open` as it was leaves the
  popup as the user left it. Set it to `false` and back to `true` to open the
  popup again, or set it to `nil` to leave the popup to the user's clicks
  alone. It does nothing for a marker without `popup_html` or `popup_text`.
  MapLibre neither opens the popup of a marker that terrain covers nor lets it
  stay open there, and tells a covered marker by its opacity: a marker whose
  `opacity` equals its `opacity_when_covered`, `"0.2"` unless set, never opens
  its popup, by a click or by `popup_open`.

  MapLibre takes the slot content, `color`, `scale`, `class_name`, `anchor`
  and `click_tolerance` only while it builds a marker, and most popup options
  only while it builds a popup, so a change to one of them, or to
  `popup_options`, builds the marker or its popup again. A popup the user had
  open opens again on the new one, without taking keyboard focus: the user
  opened nothing. Its next open takes focus as `focus_after_open` says. A
  popup the user had closed stays closed, unless `popup_open` changes in the
  same render, which opens or closes the new one. A change to `popup_html` or
  `popup_text` alone updates the popup in place, and MapLibre moves focus into
  an open popup whose content changes, as it does for any popup.


  > #### `popup_html` is inserted as markup {: .warning}
  >
  > MapLibre inserts `popup_html` as markup, and Hologram escapes none of the
  > three ways to write it:
  >
  > * A plain literal, `popup_html="<b>hi</b>"`, arrives with its character
  >   references decoded, so `popup_html="&lt;b&gt;"` is the markup `<b>`.
  > * A literal with an inserted value, `popup_html="Hi {@name}"`, arrives
  >   as the text and the value joined, neither escaped. A `@name` of
  >   `<img src=x onerror=alert(1)>` is inserted as an `img` element with an
  >   `onerror` handler.
  > * An expression, `popup_html={@popup_html}`, arrives as it is, so an
  >   escaped string such as `popup_html={"&lt;b&gt;"}` stays escaped and
  >   shows the characters.
  >
  > The application must escape an untrusted value before it interpolates
  > it. `Plug.HTML.html_escape/1`, which comes with Phoenix, does that. Call
  > it on the server: in `init/3`, or in a command, which hands the escaped
  > value to an action with `put_action/3`, since a command gets the server
  > struct and cannot put state.
  >
  >     state :popup_html, :string
  >
  >     def init(_params, component, _server) do
  >       place = MyApp.Places.get!(1)
  >       name = Plug.HTML.html_escape(place.name)
  >
  >       put_state(component, :popup_html, "Hi \#{name}")
  >     end
  >
  > A value that only needs showing, such as a place name, is safer in
  > `popup_text`, which MapLibre's `setText` puts in a text node:
  > `popup_text={@name}` shows `<img src=x onerror=alert(1)>` as those
  > characters. A marker given both `popup_text` and `popup_html` shows the
  > text in its popup and logs a console warning, since showing the html
  > instead would silently drop the choice of text. Either updates the popup
  > in place when it changes. See the
  > [Limitations guide](limitations.html#untrusted-content-in-popups).

  ## Ordering

  Markers stack in the order the components appear in the template: a
  marker's element comes after the elements of the markers declared before
  it, and is drawn over them where they overlap. Markers rendered in a
  `{%for}` follow the list when it is reordered: their elements move, and
  each stays the marker it was. A marker added after the others, because it
  is rendered conditionally or MapLibre has to build it again for an option
  it takes only then, goes on top of them until the list is next reordered.

  A reorder moves only the elements out of place, and moves them with
  `Element.moveBefore` where the browser has it, as Chromium and Firefox do,
  so a marker holding keyboard focus, or a control in its slot content that
  holds it, keeps it, with no `blur` or `focus` event. A browser without
  `moveBefore` takes focus from an element it moves; `HoloMap` then gives
  focus back, but the element can hear `blur` and `focus` on the way, as it
  does in Chromium with `moveBefore` taken away, and MapLibre ends a keyboard
  drag of the marker on a `blur`.

  ## Events

  `on_click`, `on_drag_start`, `on_drag`, `on_drag_end`. Handlers receive
  `lng_lat`, which for the drag events is the position the marker moved to:

      state :coords, :tuple

      def action(:pin_moved, params, component) do
        [lng, lat] = params.lng_lat
        put_state(component, coords: {lng, lat})
      end

  ### Dragging

  Set `draggable` and the user can move the marker. `on_drag_start` fires once,
  `on_drag` on every pointer move, `on_drag_end` once at the finish.

  Writing the position back into state from `on_drag` is safe, and is the usual
  way to keep a coordinate readout live. It looks like it should not be: each
  event is a state update, a re-render, and a `setLngLat` back into the marker
  MapLibre is in the middle of dragging. It works because the value going back
  is the one MapLibre just reported, so the write is a no-op. The marker stays
  locked to the cursor, measured at zero pixels of drift.

      <HoloMap.Marker id="pin" lng_lat={@pin} draggable
                      on_drag={:pin_moved} on_drag_end={:pin_settled} />

  Use `on_drag_end` alone when only the final position matters; there is no
  reason to re-render on every frame for a value nothing reads until the drag
  is over.

  > #### Slot content is cloned {: .warning}
  >
  > MapLibre moves a marker's element into its own overlay container. Handing
  > it the node Hologram rendered would take that node out from under the
  > virtual DOM and corrupt the next patch, so `HoloMap` gives MapLibre a
  > **clone** instead. The markup renders and restyles normally, but Hologram
  > event bindings inside the slot never fire. Use `on_click` on the marker
  > itself. See the [Limitations guide](limitations.html).
  """

  use HoloMap.Def

  @keys [
    color: "color",
    scale: "scale",
    draggable: "draggable",
    rotation: "rotation",
    offset: "offset",
    anchor: "anchor",
    pitch_alignment: "pitchAlignment",
    rotation_alignment: "rotationAlignment",
    opacity: "opacity",
    opacity_when_covered: "opacityWhenCovered",
    class_name: "className",
    click_tolerance: "clickTolerance",
    subpixel_positioning: "subpixelPositioning"
  ]

  prop :id, :string, required: true
  prop :lng_lat, :any, required: true
  prop :color, :string, default: nil
  prop :scale, :any, default: nil
  prop :draggable, :any, default: nil
  prop :rotation, :any, default: nil
  prop :offset, :list, default: nil
  prop :anchor, :string, default: nil
  prop :pitch_alignment, :string, default: nil
  prop :rotation_alignment, :string, default: nil
  prop :opacity, :string, default: nil
  prop :opacity_when_covered, :any, default: nil
  prop :class_name, :string, default: nil
  prop :click_tolerance, :any, default: nil
  prop :subpixel_positioning, :any, default: nil
  prop :popup_html, :string, default: nil
  prop :popup_text, :string, default: nil
  prop :popup_options, :map, default: nil
  prop :popup_open, :any, default: nil

  prop :on_click, :any, default: nil
  prop :on_drag_start, :any, default: nil
  prop :on_drag, :any, default: nil
  prop :on_drag_end, :any, default: nil

  @impl Hologram.Component
  def template do
    ~HOLO"""
    <div
      data-hm="marker"
      data-hm-key={@id}
      data-hm-map={HoloMap.Def.map_cid!(@map_cid)}
      data-hm-spec={HoloMap.Marker.build(%{
        lng_lat: @lng_lat,
        color: @color,
        scale: @scale,
        draggable: @draggable,
        rotation: @rotation,
        offset: @offset,
        anchor: @anchor,
        pitch_alignment: @pitch_alignment,
        rotation_alignment: @rotation_alignment,
        opacity: @opacity,
        opacity_when_covered: @opacity_when_covered,
        class_name: @class_name,
        click_tolerance: @click_tolerance,
        subpixel_positioning: @subpixel_positioning,
        popup_html: @popup_html,
        popup_text: @popup_text,
        popup_options: @popup_options,
        popup_open: @popup_open
      })}
      data-hm-events={HoloMap.Def.events(
        click: @on_click,
        dragstart: @on_drag_start,
        drag: @on_drag,
        dragend: @on_drag_end
      )}
    ><div data-hm-content><slot /></div></div>
    """
  end

  @doc false
  @spec build(map()) :: String.t()
  def build(props) do
    props = HoloMap.Spec.booleans(props, [:draggable, :subpixel_positioning, :popup_open])

    props
    |> HoloMap.Spec.take(@keys)
    |> Map.put("lngLat", HoloMap.Spec.lng_lat(props.lng_lat))
    |> Map.put("popup", popup(props))
    |> HoloMap.Def.spec()
  end

  defp popup(%{popup_html: nil, popup_text: nil}), do: nil

  # Both are carried when both are given. The browser runtime shows the text
  # and warns about the html it leaves out (see HoloMap.Popup). `open` is
  # popup_open, which the browser runtime applies with togglePopup.
  defp popup(props) do
    %{"html" => props.popup_html, "text" => props.popup_text, "open" => props.popup_open}
    |> Enum.reject(fn {_key, value} -> is_nil(value) end)
    |> Enum.into(%{})
    |> Map.put("options", HoloMap.Popup.options(props.popup_options || %{}))
  end
end
