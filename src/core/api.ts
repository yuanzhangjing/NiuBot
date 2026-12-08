/**
 * IPC API Server — Unix socket server for CLI commands (send, send-file, cron).
 * Allows the CLI process to communicate with the running daemon.
 */

import http from "node:http";
import path from "node:path";
import { createLogger } from "../logger.js";
import {
  cleanupLocalIpcEndpoint,
  endpointFromAddress,
  prepareLocalIpcEndpoint,
  type LocalIpcEndpoint,
} from "../platform/ipc.js";
import type { GoalCommandResult, GoalFinishCommand } from "./goal.js";
import type { CollabTurnDecision } from "./collab-loop.js";
import type { ThreadTaskBatchMode, ThreadTaskCompletionNotify, ThreadTaskReportStatus } from "./thread-tasks.js";
import {
  parseScheduleAgentCommand,
  type ScheduleAgentCommand,
  type ScheduleAgentCommandResult,
} from "./schedule-command.js";

const log = createLogger("api");

export interface ApiHandler {
  /** Send text message to a chat */
  sendMessage(
    chatId: string,
    text: string,
    scheduleToken?: string,
    scope?: { scopeKey?: string; threadId?: string; threadTaskId?: string; replyToMsgId?: string },
  ): Promise<void>;
  /** Send card message to a chat */
  sendCard(
    chatId: string,
    header: string,
    content: string,
    scheduleToken?: string,
    scope?: { scopeKey?: string; threadId?: string; threadTaskId?: string; replyToMsgId?: string },
  ): Promise<void>;
  /** Send file to a chat */
  sendFile(
    chatId: string,
    filePath: string,
    scheduleToken?: string,
    scope?: { scopeKey?: string; threadId?: string; threadTaskId?: string; replyToMsgId?: string },
  ): Promise<void>;
  /** Resolve chat platform_id from short ID or platform ID */
  resolveChatPlatformId(chatIdOrShort: string): string | undefined;
  /** Get the default platform chat ID (from current session context) */
  getDefaultPlatformChatId(sessionId?: string): string | undefined;
  /** 主 Agent 调度写操作；由 Pipeline 使用当前回合身份鉴权。token 证明请求来自当前回合。 */
  executeScheduleCommand?(
    chatId: string,
    command: ScheduleAgentCommand,
    token?: string,
    scope?: { scopeKey?: string; threadId?: string; replyToMsgId?: string },
  ): Promise<ScheduleAgentCommandResult>;
  /** 主 Agent Goal finish 操作；由 Pipeline 校验 Goal 令牌与活动回合。 */
  executeGoalFinishCommand?(
    chatId: string,
    command: GoalFinishCommand,
    token?: string,
    scope?: { scopeKey?: string; threadId?: string; replyToMsgId?: string },
  ): Promise<GoalCommandResult>;
  /** 主 Agent Goal start 操作；由 Pipeline 校验活动回合。 */
  executeGoalStartCommand?(
    chatId: string,
    objective: string,
    token?: string,
    scope?: { scopeKey?: string; threadId?: string; replyToMsgId?: string },
  ): Promise<GoalCommandResult>;
  /** 主 Agent Goal progress 操作：中间轮静默记录进展。 */
  executeGoalProgressCommand?(
    chatId: string,
    content: string,
    status?: string,
    scope?: { scopeKey?: string; threadId?: string; replyToMsgId?: string },
  ): Promise<GoalCommandResult>;
  /** P2P thread subtask commands (mainline spawn/wake, child progress/report, cancel/list). */
  executeThreadSpawnCommand?(chatId: string, input: {
    title: string;
    objective: string;
    prompt?: string;
    workspaceTask?: string;
    batchId?: string;
    batchExpectedCount?: number;
    batchTitle?: string;
    batchMode?: ThreadTaskBatchMode;
    batchTimeoutMs?: number;
    completionNotify?: ThreadTaskCompletionNotify;
    autoContinue?: boolean;
    maxTurns?: number;
    idempotencyKey?: string;
  }, token?: string, scope?: { scopeKey?: string; threadId?: string; threadTaskId?: string }): Promise<{ output: string }>;
  executeThreadWakeCommand?(chatId: string, ref: string, options: {
    prompt?: string;
    autoContinue?: boolean;
    completionNotify?: ThreadTaskCompletionNotify;
    batchId?: string;
    batchExpectedCount?: number;
    batchMode?: ThreadTaskBatchMode;
    idempotencyKey?: string;
  }, token?: string, scope?: { scopeKey?: string; threadId?: string; threadTaskId?: string }): Promise<{ output: string }>;
  executeThreadProgressCommand?(chatId: string, step: string, status?: string, token?: string, scope?: {
    scopeKey?: string; threadId?: string; threadTaskId?: string; idempotencyKey?: string;
  }): Promise<{ output: string }>;
  executeThreadReportCommand?(chatId: string, status: ThreadTaskReportStatus, summary: string, reviewItems?: string, token?: string, scope?: {
    scopeKey?: string; threadId?: string; threadTaskId?: string; idempotencyKey?: string;
  }): Promise<{ output: string }>;
  executeThreadCancelCommand?(chatId: string, options: {
    ref?: string; batchId?: string; reason?: string; idempotencyKey?: string;
  }, token?: string, scope?: { scopeKey?: string; threadId?: string; threadTaskId?: string }): Promise<{ output: string }>;
  listThreadTasks?(chatId: string, options: { status?: "active" | "waiting_review" | "all"; batchId?: string }): { output: string };
  getThreadTaskStatus?(chatId: string, ref: string): { output: string };
  /** 重启唤醒：注入主会话任务（nbt restart --wake 完成后调用）。 */
  executeWakeCommand?(
    chatId: string,
    prompt: string,
    scope?: { scopeKey?: string; threadId?: string; replyToMsgId?: string },
  ): Promise<GoalCommandResult>;
  /** 当前协作 Agent 回合提交一次 handoff/finish 动作。 */
  executeCollabTurn?(
    chatId: string,
    decision: CollabTurnDecision,
    token?: string,
    scope?: { scopeKey?: string; threadId?: string; replyToMsgId?: string },
  ): Promise<{ output: string }>;
  getTimezone?(): string;
  setTimezone?(raw: string): string;
}

export class ApiServer {
  private server: http.Server | null = null;
  private endpoint: LocalIpcEndpoint;
  private handler: ApiHandler;

  constructor(endpoint: LocalIpcEndpoint | string, handler: ApiHandler) {
    this.endpoint = typeof endpoint === "string" ? endpointFromAddress(endpoint) : endpoint;
    this.handler = handler;
  }

  async start(): Promise<void> {
    await prepareLocalIpcEndpoint(this.endpoint);

    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        log.error("api request error", { error: String(err) });
        const status = Number((err as any)?.statusCode) || 500;
        res.writeHead(status);
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      });
    });

    return new Promise((resolve, reject) => {
      this.server!.listen(this.endpoint.address, () => {
        log.info("api server started", { endpoint: this.endpoint.address, kind: this.endpoint.kind });
        resolve();
      });
      this.server!.on("error", reject);
    });
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      try { cleanupLocalIpcEndpoint(this.endpoint); } catch { /* ignore */ }
      this.server = null;
      log.info("api server stopped");
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readBody(req);
    let data: any = {};
    try {
      if (body) data = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }

    const url = req.url ?? "";

    if (url === "/send" && req.method === "POST") {
      const chatId = data.chat_id;
      const text = data.text;
      const cardHeader = data.card_header;
      if (!chatId || !text) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing chat_id or text" }));
        return;
      }
      const platformChatId = this.handler.resolveChatPlatformId(chatId);
      if (!platformChatId) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Chat not found" }));
        return;
      }
      const scheduleToken = typeof data.schedule_token === "string" ? data.schedule_token : undefined;
      const scope = {
        scopeKey: typeof data.scope_key === "string" ? data.scope_key : undefined,
        threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
        threadTaskId: typeof data.thread_task_id === "string" ? data.thread_task_id : undefined,
        replyToMsgId: typeof data.reply_to_msg_id === "string" ? data.reply_to_msg_id : undefined,
      };
      if (cardHeader != null) {
        await this.handler.sendCard(platformChatId, String(cardHeader), text, scheduleToken, scope);
      } else {
        await this.handler.sendMessage(platformChatId, text, scheduleToken, scope);
      }
      res.writeHead(200);
      res.end(JSON.stringify({ status: "ok" }));
    } else if (url === "/send-file" && req.method === "POST") {
      const chatId = data.chat_id;
      const filePath = data.file_path;
      if (!chatId || !filePath) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing chat_id or file_path" }));
        return;
      }
      if (!path.isAbsolute(filePath)) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "file_path must be absolute" }));
        return;
      }
      const platformChatId = this.handler.resolveChatPlatformId(chatId);
      if (!platformChatId) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Chat not found" }));
        return;
      }
      const scheduleToken = typeof data.schedule_token === "string" ? data.schedule_token : undefined;
      await this.handler.sendFile(platformChatId, filePath, scheduleToken, {
        scopeKey: typeof data.scope_key === "string" ? data.scope_key : undefined,
        threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
        threadTaskId: typeof data.thread_task_id === "string" ? data.thread_task_id : undefined,
        replyToMsgId: typeof data.reply_to_msg_id === "string" ? data.reply_to_msg_id : undefined,
      });
      res.writeHead(200);
      res.end(JSON.stringify({ status: "ok" }));
    } else if (url === "/thread/spawn" && req.method === "POST") {
      await runThreadRoute(res, async () => {
        if (!this.handler.executeThreadSpawnCommand) {
          throw Object.assign(new Error("Thread spawn API unavailable"), { statusCode: 503 });
        }
        const chatId = data.chat_id;
        if (typeof chatId !== "string" || !data.title || !data.objective) {
          throw Object.assign(new Error("Missing chat_id/title/objective"), { statusCode: 400 });
        }
        return this.handler.executeThreadSpawnCommand(chatId, {
          title: String(data.title),
          objective: String(data.objective),
          prompt: typeof data.prompt === "string" ? data.prompt : undefined,
          workspaceTask: typeof data.workspace_task === "string" ? data.workspace_task : undefined,
          batchId: typeof data.batch_id === "string" ? data.batch_id : undefined,
          batchExpectedCount: data.batch_expected != null ? Number(data.batch_expected) : undefined,
          batchTitle: typeof data.batch_title === "string" ? data.batch_title : undefined,
          batchMode: data.batch_mode === "card_only" ? "card_only" : data.batch_mode === "wake_on_all_done" ? "wake_on_all_done" : undefined,
          batchTimeoutMs: data.batch_timeout_ms != null ? Number(data.batch_timeout_ms) : undefined,
          completionNotify: data.notify === "wake_parent" ? "wake_parent" : data.notify === "card_only" ? "card_only" : undefined,
          autoContinue: data.auto_continue !== false && data.auto_continue !== "false",
          maxTurns: data.max_turns != null ? Number(data.max_turns) : undefined,
          idempotencyKey: typeof data.idempotency_key === "string" ? data.idempotency_key : undefined,
        }, data.schedule_token, threadScope(data));
      });
    } else if (url === "/thread/wake" && req.method === "POST") {
      await runThreadRoute(res, async () => {
        if (!this.handler.executeThreadWakeCommand) {
          throw Object.assign(new Error("Thread wake API unavailable"), { statusCode: 503 });
        }
        const chatId = data.chat_id;
        const ref = data.ref;
        if (typeof chatId !== "string" || typeof ref !== "string" || !ref.trim()) {
          throw Object.assign(new Error("Missing chat_id/ref"), { statusCode: 400 });
        }
        return this.handler.executeThreadWakeCommand(chatId, ref.trim(), {
          prompt: typeof data.prompt === "string" ? data.prompt : undefined,
          autoContinue: data.auto_continue !== false && data.auto_continue !== "false",
          completionNotify: data.notify === "wake_parent" ? "wake_parent" : data.notify === "card_only" ? "card_only" : undefined,
          batchId: typeof data.batch_id === "string" ? data.batch_id : undefined,
          batchExpectedCount: data.batch_expected != null ? Number(data.batch_expected) : undefined,
          batchMode: data.batch_mode === "card_only" ? "card_only" : data.batch_mode === "wake_on_all_done" ? "wake_on_all_done" : undefined,
          idempotencyKey: typeof data.idempotency_key === "string" ? data.idempotency_key : undefined,
        }, data.schedule_token, threadScope(data));
      });
    } else if (url === "/thread/progress" && req.method === "POST") {
      await runThreadRoute(res, async () => {
        if (!this.handler.executeThreadProgressCommand) {
          throw Object.assign(new Error("Thread progress API unavailable"), { statusCode: 503 });
        }
        if (typeof data.chat_id !== "string" || typeof data.step !== "string" || !data.step.trim()) {
          throw Object.assign(new Error("Missing chat_id/step"), { statusCode: 400 });
        }
        return this.handler.executeThreadProgressCommand(
          data.chat_id,
          data.step,
          typeof data.status === "string" ? data.status : undefined,
          data.schedule_token,
          { ...threadScope(data), idempotencyKey: typeof data.idempotency_key === "string" ? data.idempotency_key : undefined },
        );
      });
    } else if (url === "/thread/report" && req.method === "POST") {
      await runThreadRoute(res, async () => {
        if (!this.handler.executeThreadReportCommand) {
          throw Object.assign(new Error("Thread report API unavailable"), { statusCode: 503 });
        }
        const status = data.status;
        if (typeof data.chat_id !== "string" || typeof status !== "string"
          || !["waiting_review", "done", "blocked"].includes(status)
          || typeof data.summary !== "string" || !data.summary.trim()) {
          throw Object.assign(new Error("Missing chat_id/status/summary"), { statusCode: 400 });
        }
        return this.handler.executeThreadReportCommand(
          data.chat_id,
          status as ThreadTaskReportStatus,
          data.summary,
          typeof data.review_items === "string" ? data.review_items : undefined,
          data.schedule_token,
          { ...threadScope(data), idempotencyKey: typeof data.idempotency_key === "string" ? data.idempotency_key : undefined },
        );
      });
    } else if (url === "/thread/cancel" && req.method === "POST") {
      await runThreadRoute(res, async () => {
        if (!this.handler.executeThreadCancelCommand) {
          throw Object.assign(new Error("Thread cancel API unavailable"), { statusCode: 503 });
        }
        if (typeof data.chat_id !== "string") {
          throw Object.assign(new Error("Missing chat_id"), { statusCode: 400 });
        }
        return this.handler.executeThreadCancelCommand(data.chat_id, {
          ref: typeof data.ref === "string" ? data.ref : undefined,
          batchId: typeof data.batch_id === "string" ? data.batch_id : undefined,
          reason: typeof data.reason === "string" ? data.reason : undefined,
          idempotencyKey: typeof data.idempotency_key === "string" ? data.idempotency_key : undefined,
        }, data.schedule_token, threadScope(data));
      });
    } else if (url === "/thread/list" && req.method === "POST") {
      await runThreadRoute(res, async () => {
        if (!this.handler.listThreadTasks) {
          throw Object.assign(new Error("Thread list API unavailable"), { statusCode: 503 });
        }
        if (typeof data.chat_id !== "string") {
          throw Object.assign(new Error("Missing chat_id"), { statusCode: 400 });
        }
        const status = data.status === "active" || data.status === "waiting_review" || data.status === "all"
          ? data.status
          : "active";
        return this.handler.listThreadTasks(data.chat_id, {
          status,
          batchId: typeof data.batch_id === "string" ? data.batch_id : undefined,
        });
      });
    } else if (url === "/thread/status" && req.method === "POST") {
      await runThreadRoute(res, async () => {
        if (!this.handler.getThreadTaskStatus) {
          throw Object.assign(new Error("Thread status API unavailable"), { statusCode: 503 });
        }
        if (typeof data.chat_id !== "string" || typeof data.ref !== "string") {
          throw Object.assign(new Error("Missing chat_id/ref"), { statusCode: 400 });
        }
        return this.handler.getThreadTaskStatus(data.chat_id, data.ref);
      });
    } else if (url === "/schedule" && req.method === "POST") {
      if (!this.handler.executeScheduleCommand) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Schedule command API unavailable" }));
        return;
      }
      const chatId = data.chat_id;
      if (typeof chatId !== "string") {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing chat_id or command" }));
        return;
      }
      let command: ScheduleAgentCommand;
      try {
        command = parseScheduleAgentCommand(data.command);
      } catch (error) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        return;
      }
      const result = await this.handler.executeScheduleCommand(chatId, command, data.schedule_token, {
        scopeKey: typeof data.scope_key === "string" ? data.scope_key : undefined,
        threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
        replyToMsgId: typeof data.reply_to_msg_id === "string" ? data.reply_to_msg_id : undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } else if (url === "/goal" && req.method === "POST") {
      if (!this.handler.executeGoalFinishCommand) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Goal command API unavailable" }));
        return;
      }
      const chatId = data.chat_id;
      const command = data.command;
      if (typeof chatId !== "string" || !command || typeof command !== "object" || typeof command.outcome !== "string") {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing chat_id or command" }));
        return;
      }
      const result = await this.handler.executeGoalFinishCommand(chatId, command as GoalFinishCommand, data.schedule_token, {
        scopeKey: typeof data.scope_key === "string" ? data.scope_key : undefined,
        threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
        replyToMsgId: typeof data.reply_to_msg_id === "string" ? data.reply_to_msg_id : undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } else if (url === "/goal/start" && req.method === "POST") {
      if (!this.handler.executeGoalStartCommand) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Goal start API unavailable" }));
        return;
      }
      const chatId = data.chat_id;
      const objective = data.objective;
      if (typeof chatId !== "string" || typeof objective !== "string" || !objective.trim()) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing chat_id or objective" }));
        return;
      }
      const result = await this.handler.executeGoalStartCommand(chatId, objective.trim(), data.schedule_token, {
        scopeKey: typeof data.scope_key === "string" ? data.scope_key : undefined,
        threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
        replyToMsgId: typeof data.reply_to_msg_id === "string" ? data.reply_to_msg_id : undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } else if (url === "/goal/progress" && req.method === "POST") {
      if (!this.handler.executeGoalProgressCommand) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Goal progress API unavailable" }));
        return;
      }
      const chatId = data.chat_id;
      const content = data.content;
      const status = data.status;
      if (typeof chatId !== "string" || typeof content !== "string" || !content.trim()) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing chat_id or content" }));
        return;
      }
      const result = await this.handler.executeGoalProgressCommand(
        chatId,
        content.trim(),
        typeof status === "string" ? status.trim() : undefined,
        {
          scopeKey: typeof data.scope_key === "string" ? data.scope_key : undefined,
          threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
          replyToMsgId: typeof data.reply_to_msg_id === "string" ? data.reply_to_msg_id : undefined,
        },
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } else if (url === "/wake" && req.method === "POST") {
      if (!this.handler.executeWakeCommand) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Wake API unavailable" }));
        return;
      }
      const chatId = data.chat_id;
      const prompt = data.prompt;
      if (typeof chatId !== "string" || typeof prompt !== "string" || !prompt.trim()) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing chat_id or prompt" }));
        return;
      }
      const result = await this.handler.executeWakeCommand(chatId, prompt.trim(), {
        scopeKey: typeof data.scope_key === "string" ? data.scope_key : undefined,
        threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
        replyToMsgId: typeof data.reply_to_msg_id === "string" ? data.reply_to_msg_id : undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } else if (url === "/collab/turn" && req.method === "POST") {
      if (!this.handler.executeCollabTurn) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Collab command API unavailable" }));
        return;
      }
      const chatId = data.chat_id;
      const decision = data.decision;
      if (typeof chatId !== "string" || !decision || typeof decision !== "object") {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing chat_id or decision" }));
        return;
      }
      if (decision.action !== "finish"
        && (decision.action !== "handoff" || typeof decision.to !== "string")) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Invalid collaboration decision" }));
        return;
      }
      const result = await this.handler.executeCollabTurn(
        chatId,
        decision as CollabTurnDecision,
        typeof data.collab_token === "string" ? data.collab_token : undefined,
        {
          scopeKey: typeof data.scope_key === "string" ? data.scope_key : undefined,
          threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
          replyToMsgId: typeof data.reply_to_msg_id === "string" ? data.reply_to_msg_id : undefined,
        },
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } else if (url === "/timezone" && req.method === "GET") {
      if (!this.handler.getTimezone) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Timezone API unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ timezone: this.handler.getTimezone() }));
    } else if (url === "/timezone" && req.method === "POST") {
      if (!this.handler.setTimezone) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Timezone API unavailable" }));
        return;
      }
      const raw = typeof data.timezone === "string" ? data.timezone : "";
      if (!raw.trim()) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing timezone" }));
        return;
      }
      try {
        const timezone = this.handler.setTimezone(raw);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timezone }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.writeHead(message.startsWith("未知时区") ? 400 : 500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: message }));
      }
    } else if (url === "/ping") {
      res.writeHead(200);
      res.end(JSON.stringify({ status: "ok" }));
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "Not found" }));
    }
  }
}

function threadScope(data: any): { scopeKey?: string; threadId?: string; threadTaskId?: string } {
  return {
    scopeKey: typeof data.scope_key === "string" ? data.scope_key : undefined,
    threadId: typeof data.thread_id === "string" ? data.thread_id : undefined,
    threadTaskId: typeof data.thread_task_id === "string" ? data.thread_task_id : undefined,
  };
}

async function runThreadRoute(
  res: http.ServerResponse,
  fn: () => Promise<{ output: string }> | { output: string },
): Promise<void> {
  try {
    const result = await fn();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  } catch (error) {
    const status = Number((error as any)?.statusCode) || 400;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}
