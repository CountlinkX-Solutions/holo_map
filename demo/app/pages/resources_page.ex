defmodule Demo.ResourcesPage do
  use Hologram.Page

  route "/resources"
  layout Demo.MainLayout, page_title: "Sprites and fonts - HoloMap", active: :resources

  state :style, :map
  state :sprite, :boolean
  state :glyphs, :string
  state :font_faces, :map
  state :landmarks, :map

  # OpenFreeMap's keyless glyph server, which carries the Noto Sans the labels
  # name. The page's own style has no glyphs, so without these MapLibre draws
  # the labels with the device's fonts.
  @glyphs "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf"

  # The font file the demo serves for its own text, named after the font the
  # labels ask for, so it draws them in place of the glyph server's.
  @font_faces %{"Noto Sans Regular" => "/assets/fonts/geist.woff2"}

  def init(_params, component, _server) do
    put_state(component,
      style: base_style(),
      sprite: true,
      glyphs: nil,
      font_faces: nil,
      landmarks: landmarks()
    )
  end

  def template do
    ~HOLO"""
    <h1>Sprites and fonts</h1>
    <p>
      The icons come from a sprite this demo serves itself, three icons in one image with the
      JSON file that names them, added next to the style's own with
      <code>HoloMap.Sprite id="demo"</code>. The symbol layer names them with the sprite's id in
      front, <code>"demo:pin"</code>, <code>"demo:square"</code> and
      <code>"demo:triangle"</code>. Taking the component away takes the sprite off the map, and
      the icons with it.
    </p>
    <p>
      The style has no glyphs of its own, so MapLibre draws the labels with the fonts on your
      device. The <code>glyphs</code> prop points the map at OpenFreeMap's glyph server instead,
      and <code>font_faces</code> draws the labels with a font file the demo serves, named after
      the font the labels ask for. Set back to <code>nil</code>, each goes back to the style's
      own, which here is none.
    </p>

    <div class="controls">
      <button $click={:toggle_sprite}>{Demo.ResourcesPage.sprite_label(@sprite)}</button>
      <button $click={:set_glyphs, glyphs: "server"}>OpenFreeMap glyphs</button>
      <button $click={:set_glyphs, glyphs: "device"}>Device fonts</button>
      <button $click={:toggle_font_faces}>{Demo.ResourcesPage.font_faces_label(@font_faces)}</button>
      <span>{Demo.ResourcesPage.status(@sprite, @glyphs, @font_faces)}</span>
    </div>

    <HoloMap.Map
      cid="resources"
      style={@style}
      center={{-70.2, 18.9}}
      zoom={7.2}
      glyphs={@glyphs}
      font_faces={@font_faces}
      height="480px"
      class="map"
    >
      {%if @sprite}
        <HoloMap.Sprite id="demo" url="/assets/sprites/demo" />
      {/if}

      <HoloMap.Source.GeoJSON id="landmarks" data={@landmarks} />

      <HoloMap.Layer.Symbol
        id="landmarks"
        source="landmarks"
        layout={%{
          icon_image: ["concat", "demo:", ["get", "icon"]],
          icon_allow_overlap: true,
          text_field: ["get", "name"],
          text_font: ["Noto Sans Regular"],
          text_size: 14,
          text_offset: [0, 1.1],
          text_anchor: "top",
          text_allow_overlap: true
        }}
        paint={%{text_color: "#1f2937", text_halo_color: "#ffffff", text_halo_width: 1.5}}
      />

      <HoloMap.Control.Navigation position="top-right" />
    </HoloMap.Map>
    """
  end

  def action(:toggle_sprite, _params, component) do
    put_state(component, :sprite, !component.state.sprite)
  end

  def action(:set_glyphs, %{glyphs: "server"}, component) do
    put_state(component, :glyphs, @glyphs)
  end

  def action(:set_glyphs, _params, component) do
    put_state(component, :glyphs, nil)
  end

  def action(:toggle_font_faces, _params, component) do
    font_faces = if component.state.font_faces, do: nil, else: @font_faces
    put_state(component, :font_faces, font_faces)
  end

  @doc false
  def sprite_label(true), do: "Remove the sprite"
  def sprite_label(false), do: "Add the sprite"

  @doc false
  def font_faces_label(nil), do: "Add the font face"
  def font_faces_label(_font_faces), do: "Remove the font face"

  @doc false
  def status(sprite, glyphs, font_faces) do
    sprite = if sprite, do: "sprite added", else: "no sprite"
    glyphs = if glyphs, do: "OpenFreeMap glyphs", else: "device fonts"
    font_faces = if font_faces, do: "Geist font face", else: "no font face"

    sprite <> " · " <> glyphs <> " · " <> font_faces
  end

  # A plain background, with no sprite and no glyphs of its own.
  defp base_style do
    %{
      "version" => 8,
      "sources" => %{},
      "layers" => [
        %{
          "id" => "background",
          "type" => "background",
          "paint" => %{"background-color" => "#e0f2fe"}
        }
      ]
    }
  end

  defp landmarks do
    %{
      "type" => "FeatureCollection",
      "features" => [
        landmark("Santo Domingo", "pin", [-69.93, 18.48]),
        landmark("Santiago", "square", [-70.69, 19.45]),
        landmark("Pico Duarte", "triangle", [-70.99, 19.03]),
        landmark("Punta Cana", "pin", [-68.37, 18.58])
      ]
    }
  end

  defp landmark(name, icon, coordinates) do
    %{
      "type" => "Feature",
      "properties" => %{"name" => name, "icon" => icon},
      "geometry" => %{"type" => "Point", "coordinates" => coordinates}
    }
  end
end
