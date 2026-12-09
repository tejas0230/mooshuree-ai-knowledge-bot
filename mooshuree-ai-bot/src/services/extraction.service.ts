import { readFile } from "node:fs/promises";
import type { StructuredTextItem } from "unpdf";
import { UnprocessableDocumentError } from "../utils/errors";

// Both source types are turned into the same list of blocks, which the chunker consumes.
export interface Block {
  kind: "heading" | "paragraph" | "list" | "table";
  text: string; // table rows are separated by "\n", cells by " | "
  level?: number; // headings only, 1 = top
  page?: number; // PDFs only
}

const BULLET = /^(?:[•▪◦●‣*-]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])\s+/;
const BULLET_ONLY = /^(?:[•▪◦●‣*-]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])$/;
export const QUESTION = /^(?:q(?:uestion)?\s*\d*\s*[:.)]|प्रश्न\s*\d*\s*[:.)-])/i;
const ANSWER = /^(?:a(?:ns(?:wer)?)?\s*\d*\s*[:.)]|उत्तर\s*\d*\s*[:.)-])/i;
const PAGE_NUMBER = /^[-–—\s]*(?:page\s*)?\d+(?:\s*(?:of|\/)\s*\d+)?[-–—\s]*$/i;
const SENTENCE_END = /[.!?।॥:]["')\]]*$/;

function normalize(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[ﬀ-ﬆ]/g, (ligature) => ligature.normalize("NFKC"))
    .replace(/[­​﻿]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "")
    .replace(/[^\S\n]+/g, " ");
}

// Joins a wrapped line onto the previous one, repairing "exam-" + "ple".
function joinLines(previous: string, next: string): string {
  if (/\p{Ll}-$/u.test(previous) && /^\p{Ll}/u.test(next)) return previous.slice(0, -1) + next;
  return `${previous} ${next}`;
}

// Collects lines into blocks. Shared by the plain-text and PDF readers.
class BlockBuilder {
  readonly blocks: Block[] = [];
  private open: Block | null = null;

  flush(): void {
    if (this.open) this.blocks.push(this.open);
    this.open = null;
  }

  heading(text: string, level: number, page?: number): void {
    // A heading wrapped over two lines is one heading.
    if (this.open?.kind === "heading" && this.open.level === level) {
      this.open.text = joinLines(this.open.text, text);
      return;
    }
    this.flush();
    this.open = { kind: "heading", text, level, page };
  }

  tableRow(row: string, page?: number): void {
    if (this.open?.kind === "table") {
      this.open.text += `\n${row}`;
      return;
    }
    this.flush();
    this.open = { kind: "table", text: row, page };
  }

  line(text: string, page?: number): void {
    const isList = BULLET.test(text);
    const startsNew = isList || QUESTION.test(text) || ANSWER.test(text);
    const canExtend = this.open?.kind === "paragraph" || this.open?.kind === "list";
    if (this.open && canExtend && !startsNew) {
      this.open.text = joinLines(this.open.text, text);
      return;
    }
    this.flush();
    this.open = { kind: isList ? "list" : "paragraph", text, page };
  }
}

// ---------------------------------------------------------------- plain text

export function extractFromText(content: string): Block[] {
  const builder = new BlockBuilder();
  for (const raw of normalize(content.replace(/\r\n?/g, "\n").replace(/\t/g, " | ")).split("\n")) {
    const line = raw.trim();
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (!line) {
      builder.flush();
    } else if (heading) {
      builder.heading(heading[2], heading[1].length);
      builder.flush();
    } else if (/^\|?[^|]+\|[^|]+/.test(line)) {
      // Skip markdown separator rows such as |---|---|
      if (!/^[|:\-\s]+$/.test(line)) builder.tableRow(line.replace(/^\|\s*|\s*\|$/g, ""));
    } else {
      builder.line(line);
    }
  }
  builder.flush();
  return builder.blocks;
}

// ---------------------------------------------------------------- PDF

interface PdfLine {
  cells: string[];
  y: number;
  fontSize: number;
}

// Items arrive in content order; items sharing a baseline form a line, and a wide
// horizontal gap inside a line marks a table cell boundary.
function toLines(items: StructuredTextItem[]): PdfLine[] {
  const lines: PdfLine[] = [];
  let line: PdfLine | null = null;
  let endX = 0;

  for (const item of items) {
    const text = normalize(item.str);
    if (!text.trim()) continue;

    if (line && Math.abs(item.y - line.y) <= Math.max(item.fontSize, line.fontSize) * 0.5) {
      const gap = item.x - endX;
      if (gap > line.fontSize * 1.5) {
        line.cells.push(text);
      } else {
        const space = gap > line.fontSize * 0.15 ? " " : "";
        line.cells[line.cells.length - 1] += space + text;
      }
      line.fontSize = Math.max(line.fontSize, item.fontSize);
    } else {
      line = { cells: [text], y: item.y, fontSize: item.fontSize };
      lines.push(line);
    }
    endX = item.x + item.width;
  }

  for (const current of lines) {
    current.cells = current.cells.map((cell) => cell.replace(/\s+/g, " ").trim()).filter(Boolean);
    // "•   Some item" is a bullet, not a two-column row.
    if (current.cells.length > 1 && BULLET_ONLY.test(current.cells[0])) {
      current.cells.splice(0, 2, `${current.cells[0]} ${current.cells[1]}`);
    }
  }
  return lines.filter((current) => current.cells.length > 0);
}

// Drops page numbers, and header/footer lines that repeat across most pages.
function stripMargins(pages: PdfLine[][]): PdfLine[][] {
  const signature = (line: PdfLine) => line.cells.join(" ").toLowerCase().replace(/\d+/g, "#");
  const isMargin = (index: number, total: number) => index < 2 || index >= total - 2;

  const seenOn = new Map<string, number>();
  for (const lines of pages) {
    const found = new Set(lines.filter((_, i) => isMargin(i, lines.length)).map(signature));
    for (const key of found) seenOn.set(key, (seenOn.get(key) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.5));

  return pages.map((lines) =>
    lines.filter((line, i) => {
      if (!isMargin(i, lines.length)) return true;
      if (pages.length > 1 && PAGE_NUMBER.test(line.cells.join(" "))) return false;
      return (seenOn.get(signature(line)) ?? 0) < threshold;
    }),
  );
}

// The font size most of the text is set in.
function bodyFontSize(pages: PdfLine[][]): number {
  const weight = new Map<number, number>();
  for (const line of pages.flat()) {
    const size = Math.round(line.fontSize * 2) / 2;
    weight.set(size, (weight.get(size) ?? 0) + line.cells.join("").length);
  }
  return [...weight].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 12;
}

function pdfPagesToBlocks(rawPages: PdfLine[][]): Block[] {
  const pages = stripMargins(rawPages);
  const body = bodyFontSize(pages);
  const isHeading = (line: PdfLine) =>
    line.cells.length === 1 && line.fontSize >= body * 1.15 && line.cells[0].length <= 150;
  const headingSizes = [...new Set(pages.flat().filter(isHeading).map((l) => Math.round(l.fontSize)))].sort(
    (a, b) => b - a,
  );

  const builder = new BlockBuilder();
  pages.forEach((lines, pageIndex) => {
    const page = pageIndex + 1;
    let previous: PdfLine | null = null;

    for (const [i, line] of lines.entries()) {
      // A table needs at least two neighbouring multi-cell lines.
      const isRow =
        line.cells.length > 1 &&
        ((lines[i - 1]?.cells.length ?? 0) > 1 || (lines[i + 1]?.cells.length ?? 0) > 1);
      const paragraphGap = previous !== null && previous.y - line.y > line.fontSize * 1.8;

      if (isRow) {
        builder.tableRow(line.cells.join(" | "), page);
      } else if (isHeading(line)) {
        if (paragraphGap) builder.flush();
        builder.heading(line.cells[0], headingSizes.indexOf(Math.round(line.fontSize)) + 1, page);
      } else {
        const afterHeadingOrRow = previous !== null && (isHeading(previous) || previous.cells.length > 1);
        if (paragraphGap || afterHeadingOrRow) builder.flush();
        builder.line(line.cells.join(" "), page);
      }
      previous = line;
    }
    builder.flush();
  });

  return mergeAcrossPages(builder.blocks);
}

// A sentence cut by a page break is stitched back together.
function mergeAcrossPages(blocks: Block[]): Block[] {
  const merged: Block[] = [];
  for (const block of blocks) {
    const last = merged[merged.length - 1];
    if (
      last?.kind === "paragraph" &&
      block.kind === "paragraph" &&
      last.page !== block.page &&
      !SENTENCE_END.test(last.text)
    ) {
      last.text = joinLines(last.text, block.text);
    } else {
      merged.push(block);
    }
  }
  return merged;
}

export async function extractFromPdf(absolutePath: string): Promise<{ blocks: Block[]; pageCount: number }> {
  let data: Buffer;
  try {
    data = await readFile(absolutePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    throw new UnprocessableDocumentError("Uploaded PDF is missing from disk", { cause: err });
  }

  // unpdf is ESM-only, so it is loaded on demand from this CommonJS project.
  const { extractTextItems } = await import("unpdf");
  let pages: StructuredTextItem[][];
  try {
    ({ items: pages } = await extractTextItems(new Uint8Array(data)));
  } catch (err) {
    throw new UnprocessableDocumentError("Could not read the PDF (corrupt or password protected)", {
      cause: err,
    });
  }

  return { blocks: pdfPagesToBlocks(pages.map(toLines)), pageCount: pages.length };
}
