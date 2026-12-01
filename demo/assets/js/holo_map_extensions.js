// The JavaScript the demo registers with HoloMap, which its JavaScript page
// names from Elixir: a custom WebGL layer, a custom control, a protocol, a
// request transform and a resolver for missing images. The PMTiles page's
// pmtiles:// source loads through PMTiles' protocol, registered last.
//
// A plain script, not a module: the layout loads it with a <script> tag
// before Hologram's runtime, so the names are registered before any map
// boots (see the Registering JavaScript guide). What the protocol and the
// transform are asked is kept in window.holoMapDemo, which the browser tests
// read.
(function () {
  "use strict";

  const seen = (window.holoMapDemo = window.holoMapDemo || { requests: [], transformed: [] });

  // Towns of the Dominican Republic, which the demo:// protocol serves.
  const TOWNS = {
    type: "FeatureCollection",
    features: [
      ["Santo Domingo", -69.93, 18.47],
      ["Santiago", -70.69, 19.45],
      ["La Romana", -68.97, 18.43],
      ["Puerto Plata", -70.69, 19.79],
      ["Higüey", -68.71, 18.62],
      ["San Juan de la Maguana", -71.23, 18.81],
    ].map(([name, lng, lat], id) => ({
      type: "Feature",
      id,
      properties: { name },
      geometry: { type: "Point", coordinates: [lng, lat] },
    })),
  };

  // A position as Web Mercator coordinates in [0, 1], which the frame's
  // matrix takes on a mercator map.
  function mercator([lng, lat]) {
    const y = Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
    return [(180 + lng) / 360, (180 - (180 / Math.PI) * y) / 360];
  }

  function compile(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);

    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(`the area layer's shader did not compile: ${gl.getShaderInfoLog(shader)}`);
    }

    return shader;
  }

  const VERTEX = `#version 300 es
    uniform mat4 u_matrix;
    in vec2 a_position;
    void main() {
      gl_Position = u_matrix * vec4(a_position, 0.0, 1.0);
    }`;

  const FRAGMENT = `#version 300 es
    precision mediump float;
    uniform vec4 u_color;
    out vec4 color;
    void main() {
      color = u_color;
    }`;

  // A custom layer: a rectangle over `bounds`, [[west, south], [east,
  // north]], filled with `color`, [red, green, blue, alpha] in [0, 1], drawn
  // in raw WebGL2. update() takes new options in place.
  function area(options) {
    return {
      options,
      stale: true,
      onAdd(map, gl) {
        this.program = gl.createProgram();
        gl.attachShader(this.program, compile(gl, gl.VERTEX_SHADER, VERTEX));
        gl.attachShader(this.program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT));
        gl.linkProgram(this.program);
        this.buffer = gl.createBuffer();
        this.stale = true;
      },
      update(next) {
        this.options = next;
        this.stale = true;
      },
      render(gl, frame) {
        gl.useProgram(this.program);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);

        if (this.stale) {
          const [[west, south], [east, north]] = this.options.bounds;
          const [x0, y0] = mercator([west, north]);
          const [x1, y1] = mercator([east, south]);
          const corners = [x0, y0, x1, y0, x0, y1, x0, y1, x1, y0, x1, y1];
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.STATIC_DRAW);
          this.stale = false;
        }

        const matrix = gl.getUniformLocation(this.program, "u_matrix");
        gl.uniformMatrix4fv(matrix, false, frame.defaultProjectionData.mainMatrix);
        gl.uniform4fv(gl.getUniformLocation(this.program, "u_color"), this.options.color);

        const position = gl.getAttribLocation(this.program, "a_position");
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      },
      onRemove(map, gl) {
        gl.deleteBuffer(this.buffer);
        gl.deleteProgram(this.program);
      },
    };
  }

  // A control: a swatch of `color`, a CSS colour, and a `title`. update()
  // shows new options in place.
  function legend(options) {
    return {
      onAdd() {
        this.element = document.createElement("div");
        this.element.className = "maplibregl-ctrl maplibregl-ctrl-group demo-legend";
        this.element.style.cssText =
          "display: flex; align-items: center; gap: 6px; padding: 4px 8px; " +
          "font: 12px/1.5 system-ui, sans-serif; color: #18181b;";
        this.show(options);
        return this.element;
      },
      update(next) {
        this.show(next);
      },
      show({ title, color }) {
        const swatch = document.createElement("span");
        swatch.style.cssText = `width: 12px; height: 12px; border-radius: 2px; background: ${color};`;
        const label = document.createElement("span");
        label.textContent = title;
        this.element.replaceChildren(swatch, label);
      },
      onRemove() {
        this.element.remove();
      },
    };
  }

  // The demo:// protocol, which serves the towns to a request the transform
  // below signed, and refuses any other.
  async function demoProtocol(params) {
    const signature = (params.headers || {})["X-Demo-Signature"] || null;
    seen.requests.push({ url: params.url, signature });

    if (params.url !== "demo://towns") {
      throw new Error(`demo:// has nothing at ${params.url}`);
    }

    if (signature !== "holo_map") {
      throw new Error("demo:// refuses a request that is not signed");
    }

    return { data: TOWNS };
  }

  // The request transform: signs every demo:// request with a header, and
  // leaves the others as MapLibre makes them.
  function signRequests(url, resourceType) {
    seen.transformed.push([url, resourceType]);

    if (url.startsWith("demo://")) {
      return { url, headers: { "X-Demo-Signature": "holo_map" } };
    }

    return undefined;
  }

  // The missing image resolver: draws "dot-<rrggbb>", a dot of that colour
  // in a white ring, for any layer that asks for one.
  function drawDots(id, { map }) {
    const match = /^dot-([0-9a-f]{6})$/.exec(id);

    if (!match || map.hasImage(id)) {
      return;
    }

    const size = 24;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    const disc = (radius, colour) => {
      context.fillStyle = colour;
      context.beginPath();
      context.arc(size / 2, size / 2, radius, 0, Math.PI * 2);
      context.fill();
    };

    disc(size / 2, "#ffffff");
    disc(size / 2 - 3, `#${match[1]}`);
    map.addImage(id, context.getImageData(0, 0, size, size), { pixelRatio: 2 });
  }

  window.HoloMap = window.HoloMap || {};
  window.HoloMap.registry = window.HoloMap.registry || [];
  window.HoloMap.registry.push((register) => {
    register.layer("area", area);
    register.control("legend", legend);
    register.protocol("demo", demoProtocol);
    register.function("signRequests", signRequests);
    register.function("drawDots", drawDots);
  });

  // PMTiles' protocol, for the PMTiles page's pmtiles:// source. `pmtiles`
  // is the global that pmtiles.js, PMTiles' browser build, defines, and the
  // layout loads it before this script. A callback of its own, so that the
  // registrations above stand even if pmtiles.js did not load.
  window.HoloMap.registry.push((register) => {
    register.protocol("pmtiles", new pmtiles.Protocol().tile);
  });
})();
