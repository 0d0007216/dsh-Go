import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  apply,
  classifyToolCall,
  decideFollowUp,
  isPlanOnlyPrompt,
  PersistentGuardStore,
} from '../lib/index.js';

function makeFakeAgent() {
  const nextStep = [];
  return {
    id: 'agent-test',
    inbox: {
      nextStep,
      splice(target, start, delCount, items) {
        assert.equal(target, 'next-step');
        nextStep.splice(start, delCount, ...items);
      },
    },
  };
}

test('plan-only requests are never forced into execution follow-up', () => {
  assert.equal(isPlanOnlyPrompt('先给我方案，别改文件'), true);
  assert.equal(isPlanOnlyPrompt('帮我修复两个 bug 并跑测试'), false);
  const res = decideFollowUp({
    sessionId: 's1',
    turn: 1,
    userPrompt: '先给我方案，别改文件',
    delegatedExecution: true,
    todos: [{ content: 'fix bug', status: 'pending' }],
  });
  assert.equal(res.inject, false);
  assert.equal(res.reason, 'plan-only');
});

test('casual chat / non-delegated turns skip follow-up', () => {
  const res = decideFollowUp({
    sessionId: 's1',
    turn: 1,
    userPrompt: '你好',
    delegatedExecution: false,
    todos: [{ content: 'old', status: 'pending' }],
  });
  assert.equal(res.inject, false);
  assert.equal(res.reason, 'not-delegated');
});

test('delegated edit without test injects exactly one bounded follow-up forbidding side effects', () => {
  const tmp = path.join(os.tmpdir(), `codex-guard-${Date.now()}-1.json`);
  try {
    const agent = makeFakeAgent();
    const handlers = {};
    const ctx = {
      on(ev, fn) { handlers[ev] = fn; },
      async readGuardState() {
        return {
          sessionId: 's-demo',
          turn: 2,
          userRequestSeq: 10,
          userPrompt: '修复搜索问题并跑测试',
          delegatedExecution: true,
          lastFileEditSeq: 15,
          lastTestPassSeq: -1,
          todos: [{ content: '跑测试', status: 'pending' }],
        };
      },
    };
    apply(ctx, { enabled: true, stateFilePath: tmp, maxFollowUpsPerTask: 1 });
    assert.equal(typeof handlers['agent/turn-stopping'], 'function');

    return (async () => {
      await handlers['agent/turn-stopping']({ agent, turn: 2, signal: new AbortController().signal });
      assert.equal(agent.inbox.nextStep.length, 1);
      const txt = agent.inbox.nextStep[0].content[0].text;
      assert.match(txt, /不重复任何有副作用操作/);
      assert.match(txt, /未完成待办/);

      // Second stop on the same task must NOT inject again.
      await handlers['agent/turn-stopping']({ agent, turn: 2, signal: new AbortController().signal });
      assert.equal(agent.inbox.nextStep.length, 1);

      // Simulated restart reading the persisted state file MUST still refuse a second follow-up.
      const agentAfterRestart = makeFakeAgent();
      const handlers2 = {};
      apply({ on: (ev, fn) => { handlers2[ev] = fn; }, readGuardState: ctx.readGuardState }, { enabled: true, stateFilePath: tmp, maxFollowUpsPerTask: 1 });
      await handlers2['agent/turn-stopping']({ agent: agentAfterRestart, turn: 2, signal: new AbortController().signal });
      assert.equal(agentAfterRestart.inbox.nextStep.length, 0);
    })();
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
});

test('cancel, pending approval, active goal, steer, budget exhausted, and side-effect all suppress follow-up', () => {
  const base = {
    sessionId: 's1',
    turn: 3,
    delegatedExecution: true,
    userPrompt: '修完跑测试',
    lastFileEditSeq: 12,
    lastTestPassSeq: -1,
  };
  const aborted = new AbortController();
  aborted.abort();

  assert.equal(decideFollowUp({ ...base, signal: aborted.signal }).reason, 'cancelled');
  assert.equal(decideFollowUp({ ...base, hasPendingApproval: true }).reason, 'awaiting-approval');
  assert.equal(decideFollowUp({ ...base, hasGoalActive: true }).reason, 'goal-driver-active');
  assert.equal(decideFollowUp({ ...base, hasQueuedSteer: true }).reason, 'user-steer-pending');
  assert.equal(decideFollowUp({ ...base, hasBudget: false }).reason, 'budget-exhausted');
  assert.equal(decideFollowUp({ ...base, hasSideEffectPending: true }).reason, 'side-effect-confirmation-needed');
});

test('disabled config cleanly turns plugin into a no-op', () => {
  let registered = false;
  const res = apply({ on() { registered = true; } }, { enabled: false });
  assert.equal(res.disabled, true);
  assert.equal(registered, false);
});

test('re-edit after passing test triggers follow-up; passing test after last edit does not', () => {
  const needsRetest = decideFollowUp({
    sessionId: 's1',
    turn: 4,
    delegatedExecution: true,
    userPrompt: '修复并测试',
    lastFileEditSeq: 20,
    lastTestPassSeq: 18,
  });
  assert.equal(needsRetest.inject, true);

  const passed = decideFollowUp({
    sessionId: 's1',
    turn: 4,
    delegatedExecution: true,
    userPrompt: '修复并测试',
    lastFileEditSeq: 20,
    lastTestPassSeq: 25,
    todos: [{ content: '跑测试', status: 'completed' }],
  });
  assert.equal(passed.inject, false);
  assert.equal(passed.reason, 'no-gap');
});

test('classifyToolCall recognizes edits, tests, and side-effect tools', () => {
  assert.equal(classifyToolCall('edit_file', '{}').isFileEdit, true);
  assert.equal(classifyToolCall('bash', '{"command":"node --test test.mjs"}').isTest, true);
  assert.equal(classifyToolCall('bash', '{"command":"ls -la"}').isTest, false);
  assert.equal(classifyToolCall('order_submit', '{}').isSideEffect, true);
});

test('PersistentGuardStore survives corrupt file gracefully', () => {
  const tmp = path.join(os.tmpdir(), `codex-guard-corrupt-${Date.now()}.json`);
  try {
    fs.writeFileSync(tmp, '{broken', 'utf8');
    const store = new PersistentGuardStore(tmp);
    assert.equal(store.get('k'), 0);
    assert.equal(store.increment('k'), 1);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
});
