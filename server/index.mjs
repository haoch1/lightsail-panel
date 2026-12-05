import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "./app.mjs";
import { AwsGateway } from "./aws.mjs";
import { Store } from "./store.mjs";
import { startRuntimeIdentity } from "./runtime-identity.mjs";
const stopIdentity = startRuntimeIdentity();
if (existsSync(resolve(".env"))) process.loadEnvFile(resolve(".env"));
const store = new Store(resolve(process.env.DATA_DIR || "data"));
const gateway = new AwsGateway(store);
const app = createApp(store, gateway, {
  collectResources: true,
  deferWorkers: true,
});
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 8090);
const server = app.listen(port, host, (err) => {
  if (err) {
    console.error("Panel listen failed:", err.code || err.name);
    process.exitCode = 1;
    void close();
    return;
  }
  if (!stopping) {
    app.locals.startWorkers();
    console.log(`lightsail-panel: http://${host}:${port}`);
  }
});
app.locals.ssh.attach(server);
let stopping = false;
async function close() {
  if (stopping) return;
  stopping = true;
  stopIdentity();
  const deadline = setTimeout(() => process.exit(1), 30_000).unref();
  try {
    await app.locals.shutdown(server);
  } catch (e) {
    console.error("Panel shutdown failed:", e.code || e.name);
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
}
process.on("SIGINT", close);
process.on("SIGTERM", close);
