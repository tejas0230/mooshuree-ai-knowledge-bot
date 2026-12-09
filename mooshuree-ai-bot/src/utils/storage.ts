import { mkdirSync } from "node:fs";
import path from "node:path";
import { env } from "../config/env";

// Uploaded knowledge files live here. knowledge_documents.source_file_url stores a
// path relative to this folder, so moving UPLOAD_DIR doesn't break existing rows.
export const knowledgeUploadDir = path.resolve(env.uploadDir, "knowledge");
mkdirSync(knowledgeUploadDir, { recursive: true });

// Absolute path on disk -> value stored in source_file_url ("<uuid>.pdf").
export function toStoredKnowledgePath(absolutePath: string): string {
  return path.relative(knowledgeUploadDir, absolutePath).split(path.sep).join("/");
}

// Value stored in source_file_url -> absolute path on disk. Returns null if the
// stored value would point outside the upload folder.
export function resolveKnowledgeFile(storedPath: string): string | null {
  const absolute = path.resolve(knowledgeUploadDir, storedPath);
  return absolute.startsWith(knowledgeUploadDir + path.sep) ? absolute : null;
}

// Public API path that serves a document's uploaded file.
export function knowledgeFileUrl(documentId: string): string {
  return `/api/knowledge/${documentId}/file`;
}
