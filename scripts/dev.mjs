import { spawn } from "node:child_process";
import { constants } from "node:os";
import { pathToFileURL } from "node:url";

export function supervise(children, parent = process) {
  const live = new Set(children);
  let deadline;
  const close = (code = 0) => {
    if (deadline) return;
    parent.exitCode = code;
    deadline = setTimeout(() => {
      for (const child of live) child.kill("SIGKILL");
    }, 5000);
    deadline.unref();
    for (const child of live) child.kill();
  };
  const interrupt = () => close();
  parent.on("SIGINT", interrupt);
  parent.on("SIGTERM", interrupt);
  for (const child of children) {
    child.on("error", (error) => {
      console.error(error.message);
      close(1);
    });
    child.once("close", (code, signal) => {
      live.delete(child);
      close(code ?? 128 + (constants.signals[signal] || 0));
      if (!live.size) {
        clearTimeout(deadline);
        parent.off("SIGINT", interrupt);
        parent.off("SIGTERM", interrupt);
      }
    });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  supervise([
    spawn(process.execPath, ["bin/lightsail-panel.mjs"], {
      stdio: "inherit",
      env: { ...process.env, PORT: process.env.PORT || "8090" },
    }),
    spawn(
      process.execPath,
      [
        "node_modules/vite/bin/vite.js",
        "--host",
        "127.0.0.1",
        "--port",
        "4173",
        "--strictPort",
      ],
      { stdio: "inherit" },
    ),
  ]);
}
