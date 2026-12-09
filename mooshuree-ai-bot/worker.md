# Knowledge Worker – Notes

Status: **implemented and running** (`npm run dev:worker`). Query-time search is built too (§7). Evaluation (§8) is not.
Decisions: embedding model = **Google `gemini-embedding-001`**, reranker = **on hold**, languages = **mixed (English / Hindi / Hinglish)**, **no OCR** (documents are text only), **no LangChain**.

---

## 1. Architecture

- The worker lives **in this project** (shares `src/db`, queues, models, logger, env) but runs as a **separate process**, so PDF parsing and embedding don't slow the API and a crash doesn't take it down.
- The same process also runs the daily employee sync (see CLAUDE.md).

```
src/
  worker.ts                        # entry: connect, ensure Qdrant collection, start workers, shutdown
  workers/knowledge.worker.ts      # BullMQ processor, retries, failure handling
  services/ingestion.service.ts    # the pipeline and status updates
  services/extraction.service.ts   # text/PDF -> blocks, cleanup
  services/chunking.service.ts     # blocks -> chunks
  services/embedding.service.ts    # EmbeddingProvider + Gemini
  services/vector-store.service.ts # collection, dense + BM25 vectors, delete/upsert
```

Deploy: same image, two services — `npm run start` (API) and `npm run start:worker` (worker).

## 2. Queue behaviour

- Queue `knowledge-processing`, job `process-knowledge-document`, payload `ProcessKnowledgeDocumentData`.
- 3 attempts with exponential backoff from 5 s. Documents that can never work (no text, corrupt or password-protected PDF, missing file) fail immediately.
- `WORKER_CONCURRENCY` default 2; lock duration 120 s.
- Processing is idempotent: a re-run replaces the document's points and rows.
- `background_jobs`: `pending` → `processing` → `completed` / `failed`. Document: `processing` → `active` / `failed`.
- On final failure the document's chunks and points are removed.
- Jobs queued while the worker is down wait in Redis. Emptying the queue does **not** update the database: those documents stay `processing` forever. Two such "Leave Policy" uploads exist in the dev database.

## 3. Pipeline (per document)

1. Load the document.
2. **Extract and clean**: repeated headers/footers and page numbers removed, hyphenation and wrapped lines repaired, headings and tables detected. No extractable text at all → failed.
3. **Chunk** (§4).
4. **Embed** (§5).
5. Delete the document's old Qdrant points, upsert the new ones.
6. In one transaction: replace `knowledge_chunks` rows and mark the document `active`.

### PDF limitations
- Headings are detected by larger font size only; bold headings at body size are missed.
- Multi-column layouts and complex tables may come out jumbled.
- Hindi PDFs in older non-Unicode fonts can extract as garbage and still become `active`.
- Image-only pages inside an otherwise textual PDF are silently skipped.

Check new document types by reading their `knowledge_chunks` rows.

## 4. Chunking

| Setting | Value |
|---|---|
| Split order | heading/section → paragraph → sentence (including `।`) → words (last resort) |
| Target / max size | ~400 / 500 tokens (estimated from characters; Devanagari weighted higher) |
| Overlap | ~50 tokens |
| Tiny chunks | < ~100 tokens merged into a neighbour |
| Tables | kept whole; if split, header row repeated |
| FAQs | one Q+A per chunk, only when the question starts like `Q:` or `प्रश्न:` |

Embedded text gets a header that is not stored in `content`:

```
Document: <title> | Department: <name> | Section: <heading path>
<chunk text>
```

Bump `CHUNKER_VERSION` when chunking or extraction changes enough to warrant re-embedding.

## 5. Embedding

- Task type `RETRIEVAL_DOCUMENT` for documents, `RETRIEVAL_QUERY` for queries.
- 1536 dimensions, L2-normalized. Batches of 100; 429/5xx retried with backoff.
- Chunk `metadata` records model, dimensions and chunker version.

### Moving to `gemini-embedding-2`
Google lists `gemini-embedding-001` for shutdown **no earlier than 14 May 2028**, replacement `gemini-embedding-2`. Changing `EMBEDDING_MODEL` alone is probably not enough: from memory (unverified) the new model combines a batched input into one embedding and ignores task type. Check its docs, update `embedding.service.ts`, then re-embed every document.

### Cost (checked 7 Dec 2026; confirm before budgeting)
Per 1M tokens: `gemini-embedding-001` $0.15 (batch $0.075), `gemini-embedding-2` text $0.20 (batch $0.10). About $4.50 to embed 1,000 PDFs of 50 pages. Both have a free tier, but free-tier content may be used to improve Google's products, so use a paid key for company documents.

## 6. Qdrant

- Collection `knowledge__gemini_embedding_001_1536` (model and dimensions are in the name).
- Vectors: `dense` (cosine) and sparse `bm25` (term weights computed in TS, `idf` modifier).
- Payload: `departmentId`, `documentId`, `chunkIndex`, `title`, `section`, `page`, `documentVersion`, `status`, `language`. Chunk text lives only in Postgres.
- Payload indexes on `departmentId`, `documentId`, `status`.

## 7. Query time

Built (`retrieval.service.ts`, `llm.service.ts`; flow described in CLAUDE.md):
- Query rewriting with chat history; the query is written in English.
- Hybrid search with RRF, 20 candidates per side, top 6, filtered by department.

Not built:
- **Neighbour expansion** (`chunkIndex ± 1`).
- **Score threshold / escalation**: today Claude is told to say when the chunks don't hold the answer. RRF scores are rank-based, so a threshold would need a separate signal.
- **Reranker** (on hold).

## 8. Evaluation (not started)

- ~30 real questions per department, mixed English / Hindi / Hinglish, each labelled with the chunk(s) that answer it.
- Track **recall@5** and **MRR** per language when chunking, model or search settings change.
