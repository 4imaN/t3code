import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  approvalTextParts,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ProviderApprovalOption } from "@t3tools/contracts";

import { bold, concat, pre, type RichText } from "./richText.ts";

type Question = ThreadPendingUserInput["questions"][number];

const APPROVAL_TEXT_MAX = 12_000;
const DEFAULT_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
];

export function approvalPrompt(approval: ThreadPendingApproval): {
  readonly content: RichText;
  readonly options: ReadonlyArray<ProviderApprovalOption>;
} {
  const detail = approval.detail ?? "";
  const shown = approvalTextParts(detail.slice(0, APPROVAL_TEXT_MAX))
    .parts.map((part) => (part.named ? `[${part.text}]` : part.text))
    .join("");
  const canApprove = detail !== "" && detail.length <= APPROVAL_TEXT_MAX;
  const options = approval.options ?? DEFAULT_OPTIONS;
  const hooks = approval.pushHooks;
  const notes = [
    ...(hooks === undefined
      ? []
      : [
          `Branch: ${hooks.branch}`,
          ...hooks.files.map((file) => `Hook file: ${file}`),
          ...hooks.commands.map((hook) => `Hook ${hook.name}: ${hook.command}`),
        ]),
    ...(approval.reason ? [`Reason: ${approval.reason}`] : []),
    ...options.flatMap((option) => (option.warning ? [`${option.label}: ${option.warning}`] : [])),
    ...(canApprove ? [] : ["Open T3 Code to review and approve this one."]),
  ];
  const kind = `${approval.requestKind}${approval.appName ? `, ${approval.appName}` : ""}`;
  return {
    content: concat(
      bold(`Approval needed (${kind})`),
      "\n",
      shown === "" ? "T3 Code sent no details for this request." : pre(shown),
      notes.length === 0 ? "" : `\n${notes.join("\n")}`,
    ),
    options: options.filter((option) => canApprove || option.decision === "decline"),
  };
}

export function questionPrompt(question: Question, index: number, total: number): RichText {
  const hint = question.multiSelect
    ? "\n\nReply with the numbers you want, such as 1, 3."
    : question.allowCustomAnswer !== false
      ? "\n\nTap an option or reply with your own answer."
      : "";
  return concat(
    bold(total > 1 ? `${question.header} (${index + 1} of ${total})` : question.header),
    `\n${question.question}\n`,
    ...question.options.map((option, position) =>
      option.description === option.label
        ? `\n${position + 1}. ${option.label}`
        : `\n${position + 1}. ${option.label}: ${option.description}`,
    ),
    hint,
  );
}

export function textAnswer(
  question: Question,
  text: string,
): PendingUserInputDraftAnswer | undefined {
  const numbers = /^\d+(?:[\s,]+\d+)*$/.test(text) ? text.split(/[\s,]+/).map(Number) : [];
  const picked = numbers.flatMap((number) => {
    const option = question.options[number - 1];
    return option === undefined ? [] : [option.value ?? option.label];
  });
  const allPicked = picked.length > 0 && picked.length === numbers.length;
  if (allPicked && (question.multiSelect || picked.length === 1)) {
    return { selectedOptionValues: picked };
  }
  return question.allowCustomAnswer === false ? undefined : { customAnswer: text };
}
