---
name: nbt-tools
description: NiuBot 工具手册（nbt CLI）。命令速查：任务、记忆、身份/规则/消息恢复、发送、Loop 定时/循环任务（cron）、Goal 多轮、单聊 Thread 并行子任务、引擎重启。
when_to_use: "用户提到任务/进度、记忆、身份/场景、消息或上下文丢失、系统规则，要求定时/循环/提醒/稍后，或英文 loop/goal/cron/定时检查/定期跟进、多轮/分步/持续跟进、拆活派活、并行做几件事/子任务/Thread 回执、重启/更新，或需要发送文件，或提到时区/改时区/timezone 时加载。"
---

# NBT Tools — nbt CLI 速查

> 本页只列「何时用 + 主命令」；完整参数与示例用 `nbt <命令> --help` 现场查看。

## 任务与记忆

- **nbt task**：任务生命周期。`create <name> [--desc "..."] [--private|--public]` / `list` / `update` / `delete <name>`。不要手动建 tasks/ 目录。
- **nbt user-memory**：用户记忆。`add --summary <文本> [--detail]` / `list` / `get <id>` / `update` / `del`。上限 20 条。

## 身份、规则与恢复

- **nbt whoami**：身份/场景恢复。**nbt feishu-creds**：当前 Bot 的飞书应用身份（`appId` / `appSecret`），仅排查/调试用；飞书操作用 `nbt feishu`（见 feishu-ops 技能）。**nbt system-rules**：规则恢复。**nbt messages**：`list` / `search <query>` / `get <id>`（群聊 list/search 会先从飞书 sync 再查本库）。**nbt sessions**：`list` / `search <query>` / `get <id>`。**nbt contacts**：`list-users` / `list-chats` / `get-user` / `get-chat` / `set-name`。
- 话题群中 `nbt messages` 和 `nbt sessions` 默认只看当前话题；`--all-threads` 看整个群（仍是本群），`--thread-id <id>` 指定话题。`--all-chats` 仅私聊可用，跨所有聊天搜索；群聊禁用，避免把其他会话内容暴露到群里。不要和 `--all-threads` 搞混。`sessions list` 默认包含进行中的活跃会话。
- 上下文丢失按对应命令恢复；NiuBot 管理的消息、联系人、记忆、会话和任务元数据只能通过 nbt CLI 访问，用户提供的文件、代码仓库和外部服务数据按对应工具访问。
- `nbt feishu-creds` 的 secret 不要写进用户可见回复。

## 发送

- **nbt send**：发送类型必须显式：`--text <文本>` / `--card <标题> <内容>` / `--file <路径>`（可重复；路径必须存在）。不带类型、裸文本或写错选项会直接报错。

## Loop 定时/循环任务（nbt schedule create）

用户说 **loop / 定时 / 循环 / 提醒 / 稍后 / 定期检查 / 持续跟进** → 创建；只是讨论时不创建。创建后任务 ID 形如 `loop:<N>`（内部就叫 Loop）。

- `--mode current_session|new_session`；触发：`--every 5m` / `--at "08-06 09:00"` / `--after 30m` / `--cron "0 9 * * 1"`
- 可选 `--times` `--until` `--duration` `--description`；`list` / `cancel <id>`

## Goal 模式（nbt goal）

只有用户明确要求启动 Goal 时才进入；任务复杂或需要多轮本身不自动进入，一轮能做完就直接处理。

- `nbt goal start <目标描述>` 进入（当前回合计入第 1 轮）
- `nbt goal progress <步骤> [--status <全局状态>]` 记录进展
- `nbt goal finish --outcome achieved|not_achieved [--conclusion <结论>]`

## 单聊 Thread 子任务（nbt thread）

用户在一对一私聊里要「并行做几件事 / 各查各的 / 别在主聊天刷屏」→ 拆成折叠子 Thread，每任务一个。仅单聊；**spawn/wake 只能在用户回合**（回执/续跑回合里调用会被拒，防自动循环）。

- `nbt thread spawn --title <标题> --objective <长期目标> [--prompt <本轮指令>] [--task <tasks 下的目录名>] [--notify card_only|wake_parent] [--auto-continue true|false] [--max-turns 15] [--idempotency-key k]`
- `nbt thread wake <task_id|thread_id> [--prompt <指令>] [--notify ...]`：用户在主线明确要它继续时用。
- 批次：`--batch <id> --batch-expected <N>` **必须一起给**（默认 `wake_on_all_done`，全部到检查点回一条汇总；`--batch-mode card_only` 只刷卡片；`--batch-timeout 30m` 兜底）。
- `list [--status active|waiting_review|all]` / `status <ref>` / `cancel (<ref> | --batch <id>) [--reason <原因>]`。
- 子 Thread 内只有 `progress --step <进展> [--status <全局状态>]` 和 `report --status waiting_review|done|blocked --summary <结论> [--review-items <待拍板>]`；禁止 `spawn`、禁止 `nbt send` 往主线发（403）、禁止 `nbt feishu` 发/回复/编辑/转发消息。
- 一轮结束没 `report` 就会落到 `waiting_review`（卡片显示「待 Review」）；有 `progress` 且 auto_continue 会自动续跑；连续失败 3 次或到达 max_turns 变 `blocked`。
- `--notify card_only`（默认）只刷新卡片，主线收不到回执；要主线回执用 `wake_parent`。任务到点后回执挂在触发它的用户消息下。
- `--task` 只写目录名（如 `agent-metrics`），带 `tasks/` 或斜杠会被拒。
- 用户在 Thread 里回复即续跑；`/stop` `/new` `/clear` 会暂停该任务；引擎重启时在跑的标 `blocked`，回一句继续。

## 时区

`/tz` 能认出的名字由引擎立刻切。认不出的会到你这里：根据常识解析成 IANA，然后自己执行 \`nbt timezone set America/Los_Angeles\`（立刻写配置并改内存）。不要让用户再打一遍 /tz。

## 引擎重启

`nbt restart [--update <版本>] [--wake [<提示>]]`。触发前告知用户一声。
