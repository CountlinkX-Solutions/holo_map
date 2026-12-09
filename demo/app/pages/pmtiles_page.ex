defmodule Demo.PMTilesPage do
  use Hologram.Page

  route "/pmtiles"
  layout Demo.MainLayout, page_title: "PMTiles - HoloMap", active: :pmtiles

  state :style, :map
  state :key, :integer
  state :errors, :list

  # A paper background and nothing else. Everything on top of it comes from
  # files the demo serves itself (see Demo.Data).
  @style %{
    version: 8,
    sources: %{},
    layers: [%{id: "paper", type: "background", paint: %{"background-color" => "#f8fafc"}}]
  }

  # Where the demo serves the archive and the towns, which the request rule
  # names.
  @data "/assets/data/"

  def init(_params, component, _server) do
    put_state(component, style: @style, key: 1, errors: [])
  end

  def template do
    ~HOLO"""
    <h1>PMTiles and request rules</h1>
    <p>
      The zones are vector tiles from <code>zones.pmtiles</code>, a PMTiles archive the demo
      writes when it builds and serves itself, one file read with HTTP range requests. The layout
      loads <code>pmtiles.js</code>, PMTiles' browser build, with a script tag of its own, and
      <code>holo_map_extensions.js</code> registers its protocol, so the source names the archive
      with a <code>pmtiles://</code> URL. No page bundle imports the <code>pmtiles</code> package.
    </p>
    <p>
      The towns come from <code>towns.geojson</code>. The map's <code>request_rules</code> add an
      <code>X-Demo-Key</code> header to every request MapLibre makes under
      <code>{Demo.PMTilesPage.data_path()}</code>, and to no other: the sprite their pins come from
      is requested without it. A new key applies from MapLibre's next request. The key is in the
      page's HTML, as every rule's values are, so a rule holds only what a browser may see.
    </p>

    <div class="controls">
      <button $click={:new_key}>{Demo.PMTilesPage.key_label(@key)}</button>
    </div>

    {%if @errors != []}
      <p role="alert">The map reported: {Enum.join(@errors, " · ")}</p>
    {/if}

    <HoloMap.Map
      cid="pmtiles"
      style={@style}
      center={{-70.1, 18.95}}
      zoom={6.6}
      height="480px"
      class="map"
      request_rules={[
        %{url_prefix: Demo.PMTilesPage.data_path(), headers: %{"X-Demo-Key" => Demo.PMTilesPage.key(@key)}}
      ]}
      on_error={:map_error}
    >
      <HoloMap.Sprite id="demo" url="/assets/sprites/demo" />

      <HoloMap.Source.Vector id="zones" url="pmtiles:///assets/data/zones.pmtiles" />
      <HoloMap.Layer.Fill
        id="zones"
        source="zones"
        source_layer="zones"
        paint={%{
          fill_color: [
            "match",
            ["get", "name"],
            "Northwest",
            "#0f766e",
            "Cibao",
            "#2563eb",
            "Southwest",
            "#ea580c",
            "#7c3aed"
          ],
          fill_opacity: 0.55
        }}
      />
      <HoloMap.Layer.Line
        id="zone-edges"
        source="zones"
        source_layer="zones"
        paint={%{line_color: "#1e293b", line_width: 1.5}}
      />

      <HoloMap.Source.GeoJSON id="towns" data="/assets/data/towns.geojson" />
      <HoloMap.Layer.Symbol
        id="towns"
        source="towns"
        layout={%{icon_image: "demo:pin", icon_allow_overlap: true}}
      />

      <HoloMap.Control.Navigation position="top-right" />
    </HoloMap.Map>
    """
  end

  def action(:new_key, _params, component) do
    put_state(component, :key, component.state.key + 1)
  end

  def action(:map_error, params, component) do
    put_state(component, :errors, Enum.take([params.error.message | component.state.errors], 3))
  end

  @doc false
  def data_path, do: @data

  @doc false
  def key(number), do: "demo-key-#{number}"

  @doc false
  def key_label(number), do: "New key (now demo-key-#{number})"
end
