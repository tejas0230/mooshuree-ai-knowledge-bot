import { BadRequestError } from "./errors";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

// Validates a route param as a UUID so a malformed id is a 400, not a Postgres 500.
export function parseUuidParam(value: unknown, name = "id"): string {
  if (!isUuid(value)) {
    throw new BadRequestError(`Invalid ${name}`, { [name]: "must be a UUID" });
  }
  return value;
}

export interface Pagination {
  limit: number;
  offset: number;
}

// Parses ?limit=&offset= with defaults and bounds.
export function parsePagination(
  query: Record<string, unknown>,
  { defaultLimit = 20, maxLimit = 100 } = {},
): Pagination {
  const limit = parseNonNegativeInt(query.limit, "limit") ?? defaultLimit;
  const offset = parseNonNegativeInt(query.offset, "offset") ?? 0;
  if (limit < 1 || limit > maxLimit) {
    throw new BadRequestError("Invalid limit", { limit: `must be between 1 and ${maxLimit}` });
  }
  return { limit, offset };
}

function parseNonNegativeInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new BadRequestError(`Invalid ${name}`, { [name]: "must be a non-negative integer" });
  }
  return Number(value);
}

// Parses an optional ?flag=true|false query value.
export function parseOptionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new BadRequestError(`Invalid ${name}`, { [name]: "must be true or false" });
}

// Parses an optional query value that must be one of `allowed` (e.g. a model's status array).
export function parseOptionalEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  name: string,
): T | undefined {
  if (value === undefined) return undefined;
  const match = allowed.find((option) => option === value);
  if (match === undefined) {
    throw new BadRequestError(`Invalid ${name}`, { [name]: `must be one of: ${allowed.join(", ")}` });
  }
  return match;
}
