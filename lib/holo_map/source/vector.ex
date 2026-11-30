defmodule HoloMap.Source.Vector do
  @moduledoc """
  Vector tiles, from a TileJSON endpoint or an explicit tile URL template.

      <HoloMap.Source.Vector id="basemap" url="https://tiles.example.com/basemap.json" />

      <HoloMap.Source.Vector
        id="parcels"
        tiles={["https://tiles.example.com/parcels/{z}/{x}/{y}.pbf"]}
        min_zoom={8}
        max_zoom={14}
      />

  Layers reading from a vector source **must** set `source_layer`. A vector
  tile carries several named layers and MapLibre has no way to guess which one
  is meant:

      <HoloMap.Layer.Fill id="water" source="basemap" source_layer="water"
                          paint={%{fill_color: "#a5d8ff"}} />

  ## Props

  | Prop | Type | Notes |
  | ---- | ---- | ----- |
  | `id` | string | **Required.** Referenced by layers' `source` prop |
  | `url` | string | TileJSON endpoint. Supply this or `tiles` |
  | `tiles` | list | Tile URL templates containing `{z}`, `{x}`, `{y}` |
  | `min_zoom` / `max_zoom` | number | Zoom range the tiles exist at |
  | `bounds` | list | `[west, south, east, north]` extent of the data |
  | `scheme` | string | `"xyz"` (default) or `"tms"` |
  | `promote_id` | string or map | Property to use as the feature id |
  | `volatile` | boolean | Skip the tile cache |
  | `attribution` | string | Attribution text |
  | `encoding` | string | `"mvt"` (default), Mapbox Vector Tiles, or `"mlt"`, MapLibre Tiles |
  | `sparse` | boolean | Experimental in MapLibre. A missing tile is drawn from a lower zoom. See below |

  ## Encoding and sparse tilesets

  `encoding` says how the tiles are encoded: Mapbox Vector Tiles unless told
  otherwise, or MapLibre Tiles (MLT), a newer columnar encoding MapLibre GL JS
  reads since 5.12.0, with `encoding="mlt"`. The prop wins over an encoding
  the TileJSON at `url` names.

  `sparse` is marked experimental in MapLibre's style specification. It is
  for a tileset that leaves out tiles where a lower zoom already says all
  there is. With it, MapLibre GL JS loads a tile the server answers with a 404
  from the nearest lower zoom that has one, a few zoom levels up at most, and
  cuts it to size, as it does for a tile beyond the tileset's `max_zoom`.
  Without it, such a tile draws nothing. The prop wins over a `sparse` the
  TileJSON names.

  ## Updating the source

  A change to `tiles` or `url` applies in place, with MapLibre's `setTiles`
  and `setUrl`: the source requests its tiles again and the layers on top of
  it stay. Changing any other prop, or taking `tiles` or `url` away, is a
  structural update: the source is torn down and rebuilt, and the layers on
  top of it are detached and re-added around that.
  """

  use HoloMap.Def

  @keys [
    url: "url",
    tiles: "tiles",
    bounds: "bounds",
    scheme: "scheme",
    min_zoom: "minzoom",
    max_zoom: "maxzoom",
    attribution: "attribution",
    promote_id: "promoteId",
    volatile: "volatile",
    encoding: "encoding",
    sparse: "sparse"
  ]

  prop :id, :string, required: true
  prop :url, :string, default: nil
  prop :tiles, :list, default: nil
  prop :bounds, :list, default: nil
  prop :scheme, :string, default: nil
  prop :min_zoom, :any, default: nil
  prop :max_zoom, :any, default: nil
  prop :attribution, :string, default: nil
  prop :promote_id, :any, default: nil
  prop :volatile, :any, default: nil
  prop :encoding, :string, default: nil
  prop :sparse, :any, default: nil

  @impl Hologram.Component
  def template do
    ~HOLO"""
    <div
      data-hm="source"
      data-hm-key={@id}
      data-hm-map={HoloMap.Def.map_cid!(@map_cid)}
      data-hm-spec={HoloMap.Source.build(%{
        url: @url,
        tiles: @tiles,
        bounds: @bounds,
        scheme: @scheme,
        min_zoom: @min_zoom,
        max_zoom: @max_zoom,
        attribution: @attribution,
        promote_id: @promote_id,
        volatile: @volatile,
        encoding: @encoding,
        sparse: @sparse
      }, HoloMap.Source.Vector.__keys__(), "vector", [:volatile, :sparse])}
    ></div>
    """
  end

  @doc false
  def __keys__, do: @keys
end
