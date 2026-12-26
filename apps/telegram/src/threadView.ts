import type { OrchestrationV2Run, OrchestrationV2ThreadProjection } from "@t3tools/contracts";

type Projection = OrchestrationV2ThreadProjection;

const TERMINAL = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const ACTIVE = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export function finishedRunsAfter(projection: Projection, ordinal: number) {
  return projection.runs
    .filter((run) => run.ordinal > ordinal && TERMINAL.has(run.status))
    .sort((a, b) => a.ordinal - b.ordinal);
}

export function activeRun(projection: Projection) {
  return projection.runs.findLast((run) => ACTIVE.has(run.status));
}

export function runAnswer(projection: Projection, run: OrchestrationV2Run): string {
  const message = projection.messages.findLast(
    (entry) => entry.runId === run.id && entry.role === "assistant" && entry.text.trim() !== "",
  );
  return message?.text.trim() ?? "";
}

export function isAnswerSettled(projection: Projection, run: OrchestrationV2Run): boolean {
  if (run.status !== "completed") return true;
  const messages = projection.messages.filter(
    (entry) => entry.runId === run.id && entry.role === "assistant",
  );
  return messages.length > 0 && messages.every((entry) => !entry.streaming);
}

export function runFailure(projection: Projection, run: OrchestrationV2Run): string | undefined {
  const item = projection.turnItems.findLast(
    (entry) => entry.type === "error" && entry.runId === run.id,
  );
  return item?.type === "error" ? item.failure.message : undefined;
}

export function runActivity(projection: Projection, run: OrchestrationV2Run): string {
  const latest = projection.turnItems.findLast((entry) => entry.runId === run.id);
  switch (latest?.type) {
    case "command_execution":
      return `Running: ${latest.input}`;
    case "file_change":
      return `Editing ${latest.fileName}`;
    case "assistant_message":
      return latest.text.trim() || "Writing";
    case "approval_request":
    case "user_input_request":
      return latest.status === "waiting" ? "Waiting for you" : "Working";
    default:
      return "Thinking";
  }
}
