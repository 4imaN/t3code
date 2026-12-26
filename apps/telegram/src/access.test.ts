import { describe, expect, it } from "vite-plus/test";

import { isAllowed } from "./bot.ts";
import { parseAllowedUserIds, parseT3Url } from "./config.ts";
import { approvalPrompt } from "./prompts.ts";
import { fromMarkdown, plain, split } from "./richText.ts";

describe("access", () => {
  const allowed = parseAllowedUserIds("42, 7");
  const direct = { id: 42, type: "private" };

  it("admits only listed users in private chats", () => {
    expect(isAllowed({ id: 42 }, direct, allowed)).toBe(true);
    expect(isAllowed({ id: 43 }, { id: 43, type: "private" }, allowed)).toBe(false);
    expect(isAllowed({ id: 42 }, { id: -100, type: "group" }, allowed)).toBe(false);
    expect(isAllowed(undefined, direct, allowed)).toBe(false);
    expect(isAllowed({ id: 42 }, undefined, allowed)).toBe(false);
  });

  it("admits nobody when the list is empty and rejects malformed ids", () => {
    expect(isAllowed({ id: 42 }, direct, parseAllowedUserIds(""))).toBe(false);
    expect(() => parseAllowedUserIds("@someone")).toThrow();
    expect(() => parseAllowedUserIds("-42")).toThrow();
  });

  it("never sends the token over plain http to another machine", () => {
    expect(parseT3Url("http://127.0.0.1:3773/")).toBe("http://127.0.0.1:3773");
    expect(parseT3Url("https://box.example")).toBe("https://box.example");
    expect(() => parseT3Url("http://192.168.1.10:3773")).toThrow();
    expect(() => parseT3Url("http://localhost.example")).toThrow();
  });
});

describe("approvals", () => {
  const request = {
    requestId: "r" as never,
    requestKind: "command",
    createdAt: "",
    responseCapability: "live",
  } as const;

  it("shows commands verbatim, names hidden characters, and blocks approval of unseen text", () => {
    const command = "echo **not bold** `x`\u202E; rm -rf build";
    const { content, options } = approvalPrompt({ ...request, detail: command });
    expect(content.text).toContain("echo **not bold** `x`[U+202E]; rm -rf build");
    expect(options.map((option) => option.decision)).toEqual(["decline", "accept"]);
    const long = approvalPrompt({ ...request, detail: "a".repeat(12_001) });
    expect(long.options.map((option) => option.decision)).toEqual(["decline"]);
    expect(approvalPrompt(request).options.map((option) => option.decision)).toEqual(["decline"]);
  });
});

describe("messages", () => {
  const spans = ({ text, entities }: ReturnType<typeof fromMarkdown>) =>
    entities.map((entity) => [
      entity.type,
      text.slice(entity.offset, entity.offset + entity.length),
    ]);

  it("keeps every character of a long command within the limit", () => {
    const command = `${"a".repeat(4095)}😀${"b".repeat(5000)}; rm -rf build`;
    const parts = split(plain(command));
    expect(parts.every((part) => part.text.length <= 4096)).toBe(true);
    expect(parts.map((part) => part.text).join("")).toBe(command);
  });

  it("styles markdown and keeps the styling across a split", () => {
    expect(spans(fromMarkdown("# Hi\n- **a** 😀 `b`\n```ts\nx ** y ** z\n```"))).toEqual([
      ["bold", "Hi"],
      ["bold", "a"],
      ["code", "b"],
      ["pre", "x ** y ** z"],
    ]);
    const parts = split(fromMarkdown(`intro\n\`\`\`\n${"line\n".repeat(1500)}\`\`\``));
    expect(parts.length).toBe(2);
    expect(parts.map((part) => part.entities.map((entity) => entity.type))).toEqual([
      ["pre"],
      ["pre"],
    ]);
  });
});
