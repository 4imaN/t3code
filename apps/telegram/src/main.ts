// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone Node process.
import * as NodeTimersPromises from "node:timers/promises";

import { describe } from "./actions.ts";
import { Bot, COMMANDS } from "./bot.ts";
import { parseConfig, readEnv } from "./config.ts";
import { StateStore } from "./state.ts";
import { T3 } from "./t3.ts";
import { Telegram, TelegramError } from "./telegram.ts";

const POLL_RETRY_MS = 3_000;

export async function main(): Promise<void> {
  const config = parseConfig(readEnv());
  const t3 = new T3(config.t3Url, config.t3Token);
  const telegram = new Telegram(config.botToken);
  const [me] = await Promise.all([telegram.getMe(), t3.verify()]);
  telegram.setCommands(COMMANDS).catch((error: unknown) => console.error(describe(error)));

  const bot = new Bot({
    telegram,
    t3,
    state: new StateStore(config.statePath),
    allowed: config.allowedUserIds,
    botId: me.id,
  });
  bot.resume();
  console.log(`Ready. Message https://t.me/${me.username}. Press Ctrl+C to stop.`);

  const shutdown = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => shutdown.abort());
  }

  let offset = 0;
  while (!shutdown.signal.aborted) {
    try {
      for (const update of await telegram.getUpdates(offset, shutdown.signal)) {
        await bot.handle(update);
        offset = update.update_id + 1;
      }
    } catch (error) {
      if (shutdown.signal.aborted) break;
      if (error instanceof TelegramError && (error.code === 401 || error.code === 409)) throw error;
      console.error(describe(error));
      await NodeTimersPromises.setTimeout(POLL_RETRY_MS, undefined, {
        signal: shutdown.signal,
      }).catch(() => undefined);
    }
  }
  bot.close();
  await t3.close();
  telegram.close();
}
