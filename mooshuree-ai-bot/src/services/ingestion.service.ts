import { randomUUID } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import { db } from "../db";
import { backgroundJobs, departments, knowledgeChunks, knowledgeDocuments } from "../models";
import type { KnowledgeDocument } from "../models";
import { UnprocessableDocumentError } from "../utils/errors";
import { resolveKnowledgeFile } from "../utils/storage";
import { CHUNKER_VERSION, chunkBlocks } from "./chunking.service";
import type { Chunk } from "./chunking.service";
import type { EmbeddingProvider } from "./embedding.service";
import { extractFromPdf, extractFromText } from "./extraction.service";
import type { Block } from "./extraction.service";
import {
  deleteDocumentPoints,
  knowledgeCollectionName,
  toDocumentSparseVector,
  upsertPoints,
} from "./vector-store.service";

export interface IngestionResult extends Record<string, unknown> {
  chunkCount: number;
  tokenCount: number;
  pageCount: number | null;
}

async function extract(document: KnowledgeDocument): Promise<{ blocks: Block[]; pageCount: number | null }> {
  if (document.sourceType === "text") {
    return { blocks: extractFromText(document.originalContent ?? ""), pageCount: null };
  }
  if (document.sourceType === "pdf") {
    const path = document.sourceFileUrl ? resolveKnowledgeFile(document.sourceFileUrl) : null;
    if (!path) throw new UnprocessableDocumentError("Document has no valid file path");
    return extractFromPdf(path);
  }
  throw new UnprocessableDocumentError("Unknown source type");
}

// What gets embedded: the chunk plus where it comes from. Only `content` is stored.
function toEmbeddingText(chunk: Chunk, title: string, department: string): string {
  const header = [`Document: ${title}`, `Department: ${department}`];
  if (chunk.section.length > 0) header.push(`Section: ${chunk.section.join(" > ")}`);
  return `${header.join(" | ")}\n${chunk.content}`;
}

function detectLanguage(text: string): "hi" | "en" | "mixed" {
  const devanagari = text.match(/[ऀ-ॿ]/g)?.length ?? 0;
  const latin = text.match(/[a-z]/gi)?.length ?? 0;
  const share = devanagari / Math.max(1, devanagari + latin);
  return share > 0.8 ? "hi" : share < 0.1 ? "en" : "mixed";
}

// Extract -> chunk -> embed -> Qdrant -> Postgres. Safe to run again for the same
// document: whatever an earlier run stored is replaced.
export async function ingestDocument(
  documentId: string,
  embeddings: EmbeddingProvider,
): Promise<IngestionResult> {
  const [row] = await db
    .select({ document: knowledgeDocuments, department: departments.name })
    .from(knowledgeDocuments)
    .innerJoin(departments, eq(departments.id, knowledgeDocuments.departmentId))
    .where(eq(knowledgeDocuments.id, documentId));
  if (!row) throw new UnprocessableDocumentError("Document no longer exists");
  const { document, department } = row;
  if (document.status === "archived") throw new UnprocessableDocumentError("Document is archived");

  await db.update(knowledgeDocuments).set({ status: "processing" }).where(eq(knowledgeDocuments.id, documentId));

  const { blocks, pageCount } = await extract(document);
  const chunks = chunkBlocks(blocks);
  if (chunks.length === 0) throw new UnprocessableDocumentError("No text could be extracted from the document");

  const texts = chunks.map((chunk) => toEmbeddingText(chunk, document.title, department));
  const vectors = await embeddings.embedDocuments(texts);
  const pointIds = chunks.map(() => randomUUID());

  const collection = knowledgeCollectionName(embeddings);
  await deleteDocumentPoints(collection, documentId);
  await upsertPoints(
    collection,
    chunks.map((chunk, index) => ({
      id: pointIds[index],
      dense: vectors[index],
      sparse: toDocumentSparseVector(texts[index]),
      payload: {
        departmentId: document.departmentId,
        documentId,
        chunkIndex: index,
        title: document.title,
        section: chunk.section,
        page: chunk.page,
        documentVersion: document.version,
        status: "active",
        language: detectLanguage(chunk.content),
      },
    })),
  );

  const rows = chunks.map((chunk, index) => ({
    documentId,
    qdrantPointId: pointIds[index],
    chunkIndex: index,
    content: chunk.content,
    tokenCount: chunk.tokenCount,
    metadata: {
      section: chunk.section,
      page: chunk.page,
      embeddingModel: embeddings.model,
      embeddingDimensions: embeddings.dimensions,
      chunkerVersion: CHUNKER_VERSION,
    },
  }));

  await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(knowledgeDocuments)
      .set({ status: "active" })
      .where(and(eq(knowledgeDocuments.id, documentId), ne(knowledgeDocuments.status, "archived")))
      .returning({ id: knowledgeDocuments.id });
    if (!updated) throw new UnprocessableDocumentError("Document was removed during processing");

    await tx.delete(knowledgeChunks).where(eq(knowledgeChunks.documentId, documentId));
    // Batched to stay under Postgres's limit on query parameters.
    for (let i = 0; i < rows.length; i += 500) {
      await tx.insert(knowledgeChunks).values(rows.slice(i, i + 500));
    }
  });

  return {
    chunkCount: chunks.length,
    tokenCount: chunks.reduce((total, chunk) => total + chunk.tokenCount, 0),
    pageCount,
  };
}

export async function markJobStarted(jobId: string, attempt: number): Promise<void> {
  await db
    .update(backgroundJobs)
    .set({ status: "processing", attempts: attempt, startedAt: new Date(), completedAt: null })
    .where(eq(backgroundJobs.id, jobId));
}

export async function markJobCompleted(jobId: string, result: IngestionResult): Promise<void> {
  await db
    .update(backgroundJobs)
    .set({ status: "completed", result, error: null, completedAt: new Date() })
    .where(eq(backgroundJobs.id, jobId));
}

// An attempt failed but another one is coming.
export async function recordJobError(jobId: string, error: string): Promise<void> {
  await db.update(backgroundJobs).set({ error }).where(eq(backgroundJobs.id, jobId));
}

// No attempts left: mark both rows failed and leave nothing searchable behind.
export async function markIngestionFailed(
  jobId: string,
  documentId: string,
  error: string,
  embeddings: EmbeddingProvider,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(knowledgeChunks).where(eq(knowledgeChunks.documentId, documentId));
    await tx
      .update(knowledgeDocuments)
      .set({ status: "failed" })
      .where(and(eq(knowledgeDocuments.id, documentId), ne(knowledgeDocuments.status, "archived")));
    await tx
      .update(backgroundJobs)
      .set({ status: "failed", error, completedAt: new Date() })
      .where(eq(backgroundJobs.id, jobId));
  });
  // After the rows, so a Qdrant outage can't leave the document stuck in "processing".
  await deleteDocumentPoints(knowledgeCollectionName(embeddings), documentId);
}
