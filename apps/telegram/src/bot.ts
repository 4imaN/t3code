// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone Node process.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  MessageId,
  type OrchestrationProjectShell,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";

import { type Action, Actions, clip, describe } from "./actions.ts";
import { bold, concat } from "./richText.ts";
import type { StateStore } from "./state.ts";
import type { T3 } from "./t3.ts";
import {
  INERT_BUTTON,
  type Telegram,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate,
  type TelegramUser,
} from "./telegram.ts";
import { activeRun, runActivity } from "./threadView.ts";
import { type Services, ThreadWatcher } from "./watcher.ts";

const MODE_LABELS: Record<RuntimeMode, string> = {
  "approval-required": "Ask before commands and edits",
  "auto-accept-edits": "Allow edits, ask before commands",
  auto: "Let the agent decide when to ask",
  "full-access": "Full access, never ask",
};
const PROJECT_LIMIT = 50;
const THREAD_LIMIT = 12;

export const COMMANDS = [
  { command: "new", description: "Start a new thread" },
  { command: "threads", description: "Continue an existing thread" },
  { command: "projects", description: "Switch project" },
  { command: "stop", description: "Stop the running turn" },
  { command: "status", description: "Show the current thread" },
  { command: "mode", description: "Choose when new threads ask for approval" },
  { command: "help", description: "Show what this bot can do" },
];

interface Prompt {
  readonly messageId: number;
  readonly text: string;
}

export function isAllowed(
  user: TelegramUser | undefined,
  chat: TelegramMessage["chat"] | undefined,
  allowed: ReadonlySet<number>,
): boolean {
  return user !== undefined && chat?.type === "private" && allowed.has(user.id);
}

export class Bot {
  readonly #services: Services;
  readonly #allowed: ReadonlySet<number>;
  readonly #botId: number;
  readonly #watchers = new Map<number, ThreadWatcher>();
  readonly #waitingForProject = new Map<number, Prompt>();

  constructor(options: {
    readonly telegram: Telegram;
    readonly t3: T3;
    readonly state: StateStore;
    readonly allowed: ReadonlySet<number>;
    readonly botId: number;
  }) {
    const { telegram, t3, state } = options;
    this.#services = { telegram, t3, state, actions: new Actions() };
    this.#allowed = options.allowed;
    this.#botId = options.botId;
  }

  resume(): void {
    const { state } = this.#services;
    for (const chatId of state.chatIds()) {
      const { threadId } = state.chat(chatId);
      if (threadId !== undefined && this.#allowed.has(chatId)) this.#watch(chatId, threadId);
    }
  }

  close(): void {
    for (const watcher of this.#watchers.values()) watcher.close();
    this.#watchers.clear();
  }

  async handle(update: TelegramUpdate): Promise<void> {
    const { message, callback_query: callback } = update;
    const user = message?.from ?? callback?.from;
    const chat = message?.chat ?? callback?.message?.chat;
    if (user === undefined || !isAllowed(user, chat, this.#allowed)) {
      if (user !== undefined) console.warn(`Ignored Telegram user ${user.id} (not allowed).`);
      return;
    }
    try {
      if (message !== undefined) await this.#onMessage(user.id, message);
      else if (callback !== undefined) await this.#onCallback(user.id, callback);
    } catch (error) {
      console.error(describe(error));
      await this.#send(user.id, `That did not work: ${describe(error)}`);
    }
  }

  #send(...input: Parameters<Telegram["send"]>): Promise<number> {
    return this.#services.telegram.send(...input);
  }

  async #onMessage(chatId: number, message: TelegramMessage): Promise<void> {
    const text = message.text?.trim();
    if (!text) {
      await this.#send(chatId, "Only text messages work here for now.");
      return;
    }
    const match = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]+))?$/i.exec(text);
    if (match === null) {
      await this.#onText(chatId, { messageId: message.message_id, text });
      return;
    }
    const argument = match[2]?.trim() ?? "";
    switch (match[1]?.toLowerCase()) {
      case "start":
      case "help":
        await this.#send(
          chatId,
          concat(
            bold("Unofficial Telegram client for your T3 Code server"),
            "\n\nJust send a message. It goes to the current thread, or starts one.\n\n",
            COMMANDS.map(({ command, description }) => `/${command} - ${description}`).join("\n"),
          ),
        );
        return;
      case "new":
        this.#leaveThread(chatId);
        if (argument === "") await this.#send(chatId, "What should the agent do?");
        else await this.#launch(chatId, { messageId: message.message_id, text: argument });
        return;
      case "projects":
        await this.#listProjects(chatId, "Choose a project:");
        return;
      case "threads":
        await this.#listThreads(chatId);
        return;
      case "status":
        await this.#status(chatId);
        return;
      case "stop":
        await this.#stop(chatId);
        return;
      case "mode":
        await this.#listModes(chatId);
        return;
      default:
        await this.#send(chatId, "Unknown command. Send /help for the list.");
    }
  }

  async #onText(chatId: number, prompt: Prompt): Promise<void> {
    const { state, t3 } = this.#services;
    const watcher = this.#watchers.get(chatId);
    if (watcher?.isAsking) {
      await watcher.answerWithText(prompt.text);
      return;
    }
    const { threadId } = state.chat(chatId);
    if (threadId === undefined) {
      await this.#launch(chatId, prompt);
      return;
    }
    await t3.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(this.#stableId(chatId, prompt)),
      createdBy: "user",
      creationSource: "web",
      threadId,
      messageId: MessageId.make(this.#stableId(chatId, prompt)),
      text: prompt.text,
      attachments: [],
      deliveryIntent: "auto",
      dispatchMode: { type: "start_immediately" },
    });
  }

  async #openProjects(): Promise<ReadonlyArray<OrchestrationProjectShell>> {
    const { projects } = await this.#services.t3.shell();
    return projects.filter((project) => (project.archivedAt ?? null) === null);
  }

  async #launch(chatId: number, prompt: Prompt): Promise<void> {
    const { state, t3 } = this.#services;
    const chat = state.chat(chatId);
    const [projects, defaultModel] = await Promise.all([this.#openProjects(), t3.defaultModel()]);
    const project =
      projects.length === 1
        ? projects[0]
        : projects.find((candidate) => candidate.id === chat.projectId);
    if (project === undefined) {
      this.#waitingForProject.set(chatId, prompt);
      await this.#showProjects(chatId, "Which project is this for?", projects);
      return;
    }
    const modelSelection = project.defaultModelSelection ?? defaultModel;
    if (modelSelection === null) {
      await this.#send(chatId, "No agent is ready. Sign in to one in T3 Code first.");
      return;
    }
    const { threadId } = await t3.launch({
      commandId: CommandId.make(this.#stableId(chatId, prompt)),
      creationSource: "web",
      projectId: project.id,
      title: clip(prompt.text.split("\n")[0] ?? prompt.text, 80),
      generateTitle: true,
      modelSelection,
      runtimeMode: chat.runtimeMode,
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: MessageId.make(this.#stableId(chatId, prompt)),
        text: prompt.text,
        attachments: [],
      },
    });
    chat.projectId = project.id;
    this.#selectThread(chatId, threadId, 0);
    await this.#send(
      chatId,
      concat(bold(project.title), `  ${modelSelection.model}\n${MODE_LABELS[chat.runtimeMode]}`),
    );
  }

  async #listProjects(chatId: number, title: string): Promise<void> {
    this.#waitingForProject.delete(chatId);
    await this.#showProjects(chatId, title, await this.#openProjects());
  }

  async #showProjects(
    chatId: number,
    title: string,
    projects: ReadonlyArray<OrchestrationProjectShell>,
  ): Promise<void> {
    if (projects.length === 0) {
      await this.#send(chatId, "No projects yet. Add one in T3 Code first.");
      return;
    }
    await this.#send(
      chatId,
      title,
      projects
        .slice(0, PROJECT_LIMIT)
        .map((project) => [
          this.#button(chatId, project.title, { type: "project", projectId: project.id }),
        ]),
    );
  }

  async #listThreads(chatId: number): Promise<void> {
    const { t3, state } = this.#services;
    const { projectId } = state.chat(chatId);
    const { threads } = await t3.shell();
    const recent = threads
      .filter(
        (thread) =>
          thread.archivedAt === null &&
          thread.lineage.parentThreadId === null &&
          (projectId === undefined || thread.projectId === projectId),
      )
      .sort((a, b) => b.updatedAt.epochMilliseconds - a.updatedAt.epochMilliseconds)
      .slice(0, THREAD_LIMIT);
    if (recent.length === 0) {
      await this.#send(chatId, "No threads here yet. Send a message to start one.");
      return;
    }
    await this.#send(
      chatId,
      "Recent threads:",
      recent.map(({ id, title, projectId: owner }) => [
        this.#button(chatId, title, { type: "thread", threadId: id, projectId: owner }),
      ]),
    );
  }

  async #listModes(chatId: number): Promise<void> {
    const current = this.#services.state.chat(chatId).runtimeMode;
    await this.#send(
      chatId,
      "When should new threads ask you?",
      (Object.keys(MODE_LABELS) as Array<RuntimeMode>).map((mode) => [
        this.#button(chatId, `${mode === current ? "✓ " : ""}${MODE_LABELS[mode]}`, {
          type: "mode",
          mode,
        }),
      ]),
    );
  }

  async #status(chatId: number): Promise<void> {
    const watcher = this.#watchers.get(chatId);
    if (watcher === undefined) {
      await this.#send(chatId, "No thread selected. Send a message to start one.");
      return;
    }
    const { projection } = watcher;
    if (projection === null) {
      await this.#send(chatId, "Still loading this thread from T3 Code.");
      return;
    }
    const { thread } = projection;
    const run = activeRun(projection);
    const activity = run === undefined ? "Idle" : clip(runActivity(projection, run), 500);
    await this.#send(
      chatId,
      concat(
        bold(thread.title),
        `\n${thread.modelSelection.model}\n${MODE_LABELS[thread.runtimeMode]}\n\n${activity}`,
      ),
    );
  }

  async #stop(chatId: number): Promise<void> {
    const watcher = this.#watchers.get(chatId);
    const run = watcher?.projection ? activeRun(watcher.projection) : undefined;
    if (watcher === undefined || run === undefined) {
      await this.#send(chatId, "Nothing is running.");
      return;
    }
    await this.#services.t3.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make(NodeCrypto.randomUUID()),
      threadId: watcher.threadId,
      runId: run.id,
      holdQueue: true,
    });
  }

  async #onCallback(chatId: number, callback: TelegramCallbackQuery): Promise<void> {
    const { telegram, actions } = this.#services;
    const token = callback.data ?? "";
    const action = actions.find(chatId, token);
    if (action === undefined) {
      const text = token === INERT_BUTTON ? undefined : "This button has expired.";
      await telegram.answerCallback(callback.id, text);
      return;
    }
    await Promise.all([
      telegram.answerCallback(callback.id),
      this.#onAction(chatId, action, callback.message?.message_id ?? 0),
    ]);
  }

  async #onAction(chatId: number, action: Action, messageId: number): Promise<void> {
    const { telegram, t3, state, actions } = this.#services;
    const mark = (label: string) => telegram.replaceButtons(chatId, messageId, `✓ ${label}`);
    switch (action.type) {
      case "project": {
        const prompt = this.#waitingForProject.get(chatId);
        this.#waitingForProject.delete(chatId);
        state.chat(chatId).projectId = action.projectId;
        this.#leaveThread(chatId);
        if (prompt !== undefined) await this.#launch(chatId, prompt);
        else await this.#send(chatId, "What should the agent do?");
        return;
      }
      case "thread":
        state.chat(chatId).projectId = action.projectId;
        this.#selectThread(chatId, action.threadId, undefined);
        return;
      case "mode":
        state.chat(chatId).runtimeMode = action.mode;
        state.save();
        await mark(MODE_LABELS[action.mode]);
        return;
      case "approval":
        await t3.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(NodeCrypto.randomUUID()),
          threadId: action.threadId,
          requestId: action.requestId,
          decision: action.decision,
        });
        this.#watchers.get(chatId)?.markAnswered(action.requestId);
        actions.dropRequest(action.requestId);
        await mark(action.label);
        return;
      case "answer":
        if (!(await this.#watchers.get(chatId)?.answerWithButton(action))) {
          await this.#send(chatId, "That question was already answered.");
        }
        return;
    }
  }

  #selectThread(chatId: number, threadId: ThreadId, deliveredOrdinal: number | undefined): void {
    const { state } = this.#services;
    const chat = state.chat(chatId);
    chat.threadId = threadId;
    if (deliveredOrdinal === undefined) delete chat.deliveredOrdinal;
    else chat.deliveredOrdinal = deliveredOrdinal;
    state.save();
    this.#watch(chatId, threadId);
  }

  #leaveThread(chatId: number): void {
    const { state } = this.#services;
    const chat = state.chat(chatId);
    delete chat.threadId;
    delete chat.deliveredOrdinal;
    state.save();
    this.#watchers.get(chatId)?.close();
    this.#watchers.delete(chatId);
  }

  #watch(chatId: number, threadId: ThreadId): void {
    this.#watchers.get(chatId)?.close();
    this.#watchers.set(chatId, new ThreadWatcher(this.#services, chatId, threadId));
  }

  #button(chatId: number, label: string, action: Action) {
    return this.#services.actions.button(chatId, label, action);
  }

  #stableId(chatId: number, { messageId }: Prompt): string {
    return `telegram:${this.#botId}:${chatId}:${messageId}`;
  }
}
