import { DEFAULTS } from "./defaults.js";
import type { VectorSearchResult } from "@unblocklabs/qmd";
import type { indexMeetingPassages } from "./loggie-projection.js";
import { sessionContextSpans, type SessionMessageSpan } from "./session-projector.js";

export const MEMORY_PASSAGE_CHARS = DEFAULTS.memoryWhisperer.judgmentExcerptChars;
type Passage = Pick<VectorSearchResult, "body" | "bestChunk" | "chunkPos" | "chunkLen">;
type PassageContext = { messages?: SessionMessageSpan[]; meeting?: ReturnType<typeof indexMeetingPassages> };

/** Offset lookup shared by every hit on a document in a search job. */
export function indexPassageLines(body: string) {
  const starts = [0];
  for (let n = body.indexOf("\n"); n >= 0; n = body.indexOf("\n", n + 1)) starts.push(n + 1);
  return (position: number, text: string) => {
    let low = 0, high = starts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (starts[mid]! <= position) low = mid + 1;
      else high = mid;
    }
    const startLine = Math.max(1, low);
    let endLine = startLine;
    for (let n = text.indexOf("\n"); n >= 0; n = text.indexOf("\n", n + 1)) endLine++;
    return { startLine, endLine };
  };
}

/** Preserve a complete match and, when it fits, its whole turn/message context. */
export async function expandSessionSearchHit(
  result: Passage,
  maxTokens: number,
  countTokens: (text: string) => Promise<number>,
  maxChars = Infinity,
  context?: PassageContext,
): Promise<{ text: string; position: number; sourceText?: string }> {
  const leaf = { text: result.bestChunk, position: result.chunkPos };
  const speaker = context?.meeting?.speaker(result.chunkPos, result.chunkPos + result.chunkLen);
  const annotation = context?.meeting?.annotation(result.chunkPos);
  const spans = speaker ?? sessionContextSpans(result.body, result.chunkPos, context?.messages);
  if (!spans && !annotation) return leaf;
  const leafEnd = result.chunkPos + result.chunkLen;
  for (const span of spans ? [spans.turn, spans.message] : []) {
    if (span.start > result.chunkPos || span.end < leafEnd) continue;
    const sourceText = result.body.slice(span.start, span.end).trimEnd();
    const text = annotation ? `${annotation}\n${sourceText}` : sourceText;
    if (text.length > maxChars) continue;
    if (await countTokens(text) <= maxTokens) return { text, position: span.start, ...(annotation ? { sourceText } : {}) };
  }
  if ((speaker && speaker.start < result.chunkPos) || annotation) {
    const text = [annotation, speaker && speaker.start < result.chunkPos ? speaker.header : undefined, leaf.text].filter(Boolean).join("\n");
    if (text.length <= maxChars && await countTokens(text) <= maxTokens) {
      return { ...leaf, text, sourceText: leaf.text };
    }
  }
  if (annotation) return { ...leaf, text: "", sourceText: "" };
  return leaf;
}

/** Render a complete passage within the shared search and Whisperer excerpt limit. */
export async function renderMemoryPassage(result: Passage, context?: PassageContext) {
  if (!result.bestChunk.trim() || result.bestChunk.length > MEMORY_PASSAGE_CHARS) return;
  const selected = context ? await expandSessionSearchHit(result, Infinity, async () => 0, MEMORY_PASSAGE_CHARS, context)
    : { text: result.bestChunk, position: result.chunkPos };
  return selected.text.trim() && selected.text.length <= MEMORY_PASSAGE_CHARS
    ? { ...selected, sourceText: selected.sourceText ?? selected.text, text: selected.text.trim() } : undefined;
}
