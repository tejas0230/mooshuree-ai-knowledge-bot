import { and, desc, eq, gt } from "drizzle-orm";
import { env } from "../config/env";
import { db } from "../db";
import { departments, employees, escalationResponses, escalations, messages } from "../models";
import type { Escalation } from "../models";
import { createLogger } from "../utils/logger";
import { classifyFounderMessage, rewriteFounderAnswer } from "./llm.service";
import { createKnowledgeDocument } from "./knowledge.service";
import { isWindowClosedError, sendTemplateMessage, sendTextMessage } from "./whatsapp.service";

const log = createLogger("escalation-service");

// How many open escalations the classifier is shown.
const OPEN_LIMIT = 10;
const MAX_TITLE_LENGTH = 255;
// WhatsApp allows free-form text for 24 hours after the recipient's last message; a margin avoids races.
const FREE_FORM_WINDOW_MS = 23 * 60 * 60 * 1000;

export const ESCALATED_REPLY =
  "I couldn't find this in the knowledge base, so I've asked the founder. I'll message you here as soon as there's an answer.";
export const NOT_FOUND_REPLY = "I couldn't find this in the department's documents.";

const FOUNDER_ALREADY_ANSWERED = "That question has already been answered, so I haven't changed anything.";
const FOUNDER_NOT_USABLE =
  "That didn't look like an answer to the question, so I haven't saved it. Swipe-reply to the question message with the answer.";
const FOUNDER_THANKS = "Thanks, I've saved your answer to the knowledge base and sent it to the employee.";

export type FounderOutcome = "answer_saved" | "already_resolved" | "not_usable";

function digits(phone: string): string {
  return phone.replace(/\D/g, "");
}

async function findFounder() {
  if (!env.escalationFounderBiginUserId) return undefined;
  const [founder] = await db
    .select({ id: employees.id, name: employees.name, phoneNumber: employees.phoneNumber })
    .from(employees)
    .where(and(eq(employees.biginUserId, env.escalationFounderBiginUserId), eq(employees.isActive, true)));
  return founder;
}

// True if this person messaged the bot recently enough for free (non-template) replies.
async function isWithinFreeWindow(employeeId: string): Promise<boolean> {
  const [recent] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.employeeId, employeeId),
        eq(messages.senderType, "employee"),
        gt(messages.createdAt, new Date(Date.now() - FREE_FORM_WINDOW_MS)),
      ),
    )
    .limit(1);
  return Boolean(recent);
}

// Sends a message and stores it, keeping Meta's id so a swipe-reply to it can be recognised.
// Template messages are billed and free-form text is not, so with a `template` the text is sent normally when
// the recipient's 24-hour window is open (or if Meta says it is closed after all, the template is used).
async function sendAndStore(params: {
  to: string;
  text: string;
  template?: { variables: string[] };
  employeeId: string;
  sessionId?: string | null;
  replyToMessageId?: string | null;
  escalationId: string;
}): Promise<void> {
  const to = digits(params.to);
  const { template } = params;
  const sendTemplate = () =>
    sendTemplateMessage(
      to,
      { name: env.whatsappEscalationTemplate, language: env.whatsappTemplateLanguage },
      template?.variables ?? [],
    );

  let wamid: string;
  if (template && !(await isWithinFreeWindow(params.employeeId))) {
    wamid = await sendTemplate();
  } else {
    try {
      wamid = await sendTextMessage(to, params.text);
    } catch (err) {
      if (!template || !isWindowClosedError(err)) throw err;
      wamid = await sendTemplate();
    }
  }
  await db.insert(messages).values({
    employeeId: params.employeeId,
    sessionId: params.sessionId ?? null,
    whatsappMessageId: wamid || null,
    senderType: "assistant",
    messageType: "text",
    content: params.text,
    replyToMessageId: params.replyToMessageId ?? null,
    metadata: { escalationId: params.escalationId },
  });
}

// Sends the question to the founder. Returns true when it is now waiting for an answer.
// False (nothing left behind) when it could not be sent, so the caller must not promise a follow-up.
export async function escalateQuestion(params: {
  employeeId: string;
  questionMessageId: string;
  question: string; // standalone English version
}): Promise<boolean> {
  const { employeeId, questionMessageId, question } = params;

  const [asker] = await db
    .select({ id: employees.id, name: employees.name, departmentId: employees.departmentId, department: departments.name })
    .from(employees)
    .leftJoin(departments, eq(departments.id, employees.departmentId))
    .where(eq(employees.id, employeeId));
  if (!asker?.departmentId) return false;

  const founder = await findFounder();
  if (!founder) {
    log.warn("Escalation founder not found: check ESCALATION_FOUNDER_BIGIN_USER_ID and that they were synced with a phone number");
    return false;
  }
  // The founder's own unanswerable questions have nobody to go to.
  if (founder.id === asker.id) return false;

  // The same person asking the same thing again doesn't send a second message.
  const [open] = await db
    .select({ id: escalations.id })
    .from(escalations)
    .where(
      and(eq(escalations.employeeId, employeeId), eq(escalations.question, question), eq(escalations.status, "pending")),
    )
    .limit(1);
  if (open) return true;

  const [escalation] = await db
    .insert(escalations)
    .values({ employeeId, departmentId: asker.departmentId, questionMessageId, question, status: "pending" })
    .returning({ id: escalations.id });

  // Mirrors the template body, so the founder sees the same message either way.
  const text = `New question from ${asker.name} (${asker.department ?? "no department"}) that the knowledge base couldn't answer:\n\n${question}\n\nSwipe-reply to this message with the answer. It will be added to the knowledge base and sent to them.`;
  try {
    await sendAndStore({
      to: founder.phoneNumber,
      text,
      // Same wording as the approved template body, with these as {{1}}, {{2}}, {{3}}.
      template: { variables: [asker.name, asker.department ?? "no department", question] },
      employeeId: founder.id,
      escalationId: escalation.id,
    });
  } catch (err) {
    log.error({ err, escalationId: escalation.id }, "Failed to send escalation to the founder");
    // The send may have worked and only the saving failed; either way nothing can be answered now.
    await db.delete(escalations).where(eq(escalations.id, escalation.id));
    return false;
  }
  log.info({ escalationId: escalation.id }, "Question escalated to the founder");
  return true;
}

// Called for every incoming employee message. Returns null when the message is not a founder's answer, and
// the caller then handles it as a normal question.
//  - From someone other than the escalation founder: null.
//  - A swipe-reply to an escalation message: that is the answer (no AI involved in deciding).
//  - A swipe-reply to anything else: null (a normal question).
//  - Not a swipe-reply, and escalations are open: Claude decides which one it answers, if any.
export async function handleFounderMessage(params: {
  employeeId: string;
  messageId: string;
  text: string;
  quotedWamid?: string;
}): Promise<FounderOutcome | null> {
  const { employeeId, messageId, text, quotedWamid } = params;

  const founder = await findFounder();
  if (!founder || founder.id !== employeeId) return null;

  let escalation: Escalation | undefined;
  if (quotedWamid) {
    const [quoted] = await db
      .select({ metadata: messages.metadata })
      .from(messages)
      .where(and(eq(messages.whatsappMessageId, quotedWamid), eq(messages.senderType, "assistant")))
      .limit(1);
    const escalationId = quoted?.metadata?.escalationId;
    if (typeof escalationId !== "string") return null;
    [escalation] = await db.select().from(escalations).where(eq(escalations.id, escalationId));
    if (!escalation) return null;
  } else {
    const open = await db
      .select()
      .from(escalations)
      .where(eq(escalations.status, "pending"))
      .orderBy(desc(escalations.createdAt))
      .limit(OPEN_LIMIT);
    if (open.length === 0) return null;
    const chosen = await classifyFounderMessage(
      text,
      open.map((e) => e.question),
    );
    if (chosen === null) return null;
    escalation = open[chosen - 1];
    log.info({ escalationId: escalation.id }, "Founder message classified as an answer");
  }

  return applyFounderAnswer({ escalation, founder, messageId, reply: text });
}

async function notifyFounder(founder: { id: string; phoneNumber: string }, text: string, escalationId: string) {
  try {
    await sendAndStore({ to: founder.phoneNumber, text, employeeId: founder.id, escalationId });
  } catch (err) {
    log.error({ err, escalationId }, "Failed to message the founder");
  }
}

async function applyFounderAnswer(params: {
  escalation: Escalation;
  founder: { id: string; name: string; phoneNumber: string };
  messageId: string;
  reply: string;
}): Promise<FounderOutcome> {
  const { escalation, founder, messageId, reply } = params;

  // Claim it, so two quick messages can't both answer the same escalation.
  const [claimed] = await db
    .update(escalations)
    .set({ status: "responded" })
    .where(and(eq(escalations.id, escalation.id), eq(escalations.status, "pending")))
    .returning({ id: escalations.id });
  if (!claimed) {
    await notifyFounder(founder, FOUNDER_ALREADY_ANSWERED, escalation.id);
    return "already_resolved";
  }

  try {
    if (!escalation.departmentId) throw new Error("Escalation has no department");

    const normalized = await rewriteFounderAnswer(escalation.question, reply);
    if (!normalized) {
      await db.update(escalations).set({ status: "pending" }).where(eq(escalations.id, escalation.id));
      await notifyFounder(founder, FOUNDER_NOT_USABLE, escalation.id);
      return "not_usable";
    }

    // The worker chunks and embeds it like any other text document.
    const { document } = await createKnowledgeDocument({
      departmentId: escalation.departmentId,
      title: escalation.question.slice(0, MAX_TITLE_LENGTH),
      description: "Founder's answer to an escalated employee question",
      createdBy: null,
      sourceType: "text",
      content: normalized,
    });

    await db.insert(escalationResponses).values({
      escalationId: escalation.id,
      originalResponse: reply,
      normalizedResponse: normalized,
      approvalStatus: "approved",
      respondedBy: founder.name,
      responseMessageId: messageId,
      approvedAt: new Date(),
    });
    await db.update(escalations).set({ status: "resolved" }).where(eq(escalations.id, escalation.id));
    log.info({ escalationId: escalation.id, documentId: document.id }, "Escalation answered and queued for embedding");
  } catch (err) {
    // Back to open, so the founder can answer again.
    await db.update(escalations).set({ status: "pending" }).where(eq(escalations.id, escalation.id));
    throw err;
  }

  await sendAnswerToEmployee(escalation);
  await notifyFounder(founder, FOUNDER_THANKS, escalation.id);
  return "answer_saved";
}

// Tells the employee who asked. Free-form WhatsApp text only works within 24 hours of their last message;
// beyond that the send fails and is only logged.
async function sendAnswerToEmployee(escalation: Escalation) {
  if (!escalation.employeeId) return;
  const [row] = await db
    .select({ phoneNumber: employees.phoneNumber, answer: escalationResponses.normalizedResponse })
    .from(employees)
    .innerJoin(escalationResponses, eq(escalationResponses.escalationId, escalation.id))
    .where(eq(employees.id, escalation.employeeId))
    .limit(1);
  if (!row?.answer) return;

  const [question] = escalation.questionMessageId
    ? await db
        .select({ sessionId: messages.sessionId })
        .from(messages)
        .where(eq(messages.id, escalation.questionMessageId))
    : [];

  try {
    await sendAndStore({
      to: row.phoneNumber,
      text: `Update on your question "${escalation.question}":\n\n${row.answer}`,
      employeeId: escalation.employeeId,
      sessionId: question?.sessionId,
      replyToMessageId: escalation.questionMessageId,
      escalationId: escalation.id,
    });
  } catch (err) {
    log.error({ err, escalationId: escalation.id }, "Failed to send the founder's answer to the employee");
  }
}
