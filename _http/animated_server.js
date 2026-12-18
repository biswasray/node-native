// Zero-dependency ASCII streaming server (Node built-ins only).
const http = require("http");
const PORT = process.env.PORT || 8080;

// ---- ANSI helpers -------------------------------------------------------
const ESC = "\x1b";
const HOME = `${ESC}[H`;     // cursor to top-left
const CLEAR = `${ESC}[2J`;   // clear screen
const HIDE = `${ESC}[?25l`;  // hide cursor
const SHOW = `${ESC}[?25h`;  // show cursor
const RESET = `${ESC}[0m`;
const fg256 = (n) => `${ESC}[38;5;${n}m`;
const fgRGB = (r, g, b) => `${ESC}[38;2;${r};${g};${b}m`;

// hue (0-360) -> RGB
function hsv(h) {
  const f = (n, k = (n + h / 60) % 6) =>
    Math.round(255 * (1 - Math.max(Math.min(k, 4 - k, 1), 0)));
  return [f(5), f(3), f(1)];
}

// ---- Animations: { fps, frames: string[] } ------------------------------
const animations = {};

// Proper rainbow: 7 concentric arcs (ROYGBIV), shimmering, with drifting clouds.
animations.rainbow = (() => {
  const W = 72, H = 20, frames = [];
  const cx = (W - 1) / 2, cy = H - 1;
  const bands = [
    [255, 0, 0],     // red (outer)
    [255, 127, 0],   // orange
    [255, 235, 0],   // yellow
    [0, 200, 40],    // green
    [0, 130, 255],   // blue
    [90, 40, 220],   // indigo
    [160, 40, 200],  // violet (inner)
  ];
  const rOuter = 34, bw = 2.2;            // arc radius and band width (in columns)
  const ASPECT = 2;                       // terminal cells are ~2x taller than wide
  const clouds = [{ x: cx - 30, y: H - 2, rx: 8 }, { x: cx + 30, y: H - 2, rx: 8 }];

  for (let t = 0; t < 60; t++) {
    let out = "", last = "";
    const put = (color, ch) => {
      if (color !== last) { out += color; last = color; }
      out += ch;
    };
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        // clouds (drift gently left/right)
        const drift = Math.sin(t / 60 * Math.PI * 2) * 2;
        let cloud = false, shade = 1;
        for (const c of clouds) {
          const dxc = (x - (c.x + (c.x < cx ? drift : -drift))) / c.rx;
          const dyc = (y - c.y) / 2.2;
          if (dxc * dxc + dyc * dyc < 1) { cloud = true; shade = 1 - 0.18 * (y - (c.y - 2)) / 3; }
        }
        if (cloud) {
          const v = Math.max(150, Math.round(250 * shade));
          put(fgRGB(v, v, Math.min(255, v + 8)), "█");
          continue;
        }
        // rainbow arc
        const d = Math.hypot(x - cx, (y - cy) * ASPECT);
        const k = Math.floor((rOuter - d) / bw);
        if (k >= 0 && k < bands.length) {
          const glow = 0.92 + 0.08 * Math.sin(x * 0.35 + d * 0.4 - t * 0.35); // shimmer
          const [r, g, b] = bands[k].map((v) => Math.min(255, Math.round(v * glow)));
          put(fgRGB(r, g, b), "█");
        } else {
          put(RESET, " ");
        }
      }
      put(RESET, "\n");
      last = "";
    }
    frames.push(out + RESET);
  }
  return { fps: 15, frames };
})();

// Colorful scrolling sine wave
animations.wave = (() => {
  const W = 60, H = 12, frames = [];
  for (let t = 0; t < 60; t++) {
    let out = "";
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const wave = Math.sin((x + t) / 4) * 4 + H / 2;
        if (Math.round(wave) === y) {
          const [r, g, b] = hsv(((x + t * 6) * 6) % 360);
          out += fgRGB(r, g, b) + "█";
        } else out += " ";
      }
      out += "\n";
    }
    frames.push(out + RESET);
  }
  return { fps: 20, frames };
})();

animations.ball = (() => {
  const W = 40, H = 12, frames = [];
  let x = 2, y = 1, dx = 1, dy = 1;
  for (let t = 0; t < 200; t++) {
    x += dx; y += dy;
    if (x <= 0 || x >= W - 1) dx *= -1;
    if (y <= 0 || y >= H - 1) dy *= -1;
    let out = "";
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        if (i === x && j === y) {
          const [r, g, b] = hsv((t * 8) % 360);
          out += fgRGB(r, g, b) + "●" + RESET;
        } else {
          out += i === 0 || i === W - 1 || j === 0 || j === H - 1
            ? fg256(240) + "·" + RESET : " ";
        }
      }
      out += "\n";
    }
    frames.push(out);
  }
  return { fps: 15, frames };
})();

animations.spinner = (() => {
  const chars = ["|", "/", "-", "\\"];
  const frames = chars.map((c, i) => `${fg256(196 + i * 6)}  ${c}  loading...${RESET}\n`);
  return { fps: 8, frames };
})();

// ---- Server -------------------------------------------------------------
const server = http.createServer((req, res) => {
  const name = req.url.split("?")[0].replace(/^\/+|\/+$/g, "");

  if (name === "") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end(
      "ascii-live clone\n\nTry:\n" +
        Object.keys(animations).map((n) => `  curl localhost:${PORT}/${n}`).join("\n") +
        "\n"
    );
  }

  const anim = Object.hasOwn(animations, name) && animations[name];
  if (!anim) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not found\n");
  }

  // No Content-Length => Node automatically uses chunked transfer encoding.
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });

  res.write(HIDE + CLEAR);
  let i = 0;
  const timer = setInterval(() => {
    res.write(HOME + anim.frames[i]);
    i = (i + 1) % anim.frames.length;
  }, 1000 / anim.fps);

  // Stop when the client disconnects (Ctrl+C in curl).
  req.on("close", () => {
    clearInterval(timer);
    res.end(SHOW);
  });
});

server.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));