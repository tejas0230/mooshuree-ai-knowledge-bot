import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { departments, employees } from "../models";
import { createLogger } from "../utils/logger";
import { fetchActiveBiginUsers } from "./bigin.service";
import type { BiginUser } from "./bigin.service";

const log = createLogger("employee-sync");

// Bigin roles whose name differs from the department's. Keys and values are lowercase.
const ROLE_ALIASES: Record<string, string> = {
  "sales closure team": "sales",
};

// Hand-added test employees; the sync leaves them alone.
const TEST_ID_PREFIX = "test-";

export interface EmployeeSyncResult extends Record<string, unknown> {
  fetched: number;
  created: number;
  updated: number;
  deactivated: number;
  skippedNoPhone: string[]; // new users not added: names
  phoneConflicts: string[]; // number already belongs to another employee: names
  unmappedRoles: string[]; // roles with no matching department
}

// Digits with country code, which is how WhatsApp reports a sender. Bare
// 10-digit numbers are taken to be Indian.
function normalizePhone(value: string | null | undefined): string | null {
  let digits = (value ?? "").replace(/\D/g, "").replace(/^00/, "");
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  return digits.length >= 11 && digits.length <= 15 ? digits : null;
}

// Makes the employees table match Bigin's active users: adds new ones, updates
// changed ones and deactivates the rest. Rows are never deleted, so their
// sessions and messages stay intact.
export async function syncEmployees(): Promise<EmployeeSyncResult> {
  const users = (await fetchActiveBiginUsers()).filter((user: BiginUser) => user.status === "active");
  // An empty list is far more likely a fault than everyone leaving.
  if (users.length === 0) throw new Error("Bigin returned no active users; employees left unchanged");

  const result = await db.transaction(async (tx) => {
    const departmentRows = await tx.select({ id: departments.id, name: departments.name }).from(departments);
    const departmentIds = new Map(departmentRows.map((d) => [d.name.toLowerCase(), d.id]));

    const existing = await tx.select().from(employees).for("update");
    const byBiginId = new Map(existing.map((e) => [e.biginUserId, e]));
    const phoneOwners = new Map(existing.map((e) => [e.phoneNumber.replace(/\D/g, ""), e.biginUserId]));

    const summary: EmployeeSyncResult = {
      fetched: users.length,
      created: 0,
      updated: 0,
      deactivated: 0,
      skippedNoPhone: [],
      phoneConflicts: [],
      unmappedRoles: [],
    };
    const unmapped = new Set<string>();
    const now = new Date();

    for (const user of users) {
      const current = byBiginId.get(user.id);
      const name = user.full_name?.trim() || current?.name || "Unknown";

      const role = user.role?.name?.trim() ?? "";
      const roleKey = role.toLowerCase();
      const departmentId = departmentIds.get(ROLE_ALIASES[roleKey] ?? roleKey) ?? null;
      if (!departmentId) unmapped.add(role || "(no role)");

      let phone = normalizePhone(user.mobile) ?? normalizePhone(user.phone);
      if (phone && (phoneOwners.get(phone) ?? user.id) !== user.id) {
        summary.phoneConflicts.push(name);
        phone = null;
      }
      if (phone) phoneOwners.set(phone, user.id);

      if (!current) {
        if (!phone) {
          summary.skippedNoPhone.push(name);
          continue;
        }
        await tx.insert(employees).values({
          biginUserId: user.id,
          name,
          phoneNumber: phone,
          departmentId,
          isActive: true,
          lastSyncedAt: now,
        });
        summary.created++;
        continue;
      }

      // A number missing in Bigin doesn't wipe the one already stored.
      const phoneNumber = phone ?? current.phoneNumber;
      const changed =
        current.name !== name ||
        current.departmentId !== departmentId ||
        current.phoneNumber !== phoneNumber ||
        !current.isActive;
      await tx
        .update(employees)
        .set({ name, departmentId, phoneNumber, isActive: true, lastSyncedAt: now })
        .where(eq(employees.id, current.id));
      if (changed) summary.updated++;
    }

    const activeIds = new Set(users.map((user) => user.id));
    const departed = existing
      .filter((e) => e.isActive && !activeIds.has(e.biginUserId) && !e.biginUserId.startsWith(TEST_ID_PREFIX))
      .map((e) => e.id);
    if (departed.length > 0) {
      await tx
        .update(employees)
        .set({ isActive: false, lastSyncedAt: now })
        .where(inArray(employees.id, departed));
    }
    summary.deactivated = departed.length;
    summary.unmappedRoles = [...unmapped];
    return summary;
  });

  const { skippedNoPhone, phoneConflicts, unmappedRoles } = result;
  if (skippedNoPhone.length || phoneConflicts.length || unmappedRoles.length) {
    log.warn({ skippedNoPhone, phoneConflicts, unmappedRoles }, "Employee sync needs attention");
  }
  log.info(
    {
      fetched: result.fetched,
      created: result.created,
      updated: result.updated,
      deactivated: result.deactivated,
    },
    "Employees synced",
  );
  return result;
}
