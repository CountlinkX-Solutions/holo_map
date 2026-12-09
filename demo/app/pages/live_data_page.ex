defmodule Demo.LiveDataPage do
  use Hologram.Page

  route "/live"
  layout Demo.MainLayout, page_title: "Live data - HoloMap", active: :live

  state :style, :string
  state :vehicles, :map
  state :incremental, :boolean
  state :step, :integer
  state :feed, :integer

  @style_url "https://demotiles.maplibre.org/style.json"

  # How many vehicles the fleet has, and how many a move or a feed update
  # moves. A long enough fleet overflows the stack inside Hologram's runtime,
  # in its pattern matching, while the page first renders in the browser, and
  # the map never loads. Measured in Chromium on Hologram 0.13.0, the first
  # render works with 1,875 vehicles and overflows with 2,060 (on 0.12, 3,000
  # overflowed and 1,500 worked). A move re-renders the whole page: with
  # 1,500 vehicles, measure_geojson.mjs times a median of 1.27 s from the
  # click to the runtime's updateData call (0.12: 1.3 to 1.5 s), and with
  # 1,875 a move took more than twice as long as with 1,500. So the fleet
  # stays at 1,500. test/browser/measure_geojson.mjs times larger fleets
  # through the browser runtime alone.
  @fleet_size 1500
  @batch 50

  def init(_params, component, _server) do
    put_state(component,
      style: @style_url,
      vehicles: fleet(),
      incremental: true,
      step: 0,
      feed: 0
    )
  end

  def template do
    ~HOLO"""
    <h1>Live data</h1>
    <p>
      Fifteen hundred vehicles in one <code>HoloMap.Source.GeoJSON</code>, each with an
      <code>id</code>. With <code>incremental</code>, a change to <code>data</code> reaches
      MapLibre's <code>updateData</code> as the vehicles that moved, compared by id, and MapLibre
      loads again only the tiles they touch. Without it, <code>setData</code> hands over the
      whole fleet, and every vehicle is tiled again.
    </p>
    <p>
      The feed button sends fifty vehicles with <code>HoloMap.API.update_geojson/3</code>, without
      changing the page's state. The next move through state wins, and puts every vehicle back
      where the state has it.
    </p>

    <div class="controls">
      <button $click={:move_some}>Move 50 vehicles</button>
      <button $click={:move_all}>Move every vehicle</button>
      <button $click={:toggle_incremental}>
        {%if @incremental}Turn incremental off{%else}Turn incremental on{/if}
      </button>
      <button $click={:send_feed}>Send a feed update</button>
      <span id="live-mode">incremental: {%if @incremental}on{%else}off{/if}</span>
      <span>moves: {@step}</span>
    </div>

    <HoloMap.Map cid="fleet" style={@style} center={{-70.2, 18.9}} zoom={7}
                 height="480px" class="map">
      <HoloMap.Source.GeoJSON id="fleet" data={@vehicles} incremental={@incremental} />

      <HoloMap.Layer.Circle
        id="vehicles"
        source="fleet"
        paint={%{
          circle_color: ["match", ["get", "kind"], "bus", "#2563eb", "#dc2626"],
          circle_radius: 3,
          circle_stroke_color: "#ffffff",
          circle_stroke_width: 0.5
        }}
      />
    </HoloMap.Map>
    """
  end

  def action(:move_some, _params, component) do
    step = component.state.step + 1
    first = rem(step * @batch, @fleet_size)

    component
    |> put_state(:step, step)
    |> put_state(:vehicles, move(component.state.vehicles, step, &in_batch?(&1, first)))
  end

  def action(:move_all, _params, component) do
    step = component.state.step + 1

    component
    |> put_state(:step, step)
    |> put_state(:vehicles, move(component.state.vehicles, step, fn _id -> true end))
  end

  def action(:toggle_incremental, _params, component) do
    put_state(component, :incremental, !component.state.incremental)
  end

  # Fifty vehicles the feed reports moved, sent as a diff. The page's state
  # does not change, so the next move through state puts them back.
  def action(:send_feed, _params, component) do
    feed = component.state.feed + 1
    first = rem(feed * @batch + 25, @fleet_size)

    updates =
      for offset <- 0..(@batch - 1) do
        id = rem(first + offset, @fleet_size)
        %{id: id, new_geometry: point(id, feed + 2)}
      end

    HoloMap.API.update_geojson("fleet", "fleet", update: updates)
    put_state(component, :feed, feed)
  end

  defp in_batch?(id, first) do
    rem(id - first + @fleet_size, @fleet_size) < @batch
  end

  defp move(vehicles, step, moves?) do
    features =
      Enum.map(vehicles["features"], fn feature ->
        id = feature["id"]

        if moves?.(id) do
          Map.put(feature, "geometry", point(id, step))
        else
          feature
        end
      end)

    Map.put(vehicles, "features", features)
  end

  # A deterministic scatter over Hispaniola, each vehicle nudged east by the
  # step that moved it last, so the page looks the same on every render.
  # Hologram compiles this to the client, where :rand would scatter
  # differently on each pass. Steps 1 to 96 each nudge it by a different
  # amount, so a vehicle a move picks up always moves.
  defp fleet do
    features =
      for id <- 0..(@fleet_size - 1) do
        %{
          "type" => "Feature",
          "id" => id,
          "properties" => %{"kind" => if(rem(id, 3) == 0, do: "bus", else: "van")},
          "geometry" => point(id, 0)
        }
      end

    %{"type" => "FeatureCollection", "features" => features}
  end

  defp point(id, step) do
    lng = -72.0 + rem(id * 37, 400) / 100.0 + rem(step, 97) * 0.002
    lat = 17.8 + rem(id * 53, 230) / 100.0

    %{"type" => "Point", "coordinates" => [lng, lat]}
  end
end
