import { access, unlink } from "node:fs/promises";
import { and, desc, eq, ne } from "drizzle-orm";
import { env } from "../config/env";
import { db, qdrant } from "../db";
import { backgroundJobs, departments, knowledgeChunks, knowledgeDocuments } from "../models";
import type { BackgroundJob, KnowledgeDocument } from "../models";
import {
  getKnowledgeQueue,
  PROCESS_KNOWLEDGE_DOCUMENT_JOB,
} from "../queues/knowledge.queue";
import type { ProcessKnowledgeDocumentData } from "../queues/knowledge.queue";
import { HttpError, NotFoundError } from "../utils/errors";
import { createLogger } from "../utils/logger";
import { knowledgeFileUrl, resolveKnowledgeFile } from "../utils/storage";
import type { Pagination } from "../utils/validation";
import { deleteDocumentPoints, knowledgeCollectionName } from "./vector-store.service";

const log = createLogger("knowledge-service");

interface CreateKnowledgeDocumentBase {
  departmentId: string;
  title: string;
  description: string | null;
  createdBy: string | null;
}

// The source type decides what is stored: text keeps its original content,
// a PDF keeps only the path to the uploaded file for the worker to extract.
export type CreateKnowledgeDocumentInput = CreateKnowledgeDocumentBase &
  (
    | { sourceType: "text"; content: string }
    | { sourceType: "pdf"; sourceFileUrl: string }
  );

export interface CreatedKnowledgeDocument {
  document: KnowledgeDocument;
  job: BackgroundJob;
}

// Inserts the document (status "processing") and its background_jobs row in one
// transaction, then hands the job to the worker queue.
export async function createKnowledgeDocument(
  input: CreateKnowledgeDocumentInput,
): Promise<CreatedKnowledgeDocument> {
  const { document, job } = await db.transaction(async (tx) => {
    const [department] = await tx
      .select({ id: departments.id })
      .from(departments)
      .where(eq(departments.id, input.departmentId));
    if (!department) throw new NotFoundError("Department not found");

    const [document] = await tx
      .insert(knowledgeDocuments)
      .values({
        departmentId: input.departmentId,
        title: input.title,
        description: input.description,
        sourceType: input.sourceType,
        originalContent: input.sourceType === "text" ? input.content : null,
        sourceFileUrl: input.sourceType === "pdf" ? input.sourceFileUrl : null,
        status: "processing",
        createdBy: input.createdBy,
      })
      .returning();

    const [job] = await tx
      .insert(backgroundJobs)
      .values({
        jobType: PROCESS_KNOWLEDGE_DOCUMENT_JOB,
        status: "pending",
        payload: { documentId: document.id, departmentId: input.departmentId, sourceType: input.sourceType },
      })
      .returning();

    return { document, job };
  });

  const data: ProcessKnowledgeDocumentData = {
    backgroundJobId: job.id,
    documentId: document.id,
    departmentId: input.departmentId,
    sourceType: input.sourceType,
  };

  try {
    // jobId = background_jobs.id, so the queue entry and the row are one-to-one.
    await getKnowledgeQueue().add(PROCESS_KNOWLEDGE_DOCUMENT_JOB, data, { jobId: job.id });
  } catch (err) {
    // The rows are committed but no worker will ever pick them up: mark both failed
    // so they don't sit in "processing"/"pending" forever, then surface the error.
    log.error({ err, documentId: document.id, jobId: job.id }, "Failed to enqueue knowledge job");
    await markEnqueueFailed(document.id, job.id);
    throw err;
  }

  log.info(
    { documentId: document.id, jobId: job.id, departmentId: input.departmentId, sourceType: input.sourceType },
    "Knowledge document created and queued",
  );
  return { document, job };
}

async function markEnqueueFailed(documentId: string, jobId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .update(backgroundJobs)
      .set({ status: "failed", error: "Failed to enqueue job", completedAt: new Date() })
      .where(eq(backgroundJobs.id, jobId));
    await tx
      .update(knowledgeDocuments)
      .set({ status: "failed" })
      .where(eq(knowledgeDocuments.id, documentId));
  });
}

// List view of a document: everything except original_content and source_file_url.
const knowledgeDocumentSummary = {
  id: knowledgeDocuments.id,
  departmentId: knowledgeDocuments.departmentId,
  title: knowledgeDocuments.title,
  description: knowledgeDocuments.description,
  sourceType: knowledgeDocuments.sourceType,
  status: knowledgeDocuments.status,
  version: knowledgeDocuments.version,
  createdBy: knowledgeDocuments.createdBy,
  createdAt: knowledgeDocuments.createdAt,
  updatedAt: knowledgeDocuments.updatedAt,
};

export interface ListDepartmentKnowledgeOptions extends Pagination {
  departmentId: string;
  status?: KnowledgeDocument["status"];
  sourceType?: KnowledgeDocument["sourceType"];
}

// Newest first. Throws NotFoundError if the department doesn't exist, so an
// unknown id is a 404 rather than an empty list.
export async function listDepartmentKnowledge({
  departmentId,
  status,
  sourceType,
  limit,
  offset,
}: ListDepartmentKnowledgeOptions) {
  const [department] = await db
    .select({ id: departments.id })
    .from(departments)
    .where(eq(departments.id, departmentId));
  if (!department) throw new NotFoundError("Department not found");

  const where = and(
    eq(knowledgeDocuments.departmentId, departmentId),
    status ? eq(knowledgeDocuments.status, status) : undefined,
    sourceType ? eq(knowledgeDocuments.sourceType, sourceType) : undefined,
  );

  const [data, total] = await Promise.all([
    db
      .select(knowledgeDocumentSummary)
      .from(knowledgeDocuments)
      .where(where)
      .orderBy(desc(knowledgeDocuments.createdAt), desc(knowledgeDocuments.id))
      .limit(limit)
      .offset(offset),
    db.$count(knowledgeDocuments, where),
  ]);
  return { data, total };
}

// Detail view: the list fields plus original_content (null for PDFs) and, for an
// uploaded file, `fileUrl`: the API path that downloads it. The file's location on
// disk (source_file_url) stays internal.
export async function getKnowledgeDocumentById(id: string) {
  const [row] = await db
    .select({
      ...knowledgeDocumentSummary,
      originalContent: knowledgeDocuments.originalContent,
      sourceFileUrl: knowledgeDocuments.sourceFileUrl,
    })
    .from(knowledgeDocuments)
    .where(eq(knowledgeDocuments.id, id));
  if (!row) throw new NotFoundError("Knowledge document not found");

  const { sourceFileUrl, ...document } = row;
  return { ...document, fileUrl: sourceFileUrl ? knowledgeFileUrl(row.id) : null };
}

// Removes a document completely: its vectors in Qdrant, its chunks, the row itself and any uploaded file.
// Refused (409) while the worker is still processing it, since the worker would write chunks afterwards.
// Qdrant goes first: if it fails nothing else is touched and the delete can simply be repeated.
export async function deleteKnowledgeDocument(id: string): Promise<void> {
  const [document] = await db
    .select({ status: knowledgeDocuments.status, sourceFileUrl: knowledgeDocuments.sourceFileUrl })
    .from(knowledgeDocuments)
    .where(eq(knowledgeDocuments.id, id));
  if (!document) throw new NotFoundError("Knowledge document not found");
  if (document.status === "processing") {
    throw new HttpError(409, "This document is still being processed. Try again when it has finished.");
  }

  const collection = knowledgeCollectionName({ model: env.embeddingModel, dimensions: env.embeddingDimensions });
  // The collection only exists once something has been embedded.
  if ((await qdrant.collectionExists(collection)).exists) {
    await deleteDocumentPoints(collection, id);
  }

  await db.transaction(async (tx) => {
    await tx.delete(knowledgeChunks).where(eq(knowledgeChunks.documentId, id));
    const deleted = await tx
      .delete(knowledgeDocuments)
      .where(and(eq(knowledgeDocuments.id, id), ne(knowledgeDocuments.status, "processing")))
      .returning({ id: knowledgeDocuments.id });
    // Rolls the chunk delete back too.
    if (deleted.length === 0) throw new HttpError(409, "This document is being processed. Try again later.");
  });

  if (document.sourceFileUrl) {
    const absolutePath = resolveKnowledgeFile(document.sourceFileUrl);
    if (absolutePath) {
      await unlink(absolutePath).catch((err: unknown) =>
        log.warn({ err, documentId: id }, "Failed to remove the uploaded file of a deleted document"),
      );
    }
  }
  log.info({ documentId: id }, "Knowledge document deleted");
}

// Where a document's uploaded file is on disk, and the name to download it as.
export async function getKnowledgeDocumentFile(id: string) {
  const [row] = await db
    .select({ title: knowledgeDocuments.title, sourceFileUrl: knowledgeDocuments.sourceFileUrl })
    .from(knowledgeDocuments)
    .where(eq(knowledgeDocuments.id, id));
  if (!row) throw new NotFoundError("Knowledge document not found");
  if (!row.sourceFileUrl) throw new NotFoundError("This document has no uploaded file");

  const absolutePath = resolveKnowledgeFile(row.sourceFileUrl);
  if (!absolutePath) {
    log.error({ documentId: id }, "Stored file path points outside the upload folder");
    throw new NotFoundError("This document has no uploaded file");
  }
  try {
    await access(absolutePath);
  } catch (err) {
    // The row says there is a file but the disk doesn't have it.
    log.error({ err, documentId: id }, "Uploaded file missing from disk");
    throw new NotFoundError("This document's file is missing");
  }
  return { absolutePath, downloadName: toDownloadName(row.title) };
}

// "Leave policy / 2026" -> "Leave policy - 2026.pdf"
function toDownloadName(title: string): string {
  const base = title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, " - ").replace(/\s+/g, " ").trim();
  return `${base || "document"}.pdf`;
}
