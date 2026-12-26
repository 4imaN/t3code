// oxlint-disable effecttsgo/node-builtin-import -- Standalone Node process.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ProjectId, RuntimeMode, ThreadId } from "@t3tools/contracts";

export interface ChatState {
  projectId?: ProjectId;
  threadId?: ThreadId;
  deliveredOrdinal?: number;
  runtimeMode: RuntimeMode;
}

export class StateStore {
  readonly #path: string;
  readonly #chats: Record<string, ChatState>;

  constructor(path: string) {
    this.#path = path;
    this.#chats = NodeFS.existsSync(path)
      ? (JSON.parse(NodeFS.readFileSync(path, "utf8")) as Record<string, ChatState>)
      : {};
  }

  chat(chatId: number): ChatState {
    return (this.#chats[chatId] ??= { runtimeMode: "approval-required" });
  }

  chatIds(): Array<number> {
    return Object.keys(this.#chats).map(Number);
  }

  save(): void {
    NodeFS.mkdirSync(NodePath.dirname(this.#path), { recursive: true });
    const temporary = `${this.#path}.tmp`;
    NodeFS.writeFileSync(temporary, JSON.stringify(this.#chats, null, 2), { mode: 0o600 });
    NodeFS.renameSync(temporary, this.#path);
  }
}
