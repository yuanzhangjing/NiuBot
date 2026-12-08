/**
 * nbt thread — P2P 单聊折叠 Thread 子任务命令。
 */
import { localApiRequest } from "../local-api/client.js";
import { parseLoopDuration } from "../core/loop.js";
import { resolveSendEndpoint } from "./send.js";

const CHAT_ID = process.env["NIUBOT_CHAT_ID"];
const SCOPE_KEY = process.env["NIUBOT_SCOPE_KEY"];
const THREAD_ID = process.env["NIUBOT_THREAD_ID"];
const THREAD_TASK_ID = process.env["NIUBOT_THREAD_TASK_ID"];
const SCHEDULE_TOKEN = process.env["NIUBOT_SCHEDULE_TOKEN"];

interface Parsed {
  positional: string[];
  flags: Record<string, string>;
}

function parseThreadArgs(args: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = "true";
    }
  }
  return { positional, flags };
}

function requireChatId(): string {
  if (!CHAT_ID) throw new Error("NIUBOT_CHAT_ID 未设置（nbt thread 只能在会话内使用）");
  return CHAT_ID;
}

function scopeBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chat_id: requireChatId(),
    scope_key: SCOPE_KEY || undefined,
    thread_id: THREAD_ID || undefined,
    thread_task_id: THREAD_TASK_ID || undefined,
    schedule_token: SCHEDULE_TOKEN || undefined,
    ...extra,
  };
}

async function request(path: string, body: Record<string, unknown>): Promise<{ output: string }> {
  let response;
  try {
    response = await localApiRequest(resolveSendEndpoint(), path, {
      method: "POST",
      body,
      timeoutMs: 120_000,
    });
  } catch (error) {
    throw new Error(`无法连接 NiuBot Pipeline: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (response.statusCode >= 400) {
    let detail = response.body;
    try {
      detail = (JSON.parse(response.body) as { error?: string }).error ?? detail;
    } catch { /* keep raw */ }
    throw new Error(`Pipeline 拒绝 thread 操作 (${response.statusCode}): ${detail}`);
  }
  return JSON.parse(response.body) as { output: string };
}

function boolFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value !== "false" && value !== "0" && value !== "no";
}

function timeoutMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = parseLoopDuration(value);
  if (seconds === undefined) throw new Error("--batch-timeout 必须形如 30m / 2h / 1d");
  return seconds * 1000;
}

export async function handleThread(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "help") {
    printHelp();
    return;
  }
  const { positional, flags } = parseThreadArgs(args.slice(1));
  switch (sub) {
    case "spawn": {
      const title = flags["title"]?.trim();
      const objective = flags["objective"]?.trim();
      if (!title || !objective) throw new Error("nbt thread spawn 需要 --title 和 --objective");
      const result = await request("/thread/spawn", scopeBody({
        title,
        objective,
        prompt: flags["prompt"],
        workspace_task: flags["task"],
        batch_id: flags["batch"],
        batch_expected: flags["batch-expected"] ? Number(flags["batch-expected"]) : undefined,
        batch_title: flags["batch-title"],
        batch_mode: flags["batch-mode"],
        batch_timeout_ms: timeoutMs(flags["batch-timeout"]),
        notify: flags["notify"],
        auto_continue: boolFlag(flags["auto-continue"], true),
        max_turns: flags["max-turns"] ? Number(flags["max-turns"]) : undefined,
        idempotency_key: flags["idempotency-key"],
      }));
      console.log(result.output);
      return;
    }
    case "wake": {
      const ref = positional[0] ?? flags["task"];
      if (!ref) throw new Error("nbt thread wake 需要 task_id / thread_id");
      const result = await request("/thread/wake", scopeBody({
        ref,
        prompt: flags["prompt"],
        auto_continue: boolFlag(flags["auto-continue"], true),
        notify: flags["notify"],
        batch_id: flags["batch"],
        batch_expected: flags["batch-expected"] ? Number(flags["batch-expected"]) : undefined,
        batch_mode: flags["batch-mode"],
        idempotency_key: flags["idempotency-key"],
      }));
      console.log(result.output);
      return;
    }
    case "progress": {
      const step = flags["step"] ?? positional.join(" ");
      if (!step.trim()) throw new Error("nbt thread progress 需要 --step");
      const result = await request("/thread/progress", scopeBody({
        step: step.trim(),
        status: flags["status"],
        idempotency_key: flags["idempotency-key"],
      }));
      console.log(result.output);
      return;
    }
    case "report": {
      const status = flags["status"];
      const summary = flags["summary"];
      if (!status || !["waiting_review", "done", "blocked"].includes(status)) {
        throw new Error("--status 必须为 waiting_review / done / blocked");
      }
      if (!summary?.trim()) throw new Error("nbt thread report 需要 --summary");
      const result = await request("/thread/report", scopeBody({
        status,
        summary: summary.trim(),
        review_items: flags["review-items"],
        idempotency_key: flags["idempotency-key"],
      }));
      console.log(result.output);
      return;
    }
    case "cancel": {
      const ref = positional[0] ?? flags["task"];
      if (!ref && !flags["batch"]) throw new Error("nbt thread cancel 需要 task_id / thread_id 或 --batch");
      const result = await request("/thread/cancel", scopeBody({
        ref,
        batch_id: flags["batch"],
        reason: flags["reason"],
        idempotency_key: flags["idempotency-key"],
      }));
      console.log(result.output);
      return;
    }
    case "list":
    case "ls": {
      const result = await request("/thread/list", scopeBody({
        status: flags["status"] ?? "active",
        batch_id: flags["batch"],
      }));
      console.log(result.output);
      return;
    }
    case "status": {
      const ref = positional[0] ?? flags["task"];
      if (!ref) throw new Error("nbt thread status 需要 task_id / thread_id");
      const result = await request("/thread/status", scopeBody({ ref }));
      console.log(result.output);
      return;
    }
    default:
      printHelp();
  }
}

function printHelp(): void {
  console.log(`nbt thread — 单聊折叠 Thread 子任务

用法：
  nbt thread spawn --title <标题> --objective <目标> [--prompt <首轮指令>]
      [--task <tasks/name>] [--batch <id> --batch-expected <N>]
      [--batch-mode wake_on_all_done|card_only] [--batch-timeout 30m]
      [--notify card_only|wake_parent] [--auto-continue true|false]
      [--max-turns 15] [--idempotency-key <key>]

  nbt thread wake <task_id|thread_id> [--prompt <指令>]
      [--notify card_only|wake_parent] [--batch <new_batch> --batch-expected <N>]
      [--idempotency-key <key>]

  nbt thread progress --step <进展> [--status <全局状态>] [--idempotency-key <key>]
  nbt thread report --status waiting_review|done|blocked --summary <结论>
      [--review-items <待拍板项>] [--idempotency-key <key>]

  nbt thread list [--status active|waiting_review|all] [--batch <id>]
  nbt thread status <task_id|thread_id>
  nbt thread cancel (<task_id|thread_id> | --batch <id>) [--reason <原因>]`);
}
