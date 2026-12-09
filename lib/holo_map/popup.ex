defmodule HoloMap.Popup do
  @moduledoc """
  A tooltip anchored to a coordinate.

      <HoloMap.Popup id="details" lng_lat={@selected_coords}>
        <h3>{@selected.name}</h3>
        <p>{@selected.address}</p>
      </HoloMap.Popup>

  A popup declared here is *open*. Closing it means not rendering it, which is
  ordinary conditional rendering:

      {%if @selected}
        <HoloMap.Popup id="details" lng_lat={@selected.coords}>
          <h3>{@selected.name}</h3>
        </HoloMap.Popup>
      {/if}

  That is the whole state model. There is no imperative open/close, because
  "which popup is open" is application state and belongs in your component.

  ## Props

  | Prop | Type | Notes |
  | ---- | ---- | ----- |
  | `id` | string | **Required.** Identity across re-renders |
  | `lng_lat` | `{lng, lat}` | **Required**, unless `track_pointer` is set. Where the popup points |
  | `track_pointer` | boolean | Follow the pointer over the map in place of `lng_lat`. See [Following the pointer](#module-following-the-pointer) |
  | `html` | string | Content as an HTML string, inserted as markup, instead of slot content |
  | `text` | string | Content as plain text, never read as markup. Wins over `html` and slot content |
  | `close_button` | boolean | Show MapLibre's own close button |
  | `close_on_click` | boolean | Close when the map is clicked |
  | `close_on_move` | boolean | Close when the camera moves |
  | `anchor` | string | Which side of the popup touches the coordinate |
  | `offset` | number, `[x, y]` or map | Pixel offset from the anchor |
  | `class_name` | string | Extra classes on the popup element |
  | `max_width` | string | CSS max-width, default `"240px"` |
  | `focus_after_open` | boolean | Move keyboard focus into the popup |
  | `subpixel_positioning` | boolean | Position on fractional pixels |
  | `padding` | map | Pixels to keep between the popup and the map's edges as MapLibre picks the side it opens on: any of `:top`, `:bottom`, `:left` and `:right`. Applies when `anchor` is not set |
  | `location_occluded_opacity` | number or string | CSS opacity of the popup while its coordinate is behind the globe. Left out, the popup keeps its opacity |


  > #### `html` is inserted as markup {: .warning}
  >
  > MapLibre inserts `html` as markup, and Hologram escapes none of the three
  > ways to write it:
  >
  > * A plain literal, `html="<b>hi</b>"`, arrives with its character
  >   references decoded, so `html="&lt;b&gt;"` is the markup `<b>`.
  > * A literal with an inserted value, `html="<b>{@name}</b>"`, arrives as
  >   the text and the value joined, neither escaped. A `@name` of
  >   `<img src=x onerror=alert(1)>` is inserted as an `img` element with an
  >   `onerror` handler.
  > * An expression, `html={@html}`, arrives as it is, so an escaped string
  >   such as `html={"&lt;b&gt;"}` stays escaped and shows the characters.
  >
  > The application must escape an untrusted value before it interpolates
  > it. `Plug.HTML.html_escape/1`, which comes with Phoenix, does that. Call
  > it on the server: in `init/3`, or in a command, which hands the escaped
  > value to an action with `put_action/3`, since a command gets the server
  > struct and cannot put state.
  >
  >     state :html, :string
  >
  >     def init(_params, component, _server) do
  >       place = MyApp.Places.get!(1)
  >       name = Plug.HTML.html_escape(place.name)
  >
  >       put_state(component, :html, "<b>\#{name}</b>")
  >     end
  >
  > A value that only needs showing, such as a place name, is safer in
  > `text`. See the [Limitations guide](limitations.html#untrusted-content-in-popups).

  ## Following the pointer

  `track_pointer` makes the popup follow the pointer over the map, as
  MapLibre's `trackPointer()` does, and `lng_lat` is then not needed. It suits
  a hover readout:

      {%if @hovered}
        <HoloMap.Popup id="hover" track_pointer close_button={false}
                       close_on_click={false} focus_after_open={false}>
          {@hovered.name}
        </HoloMap.Popup>
      {/if}

  MapLibre shows such a popup only while the pointer is over the map, from
  its first move there, and hides it on a touch screen, which has no pointer
  to follow. It closes the popup on a map click unless `close_on_click` is
  `false`, and moves keyboard focus into it as it opens unless
  `focus_after_open` is `false`, which is why both are set above. The popup
  keeps following the pointer through changes to its other props. Set back
  to `false` or `nil`, `track_pointer` anchors the popup to `lng_lat` again,
  in place, and set again it follows the pointer from its next move.

  ## Text, HTML or slot content

  A popup shows one of three things:

    * `text`, through MapLibre's `setText`, which puts it in a text node.
      Nothing in it is markup: `text={@name}` with a `@name` of
      `<img src=x onerror=alert(1)>` shows those characters. Written as a
      literal, `text` arrives as any literal attribute does since Hologram 0.12,
      with its character references decoded and any inserted value joined
      unescaped, and the result shows as text all the same.
    * `html`, through MapLibre's `setHTML`, which inserts it as markup.
    * Slot content, through `setHTML` too: MapLibre receives the markup
      Hologram rendered in the slot. The tags written in the template are
      markup, and a value Hologram rendered as text, such as `{@name}`,
      arrives escaped and shows as text. A value in an attribute is as safe
      as anywhere else on the page, so `href={@url}` with a `javascript:` URL
      runs when clicked, inside the popup or out of it.

  `text` wins over `html`, and `html` over slot content. A popup given both
  `text` and `html` shows the text and logs a console warning: showing the
  html instead would silently drop the choice of text, the one that keeps
  markup out of the page. Each updates in place when it changes.

      <HoloMap.Popup id="review" lng_lat={@coords} text={@review.body} />

  ## Closing with the built-in button

  MapLibre closes a popup on its own for three reasons: the close button, a
  click on the map (`close_on_click`, on by default) and a camera move
  (`close_on_move`). None of them go through your state, so without help the
  component that rendered the popup still believes it is open, and clicking the
  same thing again changes nothing, re-renders nothing, and the popup never
  comes back.

  `on_close` is what closes that gap. Handle it by clearing whatever state
  opened the popup, and the declaration matches reality again:

      {%if @selected}
        <HoloMap.Popup id="details" lng_lat={@selected.coords} on_close={:selection_cleared}>
          <h3>{@selected.name}</h3>
        </HoloMap.Popup>
      {/if}

      state :selected, :map

      def action(:selection_cleared, _params, component) do
        put_state(component, :selected, nil)
      end

  If you would rather not handle it, set `close_button={false}` and
  `close_on_click={false}` so the only way to close the popup is through your
  own state.

  A changed declaration always re-asserts itself: if the props change while
  MapLibre has the popup closed, it reopens. Selecting a different feature
  therefore works whether or not the previous popup was dismissed.

  ## Events

  `on_open` fires when the popup is added to the map: when it first renders,
  and when a changed declaration reopens a popup MapLibre had closed.
  `on_close` fires for every close MapLibre performs on its own. Neither fires
  when the application stops rendering the popup, since that close already
  comes from its own state, nor when a change to `anchor`, `close_button`,
  `close_on_click`, `close_on_move`, `focus_after_open` or
  `location_occluded_opacity` replaces an open popup with one built with the
  new options: the popup stays open throughout. MapLibre has no setter for
  any of them. The other props change the popup in place.
  Neither carries a payload.

  > #### Slot content is cloned {: .warning}
  >
  > Like `HoloMap.Marker`, popup content reaches MapLibre as an HTML clone, so
  > Hologram event bindings inside the slot do not fire. Put interactive
  > controls outside the map and drive them from state instead. See the
  > [Limitations guide](limitations.html).

  ## Keyboard focus

  With `focus_after_open`, which is on unless the popup turns it off,
  MapLibre moves keyboard focus into the popup when it opens: when it first
  renders, and when a changed declaration reopens a popup MapLibre had
  closed. A popup replaced while open by one built with new options opens
  without taking focus, since nothing asked for an open, and its next open
  takes focus as `focus_after_open` says.
  """

  use HoloMap.Def

  @options [
    close_button: "closeButton",
    close_on_click: "closeOnClick",
    close_on_move: "closeOnMove",
    anchor: "anchor",
    offset: "offset",
    class_name: "className",
    max_width: "maxWidth",
    focus_after_open: "focusAfterOpen",
    subpixel_positioning: "subpixelPositioning",
    padding: "padding",
    location_occluded_opacity: "locationOccludedOpacity"
  ]

  @option_names Keyword.keys(@options)

  @keys @options ++ [html: "html", text: "text", track_pointer: "trackPointer"]

  @booleans [
    :close_button,
    :close_on_click,
    :close_on_move,
    :focus_after_open,
    :subpixel_positioning,
    :track_pointer
  ]

  prop :id, :string, required: true
  # Required unless track_pointer is set (see build/1).
  prop :lng_lat, :any, default: nil
  prop :html, :string, default: nil
  prop :text, :string, default: nil
  prop :close_button, :any, default: nil
  prop :close_on_click, :any, default: nil
  prop :close_on_move, :any, default: nil
  prop :anchor, :string, default: nil
  prop :offset, :any, default: nil
  prop :class_name, :string, default: nil
  prop :max_width, :string, default: nil
  prop :focus_after_open, :any, default: nil
  prop :subpixel_positioning, :any, default: nil
  prop :padding, :any, default: nil
  prop :location_occluded_opacity, :any, default: nil
  prop :track_pointer, :any, default: nil

  prop :on_close, :any, default: nil
  prop :on_open, :any, default: nil

  @impl Hologram.Component
  def template do
    ~HOLO"""
    <div
      data-hm="popup"
      data-hm-key={@id}
      data-hm-map={HoloMap.Def.map_cid!(@map_cid)}
      data-hm-spec={HoloMap.Popup.build(%{
        id: @id,
        lng_lat: @lng_lat,
        html: @html,
        text: @text,
        close_button: @close_button,
        close_on_click: @close_on_click,
        close_on_move: @close_on_move,
        anchor: @anchor,
        offset: @offset,
        class_name: @class_name,
        max_width: @max_width,
        focus_after_open: @focus_after_open,
        subpixel_positioning: @subpixel_positioning,
        padding: @padding,
        location_occluded_opacity: @location_occluded_opacity,
        track_pointer: @track_pointer
      })}
      data-hm-events={HoloMap.Def.events(close: @on_close, open: @on_open)}
    ><div data-hm-content><slot /></div></div>
    """
  end

  @doc false
  @spec build(map()) :: String.t()
  def build(props) do
    props = props |> HoloMap.Spec.booleans(@booleans) |> padding()

    if is_nil(props.lng_lat) and props.track_pointer != true do
      raise ArgumentError,
            "HoloMap.Popup #{inspect(props.id)} needs a lng_lat to point at, " <>
              "unless track_pointer makes it follow the pointer"
    end

    props
    |> HoloMap.Spec.take(@keys)
    |> Map.put("lngLat", HoloMap.Spec.lng_lat(props.lng_lat))
    |> HoloMap.Def.spec()
  end

  # MapLibre's PaddingOptions, which HoloMap.API.set_padding/2 takes as well.
  defp padding(%{padding: padding} = props) when not is_nil(padding),
    do: %{props | padding: HoloMap.API.__padding__(padding)}

  defp padding(props), do: props

  # MapLibre popup options from a map in this component's vocabulary, which is
  # what `HoloMap.Marker`'s `popup_options` takes. The atom keys this component
  # knows go through its key table and boolean coercion. Any other key passes
  # through as given, so string keys remain the escape hatch they are elsewhere.
  # A `nil` value is dropped whatever its key, as `HoloMap.Spec` drops it.
  @doc false
  @spec options(map()) :: map()
  def options(options) when is_map(options) do
    converted =
      options
      |> HoloMap.Spec.booleans(@booleans)
      |> padding()
      |> HoloMap.Spec.take(@options)

    Enum.reduce(options, converted, fn
      {key, _value}, acc when key in @option_names -> acc
      {_key, nil}, acc -> acc
      {key, value}, acc -> Map.put(acc, key, value)
    end)
  end
end
