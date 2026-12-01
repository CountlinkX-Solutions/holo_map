defmodule HoloMap.ControlTest do
  use HoloMap.RenderCase, async: true

  test "navigation carries its toggles" do
    html =
      render_def(HoloMap.Control.Navigation,
        position: "top-left",
        show_compass: false,
        visualize_pitch: true
      )

    assert spec_for(html, "control:navigation:top-left") == %{
             "control" => "navigation",
             "position" => "top-left",
             "showCompass" => false,
             "visualizePitch" => true
           }
  end

  test "navigation carries visualize_roll, a bare attribute meaning true" do
    for {value, sent} <- [{"", true}, {false, false}] do
      html = render_def(HoloMap.Control.Navigation, visualize_roll: value)

      assert spec_for(html, "control:navigation:top-right")["visualizeRoll"] == sent
    end
  end

  test "fullscreen carries the id of the element to make fullscreen, and pseudo" do
    html = render_def(HoloMap.Control.Fullscreen, container: "dashboard", pseudo: "")

    assert spec_for(html, "control:fullscreen:top-right") == %{
             "control" => "fullscreen",
             "position" => "top-right",
             "container" => "dashboard",
             "pseudo" => true
           }
  end

  test "controls default to the top-right corner" do
    html = render_def(HoloMap.Control.Fullscreen, [])

    assert spec_for(html, "control:fullscreen:top-right") == %{
             "control" => "fullscreen",
             "position" => "top-right"
           }
  end

  test "the key includes the position, so moving a control replaces it" do
    # MapLibre cannot move a control between corners, so position is part of
    # identity: a change there has to become a remove plus an add.
    html = render_def(HoloMap.Control.Scale, position: "bottom-left", unit: "metric")

    assert spec_for(html, "control:scale:bottom-left")["unit"] == "metric"
    assert spec_for(html, "control:scale:top-right") == nil
  end

  test "geolocate maps its nested option maps" do
    html =
      render_def(HoloMap.Control.Geolocate,
        track_user_location: true,
        position_options: %{"enableHighAccuracy" => true},
        fit_bounds_options: %{"maxZoom" => 16}
      )

    spec = spec_for(html, "control:geolocate:top-right")

    assert spec["trackUserLocation"] == true
    assert spec["positionOptions"] == %{"enableHighAccuracy" => true}
    assert spec["fitBoundsOptions"] == %{"maxZoom" => 16}
    refute Map.has_key?(spec, "deprecated")
  end

  # MapLibre GL JS 6 has no showUserHeading option. The prop is still accepted
  # and named in `deprecated`, which the browser runtime warns about instead of
  # handing it to MapLibre.
  test "geolocate no longer sends show_user_heading and marks it deprecated" do
    for value <- [true, "", false] do
      html =
        render_def(HoloMap.Control.Geolocate, track_user_location: true, show_user_heading: value)

      spec = spec_for(html, "control:geolocate:top-right")

      refute Map.has_key?(spec, "showUserHeading")
      assert spec["deprecated"] == ["show_user_heading"]
      assert spec["trackUserLocation"] == true
    end
  end

  test "geolocate carries zoom_to_user_accuracy, a bare attribute meaning true" do
    for {value, sent} <- [{true, true}, {"", true}, {false, false}] do
      html = render_def(HoloMap.Control.Geolocate, zoom_to_user_accuracy: value)

      assert spec_for(html, "control:geolocate:top-right")["zoomToUserAccuracy"] == sent
    end

    spec = spec_for(render_def(HoloMap.Control.Geolocate, []), "control:geolocate:top-right")
    refute Map.has_key?(spec, "zoomToUserAccuracy")
  end

  # The events go in data-hm-events, apart from the spec, so a change to a
  # handler alone rebinds the listeners without rebuilding the control.
  test "geolocate names each of its MapLibre events after its handler prop" do
    html =
      render_def(HoloMap.Control.Geolocate,
        on_geolocate: :located,
        on_error: :failed,
        on_out_of_max_bounds: :outside,
        on_track_start: :tracking,
        on_track_end: :stopped,
        on_user_location_focus: :focused,
        on_user_location_lost_focus: %{action: :unfocused, target: "sidebar"}
      )

    events = events_for(html, "control:geolocate:top-right")

    assert events["geolocate"] == %{"action" => "located", "target" => "page", "params" => %{}}
    assert events["error"]["action"] == "failed"
    assert events["outofmaxbounds"]["action"] == "outside"
    assert events["trackuserlocationstart"]["action"] == "tracking"
    assert events["trackuserlocationend"]["action"] == "stopped"
    assert events["userlocationfocus"]["action"] == "focused"

    assert events["userlocationlostfocus"] == %{
             "action" => "unfocused",
             "target" => "sidebar",
             "params" => %{}
           }

    assert map_size(events) == 7
    refute Map.has_key?(spec_for(html, "control:geolocate:top-right"), "geolocate")
  end

  test "fullscreen reports entering and leaving as fullscreenstart and fullscreenend" do
    html = render_def(HoloMap.Control.Fullscreen, on_enter: :entered, on_exit: :left)

    assert events_for(html, "control:fullscreen:top-right") == %{
             "fullscreenstart" => %{"action" => "entered", "target" => "page", "params" => %{}},
             "fullscreenend" => %{"action" => "left", "target" => "page", "params" => %{}}
           }
  end

  test "a control without handlers renders no events" do
    for {control, key} <- [
          {HoloMap.Control.Geolocate, "control:geolocate:top-right"},
          {HoloMap.Control.Fullscreen, "control:fullscreen:top-right"}
        ] do
      assert events_for(render_def(control, []), key) == %{}
    end
  end

  test "attribution carries compact and custom credits" do
    html =
      render_def(HoloMap.Control.Attribution,
        compact: true,
        custom_attribution: "© Example"
      )

    spec = spec_for(html, "control:attribution:top-right")

    assert spec["compact"] == true
    assert spec["customAttribution"] == "© Example"
  end

  test "every control rejects a position outside positions/0 by name" do
    # MapLibre would otherwise throw from inside addControl, naming neither the
    # control nor the prop that was wrong. Hologram checks the prop's `values:`
    # as it renders, before the template runs, so each control has to declare
    # them, and declare all four corners.
    for {control, props} <- [
          {HoloMap.Control.Navigation, []},
          {HoloMap.Control.Scale, []},
          {HoloMap.Control.Geolocate, []},
          {HoloMap.Control.Fullscreen, []},
          {HoloMap.Control.Attribution, []},
          {HoloMap.Control.Globe, []},
          {HoloMap.Control.Terrain, [source: "dem"]},
          {HoloMap.Control.Logo, []}
        ] do
      {:position, :string, opts} = List.keyfind(control.__props__(), :position, 0)
      assert opts[:values] == HoloMap.Control.positions(), "#{inspect(control)} values:"

      message =
        ~r/prop "position" of component "#{Regex.escape(inspect(control))}" must be one of .*, got: "middle"/

      assert_raise Hologram.PropError, message, fn ->
        render_def(control, [{:position, "middle"} | props])
      end
    end
  end

  test "build/5 rejects a position outside positions/0 by name" do
    # The guard every control goes through, for a position that got past a
    # control's `values:` declaration.
    assert_raise ArgumentError, ~r/invalid position "middle" for the navigation control/, fn ->
      HoloMap.Control.build(%{}, [], "navigation", "middle")
    end
  end

  test "controls require a surrounding map" do
    assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Control.Navigation, [])
    end
  end
end

defmodule HoloMap.NewControlTest do
  use HoloMap.RenderCase, async: true

  describe "Logo" do
    # MapLibre's LogoControl names the bottom-left corner as its own
    # (getDefaultPosition), and so does the map's logoPosition.
    test "defaults to MapLibre's bottom-left corner, with no options" do
      html = render_def(HoloMap.Control.Logo, [])

      assert spec_for(html, "control:logo:bottom-left") == %{
               "control" => "logo",
               "position" => "bottom-left"
             }
    end

    test "carries compact, true or false, a bare attribute meaning true" do
      for {value, sent} <- [{"", true}, {true, true}, {false, false}] do
        html = render_def(HoloMap.Control.Logo, position: "top-left", compact: value)

        assert spec_for(html, "control:logo:top-left")["compact"] == sent
      end
    end

    test "requires a surrounding map" do
      assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
        render(HoloMap.Control.Logo, [])
      end
    end
  end

  describe "Globe" do
    test "carries no options beyond its position" do
      html = render_def(HoloMap.Control.Globe, position: "bottom-left")

      assert spec_for(html, "control:globe:bottom-left") == %{
               "control" => "globe",
               "position" => "bottom-left"
             }
    end

    test "defaults to the top-right corner" do
      html = render_def(HoloMap.Control.Globe, [])

      assert spec_for(html, "control:globe:top-right")["control"] == "globe"
    end
  end

  describe "Terrain" do
    test "carries the DEM source and exaggeration" do
      html = render_def(HoloMap.Control.Terrain, source: "dem", exaggeration: 1.5)

      assert spec_for(html, "control:terrain:top-right") == %{
               "control" => "terrain",
               "position" => "top-right",
               "source" => "dem",
               "exaggeration" => 1.5
             }
    end

    test "omits exaggeration when unset" do
      spec =
        spec_for(render_def(HoloMap.Control.Terrain, source: "dem"), "control:terrain:top-right")

      refute Map.has_key?(spec, "exaggeration")
    end

    test "requires a source, since MapLibre's constructor does" do
      # Hologram's compiler rejects a missing `required:` prop at a literal call
      # site in a template with Hologram.CompileError. Reached any other way (a
      # spread, a dynamic tag, a programmatic render like this one), the
      # renderer raises Hologram.PropError as it renders.
      assert_raise Hologram.PropError,
                   ~r/component "HoloMap.Control.Terrain" is missing required prop "source"/,
                   fn -> render_def(HoloMap.Control.Terrain, []) end
    end
  end

  describe "Custom" do
    test "names its factory and carries its options as written" do
      html =
        render_def(HoloMap.Control.Custom,
          factory: "legend",
          position: "bottom-left",
          options: %{"Sort-By" => "name", title: "Zones", show_counts: true}
        )

      assert spec_for(html, "control:custom:legend:bottom-left") == %{
               "control" => "custom",
               "position" => "bottom-left",
               "factory" => "legend",
               "id" => "legend",
               "options" => %{"title" => "Zones", "show_counts" => true, "Sort-By" => "name"}
             }
    end

    test "is keyed by its id, which tells two controls of one factory apart in a corner" do
      html = render_def(HoloMap.Control.Custom, factory: "legend", id: "zones")

      spec = spec_for(html, "control:custom:zones:top-right")

      assert spec["id"] == "zones"
      assert spec["factory"] == "legend"
      assert spec_for(html, "control:custom:legend:top-right") == nil
    end

    test "sends empty options when none are given" do
      html = render_def(HoloMap.Control.Custom, factory: "legend")

      assert spec_for(html, "control:custom:legend:top-right")["options"] == %{}
    end

    test "raises for a factory that is not a name, and for options that are not a map" do
      assert_raise ArgumentError, ~r/factory.*registered with register\.control/, fn ->
        render_def(HoloMap.Control.Custom, factory: "")
      end

      assert_raise ArgumentError, ~r/options.*map/, fn ->
        render_def(HoloMap.Control.Custom, factory: "legend", options: [title: "Zones"])
      end
    end

    test "requires a surrounding map" do
      assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
        render(HoloMap.Control.Custom, factory: "legend")
      end
    end
  end

  test "both require a surrounding map" do
    assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Control.Globe, [])
    end

    assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Control.Terrain, source: "dem")
    end
  end
end
