import { Router } from "express";
import { receiveWhatsappWebhook } from "../controllers/webhook.controller";

const router = Router();

router.post("/whatsapp", receiveWhatsappWebhook);

export default router;
