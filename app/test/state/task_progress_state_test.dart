import 'package:dsh_app/state/settings_state.dart';
import 'package:dsh_app/state/task_progress_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_test/flutter_test.dart';

ToolChatItem _tool({
  required String name,
  required int seq,
  String callId = 'same-id',
  String arguments = '{}',
  ToolStatus status = ToolStatus.succeeded,
  String resultText = '',
}) {
  return ToolChatItem(
    callId: callId,
    name: name,
    arguments: arguments,
    status: status,
    seq: seq,
    callSeq: seq,
    resultParts: resultText.isEmpty ? const [] : [TextPart(resultText)],
  );
}

TurnTrace _turn(int turn, {required int startSeq, DateTime? start, DateTime? end}) {
  return TurnTrace(
    turn: turn,
    startSeq: startSeq,
    start: start ?? DateTime(2027, 1, 2, 12, 0, 0),
    end: end,
    spans: const [],
  );
}

void main() {
  test('casual chat and plan-only turns return null (card stays hidden)', () {
    final s = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: const [],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(s, isNull);
  });

  test('tool-only turn never shows a numeric denominator', () {
    final s = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'read_file', seq: 10, status: ToolStatus.running)],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: true,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(s, isNotNull);
    expect(s!.countLabel, isNull);
    expect(s.headline, '正在执行：read_file');
    expect(s.execution, TaskExecutionState.running);
  });

  test('completed todos without test evidence stay unverified (no fake pass)', () {
    final s = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'edit_file', seq: 12)],
      todos: const [TodoItem('修复搜索框', 'completed'), TodoItem('检查空状态', 'completed')],
      turns: [_turn(1, startSeq: 1, end: DateTime(2027, 1, 2, 12, 0, 30))],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(s!.countLabel, '2/2');
    expect(s.execution, TaskExecutionState.completed);
    expect(s.verification, TaskVerificationState.unverified);
    expect(s.verificationLabel, '未验证');
  });

  test('test fail, pass, and re-edit after pass transition cleanly', () {
    final failed = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [
        _tool(name: 'edit_file', seq: 10),
        _tool(name: 'bash', seq: 12, arguments: '{"cmd":"node --test test.mjs"}', status: ToolStatus.failed),
      ],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(failed!.verification, TaskVerificationState.verifiedFailed);

    final passed = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [
        _tool(name: 'edit_file', seq: 10),
        _tool(name: 'bash', seq: 15, arguments: '{"cmd":"node --test test.mjs"}', status: ToolStatus.succeeded),
      ],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(passed!.verification, TaskVerificationState.verifiedPassed);

    final needsRetest = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [
        _tool(name: 'edit_file', seq: 10),
        _tool(name: 'bash', seq: 15, arguments: '{"cmd":"node --test test.mjs"}', status: ToolStatus.succeeded),
        _tool(name: 'edit_file', seq: 20),
      ],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(needsRetest!.verification, TaskVerificationState.needsRetest);
    expect(needsRetest.verificationLabel, '需复测');
  });

  test('non-zero exit code in succeeded shell text is treated as test failure', () {
    final s = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [
        _tool(
          name: 'bash',
          seq: 11,
          arguments: '{"cmd":"flutter test"}',
          status: ToolStatus.succeeded,
          resultText: 'Some tests failed. exit code: 1',
        ),
      ],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(s!.verification, TaskVerificationState.verifiedFailed);
  });

  test('duplicate event seq dedups even when callId repeats; distinct seq kept', () {
    final s = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [
        _tool(name: 'read_file', seq: 10, callId: 'reused-id'),
        _tool(name: 'read_file', seq: 10, callId: 'reused-id'),
        _tool(name: 'edit_file', seq: 11, callId: 'reused-id'),
      ],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(s!.tools.length, 2);
  });

  test('offline, approval, and cancel states are clearly separated', () {
    final offline = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'read_file', seq: 5, status: ToolStatus.running)],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: true,
      stopping: false,
      streamLost: true,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(offline!.execution, TaskExecutionState.offline);
    expect(offline.headline, '连接中断，状态待同步');

    final approval = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'bash', seq: 5, status: ToolStatus.awaitingApproval)],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: true,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: true,
    );
    expect(approval!.execution, TaskExecutionState.awaitingApproval);

    final cancelled = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'edit_file', seq: 5, status: ToolStatus.cancelled)],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(cancelled!.execution, TaskExecutionState.cancelled);
  });

  test('previous turn retained only inside same host and session', () {
    final prev = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'edit_file', seq: 10)],
      todos: const [TodoItem('修搜索', 'completed')],
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    final retained = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: const [],
      todos: null,
      turns: [_turn(2, startSeq: 20)],
      running: true,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
      previous: prev,
    );
    expect(retained, isNotNull);
    expect(retained!.isFromPreviousTurn, isTrue);

    final crossSession = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's2',
      items: const [],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: true,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
      previous: prev,
    );
    expect(crossSession, isNull);
  });

  test('remote host stays hidden when idle and isolates from local host', () {
    final remoteEmpty = deriveTaskProgress(
      hostKey: 'ssh:pc',
      sessionId: 's1',
      items: const [],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(remoteEmpty, isNull);

    final localPrev = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'edit_file', seq: 10)],
      todos: const [TodoItem('本地任务', 'completed')],
      turns: [_turn(1, startSeq: 1)],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    final remoteSwitch = deriveTaskProgress(
      hostKey: 'ssh:pc',
      sessionId: 's1',
      items: const [],
      todos: null,
      turns: [_turn(2, startSeq: 1)],
      running: true,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
      previous: localPrev,
    );
    expect(remoteSwitch, isNull);
  });

  test('taskProgressCardEnabled defaults on and toggles cleanly off for rollback', () {
    const defaults = AppSettings();
    expect(defaults.taskProgressCardEnabled, isTrue);
    final rolledBack = defaults.copyWith(taskProgressCardEnabled: false);
    expect(rolledBack.taskProgressCardEnabled, isFalse);
  });
}
