import { QUESTION } from "./extraction.service";
import type { Block } from "./extraction.service";

// Bump when chunking or extraction changes in a way that warrants re-embedding.
export const CHUNKER_VERSION = 1;

const TARGET_TOKENS = 400;
const MAX_TOKENS = 500;
const MIN_TOKENS = 100;
const OVERLAP_TOKENS = 50;

export interface Chunk {
  content: string;
  section: string[]; // heading path, outermost first
  page: number | null;
  tokenCount: number;
}

// Estimate only. Devanagari takes noticeably more tokens per character than Latin text.
export function estimateTokens(text: string): number {
  const devanagari = text.match(/[ऀ-ॿ]/g)?.length ?? 0;
  return Math.ceil(devanagari / 2 + (text.length - devanagari) / 4);
}

// The smallest piece a chunk is built from; it is never cut further.
interface Unit {
  text: string;
  separator: string; // placed before the unit when it follows another
  tokens: number;
  page: number | null;
  overlappable: boolean;
}

interface Segment {
  section: string[];
  units: Unit[];
  isFaq: boolean;
}

interface Draft {
  overlap: Unit[]; // repeated from the previous chunk
  units: Unit[];
  section: string[];
  isFaq: boolean;
}

// ICU sentence rules also break on the Devanagari danda.
const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });

function unit(text: string, separator: string, page: number | null, overlappable = true): Unit {
  return { text, separator, page, overlappable, tokens: estimateTokens(text) };
}

// Last resort for a "sentence" that is longer than a whole chunk.
function splitByWords(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  const words = text.split(" ").flatMap((word) => word.match(/[\s\S]{1,800}/g) ?? []);
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (current && estimateTokens(next) > TARGET_TOKENS) {
      parts.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function toUnits(block: Block): Unit[] {
  const page = block.page ?? null;

  if (block.kind === "table") {
    if (estimateTokens(block.text) <= MAX_TOKENS) return [unit(block.text, "\n\n", page, false)];
    // Split by rows, repeating the header row in every piece.
    const [header, ...rows] = block.text.split("\n");
    const pieces: string[] = [];
    let piece = header;
    for (const row of rows) {
      if (piece !== header && estimateTokens(`${piece}\n${row}`) > TARGET_TOKENS) {
        pieces.push(piece);
        piece = header;
      }
      piece += `\n${row}`;
    }
    pieces.push(piece);
    return pieces.flatMap((text) =>
      estimateTokens(text) <= MAX_TOKENS
        ? [unit(text, "\n\n", page, false)]
        : splitByWords(text).map((part) => unit(part, "\n", page, false)),
    );
  }

  const separator = block.kind === "list" ? "\n" : "\n\n";
  return Array.from(sentenceSegmenter.segment(block.text), (s) => s.segment.trim())
    .filter(Boolean)
    .flatMap((sentence) => (estimateTokens(sentence) > MAX_TOKENS ? splitByWords(sentence) : [sentence]))
    .map((sentence, i) => unit(sentence, i === 0 ? separator : " ", page));
}

// One segment per heading section, and one per question/answer pair.
function toSegments(blocks: Block[]): Segment[] {
  const segments: Segment[] = [];
  const headings: { text: string; level: number }[] = [];
  let current: Segment = { section: [], units: [], isFaq: false };

  const start = (isFaq: boolean) => {
    if (current.units.length > 0) segments.push(current);
    current = { section: headings.map((h) => h.text), units: [], isFaq };
  };

  for (const [i, block] of blocks.entries()) {
    if (block.kind === "heading") {
      const level = block.level ?? 1;
      while (headings.length > 0 && headings[headings.length - 1].level >= level) headings.pop();
      headings.push({ text: block.text, level });
      start(false);
      // A heading with nothing under it would otherwise be lost.
      const next = blocks[i + 1];
      if (!next || (next.kind === "heading" && (next.level ?? 1) <= level)) {
        current.units.push(unit(block.text, "\n\n", block.page ?? null));
      }
      continue;
    }
    if (QUESTION.test(block.text)) start(true);
    current.units.push(...toUnits(block));
  }
  start(false);
  return segments;
}

const sum = (units: Unit[]) => units.reduce((total, u) => total + u.tokens, 0);

function pack(segment: Segment): Draft[] {
  const drafts: Draft[] = [];
  const { section, isFaq } = segment;
  // A split Q&A repeats its question in every piece.
  const question = isFaq ? segment.units[0] : undefined;
  let draft: Draft = { overlap: [], units: [], section, isFaq };

  for (const next of segment.units) {
    const size = sum(draft.overlap) + sum(draft.units);
    const full = size + next.tokens > MAX_TOKENS || (!isFaq && size >= TARGET_TOKENS);
    if (full && draft.units.length > 0) {
      drafts.push(draft);
      const overlap: Unit[] = [];
      if (question) {
        if (question.tokens + next.tokens <= MAX_TOKENS) overlap.push(question);
      } else {
        for (let i = draft.units.length - 1; i >= 0; i--) {
          const candidate = draft.units[i];
          const total = sum(overlap) + candidate.tokens;
          if (!candidate.overlappable || total > OVERLAP_TOKENS || total + next.tokens > MAX_TOKENS) break;
          overlap.unshift(candidate);
        }
      }
      draft = { overlap, units: [], section, isFaq };
    }
    draft.units.push(next);
  }
  if (draft.units.length > 0) drafts.push(draft);
  return drafts;
}

function commonPrefix(a: string[], b: string[]): string[] {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return a.slice(0, i);
}

// Keeps the headings that a merged chunk's shared section path no longer shows.
function withHeadingLabel(units: Unit[], section: string[], shared: number): Unit[] {
  const label = section.slice(shared).join(" > ");
  if (!label) return units;
  const [first, ...rest] = units;
  return [unit(label, "\n\n", first.page), { ...first, separator: "\n" }, ...rest];
}

// Folds tiny chunks into a neighbour. FAQ pairs stay on their own.
function mergeSmall(drafts: Draft[]): Draft[] {
  const merged: Draft[] = [];
  for (const draft of drafts) {
    const previous = merged[merged.length - 1];
    if (!previous || previous.isFaq || draft.isFaq) {
      merged.push(draft);
      continue;
    }
    const size = sum(draft.units);
    const previousSize = sum(previous.overlap) + sum(previous.units);
    const tiny = size < MIN_TOKENS || previousSize < MIN_TOKENS;
    if (!tiny || previousSize + size > MAX_TOKENS) {
      merged.push(draft);
      continue;
    }

    const sameSection = previous.section.join("\n") === draft.section.join("\n");
    const section = sameSection ? previous.section : commonPrefix(previous.section, draft.section);
    merged[merged.length - 1] = {
      overlap: sameSection ? previous.overlap : [],
      units: sameSection
        ? [...previous.units, ...draft.units]
        : [
            // The overlap belongs to the previous section, so it goes under its heading.
            ...withHeadingLabel([...previous.overlap, ...previous.units], previous.section, section.length),
            ...withHeadingLabel(draft.units, draft.section, section.length),
          ],
      section,
      isFaq: false,
    };
  }
  return merged;
}

export function chunkBlocks(blocks: Block[]): Chunk[] {
  return mergeSmall(toSegments(blocks).flatMap(pack)).map((draft) => {
    const units = [...draft.overlap, ...draft.units];
    const content = units.map((u, i) => (i === 0 ? u.text : u.separator + u.text)).join("");
    return {
      content,
      section: draft.section,
      page: draft.units[0]?.page ?? null,
      tokenCount: estimateTokens(content),
    };
  });
}
