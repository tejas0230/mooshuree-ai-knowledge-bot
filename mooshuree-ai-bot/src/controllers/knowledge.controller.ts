import { unlink } from "node:fs/promises";
import type { Request, Response } from "express";
import { knowledgeDocumentSourceTypes, knowledgeDocumentStatuses } from "../models";
import * as knowledgeService from "../services/knowledge.service";
import type { CreatedKnowledgeDocument } from "../services/knowledge.service";
import { BadRequestError } from "../utils/errors";
import { toStoredKnowledgePath } from "../utils/storage";
import { isUuid, parseOptionalEnum, parsePagination, parseUuidParam } from "../utils/validation";

const MAX_TITLE_LENGTH = 255;
const MAX_DESCRIPTION_LENGTH = 5_000;
const MAX_CONTENT_LENGTH = 1_000_000;

// POST /api/departments/:id/knowledge   body: { title, description?, content }
// Source type "text": the content is stored as the document's original content.
export async function createKnowledgeDocument(req: Request, res: Response) {
  const departmentId = parseUuidParam(req.params.id);
  const body = asBody(req.body);
  const title = parseTitle(body.title);
  const description = parseDescription(body.description);
  const content = parseContent(body.content);

  const created = await knowledgeService.createKnowledgeDocument({
    departmentId,
    title,
    description,
    createdBy: getCreatedBy(req),
    sourceType: "text",
    content,
  });
  sendCreated(req, res, created);
}

// POST /api/departments/:id/knowledge/upload   multipart: file (PDF), title, description?
// Source type "pdf": only the stored file's path is kept; the worker extracts the text.
export async function uploadKnowledgeDocument(req: Request, res: Response) {
  const file = req.file;
  if (!file) throw new BadRequestError("Invalid body", { file: "a PDF file is required" });

  try {
    const departmentId = parseUuidParam(req.params.id);
    const body = asBody(req.body);
    const title = parseTitle(body.title);
    const description = parseDescription(body.description);

    const created = await knowledgeService.createKnowledgeDocument({
      departmentId,
      title,
      description,
      createdBy: getCreatedBy(req),
      sourceType: "pdf",
      sourceFileUrl: toStoredKnowledgePath(file.path),
    });
    sendCreated(req, res, created);
  } catch (err) {
    // Nothing references the file if the document wasn't created.
    await unlink(file.path).catch((unlinkErr: unknown) =>
      req.log.warn({ err: unlinkErr, path: file.path }, "Failed to remove orphaned upload"),
    );
    throw err;
  }
}

function sendCreated(req: Request, res: Response, { document, job }: CreatedKnowledgeDocument) {
  req.log.info(
    { documentId: document.id, jobId: job.id, sourceType: document.sourceType },
    "Knowledge document accepted",
  );
  res.status(201).json({ data: { document, job: { id: job.id, status: job.status } } });
}

function asBody(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BadRequestError("Invalid body", { body: "must be an object" });
  }
  return body as Record<string, unknown>;
}

function parseTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BadRequestError("Invalid body", { title: "is required" });
  }
  const title = value.trim();
  if (title.length > MAX_TITLE_LENGTH) {
    throw new BadRequestError("Invalid body", { title: `must be at most ${MAX_TITLE_LENGTH} characters` });
  }
  return title;
}

// Optional: missing, null, or whitespace-only is stored as null.
function parseDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new BadRequestError("Invalid body", { description: "must be a string" });
  }
  const description = value.trim();
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new BadRequestError("Invalid body", {
      description: `must be at most ${MAX_DESCRIPTION_LENGTH} characters`,
    });
  }
  return description === "" ? null : description;
}

function parseContent(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BadRequestError("Invalid body", { content: "is required" });
  }
  if (value.length > MAX_CONTENT_LENGTH) {
    throw new BadRequestError("Invalid body", { content: `must be at most ${MAX_CONTENT_LENGTH} characters` });
  }
  return value.trim();
}

// The JWT subject is recorded as the author when it is a UUID (created_by is a uuid column).
function getCreatedBy(req: Request): string | null {
  const sub = req.auth?.sub;
  return isUuid(sub) ? sub : null;
}

// GET /api/departments/:id/knowledge?limit=&offset=&status=&sourceType=
// Documents and their processing status; original content and file location are left out.
export async function listDepartmentKnowledge(req: Request, res: Response) {
  const departmentId = parseUuidParam(req.params.id);
  const { limit, offset } = parsePagination(req.query);
  const status = parseOptionalEnum(req.query.status, knowledgeDocumentStatuses, "status");
  const sourceType = parseOptionalEnum(req.query.sourceType, knowledgeDocumentSourceTypes, "sourceType");

  const { data, total } = await knowledgeService.listDepartmentKnowledge({
    departmentId,
    status,
    sourceType,
    limit,
    offset,
  });
  res.json({ data, pagination: { limit, offset, total } });
}

// GET /api/knowledge/:id
// Documents are never edited in place: to change one, delete it and add it again.
export async function getKnowledgeDocument(req: Request, res: Response) {
  const id = parseUuidParam(req.params.id);
  const document = await knowledgeService.getKnowledgeDocumentById(id);
  res.json({ data: document });
}

// GET /api/knowledge/:id/file
// Downloads the uploaded PDF as an attachment named after the document's title.
export async function downloadKnowledgeFile(req: Request, res: Response) {
  const id = parseUuidParam(req.params.id);
  const { absolutePath, downloadName } = await knowledgeService.getKnowledgeDocumentFile(id);
  req.log.debug({ documentId: id }, "Knowledge file download");
  res.download(absolutePath, downloadName, { dotfiles: "deny" });
}

// DELETE /api/knowledge/:id
// Removes the document, its chunks, its vectors in Qdrant and any uploaded file. 409 while it is processing.
export async function deleteKnowledgeDocument(req: Request, res: Response) {
  const id = parseUuidParam(req.params.id);
  await knowledgeService.deleteKnowledgeDocument(id);
  res.status(204).end();
}
