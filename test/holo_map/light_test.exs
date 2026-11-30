defmodule HoloMap.LightTest do
  use HoloMap.RenderCase, async: true

  test "carries the four light properties" do
    html =
      render_def(HoloMap.Light,
        anchor: "viewport",
        color: "#ffffff",
        intensity: 0.4,
        position: [1.15, 210, 30]
      )

    assert spec_for(html, "light") == %{
             "anchor" => "viewport",
             "color" => "#ffffff",
             "intensity" => 0.4,
             "position" => [1.15, 210, 30]
           }
  end

  test "omits the properties it does not set, and takes expressions" do
    intensity = ["interpolate", ["linear"], ["zoom"], 12, 0.2, 16, 0.6]

    assert spec_for(render_def(HoloMap.Light, intensity: intensity), "light") == %{
             "intensity" => intensity
           }
  end

  test "is the map's one light" do
    html = render_def(HoloMap.Light, color: "#fef3c7")

    assert html =~ ~s(data-hm="light")
    assert html =~ ~s(data-hm-key="light")
  end

  test "requires a surrounding map" do
    assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Light, intensity: 0.4)
    end
  end
end
