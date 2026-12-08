import type { CollabTurnDecision } from "../core/collab-loop.js";

/**
 * Agent 后端适配层接口。
 * 换 agent 只需实现 AgentBackend，不改 Core。
 */

/** 用户可见错误信息最大长度（字符数），超出则截断 */
export const ERROR_DISPLAY_MAX_LEN = 2000;

export interface SessionConfig {
  /** agent 工作目录 */
  workingDirectory?: string;
  /** 主模型 ID（覆盖 backend 默认值） */
  model?: string;
  /** 推理强度（low/medium/high/xhigh/max，backend 支持时透传；不支持的后端忽略） */
  reasoningEffort?: string;
  /** stable system context（backend 在 createSession/buildInput 自行交付；仅 needsStableUserPrefix 时由 pipeline 前缀注入） */
  importantContext?: string;
  /** 当前用户 ID（传递给 agent 环境变量） */
  userId?: string;
  /** 当前会话 ID（传递给 agent 环境变量） */
  chatId?: string;
  /** 隔离 scope key（c5#omt_aaa；非隔离时 === chatId） */
  scopeKey?: string;
  /** 飞书话题 ID（仅隔离话题） */
  threadId?: string;
  /** P2P thread 子任务 ID（仅子 Thread 内设置） */
  threadTaskId?: string;
  /** 当前回合的回复锚点；随 Agent 子进程透传给 nbt restart 等跨进程工具 */
  replyToMsgId?: string;
  /** 当前会话类型（传递给 agent 环境变量） */
  chatType?: "p2p" | "group";
  /** 数据库路径（传递给 agent 环境变量，确保 CLI 工具访问正确的数据库） */
  dbPath?: string;
  /** Bot ID（传递给 agent 环境变量） */
  botId?: string;
  /** Bot 配置名（用于定位按 bot 隔离的 session 归档） */
  botName?: string;
  /** IM 平台标识（传递给 agent 环境变量） */
  platform?: string;
  /** 是否为管理员（传递给 agent 环境变量） */
  isAdmin?: boolean;
  /** Bot profile 路径（仅管理员 session 传递给 agent 环境变量） */
  botProfilePath?: string;
  /**
   * NativeSessionId：backend 原生会话 id，用于 --resume。
   * 禁止传 EngineHandle（`AgentSession.id` / `grok_时间戳_hex`）。
   * 写入前必须经过 `nativeSessionId()`。
   */
  agentSessionId?: string;
  /** 主会话调度能力令牌：仅主 Agent 回合注入，独立 session 不注入，防止身份借用 */
  scheduleToken?: string;
  /** 多 Bot 协作回合能力令牌：仅当前协作 Agent 回合注入。 */
  collabTurnToken?: string;
}

export interface AgentSession {
  /** EngineHandle：引擎内部句柄，CliAgentBackend Map 键。不是 NativeSessionId，不能 --resume。 */
  id: string;
}

export class AgentSessionNotStartedError extends Error {
  constructor(sessionId: string) {
    super(`Backend session ID is unavailable: ${sessionId}`);
    this.name = "AgentSessionNotStartedError";
  }
}

export type TranscriptEventType = "user" | "assistant" | "tool_call" | "tool_result";

export interface TranscriptEvent {
  timestamp?: string;
  type: TranscriptEventType;
  name?: string;
  callId?: string;
  content: string;
}

export interface SessionTranscript {
  backend: string;
  agentSessionId: string;
  events: Iterable<TranscriptEvent> | AsyncIterable<TranscriptEvent>;
  /** backend 原生数据源；归档只记录路径，不复制或预渲染内容 */
  sources?: NativeTranscriptSource[];
}

export interface NativeTranscriptSource {
  path: string;
  /** 同一 session 有多个文件时用于解析器区分用途，如 history / events */
  role?: string;
  /** 默认是逐行 JSON；OpenCode 使用共享 SQLite 数据库 */
  format?: "native-jsonl" | "opencode-db";
}

export interface AgentResponse {
  text: string;
  cancelled?: boolean;
  filesChanged?: string[];
  /** 本次调用的上下文 token 总数 */
  contextTokens?: number;
  /** 模型上下文窗口大小 */
  contextWindow?: number;
  /** 本次调用使用的模型 */
  model?: string;
  /** 累计 compact 次数（由读取原生会话日志的后端上报） */
  compactCount?: number;
  /** 本轮新增 compact 次数（由仅能从当轮 stdout 观测压缩的后端上报，如 agy） */
  compactDelta?: number;
  /** 测试/原生后端可直接返回的结构化协作动作；普通文本不具备此语义。 */
  collabDecision?: CollabTurnDecision;
}

export interface AgentBackend {
  /** 启动后端（spawn 进程等） */
  start(): Promise<void>;

  /** 停止后端 */
  stop(): Promise<void>;

  /** 创建 agent session */
  createSession(config: SessionConfig): Promise<AgentSession>;

  /** 按当前用户消息刷新子进程环境（话题 id 跟着这一句走）。 */
  refreshSessionEnv?(session: AgentSession, env: { threadId?: string; threadTaskId?: string; replyToMsgId?: string; collabTurnToken?: string }): void;

  /** 当前 backend 是否能在 Agent 回合内提交结构化协作动作。 */
  supportsCollabTurns?(): boolean;

  /** 发送消息，等待完整响应（非流式） */
  sendMessage(
    session: AgentSession,
    message: string,
  ): Promise<AgentResponse>;

  /** 取消当前执行 */
  cancelSession(session: AgentSession): Promise<void>;

  /** 关闭 session */
  closeSession(session: AgentSession): Promise<void>;

  /** 从 backend 原生记录导出完整 session transcript */
  exportSessionTranscript?(session: AgentSession): Promise<SessionTranscript>;

  /**
   * 非阻塞读取仍在运行的 session transcript 引用。
   * 与 exportSessionTranscript 不同，此方法不得等待或终止 backend 进程。
   */
  inspectSessionTranscript?(session: AgentSession): Promise<SessionTranscript>;

  /** 更新已存在 session 的模型配置（可选，用于运行时 /model、/effort 切换） */
  updateSessionModels?(
    sessionId: string,
    models: { model?: string; effort?: string },
  ): void;

  /** 获取 session 累计字节数（可选，用于统计） */
  getCumulativeBytes?(sessionId: string): number;

  /** 返回 NativeSessionId（用于落库和 resume）。参数是 EngineHandle。禁止返回 EngineHandle。 */
  getAgentSessionId?(engineHandle: string): string | undefined;

  /**
   * stable context 是否由 pipeline 前缀进首条 user（及 compact 后重灌）。
   * false 时 backend 自行交付（如 system prompt、workspace rules）。
   */
  needsStableUserPrefix(): boolean;

  /**
   * compact 后是否在 user 消息里注入 COMPACT_RECOVERY_REMINDER。
   * Cursor 通过 workspace rules 的 Compact Recovery 段交付。
   */
  needsCompactRecoveryReminder(): boolean;

  /** 探测模型名是否可用 */
  validateModel(modelName: string): Promise<{ valid: boolean; error?: string }>;
}

// ── Activity Watchdog 相关类型 ──────────────────────────────

export type AgentExecutionStatus =
  | "pending" | "running" | "finished" | "failed" | "cancelled";

export interface AgentSessionActivity {
  status: AgentExecutionStatus;
  startedAt: number;
  lastActiveAt: number;
  lastExitAt?: number;
  /** stdout 流式解析检测到完成事件 */
  completionDetected?: boolean;
  /** 是否正在做上下文压缩 */
  compacting?: boolean;
  /** 是否有尚未结束的 agent 工具调用 */
  executingTool?: boolean;
  /** 当前 exec 的子进程 PID（用于 watchdog kill） */
  pid?: number;
  /** 最近 3 条原始 stdout 行（环形 buffer，供 /progress 卡片展示） */
  recentLines: string[];
  /** 本轮已发送的通知次数（封顶 2 次） */
  notifyCount: number;
  /** 上次通知时间 */
  lastNotifiedAt?: number;
  /** 上次长时间运行提醒时间 */
  lastLongRunningNotifiedAt?: number;
  /** watchdog 策略 1（completion + idle）首次 kill 通知时间（只通知一次） */
  killNotifiedAt?: number;
}

/** exec() 流式 hooks，由各 backend 提供 */
export interface ExecHooks {
  /** 每行 stdout 回调（用于早期 session ID 捕获等） */
  onLine?: (line: string) => void;
  /** 判断某行是否为完成事件。返回 true 则标记 completionDetected */
  isComplete?: (line: string) => boolean;
  /** 终态不在 stdout 时由 exec 轮询；返回 true 则与 isComplete 一样提前收工 */
  pollComplete?: () => boolean;
  /** 状态变更回调（如 compacting）。通知上层展示提示 */
  onStatus?: (status: string) => void;
}
