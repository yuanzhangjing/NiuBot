#!/usr/bin/env node

/**
 * NiuBot CLI — agent 调用的 memory/summary/messages/contacts/send/cron/task 操作工具。
 * 命令和权限逻辑保持与 IM 运行时一致。
 *
 * 环境变量：
 *   NIUBOT_HOME       — 配置/数据目录（必须设置）
 *   NIUBOT_DB_PATH    — 数据库路径
 *   NIUBOT_USER_ID    — 当前用户 ID
 *   NIUBOT_CHAT_ID    — 当前会话 ID
 *   NIUBOT_CHAT_TYPE  — 当前会话类型（p2p / group）
 *   NIUBOT_WORK_DIR   — 工作目录（用于 task 操作）
 *   NIUBOT_PLATFORM   — IM 平台标识（如 feishu）
 *   NIUBOT_BOT_ID     — Bot 平台 ID
 *   NIUBOT_IS_ADMIN   — 是否管理员（"true" 时生效）
 *   NIUBOT_BOT_PROFILE_PATH — Bot profile 路径（仅管理员 session 注入）
 */

import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import Database from "better-sqlite3";
import {
  addUserMemory,
  listUserMemory,
  getUserMemory,
  updateUserMemory,
  deleteUserMemory,
} from "./memory/user-memory.js";
import { getUserShortLabel, getChatShortLabel, initDatabase } from "./database/schema.js";
import { buildImportantContext, type SceneInfo } from "./memory/inject.js";
import { SYSTEM_RULES } from "./system-rules.js";
import { handleMessages } from "./cli/messages.js";
import { syncGroupChatFromConfig } from "./cli/group-sync.js";
import { handleContacts } from "./cli/contacts.js";
import { handleSend } from "./cli/send.js";
import { handleCron } from "./cli/cron.js";
import { handleSchedule } from "./cli/schedule.js";
import { handleTask } from "./cli/task.js";
import { handleSessions } from "./cli/session.js";
import { handleGoal } from "./cli/goal.js";
import { handleFeishu, handleFeishuRun } from "./cli/feishu.js";
import { handleTimezoneCli } from "./cli/timezone.js";
import { handleCollab } from "./cli/collab.js";
import { handleThread } from "./cli/thread.js";
import { parseArgs } from "./cli/args.js";
import { formatLocalDateTimeWithTZ } from "./tz.js";

// ─── Context ───────────────────────────────────────────────

// 当前用户和会话只取 Engine 注入的环境变量，不允许命令行参数覆盖。
const cliArgs = process.argv.slice(2);
const requestedCommand = cliArgs[0];
const sessionCommands = new Set([
  "user-memory",
  "messages",
  "sessions",
  "contacts",
  "send",
  "cron",
  "schedule",
  "task",
  "whoami",
  "feishu",
  "feishu-creds",
  "timezone",
  "tz",
  "restart",
  "goal",
  "collab",
  "thread",
]);
const publicCommands = new Set([
  undefined,
  "",
  "--help",
  "-h",
  "help",
  "system-rules",
]);

const NIUBOT_HOME = process.env["NIUBOT_HOME"];
if (!NIUBOT_HOME && !publicCommands.has(requestedCommand)) {
  console.error("nbt is for NiuBot agent sessions. Use niubot for user commands.");
  console.error("Error: NIUBOT_HOME is not set.");
  process.exit(1);
}
if (NIUBOT_HOME) {
  dotenv.config({ path: path.join(NIUBOT_HOME, ".env"), quiet: true, override: true });
}
const globalFlags = extractGlobalFlags(cliArgs);
const IS_AGENT_SESSION = process.env["NIUBOT_AGENT_SESSION"] === "1";
if (!IS_AGENT_SESSION && sessionCommands.has(requestedCommand)) {
  console.error("nbt is for NiuBot agent sessions. Use niubot for user commands.");
  console.error("Error: NIUBOT_AGENT_SESSION is not set.");
  process.exit(1);
}
const DB_PATH = globalFlags["db-path"]
  ?? process.env["NIUBOT_DB_PATH"]
  ?? (NIUBOT_HOME ? path.join(NIUBOT_HOME, "niubot.db") : "");
const USER_ID = process.env["NIUBOT_USER_ID"];
const CHAT_ID = process.env["NIUBOT_CHAT_ID"];
const CHAT_TYPE = (process.env["NIUBOT_CHAT_TYPE"] ?? "p2p") as "p2p" | "group";
const WORK_DIR = process.env["NIUBOT_WORK_DIR"] ?? ".";
const PLATFORM = process.env["NIUBOT_PLATFORM"];
const BOT_ID = process.env["NIUBOT_BOT_ID"];
const IS_ADMIN = process.env["NIUBOT_IS_ADMIN"] === "true";
const BOT_PROFILE_PATH = process.env["NIUBOT_BOT_PROFILE_PATH"];
const BOT_NAME = process.env["NIUBOT_BOT_NAME"]
  ?? (BOT_PROFILE_PATH ? path.basename(path.dirname(BOT_PROFILE_PATH)) : undefined);

/** 提取全局 flags 并从 argv 中移除 */
function extractGlobalFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  const globalKeys = new Set(["db-path"]);
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (globalKeys.has(key) && i + 1 < args.length && !args[i + 1]!.startsWith("--")) {
        flags[key] = args[i + 1]!;
        args.splice(i, 2);
        continue;
      }
    }
    i++;
  }
  return flags;
}

function requireUserId(): string {
  if (!USER_ID) { console.error("Error: NIUBOT_USER_ID not set"); process.exit(1); }
  return USER_ID;
}

function openDb(): Database.Database {
  try {
    // 走 initDatabase：跑 schema 迁移，避免新 CLI 在旧库（未升级列）上直接报 no such column
    return initDatabase(DB_PATH);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const code = typeof error === "object" && error !== null && "code" in error
      ? ` (${String((error as { code?: unknown }).code)})`
      : "";
    console.error(`Error: cannot open database at ${DB_PATH}${code}: ${detail}`);
    process.exit(1);
  }
}

// ─── Main ──────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = cliArgs;
  const command = args[0];

  switch (command) {
    case "user-memory":
      handleUserMemory(args.slice(1));
      break;
    case "messages":
      await handleMessages(openDb(), args.slice(1), CHAT_ID, CHAT_TYPE, parseArgs, (db, chatId, threadId) =>
        syncGroupChatFromConfig(db, chatId, {
          botName: BOT_NAME,
          botProfilePath: BOT_PROFILE_PATH,
          dbPath: DB_PATH,
          platformBotId: BOT_ID,
        }, threadId),
      );
      break;
    case "sessions":
      await handleSessions(openDb(), args.slice(1), CHAT_ID, CHAT_TYPE, NIUBOT_HOME!, BOT_NAME, parseArgs);
      break;
    case "contacts":
      handleContacts(openDb(), args.slice(1), CHAT_ID, CHAT_TYPE, parseArgs);
      break;
    case "send":
      handleSend(args.slice(1), CHAT_ID, parseArgs);
      break;
    case "cron":
      await handleCron(
        ["list", "ls"].includes(args[1] ?? "") ? openDb() : undefined,
        args.slice(1), CHAT_ID, CHAT_TYPE, USER_ID, parseArgs,
      );
      break;
    case "schedule":
      await handleSchedule(
        ["list", "ls"].includes(args[1] ?? "") ? openDb() : undefined,
        args.slice(1), CHAT_ID, CHAT_TYPE, USER_ID, parseArgs,
      );
      break;
    case "task":
      handleTask(args.slice(1), WORK_DIR, CHAT_ID, CHAT_TYPE, USER_ID, parseArgs);
      break;
    case "goal":
      await handleGoal(args.slice(1));
      break;
    case "collab":
      await handleCollab(args.slice(1));
      break;
    case "thread":
      await handleThread(args.slice(1));
      break;
    case "restart":
      await handleRestart(args.slice(1));
      break;
    case "system-rules":
      handleSystemRules(args.slice(1));
      break;
    case "whoami":
      handleWhoami();
      break;
    case "feishu":
      await handleFeishuRun(args.slice(1), {
        botName: BOT_NAME,
        botProfilePath: BOT_PROFILE_PATH,
        dbPath: DB_PATH,
      });
      break;
    case "feishu-creds":
      handleFeishu(args.slice(1), {
        botName: BOT_NAME,
        botProfilePath: BOT_PROFILE_PATH,
        dbPath: DB_PATH,
        platformBotId: BOT_ID,
      });
      break;
    case "timezone":
    case "tz":
      await handleTimezoneCli(args.slice(1), IS_ADMIN);
      break;
    default:
      printUsage();
      break;
  }
}

function handleSystemRules(args: string[]): void {
  if (args[0] === "--help" || args[0] === "help") {
    console.log(`Show NiuBot Engine system rules injected into agent context.
Use when context is lost after compaction or when checking current engine-owned rules.`);
    return;
  }
  console.log(SYSTEM_RULES);
}

// ─── restart ───────────────────────────────────────────────

/** 重启引擎（受控入口）。通知目标自动带当前会话（NIUBOT_CHAT_ID），Agent 无需碰 restart.sh。 */
async function handleRestart(args: string[]): Promise<void> {
  if (args[0] === "--help" || args[0] === "help") {
    console.log(`Restart the NiuBot Engine through the safe restart pipeline.
Notification is sent back to the current chat automatically.

Usage: nbt restart [--update <version>] [--wake [<提示>]]
  --wake [<提示>]：重启完成后向主会话注入任务（触发 Agent 在原上下文干活）；
                   提示可选，不带提示时默认「重启完成，请简要汇报状态并继续之前的工作」。
                   重启后始终唤醒（无 --no-wake 选项），确保重启结果能被确认。`);
    return;
  }
  if (!NIUBOT_HOME) {
    console.error("Error: NIUBOT_HOME is not set.");
    process.exit(1);
  }
  // --update 与 --wake 均为位置无关（indexOf 解析，顺序任意）
  const updateIndex = args.indexOf("--update");
  const updateValue = updateIndex >= 0 ? args[updateIndex + 1] : undefined;
  if (updateIndex >= 0 && (!updateValue || updateValue.startsWith("--"))) {
    console.error("Error: --update 需要版本号（如 nbt restart --update 1.2.3）");
    process.exit(1);
  }
  const updateVersion = updateIndex >= 0 ? updateValue : undefined;
  // 唤醒默认开启（重启后需要确认结果）：--wake [<提示>] 显式指定提示语；
  // 不传则默认提示语唤醒。不支持 --no-wake（重启后必须唤醒，避免结果无法确认）。
  const DEFAULT_WAKE_PROMPT = "重启完成，请简要汇报状态并继续之前的工作";
  const wakeIndex = args.indexOf("--wake");
  const wakeArgs: string[] = [];
  if (wakeIndex >= 0) {
    for (const arg of args.slice(wakeIndex + 1)) {
      if (arg.startsWith("--")) break;
      wakeArgs.push(arg);
    }
  }
  const wakePrompt = wakeArgs.length > 0 ? wakeArgs.join(" ") : DEFAULT_WAKE_PROMPT;
  const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // sourceDirectory 与 restart-compat 一致：env 显式指定优先，否则回退 runtimeRoot。
  // 源码开发版路径由 worker 内部 resolveRestartSourceDirectory 从 config.yaml 解析。
  const sourceDirectory = process.env["NIUBOT_SOURCE_DIR"] ?? runtimeRoot;
  const { launchRestartWorker, resolveRestartNotifyScope } = await import("./restart-launcher.js");
  try {
    const worker = launchRestartWorker({
      niubotHome: NIUBOT_HOME,
      botName: BOT_NAME ?? "NiuBot",
      runtimeRoot,
      sourceDirectory,
      environment: process.env["NIUBOT_ENV"] ?? "",
      restartMode: process.env["NIUBOT_LEGACY_SOURCE_MIGRATION"] === "1" ? "source" : undefined,
      notifyChatId: CHAT_ID,
      ...resolveRestartNotifyScope(process.env),
      updateVersion,
      wakePrompt,
    });
    console.log(`重启已启动（worker PID ${worker.pid}）`);
    console.log(`通知将发送到当前会话；日志：${worker.logFile}`);
  } catch (err) {
    console.error(`重启启动失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

// ─── user-memory ───────────────────────────────────────────

function handleUserMemory(args: string[]): void {
  const sub = args[0];
  const rest = args.slice(1);
  const db = openDb();
  const userId = requireUserId();

  switch (sub) {
    case "add":
      userMemoryAdd(db, userId, rest);
      break;
    case "list":
    case "ls":
      userMemoryList(db, userId, rest);
      break;
    case "get":
      userMemoryGet(db, userId, rest);
      break;
    case "update":
      userMemoryUpdate(db, userId, rest);
      break;
    case "del":
    case "delete":
    case "rm":
      userMemoryDel(db, userId, rest);
      break;
    case "--help":
    case "help":
      printUserMemoryHelp();
      break;
    default:
      console.log("Usage: nbt user-memory <add|list|get|update|del>");
      console.log("       nbt user-memory --help");
      break;
  }
  db.close();
}

function userMemoryAdd(db: Database.Database, userId: string, args: string[]): void {
  const { flags } = parseArgs(args);
  const summary = flags["summary"] ?? flags["s"];
  if (!summary) {
    console.error("Usage: nbt user-memory add --summary \"...\" [--detail \"...\"] [--visibility private|public]");
    process.exit(1);
  }
  const detail = flags["detail"] ?? flags["d"] ?? "";
  const visibility = (flags["visibility"] ?? flags["v"] ?? "private") as "private" | "public";
  if (visibility !== "private" && visibility !== "public") {
    console.error("Error: visibility must be 'private' or 'public'");
    process.exit(1);
  }
  const sourceChat = CHAT_ID ?? undefined;

  try {
    const id = addUserMemory(db, userId, summary, detail, visibility, sourceChat);
    console.log(`Added memory #${id}`);
  } catch (err: any) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

function userMemoryList(db: Database.Database, userId: string, args: string[]): void {
  const { flags } = parseArgs(args);
  const targetUserId = flags["user-id"];

  let memories;
  if (targetUserId && targetUserId !== userId) {
    if (CHAT_TYPE === "p2p") {
      console.error("Error: cannot view other user's memories in private chat");
      process.exit(1);
    }
    memories = listUserMemory(db, targetUserId, "public");
  } else {
    memories = listUserMemory(db, userId);
  }

  if (memories.length === 0) {
    console.log("No memories.");
  } else {
    for (const m of memories) {
      console.log(`  #${m.id}  ${m.summary}`);
    }
  }
}

function userMemoryGet(db: Database.Database, userId: string, args: string[]): void {
  const { positional } = parseArgs(args);
  const id = Number(positional[0]);
  if (!id) { console.error("Usage: nbt user-memory get <id>"); process.exit(1); }

  const m = getUserMemory(db, id);
  if (!m) { console.error(`Memory #${id} not found`); process.exit(1); }

  if (m.userId !== userId) {
    if (CHAT_TYPE === "p2p") {
      console.error("Error: cannot view other user's memories in private chat");
      process.exit(1);
    }
    if (m.visibility !== "public") {
      console.error(`Memory #${id} not found`);
      process.exit(1);
    }
  }

  console.log(`Memory #${m.id}`);
  console.log(`Summary:    ${m.summary}`);
  if (m.detail) console.log(`Detail:     ${m.detail}`);
  console.log(`Visibility: ${m.visibility}`);
  console.log(`Created:    ${formatLocalDateTimeWithTZ(m.createdAt)}`);
  console.log(`Updated:    ${formatLocalDateTimeWithTZ(m.updatedAt)}`);
}

function userMemoryUpdate(db: Database.Database, userId: string, args: string[]): void {
  const { positional, flags } = parseArgs(args);
  const id = Number(positional[0]);
  if (!id) {
    console.error("Usage: nbt user-memory update <id> [--summary \"...\"] [--detail \"...\"] [--visibility private|public]");
    process.exit(1);
  }

  const m = getUserMemory(db, id);
  if (!m) { console.error(`Memory #${id} not found`); process.exit(1); }
  if (m.userId !== userId) { console.error("Error: can only update your own memories"); process.exit(1); }

  const updates: { summary?: string; detail?: string; visibility?: "private" | "public" } = {};
  const newSummary = flags["summary"] ?? flags["s"];
  if (newSummary !== undefined) updates.summary = newSummary;
  const newDetail = flags["detail"] ?? flags["d"];
  if (newDetail !== undefined) updates.detail = newDetail;
  const vis = flags["visibility"] ?? flags["v"];
  if (vis) {
    if (vis !== "private" && vis !== "public") {
      console.error("Error: visibility must be 'private' or 'public'");
      process.exit(1);
    }
    updates.visibility = vis as "private" | "public";
  }

  if (Object.keys(updates).length === 0) {
    console.error("Nothing to update. Provide --summary, --detail, or --visibility.");
    process.exit(1);
  }

  updateUserMemory(db, id, updates);
  console.log(`Updated memory #${id}`);
}

function userMemoryDel(db: Database.Database, userId: string, args: string[]): void {
  const { positional } = parseArgs(args);
  const id = Number(positional[0]);
  if (!id) { console.error("Usage: nbt user-memory del <id>"); process.exit(1); }

  const m = getUserMemory(db, id);
  if (!m) { console.error(`Memory #${id} not found`); process.exit(1); }
  if (m.userId !== userId) { console.error("Error: can only delete your own memories"); process.exit(1); }

  deleteUserMemory(db, id);
  console.log(`Deleted memory #${id}`);
}

function printUserMemoryHelp(): void {
  console.log(`Manage user memories (preferences, background, experiences).
Max 20 entries per user. Task/project content belongs in "task", not here.

Commands:
  add     --summary <text> [--detail <text>] [--visibility private|public]
  list    [--user-id <id>]       Filter by user (own if omitted)
  get     <id>                   Show full detail
  update  <id> [--summary <text>] [--detail <text>] [--visibility private|public]
  del     <id>

Visibility: private (default, p2p only) | public (also visible in groups)

Examples:
  nbt user-memory add --summary "Prefers dark mode" --detail "Asks for it on every project"
  nbt user-memory list --user-id U3`);
}

// ─── whoami ───────────────────────────────────────────────

function handleWhoami(): void {
  const args = cliArgs.slice(1);
  if (args[0] === "--help" || args[0] === "help") {
    console.log(`Show current session context: bot identity, chat info, user info, memories.
Use when context is lost or uncertain.`);
    return;
  }
  const db = openDb();
  const botName = "Bot";

  // 构建 bot label
  let botLabel: string | undefined;
  if (BOT_ID) {
    const row = db.prepare(
      "SELECT id FROM users WHERE platform_id = ? OR id = ?",
    ).get(BOT_ID, BOT_ID) as { id: string } | undefined;
    if (row) {
      botLabel = getUserShortLabel(db, row.id);
    }
  }

  // 构建 chat label
  const chatLabel = CHAT_ID ? getChatShortLabel(db, CHAT_ID) : undefined;

  // 构建 user name
  let userName: string | undefined;
  if (USER_ID) {
    const row = db.prepare("SELECT name FROM users WHERE id = ?").get(USER_ID) as { name: string | null } | undefined;
    userName = row?.name ?? undefined;
  }

  const isGroup = CHAT_TYPE === "group";
  const scene: SceneInfo = {
    botName: botLabel ?? botName,
    botLabel,
    platform: PLATFORM,
    userName,
    userId: isGroup ? undefined : (USER_ID ?? "unknown"),
    chatId: CHAT_ID ?? "unknown",
    chatType: CHAT_TYPE as "p2p" | "group",
    chatLabel,
    isAdmin: IS_ADMIN,
    botProfilePath: BOT_PROFILE_PATH,
  };

  const output = buildImportantContext(db, scene);
  console.log(output);

  db.close();
}

// ─── Usage ─────────────────────────────────────────────────

function printUsage(): void {
  console.log(`NiuBot Tool (nbt)

Usage: nbt <command> <subcommand> [options]

Commands:
  user-memory   add|list|get|update|del     Manage user memories
  messages      list|search|get             Query message history
  sessions      list|search|get             Query archived sessions
  contacts      list-users|list-chats|get-user|get-chat|set-name
               Manage users and chats directory
  send          --text|--card|--file        Send text, card, or file
  cron          add|list|del                Manage scheduled tasks
  schedule      create|list|cancel          Manage Loop and Cron schedules
  task          create|list|update|delete   Manage task projects
  restart                                   Restart the Engine (safe pipeline, notifies current chat)
  goal          start|progress|finish       Manage the current Goal (token-protected)
  collab        turn                       Submit the current multi-Bot turn action
  thread        spawn|wake|progress|report|cancel|list|status  Manage P2P thread subtasks
  system-rules                             Show NiuBot Engine system rules
  whoami                                    Show current scene info
  feishu        <args...>                   Run the official lark-cli as the current Bot (identity handled automatically)
  feishu-creds                              Show this Bot's Feishu appId/appSecret
  timezone      get|set|reset               Agent: apply display timezone

Use "nbt <command> --help" for detailed syntax.

Global flags:
  --db-path <path>   Override NIUBOT_DB_PATH`);
}

main().catch((err) => {
  console.error(`Fatal: ${err}`);
  process.exit(1);
});
