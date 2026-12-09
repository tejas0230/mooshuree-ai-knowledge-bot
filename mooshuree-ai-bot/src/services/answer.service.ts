import { and, desc, eq, ne } from "drizzle-orm";
import { db } from "../db";
import { departments, employees, messages } from "../models";
import { env } from "../config/env";
import { createLogger } from "../utils/logger";
import { escalateQuestion, ESCALATED_REPLY, NOT_FOUND_REPLY } from "./escalation.service";
import { generateAnswer, rewriteQuery } from "./llm.service";
import type { HistoryMessage } from "./llm.service";
import { searchDepartmentKnowledge } from "./retrieval.service";

const log = createLogger("answer-service");

const HISTORY_LIMIT = 5;
const NO_DEPARTMENT_REPLY = "Your account isn't linked to a department yet, so I can't look anything up. Please contact HR.";

export interface Question {
  employeeId: string;
  sessionId: string;
  messageId: string;
  content: string;
}

// The messages before this one in the same session, oldest first.
async function recentHistory(sessionId: string, messageId: string): Promise<HistoryMessage[]> {
  const rows = await db
    .select({ senderType: messages.senderType, content: messages.content })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), ne(messages.id, messageId)))
    .orderBy(desc(messages.createdAt))
    .limit(HISTORY_LIMIT);

  return rows.reverse().flatMap((row) =>
    row.content ? [{ role: row.senderType === "employee" ? "user" : "assistant", content: row.content }] : [],
  );
}

// Rewrite -> search the employee's department -> answer from the chunks -> save the reply.
// When the documents have nothing, the question goes to the founder and the employee is told so.
export async function answerQuestion({ employeeId, sessionId, messageId, content }: Question): Promise<string> {
  const [employee] = await db
    .select({ departmentId: departments.id, instructions: departments.systemPrompt })
    .from(employees)
    .leftJoin(departments, eq(departments.id, employees.departmentId))
    .where(eq(employees.id, employeeId));

  let answer = NO_DEPARTMENT_REPLY;
  let metadata: Record<string, unknown> = {};

  if (employee?.departmentId) {
    const history = await recentHistory(sessionId, messageId);
    const query = await rewriteQuery(history, content);
    const chunks = await searchDepartmentKnowledge(employee.departmentId, query);
    log.debug({ messageId, query, chunkCount: chunks.length }, "Knowledge searched");

    const generated = await generateAnswer({
      history,
      message: content,
      excerpts: chunks,
      departmentInstructions: employee.instructions,
    });
    answer = generated.answer;
    metadata = { rewrittenQuery: query, chunkIds: chunks.map((c) => c.id), model: env.answerModel };

    if (!generated.found) {
      const escalated = await escalateQuestion({ employeeId, questionMessageId: messageId, question: query });
      answer = escalated ? ESCALATED_REPLY : NOT_FOUND_REPLY;
      metadata = { ...metadata, notFound: true, escalated };
    }
  }

  await db.insert(messages).values({
    employeeId,
    sessionId,
    senderType: "assistant",
    messageType: "text",
    content: answer,
    replyToMessageId: messageId,
    metadata,
  });
  log.info({ messageId, sessionId }, "Question answered");
  return answer;
}
