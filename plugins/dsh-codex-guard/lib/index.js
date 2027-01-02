import fs from 'node:fs';
import path from 'node:path';

/**
 * Default config is strictly OPT-IN (`enabled: false`):
 * loading this plugin never enables automatic follow-ups on its own.
 */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  maxFollowUpsPerTask: 1,
  stateFilePath: '',
  sourceKind: 'codex-guard',
  requireBudgetSignal: true,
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

const DELEGATED_EXEC_PATTERNS = [
  /(修复|修改|改一下|实现|开发|重构|补上|写一个|跑测试|运行测试|验证一下|执行|部署|安装|创建|删除)/,
  /\b(fix|implement|refactor|edit|update|add|create|run\s+test|verify|execute)\b/i,
];

const SIDE_EFFECT_TOOL_RE = /(pay|checkout|purchase|order_submit|transfer|send_message|delete_db|rm_rf|publish|deploy_prod|mcp__phone__task)/i;
const FILE_EDIT_TOOL_RE = /^(?:write|edit|patch|str_replace|apply_patch|create_file|delete_file|fs_write|fs_edit|write_file|edit_file)/i;
const SHELL_TOOL_RE = /^(?:bash|shell|exec|pwsh|run_command|terminal)$/i;
const COMPOUND_SHELL_RE = /[;&|`\n\r]|\$\(|<<|>\s*\/dev\/null/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Quote-aware shell tokenizer. Returns `null` if quotes are unclosed.
 */
export function tokenizeShellCommand(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const tokens = [];
  let cur = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (escaped || quote !== null) return null;
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/**
 * Parse only structured `command`/`cmd` and `run_in_background` fields from tool arguments.
 * Never regex-scans raw JSON blobs, cwd, comments, or file contents.
 */
export function parseShellArgs(rawArgs) {
  let obj = rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      obj = JSON.parse(rawArgs);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const command = typeof obj.command === 'string'
    ? obj.command
    : (typeof obj.cmd === 'string' ? obj.cmd : null);
  const runInBackground = obj.run_in_background === true || obj.background === true;
  if (command === null) return null;
  return { command, runInBackground };
}

/**
 * Strict test-command classifier shared semantically with Flutter `task_progress_state.dart`.
 * Returns `{ isTest, suiteKey, reason }`.
 */
export function classifyTestCommand(rawArgs) {
  const parsed = parseShellArgs(rawArgs);
  if (!parsed) return { isTest: false, suiteKey: null, reason: 'missing-command-field' };
  if (parsed.runInBackground) return { isTest: false, suiteKey: null, reason: 'background-run' };
  const cmd = parsed.command.trim();
  if (!cmd) return { isTest: false, suiteKey: null, reason: 'empty-command' };
  if (COMPOUND_SHELL_RE.test(cmd)) return { isTest: false, suiteKey: null, reason: 'compound-or-masked-shell' };

  const rawTokens = tokenizeShellCommand(cmd);
  if (!rawTokens || rawTokens.length === 0) return { isTest: false, suiteKey: null, reason: 'invalid-quoting' };

  let idx = 0;
  while (idx < rawTokens.length && ENV_ASSIGN_RE.test(rawTokens[idx])) idx++;
  const tokens = rawTokens.slice(idx);
  if (tokens.length === 0) return { isTest: false, suiteKey: null, reason: 'env-only' };

  const bin = path.posix.basename(tokens[0]).toLowerCase();
  const rest = tokens.slice(1);
  const normalized = tokens.join(' ');

  if (bin === 'node' && rest.includes('--test')) {
    return { isTest: true, suiteKey: normalized, reason: 'node-test' };
  }
  if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') && rest[0] === 'test') {
    return { isTest: true, suiteKey: normalized, reason: `${bin}-test` };
  }
  if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn') && rest[0] === 'run' && rest[1] === 'test') {
    return { isTest: true, suiteKey: normalized, reason: `${bin}-run-test` };
  }
  if ((bin === 'flutter' || bin === 'dart' || bin === 'cargo' || bin === 'go') && rest[0] === 'test') {
    return { isTest: true, suiteKey: normalized, reason: `${bin}-test` };
  }
  if (bin === 'pytest' || bin === 'vitest' || bin === 'jest') {
    return { isTest: true, suiteKey: normalized, reason: bin };
  }
  if ((bin === 'python' || bin === 'python3') && rest[0] === '-m' && (rest[1] === 'pytest' || rest[1] === 'unittest')) {
    return { isTest: true, suiteKey: normalized, reason: `python-${rest[1]}` };
  }
  return { isTest: false, suiteKey: null, reason: 'not-a-test-runner' };
}

/**
 * Inspect tool name + structured arguments.
 */
export function classifyToolCall(name, rawArgs = '') {
  const n = String(name ?? '');
  const isSideEffect = SIDE_EFFECT_TOOL_RE.test(n);
  const isFileEdit = FILE_EDIT_TOOL_RE.test(n);
  const testInfo = SHELL_TOOL_RE.test(n)
    ? classifyTestCommand(rawArgs)
    : { isTest: false, suiteKey: null, reason: 'not-shell-tool' };
  return {
    isSideEffect,
    isFileEdit,
    isTest: testInfo.isTest,
    suiteKey: testInfo.suiteKey,
    testReason: testInfo.reason,
  };
}

/**
 * Extract structured exit verdict strictly from `meta` (matching rc.2 `dsh-tool-bash`).
 * Missing exitCode on a succeeded tool returns `'unknown'` (never assumes pass!).
 */
export function extractStructuredTestVerdict(status, meta) {
  if (status === 'failed' || status === 'denied') return 'failed';
  if (status !== 'succeeded') return 'unknown';
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return 'unknown';
  if (meta.timedOut === true || meta.aborted === true) return 'failed';
  if (meta.run_in_background === true || meta.background === true) return 'unknown';
  if (typeof meta.signal === 'string' && meta.signal.length > 0) return 'failed';
  if (typeof meta.exitCode === 'number' && Number.isInteger(meta.exitCode)) {
    return meta.exitCode === 0 ? 'passed' : 'failed';
  }
  return 'unknown';
}

/**
 * Evaluate verification state across a sequence of tool records with explicit
 * `startSeq` / `endSeq` ordering and per-suite failure retention.
 */
export function evaluateVerificationTimeline(records) {
  let lastEditEndSeq = -1;
  let hasUnfinishedEdit = false;
  let hasUnknownEditEnd = false;
  const suites = new Map();

  for (const r of records) {
    if (!r) continue;
    const startSeq = Number.isInteger(r.startSeq) ? r.startSeq : null;
    const endSeq = Number.isInteger(r.endSeq) ? r.endSeq : null;

    if (r.isFileEdit) {
      if (r.status === 'running' || r.status === 'streaming' || r.status === 'awaitingApproval') {
        hasUnfinishedEdit = true;
      } else if (r.status === 'succeeded') {
        if (endSeq === null) hasUnknownEditEnd = true;
        else if (endSeq > lastEditEndSeq) lastEditEndSeq = endSeq;
      }
    }

    if (r.isTest && r.suiteKey) {
      const verdict = extractStructuredTestVerdict(r.status, r.meta);
      if (verdict === 'passed' || verdict === 'failed') {
        const orderSeq = endSeq ?? startSeq ?? -1;
        const prev = suites.get(r.suiteKey);
        if (!prev || orderSeq >= prev.orderSeq) {
          suites.set(r.suiteKey, {
            verdict,
            startSeq,
            endSeq,
            orderSeq,
          });
        }
      }
    }
  }

  let anyFailed = false;
  let anyPassing = false;
  let anyCoveringPass = false;
  let anyPassBeforeLastEdit = false;

  for (const rec of suites.values()) {
    if (rec.verdict === 'failed') {
      anyFailed = true;
    } else if (rec.verdict === 'passed') {
      anyPassing = true;
      const canProveOrder = !hasUnfinishedEdit && !hasUnknownEditEnd && rec.startSeq !== null;
      if (lastEditEndSeq < 0) {
        if (canProveOrder) anyCoveringPass = true;
      } else if (canProveOrder && rec.startSeq > lastEditEndSeq) {
        anyCoveringPass = true;
      } else if (rec.endSeq !== null && rec.endSeq < lastEditEndSeq) {
        anyPassBeforeLastEdit = true;
      }
    }
  }

  let verification = 'unverified';
  if (anyFailed) verification = 'verifiedFailed';
  else if (hasUnfinishedEdit || hasUnknownEditEnd) verification = 'unverified';
  else if (lastEditEndSeq >= 0 && anyPassBeforeLastEdit && !anyCoveringPass) verification = 'needsRetest';
  else if (anyCoveringPass) verification = 'verifiedPassed';
  else if (anyPassing && lastEditEndSeq >= 0) verification = 'unverified';

  return {
    verification,
    lastEditEndSeq,
    hasUnfinishedEdit,
    hasUnknownEditEnd,
    suites: Object.fromEntries(suites.entries()),
  };
}

export function isPlanOnlyPrompt(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return PLAN_ONLY_PATTERNS.some((re) => re.test(s));
}

export function isDelegatedExecutionPrompt(text) {
  const s = String(text ?? '').trim();
  if (!s || isPlanOnlyPrompt(s)) return false;
  return DELEGATED_EXEC_PATTERNS.some((re) => re.test(s));
}

export function buildTaskKey(sessionId, turn, userRequestSeq = 0) {
  return `${String(sessionId)}::turn:${String(turn)}::req:${String(userRequestSeq)}`;
}

/**
 * Three-state persistent store: `reserved -> committed | failed | unknown`.
 * Refuses blind replay whenever a record is `reserved`, `committed`, or `unknown`.
 */
export class PersistentGuardStore {
  constructor(filePath = '') {
    this.filePath = String(filePath ?? '').trim();
    this.records = {};
    this.available = false;
    this.lastError = '';
    this.load();
  }

  load() {
    if (!this.filePath) {
      this.available = false;
      this.lastError = 'stateFilePath-missing';
      return;
    }
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.records && typeof parsed.records === 'object') {
          this.records = { ...parsed.records };
        }
      }
      this.available = true;
      this.lastError = '';
    } catch (err) {
      this.available = false;
      this.lastError = String(err?.message ?? err);
    }
  }

  getRecord(key) {
    return this.records[key] ?? null;
  }

  canReserve(key, maxFollowUps = 1) {
    if (!this.available) return { ok: false, reason: 'persistence-unavailable' };
    const rec = this.getRecord(key);
    if (!rec) return { ok: maxFollowUps > 0, reason: maxFollowUps > 0 ? 'ready' : 'limit-zero' };
    if (rec.status === 'reserved' || rec.status === 'committed' || rec.status === 'unknown') {
      return { ok: false, reason: `already-${rec.status}` };
    }
    if (Number(rec.attempts ?? 0) >= maxFollowUps) {
      return { ok: false, reason: 'follow-up-limit-reached' };
    }
    return { ok: true, reason: 'retry-after-explicit-pre-splice-failure' };
  }

  _persistAtomic() {
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 2, records: this.records, updatedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8',
    );
    fs.renameSync(tmp, this.filePath);
  }

  reserve(key) {
    if (!this.available) return false;
    const prev = this.records[key];
    this.records[key] = {
      status: 'reserved',
      attempts: Number(prev?.attempts ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    try {
      this._persistAtomic();
      return true;
    } catch (err) {
      this.available = false;
      this.lastError = String(err?.message ?? err);
      return false;
    }
  }

  settle(key, status, detail = '') {
    const prev = this.records[key] ?? { attempts: 1 };
    this.records[key] = {
      ...prev,
      status,
      detail,
      updatedAt: new Date().toISOString(),
    };
    try {
      this._persistAtomic();
      return true;
    } catch (err) {
      this.available = false;
      this.lastError = String(err?.message ?? err);
      return false;
    }
  }
}

/**
 * Pure fail-closed decision engine.
 * Reports exact `missingSignals` whenever a required host signal is absent.
 */
export function decideFollowUp(input) {
  const config = { ...DEFAULT_CONFIG, ...(input?.config ?? {}) };
  if (!config.enabled) return { inject: false, reason: 'disabled', missingSignals: [] };
  if (input?.signal?.aborted) return { inject: false, reason: 'cancelled', missingSignals: [] };

  const missingSignals = [];
  if (typeof input?.sessionId !== 'string' || !input.sessionId) missingSignals.push('sessionId');
  if (!Number.isInteger(input?.turn)) missingSignals.push('turn');
  if (typeof input?.delegatedExecution !== 'boolean') missingSignals.push('delegatedExecution');
  if (typeof input?.hasPendingApproval !== 'boolean') missingSignals.push('approvalState');
  if (typeof input?.hasGoalActive !== 'boolean') missingSignals.push('goalState');
  if (typeof input?.hasQueuedSteer !== 'boolean') missingSignals.push('steerState');
  if (config.requireBudgetSignal && typeof input?.hasBudget !== 'boolean') missingSignals.push('budgetState');
  if (typeof input?.hasSideEffectAction !== 'boolean') missingSignals.push('sideEffectState');
  if (typeof input?.canInjectNextStep !== 'boolean') missingSignals.push('inboxInjectCapability');

  if (missingSignals.length > 0) {
    return { inject: false, reason: 'missing-host-signals', missingSignals };
  }
  if (!input.canInjectNextStep) return { inject: false, reason: 'inbox-unavailable', missingSignals: [] };
  if (!input.delegatedExecution) return { inject: false, reason: 'not-delegated', missingSignals: [] };
  if (isPlanOnlyPrompt(input.userPrompt)) return { inject: false, reason: 'plan-only', missingSignals: [] };
  if (input.hasPendingApproval) return { inject: false, reason: 'awaiting-approval', missingSignals: [] };
  if (input.hasGoalActive) return { inject: false, reason: 'goal-driver-active', missingSignals: [] };
  if (input.hasQueuedSteer) return { inject: false, reason: 'user-steer-pending', missingSignals: [] };
  if (config.requireBudgetSignal && !input.hasBudget) return { inject: false, reason: 'budget-exhausted', missingSignals: [] };
  if (input.hasSideEffectAction) return { inject: false, reason: 'side-effect-blocked-in-code', missingSignals: [] };

  const todos = Array.isArray(input.todos) ? input.todos : [];
  const unfinishedTodos = todos.filter((t) => t && t.status !== 'completed');
  const tl = input.verificationTimeline ?? evaluateVerificationTimeline([]);
  const hasUnverifiedOrFailedEdit =
    tl.lastEditEndSeq >= 0 && tl.verification !== 'verifiedPassed';
  const hasStandaloneFailedTest = tl.verification === 'verifiedFailed';

  if (unfinishedTodos.length === 0 && !hasUnverifiedOrFailedEdit && !hasStandaloneFailedTest) {
    return { inject: false, reason: 'no-gap', missingSignals: [] };
  }

  const taskKey = buildTaskKey(input.sessionId, input.turn, input.userRequestSeq ?? 0);
  const reasons = [];
  if (unfinishedTodos.length > 0) {
    const names = unfinishedTodos.slice(0, 3).map((t) => String(t.content ?? '').slice(0, 40)).join('；');
    reasons.push(`仍有 ${unfinishedTodos.length} 项未完成待办（${names}）`);
  }
  if (tl.verification === 'verifiedFailed') reasons.push('存在未通过的测试套件');
  else if (tl.verification === 'needsRetest') reasons.push('测试通过后又修改了文件，需复测');
  else if (hasUnverifiedOrFailedEdit) reasons.push('修改文件后尚无可靠测试通过证据');

  const message = [
    '【程序补检（每任务仅限 1 次）】' + reasons.join('，') + '。',
    '仅核实上述未完成项或运行必要只读检查/相关测试；',
    '若无可行验证方式，直接如实报告限制与「未验证」项并结束，禁止虚报已完成或重做已产生副作用的操作。',
  ].join('\n');

  return { inject: true, reason: 'gap-detected', taskKey, message, missingSignals: [] };
}

/**
 * Real rc.2 Cordis host state tracker fed directly by durable `session/event`,
 * `agent/inbox/inserted`, `ctx.goals`, `ctx.approval`, and `ctx.budget`.
 * NO mock `ctx.readGuardState` stub is used or required.
 */
function createSessionTracker() {
  return {
    turn: null,
    userRequestSeq: 0,
    userPrompt: '',
    delegatedExecution: false,
    todos: [],
    pendingApprovals: new Set(),
    hasSideEffectAction: false,
    queuedUserSteer: false,
    openTools: new Map(), // callId -> record
    toolRecords: [],
  };
}

function extractTextFromMessage(message) {
  if (!message) return '';
  if (typeof message.text === 'string') return message.text;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

export const name = 'dsh-codex-guard';
export const inject = ['agents', 'sessions'];

/**
 * Cordis plugin entry point verified against real phone dsh 0.3.0-rc.2:
 * - `dsh-agent-loop/lib/index.js:995-1003` (`agent/turn-stopping` serial, checks `inbox.nextStep.length`)
 * - `dsh-agent/lib/index.js` (`agentEvents` injects `{ ...payload, agent }`)
 * - `dsh-goal-round-driver/lib/index.js` (`ctx.goals.get(agent)`)
 */
export function apply(ctx, userConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...userConfig };
  const diagnostics = [];
  const logDiag = (entry) => {
    diagnostics.push({ at: new Date().toISOString(), ...entry });
    if (diagnostics.length > 50) diagnostics.shift();
    ctx.logger?.info?.(`dsh-codex-guard: ${entry.reason}${entry.missingSignals?.length ? ' missing=' + entry.missingSignals.join(',') : ''}`);
  };

  if (!config.enabled) {
    return { disabled: true, store: null, diagnostics };
  }

  const store = new PersistentGuardStore(config.stateFilePath);
  if (!store.available) {
    logDiag({ reason: 'persistence-unavailable', detail: store.lastError, missingSignals: ['stateFilePath'] });
    return { disabled: true, reason: 'persistence-unavailable', store, diagnostics };
  }

  const trackers = new Map(); // sessionId -> tracker
  const inFlightKeys = new Set();

  const trackerFor = (sessionId) => {
    let t = trackers.get(sessionId);
    if (!t) {
      t = createSessionTracker();
      trackers.set(sessionId, t);
    }
    return t;
  };

  const onSessionEvent = (session, event) => {
    if (!session?.id || !event?.type) return;
    const tr = trackerFor(session.id);
    const data = event.data ?? {};
    switch (event.type) {
      case 'turn/start':
        tr.turn = Number.isInteger(data.turn) ? data.turn : tr.turn;
        tr.todos = [];
        tr.hasSideEffectAction = false;
        tr.queuedUserSteer = false;
        tr.openTools.clear();
        tr.toolRecords = [];
        break;
      case 'user/message': {
        const text = extractTextFromMessage(data.message ?? data);
        const srcKind = data.source?.kind ?? 'user';
        if (srcKind === 'user' && text) {
          tr.userRequestSeq = Number.isInteger(event.seq) ? event.seq : tr.userRequestSeq;
          tr.userPrompt = text;
          tr.delegatedExecution = isDelegatedExecutionPrompt(text);
        }
        break;
      }
      case 'todo/write':
        if (Array.isArray(data.todos)) tr.todos = data.todos;
        break;
      case 'approval/request':
        if (data.id) tr.pendingApprovals.add(data.id);
        break;
      case 'approval/outcome':
        if (data.id) tr.pendingApprovals.delete(data.id);
        break;
      case 'tool/call': {
        const callId = data.callId ?? data.id ?? `seq:${event.seq}`;
        const toolName = data.name ?? '';
        const info = classifyToolCall(toolName, data.arguments);
        if (info.isSideEffect) tr.hasSideEffectAction = true;
        const rec = {
          callId,
          name: toolName,
          startSeq: Number.isInteger(event.seq) ? event.seq : null,
          endSeq: null,
          status: 'running',
          meta: null,
          ...info,
        };
        tr.openTools.set(callId, rec);
        tr.toolRecords.push(rec);
        break;
      }
      case 'tool/result': {
        const callId = data.message?.toolCallId ?? data.callId;
        const rec = callId ? tr.openTools.get(callId) : null;
        if (rec) {
          rec.endSeq = Number.isInteger(event.seq) ? event.seq : null;
          rec.status = data.message?.isError ? 'failed' : 'succeeded';
          rec.meta = data.meta ?? null;
          tr.openTools.delete(callId);
        }
        break;
      }
      case 'turn/end':
        tr.pendingApprovals.clear();
        tr.queuedUserSteer = false;
        break;
      default:
        break;
    }
  };

  const onInboxInserted = ({ agent, message } = {}) => {
    const sid = agent?.session?.id ?? agent?.id;
    if (!sid || !message) return;
    if (message.source?.kind === 'user') {
      trackerFor(sid).queuedUserSteer = true;
    }
  };

  const readLiveHostSnapshot = (agent, payload) => {
    const session = agent?.session;
    const sessionId = session?.id ?? agent?.id;
    const tr = sessionId ? trackers.get(sessionId) : null;
    const goalsSvc = ctx.get?.('goals') ?? ctx.goals;
    const budgetSvc = ctx.get?.('budget') ?? ctx.budget;

    let hasGoalActive;
    if (goalsSvc && typeof goalsSvc.get === 'function') {
      const g = goalsSvc.get(agent);
      hasGoalActive = Boolean(g && g.phase === 'active' && g.activation === 'armed');
    }

    let hasBudget;
    if (budgetSvc && typeof budgetSvc.hasRemaining === 'function') {
      hasBudget = Boolean(budgetSvc.hasRemaining(agent));
    } else if (!config.requireBudgetSignal) {
      hasBudget = true;
    }

    const canInjectNextStep =
      typeof agent?.inbox?.splice === 'function' && Array.isArray(agent?.inbox?.nextStep);

    const hasQueuedSteer = tr
      ? (tr.queuedUserSteer || (canInjectNextStep && agent.inbox.nextStep.some((m) => m?.source?.kind === 'user')))
      : undefined;

    return {
      sessionId,
      turn: payload?.turn ?? tr?.turn,
      userRequestSeq: tr?.userRequestSeq ?? 0,
      userPrompt: tr?.userPrompt ?? '',
      delegatedExecution: tr ? tr.delegatedExecution : undefined,
      hasPendingApproval: tr ? tr.pendingApprovals.size > 0 : undefined,
      hasGoalActive,
      hasQueuedSteer,
      hasBudget,
      hasSideEffectAction: tr ? tr.hasSideEffectAction : undefined,
      canInjectNextStep,
      todos: tr?.todos ?? [],
      verificationTimeline: evaluateVerificationTimeline(tr?.toolRecords ?? []),
    };
  };

  const onTurnStopping = async (payload = {}) => {
    const agent = payload.agent;
    if (!agent) {
      logDiag({ reason: 'missing-agent-payload', missingSignals: ['agent'] });
      return;
    }
    const snap = readLiveHostSnapshot(agent, payload);
    const decision = decideFollowUp({ config, signal: payload.signal, ...snap });
    if (!decision.inject) {
      logDiag({ reason: decision.reason, missingSignals: decision.missingSignals });
      return;
    }

    // Re-check latest state immediately before reserving/injecting.
    if (payload.signal?.aborted || inFlightKeys.has(decision.taskKey)) {
      logDiag({ reason: 'aborted-or-concurrent', missingSignals: [] });
      return;
    }
    const recheck = readLiveHostSnapshot(agent, payload);
    const reDecision = decideFollowUp({ config, signal: payload.signal, ...recheck });
    if (!reDecision.inject) {
      logDiag({ reason: `recheck:${reDecision.reason}`, missingSignals: reDecision.missingSignals });
      return;
    }

    const canRes = store.canReserve(decision.taskKey, config.maxFollowUpsPerTask);
    if (!canRes.ok) {
      logDiag({ reason: canRes.reason, missingSignals: [] });
      return;
    }

    inFlightKeys.add(decision.taskKey);
    try {
      if (!store.reserve(decision.taskKey)) {
        logDiag({ reason: 'reserve-write-failed', missingSignals: ['stateFilePath'] });
        return;
      }
      try {
        agent.inbox.splice('next-step', agent.inbox.nextStep.length, 0, [{
          role: 'user',
          source: { kind: config.sourceKind },
          content: [{ type: 'text', text: decision.message }],
        }]);
        store.settle(decision.taskKey, 'committed');
        logDiag({ reason: 'committed', taskKey: decision.taskKey, missingSignals: [] });
      } catch (err) {
        // Unclear whether splice mutated inbox before throwing; fail closed (no blind replay).
        store.settle(decision.taskKey, 'unknown', String(err?.message ?? err));
        logDiag({ reason: 'inject-outcome-unknown', taskKey: decision.taskKey, missingSignals: [] });
      }
    } finally {
      inFlightKeys.delete(decision.taskKey);
    }
  };

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', onSessionEvent);
    ctx.on('agent/inbox/inserted', onInboxInserted);
    ctx.on('agent/turn-stopping', onTurnStopping);
    ctx.on('agent/disposed', ({ agent } = {}) => {
      const sid = agent?.session?.id ?? agent?.id;
      if (sid) trackers.delete(sid);
    });
  }

  return { disabled: false, store, diagnostics, onSessionEvent, onInboxInserted, onTurnStopping };
}
