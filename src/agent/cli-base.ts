/**
 * CLI Agent 基类：封装"起子进程、传 prompt、解析输出"的通用逻辑。
 * 新增 CLI agent 只需继承并实现抽象方法。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { AgentSessionNotStartedError, ERROR_DISPLAY_MAX_LEN, type AgentBackend, type AgentSession, type AgentResponse, type SessionConfig, type AgentSessionActivity, type ExecHooks, type SessionTranscript } from "./types.js";
import { createEngineHandle, nativeSessionId } from "./session-id.js";
import { NIUBOT_HOME } from "../config.js";
import { createLogger } from "../logger.js";
import { prependNiubotBinToPath } from "../platform/cli-runtime.js";
import { createInterface } from "node:readline";
import { dumpAgentStdout, type AgentStdoutDumpReason } from "./agent-stdout-log.js";
import { buildExecutableInvocation, resolveExecutable } from "../platform/executable.js";
import { shouldDetachChildProcessForTree, terminateSpawnedProcessTree } from "../platform/process.js";
import { resolveSessionBotEndpoint } from "../platform/ipc.js";
import { runCommand } from "../platform/command.js";
import { resolveBackendProbeTimeoutMs } from "../lifecycle-timeouts.js";
import { TZ } from "../tz.js";

/** 子类 session 的基础字段 */
export interface BaseCliSession {
  workingDirectory: string;
  model?: string;
  /** 推理强度（low/medium/high/xhigh/max），backend 支持时透传给 CLI */
  reasoningEffort?: string;
  importantContext?: string;
  /** NativeSessionId：backend 原生 id，用于 --resume。禁止放 EngineHandle。 */
  agentSessionId?: string;
  extraEnv: Record<string, string>;
  cumulativeBytes: number;
  /** 累计 compact 次数 */
  compactCount: number;
  /** JSONL 文件上次扫描的字节偏移（用于增量扫描） */
  jsonlOffset: number;
}

/** 子类解析输出后返回的结构 */
export interface ParsedOutput {
  text: string;
  /** 是否收到 backend 原生的正式终态事件；进程退出不等于回合完成。 */
  turnCompleted: boolean;
  /** 回合异常结束时用于诊断的最后一段 assistant 文本。 */
  lastMessage?: string;
  /** backend 给出的未完成原因，如缺少 agent_end / turn.completed。 */
  incompleteReason?: string;
  /** NativeSessionId：backend 真正开场后的 id */
  agentSessionId?: string;
  /** 本次调用的上下文 token 总数 */
  contextTokens?: number;
  /** 模型上下文窗口大小 */
  contextWindow?: number;
  /** 本次调用使用的模型 */
  model?: string;
  /** 累计 compact 次数 */
  compactCount?: number;
  /** 本轮新增 compact 次数（当后端无法从原生文件回溯历史 compact 次数时使用） */
  compactDelta?: number;
  /** 后端提取到的原始错误信息 */
  error?: string;
  /** 后端明确表示本轮失败，但没有可用错误信息时由基类生成兜底文案 */
  failed?: boolean;
}

/** 回收遗留进程：先给自然退出窗口，再 SIGTERM，最后 SIGKILL */
const LEFTOVER_GRACE_MS = 1_000;
const LEFTOVER_SIGTERM_WAIT_MS = 2_000;
const LEFTOVER_SIGKILL_WAIT_MS = 2_000;

export abstract class CliAgentBackend<S extends BaseCliSession = BaseCliSession> implements AgentBackend {
  protected sessions = new Map<string, S>();
  private activeProcesses = new Map<string, ChildProcess>();
  /** 按 NativeSessionId 索引的活进程：EngineHandle 每轮都换，遗留进程只能靠原生 id 找到 */
  private nativeProcesses = new Map<string, ChildProcess>();
  private cancelledSessions = new Set<string>();
  /** 每个 session 的活动状态（watchdog 用） */
  private activityMap = new Map<string, AgentSessionActivity>();
  protected log;

  constructor(protected name: string) {
    this.log = createLogger(name);
  }

  /** CLI 无持久 system 能力时，由 pipeline 把 stable 前缀进首条 user */
  needsStableUserPrefix(): boolean {
    return true;
  }

  /** compact 后是否注入恢复提醒；Cursor 由 workspace rules 承载 */
  needsCompactRecoveryReminder(): boolean {
    return true;
  }

  /** 获取指定 session 的活动状态（供 watchdog / /list 读取） */
  getActivity(sessionId: string): AgentSessionActivity | undefined {
    const a = this.activityMap.get(sessionId);
    if (a?.status === "running") {
      try {
        this.refreshActivity(sessionId, a);
      } catch (err) {
        this.log.warn("refreshActivity failed", { sessionId, error: String(err) });
      }
    }
    return a;
  }

  /** 子类可 override，在 getActivity 返回前刷新 recentLines 等字段 */
  protected refreshActivity(_sessionId: string, _activity: AgentSessionActivity): void {}

  /** 子类可 override，隐藏命令参数中的消息、系统提示词等敏感内容。 */
  protected argsForLog(args: string[]): string[] {
    return args;
  }

  /** 获取所有活动状态（供 watchdog 遍历） */
  getAllActivities(): ReadonlyMap<string, AgentSessionActivity> {
    return this.activityMap;
  }

  // ── 子类必须实现（4 个） ────────────────────────────────────

  /** CLI 命令名（如 "claude"、"codex"） */
  abstract command(): string;

  /** 首次创建 session 时，构造 agent 特有的 session 字段 */
  abstract buildSession(config: SessionConfig): S;

  /**
   * 构造 CLI 调用：参数 + stdin 内容。
   * - 返回 stdin: 将其写入子进程 stdin
   * - 不返回 stdin: 不写 stdin（子进程 stdin 直接关闭）
   */
  abstract buildInput(session: S, message: string): { args: string[]; stdin?: string };

  /** 解析 CLI 输出 → 结构化结果（可访问 session 获取额外信息） */
  abstract parseOutput(stdout: string, session: S): ParsedOutput;

  /** 读取 backend 原生 session 记录。子类必须在接入归档前实现。 */
  protected async loadSessionTranscript(_session: S): Promise<SessionTranscript> {
    throw new Error(`${this.name} backend does not support session transcript export`);
  }

  /** 探测模型名是否可用：用 CLI 发送最小请求，检查 parseOutput 是否报错 */
  async validateModel(modelName: string): Promise<{ valid: boolean; error?: string }> {
    const session = this.buildProbeSession(modelName);
    const { args, stdin } = this.buildInput(session, "ok");
    try {
      const stdout = await this.exec(this.command(), args, { stdin });
      const parsed = this.parseOutput(stdout, session);
      const parsedError = this.getParsedError(parsed);
      if (parsedError) return { valid: false, error: parsedError };
      return { valid: true };
    } catch (err: any) {
      if (this.isProbeError(err)) return { valid: false, error: "模型不存在或无权限" };
      // 有些 backend 非零退出但错误信息在 stdout 里，用 parseOutput 再试一次
      if (typeof err.stdout === "string") {
        try {
          const parsed = this.parseOutput(err.stdout, session);
          const parsedError = this.getParsedError(parsed);
          if (parsedError) return { valid: false, error: parsedError };
        } catch { /* ignore */ }
      }
      return { valid: true };
    }
  }

  /** 构造 probe 用的最小 session（不注册到 sessions Map，不走 activity） */
  protected buildProbeSession(modelName: string): S {
    return this.buildSession({ workingDirectory: process.cwd(), model: modelName });
  }

  /** 判断 exec 抛出的错误是否表示模型不存在（默认否，子类可 override） */
  protected isProbeError(_err: any): boolean {
    return false;
  }

  /** CLI 瞬时失败时额外重试次数；默认不重试。 */
  protected transientRetryLimit(): number {
    return 0;
  }

  /** 是否为可自动 resume 再试的瞬时 CLI 错误（网络断流等）。 */
  protected isTransientCliError(_err: unknown): boolean {
    return false;
  }

  /** 子进程非零退出时，尽量把 stdout 里的 backend 错误提成用户可见原因。 */
  private promoteExecError(
    agentSession: AgentSession,
    err: unknown,
    onParsed?: (parsed: ParsedOutput) => void,
  ): unknown {
    if (!err || typeof err !== "object") return err;
    const stdout = "stdout" in err && typeof err.stdout === "string" ? err.stdout : undefined;
    if (!stdout) return err;
    const session = this.sessions.get(agentSession.id);
    if (!session) return err;
    const message = err instanceof Error ? err.message : "";
    if (message && !message.startsWith("Command failed:")) return err;
    try {
      const parsed = this.parseOutput(stdout, session);
      onParsed?.(parsed);
      session.agentSessionId = nativeSessionId(parsed.agentSessionId ?? session.agentSessionId, agentSession.id);
      this.aliasActiveProcessToNative(agentSession.id);
      const parsedError = this.getParsedError(parsed);
      if (!parsedError && parsed.turnCompleted) return err;
      const next = parsed.turnCompleted && parsedError
        ? Object.assign(new Error(parsedError), { stdout })
        : this.buildIncompleteTurnError(parsed, stdout);
      if ("stderr" in err) (next as { stderr?: unknown }).stderr = err.stderr;
      if ("code" in err) (next as { code?: unknown }).code = err.code;
      return next;
    } catch {
      return err;
    }
  }

  // ── 可选 override ───────────────────────────────────────────

  /** 检查 CLI 工具是否可用（start 时调用）。默认执行 command() --version */
  async checkAvailable(): Promise<void> {
    try {
      await runCommand(this.command(), ["--version"], { timeoutMs: resolveBackendProbeTimeoutMs() });
      this.log.info(`${this.command()} CLI found`);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`${this.command()} CLI is not usable: ${detail}`, { cause: err });
    }
  }

  /** 每次执行子进程时需要额外设置的环境变量 */
  protected agentEnv(): Record<string, string> {
    return {};
  }

  /** watchdog 调用：返回 session 文件的最新 mtime（毫秒时间戳），null 表示不支持或文件不存在 */
  protected probeSessionFileMtime?(_session: S): number | null;

  /** watchdog 调用：从 session 文件尾部读取最后一行（用于无 stdout 流的 backend） */
  protected probeSessionLastLine?(_session: S): string | null;

  /** 子类提供 exec hooks（onLine / isComplete / onStatus） */
  protected getExecHooks?(_session: S): ExecHooks;

  // ── 通用实现 ─────────────────────────────────────────────

  async start(): Promise<void> {
    await this.checkAvailable();
  }

  async stop(): Promise<void> {
    this.sessions.clear();
    this.log.info("backend stopped");
  }

  async createSession(config: SessionConfig): Promise<AgentSession> {
    const handle = createEngineHandle(this.name);
    const nativeId = nativeSessionId(config.agentSessionId);
    const session = this.buildSession({ ...config, agentSessionId: nativeId });
    session.agentSessionId = nativeId;
    this.sessions.set(handle, session);
    this.log.info("session created", { engineHandle: handle, nativeSessionId: nativeId ?? null });
    return { id: handle };
  }

  /** CLI session 可通过 nbt collab turn 提交结构化协作动作。 */
  supportsCollabTurns(): boolean {
    return true;
  }

  refreshSessionEnv(session: AgentSession, env: { threadId?: string; threadTaskId?: string; replyToMsgId?: string; collabTurnToken?: string }): void {
    const current = this.sessions.get(session.id);
    if (!current) return;
    current.extraEnv = {
      ...current.extraEnv,
      NIUBOT_THREAD_ID: env.threadId ?? "",
      NIUBOT_THREAD_TASK_ID: env.threadTaskId ?? "",
      NIUBOT_WAKE_REPLY_TO: env.threadId && env.replyToMsgId ? env.replyToMsgId : "",
      NIUBOT_COLLAB_TOKEN: env.collabTurnToken ?? "",
    };
  }

  async sendMessage(agentSession: AgentSession, message: string): Promise<AgentResponse> {
    return this.sendMessageAttempt(agentSession, message, 0, 0);
  }

  private async sendMessageAttempt(
    agentSession: AgentSession,
    message: string,
    attempt: number,
    accumulatedCompactDelta: number,
  ): Promise<AgentResponse> {
    const s = this.sessions.get(agentSession.id);
    if (!s) throw new Error(`Session not found: ${agentSession.id}`);

    const { args, stdin } = this.buildInput(s, message);
    const mode = s.agentSessionId ? "resume" : "new";

    this.log.info("sending prompt", {
      engineHandle: agentSession.id,
      mode,
      nativeSessionId: s.agentSessionId ?? null,
      textLength: message.length,
      attempt,
      stdinDefined: stdin !== undefined,
      stdinLength: stdin?.length ?? 0,
    });

    // 初始化 activity（清空上一轮状态）
    const now = Date.now();
    this.activityMap.set(agentSession.id, {
      status: "running",
      startedAt: now,
      lastActiveAt: now,
      completionDetected: false,
      compacting: false,
      recentLines: [],
      notifyCount: 0,
    });

    // 获取子类提供的 hooks
    const hooks = this.getExecHooks?.(s);
    let attemptCompactDelta = 0;

    try {
      const stdout = await this.exec(this.command(), args, {
        cwd: s.workingDirectory,
        env: { ...s.extraEnv, ...this.agentEnv() },
        stdin,
      }, agentSession.id, hooks);

      // 更新 activity 状态
      const activity = this.activityMap.get(agentSession.id);

      // 进程可能收到 SIGTERM 后仍以 code 0 退出，检查 cancel 标记
      if (this.cancelledSessions.delete(agentSession.id)) {
        if (activity) activity.status = "cancelled";
        this.log.info("prompt cancelled (process exited gracefully)", { sessionId: agentSession.id });
        return { text: "", cancelled: true };
      }

      if (activity) activity.status = "finished";
      s.cumulativeBytes += stdout.length;

      const parsed = this.parseOutput(stdout, s);
      attemptCompactDelta = parsed.compactDelta ?? 0;
      s.agentSessionId = nativeSessionId(parsed.agentSessionId ?? s.agentSessionId, agentSession.id);
      // 有些 backend 直到回合结束才给出 native id；此时进程可能还活着，补登索引
      this.aliasActiveProcessToNative(agentSession.id);

      if (!parsed.turnCompleted) {
        throw this.buildIncompleteTurnError(parsed, stdout);
      }

      const parsedError = this.getParsedError(parsed);
      if (parsedError) {
        const err: Error & { stdout?: string } = new Error(parsedError);
        err.stdout = stdout;
        throw err;
      }

      const totalCompactDelta = accumulatedCompactDelta + attemptCompactDelta;
      const compactDelta = totalCompactDelta > 0 ? totalCompactDelta : undefined;
      const resolvedCompactCount = parsed.compactCount
        ?? (compactDelta ? undefined : (s.compactCount || undefined));
      this.log.info("prompt completed", {
        sessionId: agentSession.id,
        responseLength: parsed.text.length,
        model: parsed.model ?? null,
        contextTokens: parsed.contextTokens ?? null,
        compactCount: resolvedCompactCount ?? 0,
        compactDelta: compactDelta ?? 0,
        cumulativeBytes: s.cumulativeBytes,
      });

      return {
        text: parsed.text,
        contextTokens: parsed.contextTokens,
        contextWindow: parsed.contextWindow,
        model: parsed.model,
        compactCount: resolvedCompactCount,
        compactDelta,
      };
    } catch (err: any) {
      const activity = this.activityMap.get(agentSession.id);
      if (this.cancelledSessions.delete(agentSession.id)) {
        if (activity) activity.status = "cancelled";
        this.log.warn("prompt cancelled", { sessionId: agentSession.id });
        return { text: "", cancelled: true };
      }
      const promoted = this.promoteExecError(agentSession, err, (parsed) => {
        if (attemptCompactDelta === 0) {
          attemptCompactDelta = parsed.compactDelta ?? 0;
        }
      });
      if (attempt < this.transientRetryLimit() && this.isTransientCliError(promoted)) {
        this.log.warn("retrying after transient CLI error", {
          sessionId: agentSession.id,
          attempt: attempt + 1,
          error: promoted instanceof Error ? promoted.message : String(promoted),
        });
        return this.sendMessageAttempt(
          agentSession,
          message,
          attempt + 1,
          accumulatedCompactDelta + attemptCompactDelta,
        );
      }
      if (activity) activity.status = "failed";
      throw promoted;
    }
  }

  async cancelSession(session: AgentSession): Promise<void> {
    // 同步重置 activity：进程被 kill 后 exec 链返回前还有窗口期，
    // watchdog 会把 stop 引发的最后输出/文件 mtime 更新误判为“恢复活动”，
    // 导致 /stop 后误发“又有动静了，继续跑着”。立即标记 cancelled + 清空通知状态。
    const activity = this.activityMap.get(session.id);
    if (activity) {
      activity.status = "cancelled";
      activity.notifyCount = 0;
      activity.lastNotifiedAt = undefined;
      activity.completionDetected = false;
    }
    const child = this.findActiveProcess(session.id);
    if (child) {
      this.cancelledSessions.add(session.id);
      if (child.pid) terminateSpawnedProcessTree(child.pid, false);
      this.log.info("cancel: terminated child process tree", { sessionId: session.id, pid: child.pid });
    } else {
      this.log.info("cancel: no active process to kill", { sessionId: session.id });
    }
  }

  private getParsedError(parsed: ParsedOutput): string | undefined {
    const message = parsed.error?.trim();
    if (message) return message;
    if (parsed.failed) return `${this.name} 执行失败`;
    return undefined;
  }

  private buildIncompleteTurnError(parsed: ParsedOutput, stdout: string): Error & { stdout?: string } {
    const reason = parsed.incompleteReason?.trim() || "未收到正式终态事件";
    const cause = parsed.error?.trim();
    const lastMessage = (parsed.lastMessage ?? parsed.text).trim();
    const parts = [`${this.name} 回合异常结束：${reason}`];
    if (cause) parts.push(`原因：${cause}`);
    parts.push(`最后一条消息：\n${lastMessage || "（无可用文本）"}`);
    const message = parts.join("\n").slice(0, ERROR_DISPLAY_MAX_LEN);
    const error: Error & { stdout?: string } = new Error(message);
    error.stdout = stdout;
    return error;
  }

  async closeSession(session: AgentSession): Promise<void> {
    this.sessions.delete(session.id);
    this.log.info("session closed", { sessionId: session.id });
  }

  async exportSessionTranscript(session: AgentSession): Promise<SessionTranscript> {
    const internal = this.sessions.get(session.id);
    if (!internal) throw new Error(`Session not found: ${session.id}`);
    if (!internal.agentSessionId) throw new AgentSessionNotStartedError(session.id);
    // 上一轮提前 resolve 的进程可能只按 native id 登记着，不能只看 handle
    const child = this.findActiveProcess(session.id);
    let exited = await this.waitForChildExit(child, 10_000);
    if (!exited && child?.pid) {
      terminateSpawnedProcessTree(child.pid, false);
      exited = await this.waitForChildExit(child, 2_000);
    }
    if (!exited) throw new Error(`Backend process is still running: ${session.id}`);
    return this.loadSessionTranscript(internal);
  }

  async inspectSessionTranscript(session: AgentSession): Promise<SessionTranscript> {
    const internal = this.sessions.get(session.id);
    if (!internal) throw new Error(`Session not found: ${session.id}`);
    if (!internal.agentSessionId) throw new AgentSessionNotStartedError(session.id);
    return this.loadSessionTranscript(internal);
  }

  private nativeIdFor(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.agentSessionId;
  }

  private isProcessRunning(child: ChildProcess | undefined): child is ChildProcess {
    return !!child && child.exitCode === null && child.signalCode === null;
  }

  private registerProcess(sessionId: string, child: ChildProcess): void {
    this.activeProcesses.set(sessionId, child);
    this.aliasProcessToNative(sessionId, child);
  }

  /**
   * native id 可能 spawn 之后才拿到（thread.started / parseOutput），拿到就补登记。
   * 否则下一轮换了 EngineHandle 就再也找不到这个还活着的进程。
   */
  private aliasProcessToNative(sessionId: string, child: ChildProcess): void {
    const native = this.nativeIdFor(sessionId);
    if (!native) return;
    if (this.nativeProcesses.get(native) !== child) {
      this.nativeProcesses.set(native, child);
    }
  }

  private aliasActiveProcessToNative(sessionId: string): void {
    const child = this.activeProcesses.get(sessionId);
    if (!this.isProcessRunning(child)) return;
    this.aliasProcessToNative(sessionId, child);
  }

  /** 只清理指向这个子进程的索引，避免误删新一轮已登记的进程 */
  private unregisterProcess(child: ChildProcess): void {
    for (const [key, value] of this.activeProcesses) {
      if (value === child) this.activeProcesses.delete(key);
    }
    for (const [key, value] of this.nativeProcesses) {
      if (value === child) this.nativeProcesses.delete(key);
    }
  }

  private findActiveProcess(sessionId: string): ChildProcess | undefined {
    const byHandle = this.activeProcesses.get(sessionId);
    if (this.isProcessRunning(byHandle)) return byHandle;
    const native = this.nativeIdFor(sessionId);
    const byNative = native ? this.nativeProcesses.get(native) : undefined;
    return this.isProcessRunning(byNative) ? byNative : undefined;
  }

  /** 回收上一轮遗留进程：EngineHandle 每轮都换，必须同时按 native id 找 */
  private async reapLeftoverProcesses(sessionId: string): Promise<void> {
    const candidates = new Set<ChildProcess>();
    const byHandle = this.activeProcesses.get(sessionId);
    if (this.isProcessRunning(byHandle)) candidates.add(byHandle);
    const native = this.nativeIdFor(sessionId);
    const byNative = native ? this.nativeProcesses.get(native) : undefined;
    if (this.isProcessRunning(byNative)) candidates.add(byNative);

    for (const child of candidates) {
      await this.terminateLeftover(child, sessionId, native);
    }
  }

  private async terminateLeftover(
    child: ChildProcess,
    sessionId: string,
    nativeSessionId: string | undefined,
  ): Promise<void> {
    const pid = child.pid;
    const meta = { sessionId, nativeSessionId: nativeSessionId ?? null, pid: pid ?? null };
    if (!pid) {
      this.unregisterProcess(child);
      return;
    }

    // 先等一小会儿自然退出：上一轮可能正在收尾写 session 文件，直接打断会留下半截记录
    if (await this.waitForChildExit(child, LEFTOVER_GRACE_MS)) {
      this.unregisterProcess(child);
      return;
    }

    this.log.info("reaping leftover process before next prompt", meta);
    terminateSpawnedProcessTree(pid, false);
    if (await this.waitForChildExit(child, LEFTOVER_SIGTERM_WAIT_MS)) {
      this.unregisterProcess(child);
      return;
    }

    // 忽略 SIGTERM 的进程会一直占着 native session 的锁，必须升级
    this.log.warn("leftover process ignored SIGTERM, escalating to SIGKILL", meta);
    terminateSpawnedProcessTree(pid, true);
    if (!(await this.waitForChildExit(child, LEFTOVER_SIGKILL_WAIT_MS))) {
      this.log.warn("leftover process survived SIGKILL", meta);
    }
    this.unregisterProcess(child);
  }

  private waitForChildExit(child: ChildProcess | undefined, timeoutMs: number): Promise<boolean> {
    if (!this.isProcessRunning(child)) return Promise.resolve(true);
    const activeChild = child;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => done(false), timeoutMs);
      const onClose = () => done(true);
      function done(exited: boolean) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChild.off("close", onClose);
        resolve(exited);
      }
      activeChild.once("close", onClose);
    });
  }

  updateSessionModels(sessionId: string, models: { model?: string; effort?: string }): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    if ("model" in models) {
      session.model = models.model;
    }
    if ("effort" in models) {
      session.reasoningEffort = models.effort;
    }
  }

  getAgentSessionId(sessionId: string): string | undefined {
    const session = this.sessions.get(sessionId);
    return nativeSessionId(session?.agentSessionId, sessionId);
  }

  getCumulativeBytes(sessionId: string): number {
    return this.sessions.get(sessionId)?.cumulativeBytes ?? 0;
  }

  private maybeDumpAgentStdout(
    sessionId: string | undefined,
    reason: AgentStdoutDumpReason,
    meta: {
      cmd: string;
      args: string[];
      cwd?: string;
      stdinLength: number;
      stdinPreview: string;
      stdout: string;
      stderr?: string;
      durationMs: number;
      exitCode?: number | null;
      signal?: string | null;
      linesCollected?: number;
    },
  ): void {
    if (!sessionId) return;
    try {
      const logPath = dumpAgentStdout({
        backend: this.name,
        sessionId,
        reason,
        cmd: meta.cmd,
        args: meta.args,
        cwd: meta.cwd,
        stdinLength: meta.stdinLength,
        stdinPreview: meta.stdinPreview,
        stdout: meta.stdout,
        stderr: meta.stderr,
        durationMs: meta.durationMs,
        exitCode: meta.exitCode,
        signal: meta.signal,
        linesCollected: meta.linesCollected,
      });
      if (logPath) {
        this.log.info("agent stdout dumped", {
          sessionId,
          reason,
          logPath,
          stdoutLength: meta.stdout.length,
        });
      }
    } catch (err) {
      this.log.warn("agent stdout dump failed", {
        sessionId,
        reason,
        error: String(err),
      });
    }
  }

  // ── 子进程执行 ───────────────────────────────────────────

  protected async exec(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; env?: Record<string, string>; stdin?: string },
    sessionId?: string,
    hooks?: ExecHooks,
  ): Promise<string> {
    if (sessionId) await this.reapLeftoverProcesses(sessionId);
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const stdinDefined = opts?.stdin !== undefined;
      const stdinLength = opts?.stdin?.length ?? 0;
      const stdinPreview = summarizeForLog(opts?.stdin, 120);
      const logArgs = this.argsForLog(args);
      this.log.debug("spawning child process", {
        sessionId: sessionId ?? null,
        cmd,
        args: logArgs,
        cwd: opts?.cwd ?? process.cwd(),
        stdinDefined,
        stdinLength,
        stdinPreview,
      });

      const childEnv = { ...process.env, ...opts?.env };
      const executable = resolveExecutable(cmd, { env: childEnv, cwd: opts?.cwd });
      if (!executable) {
        reject(new Error(`Backend CLI not found: ${cmd}`));
        return;
      }
      const invocation = buildExecutableInvocation(executable, args, { env: childEnv });
      const child = spawn(invocation.command, invocation.args, {
        cwd: opts?.cwd,
        env: childEnv,
        detached: shouldDetachChildProcessForTree(),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });

      // 抓住当前 activity 引用，回调里直接用，避免旧进程 rl 通过 Map 污染新 activity
      const myActivity = sessionId ? this.activityMap.get(sessionId) : undefined;

      if (sessionId) {
        this.registerProcess(sessionId, child);
        if (myActivity) myActivity.pid = child.pid;
      }

      const lines: string[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let earlyResolveAt: number | undefined;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let stdoutBytes = 0;
      /** stdout 累计字节上限：防止超大输出（如 100MB）join 时抛 RangeError 导致 exec 永不 resolve */
      const MAX_STDOUT_BYTES = 32 * 1024 * 1024; // 32MB
      let stdoutTruncated = false;

      const completeEarly = (source: "stdout" | "poll") => {
        if (myActivity) myActivity.completionDetected = true;
        // 注意顺序：先拼 stdout 再置 settled。
        // 若 join 抛异常（超大输出），settled 保持 false，进程 close 时会走
        // 正常退出分支重新 resolve，不会因 settled=true 而卡死。
        const completionStdout = lines.join("\n");
        if (settled) return;
        settled = true;
        if (pollTimer) clearInterval(pollTimer);
        earlyResolveAt = Date.now();
        this.log.info("completion detected, resolving immediately", {
          sessionId: sessionId ?? null,
          source,
          linesCollected: lines.length,
          stdoutLength: completionStdout.length,
          stdoutTruncated,
          elapsedMs: earlyResolveAt - startedAt,
        });
        this.maybeDumpAgentStdout(sessionId, "complete", {
          cmd,
          args: logArgs,
          cwd: opts?.cwd,
          stdinLength,
          stdinPreview,
          stdout: completionStdout,
          stderr: Buffer.concat(stderrChunks).toString(),
          durationMs: earlyResolveAt - startedAt,
          linesCollected: lines.length,
        });
        resolve(completionStdout);
        // 进程继续在后台运行，等它自行退出；退不了的由 watchdog 收尸
      };

      // ── 流式逐行读取 stdout ──
      if (hooks) {
        const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on("line", (line) => {
          stdoutBytes += Buffer.byteLength(line);
          if (!stdoutTruncated && stdoutBytes <= MAX_STDOUT_BYTES) {
            lines.push(line);
          } else if (!stdoutTruncated) {
            stdoutTruncated = true;
            this.log.warn("stdout exceeded limit, truncating", {
              sessionId: sessionId ?? null,
              limitBytes: MAX_STDOUT_BYTES,
              firstTruncatedLineLength: line.length,
            });
          }
          if (myActivity) {
            myActivity.lastActiveAt = Date.now();
            if (line.trim()) {
              myActivity.recentLines.push(line);
              if (myActivity.recentLines.length > 3) myActivity.recentLines.shift();
            }
          }
          // compact 检测（通用：所有 backend 共享）
          try {
            const parsed = JSON.parse(line);
            if (
              (parsed.type === "system" && parsed.subtype === "status" && parsed.status === "compacting")
              || parsed.type === "compaction_start"
              || parsed.type === "auto_compact_start"
            ) {
              if (myActivity) myActivity.compacting = true;
              try {
                hooks.onStatus?.("compacting");
              } catch (err) {
                this.log.warn("stdout status hook failed", {
                  sessionId: sessionId ?? null,
                  error: String(err),
                });
              }
            } else if (parsed.type === "compaction_end" || parsed.type === "auto_compact_end") {
              if (myActivity) myActivity.compacting = false;
            }
          } catch {
            if (myActivity && myActivity.compacting) myActivity.compacting = false;
          }
          // 回调
          try {
            hooks.onLine?.(line);
          } catch (err) {
            this.log.warn("stdout line hook failed", {
              sessionId: sessionId ?? null,
              error: String(err),
            });
          }
          // 新 session 的 native id 通常在这时才拿到，拿到后立刻补登索引
          if (sessionId) this.aliasProcessToNative(sessionId, child);
          // 完成检测 → 立即 resolve，不等进程退出
          try {
            if (hooks.isComplete?.(line)) completeEarly("stdout");
          } catch (err) {
            this.log.warn("stdout completion hook failed", {
              sessionId: sessionId ?? null,
              error: String(err),
            });
          }
        });
        if (hooks.pollComplete) {
          pollTimer = setInterval(() => {
            if (settled) {
              if (pollTimer) clearInterval(pollTimer);
              return;
            }
            try {
              if (hooks.pollComplete?.()) completeEarly("poll");
            } catch (err) {
              this.log.warn("poll completion hook failed", {
                sessionId: sessionId ?? null,
                error: String(err),
              });
            }
          }, 200);
        }
      } else {
        // 无 hooks 时退化为 buffer 模式（兼容 checkAvailable 等非业务调用）
        child.stdout.on("data", (chunk: Buffer) => {
          if (stdoutTruncated) return;
          stdoutBytes += chunk.length;
          if (stdoutBytes <= MAX_STDOUT_BYTES) {
            lines.push(chunk.toString());
          } else {
            stdoutTruncated = true;
            this.log.warn("stdout exceeded limit, truncating (buffer mode)", {
              sessionId: sessionId ?? null,
              limitBytes: MAX_STDOUT_BYTES,
            });
          }
        });
      }

      child.stderr.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
        if (myActivity) myActivity.lastActiveAt = Date.now();
      });

      child.on("close", (code, signal) => {
        if (pollTimer) clearInterval(pollTimer);
        const durationMs = Date.now() - startedAt;

        // 已经在收到 result 时提前 resolve 了，这里只做清理
        if (settled) {
          const afterResolveMs = earlyResolveAt ? Date.now() - earlyResolveAt : undefined;
          if (sessionId) {
            // 只清理指向自己的索引（新请求可能已覆盖为新进程）
            this.unregisterProcess(child);
            // 清理 watchdog kill 留下的 cancel 标记，防止污染下次请求
            this.cancelledSessions.delete(sessionId);
          }
          this.log.info("child process exited after early resolve", {
            sessionId: sessionId ?? null,
            code,
            signal: signal ?? null,
            durationMs,
            afterResolveMs,
          });
          return;
        }

        // 未提前 resolve → 正常的退出处理
        if (sessionId) this.unregisterProcess(child);
        const stdout = hooks ? lines.join("\n") : lines.join("");
        const stderr = Buffer.concat(stderrChunks).toString();
        const stdoutTail = tailForLog(stdout, 6);
        const stderrTail = tailForLog(stderr, 6);
        if (code !== 0) {
          // 检查 stdout 是否已有完整响应（子进程可能在输出完成后退出码非零）
          const outputLines = stdout.split("\n");
          const lastLines = outputLines.slice(-10);
          const hasCompletion = hooks?.isComplete ? lastLines.some((l) => hooks.isComplete!(l)) : false;
          if (hasCompletion) {
            this.log.warn("child process exited non-zero but stdout complete, treating as success", {
              sessionId: sessionId ?? null,
              cmd,
              code,
              signal: signal ?? null,
              durationMs,
              stdoutLength: stdout.length,
              stderrLength: stderr.length,
            });
            resolve(stdout);
            return;
          }
          this.log.error("child process failed", {
            sessionId: sessionId ?? null,
            cmd,
            args: logArgs,
            code,
            signal: signal ?? null,
            durationMs,
            stdinDefined,
            stdinLength,
            stdinPreview,
            stdoutLength: stdout.length,
            stderrLength: stderr.length,
            stdoutTail,
            stderrTail,
          });
          this.maybeDumpAgentStdout(sessionId, "fail", {
            cmd,
            args: logArgs,
            cwd: opts?.cwd,
            stdinLength,
            stdinPreview,
            stdout,
            stderr,
            durationMs,
            exitCode: code,
            signal: signal ?? null,
            linesCollected: hooks ? lines.length : undefined,
          });
          const err = new Error(`Command failed: ${cmd} (exit ${code ?? "null"}${signal ? `, signal ${signal}` : ""})`);
          (err as any).stdout = stdout;
          (err as any).stderr = stderr;
          (err as any).code = code;
          reject(err);
        } else {
          this.log.debug("child process completed", {
            sessionId: sessionId ?? null,
            cmd,
            args: logArgs,
            code,
            signal: signal ?? null,
            durationMs,
            stdinDefined,
            stdinLength,
            stdoutLength: stdout.length,
            stderrLength: stderr.length,
          });
          this.maybeDumpAgentStdout(sessionId, "exit", {
            cmd,
            args: logArgs,
            cwd: opts?.cwd,
            stdinLength,
            stdinPreview,
            stdout,
            stderr,
            durationMs,
            exitCode: code,
            signal: signal ?? null,
            linesCollected: hooks ? lines.length : undefined,
          });
          resolve(stdout);
        }
      });

      child.on("error", (err) => {
        if (pollTimer) clearInterval(pollTimer);
        if (sessionId) this.unregisterProcess(child);
        if (settled) {
          this.log.warn("child process error after early resolve", {
            sessionId: sessionId ?? null,
            error: String(err),
          });
          return;
        }
        this.log.error("child process spawn error", {
          sessionId: sessionId ?? null,
          cmd,
          args: logArgs,
          stdinDefined,
          stdinLength,
          stdinPreview,
          error: String(err),
        });
        reject(err);
      });

      child.stdin.on("error", (err) => {
        this.log.warn("stdin stream error", {
          sessionId: sessionId ?? null,
          cmd,
          args: logArgs,
          stdinLength,
          error: String(err),
        });
      });

      if (stdinDefined) {
        child.stdin.write(opts?.stdin ?? "", (err) => {
          if (err) {
            this.log.error("stdin write failed", {
              sessionId: sessionId ?? null,
              cmd,
              args: logArgs,
              stdinLength,
              error: String(err),
            });
          } else {
            this.log.debug("stdin write completed", {
              sessionId: sessionId ?? null,
              cmd,
              args: logArgs,
              stdinLength,
            });
          }
        });
        child.stdin.end();
      } else {
        child.stdin.end();
      }
    });
  }
}

function summarizeForLog(text: string | undefined, maxLen: number): string {
  if (text === undefined) return "";
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + "…";
}

function tailForLog(text: string, maxLines: number): string {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(-maxLines)
    .join("\n");
}

/** 从 SessionConfig 构造 NiuBot CLI 工具需要的环境变量 */
export function buildNiubotEnv(config: SessionConfig): Record<string, string> {
  const env: Record<string, string> = {};
  env["PATH"] = prependNiubotBinToPath();
  env["NIUBOT_HOME"] = NIUBOT_HOME;
  if (config.userId) env["NIUBOT_USER_ID"] = config.userId;
  if (config.chatId) env["NIUBOT_CHAT_ID"] = config.chatId;
  if (config.scopeKey) env["NIUBOT_SCOPE_KEY"] = config.scopeKey;
  // 显式覆盖父进程残留：私聊没有话题 id，空字符串才能盖掉引擎里漏进来的旧值。
  env["NIUBOT_THREAD_ID"] = config.threadId ?? "";
  env["NIUBOT_THREAD_TASK_ID"] = config.threadTaskId ?? "";
  // 只有隔离话题才把回复锚点交给 nbt restart。私聊带上会被飞书收成「回复话题」。
  env["NIUBOT_WAKE_REPLY_TO"] = config.replyToMsgId && config.threadId ? config.replyToMsgId : "";
  if (config.chatType) env["NIUBOT_CHAT_TYPE"] = config.chatType;
  if (config.dbPath) env["NIUBOT_DB_PATH"] = config.dbPath;
  if (config.botId) env["NIUBOT_BOT_ID"] = config.botId;
  if (config.botName) env["NIUBOT_BOT_NAME"] = config.botName;
  if (config.botName) {
    env["NIUBOT_API_SOCKET"] = resolveSessionBotEndpoint({
      niubotHome: NIUBOT_HOME,
      botId: config.botName,
      dbPath: config.dbPath,
    }).address;
  }
  if (config.platform) env["NIUBOT_PLATFORM"] = config.platform;
  if (config.isAdmin) env["NIUBOT_IS_ADMIN"] = "true";
  if (config.isAdmin && config.botProfilePath) env["NIUBOT_BOT_PROFILE_PATH"] = config.botProfilePath;
  if (config.workingDirectory) env["NIUBOT_WORK_DIR"] = config.workingDirectory;
  if (config.scheduleToken) env["NIUBOT_SCHEDULE_TOKEN"] = config.scheduleToken;
  // 显式覆盖父进程残留，避免前一回合的协作动作令牌被复用。
  env["NIUBOT_COLLAB_TOKEN"] = config.collabTurnToken ?? "";
  env["NIUBOT_TZ"] = TZ;
  env["NIUBOT_AGENT_SESSION"] = "1";
  return env;
}
