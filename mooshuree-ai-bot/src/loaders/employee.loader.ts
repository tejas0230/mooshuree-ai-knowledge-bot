import { pool } from "../db";
import { syncEmployees } from "../services/employee-sync.service";
import { createLogger } from "../utils/logger";

const log = createLogger("employee-loader");

// Run the Bigin sync once, now: npm run sync:employees
syncEmployees()
  .then(() => pool.end())
  .catch(async (err: unknown) => {
    log.fatal({ err }, "Employee sync failed");
    await pool.end();
    process.exitCode = 1;
  });
