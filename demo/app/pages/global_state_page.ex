defmodule Demo.GlobalStatePage do
  use Hologram.Page

  route "/state"
  layout Demo.MainLayout, page_title: "Global state - HoloMap", active: :state

  state :style, :map
  state :basemap, :string
  state :theme, :string
  state :min_population, :integer
  state :cities, :map

  # MapLibre's demo tiles, for the countries, and OpenFreeMap's glyphs, for the
  # labels. Both basemaps below use them.
  @tiles "https://demotiles.maplibre.org/tiles/tiles.json"
  @glyphs "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf"

  # Approximate populations of metropolitan areas.
  @cities [
    {"Tokyo", 139.69, 35.69, 37_100_000},
    {"Delhi", 77.21, 28.61, 33_800_000},
    {"Shanghai", 121.47, 31.23, 29_900_000},
    {"São Paulo", -46.63, -23.55, 22_800_000},
    {"Cairo", 31.24, 30.04, 22_600_000},
    {"Mexico City", -99.13, 19.43, 22_300_000},
    {"Lagos", 3.38, 6.52, 15_900_000},
    {"Istanbul", 28.98, 41.01, 15_800_000},
    {"Bogotá", -74.07, 4.71, 11_500_000},
    {"Paris", 2.35, 48.86, 11_200_000},
    {"London", -0.13, 51.51, 9_600_000},
    {"Toronto", -79.38, 43.65, 6_400_000},
    {"Nairobi", 36.82, -1.29, 5_300_000},
    {"Sydney", 151.21, -33.87, 5_100_000},
    {"Santo Domingo", -69.93, 18.48, 3_600_000},
    {"Wellington", 174.78, -41.29, 420_000},
    {"Reykjavík", -21.94, 64.15, 240_000}
  ]

  def init(_params, component, _server) do
    put_state(component,
      style: Demo.GlobalStatePage.style("paper"),
      basemap: "paper",
      theme: "light",
      min_population: 5_000_000,
      cities: cities()
    )
  end

  def template do
    ~HOLO"""
    <h1>Global state</h1>
    <p>
      The layers below read two values with MapLibre's <code>global-state</code> expression: a
      <code>theme</code> that picks every colour, and a <code>min_population</code> that filters
      the cities. Both come from the map's <code>global_state</code> prop. A button changes one
      value in component state, which reaches MapLibre as one
      <code>setGlobalStateProperty</code> call, and MapLibre restyles every layer that reads it.
      No paint, layout or filter is sent again.
    </p>
    <p>
      Each basemap declares its own defaults in its <code>state</code>: 0 people on Paper,
      10 million on Slate. "Style default" takes <code>min_population</code> out of the state, so
      the threshold falls back to the default of the basemap on the map. The values hold when the
      basemap changes.
    </p>

    <div class="controls">
      <button $click={:set_theme, theme: "light"}>Light</button>
      <button $click={:set_theme, theme: "dark"}>Dark</button>
      <button $click={:set_min_population, min: 0}>All cities</button>
      <button $click={:set_min_population, min: 5_000_000}>Over 5 million</button>
      <button $click={:set_min_population, min: 20_000_000}>Over 20 million</button>
      <button $click={:set_min_population, min: nil}>Style default</button>
    </div>

    <div class="controls">
      <button $click={:set_basemap, basemap: "paper"}>Paper basemap</button>
      <button $click={:set_basemap, basemap: "slate"}>Slate basemap</button>
      <span>{@basemap}, theme {@theme}, {Demo.GlobalStatePage.threshold(@min_population)}</span>
    </div>

    <HoloMap.Map
      cid="state"
      style={@style}
      global_state={%{theme: @theme, min_population: @min_population}}
      center={{40.0, 20.0}}
      zoom={1.1}
      height="480px"
      class="map"
    >
      <HoloMap.Source.GeoJSON id="cities" data={@cities} />

      <HoloMap.Layer.Circle
        id="cities-circles"
        source="cities"
        filter={[">=", ["get", "population"], ["global-state", "min_population"]]}
        paint={%{
          circle_radius: ["interpolate", ["linear"], ["get", "population"], 0, 4, 37_000_000, 16],
          circle_color: ["match", ["global-state", "theme"], "dark", "#fbbf24", "#1d4ed8"],
          circle_stroke_color: ["match", ["global-state", "theme"], "dark", "#111827", "#ffffff"],
          circle_stroke_width: 1.5
        }}
      />

      <HoloMap.Layer.Symbol
        id="cities-labels"
        source="cities"
        filter={[">=", ["get", "population"], ["global-state", "min_population"]]}
        layout={%{
          text_field: ["get", "name"],
          text_font: ["Noto Sans Regular"],
          text_size: 12,
          text_offset: [0, 1.2],
          text_anchor: "top"
        }}
        paint={%{
          text_color: ["match", ["global-state", "theme"], "dark", "#f9fafb", "#111827"],
          text_halo_color: ["match", ["global-state", "theme"], "dark", "#111827", "#ffffff"],
          text_halo_width: 1.2
        }}
      />

      <HoloMap.Control.Navigation position="top-right" />
    </HoloMap.Map>
    """
  end

  def action(:set_theme, params, component) do
    put_state(component, :theme, params.theme)
  end

  def action(:set_min_population, params, component) do
    put_state(component, :min_population, params.min)
  end

  def action(:set_basemap, params, component) do
    put_state(component,
      style: Demo.GlobalStatePage.style(params.basemap),
      basemap: params.basemap
    )
  end

  @doc false
  def threshold(nil), do: "the style's default threshold"
  def threshold(0), do: "every city"
  def threshold(min), do: "cities over #{div(min, 1_000_000)} million"

  # Two inline basemaps. Their countries and background read the theme too,
  # and each declares the defaults of both names in its `state`. They differ
  # in their layers and their defaults, so MapLibre diffs one into the other
  # and sets the global state again from the defaults and what the map hands
  # it.
  @doc false
  def style("paper"), do: basemap(0, %{"line-color" => "#94a3b8"})
  def style("slate"), do: basemap(10_000_000, %{"line-color" => "#64748b", "line-width" => 1.5})

  defp basemap(min_population, borders) do
    %{
      "version" => 8,
      "glyphs" => @glyphs,
      "state" => %{
        "theme" => %{"default" => "light"},
        "min_population" => %{"default" => min_population}
      },
      "sources" => %{"countries" => %{"type" => "vector", "url" => @tiles}},
      "layers" => [
        %{
          "id" => "background",
          "type" => "background",
          "paint" => %{"background-color" => themed("#0f172a", "#e0f2fe")}
        },
        %{
          "id" => "countries",
          "type" => "fill",
          "source" => "countries",
          "source-layer" => "countries",
          "paint" => %{"fill-color" => themed("#1e293b", "#f8fafc")}
        },
        %{
          "id" => "borders",
          "type" => "line",
          "source" => "countries",
          "source-layer" => "countries",
          "paint" => borders
        }
      ]
    }
  end

  # The dark value when the global state's theme is "dark", else the light one.
  defp themed(dark, light), do: ["match", ["global-state", "theme"], "dark", dark, light]

  defp cities do
    %{
      "type" => "FeatureCollection",
      "features" =>
        Enum.map(@cities, fn {name, lng, lat, population} ->
          %{
            "type" => "Feature",
            "properties" => %{"name" => name, "population" => population},
            "geometry" => %{"type" => "Point", "coordinates" => [lng, lat]}
          }
        end)
    }
  end
end
