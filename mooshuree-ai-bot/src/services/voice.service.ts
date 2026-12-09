import { downloadMedia } from "./whatsapp.service";
import { transcribeAudio, TranscriptionError } from "./sarvam.service";

// Voice notes are a few hundred KB; anything bigger is not a quick question.
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;

// Downloads a WhatsApp voice note and returns what was said. Throws if it can't be
// downloaded or transcribed, or if no speech was found.
export async function transcribeVoiceNote(mediaId: string): Promise<string> {
  const { data, mimeType } = await downloadMedia(mediaId, MAX_AUDIO_BYTES);
  const transcript = await transcribeAudio(data, mimeType);
  if (!transcript) throw new TranscriptionError("No speech found in the audio");
  return transcript;
}
