defmodule HoloMap.APITest do
  use ExUnit.Case, async: true

  alias HoloMap.API

  describe "camera options" do
    test "map snake_case keys onto MapLibre's and normalise the centre" do
      assert API.__camera_options__(center: {-70.66, 19.45}, zoom: 14, max_duration: 2_000) ==
               %{"center" => [-70.66, 19.45], "zoom" => 14, "maxDuration" => 2_000}
    end

    test "leave out an easing that is not given" do
      refute Map.has_key?(API.__camera_options__(zoom: 3), "easing")
      refute Map.has_key?(API.__camera_options__(zoom: 3, easing: nil), "easing")
    end

    # MapLibre takes `easing` as a function, which JSON cannot carry. The
    # browser runtime builds the function from what is sent.
    test "send a named easing as the name the browser runtime builds the curve from" do
      for {preset, name} <- [
            linear: "linear",
            ease_in: "ease-in",
            ease_out: "ease-out",
            ease_in_out: "ease-in-out"
          ] do
        assert API.__camera_options__(easing: preset)["easing"] == name
      end
    end

    test "send a cubic Bézier curve as its four control point coordinates" do
      assert API.__camera_options__(easing: {:cubic_bezier, 0.25, 0.1, 0.25, 1})["easing"] ==
               ["cubic-bezier", 0.25, 0.1, 0.25, 1]

      # Progress may overshoot, as in CSS: only the times are bound to 0..1.
      assert API.__camera_options__(easing: {:cubic_bezier, 0, -0.5, 1, 1.5})["easing"] ==
               ["cubic-bezier", 0, -0.5, 1, 1.5]
    end

    test "refuse any other easing with an ArgumentError naming the presets" do
      for easing <- [
            "linear",
            :bounce,
            {:cubic_bezier, 1.5, 0, 0.5, 1},
            {:cubic_bezier, 0, 0, -0.1, 1},
            {:cubic_bezier, 0, 0, 1},
            {:cubic_bezier, "0", 0, 1, 1},
            &Function.identity/1
          ] do
        error = assert_raise ArgumentError, fn -> API.__camera_options__(easing: easing) end

        assert error.message =~ ":linear, :ease_in, :ease_out, :ease_in_out"
        assert error.message =~ inspect(easing)
      end
    end

    test "are checked by fly_to/2, ease_to/2 and jump_to/2 before anything is sent" do
      assert API.fly_to("explorer", center: {0, 0}, easing: :ease_out) == :ok

      for call <- [&API.fly_to/2, &API.ease_to/2, &API.jump_to/2] do
        assert_raise ArgumentError, fn -> call.("explorer", zoom: 3, easing: "linear") end
      end
    end

    test "send roll, elevation, around, min_zoom and freeze_elevation under MapLibre's names" do
      assert API.__camera_options__(
               roll: 10,
               elevation: 120,
               around: {-70.66, 19.45},
               min_zoom: 3,
               freeze_elevation: true
             ) == %{
               "roll" => 10,
               "elevation" => 120,
               "around" => [-70.66, 19.45],
               "minZoom" => 3,
               "freezeElevation" => true
             }
    end

    test "send an :offset given as a tuple as the [x, y] list MapLibre takes" do
      assert API.__camera_options__(offset: {0, -40})["offset"] == [0, -40]
      assert API.__camera_options__(offset: [12, 8])["offset"] == [12, 8]
    end

    test "refuse an :around that is not a coordinate and an :offset that is not a pixel position" do
      assert_raise ArgumentError, ~r/expected a \{lng, lat\} tuple/, fn ->
        API.__camera_options__(around: "Santo Domingo")
      end

      assert_raise ArgumentError, ~r/expected :offset to be an \{x, y\} pixel position/, fn ->
        API.__camera_options__(offset: {0})
      end
    end

    # fitBounds and cameraForBounds read absolutePadding; flyTo, easeTo and
    # jumpTo do not, and their padding replaces the map's already.
    test "refuse an option none of fly_to/2, ease_to/2 and jump_to/2 takes" do
      for option <- [absolute_padding: true, max_zoom: 12, reply: :found, zom: 3] do
        assert_raise ArgumentError, ~r/unknown keys/, fn -> API.__camera_options__([option]) end
      end

      for call <- [&API.fly_to/2, &API.ease_to/2, &API.jump_to/2] do
        assert_raise ArgumentError, ~r/unknown keys \[:zom\]/, fn -> call.("explorer", zom: 3) end
      end
    end
  end

  describe "fit_bounds/3" do
    test "sends the bounds and the options that shape the fit" do
      assert API.__fit_bounds__([-71.0, 19.0, -70.0, 20.0], []) ==
               [[[-71.0, 19.0], [-70.0, 20.0]], %{}]

      assert API.__fit_bounds__({{-71.0, 19.0}, {-70.0, 20.0}},
               padding: %{left: 320},
               absolute_padding: true,
               max_zoom: 12,
               offset: {0, 24},
               bearing: 30,
               pitch: 40,
               roll: 5,
               linear: true
             ) ==
               [
                 [[-71.0, 19.0], [-70.0, 20.0]],
                 %{
                   "padding" => %{left: 320},
                   "absolutePadding" => true,
                   "maxZoom" => 12,
                   "offset" => [0, 24],
                   "bearing" => 30,
                   "pitch" => 40,
                   "roll" => 5,
                   "linear" => true
                 }
               ]
    end

    # MapLibre moves to the fitted camera with flyTo, or easeTo when linear.
    test "sends the options that shape the move, an easing as the browser runtime builds it" do
      [_bounds, options] =
        API.__fit_bounds__([0, 0, 1, 1],
          duration: 800,
          easing: :ease_in_out,
          speed: 1.5,
          curve: 1.2,
          max_duration: 3_000,
          screen_speed: 2,
          min_zoom: 2,
          freeze_elevation: true,
          animate: true,
          essential: true
        )

      assert options == %{
               "duration" => 800,
               "easing" => "ease-in-out",
               "speed" => 1.5,
               "curve" => 1.2,
               "maxDuration" => 3_000,
               "screenSpeed" => 2,
               "minZoom" => 2,
               "freezeElevation" => true,
               "animate" => true,
               "essential" => true
             }
    end

    # The fit decides the centre and the zoom, and flyTo and easeTo ignore an
    # elevation.
    test "refuses the camera the fit decides, and options it does not take" do
      for option <- [center: {0, 0}, zoom: 4, elevation: 100, around: {0, 0}, reply: :found] do
        assert_raise ArgumentError, ~r/unknown keys/, fn ->
          API.__fit_bounds__([0, 0, 1, 1], [option])
        end
      end

      assert_raise ArgumentError, ~r/expected :easing/, fn ->
        API.fit_bounds("explorer", [0, 0, 1, 1], easing: :bounce)
      end

      assert API.fit_bounds("explorer", [0, 0, 1, 1], padding: 40) == :ok
    end
  end

  # What each camera method sends: MapLibre's method and its arguments, as
  # HoloMap.Runtime.call/3 hands them to the browser runtime.
  describe "camera methods" do
    test "pan_by/3 and pan_to/3 send a pixel offset or a coordinate, and the move's options" do
      assert API.__camera__(:pan_by, [{0, -200}, [duration: 300, easing: :ease_out]]) ==
               {"panBy", [[0, -200], %{"duration" => 300, "easing" => "ease-out"}]}

      assert API.__camera__(:pan_to, [{-70.66, 19.45}, [offset: {0, 40}, roll: 5]]) ==
               {"panTo", [[-70.66, 19.45], %{"offset" => [0, 40], "roll" => 5}]}

      assert API.__camera__(:pan_to, [%{lng: -70.66, lat: 19.45}, []]) ==
               {"panTo", [[-70.66, 19.45], %{}]}
    end

    test "zoom_to/3 and rotate_to/3 send the zoom or the bearing, and the move's options" do
      assert API.__camera__(:zoom_to, [12, [around: {-70.66, 19.45}, duration: 500]]) ==
               {"zoomTo", [12, %{"around" => [-70.66, 19.45], "duration" => 500}]}

      assert API.__camera__(:rotate_to, [90, [pitch: 30, freeze_elevation: true]]) ==
               {"rotateTo", [90, %{"pitch" => 30, "freezeElevation" => true}]}
    end

    test "zoom_in/2, zoom_out/2 and the north resets send the animation's options" do
      for {function, method} <- [
            zoom_in: "zoomIn",
            zoom_out: "zoomOut",
            reset_north: "resetNorth",
            reset_north_pitch: "resetNorthPitch",
            snap_to_north: "snapToNorth"
          ] do
        assert API.__camera__(function, [[]]) == {method, [%{}]}

        assert API.__camera__(function, [
                 [
                   duration: 200,
                   easing: :linear,
                   offset: {10, 0},
                   animate: false,
                   essential: true
                 ]
               ]) ==
                 {method,
                  [
                    %{
                      "duration" => 200,
                      "easing" => "linear",
                      "offset" => [10, 0],
                      "animate" => false,
                      "essential" => true
                    }
                  ]}
      end
    end

    test "stop/1 sends no argument" do
      assert API.__camera__(:stop, []) == {"stop", []}
      assert API.stop("explorer") == :ok
    end

    test "fit_screen_coordinates/5 sends two pixel positions, the bearing and the fit's options" do
      assert API.__camera__(:fit_screen_coordinates, [
               {40, 60},
               [400, 300],
               45,
               [padding: 20, linear: true, easing: :ease_in]
             ]) ==
               {"fitScreenCoordinates",
                [
                  [40, 60],
                  [400, 300],
                  45,
                  %{"padding" => 20, "linear" => true, "easing" => "ease-in"}
                ]}
    end

    test "set_padding/2 sends the sides given, under MapLibre's names" do
      assert API.__camera__(:set_padding, [%{left: 320}]) == {"setPadding", [%{"left" => 320}]}

      assert API.__camera__(:set_padding, [[top: 10, bottom: 20, left: 30, right: 40.5]]) ==
               {"setPadding", [%{"top" => 10, "bottom" => 20, "left" => 30, "right" => 40.5}]}
    end

    test "the setters send the one number or boolean they take" do
      assert API.__camera__(:set_roll, [15]) == {"setRoll", [15]}
      assert API.__camera__(:set_center_elevation, [250.5]) == {"setCenterElevation", [250.5]}

      assert API.__camera__(:set_vertical_field_of_view, [30]) ==
               {"setVerticalFieldOfView", [30]}

      assert API.__camera__(:set_center_clamped_to_ground, [false]) ==
               {"setCenterClampedToGround", [false]}
    end

    test "each public wrapper checks its arguments and sends them" do
      assert API.pan_by("explorer", {0, -200}) == :ok
      assert API.pan_to("explorer", {-70.66, 19.45}) == :ok
      assert API.zoom_to("explorer", 12) == :ok
      assert API.zoom_in("explorer") == :ok
      assert API.zoom_out("explorer", duration: 200) == :ok
      assert API.rotate_to("explorer", 90) == :ok
      assert API.reset_north("explorer") == :ok
      assert API.reset_north_pitch("explorer") == :ok
      assert API.snap_to_north("explorer") == :ok
      assert API.fit_screen_coordinates("explorer", {0, 0}, {100, 100}, 0) == :ok
      assert API.set_padding("explorer", %{left: 320}) == :ok
      assert API.set_vertical_field_of_view("explorer", 30) == :ok
      assert API.set_roll("explorer", 15) == :ok
      assert API.set_center_elevation("explorer", 100) == :ok
      assert API.set_center_clamped_to_ground("explorer", false) == :ok

      assert_raise ArgumentError, ~r/expected :easing/, fn ->
        API.zoom_in("explorer", easing: :bounce)
      end
    end

    # Each would override what the method's own argument sets, as MapLibre
    # spreads the options over it, or is one MapLibre's method does not read.
    test "refuse the option a method's argument stands for, and options it does not take" do
      refused = [
        pan_by: [[0, 0], [offset: {1, 1}]],
        pan_by: [[0, 0], [center: {0, 0}]],
        pan_to: [{0, 0}, [center: {1, 1}]],
        zoom_to: [3, [zoom: 4]],
        rotate_to: [90, [bearing: 0]],
        pan_to: [{0, 0}, [elevation: 100]],
        pan_to: [{0, 0}, [speed: 1.2]],
        zoom_in: [[zoom: 4]],
        reset_north: [[bearing: 10]],
        reset_north_pitch: [[around: {0, 0}]],
        fit_screen_coordinates: [{0, 0}, {1, 1}, 0, [bearing: 45]],
        fit_screen_coordinates: [{0, 0}, {1, 1}, 0, [center: {0, 0}]]
      ]

      for {function, args} <- refused do
        assert_raise ArgumentError, ~r/unknown keys/, fn -> API.__camera__(function, args) end
      end
    end

    test "refuse arguments that are not what MapLibre takes" do
      bad = [
        {:pan_by, [{0}, []], ~r/expected the offset to be an \{x, y\} pixel position/},
        {:pan_to, [nil, []], ~r/expected a \{lng, lat\} tuple/},
        {:zoom_to, ["12", []], ~r/expected the zoom to be a number, got: "12"/},
        {:rotate_to, [nil, []], ~r/expected the bearing to be a number, got: nil/},
        {:fit_screen_coordinates, [{0, 0}, nil, 0, []],
         ~r/expected the second corner to be an \{x, y\} pixel position/},
        {:fit_screen_coordinates, [{0, 0}, {1, 1}, "north", []],
         ~r/expected the bearing to be a number/},
        {:set_padding, [20], ~r/expected the padding to be a map/},
        {:set_padding, [%{middle: 20}], ~r/expected the padding's sides to be/},
        {:set_padding, [%{left: "20px"}], ~r/expected the padding's :left to be a number/},
        {:set_roll, [:level], ~r/expected the roll to be a number/},
        {:set_center_elevation, [nil], ~r/expected the elevation to be a number/},
        {:set_vertical_field_of_view, ["wide"], ~r/expected the field of view to be a number/},
        {:set_center_clamped_to_ground, ["no"], ~r/expected true or false, got: "no"/}
      ]

      for {function, args, message} <- bad do
        assert_raise ArgumentError, message, fn -> API.__camera__(function, args) end
      end
    end
  end

  describe "style options" do
    test "ask MapLibre to diff the new style unless diff: false asks for a new one" do
      assert API.__style_options__([]) == %{"diff" => true}
      assert API.__style_options__(diff: true) == %{"diff" => true}
      assert API.__style_options__(diff: false) == %{"diff" => false}
    end

    test "refuse an option set_style/3 does not take, and a diff that is not a boolean" do
      assert_raise ArgumentError, ~r/unknown keys \[:difff\]/, fn ->
        API.__style_options__(difff: false)
      end

      error = assert_raise ArgumentError, fn -> API.__style_options__(diff: "no") end
      assert error.message =~ ~s(expected :diff to be true or false, got: "no")
    end

    test "are checked by set_style/3 before anything is sent" do
      assert API.set_style("explorer", "https://tiles.test/dark.json") == :ok
      assert API.set_style("explorer", %{"version" => 8}, diff: false) == :ok

      assert_raise ArgumentError, fn ->
        API.set_style("explorer", "https://tiles.test/dark.json", diff: nil)
      end
    end
  end

  # What the browser runtime receives, as HoloMap.Runtime.request/2 encodes
  # it: the method, its arguments, the reply handler as HoloMap.Event
  # normalises event props, and the bound on features.
  defp spec(method, args, reply, extra \\ %{}) do
    Map.merge(
      %{
        "method" => method,
        "args" => args,
        "reply" => reply,
        "limit" => 100,
        "geometry" => true
      },
      extra
    )
  end

  @found %{"action" => "found", "target" => "page", "params" => %{}}

  describe "request/4" do
    test "names the reply action the way event props name theirs" do
      assert API.__request__("getZoom", [], reply: :found) == spec("getZoom", [], @found)

      reply = %{action: :found, target: "sidebar", params: %{ref: 3}}

      assert API.__request__("getZoom", [], reply: reply)["reply"] ==
               %{"action" => "found", "target" => "sidebar", "params" => %{"ref" => 3}}

      assert API.__request__("getZoom", [], reply: [action: :found, target: "sidebar"])["reply"] ==
               %{"action" => "found", "target" => "sidebar", "params" => %{}}
    end

    test "asks a source instead of the map when given :source" do
      assert API.__request__("getClusterExpansionZoom", [4011], reply: :found, source: "stops") ==
               spec("getClusterExpansionZoom", [4011], @found, %{"source" => "stops"})
    end

    test "bounds the features of an answer by :limit, and leaves geometry out on request" do
      assert API.__request__("querySourceFeatures", ["parcels"],
               reply: :found,
               limit: 500,
               geometry: false
             ) ==
               spec("querySourceFeatures", ["parcels"], @found, %{
                 "limit" => 500,
                 "geometry" => false
               })
    end

    test "refuses a request without a reply, and options it does not take" do
      error = assert_raise ArgumentError, fn -> API.__request__("getZoom", [], []) end
      assert error.message =~ "expected a :reply"

      assert_raise ArgumentError, ~r/unknown keys \[:replay\]/, fn ->
        API.__request__("getZoom", [], replay: :found)
      end

      for reply <- ["found", 12, %{target: "page"}] do
        assert_raise ArgumentError, fn -> API.__request__("getZoom", [], reply: reply) end
      end
    end

    test "refuses a limit that is not a positive integer, and a geometry that is not a boolean" do
      for limit <- [0, -1, 1.5, :all, nil] do
        error =
          assert_raise ArgumentError, fn ->
            API.__request__("getZoom", [], reply: :found, limit: limit)
          end

        assert error.message =~ "expected :limit to be a positive integer, got: #{inspect(limit)}"
      end

      error =
        assert_raise ArgumentError, fn ->
          API.__request__("getZoom", [], reply: :found, geometry: "no")
        end

      assert error.message =~ ~s(expected :geometry to be true or false, got: "no")
    end

    test "refuses a method that is not a string, arguments that are not a list, and a bad source" do
      assert_raise ArgumentError, ~r/expected the method to be a string/, fn ->
        API.__request__(:getZoom, [], reply: :found)
      end

      assert_raise ArgumentError, ~r/expected the arguments to be a list/, fn ->
        API.__request__("project", {0, 0}, reply: :found)
      end

      assert_raise ArgumentError, ~r/expected :source to be a source id string/, fn ->
        API.__request__("getData", [], reply: :found, source: :stops)
      end
    end

    test "sends nothing JSON cannot carry, such as a tuple, in the arguments or the params" do
      assert API.request("explorer", "areTilesLoaded", [], reply: :found) == :ok

      assert_raise ArgumentError, ~r/HoloMap.JSON cannot encode \{1, 2\}/, fn ->
        API.request("explorer", "project", [{1, 2}], reply: :found)
      end

      assert_raise ArgumentError, ~r/HoloMap.JSON cannot encode/, fn ->
        API.request("explorer", "getZoom", [], reply: %{action: :found, params: %{at: {1, 2}}})
      end
    end
  end

  describe "query_rendered_features/2" do
    test "queries the whole viewport, a point or a box" do
      assert API.__query_rendered_features__(reply: :found) ==
               spec("queryRenderedFeatures", [%{}], @found)

      assert API.__query_rendered_features__(reply: :found, point: {120, 80})["args"] ==
               [[120, 80], %{}]

      assert API.__query_rendered_features__(reply: :found, box: {{0, 0}, {200, 100}})["args"] ==
               [[[0, 0], [200, 100]], %{}]

      assert API.__query_rendered_features__(reply: :found, box: [[0, 0], [200, 100]])["args"] ==
               [[[0, 0], [200, 100]], %{}]
    end

    test "passes the layers, the filter, the limit and the geometry option" do
      filter = ["==", ["get", "zone"], "R1"]

      assert API.__query_rendered_features__(
               reply: :found,
               layers: ["parcels-fill"],
               filter: filter,
               limit: 20,
               geometry: false
             ) ==
               spec(
                 "queryRenderedFeatures",
                 [%{"layers" => ["parcels-fill"], "filter" => filter}],
                 @found,
                 %{"limit" => 20, "geometry" => false}
               )
    end

    test "refuses a point and a box together, a position that is not one, and other options" do
      assert_raise ArgumentError, ~r/:point or :box, not both/, fn ->
        API.__query_rendered_features__(reply: :found, point: {0, 0}, box: {{0, 0}, {1, 1}})
      end

      assert_raise ArgumentError, ~r/expected :point to be an \{x, y\} pixel position/, fn ->
        API.__query_rendered_features__(reply: :found, point: {0, "0"})
      end

      assert_raise ArgumentError,
                   ~r/expected :box to be a pair of \{x, y\} pixel positions/,
                   fn ->
                     API.__query_rendered_features__(reply: :found, box: {0, 0})
                   end

      assert_raise ArgumentError, ~r/expected :layers to be a list of layer ids/, fn ->
        API.__query_rendered_features__(reply: :found, layers: "parcels-fill")
      end

      assert_raise ArgumentError, ~r/unknown keys \[:source\]/, fn ->
        API.__query_rendered_features__(reply: :found, source: "parcels")
      end

      assert API.query_rendered_features("explorer", reply: :found) == :ok
    end
  end

  describe "query_source_features/3" do
    test "queries a source, with a source layer and a filter" do
      assert API.__query_source_features__("parcels", reply: :found) ==
               spec("querySourceFeatures", ["parcels", %{}], @found)

      assert API.__query_source_features__("tiles",
               reply: :found,
               source_layer: "lots",
               filter: ["has", "owner"],
               limit: 10
             ) ==
               spec(
                 "querySourceFeatures",
                 ["tiles", %{"sourceLayer" => "lots", "filter" => ["has", "owner"]}],
                 @found,
                 %{"limit" => 10}
               )

      assert API.query_source_features("explorer", "parcels", reply: :found) == :ok
    end

    test "refuses a source id that is not a string" do
      assert_raise ArgumentError, ~r/expected the source id to be a string/, fn ->
        API.__query_source_features__(:parcels, reply: :found)
      end
    end
  end

  describe "camera math" do
    test "project/3 and query_terrain_elevation/3 send a coordinate, unproject/3 a pixel position" do
      assert API.__project__({-70.7, 19.45}, reply: :found) ==
               spec("project", [[-70.7, 19.45]], @found)

      assert API.__unproject__({400, 200}, reply: :found) ==
               spec("unproject", [[400, 200]], @found)

      assert API.__query_terrain_elevation__(%{lng: 86.92, lat: 27.99}, reply: :found) ==
               spec("queryTerrainElevation", [[86.92, 27.99]], @found)

      assert API.project("explorer", {0, 0}, reply: :found) == :ok
      assert API.unproject("explorer", {0, 0}, reply: :found) == :ok
      assert API.query_terrain_elevation("explorer", {0, 0}, reply: :found) == :ok
    end

    test "refuse a position that is not one, and the feature options" do
      assert_raise ArgumentError, ~r/expected a \{lng, lat\} tuple/, fn ->
        API.__project__(nil, reply: :found)
      end

      assert_raise ArgumentError,
                   ~r/expected the position to be an \{x, y\} pixel position/,
                   fn ->
                     API.__unproject__({400}, reply: :found)
                   end

      assert_raise ArgumentError, ~r/unknown keys \[:limit\]/, fn ->
        API.__query_terrain_elevation__({0, 0}, reply: :found, limit: 3)
      end
    end

    test "camera_for_bounds/3 sends the bounds and the options that shape the fit" do
      assert API.__camera_for_bounds__({{-71.0, 19.0}, {-70.0, 20.0}}, reply: :found) ==
               spec("cameraForBounds", [[[-71.0, 19.0], [-70.0, 20.0]], %{}], @found)

      assert API.__camera_for_bounds__([-71.0, 19.0, -70.0, 20.0],
               reply: :found,
               padding: %{top: 40, bottom: 10},
               offset: {0, 24},
               max_zoom: 12,
               bearing: 30
             )["args"] ==
               [
                 [[-71.0, 19.0], [-70.0, 20.0]],
                 %{
                   "padding" => %{top: 40, bottom: 10},
                   "offset" => [0, 24],
                   "maxZoom" => 12,
                   "bearing" => 30
                 }
               ]

      assert API.camera_for_bounds("explorer", [-71.0, 19.0, -70.0, 20.0], reply: :found) == :ok
    end

    test "camera_for_bounds/3 sends absolute_padding, which makes the padding replace the map's" do
      assert API.__camera_for_bounds__([0, 0, 1, 1],
               reply: :found,
               padding: %{left: 320},
               absolute_padding: true
             )["args"] ==
               [[[0, 0], [1, 1]], %{"padding" => %{left: 320}, "absolutePadding" => true}]
    end

    test "camera_for_bounds/3 refuses missing bounds, and options that move the camera" do
      assert_raise ArgumentError, ~r/expected a \{south_west, north_east\} pair/, fn ->
        API.__camera_for_bounds__(nil, reply: :found)
      end

      assert_raise ArgumentError, ~r/unknown keys \[:duration\]/, fn ->
        API.__camera_for_bounds__([0, 0, 1, 1], reply: :found, duration: 300)
      end
    end
  end

  describe "expand_cluster/4" do
    test "sends the source, the cluster and the options that shape the move" do
      assert API.__expand_cluster__("stops", 4012, []) == ["stops", 4012, %{}]

      assert API.__expand_cluster__("stops", 4012,
               center: {-70.1, 19.2},
               duration: 300,
               easing: :ease_out,
               padding: %{top: 40}
             ) ==
               [
                 "stops",
                 4012,
                 %{
                   "center" => [-70.1, 19.2],
                   "duration" => 300,
                   "easing" => "ease-out",
                   "padding" => %{top: 40}
                 }
               ]

      assert API.expand_cluster("explorer", "stops", 4012) == :ok
      assert API.expand_cluster("explorer", "stops", 4012, center: [-70.1, 19.2]) == :ok
    end

    test "refuses a zoom, which is the cluster's, and options ease_to/2 does not take" do
      for option <- [zoom: 9, speed: 1.2, reply: :found] do
        assert_raise ArgumentError, ~r/unknown keys/, fn ->
          API.__expand_cluster__("stops", 4012, [option])
        end
      end

      assert_raise ArgumentError, ~r/expected :easing/, fn ->
        API.__expand_cluster__("stops", 4012, easing: :bounce)
      end
    end

    test "refuses a source id that is not a string and a cluster id that is not an integer" do
      assert_raise ArgumentError, ~r/expected the source id to be a string/, fn ->
        API.expand_cluster("explorer", :stops, 4012)
      end

      for cluster_id <- ["4012", 4012.0, nil] do
        assert_raise ArgumentError, ~r/expected the cluster id to be an integer/, fn ->
          API.expand_cluster("explorer", "stops", cluster_id)
        end
      end
    end
  end

  describe "download_image/2" do
    test "sends the filename, the format and the quality, under the browser's names" do
      assert API.__download_image__("explorer",
               filename: "parcels.jpg",
               format: "image/jpeg",
               quality: 0.8
             ) ==
               %{"filename" => "parcels.jpg", "format" => "image/jpeg", "quality" => 0.8}
    end

    test "names the file after the map and the format unless told otherwise" do
      assert API.__download_image__("explorer", []) ==
               %{"filename" => "explorer.png", "format" => "image/png"}

      assert API.__download_image__("explorer", format: "image/jpeg")["filename"] ==
               "explorer.jpg"

      assert API.__download_image__("explorer", format: "image/webp")["filename"] ==
               "explorer.webp"

      assert API.download_image("explorer") == :ok
      assert API.download_image("explorer", filename: "view.png") == :ok
    end

    test "refuses an option it does not take, and a value it does not take" do
      bad = [
        {[format: "image/gif"],
         ~r/expected :format to be "image\/png", "image\/jpeg" or "image\/webp"/},
        {[quality: 1.5], ~r/expected :quality to be a number from 0 to 1, got: 1.5/},
        {[quality: "high"], ~r/expected :quality to be a number from 0 to 1/},
        {[filename: ""], ~r/expected :filename to be a file name, got: ""/},
        {[filename: :view], ~r/expected :filename to be a file name/},
        {[max_bytes: 10], ~r/unknown keys \[:max_bytes\]/}
      ]

      for {opts, message} <- bad do
        assert_raise ArgumentError, message, fn -> API.download_image("explorer", opts) end
      end
    end
  end

  describe "export_image/2" do
    test "asks for the image as a data URL, bounded by max_bytes, for the reply" do
      assert API.__export_image__(
               reply: :found,
               format: "image/jpeg",
               quality: 0.8,
               max_bytes: 2_000_000
             ) ==
               spec(
                 "exportImage",
                 [%{"format" => "image/jpeg", "quality" => 0.8, "maxBytes" => 2_000_000}],
                 @found
               )
    end

    test "asks for a PNG of at most a million bytes unless told otherwise" do
      assert API.__export_image__(reply: :found)["args"] ==
               [%{"format" => "image/png", "maxBytes" => 1_000_000}]

      assert API.export_image("explorer", reply: :found) == :ok
    end

    test "refuses a request without a reply, and a value it does not take" do
      bad = [
        {[], ~r/expected a :reply/},
        {[reply: :found, max_bytes: 0], ~r/expected :max_bytes to be a positive integer, got: 0/},
        {[reply: :found, format: "png"], ~r/expected :format to be "image\/png"/},
        {[reply: :found, quality: -0.1], ~r/expected :quality to be a number from 0 to 1/},
        {[reply: :found, filename: "a.png"], ~r/unknown keys \[:filename\]/}
      ]

      for {opts, message} <- bad do
        assert_raise ArgumentError, message, fn -> API.export_image("explorer", opts) end
      end
    end
  end

  describe "update_geojson/3" do
    @point %{type: "Point", coordinates: [-70.1, 19.2]}

    test "sends the source and the diff as MapLibre's updateData takes it" do
      feature = %{type: "Feature", id: 9, properties: %{}, geometry: @point}

      assert API.__update_geojson__("fleet",
               add: [feature],
               update: [
                 %{id: 7, new_geometry: @point},
                 %{
                   id: "bus-2",
                   add_or_update_properties: %{:speed => 12, "heading" => 90},
                   remove_properties: [:delay, "note"]
                 },
                 %{id: 8, remove_all_properties: true}
               ],
               remove: [3, "bus-1"]
             ) ==
               [
                 "fleet",
                 %{
                   "add" => [feature],
                   "update" => [
                     %{"id" => 7, "newGeometry" => @point},
                     %{
                       "id" => "bus-2",
                       "addOrUpdateProperties" => [
                         %{"key" => "heading", "value" => 90},
                         %{"key" => "speed", "value" => 12}
                       ],
                       "removeProperties" => ["delay", "note"]
                     },
                     %{"id" => 8, "removeAllProperties" => true}
                   ],
                   "remove" => [3, "bus-1"]
                 }
               ]

      assert API.__update_geojson__("fleet", remove_all: true, add: [feature]) ==
               ["fleet", %{"removeAll" => true, "add" => [feature]}]

      assert API.__update_geojson__("fleet", []) == ["fleet", %{}]
      assert API.update_geojson("explorer", "fleet", remove: [3]) == :ok
    end

    test "refuses options it does not know, and lists or flags of the wrong kind" do
      assert_raise ArgumentError, ~r/unknown keys \[:replace\]/, fn ->
        API.__update_geojson__("fleet", replace: [])
      end

      assert_raise ArgumentError, ~r/expected the diff to be a keyword list/, fn ->
        API.__update_geojson__("fleet", %{remove: [3]})
      end

      assert_raise ArgumentError, ~r/expected :add to be a list of GeoJSON features/, fn ->
        API.__update_geojson__("fleet", add: [[1, 2]])
      end

      assert_raise ArgumentError, ~r/expected :remove to be a list of feature ids/, fn ->
        API.__update_geojson__("fleet", remove: [3.5])
      end

      assert_raise ArgumentError, ~r/expected :remove_all to be true or false/, fn ->
        API.__update_geojson__("fleet", remove_all: "yes")
      end

      assert_raise ArgumentError, ~r/expected the source id to be a string/, fn ->
        API.update_geojson("explorer", :fleet, remove: [3])
      end
    end

    test "refuses an update without an id, with keys it does not know, or of the wrong kind" do
      for {update, message} <- [
            {%{new_geometry: @point}, ~r/expected each :update to have an :id/},
            {%{id: 1.5}, ~r/expected each :update to have an :id/},
            {%{id: 1, geometry: @point}, ~r/unknown keys \[:geometry\] in an :update/},
            {%{id: 1, new_geometry: [1, 2]}, ~r/expected :new_geometry to be a GeoJSON geometry/},
            {%{id: 1, add_or_update_properties: [a: 1]},
             ~r/expected :add_or_update_properties to be a map/},
            {%{id: 1, remove_properties: "a"},
             ~r/expected :remove_properties to be a list of property names/},
            {%{id: 1, remove_all_properties: 1},
             ~r/expected :remove_all_properties to be true or false/},
            {[id: 1], ~r/expected :update to be a list of maps/}
          ] do
        assert_raise ArgumentError, message, fn ->
          API.__update_geojson__("fleet", update: [update])
        end
      end
    end
  end

  describe "trigger_geolocate/1" do
    # The browser runtime finds the map's geolocate control and triggers it
    # (see test/js/controls.test.mjs).
    test "is a call with no arguments" do
      assert API.trigger_geolocate("explorer") == :ok
    end
  end

  describe "get_cluster_leaves/4" do
    test "asks the source for a page of the cluster's points, as many as :limit" do
      assert API.__get_cluster_leaves__("stops", 4012, reply: :found) ==
               spec("getClusterLeaves", [4012, 100, 0], @found, %{"source" => "stops"})

      assert API.__get_cluster_leaves__("stops", 4012,
               reply: :found,
               limit: 20,
               offset: 40,
               geometry: false
             ) ==
               spec("getClusterLeaves", [4012, 20, 40], @found, %{
                 "source" => "stops",
                 "limit" => 20,
                 "geometry" => false
               })

      assert API.get_cluster_leaves("explorer", "stops", 4012, reply: :found) == :ok
    end

    test "refuses an offset that is not a non-negative integer, and other options" do
      for offset <- [-1, 1.5, "10", nil] do
        error =
          assert_raise ArgumentError, fn ->
            API.__get_cluster_leaves__("stops", 4012, reply: :found, offset: offset)
          end

        assert error.message =~
                 "expected :offset to be a non-negative integer, got: #{inspect(offset)}"
      end

      assert_raise ArgumentError, ~r/unknown keys \[:source\]/, fn ->
        API.__get_cluster_leaves__("stops", 4012, reply: :found, source: "other")
      end

      assert_raise ArgumentError, ~r/expected :limit to be a positive integer/, fn ->
        API.__get_cluster_leaves__("stops", 4012, reply: :found, limit: 0)
      end

      assert_raise ArgumentError, ~r/expected a :reply/, fn ->
        API.__get_cluster_leaves__("stops", 4012, [])
      end
    end

    test "refuses a source id that is not a string and a cluster id that is not an integer" do
      assert_raise ArgumentError, ~r/expected the source id to be a string/, fn ->
        API.__get_cluster_leaves__(:stops, 4012, reply: :found)
      end

      assert_raise ArgumentError, ~r/expected the cluster id to be an integer, got: "4012"/, fn ->
        API.__get_cluster_leaves__("stops", "4012", reply: :found)
      end
    end
  end

  describe "get_cluster_children/4" do
    test "asks the source for the clusters and points the cluster breaks into" do
      assert API.__get_cluster_children__("stops", 4012, reply: :found) ==
               spec("getClusterChildren", [4012], @found, %{"source" => "stops"})

      assert API.__get_cluster_children__("stops", 4012, reply: :found, limit: 5, geometry: false) ==
               spec("getClusterChildren", [4012], @found, %{
                 "source" => "stops",
                 "limit" => 5,
                 "geometry" => false
               })

      assert API.get_cluster_children("explorer", "stops", 4012, reply: :found) == :ok
    end

    test "refuses an offset, a source id that is not a string and a cluster id that is not one" do
      assert_raise ArgumentError, ~r/unknown keys \[:offset\]/, fn ->
        API.__get_cluster_children__("stops", 4012, reply: :found, offset: 10)
      end

      assert_raise ArgumentError, ~r/expected the source id to be a string/, fn ->
        API.__get_cluster_children__(nil, 4012, reply: :found)
      end

      assert_raise ArgumentError, ~r/expected the cluster id to be an integer/, fn ->
        API.__get_cluster_children__("stops", :cluster, reply: :found)
      end
    end
  end

  describe "get_feature_state/3" do
    test "names the feature as set_feature_state/3 does" do
      assert API.__get_feature_state__(%{source: "parcels", id: 12}, reply: :found) ==
               spec("getFeatureState", [%{"source" => "parcels", "id" => 12}], @found)

      assert API.__get_feature_state__(
               [source: "tiles", source_layer: "lots", id: "A-1"],
               reply: :found
             )["args"] ==
               [%{"source" => "tiles", "sourceLayer" => "lots", "id" => "A-1"}]

      assert API.get_feature_state("explorer", %{source: "parcels", id: 12}, reply: :found) ==
               :ok
    end
  end
end
