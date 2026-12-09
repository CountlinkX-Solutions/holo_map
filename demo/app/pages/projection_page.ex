defmodule Demo.ProjectionPage do
  use Hologram.Page

  route "/projection"
  layout Demo.MainLayout, page_title: "Projection - HoloMap", active: :projection

  state :style, :map
  state :choice, :string
  state :projection, :any
  state :reported, :any
  state :reports, :integer
  state :capitals, :map

  # MapLibre's demo tiles, for the countries both styles below draw.
  @tiles "https://demotiles.maplibre.org/tiles/tiles.json"

  # A globe for the world view that turns flat from zoom 5 on.
  @until_zoom_5 ["step", ["zoom"], "vertical-perspective", 5, "mercator"]

  @capitals [
    {"Washington", -77.04, 38.91},
    {"Mexico City", -99.13, 19.43},
    {"Brasília", -47.88, -15.79},
    {"Buenos Aires", -58.38, -34.60},
    {"Madrid", -3.70, 40.42},
    {"Dakar", -17.47, 14.72},
    {"Abuja", 7.49, 9.06},
    {"Reykjavík", -21.94, 64.15}
  ]

  def init(_params, component, _server) do
    put_state(component,
      style: Demo.ProjectionPage.style("plain"),
      choice: "plain",
      projection: "globe",
      reported: nil,
      reports: 0,
      capitals: capitals()
    )
  end

  def template do
    ~HOLO"""
    <h1>Projection</h1>
    <p>
      The <code>projection</code> prop sets the projection from state: mercator, a globe, or an
      expression that picks one by zoom. It wins over the projection a style declares, is put in
      place without a style reload, and holds through a style change. The globe button in the
      corner switches it as the user clicks, until the prop or the style changes.
    </p>
    <p>
      <code>on_projection_transition</code> reports each projection MapLibre puts in place, the
      first one, the prop's and the button's among them. The second style declares a
      vertical-perspective projection of its own, which the map shows only once the prop is
      taken away with "Style's own".
    </p>

    <div class="controls">
      <button $click={:set_projection, projection: "mercator"}>Mercator</button>
      <button $click={:set_projection, projection: "globe"}>Globe</button>
      <button $click={:set_projection, projection: "until_zoom_5"}>Globe until zoom 5</button>
      <button $click={:set_projection, projection: nil}>Style's own</button>
    </div>

    <div class="controls">
      <button $click={:set_style, name: "plain"}>Plain style</button>
      <button $click={:set_style, name: "perspective"}>Style with its own projection</button>
      <button $click={:reload_style}>Rebuild from scratch (imperative)</button>
    </div>

    <p class="projection-status">
      Prop: {Demo.ProjectionPage.label(@projection)}. Last reported:
      {Demo.ProjectionPage.label(@reported)}, {@reports} reports.
    </p>

    <HoloMap.Map
      cid="projection"
      style={@style}
      projection={@projection}
      on_projection_transition={:projection_changed}
      center={{-30.0, 25.0}}
      zoom={1.6}
      height="520px"
      class="map"
    >
      <HoloMap.Sky
        sky_color="#7dd3fc"
        horizon_color="#e0f2fe"
        atmosphere_blend={["interpolate", ["linear"], ["zoom"], 0, 1, 5, 1, 7, 0]}
      />

      <HoloMap.Source.GeoJSON id="capitals" data={@capitals} />
      <HoloMap.Layer.Circle
        id="capitals"
        source="capitals"
        paint={%{
          circle_radius: 6,
          circle_color: "#dc2626",
          circle_stroke_color: "#ffffff",
          circle_stroke_width: 1.5
        }}
      />

      <HoloMap.Control.Navigation position="top-right" />
      <HoloMap.Control.Globe position="top-right" />
    </HoloMap.Map>
    """
  end

  def action(:set_projection, params, component) do
    put_state(component, :projection, Demo.ProjectionPage.projection(params.projection))
  end

  def action(:set_style, params, component) do
    put_state(component, style: Demo.ProjectionPage.style(params.name), choice: params.name)
  end

  def action(:reload_style, _params, component) do
    HoloMap.API.set_style("projection", component.state.style, diff: false)
    component
  end

  def action(:projection_changed, params, component) do
    put_state(component, reported: params.projection, reports: component.state.reports + 1)
  end

  @doc false
  def projection("until_zoom_5"), do: @until_zoom_5
  def projection(projection), do: projection

  @doc false
  def label(nil), do: "none"
  def label(projection) when is_binary(projection), do: projection
  def label(_expression), do: "an expression (globe until zoom 5)"

  # Two inline styles over the same countries. The second declares a
  # projection of its own and draws borders, so MapLibre diffs one into the
  # other.
  @doc false
  def style("plain"), do: countries([])

  def style("perspective") do
    Map.put(countries([borders()]), "projection", %{"type" => "vertical-perspective"})
  end

  defp countries(more) do
    %{
      "version" => 8,
      "sources" => %{"countries" => %{"type" => "vector", "url" => @tiles}},
      "layers" =>
        [
          %{
            "id" => "background",
            "type" => "background",
            "paint" => %{"background-color" => "#bfdbfe"}
          },
          %{
            "id" => "countries",
            "type" => "fill",
            "source" => "countries",
            "source-layer" => "countries",
            "paint" => %{"fill-color" => "#f8fafc"}
          }
        ] ++ more
    }
  end

  defp borders do
    %{
      "id" => "borders",
      "type" => "line",
      "source" => "countries",
      "source-layer" => "countries",
      "paint" => %{"line-color" => "#64748b"}
    }
  end

  defp capitals do
    %{
      "type" => "FeatureCollection",
      "features" =>
        Enum.map(@capitals, fn {name, lng, lat} ->
          %{
            "type" => "Feature",
            "properties" => %{"name" => name},
            "geometry" => %{"type" => "Point", "coordinates" => [lng, lat]}
          }
        end)
    }
  end
end
