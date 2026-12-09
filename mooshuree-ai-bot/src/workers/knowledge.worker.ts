import { UnrecoverableError, Worker } from "bullmq";
import type { Job } from "bullmq";
import type { Redis } from "ioredis";
import { env } from "../config/env";
import { KNOWLEDGE_QUEUE_NAME, PROCESS_KNOWLEDGE_DOCUMENT_JOB } from "../queues/knowledge.queue";
import type { ProcessKnowledgeDocumentData } from "../queues/knowledge.queue";
import type { EmbeddingProvider } from "../services/embedding.service";
import * as ingestion from "../services/ingestion.service";
import { UnprocessableDocumentError } from "../utils/errors";
import { createLogger } from "../utils/logger";

const log = createLogger("knowledge-worker");

export function createKnowledgeWorker(
  connection: Redis,
  embeddings: EmbeddingProvider,
): Worker<ProcessKnowledgeDocumentData> {
  async function markFailed(job: Job<ProcessKnowledgeDocumentData>, message: string) {
    const { backgroundJobId, documentId } = job.data;
    try {
      await ingestion.markIngestionFailed(backgroundJobId, documentId, message, embeddings);
    } catch (err) {
      // Don't replace the original processing error with this one.
      log.error({ err, documentId, jobId: job.id }, "Could not record job failure");
    }
  }

  async function processJob(job: Job<ProcessKnowledgeDocumentData>) {
    if (job.name !== PROCESS_KNOWLEDGE_DOCUMENT_JOB) throw new UnrecoverableError(`Unknown job: ${job.name}`);
    const { backgroundJobId, documentId } = job.data;
    const attempt = job.attemptsMade + 1;
    log.info({ jobId: job.id, documentId, attempt }, "Processing document");

    try {
      await ingestion.markJobStarted(backgroundJobId, attempt);
      const result = await ingestion.ingestDocument(documentId, embeddings);
      await ingestion.markJobCompleted(backgroundJobId, result);
      log.info({ jobId: job.id, documentId, ...result }, "Document processed");
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const permanent = err instanceof UnprocessableDocumentError;
      const isLastAttempt = permanent || attempt >= (job.opts.attempts ?? 1);
      log.error({ err, jobId: job.id, documentId, attempt, isLastAttempt }, "Document processing failed");

      if (isLastAttempt) await markFailed(job, message);
      else await ingestion.recordJobError(backgroundJobId, message);

      throw permanent ? new UnrecoverableError(message) : err;
    }
  }

  const worker = new Worker<ProcessKnowledgeDocumentData>(KNOWLEDGE_QUEUE_NAME, processJob, {
    connection,
    concurrency: env.workerConcurrency,
    // Parsing a large PDF can hold the event loop; give the lock plenty of room.
    lockDuration: 120_000,
  });

  // A job that stalls too often is failed by BullMQ without the processor running.
  worker.on("failed", (job, err) => {
    if (job && err.message.includes("stalled")) void markFailed(job, err.message);
  });
  worker.on("error", (err) => log.error({ err }, "Worker error"));

  return worker;
}
