import { env } from "../config/env";

const TIMEOUT_MS = 15_000;
// WhatsApp's limit for a text message.
const MAX_TEXT_LENGTH = 4096;

export class WhatsappError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: number, // Meta's error code
  ) {
    super(message);
    this.name = "WhatsappError";
  }
}

export function isWhatsappConfigured(): boolean {
  return Boolean(env.whatsappAccessToken && env.whatsappPhoneNumberId);
}

// Downloads a media file (voice note, image) by the id Meta put in the webhook. Two calls: the id resolves
// to a short-lived URL, and the file itself needs the same bearer token.
export async function downloadMedia(mediaId: string, maxBytes: number): Promise<{ data: Buffer; mimeType: string }> {
  if (!env.whatsappAccessToken) throw new WhatsappError("WHATSAPP_ACCESS_TOKEN must be set");
  const headers = { Authorization: `Bearer ${env.whatsappAccessToken}` };

  try {
    const metaResponse = await fetch(`https://graph.facebook.com/${env.whatsappApiVersion}/${encodeURIComponent(mediaId)}`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!metaResponse.ok) throw new WhatsappError(`Media lookup failed with status ${metaResponse.status}`, metaResponse.status);
    const meta = (await metaResponse.json()) as { url?: unknown; mime_type?: unknown; file_size?: unknown };
    if (typeof meta.url !== "string") throw new WhatsappError("Media lookup returned no url");
    if (typeof meta.file_size === "number" && meta.file_size > maxBytes) throw new WhatsappError("Media file is too large");

    const fileResponse = await fetch(meta.url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!fileResponse.ok) throw new WhatsappError(`Media download failed with status ${fileResponse.status}`, fileResponse.status);
    const data = Buffer.from(await fileResponse.arrayBuffer());
    if (data.length > maxBytes) throw new WhatsappError("Media file is too large");
    return { data, mimeType: typeof meta.mime_type === "string" ? meta.mime_type : "application/octet-stream" };
  } catch (err) {
    if (err instanceof WhatsappError) throw err;
    throw new WhatsappError(`Media request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Meta's error code for "the 24-hour window is closed, use a template".
const WINDOW_CLOSED_CODE = 131047;

export function isWindowClosedError(err: unknown): boolean {
  return err instanceof WhatsappError && err.code === WINDOW_CLOSED_CODE;
}

// Sends a text message through the WhatsApp Cloud API and returns its "wamid..." id.
// `to` is digits with the country code. Throws WhatsappError on any failure.
// Free-form text only works within 24 hours of the recipient's last message to the bot.
export async function sendTextMessage(to: string, text: string): Promise<string> {
  return postMessage({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "text",
    text: { body: text.slice(0, MAX_TEXT_LENGTH), preview_url: false },
  });
}

// Sends an approved template whose body has only text variables ({{1}}, {{2}}, ...), in order.
// Works at any time, but unlike free-form text it is billed. Variables can't contain newlines, tabs or
// runs of 4+ spaces, so they are flattened to single spaces.
export async function sendTemplateMessage(
  to: string,
  template: { name: string; language: string },
  bodyVariables: string[],
): Promise<string> {
  return postMessage({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "template",
    template: {
      name: template.name,
      language: { code: template.language },
      components: [
        {
          type: "body",
          parameters: bodyVariables.map((value) => ({ type: "text", text: value.replace(/\s+/g, " ").trim() })),
        },
      ],
    },
  });
}

async function postMessage(payload: Record<string, unknown>): Promise<string> {
  if (!env.whatsappAccessToken || !env.whatsappPhoneNumberId) {
    throw new WhatsappError("WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID must be set");
  }

  const url = `https://graph.facebook.com/${env.whatsappApiVersion}/${env.whatsappPhoneNumberId}/messages`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.whatsappAccessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new WhatsappError(`WhatsApp request failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    // Meta's error: { error: { message, code, ... } }. Never includes the token.
    const error = typeof body === "object" && body !== null && "error" in body ? (body as { error: unknown }).error : undefined;
    const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
    throw new WhatsappError(
      `WhatsApp send failed with status ${response.status}: ${error ? JSON.stringify(error) : "no error body"}`,
      response.status,
      typeof code === "number" ? code : undefined,
    );
  }

  const id = (body as { messages?: { id?: unknown }[] } | null)?.messages?.[0]?.id;
  return typeof id === "string" ? id : "";
}
