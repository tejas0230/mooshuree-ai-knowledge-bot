import { env } from "../config/env";

export interface BiginUser {
  id: string;
  full_name?: string | null;
  status?: string | null;
  phone?: string | null;
  mobile?: string | null;
  role?: { name?: string | null } | null;
}

interface UsersPage {
  users?: BiginUser[];
  info?: { more_records?: boolean };
}

const TIMEOUT_MS = 30_000;

export function isBiginConfigured(): boolean {
  return Boolean(env.activeUsersUrl);
}

// Bigin's active users, served by an n8n webhook that handles the Zoho login.
// Throws rather than returning a partial list, which would deactivate people.
export async function fetchActiveBiginUsers(): Promise<BiginUser[]> {
  if (!env.activeUsersUrl) throw new Error("Missing env var: ACTIVE_USERS_URL");

  const response = await fetch(env.activeUsersUrl, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Active users request failed with status ${response.status}`);

  // n8n wraps Bigin's { users, info } response in an array.
  const body = (await response.json()) as UsersPage | UsersPage[];
  const pages = Array.isArray(body) ? body : [body];
  if (pages.length === 0 || !pages.every((page) => Array.isArray(page?.users))) {
    throw new Error("Active users response has no users list");
  }
  if (pages[pages.length - 1].info?.more_records) {
    throw new Error("Active users response is incomplete: the webhook did not return every page");
  }
  return pages.flatMap((page) => page.users ?? []);
}
