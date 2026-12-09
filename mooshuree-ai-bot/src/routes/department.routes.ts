import { Router } from "express";
import {
  getDepartment,
  getDepartmentPrompt,
  listDepartments,
  updateDepartmentPrompt,
} from "../controllers/department.controller";
import {
  createKnowledgeDocument,
  listDepartmentKnowledge,
  uploadKnowledgeDocument,
} from "../controllers/knowledge.controller";
import { uploadKnowledgePdf } from "../middlewares/upload.middleware";

const router = Router();

router.get("/", listDepartments);
router.get("/:id", getDepartment);
router.get("/:id/prompt", getDepartmentPrompt);
router.put("/:id/prompt", updateDepartmentPrompt);

// Department-scoped knowledge
router.get("/:id/knowledge", listDepartmentKnowledge);
router.post("/:id/knowledge", createKnowledgeDocument);
router.post("/:id/knowledge/upload", uploadKnowledgePdf, uploadKnowledgeDocument);

export default router;
