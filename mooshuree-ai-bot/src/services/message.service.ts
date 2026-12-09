import { and, desc, eq, gt, lte, sql } from "drizzle-orm";
import { db } from "../db";
import { employees, messages, sessions } from "../models";
import { createLogger } from "../utils/logger";

const log = createLogger("message-service");

// A session ends after this long without a message.
const SESSION_TIMEOUT_MS = 5 * 60 * 1000;

export interface IncomingMessage {
  phoneNumber: string; // digits only
  content: string;
  whatsappMessageId?: string; // Meta's "wamid..." id, used to drop redeliveries
  messageType?: "text" | "audio"; // default "text"; for "audio", content is the transcript
}

// Cheap check run before expensive work (downloading and transcribing a voice note).
// Same rules as receiveEmployeeMessage, without writing anything.
export async function screenIncoming(
  phoneNumber: string,
  whatsappMessageId: string,
): Promise<"ok" | "unknown_sender" | "duplicate"> {
  const [employee] = await db
    .select({ id: employees.id })
    .from(employees)
    .where(
      and(sql`regexp_replace(${employees.phoneNumber}, '[^0-9]', '', 'g') = ${phoneNumber}`, eq(employees.isActive, true)),
    )
    .limit(1);
  if (!employee) return "unknown_sender";

  const [existing] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.whatsappMessageId, whatsappMessageId))
    .limit(1);
  return existing ? "duplicate" : "ok";
}

export type ReceiveResult =
  | { status: "received"; employeeId: string; messageId: string; sessionId: string }
  | { status: "ignored"; reason: "unknown_sender" | "duplicate" };

// Stores a message from an employee in their current session, opening a new one
// if the last has timed out. Numbers that aren't an active employee are ignored.
export async function receiveEmployeeMessage({
  phoneNumber,
  content,
  whatsappMessageId,
  messageType = "text",
}: IncomingMessage): Promise<ReceiveResult> {
  const result = await db.transaction(async (tx): Promise<ReceiveResult> => {
    // Locking the employee row stops two quick messages from opening two sessions.
    const [employee] = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(
        and(
          // Stored numbers may contain "+", spaces or dashes.
          sql`regexp_replace(${employees.phoneNumber}, '[^0-9]', '', 'g') = ${phoneNumber}`,
          eq(employees.isActive, true),
        ),
      )
      .for("update");
    if (!employee) return { status: "ignored", reason: "unknown_sender" };

    // Checked after the employee lock, so a redelivery can't slip in alongside the original.
    if (whatsappMessageId) {
      const [existing] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.whatsappMessageId, whatsappMessageId))
        .limit(1);
      if (existing) return { status: "ignored", reason: "duplicate" };
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TIMEOUT_MS);

    await tx
      .update(sessions)
      .set({ status: "expired", expiredAt: now })
      .where(and(eq(sessions.employeeId, employee.id), eq(sessions.status, "active"), lte(sessions.expiresAt, now)));

    const [current] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.employeeId, employee.id), eq(sessions.status, "active"), gt(sessions.expiresAt, now)))
      .orderBy(desc(sessions.lastMessageAt))
      .limit(1);

    let sessionId: string;
    if (current) {
      sessionId = current.id;
      await tx.update(sessions).set({ lastMessageAt: now, expiresAt }).where(eq(sessions.id, sessionId));
    } else {
      const [created] = await tx
        .insert(sessions)
        .values({ employeeId: employee.id, status: "active", lastMessageAt: now, expiresAt })
        .returning({ id: sessions.id });
      sessionId = created.id;
    }

    const [message] = await tx
      .insert(messages)
      .values({
        employeeId: employee.id,
        sessionId,
        senderType: "employee",
        messageType,
        content,
        transcription: messageType === "audio" ? content : undefined,
        whatsappMessageId,
      })
      .returning({ id: messages.id });

    return { status: "received", employeeId: employee.id, messageId: message.id, sessionId };
  });

  if (result.status === "received") {
    log.info({ messageId: result.messageId, sessionId: result.sessionId }, "Employee message stored");
  } else {
    log.warn({ reason: result.reason }, "Incoming message ignored");
  }
  return result;
}
