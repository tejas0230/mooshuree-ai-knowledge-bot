import { Worker } from "bullmq";
import type { Job } from "bullmq";
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { db } from "../db";
import { backgroundJobs } from "../models";
import { EMPLOYEE_SYNC_QUEUE_NAME, SYNC_EMPLOYEES_JOB } from "../queues/employee-sync.queue";
import { syncEmployees } from "../services/employee-sync.service";
import { createLogger } from "../utils/logger";

const log = createLogger("employee-sync-worker");

// Each attempt is recorded as its own background_jobs row.
async function processJob(job: Job) {
  const [row] = await db
    .insert(backgroundJobs)
    .values({
      jobType: SYNC_EMPLOYEES_JOB,
      status: "processing",
      payload: { queueJobId: job.id },
      attempts: job.attemptsMade + 1,
      startedAt: new Date(),
    })
    .returning({ id: backgroundJobs.id });

  try {
    const result = await syncEmployees();
    await db
      .update(backgroundJobs)
      .set({ status: "completed", result, completedAt: new Date() })
      .where(eq(backgroundJobs.id, row.id));
    return result;
  } catch (err) {
    log.error({ err, jobId: job.id }, "Employee sync failed");
    await db
      .update(backgroundJobs)
      .set({ status: "failed", error: err instanceof Error ? err.message : String(err), completedAt: new Date() })
      .where(eq(backgroundJobs.id, row.id));
    throw err;
  }
}

export function createEmployeeSyncWorker(connection: Redis): Worker {
  const worker = new Worker(EMPLOYEE_SYNC_QUEUE_NAME, processJob, { connection, concurrency: 1 });
  worker.on("error", (err) => log.error({ err }, "Worker error"));
  return worker;
}
