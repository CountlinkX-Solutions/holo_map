defmodule HoloMap.Control.Custom do
  @moduledoc """
  A control the application builds in JavaScript.

      <HoloMap.Control.Custom factory="legend" position="bottom-left" options={%{title: "Zones"}} />

  MapLibre takes a control as an object with `onAdd(map)`, which returns
  the control's element, and `onRemove(map)`, MapLibre's `IControl`. No prop
  can carry one, so the application registers a function that builds it, under
  a name, from a script its layout loads, and `factory` names it:

      (window.HoloMap.registry ||= []).push((register) => {
        register.control("legend", (options, { map, cid, id }) => ({
          onAdd() {
            this.element = document.createElement("div");
            this.element.className = "maplibregl-ctrl maplibregl-ctrl-group legend";
            this.element.textContent = options.title;
            return this.element;
          },
          update(options) {
            this.element.textContent = options.title;
          },
          onRemove() {
            this.element.remove();
          },
        }));
      });

  The [Registering JavaScript guide](javascript.html) shows how to load that
  script with Hologram.

  ## Props

  | Prop | Type | Notes |
  | ---- | ---- | ----- |
  | `factory` | string | **Required.** The name the factory is registered under with `register.control` |
  | `options` | map | Handed to the factory, and to `update`. Sent as written: `show_counts` stays `show_counts` |
  | `position` | string | Corner to place the control in. Default `"top-right"` |
  | `id` | string | Tells two controls of one factory in one corner apart. Default the factory's name |

  `options` crosses into the browser as JSON, so it holds what JSON can:
  maps, lists, strings, numbers, booleans and `nil`.

  ## Lifecycle

  The control is added once the map is built, as the built-in controls are,
  and keeps its place in its corner among them. The factory is called with a
  copy of `options` and `%{map, cid, id}`, and MapLibre then calls the
  control's `onAdd`. Removing the component calls `onRemove`, and takes the
  control's element out of the page even if `onRemove` leaves it.

  An `options` change calls the control's `update(options)`, when it has one,
  and leaves the control in place. A control without `update`, and a
  `factory` change, are rebuilt: the old control's `onRemove`, then the
  factory again. A `position` or `id` change is a new control. The control
  stays through a style change.

  A factory nothing has registered yet leaves the control off the map, with
  a console warning once for each name on each map, and the control is added
  as soon as one is registered. A factory that throws, or returns something
  that is not a control, and a control whose `onAdd`, `update` or `onRemove`
  throws are reported through the map's `on_error`, or the browser console
  without one. The rest of the map is not affected.
  """

  use HoloMap.Def

  @keys [factory: "factory", id: "id", options: "options"]

  prop :factory, :string, required: true
  prop :id, :string, default: nil

  prop :position, :string,
    default: "top-right",
    values: ["top-left", "top-right", "bottom-left", "bottom-right"]

  prop :options, :any, default: %{}

  @impl Hologram.Component
  def template do
    ~HOLO"""
    <div
      data-hm="control"
      data-hm-key={HoloMap.Control.Custom.key(@id, @factory, @position)}
      data-hm-map={HoloMap.Def.map_cid!(@map_cid)}
      data-hm-spec={HoloMap.Control.build(%{factory: HoloMap.Def.registered_name!(@factory, "control"), id: @id || @factory, options: HoloMap.Def.custom_options!(@options)}, HoloMap.Control.Custom.__keys__(), "custom", @position)}
    ></div>
    """
  end

  @doc false
  @spec key(String.t() | nil, String.t(), String.t()) :: String.t()
  def key(id, factory, position) do
    "control:custom:" <>
      (id || HoloMap.Def.registered_name!(factory, "control")) <> ":" <> position
  end

  @doc false
  def __keys__, do: @keys
end
