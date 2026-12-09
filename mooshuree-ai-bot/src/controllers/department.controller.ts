import type { Request, Response } from "express";
import * as departmentService from "../services/department.service";
import { BadRequestError } from "../utils/errors";
import { parseOptionalBoolean, parsePagination, parseUuidParam } from "../utils/validation";

const MAX_PROMPT_LENGTH = 20_000;

// GET /api/departments?limit=&offset=&isActive=
export async function listDepartments(req: Request, res: Response) {
  const { limit, offset } = parsePagination(req.query);
  const isActive = parseOptionalBoolean(req.query.isActive, "isActive");

  const { data, total } = await departmentService.listDepartments({ limit, offset, isActive });
  res.json({ data, pagination: { limit, offset, total } });
}

// GET /api/departments/:id
export async function getDepartment(req: Request, res: Response) {
  const id = parseUuidParam(req.params.id);
  const department = await departmentService.getDepartmentById(id);
  res.json({ data: department });
}

// GET /api/departments/:id/prompt
export async function getDepartmentPrompt(req: Request, res: Response) {
  const id = parseUuidParam(req.params.id);
  const prompt = await departmentService.getDepartmentPrompt(id);
  res.json({ data: prompt });
}

// PUT /api/departments/:id/prompt   body: { systemPrompt: string | null }
export async function updateDepartmentPrompt(req: Request, res: Response) {
  const id = parseUuidParam(req.params.id);
  const systemPrompt = parseSystemPrompt(req.body);

  const updated = await departmentService.updateDepartmentPrompt(id, systemPrompt);
  req.log.info({ departmentId: id, cleared: systemPrompt === null }, "Department prompt updated");
  res.json({ data: updated });
}

// Empty or whitespace-only clears the prompt (stored as null).
function parseSystemPrompt(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("systemPrompt" in body)) {
    throw new BadRequestError("Invalid body", { systemPrompt: "is required (string or null)" });
  }
  const { systemPrompt } = body;
  if (systemPrompt === null) return null;
  if (typeof systemPrompt !== "string") {
    throw new BadRequestError("Invalid body", { systemPrompt: "must be a string or null" });
  }
  const trimmed = systemPrompt.trim();
  if (trimmed.length > MAX_PROMPT_LENGTH) {
    throw new BadRequestError("Invalid body", {
      systemPrompt: `must be at most ${MAX_PROMPT_LENGTH} characters`,
    });
  }
  return trimmed === "" ? null : trimmed;
}
