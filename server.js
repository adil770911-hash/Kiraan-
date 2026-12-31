// server.js — минимальный статический сервер для Render
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 10000;
const ROOT = __dirname;
const INDEX = path.join(ROOT, "index.html");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
};

const server = http.createServer((req, res) => {
  // CORS (на всякий случай)
  res.setHeader("Access-Control-Allow-Origin", "*");

  let urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  if (urlPath === "/" || urlPath === "") urlPath = "/index.html";

  // SPA fallback: любой путь → index.html (если файла нет)
  let filePath = path.join(ROOT, urlPath);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // отдаём index.html
      filePath = INDEX;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] || "application/octet-stream";

    // index.html не кэшируем (чтобы Telegram не держал старую версию)
    const isIndex = path.basename(filePath) === "index.html";
    res.writeHead(200, {
      "Content-Type": mime,
      "Cache-Control": isIndex
        ? "no-cache, no-store, must-revalidate"
        : "public, max-age=3600",
    });

    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, () => {
  console.log(`KIRAAN Mini App listening on port ${PORT}`);
})
