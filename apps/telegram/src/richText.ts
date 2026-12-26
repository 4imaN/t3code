export interface Entity {
  readonly type: "bold" | "code" | "pre" | "text_link";
  readonly offset: number;
  readonly length: number;
  readonly url?: string;
}

export interface RichText {
  readonly text: string;
  readonly entities: ReadonlyArray<Entity>;
}

export const MESSAGE_LIMIT = 4096;
const INLINE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

const styled = (text: string, type: Entity["type"], url?: string): RichText => ({
  text,
  entities:
    text === ""
      ? []
      : [{ type, offset: 0, length: text.length, ...(url === undefined ? {} : { url }) }],
});

export const plain = (text: string): RichText => ({ text, entities: [] });
export const bold = (text: string) => styled(text, "bold");
export const pre = (text: string) => styled(text, "pre");

export function concat(...parts: ReadonlyArray<RichText | string>): RichText {
  let text = "";
  const entities: Array<Entity> = [];
  for (const part of parts) {
    const rich = typeof part === "string" ? plain(part) : part;
    for (const entity of rich.entities) {
      entities.push({ ...entity, offset: entity.offset + text.length });
    }
    text += rich.text;
  }
  return { text, entities };
}

function inline(line: string): RichText {
  const parts: Array<RichText | string> = [];
  let end = 0;
  for (const match of line.matchAll(INLINE)) {
    const [whole, code, strong, label, url] = match;
    parts.push(line.slice(end, match.index));
    if (code !== undefined) parts.push(styled(code, "code"));
    else if (strong !== undefined) parts.push(bold(strong));
    else parts.push(styled(label ?? "", "text_link", url));
    end = match.index + whole.length;
  }
  return concat(...parts, line.slice(end));
}

export function fromMarkdown(markdown: string): RichText {
  const blocks: Array<RichText> = [];
  let fence: Array<string> | undefined;
  for (const line of markdown.trim().split("\n")) {
    if (/^\s*```/.test(line)) {
      if (fence !== undefined) blocks.push(pre(fence.join("\n")));
      fence = fence === undefined ? [] : undefined;
      continue;
    }
    if (fence !== undefined) {
      fence.push(line);
      continue;
    }
    const heading = /^#{1,6}\s+(.+)$/.exec(line)?.[1];
    blocks.push(
      heading === undefined
        ? inline(line.replace(/^(\s*)[-*]\s+/, "$1• "))
        : bold(heading.replaceAll("**", "")),
    );
  }
  if (fence !== undefined) blocks.push(pre(fence.join("\n")));
  return concat(...blocks.flatMap((block, index) => (index === 0 ? [block] : ["\n", block])));
}

export function split(rich: RichText, limit = MESSAGE_LIMIT): Array<RichText> {
  const { text } = rich;
  const parts: Array<RichText> = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + limit, text.length);
    let next = end;
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end);
      if (newline > start + limit / 2) {
        end = newline;
        next = newline + 1;
      } else if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) {
        end -= 1;
        next = end;
      }
    }
    const part = text.slice(start, end);
    if (part.trim() !== "") {
      parts.push({
        text: part,
        entities: rich.entities.flatMap((entity) => {
          const from = Math.max(entity.offset, start);
          const to = Math.min(entity.offset + entity.length, end);
          return from < to ? [{ ...entity, offset: from - start, length: to - from }] : [];
        }),
      });
    }
    start = next;
  }
  return parts;
}
