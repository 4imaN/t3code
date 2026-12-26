// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-fetch -- Standalone Node process.
import * as NodeCrypto from "node:crypto";
import * as NodeReadlinePromises from "node:readline/promises";
import * as NodeStream from "node:stream";

import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts";

import { describe } from "./actions.ts";
import { DEFAULT_T3_URL, type Env, parseT3Url, readEnv, writeEnv } from "./config.ts";
import { Telegram } from "./telegram.ts";

async function ask(question: string, hidden = false): Promise<string> {
  process.stdout.write(question);
  const silent = new NodeStream.Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = NodeReadlinePromises.createInterface({
    input: process.stdin,
    output: hidden ? silent : process.stdout,
    terminal: process.stdin.isTTY,
  });
  const closed = new AbortController();
  reader.once("close", () => closed.abort());
  try {
    return (await reader.question("", { signal: closed.signal })).trim();
  } catch {
    throw new Error("Setup was cancelled.");
  } finally {
    reader.close();
    if (hidden) process.stdout.write("\n");
  }
}

async function untilValid<A>(attempt: () => Promise<A>): Promise<A> {
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!process.stdin.isTTY || describe(error) === "Setup was cancelled.") throw error;
      console.log(`  ${describe(error)}`);
    }
  }
}

export async function exchangePairingCode(url: string, code: string): Promise<string> {
  const response = await fetch(new URL("/oauth/token", url), {
    method: "POST",
    body: new URLSearchParams({
      grant_type: AuthTokenExchangeGrantType,
      subject_token: code,
      subject_token_type: AuthEnvironmentBootstrapTokenType,
      requested_token_type: AuthAccessTokenType,
      scope: `${AuthOrchestrationReadScope} ${AuthOrchestrationOperateScope}`,
      client_label: "Telegram bot",
    }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Error(`T3 Code did not answer at ${url}. Open it, then try again.`);
  });
  if (!response.ok) throw new Error("T3 Code refused that code. Create a new one.");
  return ((await response.json()) as { readonly access_token: string }).access_token;
}

export async function waitForOwner(telegram: Telegram, secret: string): Promise<number> {
  let offset = 0;
  for (;;) {
    const updates = await telegram.getUpdates(offset, new AbortController().signal);
    for (const { update_id: id, message } of updates) {
      offset = id + 1;
      if (message?.chat.type !== "private" || message.text !== `/start ${secret}`) continue;
      if (message.from !== undefined) return message.from.id;
    }
  }
}

export async function setup(): Promise<void> {
  const env: Env = { T3_URL: DEFAULT_T3_URL, ...readEnv() };
  const url = parseT3Url(env["T3_URL"] || DEFAULT_T3_URL);
  console.log("Set up the Telegram bot. This takes three steps.\n");

  console.log("1. In Telegram, send /newbot to @BotFather and copy the token it gives you.");
  const { telegram, username } = await untilValid(async () => {
    const saved = env["TELEGRAM_BOT_TOKEN"];
    const token =
      (await ask(`   Bot token (hidden${saved ? ", Enter keeps the saved one" : ""}): `, true)) ||
      saved;
    if (!token) throw new Error("A bot token is needed.");
    const candidate = new Telegram(token);
    const me = await candidate.getMe();
    env["TELEGRAM_BOT_TOKEN"] = token;
    return { telegram: candidate, username: me.username };
  });
  writeEnv(env);
  console.log(`   Found @${username}.\n`);

  console.log("2. In T3 Code, open Settings, then Sharing & access, and create a pairing code.");
  env["T3_TOKEN"] = await untilValid(async () =>
    exchangePairingCode(url, await ask("   Pairing code: ")),
  );
  writeEnv(env);
  console.log("   Paired. The bot can read and run threads, and nothing else.\n");

  const secret = NodeCrypto.randomBytes(16).toString("base64url");
  console.log("3. Open this private link on your phone or computer and press Start:");
  console.log(`   https://t.me/${username}?start=${secret}`);
  env["TELEGRAM_ALLOWED_USER_IDS"] = String(await waitForOwner(telegram, secret));
  writeEnv(env);
  telegram.close();
  console.log("   Linked. Only your account can use this bot.\n");
}
