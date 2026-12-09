defmodule Demo.StackingPage do
  use Hologram.Page

  route "/stacking"
  layout Demo.MainLayout, page_title: "Stacking order - HoloMap", active: :stacking

  state :style, :string
  state :swatches, :list

  @style_url "https://demotiles.maplibre.org/style.json"

  # Three overlapping squares, one layer and one marker each. The list is the
  # page's state, bottom first, and both loops render from it. Each item is a
  # map with an :id, which Hologram keys loop items by, so a reorder moves the
  # components' elements rather than rewriting them.
  @swatches [
    %{id: "amber", name: "Amber", colour: "#f59e0b", corner: {-70.9, 18.5}},
    %{id: "teal", name: "Teal", colour: "#0d9488", corner: {-70.5, 18.75}},
    %{id: "violet", name: "Violet", colour: "#7c3aed", corner: {-70.1, 19.0}}
  ]

  @side 0.8

  def init(_params, component, _server) do
    put_state(component, style: @style_url, swatches: @swatches)
  end

  def template do
    ~HOLO"""
    <h1>Stacking order</h1>
    <p>
      Three fill layers and three markers, each rendered in a <code>{"{%for}"}</code> from one
      list in the page's state. Layers stack in the order they appear in the template, the
      first at the bottom, and markers too, the last one drawn over the others.
    </p>
    <p>
      The buttons reorder the list. The layers move in MapLibre's stack and the markers'
      elements move among the map's markers, while every layer and marker stays the object
      it was: nothing is taken off the map and added again.
    </p>

    <div class="controls">
      <button $click={:reverse}>Reverse the list</button>
      <button $click={:raise_bottom}>Bring the bottom one to the top</button>
      <span id="stacking-order">{Demo.StackingPage.names(@swatches)}</span>
    </div>

    <HoloMap.Map cid="stacking" style={@style} center={{-70.1, 19.0}} zoom={7}
                 height="420px" class="map">
      <HoloMap.Source.GeoJSON id="squares" data={Demo.StackingPage.squares()} />

      {%for swatch <- @swatches}
        <HoloMap.Layer.Fill
          id={"square-" <> swatch.id}
          source="squares"
          filter={["==", ["get", "id"], swatch.id]}
          paint={%{fill_color: swatch.colour, fill_outline_color: "#ffffff"}}
        />
      {/for}

      {%for swatch <- @swatches}
        <HoloMap.Marker
          id={"chip-" <> swatch.id}
          lng_lat={Demo.StackingPage.chip_position(swatch)}
          class_name={"stack-chip stack-chip-" <> swatch.id}
        >
          <div class="chip" style={"border-color: " <> swatch.colour}>{swatch.name}</div>
        </HoloMap.Marker>
      {/for}
    </HoloMap.Map>
    """
  end

  def action(:reverse, _params, component) do
    put_state(component, :swatches, Enum.reverse(component.state.swatches))
  end

  def action(:raise_bottom, _params, component) do
    [bottom | rest] = component.state.swatches
    put_state(component, :swatches, rest ++ [bottom])
  end

  @doc false
  def names(swatches), do: Enum.map_join(swatches, ", ", & &1.name)

  # The markers sit close together, so each covers part of the one before it.
  @doc false
  def chip_position(%{corner: {lng, lat}}), do: {lng + 0.9, lat + 0.25}

  @doc false
  def squares do
    features =
      for %{id: id, corner: {lng, lat}} <- @swatches do
        ring = [
          [lng, lat],
          [lng + @side, lat],
          [lng + @side, lat + @side],
          [lng, lat + @side],
          [lng, lat]
        ]

        %{
          "type" => "Feature",
          "properties" => %{"id" => id},
          "geometry" => %{"type" => "Polygon", "coordinates" => [ring]}
        }
      end

    %{"type" => "FeatureCollection", "features" => features}
  end
end
