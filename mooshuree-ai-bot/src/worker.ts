import { closeAll, connectAll, createRedisConnection } from "./db";
import { closeEmployeeSyncQueue, scheduleEmployeeSync } from "./queues/employee-sync.queue";
import { isBiginConfigured } from "./services/bigin.service";
import { createGeminiEmbeddingProvider } from "./services/embedding.service";
import { ensureKnowledgeCollection } from "./services/vector-store.service";
import { logger } from "./utils/logger";
import { createEmployeeSyncWorker } from "./workers/employee-sync.worker";
import { createKnowledgeWorker } from "./workers/knowledge.worker";

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
});

process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "Uncaught exception, exiting");
  process.exit(1);
});

async function main() {
  const embeddings = createGeminiEmbeddingProvider();
  await connectAll();
  await ensureKnowledgeCollection(embeddings);

  const connection = createRedisConnection();
  const worker = createKnowledgeWorker(connection, embeddings);
  logger.info("Knowledge worker waiting for jobs");

  const syncConnection = createRedisConnection();
  const syncWorker = createEmployeeSyncWorker(syncConnection);
  if (isBiginConfigured()) {
    await scheduleEmployeeSync();
    logger.info("Daily employee sync scheduled");
  } else {
    logger.warn("ACTIVE_USERS_URL not set, daily employee sync not scheduled");
  }

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, finishing active jobs...`);
    await Promise.all([worker.close(), syncWorker.close()]);
    await closeEmployeeSyncQueue();
    await Promise.all([connection.quit(), syncConnection.quit()]);
    await closeAll();
    logger.info("Shutdown complete");
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch(async (err) => {
  logger.fatal({ err }, "Failed to start worker");
  await closeAll();
  process.exit(1);
});
