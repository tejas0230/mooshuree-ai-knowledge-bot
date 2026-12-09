import { and, eq, inArray } from "drizzle-orm";
import { db, qdrant } from "../db";
import { knowledgeChunks, knowledgeDocuments } from "../models";
import { createGeminiEmbeddingProvider } from "./embedding.service";
import type { EmbeddingProvider } from "./embedding.service";
import {
  DENSE_VECTOR,
  knowledgeCollectionName,
  SPARSE_VECTOR,
  toQuerySparseVector,
} from "./vector-store.service";

const TOP_K = 6;
const CANDIDATES = 20;

export interface RetrievedChunk {
  id: string;
  title: string;
  section: string[];
  content: string;
}

let provider: EmbeddingProvider | undefined;

// The best-matching chunks from one department's active documents, best first.
// Combines meaning (dense) and keyword (BM25) search with reciprocal rank fusion.
export async function searchDepartmentKnowledge(departmentId: string, query: string): Promise<RetrievedChunk[]> {
  provider ??= createGeminiEmbeddingProvider();
  const collection = knowledgeCollectionName(provider);
  // The worker creates the collection; until then there is nothing to search.
  if (!(await qdrant.collectionExists(collection)).exists) return [];

  const filter = {
    must: [
      { key: "departmentId", match: { value: departmentId } },
      { key: "status", match: { value: "active" } },
    ],
  };
  const dense = await provider.embedQuery(query);
  const { points } = await qdrant.query(collection, {
    prefetch: [
      { query: dense, using: DENSE_VECTOR, filter, limit: CANDIDATES },
      { query: toQuerySparseVector(query), using: SPARSE_VECTOR, filter, limit: CANDIDATES },
    ],
    query: { fusion: "rrf" },
    limit: TOP_K,
  });
  const pointIds = points.map((point) => String(point.id));
  if (pointIds.length === 0) return [];

  // Postgres is the source of truth: points without a live row are dropped.
  const rows = await db
    .select({
      pointId: knowledgeChunks.qdrantPointId,
      id: knowledgeChunks.id,
      content: knowledgeChunks.content,
      metadata: knowledgeChunks.metadata,
      title: knowledgeDocuments.title,
    })
    .from(knowledgeChunks)
    .innerJoin(knowledgeDocuments, eq(knowledgeDocuments.id, knowledgeChunks.documentId))
    .where(
      and(
        inArray(knowledgeChunks.qdrantPointId, pointIds),
        eq(knowledgeDocuments.departmentId, departmentId),
        eq(knowledgeDocuments.status, "active"),
      ),
    );

  const byPoint = new Map(rows.map((row) => [row.pointId, row]));
  return pointIds.flatMap((pointId) => {
    const row = byPoint.get(pointId);
    if (!row) return [];
    const section = Array.isArray(row.metadata?.section) ? (row.metadata.section as string[]) : [];
    return [{ id: row.id, title: row.title, section, content: row.content }];
  });
}
