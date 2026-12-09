defmodule Demo.MixProject do
  use Mix.Project

  def project do
    [
      app: :demo,
      version: "0.1.0",
      elixir: "~> 1.19",
      elixirc_paths: elixirc_paths(Mix.env()),
      # Only the app that owns the Phoenix endpoint takes the Hologram
      # compiler. The holo_map library deliberately does not — its components
      # are discovered and bundled when this app compiles.
      compilers: Mix.compilers() ++ [:hologram],
      start_permanent: Mix.env() == :prod,
      aliases: aliases(),
      listeners: [Phoenix.CodeReloader],
      deps: deps()
    ]
  end

  def application do
    [mod: {Demo.Application, []}, extra_applications: [:logger]]
  end

  defp elixirc_paths(:test), do: ["app", "lib", "test/support"]
  defp elixirc_paths(_env), do: ["app", "lib"]

  defp aliases do
    [
      setup: [
        "deps.get",
        "assets.install",
        "assets.build",
        "assets.copy",
        "assets.css",
        "assets.sprite",
        "assets.data",
        "assets.gzip"
      ],
      # Hologram installs no npm package, its own or the application's: it
      # only puts assets/node_modules on esbuild's NODE_PATH, and downloads
      # its own esbuild. Installing maplibre-gl, and the other packages this
      # app uses, Tailwind among them, is therefore this app's job.
      "assets.install": &install_npm_deps/1,
      # Hologram bundles the JavaScript itself. This copies the files this app
      # serves as they are, MapLibre's stylesheet and worker and PMTiles'
      # script among them, from the node_modules assets.install filled.
      "assets.copy": &copy_static_assets/1,
      "assets.css": &build_css/1,
      "assets.sprite": &build_sprite/1,
      "assets.data": &build_data/1,
      # `mix holo` starts the server and never returns, so everything else has
      # to run before it. `assets.build` compiles with the Hologram compiler
      # enabled, so the bundles exist before the server answers its first
      # request.
      server: [
        "assets.install",
        "assets.build",
        "assets.copy",
        "assets.css",
        "assets.sprite",
        "assets.data",
        "assets.gzip",
        "holo"
      ],
      "assets.build": &build_bundles/1,
      # Hologram compresses its own bundles. This covers the static files this
      # app owns.
      "assets.gzip": &gzip_static_assets/1
    ]
  end

  # In dev and test the Hologram compiler is a no-op unless HOLOGRAM_START is
  # set. `mix holo` sets it, but by then it is too late for any task that needs
  # the bundles on disk.
  #
  # The bundles go to Hologram's own build directory,
  # _build/<env>/lib/hologram/priv/static, which Hologram.Router serves them
  # from. A compile with nothing changed leaves them as they are.
  #
  # The /assets Plug.Static serves this app's own build priv/, which Mix links
  # to the project's priv/ only at a compile that finds priv/ already there.
  # Everything the build writes under priv/ is git-ignored, so
  # priv/static/.gitkeep is committed to make that true on a fresh checkout.
  # Without it, this compile runs before assets.copy creates priv/, and a
  # `mix server` that starts without the code reloader, as in prod, answers 404
  # for every asset until the next run.
  defp build_bundles(_args) do
    System.put_env("HOLOGRAM_START", "1")
    Mix.Task.rerun("compile")
  end

  defp install_npm_deps(_args) do
    # `npm ci` installs exactly what the lockfile says and fails if the two have
    # drifted, which is what a build should do. It needs the lockfile to exist,
    # so a first run without one falls back to `install`.
    command = if File.exists?("assets/package-lock.json"), do: "ci", else: "install"

    {_output, status} =
      System.cmd("npm", [command, "--prefix", "assets"], into: IO.stream())

    if status != 0 do
      Mix.raise("npm #{command} failed in assets/")
    end
  end

  defp build_css(_args) do
    File.mkdir_p!("priv/static/assets/fonts")

    for {from, to} <- [
          {"assets/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
           "priv/static/assets/fonts/geist.woff2"},
          {"assets/node_modules/@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2",
           "priv/static/assets/fonts/geist-mono.woff2"}
        ] do
      File.cp!(from, to)
    end

    {_output, status} =
      System.cmd(
        Path.expand("assets/node_modules/.bin/tailwindcss"),
        ["-i", "app.css", "-o", "../priv/static/assets/app.css", "--minify"],
        cd: "assets",
        into: IO.stream()
      )

    if status != 0, do: Mix.raise("tailwind build failed")

    gzip_file("priv/static/assets/app.css")
  end

  # The sprite the Sprites and fonts page adds with HoloMap.Sprite: three flat
  # icons in one image, with the JSON file that says where each one is, at one
  # and at two device pixels per CSS pixel, MapLibre asking for the second on
  # a high-density screen. Drawn here, so the demo serves its own sprite
  # rather than depending on someone else's server for it.
  @sprite_icons [pin: {220, 38, 38}, square: {37, 99, 235}, triangle: {22, 163, 74}]
  @sprite_icon_size 24

  defp build_sprite(_args) do
    dir = "priv/static/assets/sprites"
    File.mkdir_p!(dir)

    for {suffix, ratio} <- [{"", 1}, {"@2x", 2}] do
      size = @sprite_icon_size * ratio
      icons = Enum.with_index(@sprite_icons)

      index =
        Map.new(icons, fn {{name, _colour}, at} ->
          {name, %{x: at * size, y: 0, width: size, height: size, pixelRatio: ratio}}
        end)

      image =
        png(size * length(icons), size, fn x, y ->
          {name, colour} = Enum.at(@sprite_icons, div(x, size))
          sprite_pixel(name, colour, (rem(x, size) + 0.5) / size - 0.5, (y + 0.5) / size - 0.5)
        end)

      File.write!(Path.join(dir, "demo#{suffix}.json"), JSON.encode!(index))
      File.write!(Path.join(dir, "demo#{suffix}.png"), image)
    end
  end

  # The PMTiles archive and the GeoJSON the PMTiles page loads from the demo
  # itself, written by Demo.Data. Not gzipped: PMTiles reads the archive with
  # range requests, which Plug.Static answers from the file as it is.
  defp build_data(_args) do
    Mix.Task.run("compile")
    Demo.Data.write!("priv/static/assets/data")
  end

  # One pixel of an icon, from its offset from the icon's centre as a share of
  # its size: the icon's colour inside, a white edge around it, and nothing
  # beyond.
  defp sprite_pixel(name, {r, g, b}, dx, dy) do
    case sprite_shape(name, dx, dy) do
      :fill -> <<r, g, b, 255>>
      :edge -> <<255, 255, 255, 255>>
      :none -> <<0, 0, 0, 0>>
    end
  end

  defp sprite_shape(:pin, dx, dy), do: banded(:math.sqrt(dx * dx + dy * dy), 0.34, 0.46)
  defp sprite_shape(:square, dx, dy), do: banded(max(abs(dx), abs(dy)), 0.3, 0.42)

  defp sprite_shape(:triangle, dx, dy) do
    cond do
      in_triangle?(dx, dy, 0.28, 0.24) -> :fill
      in_triangle?(dx, dy, 0.44, 0.36) -> :edge
      true -> :none
    end
  end

  defp banded(distance, fill, edge) do
    cond do
      distance < fill -> :fill
      distance < edge -> :edge
      true -> :none
    end
  end

  # A triangle pointing up, its apex `top` above the centre and its base
  # `bottom` below it.
  defp in_triangle?(dx, dy, top, bottom) do
    dy >= -top and dy <= bottom and abs(dx) <= (dy + top) * 0.6
  end

  # An 8-bit RGBA PNG with no interlacing, every row unfiltered, from a
  # function giving each pixel's four bytes.
  defp png(width, height, pixel) do
    rows =
      for y <- 0..(height - 1), into: <<>> do
        <<0>> <> for(x <- 0..(width - 1), into: <<>>, do: pixel.(x, y))
      end

    <<137, 80, 78, 71, 13, 10, 26, 10>> <>
      png_chunk("IHDR", <<width::32, height::32, 8, 6, 0, 0, 0>>) <>
      png_chunk("IDAT", :zlib.compress(rows)) <>
      png_chunk("IEND", <<>>)
  end

  defp png_chunk(type, data) do
    <<byte_size(data)::32, type::binary, data::binary, :erlang.crc32(type <> data)::32>>
  end

  # Every asset with a stable filename compresses itself as it is written.
  #
  # Plug.Static with gzip: true prefers a sibling .gz, and unlike the Hologram
  # bundles these filenames do not carry a content hash. So a .gz left behind by
  # an earlier build is served for the current URL, silently, and the change you
  # just made never reaches the browser. Keeping compression in the same step
  # that writes the file makes the two impossible to separate.
  defp gzip_file(path) do
    File.write!(path <> ".gz", :zlib.gzip(File.read!(path)))
  end

  defp gzip_static_assets(_args) do
    paths = Path.wildcard("priv/static/assets/*.{js,css,mjs}")

    saved =
      Enum.reduce(paths, 0, fn path, acc ->
        raw = File.read!(path)
        compressed = :zlib.gzip(raw)
        File.write!(path <> ".gz", compressed)
        acc + byte_size(raw) - byte_size(compressed)
      end)

    Mix.shell().info(
      "gzipped #{length(paths)} files, saving #{div(saved, 1024)} KB over the wire"
    )
  end

  defp copy_static_assets(_args) do
    File.mkdir_p!("priv/static/assets")

    # The JavaScript the demo registers with HoloMap, which the layout loads
    # with a <script> tag of its own (see the Registering JavaScript guide).
    File.cp!("assets/js/holo_map_extensions.js", "priv/static/assets/holo_map_extensions.js")

    # PMTiles' browser build, a plain script that defines `window.pmtiles`,
    # which the layout loads before holo_map_extensions.js registers its
    # protocol. No bundle imports the package. Its sourcemap goes with it, as
    # the worker's does.
    pmtiles = "assets/node_modules/pmtiles/dist"

    for file <- ~w(pmtiles.js pmtiles.js.map) do
      File.cp!(Path.join(pmtiles, file), Path.join("priv/static/assets", file))
    end

    gzip_file("priv/static/assets/pmtiles.js")

    dist = "assets/node_modules/maplibre-gl/dist"

    # The worker has to be reachable at the URL HoloMap.Map's `worker_url` prop
    # points at, because MapLibre's own resolution of it breaks once the library
    # is bundled. Since MapLibre 6.13.0 the worker is self-contained, so the
    # empty maplibre-gl-shared.mjs is not copied, and 6.19.0 ships no
    # sourcemap for it.
    copies = [
      {"maplibre-gl.css", "maplibre-gl.css"},
      {"maplibre-gl-worker.mjs", "maplibre-gl-worker.mjs"},
      # The worker references a sourcemap; without it devtools requests produce
      # a stream of 404s in the server log.
      {"maplibre-gl-worker.mjs.map", "maplibre-gl-worker.mjs.map"}
    ]

    if File.exists?(Path.join(dist, "maplibre-gl.css")) do
      Enum.each(copies, fn {from, to} ->
        target = Path.join("priv/static/assets", to)
        File.cp!(Path.join(dist, from), target)
        if Path.extname(target) in [".css", ".mjs"], do: gzip_file(target)
      end)
    else
      Mix.shell().error("""
      MapLibre assets not found in #{dist}.
      Run `mix assets.install` first.
      """)
    end
  end

  defp deps do
    [
      {:holo_map, path: ".."},
      {:hologram, "~> 0.13.0"},
      {:bandit, "~> 1.5"}
    ]
  end
end
