// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- Standalone Node process.
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";

import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  derivePendingThreadRequests,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from "@t3tools/client-runtime/state/thread-stream";
import {
  CommandId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";

import { type Action, type Actions, clip, describe } from "./actions.ts";
import { approvalPrompt, questionPrompt, textAnswer } from "./prompts.ts";
import { bold, concat, fromMarkdown } from "./richText.ts";
import type { StateStore } from "./state.ts";
import type { T3 } from "./t3.ts";
import type { Telegram } from "./telegram.ts";
import {
  activeRun,
  finishedRunsAfter,
  isAnswerSettled,
  runActivity,
  runAnswer,
  runFailure,
} from "./threadView.ts";

const PROGRESS_INTERVAL_MS = 1_000;
const TYPING_INTERVAL_MS = 4_000;
const INCOMPLETE_WAIT_MS = 1_000;
const RETRY_DELAY_MS = 5_000;

export interface Services {
  readonly telegram: Telegram;
  readonly t3: T3;
  readonly state: StateStore;
  readonly actions: Actions;
}

interface OpenQuestion {
  readonly input: ThreadPendingUserInput;
  drafts: Record<string, PendingUserInputDraftAnswer>;
  index: number;
  messageId: number;
}

export class ThreadWatcher {
  readonly threadId: ThreadId;
  readonly #services: Services;
  readonly #chatId: number;
  readonly #stop: () => void;
  readonly #typing: NodeJS.Timeout;
  readonly #prompts = new Map<string, { readonly messageId: number; answered: boolean }>();
  readonly #incomplete = new Map<string, "waiting" | "overdue">();
  #stream = initialThreadStreamState;
  #question: OpenQuestion | undefined;
  #closed = false;
  #delivering = false;
  #deliverAgain = false;
  #reporting = false;

  constructor(services: Services, chatId: number, threadId: ThreadId) {
    this.#services = services;
    this.#chatId = chatId;
    this.threadId = threadId;
    this.#stop = services.t3.watchThread(
      threadId,
      (item) => {
        this.#stream = applyThreadStreamItem(this.#stream, item);
        void this.#deliver();
        void this.#report();
      },
      (error) => console.error(`Thread stream: ${describe(error)}`),
    );
    this.#typing = setInterval(() => this.#showTyping(), TYPING_INTERVAL_MS);
  }

  get projection(): OrchestrationV2ThreadProjection | null {
    return this.#stream.projection;
  }

  get isAsking(): boolean {
    return this.#question !== undefined;
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#typing);
    this.#stop();
  }

  markAnswered(requestId: string): void {
    const prompt = this.#prompts.get(requestId);
    if (prompt !== undefined) prompt.answered = true;
  }

  async answerWithText(text: string): Promise<void> {
    const open = this.#question;
    const question = open?.input.questions[open.index];
    if (open === undefined || question === undefined) return;
    const draft = textAnswer(question, text);
    if (draft === undefined) {
      await this.#services.telegram.send(this.#chatId, "Choose one of the listed options.");
      return;
    }
    open.drafts[question.id] = draft;
    await this.#advance(open, clip(text, 40));
  }

  async answerWithButton(action: Extract<Action, { type: "answer" }>): Promise<boolean> {
    const open = this.#question;
    const question = open?.input.questions[open.index];
    if (open?.input.requestId !== action.requestId || question?.id !== action.questionId) {
      return false;
    }
    if (action.value !== null) {
      open.drafts[question.id] = { selectedOptionValues: [action.value] };
    }
    await this.#advance(open, action.label);
    return true;
  }

  async #advance(open: OpenQuestion, label: string): Promise<void> {
    const { telegram, t3, actions } = this.#services;
    const marked = telegram.replaceButtons(this.#chatId, open.messageId, `✓ ${label}`);
    open.index += 1;
    if (open.index < open.input.questions.length) {
      await Promise.all([marked, this.#ask(open)]);
      return;
    }
    const answers = buildPendingUserInputAnswers(open.input.questions, open.drafts);
    if (answers === null) {
      open.index = 0;
      open.drafts = {};
      await marked;
      await telegram.send(this.#chatId, "A required answer is missing, so let's go again.");
      await this.#ask(open);
      return;
    }
    const { requestId } = open.input;
    this.#question = undefined;
    this.markAnswered(requestId);
    try {
      await Promise.all([
        marked,
        t3.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(NodeCrypto.randomUUID()),
          threadId: this.threadId,
          requestId,
          answers,
        }),
      ]);
      actions.dropRequest(requestId);
    } catch (error) {
      this.#prompts.delete(requestId);
      this.#retryLater();
      throw error;
    }
  }

  async #ask(open: OpenQuestion): Promise<void> {
    const { telegram, actions } = this.#services;
    const question = open.input.questions[open.index];
    if (question === undefined) return;
    const button = (label: string, value: string | null) => [
      actions.button(this.#chatId, label, {
        type: "answer",
        requestId: open.input.requestId,
        questionId: question.id,
        value,
        label,
      }),
    ];
    open.messageId = await telegram.send(
      this.#chatId,
      questionPrompt(question, open.index, open.input.questions.length),
      [
        ...(question.multiSelect
          ? []
          : question.options.map((option) => button(option.label, option.value ?? option.label))),
        ...(question.required === false ? [button("Skip", null)] : []),
      ],
    );
  }

  #retryLater(delay = RETRY_DELAY_MS): void {
    setTimeout(() => void this.#deliver(), delay);
  }

  #shouldWait(id: string): boolean {
    const wait = this.#incomplete.get(id);
    if (wait === undefined) {
      this.#incomplete.set(id, "waiting");
      setTimeout(() => {
        this.#incomplete.set(id, "overdue");
        void this.#deliver();
      }, INCOMPLETE_WAIT_MS);
    }
    return wait !== "overdue";
  }

  async #deliver(): Promise<void> {
    if (this.#closed) return;
    if (this.#delivering) {
      this.#deliverAgain = true;
      return;
    }
    this.#delivering = true;
    try {
      do {
        this.#deliverAgain = false;
        const projection = this.projection;
        if (projection === null) break;
        await this.#deliverRuns(projection);
        if (!this.#closed) await this.#syncRequests(projection);
      } while (this.#deliverAgain && !this.#closed);
    } catch (error) {
      console.error(describe(error));
      this.#retryLater();
    } finally {
      this.#delivering = false;
    }
  }

  async #deliverRuns(projection: OrchestrationV2ThreadProjection): Promise<void> {
    const { telegram, state } = this.#services;
    const chat = state.chat(this.#chatId);
    const setDelivered = (ordinal: number) => {
      chat.deliveredOrdinal = ordinal;
      state.save();
    };
    if (chat.deliveredOrdinal === undefined) {
      const last = finishedRunsAfter(projection, 0).at(-1);
      const answer = last === undefined ? "" : runAnswer(projection, last);
      await telegram.send(
        this.#chatId,
        concat(bold(projection.thread.title), answer && "\n\n", fromMarkdown(answer)),
      );
      if (this.#closed) return;
      setDelivered(last?.ordinal ?? 0);
    }
    for (const run of finishedRunsAfter(projection, chat.deliveredOrdinal ?? 0)) {
      if (!isAnswerSettled(projection, run) && this.#shouldWait(run.id)) return;
      await telegram.send(this.#chatId, this.#outcome(projection, run));
      if (this.#closed) return;
      setDelivered(run.ordinal);
    }
  }

  #outcome(projection: OrchestrationV2ThreadProjection, run: OrchestrationV2Run) {
    const answer = runAnswer(projection, run);
    if (run.status === "completed") return fromMarkdown(answer || "Finished with no reply.");
    const ending =
      run.status === "failed"
        ? `The turn failed: ${runFailure(projection, run) ?? "no reason given"}`
        : "The turn was stopped.";
    return concat(fromMarkdown(answer), answer && "\n\n", bold(ending));
  }

  async #syncRequests(projection: OrchestrationV2ThreadProjection): Promise<void> {
    const { telegram, actions } = this.#services;
    const { approvals, userInputs } = derivePendingThreadRequests(projection);
    const pending = new Set<string>([...approvals, ...userInputs].map((entry) => entry.requestId));
    for (const [requestId, prompt] of this.#prompts) {
      if (pending.has(requestId)) continue;
      this.#prompts.delete(requestId);
      actions.dropRequest(requestId);
      if (this.#question?.input.requestId === requestId) this.#question = undefined;
      if (!prompt.answered) {
        await telegram.replaceButtons(this.#chatId, prompt.messageId, "No longer waiting");
      }
    }
    for (const approval of approvals) {
      if (this.#prompts.has(approval.requestId)) continue;
      if (approval.detail === undefined && this.#shouldWait(approval.requestId)) continue;
      const messageId = await this.#askApproval(approval);
      this.#prompts.set(approval.requestId, { messageId, answered: false });
    }
    const input = userInputs.find((entry) => !this.#prompts.has(entry.requestId));
    if (this.#question !== undefined || input === undefined) return;
    if (input.responseCapability === "not_resumable") {
      const messageId = await telegram.send(
        this.#chatId,
        "The agent's question can no longer be answered.",
      );
      this.#prompts.set(input.requestId, { messageId, answered: true });
      return;
    }
    const open: OpenQuestion = { input, drafts: {}, index: 0, messageId: 0 };
    await this.#ask(open);
    this.#question = open;
    this.#prompts.set(input.requestId, { messageId: open.messageId, answered: false });
  }

  #askApproval(approval: ThreadPendingApproval): Promise<number> {
    const { telegram, actions } = this.#services;
    if (approval.responseCapability !== "live") {
      return telegram.send(this.#chatId, "An approval request can no longer be answered.");
    }
    const { content, options } = approvalPrompt(approval);
    return telegram.send(this.#chatId, content, [
      options.map((option) =>
        actions.button(this.#chatId, option.label, {
          type: "approval",
          threadId: this.threadId,
          requestId: approval.requestId,
          decision: option.decision,
          label: option.label,
        }),
      ),
    ]);
  }

  #currentRun(): OrchestrationV2Run | undefined {
    if (this.#closed || this.projection === null) return undefined;
    return activeRun(this.projection);
  }

  #isWaitingForUser(): boolean {
    return this.projection?.runtimeRequests.some((entry) => entry.status === "pending") ?? false;
  }

  #showTyping(): void {
    if (this.#currentRun() === undefined || this.#isWaitingForUser()) return;
    this.#services.telegram.typing(this.#chatId).catch(() => undefined);
  }

  async #report(): Promise<void> {
    if (this.#reporting || this.#currentRun() === undefined) return;
    this.#reporting = true;
    const { telegram } = this.#services;
    let messageId: number | undefined;
    let shown = "";
    try {
      this.#showTyping();
      await NodeTimersPromises.setTimeout(PROGRESS_INTERVAL_MS);
      for (let run = this.#currentRun(); run !== undefined; run = this.#currentRun()) {
        const text = this.projection === null ? "" : clip(runActivity(this.projection, run), 1_000);
        if (text !== shown && !this.#isWaitingForUser()) {
          if (messageId === undefined) messageId = await telegram.send(this.#chatId, text);
          else await telegram.edit(this.#chatId, messageId, text);
          shown = text;
        }
        await NodeTimersPromises.setTimeout(PROGRESS_INTERVAL_MS);
      }
    } catch (error) {
      console.error(describe(error));
    } finally {
      if (messageId !== undefined) {
        await telegram.remove(this.#chatId, messageId).catch(() => undefined);
      }
      this.#reporting = false;
    }
  }
}
