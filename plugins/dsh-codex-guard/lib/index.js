import fs from 'node:fs';
import path from 'node:path';

/**
 * Default guard behavior.
 * Every safeguard can be disabled cleanly via `enabled: false` without touching user data.
 */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  maxFollowUpsPerTask: 1,
  stateFilePath: '',
  sourceKind: 'codex-guard',
});

const PLAN_ONLY_PATTERNS = [
  /只给(我)?方案/,
  /先给(我)?方案/,
  /不要?(改|动|写)(代码|文件)/,
  /别(改|动|写)(代码|文件)/,
  /先别(改|动|执行)/,
  /仅分析/,
  /只看(不|别)改/,
  /plan\s+only/i,
  /don't\s+(edit|modify|write)/i,
];

const SIDE_EFFECT_TOOL_RE = /(pay|checkout|purchase|order_submit|transfer|send_message|delete_db|rm_rf|publish|deploy_prod)/i;
const FILE_EDIT_TOOL_RE = /^(?:write|edit|patch|str_replace|apply_patch|create_file|delete_file|fs_write|fs_edit|write_file|edit_file)/i;
const TEST_COMMAND_RE = /\b(test|vitest|jest|pytest|unittest|cargo\s+test|go\s+test|flutter\s+test|node\s+--test|npm\s+test|pnpm\s+test)\b/i;

/**
 * Detect whether the user explicitly asked for plan/advice only without execution.
 */
export function isPlanOnlyPrompt(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return PLAN_ONLY_PATTERNS.some((re) => re.test(s));
}

/**
 * Build a deterministic dedup key so disconnect/restart never resets follow-up limits.
 */
export function buildTaskKey(sessionId, turn, userRequestSeq = 0) {
  return `${String(sessionId)}::turn:${String(turn)}::req:${String(userRequestSeq)}`;
}

/**
 * Compute whether the latest confirmed task state has unfinished todos or unverified edits.
 */
export function evaluateCompletionGap(state) {
  const todos = Array.isArray(state?.todos) ? state.todos : [];
  const unfinishedTodos = todos.filter((t) => t && t.status !== 'completed');
  const lastEditSeq = Number(state?.lastFileEditSeq ?? -1);
  const lastTestPassSeq = Number(state?.lastTestPassSeq ?? -1);
  const lastTestFailSeq = Number(state?.lastTestFailSeq ?? -1);
  const hasUnverifiedEdit = lastEditSeq >= 0 && lastEditSeq > lastTestPassSeq;
  const hasFailedTest = lastTestFailSeq >= 0 && lastTestFailSeq >= lastEditSeq && lastTestFailSeq > lastTestPassSeq;

  return {
    unfinishedTodoCount: unfinishedTodos.length,
    unfinishedTodos,
    hasUnverifiedEdit,
    hasFailedTest,
    needsFollowUp: unfinishedTodos.length > 0 || hasUnverifiedEdit || hasFailedTest,
  };
}

/**
 * Pure decision function for P3 bounded follow-up checks.
 * Returns `{ inject: false, reason }` or `{ inject: true, taskKey, message }`.
 */
export function decideFollowUp({
  config = DEFAULT_CONFIG,
  signal,
  sessionId,
  turn,
  userRequestSeq = 0,
  userPrompt = '',
  delegatedExecution = false,
  hasPendingApproval = false,
  hasGoalActive = false,
  hasQueuedSteer = false,
  hasBudget = true,
  hasSideEffectPending = false,
  todos = [],
  lastFileEditSeq = -1,
  lastTestPassSeq = -1,
  lastTestFailSeq = -1,
  followUpCounts = {},
}) {
  if (!config?.enabled) return { inject: false, reason: 'disabled' };
  if (signal?.aborted) return { inject: false, reason: 'cancelled' };
  if (!delegatedExecution) return { inject: false, reason: 'not-delegated' };
  if (isPlanOnlyPrompt(userPrompt)) return { inject: false, reason: 'plan-only' };
  if (hasPendingApproval) return { inject: false, reason: 'awaiting-approval' };
  if (hasGoalActive) return { inject: false, reason: 'goal-driver-active' };
  if (hasQueuedSteer) return { inject: false, reason: 'user-steer-pending' };
  if (!hasBudget) return { inject: false, reason: 'budget-exhausted' };
  if (hasSideEffectPending) return { inject: false, reason: 'side-effect-confirmation-needed' };

  const gap = evaluateCompletionGap({ todos, lastFileEditSeq, lastTestPassSeq, lastTestFailSeq });
  if (!gap.needsFollowUp) return { inject: false, reason: 'no-gap' };

  const taskKey = buildTaskKey(sessionId, turn, userRequestSeq);
  const used = Number(followUpCounts[taskKey] ?? 0);
  const limit = Math.max(0, Number(config.maxFollowUpsPerTask ?? 1));
  if (used >= limit) return { inject: false, reason: 'follow-up-limit-reached', taskKey };

  const reasons = [];
  if (gap.unfinishedTodoCount > 0) {
    const names = gap.unfinishedTodos.slice(0, 3).map((t) => String(t.content ?? '').slice(0, 40)).join('；');
    reasons.push(`仍有 ${gap.unfinishedTodoCount} 项未完成待办（${names}）`);
  }
  if (gap.hasFailedTest) {
    reasons.push('最近一次相关测试未通过');
  } else if (gap.hasUnverifiedEdit) {
    reasons.push('修改文件后尚无成功测试证据');
  }

  const message = [
    '【程序补检（仅限 1 次）】检测到本轮即将结束，但：' + reasons.join('，') + '。',
    '请在不重复任何有副作用操作（提交、付款、发送消息、删除数据）的前提下：',
    '1. 仅核实上述未完成项或运行必要只读检查/相关测试；',
    '2. 若缺乏可行验证方式，直接如实报告限制与「未验证」项并结束，不要虚报已完成。',
  ].join('\n');

  return { inject: true, reason: 'gap-detected', taskKey, message };
}

/**
 * Small JSON store so disconnect/restart never resets per-task follow-up counters.
 */
export class PersistentGuardStore {
  constructor(filePath = '') {
    this.filePath = filePath;
    this.counts = {};
    this.load();
  }

  load() {
    if (!this.filePath) return;
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.counts && typeof parsed.counts === 'object') {
          this.counts = { ...parsed.counts };
        }
      }
    } catch {
      // Corrupt state degrades safely to empty in memory without crashing host.
      this.counts = {};
    }
  }

  get(key) {
    return Number(this.counts[key] ?? 0);
  }

  increment(key) {
    this.counts[key] = this.get(key) + 1;
    this.save();
    return this.counts[key];
  }

  save() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, counts: this.counts, updatedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Never break turn execution if optional persistence fails.
    }
  }
}

/**
 * Inspect a tool call name + arguments string for classification (pure, no side effects).
 */
export function classifyToolCall(name, rawArgs = '') {
  const n = String(name ?? '');
  const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
  const isSideEffect = SIDE_EFFECT_TOOL_RE.test(n);
  const isFileEdit = FILE_EDIT_TOOL_RE.test(n);
  const isTest = /^(bash|shell|exec|pwsh|run_command|terminal)$/i.test(n) && TEST_COMMAND_RE.test(args);
  return { isSideEffect, isFileEdit, isTest };
}

/**
 * Cordis plugin entry point.
 * Verified against phone dsh 0.3.0-rc.2 `dsh-agent-loop/lib/index.js:995-1003`:
 * `await this.dispatch.serial("agent/turn-stopping", { turn, signal });`
 * followed by `if (turnEnds && this.inbox.nextStep.length === 0) break;`.
 */
export const name = 'dsh-codex-guard';
export const inject = [];

export function apply(ctx, userConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...userConfig };
  const store = new PersistentGuardStore(config.stateFilePath);

  if (!config.enabled) {
    return { disabled: true, store };
  }

  const listener = async (payload = {}) => {
    const agent = payload.agent ?? ctx.getCurrentAgent?.();
    if (!agent || typeof ctx.readGuardState !== 'function') return;

    const snapshot = await ctx.readGuardState(agent, payload);
    const decision = decideFollowUp({
      config,
      signal: payload.signal,
      sessionId: snapshot.sessionId,
      turn: payload.turn ?? snapshot.turn,
      userRequestSeq: snapshot.userRequestSeq ?? 0,
      userPrompt: snapshot.userPrompt ?? '',
      delegatedExecution: Boolean(snapshot.delegatedExecution),
      hasPendingApproval: Boolean(snapshot.hasPendingApproval),
      hasGoalActive: Boolean(snapshot.hasGoalActive),
      hasQueuedSteer: Boolean(snapshot.hasQueuedSteer),
      hasBudget: snapshot.hasBudget !== false,
      hasSideEffectPending: Boolean(snapshot.hasSideEffectPending),
      todos: snapshot.todos ?? [],
      lastFileEditSeq: snapshot.lastFileEditSeq ?? -1,
      lastTestPassSeq: snapshot.lastTestPassSeq ?? -1,
      lastTestFailSeq: snapshot.lastTestFailSeq ?? -1,
      followUpCounts: store.counts,
    });

    if (!decision.inject) return;

    // Persist BEFORE injecting so a crash mid-follow-up never resets the single-shot limit.
    store.increment(decision.taskKey);

    if (typeof agent.inbox?.splice === 'function' && Array.isArray(agent.inbox?.nextStep)) {
      agent.inbox.splice('next-step', agent.inbox.nextStep.length, 0, [{
        role: 'user',
        source: { kind: config.sourceKind },
        content: [{ type: 'text', text: decision.message }],
      }]);
    } else if (typeof agent.injectNextStep === 'function') {
      agent.injectNextStep(decision.message, { kind: config.sourceKind });
    }
  };

  if (typeof ctx.on === 'function') {
    ctx.on('agent/turn-stopping', listener);
  }

  return { disabled: false, store, listener };
}
