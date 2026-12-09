import { env } from "../config/env";

const TIMEOUT_MS = 30_000;

export class TranscriptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptionError";
  }
}

// Turns a short voice note into text with Sarvam speech-to-text. The language is auto-detected and the
// transcript stays in the spoken language (the query rewrite step translates it). The synchronous API
// is meant for audio under about 30 seconds; longer clips fail with a 400.
export async function transcribeAudio(data: Buffer, mimeType: string): Promise<string> {
  if (!env.sarvamApiKey) throw new TranscriptionError("SARVAM_API_KEY must be set");

  const baseType = mimeType.split(";")[0].trim() || "audio/ogg"; // "audio/ogg; codecs=opus" -> "audio/ogg"
  const extension = baseType.split("/")[1] ?? "ogg";

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(data)], { type: baseType }), `voice.${extension}`);
  form.append("model", env.sarvamModel);
  form.append("mode", "transcribe");
  form.append("language_code", "unknown");

  let response: Response;
  try {
    response = await fetch("https://api.sarvam.ai/speech-to-text", {
      method: "POST",
      headers: { "api-subscription-key": env.sarvamApiKey },
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new TranscriptionError(`Sarvam request failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
    throw new TranscriptionError(
      `Sarvam failed with status ${response.status}${typeof message === "string" ? `: ${message}` : ""}`,
    );
  }

  const transcript = (body as { transcript?: unknown } | null)?.transcript;
  return typeof transcript === "string" ? transcript.trim() : "";
}
