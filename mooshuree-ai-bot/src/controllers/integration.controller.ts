import type { Request, Response } from "express";
import { getEmployeeSyncQueue, SYNC_EMPLOYEES_JOB } from "../queues/employee-sync.queue";
import { isBiginConfigured } from "../services/bigin.service";
import { HttpError } from "../utils/errors";

// POST /api/integrations/bigin/sync
// Queues a sync for the worker; the outcome is recorded in background_jobs.
export async function syncBiginEmployees(req: Request, res: Response) {
  if (!isBiginConfigured()) throw new HttpError(503, "Bigin is not configured");
  const job = await getEmployeeSyncQueue().add(SYNC_EMPLOYEES_JOB, {});
  req.log.info({ jobId: job.id }, "Employee sync queued");
  res.status(202).json({ data: { jobId: job.id, status: "queued" } });
}
