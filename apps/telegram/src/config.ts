// oxlint-disable effecttsgo/node-builtin-import -- Standalone Node process.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

export interface Config {
  readonly botToken: string;
  readonly allowedUserIds: ReadonlySet<number>;
  readonly t3Url: string;
  readonly t3Token: string;
  readonly statePath: string;
}

export type Env = Record<string, string | undefined>;

const APP_DIR = NodePath.resolve(import.meta.dirname, "..");
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const REQUIRED = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "T3_TOKEN"];
export const DEFAULT_T3_URL = "http://127.0.0.1:3773";
export const ENV_PATH = NodePath.resolve(
  process.env["T3_TELEGRAM_ENV"] ?? NodePath.join(APP_DIR, ".env"),
);

export function readEnv(): Env {
  return NodeFS.existsSync(ENV_PATH)
    ? NodeUtil.parseEnv(NodeFS.readFileSync(ENV_PATH, "utf8"))
    : {};
}

export function writeEnv(env: Env): void {
  const lines = Object.entries(env).map(([name, value]) => `${name}=${value ?? ""}\n`);
  NodeFS.writeFileSync(ENV_PATH, lines.join(""), { mode: 0o600 });
  NodeFS.chmodSync(ENV_PATH, 0o600);
}

export function isConfigured(env: Env): boolean {
  return REQUIRED.every((name) => Boolean(env[name]?.trim()));
}

export function parseAllowedUserIds(raw: string): ReadonlySet<number> {
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return new Set(
    entries.map((entry) => {
      const id = Number(entry);
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error("TELEGRAM_ALLOWED_USER_IDS must be numeric user ids separated by commas.");
      }
      return id;
    }),
  );
}

export function parseT3Url(raw: string): string {
  const url = new URL(raw);
  const secure = url.protocol === "https:";
  if (!secure && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error("T3_URL must use https:// unless it points at this machine.");
  }
  return url.origin;
}

export function parseConfig(env: Env): Config {
  return {
    botToken: env["TELEGRAM_BOT_TOKEN"]?.trim() ?? "",
    allowedUserIds: parseAllowedUserIds(env["TELEGRAM_ALLOWED_USER_IDS"] ?? ""),
    t3Url: parseT3Url(env["T3_URL"]?.trim() || DEFAULT_T3_URL),
    t3Token: env["T3_TOKEN"]?.trim() ?? "",
    statePath: NodePath.resolve(APP_DIR, env["T3_TELEGRAM_STATE"]?.trim() || ".data/state.json"),
  };
}
