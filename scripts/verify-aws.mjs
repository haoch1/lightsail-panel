// Read-only validation against a real account. No resource mutation is performed.
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { AwsGateway, scrubError } from "../server/aws.mjs";
let store, gateway;
try {
  if (existsSync(resolve(".env"))) process.loadEnvFile(resolve(".env"));
  const directory = resolve(process.env.DATA_DIR || "data");
  if (!existsSync(resolve(directory, "panel.sqlite")))
    throw Error(
      "未找到面板数据库，请检查 DATA_DIR 或先在面板中添加 AWS 账户。",
    );
  if (
    !process.env.ENCRYPTION_KEY &&
    !existsSync(resolve(directory, "encryption.key"))
  )
    throw Error("未找到面板加密密钥，请检查 DATA_DIR 和 ENCRYPTION_KEY。");
  store = new Store(directory);
  gateway = new AwsGateway(store);
  const id = process.env.VERIFY_ACCOUNT_ID || store.accounts()[0]?.id;
  if (!id) throw Error("请先在面板中添加 AWS 账户，或设置 VERIFY_ACCOUNT_ID。");
  const a = store.account(id);
  const region = process.env.VERIFY_REGION || a.region;
  const identity = await gateway.identity(a.credentials, region);
  console.log(
    "STS identity: OK (account …" + identity.awsAccountId.slice(-4) + ")",
  );
  const regions = await gateway.regions(a, "lightsail");
  console.log("lightsail regions: " + regions.length);
  const rows = await gateway.instances(a, "lightsail", region);
  console.log(
    "lightsail " + region + ": " + rows.length + " instances; pagination OK",
  );
} catch (e) {
  console.error(scrubError(e));
  process.exitCode = 1;
} finally {
  gateway?.invalidate();
  store?.close();
}
