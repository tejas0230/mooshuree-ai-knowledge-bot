import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { env } from "../config/env";
import { BadRequestError, HttpError } from "../utils/errors";
import { knowledgeUploadDir } from "../utils/storage";

const PDF_MIME_TYPE = "application/pdf";

const pdfUpload = multer({
  storage: multer.diskStorage({
    destination: knowledgeUploadDir,
    // Never trust the client's filename on disk.
    filename: (_req, _file, cb) => cb(null, `${randomUUID()}.pdf`),
  }),
  limits: { fileSize: env.maxUploadBytes, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === PDF_MIME_TYPE) cb(null, true);
    else cb(new BadRequestError("Invalid file", { file: "must be a PDF" }));
  },
}).single("file");

// Accepts one PDF in the multipart field "file" and translates multer's errors
// into HttpErrors so they reach errorHandler as 4xx.
export function uploadKnowledgePdf(req: Request, res: Response, next: NextFunction) {
  pdfUpload(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        next(new HttpError(413, "File too large", { file: `must be at most ${env.maxUploadBytes} bytes` }));
      } else {
        next(new BadRequestError("Invalid upload", { [err.field ?? "file"]: err.message }));
      }
      return;
    }
    next(err);
  });
}
