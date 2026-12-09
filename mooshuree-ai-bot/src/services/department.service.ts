import { asc, eq } from "drizzle-orm";
import { db } from "../db";
import { departments } from "../models";
import type { Department } from "../models";
import { NotFoundError } from "../utils/errors";
import type { Pagination } from "../utils/validation";

export interface ListDepartmentsOptions extends Pagination {
  isActive?: boolean;
}

export async function listDepartments({ limit, offset, isActive }: ListDepartmentsOptions) {
  const where = isActive === undefined ? undefined : eq(departments.isActive, isActive);
  const [data, total] = await Promise.all([
    db.select().from(departments).where(where).orderBy(asc(departments.name)).limit(limit).offset(offset),
    db.$count(departments, where),
  ]);
  return { data, total };
}

export async function getDepartmentById(id: string): Promise<Department> {
  const [department] = await db.select().from(departments).where(eq(departments.id, id));
  if (!department) throw new NotFoundError("Department not found");
  return department;
}

export async function getDepartmentPrompt(id: string) {
  const [row] = await db
    .select({ id: departments.id, name: departments.name, systemPrompt: departments.systemPrompt })
    .from(departments)
    .where(eq(departments.id, id));
  if (!row) throw new NotFoundError("Department not found");
  return row;
}

export async function updateDepartmentPrompt(id: string, systemPrompt: string | null) {
  const [row] = await db
    .update(departments)
    .set({ systemPrompt })
    .where(eq(departments.id, id))
    .returning({
      id: departments.id,
      name: departments.name,
      systemPrompt: departments.systemPrompt,
      updatedAt: departments.updatedAt,
    });
  if (!row) throw new NotFoundError("Department not found");
  return row;
}
