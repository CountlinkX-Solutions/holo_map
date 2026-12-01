defmodule HoloMap.Control do
  @moduledoc """
  Namespace for MapLibre's built-in map controls.

      <HoloMap.Map cid="explorer" style={@style}>
        <HoloMap.Control.Navigation position="top-right" />
        <HoloMap.Control.Scale unit="metric" position="bottom-left" />
      </HoloMap.Map>

  Every control takes a `position`: `"top-left"`, `"top-right"`,
  `"bottom-left"` or `"bottom-right"`, defaulting to `"top-right"`, except
  `HoloMap.Control.Logo`, which defaults to MapLibre's `"bottom-left"`.
  Several controls in the same corner stack in the order they are declared.

  ## Available controls

    * `HoloMap.Control.Navigation`: zoom buttons and a compass
    * `HoloMap.Control.Scale`: a distance scale bar
    * `HoloMap.Control.Geolocate`: locate and follow the user
    * `HoloMap.Control.Fullscreen`: expand the map to fill the screen
    * `HoloMap.Control.Attribution`: data attribution
    * `HoloMap.Control.Globe`: switch between mercator and a globe
    * `HoloMap.Control.Terrain`: let the user toggle 3D terrain
    * `HoloMap.Control.Logo`: MapLibre's logo
    * `HoloMap.Control.Custom`: a control the application builds in
      JavaScript

  ## Attribution

  MapLibre adds an attribution control on its own unless told otherwise. Adding
  `HoloMap.Control.Attribution` on top of that produces two. Set
  `attribution_control={false}` on `HoloMap.Map` when you want to place it
  yourself.

  Attribution is usually a licensing obligation rather than a design choice, so
  removing it entirely is generally not yours to decide. Prefer `compact`.

  ## Updates

  Controls carry no updatable state that is worth diffing, so any prop change
  removes and re-adds the control, which keeps its place in its corner. That is
  invisible for the built-ins here, but it does mean a control is not the place
  to put a rapidly changing value. `HoloMap.Control.Custom` is the exception
  when the application's control has an `update(options)` method: an
  `options` change goes to it, and the control stays.

  An event handler is not part of that. `HoloMap.Control.Geolocate` and
  `HoloMap.Control.Fullscreen` report their events (see each module), and a
  change to a handler alone moves the listeners and leaves the control as it
  is. A control rebuilt for any other prop has its listeners moved to it.
  """

  @positions ~w(top-left top-right bottom-left bottom-right)

  @doc """
  The four corners a control can be placed in.

      iex> HoloMap.Control.positions()
      ["top-left", "top-right", "bottom-left", "bottom-right"]
  """
  @spec positions() :: [String.t()]
  def positions, do: @positions

  # `deprecated` lists props the control still accepts but no longer sends to
  # MapLibre. The names of those that are set go in a `deprecated` key, and the
  # browser runtime warns about them instead of handing them to MapLibre.
  @doc false
  @spec build(map(), keyword(), String.t(), String.t(), [atom()], [atom()]) :: String.t()
  def build(props, keys, control, position, boolean_props \\ [], deprecated \\ []) do
    set =
      deprecated
      |> Enum.reject(&is_nil(Map.get(props, &1)))
      |> Enum.map(&Atom.to_string/1)

    props
    |> HoloMap.Spec.booleans(boolean_props)
    |> HoloMap.Spec.take(keys)
    |> Map.put("control", control)
    |> Map.put("position", validate_position!(position, control))
    |> Map.put("deprecated", if(set == [], do: nil, else: set))
    |> HoloMap.Def.spec()
  end

  # Hologram checks each control's `values:` for `position` as it renders, on
  # the server and in the browser, and raises Hologram.PropError before the
  # template calls this function. No control template reaches the clause that
  # raises here. It stays as a guard that does not depend on every control
  # declaring `values:`: a position that got past the declaration would reach
  # MapLibre's addControl and throw there, with a message that names neither
  # the control nor the prop.
  defp validate_position!(position, _control) when position in @positions, do: position

  defp validate_position!(position, control) do
    raise ArgumentError,
          "invalid position #{inspect(position)} for the #{control} control. " <>
            "Expected one of: #{Enum.map_join(@positions, ", ", &inspect/1)}."
  end
end
