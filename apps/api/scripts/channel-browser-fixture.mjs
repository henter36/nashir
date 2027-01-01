// Test-only role fixture. Never part of the server bootstrap or a production auth path.
import process from "node:process";
import { URL } from "node:url";
import { buildApp } from "../src/app.ts";
import {
  createLocalE2eAuthGuardHook,
  createLocalE2eWorkspaceMembershipResolver
} from "../src/local-e2e-auth.ts";
import {
  createLocalProductRuntimeDependencies,
  LOCAL_PRODUCT_RUNTIME_REQUEST_ENV
} from "../src/local-product-runtime.ts";
if (
  process.env.NODE_ENV !== "test" ||
  process.env.NASHIR_CHANNEL_BROWSER_TEST !== "1"
)
  throw new Error("Explicit isolated channel browser test required");
const url = new URL(process.env.TEST_DATABASE_URL ?? "");
if (
  url.protocol !== "postgresql:" ||
  url.hostname !== "127.0.0.1" ||
  !/^\/nashir_channels_ui_test_\d+$/.test(url.pathname)
)
  throw new Error("Isolated loopback channel browser DB required");
const membership = createLocalE2eWorkspaceMembershipResolver();
const runtime = createLocalProductRuntimeDependencies({
  env: {
    NODE_ENV: "test",
    DATABASE_URL: url.toString(),
    [LOCAL_PRODUCT_RUNTIME_REQUEST_ENV]: "1"
  },
  workspaceMembershipResolver: async (input) => {
    const result = await membership(input);
    if (result.outcome !== "member") return result;
    // Fixed actor/workspace fixtures, no role header or client role assignment.
    const owner =
      (input.actorId === "channel-browser-owner" &&
        input.workspaceId === "workspace-a") ||
      (input.actorId === "channel-browser-foreign" &&
        input.workspaceId === "workspace-b");
    return { outcome: "member", role: owner ? "owner" : undefined };
  }
});
const app = buildApp({
  logger: false,
  localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
  ...runtime.buildAppOptions
});
async function close() {
  await app.close();
  await runtime.close();
}
process.once("SIGTERM", () => void close());
try {
  await app.listen({ host: "127.0.0.1", port: 5050 });
} catch (error) {
  await close();
  throw error;
}
