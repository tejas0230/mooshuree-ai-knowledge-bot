import { Queue } from "bullmq";
import { createRedisConnection } from "../db";

export const KNOWLEDGE_QUEUE_NAME = "knowledge-processing";
export const PROCESS_KNOWLEDGE_DOCUMENT_JOB = "process-knowledge-document";

// What the worker receives. `backgroundJobId` points at the background_jobs row
// the worker must update (status, attempts, result/error).
export interface ProcessKnowledgeDocumentData {
  backgroundJobId: string;
  documentId: string;
  departmentId: string;
  sourceType: "text" | "pdf";
}

let queue: Queue<ProcessKnowledgeDocumentData> | undefined;

// Created on first use so importing this module doesn't open a Redis connection.
export function getKnowledgeQueue(): Queue<ProcessKnowledgeDocumentData> {
  queue ??= new Queue<ProcessKnowledgeDocumentData>(KNOWLEDGE_QUEUE_NAME, {
    connection: createRedisConnection(),
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: 1_000,
      removeOnFail: 5_000,
    },
  });
  return queue;
}

export async function closeKnowledgeQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}
