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
end
