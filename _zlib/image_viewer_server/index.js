// Image URL -> colored ASCII art, served over plain HTTP.
//   curl "localhost:8080/?url=https://example.com/cat.jpg&width=100"
//
// Query params:
//   url     (required) http(s) image URL
//   width   output columns, 10-300           (default 80)
//   mode    ascii | blocks                    (default ascii)
//             ascii  = one character per pixel, picked by brightness
//             blocks = "▀" half-blocks, 2 pixels per cell (sharper)
//   color   1 | 0  true-color ANSI or plain   (default 1)
//   invert  1 | 0  flip the brightness ramp   (default 0, use 1 on light terminals)
//   chars   custom ramp, dark -> light        (default " .:-=+*#%@")
const http = require("http");
const dns = require("dns").promises;
const net = require("net");
const { decodeImage, resizeBox } = require("../decoders");

const PORT = process.env.PORT || 8080;
const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 3;
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === "1"; // for local testing only

const ESC = "\x1b";
const RESET = `${ESC}[0m`;
const fg = (r, g, b) => `${ESC}[38;2;${r};${g};${b}m`;
const bg = (r, g, b) => `${ESC}[48;2;${r};${g};${b}m`;

// ---- SSRF protection: refuse private / loopback / link-local targets -----
function isPrivateIP(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 10 || a === 127 || a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateIP(v.slice(7));
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
}

async function assertPublic(u) {
  if (!/^https?:$/.test(u.protocol)) throw new HttpError(400, "Only http(s) URLs allowed");
  if (ALLOW_PRIVATE) return;
  const addrs = await dns.lookup(u.hostname, { all: true });
  if (addrs.some((a) => isPrivateIP(a.address))) throw new HttpError(400, "Private addresses not allowed");
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---- Download with size limit, timeout and checked redirects -------------
async function downloadImage(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { throw new HttpError(400, "Invalid url"); }

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    await assertPublic(u);
    const r = await fetch(u, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "User-Agent": "ascii-image-server/1.0", Accept: "image/*" },
    });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      u = new URL(r.headers.get("location"), u);
      continue;
    }
    if (!r.ok) throw new HttpError(502, `Upstream returned ${r.status}`);
    const len = Number(r.headers.get("content-length") || 0);
    if (len > MAX_BYTES) throw new HttpError(413, "Image too large");

    // stream with a hard cap (content-length can lie or be absent)
    const chunks = [];
    let total = 0;
    for await (const chunk of r.body) {
      total += chunk.length;
      if (total > MAX_BYTES) throw new HttpError(413, "Image too large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new HttpError(508, "Too many redirects");
}

// ---- Rendering -----------------------------------------------------------
async function render(buf, opts) {
  const { width, mode, color, invert, ramp } = opts;
  let img;
  try {
    img = decodeImage(buf);              // PNG / JPEG -> RGB (transparent -> black)
  } catch (e) {
    if (e.status) throw new HttpError(e.status, e.message);
    throw new HttpError(415, "Could not decode image");
  }

  // Terminal cells are ~2x taller than wide.
  //  ascii : 1 pixel per cell      -> height = width * (h/w) / 2
  //  blocks: 2 pixels per cell row -> height = width * (h/w)   (then pairs of rows)
  const ratio = img.height / img.width;
  let height = Math.max(1, Math.round(width * ratio * (mode === "blocks" ? 1 : 0.5)));
  if (mode === "blocks" && height % 2) height++;
  const data = resizeBox(img, width, height);

  const px = (x, y) => {
    const i = (y * width + x) * 3;
    return [data[i], data[i + 1], data[i + 2]];
  };
  let out = "";

  if (mode === "blocks") {
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x++) {
        const [r1, g1, b1] = px(x, y);
        const [r2, g2, b2] = px(x, y + 1);
        if (color) out += fg(r1, g1, b1) + bg(r2, g2, b2) + "▀";
        else {
          const l = (0.2126 * r1 + 0.7152 * g1 + 0.0722 * b1 + 0.2126 * r2 + 0.7152 * g2 + 0.0722 * b2) / 2;
          out += ramp[Math.min(ramp.length - 1, Math.floor((l / 255) * ramp.length))];
        }
      }
      out += (color ? RESET : "") + "\n";
    }
  } else {
    for (let y = 0; y < height; y++) {
      let last = "";
      for (let x = 0; x < width; x++) {
        const [r, g, b] = px(x, y);
        let l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        if (invert) l = 1 - l;
        const ch = ramp[Math.min(ramp.length - 1, Math.floor(l * ramp.length))];
        if (color) {
          const c = fg(r, g, b);
          if (c !== last) { out += c; last = c; }   // skip repeated color codes
        }
        out += ch;
      }
      out += (color ? RESET : "") + "\n";
    }
  }
  return out;
}

// ---- Server --------------------------------------------------------------
const USAGE =
  "ASCII image server\n\n" +
  `  curl "localhost:${PORT}/?url=<image-url>&width=100"\n\n` +
  "Params: url, width (10-300), mode=ascii|blocks, color=1|0, invert=1|0, chars=<ramp>\n";

const server = http.createServer(async (req, res) => {
  try {
    const q = new URL(req.url, "http://x").searchParams;
    const url = q.get("url");
    if (!url) {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(USAGE);
    }

    const width = Math.min(300, Math.max(10, parseInt(q.get("width"), 10) || 80));
    const mode = q.get("mode") === "blocks" ? "blocks" : "ascii";
    const color = q.get("color") !== "0";
    const invert = q.get("invert") === "1";
    let ramp = (q.get("chars") || " .:-=+*#%@").slice(0, 64);
    if (ramp.length < 2) ramp = " .:-=+*#%@";

    const buf = await downloadImage(url);
    const art = await render(buf, { width, mode, color, invert, ramp: [...ramp] });

    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(art);
  } catch (err) {
    const status = err.status || (err.name === "TimeoutError" ? 504 : 500);
    const msg = err.status ? err.message : err.name === "TimeoutError" ? "Upstream timed out" : "Could not process image";
    if (!err.status) console.error(err);
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(msg + "\n");
  }
});

server.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));