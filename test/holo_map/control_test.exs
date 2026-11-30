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
          {HoloMap.Control.Terrain, [source: "dem"]}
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

  test "both require a surrounding map" do
    assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Control.Globe, [])
    end

    assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Control.Terrain, source: "dem")
    end
  end
end
