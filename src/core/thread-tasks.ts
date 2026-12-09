/**
 * Persistent P2P thread subtasks: tasks, batches, callbacks, and command idempotency.
 *
 * The module owns the SQLite state machine; Pipeline/CLI orchestrate Feishu side effects.
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import type Database from "better-sqlite3";

export type ThreadTaskStatus =
  | "spawning"
  | "queued"
  | "running"
  | "waiting_review"
  | "blocked"
  | "done"
  | "cancelled";

export type ThreadTaskReportStatus = "waiting_review" | "done" | "blocked";

export type ThreadTaskCompletionNotify = "card_only" | "wake_parent" | "defer_to_batch";

export type ThreadTaskBatchMode = "wake_on_all_done" | "card_only";

export type ThreadCallbackKind = "single" | "batch";

export interface ThreadTaskRow {
  id: string;
  parentChatId: string;
  parentScopeKey: string;
  chatPlatformId: string;
  spawnIdempotencyKey: string | null;
  threadId: string | null;
  childScopeKey: string | null;
  rootMsgId: string | null;
  /** 触发 spawn 的用户消息 ID（主线聊天内），回调回执锚定到它 */
  triggerMsgId: string | null;
  initReplyMsgId: string | null;
  latestMsgId: string | null;
  batchId: string | null;
  workspaceTask: string | null;
  title: string;
  objective: string;
  initialPrompt: string;
  latestPrompt: string;
  status: ThreadTaskStatus;
  autoContinue: boolean;
  totalTurnCount: number;
  phaseTurnCount: number;
  maxTurns: number;
  consecutiveFails: number;
  activeRunId: string | null;
  lastProgressRunId: string | null;
  lastReportRunId: string | null;
  progressStatus: string;
  progressSteps: string[];
  lastSummary: string;
  reviewItems: string;
  completionNotify: ThreadTaskCompletionNotify;
  creatorUserId: string | null;
  lastReportedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadTaskBatchRow {
  id: string;
  parentChatId: string;
  parentScopeKey: string;
  title: string;
  expectedCount: number;
  spawnedCount: number;
  batchCallbackMode: ThreadTaskBatchMode;
  timeoutMs: number | null;
  timeoutAt: string | null;
  status: "open" | "notified" | "cancelled";
  notifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadTaskCallbackRow {
  id: string;
  parentChatId: string;
  parentScopeKey: string;
  kind: ThreadCallbackKind;
  sourceId: string;
  dedupKey: string;
  payload: string;
  status: "pending" | "delivered" | "cancelled";
  /** 已尝试投递次数；超过上限的回调直接取消，避免主线无限重跑同一回执 */
  attempts: number;
  createdAt: string;
  deliveredAt: string | null;
}

export interface CreateThreadTaskInput {
  parentChatId: string;
  parentScopeKey: string;
  chatPlatformId: string;
  title: string;
  objective: string;
  initialPrompt: string;
  latestPrompt?: string;
  triggerMsgId?: string | null;
  spawnIdempotencyKey: string;
  batchId?: string;
  batchTitle?: string;
  batchExpectedCount?: number;
  batchCallbackMode?: ThreadTaskBatchMode;
  batchTimeoutMs?: number;
  workspaceTask?: string | null;
  completionNotify?: ThreadTaskCompletionNotify;
  autoContinue?: boolean;
  maxTurns?: number;
  creatorUserId?: string | null;
}

export type CreateThreadTaskResult =
  | { kind: "created"; task: ThreadTaskRow; batch?: ThreadTaskBatchRow }
  | { kind: "existing"; task: ThreadTaskRow; batch?: ThreadTaskBatchRow }
  | { kind: "in_progress"; task: ThreadTaskRow; batch?: ThreadTaskBatchRow }
  | { kind: "stale"; task: ThreadTaskRow; batch?: ThreadTaskBatchRow };

export interface ThreadTaskProgressResult {
  ok: true;
  task: ThreadTaskRow;
}

export interface ThreadTaskConflict {
  ok: false;
  code: "report_already_submitted" | "run_mismatch" | "invalid_status";
  message: string;
}

const TASK_COLUMNS = `
  id,
  parent_chat_id AS parentChatId,
  parent_scope_key AS parentScopeKey,
  chat_platform_id AS chatPlatformId,
  spawn_idempotency_key AS spawnIdempotencyKey,
  thread_id AS threadId,
  child_scope_key AS childScopeKey,
  root_msg_id AS rootMsgId,
  trigger_msg_id AS triggerMsgId,
  init_reply_msg_id AS initReplyMsgId,
  latest_msg_id AS latestMsgId,
  batch_id AS batchId,
  workspace_task AS workspaceTask,
  title,
  objective,
  initial_prompt AS initialPrompt,
  latest_prompt AS latestPrompt,
  status,
  auto_continue AS autoContinue,
  total_turn_count AS totalTurnCount,
  phase_turn_count AS phaseTurnCount,
  max_turns AS maxTurns,
  consecutive_fails AS consecutiveFails,
  active_run_id AS activeRunId,
  last_progress_run_id AS lastProgressRunId,
  last_report_run_id AS lastReportRunId,
  progress_status AS progressStatus,
  progress_steps AS progressSteps,
  last_summary AS lastSummary,
  review_items AS reviewItems,
  completion_notify AS completionNotify,
  creator_user_id AS creatorUserId,
  last_reported_at AS lastReportedAt,
  created_at AS createdAt,
  updated_at AS updatedAt
`;

const BATCH_COLUMNS = `
  id,
  parent_chat_id AS parentChatId,
  parent_scope_key AS parentScopeKey,
  title,
  expected_count AS expectedCount,
  spawned_count AS spawnedCount,
  batch_callback_mode AS batchCallbackMode,
  timeout_ms AS timeoutMs,
  timeout_at AS timeoutAt,
  status,
  notified_at AS notifiedAt,
  created_at AS createdAt,
  updated_at AS updatedAt
`;

const CALLBACK_COLUMNS = `
  id,
  parent_chat_id AS parentChatId,
  parent_scope_key AS parentScopeKey,
  kind,
  source_id AS sourceId,
  dedup_key AS dedupKey,
  payload,
  status,
  attempts,
  created_at AS createdAt,
  delivered_at AS deliveredAt
`;

function rowToTask(row: any): ThreadTaskRow | undefined {
  if (!row) return undefined;
  let steps: string[] = [];
  try {
    const parsed = JSON.parse(String(row.progressSteps ?? "[]"));
    if (Array.isArray(parsed)) steps = parsed.filter((item): item is string => typeof item === "string");
  } catch { /* ignore malformed legacy value */ }
  return {
    ...row,
    autoContinue: Boolean(row.autoContinue),
    progressSteps: steps,
  } as ThreadTaskRow;
}

function rowToBatch(row: any): ThreadTaskBatchRow | undefined {
  return row as ThreadTaskBatchRow | undefined;
}

function rowToCallback(row: any): ThreadTaskCallbackRow | undefined {
  return row as ThreadTaskCallbackRow | undefined;
}

/** UUIDv7-like, time-ordered, zero dependency. */
export function createThreadId(prefix: "tt" | "b" | "cb"): string {
  const bytes = randomBytes(16);
  const ms = BigInt(Date.now());
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${prefix}_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function threadTaskUrl(chatPlatformId: string, threadId: string): string {
  const query = `open_chat_id=${encodeURIComponent(chatPlatformId)}&open_thread_id=${encodeURIComponent(threadId)}`;
  return `https://applink.feishu.cn/client/thread/open?${query}`;
}

/** Only plain task directory names are allowed; never accept traversal or absolute paths. */
export function normalizeWorkspaceTaskName(value: string | undefined | null): string | null {
  if (value == null) return null;
  const name = value.trim();
  if (!name) return null;
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
    throw new Error("workspace_task must be a plain tasks/<name> directory name");
  }
  if (name === "." || name === "..") {
    throw new Error("workspace_task must not be . or ..");
  }
  return name;
}

export function resolveWorkspaceTaskPath(workspace: string, name: string | null): string | null {
  if (!name) return null;
  const root = path.resolve(workspace, "tasks");
  const target = path.resolve(root, name);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error("workspace_task escapes the tasks directory");
  }
  return target;
}

export function getThreadTaskById(db: Database.Database, id: string): ThreadTaskRow | undefined {
  return rowToTask(db.prepare(`SELECT ${TASK_COLUMNS} FROM thread_tasks WHERE id = ?`).get(id));
}

export function getThreadTaskByThreadId(
  db: Database.Database,
  parentChatId: string,
  threadId: string,
): ThreadTaskRow | undefined {
  return rowToTask(db.prepare(
    `SELECT ${TASK_COLUMNS} FROM thread_tasks WHERE parent_chat_id = ? AND thread_id = ?`,
  ).get(parentChatId, threadId));
}

export function getThreadTaskByScope(
  db: Database.Database,
  childScopeKey: string,
): ThreadTaskRow | undefined {
  return rowToTask(db.prepare(`SELECT ${TASK_COLUMNS} FROM thread_tasks WHERE child_scope_key = ?`)
    .get(childScopeKey));
}

export function resolveThreadTaskRef(
  db: Database.Database,
  parentChatId: string,
  ref: string,
): ThreadTaskRow | undefined {
  const value = ref.trim();
  if (!value) return undefined;
  const byId = db.prepare(
    `SELECT ${TASK_COLUMNS} FROM thread_tasks WHERE parent_chat_id = ? AND id = ?`,
  ).get(parentChatId, value);
  if (byId) return rowToTask(byId);
  const byThread = db.prepare(
    `SELECT ${TASK_COLUMNS} FROM thread_tasks WHERE parent_chat_id = ? AND thread_id = ?`,
  ).get(parentChatId, value);
  if (byThread) return rowToTask(byThread);
  const prefix = path.basename(value);
  if (!prefix) return undefined;
  const rows = db.prepare(
    `SELECT ${TASK_COLUMNS} FROM thread_tasks WHERE parent_chat_id = ? AND id LIKE ? LIMIT 2`,
  ).all(parentChatId, `${prefix}%`) as any[];
  return rows.length === 1 ? rowToTask(rows[0]) : undefined;
}

export function listThreadTasks(
  db: Database.Database,
  chatId: string,
  options: { status?: "active" | "waiting_review" | "all"; batchId?: string } = {},
): ThreadTaskRow[] {
  const clauses = ["parent_chat_id = ?"];
  const params: any[] = [chatId];
  if (options.batchId) {
    clauses.push("batch_id = ?");
    params.push(options.batchId);
  }
  if (options.status === "active") {
    // 待 Review 也是「未终结」，默认列表必须能看见，否则用户/Agent 会以为任务消失了
    clauses.push("status IN ('spawning','queued','running','waiting_review','blocked')");
  } else if (options.status === "waiting_review") {
    clauses.push("status = 'waiting_review'");
  }
  return (db.prepare(
    `SELECT ${TASK_COLUMNS} FROM thread_tasks WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, created_at DESC`,
  ).all(...params) as any[]).map((row) => rowToTask(row)!).filter(Boolean);
}

export function findActiveThreadTaskForScope(
  db: Database.Database,
  childScopeKey: string,
): ThreadTaskRow | undefined {
  return getThreadTaskByScope(db, childScopeKey);
}

export function getThreadTaskBatch(db: Database.Database, batchId: string): ThreadTaskBatchRow | undefined {
  return rowToBatch(db.prepare(`SELECT ${BATCH_COLUMNS} FROM thread_task_batches WHERE id = ?`).get(batchId));
}

export function ensureThreadTaskBatch(
  db: Database.Database,
  input: {
    id: string;
    parentChatId: string;
    parentScopeKey: string;
    title?: string;
    expectedCount: number;
    batchCallbackMode?: ThreadTaskBatchMode;
    timeoutMs?: number | null;
  },
): ThreadTaskBatchRow {
  const existing = getThreadTaskBatch(db, input.id);
  if (existing) {
    if (existing.parentChatId !== input.parentChatId) {
      throw new Error("thread task batch belongs to a different chat");
    }
    return existing;
  }
  if (!input.expectedCount || input.expectedCount < 1) {
    throw new Error("batch_expected_count is required when creating a batch");
  }
  const timeoutMs = input.timeoutMs ?? null;
  const timeoutAt = timeoutMs != null
    ? new Date(Date.now() + timeoutMs).toISOString().replace("T", " ").slice(0, 19)
    : null;
  db.prepare(`
    INSERT INTO thread_task_batches
      (id, parent_chat_id, parent_scope_key, title, expected_count, batch_callback_mode, timeout_ms, timeout_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id,
    input.parentChatId,
    input.parentScopeKey,
    input.title ?? "",
    input.expectedCount,
    input.batchCallbackMode ?? "wake_on_all_done",
    timeoutMs,
    timeoutAt,
  );
  return getThreadTaskBatch(db, input.id)!;
}

function ensureBatch(
  db: Database.Database,
  input: CreateThreadTaskInput,
): ThreadTaskBatchRow | undefined {
  if (!input.batchId) return undefined;
  return ensureThreadTaskBatch(db, {
    id: input.batchId,
    parentChatId: input.parentChatId,
    parentScopeKey: input.parentScopeKey,
    title: input.batchTitle,
    expectedCount: input.batchExpectedCount ?? 1,
    batchCallbackMode: input.batchCallbackMode,
    timeoutMs: input.batchTimeoutMs,
  });
}

/**
 * Reserve a task row in `spawning` and lock its idempotency key.
 * The caller performs Feishu side effects, then calls completeTaskSpawn or failTaskSpawn.
 */
export function reserveThreadTaskSpawn(
  db: Database.Database,
  input: CreateThreadTaskInput,
): CreateThreadTaskResult {
  const tx = db.transaction((): CreateThreadTaskResult => {
    if (input.spawnIdempotencyKey) {
      const existingRow = db.prepare(
        `SELECT ${TASK_COLUMNS}, (updated_at <= datetime('now','-30 seconds')) AS stale
         FROM thread_tasks WHERE parent_chat_id = ? AND spawn_idempotency_key = ? LIMIT 1`,
      ).get(input.parentChatId, input.spawnIdempotencyKey) as any;
      if (existingRow) {
        const task = rowToTask(existingRow)!;
        const batch = task.batchId ? getThreadTaskBatch(db, task.batchId) : undefined;
        if (task.status === "spawning") {
          return existingRow.stale
            ? { kind: "stale", task, batch }
            : { kind: "in_progress", task, batch };
        }
        return { kind: "existing", task, batch };
      }
    }
    const taskId = createThreadId("tt");
    const batch = ensureBatch(db, input);
    // 只有仍在 open 的批次才能代表这批任务回执；已通知/已取消的批次再并入任务时
    // 必须自己叫醒主线，否则这条任务的结果永远不会回到主线。
    const completionNotify = batch?.status === "open"
      ? "defer_to_batch"
      : (input.completionNotify ?? (batch ? "wake_parent" : "card_only"));
    db.prepare(`
      INSERT INTO thread_tasks
        (id, parent_chat_id, parent_scope_key, chat_platform_id, spawn_idempotency_key,
         batch_id, workspace_task, title, objective, initial_prompt, latest_prompt,
         trigger_msg_id, status, auto_continue, max_turns, completion_notify, creator_user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'spawning', ?, ?, ?, ?)
    `).run(
      taskId,
      input.parentChatId,
      input.parentScopeKey,
      input.chatPlatformId,
      input.spawnIdempotencyKey || null,
      batch?.id ?? null,
      input.workspaceTask ?? null,
      input.title,
      input.objective,
      input.initialPrompt,
      input.latestPrompt ?? "",
      input.triggerMsgId ?? null,
      input.autoContinue === false ? 0 : 1,
      input.maxTurns ?? 15,
      completionNotify,
      input.creatorUserId ?? null,
    );
    return { kind: "created", task: getThreadTaskById(db, taskId)!, batch };
  });
  return tx();
}

/** Delete a stale spawning reservation after its Feishu artifacts were cleaned up. */
export function deleteSpawningThreadTask(db: Database.Database, taskId: string): void {
  db.prepare("DELETE FROM thread_tasks WHERE id = ? AND status = 'spawning'").run(taskId);
}

export function updateThreadTaskSpawnHandles(
  db: Database.Database,
  taskId: string,
  handles: { rootMsgId?: string; initReplyMsgId?: string; latestMsgId?: string },
): void {
  const sets: string[] = [];
  const params: any[] = [];
  if (handles.rootMsgId !== undefined) { sets.push("root_msg_id = ?"); params.push(handles.rootMsgId); }
  if (handles.initReplyMsgId !== undefined) { sets.push("init_reply_msg_id = ?"); params.push(handles.initReplyMsgId); }
  if (handles.latestMsgId !== undefined) { sets.push("latest_msg_id = ?"); params.push(handles.latestMsgId); }
  if (sets.length === 0) return;
  sets.push("updated_at = datetime('now')");
  params.push(taskId);
  db.prepare(`UPDATE thread_tasks SET ${sets.join(", ")} WHERE id = ?`).run(...params);
}

export function completeThreadTaskSpawn(
  db: Database.Database,
  taskId: string,
  threadId: string,
  childScopeKey: string,
  initReplyMsgId: string,
): ThreadTaskRow | undefined {
  const tx = db.transaction(() => {
    const task = getThreadTaskById(db, taskId);
    if (!task || task.status !== "spawning") return task;
    db.prepare(`
      UPDATE thread_tasks
      SET thread_id = ?, child_scope_key = ?, init_reply_msg_id = ?, latest_msg_id = ?,
          status = 'queued', updated_at = datetime('now')
      WHERE id = ? AND status = 'spawning'
    `).run(threadId, childScopeKey, initReplyMsgId, initReplyMsgId, taskId);
    if (task.batchId) {
      db.prepare(`
        UPDATE thread_task_batches
        SET spawned_count = spawned_count + 1, updated_at = datetime('now')
        WHERE id = ?
      `).run(task.batchId);
    }
    return getThreadTaskById(db, taskId);
  });
  return tx();
}

export function failThreadTaskSpawn(db: Database.Database, taskId: string): void {
  db.prepare("DELETE FROM thread_tasks WHERE id = ? AND status = 'spawning'").run(taskId);
}

export function updateThreadTaskCard(
  db: Database.Database,
  taskId: string,
  rootMsgId: string | null,
): void {
  db.prepare("UPDATE thread_tasks SET root_msg_id = ?, updated_at = datetime('now') WHERE id = ?")
    .run(rootMsgId, taskId);
}

export function updateThreadTaskLatestMessage(db: Database.Database, taskId: string, msgId: string): void {
  db.prepare("UPDATE thread_tasks SET latest_msg_id = ?, updated_at = datetime('now') WHERE id = ?")
    .run(msgId, taskId);
}

export function setThreadTaskStatus(
  db: Database.Database,
  taskId: string,
  status: ThreadTaskStatus,
  patch: { lastSummary?: string; reviewItems?: string } = {},
): ThreadTaskRow | undefined {
  const sets = ["status = ?", "updated_at = datetime('now')"];
  const params: any[] = [status];
  if (patch.lastSummary !== undefined) { sets.push("last_summary = ?"); params.push(patch.lastSummary); }
  if (patch.reviewItems !== undefined) { sets.push("review_items = ?"); params.push(patch.reviewItems); }
  if (status === "waiting_review" || status === "done" || status === "blocked") {
    sets.push("last_reported_at = datetime('now')");
  }
  params.push(taskId);
  db.prepare(`UPDATE thread_tasks SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  return getThreadTaskById(db, taskId);
}

/** Reset a new stage: wake or direct user message in the child thread. */
export function resetThreadTaskPhase(
  db: Database.Database,
  taskId: string,
  latestPrompt?: string,
): ThreadTaskRow | undefined {
  const sets = [
    "status = 'running'",
    "phase_turn_count = 0",
    "consecutive_fails = 0",
    "last_progress_run_id = NULL",
    "last_report_run_id = NULL",
    "active_run_id = NULL",
    "updated_at = datetime('now')",
  ];
  const params: any[] = [];
  if (latestPrompt !== undefined) { sets.push("latest_prompt = ?"); params.push(latestPrompt); }
  params.push(taskId);
  db.prepare(`UPDATE thread_tasks SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  return getThreadTaskById(db, taskId);
}

export function startThreadTaskTurn(
  db: Database.Database,
  taskId: string,
  runId: string,
): ThreadTaskRow | undefined {
  db.prepare(`
    UPDATE thread_tasks
    SET status = 'running',
        total_turn_count = total_turn_count + 1,
        phase_turn_count = phase_turn_count + 1,
        active_run_id = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `).run(runId, taskId);
  return getThreadTaskById(db, taskId);
}

export function recordThreadTaskProgress(
  db: Database.Database,
  taskId: string,
  runId: string,
  step: string,
  status?: string,
): ThreadTaskProgressResult | ThreadTaskConflict {
  const task = getThreadTaskById(db, taskId);
  if (!task) return { ok: false, code: "run_mismatch", message: "thread task not found" };
  if (task.activeRunId !== runId) {
    return { ok: false, code: "run_mismatch", message: "no active run matches this progress call" };
  }
  if (task.lastReportRunId === runId) {
    return { ok: false, code: "report_already_submitted", message: "report already submitted in this turn" };
  }
  const steps = [...task.progressSteps, step].slice(-10);
  db.prepare(`
    UPDATE thread_tasks
    SET last_progress_run_id = ?, progress_steps = ?, progress_status = ?,
        consecutive_fails = 0, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    runId,
    JSON.stringify(steps),
    status !== undefined ? status : task.progressStatus,
    taskId,
  );
  return { ok: true, task: getThreadTaskById(db, taskId)! };
}

export function recordThreadTaskReport(
  db: Database.Database,
  taskId: string,
  runId: string,
  status: ThreadTaskReportStatus,
  summary: string,
  reviewItems?: string,
): ThreadTaskProgressResult | ThreadTaskConflict {
  const task = getThreadTaskById(db, taskId);
  if (!task) return { ok: false, code: "run_mismatch", message: "thread task not found" };
  if (task.activeRunId !== runId) {
    return { ok: false, code: "run_mismatch", message: "no active run matches this report call" };
  }
  if (task.lastReportRunId === runId) {
    return { ok: false, code: "report_already_submitted", message: "report already submitted in this turn" };
  }
  db.prepare(`
    UPDATE thread_tasks
    SET status = ?, last_report_run_id = ?, last_summary = ?, review_items = ?,
        last_reported_at = datetime('now'), consecutive_fails = 0, updated_at = datetime('now')
    WHERE id = ?
  `).run(status, runId, summary, reviewItems ?? task.reviewItems, taskId);
  return { ok: true, task: getThreadTaskById(db, taskId)! };
}

export function recordThreadTaskFailure(db: Database.Database, taskId: string): number {
  db.prepare(`
    UPDATE thread_tasks
    SET consecutive_fails = consecutive_fails + 1, updated_at = datetime('now')
    WHERE id = ?
  `).run(taskId);
  return getThreadTaskById(db, taskId)?.consecutiveFails ?? 0;
}

export function clearThreadTaskActiveRun(db: Database.Database, taskId: string): void {
  db.prepare("UPDATE thread_tasks SET active_run_id = NULL, updated_at = datetime('now') WHERE id = ?")
    .run(taskId);
}

export function setThreadTaskBatch(
  db: Database.Database,
  taskId: string,
  batchId: string | null,
  completionNotify: ThreadTaskCompletionNotify,
): void {
  db.prepare(`
    UPDATE thread_tasks
    SET batch_id = ?, completion_notify = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(batchId, batchId ? "defer_to_batch" : completionNotify, taskId);
}

export function cancelThreadTask(
  db: Database.Database,
  taskId: string,
  reason?: string,
): ThreadTaskRow | undefined {
  const task = setThreadTaskStatus(db, taskId, "cancelled", {
    lastSummary: reason ?? "用户取消",
  });
  if (!task) return undefined;
  cancelPendingCallbacksForTask(db, taskId);
  if (task.batchId) {
    cancelPendingCallbacksForBatch(db, task.batchId);
    const batch = getThreadTaskBatch(db, task.batchId);
    if (batch) {
      const remaining = db.prepare(`
        SELECT COUNT(*) AS count FROM thread_tasks
        WHERE batch_id = ? AND status != 'cancelled'
      `).get(task.batchId) as { count: number };
      if (remaining.count === 0) {
        db.prepare("UPDATE thread_task_batches SET status = 'cancelled', updated_at = datetime('now') WHERE id = ? AND status = 'open'")
          .run(task.batchId);
        cancelPendingCallbacksForBatch(db, task.batchId);
      }
    }
  }
  return task;
}

export function cancelThreadTaskBatch(
  db: Database.Database,
  batchId: string,
  reason?: string,
): number {
  const tasks = db.prepare(
    "SELECT id FROM thread_tasks WHERE batch_id = ? AND status != 'cancelled'",
  ).all(batchId) as Array<{ id: string }>;
  for (const task of tasks) cancelThreadTask(db, task.id, reason ?? "批次取消");
  db.prepare("UPDATE thread_task_batches SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?")
    .run(batchId);
  cancelPendingCallbacksForBatch(db, batchId);
  return tasks.length;
}

export function buildThreadTaskStatePrompt(
  task: ThreadTaskRow,
  workspaceTaskPath?: string | null,
): string {
  const steps = task.progressSteps.length > 0
    ? task.progressSteps.map((step) => `- ${step}`).join("\n")
    : "- (none yet)";
  return `<thread-task-state>
task_id: ${task.id}
title: ${task.title}
objective: ${task.objective}
workspace_task: ${workspaceTaskPath ?? "(none)"}
phase_turn: ${task.phaseTurnCount} / ${task.maxTurns} (total: ${task.totalTurnCount}) | auto_continue: ${task.autoContinue ? "true" : "false"}
progress_status: ${task.progressStatus || "(none)"}
recent_steps:
${steps}
</thread-task-state>`;
}

export function buildThreadTaskRulesPrompt(): string {
  return `<thread-task-rules>
这是一个单聊折叠子话题。所有过程细节和产物直接输出在本 Thread 内，禁止调用 nbt send 往主线刷屏。
还能自主推进时，调用 nbt thread progress --step "..." 记录进展；本轮结束后会自动续跑。
到达需要用户 Review 的检查点、全部完成或不可自解阻断时，先输出完整结论，再调用 nbt thread report --status waiting_review|done|blocked --summary "..."。
禁止在本 Thread 内调用 nbt thread spawn；也不要开 nbt goal，用 progress/report 表达进展与结论。
</thread-task-rules>`;
}

export function buildThreadSingleCallbackPrompt(
  task: ThreadTaskRow,
): string {
  const link = task.threadId ? threadTaskUrl(task.chatPlatformId, task.threadId) : "(thread unavailable)";
  return `<thread-callback task_id="${task.id}">
子任务「${task.title}」已到达 ${task.status}。
请向用户输出一条简洁的结论回执，附 Thread 链接与需要拍板的事项；不要替用户自动 wake 子任务。
link: ${link}
summary: ${task.lastSummary}
review_items: ${task.reviewItems || "(none)"}
</thread-callback>`;
}

export function buildThreadBatchCallbackPrompt(
  batch: ThreadTaskBatchRow,
  tasks: ThreadTaskRow[],
  reason: "all_converged" | "timeout" | "incomplete" = "all_converged",
): string {
  const lines = tasks.map((task) => {
    const link = task.threadId ? threadTaskUrl(task.chatPlatformId, task.threadId) : "(thread unavailable)";
    return `- [${task.id}] ${task.title} | status=${task.status} | turns=${task.totalTurnCount} | link=${link}\n  summary: ${task.lastSummary || "(none)"}\n  review_items: ${task.reviewItems || "(none)"}`;
  }).join("\n");
  const missing = reason === "incomplete"
    ? `\n注意：该批次预期 ${batch.expectedCount} 个任务，实际只创建了 ${batch.spawnedCount} 个，缺失的任务不会再自动出现；只汇总已创建的任务，并提示用户需要补齐还是接受当前结果。`
    : "";
  return `<thread-batch-callback batch_id="${batch.id}" title="${batch.title}" reason="${reason}">
以下并发子任务已全部到达检查点或终态。请向用户输出 1 条简洁的汇总清单（附各 Thread 直达链接与待拍板选项）。
规则：凡处于 waiting_review 的任务，严禁未经用户回复擅自调用 nbt thread wake。${missing}
${lines}
</thread-batch-callback>`;
}

export function createThreadTaskCallback(
  db: Database.Database,
  input: {
    parentChatId: string;
    parentScopeKey: string;
    kind: ThreadCallbackKind;
    sourceId: string;
    dedupKey: string;
    payload: string;
  },
): ThreadTaskCallbackRow | undefined {
  const id = createThreadId("cb");
  try {
    db.prepare(`
      INSERT INTO thread_task_callbacks
        (id, parent_chat_id, parent_scope_key, kind, source_id, dedup_key, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.parentChatId,
      input.parentScopeKey,
      input.kind,
      input.sourceId,
      input.dedupKey,
      input.payload,
    );
  } catch (error) {
    if (String(error).includes("UNIQUE")) return undefined;
    throw error;
  }
  return rowToCallback(db.prepare(`SELECT ${CALLBACK_COLUMNS} FROM thread_task_callbacks WHERE id = ?`).get(id));
}

export function getPendingThreadCallbacks(
  db: Database.Database,
  parentChatId?: string,
): ThreadTaskCallbackRow[] {
  const rows = parentChatId
    ? db.prepare(`SELECT ${CALLBACK_COLUMNS} FROM thread_task_callbacks WHERE status = 'pending' AND parent_chat_id = ? ORDER BY created_at ASC`).all(parentChatId)
    : db.prepare(`SELECT ${CALLBACK_COLUMNS} FROM thread_task_callbacks WHERE status = 'pending' ORDER BY created_at ASC`).all();
  return (rows as any[]).map((row) => rowToCallback(row)!).filter(Boolean);
}

export function markThreadTaskCallbackDelivered(db: Database.Database, callbackId: string): void {
  db.prepare(`
    UPDATE thread_task_callbacks
    SET status = 'delivered', delivered_at = datetime('now')
    WHERE id = ? AND status = 'pending'
  `).run(callbackId);
}

export type ThreadCallbackClaim =
  | { ok: true; attempts: number }
  | { ok: false; reason: "not_pending" | "attempts_exhausted" };

/**
 * 认领一次投递尝试。回执只有真正发出去才会标记 delivered，发送失败时它会一直是 pending，
 * 维护器会重投；没有次数上限就会每 30 秒重跑一次主线回合，这里用次数封顶。
 */
export function beginThreadCallbackDelivery(
  db: Database.Database,
  callbackId: string,
  maxAttempts = 3,
): ThreadCallbackClaim {
  const claimed = db.prepare(`
    UPDATE thread_task_callbacks
    SET attempts = attempts + 1
    WHERE id = ? AND status = 'pending'
  `).run(callbackId);
  if (claimed.changes !== 1) return { ok: false, reason: "not_pending" };
  const row = db.prepare("SELECT attempts FROM thread_task_callbacks WHERE id = ?")
    .get(callbackId) as { attempts: number } | undefined;
  const attempts = row?.attempts ?? 0;
  if (attempts > maxAttempts) {
    db.prepare("UPDATE thread_task_callbacks SET status = 'cancelled' WHERE id = ? AND status = 'pending'")
      .run(callbackId);
    return { ok: false, reason: "attempts_exhausted" };
  }
  return { ok: true, attempts };
}

export function cancelThreadTaskCallback(db: Database.Database, callbackId: string): void {
  db.prepare("UPDATE thread_task_callbacks SET status = 'cancelled' WHERE id = ? AND status = 'pending'")
    .run(callbackId);
}

export function cancelPendingCallbacksForTask(db: Database.Database, taskId: string): string[] {
  const rows = db.prepare(`
    SELECT id FROM thread_task_callbacks
    WHERE kind = 'single' AND source_id = ? AND status = 'pending'
  `).all(taskId) as Array<{ id: string }>;
  if (rows.length === 0) return [];
  db.prepare(`
    UPDATE thread_task_callbacks SET status = 'cancelled'
    WHERE kind = 'single' AND source_id = ? AND status = 'pending'
  `).run(taskId);
  return rows.map((row) => row.id);
}

export function cancelPendingCallbacksForBatch(db: Database.Database, batchId: string): string[] {
  const rows = db.prepare(`
    SELECT id FROM thread_task_callbacks
    WHERE kind = 'batch' AND source_id = ? AND status = 'pending'
  `).all(batchId) as Array<{ id: string }>;
  if (rows.length === 0) return [];
  db.prepare(`
    UPDATE thread_task_callbacks SET status = 'cancelled'
    WHERE kind = 'batch' AND source_id = ? AND status = 'pending'
  `).run(batchId);
  return rows.map((row) => row.id);
}

/** Atomically create the one batch callback if all spawned tasks converged. */
export function tryCreateThreadBatchCallback(
  db: Database.Database,
  batchId: string,
  options: { reason?: "all_converged" | "timeout" | "incomplete" } = {},
): ThreadTaskCallbackRow | undefined {
  const reason = options.reason ?? "all_converged";
  const tx = db.transaction((): ThreadTaskCallbackRow | undefined => {
    const batch = getThreadTaskBatch(db, batchId);
    if (!batch || batch.status !== "open") return undefined;
    const tasks = (db.prepare(`SELECT ${TASK_COLUMNS} FROM thread_tasks WHERE batch_id = ? ORDER BY created_at ASC`)
      .all(batchId) as any[]).map((row) => rowToTask(row)!).filter(Boolean);
    const effective = tasks.filter((task) => task.status !== "cancelled");
    if (effective.length === 0) {
      db.prepare("UPDATE thread_task_batches SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?")
        .run(batchId);
      return undefined;
    }
    const running = tasks.some((task) => task.status === "spawning" || task.status === "queued" || task.status === "running");
    // incomplete：预期数比实际创建数多，且已创建的任务都已收敛；剩下的任务不会再自动出现。
    const converged = reason === "timeout"
      || (reason === "incomplete"
        ? !running && batch.spawnedCount < batch.expectedCount
        : !running && batch.spawnedCount >= batch.expectedCount);
    if (!converged) return undefined;
    if (batch.batchCallbackMode === "card_only") {
      db.prepare("UPDATE thread_task_batches SET status = 'notified', notified_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
        .run(batchId);
      return undefined;
    }
    const changed = db.prepare(`
      UPDATE thread_task_batches
      SET status = 'notified', notified_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ? AND status = 'open'
    `).run(batchId);
    if (changed.changes !== 1) return undefined;
    const payload = buildThreadBatchCallbackPrompt(batch, tasks, reason);
    return createThreadTaskCallback(db, {
      parentChatId: batch.parentChatId,
      parentScopeKey: batch.parentScopeKey,
      kind: "batch",
      sourceId: batch.id,
      dedupKey: `batch:${batch.id}`,
      payload,
    });
  });
  return tx();
}

/** Create the single-task callback when completion_notify is wake_parent. */
export function createSingleTaskCallback(
  db: Database.Database,
  task: ThreadTaskRow,
): ThreadTaskCallbackRow | undefined {
  if (task.batchId || task.completionNotify !== "wake_parent") return undefined;
  return createThreadTaskCallback(db, {
    parentChatId: task.parentChatId,
    parentScopeKey: task.parentScopeKey,
    kind: "single",
    sourceId: task.id,
    dedupKey: `single:${task.id}:${task.totalTurnCount}`,
    payload: buildThreadSingleCallbackPrompt(task),
  });
}

export function getExpiredOpenBatches(db: Database.Database): ThreadTaskBatchRow[] {
  const rows = db.prepare(`
    SELECT ${BATCH_COLUMNS} FROM thread_task_batches
    WHERE status = 'open' AND timeout_at IS NOT NULL AND timeout_at <= datetime('now')
  `).all() as any[];
  return rows.map((row) => rowToBatch(row)!).filter(Boolean);
}

export function listOpenThreadTaskBatches(db: Database.Database): ThreadTaskBatchRow[] {
  const rows = db.prepare(`
    SELECT ${BATCH_COLUMNS} FROM thread_task_batches
    WHERE status = 'open'
    ORDER BY created_at ASC
  `).all() as any[];
  return rows.map((row) => rowToBatch(row)!).filter(Boolean);
}

export function listSpawningThreadTasks(db: Database.Database): ThreadTaskRow[] {
  return (db.prepare(`SELECT ${TASK_COLUMNS} FROM thread_tasks WHERE status = 'spawning'`).all() as any[])
    .map((row) => rowToTask(row)!).filter(Boolean);
}

export function recoverThreadTasks(db: Database.Database, enabled: boolean): number {
  const reason = enabled ? "服务重启中断，可回复继续" : "P2P thread 隔离已关闭";
  const result = db.prepare(`
    UPDATE thread_tasks
    SET status = 'blocked', last_summary = ?, active_run_id = NULL, updated_at = datetime('now')
    WHERE status IN ('queued', 'running')
  `).run(reason);
  return result.changes;
}

export function cleanupThreadIdempotency(db: Database.Database): number {
  return db.prepare(
    "DELETE FROM thread_task_idempotency WHERE created_at < datetime('now','-7 days')",
  ).run().changes;
}

export function getIdempotentResponse(
  db: Database.Database,
  chatId: string,
  command: string,
  key: string,
): string | undefined {
  const row = db.prepare(`
    SELECT response_json FROM thread_task_idempotency
    WHERE chat_id = ? AND command = ? AND idempotency_key = ?
  `).get(chatId, command, key) as { response_json: string } | undefined;
  return row?.response_json;
}

export function putIdempotentResponse(
  db: Database.Database,
  chatId: string,
  command: string,
  key: string,
  taskId: string | null,
  responseJson: string,
): void {
  db.prepare(`
    INSERT OR REPLACE INTO thread_task_idempotency
      (chat_id, command, idempotency_key, task_id, response_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(chatId, command, key, taskId, responseJson);
}

export function threadTaskStatusLabel(status: ThreadTaskStatus): string {
  switch (status) {
    case "spawning": return "创建中";
    case "queued": return "排队中";
    case "running": return "进行中";
    case "waiting_review": return "待 Review";
    case "blocked": return "已阻塞";
    case "done": return "已完成";
    case "cancelled": return "已取消";
  }
}
