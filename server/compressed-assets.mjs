import { existsSync, readdirSync } from "node:fs";

export function compressedAssets(directory) {
  const files = new Set(
    existsSync(directory)
      ? readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name)
      : [],
  );
  const compressed = new Set(
    [...files].filter(
      (file) => /^[\w.-]+\.(?:css|js)$/.test(file) && files.has(file + ".gz"),
    ),
  );
  return (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const file = req.path.slice(1);
    if (!compressed.has(file)) return next();
    res.vary("Accept-Encoding");
    const encoding = req.acceptsEncodings("gzip", "identity");
    if (!encoding) return res.status(406).end();
    if (encoding !== "gzip") return next();
    res.type(file.endsWith(".css") ? "css" : "js");
    res.set("Content-Encoding", "gzip");
    res.sendFile(
      file + ".gz",
      {
        root: directory,
        maxAge: "1y",
        immutable: true,
        acceptRanges: false,
      },
      (error) => {
        if (!error) return;
        if (!res.headersSent) {
          res.removeHeader("Content-Encoding");
          res.removeHeader("Content-Type");
          if (error.code === "ENOENT") {
            if (!req.acceptsEncodings("identity")) return res.status(406).end();
            return next();
          }
        }
        next(error);
      },
    );
  };
}
