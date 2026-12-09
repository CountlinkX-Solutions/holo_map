defmodule Demo.ClusteringPage do
  use Hologram.Page

  route "/clustering"
  layout Demo.MainLayout, page_title: "Clustering - HoloMap", active: :clustering

  state :style, :string
  state :points, :map
  state :radius, :integer
  state :cluster_size, :integer
  state :leaves, :list
  state :more_leaves, :boolean
  state :leaves_error, :string

  @style_url "https://demotiles.maplibre.org/style.json"

  def init(_params, component, _server) do
    put_state(component,
      style: @style_url,
      points: points(),
      radius: 50,
      cluster_size: nil,
      leaves: nil,
      more_leaves: false,
      leaves_error: nil
    )
  end

  def template do
    ~HOLO"""
    <h1>Clustering</h1>
    <p>
      A clustered source emits two kinds of feature, so it wants two layers: one filtered
      to <code>["has", "point_count"]</code> and one to its negation. Changing the cluster
      radius goes through MapLibre's <code>setClusterOptions</code>, which gathers the points
      again with the new radius on the same source, and the layers are never taken off the
      map.
    </p>
    <p>
      The opening zoom shows both layers at once. Zoom out and everything gathers into clusters;
      zoom in and they break apart into single points.
    </p>
    <p>
      Click a cluster. The cluster layer's <code>expand_cluster_on_click</code> zooms in to where
      it breaks apart, in the browser, with no action. Its <code>on_click</code> asks
      <code>HoloMap.API.get_cluster_leaves/4</code> for the points the cluster held, ten at most
      here, and they arrive in an ordinary action below the map.
    </p>

    <div class="controls">
      <button $click={:set_radius, radius: 30}>Radius 30</button>
      <button $click={:set_radius, radius: 50}>Radius 50</button>
      <button $click={:set_radius, radius: 90}>Radius 90</button>
      <span>radius: {@radius}</span>
    </div>

    <HoloMap.Map cid="clusters" style={@style} center={{-70.0, 19.0}} zoom={10}
                 height="480px" class="map">
      <HoloMap.Source.GeoJSON
        id="points"
        data={@points}
        cluster
        cluster_radius={@radius}
        cluster_max_zoom={12}
      />

      <HoloMap.Layer.Circle
        id="cluster-circles"
        source="points"
        filter={["has", "point_count"]}
        paint={%{
          circle_color: ["step", ["get", "point_count"], "#51bbd6", 10, "#f1f075", 25, "#f28cb1"],
          circle_radius: ["step", ["get", "point_count"], 16, 10, 22, 25, 30],
          circle_opacity: 0.85
        }}
        expand_cluster_on_click
        on_click={:cluster_clicked}
      />

      <HoloMap.Layer.Symbol
        id="cluster-counts"
        source="points"
        filter={["has", "point_count"]}
        layout={%{text_field: ["get", "point_count_abbreviated"], text_size: 12}}
        paint={%{text_color: "#0b3d52"}}
      />

      <HoloMap.Layer.Circle
        id="single-points"
        source="points"
        filter={["!", ["has", "point_count"]]}
        paint={%{
          circle_color: "#11b4da",
          circle_radius: 5,
          circle_stroke_color: "#ffffff",
          circle_stroke_width: 1
        }}
      />
    </HoloMap.Map>

    <h2>Inside a cluster</h2>
    {%if @leaves_error}
      <p role="alert">{@leaves_error}</p>
    {/if}
    {%if @leaves}
      <p id="cluster-size">The cluster held {@cluster_size} points.</p>
      <ul id="cluster-leaves">
        {%for id <- @leaves}
          <li>Point {id}</li>
        {/for}
      </ul>
      {%if @more_leaves}
        <p id="cluster-leaves-truncated">It held more than ten, so the answer stops at ten.</p>
      {/if}
    {%else}
      <p>Click a cluster to list the points it held.</p>
    {/if}
    """
  end

  def action(:set_radius, params, component) do
    put_state(component, :radius, params.radius)
  end

  # The camera move is the layer's own. This action only asks for the points
  # the clicked cluster held, which arrive as features in :leaves_loaded.
  def action(:cluster_clicked, params, component) do
    case params.features do
      [%{properties: %{cluster_id: id, point_count: size}} | _rest] ->
        HoloMap.API.get_cluster_leaves("clusters", "points", id,
          limit: 10,
          geometry: false,
          reply: :leaves_loaded
        )

        put_state(component, :cluster_size, size)

      _not_a_cluster ->
        component
    end
  end

  def action(:leaves_loaded, %{error: error}, component) do
    put_state(component, :leaves_error, error.message)
  end

  def action(:leaves_loaded, %{result: leaves, truncated: more}, component) do
    ids = Enum.map(leaves, fn leaf -> leaf.properties.id end)
    put_state(component, leaves: ids, more_leaves: more, leaves_error: nil)
  end

  # A deterministic scatter, so the page looks the same on every render and in
  # every screenshot. Hologram compiles this to the client, where :rand would
  # produce a different cloud on each pass.
  defp points do
    features =
      for i <- 0..179 do
        lng = -72.0 + rem(i * 37, 400) / 100.0
        lat = 17.6 + rem(i * 53, 260) / 100.0

        %{
          "type" => "Feature",
          "properties" => %{"id" => i},
          "geometry" => %{"type" => "Point", "coordinates" => [lng, lat]}
        }
      end

    %{"type" => "FeatureCollection", "features" => features}
  end
end
