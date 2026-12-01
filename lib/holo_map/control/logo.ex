defmodule HoloMap.Control.Logo do
  @moduledoc """
  MapLibre's logo, a link to maplibre.org.

      <HoloMap.Control.Logo position="bottom-left" compact />

  ## Props

  | Prop | Type | Notes |
  | ---- | ---- | ----- |
  | `position` | string | Corner to place the control in. Default `"bottom-left"`, MapLibre's corner for the logo |
  | `compact` | boolean | `true` always shows the small logo, `false` always the full one. Left out, the logo turns small while the map is 640 pixels wide or less |

  Showing the logo is not required for using MapLibre. `HoloMap.Map`'s
  `maplibre_logo` and `logo_position` add the same logo as MapLibre builds the
  map, which this component does not need: use one or the other, or the map
  shows two logos. Unlike that prop, this component can be rendered
  conditionally, and changed: a change to a prop builds the control again, as
  for any control.
  """

  use HoloMap.Def

  @keys [compact: "compact"]

  prop :position, :string,
    default: "bottom-left",
    values: ["top-left", "top-right", "bottom-left", "bottom-right"]

  prop :compact, :any, default: nil

  @impl Hologram.Component
  def template do
    ~HOLO"""
    <div
      data-hm="control"
      data-hm-key={"control:logo:" <> @position}
      data-hm-map={HoloMap.Def.map_cid!(@map_cid)}
      data-hm-spec={HoloMap.Control.build(%{compact: @compact}, HoloMap.Control.Logo.__keys__(), "logo", @position, [:compact])}
    ></div>
    """
  end

  @doc false
  def __keys__, do: @keys
end
