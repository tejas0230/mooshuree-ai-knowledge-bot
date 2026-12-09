import { setTimeout as sleep } from "node:timers/promises";
import { ApiError, GoogleGenAI } from "@google/genai";
import { env } from "../config/env";
import { createLogger } from "../utils/logger";

const log = createLogger("embedding");

export interface EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

const BATCH_SIZE = 100;
const MAX_ATTEMPTS = 5;

// Vectors shorter than the model's native 3072 dimensions are not unit length.
function normalize(vector: number[]): number[] {
  const length = Math.hypot(...vector);
  return length === 0 ? vector : vector.map((value) => value / length);
}

export function createGeminiEmbeddingProvider(): EmbeddingProvider {
  if (!env.geminiApiKey) throw new Error("Missing required env var: GEMINI_API_KEY");
  const client = new GoogleGenAI({ apiKey: env.geminiApiKey });
  const model = env.embeddingModel;
  const dimensions = env.embeddingDimensions;

  async function embedBatch(texts: string[], taskType: string): Promise<number[][]> {
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await client.models.embedContent({
          model,
          contents: texts,
          config: { taskType, outputDimensionality: dimensions },
        });
        const vectors = (response.embeddings ?? []).map((e) => normalize(e.values ?? []));
        if (vectors.length !== texts.length || vectors.some((v) => v.length !== dimensions)) {
          throw new Error("Embedding response did not match the request");
        }
        return vectors;
      } catch (err) {
        // Rate limits and server errors are worth waiting out.
        const retryable = err instanceof ApiError && (err.status === 429 || err.status >= 500);
        if (!retryable || attempt >= MAX_ATTEMPTS) throw err;
        const delayMs = 2_000 * 2 ** (attempt - 1);
        log.warn({ err, attempt, delayMs }, "Embedding request failed, retrying");
        await sleep(delayMs);
      }
    }
  }

  return {
    model,
    dimensions,
    async embedDocuments(texts) {
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH_SIZE) {
        vectors.push(...(await embedBatch(texts.slice(i, i + BATCH_SIZE), "RETRIEVAL_DOCUMENT")));
      }
      return vectors;
    },
    async embedQuery(text) {
      const [vector] = await embedBatch([text], "RETRIEVAL_QUERY");
      return vector;
    },
  };
}
