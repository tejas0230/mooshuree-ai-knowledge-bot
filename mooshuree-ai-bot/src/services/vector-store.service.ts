import { qdrant } from "../db";
import { createLogger } from "../utils/logger";
import type { EmbeddingProvider } from "./embedding.service";

const log = createLogger("vector-store");

export const DENSE_VECTOR = "dense";
export const SPARSE_VECTOR = "bm25";
const UPSERT_BATCH = 100;

// Model and size are part of the name, so switching either indexes into a new collection.
export function knowledgeCollectionName({ model, dimensions }: Pick<EmbeddingProvider, "model" | "dimensions">): string {
  return `knowledge__${model.replace(/[^a-z0-9]+/gi, "_")}_${dimensions}`;
}

export interface SparseVector {
  indices: number[];
  values: number[];
}

// FNV-1a, to map a word to a stable 32-bit index.
function hashToken(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash = Math.imul(hash ^ token.charCodeAt(i), 0x01000193);
  }
  return hash >>> 0;
}

function tokenize(text: string): string[] {
  // \p{M} keeps Devanagari vowel signs attached to their word.
  return text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

// Keyword vector for hybrid search: BM25 term weights (Qdrant applies IDF itself).
// Search queries must be built with toQuerySparseVector so the indices match.
export function toDocumentSparseVector(text: string): SparseVector {
  const k1 = 1.2;
  const b = 0.75;
  const averageLength = 256;
  const tokens = tokenize(text);
  const counts = new Map<number, number>();
  for (const token of tokens) {
    const index = hashToken(token);
    counts.set(index, (counts.get(index) ?? 0) + 1);
  }
  const lengthNorm = k1 * (1 - b + (b * tokens.length) / averageLength);
  return {
    indices: [...counts.keys()],
    values: [...counts.values()].map((tf) => (tf * (k1 + 1)) / (tf + lengthNorm)),
  };
}

export function toQuerySparseVector(text: string): SparseVector {
  const indices = [...new Set(tokenize(text).map(hashToken))];
  return { indices, values: indices.map(() => 1) };
}

export async function ensureKnowledgeCollection(provider: EmbeddingProvider): Promise<void> {
  const name = knowledgeCollectionName(provider);
  const { exists } = await qdrant.collectionExists(name);
  if (!exists) {
    try {
      await qdrant.createCollection(name, {
        vectors: { [DENSE_VECTOR]: { size: provider.dimensions, distance: "Cosine" } },
        sparse_vectors: { [SPARSE_VECTOR]: { modifier: "idf" } },
      });
      log.info({ collection: name }, "Qdrant collection created");
    } catch (err) {
      // Another worker may have created it in the meantime.
      if (!(await qdrant.collectionExists(name)).exists) throw err;
    }
  }
  for (const field of ["departmentId", "documentId", "status"]) {
    await qdrant.createPayloadIndex(name, { field_name: field, field_schema: "keyword", wait: true });
  }
}

export interface KnowledgePoint {
  id: string;
  dense: number[];
  sparse: SparseVector;
  payload: Record<string, unknown>;
}

export async function deleteDocumentPoints(collection: string, documentId: string): Promise<void> {
  await qdrant.delete(collection, {
    wait: true,
    filter: { must: [{ key: "documentId", match: { value: documentId } }] },
  });
}

export async function upsertPoints(collection: string, points: KnowledgePoint[]): Promise<void> {
  for (let i = 0; i < points.length; i += UPSERT_BATCH) {
    await qdrant.upsert(collection, {
      wait: true,
      points: points.slice(i, i + UPSERT_BATCH).map(({ id, dense, sparse, payload }) => ({
        id,
        vector: { [DENSE_VECTOR]: dense, [SPARSE_VECTOR]: { ...sparse } },
        payload,
      })),
    });
  }
}
