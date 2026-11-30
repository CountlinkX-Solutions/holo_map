defmodule Demo.Data do
  @moduledoc """
  Writes the data files the PMTiles page loads from the demo itself, so it
  depends on no one else's server: `zones.pmtiles`, a PMTiles archive of
  vector tiles, and `towns.geojson`. `mix assets.data` runs it.

  The archive holds one vector layer, `zones`: four rectangles over the
  Dominican Republic, each with its `name`, tiled from zoom 0 to 7, which
  MapLibre draws over again beyond zoom 7. It is built here, with no tool
  beyond Elixir: each tile is a Mapbox Vector Tile (version 2.1 of its
  specification), and the archive follows version 3 of the PMTiles
  specification, with nothing compressed. Both specifications are short;
  the comments below name the part of each a function follows.
  """

  import Bitwise

  # [west, south, east, north], in degrees. Rectangles, so that a tile cuts
  # each one into another rectangle.
  @zones [
    {"Northwest", [-71.75, 19.25, -70.6, 19.9]},
    {"Cibao", [-70.6, 19.0, -69.3, 19.85]},
    {"Southwest", [-71.75, 18.1, -70.6, 19.15]},
    {"Southeast", [-70.4, 18.2, -68.4, 18.95]}
  ]

  @bounds [-71.75, 18.1, -68.4, 19.9]
  @center {-70.1, 19.0, 6}
  @max_zoom 7

  @towns [
    {"Santo Domingo", -69.93, 18.47},
    {"Santiago", -70.69, 19.45},
    {"La Romana", -68.97, 18.43},
    {"Puerto Plata", -70.69, 19.79},
    {"Higüey", -68.71, 18.62},
    {"San Juan de la Maguana", -71.23, 18.81}
  ]

  # A tile's coordinates run from 0 to the extent, and a shape reaches this
  # far past its edges.
  @extent 4096
  @buffer 64

  # PMTiles' compression and tile type codes.
  @no_compression 1
  @mvt 1

  @doc "Writes `zones.pmtiles` and `towns.geojson` into `dir`."
  @spec write!(Path.t()) :: :ok
  def write!(dir) do
    File.mkdir_p!(dir)
    File.write!(Path.join(dir, "zones.pmtiles"), archive())
    File.write!(Path.join(dir, "towns.geojson"), JSON.encode!(towns()))
  end

  @doc "The zones archive, as the bytes of a PMTiles file."
  @spec archive() :: binary()
  def archive do
    tiles =
      for z <- 0..@max_zoom, {x, y} <- covering(z), tile = vector_tile(z, x, y), tile != nil do
        {tile_id(z, x, y), tile}
      end
      |> Enum.sort_by(&elem(&1, 0))

    {entries, _end} =
      Enum.map_reduce(tiles, 0, fn {id, tile}, offset ->
        {{id, offset, byte_size(tile)}, offset + byte_size(tile)}
      end)

    directory = directory(entries)
    metadata = JSON.encode!(%{name: "HoloMap demo zones", vector_layers: [%{id: "zones"}]})
    data = Enum.map_join(tiles, &elem(&1, 1))

    header(directory, metadata, data, length(tiles)) <> directory <> metadata <> data
  end

  defp towns do
    %{
      type: "FeatureCollection",
      features:
        for {{name, lng, lat}, id} <- Enum.with_index(@towns) do
          %{
            type: "Feature",
            id: id,
            properties: %{name: name},
            geometry: %{type: "Point", coordinates: [lng, lat]}
          }
        end
    }
  end

  # --- PMTiles ---------------------------------------------------------------

  # The header: 127 bytes, its integers little-endian, then the root
  # directory, the metadata, no leaf directories, and the tile data, in that
  # order. The tiles are in tile id order, which is what `clustered` says.
  defp header(directory, metadata, data, count) do
    root_offset = 127
    metadata_offset = root_offset + byte_size(directory)
    data_offset = metadata_offset + byte_size(metadata)

    # Where each part starts and how long it is, the leaf directories empty,
    # then the numbers of addressed tiles, of tile entries and of distinct
    # tiles, all one here.
    sections =
      for value <- [
            root_offset,
            byte_size(directory),
            metadata_offset,
            byte_size(metadata),
            data_offset,
            0,
            data_offset,
            byte_size(data),
            count,
            count,
            count
          ],
          into: <<>>,
          do: <<value::little-64>>

    # Clustered, the directories' and the tiles' compression, the tile type,
    # and the zoom range.
    kinds = <<1, @no_compression, @no_compression, @mvt, 0, @max_zoom>>

    {center_lng, center_lat, center_zoom} = @center
    bounds = for degrees <- @bounds, into: <<>>, do: <<e7(degrees)::little-signed-32>>
    center = <<center_zoom, e7(center_lng)::little-signed-32, e7(center_lat)::little-signed-32>>

    <<"PMTiles", 3>> <> sections <> kinds <> bounds <> center
  end

  defp e7(degrees), do: round(degrees * 10_000_000)

  # A directory: the number of entries, then each column in turn, as
  # varints: the tile ids as differences from the one before, the run
  # lengths, the lengths, and the offsets, each one more than it is, or 0
  # for a tile that starts where the one before ends.
  defp directory(entries) do
    {ids, _last} = Enum.map_reduce(entries, 0, fn {id, _, _}, last -> {id - last, id} end)

    {offsets, _next} =
      Enum.map_reduce(entries, nil, fn {_, offset, length}, next ->
        {if(offset == next, do: 0, else: offset + 1), offset + length}
      end)

    [length(entries)]
    |> Enum.concat(ids)
    |> Enum.concat(List.duplicate(1, length(entries)))
    |> Enum.concat(Enum.map(entries, fn {_, _, length} -> length end))
    |> Enum.concat(offsets)
    |> Enum.map_join(&varint/1)
  end

  # A tile's id: the number of tiles at the zooms below it, plus its place
  # along the Hilbert curve that covers its zoom. A port of pmtiles'
  # zxyToTileId.
  defp tile_id(z, x, y), do: hilbert(z - 1, x, y, div((1 <<< z) * (1 <<< z) - 1, 3))

  defp hilbert(a, _x, _y, acc) when a < 0, do: acc

  defp hilbert(a, x, y, acc) do
    s = 1 <<< a
    rx = x &&& s
    ry = y &&& s
    {x, y} = rotate(s, x, y, rx, ry)
    hilbert(a - 1, x, y, acc + bxor(3 * rx, ry) * s)
  end

  defp rotate(n, x, y, rx, 0) when rx != 0, do: {n - 1 - y, n - 1 - x}
  defp rotate(_n, x, y, _rx, 0), do: {y, x}
  defp rotate(_n, x, y, _rx, _ry), do: {x, y}

  # --- tiles -------------------------------------------------------------------

  # The tiles of zoom `z` the zones' bounds fall in.
  defp covering(z) do
    [west, south, east, north] = @bounds
    {x0, y0} = tile_of(west, north, z)
    {x1, y1} = tile_of(east, south, z)
    for x <- x0..x1, y <- y0..y1, do: {x, y}
  end

  defp tile_of(lng, lat, z) do
    {x, y} = world(lng, lat, z)
    {trunc(x), trunc(y)}
  end

  # Web Mercator coordinates at zoom `z`, in tiles from the top left corner.
  defp world(lng, lat, z) do
    scale = 1 <<< z
    radians = lat * :math.pi() / 180
    y = (1 - :math.log(:math.tan(radians) + 1 / :math.cos(radians)) / :math.pi()) / 2

    {(lng + 180) / 360 * scale, y * scale}
  end

  # The tile of the zones that reach into it, or nil for one none reaches.
  defp vector_tile(z, x, y) do
    features =
      for {{name, box}, id} <- Enum.with_index(@zones, 1),
          ring = rectangle(box, z, x, y),
          ring != nil,
          do: {id, name, ring}

    if features != [], do: bytes_field(3, layer("zones", features))
  end

  # A zone's rectangle in the tile's coordinates, cut at its buffer, or nil
  # if nothing of it is left. Its corners run clockwise on the screen, with
  # y down, which is what makes a ring the outside of a polygon.
  defp rectangle([west, south, east, north], z, x, y) do
    {left, top} = tile_point(west, north, z, x, y)
    {right, bottom} = tile_point(east, south, z, x, y)
    [left, top, right, bottom] = Enum.map([left, top, right, bottom], &cut/1)

    if left < right and top < bottom do
      [{left, top}, {right, top}, {right, bottom}, {left, bottom}]
    end
  end

  defp tile_point(lng, lat, z, x, y) do
    {world_x, world_y} = world(lng, lat, z)
    {round((world_x - x) * @extent), round((world_y - y) * @extent)}
  end

  defp cut(value), do: value |> max(-@buffer) |> min(@extent + @buffer)

  # A layer (section 4.1 of the vector tile specification): its version, name,
  # features, the one property key, its values and the extent.
  defp layer(name, features) do
    values = features |> Enum.map(&elem(&1, 1)) |> Enum.uniq()

    encoded =
      Enum.map_join(features, fn {id, value, ring} ->
        bytes_field(2, feature(id, Enum.find_index(values, &(&1 == value)), ring))
      end)

    uint_field(15, 2) <>
      bytes_field(1, name) <>
      encoded <>
      bytes_field(3, "name") <>
      Enum.map_join(values, &bytes_field(4, bytes_field(1, &1))) <>
      uint_field(5, @extent)
  end

  # A polygon feature (section 4.2): its id, its tags as pairs of key and
  # value indexes, its type, 3, and its geometry.
  defp feature(id, value, ring) do
    uint_field(1, id) <>
      packed_field(2, [0, value]) <>
      uint_field(3, 3) <> packed_field(4, polygon(ring))
  end

  # A ring as geometry commands (section 4.3): MoveTo its first point, LineTo
  # each of the others, as differences from the point before, and ClosePath.
  defp polygon([{x0, y0} | rest]) do
    {steps, _last} =
      Enum.map_reduce(rest, {x0, y0}, fn {x, y}, {px, py} ->
        {[zigzag(x - px), zigzag(y - py)], {x, y}}
      end)

    [command(1, 1), zigzag(x0), zigzag(y0), command(2, length(rest))] ++
      List.flatten(steps) ++ [command(7, 1)]
  end

  defp command(id, count), do: (id &&& 0x7) ||| count <<< 3

  defp zigzag(n) when n >= 0, do: n <<< 1
  defp zigzag(n), do: (-n <<< 1) - 1

  # --- protocol buffers --------------------------------------------------------

  defp uint_field(field, value), do: varint(field <<< 3) <> varint(value)

  defp bytes_field(field, bytes) do
    varint(field <<< 3 ||| 2) <> varint(byte_size(bytes)) <> bytes
  end

  defp packed_field(field, values), do: bytes_field(field, Enum.map_join(values, &varint/1))

  defp varint(value) when value < 0x80, do: <<value>>
  defp varint(value), do: <<(value &&& 0x7F) ||| 0x80>> <> varint(value >>> 7)
end
