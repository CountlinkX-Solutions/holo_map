defmodule Demo.EventsPage do
  use Hologram.Page

  route "/events"
  layout Demo.MainLayout, page_title: "Events - HoloMap", active: :events

  state :style, :string
  state :ports, :map
  state :moves, :integer
  state :moving, :list
  state :settled, :list
  state :loading, :map
  state :loaded, :list
  state :missing, :list
  state :log, :list

  @style_url "https://demotiles.maplibre.org/style.json"

  @ports [
    {"Santo Domingo", -69.88, 18.47},
    {"Puerto Plata", -70.69, 19.80},
    {"San Juan", -66.11, 18.47},
    {"Kingston", -76.79, 17.97},
    {"Havana", -82.37, 23.14},
    {"Willemstad", -68.93, 12.11}
  ]

  def init(_params, component, _server) do
    put_state(component,
      style: @style_url,
      ports: ports(),
      moves: 0,
      moving: nil,
      settled: nil,
      loading: %{},
      loaded: [],
      missing: [],
      log: []
    )
  end

  def template do
    ~HOLO"""
    <h1>Events</h1>
    <p>
      MapLibre fires <code>move</code> on every frame of a move. The map below reports it
      through <code>on_move</code> with <code>throttle: 250</code>: at most one action every
      250 milliseconds while you drag, and always one with where the camera stopped, which
      matches what <code>on_move_end</code> reports.
    </p>
    <p>
      <code>on_source_data_loading</code> and <code>on_source_data</code> keep a loading state
      per source, the basemap's and the page's own. The labels ask for an icon no image
      provides, which <code>on_style_image_missing</code> names, and losing and getting back the
      WebGL context is reported too.
    </p>

    <p class="events-camera">
      Move actions: {@moves}. Last on_move: {Demo.EventsPage.center(@moving)}.
      Last on_move_end: {Demo.EventsPage.center(@settled)}.
    </p>
    <p class="events-sources">
      Loading: {Demo.EventsPage.names(Map.keys(@loading))}. Loaded: {Demo.EventsPage.names(@loaded)}.
    </p>
    <p class="events-images">Missing images: {Demo.EventsPage.names(@missing)}.</p>

    <HoloMap.Map
      cid="events"
      style={@style}
      center={{-72.0, 18.0}}
      zoom={4}
      height="480px"
      class="map"
      on_move={%{action: :camera_moving, throttle: 250}}
      on_move_end={:camera_settled}
      on_source_data_loading={:source_loading}
      on_source_data={:source_progress}
      on_style_image_missing={:image_missing}
      on_webgl_context_lost={:context_lost}
      on_webgl_context_restored={:context_restored}
    >
      <HoloMap.Source.GeoJSON id="ports" data={@ports} />

      <HoloMap.Layer.Circle
        id="ports"
        source="ports"
        paint={%{
          circle_radius: 6,
          circle_color: "#0f766e",
          circle_stroke_color: "#ffffff",
          circle_stroke_width: 1.5
        }}
      />

      <HoloMap.Layer.Symbol
        id="port-labels"
        source="ports"
        layout={%{
          icon_image: "harbour-pin",
          text_field: ["get", "name"],
          text_size: 12,
          text_offset: [0, 1.1],
          text_anchor: "top"
        }}
        paint={%{text_color: "#111827", text_halo_color: "#ffffff", text_halo_width: 1.5}}
      />

      <HoloMap.Control.Navigation position="top-right" />
    </HoloMap.Map>

    <h2>WebGL context</h2>
    <ul class="log">
      {%for entry <- @log}
        <li>{entry}</li>
      {/for}
    </ul>
    """
  end

  def action(:camera_moving, params, component) do
    put_state(component, moves: component.state.moves + 1, moving: params.center)
  end

  def action(:camera_settled, params, component) do
    put_state(component, :settled, params.center)
  end

  def action(:source_loading, params, component) do
    put_state(component, :loading, Map.put(component.state.loading, params.source_id, true))
  end

  def action(:source_progress, %{source_id: id, is_source_loaded: true}, component) do
    put_state(component,
      loading: Map.delete(component.state.loading, id),
      loaded: Enum.uniq(component.state.loaded ++ [id])
    )
  end

  def action(:source_progress, _params, component), do: component

  def action(:image_missing, params, component) do
    put_state(component, :missing, Enum.uniq(component.state.missing ++ [params.id]))
  end

  def action(:context_lost, _params, component) do
    put_state(component, :log, ["context lost" | component.state.log])
  end

  def action(:context_restored, _params, component) do
    put_state(component, :log, ["context restored" | component.state.log])
  end

  # MapLibre reports a whole-number coordinate as an integer, and Float.round/2
  # only accepts floats, so the values are widened before rounding.
  @doc false
  def center(nil), do: "none"
  def center([lng, lat]), do: "#{Float.round(lng * 1.0, 4)}, #{Float.round(lat * 1.0, 4)}"

  @doc false
  def names([]), do: "none"
  def names(names), do: names |> Enum.sort() |> Enum.join(", ")

  defp ports do
    %{
      "type" => "FeatureCollection",
      "features" =>
        Enum.map(@ports, fn {name, lng, lat} ->
          %{
            "type" => "Feature",
            "properties" => %{"name" => name},
            "geometry" => %{"type" => "Point", "coordinates" => [lng, lat]}
          }
        end)
    }
  end
end
