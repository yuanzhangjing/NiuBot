import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { closeTestDatabases, openTestDatabase } from "../../test-utils/database.js";
import {
  beginThreadCallbackDelivery,
  buildThreadBatchCallbackPrompt,
  cancelThreadTask,
  completeThreadTaskSpawn,
  createSingleTaskCallback,
  createThreadId,
  ensureThreadTaskBatch,
  getThreadTaskBatch,
  getThreadTaskById,
  listThreadTasks,
  normalizeWorkspaceTaskName,
  recordThreadTaskProgress,
  recordThreadTaskReport,
  recoverThreadTasks,
  reserveThreadTaskSpawn,
  resetThreadTaskPhase,
  resolveWorkspaceTaskPath,
  startThreadTaskTurn,
  tryCreateThreadBatchCallback,
} from "./thread-tasks.js";

const tempDirs: string[] = [];

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "niubot-thread-tasks-"));
  tempDirs.push(dir);
  return openTestDatabase(path.join(dir, "niubot.db"));
}

function createTask(db: ReturnType<typeof setup>, overrides: Record<string, any> = {}) {
  const result = reserveThreadTaskSpawn(db, {
    parentChatId: "c1",
    parentScopeKey: "c1",
    chatPlatformId: "oc-p1",
    title: "任务一",
    objective: "测试目标",
    initialPrompt: "开始执行",
    spawnIdempotencyKey: overrides.spawnIdempotencyKey ?? createThreadId("b"),
    ...overrides,
  });
  if (result.kind !== "created") throw new Error(`expected created, got ${result.kind}`);
  return result.task;
}

function makeRunnable(db: ReturnType<typeof setup>, taskId: string, threadId = "omt_t1") {
  const childScopeKey = `c1#${threadId}`;
  completeThreadTaskSpawn(db, taskId, threadId, childScopeKey, "om_reply");
  return { childScopeKey, threadId };
}

afterEach(() => {
  closeTestDatabases();
});

describe("thread tasks", () => {
  test("reserves spawn idempotently and completes batch counters", () => {
    const db = setup();
    const batchId = createThreadId("b");
    ensureThreadTaskBatch(db, {
      id: batchId,
      parentChatId: "c1",
      parentScopeKey: "c1",
      title: "batch",
      expectedCount: 2,
    });
    const key = "stable-key";
    const first = reserveThreadTaskSpawn(db, {
      parentChatId: "c1",
      parentScopeKey: "c1",
      chatPlatformId: "oc-p1",
      title: "任务一",
      objective: "目标",
      initialPrompt: "开始",
      spawnIdempotencyKey: key,
      batchId,
      batchExpectedCount: 2,
    });
    expect(first.kind).toBe("created");
    if (first.kind !== "created") return;
    const second = reserveThreadTaskSpawn(db, {
      parentChatId: "c1",
      parentScopeKey: "c1",
      chatPlatformId: "oc-p1",
      title: "任务一",
      objective: "目标",
      initialPrompt: "开始",
      spawnIdempotencyKey: key,
      batchId,
      batchExpectedCount: 2,
    });
    expect(second.kind).toBe("in_progress");

    completeThreadTaskSpawn(db, first.task.id, "omt_t1", "c1#omt_t1", "om_reply");
    expect(getThreadTaskById(db, first.task.id)?.status).toBe("queued");
    expect(getThreadTaskBatch(db, batchId)?.spawnedCount).toBe(1);
  });

  test("report wins over progress and /new-style reset clears phase action ids", () => {
    const db = setup();
    const task = createTask(db);
    const { childScopeKey } = makeRunnable(db, task.id);
    expect(childScopeKey).toBe("c1#omt_t1");
    startThreadTaskTurn(db, task.id, "run-1");
    const progress = recordThreadTaskProgress(db, task.id, "run-1", "step 1", "进行中");
    expect(progress.ok).toBe(true);
    const report = recordThreadTaskReport(db, task.id, "run-1", "waiting_review", "等待确认");
    expect(report.ok).toBe(true);
    const afterReport = recordThreadTaskProgress(db, task.id, "run-1", "late step");
    expect(afterReport).toMatchObject({ ok: false, code: "report_already_submitted" });

    resetThreadTaskPhase(db, task.id, "继续");
    const reset = getThreadTaskById(db, task.id)!;
    expect(reset.status).toBe("running");
    expect(reset.phaseTurnCount).toBe(0);
    expect(reset.lastProgressRunId).toBeNull();
    expect(reset.lastReportRunId).toBeNull();
  });

  test("batch join fires once after all tasks converge and skips all-cancelled batches", () => {
    const db = setup();
    const batchId = createThreadId("b");
    ensureThreadTaskBatch(db, {
      id: batchId,
      parentChatId: "c1",
      parentScopeKey: "c1",
      title: "batch",
      expectedCount: 2,
    });
    const a = createTask(db, { spawnIdempotencyKey: "a", batchId, batchExpectedCount: 2 });
    const b = createTask(db, { spawnIdempotencyKey: "b", batchId, batchExpectedCount: 2 });
    makeRunnable(db, a.id, "omt_a");
    makeRunnable(db, b.id, "omt_b");
    startThreadTaskTurn(db, a.id, "r1");
    startThreadTaskTurn(db, b.id, "r2");
    recordThreadTaskReport(db, a.id, "r1", "waiting_review", "A 待审");
    expect(tryCreateThreadBatchCallback(db, batchId)).toBeUndefined();
    recordThreadTaskReport(db, b.id, "r2", "waiting_review", "B 待审");
    const callback = tryCreateThreadBatchCallback(db, batchId);
    expect(callback?.kind).toBe("batch");
    expect(tryCreateThreadBatchCallback(db, batchId)).toBeUndefined();
    expect(getThreadTaskBatch(db, batchId)?.status).toBe("notified");
    expect(buildThreadBatchCallbackPrompt(getThreadTaskBatch(db, batchId)!, [
      getThreadTaskById(db, a.id)!,
      getThreadTaskById(db, b.id)!,
    ])).toContain("thread-batch-callback");

    const c = createTask(db, { spawnIdempotencyKey: "c" });
    makeRunnable(db, c.id, "omt_c");
    const cancelledBatch = createThreadId("b");
    ensureThreadTaskBatch(db, {
      id: cancelledBatch,
      parentChatId: "c1",
      parentScopeKey: "c1",
      expectedCount: 1,
    });
    const d = createTask(db, { spawnIdempotencyKey: "d", batchId: cancelledBatch, batchExpectedCount: 1 });
    makeRunnable(db, d.id, "omt_d");
    cancelThreadTask(db, d.id, "不用了");
    expect(tryCreateThreadBatchCallback(db, cancelledBatch)).toBeUndefined();
    expect(getThreadTaskBatch(db, cancelledBatch)?.status).toBe("cancelled");
  });

  test("recovers running tasks to blocked and validates workspace task names", () => {    const db = setup();
    const task = createTask(db);
    makeRunnable(db, task.id);
    startThreadTaskTurn(db, task.id, "run-1");
    expect(recoverThreadTasks(db, true)).toBe(1);
    expect(getThreadTaskById(db, task.id)?.status).toBe("blocked");
    expect(normalizeWorkspaceTaskName("agent-metrics")).toBe("agent-metrics");
    expect(() => normalizeWorkspaceTaskName("../escape")).toThrow();
    expect(resolveWorkspaceTaskPath("/workspace", "agent-metrics"))
      .toBe(path.resolve("/workspace", "tasks", "agent-metrics"));
    expect(() => resolveWorkspaceTaskPath("/workspace", "../escape")).toThrow();
  });

  test("lists waiting-review tasks as active", () => {
    const db = setup();
    const task = createTask(db);
    makeRunnable(db, task.id);
    startThreadTaskTurn(db, task.id, "r1");
    recordThreadTaskReport(db, task.id, "r1", "waiting_review", "等确认");
    expect(listThreadTasks(db, "c1", { status: "active" }).map((row) => row.id)).toContain(task.id);
    expect(listThreadTasks(db, "c1", { status: "waiting_review" }).map((row) => row.id)).toEqual([task.id]);
  });

  test("converges a batch that spawned fewer tasks than expected", () => {
    const db = setup();
    const batchId = createThreadId("b");
    ensureThreadTaskBatch(db, {
      id: batchId,
      parentChatId: "c1",
      parentScopeKey: "c1",
      title: "batch",
      expectedCount: 3,
    });
    const a = createTask(db, { spawnIdempotencyKey: "a", batchId, batchExpectedCount: 3 });
    const b = createTask(db, { spawnIdempotencyKey: "b", batchId, batchExpectedCount: 3 });
    makeRunnable(db, a.id, "omt_a");
    makeRunnable(db, b.id, "omt_b");
    // 任务还在跑时不能判定为「补齐无望」
    startThreadTaskTurn(db, a.id, "r1");
    startThreadTaskTurn(db, b.id, "r2");
    recordThreadTaskReport(db, a.id, "r1", "done", "A 完成");
    expect(tryCreateThreadBatchCallback(db, batchId, { reason: "incomplete" })).toBeUndefined();
    recordThreadTaskReport(db, b.id, "r2", "done", "B 完成");
    // 正常收敛路径因预期数不足而不会触发
    expect(tryCreateThreadBatchCallback(db, batchId)).toBeUndefined();
    const callback = tryCreateThreadBatchCallback(db, batchId, { reason: "incomplete" });
    expect(callback?.payload).toContain('reason="incomplete"');
    expect(callback?.payload).toContain("预期 3 个任务");
    expect(getThreadTaskBatch(db, batchId)?.status).toBe("notified");
  });

  test("late spawn into a closed batch notifies the parent instead of deferring", () => {
    const db = setup();
    const batchId = createThreadId("b");
    const first = createTask(db, { batchId, batchExpectedCount: 1, spawnIdempotencyKey: "first" });
    makeRunnable(db, first.id, "omt_first");
    startThreadTaskTurn(db, first.id, "r1");
    recordThreadTaskReport(db, first.id, "r1", "done", "完成");
    expect(tryCreateThreadBatchCallback(db, batchId)).toBeTruthy();
    const late = createTask(db, { batchId, batchExpectedCount: 1, spawnIdempotencyKey: "late" });
    expect(late.completionNotify).toBe("wake_parent");
  });

  test("caps callback delivery attempts so a failed ack cannot loop forever", () => {
    const db = setup();
    const task = createTask(db, { completionNotify: "wake_parent" });
    makeRunnable(db, task.id);
    startThreadTaskTurn(db, task.id, "r1");
    recordThreadTaskReport(db, task.id, "r1", "done", "完成");
    const callback = createSingleTaskCallback(db, getThreadTaskById(db, task.id)!);
    expect(callback).toBeTruthy();
    expect(beginThreadCallbackDelivery(db, callback!.id)).toMatchObject({ ok: true, attempts: 1 });
    expect(beginThreadCallbackDelivery(db, callback!.id)).toMatchObject({ ok: true, attempts: 2 });
    expect(beginThreadCallbackDelivery(db, callback!.id)).toMatchObject({ ok: true, attempts: 3 });
    expect(beginThreadCallbackDelivery(db, callback!.id)).toEqual({ ok: false, reason: "attempts_exhausted" });
    const row = db.prepare("SELECT status FROM thread_task_callbacks WHERE id = ?").get(callback!.id) as { status: string };
    expect(row.status).toBe("cancelled");
  });
});
