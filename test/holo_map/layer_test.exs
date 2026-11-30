defmodule HoloMap.LayerTest do
  use HoloMap.RenderCase, async: true

  alias HoloMap.Layer

  doctest HoloMap.Layer.Base

  describe "specification" do
    test "builds a MapLibre layer object" do
      html =
        render_def(HoloMap.Layer.Fill,
          id: "parcels-fill",
          source: "parcels",
          paint: %{fill_color: "#3b82f6", fill_opacity: 0.4}
        )

      assert spec_for(html, "parcels-fill") == %{
               "type" => "fill",
               "source" => "parcels",
               "paint" => %{"fill-color" => "#3b82f6", "fill-opacity" => 0.4}
             }
    end

    test "dasherizes paint and layout, and keeps string keys verbatim" do
      html =
        render_def(HoloMap.Layer.Line,
          id: "roads",
          source: "basemap",
          paint: %{line_width: 2},
          layout: %{"line-cap" => "round", :line_join => "bevel"}
        )

      spec = spec_for(html, "roads")

      assert spec["paint"] == %{"line-width" => 2}
      assert spec["layout"] == %{"line-cap" => "round", "line-join" => "bevel"}
    end

    test "keeps expressions intact" do
      expression = ["interpolate", ["linear"], ["zoom"], 8, 1, 16, 6]

      html =
        render_def(HoloMap.Layer.Line, id: "roads", source: "s", paint: %{line_width: expression})

      assert spec_for(html, "roads")["paint"]["line-width"] == expression
    end

    test "omits empty paint and layout so MapLibre defaults survive" do
      spec = spec_for(render_def(HoloMap.Layer.Fill, id: "l", source: "s"), "l")

      refute Map.has_key?(spec, "paint")
      refute Map.has_key?(spec, "layout")
    end

    test "maps zoom range and source layer onto specification keys" do
      html =
        render_def(HoloMap.Layer.Fill,
          id: "water",
          source: "basemap",
          source_layer: "water",
          min_zoom: 4,
          max_zoom: 14
        )

      spec = spec_for(html, "water")

      assert spec["source-layer"] == "water"
      assert spec["minzoom"] == 4
      assert spec["maxzoom"] == 14
    end

    test "carries before_id for the reconciler to strip" do
      # `beforeId` is not part of the MapLibre layer object — it is the second
      # argument to addLayer — so it travels in the spec and is destructured out.
      html = render_def(HoloMap.Layer.Fill, id: "l", source: "s", before_id: "labels")

      assert spec_for(html, "l")["beforeId"] == "labels"
    end

    test "carries a filter expression" do
      filter = ["==", ["get", "zone"], "R1"]
      html = render_def(HoloMap.Layer.Fill, id: "l", source: "s", filter: filter)

      assert spec_for(html, "l")["filter"] == filter
    end
  end

  describe "visible prop" do
    test "folds into layout.visibility" do
      html = render_def(HoloMap.Layer.Fill, id: "l", source: "s", visible: false)

      assert spec_for(html, "l")["layout"] == %{"visibility" => "none"}
    end

    test "merges with an existing layout map" do
      html =
        render_def(HoloMap.Layer.Line,
          id: "l",
          source: "s",
          layout: %{line_cap: "round"},
          visible: true
        )

      assert spec_for(html, "l")["layout"] == %{"line-cap" => "round", "visibility" => "visible"}
    end

    test "leaves a hand-written visibility alone when unset" do
      html = render_def(HoloMap.Layer.Fill, id: "l", source: "s", layout: %{visibility: "none"})

      assert spec_for(html, "l")["layout"] == %{"visibility" => "none"}
    end
  end

  describe "type" do
    test "each sugar component locks its own layer type" do
      pairs = [
        {HoloMap.Layer.Fill, "fill"},
        {HoloMap.Layer.Line, "line"},
        {HoloMap.Layer.Circle, "circle"},
        {HoloMap.Layer.Symbol, "symbol"},
        {HoloMap.Layer.Raster, "raster"},
        {HoloMap.Layer.Heatmap, "heatmap"},
        {HoloMap.Layer.Hillshade, "hillshade"},
        {HoloMap.Layer.ColorRelief, "color-relief"},
        {HoloMap.Layer.FillExtrusion, "fill-extrusion"}
      ]

      for {module, type} <- pairs do
        html = render_def(module, id: "l", source: "s")
        assert spec_for(html, "l")["type"] == type, "#{inspect(module)} should be #{type}"
      end
    end

    test "a background draws no source, and takes no source, filter or event props" do
      html =
        render_def(HoloMap.Layer.Background,
          id: "paper",
          paint: %{background_color: "#f8fafc"},
          before_id: "water",
          source: "s",
          source_layer: "sl",
          filter: ["has", "x"],
          on_click: :clicked
        )

      assert spec_for(html, "paper") == %{
               "type" => "background",
               "paint" => %{"background-color" => "#f8fafc"},
               "beforeId" => "water"
             }

      assert events_for(html, "paper") == nil

      props = Enum.map(Layer.Background.__props__(), fn {name, _, _} -> name end)

      for absent <- [:source, :source_layer, :filter, :on_click, :expand_cluster_on_click] do
        refute absent in props, "HoloMap.Layer.Background should have no #{absent} prop"
      end
    end

    test "the generic layer takes its type from the caller" do
      html = render_def(HoloMap.Layer, id: "l", type: "fill", source: "s")

      assert spec_for(html, "l")["type"] == "fill"
    end

    test "a sugar component has no type prop to override" do
      # The type is a literal in the generated template rather than a prop with
      # a `values:` constraint, because Hologram only checks such constraints
      # while rendering. Here there is nothing to check: a `type` attribute is
      # not a declared prop, so it is filtered out and the layer stays a fill.
      refute Enum.any?(Layer.Fill.__props__(), fn {name, _, _} -> name == :type end)

      html = render_def(HoloMap.Layer.Fill, id: "l", source: "s", type: "line")
      assert spec_for(html, "l")["type"] == "fill"
    end
  end

  describe "events" do
    test "encodes the layer event surface" do
      html =
        render_def(HoloMap.Layer.Fill,
          id: "l",
          source: "s",
          on_click: :picked,
          on_mouse_enter: :hovered,
          on_mouse_leave: :unhovered
        )

      events = events_for(html, "l")

      assert Map.keys(events) |> Enum.sort() == ["click", "mouseenter", "mouseleave"]
      assert events["click"]["action"] == "picked"
    end

    test "listens for mouseover, mouseout and touchcancel" do
      html =
        render_def(HoloMap.Layer.Circle,
          id: "l",
          source: "s",
          on_mouse_over: :over,
          on_mouse_out: :out,
          on_touch_cancel: %{action: :cancelled, throttle: 50}
        )

      events = events_for(html, "l")

      assert Map.keys(events) |> Enum.sort() == ["mouseout", "mouseover", "touchcancel"]
      assert events["mouseover"]["action"] == "over"
      assert events["mouseout"]["action"] == "out"

      assert events["touchcancel"] == %{
               "action" => "cancelled",
               "target" => "page",
               "params" => %{},
               "throttle" => 50
             }
    end

    # The runtime expands a clicked cluster itself, with no round trip, so the
    # switch travels with the layer's events and a change to it rebinds them.
    test "asks the runtime to expand a clicked cluster, alongside on_click" do
      html =
        render_def(HoloMap.Layer.Circle, id: "l", source: "s", expand_cluster_on_click: true)

      assert events_for(html, "l") == %{"expand_cluster_on_click" => true}

      html =
        render_def(HoloMap.Layer.Symbol,
          id: "l",
          source: "s",
          on_click: :picked,
          expand_cluster_on_click: true
        )

      events = events_for(html, "l")
      assert Map.keys(events) |> Enum.sort() == ["click", "expand_cluster_on_click"]
      assert events["click"]["action"] == "picked"

      html =
        render_def(HoloMap.Layer,
          id: "l",
          type: "circle",
          source: "s",
          expand_cluster_on_click: true
        )

      assert events_for(html, "l") == %{"expand_cluster_on_click" => true}
    end

    test "takes expand_cluster_on_click as a bare attribute, and leaves it out when off" do
      bare = render_def(HoloMap.Layer.Circle, id: "l", source: "s", expand_cluster_on_click: "")
      assert events_for(bare, "l") == %{"expand_cluster_on_click" => true}

      for off <- [false, "false", nil] do
        html =
          render_def(HoloMap.Layer.Circle, id: "l", source: "s", expand_cluster_on_click: off)

        assert events_for(html, "l") == %{}
      end

      assert_raise ArgumentError, ~r/expected a boolean, got: "yes"/, fn ->
        render_def(HoloMap.Layer.Circle, id: "l", source: "s", expand_cluster_on_click: "yes")
      end
    end
  end

  describe "Custom" do
    doctest HoloMap.Layer.Custom, only: [build: 3]

    test "names its factory, and carries its options as written and its before_id" do
      html =
        render_def(HoloMap.Layer.Custom,
          id: "buildings",
          factory: "buildings3d",
          options: %{"Colour" => "#f97316", height_scale: 1.5, floors: [1, 2]},
          before_id: "labels"
        )

      assert spec_for(html, "buildings") == %{
               "type" => "custom",
               "factory" => "buildings3d",
               "options" => %{"Colour" => "#f97316", "height_scale" => 1.5, "floors" => [1, 2]},
               "beforeId" => "labels"
             }
    end

    test "sends empty options when none are given, and no before_id unless set" do
      spec = spec_for(render_def(HoloMap.Layer.Custom, id: "l", factory: "f"), "l")

      assert spec == %{"type" => "custom", "factory" => "f", "options" => %{}}
    end

    test "raises for a factory that is not a name, and for options that are not a map" do
      assert_raise ArgumentError, ~r/factory.*registered with register\.layer/, fn ->
        render_def(HoloMap.Layer.Custom, id: "l", factory: "")
      end

      assert_raise ArgumentError, ~r/options.*map/, fn ->
        render_def(HoloMap.Layer.Custom, id: "l", factory: "f", options: ["a"])
      end
    end

    test "requires a surrounding map" do
      assert_raise ArgumentError, ~r/rendered outside a <HoloMap.Map>/, fn ->
        render(HoloMap.Layer.Custom, id: "l", factory: "f")
      end
    end
  end

  test "requires a surrounding map, and says so" do
    # Without the guard, Hologram surfaces this as `KeyError: key :map_cid not
    # found` — an internal prop name that tells the caller nothing.
    assert_raise ArgumentError, ~r/rendered outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Layer.Fill, id: "l", source: "s")
    end
  end
end
