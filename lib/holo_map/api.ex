defmodule HoloMap.API do
  @moduledoc """
  Imperative commands for things that are not state.

  Most of a map belongs in component props: which layers exist, how they are
  painted, what the camera is looking at. Some of it does not. "Fly to the
  result the user just picked" is an event, not a value. Re-rendering the same
  centre twice should not re-animate, and animating is the whole point.

  These functions are for that second category. Call them from an action:

      state :selected, :any

      def action(:show_parcel, params, component) do
        HoloMap.API.fly_to("explorer", center: {params.lng, params.lat}, zoom: 17)
        put_state(component, :selected, params.id)
      end

  The first argument is always the map's `cid`, the same string given to
  `HoloMap.Map`.

  Most of these return `:ok` and send nothing back. The ones that ask the map
  something, such as `query_rendered_features/2` and `request/4`, take a
  `:reply` naming the action that receives the answer. The
  [Imperative API guide](imperative-api.html#asking-the-map) explains the
  pattern.

  > #### Actions only {: .warning}
  >
  > These calls compile to no-ops on the server. They work in `action/3` and in
  > functions an action reaches; they do nothing in `init/3` or `command/3`.

  ## Choosing between this and props

  | Situation | Use |
  | --------- | --- |
  | The camera reflects application state | `HoloMap.Map`'s `center`/`zoom` props |
  | The camera should animate in response to an event | `fly_to/2`, `ease_to/2` |
  | A step of the camera from a button or a key | `zoom_in/2`, `pan_by/3`, `rotate_to/3`, `reset_north/2` |
  | A side panel covers part of the map | `set_padding/2`, or `fit_bounds/3` with `:absolute_padding` |
  | A layer's paint reflects state | `HoloMap.Layer.*`'s `paint` prop |
  | A one-off highlight your state does not track | `set_paint_property/4` |
  | A question for the map, such as which features are in a box | `query_rendered_features/2`, `request/4` |
  | Zoom in on a clicked cluster | a layer's `expand_cluster_on_click`, or `expand_cluster/4` |
  | The points in a cluster | `get_cluster_leaves/4` |
  | A feed that sends the few features that changed | `update_geojson/3` |
  | Locate the user from an action | `trigger_geolocate/1` |
  | Let the user save the view as a file | `download_image/2` |
  | The view as an image in an action | `export_image/2` |

  An imperative change lasts until the reconciler sets the same thing from the
  props: a paint or layout property when that property's declared value
  changes, a filter when the declared `filter` changes, and the camera when a
  declared `center`, `zoom`, `bearing`, `pitch`, `roll` or `elevation`
  changes, which sets only the values that changed, and a GeoJSON source's
  features when its declared `data` changes. A change to any other prop leaves it in place, so an
  imperative `fill-color` survives a new `fill-opacity` or `filter`. A layer
  that is added again, because its `type`, `source` or `source_layer` changed
  or its source was rebuilt, comes back as declared, and so does every layer
  when the style changes. The reconciler treats the rendered props as the
  source of truth.
  """

  alias HoloMap.Event
  alias HoloMap.Runtime
  alias HoloMap.Spec

  # The options of MapLibre's AnimationOptions: what every animated move
  # takes, and all that zoomIn, zoomOut, resetNorth, resetNorthPitch and
  # snapToNorth take (src/ui/camera.ts).
  @animation_keys [
    duration: "duration",
    easing: "easing",
    offset: "offset",
    animate: "animate",
    essential: "essential",
    freeze_elevation: "freezeElevation"
  ]

  # flyTo's own options, which easeTo ignores.
  @flight_keys [
    speed: "speed",
    curve: "curve",
    max_duration: "maxDuration",
    screen_speed: "screenSpeed",
    min_zoom: "minZoom"
  ]

  # What fly_to/2, ease_to/2 and jump_to/2 take: MapLibre's CameraOptions,
  # the padding, easeTo's `around` and the options of the animated moves. Each
  # ignores the ones it does not read, as MapLibre does.
  @camera_keys [
                 center: "center",
                 zoom: "zoom",
                 bearing: "bearing",
                 pitch: "pitch",
                 roll: "roll",
                 elevation: "elevation",
                 padding: "padding",
                 around: "around"
               ] ++ @animation_keys ++ @flight_keys

  # What fitBounds and fitScreenCoordinates take: the options of the fit, and
  # those of the flyTo, or with `linear` the easeTo, that moves to it.
  @fit_keys [
              padding: "padding",
              absolute_padding: "absolutePadding",
              max_zoom: "maxZoom",
              linear: "linear",
              bearing: "bearing",
              pitch: "pitch",
              roll: "roll"
            ] ++ @animation_keys ++ @flight_keys

  @doc """
  Animates the camera along a curved flight path.

      HoloMap.API.fly_to("explorer", center: {-70.66, 19.45}, zoom: 14, duration: 1_200)

  ## Options

  `fly_to/2`, `ease_to/2` and `jump_to/2` take the same options. Each ignores
  the ones MapLibre's method does not read, as the third column says.

  | Option | Value | Read by |
  | ------ | ----- | ------- |
  | `:center` | a coordinate, in any shape `HoloMap.Spec.lng_lat/1` accepts | all three |
  | `:zoom` / `:bearing` / `:pitch` | a number | all three |
  | `:roll` | a number of degrees, the camera's turn about the line it looks along | all three |
  | `:elevation` | the centre's elevation, in metres above sea level | `jump_to/2` only: MapLibre's `flyTo` and `easeTo` ignore it |
  | `:padding` | pixels kept clear on each side of the viewport, a map with `:top`, `:bottom`, `:left` and `:right`. Those left out keep the map's. The map keeps the new padding after the move | all three |
  | `:around` | a coordinate that keeps its place on screen while the camera zooms about it, in place of `:center` | `ease_to/2` only |
  | `:duration` | milliseconds | `fly_to/2`, `ease_to/2` |
  | `:easing` | a named curve, below | `fly_to/2`, `ease_to/2` |
  | `:offset` | an `{x, y}` pixel offset of the target centre from the map's | `fly_to/2`, `ease_to/2` |
  | `:animate` | `false` moves without animating | `fly_to/2`, `ease_to/2` |
  | `:essential` | `true` animates even when the user's system asks for reduced motion | `fly_to/2`, `ease_to/2` |
  | `:freeze_elevation` | `true` keeps the camera at a constant height above sea level over terrain, and works the zoom out once the move ends | `fly_to/2`, `ease_to/2` |
  | `:speed` / `:curve` / `:screen_speed` | the flight's speed, the height of its arc, and its speed in screenfuls per second, which wins over `:speed` | `fly_to/2` only |
  | `:max_duration` | milliseconds; a flight that would last longer jumps instead | `fly_to/2` only |
  | `:min_zoom` | the lowest zoom the flight's arc may reach | `fly_to/2` only |

  Any other option raises `ArgumentError`, before anything is sent, and so do
  a `:center` or `:around` that is not a coordinate, an `:offset` that is not
  an `{x, y}` pair of numbers and an `:easing` that is not one of those
  below. `:absolute_padding` belongs to `fit_bounds/3`: these moves always
  replace the map's padding with the one given.

  ## Easing

  `:easing` shapes the animation's progress over its duration. It takes one of
  CSS's timing curves by name, or a cubic Bézier curve:

  | Value | Curve |
  | ----- | ----- |
  | `:linear` | Constant speed |
  | `:ease_in` | Starts slowly, CSS's `ease-in`: `cubic-bezier(0.42, 0, 1, 1)` |
  | `:ease_out` | Ends slowly, CSS's `ease-out`: `cubic-bezier(0, 0, 0.58, 1)` |
  | `:ease_in_out` | Starts and ends slowly, CSS's `ease-in-out`: `cubic-bezier(0.42, 0, 0.58, 1)` |
  | `{:cubic_bezier, x1, y1, x2, y2}` | The curve CSS's `cubic-bezier(x1, y1, x2, y2)` describes. `x1` and `x2` are times and lie between 0 and 1; `y1` and `y2` may leave that range, for a move that overshoots |

      HoloMap.API.ease_to("explorer", bearing: 90, duration: 900, easing: :ease_in_out)

  Left out, MapLibre eases the move its own way, along
  `cubic-bezier(0.25, 0.1, 0.25, 1)`. Any other value raises `ArgumentError`:
  MapLibre takes the easing as a JavaScript function, which cannot be sent from
  Elixir, so the browser runtime builds it from one of these.
  """
  @spec fly_to(String.t(), keyword()) :: :ok
  def fly_to(cid, opts) do
    Runtime.call(cid, "flyTo", [camera_options(opts)])
  end

  @doc """
  Animates the camera along a straight path, without the zoom-out arc.

  Takes the options of `fly_to/2`, and ignores the flight's own, `:speed`,
  `:curve`, `:screen_speed`, `:max_duration` and `:min_zoom`, and
  `:elevation`. `:around` zooms about a coordinate:

      HoloMap.API.ease_to("explorer", zoom: 15, around: {-70.69, 19.45}, duration: 600)
  """
  @spec ease_to(String.t(), keyword()) :: :ok
  def ease_to(cid, opts) do
    Runtime.call(cid, "easeTo", [camera_options(opts)])
  end

  @doc """
  Moves the camera with no animation at all.

  Takes the same options as `fly_to/2`. Those that shape an animation, such as
  `:duration` and `:easing`, have no effect, though an `:easing` that is not
  one of the documented values still raises. It is the one of the three that
  sets `:elevation`:

      HoloMap.API.jump_to("alps", center: {7.66, 45.98}, elevation: 4_478, pitch: 60)
  """
  @spec jump_to(String.t(), keyword()) :: :ok
  def jump_to(cid, opts) do
    Runtime.call(cid, "jumpTo", [camera_options(opts)])
  end

  @doc """
  Fits the camera to a bounding box.

  `bounds` accepts any shape `HoloMap.Spec.bounds/1` understands: a pair of
  corners, or a flat `[west, south, east, north]` list.

      HoloMap.API.fit_bounds("explorer", [-71.0, 19.0, -70.0, 20.0], padding: 48)

  MapLibre works out the camera that fits the box, as `camera_for_bounds/3`
  answers it, and flies there, as `fly_to/2` does, or with `linear: true`
  eases there, as `ease_to/2` does.

  ## Options

    * `:padding` - pixels to keep clear around the box: a number, or a map
      with `:top`, `:bottom`, `:left` and `:right`. MapLibre adds it to the
      map's own padding.
    * `:absolute_padding` - `true` makes `:padding` replace the map's padding
      instead, and the map keeps it once the move ends. MapLibre 7 is to make
      this the default.
    * `:max_zoom` - the highest zoom the fit may reach.
    * `:bearing` - the bearing to fit the box at. `:pitch` and `:roll` are
      the camera's once it has moved.
    * `:linear` - `true` eases to the box rather than flying.
    * `:offset` - an `{x, y}` pixel offset of the box's centre from the map's.
    * The options that shape the move, as `fly_to/2` documents them:
      `:duration`, `:easing`, `:animate`, `:essential`, `:freeze_elevation`,
      and for a flight `:speed`, `:curve`, `:screen_speed`, `:max_duration`
      and `:min_zoom`.

  The fit decides the centre and the zoom, so `:center` and `:zoom` raise
  `ArgumentError`, as does any other option, and an `:easing` or `:offset`
  `fly_to/2` refuses.

      HoloMap.API.fit_bounds("explorer", [-71.0, 19.0, -70.0, 20.0],
        padding: %{left: 360, top: 20, right: 20, bottom: 20},
        absolute_padding: true,
        easing: :ease_out
      )
  """
  @spec fit_bounds(String.t(), term(), keyword()) :: :ok
  def fit_bounds(cid, bounds, opts \\ []) do
    Runtime.call(cid, "fitBounds", __fit_bounds__(bounds, opts))
  end

  @doc false
  @spec __fit_bounds__(term(), keyword()) :: list()
  def __fit_bounds__(bounds, opts) do
    [Spec.bounds(bounds), __fit_options__(opts)]
  end

  # The options of a fit, checked as fit_bounds/3 checks them. HoloMap.Map's
  # fit_bounds_options are these.
  @doc false
  @spec __fit_options__(keyword()) :: Spec.t()
  def __fit_options__(opts), do: move_options(opts, @fit_keys)

  # The padding a HoloMap.Popup keeps clear of the map's edges, which is
  # MapLibre's PaddingOptions, as set_padding/2's is.
  @doc false
  @spec __padding__(map() | keyword()) :: map()
  def __padding__(padding), do: padding(padding)

  # --- camera methods ---------------------------------------------------------

  # The options of MapLibre's EaseToOptions that the methods built on easeTo
  # take: each method leaves out the option its own argument stands for,
  # which MapLibre would let override it, and those easeTo does not read.
  @ease_keys [
               center: "center",
               zoom: "zoom",
               bearing: "bearing",
               pitch: "pitch",
               roll: "roll",
               padding: "padding",
               around: "around"
             ] ++ @animation_keys

  @doc """
  Pans the map by a number of pixels, with an animated move.

  `offset` is an `{x, y}` pixel distance: `{0, -200}` brings into view what
  lies 200 pixels above the centre.

      HoloMap.API.pan_by("explorer", {0, -200}, duration: 300)

  Takes the options of `ease_to/2` that shape the move, except `:center` and
  `:offset`, which the pan decides: `:zoom`, `:bearing`, `:pitch`, `:roll`,
  `:padding`, `:around`, `:duration`, `:easing`, `:animate`, `:essential`
  and `:freeze_elevation`. Any other option raises `ArgumentError`, as does
  an `offset` that is not an `{x, y}` pair of numbers.
  """
  @spec pan_by(String.t(), {number(), number()} | [number()], keyword()) :: :ok
  def pan_by(cid, offset, opts \\ []), do: camera_call(cid, :pan_by, [offset, opts])

  @doc """
  Pans the map to a coordinate, with an animated move.

  `lng_lat` takes any shape `HoloMap.Spec.lng_lat/1` understands.

      HoloMap.API.pan_to("explorer", {-70.66, 19.45})

  Takes the options of `ease_to/2` that shape the move, except `:center`,
  which `lng_lat` is: `:zoom`, `:bearing`, `:pitch`, `:roll`, `:padding`,
  `:around`, `:offset`, `:duration`, `:easing`, `:animate`, `:essential` and
  `:freeze_elevation`. Any other option raises `ArgumentError`.
  """
  @spec pan_to(String.t(), Spec.lng_lat(), keyword()) :: :ok
  def pan_to(cid, lng_lat, opts \\ []), do: camera_call(cid, :pan_to, [lng_lat, opts])

  @doc """
  Zooms the map to a zoom level, with an animated move.

      HoloMap.API.zoom_to("explorer", 12, around: {-70.66, 19.45})

  `:around` keeps a coordinate where it is on screen while the camera zooms
  about it. Takes the options of `ease_to/2` that shape the move, except
  `:zoom`, which `zoom` is. Any other option raises `ArgumentError`, as does
  a `zoom` that is not a number.
  """
  @spec zoom_to(String.t(), number(), keyword()) :: :ok
  def zoom_to(cid, zoom, opts \\ []), do: camera_call(cid, :zoom_to, [zoom, opts])

  @doc """
  Zooms in by one level, with an animated move.

  Takes the options of an animation: `:duration`, `:easing`, `:offset`,
  `:animate`, `:essential` and `:freeze_elevation`, as `fly_to/2` documents
  them. Any other option raises `ArgumentError`. On a map with a `zoom_snap`
  (see `HoloMap.Map`), it lands on a multiple of it.

      HoloMap.API.zoom_in("explorer", duration: 300)
  """
  @spec zoom_in(String.t(), keyword()) :: :ok
  def zoom_in(cid, opts \\ []), do: camera_call(cid, :zoom_in, [opts])

  @doc """
  Zooms out by one level, with an animated move. Takes the options
  `zoom_in/2` takes.
  """
  @spec zoom_out(String.t(), keyword()) :: :ok
  def zoom_out(cid, opts \\ []), do: camera_call(cid, :zoom_out, [opts])

  @doc """
  Rotates the map to a bearing, with an animated move.

      HoloMap.API.rotate_to("explorer", 90)

  A bearing of 90 puts east up. Takes the options of `ease_to/2` that shape
  the move, except `:bearing`, which `bearing` is. Any other option raises
  `ArgumentError`, as does a `bearing` that is not a number.
  """
  @spec rotate_to(String.t(), number(), keyword()) :: :ok
  def rotate_to(cid, bearing, opts \\ []), do: camera_call(cid, :rotate_to, [bearing, opts])

  @doc """
  Rotates the map back to north up, over a second unless `:duration` says
  otherwise. Takes the options `zoom_in/2` takes.
  """
  @spec reset_north(String.t(), keyword()) :: :ok
  def reset_north(cid, opts \\ []), do: camera_call(cid, :reset_north, [opts])

  @doc """
  Rotates the map back to north up and levels it: bearing, pitch and roll
  back to 0, over a second unless `:duration` says otherwise. Takes the
  options `zoom_in/2` takes.
  """
  @spec reset_north_pitch(String.t(), keyword()) :: :ok
  def reset_north_pitch(cid, opts \\ []), do: camera_call(cid, :reset_north_pitch, [opts])

  @doc """
  Rotates the map back to north up when its bearing is already close to it,
  within `HoloMap.Map`'s `bearing_snap`, 7 degrees unless set, and leaves it
  as it is otherwise. Takes the options `zoom_in/2` takes.
  """
  @spec snap_to_north(String.t(), keyword()) :: :ok
  def snap_to_north(cid, opts \\ []), do: camera_call(cid, :snap_to_north, [opts])

  @doc """
  Stops the camera move in progress where it is.

  The move ends as any move does, and reports its end events, `on_move_end`
  among them. A map that is not moving stays as it is.

      HoloMap.API.stop("explorer")
  """
  @spec stop(String.t()) :: :ok
  def stop(cid), do: camera_call(cid, :stop, [])

  @doc """
  Fits the camera to a box drawn on the screen, turned to `bearing`.

  `first` and `second` are `{x, y}` pixel positions relative to the map's
  container, opposite corners of the box, as an event's `point` is. The
  camera moves so that the ground the box covers fills the viewport, turned
  to `bearing`, as `fit_bounds/3` fits a box of coordinates.

      HoloMap.API.fit_screen_coordinates("explorer", {40, 60}, {400, 300}, 0, padding: 20)

  Takes the options of `fit_bounds/3`, except `:bearing`, which `bearing` is.
  Any other option raises `ArgumentError`, as do corners that are not pixel
  positions and a `bearing` that is not a number.
  """
  @spec fit_screen_coordinates(
          String.t(),
          {number(), number()} | [number()],
          {number(), number()} | [number()],
          number(),
          keyword()
        ) :: :ok
  def fit_screen_coordinates(cid, first, second, bearing, opts \\ []) do
    camera_call(cid, :fit_screen_coordinates, [first, second, bearing, opts])
  end

  @doc """
  Sets the padding around the viewport, in pixels, with no animation.

  `padding` is a map, or a keyword list, of any of `:top`, `:bottom`,
  `:left` and `:right`. A side left out keeps the padding it has. The
  padding moves the point the camera centres on, and the vanishing point, to
  the middle of what it leaves, so a side panel over the map does not hide
  the centre:

      HoloMap.API.set_padding("explorer", %{left: 320})

  The camera moves at once, and the move is reported to the map's move
  events, as a user's is. A padding that is not a map of those sides to
  numbers raises `ArgumentError`.
  """
  @spec set_padding(String.t(), map() | keyword()) :: :ok
  def set_padding(cid, padding), do: camera_call(cid, :set_padding, [padding])

  @doc """
  Sets the camera's vertical field of view, in degrees, with no animation.

  MapLibre's default is about 36.87 degrees. A wider one shows more of the
  ground ahead on a pitched map, and draws it more distorted. MapLibre keeps
  it between 0.1 and 150 degrees, and a value outside is set to the nearer
  end. The change is reported to the map's move events, unless the field of
  view was the one given already. A number is all it takes: anything else
  raises `ArgumentError`.

      HoloMap.API.set_vertical_field_of_view("explorer", 30)
  """
  @spec set_vertical_field_of_view(String.t(), number()) :: :ok
  def set_vertical_field_of_view(cid, fov),
    do: camera_call(cid, :set_vertical_field_of_view, [fov])

  @doc """
  Sets the camera's roll, in degrees, with no animation: its turn about the
  line it looks along. `jump_to/2` with `:roll` does the same, and `fly_to/2`
  and `ease_to/2` animate it.

      HoloMap.API.set_roll("explorer", 15)
  """
  @spec set_roll(String.t(), number()) :: :ok
  def set_roll(cid, roll), do: camera_call(cid, :set_roll, [roll])

  @doc """
  Sets the elevation of the map's centre, in metres above sea level, with no
  animation, as `jump_to/2` with `:elevation` does.

  Over terrain, MapLibre puts the centre back on the ground on the next move
  while `set_center_clamped_to_ground/2` leaves it clamped, as a map is
  unless told otherwise.

      HoloMap.API.set_center_elevation("alps", 4_478)
  """
  @spec set_center_elevation(String.t(), number()) :: :ok
  def set_center_elevation(cid, elevation),
    do: camera_call(cid, :set_center_elevation, [elevation])

  @doc """
  Says whether MapLibre keeps the map's centre on the ground.

  `true`, MapLibre's default, sets the centre's elevation to the terrain's
  under it, or to 0 without terrain, as the camera moves. `false` leaves it
  at sea level, or where `set_center_elevation/2` put it, which keeps the
  camera above the ground when the pitch passes 90 degrees. Nothing moves
  until the camera does.

      HoloMap.API.set_center_clamped_to_ground("alps", false)
  """
  @spec set_center_clamped_to_ground(String.t(), boolean()) :: :ok
  def set_center_clamped_to_ground(cid, clamped),
    do: camera_call(cid, :set_center_clamped_to_ground, [clamped])

  # MapLibre's method for each camera method and the arguments it is called
  # with, checked as the method's documentation says.
  @doc false
  @spec __camera__(atom(), list()) :: {String.t(), list()}
  def __camera__(:pan_by, [offset, opts]) do
    {"panBy",
     [
       screen_point(offset, "the offset"),
       move_options(opts, without(@ease_keys, [:center, :offset]))
     ]}
  end

  def __camera__(:pan_to, [lng_lat, opts]) do
    options = move_options(opts, without(@ease_keys, [:center]))
    {"panTo", [coordinate(lng_lat), options]}
  end

  def __camera__(:zoom_to, [zoom, opts]) do
    options = move_options(opts, without(@ease_keys, [:zoom]))
    {"zoomTo", [number(zoom, "the zoom"), options]}
  end

  def __camera__(:rotate_to, [bearing, opts]) do
    options = move_options(opts, without(@ease_keys, [:bearing]))
    {"rotateTo", [number(bearing, "the bearing"), options]}
  end

  def __camera__(:fit_screen_coordinates, [first, second, bearing, opts]) do
    {"fitScreenCoordinates",
     [
       screen_point(first, "the first corner"),
       screen_point(second, "the second corner"),
       number(bearing, "the bearing"),
       move_options(opts, without(@fit_keys, [:bearing]))
     ]}
  end

  def __camera__(:stop, []), do: {"stop", []}
  def __camera__(:set_padding, [padding]), do: {"setPadding", [padding(padding)]}
  def __camera__(:set_roll, [roll]), do: {"setRoll", [number(roll, "the roll")]}

  def __camera__(:set_center_elevation, [elevation]),
    do: {"setCenterElevation", [number(elevation, "the elevation")]}

  def __camera__(:set_vertical_field_of_view, [fov]),
    do: {"setVerticalFieldOfView", [number(fov, "the field of view")]}

  def __camera__(:set_center_clamped_to_ground, [clamped]),
    do: {"setCenterClampedToGround", [true_or_false(clamped)]}

  # The methods that take MapLibre's AnimationOptions alone.
  def __camera__(function, [opts])
      when function in [:zoom_in, :zoom_out, :reset_north, :reset_north_pitch, :snap_to_north] do
    {camel_case(function), [move_options(opts, @animation_keys)]}
  end

  defp camera_call(cid, function, args) do
    {method, args} = __camera__(function, args)
    Runtime.call(cid, method, args)
  end

  defp without(table, keys), do: Keyword.drop(table, keys)

  defp camel_case(function) do
    [first | rest] = function |> Atom.to_string() |> String.split("_")
    Enum.join([first | Enum.map(rest, &String.capitalize/1)])
  end

  defp number(value, _name) when is_number(value), do: value

  defp number(value, name) do
    raise ArgumentError, "expected #{name} to be a number, got: #{inspect(value)}"
  end

  defp true_or_false(value) when is_boolean(value), do: value

  defp true_or_false(value) do
    raise ArgumentError, "expected true or false, got: #{inspect(value)}"
  end

  @padding_sides [top: "top", bottom: "bottom", left: "left", right: "right"]

  # MapLibre's PaddingOptions. setPadding takes no number: it keeps the
  # current inset of each side the object leaves out.
  defp padding(padding) when is_map(padding) or is_list(padding) do
    sides = Map.new(padding)

    case Map.keys(sides) -- Keyword.keys(@padding_sides) do
      [] ->
        Enum.each(sides, fn {side, inset} -> number(inset, "the padding's #{inspect(side)}") end)
        Spec.take(sides, @padding_sides)

      unknown ->
        raise ArgumentError,
              "expected the padding's sides to be :top, :bottom, :left and :right, " <>
                "got: #{inspect(unknown)}"
    end
  end

  defp padding(padding) do
    raise ArgumentError,
          "expected the padding to be a map of :top, :bottom, :left and :right to pixels, " <>
            "got: #{inspect(padding)}"
  end

  @doc """
  Recomputes the map's size after its container has been resized.

  Almost never needed. MapLibre observes its own container, so a map whose
  container changes size follows along by itself and calling this does nothing.
  That holds for CSS transitions, flex reflows and window resizes alike.

  The one case where it is required is a map built with `track_resize={false}`,
  which switches that observer off. The canvas then keeps its old size until
  this is called:

      <HoloMap.Map cid="panel" style={@style} width={@width} track_resize={false} />

      def action(:panel_resized, _params, component) do
        HoloMap.API.resize("panel")
        component
      end
  """
  @spec resize(String.t()) :: :ok
  def resize(cid), do: Runtime.call(cid, "resize", [])

  @doc """
  Asks for the user's position, as a click on the map's
  `HoloMap.Control.Geolocate` button does.

      def action(:locate_me, _params, component) do
        HoloMap.API.trigger_geolocate("explorer")
        component
      end

  The answer arrives as the control's events: `on_geolocate` with the
  position, or `on_error`. The browser asks the user for permission the
  first time, as it does for a click. With `track_user_location`, the call
  toggles following the user, as the button does: it starts following,
  stops when it already follows, and brings the camera back to the user
  when a move made it stop.

  The control is found by kind. A map with no `HoloMap.Control.Geolocate`
  logs a console warning and nothing happens. A map with several triggers
  the first declared in the template, and logs a console warning, once per
  map, naming that control's corner.

  Like the other calls, it waits for the map to boot and for a style to
  load. MapLibre sets the control up once the browser has said whether it
  supports geolocation, and a trigger before then is tried again on each
  animation frame for about a second, then dropped with a console warning.
  """
  @spec trigger_geolocate(String.t()) :: :ok
  def trigger_geolocate(cid), do: Runtime.call(cid, "triggerGeolocate", [])

  @doc """
  Replaces the whole style.

  Prefer `HoloMap.Map`'s `style` prop. Either way MapLibre diffs the new style
  against the one on the map, and the sources, layers, images, sprites,
  terrain, sky and light the components declared stay on the map, so only the
  basemap changes. The components' layers keep their template order and go
  back to their props, losing what `HoloMap.API` set on them.
  `HoloMap.Map`'s [Changing the style](HoloMap.Map.html#module-changing-the-style)
  describes what is kept, and when MapLibre builds the new style from scratch
  instead. Calls made while the new style loads wait for it. A style MapLibre
  cannot load ends the wait, and the same section says what the map is left
  with. On a map left with no style, the call asks for the new style at once.

      HoloMap.API.set_style("explorer", "https://tiles.example.com/dark.json")

  ## Options

    * `:diff` - `false` asks MapLibre to build the new style from scratch: the
      map starts from an empty style, and the reconciler declares the sources,
      layers, images, sprites, terrain, sky and light it owns again once the
      new style has loaded. Their feature state is cleared. Defaults to
      `true`.

  Any other option, or a `:diff` that is not a boolean, raises
  `ArgumentError`.
  """
  @spec set_style(String.t(), String.t() | map(), keyword()) :: :ok
  def set_style(cid, style, opts \\ []) do
    Runtime.call(cid, "setStyle", [style, style_options(opts)])
  end

  @doc false
  @spec __style_options__(keyword()) :: Spec.t()
  def __style_options__(opts), do: style_options(opts)

  defp style_options(opts) do
    case Keyword.validate!(opts, diff: true) do
      [diff: diff] when is_boolean(diff) ->
        %{"diff" => diff}

      [diff: diff] ->
        raise ArgumentError, "expected :diff to be true or false, got: #{inspect(diff)}"
    end
  end

  @doc """
  Sets a layer's filter, or clears it when `filter` is `nil`.

      HoloMap.API.set_filter("explorer", "parcels-fill", ["==", ["get", "zone"], "R1"])
  """
  @spec set_filter(String.t(), String.t(), list() | nil) :: :ok
  def set_filter(cid, layer_id, filter) do
    Runtime.call(cid, "setFilter", [layer_id, filter])
  end

  @doc """
  Sets one paint property on a layer.

  `property` may be given as an atom in Elixir style (`:fill_color`) or as the
  specification name (`"fill-color"`).
  """
  @spec set_paint_property(String.t(), String.t(), atom() | String.t(), term()) :: :ok
  def set_paint_property(cid, layer_id, property, value) do
    Runtime.call(cid, "setPaintProperty", [layer_id, property_name(property), value])
  end

  @doc """
  Sets one layout property on a layer.

  Useful for toggling visibility without removing the layer:

      HoloMap.API.set_layout_property("explorer", "parcels-fill", :visibility, "none")
  """
  @spec set_layout_property(String.t(), String.t(), atom() | String.t(), term()) :: :ok
  def set_layout_property(cid, layer_id, property, value) do
    Runtime.call(cid, "setLayoutProperty", [layer_id, property_name(property), value])
  end

  @doc """
  Attaches feature state, the mechanism behind hover and selection styling.

  `feature` identifies the feature: `%{source: "parcels", id: 12}`, plus
  `:source_layer` for a vector source.

      HoloMap.API.set_feature_state("explorer", %{source: "parcels", id: id}, %{hover: true})
  """
  @spec set_feature_state(String.t(), map(), map()) :: :ok
  def set_feature_state(cid, feature, state) do
    Runtime.call(cid, "setFeatureState", [feature_ref(feature), state])
  end

  @doc """
  Clears feature state.

  Omit `key` to clear every state entry on the feature.
  """
  @spec remove_feature_state(String.t(), map(), String.t() | nil) :: :ok
  def remove_feature_state(cid, feature, key \\ nil) do
    args =
      case key do
        nil -> [feature_ref(feature)]
        key -> [feature_ref(feature), key]
      end

    Runtime.call(cid, "removeFeatureState", args)
  end

  # --- requests ---------------------------------------------------------------

  @default_feature_limit 100

  # The request options a typed request takes: the reply, and for a query
  # that finds features, the bound on them.
  @reply_options [:reply]
  @feature_options [:reply, limit: @default_feature_limit, geometry: true]

  @camera_for_bounds_keys [
    padding: "padding",
    absolute_padding: "absolutePadding",
    offset: "offset",
    max_zoom: "maxZoom",
    bearing: "bearing"
  ]

  @doc """
  Asks the map for something, and dispatches the answer to an action.

  `method` names a method of MapLibre's `maplibregl.Map`, or with `:source`
  of one of its sources, and `args` its arguments, as `HoloMap.Runtime.call/3`
  takes them. The answer comes back to the `:reply` action, whose `params`
  hold it:

      HoloMap.API.request("explorer", "getZoom", [], reply: :zoom_read)

      state :zoom, :float

      def action(:zoom_read, %{result: zoom}, component) do
        put_state(component, :zoom, zoom)
      end

  The typed wrappers below cover the queries and the camera math, check
  their arguments and describe their answers. This reaches everything else,
  such as the getters in the table under "Answers".

  ## Options

    * `:reply` - required. The action that receives the answer, in any shape
      an event prop takes (see `HoloMap.Event`): an action name, which goes to
      the page, or `%{action: ..., target: ..., params: ...}`. The params are
      merged under the answer, as an event's are.
    * `:source` - a source id. The method is called on that source, as
      `map.getSource(source)` returns it, rather than on the map.
    * `:limit` - for a method that finds features, the most features the
      answer carries. A positive integer; defaults to #{@default_feature_limit}.
    * `:geometry` - for a method that finds features, `false` leaves each
      feature's geometry out, which keeps the answer small. Defaults to `true`.

  Any other option raises `ArgumentError`, and so do a missing `:reply`, a
  `:limit` that is not a positive integer and a `:geometry` that is not a
  boolean.

  The request crosses into the browser as JSON, so `args` may hold lists,
  maps, strings, numbers, booleans and `nil`, and atoms, which arrive as
  strings. A tuple raises `ArgumentError`: give coordinates as lists here, or
  use a typed wrapper, which takes tuples.

  ## Answers

  The reply's params hold one of two keys, never both:

    * `:result` - the answer, as plain data. MapLibre's `LngLat` becomes
      `[lng, lat]`, its `Point` `[x, y]` and its `LngLatBounds`
      `[[west, south], [east, north]]`, as in event payloads. A missing answer
      is `nil`, as is a number that is not finite. Object keys arrive as atoms,
      as Hologram gives every action's params.
    * `:error` - `%{message: message}` when the call throws, when MapLibre
      reports an error while it answers (such as a query for a layer the
      style lacks, which the map's `on_error` hears as well), when a promise
      the method returns rejects, when the answer holds something that is
      not plain data (such as a DOM element), or when the map is not there to
      answer: it did not boot within five seconds, MapLibre could not build
      it, or `HoloMap.Runtime.destroy/1` tore it down. Also when the map has
      no style to answer from: MapLibre could not load a style it built from
      scratch, or its first.

  A method that finds features, `queryRenderedFeatures` or
  `querySourceFeatures`, or with `:source` a clustered GeoJSON source's
  `getClusterLeaves` or `getClusterChildren`, answers with a list of features
  as layer events carry them (`id`, `source`, `source_layer`, `properties`,
  `geometry`), at most `:limit` of them, and with `truncated: true` when it
  left any out. `getClusterLeaves(cluster_id, limit, offset)` takes its
  `limit` from `:limit`, in place of the one in `args`, and its `offset`
  from `args`; `get_cluster_leaves/4` sends both. A source that is not
  clustered answers those two with an `:error`. A method that returns a
  promise is answered when the promise settles.

  | Method | `:result` |
  | ------ | --------- |
  | `"getCenter"` | `[lng, lat]` |
  | `"getZoom"` | a number |
  | `"getBounds"` | `[[west, south], [east, north]]` |
  | `"getStyle"` | the style, as MapLibre serialises it, including inline GeoJSON data |
  | `"getStyleUrl"` | the URL of the style, or `nil` for a style given as a map |
  | `"getLayersOrder"` | layer ids, bottom to top |
  | `"listImages"` | image ids |
  | `"areTilesLoaded"` | a boolean |
  | `"getGlobalState"` | a map |
  | `"calculateAnchoredCameraOptions"` | `%{center: [lng, lat], zoom: zoom}` |
  | `"getRoll"` / `"getCenterElevation"` / `"getVerticalFieldOfView"` | a number: degrees, metres above sea level, degrees |
  | `"getPadding"` | `%{top: t, bottom: b, left: l, right: r}`, in pixels |
  | `"getCenterClampedToGround"` | a boolean |

  To tell apart the answers to several requests that reply to one action,
  give each its own params:

      HoloMap.API.request("explorer", "getZoom", [],
        reply: %{action: :read, params: %{ref: "zoom"}}
      )

  The params travel as JSON, as an event prop's do, so an atom among their
  values comes back as a string. `:result`, `:error` and `:truncated` win
  over params of the same name.

  ## When it is answered

  A request waits, as a call does, for a map that has not booted yet and for
  a style that is loading, and is answered after the calls made before it. A
  style that fails to load and leaves the map with no style answers it with
  an `:error`, as it answers every request made until the map is asked for
  another style (see `HoloMap.Map`'s
  [Changing the style](HoloMap.Map.html#module-changing-the-style)).
  The answer reaches the page only while the map's container is on it: once
  a navigation has taken the page away, nobody is waiting for it, and it is
  dropped.

  `setStyle` is refused with an `:error`; use `set_style/3`. A method that
  changes the map rather than answering belongs in `HoloMap.Runtime.call/3`.
  """
  @spec request(String.t(), String.t(), list(), keyword()) :: :ok
  def request(cid, method, args, opts) do
    Runtime.request(cid, __request__(method, args, opts))
  end

  @doc false
  @spec __request__(String.t(), list(), keyword()) :: map()
  def __request__(method, args, opts) do
    opts =
      Keyword.validate!(opts, [:reply, :source, limit: @default_feature_limit, geometry: true])

    request_spec(method, args, opts)
  end

  @doc """
  Finds the features MapLibre has rendered, and dispatches them to an action.

  Without `:point` or `:box`, it looks at the whole viewport. Pixel positions
  are relative to the map's container, as an event's `point` is.

      HoloMap.API.query_rendered_features("explorer",
        box: {{0, 0}, {320, 240}},
        layers: ["parcels-fill"],
        reply: :parcels_found
      )

      state :selection, :list
      state :more, :boolean

      def action(:parcels_found, %{result: features, truncated: truncated}, component) do
        component
        |> put_state(:selection, features)
        |> put_state(:more, truncated)
      end

  ## Options

    * `:reply` - required. The action that receives the features; see
      `request/4`.
    * `:point` - an `{x, y}` pixel position, to find the features under it.
    * `:box` - two `{x, y}` pixel positions, opposite corners of a box, to
      find the features in it.
    * `:layers` - layer ids, to find only the features drawn in them.
    * `:filter` - a filter expression the features must match.
    * `:limit` - the most features the answer carries; defaults to
      #{@default_feature_limit}.
    * `:geometry` - `false` leaves each feature's geometry out.

  The answer's `:result` is a list of features as layer events carry them,
  `:truncated` says whether any were left out, and an `:error` arrives
  instead for a layer the style does not hold. Features are what MapLibre
  rendered: a feature drawn across tiles can come more than once.

  `:point` and `:box` together raise `ArgumentError`, as does any other
  option.
  """
  @spec query_rendered_features(String.t(), keyword()) :: :ok
  def query_rendered_features(cid, opts) do
    Runtime.request(cid, __query_rendered_features__(opts))
  end

  @doc false
  @spec __query_rendered_features__(keyword()) :: map()
  def __query_rendered_features__(opts) do
    opts = Keyword.validate!(opts, [:point, :box, :layers, :filter | @feature_options])

    options =
      Spec.take(%{layers: layer_ids(opts[:layers]), filter: opts[:filter]},
        layers: "layers",
        filter: "filter"
      )

    args =
      case query_geometry(opts[:point], opts[:box]) do
        nil -> [options]
        geometry -> [geometry, options]
      end

    request_spec("queryRenderedFeatures", args, opts)
  end

  @doc """
  Finds the features a source holds, whether or not they are rendered, and
  dispatches them to an action.

  MapLibre looks in the tiles it has loaded, which cover the viewport, so a
  feature that crosses tiles can come more than once. A vector source needs
  `:source_layer`.

      HoloMap.API.query_source_features("explorer", "parcels",
        filter: ["==", ["get", "zone"], "R1"],
        reply: :zone_listed
      )

  ## Options

    * `:reply` - required. The action that receives the features; see
      `request/4`.
    * `:source_layer` - the layer of a vector source to look in.
    * `:filter` - a filter expression the features must match.
    * `:limit` - the most features the answer carries; defaults to
      #{@default_feature_limit}.
    * `:geometry` - `false` leaves each feature's geometry out.

  The answer is as for `query_rendered_features/2`. Each feature carries
  `source_id` as its `source`, and `:source_layer` as its `source_layer`,
  which MapLibre leaves off the features this query finds. A source the map
  lacks finds nothing.
  """
  @spec query_source_features(String.t(), String.t(), keyword()) :: :ok
  def query_source_features(cid, source_id, opts) do
    Runtime.request(cid, __query_source_features__(source_id, opts))
  end

  @doc false
  @spec __query_source_features__(String.t(), keyword()) :: map()
  def __query_source_features__(source_id, opts) when is_binary(source_id) do
    opts = Keyword.validate!(opts, [:source_layer, :filter | @feature_options])

    parameters =
      Spec.take(%{source_layer: opts[:source_layer], filter: opts[:filter]},
        source_layer: "sourceLayer",
        filter: "filter"
      )

    request_spec("querySourceFeatures", [source_id, parameters], opts)
  end

  def __query_source_features__(source_id, _opts) do
    raise ArgumentError, "expected the source id to be a string, got: #{inspect(source_id)}"
  end

  @doc """
  Finds where a coordinate is on screen, and dispatches it to an action.

  `lng_lat` takes any shape `HoloMap.Spec.lng_lat/1` understands. The
  answer's `:result` is the `[x, y]` pixel position relative to the map's
  container. Takes only `:reply`.

      HoloMap.API.project("explorer", {-70.69, 19.45}, reply: :placed)
  """
  @spec project(String.t(), Spec.lng_lat(), keyword()) :: :ok
  def project(cid, lng_lat, opts) do
    Runtime.request(cid, __project__(lng_lat, opts))
  end

  @doc false
  @spec __project__(Spec.lng_lat(), keyword()) :: map()
  def __project__(lng_lat, opts) do
    opts = Keyword.validate!(opts, @reply_options)
    request_spec("project", [coordinate(lng_lat)], opts)
  end

  @doc """
  Finds the coordinate at a pixel position, and dispatches it to an action.

  `point` is an `{x, y}` pixel position relative to the map's container, as
  an event's `point` is. The answer's `:result` is `[lng, lat]`. Takes only
  `:reply`.

      HoloMap.API.unproject("explorer", {400, 300}, reply: :point_resolved)
  """
  @spec unproject(String.t(), {number(), number()} | [number()], keyword()) :: :ok
  def unproject(cid, point, opts) do
    Runtime.request(cid, __unproject__(point, opts))
  end

  @doc false
  @spec __unproject__({number(), number()} | [number()], keyword()) :: map()
  def __unproject__(point, opts) do
    opts = Keyword.validate!(opts, @reply_options)
    request_spec("unproject", [screen_point(point, "the position")], opts)
  end

  @doc """
  Finds the terrain's elevation at a coordinate, and dispatches it to an
  action.

  The answer's `:result` is the elevation in metres, multiplied by the
  terrain's `exaggeration`, or `nil` when the map has no terrain. MapLibre
  reads it from the terrain tiles it has loaded, so a coordinate off screen
  can answer `nil` or a coarse value. Takes only `:reply`.

      HoloMap.API.query_terrain_elevation("alps", {7.66, 45.98}, reply: :elevation_read)
  """
  @spec query_terrain_elevation(String.t(), Spec.lng_lat(), keyword()) :: :ok
  def query_terrain_elevation(cid, lng_lat, opts) do
    Runtime.request(cid, __query_terrain_elevation__(lng_lat, opts))
  end

  @doc false
  @spec __query_terrain_elevation__(Spec.lng_lat(), keyword()) :: map()
  def __query_terrain_elevation__(lng_lat, opts) do
    opts = Keyword.validate!(opts, @reply_options)
    request_spec("queryTerrainElevation", [coordinate(lng_lat)], opts)
  end

  @doc """
  Finds the camera that fits a bounding box, without moving to it, and
  dispatches it to an action.

  `bounds` takes any shape `HoloMap.Spec.bounds/1` understands. The answer's
  `:result` is `%{center: [lng, lat], zoom: zoom, bearing: bearing}`, which
  `jump_to/2` or `fly_to/2` can move to, or `nil` when the padding leaves no
  room for the box.

      HoloMap.API.camera_for_bounds("explorer", [-71.0, 19.0, -70.0, 20.0],
        padding: 40,
        reply: :camera_found
      )

  ## Options

    * `:reply` - required; see `request/4`.
    * `:padding` - pixels to keep clear around the box: a number, or a map
      with `:top`, `:bottom`, `:left` and `:right`, on top of the map's own
      padding.
    * `:absolute_padding` - `true` fits the box with `:padding` in place of
      the map's padding, and the answer carries that padding as well, as
      `%{top: t, bottom: b, left: l, right: r}`, for `jump_to/2` or `fly_to/2`
      to move to with the camera.
    * `:offset` - an `{x, y}` pixel offset of the box's centre from the
      map's.
    * `:max_zoom` - the highest zoom the camera may have.
    * `:bearing` - the bearing to fit the box at.

  Any other option raises `ArgumentError`.
  """
  @spec camera_for_bounds(String.t(), term(), keyword()) :: :ok
  def camera_for_bounds(cid, bounds, opts) do
    Runtime.request(cid, __camera_for_bounds__(bounds, opts))
  end

  @doc false
  @spec __camera_for_bounds__(term(), keyword()) :: map()
  def __camera_for_bounds__(bounds, opts) do
    opts =
      Keyword.validate!(opts, [
        :padding,
        :absolute_padding,
        :offset,
        :max_zoom,
        :bearing | @reply_options
      ])

    offset =
      case opts[:offset] do
        nil -> nil
        offset -> screen_point(offset, ":offset")
      end

    options =
      opts
      |> Enum.into(%{})
      |> Map.put(:offset, offset)
      |> Spec.take(@camera_for_bounds_keys)

    request_spec("cameraForBounds", [box_bounds(bounds), options], opts)
  end

  @doc """
  Reads a feature's state, and dispatches it to an action.

  `feature` identifies the feature as for `set_feature_state/3`. The
  answer's `:result` is the state as a map, empty for a feature with none,
  and an `:error` arrives instead for a source the map lacks. Takes only
  `:reply`.

      HoloMap.API.get_feature_state("explorer", %{source: "parcels", id: 12}, reply: :state_read)
  """
  @spec get_feature_state(String.t(), map() | keyword(), keyword()) :: :ok
  def get_feature_state(cid, feature, opts) do
    Runtime.request(cid, __get_feature_state__(feature, opts))
  end

  @doc false
  @spec __get_feature_state__(map() | keyword(), keyword()) :: map()
  def __get_feature_state__(feature, opts) do
    opts = Keyword.validate!(opts, @reply_options)
    request_spec("getFeatureState", [feature_ref(feature)], opts)
  end

  # --- clusters ---------------------------------------------------------------

  # The options of ease_to/2 that shape a move whose zoom is a cluster's.
  @expand_cluster_options [
    :center,
    :bearing,
    :pitch,
    :duration,
    :easing,
    :offset,
    :padding,
    :animate,
    :essential
  ]

  @doc """
  Zooms in to where a cluster breaks apart.

  Eases the camera to the zoom at which the cluster `cluster_id` of the
  clustered `HoloMap.Source.GeoJSON` `source_id` breaks apart, as MapLibre's
  `getClusterExpansionZoom` works it out. `cluster_id` is the `cluster_id`
  property of a cluster feature, as a layer event carries it:

      def action(:cluster_clicked, params, component) do
        case params.features do
          [%{properties: %{cluster_id: id}, geometry: %{coordinates: point}} | _rest] ->
            HoloMap.API.expand_cluster("explorer", "stops", id, center: point, duration: 300)

          _not_a_cluster ->
            :ok
        end

        component
      end

  A layer's `expand_cluster_on_click` does the same with no action, with
  MapLibre's default move (see "Expanding clusters" in `HoloMap.Layer`).

  ## Options

  The options of `ease_to/2` that shape the move: `:center`, `:bearing`,
  `:pitch`, `:duration`, `:easing`, `:offset`, `:padding`, `:animate` and
  `:essential`. Without `:center`, the camera zooms in about its current
  centre; give the cluster's point, a layer event's feature's
  `geometry.coordinates`, to bring the cluster to the middle. `:zoom` is the
  cluster's and raises `ArgumentError`, as does any other option.

  The source's worker works the zoom out, so the camera moves a moment after
  the call, and the move is reported to the map's move events, as one
  `ease_to/2` makes is. A source the map lacks, one that is not clustered,
  and a source that refuses the question log a console warning, and the
  camera stays put. Like the other calls, it waits for the map to boot and
  for a style to load.
  """
  @spec expand_cluster(String.t(), String.t(), integer(), keyword()) :: :ok
  def expand_cluster(cid, source_id, cluster_id, opts \\ []) do
    Runtime.call(cid, "expandCluster", __expand_cluster__(source_id, cluster_id, opts))
  end

  @doc false
  @spec __expand_cluster__(String.t(), integer(), keyword()) :: list()
  def __expand_cluster__(source_id, cluster_id, opts) do
    opts = Keyword.validate!(opts, @expand_cluster_options)
    [source_id(source_id), cluster_id(cluster_id), camera_options(opts)]
  end

  @image_formats ["image/png", "image/jpeg", "image/webp"]
  @image_extensions %{"image/png" => "png", "image/jpeg" => "jpg", "image/webp" => "webp"}
  @default_max_image_bytes 1_000_000

  @doc """
  Saves the map's current view as an image file, from the browser.

      def action(:download_map, _params, component) do
        HoloMap.API.download_image("explorer", filename: "parcels.png")
        component
      end

  The browser saves the file as it saves any download, and nothing crosses
  into Elixir, whatever the image's size. To get the image in an action
  instead, use `export_image/2`.

  ## Options

    * `:filename` - the name the browser offers the file under. Defaults to
      the map's cid with the format's extension, such as `"explorer.png"`.
    * `:format` - `"image/png"`, the default, `"image/jpeg"` or
      `"image/webp"`. A browser that cannot write the format writes a PNG.
    * `:quality` - for `"image/jpeg"` and `"image/webp"`, a number from 0 to
      1. Left out, the browser picks its own.

  An option it does not take raises `ArgumentError`, and so does a value it
  does not take.

  ## What the image holds

  The image is the map's canvas, at its size in pixels: the size the map
  takes on the page times the device's pixel ratio, or `HoloMap.Map`'s
  `pixel_ratio`. It holds what MapLibre draws with WebGL. Markers, popups,
  controls and the attribution are elements of the page and are not in it,
  so an image of map data whose licence asks for attribution, as
  OpenStreetMap's does, needs the attribution added where the image is used.

  MapLibre's WebGL context keeps a frame only until the browser has shown
  it, so the browser runtime asks MapLibre for a frame and reads the canvas
  as MapLibre finishes drawing it: no `preserveDrawingBuffer` is needed. A
  failure, such as a canvas the browser makes no image of, is reported
  through the map's `on_error`, or the browser console. Like the other
  calls, it waits for the map to boot and for a style to load.
  """
  @spec download_image(String.t(), keyword()) :: :ok
  def download_image(cid, opts \\ []) do
    Runtime.call(cid, "downloadImage", [__download_image__(cid, opts)])
  end

  @doc false
  @spec __download_image__(String.t(), keyword()) :: map()
  def __download_image__(cid, opts) do
    opts = Keyword.validate!(opts, [:filename, :quality, format: "image/png"])
    format = image_format(opts[:format])

    %{
      "filename" => filename(opts[:filename] || "#{cid}.#{@image_extensions[format]}"),
      "format" => format,
      "quality" => image_quality(opts[:quality])
    }
    |> Enum.reject(fn {_key, value} -> is_nil(value) end)
    |> Map.new()
  end

  @doc """
  Reads the map's current view as an image, and dispatches it to an action
  as a data URL, if it is no bigger than `:max_bytes`.

      def action(:snapshot, _params, component) do
        HoloMap.API.export_image("explorer",
          reply: :snapshot_ready,
          format: "image/jpeg",
          quality: 0.8,
          max_bytes: 2_000_000
        )

        component
      end

      state :snapshot, :string
      state :notice, :string

      def action(:snapshot_ready, %{result: image}, component) do
        put_state(component, :snapshot, image.data_url)
      end

      def action(:snapshot_ready, %{error: error}, component) do
        put_state(component, :notice, error.message)
      end

  ## Options

    * `:reply` - required. The action that receives the image; see
      `request/4`.
    * `:format` - `"image/png"`, the default, `"image/jpeg"` or
      `"image/webp"`.
    * `:quality` - for `"image/jpeg"` and `"image/webp"`, a number from 0 to
      1. Left out, the browser picks its own.
    * `:max_bytes` - the most bytes the data URL may hold, a positive
      integer. Defaults to #{@default_max_image_bytes}.

  An option it does not take raises `ArgumentError`, and so does a value it
  does not take.

  ## The answer

  `:result` is a map with `:data_url`, the image as a `data:` URL, `:format`,
  the format the browser wrote, which is `"image/png"` for a format it
  cannot write, and `:width` and `:height`, the image's size in pixels.

  The browser runtime measures the data URL before anything is sent, and a
  data URL longer than `:max_bytes` is answered with an `:error` that says
  how big it was, the image left in the browser. A data URL holds the image
  in base64, which takes a third more bytes than the image itself. A JPEG or
  a WebP is usually far smaller than a PNG of the same view; a map at a high
  pixel ratio is far bigger than one at 1. For a file the user keeps, without
  the image crossing into Elixir, use `download_image/2`.

  An `:error` also comes for a canvas the browser makes no image of, and
  whenever `request/4` answers with one, such as a map that never booted.
  The image holds what `download_image/2` says, MapLibre's canvas alone,
  without the attribution, and waits as a request does.
  """
  @spec export_image(String.t(), keyword()) :: :ok
  def export_image(cid, opts) do
    Runtime.request(cid, __export_image__(opts))
  end

  @doc false
  @spec __export_image__(keyword()) :: map()
  def __export_image__(opts) do
    opts =
      Keyword.validate!(opts, [
        :reply,
        :quality,
        format: "image/png",
        max_bytes: @default_max_image_bytes
      ])

    options =
      %{
        "format" => image_format(opts[:format]),
        "quality" => image_quality(opts[:quality]),
        "maxBytes" => max_image_bytes(opts[:max_bytes])
      }
      |> Enum.reject(fn {_key, value} -> is_nil(value) end)
      |> Map.new()

    request_spec("exportImage", [options], Keyword.take(opts, [:reply]))
  end

  defp image_format(format) when format in @image_formats, do: format

  defp image_format(other) do
    raise ArgumentError,
          ~s(expected :format to be "image/png", "image/jpeg" or "image/webp", ) <>
            "got: #{inspect(other)}"
  end

  defp image_quality(nil), do: nil

  defp image_quality(quality) when is_number(quality) and quality >= 0 and quality <= 1,
    do: quality

  defp image_quality(other) do
    raise ArgumentError, "expected :quality to be a number from 0 to 1, got: #{inspect(other)}"
  end

  defp max_image_bytes(bytes) when is_integer(bytes) and bytes > 0, do: bytes

  defp max_image_bytes(other) do
    raise ArgumentError, "expected :max_bytes to be a positive integer, got: #{inspect(other)}"
  end

  defp filename(name) when is_binary(name) and name != "", do: name

  defp filename(other) do
    raise ArgumentError, "expected :filename to be a file name, got: #{inspect(other)}"
  end

  @doc """
  Changes some features of a `HoloMap.Source.GeoJSON`, without changing its
  `data` prop.

  For an application that already knows what changed, such as a feed that
  sends the vehicles that moved, this hands MapLibre's `updateData` the
  change alone, and MapLibre loads again only the tiles it touches:

      HoloMap.API.update_geojson("fleet-map", "fleet",
        add: [feature],
        update: [%{id: 7, new_geometry: %{type: "Point", coordinates: [-70.1, 19.2]}}],
        remove: [3]
      )

  `source_id` is the `id` of a `HoloMap.Source.GeoJSON` on the map. The diff
  names features by id: the property the source's `promote_id` names, or the
  feature's own `id` without one.

  ## Diff

    * `:remove_all` - `true` removes every feature first.
    * `:remove` - the ids of the features to remove.
    * `:add` - GeoJSON features to add. One whose id the source holds
      replaces that feature.
    * `:update` - a map for each feature to change, with its `:id` and any
      of `:new_geometry`, a GeoJSON geometry; `:remove_properties`, a list
      of property names to take away; `:add_or_update_properties`, a map of
      the properties to set; and `:remove_all_properties`, `true` to take
      every property away before those are set.

  MapLibre applies them in that order, and skips an id the source lacks. An
  id is an integer or a string. A key the diff does not take, or a value of
  the wrong kind, raises `ArgumentError`.

  ## What the source holds

  The source keeps the change until its `data` prop changes. A render that
  leaves `data` as it was, a style change, a style built from scratch, a
  source rebuilt for another prop and a lost WebGL context all keep it. The
  next change to `data` wins: afterwards the source holds exactly the new
  `data`, and the features this call changed are gone unless `data` has
  them. With `incremental`, the browser runtime sends that change as a diff
  from what the source holds, this call's changes included; without it,
  `data` is set whole.

  A change to `data` means a render whose `data` differs from the previous
  render's, not from what the source holds: rendering the same `data` again
  keeps this call's changes. The call and the renders take effect in the
  order the browser receives them. While the map waits for a style, or for
  a lost WebGL context to come back, they wait in that order too, so a
  `data` change rendered after the call still wins, and the call applies to
  the data the source held before that change.

  MapLibre needs ids it can tell the features apart by, so the call changes
  nothing and logs a console warning for a source the map lacks or whose id
  the style took over, a source whose `data` is not a `FeatureCollection`
  given inline (a URL, say), one with `generate_id`, whose ids MapLibre's
  worker numbers itself, one with a feature that has no id or shares one,
  and a diff that adds a feature without an id. Like the other calls, it
  waits for the map to boot and for a style to load.
  """
  @spec update_geojson(String.t(), String.t(), keyword()) :: :ok
  def update_geojson(cid, source_id, diff) do
    Runtime.call(cid, "updateGeoJSON", __update_geojson__(source_id, diff))
  end

  @doc false
  @spec __update_geojson__(String.t(), keyword()) :: list()
  def __update_geojson__(source_id, diff) do
    [source_id(source_id), geojson_diff(diff)]
  end

  @feature_update_keys [
    :id,
    :new_geometry,
    :add_or_update_properties,
    :remove_properties,
    :remove_all_properties
  ]

  # MapLibre's GeoJSONSourceDiff (src/source/geojson_source_diff.ts), with
  # the lists that hold nothing left out.
  defp geojson_diff(diff) when is_list(diff) do
    diff = Keyword.validate!(diff, add: [], update: [], remove: [], remove_all: false)

    %{}
    |> put_flag("removeAll", flag(diff[:remove_all], ":remove_all"))
    |> put_list("remove", feature_ids(diff[:remove]))
    |> put_list("add", features(diff[:add]))
    |> put_list("update", feature_updates(diff[:update]))
  end

  defp geojson_diff(diff) do
    raise ArgumentError,
          "expected the diff to be a keyword list of :add, :update, :remove and :remove_all, " <>
            "got: #{inspect(diff)}"
  end

  defp features(features) do
    if is_list(features) and Enum.all?(features, &is_map/1) do
      features
    else
      raise ArgumentError,
            "expected :add to be a list of GeoJSON features, each a map, got: #{inspect(features)}"
    end
  end

  defp feature_ids(ids) do
    if is_list(ids) and Enum.all?(ids, &feature_id?/1) do
      ids
    else
      raise ArgumentError,
            "expected :remove to be a list of feature ids, each an integer or a string, " <>
              "got: #{inspect(ids)}"
    end
  end

  defp feature_updates(updates) do
    if is_list(updates) and Enum.all?(updates, &is_map/1) do
      Enum.map(updates, &feature_update/1)
    else
      raise ArgumentError,
            "expected :update to be a list of maps, each with the :id of a feature, " <>
              "got: #{inspect(updates)}"
    end
  end

  # MapLibre's GeoJSONFeatureDiff.
  defp feature_update(update) do
    case Map.keys(update) -- @feature_update_keys do
      [] ->
        :ok

      unknown ->
        raise ArgumentError,
              "unknown keys #{inspect(unknown)} in an :update, expected any of " <>
                inspect(@feature_update_keys)
    end

    unless feature_id?(update[:id]) do
      raise ArgumentError,
            "expected each :update to have an :id, an integer or a string, got: #{inspect(update)}"
    end

    %{"id" => update.id}
    |> put_value("newGeometry", geometry(update[:new_geometry]))
    |> put_list("removeProperties", property_names(update[:remove_properties]))
    |> put_list("addOrUpdateProperties", properties(update[:add_or_update_properties]))
    |> put_flag(
      "removeAllProperties",
      flag(Map.get(update, :remove_all_properties, false), ":remove_all_properties")
    )
  end

  defp geometry(nil), do: nil
  defp geometry(geometry) when is_map(geometry), do: geometry

  defp geometry(geometry) do
    raise ArgumentError,
          "expected :new_geometry to be a GeoJSON geometry, a map, got: #{inspect(geometry)}"
  end

  defp property_names(nil), do: []

  defp property_names(names) when is_list(names) do
    if Enum.all?(names, &(is_binary(&1) or is_atom(&1))) do
      Enum.map(names, &to_string/1)
    else
      invalid_property_names(names)
    end
  end

  defp property_names(names), do: invalid_property_names(names)

  defp invalid_property_names(names) do
    raise ArgumentError,
          "expected :remove_properties to be a list of property names, atoms or strings, " <>
            "got: #{inspect(names)}"
  end

  # Sorted by name, so the same map always sends the same list.
  defp properties(nil), do: []

  defp properties(properties) when is_map(properties) do
    properties
    |> Enum.map(fn {name, value} -> %{"key" => to_string(name), "value" => value} end)
    |> Enum.sort_by(& &1["key"])
  end

  defp properties(properties) do
    raise ArgumentError,
          "expected :add_or_update_properties to be a map of property names to values, " <>
            "got: #{inspect(properties)}"
  end

  defp feature_id?(id), do: is_integer(id) or is_binary(id)

  defp flag(value, _name) when is_boolean(value), do: value

  defp flag(value, name) do
    raise ArgumentError, "expected #{name} to be true or false, got: #{inspect(value)}"
  end

  defp put_flag(map, key, true), do: Map.put(map, key, true)
  defp put_flag(map, _key, false), do: map

  defp put_list(map, _key, []), do: map
  defp put_list(map, key, list), do: Map.put(map, key, list)

  defp put_value(map, _key, nil), do: map
  defp put_value(map, key, value), do: Map.put(map, key, value)

  @doc """
  Reads the points a cluster holds, and dispatches them to an action.

  `cluster_id` is the `cluster_id` property of a cluster of the clustered
  `HoloMap.Source.GeoJSON` `source_id`, as layer events carry it. The answer
  holds the points as layer events carry features, each with `source_id` as
  its `source`, and `:truncated` says whether the cluster holds more points
  after them:

      HoloMap.API.get_cluster_leaves("explorer", "stops", cluster_id,
        limit: 20,
        reply: :leaves_loaded
      )

      state :leaves, :list
      state :more, :boolean

      def action(:leaves_loaded, %{result: leaves, truncated: more}, component) do
        names = Enum.map(leaves, fn leaf -> leaf.properties.name end)
        put_state(component, leaves: names, more: more)
      end

  ## Options

    * `:reply` - required. The action that receives the points; see
      `request/4`.
    * `:limit` - the most points the answer carries, a positive integer;
      defaults to #{@default_feature_limit}. It is the `limit` MapLibre's
      `getClusterLeaves` takes: the answer holds the points from `:offset`
      on, at most `:limit` of them.
    * `:offset` - how many of the cluster's points to skip, a non-negative
      integer; defaults to 0. While `:truncated` is `true`, the next page
      starts at `offset + limit`.
    * `:geometry` - `false` leaves each point's geometry out.

  Any other option raises `ArgumentError`. An `:error` arrives instead for a
  `cluster_id` that names no cluster, a source the map lacks, and a source
  that is not clustered.
  """
  @spec get_cluster_leaves(String.t(), String.t(), integer(), keyword()) :: :ok
  def get_cluster_leaves(cid, source_id, cluster_id, opts) do
    Runtime.request(cid, __get_cluster_leaves__(source_id, cluster_id, opts))
  end

  @doc false
  @spec __get_cluster_leaves__(String.t(), integer(), keyword()) :: map()
  def __get_cluster_leaves__(source_id, cluster_id, opts) do
    opts = Keyword.validate!(opts, [{:offset, 0} | @feature_options])
    args = [cluster_id(cluster_id), opts[:limit], offset(opts[:offset])]

    request_spec("getClusterLeaves", args, [{:source, source_id(source_id)} | opts])
  end

  @doc """
  Reads what a cluster breaks into at the next zoom, and dispatches it to an
  action.

  `cluster_id` is the `cluster_id` property of a cluster of the clustered
  `HoloMap.Source.GeoJSON` `source_id`. The answer holds the smaller
  clusters and the single points the cluster breaks into, as layer events
  carry features, each with `source_id` as its `source`. A cluster among
  them has `cluster: true`, its own `cluster_id` and its `point_count` in its
  properties.

      HoloMap.API.get_cluster_children("explorer", "stops", cluster_id, reply: :children_read)

  Takes `:reply`, `:limit` and `:geometry`, as `get_cluster_leaves/4` does,
  and raises `ArgumentError` for any other option. An `:error` arrives as it
  does there.
  """
  @spec get_cluster_children(String.t(), String.t(), integer(), keyword()) :: :ok
  def get_cluster_children(cid, source_id, cluster_id, opts) do
    Runtime.request(cid, __get_cluster_children__(source_id, cluster_id, opts))
  end

  @doc false
  @spec __get_cluster_children__(String.t(), integer(), keyword()) :: map()
  def __get_cluster_children__(source_id, cluster_id, opts) do
    opts = Keyword.validate!(opts, @feature_options)

    request_spec(
      "getClusterChildren",
      [cluster_id(cluster_id)],
      [{:source, source_id(source_id)} | opts]
    )
  end

  defp source_id(source_id) when is_binary(source_id), do: source_id

  defp source_id(source_id) do
    raise ArgumentError, "expected the source id to be a string, got: #{inspect(source_id)}"
  end

  defp cluster_id(cluster_id) when is_integer(cluster_id), do: cluster_id

  defp cluster_id(cluster_id) do
    raise ArgumentError, "expected the cluster id to be an integer, got: #{inspect(cluster_id)}"
  end

  defp offset(offset) when is_integer(offset) and offset >= 0, do: offset

  defp offset(offset) do
    raise ArgumentError, "expected :offset to be a non-negative integer, got: #{inspect(offset)}"
  end

  # The request HoloMap.Runtime.request/2 sends, from options already
  # validated against the ones the caller takes.
  defp request_spec(method, _args, _opts) when not is_binary(method) do
    raise ArgumentError,
          "expected the method to be a string naming a MapLibre method, got: #{inspect(method)}"
  end

  defp request_spec(_method, args, _opts) when not is_list(args) do
    raise ArgumentError, "expected the arguments to be a list, got: #{inspect(args)}"
  end

  defp request_spec(method, args, opts) do
    spec = %{
      "method" => method,
      "args" => args,
      "reply" => reply_handler(opts[:reply]),
      "limit" => feature_limit(Keyword.get(opts, :limit, @default_feature_limit)),
      "geometry" => geometry_flag(Keyword.get(opts, :geometry, true))
    }

    case opts[:source] do
      nil ->
        spec

      source when is_binary(source) ->
        Map.put(spec, "source", source)

      source ->
        raise ArgumentError,
              "expected :source to be a source id string, got: #{inspect(source)}"
    end
  end

  defp reply_handler(nil) do
    raise ArgumentError,
          "expected a :reply naming the action that receives the answer, such as reply: :found"
  end

  defp reply_handler(reply), do: Event.normalize(reply)

  defp feature_limit(limit) when is_integer(limit) and limit > 0, do: limit

  defp feature_limit(limit) do
    raise ArgumentError, "expected :limit to be a positive integer, got: #{inspect(limit)}"
  end

  defp geometry_flag(geometry) when is_boolean(geometry), do: geometry

  defp geometry_flag(geometry) do
    raise ArgumentError, "expected :geometry to be true or false, got: #{inspect(geometry)}"
  end

  defp query_geometry(nil, nil), do: nil
  defp query_geometry(point, nil), do: screen_point(point, ":point")
  defp query_geometry(nil, box), do: screen_box(box)

  defp query_geometry(_point, _box) do
    raise ArgumentError, "expected :point or :box, not both"
  end

  defp screen_box({first, second}), do: screen_box([first, second])

  defp screen_box([{x1, y1}, {x2, y2}])
       when is_number(x1) and is_number(y1) and is_number(x2) and is_number(y2),
       do: [[x1, y1], [x2, y2]]

  defp screen_box([[x1, y1], [x2, y2]])
       when is_number(x1) and is_number(y1) and is_number(x2) and is_number(y2),
       do: [[x1, y1], [x2, y2]]

  defp screen_box(box) do
    raise ArgumentError,
          "expected :box to be a pair of {x, y} pixel positions, got: #{inspect(box)}"
  end

  defp screen_point({x, y}, _name) when is_number(x) and is_number(y), do: [x, y]
  defp screen_point([x, y], _name) when is_number(x) and is_number(y), do: [x, y]

  defp screen_point(point, name) do
    raise ArgumentError,
          "expected #{name} to be an {x, y} pixel position, got: #{inspect(point)}"
  end

  defp layer_ids(nil), do: nil

  defp layer_ids(layers) do
    if is_list(layers) and Enum.all?(layers, &is_binary/1) do
      layers
    else
      raise ArgumentError,
            "expected :layers to be a list of layer ids, got: #{inspect(layers)}"
    end
  end

  # Spec.lng_lat/1 and Spec.bounds/1 pass nil through, as an unset prop; here
  # it is a missing argument.
  defp coordinate(nil) do
    raise ArgumentError,
          "expected a {lng, lat} tuple, a [lng, lat] list or a %{lng: _, lat: _} map, got: nil"
  end

  defp coordinate(lng_lat), do: Spec.lng_lat(lng_lat)

  defp box_bounds(nil) do
    raise ArgumentError,
          "expected a {south_west, north_east} pair or a [west, south, east, north] list, got: nil"
  end

  defp box_bounds(bounds), do: Spec.bounds(bounds)

  @doc false
  @spec __camera_options__(keyword()) :: Spec.t()
  def __camera_options__(opts), do: camera_options(opts)

  defp camera_options(opts), do: move_options(opts, @camera_keys)

  # The options of a camera move, checked against the keys of `table`, which
  # each name the option MapLibre takes: an option outside it raises, as
  # Keyword.validate!/2 does. A coordinate or a pixel position given as a
  # tuple is sent as the list MapLibre takes, and an easing as the browser
  # runtime builds it.
  defp move_options(opts, table) do
    props = opts |> Keyword.validate!(Keyword.keys(table)) |> Map.new()

    props
    |> Map.put(:center, Spec.lng_lat(props[:center]))
    |> Map.put(:around, Spec.lng_lat(props[:around]))
    |> Map.put(:offset, offset_point(props[:offset]))
    |> Map.put(:easing, easing(props[:easing]))
    |> Spec.take(table)
  end

  defp offset_point(nil), do: nil
  defp offset_point(offset), do: screen_point(offset, ":offset")

  # MapLibre takes `easing` as a function of time, which JSON cannot carry. The
  # browser runtime builds the function from the name of a preset, or from a
  # cubic Bézier curve's control points, as CSS's cubic-bezier() takes them.
  defp easing(nil), do: nil
  defp easing(:linear), do: "linear"
  defp easing(:ease_in), do: "ease-in"
  defp easing(:ease_out), do: "ease-out"
  defp easing(:ease_in_out), do: "ease-in-out"

  defp easing({:cubic_bezier, x1, y1, x2, y2} = curve)
       when is_number(x1) and is_number(y1) and is_number(x2) and is_number(y2) do
    if x1 >= 0 and x1 <= 1 and x2 >= 0 and x2 <= 1 do
      ["cubic-bezier", x1, y1, x2, y2]
    else
      invalid_easing(curve)
    end
  end

  defp easing(other), do: invalid_easing(other)

  defp invalid_easing(easing) do
    raise ArgumentError,
          "expected :easing to be one of :linear, :ease_in, :ease_out, :ease_in_out, or " <>
            "{:cubic_bezier, x1, y1, x2, y2} with numbers and x1 and x2 between 0 and 1, " <>
            "got: #{inspect(easing)}"
  end

  defp feature_ref(feature) do
    feature
    |> Enum.into(%{})
    |> Spec.take(source: "source", id: "id", source_layer: "sourceLayer")
  end

  defp property_name(property) when is_binary(property), do: property

  defp property_name(property) when is_atom(property) do
    property |> Atom.to_string() |> String.replace("_", "-")
  end
end
