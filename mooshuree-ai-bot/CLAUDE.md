# Mooshuree AI Knowledge Bot — API

A WhatsApp knowledge assistant for employees. Employees message on WhatsApp, and the bot answers from department knowledge bases (RAG over Qdrant). Questions it can't answer are escalated to founders, and approved founder answers flow back to the employee.

Stack: Node 24, TypeScript, Express 5, Drizzle ORM + PostgreSQL, Redis (ioredis + BullMQ), Qdrant, pino for logging, Google `gemini-embedding-001` for embeddings, Claude (`@anthropic-ai/sdk`) for answers, Sarvam `saaras:v4` for voice-note transcription, the WhatsApp Cloud API for replies, and `unpdf` for PDF text. No LangChain: the pipeline is plain code behind small interfaces (deliberate choice).

There are two processes: the **API** (`src/index.ts`) and the **worker** (`src/worker.ts`: document processing and the daily employee sync).

## Current state

| Area | Status |
|---|---|
| Knowledge upload (text, PDF) and processing | Built (`worker.md`) |
| Answering a question | Built; the answer is sent back over WhatsApp |
| Employee sync from Bigin | Built |
| Receiving Meta's webhook payload (forwarded by n8n) | Built: text and voice messages |
| Sending replies over WhatsApp | Built (text only, Cloud API) |
| Voice messages | Built: downloaded, transcribed with Sarvam, then answered like text |
| Meta verification handshake and signature check | Not in the backend by design: Meta sends to n8n, n8n forwards here |
| Escalation to the founder (send, detect answer, embed, reply to employee) | Built (`escalation.service.ts`); not yet tested end to end |
| Image / document messages | **Not built** (ignored) |
| `DELETE /api/knowledge/:id` | Built: removes Qdrant points, chunks, the row and any uploaded file; 409 while processing |
| Employees, sessions, messages, escalations and jobs endpoints | Stubs |
| Automated tests | None |

### Temporary things to undo before going live
- `POST /api/webhooks/whatsapp` is **public and unauthenticated**. Anyone who can reach it (for example through an ngrok URL) can ask questions as any employee. Add a shared-secret header that n8n sends, and reject requests without it.
- Four test employees (`bigin_user_id` starting `test-`, department B2B) are in the dev database. The sync skips that prefix. Delete them and their sessions and messages.
- The active-users n8n webhook has no authentication. It needs header auth, and the sync then has to send the header.
- Answering (and, for voice notes, download + transcription) runs inside the webhook request, about 7 s or more. Move it to a queue, and have n8n answer Meta immediately.
- Sarvam's synchronous speech-to-text is meant for clips under about 30 s. Longer voice notes get a "try a shorter one" reply. Add Sarvam batch transcription only if that becomes a problem.
- The escalation message to the founder uses the approved template `WHATSAPP_TEMPLATE_ESCALATION` (language `WHATSAPP_TEMPLATE_LANGUAGE`) only when the founder has not messaged the bot in the last 23 hours; otherwise the same text goes as free (non-template) text, and Meta's error 131047 also falls back to the template. The answer to the employee is free-form only (no template), so it fails, and is only logged, if the employee last wrote more than 24 hours ago. Templates are billed.
- A failed voice note is not saved, and a failed WhatsApp send is not retried. The assistant message does not store the outgoing `wamid`.

## Commands

```bash
npm run dev          # tsx watch src/index.ts
npm run build        # tsc -> dist/
npm start            # node dist/index.js
npm run typecheck    # tsc --noEmit; run before calling any change done

npm run dev:worker       # tsx watch src/worker.ts (needs GEMINI_API_KEY)
npm run start:worker     # node dist/worker.js
npm run load:departments # insert the default departments (safe to re-run)
npm run sync:employees   # run the Bigin employee sync once, now

npm run db:generate  # drizzle-kit generate: write a SQL migration from model changes
npm run db:migrate   # apply migrations
npm run db:push      # sync the schema directly (local dev only)
npm run db:studio
```

Infrastructure (Postgres, Redis, Qdrant) runs from `../docker-compose.yml`: `docker compose up -d` in the parent folder. The server refuses to start unless all three are reachable.

**Do not run `db:generate`, `db:migrate` or `db:push` unless the user asks.** They change the database or migration history.

Local notes:
- To test with real WhatsApp traffic, run `ngrok http <port>` and point the n8n HTTP Request node at `https://<ngrok-url>/api/webhooks/whatsapp`. The ngrok inspector is at http://127.0.0.1:4040.
- Set `PORT=3001` in `.env` if something else (such as the company website's Next.js dev server) already holds 3000.
- Docker may report Qdrant as `unhealthy` although it works: the compose health check uses `curl`, which the image appears not to include.
- Qdrant UI: http://localhost:6333/dashboard
- Answering needs `GEMINI_API_KEY` and Claude credentials (`ANTHROPIC_API_KEY`). Escalations also need the founder to be in `employees`. Replies need `WHATSAPP_ACCESS_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID`; voice notes need `SARVAM_API_KEY` (and the WhatsApp token, to download the audio). The employee sync needs `ACTIVE_USERS_URL`. All settings are listed in `.env.example`.

## Layout

```
src/
  index.ts            # API entry: connects to services, starts the server, graceful shutdown
  worker.ts           # worker entry: starts the BullMQ workers and the daily sync schedule
  queues/             # queue definitions (<name>.queue.ts)
  workers/            # BullMQ processors (<name>.worker.ts); thin, they call services
  services/           # business logic
  loaders/            # one-off scripts (departments, employee sync)
  app.ts              # express app: requestLogger -> json -> /api routes -> 404 -> errorHandler
  config/env.ts       # the ONLY place process.env is read
  db/                 # clients: postgres.ts (db, pool), redis.ts, qdrant.ts; index.ts re-exports them plus connectAll/closeAll/health
  models/             # Drizzle tables, one per file (<name>.model.ts), plus relations.ts; index.ts exports all
  routes/             # one router per URL prefix (<name>.routes.ts); index.ts mounts them under /api
  controllers/        # request handlers, one file per domain (<name>.controller.ts)
  middlewares/        # request-logger, error/404, auth (JWT), upload
  utils/              # logger.ts, errors.ts, http.ts, storage.ts, validation.ts
```

## Main flows

### Answering a message
Meta sends WhatsApp events to n8n, and n8n forwards them to `POST /api/webhooks/whatsapp`. The body is Meta's event (`{ object: "whatsapp_business_account", entry: [...] }`); n8n's own wrapper `[{ headers, body }]` is also accepted. Only `messages[]` of type `text` or `audio` are handled; status updates and other types return 200 and are ignored. Messages are processed one at a time.

0. Voice notes only: `message.service.screenIncoming` skips unknown senders and redeliveries first. Then `voice.service` downloads the audio (`whatsapp.service.downloadMedia`: media id -> short-lived URL -> file, bearer token, max 5 MB) and `sarvam.service` transcribes it (`saaras:v4`, `mode=transcribe`, language auto-detected, transcript kept in the spoken language). The transcript becomes the message content and is stored in `messages.transcription` with `message_type = audio`. If this fails the employee gets a fixed "couldn't understand, try a shorter one or type it" reply.
1. `message.service`: match an active employee by phone (digits only). Unknown numbers get 200 `ignored`. Reuse the active session and push its expiry 5 minutes out, or open a new one. Skip a message whose `wamid` is already in `messages.whatsapp_message_id` (`duplicate`). Save the message. The employee row is locked so two quick messages share one session.
2. `answer.service`: load the last 5 earlier messages of the session.
3. `llm.service`: Claude rewrites the message into a standalone **English** query (Hindi/Hinglish translated). If this fails, the original message is searched.
4. `retrieval.service`: embed with Gemini, then hybrid search (dense + BM25, RRF) filtered to the employee's department and `status = active`; top 6, text loaded from Postgres.
5. `llm.service`: Claude answers **only from those chunks**, in **English only**, whatever language the employee wrote in. The department's `system_prompt` is appended if set.
6. Save the reply (`sender_type = assistant`, `reply_to_message_id`, rewritten query and chunk ids in `metadata`) and return it. If answering fails, the error is logged and the request still answers 200 with `answer_failed` (the employee's message is already saved, and a redelivery would be dropped as a duplicate).
7. `whatsapp.service.sendTextMessage` sends the answer to the sender over the Cloud API (`graph.facebook.com/<WHATSAPP_API_VERSION>/<phone number id>/messages`). A send failure is logged and reported as `send_failed`, with no retry. The HTTP response never contains the answer; it lists one status per message: `replied`, `answer_failed`, `send_failed`, `transcription_failed` or `ignored`.

An employee with no department gets a fixed reply and no LLM call.

Models come from `ANSWER_MODEL` and `REWRITE_MODEL` (both default `claude-opus-5-5`, effort `low`). Non-Haiku models are called with the server-side refusal fallback (`fallbacks: "default"`).

### Escalation
One founder (Bigin user id `ESCALATION_FOUNDER_BIGIN_USER_ID`, default `1157800000001217012`) gets every unanswerable question. They must exist in `employees` (active, with a phone number), so the Bigin sync must have added them.

1. `generateAnswer` replies `NOT_FOUND` when the excerpts hold nothing relevant (partial answers and greetings are not escalated). `answer.service` then calls `escalation.service.escalateQuestion`: it saves an `escalations` row (`pending`, question = the rewritten English query), sends the founder a WhatsApp message, and saves that message with its `wamid` and `metadata.escalationId`. The employee is told the founder was asked. If the founder can't be reached (not synced, send failed) the escalation is deleted and the employee gets a plain "couldn't find it". The founder's own questions are never escalated, and the same open question from the same employee is not sent twice.
2. Every message goes through `handleFounderMessage` after being stored. Is it an answer?
   - Sender is not the founder: no, normal question.
   - **Swipe-reply** (Meta's `context.id`) to an escalation message: yes, deterministic, no AI. Swipe-reply to anything else: no, normal question.
   - **Not a swipe-reply** and escalations are open: Claude (`classifyFounderMessage`, `REWRITE_MODEL`) is asked which open question it answers, if any; 0 or any failure means a normal question. It is never called for a swipe-reply, or when nothing is open.
   - Voice answers work the same way, after transcription.
3. An answer is claimed atomically (`pending` -> `responded`), then `rewriteFounderAnswer` (`ANSWER_MODEL`) rewrites and restructures it in English using only the founder's facts (`NOT_USABLE` if there is no answer; the founder is told and it stays open). The result becomes a text knowledge document in the asker's department via `createKnowledgeDocument`, so the worker embeds it. `escalation_responses` keeps the original and rewritten text (`approval_status = approved`), and the escalation becomes `resolved`. The asker is sent the answer, and the founder gets a confirmation. Any failure puts the escalation back to `pending`.

There is no approval step: the founder's answer is embedded at once. `awaiting_approval`, `rejected` and the approve/reject endpoints are unused stubs. No schema changes were needed.

### Employee sync
Source: `ACTIVE_USERS_URL`, an n8n webhook returning Bigin's `{ users, info }` (wrapped in an array). No Zoho credentials are needed here. The worker runs it on `EMPLOYEE_SYNC_CRON` (default 2:00 AM IST) via a BullMQ job scheduler; also `npm run sync:employees` or `POST /api/integrations/bigin/sync`.

- Adds, updates and **deactivates** (never deletes) so `employees` matches the active users.
- Bigin role = department name (case-insensitive), plus the alias `Sales Closure Team` -> `Sales`. `RETAINERS` has **no department yet** (open question).
- Phone comes from `mobile`, then `phone`; 10-digit numbers get `91`. A new user without a number is skipped; a missing number never wipes a stored one. As of 7 Dec 2026 **no Bigin user has a number**, so the sync adds nobody.
- An empty, failed or incomplete (`more_records`) response changes nothing.

### Where code goes
- **routes/**: wiring only, mapping method + path to a controller function (plus route-level middleware such as upload or validation). No logic.
- **controllers/**: parse and validate input from `req`, call a service, and send the response. Keep them thin.
- **services/** (create `src/services/<domain>.service.ts` when the first real logic lands): business logic and database, Qdrant and Redis access. Services don't know about `req` or `res`; they take plain arguments and return data or throw errors. Anything reusable (WhatsApp send, Bigin client, embeddings, chunking) belongs here or in a dedicated module, not in a controller.
- **Background work** (PDF processing, embeddings, Bigin sync, message processing) goes on BullMQ queues and is tracked in the `background_jobs` table. Get Redis connections from `createRedisConnection()`.
- A route nested under another resource lives in that prefix's router but calls its own domain's controller. For example, `GET /departments/:id/knowledge` is in `department.routes.ts` and calls `knowledge.controller.ts`.

## Conventions

### TypeScript
- `strict` is on. Don't use `any`; use `unknown` and narrow it. Don't use `@ts-ignore`, and avoid `!` non-null assertions outside config.
- CommonJS output with `NodeNext` resolution. Imports don't use file extensions (`import { db } from "../db"`).
- Use `import type` for type-only imports.
- Use the Drizzle-inferred types (`Employee`, `NewEmployee`, …) instead of redeclaring row shapes.
- Prefer named exports. Routers are the exception: they use `export default router`.

### Naming
- Files: kebab-case with a role suffix: `knowledge-document.model.ts`, `escalation.controller.ts`, `job.routes.ts`, `error.middleware.ts`.
- Controller functions are verb-first and match the action: `listX`, `getX`, `createX`, `updateX`, `deleteX`, `approveEscalation`.
- Put a `// METHOD /api/path` comment above each controller function.
- In the database, tables and columns are snake_case. In TypeScript, properties are camelCase (`departmentId: uuid("department_id")`).

### Database (Drizzle)
- New table: create `src/models/<name>.model.ts`, export it from `models/index.ts`, and add its relations in `models/relations.ts`.
- Every table uses `id: uuid("id").primaryKey().defaultRandom()` and `timestamp(..., { withTimezone: true })`. Tables with `updated_at` use `.defaultNow().$onUpdate(() => new Date())`.
- Status and type columns are `varchar` with a `const` array of allowed values (`enum: xStatuses`). Export the array and reuse it for validation instead of repeating string literals.
- Use `db` from `src/db`. Use `db.transaction()` for multi-table writes, for example an escalation together with its response and message.
- Never build SQL by concatenating strings. Use the query builder or the `sql` tagged template.
- Keep Postgres (`knowledge_chunks.qdrant_point_id`) and Qdrant in sync: deleting or updating a document must also clean up its Qdrant points.

### Errors
- Don't wrap controllers in try/catch just to send a 500. Express 5 forwards thrown errors and rejected promises to `errorHandler`, which logs them and responds.
- Throw the classes in `utils/errors.ts` for expected failures: `NotFoundError`, `BadRequestError(message, details)`, or `HttpError(status, message)`. Anything else becomes a 500, and production hides its message.
- Only catch an error when you can actually handle it (retry, fallback, translate it to an `HttpError`). Never swallow it silently.
- Error responses have the shape `{ error, details?, requestId }`. Don't invent other formats.
- New error-reporting features (storing errors, Sentry, alerts) belong in `errorHandler`, which is the single choke point for endpoint errors.

### Logging
- Never use `console.*`. In handlers use `req.log`, which carries the request ID. Elsewhere use `createLogger("<module>")` from `utils/logger.ts`.
- Pass errors as `{ err }` so pino serializes the stack: `log.error({ err, documentId }, "Embedding failed")`.
- Put structured context in the first argument and a short static message in the second. Don't interpolate data into the message.
- Levels: `debug` for dev detail, `info` for lifecycle and business events, `warn` for recoverable or 4xx problems, `error` for failures, `fatal` for process exit.
- Never log secrets, tokens, full message bodies or phone numbers at `info` or above. Add new sensitive paths to `redact` in `logger.ts`.

### Config
- Read env vars only in `config/env.ts`. Use `required()` for anything the app can't run without.
- When adding a variable, add it to `.env.example` as well. Never commit `.env`.

### API
- Everything is under `/api`. Use JSON in and out, plural resource names, and standard statuses (200, 201 for created, 204 for no content, 400, 404, 409, 422, 501 for stubs).
- List endpoints should support pagination (`?limit=&offset=`, or a cursor) and return `{ data, pagination }` instead of a bare array.
- Validate every input (params, query, body) at the controller boundary before it reaches a service.
- WhatsApp webhook: Meta talks to n8n, not to this API, so there is no verification handshake or signature check here. Protect the route with a shared-secret header from n8n. Acknowledge quickly with 200 and process asynchronously on a queue (not done yet). Deduplicate on `messages.whatsapp_message_id` (done).

## Before calling a change done
1. `npm run typecheck` passes.
2. There is no `console.*`, `any` or leftover debug code.
3. New env vars are in `.env.example`, and new models are exported from `models/index.ts`.
4. Stubs still answering with `notImplemented(res)` are only left when intended.
