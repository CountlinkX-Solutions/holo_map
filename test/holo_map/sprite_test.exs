defmodule HoloMap.SpriteTest do
  use HoloMap.RenderCase, async: true

  test "carries the url" do
    html = render_def(HoloMap.Sprite, id: "brand", url: "https://cdn.example.com/sprites/brand")

    assert spec_for(html, "brand") == %{"url" => "https://cdn.example.com/sprites/brand"}
  end

  test "the definition key is the id the icons are named under" do
    html = render_def(HoloMap.Sprite, id: "brand", url: "/sprites/brand")

    assert html =~ ~s(data-hm="sprite")
    assert html =~ ~s(data-hm-key="brand")
  end

  test "requires an id and a url" do
    assert_raise Hologram.PropError,
                 ~r/component "HoloMap.Sprite" is missing required prop "id"/,
                 fn -> render_def(HoloMap.Sprite, url: "/sprites/brand") end

    assert_raise Hologram.PropError,
                 ~r/component "HoloMap.Sprite" is missing required prop "url"/,
                 fn -> render_def(HoloMap.Sprite, id: "brand") end
  end

  test "requires a surrounding map" do
    assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Sprite, id: "brand", url: "/sprites/brand")
    end
  end
end
