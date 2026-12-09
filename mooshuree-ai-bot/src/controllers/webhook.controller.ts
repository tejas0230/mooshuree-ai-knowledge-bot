import type { Request, Response } from "express";
import { answerQuestion } from "../services/answer.service";
import { handleFounderMessage } from "../services/escalation.service";
import * as messageService from "../services/message.service";
import { transcribeVoiceNote } from "../services/voice.service";
import { sendTextMessage } from "../services/whatsapp.service";
import { BadRequestError } from "../utils/errors";

// WhatsApp's limit for a text message.
const MAX_MESSAGE_LENGTH = 4096;

const VOICE_FAILED_REPLY =
  "Sorry, I couldn't understand that voice message. Please try again with a shorter one (under 30 seconds), or type your question.";

// quotedWamid: the message this one is a swipe-reply to, if any.
type InboundMessage =
  | { kind: "text"; from: string; wamid: string; quotedWamid?: string; text: string }
  | { kind: "audio"; from: string; wamid: string; quotedWamid?: string; mediaId: string };

type MessageOutcome =
  | { messageId: string; status: "replied" | "answer_failed" | "send_failed" }
  | { messageId: string; status: "escalation_answered" | "escalation_already_resolved" | "escalation_not_usable" }
  | { messageId: string; status: "escalation_failed" }
  | { status: "transcription_failed" }
  | { status: "ignored"; reason: string };

// POST /api/webhooks/whatsapp   body: Meta's "whatsapp_business_account" event, forwarded by n8n
// (either the event itself, or n8n's webhook-node output: [{ headers, body, ... }]).
// Text and voice messages are answered (voice notes are transcribed first); statuses (sent/delivered/read)
// and other message types are ignored.
// The answer is sent back to the sender on WhatsApp; the HTTP response only reports what happened.
export async function receiveWhatsappWebhook(req: Request, res: Response) {
  const inbound = extractMessages(unwrapN8n(req.body));
  const results: MessageOutcome[] = [];

  // One at a time, so messages from the same sender keep their order.
  for (const message of inbound) {
    const { from, wamid } = message;
    const phoneNumber = parsePhoneNumber(from);

    let text: string;
    let messageType: "text" | "audio" = "text";
    if (message.kind === "text") {
      text = message.text;
    } else {
      // Don't download or transcribe for strangers or redeliveries.
      const screened = await messageService.screenIncoming(phoneNumber, wamid);
      if (screened !== "ok") {
        results.push({ status: "ignored", reason: screened });
        continue;
      }
      try {
        text = (await transcribeVoiceNote(message.mediaId)).slice(0, MAX_MESSAGE_LENGTH);
        messageType = "audio";
      } catch (err) {
        req.log.error({ err, wamid }, "Failed to transcribe voice message");
        results.push({ status: "transcription_failed" });
        try {
          await sendTextMessage(from, VOICE_FAILED_REPLY);
        } catch (sendErr) {
          req.log.error({ err: sendErr, wamid }, "Failed to send WhatsApp reply");
        }
        continue;
      }
    }

    const received = await messageService.receiveEmployeeMessage({
      phoneNumber,
      content: text,
      whatsappMessageId: wamid,
      messageType,
    });
    if (received.status === "ignored") {
      results.push(received);
      continue;
    }

    const { employeeId, messageId, sessionId } = received;

    // The escalation founder's reply to an escalated question is an answer, not a question to the bot.
    try {
      const founderOutcome = await handleFounderMessage({
        employeeId,
        messageId,
        text,
        quotedWamid: message.quotedWamid,
      });
      if (founderOutcome) {
        const status = {
          answer_saved: "escalation_answered",
          already_resolved: "escalation_already_resolved",
          not_usable: "escalation_not_usable",
        } as const;
        results.push({ messageId, status: status[founderOutcome] });
        continue;
      }
    } catch (err) {
      req.log.error({ err, messageId }, "Failed to process founder answer");
      results.push({ messageId, status: "escalation_failed" });
      continue;
    }

    let answer: string;
    try {
      answer = await answerQuestion({ employeeId, sessionId, messageId, content: text });
    } catch (err) {
      // Still 200: the message is saved, and a redelivery would only be dropped as a duplicate.
      req.log.error({ err, messageId }, "Failed to answer message");
      results.push({ messageId, status: "answer_failed" });
      continue;
    }

    try {
      await sendTextMessage(from, answer);
      results.push({ messageId, status: "replied" });
    } catch (err) {
      req.log.error({ err, messageId }, "Failed to send WhatsApp reply");
      results.push({ messageId, status: "send_failed" });
    }
  }

  res.json({ data: results });
}

// n8n's webhook node outputs [{ headers, body, ... }]; unwrap it if that is what was forwarded.
function unwrapN8n(body: unknown): unknown {
  const first = Array.isArray(body) ? body[0] : body;
  return isRecord(first) && isRecord(first.body) && first.object === undefined ? first.body : first;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// Walks entry[].changes[].value.messages[] and keeps the text and audio messages.
function extractMessages(body: unknown): InboundMessage[] {
  if (!isRecord(body) || body.object !== "whatsapp_business_account") {
    throw new BadRequestError("Invalid body", { object: 'must be "whatsapp_business_account"' });
  }

  const found: InboundMessage[] = [];
  for (const entry of asArray(body.entry)) {
    if (!isRecord(entry)) continue;
    for (const change of asArray(entry.changes)) {
      if (!isRecord(change) || change.field !== "messages" || !isRecord(change.value)) continue;
      for (const message of asArray(change.value.messages)) {
        if (!isRecord(message)) continue;
        const { from, id, type } = message;
        const quotedWamid =
          isRecord(message.context) && typeof message.context.id === "string" ? message.context.id : undefined;
        if (typeof from !== "string" || typeof id !== "string") continue;

        if (type === "text" && isRecord(message.text)) {
          const text = typeof message.text.body === "string" ? message.text.body.trim() : "";
          if (text) found.push({ kind: "text", from, wamid: id, quotedWamid, text: text.slice(0, MAX_MESSAGE_LENGTH) });
        } else if (type === "audio" && isRecord(message.audio) && typeof message.audio.id === "string") {
          found.push({ kind: "audio", from, wamid: id, quotedWamid, mediaId: message.audio.id });
        }
      }
    }
  }
  return found;
}

// "919370493576" -> "919370493576". Meta sends digits with the country code.
function parsePhoneNumber(value: string): string {
  const digits = /^\+?[\d\s()-]+$/.test(value) ? value.replace(/\D/g, "") : "";
  if (digits.length < 8 || digits.length > 15) {
    throw new BadRequestError("Invalid body", { from: "must be a phone number of 8 to 15 digits" });
  }
  return digits;
}
