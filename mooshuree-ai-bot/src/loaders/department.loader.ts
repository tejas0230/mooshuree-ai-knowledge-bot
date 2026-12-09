import { db, pool } from "../db";
import { departments } from "../models";
import type { NewDepartment } from "../models";
import { createLogger } from "../utils/logger";

const log = createLogger("department-loader");

export const defaultDepartments: NewDepartment[] = [
  { name: "Client servicing" },
  { name: "Editors" },
  { name: "Shoot" },
  { name: "HR" },
  { name: "Sales" },
  { name: "B2B" },
  { name: "Finance" },
  { name: "FOUNDERS" },
  { name: "Marketing" },
];

// Idempotent: departments that already exist (by unique name) are left untouched.
export async function loadDepartments(): Promise<void> {
  const inserted = await db
    .insert(departments)
    .values(defaultDepartments)
    .onConflictDoNothing({ target: departments.name })
    .returning({ name: departments.name });

  log.info(
    { inserted: inserted.map((d) => d.name), skipped: defaultDepartments.length - inserted.length },
    "Departments loaded",
  );
}

// Run directly: npm run load:departments
if (require.main === module) {
  loadDepartments()
    .then(() => pool.end())
    .catch(async (err: unknown) => {
      log.fatal({ err }, "Department loader failed");
      await pool.end();
      process.exit(1);
    });
}
