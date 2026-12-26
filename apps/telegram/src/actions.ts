// oxlint-disable effecttsgo/node-builtin-import -- Standalone Node process.
import * as NodeCrypto from "node:crypto";

import type {
  ProjectId,
  ProviderApprovalDecision,
  RuntimeMode,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";

import type { InlineButton } from "./telegram.ts";

export type Action =
  | { readonly type: "project"; readonly projectId: ProjectId }
  | { readonly type: "thread"; readonly threadId: ThreadId; readonly projectId: ProjectId }
  | { readonly type: "mode"; readonly mode: RuntimeMode }
  | {
      readonly type: "approval";
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly decision: ProviderApprovalDecision;
      readonly label: string;
    }
  | {
      readonly type: "answer";
      readonly requestId: RuntimeRequestId;
      readonly questionId: string;
      readonly value: string | null;
      readonly label: string;
    };

export const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

export const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export class Actions {
  readonly #entries = new Map<string, { readonly chatId: number; readonly action: Action }>();

  button(chatId: number, label: string, action: Action): InlineButton {
    const token = NodeCrypto.randomBytes(12).toString("base64url");
    this.#entries.set(token, { chatId, action });
    return { text: clip(label, 60), callback_data: token };
  }

  find(chatId: number, token: string): Action | undefined {
    const entry = this.#entries.get(token);
    return entry?.chatId === chatId ? entry.action : undefined;
  }

  dropRequest(requestId: string): void {
    for (const [token, { action }] of this.#entries) {
      if ("requestId" in action && action.requestId === requestId) this.#entries.delete(token);
    }
  }
}
