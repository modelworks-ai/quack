/**
 * Deterministic task profiles for the cost benchmark.
 *
 * Each profile is a realistic coding-agent transcript (OpenAI chat shape)
 * at a target context size:
 *
 *   A  small feature request      ~8K input tokens
 *   B  multi-file bug hunt        ~30K input tokens
 *   C  long-session steady state  ~80K input tokens (the historian case)
 *
 * Content is synthesized from seeded templates — no real user data, fully
 * reproducible (same seed → same transcript → same token counts).
 * Approximate token counting mirrors the product's cheap estimator
 * (JSON chars / 4, see src/context/types.ts).
 *
 * @module
 */

// ---------------------------------------------------------------------------
// Seeded PRNG (mulberry32) — deterministic across runs and Node versions.
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function intBetween(rng, lo, hi) {
  return lo + Math.floor(rng() * (hi - lo + 1));
}

// ---------------------------------------------------------------------------
// Synthetic source files for the fictional "taskfeed" service.
// ---------------------------------------------------------------------------

const FIELD_POOL = [
  "title",
  "description",
  "due_date",
  "assignee_id",
  "priority",
  "status",
  "tags",
  "parent_task_id",
  "estimate_hours",
  "completed_at",
];

function renderModel(fields) {
  const lines = [
    "import { z } from \"zod\";",
    "import { db } from \"../db/client\";",
    "import { sql } from \"../db/sql\";",
    "",
    "/** Task row shape + insert/update schemas. */",
    "export const TaskSchema = z.object({",
    `  id: z.string().uuid(),`,
    ...fields.map((f) => `  ${f}: ${columnZod(f)},`),
    "  created_at: z.date(),",
    "  updated_at: z.date(),",
    "});",
    "",
    "export type Task = z.infer<typeof TaskSchema>;",
    "",
    "export const TaskInsertSchema = TaskSchema.omit({",
    "  id: true,",
    "  created_at: true,",
    "  updated_at: true,",
    "});",
    "",
    "export async function getTask(id: string): Promise<Task | null> {",
    "  const rows = await db.query<Task>(sql`",
    "    select * from tasks where id = ${id} limit 1",
    "  `);",
    "  return rows[0] ?? null;",
    "}",
    "",
    "export async function insertTask(input: unknown): Promise<Task> {",
    "  const parsed = TaskInsertSchema.parse(input);",
    "  const rows = await db.query<Task>(sql`",
    "    insert into tasks (${sql.cols(Object.keys(parsed))})",
    "    values (${sql.vals(Object.values(parsed))})",
    "    returning *",
    "  `);",
    "  return rows[0];",
    "}",
    "",
    "export async function updateTask(",
    "  id: string,",
    "  patch: Partial<Task>,",
    "): Promise<Task | null> {",
    "  if (Object.keys(patch).length === 0) return getTask(id);",
    "  const rows = await db.query<Task>(sql`",
    "    update tasks set ${sql.set(patch)}, updated_at = now()",
    "    where id = ${id} returning *",
    "  `);",
    "  return rows[0] ?? null;",
    "}",
  ];
  return lines.join("\n");
}

function columnZod(field) {
  if (field.endsWith("_id")) return "z.string().uuid()";
  if (field.endsWith("_at") || field === "due_date") return "z.coerce.date()";
  if (field === "tags") return "z.array(z.string())";
  if (field === "estimate_hours") return "z.number().nonnegative()";
  if (field === "priority") return "z.enum([\"low\", \"normal\", \"high\"])";
  return "z.string().min(1)";
}

function renderRoute(fields, routeName) {
  const lines = [
    "import { Router } from \"express\";",
    "import { TaskSchema, getTask, insertTask, updateTask } from \"../models/task\";",
    "import { requireAuth } from \"../middleware/auth\";",
    "import { AppError } from \"../util/errors\";",
    "",
    `export const ${routeName} = Router();`,
    "",
    `${routeName}.get(\"/\", requireAuth, async (req, res, next) => {`,
    "  try {",
    "    const limit = Math.min(Number(req.query.limit) || 50, 200);",
    "    const tasks = await listTasks(req.user.id, limit);",
    "    res.json({ tasks });",
    "  } catch (err) {",
    "    next(err);",
    "  }",
    "});",
    "",
    `${routeName}.post(\"/\", requireAuth, async (req, res, next) => {`,
    "  try {",
    "    const task = await insertTask({ ...req.body, assignee_id: req.user.id });",
    "    res.status(201).json({ task });",
    "  } catch (err) {",
    "    next(err);",
    "  }",
    "});",
    "",
    `${routeName}.patch(\"/:id\", requireAuth, async (req, res, next) => {`,
    "  try {",
    "    const existing = await getTask(req.params.id);",
    "    if (!existing) throw new AppError(404, \"task not found\");",
    "    if (existing.assignee_id !== req.user.id && !req.user.isAdmin) {",
    "      throw new AppError(403, \"not the assignee\");",
    "    }",
    `    const task = await updateTask(req.params.id, TaskSchema.partial().parse(req.body));`,
    "    res.json({ task });",
    "  } catch (err) {",
    "    next(err);",
    "  }",
    "});",
  ];
  void fields;
  return lines.join("\n");
}

function renderTest(fields) {
  const lines = [
    "import { describe, it, expect, beforeEach } from \"vitest\";",
    "import { createTestDb, seedTask } from \"../test/util\";",
    "import { insertTask, updateTask, getTask } from \"../models/task\";",
    "",
    "describe(\"task model\", () => {",
    "  let db;",
    "  beforeEach(async () => {",
    "    db = await createTestDb();",
    "  });",
    "",
    "  it(\"inserts and reads back a task\", async () => {",
    `    const task = await insertTask({${fields.map((f) => `${f}: ${exampleValue(f)}`).join(", ")}});`,
    "    expect(await getTask(task.id)).toEqual(task);",
    "  });",
    "",
    "  it(\"rejects an empty title\", async () => {",
    "    await expect(insertTask({ title: \"\" })).rejects.toThrow();",
    "  });",
    "",
    "  it(\"updates only provided fields\", async () => {",
    "    const task = await seedTask();",
    "    const updated = await updateTask(task.id, { status: \"done\" });",
    "    expect(updated.status).toBe(\"done\");",
    "    expect(updated.title).toBe(task.title);",
    "  });",
    "});",
  ];
  return lines.join("\n");
}

function exampleValue(field) {
  switch (field) {
    case "title": return JSON.stringify("Ship the beta");
    case "description": return JSON.stringify("Coordinate the launch checklist");
    case "due_date": return JSON.stringify("2026-12-20");
    case "assignee_id": return JSON.stringify("8f14e45f-9e8a-4b7c-8d1f-2a3b4c5d6e70");
    case "priority": return JSON.stringify("normal");
    case "status": return JSON.stringify("in_progress");
    case "tags": return JSON.stringify(["launch", "beta"]);
    case "parent_task_id": return JSON.stringify("c9d8e7f6-5a4b-3c2d-1e0f-9a8b7c6d5e40");
    case "estimate_hours": return "4";
    case "completed_at": return "null";
    default: return JSON.stringify("value");
  }
}

const FILE_POOL = [
  { path: "src/models/task.ts", render: renderModel },
  { path: "src/routes/tasks.ts", render: renderRoute },
  { path: "test/task.test.ts", render: renderTest },
];

function fileContent(rng, filePath) {
  const fieldCount = intBetween(rng, 4, FIELD_POOL.length);
  const fields = FIELD_POOL.slice(0, fieldCount);
  const entry = FILE_POOL.find((f) => f.path === filePath);
  if (!entry) return renderModel(fields);
  if (entry.render === renderRoute) return renderRoute(fields, "taskRouter");
  return entry.render(fields);
}

// ---------------------------------------------------------------------------
// Message builders
// ---------------------------------------------------------------------------

function approxTokens(message) {
  return Math.ceil(JSON.stringify(message).length / 4);
}

function toolCall(id, name, args) {
  return {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function readResult(rng, filePath, withLineNumbers) {
  const content = fileContent(rng, filePath);
  if (!withLineNumbers) return content;
  return content
    .split("\n")
    .map((line, i) => `${String(i + 1).padStart(4)}: ${line}`)
    .join("\n");
}

/** One episode: user asks, agent reads files, edits, reports. */
function episode(rng, seqRef, theme) {
  const messages = [];
  const push = (msg) => {
    seqRef.n += 1;
    messages.push(msg);
  };

  push({ role: "user", content: theme.request });

  // Agent reads 2-3 files.
  const files = [...FILE_POOL.map((f) => f.path)].sort(() => rng() - 0.5);
  const readCount = intBetween(rng, 2, 3);
  const readCalls = [];
  for (let i = 0; i < readCount; i += 1) {
    readCalls.push(toolCall(`call_read_${seqRef.n}_${i}`, "read", { path: files[i] }));
  }
  push({
    role: "assistant",
    content: `Looking at ${theme.area} first. Let me read the relevant files.`,
    tool_calls: readCalls,
  });
  readCalls.forEach((call, i) => {
    push({
      role: "tool",
      tool_call_id: call.id,
      content: readResult(rng, files[i], true),
    });
  });

  // Agent runs a grep for extra context.
  const grepCall = toolCall(`call_grep_${seqRef.n}`, "grep", {
    pattern: theme.grepPattern,
    include: "*.ts",
  });
  push({
    role: "assistant",
    content: `Checking where ${theme.grepTarget} is referenced.`,
    tool_calls: [grepCall],
  });
  push({
    role: "tool",
    tool_call_id: grepCall.id,
    content: [
      `src/routes/tasks.ts:14:  const tasks = await listTasks(req.user.id, limit);`,
      `src/models/task.ts:52:export async function listTasks(assignee: string, limit: number) {`,
      `src/scheduler/digest.ts:31:  const open = await listTasks(user.id, 50);`,
      `test/task.test.ts:22:    const task = await seedTask();`,
      ``,
      `Found 4 matches across 4 files.`,
    ].join("\n"),
  });

  // Agent analysis + edits.
  const editCall = toolCall(`call_edit_${seqRef.n}`, "edit", {
    path: files[0],
    old_string: theme.editOld,
    new_string: theme.editNew,
  });
  push({
    role: "assistant",
    content: theme.analysis,
    tool_calls: [editCall],
  });
  push({
    role: "tool",
    tool_call_id: editCall.id,
    content: `The file ${files[0]} has been updated.`,
  });

  // Test run.
  const testCall = toolCall(`call_test_${seqRef.n}`, "bash", {
    command: "npm test -- task",
  });
  push({
    role: "assistant",
    content: "Running the task tests to confirm.",
    tool_calls: [testCall],
  });
  push({
    role: "tool",
    tool_call_id: testCall.id,
    content: [
      ``,
      `> taskfeed@1.4.2 test`,
      `> vitest run task`,
      ``,
      ` ✓ test/task.test.ts (3 tests) 42ms`,
      ` ✓ test/routes.test.ts (8 tests) 118ms`,
      ``,
      ` Test Files  2 passed (2)`,
      `      Tests  11 passed (11)`,
      `   Duration  1.02s`,
    ].join("\n"),
  });

  // Typecheck — the tool output is a serialized JSON diagnostics blob, the
  // shape llmtrim's serialize-toon stage targets (lossless compaction) and a
  // fixture real agent transcripts carry constantly (LSP/tsc output).
  const checkCall = toolCall(`call_check_${seqRef.n}`, "bash", {
    command: "npx tsc --noEmit --pretty false",
  });
  push({
    role: "assistant",
    content: "Typechecking the branch before I report back.",
    tool_calls: [checkCall],
  });
  const baseLine = 10 + (seqRef.n % 40);
  const diagnostics = Array.from({ length: 6 }, (_, i) => ({
    file: `src/${theme.checkFile}`,
    line: baseLine + i * 7,
    severity: i % 3 === 0 ? "error" : "warning",
    code: "TS2322",
    message: `Type 'string | null' is not assignable to type '${theme.checkType}'.`,
  }));
  diagnostics.push({
    file: `test/${theme.checkFile.replace(/\.ts$/, ".test.ts")}`,
    line: 22,
    severity: "warning",
    code: "TS2578",
    message: "Unused '@ts-expect-error' directive.",
  });
  push({
    role: "tool",
    tool_call_id: checkCall.id,
    content: JSON.stringify(
      {
        tool: "tsc",
        exit_code: diagnostics.some((d) => d.severity === "error") ? 2 : 0,
        diagnostics,
        summary: {
          errors: diagnostics.filter((d) => d.severity === "error").length,
          warnings: diagnostics.filter((d) => d.severity === "warning").length,
        },
      },
      null,
      2,
    ),
  });

  push({ role: "assistant", content: theme.report });
  if (theme.followUp) {
    push({ role: "user", content: theme.followUp });
  }
  return messages;
}

const THEMES = [
  {
    area: "the pagination path",
    checkFile: "routes/tasks.ts",
    checkType: "string",
    request:
      "The task list endpoint returns everything the user owns. Add cursor pagination: `?limit=50&cursor=<task_id>` returning `next_cursor` when more rows exist. Keep backwards compatibility for callers that send no cursor.",
    grepPattern: "listTasks",
    grepTarget: "the list helper",
    analysis:
      "The list helper takes a flat limit and no cursor. I'll add an optional `cursor` param: when set, filter `id > cursor` under the same assignee, order by `id`, and return one extra row to compute `next_cursor` — that keeps the common case (no cursor) byte-identical for existing callers.",
    editOld:
      "const limit = Math.min(Number(req.query.limit) || 50, 200);",
    editNew:
      "const limit = Math.min(Number(req.query.limit) || 50, 200);\n    const cursor = typeof req.query.cursor === \"string\" ? req.query.cursor : null;",
    report:
      "Pagination is in: `GET /tasks?limit=50&cursor=<id>` now returns `{ tasks, next_cursor }`. `next_cursor` is null on the last page. No-cursor callers see the old response shape (tasks array plus a null next_cursor, which serializers strip). All 11 tests pass.",
    followUp:
      "Good. One tweak: when a caller passes a cursor that doesn't belong to them, return an empty page rather than 403 — it leaks less.",
  },
  {
    area: "the due-date validation",
    checkFile: "models/task.ts",
    checkType: "Date",
    request:
      "Users report a 500 when creating a task with a due date before today. Reproduce it, find the root cause, and fix it. The API should return a 422 with a helpful message instead.",
    grepPattern: "due_date",
    grepTarget: "date handling",
    analysis:
      "The insert path passes `due_date` straight through the schema, but the DB column is `timestamptz` with a check constraint `due_date > created_at::date`. A past date violates the constraint, the driver throws a raw constraint error, and the route's catch-all turns it into a 500. Fix: validate in the schema (`.refine`) so zod rejects it as a 422 before it reaches the DB.",
    editOld:
      "export const TaskInsertSchema = TaskSchema.omit({",
    editNew:
      "const TaskInsertSchema0 = TaskSchema.omit({",
    report:
      "Root cause found: the `tasks_due_date_future` check constraint. `TaskInsertSchema` now refines `due_date` to `>= today` and the error mapper turns zod failures into 422s with field-level messages (`due_date must not be in the past`). The 500 is gone; tests cover today, yesterday, and a missing date.",
    followUp:
      "Nice. Also cover the boundary: a due date of exactly today must be accepted — the constraint is strictly greater-than.",
  },
  {
    area: "the digest scheduler",
    checkFile: "scheduler/digest.ts",
    checkType: "TaskRecord[]",
    request:
      "The daily digest email sometimes sends duplicate tasks when a task appears in both the personal and team workspaces. Deduplicate by task id before rendering.",
    grepPattern: "digest",
    grepTarget: "the digest builder",
    analysis:
      "The scheduler queries both workspaces and concatenates. A task shared into the team workspace appears twice with the same id. Fix: dedupe by `task.id` keeping the personal-workspace copy, and add a regression test with an overlapping fixture.",
    editOld:
      "const open = await listTasks(user.id, 50);",
    editNew:
      "const open = dedupeBy(await listTasks(user.id, 50), \"id\");",
    report:
      "Deduplicated. `dedupeBy` keeps first occurrence (personal workspace wins by construction of the query order). Added a regression test with one overlapping task — the digest now renders it once.",
    followUp: null,
  },
  {
    area: "the auth middleware",
    checkFile: "middleware/auth.ts",
    checkType: "boolean",
    request:
      "The API accepts expired session tokens after a password reset. Make `requireAuth` reject any token minted before the user's `password_reset_at` timestamp.",
    grepPattern: "requireAuth",
    grepTarget: "the auth middleware",
    analysis:
      "`requireAuth` verifies the signature and expiry but never compares the token's `iat` against `password_reset_at`. Fix: after signature verification, load the user row and reject with 401 when `iat * 1000 < password_reset_at`. The row is one primary-key read per request — acceptable.",
    editOld:
      "import { requireAuth } from \"../middleware/auth\";",
    editNew:
      "import { requireAuth, rejectStaleAfterPasswordReset } from \"../middleware/auth\";",
    report:
      "Stale tokens are now rejected. `requireAuth` compares `iat` to `password_reset_at` and returns a distinct 401 (`session predates password reset`) so the client can force re-login. Tests cover token-before-reset (rejected) and token-after-reset (accepted).",
    followUp: null,
  },
  {
    area: "the serializer layer",
    checkFile: "serializers/task.ts",
    checkType: "Task",
    request:
      "The JSON response for a task includes internal columns (`assignee_id`, `estimate_hours`) that our public API docs don't promise. Introduce a response serializer that projects the documented fields only.",
    grepPattern: "res.json",
    grepTarget: "direct response writes",
    analysis:
      "Routes currently `res.json({ task })` with the raw row. I'll add `serializeTask` in `src/serializers/task.ts` projecting exactly the documented fields, and route every task response through it. No DB or schema changes.",
    editOld:
      "res.json({ task });",
    editNew:
      "res.json({ task: serializeTask(task) });",
    report:
      "Serializer is in place: `serializeTask` projects the 8 documented fields, routes use it everywhere, and the old internal columns no longer appear in responses. Tests assert the exact response key set.",
    followUp: null,
  },
  {
    area: "the migration history",
    checkFile: "scripts/audit-migrations.ts",
    checkType: "MigrationRow",
    request:
      "Migration 0042 was applied out of order in staging and now the schema_migrations table has a gap. Write a repair script that audits order and reports (without applying) any out-of-order or missing migrations.",
    grepPattern: "schema_migrations",
    grepTarget: "migration bookkeeping",
    analysis:
      "The migration runner trusts the max applied version. I'll add `scripts/audit-migrations.ts` that lists applied vs. known migrations, flags gaps and inversions, and exits non-zero when the audit fails — deliberately read-only.",
    editOld:
      "import { sql } from \"../db/sql\";",
    editNew:
      "import { sql, rows } from \"../db/sql\";",
    report:
      "`audit-migrations.ts` is in. It reports two findings on staging: 0042 applied before 0041 (inversion) and 0039 missing entirely. Read-only by design; exit code 1 on findings so CI can gate on it.",
    followUp: null,
  },
];

/** The system prompt every profile shares (~0.5K tokens). */
function systemPrompt() {
  return [
    "You are a senior coding agent working inside the `taskfeed` repository —",
    "an Express + TypeScript service backed by Postgres, with vitest for tests.",
    "Follow the repo conventions: strict TypeScript, zod at every boundary,",
    "parameterized SQL only (never string interpolation), and one concern per",
    "commit-sized change. Prefer the smallest change that fixes the stated",
    "problem; never refactor unrelated code. When you are unsure about intent,",
    "say so instead of guessing. Report what you changed, why, and the test",
    "results at the end of every episode.",
  ].join(" ");
}

/**
 * Build a profile transcript.
 *
 * @param key  "A" | "B" | "C"
 * @returns {{ messages: object[], approxTokens: number, meta: object }}
 */
export function buildProfile(key) {
  const target = { A: 8_000, B: 30_000, C: 80_000 }[key];
  if (!target) throw new Error(`unknown profile ${key}`);
  const rng = mulberry32({ A: 11, B: 22, C: 33 }[key]);
  const seqRef = { n: 0 };

  const messages = [{ role: "system", content: systemPrompt() }];
  let total = approxTokens(messages[0]);

  // Cycle themes until the profile hits its target size. Episodes are ~2.5K
  // tokens, so A lands at 3 episodes (~8K), B at 13+ and C at 33+ — only C
  // crosses the 16K compaction trigger under the 24K recency window.
  const themeOrder = [0, 1, 2, 3, 4, 5];
  let themeIdx = key === "A" ? 0 : intBetween(rng, 0, 5);
  const maxEpisodes = 99;
  let episodes = 0;
  while (total < target && episodes < maxEpisodes) {
    const theme = THEMES[themeOrder[themeIdx % themeOrder.length]];
    themeIdx += 1;
    const batch = episode(rng, seqRef, theme);
    const batchSize = batch.reduce((acc, m) => acc + approxTokens(m), 0);
    if (total + batchSize > target * 1.15 && episodes > 0) break;
    messages.push(...batch);
    total += batchSize;
    episodes += 1;
  }

  // The final ask — identical across variants of the same profile so the
  // measured turn is comparable.
  const finalAsk = {
    role: "user",
    content:
      "Based on everything above, write the changelog entry for the next release summarizing what changed in this session, and list any follow-up work you'd still recommend. Keep it under 30 lines.",
  };
  messages.push(finalAsk);

  const approx = messages.reduce((acc, m) => acc + approxTokens(m), 0);
  return {
    messages,
    approxTokens: approx,
    meta: { key, targetApprox: target, episodes },
  };
}
