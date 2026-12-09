defmodule Demo.BasicPage do
  use Hologram.Page

  route "/basic"
  layout Demo.MainLayout, page_title: "Basic map - HoloMap", active: :basic

  state :style, :string
  state :zoom, :integer
  state :pitch, :integer
  state :bounds, :list
  state :interactive, :boolean
  state :log, :list
  state :notice, :string

  # In a HOLO template `@style` resolves to a prop or state entry, never to a
  # module attribute, so the style URL goes into state like any other value.
  @style_url "https://demotiles.maplibre.org/style.json"

  # West, south, east and north.
  @caribbean [-85.0, 10.0, -60.0, 27.0]

  def init(_params, component, _server) do
    put_state(component,
      style: @style_url,
      zoom: 3,
      pitch: 0,
      bounds: nil,
      interactive: true,
      log: [],
      notice: nil
    )
  end

  def template do
    ~HOLO"""
    <h1>Basic map</h1>
    <p>
      The camera below is component state. The buttons write to that state, and the map
      follows. There is no imperative call anywhere on this page.
    </p>

    <div class="controls">
      <button $click={:zoom_in}>Zoom in</button>
      <button $click={:zoom_out}>Zoom out</button>
      <button $click={:tilt}>Toggle tilt</button>
      <span>zoom {@zoom} · pitch {@pitch}</span>
    </div>

    <p>
      The limits and the interaction handlers are state too. Limiting the map holds the camera
      inside the Caribbean, and lifting the limit sets <code>max_bounds</code> back to
      <code>nil</code>, which frees it. Locking the map sets <code>interactive</code> to
      <code>false</code>. Neither the move a limit forces nor any other move the page makes
      appears in the log below; only the moves you make do.
    </p>

    <div class="controls">
      <button $click={:toggle_limit}>{Demo.BasicPage.limit_label(@bounds)}</button>
      <button $click={:toggle_lock}>{Demo.BasicPage.lock_label(@interactive)}</button>
    </div>

    <p>
      This map also sets what MapLibre keeps for the whole page: two workers, 32 image requests
      at a time, the Trusted Types policy <code>holo-map</code>, for a page that enforces
      Trusted Types, and prewarmed workers, which stay for the next map once this one is gone.
      The first map to boot on a page sets them, before MapLibre builds it.
    </p>

    {%if @notice}
      <p role="alert">The map reported an error: {@notice}</p>
    {/if}

    <HoloMap.Map
      cid="basic"
      style={@style}
      center={{0.0, 20.0}}
      zoom={@zoom}
      pitch={@pitch}
      max_bounds={@bounds}
      interactive={@interactive}
      height="480px"
      class="map"
      on_move_end={:camera_moved}
      on_error={:map_failed}
      worker_count={2}
      max_parallel_image_requests={32}
      trusted_types_policy="holo-map"
      prewarm
    >
      <HoloMap.Control.Navigation position="top-right" visualize_pitch />
      <HoloMap.Control.Scale position="bottom-left" unit="metric" />
      <HoloMap.Control.Fullscreen position="top-left" />
    </HoloMap.Map>

    <h2>Camera events</h2>
    <ul class="log">
      {%for entry <- @log}
        <li>{entry}</li>
      {/for}
    </ul>
    """
  end

  def action(:zoom_in, _params, component) do
    put_state(component, :zoom, min(component.state.zoom + 1, 18))
  end

  def action(:zoom_out, _params, component) do
    put_state(component, :zoom, max(component.state.zoom - 1, 0))
  end

  def action(:tilt, _params, component) do
    put_state(component, :pitch, if(component.state.pitch == 0, do: 60, else: 0))
  end

  def action(:toggle_limit, _params, component) do
    put_state(component, :bounds, if(component.state.bounds, do: nil, else: @caribbean))
  end

  def action(:toggle_lock, _params, component) do
    put_state(component, :interactive, !component.state.interactive)
  end

  # Any error MapLibre reports. On a browser that cannot create a WebGL2
  # context MapLibre cannot build the map at all, and this is what says why.
  def action(:map_failed, params, component) do
    put_state(component, :notice, params.error.message)
  end

  def action(:camera_moved, params, component) do
    [lng, lat] = params.center
    # MapLibre reports a whole-number coordinate as an integer, and Float.round/2
    # only accepts floats, so the payload is widened before rounding.
    entry =
      "moveend · #{Float.round(lng * 1.0, 3)}, #{Float.round(lat * 1.0, 3)}" <>
        " @ z#{Float.round(params.zoom * 1.0, 2)}"

    put_state(component, :log, Enum.take([entry | component.state.log], 8))
  end

  @doc false
  def limit_label(nil), do: "Limit to the Caribbean"
  def limit_label(_bounds), do: "Lift the limit"

  @doc false
  def lock_label(true), do: "Lock the map"
  def lock_label(false), do: "Unlock the map"
end
