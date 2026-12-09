import app from "./app";
import { env } from "./config/env";
import { closeAll, connectAll } from "./db";
import { closeEmployeeSyncQueue } from "./queues/employee-sync.queue";
import { closeKnowledgeQueue } from "./queues/knowledge.queue";
import { logger } from "./utils/logger";

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
});

process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "Uncaught exception, exiting");
  process.exit(1);
});

async function main() {
  await connectAll();

  const server = app.listen(env.port, () => {
    logger.info(`Server running on http://localhost:${env.port}`);
  });

  const shutdown = (signal: string) => {
    logger.info(`${signal} received, shutting down...`);
    server.close(async () => {
      await closeKnowledgeQueue();
      await closeEmployeeSyncQueue();
      await closeAll();
      logger.info("Shutdown complete");
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch(async (err) => {
  logger.fatal({ err }, "Failed to start server");
  await closeAll();
  process.exit(1);
});
