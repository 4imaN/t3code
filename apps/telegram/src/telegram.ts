// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Standalone Node process.
import * as NodeHttps from "node:https";
import * as NodeTimersPromises from "node:timers/promises";

import { plain, type RichText, split } from "./richText.ts";

export interface TelegramUser {
  readonly id: number;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly chat: { readonly id: number; readonly type: string };
  readonly from?: TelegramUser;
  readonly text?: string;
}

export interface TelegramCallbackQuery {
  readonly id: string;
  readonly from: TelegramUser;
  readonly message?: TelegramMessage;
  readonly data?: string;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage;
  readonly callback_query?: TelegramCallbackQuery;
}

export interface InlineButton {
  readonly text: string;
  readonly callback_data: string;
}

export type Keyboard = ReadonlyArray<ReadonlyArray<InlineButton>>;

interface ApiResponse {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly description?: string;
  readonly error_code?: number;
  readonly parameters?: { readonly retry_after?: number };
}

const REQUEST_TIMEOUT_MS = 30_000;
const POLL_SECONDS = 50;
const MAX_ATTEMPTS = 4;
export const INERT_BUTTON = "done";

export class TelegramError extends Error {
  readonly code: number | undefined;
  constructor(method: string, description: string, code?: number) {
    super(`Telegram ${method} failed: ${description}`);
    this.code = code;
  }
}

export class Telegram {
  readonly #token: string;
  readonly #agent = new NodeHttps.Agent({ keepAlive: true, scheduling: "lifo" });

  constructor(token: string) {
    this.#token = token;
  }

  #post(method: string, body: string, signal: AbortSignal): Promise<ApiResponse> {
    const { promise, resolve, reject } = Promise.withResolvers<ApiResponse>();
    const request = NodeHttps.request(
      {
        host: "api.telegram.org",
        path: `/bot${this.#token}/${method}`,
        method: "POST",
        agent: this.#agent,
        signal,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (response) => {
        const chunks: Array<Buffer> = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", () => reject(new TelegramError(method, "the reply was cut off")));
        response.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ApiResponse);
          } catch {
            reject(new TelegramError(method, "the reply was not JSON", response.statusCode));
          }
        });
      },
    );
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (request.reusedSocket && error.code === "ECONNRESET") {
        resolve(this.#post(method, body, signal));
      } else {
        reject(new TelegramError(method, error.code ?? error.name));
      }
    });
    request.end(body);
    return promise;
  }

  async #call(method: string, body: object): Promise<unknown> {
    const payload = JSON.stringify(body);
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.#post(method, payload, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      if (response.ok) return response.result;
      const retryAfter = response.parameters?.retry_after;
      if (retryAfter === undefined || attempt >= MAX_ATTEMPTS) {
        throw new TelegramError(
          method,
          response.description ?? "unknown error",
          response.error_code,
        );
      }
      await NodeTimersPromises.setTimeout(retryAfter * 1000);
    }
  }

  async #callIgnoringRejection(method: string, body: object): Promise<void> {
    try {
      await this.#call(method, body);
    } catch (error) {
      if (error instanceof TelegramError && error.code === 400) return;
      throw error;
    }
  }

  async getMe(): Promise<{ readonly id: number; readonly username: string }> {
    return (await this.#call("getMe", {})) as { id: number; username: string };
  }

  async getUpdates(offset: number, signal: AbortSignal): Promise<ReadonlyArray<TelegramUpdate>> {
    const response = await this.#post(
      "getUpdates",
      JSON.stringify({
        offset,
        timeout: POLL_SECONDS,
        allowed_updates: ["message", "callback_query"],
      }),
      AbortSignal.any([signal, AbortSignal.timeout((POLL_SECONDS + 15) * 1000)]),
    );
    if (!response.ok) {
      throw new TelegramError(
        "getUpdates",
        response.description ?? "unknown error",
        response.error_code,
      );
    }
    return response.result as ReadonlyArray<TelegramUpdate>;
  }

  async setCommands(
    commands: ReadonlyArray<{ readonly command: string; readonly description: string }>,
  ): Promise<void> {
    await this.#call("setMyCommands", { commands });
  }

  async send(chatId: number, content: RichText | string, keyboard?: Keyboard): Promise<number> {
    const parts = split(typeof content === "string" ? plain(content) : content);
    let messageId = 0;
    for (const [index, part] of parts.entries()) {
      const result = await this.#call("sendMessage", {
        chat_id: chatId,
        text: part.text,
        entities: part.entities,
        link_preview_options: { is_disabled: true },
        ...(keyboard !== undefined && index === parts.length - 1
          ? { reply_markup: { inline_keyboard: keyboard } }
          : {}),
      });
      messageId = (result as TelegramMessage).message_id;
    }
    return messageId;
  }

  edit(chatId: number, messageId: number, text: string): Promise<void> {
    return this.#callIgnoringRejection("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
    });
  }

  remove(chatId: number, messageId: number): Promise<void> {
    return this.#callIgnoringRejection("deleteMessage", {
      chat_id: chatId,
      message_id: messageId,
    });
  }

  replaceButtons(chatId: number, messageId: number, label: string): Promise<void> {
    return this.#callIgnoringRejection("editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [[{ text: label, callback_data: INERT_BUTTON }]] },
    });
  }

  answerCallback(id: string, text?: string): Promise<void> {
    return this.#callIgnoringRejection("answerCallbackQuery", {
      callback_query_id: id,
      ...(text === undefined ? {} : { text }),
    });
  }

  typing(chatId: number): Promise<void> {
    return this.#callIgnoringRejection("sendChatAction", { chat_id: chatId, action: "typing" });
  }

  close(): void {
    this.#agent.destroy();
  }
}
