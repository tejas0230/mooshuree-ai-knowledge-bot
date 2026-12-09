import "dotenv/config";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

const nodeEnv = process.env.NODE_ENV || "development";

export const env = {
  nodeEnv,
  isProduction: nodeEnv === "production",
  port: Number(process.env.PORT) || 3000,
  logLevel: process.env.LOG_LEVEL || (nodeEnv === "production" ? "info" : "debug"),
  databaseUrl: required("DATABASE_URL"),
  redisUrl: required("REDIS_URL"),
  qdrantUrl: required("QDRANT_URL"),
  qdrantApiKey: process.env.QDRANT_API_KEY || undefined,
  jwtSecret: required("JWT_SECRET"),
  // Only the worker needs the key (it checks at startup), so the API can run without it.
  geminiApiKey: process.env.GEMINI_API_KEY || undefined,
  embeddingModel: process.env.EMBEDDING_MODEL || "gemini-embedding-001",
  embeddingDimensions: Number(process.env.EMBEDDING_DIMENSIONS) || 1536,
  workerConcurrency: Number(process.env.WORKER_CONCURRENCY) || 2,
  // Returns Bigin's active users; the employee sync is skipped when not set.
  activeUsersUrl: process.env.ACTIVE_USERS_URL || undefined,
  employeeSyncCron: process.env.EMPLOYEE_SYNC_CRON || "0 2 * * *",
  // Claude writes the answers and rewrites queries.
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || undefined,
  answerModel: process.env.ANSWER_MODEL || "claude-opus-5-5",
  rewriteModel: process.env.REWRITE_MODEL || "claude-opus-5-5",
  // Sending replies over the WhatsApp Cloud API.
  whatsappAccessToken: process.env.WHATSAPP_ACCESS_TOKEN || undefined,
  whatsappPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || undefined,
  whatsappApiVersion: process.env.WHATSAPP_API_VERSION || "v23.0",
  // Speech-to-text for voice notes (Sarvam).
  sarvamApiKey: process.env.SARVAM_API_KEY || undefined,
  sarvamModel: process.env.SARVAM_MODEL || "saaras:v4",
  // Questions the bot can't answer are escalated to this one person (their Bigin user id). They must exist in
  // `employees` with a phone number, so the employee sync has to have added them.
  escalationFounderBiginUserId: process.env.ESCALATION_FOUNDER_BIGIN_USER_ID || "1157800000001217012",
  // Approved template for the escalation message, used only when the founder's 24-hour window is closed.
  whatsappEscalationTemplate: process.env.WHATSAPP_TEMPLATE_ESCALATION || "founder_question_escalation",
  whatsappTemplateLanguage: process.env.WHATSAPP_TEMPLATE_LANGUAGE || "en",
  uploadDir: process.env.UPLOAD_DIR || "uploads",
  maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES) || 20 * 1024 * 1024,
};
