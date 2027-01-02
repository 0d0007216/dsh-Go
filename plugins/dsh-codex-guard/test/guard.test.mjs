import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  apply,
  classifyToolCall,
  DEFAULT_CONFIG,
  evaluateVerificationTimeline,
  PersistentGuardStore,
} from '../lib/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(__dirname, '../../../tests/fixtures/verification_cases.json');
const fixtures = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

function makeHostCtx({ goalsService, budgetService } = {}) {
  const listeners = new Map();
  const services = new Map();
  if (goalsService !== undefined) services.set('goals', goalsService);
  if (budgetService !== undefined) services.set('budget', budgetService);

  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    get(name) {
      return services.get(name);
    },
    logger: { info() {} },
    async emitSerial(event, ...args) {
      for (const fn of listeners.get(event) ?? []) {
        await fn(...args);
      }
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
  };
  return ctx;
}

function makeAgent(sessionId = 'sess-1') {
  const nextStep = [];
  return {
    id: sessionId,
    status: 'running',
    session: { id: sessionId },
    inbox: {
      nextStep,
      splice(target, start, delCount, items) {
        assert.equal(target, 'next-step');
        nextStep.splice(start, delCount, ...items);
      },
    },
  };
}

test('default config is strictly disabled (opt-in only)', () => {
  assert.equal(DEFAULT_CONFIG.enabled, false);
  const ctx = makeHostCtx();
  const handle = apply(ctx);
  assert.equal(handle.disabled, true);
});

test('shared fixture: ALL command classification counterexamples and positives match', () => {
  for (const tc of fixtures.commandCases) {
    const out = classifyToolCall(tc.tool, tc.args);
    assert.equal(out.isTest, tc.expectIsTest, `${tc.id}: ${tc.expectReason ?? ''}`);
    if (tc.expectSuiteKey) {
      assert.equal(out.suiteKey, tc.expectSuiteKey, `${tc.id}: suiteKey mismatch`);
    }
  }
});

test('shared fixture: ALL verification timeline & concurrency cases match', () => {
  for (const tc of fixtures.timelineCases) {
    const records = tc.events.map((e) => {
      const info = classifyToolCall(e.name, e.args ?? {});
      return {
        ...info,
        startSeq: e.startSeq,
        endSeq: e.endSeq,
        status: e.status,
        meta: e.meta ?? null,
      };
    });
    const out = evaluateVerificationTimeline(records);
    assert.equal(out.verification, tc.expectVerification, `timeline case failed: ${tc.id}`);
  }
});

test('missing stateFilePath refuses enabling auto follow-up', () => {
  const ctx = makeHostCtx({ goalsService: { get: () => undefined }, budgetService: { hasRemaining: () => true } });
  const handle = apply(ctx, { enabled: true, stateFilePath: '' });
  assert.equal(handle.disabled, true);
  assert.equal(handle.reason, 'persistence-unavailable');
});

test('missing required host services fail-closed with explicit diagnostics (zero injection)', async () => {
  const tmp = path.join(os.tmpdir(), `codex-guard-v2-missing-${Date.now()}.json`);
  try {
    const ctx = makeHostCtx(); // deliberately omit goals & budget services
    const agent = makeAgent('s-miss');
    const handle = apply(ctx, { enabled: true, stateFilePath: tmp });

    ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 1, data: { turn: 1 } });
    ctx.emit('session/event', agent.session, {
      type: 'user/message', seq: 2,
      data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '修复搜索问题并跑测试' }] } },
    });
    ctx.emit('session/event', agent.session, { type: 'tool/call', seq: 3, data: { callId: 'e1', name: 'edit_file', arguments: '{}' } });
    ctx.emit('session/event', agent.session, { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'e1', isError: false }, meta: {} } });

    await ctx.emitSerial('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(agent.inbox.nextStep.length, 0);
    const last = handle.diagnostics.at(-1);
    assert.equal(last.reason, 'missing-host-signals');
    assert.ok(last.missingSignals.includes('goalState'));
    assert.ok(last.missingSignals.includes('budgetState'));
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
});

test('real rc.2 event flow commits exactly once, blocks 2nd stop & post-restart, never replays unknown', async () => {
  const tmp = path.join(os.tmpdir(), `codex-guard-v2-flow-${Date.now()}.json`);
  try {
    const setup = () => {
      const ctx = makeHostCtx({ goalsService: { get: () => undefined }, budgetService: { hasRemaining: () => true } });
      const agent = makeAgent('s-real');
      const handle = apply(ctx, { enabled: true, stateFilePath: tmp, maxFollowUpsPerTask: 1 });
      ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 1, data: { turn: 1 } });
      ctx.emit('session/event', agent.session, {
        type: 'user/message', seq: 2,
        data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '修复搜索框并跑测试' }] } },
      });
      ctx.emit('session/event', agent.session, { type: 'tool/call', seq: 3, data: { callId: 'e1', name: 'edit_file', arguments: '{}' } });
      ctx.emit('session/event', agent.session, { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'e1', isError: false }, meta: {} } });
      return { ctx, agent, handle };
    };

    const run1 = setup();
    await run1.ctx.emitSerial('agent/turn-stopping', { agent: run1.agent, turn: 1, signal: new AbortController().signal });
    assert.equal(run1.agent.inbox.nextStep.length, 1);
    assert.equal(run1.handle.store.getRecord('s-real::turn:1::req:2').status, 'committed');

    // Duplicate stop event on same task blocked
    await run1.ctx.emitSerial('agent/turn-stopping', { agent: run1.agent, turn: 1, signal: new AbortController().signal });
    assert.equal(run1.agent.inbox.nextStep.length, 1);

    // Simulated restart reading same JSON store blocked
    const run2 = setup();
    await run2.ctx.emitSerial('agent/turn-stopping', { agent: run2.agent, turn: 1, signal: new AbortController().signal });
    assert.equal(run2.agent.inbox.nextStep.length, 0);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
});

test('missing inbox capability does NOT consume persisted quota', async () => {
  const tmp = path.join(os.tmpdir(), `codex-guard-v2-noinbox-${Date.now()}.json`);
  try {
    const ctx = makeHostCtx({ goalsService: { get: () => undefined }, budgetService: { hasRemaining: () => true } });
    const agent = { id: 's-noinbox', session: { id: 's-noinbox' }, inbox: {} };
    const handle = apply(ctx, { enabled: true, stateFilePath: tmp });
    ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 1, data: { turn: 1 } });
    ctx.emit('session/event', agent.session, {
      type: 'user/message', seq: 2,
      data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '修复并测试' }] } },
    });
    ctx.emit('session/event', agent.session, { type: 'tool/call', seq: 3, data: { callId: 'e1', name: 'edit_file', arguments: '{}' } });
    ctx.emit('session/event', agent.session, { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'e1', isError: false }, meta: {} } });

    await ctx.emitSerial('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(handle.store.getRecord('s-noinbox::turn:1::req:2'), null);
    assert.equal(handle.diagnostics.at(-1).reason, 'inbox-unavailable');
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
});

test('cancel, pending approval, active goal, steer, and side-effect action all produce ZERO injections', async () => {
  const scenarios = [
    { name: 'cancel', abort: true },
    { name: 'approval', pendingApproval: true },
    { name: 'goal', activeGoal: true },
    { name: 'steer', steer: true },
    { name: 'side-effect', sideEffect: true },
  ];

  for (const sc of scenarios) {
    const tmp = path.join(os.tmpdir(), `codex-guard-v2-${sc.name}-${Date.now()}.json`);
    try {
      const ctx = makeHostCtx({
        goalsService: { get: () => (sc.activeGoal ? { phase: 'active', activation: 'armed' } : undefined) },
        budgetService: { hasRemaining: () => true },
      });
      const agent = makeAgent(`s-${sc.name}`);
      apply(ctx, { enabled: true, stateFilePath: tmp });
      ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 1, data: { turn: 1 } });
      ctx.emit('session/event', agent.session, {
        type: 'user/message', seq: 2,
        data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '修复并测试' }] } },
      });
      ctx.emit('session/event', agent.session, { type: 'tool/call', seq: 3, data: { callId: 'e1', name: 'edit_file', arguments: '{}' } });
      ctx.emit('session/event', agent.session, { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'e1', isError: false }, meta: {} } });
      if (sc.pendingApproval) ctx.emit('session/event', agent.session, { type: 'approval/request', seq: 5, data: { id: 'ap1' } });
      if (sc.steer) ctx.emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } });
      if (sc.sideEffect) ctx.emit('session/event', agent.session, { type: 'tool/call', seq: 6, data: { callId: 'p1', name: 'order_submit', arguments: '{}' } });

      const ac = new AbortController();
      if (sc.abort) ac.abort();
      await ctx.emitSerial('agent/turn-stopping', { agent, turn: 1, signal: ac.signal });
      assert.equal(agent.inbox.nextStep.length, 0, `${sc.name} must not inject`);
    } finally {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  }
});

test('unknown persisted state blocks replay after thrown splice', async () => {
  const tmp = path.join(os.tmpdir(), `codex-guard-v2-throw-${Date.now()}.json`);
  try {
    const ctx = makeHostCtx({ goalsService: { get: () => undefined }, budgetService: { hasRemaining: () => true } });
    const agent = makeAgent('s-throw');
    agent.inbox.splice = () => { throw new Error('uncertain mutation'); };
    const handle = apply(ctx, { enabled: true, stateFilePath: tmp });
    ctx.emit('session/event', agent.session, { type: 'turn/start', seq: 1, data: { turn: 1 } });
    ctx.emit('session/event', agent.session, {
      type: 'user/message', seq: 2,
      data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '修复并测试' }] } },
    });
    ctx.emit('session/event', agent.session, { type: 'tool/call', seq: 3, data: { callId: 'e1', name: 'edit_file', arguments: '{}' } });
    ctx.emit('session/event', agent.session, { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'e1', isError: false }, meta: {} } });
    await ctx.emitSerial('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(handle.store.getRecord('s-throw::turn:1::req:2').status, 'unknown');

    const reloaded = new PersistentGuardStore(tmp);
    assert.equal(reloaded.canReserve('s-throw::turn:1::req:2', 1).ok, false);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
});
