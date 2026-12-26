// oxlint-disable effecttsgo/global-console -- Standalone Node process.
import * as NodeModule from "node:module";

import { isConfigured, readEnv } from "./config.ts";

NodeModule.enableCompileCache();

try {
  if (process.argv[2] === "setup" || !isConfigured(readEnv())) {
    const { setup } = await import("./setup.ts");
    await setup();
  }
  const { main } = await import("./main.ts");
  await main();
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
