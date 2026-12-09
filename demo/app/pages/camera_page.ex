defmodule Demo.CameraPage do
  use Hologram.Page

  route "/camera"
  layout Demo.MainLayout, page_title: "Camera API - HoloMap", active: :camera

  state :style, :string
  state :places, :list
  state :last, :string
  state :narrow, :boolean
  state :panel, :boolean
  state :pivot, :string
  state :keyboard_rotation, :boolean
  state :touch_rotation, :boolean

  @style_url "https://demotiles.maplibre.org/style.json"

  @places [
    %{name: "Santo Domingo", lng: -69.93, lat: 18.48, zoom: 11},
    %{name: "Reykjavík", lng: -21.94, lat: 64.15, zoom: 10},
    %{name: "Kyoto", lng: 135.77, lat: 35.01, zoom: 11},
    %{name: "Cape Town", lng: 18.42, lat: -33.93, zoom: 10}
  ]

  def init(_params, component, _server) do
    put_state(component,
      style: @style_url,
      places: @places,
      last: nil,
      narrow: false,
      panel: false,
      pivot: "pointer",
      keyboard_rotation: false,
      touch_rotation: false
    )
  end

  def template do
    ~HOLO"""
    <h1>Camera API</h1>
    <p>
      Flying somewhere is an event, not a value. Re-rendering the same centre twice
      should not re-animate. That is what <code>HoloMap.API</code> is for, and it is
      called from an ordinary action.
    </p>

    <div class="controls">
      {%for place <- @places}
        <button $click={:go, name: place.name, lng: place.lng, lat: place.lat, zoom: place.zoom}>
          {place.name}
        </button>
      {/for}
      <button $click={:whole_world}>Fit world</button>
      <button $click={:jump}>Jump to origin</button>
      <span>{@last}</span>
    </div>

    <div class="controls">
      <button $click={:tilt}>Tilt and rotate</button>
      <button $click={:ease}>Ease north-up</button>
      <span>bearing and pitch</span>
    </div>

    <div class="controls">
      <button $click={:zoom_in}>Zoom in a level</button>
      <button $click={:zoom_out}>Zoom out a level</button>
      <button $click={:pan_east}>Pan east</button>
      <button $click={:rotate}>Rotate to 90°</button>
      <button $click={:roll}>Roll 20°</button>
      <button $click={:level}>Reset north and level</button>
      <span>one step at a time</span>
    </div>

    <div class="controls">
      <button $click={:far}>Fly to Sydney slowly</button>
      <button $click={:stop}>Stop</button>
      <button $click={:toggle_panel}>{Demo.CameraPage.panel_label(@panel)}</button>
      <button $click={:fit_beside_panel}>Fit the Caribbean beside the panel</button>
      <span>{Demo.CameraPage.panel_of(@panel)}</span>
    </div>

    <HoloMap.Map cid="camera" style={@style} center={{0.0, 20.0}} zoom={2}
                 height="480px" class="map">
      <HoloMap.Control.Navigation visualize_pitch />
    </HoloMap.Map>

    <h2>When resize actually matters</h2>
    <p>
      MapLibre watches its own container, so a map that changes size follows along by itself and
      <code>HoloMap.API.resize/1</code> has nothing to do. The one case where it does is a map
      built with <code>track_resize={false}</code>, which switches that observer off.
    </p>
    <p>
      The map below is one of those. Narrow its container and the canvas keeps its old width until
      you ask for a resize.
    </p>

    <div class="controls">
      <button $click={:toggle_width}>{Demo.CameraPage.width_label(@narrow)}</button>
      <button $click={:resize}>Resize</button>
      <span>{Demo.CameraPage.width_of(@narrow)}</span>
    </div>

    <HoloMap.Map
      cid="stale"
      style={@style}
      center={{2.35, 48.86}}
      zoom={4}
      height="320px"
      class={"map " <> Demo.CameraPage.width_class(@narrow)}
      track_resize={false}
    >
      <HoloMap.Control.Navigation />
    </HoloMap.Map>

    <h2>Turning the map</h2>
    <p>
      The interaction handlers take settings as well as <code>true</code> and <code>false</code>.
      On the map below, a drag with the right button, or with <kbd>Ctrl</kbd> held, turns the map
      about the point under the pointer, which keeps its place, rather than about the centre.
      Turning with <kbd>Shift</kbd> and the arrow keys, and with two fingers, can each be switched
      off on its own; the arrow keys still pan, and two fingers still zoom.
    </p>

    <div class="controls">
      <button $click={:toggle_pivot}>{Demo.CameraPage.pivot_label(@pivot)}</button>
      <button $click={:toggle_keyboard_rotation}>
        {Demo.CameraPage.rotation_label("keyboard", @keyboard_rotation)}
      </button>
      <button $click={:toggle_touch_rotation}>
        {Demo.CameraPage.rotation_label("touch", @touch_rotation)}
      </button>
      <span>{Demo.CameraPage.turning_of(@pivot, @keyboard_rotation, @touch_rotation)}</span>
    </div>

    <HoloMap.Map
      cid="turntable"
      style={@style}
      center={{12.49, 41.89}}
      zoom={4}
      height="360px"
      class="map"
      drag_rotate={%{around: @pivot}}
      keyboard={%{rotation: @keyboard_rotation}}
      touch_zoom_rotate={%{rotation: @touch_rotation}}
    />
    """
  end

  def action(:go, params, component) do
    HoloMap.API.fly_to("camera",
      center: {params.lng, params.lat},
      zoom: params.zoom,
      duration: 2_000
    )

    put_state(component, :last, "flew to #{params.name}")
  end

  # MapLibre takes an easing as a function, which Elixir cannot send, so it is
  # named here and the browser runtime builds the curve.
  def action(:tilt, _params, component) do
    HoloMap.API.ease_to("camera", bearing: 45, pitch: 60, duration: 900, easing: :ease_in_out)
    put_state(component, :last, "tilted and rotated")
  end

  def action(:ease, _params, component) do
    HoloMap.API.ease_to("camera", bearing: 0, pitch: 0, duration: 900)
    put_state(component, :last, "eased back to north-up")
  end

  def action(:jump, _params, component) do
    HoloMap.API.jump_to("camera", center: {0.0, 0.0}, zoom: 2)
    put_state(component, :last, "jumped to 0, 0")
  end

  def action(:zoom_in, _params, component) do
    HoloMap.API.zoom_in("camera", duration: 300)
    put_state(component, :last, "zoomed in")
  end

  def action(:zoom_out, _params, component) do
    HoloMap.API.zoom_out("camera", duration: 300)
    put_state(component, :last, "zoomed out")
  end

  def action(:pan_east, _params, component) do
    HoloMap.API.pan_by("camera", {200, 0}, duration: 300)
    put_state(component, :last, "panned 200 pixels east")
  end

  def action(:rotate, _params, component) do
    HoloMap.API.rotate_to("camera", 90, duration: 500, easing: :ease_out)
    put_state(component, :last, "rotated east up")
  end

  def action(:roll, _params, component) do
    HoloMap.API.ease_to("camera", roll: 20, pitch: 40, duration: 500)
    put_state(component, :last, "rolled 20 degrees")
  end

  def action(:level, _params, component) do
    HoloMap.API.reset_north_pitch("camera", duration: 500)
    put_state(component, :last, "north up and level")
  end

  def action(:far, _params, component) do
    HoloMap.API.fly_to("camera", center: {151.21, -33.87}, zoom: 9, duration: 12_000)
    put_state(component, :last, "flying to Sydney")
  end

  def action(:stop, _params, component) do
    HoloMap.API.stop("camera")
    put_state(component, :last, "stopped")
  end

  # A side panel 320 pixels wide would cover the map's left side. The padding
  # moves the centre into what it leaves.
  def action(:toggle_panel, _params, component) do
    panel = !component.state.panel
    HoloMap.API.set_padding("camera", Demo.CameraPage.panel_padding(panel))
    put_state(component, :panel, panel)
  end

  def action(:fit_beside_panel, _params, component) do
    HoloMap.API.fit_bounds("camera", [-85.0, 10.0, -60.0, 27.0],
      padding: %{left: 320, top: 20, right: 20, bottom: 20},
      absolute_padding: true,
      duration: 1_000
    )

    component
    |> put_state(:panel, true)
    |> put_state(:last, "fitted the Caribbean beside the panel")
  end

  def action(:toggle_pivot, _params, component) do
    pivot = if component.state.pivot == "pointer", do: "center", else: "pointer"
    put_state(component, :pivot, pivot)
  end

  def action(:toggle_keyboard_rotation, _params, component) do
    put_state(component, :keyboard_rotation, !component.state.keyboard_rotation)
  end

  def action(:toggle_touch_rotation, _params, component) do
    put_state(component, :touch_rotation, !component.state.touch_rotation)
  end

  def action(:toggle_width, _params, component) do
    put_state(component, :narrow, !component.state.narrow)
  end

  def action(:resize, _params, component) do
    HoloMap.API.resize("stale")
    component
  end

  def action(:whole_world, _params, component) do
    HoloMap.API.fit_bounds("camera", [-170.0, -60.0, 170.0, 75.0], padding: 40, duration: 1_500)

    put_state(component, :last, "fitted the world")
  end

  @doc false
  def panel_label(true), do: "Close the side panel"
  def panel_label(false), do: "Open a side panel"

  @doc false
  def panel_of(true), do: "320 px of padding on the left"
  def panel_of(false), do: "no padding"

  @doc false
  def panel_padding(true), do: %{left: 320}
  def panel_padding(false), do: %{top: 0, bottom: 0, left: 0, right: 0}

  @doc false
  def pivot_label("pointer"), do: "Turn about the centre"
  def pivot_label("center"), do: "Turn about the pointer"

  @doc false
  def rotation_label(input, true), do: "Stop #{input} turning the map"
  def rotation_label(input, false), do: "Let #{input} turn the map"

  @doc false
  def turning_of(pivot, keyboard, touch) do
    about = if pivot == "pointer", do: "about the pointer", else: "about the centre"
    "drags turn #{about}; keyboard #{on_off(keyboard)}, touch #{on_off(touch)}"
  end

  @doc false
  def on_off(true), do: "turns"
  def on_off(false), do: "does not turn"

  @doc false
  def width_label(true), do: "Widen the container"
  def width_label(false), do: "Narrow the container"

  @doc false
  def width_of(true), do: "420px"
  def width_of(false), do: "100%"

  @doc false
  def width_class(true), do: "w-[420px]"
  def width_class(false), do: "w-full"
end
