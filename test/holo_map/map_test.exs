defmodule HoloMap.MapTest do
  use HoloMap.RenderCase, async: true

  describe "container markup" do
    test "derives both element ids from the cid" do
      html = render(HoloMap.Map, cid: "explorer", style: "https://example.com/style.json")

      assert html =~ ~s(id="hm--explorer")
      assert html =~ ~s(id="hm--explorer--defs")
    end

    test "hides the definitions container" do
      # Definition elements are bookkeeping, not content — they must never be
      # visible, and must not affect layout around the canvas.
      html = render(HoloMap.Map, cid: "explorer", style: "s.json")

      assert html =~ ~s(id="hm--explorer--defs" hidden)
    end

    test "applies an inline size by default, because a zero-height map renders blank" do
      html = render(HoloMap.Map, cid: "explorer", style: "s.json")

      assert html =~ ~s(style="height:400px;width:100%")
    end

    test "omits the inline style entirely when both dimensions are nil" do
      html = render(HoloMap.Map, cid: "explorer", style: "s.json", height: nil, width: nil)

      refute html =~ "style=\"height"
    end

    test "passes the wrapper class through" do
      html = render(HoloMap.Map, cid: "explorer", style: "s.json", class: "rounded shadow")

      assert html =~ ~s(class="rounded shadow")
    end
  end

  describe "map specification" do
    test "carries the constructor options MapLibre needs" do
      html =
        render(HoloMap.Map,
          cid: "explorer",
          style: "https://example.com/style.json",
          center: {-70.66, 19.45},
          zoom: 11,
          bearing: 20,
          pitch: 45
        )

      assert spec_for(html, "map") == %{
               "style" => "https://example.com/style.json",
               "center" => [-70.66, 19.45],
               "zoom" => 11,
               "bearing" => 20,
               "pitch" => 45
             }
    end

    test "carries the camera's roll and its centre's elevation" do
      html = render(HoloMap.Map, cid: "m", style: "s.json", roll: 15, elevation: 120)
      spec = spec_for(html, "map")

      assert spec["roll"] == 15
      assert spec["elevation"] == 120
    end

    test "normalises max_bounds from any accepted shape" do
      html =
        render(HoloMap.Map, cid: "m", style: "s.json", max_bounds: [-71.0, 19.0, -70.0, 20.0])

      assert spec_for(html, "map")["maxBounds"] == [[-71.0, 19.0], [-70.0, 20.0]]
    end

    test "maps snake_case props onto MapLibre's camelCase option names" do
      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          min_zoom: 4,
          max_zoom: 18,
          attribution_control: false,
          cooperative_gestures: true,
          local_ideograph_font_family: "sans-serif"
        )

      spec = spec_for(html, "map")

      assert spec["minZoom"] == 4
      assert spec["maxZoom"] == 18
      assert spec["attributionControl"] == false
      assert spec["cooperativeGestures"] == true
      assert spec["localIdeographFontFamily"] == "sans-serif"
    end

    test "keeps false rather than dropping it as unset" do
      # `interactive: false` is the whole point of a static map — losing it to
      # nil-stripping would silently produce an interactive one.
      html = render(HoloMap.Map, cid: "m", style: "s.json", interactive: false)

      assert spec_for(html, "map")["interactive"] == false
    end

    test "omits props that were never set" do
      spec = spec_for(render(HoloMap.Map, cid: "m", style: "s.json"), "map")

      # Without `worker_url` the runtime picks the default worker URL, so that
      # it can carry the version of the MapLibre the page loaded.
      assert Map.keys(spec) == ["style"]
    end

    # The browser runtime lifts a limit whose key leaves the spec, so a limit
    # set back to nil has to leave it the way one never set is left out.
    test "leaves out a limit set to nil, as it does one never set" do
      limits = [max_bounds: nil, min_zoom: nil, max_zoom: nil, min_pitch: nil, max_pitch: nil]
      spec = spec_for(render(HoloMap.Map, [cid: "m", style: "s.json"] ++ limits), "map")

      assert Map.keys(spec) == ["style"]
    end

    test "the worker url can be pointed elsewhere" do
      html = render(HoloMap.Map, cid: "m", style: "s.json", worker_url: "/static/ml-worker.mjs")

      assert spec_for(html, "map")["workerUrl"] == "/static/ml-worker.mjs"
    end

    # MapLibre 5.0.0 moved antialias into canvasContextAttributes, and MapLibre
    # 6 has no top-level antialias option.
    test "sends antialias as one of MapLibre's canvasContextAttributes" do
      spec = spec_for(render(HoloMap.Map, cid: "m", style: "s.json", antialias: ""), "map")

      assert spec["canvasContextAttributes"] == %{"antialias" => true}
      refute Map.has_key?(spec, "antialias")
    end

    test "merges antialias into canvasContextAttributes given through options, which win" do
      options = %{"canvasContextAttributes" => %{"preserveDrawingBuffer" => true}}

      spec =
        spec_for(
          render(HoloMap.Map, cid: "m", style: "s.json", antialias: true, options: options),
          "map"
        )

      assert spec["canvasContextAttributes"] == %{
               "antialias" => true,
               "preserveDrawingBuffer" => true
             }

      options = %{"canvasContextAttributes" => %{"antialias" => false}}

      spec =
        spec_for(
          render(HoloMap.Map, cid: "m", style: "s.json", antialias: true, options: options),
          "map"
        )

      assert spec["canvasContextAttributes"] == %{"antialias" => false}
    end

    test "passes canvasContextAttributes given through options alone as they are" do
      options = %{"canvasContextAttributes" => %{"preserveDrawingBuffer" => true}}
      spec = spec_for(render(HoloMap.Map, cid: "m", style: "s.json", options: options), "map")

      assert spec["canvasContextAttributes"] == %{"preserveDrawingBuffer" => true}
    end

    test "merges the raw options escape hatch last" do
      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          zoom: 5,
          options: %{"maxCanvasSize" => [2048, 2048], "zoom" => 9}
        )

      spec = spec_for(html, "map")

      assert spec["maxCanvasSize"] == [2048, 2048]
      assert spec["zoom"] == 9, "raw options are documented as winning"
    end
  end

  describe "constructor options" do
    test "send each under MapLibre's name, a bare attribute meaning true" do
      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          bounds: [-71.0, 19.0, -70.0, 20.0],
          fit_bounds_options: %{padding: 32, max_zoom: 12, offset: {0, 10}},
          center_clamped_to_ground: false,
          zoom_snap: 0.5,
          rotate_speed: 1.2,
          pitch_speed: -0.8,
          reduce_motion: "",
          roll_enabled: true,
          click_tolerance: 5,
          max_canvas_size: {2048, 1024},
          cancel_pending_tile_requests_while_zooming: false,
          max_tile_cache_zoom_levels: 3,
          anisotropic_filter_pitch: 30,
          zoom_levels_to_overscale: 2,
          terrain_skirt_length: :none,
          cross_source_collisions: false,
          refresh_expired_tiles: "false"
        )

      assert Map.delete(spec_for(html, "map"), "style") == %{
               "bounds" => [[-71.0, 19.0], [-70.0, 20.0]],
               "fitBoundsOptions" => %{"padding" => 32, "maxZoom" => 12, "offset" => [0, 10]},
               "centerClampedToGround" => false,
               "zoomSnap" => 0.5,
               "rotateSpeed" => 1.2,
               "pitchSpeed" => -0.8,
               "reduceMotion" => true,
               "rollEnabled" => true,
               "clickTolerance" => 5,
               "maxCanvasSize" => [2048, 1024],
               "cancelPendingTileRequestsWhileZooming" => false,
               "maxTileCacheZoomLevels" => 3,
               "anisotropicFilterPitch" => 30,
               "zoomLevelsToOverscale" => 2,
               "terrainSkirtLength" => "none",
               "crossSourceCollisions" => false,
               "refreshExpiredTiles" => false
             }
    end

    test "send the debug toggles under MapLibre's property names, a bare attribute meaning true" do
      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          show_tile_boundaries: "",
          show_collision_boxes: true,
          show_overdraw_inspector: false,
          show_padding: "true"
        )

      assert Map.delete(spec_for(html, "map"), "style") == %{
               "showTileBoundaries" => true,
               "showCollisionBoxes" => true,
               "showOverdrawInspector" => false,
               "showPadding" => true
             }
    end

    test "send maplibre_logo and logo_position under MapLibre's names" do
      for position <- HoloMap.Control.positions() do
        html =
          render(HoloMap.Map,
            cid: "m",
            style: "s.json",
            maplibre_logo: "",
            logo_position: position
          )

        spec = spec_for(html, "map")

        assert spec["maplibreLogo"] == true
        assert spec["logoPosition"] == position
      end
    end

    test "raise for a value MapLibre does not take" do
      bad = [
        {:logo_position, "middle",
         ~r/expected logo_position to be "top-left", "top-right", "bottom-left" or "bottom-right"/},
        {:bounds, "Caribbean", ~r/expected a \{south_west, north_east\} pair/},
        {:fit_bounds_options, %{center: {0, 0}}, ~r/unknown keys \[:center\]/},
        {:fit_bounds_options, %{easing: :bounce}, ~r/expected :easing/},
        {:fit_bounds_options, 40, ~r/expected fit_bounds_options to be a map/},
        {:max_canvas_size, {2048}, ~r/expected max_canvas_size to be a \{width, height\} pair/},
        {:terrain_skirt_length, "short",
         ~r/expected terrain_skirt_length to be "auto" or "none"/},
        {:reduce_motion, "sometimes", ~r/expected a boolean/}
      ]

      for {prop, value, message} <- bad do
        assert_raise ArgumentError, message, fn ->
          render(HoloMap.Map, [{:cid, "m"}, {:style, "s.json"}, {prop, value}])
        end
      end
    end
  end

  describe "settings for the whole page" do
    test "send each under MapLibre's name, a bare prewarm meaning true" do
      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          worker_count: 2,
          max_parallel_image_requests: 32,
          trusted_types_policy: "holo-map",
          prewarm: ""
        )

      assert Map.delete(spec_for(html, "map"), "style") == %{
               "workerCount" => 2,
               "maxParallelImageRequests" => 32,
               "trustedTypesPolicy" => "holo-map",
               "prewarm" => true
             }
    end

    test "raise for a value MapLibre does not take" do
      bad = [
        {:worker_count, 0, ~r/expected worker_count to be a positive integer, got: 0/},
        {:worker_count, 1.5, ~r/expected worker_count to be a positive integer/},
        {:max_parallel_image_requests, -1,
         ~r/expected max_parallel_image_requests to be a positive integer, got: -1/},
        {:trusted_types_policy, "holo map",
         ~r/expected trusted_types_policy to be a Trusted Types policy name/},
        {:trusted_types_policy, "", ~r/expected trusted_types_policy to be a Trusted Types/},
        {:prewarm, "sometimes", ~r/expected a boolean/}
      ]

      for {prop, value, message} <- bad do
        assert_raise ArgumentError, message, fn ->
          render(HoloMap.Map, [{:cid, "m"}, {:style, "s.json"}, {prop, value}])
        end
      end
    end
  end

  describe "interaction handlers" do
    @handler_keys ~w(dragRotate dragPan scrollZoom doubleClickZoom boxZoom keyboard
                     touchZoomRotate touchPitch)

    test "keep true and false for each handler, a bare attribute meaning true" do
      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          drag_rotate: "",
          drag_pan: false,
          scroll_zoom: true,
          double_click_zoom: "false",
          box_zoom: false,
          keyboard: true,
          touch_zoom_rotate: false,
          touch_pitch: ""
        )

      assert Map.take(spec_for(html, "map"), @handler_keys) == %{
               "dragRotate" => true,
               "dragPan" => false,
               "scrollZoom" => true,
               "doubleClickZoom" => false,
               "boxZoom" => false,
               "keyboard" => true,
               "touchZoomRotate" => false,
               "touchPitch" => true
             }
    end

    test "send a handler's settings under MapLibre's names" do
      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          drag_rotate: %{around: "pointer"},
          drag_pan: %{linearity: 0.3, deceleration: 2_000, max_speed: 1_000},
          scroll_zoom: %{around: :center, zoom_rate: 0.02, wheel_zoom_rate: 0.005},
          touch_zoom_rotate: %{
            rotation: false,
            around: "center",
            zoom_rate: 0.5,
            zoom_threshold: 0.2
          },
          touch_pitch: %{around: "center"},
          keyboard: %{rotation: false}
        )

      spec = spec_for(html, "map")

      assert spec["dragRotate"] == %{"around" => "pointer"}

      assert spec["dragPan"] == %{
               "linearity" => 0.3,
               "deceleration" => 2_000,
               "maxSpeed" => 1_000
             }

      assert spec["scrollZoom"] == %{
               "around" => "center",
               "zoomRate" => 0.02,
               "wheelZoomRate" => 0.005
             }

      assert spec["touchZoomRotate"] == %{
               "rotation" => false,
               "around" => "center",
               "zoomRate" => 0.5,
               "zoomThreshold" => 0.2
             }

      assert spec["touchPitch"] == %{"around" => "center"}
      assert spec["keyboard"] == %{"rotation" => false}
    end

    test "send drag_rotate's movement about the centre, and an empty map as no settings" do
      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          drag_rotate: %{around: :center, movement: :linear},
          keyboard: %{}
        )

      spec = spec_for(html, "map")

      assert spec["dragRotate"] == %{"around" => "center", "movement" => "linear"}
      assert spec["keyboard"] == %{}
    end

    test "raise for a setting a handler does not take, and a value MapLibre does not" do
      bad = [
        {:drag_rotate, %{around: "left"}, ~r/expected drag_rotate's around to be/},
        {:drag_rotate, %{around: "pointer", movement: "linear"},
         ~r/drag_rotate's movement applies only around the centre/},
        {:drag_rotate, %{movement: "spiral"}, ~r/expected drag_rotate's movement to be/},
        {:keyboard, %{zoom_rate: 1},
         ~r/expected keyboard's settings to be rotation, got: \[:zoom_rate\]/},
        {:keyboard, %{rotation: "no"}, ~r/expected keyboard's rotation to be true or false/},
        {:box_zoom, %{}, ~r/expected box_zoom to be true or false, got: %\{\}/},
        {:double_click_zoom, %{zoom_rate: 1}, ~r/expected double_click_zoom to be true or false/},
        {:scroll_zoom, %{zoom_rate: "fast"}, ~r/expected scroll_zoom's zoom_rate to be a number/},
        {:drag_pan, %{max_speed: nil}, ~r/expected drag_pan's max_speed to be a number/},
        {:touch_pitch, %{around: "pointer", rotation: false},
         ~r/expected touch_pitch's settings/},
        {:drag_rotate, 7, ~r/expected drag_rotate to be true, false or a map of its settings/}
      ]

      for {prop, value, message} <- bad do
        assert_raise ArgumentError, message, fn ->
          render(HoloMap.Map, [{:cid, "m"}, {:style, "s.json"}, {prop, value}])
        end
      end
    end
  end

  describe "global state" do
    # A state name is the application's own word, read back by the
    # `global-state` expression as written, so it is not camelCased.
    test "sends global_state as MapLibre's globalState, each name as written" do
      state = %{"Category" => ["park", "school"], theme: "dark", min_population: 100_000}
      spec = spec_for(render(HoloMap.Map, cid: "m", style: "s.json", global_state: state), "map")

      assert spec["globalState"] == %{
               "theme" => "dark",
               "min_population" => 100_000,
               "Category" => ["park", "school"]
             }
    end

    # The browser runtime sets a name that leaves the map back to the style's
    # default, so nil has to leave it the way a name never set is left out.
    test "leaves out a name set to nil, and a global_state with no name left" do
      state = %{theme: nil, min_population: 5}
      spec = spec_for(render(HoloMap.Map, cid: "m", style: "s.json", global_state: state), "map")

      assert spec["globalState"] == %{"min_population" => 5}

      for state <- [nil, %{}, %{theme: nil}] do
        spec =
          spec_for(render(HoloMap.Map, cid: "m", style: "s.json", global_state: state), "map")

        assert Map.keys(spec) == ["style"]
      end
    end

    test "raises for a global_state that is not a map" do
      assert_raise ArgumentError, ~r/global_state/, fn ->
        render(HoloMap.Map, cid: "m", style: "s.json", global_state: [theme: "dark"])
      end
    end
  end

  describe "projection" do
    test "sends projection as the type of MapLibre's projection, a name or an expression" do
      spec = spec_for(render(HoloMap.Map, cid: "m", style: "s.json", projection: "globe"), "map")

      assert spec["projection"] == "globe"

      step = ["step", ["zoom"], "vertical-perspective", 11, "mercator"]
      spec = spec_for(render(HoloMap.Map, cid: "m", style: "s.json", projection: step), "map")

      assert spec["projection"] == step
    end

    test "raises for a projection that is neither a name nor an expression" do
      for projection <- [:globe, %{type: "globe"}, 3] do
        assert_raise ArgumentError, ~r/projection/, fn ->
          render(HoloMap.Map, cid: "m", style: "s.json", projection: projection)
        end
      end
    end

    test "sends on_projection_transition as MapLibre's projectiontransition" do
      html =
        render(HoloMap.Map, cid: "m", style: "s.json", on_projection_transition: :projected)

      assert events_for(html, "map") == %{
               "projectiontransition" => %{
                 "action" => "projected",
                 "target" => "page",
                 "params" => %{}
               }
             }
    end
  end

  describe "glyphs and font faces" do
    @glyphs "https://fonts.example.com/{fontstack}/{range}.pbf"

    defp map_spec(props) do
      spec_for(render(HoloMap.Map, [cid: "m", style: "s.json"] ++ props), "map")
    end

    test "sends glyphs as the URL it is" do
      assert map_spec(glyphs: @glyphs)["glyphs"] == @glyphs
    end

    test "sends font_faces as MapLibre's font faces, each font name as written" do
      faces = %{
        "Noto Sans Arabic" => "https://fonts.example.com/noto-arabic.woff2",
        noto_sans_khmer: [
          %{url: "https://fonts.example.com/khmer.ttf", unicode_range: ["U+1780-17FF"]},
          %{"url" => "https://fonts.example.com/khmer-2.ttf", "unicode-range" => ["U+19E0-19FF"]}
        ]
      }

      assert map_spec(font_faces: faces)["fontFaces"] == %{
               "Noto Sans Arabic" => "https://fonts.example.com/noto-arabic.woff2",
               "noto_sans_khmer" => [
                 %{
                   "url" => "https://fonts.example.com/khmer.ttf",
                   "unicode-range" => ["U+1780-17FF"]
                 },
                 %{
                   "url" => "https://fonts.example.com/khmer-2.ttf",
                   "unicode-range" => ["U+19E0-19FF"]
                 }
               ]
             }
    end

    # MapLibre's validation takes a URL or a list of faces, not one face.
    test "sends a single font face as a list of one" do
      faces = %{"Unifont" => %{url: "/fonts/unifont.woff2", unicode_range: ["U+0-FFFF"]}}

      assert map_spec(font_faces: faces)["fontFaces"] == %{
               "Unifont" => [%{"url" => "/fonts/unifont.woff2", "unicode-range" => ["U+0-FFFF"]}]
             }
    end

    test "leaves out a font name set to nil, and font_faces with no name left" do
      assert map_spec(font_faces: %{"Unifont" => nil, "Geist" => "/geist.woff2"})["fontFaces"] ==
               %{"Geist" => "/geist.woff2"}

      for props <- [
            [],
            [glyphs: nil, font_faces: nil],
            [font_faces: %{}],
            [font_faces: %{a: nil}]
          ] do
        assert Map.keys(map_spec(props)) == ["style"]
      end
    end

    test "raises for font_faces that are not a map of names to faces" do
      for faces <- [["/geist.woff2"], %{"Geist" => 3}, %{"Geist" => [3]}, %{1 => "/g.woff2"}] do
        assert_raise ArgumentError, ~r/font_faces|font face/, fn ->
          map_spec(font_faces: faces)
        end
      end
    end
  end

  describe "registered functions" do
    defp registered_spec(props) do
      spec_for(render(HoloMap.Map, [cid: "m", style: "s.json"] ++ props), "map")
    end

    test "sends transform_request and missing_image_resolver as the names they are" do
      spec =
        registered_spec(transform_request: "signedRequests", missing_image_resolver: "icons")

      assert spec["transformRequest"] == "signedRequests"
      assert spec["missingImageResolver"] == "icons"
    end

    test "leaves both out when they are not set" do
      spec = registered_spec([])

      refute Map.has_key?(spec, "transformRequest")
      refute Map.has_key?(spec, "missingImageResolver")
    end
  end

  describe "request rules" do
    defp rules_spec(rules) do
      spec_for(render(HoloMap.Map, cid: "m", style: "s.json", request_rules: rules), "map")
    end

    @secret "Bearer secret-token-123"

    test "sends each rule's url_prefix, headers as written, and credentials, in order" do
      rules = [
        %{url_prefix: "https://tiles.example.com/", headers: %{"Authorization" => @secret}},
        %{"url_prefix" => "/tiles/", "credentials" => "include"},
        %{url_prefix: "https://cdn.example.com/", headers: %{x_api_key: "k"}, credentials: nil}
      ]

      assert rules_spec(rules)["requestRules"] == [
               %{
                 "urlPrefix" => "https://tiles.example.com/",
                 "headers" => %{"Authorization" => @secret}
               },
               %{"urlPrefix" => "/tiles/", "credentials" => "include"},
               %{"urlPrefix" => "https://cdn.example.com/", "headers" => %{"x_api_key" => "k"}}
             ]
    end

    test "takes both credentials MapLibre knows, and a rule that adds nothing" do
      rules = [
        %{url_prefix: "https://a.example.com/", credentials: "same-origin"},
        %{url_prefix: "https://b.example.com/", headers: %{}}
      ]

      assert rules_spec(rules)["requestRules"] == [
               %{"urlPrefix" => "https://a.example.com/", "credentials" => "same-origin"},
               %{"urlPrefix" => "https://b.example.com/"}
             ]
    end

    test "leaves out a header set to nil, as an unset prop is" do
      rules = [
        %{
          url_prefix: "https://a.example.com/",
          headers: %{"Authorization" => nil, "X-Key" => "1"}
        },
        %{url_prefix: "https://b.example.com/", headers: %{"Authorization" => nil}}
      ]

      assert rules_spec(rules)["requestRules"] == [
               %{"urlPrefix" => "https://a.example.com/", "headers" => %{"X-Key" => "1"}},
               %{"urlPrefix" => "https://b.example.com/"}
             ]
    end

    test "leaves out request_rules that are not set, or empty" do
      for rules <- [nil, []] do
        assert Map.keys(rules_spec(rules)) == ["style"]
      end
    end

    test "raises for request_rules that are not a list of rules it can send" do
      invalid = [
        %{url_prefix: "https://a.example.com/"},
        [[url_prefix: "https://a.example.com/"]],
        [%{headers: %{"X-Key" => "1"}}],
        [%{url_prefix: ""}],
        [%{url_prefix: :tiles}],
        [%{url_prefix: "https://a.example.com/", header: %{"X-Key" => "1"}}],
        [%{url_prefix: "https://a.example.com/", headers: [{"X-Key", "1"}]}],
        [%{url_prefix: "https://a.example.com/", headers: %{"X-Key" => 1}}],
        [%{url_prefix: "https://a.example.com/", headers: %{"X Key" => "1"}}],
        [%{url_prefix: "https://a.example.com/", headers: %{1 => "1"}}],
        [%{url_prefix: "https://a.example.com/", credentials: "omit"}],
        [%{url_prefix: "https://a.example.com/", credentials: :include}]
      ]

      for rules <- invalid do
        assert_raise ArgumentError, ~r/request_rules|request rule/, fn -> rules_spec(rules) end
      end
    end

    # The rules are rendered into the page, and a token among them should
    # not travel further, into a log or an error page, through the message.
    test "names what is wrong without a rule's values" do
      for rules <- [
            [[url_prefix: "https://a.example.com/", headers: %{"Authorization" => @secret}]],
            [%{url_prefix: "https://a.example.com/", headers: %{"Authorization" => {@secret}}}],
            [%{url_prefix: {@secret}}],
            [%{url_prefix: "https://a.example.com/", credentials: @secret}],
            {:rules, @secret}
          ] do
        error = assert_raise ArgumentError, fn -> rules_spec(rules) end

        refute error.message =~ "secret-token"
      end
    end
  end

  describe "events" do
    test "encodes only the handlers that are set" do
      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          on_move_end: :map_moved,
          on_click: %{action: :map_clicked, target: "sidebar"}
        )

      assert events_for(html, "map") == %{
               "moveend" => %{"action" => "map_moved", "target" => "page", "params" => %{}},
               "click" => %{"action" => "map_clicked", "target" => "sidebar", "params" => %{}}
             }
    end

    test "emits an empty object when no handler is set" do
      assert events_for(render(HoloMap.Map, cid: "m", style: "s.json"), "map") == %{}
    end

    # Each prop and the MapLibre event (MapEventType in src/ui/events.ts) it
    # listens for.
    @new_events [
      on_data: "data",
      on_data_loading: "dataloading",
      on_data_abort: "dataabort",
      on_source_data: "sourcedata",
      on_source_data_loading: "sourcedataloading",
      on_source_data_abort: "sourcedataabort",
      on_style_data: "styledata",
      on_style_image_missing: "styleimagemissing",
      on_webgl_context_lost: "webglcontextlost",
      on_webgl_context_restored: "webglcontextrestored",
      on_cooperative_gesture_prevented: "cooperativegestureprevented",
      on_resize: "resize",
      on_terrain: "terrain",
      on_drag_start: "dragstart",
      on_drag_end: "dragend",
      on_zoom_start: "zoomstart",
      on_rotate_start: "rotatestart",
      on_pitch_start: "pitchstart",
      on_roll_start: "rollstart",
      on_roll_end: "rollend",
      on_box_zoom_start: "boxzoomstart",
      on_box_zoom_end: "boxzoomend",
      on_box_zoom_cancel: "boxzoomcancel",
      on_wheel: "wheel",
      on_mouse_down: "mousedown",
      on_mouse_up: "mouseup",
      on_mouse_over: "mouseover",
      on_mouse_out: "mouseout",
      on_touch_start: "touchstart",
      on_touch_end: "touchend",
      on_touch_move: "touchmove",
      on_touch_cancel: "touchcancel",
      on_move: "move",
      on_zoom: "zoom",
      on_rotate: "rotate",
      on_pitch: "pitch",
      on_roll: "roll",
      on_drag: "drag",
      on_render: "render"
    ]

    test "names each event prop's MapLibre event" do
      props = for {prop, event} <- @new_events, do: {prop, String.to_atom("heard_" <> event)}
      events = events_for(render(HoloMap.Map, [cid: "m", style: "s.json"] ++ props), "map")

      for {_prop, event} <- @new_events do
        assert events[event]["action"] == "heard_" <> event, "#{event} is not encoded"
      end

      assert map_size(events) == length(@new_events)
    end

    # MapLibre fires them on every frame of a move, or of a render.
    test "throttles the per-frame events to 100 ms unless the handler names a limit" do
      per_frame = ~w(move zoom rotate pitch roll drag render)

      props =
        for {prop, event} <- @new_events, event in per_frame, do: {prop, :heard}

      events = events_for(render(HoloMap.Map, [cid: "m", style: "s.json"] ++ props), "map")

      for event <- per_frame do
        assert events[event]["throttle"] == 100, "#{event} is not throttled"
      end

      html =
        render(HoloMap.Map,
          cid: "m",
          style: "s.json",
          on_move: %{action: :moving, throttle: 0},
          on_zoom: %{action: :zooming, debounce: 250},
          on_mouse_move: :pointer,
          on_touch_move: :touch
        )

      events = events_for(html, "map")

      assert events["move"]["throttle"] == 0
      assert events["zoom"]["debounce"] == 250
      refute Map.has_key?(events["zoom"], "throttle")
      refute Map.has_key?(events["mousemove"], "throttle")
      refute Map.has_key?(events["touchmove"], "throttle")
    end
  end

  describe "lifecycle" do
    test "schedules the boot action on mount" do
      # JS interop is a no-op during SSR and inside init, so the map can only
      # be constructed from an action. Losing this chained action would mean a
      # component that renders a container and never becomes a map.
      {component, _server} =
        HoloMap.Map.init(%{cid: "explorer"}, %Hologram.Component{}, %Hologram.Server{})

      assert %Hologram.Component.Action{name: :__holo_map_boot__, params: %{cid: "explorer"}} =
               component.next_action
    end

    # Hologram 0.13 raises Hologram.StateError for a state key the component
    # does not declare, and a component's state is the application's to read.
    # The map needs nothing there: the boot action gets the cid as a param.
    test "keeps no state of its own" do
      {component, _server} =
        HoloMap.Map.init(%{cid: "explorer"}, %Hologram.Component{}, %Hologram.Server{})

      assert component.state == %{}
    end

    # Hologram restores a page from its history snapshot without running its
    # components' init, so the boot action init puts in place never comes on
    # Back or Forward. A script in the markup runs whenever the markup is put
    # in the page: on a first load, on a navigation and on a restore.
    test "renders a script that dispatches the boot action when the markup is put in the page" do
      html = render(HoloMap.Map, cid: "explorer", style: "s.json")

      script =
        ~s|<script>globalThis.Hologram?.dispatchAction?.("__holo_map_boot__", "explorer", {cid: "explorer"});</script>|

      assert html =~ script

      # After the definitions, so the map's own definition is in the page by
      # the time the script runs during a first load.
      [before_script, _after] = String.split(html, script)
      assert before_script =~ ~s(id="hm--explorer--defs")
    end

    test "the boot action boots the map the param names, reading no state" do
      component = %Hologram.Component{state: %{}}

      assert HoloMap.Map.action(:__holo_map_boot__, %{cid: "explorer"}, component) == component
    end

    test "publishes its cid on the context children read from" do
      {component, _server} =
        HoloMap.Map.init(%{cid: "explorer"}, %Hologram.Component{}, %Hologram.Server{})

      assert component.emitted_context[HoloMap.Def.context_key()] == "explorer"
    end

    test "the client-side init does the same" do
      component = HoloMap.Map.init(%{cid: "explorer"}, %Hologram.Component{})

      assert component.state == %{}
      assert component.emitted_context[HoloMap.Def.context_key()] == "explorer"

      assert %Hologram.Component.Action{name: :__holo_map_boot__, params: %{cid: "explorer"}} =
               component.next_action
    end
  end

  # An application can build a cid from text a user wrote. The boot script
  # writes the cid into two JavaScript string literals, which Hologram escapes
  # as the text of a string literal, and the element ids and the definitions'
  # data-hm-map attribute carry it as attribute values. The markup is read
  # with an HTML parser (LazyHTML, which Hologram depends on), as a browser
  # reads it, and the script's text with the grammar of a JavaScript string.
  describe "a cid built from user text" do
    @hostile_cids [
      ~s|a");alert(1);//|,
      ~s|</script><img src=x onerror=alert(1)>|,
      ~s|<!--<script>|,
      "back\\slash\\",
      "quote' back` dollar ${alert(1)}",
      "line\nfeed",
      "carriage\rreturn",
      "line\u2028separator\u2029paragraph",
      "nul\0byte"
    ]

    for cid <- @hostile_cids do
      test "is read back exactly from the boot script, one statement: #{inspect(cid)}" do
        cid = unquote(cid)
        html = LazyHTML.from_fragment(render(HoloMap.Map, cid: cid, style: "s.json"))

        # The wrapper, the container, the definitions, the map definition and
        # the script, and nothing the cid could have added.
        assert html |> LazyHTML.query("*") |> Enum.map(&LazyHTML.tag/1) ==
                 [["div"], ["div"], ["div"], ["div"], ["script"]]

        text = html |> LazyHTML.query("script") |> LazyHTML.text()

        assert parse_boot_call(text) == {:ok, ["__holo_map_boot__", cid, cid]}
      end

      # The HTML parser reads a carriage return in an attribute of the page
      # the server sends as a line feed, and a NUL as U+FFFD, as it reads any
      # attribute value. In a browser, Hologram's first render then sets the
      # attribute to the value the page rendered, which a map whose cid holds
      # a carriage return was seen to boot on.
      test "is read back from the container's, the definitions' and the map definition's attributes: #{inspect(cid)}" do
        cid = unquote(cid)
        html = LazyHTML.from_fragment(render(HoloMap.Map, cid: cid, style: "s.json"))

        in_document =
          cid |> String.replace(["\r\n", "\r"], "\n") |> String.replace(<<0>>, "\ufffd")

        assert html |> LazyHTML.query("[id]") |> LazyHTML.attribute("id") ==
                 ["hm--" <> in_document, "hm--" <> in_document <> "--defs"]

        assert html |> LazyHTML.query("[data-hm-map]") |> LazyHTML.attribute("data-hm-map") ==
                 [in_document]
      end
    end

    # The boot script holds exactly one statement: the call below, its three
    # strings decoded. Anything else, before, between or after, is an error.
    defp parse_boot_call(text) do
      with {:ok, rest} <- expect(text, "globalThis.Hologram?.dispatchAction?.("),
           {:ok, action, rest} <- js_string(rest),
           {:ok, rest} <- expect(rest, ", "),
           {:ok, target, rest} <- js_string(rest),
           {:ok, rest} <- expect(rest, ", {cid: "),
           {:ok, param, rest} <- js_string(rest),
           {:ok, ""} <- expect(rest, "});") do
        {:ok, [action, target, param]}
      end
    end

    defp expect(text, prefix) do
      if String.starts_with?(text, prefix) do
        {:ok, binary_part(text, byte_size(prefix), byte_size(text) - byte_size(prefix))}
      else
        {:error, {:expected, prefix, text}}
      end
    end

    # A double-quoted StringLiteral of ECMA-262: a code point other than the
    # quote, a backslash, LF and CR stands for itself (U+2028 and U+2029 too,
    # since ES2019), and an escape sequence for the code point it names.
    # Returns the decoded string and the text after the closing quote.
    defp js_string(<<?", rest::binary>>), do: js_chars(rest, [])
    defp js_string(text), do: {:error, {:expected_string, text}}

    defp js_chars(<<?", rest::binary>>, acc) do
      {:ok, acc |> Enum.reverse() |> IO.iodata_to_binary(), rest}
    end

    defp js_chars(<<?\\, rest::binary>>, acc) do
      with {:ok, decoded, rest} <- js_escape(rest), do: js_chars(rest, [decoded | acc])
    end

    defp js_chars(<<char, _rest::binary>> = text, _acc) when char in [?\n, ?\r] do
      {:error, {:line_terminator, text}}
    end

    defp js_chars(<<char::utf8, rest::binary>>, acc), do: js_chars(rest, [<<char::utf8>> | acc])
    defp js_chars(text, _acc), do: {:error, {:unterminated, text}}

    @single_escapes %{?b => "\b", ?f => "\f", ?n => "\n", ?r => "\r", ?t => "\t", ?v => "\v"}

    defp js_escape(<<"u{", rest::binary>>) do
      with [digits, rest] <- String.split(rest, "}", parts: 2),
           {:ok, code_point} <- hex(digits, 1..6),
           true <- code_point <= 0x10FFFF and code_point not in 0xD800..0xDFFF do
        {:ok, <<code_point::utf8>>, rest}
      else
        _invalid -> {:error, {:escape, "u{" <> rest}}
      end
    end

    defp js_escape(<<?u, digits::binary-size(4), rest::binary>>) do
      case hex(digits, 4..4) do
        {:ok, code_point} when code_point not in 0xD800..0xDFFF ->
          {:ok, <<code_point::utf8>>, rest}

        _invalid ->
          {:error, {:escape, "u" <> digits}}
      end
    end

    defp js_escape(<<?x, digits::binary-size(2), rest::binary>>) do
      case hex(digits, 2..2) do
        {:ok, code_point} -> {:ok, <<code_point::utf8>>, rest}
        :error -> {:error, {:escape, "x" <> digits}}
      end
    end

    defp js_escape(<<?0, next, _rest::binary>> = text) when next in ?0..?9 do
      {:error, {:legacy_octal_escape, text}}
    end

    defp js_escape(<<?0, rest::binary>>), do: {:ok, <<0>>, rest}

    defp js_escape(<<digit, _rest::binary>> = text) when digit in ?1..?9 do
      {:error, {:legacy_octal_escape, text}}
    end

    # A line continuation stands for nothing.
    defp js_escape(<<"\r\n", rest::binary>>), do: {:ok, "", rest}

    defp js_escape(<<char::utf8, rest::binary>>) when char in [?\n, ?\r, 0x2028, 0x2029] do
      {:ok, "", rest}
    end

    defp js_escape(<<char, rest::binary>>) when is_map_key(@single_escapes, char) do
      {:ok, @single_escapes[char], rest}
    end

    # Any other code point, a quote, a backslash or a dollar sign among them,
    # stands for itself.
    defp js_escape(<<char::utf8, rest::binary>>), do: {:ok, <<char::utf8>>, rest}
    defp js_escape(text), do: {:error, {:escape, text}}

    defp hex(digits, lengths) do
      if String.length(digits) in lengths and digits =~ ~r/\A[0-9a-fA-F]+\z/ do
        {:ok, String.to_integer(digits, 16)}
      else
        :error
      end
    end
  end
end
