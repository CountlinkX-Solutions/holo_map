defmodule HoloMap.OverlayTest.LiteralHtml do
  use Hologram.Component

  @impl Hologram.Component
  def template do
    ~HOLO"""
    <HoloMap.Map cid="test_map" style="https://example.com/style.json">
      <HoloMap.Popup id="markup" lng_lat={{0, 0}} html="<b>hi</b>" />
      <HoloMap.Popup id="references" lng_lat={{0, 0}} html="&lt;b&gt;" />
      <HoloMap.Popup id="expression" lng_lat={{0, 0}} html={"&lt;b&gt;"} />
      <HoloMap.Marker id="pin" lng_lat={{0, 0}} popup_html="<b>pin</b>" />
    </HoloMap.Map>
    """
  end
end

defmodule HoloMap.OverlayTest.InsertedHtml do
  use Hologram.Component

  prop :name, :string

  @impl Hologram.Component
  def template do
    ~HOLO"""
    <HoloMap.Map cid="test_map" style="https://example.com/style.json">
      <HoloMap.Popup id="popup" lng_lat={{0, 0}} html="<b>{@name}</b>" />
      <HoloMap.Marker id="pin" lng_lat={{0, 0}} popup_html="Hi {@name}" />
      <HoloMap.Popup id="slot" lng_lat={{0, 0}}><b>{@name}</b></HoloMap.Popup>
      <HoloMap.Popup id="text" lng_lat={{0, 0}} text="<b>{@name}</b>" />
      <HoloMap.Marker id="text-pin" lng_lat={{0, 0}} popup_text="Hi {@name}" />
    </HoloMap.Map>
    """
  end
end

defmodule HoloMap.OverlayTest do
  use HoloMap.RenderCase, async: true

  describe "Marker" do
    test "normalises the coordinate and carries pin options" do
      html =
        render_def(HoloMap.Marker,
          id: "office",
          lng_lat: {-70.66, 19.45},
          color: "#ef4444",
          scale: 1.2,
          draggable: true
        )

      assert spec_for(html, "office") == %{
               "lngLat" => [-70.66, 19.45],
               "color" => "#ef4444",
               "scale" => 1.2,
               "draggable" => true
             }
    end

    test "maps alignment props onto camelCase" do
      html =
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          pitch_alignment: "map",
          rotation_alignment: "viewport",
          class_name: "pin"
        )

      spec = spec_for(html, "m")

      assert spec["pitchAlignment"] == "map"
      assert spec["rotationAlignment"] == "viewport"
      assert spec["className"] == "pin"
    end

    test "nests popup html and options under a single key" do
      # Passed as an expression. Since Hologram 0.12 a literal attribute reaches
      # the component unescaped as well.
      html =
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          popup_html: {:expr, "<b>Head office</b>"},
          popup_options: %{"offset" => 24}
        )

      assert spec_for(html, "m")["popup"] == %{
               "html" => "<b>Head office</b>",
               "options" => %{"offset" => 24}
             }
    end

    test "converts popup_options from HoloMap.Popup's vocabulary to MapLibre's" do
      html =
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          popup_html: {:expr, "<b>Head office</b>"},
          popup_options: %{
            close_button: false,
            close_on_click: "",
            max_width: "320px",
            class_name: "office",
            offset: 24
          }
        )

      assert spec_for(html, "m")["popup"]["options"] == %{
               "closeButton" => false,
               "closeOnClick" => true,
               "maxWidth" => "320px",
               "className" => "office",
               "offset" => 24
             }
    end

    test "converts popup_options' padding and location_occluded_opacity as HoloMap.Popup does" do
      html =
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          popup_html: {:expr, "Hi"},
          popup_options: %{padding: [top: 8], location_occluded_opacity: "0.3"}
        )

      assert spec_for(html, "m")["popup"]["options"] == %{
               "padding" => %{"top" => 8},
               "locationOccludedOpacity" => "0.3"
             }

      assert_raise ArgumentError, ~r/padding's sides/, fn ->
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          popup_html: {:expr, "Hi"},
          popup_options: %{padding: %{middle: 1}}
        )
      end
    end

    test "passes popup_options string keys, and keys it does not know, through as given" do
      html =
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          popup_html: {:expr, "<b>Head office</b>"},
          popup_options: %{
            "padding" => %{"top" => 40},
            "closeOnMove" => "",
            :focusAfterOpen => false,
            close_button: false
          }
        )

      assert spec_for(html, "m")["popup"]["options"] == %{
               "padding" => %{"top" => 40},
               "closeOnMove" => "",
               "focusAfterOpen" => false,
               "closeButton" => false
             }
    end

    test "drops popup_options whose value is nil, whatever their key" do
      html =
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          popup_html: {:expr, "<b>Head office</b>"},
          popup_options: %{
            "offset" => nil,
            :focusAfterOpen => nil,
            max_width: nil,
            close_button: false
          }
        )

      assert spec_for(html, "m")["popup"]["options"] == %{"closeButton" => false}
    end

    test "nests popup text, for MapLibre's setText, under the same key" do
      html =
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          popup_text: {:expr, "<b>Head office</b>"},
          popup_options: %{"offset" => 24}
        )

      assert spec_for(html, "m")["popup"] == %{
               "text" => "<b>Head office</b>",
               "options" => %{"offset" => 24}
             }
    end

    test "carries both popup_html and popup_text, for the browser runtime to show the text" do
      html =
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          popup_html: {:expr, "<b>Head office</b>"},
          popup_text: {:expr, "Head office"}
        )

      assert spec_for(html, "m")["popup"] == %{
               "html" => "<b>Head office</b>",
               "text" => "Head office",
               "options" => %{}
             }
    end

    test "omits the popup key entirely when no html is given" do
      refute Map.has_key?(
               spec_for(render_def(HoloMap.Marker, id: "m", lng_lat: {0, 0}), "m"),
               "popup"
             )
    end

    test "carries opacity_when_covered, as a number or a string, under MapLibre's name" do
      for value <- [0.3, "0.3"] do
        html = render_def(HoloMap.Marker, id: "m", lng_lat: {0, 0}, opacity_when_covered: value)

        assert spec_for(html, "m") == %{"lngLat" => [0, 0], "opacityWhenCovered" => value}
      end
    end

    test "nests popup_open, a bare attribute meaning true, with the popup it opens" do
      for {value, sent} <- [{true, true}, {"", true}, {false, false}] do
        html =
          render_def(HoloMap.Marker,
            id: "m",
            lng_lat: {0, 0},
            popup_text: {:expr, "Depot"},
            popup_open: value
          )

        assert spec_for(html, "m")["popup"] == %{
                 "text" => "Depot",
                 "options" => %{},
                 "open" => sent
               }
      end

      html = render_def(HoloMap.Marker, id: "m", lng_lat: {0, 0}, popup_text: {:expr, "Depot"})
      refute Map.has_key?(spec_for(html, "m")["popup"], "open")

      # Without a popup there is nothing to open.
      html = render_def(HoloMap.Marker, id: "m", lng_lat: {0, 0}, popup_open: true)
      refute Map.has_key?(spec_for(html, "m"), "popup")
    end

    test "renders a content holder for slot markup" do
      # The reconciler decides between MapLibre's default pin and a custom
      # element by whether this holder has content, so it must always exist.
      html = render_def(HoloMap.Marker, id: "m", lng_lat: {0, 0})

      assert html =~ "data-hm-content"
    end

    test "encodes drag and click handlers" do
      html =
        render_def(HoloMap.Marker,
          id: "m",
          lng_lat: {0, 0},
          on_click: :picked,
          on_drag_end: :moved
        )

      events = events_for(html, "m")

      assert events["click"]["action"] == "picked"
      assert events["dragend"]["action"] == "moved"
    end
  end

  describe "Popup" do
    test "normalises the coordinate and carries options" do
      html =
        render_def(HoloMap.Popup,
          id: "details",
          lng_lat: {-70.66, 19.45},
          close_button: false,
          close_on_click: true,
          max_width: "320px"
        )

      assert spec_for(html, "details") == %{
               "lngLat" => [-70.66, 19.45],
               "closeButton" => false,
               "closeOnClick" => true,
               "maxWidth" => "320px"
             }
    end

    test "carries padding and location_occluded_opacity under MapLibre's names" do
      html =
        render_def(HoloMap.Popup,
          id: "p",
          lng_lat: {0, 0},
          padding: %{top: 8, left: 24},
          location_occluded_opacity: 0.4
        )

      assert spec_for(html, "p") == %{
               "lngLat" => [0, 0],
               "padding" => %{"top" => 8, "left" => 24},
               "locationOccludedOpacity" => 0.4
             }
    end

    test "takes padding as a keyword list, and raises for a side or an inset MapLibre does not take" do
      html = render_def(HoloMap.Popup, id: "p", lng_lat: {0, 0}, padding: [bottom: 12])

      assert spec_for(html, "p")["padding"] == %{"bottom" => 12}

      assert_raise ArgumentError, ~r/padding's sides to be :top, :bottom, :left and :right/, fn ->
        render_def(HoloMap.Popup, id: "p", lng_lat: {0, 0}, padding: %{middle: 4})
      end

      assert_raise ArgumentError, ~r/the padding's :top/, fn ->
        render_def(HoloMap.Popup, id: "p", lng_lat: {0, 0}, padding: %{top: "8px"})
      end

      assert_raise ArgumentError,
                   ~r/padding to be a map of :top, :bottom, :left and :right/,
                   fn ->
                     render_def(HoloMap.Popup, id: "p", lng_lat: {0, 0}, padding: 8)
                   end
    end

    test "track_pointer, a bare attribute meaning true, makes lng_lat optional" do
      for value <- [true, ""] do
        html = render_def(HoloMap.Popup, id: "hover", track_pointer: value, html: {:expr, "Hi"})

        assert spec_for(html, "hover") == %{"trackPointer" => true, "html" => "Hi"}
      end

      # A coordinate given as well travels with it, for the popup to go back
      # to when track_pointer turns off.
      html = render_def(HoloMap.Popup, id: "hover", track_pointer: true, lng_lat: {1, 2})
      assert spec_for(html, "hover") == %{"trackPointer" => true, "lngLat" => [1, 2]}
    end

    test "raises for a popup with neither lng_lat nor track_pointer" do
      for props <- [[id: "lost"], [id: "lost", track_pointer: false]] do
        assert_raise ArgumentError, ~r/HoloMap.Popup "lost" needs a lng_lat/, fn ->
          render_def(HoloMap.Popup, props)
        end
      end
    end

    test "accepts html instead of slot content" do
      html = render_def(HoloMap.Popup, id: "p", lng_lat: {0, 0}, html: {:expr, "<b>hi</b>"})

      assert spec_for(html, "p")["html"] == "<b>hi</b>"
    end

    test "accepts text, for MapLibre's setText, instead of html or slot content" do
      html = render_def(HoloMap.Popup, id: "p", lng_lat: {0, 0}, text: {:expr, "<b>hi</b>"})

      assert spec_for(html, "p") == %{"lngLat" => [0, 0], "text" => "<b>hi</b>"}
    end

    test "a literal HTML attribute arrives as markup, with character references decoded" do
      # Documented in HoloMap.Popup, HoloMap.Marker and the Limitations guide.
      # This goes through a real template rather than render_def, because the
      # decoding happens in Hologram's template parser, before any renderer
      # sees the value. Pinned here so the docs cannot drift from the behaviour.
      html = render(HoloMap.OverlayTest.LiteralHtml, [])

      assert spec_for(html, "markup")["html"] == "<b>hi</b>"
      assert spec_for(html, "references")["html"] == "<b>"
      assert spec_for(html, "pin")["popup"]["html"] == "<b>pin</b>"
    end

    test "an expression arrives as it is, so an escaped string stays escaped" do
      html = render(HoloMap.OverlayTest.LiteralHtml, [])

      assert spec_for(html, "expression")["html"] == "&lt;b&gt;"
    end

    test "a value inserted into a literal HTML attribute arrives unescaped" do
      # Hologram 0.12 joins the literal text and the inserted value raw, so the
      # markup reaches MapLibre's setHTML. The docs tell applications to escape
      # untrusted values first. Slot content is printed as text instead.
      name = "<img src=x onerror=alert(1)>"
      html = render(HoloMap.OverlayTest.InsertedHtml, name: {:expr, name})

      assert spec_for(html, "popup")["html"] == "<b>#{name}</b>"
      assert spec_for(html, "pin")["popup"]["html"] == "Hi #{name}"

      # The same joined string reaches setText, which shows it as text.
      assert spec_for(html, "text")["text"] == "<b>#{name}</b>"
      assert spec_for(html, "text-pin")["popup"]["text"] == "Hi #{name}"

      assert html =~
               ~r/data-hm-key="slot"[^>]*><div data-hm-content><b>&lt;img src=x onerror=alert\(1\)&gt;<\/b>/
    end
  end

  test "overlays require a surrounding map" do
    assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Marker, id: "m", lng_lat: {0, 0})
    end

    assert_raise ArgumentError, ~r/outside a <HoloMap.Map>/, fn ->
      render(HoloMap.Popup, id: "p", lng_lat: {0, 0})
    end
  end
end

defmodule HoloMap.PopupEventTest do
  use HoloMap.RenderCase, async: true

  test "close and open handlers are encoded" do
    html =
      render_def(HoloMap.Popup,
        id: "p",
        lng_lat: {0, 0},
        on_close: :selection_cleared,
        on_open: :popup_shown
      )

    events = events_for(html, "p")

    assert events["close"]["action"] == "selection_cleared"
    assert events["open"]["action"] == "popup_shown"
  end

  test "no handler means no listener" do
    assert events_for(render_def(HoloMap.Popup, id: "p", lng_lat: {0, 0}), "p") == %{}
  end
end
