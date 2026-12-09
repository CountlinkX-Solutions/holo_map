defmodule Demo.JavaScriptPage do
  use Hologram.Page

  route "/javascript"
  layout Demo.MainLayout, page_title: "JavaScript - HoloMap", active: :javascript

  state :style, :map
  state :dark, :boolean
  state :colour, :string
  state :bounds, :list
  state :legend, :boolean
  state :errors, :list

  # Two inline styles, light and dark paper, which MapLibre diffs into each
  # other. Neither needs the network.
  @light %{
    version: 8,
    sources: %{},
    layers: [%{id: "paper", type: "background", paint: %{"background-color" => "#f8fafc"}}]
  }

  @dark %{
    version: 8,
    sources: %{},
    layers: [%{id: "night", type: "background", paint: %{"background-color" => "#1e293b"}}]
  }

  # The area's colour, as the legend shows it and as WebGL takes it.
  @colours %{
    "teal" => {"#0f766e", [0.059, 0.463, 0.431, 1.0]},
    "orange" => {"#ea580c", [0.918, 0.345, 0.047, 1.0]}
  }

  # Most of the Dominican Republic, [[west, south], [east, north]].
  @bounds [[-71.9, 17.8], [-68.4, 19.9]]

  def init(_params, component, _server) do
    put_state(component,
      style: @light,
      dark: false,
      colour: "teal",
      bounds: @bounds,
      legend: true,
      errors: []
    )
  end

  def template do
    ~HOLO"""
    <h1>JavaScript</h1>
    <p>
      Some of what MapLibre takes is code, which no prop can carry. The demo registers it once, by
      name, from <code>holo_map_extensions.js</code>, a plain script the layout loads before
      Hologram's runtime, and this page names it from Elixir.
    </p>
    <p>
      The coloured area is a <code>HoloMap.Layer.Custom</code> drawn in raw WebGL, beneath the
      towns. A new colour reaches its <code>update</code>, and it stays through a style MapLibre
      diffs and one built from scratch. The legend is a <code>HoloMap.Control.Custom</code>,
      which comes and goes with its component. The towns come from a <code>demo://</code>
      protocol that serves only requests the map's <code>transform_request</code> signed, and
      their dots are drawn by its <code>missing_image_resolver</code>.
    </p>

    <div class="controls">
      <button $click={:toggle_colour}>{Demo.JavaScriptPage.colour_label(@colour)}</button>
      <button $click={:toggle_legend}>{Demo.JavaScriptPage.legend_label(@legend)}</button>
      <button $click={:toggle_style}>{Demo.JavaScriptPage.style_label(@dark)}</button>
      <button $click={:rebuild_style}>Build the style from scratch</button>
    </div>

    {%if @errors != []}
      <p role="alert">The map reported: {Enum.join(@errors, " · ")}</p>
    {/if}

    <HoloMap.Map
      cid="javascript"
      style={@style}
      center={{-70.2, 18.8}}
      zoom={6.6}
      height="480px"
      class="map"
      transform_request="signRequests"
      missing_image_resolver="drawDots"
      on_error={:map_error}
    >
      <HoloMap.Source.GeoJSON id="towns" data="demo://towns" />

      <HoloMap.Layer.Custom
        id="area"
        factory="area"
        options={%{bounds: @bounds, color: Demo.JavaScriptPage.rgba(@colour)}}
      />
      <HoloMap.Layer.Symbol
        id="towns"
        source="towns"
        layout={%{icon_image: "dot-1e293b", icon_allow_overlap: true}}
      />

      {%if @legend}
        <HoloMap.Control.Custom
          factory="legend"
          position="bottom-left"
          options={%{title: "Area: " <> @colour, color: Demo.JavaScriptPage.hex(@colour)}}
        />
      {/if}
      <HoloMap.Control.Navigation position="top-right" />
    </HoloMap.Map>
    """
  end

  def action(:toggle_colour, _params, component) do
    put_state(component, :colour, Demo.JavaScriptPage.other_colour(component.state.colour))
  end

  def action(:toggle_legend, _params, component) do
    put_state(component, :legend, !component.state.legend)
  end

  def action(:toggle_style, _params, component) do
    dark = !component.state.dark
    put_state(component, dark: dark, style: Demo.JavaScriptPage.style(dark))
  end

  def action(:rebuild_style, _params, component) do
    HoloMap.API.set_style("javascript", component.state.style, diff: false)
    component
  end

  def action(:map_error, params, component) do
    put_state(component, :errors, Enum.take([params.error.message | component.state.errors], 3))
  end

  @doc false
  def style(true), do: @dark
  def style(false), do: @light

  @doc false
  def other_colour("teal"), do: "orange"
  def other_colour("orange"), do: "teal"

  @doc false
  def hex(colour), do: @colours |> Map.fetch!(colour) |> elem(0)

  @doc false
  def rgba(colour), do: @colours |> Map.fetch!(colour) |> elem(1)

  @doc false
  def colour_label(colour), do: "Colour: " <> colour

  @doc false
  def legend_label(true), do: "Hide legend"
  def legend_label(false), do: "Show legend"

  @doc false
  def style_label(true), do: "Light style"
  def style_label(false), do: "Dark style"
end
