defmodule Demo.VectorPage do
  use Hologram.Page

  route "/vector"
  layout Demo.MainLayout, page_title: "Vector tiles - HoloMap", active: :vector

  state :style, :map
  state :tiles, :string
  state :last, :string
  state :filter_europe, :boolean
  state :fill_colour, :string
  state :debug, :boolean
  state :snapshot, :map
  state :export_notice, :string

  # MapLibre's own demo tileset. Its vector tiles carry three source layers:
  # countries, centroids and geolines.
  @tiles "https://demotiles.maplibre.org/tiles/tiles.json"

  def init(_params, component, _server) do
    put_state(component,
      style: dark_style(),
      tiles: @tiles,
      last: "",
      filter_europe: false,
      fill_colour: "#334155",
      debug: false,
      snapshot: nil,
      export_notice: nil
    )
  end

  def template do
    ~HOLO"""
    <h1>Vector tiles</h1>
    <p>
      A <code>HoloMap.Source.Vector</code> feeding a fill and a line layer. Layers on a vector
      source must name a <code>source_layer</code>. A vector tile carries several, and MapLibre
      cannot guess which one is meant.
    </p>
    <p>
      The layer ids here are prefixed. Swapping to a style that happens to use the same id for a
      layer of its own would leave two claimants for one name, and MapLibre only keeps one.
    </p>
    <p>
      The style below is an inline map rather than a URL, which is all a style has to be: a
      background layer and nothing else. Everything you see on top of it comes from the
      components.
    </p>
    <p>
      The source names its tile <code>encoding</code>, <code>"mvt"</code> for Mapbox Vector Tiles,
      the default. A tileset in MapLibre Tiles would say <code>"mlt"</code> instead.
    </p>
    <p>
      The globe button switches the projection. Mercator inflates everything far from the
      equator, which is the wrong story for a world view. Press it and the distortion goes.
    </p>
    <p>
      The debug button turns on MapLibre's tile boundaries and collision boxes through
      <code>show_tile_boundaries</code> and <code>show_collision_boxes</code>, which apply as they
      change, without rebuilding the map.
    </p>

    <div class="controls">
      <button $click={:toggle_filter}>{Demo.VectorPage.filter_label(@filter_europe)}</button>
      <button $click={:set_colour, colour: "#334155"}>Slate</button>
      <button $click={:set_colour, colour: "#166534"}>Green</button>
      <button $click={:reset_view}>Reset view</button>
      <button $click={:toggle_debug}>{Demo.VectorPage.debug_label(@debug)}</button>
    </div>

    <p>
      The row below reaches MapLibre directly through <code>HoloMap.API</code>. Nothing it does
      survives the next declarative change. Press a colour button afterwards and the imperative
      paint is gone, because the reconciler treats the rendered props as the truth.
    </p>

    <div class="controls">
      <button $click={:flash_paint}>Flash amber (imperative)</button>
      <button $click={:hide_outline}>Hide outline (imperative)</button>
      <button $click={:filter_asia}>Filter to Asia (imperative)</button>
      <button $click={:swap_style}>Swap style (imperative)</button>
      <span>{@last}</span>
    </div>

    <p>
      The export row saves the map's view as a PNG through the browser, with
      <code>HoloMap.API.download_image/2</code>, or brings it to an action as a JPEG data URL,
      with <code>HoloMap.API.export_image/2</code>, measured in the browser against a cap
      first. The last button asks with a cap of 1,000 bytes, and gets an error instead of the
      image. The image is the canvas alone, so the attribution the tiles ask for goes next to it.
    </p>

    <div class="controls">
      <button $click={:download_png}>Download PNG</button>
      <button $click={:export_jpeg}>Export JPEG</button>
      <button $click={:export_capped}>Export with a 1 kB cap</button>
      <span class="export-status">{Demo.VectorPage.export_label(@snapshot, @export_notice)}</span>
    </div>

    {%if @snapshot}
      <figure class="snapshot">
        <img src={@snapshot.url} width="320" alt="The vector map's view, exported as a JPEG" />
        <figcaption>© MapLibre demo tiles</figcaption>
      </figure>
    {/if}

    <HoloMap.Map
      cid="vector"
      style={@style}
      center={{10.0, 48.0}}
      zoom={3}
      height="480px"
      class="map"
      attribution_control={false}
      show_tile_boundaries={@debug}
      show_collision_boxes={@debug}
    >
      <HoloMap.Source.Vector id="demo" url={@tiles} max_zoom={5} encoding="mvt" />

      <HoloMap.Layer.Fill
        id="demo-fill"
        source="demo"
        source_layer="countries"
        filter={Demo.VectorPage.europe_filter(@filter_europe)}
        paint={%{fill_color: @fill_colour, fill_opacity: 0.8}}
      />

      <HoloMap.Layer.Line
        id="demo-outline"
        source="demo"
        source_layer="countries"
        layout={%{line_cap: "round", line_join: "round"}}
        paint={%{line_color: "#94a3b8", line_width: 0.8}}
      />

      <HoloMap.Control.Navigation position="top-right" />
      <HoloMap.Control.Globe position="top-right" />
      <HoloMap.Control.Attribution
        position="bottom-right"
        compact
        custom_attribution="© MapLibre demo tiles"
      />
    </HoloMap.Map>
    """
  end

  @doc false
  def filter_label(true), do: "Show all countries"
  def filter_label(false), do: "Filter to Europe"

  @doc false
  def export_label(_snapshot, notice) when is_binary(notice), do: "Not exported: " <> notice
  def export_label(nil, nil), do: "Nothing exported yet"

  def export_label(snapshot, nil) do
    "#{snapshot.format}, #{snapshot.width}×#{snapshot.height} px, #{snapshot.bytes} bytes"
  end

  @doc false
  def debug_label(true), do: "Hide debug views"
  def debug_label(false), do: "Show debug views"

  @doc false
  def europe_filter(false), do: nil
  def europe_filter(true), do: ["==", ["get", "CONTINENT"], "Europe"]

  def action(:toggle_filter, _params, component) do
    put_state(component, :filter_europe, !component.state.filter_europe)
  end

  def action(:download_png, _params, component) do
    HoloMap.API.download_image("vector", filename: "vector-map.png")
    component
  end

  def action(:export_jpeg, _params, component) do
    HoloMap.API.export_image("vector",
      reply: :exported,
      format: "image/jpeg",
      quality: 0.8,
      max_bytes: 2_000_000
    )

    component
  end

  def action(:export_capped, _params, component) do
    HoloMap.API.export_image("vector", reply: :exported, max_bytes: 1_000)
    component
  end

  def action(:exported, %{result: image}, component) do
    snapshot = %{
      url: image.data_url,
      format: image.format,
      width: image.width,
      height: image.height,
      bytes: byte_size(image.data_url)
    }

    put_state(component, snapshot: snapshot, export_notice: nil)
  end

  def action(:exported, %{error: error}, component) do
    put_state(component, :export_notice, error.message)
  end

  def action(:toggle_debug, _params, component) do
    put_state(component, :debug, !component.state.debug)
  end

  def action(:set_colour, params, component) do
    put_state(component, :fill_colour, params.colour)
  end

  def action(:flash_paint, _params, component) do
    HoloMap.API.set_paint_property("vector", "demo-fill", :fill_color, "#b45309")
    put_state(component, :last, "set_paint_property")
  end

  def action(:hide_outline, _params, component) do
    HoloMap.API.set_layout_property("vector", "demo-outline", :visibility, "none")
    put_state(component, :last, "set_layout_property")
  end

  def action(:filter_asia, _params, component) do
    HoloMap.API.set_filter("vector", "demo-fill", ["==", ["get", "CONTINENT"], "Asia"])
    put_state(component, :last, "set_filter")
  end

  # MapLibre diffs the new style against the map, and the runtime carries the
  # source and layers the components declared into it, so they stay, set back
  # to their props: the imperative changes above are gone afterwards.
  def action(:swap_style, _params, component) do
    HoloMap.API.set_style("vector", "https://demotiles.maplibre.org/style.json")
    put_state(component, :last, "set_style")
  end

  def action(:reset_view, _params, component) do
    HoloMap.API.ease_to("vector", center: {10.0, 48.0}, zoom: 3, bearing: 0, pitch: 0)
    component
  end

  # A style is a map, not necessarily a URL. This one draws a background and
  # nothing else, so every visible feature comes from the components above.
  defp dark_style do
    %{
      "version" => 8,
      "sources" => %{},
      "layers" => [
        %{
          "id" => "background",
          "type" => "background",
          "paint" => %{"background-color" => "#0f172a"}
        }
      ]
    }
  end
end
