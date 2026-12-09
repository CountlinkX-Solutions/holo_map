defmodule Demo.MarkersPage do
  use Hologram.Page

  route "/markers"
  layout Demo.MainLayout, page_title: "Markers and popups - HoloMap", active: :markers

  state :style, :string
  state :selected, :map
  state :note, :string
  state :note_open, :boolean
  state :note_color, :string
  state :note_popup_width, :string
  state :note_anchor, :string
  state :pointer_popup, :boolean
  state :depot_open, :boolean
  state :pin, :list
  state :drag_events, :integer
  state :drag_phase, :string
  state :icon, :string
  state :places, :map
  state :icon_size, :float

  @style_url "https://demotiles.maplibre.org/style.json"

  # From MapLibre's own documentation assets. Note that the demo-tiles style
  # ships no sprite at all, so without HoloMap.Image there is no icon name a
  # symbol layer could possibly resolve.
  @icon "https://maplibre.org/maplibre-gl-js/docs/assets/custom_marker.png"

  # A visitor's note, as an application would get one from a form: markup the
  # page must show as characters. Inserted as markup, the img would run its
  # onerror handler.
  @first_note ~s(<img src=x onerror="window.holoMapInjected = true"> <b>Best beach</b> on the island)
  @second_note ~s(<b>Changed:</b> the reef <img src=x onerror="window.holoMapInjected = true">)

  # The purple pin's two colours, and its popup's two widths. MapLibre takes
  # either only while it builds the marker or the popup.
  @note_colors ["#7c3aed", "#db2777"]
  @note_popup_widths ["240px", "320px"]

  # The note popup's two anchors, which MapLibre also takes only while it
  # builds the popup.
  @note_anchors ["bottom", "top"]

  def init(_params, component, _server) do
    put_state(component,
      style: @style_url,
      selected: nil,
      note: @first_note,
      note_open: false,
      note_color: hd(@note_colors),
      note_popup_width: hd(@note_popup_widths),
      note_anchor: hd(@note_anchors),
      pointer_popup: false,
      depot_open: false,
      pin: [-69.93, 18.48],
      drag_events: 0,
      drag_phase: "idle",
      icon: @icon,
      places: places(),
      icon_size: 0.5
    )
  end

  def template do
    ~HOLO"""
    <h1>Markers and popups</h1>
    <p>
      Markers are DOM elements above the map: cheap to style, expensive in bulk. The
      draggable one writes its position back into state on every <code>dragend</code>.
    </p>
    <p>
      The purple pin's popup shows a visitor's note through <code>popup_text</code>, and
      the second button shows it in a <code>HoloMap.Popup</code> through <code>text</code>.
      Both reach MapLibre's <code>setText</code>, so the markup in the note shows as
      characters and never runs.
    </p>
    <p>
      The recolour and widen buttons give the purple pin a new colour, or its popup a new
      width, and the last button gives the note's <code>HoloMap.Popup</code> another anchor.
      MapLibre takes each only by building the pin or the popup again. A popup you opened
      opens again on the new one, and keyboard focus stays where it was: you opened nothing.
      A popup you open takes focus, as <code>focus_after_open</code> asks by default.
    </p>
    <p>
      The pointer button renders a <code>HoloMap.Popup</code> with <code>track_pointer</code>,
      which follows the pointer while it is over the map and needs no coordinate. The depot
      button opens and closes the blue pin's popup through <code>popup_open</code>; a click on
      the pin still toggles it in between.
    </p>
    <p>
      Both maps name the Trusted Types policy <code>holo-map</code>, so the page also works
      where its Content Security Policy enforces Trusted Types. The chip marker's and the
      details popup's markup then need the page's <code>default</code> policy.
    </p>

    <div class="controls">
      <span>draggable pin: {Demo.MarkersPage.format(@pin)} · {@drag_phase} · {@drag_events} drag events</span>
      <button $click={:clear}>Clear popup</button>
      <button $click={:change_note}>Change the note</button>
      <button $click={:toggle_note}>Note in a popup</button>
      <button $click={:recolour_note_pin}>Recolour the note pin</button>
      <button $click={:widen_note_popup}>Widen the note's popup</button>
      <button $click={:turn_note_over}>Turn the note over</button>
      <button $click={:toggle_pointer_popup}>{Demo.MarkersPage.pointer_label(@pointer_popup)}</button>
      <button $click={:toggle_depot}>{Demo.MarkersPage.depot_label(@depot_open)}</button>
    </div>

    <HoloMap.Map
      cid="markers"
      style={@style}
      center={{-70.0, 19.0}}
      zoom={6}
      height="480px"
      class="map"
      trusted_types_policy="holo-map"
      on_click={:clear}
    >
      <HoloMap.Control.Navigation />

      <HoloMap.Marker
        id="default-pin"
        lng_lat={{-70.70, 19.45}}
        color="#dc2626"
        on_click={%{action: :select, params: %{name: "Santiago"}}}
      />

      <HoloMap.Marker id="custom-pin" lng_lat={{-68.37, 18.58}}
                      on_click={%{action: :select, params: %{name: "Punta Cana"}}}>
        <div class="chip">Punta Cana</div>
      </HoloMap.Marker>

      <HoloMap.Marker
        id="draggable-pin"
        lng_lat={@pin}
        color="#059669"
        draggable
        on_drag_start={:pin_drag_started}
        on_drag={:pin_dragging}
        on_drag_end={:pin_moved}
      />

      <HoloMap.Marker
        id="note-pin"
        lng_lat={{-71.10, 18.21}}
        color={@note_color}
        class_name="note-pin"
        popup_text={@note}
        popup_options={%{
          class_name: "note-pin-popup",
          close_on_move: false,
          max_width: @note_popup_width
        }}
      />

      <HoloMap.Marker
        id="depot-pin"
        lng_lat={{-71.65, 19.85}}
        color="#2563eb"
        class_name="depot-pin"
        popup_text="Monte Cristi depot: open from 6:00 to 22:00"
        popup_options={%{class_name: "depot-popup", close_on_move: false}}
        popup_open={@depot_open}
      />

      {%if @pointer_popup}
        <HoloMap.Popup
          id="pointer"
          track_pointer
          class_name="pointer-popup"
          close_button={false}
          close_on_click={false}
          focus_after_open={false}
          text="Following the pointer"
        />
      {/if}

      {%if @note_open}
        <HoloMap.Popup
          id="note"
          lng_lat={{-69.33, 19.21}}
          text={@note}
          class_name="note-popup"
          anchor={@note_anchor}
          close_on_move={false}
          on_close={:hide_note}
        />
      {/if}

      {%if @selected}
        <HoloMap.Popup
          id="details"
          lng_lat={@selected.coords}
          close_on_move={false}
          on_close={:clear}
        >
          <h3>{@selected.name}</h3>
          <p>
            Rendered from page state. Closing it, with the button or by clicking the map,
            reports back through <code>on_close</code>, which clears that state so the
            declaration and the screen agree again.
          </p>
        </HoloMap.Popup>
      {/if}
    </HoloMap.Map>

    <h2>The same idea at scale</h2>
    <p>
      A marker is a DOM node, which is why the map above holds three and not three thousand.
      Past a few dozen, the points belong in a source and a symbol layer, which renders on the
      GPU.
    </p>
    <p>
      That needs an icon, and <code>icon_image</code> names an image rather than fetching one.
      the name has to exist in the style's sprite or be registered first. This style ships no
      sprite at all, so <code>HoloMap.Image</code> is the only thing making the icon below
      resolvable. Remove it and the layer draws nothing, silently.
    </p>

    <div class="controls">
      <button $click={:set_icon_size, value: 0.35}>Small icons</button>
      <button $click={:set_icon_size, value: 0.5}>Medium icons</button>
      <button $click={:set_icon_size, value: 0.9}>Large icons</button>
      <span>icon size {@icon_size}</span>
    </div>

    <HoloMap.Map
      cid="symbols"
      style={@style}
      center={{-70.0, 19.0}}
      zoom={6}
      height="420px"
      class="map"
      trusted_types_policy="holo-map"
    >
      <HoloMap.Image id="place-pin" url={@icon} />

      <HoloMap.Source.GeoJSON id="places" data={@places} />

      <HoloMap.Layer.Symbol
        id="places-icons"
        source="places"
        layout={%{
          icon_image: "place-pin",
          icon_size: @icon_size,
          icon_allow_overlap: true,
          icon_anchor: "bottom",
          text_field: ["get", "name"],
          text_size: 11,
          text_offset: [0, 0.6],
          text_anchor: "top"
        }}
        paint={%{text_color: "#111827", text_halo_color: "#ffffff", text_halo_width: 1.5}}
      />

      <HoloMap.Control.Navigation position="top-right" />
    </HoloMap.Map>
    """
  end

  @doc false
  def pointer_label(true), do: "Stop the pointer popup"
  def pointer_label(false), do: "Popup follows the pointer"

  @doc false
  def depot_label(true), do: "Close the depot's popup"
  def depot_label(false), do: "Open the depot's popup"

  @doc false
  def format([lng, lat]), do: "#{Float.round(lng * 1.0, 4)}, #{Float.round(lat * 1.0, 4)}"

  def action(:select, params, component) do
    coords =
      case params.name do
        "Santiago" -> [-70.70, 19.45]
        _other -> [-68.37, 18.58]
      end

    put_state(component, :selected, %{name: params.name, coords: coords})
  end

  def action(:pin_drag_started, _params, component) do
    put_state(component, drag_phase: "dragging", drag_events: 0)
  end

  # Writing the position back on every frame is the demanding case: each one is
  # a state update, a re-render, and a setLngLat back into the marker MapLibre
  # is currently dragging.
  def action(:pin_dragging, params, component) do
    put_state(component,
      pin: params.lng_lat,
      drag_events: component.state.drag_events + 1
    )
  end

  def action(:pin_moved, params, component) do
    put_state(component, pin: params.lng_lat, drag_phase: "idle")
  end

  def action(:clear, _params, component) do
    put_state(component, :selected, nil)
  end

  def action(:change_note, _params, component) do
    note = if component.state.note == @first_note, do: @second_note, else: @first_note
    put_state(component, :note, note)
  end

  def action(:toggle_note, _params, component) do
    put_state(component, :note_open, !component.state.note_open)
  end

  def action(:hide_note, _params, component) do
    put_state(component, :note_open, false)
  end

  def action(:recolour_note_pin, _params, component) do
    put_state(component, :note_color, other(@note_colors, component.state.note_color))
  end

  def action(:widen_note_popup, _params, component) do
    put_state(
      component,
      :note_popup_width,
      other(@note_popup_widths, component.state.note_popup_width)
    )
  end

  def action(:turn_note_over, _params, component) do
    put_state(component, :note_anchor, other(@note_anchors, component.state.note_anchor))
  end

  def action(:toggle_pointer_popup, _params, component) do
    put_state(component, :pointer_popup, !component.state.pointer_popup)
  end

  def action(:toggle_depot, _params, component) do
    put_state(component, :depot_open, !component.state.depot_open)
  end

  def action(:set_icon_size, params, component) do
    put_state(component, :icon_size, params.value)
  end

  # The one of the two values that `current` is not.
  defp other([first, second], current) do
    if current == first, do: second, else: first
  end

  defp places do
    features =
      for {name, lng, lat} <- [
            {"Santo Domingo", -69.93, 18.48},
            {"Santiago", -70.70, 19.45},
            {"Punta Cana", -68.37, 18.58},
            {"Puerto Plata", -70.69, 19.79},
            {"Barahona", -71.10, 18.21},
            {"Samaná", -69.33, 19.21},
            {"San Juan", -66.11, 18.47}
          ] do
        %{
          "type" => "Feature",
          "properties" => %{"name" => name},
          "geometry" => %{"type" => "Point", "coordinates" => [lng, lat]}
        }
      end

    %{"type" => "FeatureCollection", "features" => features}
  end
end
