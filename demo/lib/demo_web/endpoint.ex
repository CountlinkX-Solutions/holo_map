defmodule DemoWeb.Endpoint do
  use Phoenix.Endpoint, otp_app: :demo

  # Sourcemaps are about four times the size of the code they describe, 61 MB
  # across this demo's bundles, and only a browser with devtools open ever asks
  # for one. They stay available in development and are refused everywhere
  # else. This has to come before Hologram.Router, which serves the bundles and
  # their sourcemaps from Hologram's own build directory.
  plug(:reject_sourcemaps)

  # The Hologram bundles need no Plug.Static of their own: Hologram.Router
  # serves them pre-compressed and cached for a year. This one serves the
  # stylesheets, fonts and MapLibre worker, whose unhashed filenames must keep
  # revalidating. gzip: true serves the .gz copies the build writes next to
  # them, since Plug.Static answers with send_file/3 and a sendfile cannot be
  # compressed in flight.
  plug(Plug.Static,
    at: "/",
    from: :demo,
    gzip: true,
    only: ["assets", "favicon.ico"]
  )

  plug(Plug.RequestId)
  plug(Plug.Telemetry, event_prefix: [:phoenix, :endpoint])

  plug(Plug.Parsers,
    parsers: [:urlencoded, :multipart, :json],
    pass: ["*/*"],
    json_decoder: Phoenix.json_library()
  )

  plug(Plug.MethodOverride)
  plug(Plug.Head)

  # Hologram reads and writes the session from its commands, so a session plug
  # has to be configured even in an app that stores nothing in it itself.
  plug(Plug.Session,
    store: :cookie,
    key: "_demo_key",
    signing_salt: "kQ3Zt1Vw",
    same_site: "Lax"
  )

  # Hologram's router must come before the application's own, so it can answer
  # for the routes its pages declare.
  plug(Hologram.Router)
  plug(DemoWeb.Router)

  defp reject_sourcemaps(conn, _opts) do
    if String.ends_with?(conn.request_path, ".map") and
         not Application.get_env(:demo, :serve_sourcemaps, false) do
      conn
      |> Plug.Conn.send_resp(404, "")
      |> Plug.Conn.halt()
    else
      conn
    end
  end
end
