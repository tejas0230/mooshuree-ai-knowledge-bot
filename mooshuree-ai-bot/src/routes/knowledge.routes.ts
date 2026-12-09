import { Router } from "express";
import {
  deleteKnowledgeDocument,
  downloadKnowledgeFile,
  getKnowledgeDocument,
} from "../controllers/knowledge.controller";

const router = Router();

router.get("/:id", getKnowledgeDocument);
router.get("/:id/file", downloadKnowledgeFile);
router.delete("/:id", deleteKnowledgeDocument);

export default router;
