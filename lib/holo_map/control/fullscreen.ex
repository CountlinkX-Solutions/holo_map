defmodule HoloMap.Control.Fullscreen do
  @moduledoc """
  A button that expands the map to fill the screen.

      <HoloMap.Control.Fullscreen position="top-left" />

  ## Props

  | Prop | Type | Notes |
  | ---- | ---- | ----- |
  | `position` | string | Corner to place the control in. Default `"top-right"` |

  The button expands the map's own container, so anything rendered outside it,
  such as a sidebar or a legend in your own markup, is not part of the
  fullscreen view.
  Put controls that should survive fullscreen inside the map as `HoloMap.Control`
  components.

  ## Events

  `on_enter` fires when the map goes fullscreen (MapLibre's
  `fullscreenstart`), and `on_exit` when it leaves (`fullscreenend`), by the
  button or by the browser, as with the Escape key. Neither carries a
  payload:

      <HoloMap.Control.Fullscreen on_enter={:went_fullscreen} on_exit={:left_fullscreen} />

      def action(:went_fullscreen, _params, component) do
        put_state(component, :fullscreen, true)
      end
  """

  use HoloMap.Def

  @keys []

  prop :position, :string,
    default: "top-right",
    values: ["top-left", "top-right", "bottom-left", "bottom-right"]

  prop :on_enter, :any, default: nil
  prop :on_exit, :any, default: nil

  @impl Hologram.Component
  def template do
    ~HOLO"""
    <div
      data-hm="control"
      data-hm-key={"control:fullscreen:" <> @position}
      data-hm-map={HoloMap.Def.map_cid!(@map_cid)}
      data-hm-spec={HoloMap.Control.build(%{}, HoloMap.Control.Fullscreen.__keys__(), "fullscreen", @position)}
      data-hm-events={HoloMap.Def.events(fullscreenstart: @on_enter, fullscreenend: @on_exit)}
    ></div>
    """
  end

  @doc false
  def __keys__, do: @keys
end
