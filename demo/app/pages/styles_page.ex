defmodule Demo.StylesPage do
  use Hologram.Page

  route "/styles"
  layout Demo.MainLayout, page_title: "Style changes - HoloMap", active: :styles

  state :style, :any
  state :choice, :string
  state :before_labels, :string
  state :dem, :string
  state :icon, :string
  state :stations, :map
  state :halo, :string
  state :last, :string

  # Two of OpenFreeMap's keyless styles. They share their sprite, their glyphs
  # and their sources, and differ in their layers.
  @bright "https://tiles.openfreemap.org/styles/bright"
  @positron "https://tiles.openfreemap.org/styles/positron"
  @sprite "https://tiles.openfreemap.org/sprites/ofm_f384/ofm"
  @glyphs "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf"

  # The elevation source of the terrain page, and the icon of the markers page.
  @dem "https://tiles.mapterhorn.com/tilejson.json"
  @icon "https://maplibre.org/maplibre-gl-js/docs/assets/custom_marker.png"

  # Both basemaps have this label layer. The halo goes beneath it.
  @before_labels "waterway_line_label"

  # A style URL the demo does not serve: its router answers 404.
  @missing "/styles/missing.json"

  # The halo's colour, and the one it turns with the style that fails to load.
  @halo "#f59e0b"
  @halo_after_failure "#16a34a"

  def init(_params, component, _server) do
    put_state(component,
      style: @bright,
      choice: "bright",
      before_labels: @before_labels,
      dem: @dem,
      icon: @icon,
      stations: stations(),
      halo: @halo,
      last: ""
    )
  end

  def template do
    ~HOLO"""
    <h1>Style changes</h1>
    <p>
      The <code>style</code> prop applies as it changes. MapLibre diffs the new style against the
      one on the map, and <code>HoloMap</code> carries the sources and layers the components below
      declared into the new style, so only the basemap changes. The map does not go blank, and
      the sprite and glyphs both styles share are not requested again.
    </p>
    <p>
      The halo layer names <code>waterway_line_label</code> as its <code>before_id</code>, a layer
      both basemaps have, so it stays beneath the basemap's labels. The station labels draw their
      icon from a <code>HoloMap.Image</code> and their text from the basemap's glyphs. The
      terrain and the sky are the components' too, and stay through each change.
    </p>
    <p>
      The plain style sets <code>centerAltitude</code>, which MapLibre cannot diff, so switching to
      it builds the style from scratch: the map starts empty, and the runtime declares everything
      again once the new style has loaded. The last button asks for that on purpose, with
      <code>HoloMap.API.set_style/3</code> and <code>diff: false</code>.
    </p>
    <p>
      The last button asks for a style the demo does not serve, and turns the halo green in the
      same render. MapLibre reports the 404 in the browser console, the map keeps the basemap it
      had, and the halo's new colour, which waited for the new style, reaches that basemap.
    </p>

    <div class="controls">
      <button $click={:choose_style, name: "bright"}>Bright</button>
      <button $click={:choose_style, name: "positron"}>Positron</button>
      <button $click={:choose_style, name: "plain"}>Plain (built from scratch)</button>
      <button $click={:reload_style}>Reload from scratch (imperative)</button>
      <button $click={:choose_missing}>A style that is not there</button>
      <span>style {@choice}{@last}</span>
    </div>

    <HoloMap.Map
      cid="styles"
      style={@style}
      center={{11.40, 47.27}}
      zoom={11.5}
      pitch={55}
      bearing={-20}
      max_pitch={85}
      height="520px"
      class="map"
    >
      <HoloMap.Image id="station" url={@icon} />

      <HoloMap.Source.GeoJSON id="stations" data={@stations} />
      <HoloMap.Source.RasterDEM id="dem" url={@dem} encoding="terrarium" />

      <HoloMap.Terrain source="dem" exaggeration={1.3} />
      <HoloMap.Sky sky_color="#199EF3" sky_horizon_blend={0.5} horizon_color="#ffffff" />

      <HoloMap.Layer.Circle
        id="stations-halo"
        source="stations"
        before_id={@before_labels}
        paint={%{circle_radius: 18, circle_color: @halo, circle_opacity: 0.35}}
      />

      <HoloMap.Layer.Symbol
        id="stations-label"
        source="stations"
        layout={%{
          icon_image: "station",
          icon_size: 0.5,
          icon_allow_overlap: true,
          icon_anchor: "bottom",
          text_field: ["get", "name"],
          text_font: ["Noto Sans Regular"],
          text_size: 12,
          text_offset: [0, 0.6],
          text_anchor: "top"
        }}
        paint={%{text_color: "#111827", text_halo_color: "#ffffff", text_halo_width: 1.5}}
      />

      <HoloMap.Control.Navigation position="top-right" visualize_pitch />
    </HoloMap.Map>
    """
  end

  def action(:choose_style, params, component) do
    put_state(component,
      style: Demo.StylesPage.style(params.name),
      choice: params.name,
      halo: @halo,
      last: ""
    )
  end

  def action(:choose_missing, _params, component) do
    put_state(component,
      style: @missing,
      choice: "missing",
      halo: @halo_after_failure,
      last: ", which the demo does not serve"
    )
  end

  def action(:reload_style, _params, component) do
    HoloMap.API.set_style("styles", component.state.style, diff: false)
    put_state(component, :last, ", reloaded with set_style/3 and diff: false")
  end

  @doc false
  def style("bright"), do: @bright
  def style("positron"), do: @positron
  def style("plain"), do: plain_style()

  # MapLibre's serialize() leaves `centerAltitude` out, and its diff has no
  # operation for changing it, so a change to a style that sets it is always
  # built from scratch. This one shares the basemaps' sprite and glyphs, which
  # a style built from scratch requests again.
  @doc false
  def plain_style do
    %{
      "version" => 8,
      "centerAltitude" => 0,
      "sprite" => @sprite,
      "glyphs" => @glyphs,
      "sources" => %{},
      "layers" => [
        %{
          "id" => "background",
          "type" => "background",
          "paint" => %{"background-color" => "#e2e8f0"}
        }
      ]
    }
  end

  # Feature ids, so that feature state can be set on them.
  defp stations do
    %{
      "type" => "FeatureCollection",
      "features" => [
        station(1, "Innsbruck Hbf", [11.4008, 47.2633]),
        station(2, "Hungerburg", [11.3986, 47.2869]),
        station(3, "Seegrube", [11.3814, 47.3058]),
        station(4, "Patscherkofel", [11.4614, 47.2094])
      ]
    }
  end

  defp station(id, name, coordinates) do
    %{
      "type" => "Feature",
      "id" => id,
      "properties" => %{"name" => name},
      "geometry" => %{"type" => "Point", "coordinates" => coordinates}
    }
  end
end
