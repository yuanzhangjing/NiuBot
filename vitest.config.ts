import { defineConfig } from "vitest/config";

/**
 * 发版门禁（npm test）必须稳定可复现：本仓库的集成用例会真起 Engine / 拉起子进程，
 * 默认按 CPU 数并发（这台机器约 6 个 worker）时，restart-lock、Bot transfer 这类
 * 依靠时序的用例会互相抢资源而不稳定失败。默认压到 3 个 worker；需要的机器可覆盖。
 */
const workers = Number(process.env["NIUBOT_TEST_WORKERS"] ?? "3");

export default defineConfig({
  test: {
    maxWorkers: Number.isFinite(workers) && workers > 0 ? workers : 3,
  },
});
