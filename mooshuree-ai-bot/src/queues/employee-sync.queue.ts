import { Queue } from "bullmq";
import { env } from "../config/env";
import { createRedisConnection } from "../db";

export const EMPLOYEE_SYNC_QUEUE_NAME = "employee-sync";
export const SYNC_EMPLOYEES_JOB = "sync-employees";

const jobOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 60_000 },
  removeOnComplete: 100,
  removeOnFail: 100,
};

let queue: Queue | undefined;

export function getEmployeeSyncQueue(): Queue {
  queue ??= new Queue(EMPLOYEE_SYNC_QUEUE_NAME, {
    connection: createRedisConnection(),
    defaultJobOptions: jobOptions,
  });
  return queue;
}

// The daily run. Upserting by a fixed id means restarts and extra worker
// instances don't create duplicate schedules.
export async function scheduleEmployeeSync(): Promise<void> {
  await getEmployeeSyncQueue().upsertJobScheduler(
    "daily-employee-sync",
    { pattern: env.employeeSyncCron, tz: "Asia/Kolkata" },
    { name: SYNC_EMPLOYEES_JOB, opts: jobOptions },
  );
}

export async function closeEmployeeSyncQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}
