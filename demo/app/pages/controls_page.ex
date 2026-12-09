defmodule Demo.ControlsPage do
  use Hologram.Page

  route "/controls"
  layout Demo.MainLayout, page_title: "Controls - HoloMap", active: :controls

  state :style, :string
  state :zoom_to_accuracy, :boolean
  state :position, :tuple
  state :tracking, :boolean
  state :fullscreen, :boolean
  state :notice, :string
  state :log, :list

  @style_url "https://demotiles.maplibre.org/style.json"

  def init(_params, component, _server) do
    put_state(component,
      style: @style_url,
      zoom_to_accuracy: true,
      position: nil,
      tracking: false,
      fullscreen: false,
      notice: nil,
      log: []
    )
  end

  def template do
    ~HOLO"""
    <h1>Controls</h1>
    <p>
      The geolocate and fullscreen controls report what they do as actions. The geolocate
      control follows the user: the first position, and each one after it, reaches the page
      through <code>on_geolocate</code>, and starting and stopping to follow through
      <code>on_track_start</code> and <code>on_track_end</code>. A refusal arrives through
      <code>on_error</code>. The fullscreen control reports <code>on_enter</code> and
      <code>on_exit</code>. It makes the status line and the map fullscreen together, since
      its <code>container</code> names the element that holds both. MapLibre's logo sits in the
      bottom-left corner, through <code>HoloMap.Control.Logo</code>.
    </p>
    <p>
      "Locate me" calls <code>HoloMap.API.trigger_geolocate/1</code>, which does what the
      button does. The browser asks for permission the first time. Turning the zoom to the
      position's accuracy off rebuilds the control, and its events keep arriving.
    </p>

    <div class="controls">
      <button $click={:locate}>Locate me</button>
      <button $click={:toggle_accuracy}>{Demo.ControlsPage.accuracy_label(@zoom_to_accuracy)}</button>
    </div>

    <div id="controls-frame">
      <p class="controls-status">
        Position: {Demo.ControlsPage.position_label(@position)}.
        Following: {Demo.ControlsPage.yes_no(@tracking)}.
        Fullscreen: {Demo.ControlsPage.yes_no(@fullscreen)}.
      </p>

      {%if @notice}
        <p role="alert">Location unavailable: {@notice}</p>
      {/if}

      <HoloMap.Map
        cid="controls"
        style={@style}
        center={{-70.0, 19.0}}
        zoom={5}
        height="480px"
        class="map"
      >
        <HoloMap.Control.Navigation position="top-right" />
        <HoloMap.Control.Geolocate
          position="top-right"
          track_user_location
          zoom_to_user_accuracy={@zoom_to_accuracy}
          on_geolocate={:located}
          on_error={:location_failed}
          on_track_start={:tracking_started}
          on_track_end={:tracking_stopped}
        />
        <HoloMap.Control.Fullscreen
          position="top-left"
          container="controls-frame"
          on_enter={:entered}
          on_exit={:left}
        />
        <HoloMap.Control.Logo position="bottom-left" compact />
      </HoloMap.Map>
    </div>

    <h2>Control events</h2>
    <ul class="log">
      {%for entry <- @log}
        <li>{entry}</li>
      {/for}
    </ul>
    """
  end

  def action(:locate, _params, component) do
    HoloMap.API.trigger_geolocate("controls")
    component
  end

  def action(:toggle_accuracy, _params, component) do
    put_state(component, :zoom_to_accuracy, !component.state.zoom_to_accuracy)
  end

  def action(:located, params, component) do
    %{longitude: lng, latitude: lat, accuracy: accuracy} = params.coords
    position = {lng, lat, accuracy}

    component
    |> put_state(position: position, notice: nil)
    |> log("geolocate · " <> Demo.ControlsPage.position_label(position))
  end

  def action(:location_failed, params, component) do
    component
    |> put_state(:notice, "#{params.message} (code #{params.code})")
    |> log("error · code #{params.code}")
  end

  def action(:tracking_started, _params, component) do
    component |> put_state(:tracking, true) |> log("track start")
  end

  def action(:tracking_stopped, _params, component) do
    component |> put_state(:tracking, false) |> log("track end")
  end

  def action(:entered, _params, component) do
    component |> put_state(:fullscreen, true) |> log("fullscreen enter")
  end

  def action(:left, _params, component) do
    component |> put_state(:fullscreen, false) |> log("fullscreen exit")
  end

  defp log(component, entry) do
    put_state(component, :log, Enum.take([entry | component.state.log], 10))
  end

  @doc false
  def accuracy_label(true), do: "Stop zooming to the accuracy"
  def accuracy_label(false), do: "Zoom to the accuracy"

  # MapLibre reports a whole-number coordinate as an integer, and Float.round/2
  # only accepts floats, so the values are widened before rounding.
  @doc false
  def position_label(nil), do: "unknown"

  def position_label({lng, lat, accuracy}) do
    "#{Float.round(lng * 1.0, 4)}, #{Float.round(lat * 1.0, 4)} ±#{round(accuracy)} m"
  end

  @doc false
  def yes_no(true), do: "yes"
  def yes_no(false), do: "no"
end
