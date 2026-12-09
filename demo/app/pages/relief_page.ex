defmodule Demo.ReliefPage do
  use Hologram.Page

  route "/relief"
  layout Demo.MainLayout, page_title: "Colour relief - HoloMap", active: :relief

  state :style, :map
  state :dem, :string
  state :ramp, :string
  state :paper, :string
  state :relief, :boolean

  # The elevation source of the terrain page: global coverage,
  # terrarium-encoded.
  @dem "https://tiles.mapterhorn.com/tilejson.json"

  # Elevation in metres to colour, for the Alps around Innsbruck, which run
  # from about 500 m in the valley to over 3000 m on the peaks.
  @ramps %{
    "terrain" => [
      "interpolate",
      ["linear"],
      ["elevation"],
      400,
      "#1a9850",
      1200,
      "#a6d96a",
      2000,
      "#fee08b",
      2800,
      "#d73027",
      3400,
      "#ffffff"
    ],
    "ice" => [
      "interpolate",
      ["linear"],
      ["elevation"],
      400,
      "#08306b",
      1600,
      "#4292c6",
      3400,
      "#f7fbff"
    ]
  }

  @papers %{"light" => "#f8fafc", "dark" => "#1e293b"}

  def init(_params, component, _server) do
    put_state(component,
      style: empty_style(),
      dem: @dem,
      ramp: "terrain",
      paper: "light",
      relief: true
    )
  end

  def template do
    ~HOLO"""
    <h1>Colour relief</h1>
    <p>
      The style here has no layers at all. <code>HoloMap.Layer.Background</code> paints the whole
      map, beneath everything else, with no source to draw from, and
      <code>HoloMap.Layer.ColorRelief</code> colours a <code>HoloMap.Source.RasterDEM</code> by
      elevation, through a <code>color_relief_color</code> expression on
      <code>["elevation"]</code>.
    </p>
    <p>
      Switching the ramp changes that expression, and switching the paper changes the
      background's colour: each reaches MapLibre as <code>setPaintProperty</code>, and nothing is
      rebuilt. Hiding the relief shows the paper alone.
    </p>

    <div class="controls">
      <button $click={:set_ramp, ramp: "terrain"}>Terrain ramp</button>
      <button $click={:set_ramp, ramp: "ice"}>Ice ramp</button>
      <button $click={:set_paper, paper: "light"}>Light paper</button>
      <button $click={:set_paper, paper: "dark"}>Dark paper</button>
      <button $click={:toggle_relief}>{Demo.ReliefPage.relief_label(@relief)}</button>
      <span>{@ramp} ramp · {@paper} paper</span>
    </div>

    <HoloMap.Map
      cid="colour-relief"
      style={@style}
      center={{11.39, 47.27}}
      zoom={9}
      height="480px"
      class="map"
      attribution_control={false}
    >
      <HoloMap.Layer.Background
        id="paper"
        paint={%{background_color: Demo.ReliefPage.paper(@paper)}}
      />

      <HoloMap.Source.RasterDEM id="dem" url={@dem} encoding="terrarium" />

      <HoloMap.Layer.ColorRelief
        id="relief"
        source="dem"
        visible={@relief}
        paint={%{color_relief_color: Demo.ReliefPage.ramp(@ramp), color_relief_opacity: 0.85}}
      />

      <HoloMap.Control.Navigation position="top-right" />
      <HoloMap.Control.Attribution position="bottom-right" compact />
    </HoloMap.Map>
    """
  end

  def action(:set_ramp, params, component), do: put_state(component, :ramp, params.ramp)

  def action(:set_paper, params, component), do: put_state(component, :paper, params.paper)

  def action(:toggle_relief, _params, component) do
    put_state(component, :relief, !component.state.relief)
  end

  @doc false
  def ramp(name), do: Map.get(@ramps, name)

  @doc false
  def paper(name), do: Map.get(@papers, name)

  @doc false
  def relief_label(true), do: "Hide relief"
  def relief_label(false), do: "Show relief"

  defp empty_style do
    %{"version" => 8, "sources" => %{}, "layers" => []}
  end
end
