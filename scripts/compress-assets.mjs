import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const directory = "dist/assets";
const compress = promisify(gzip);
const assets = (await readdir(directory, { withFileTypes: true })).filter(
  (entry) => entry.isFile() && /\.(?:css|js)$/.test(entry.name),
);
const remaining = assets.values();
async function worker() {
  for (const { name } of remaining) {
    const path = join(directory, name);
    const source = await readFile(path);
    const result =
      source.length >= 1024 && (await compress(source, { level: 9 }));
    if (!result || result.length >= source.length) {
      await rm(path + ".gz", { force: true });
      continue;
    }
    const temporary = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, result, { flag: "wx" });
      await rename(temporary, path + ".gz");
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
await Promise.all(Array.from({ length: Math.min(4, assets.length) }, worker));
