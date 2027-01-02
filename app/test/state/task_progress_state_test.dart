import 'dart:convert';
import 'dart:io';

import 'package:dsh_app/state/settings_state.dart';
import 'package:dsh_app/state/task_progress_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_test/flutter_test.dart';

ToolChatItem _tool({
  required String name,
  required int callSeq,
  String callId = 'same-id',
  String arguments = '{}',
  ToolStatus status = ToolStatus.succeeded,
  String resultText = '',
  Object? meta,
}) {
  return ToolChatItem(
    callId: callId,
    name: name,
    arguments: arguments,
    status: status,
    seq: callSeq,
    callSeq: callSeq,
    resultParts: resultText.isEmpty ? const [] : [TextPart(resultText)],
    meta: meta,
  );
}

TurnTrace _turn(
  int turn, {
  required int startSeq,
  DateTime? start,
  DateTime? end,
  TurnEndReason? endReason,
}) {
  return TurnTrace(
    turn: turn,
    startSeq: startSeq,
    start: start ?? DateTime(2027, 1, 2, 12, 0, 0),
    end: end,
    endReason: endReason,
    spans: const [],
  );
}

ToolStatus _parseStatus(String s) => switch (s) {
  'succeeded' => ToolStatus.succeeded,
  'failed' => ToolStatus.failed,
  'denied' => ToolStatus.denied,
  'cancelled' => ToolStatus.cancelled,
  'awaitingApproval' => ToolStatus.awaitingApproval,
  _ => ToolStatus.running,
};

TaskVerificationState _parseVerification(String s) => switch (s) {
  'verifiedPassed' => TaskVerificationState.verifiedPassed,
  'verifiedFailed' => TaskVerificationState.verifiedFailed,
  'needsRetest' => TaskVerificationState.needsRetest,
  _ => TaskVerificationState.unverified,
};

void main() {
  final fixtureFile = File('../tests/fixtures/verification_cases.json');
  final fixtures = jsonDecode(fixtureFile.readAsStringSync()) as Map<String, Object?>;

  test('shared fixture: ALL command classification counterexamples and positives match', () {
    final cases = (fixtures['commandCases'] as List).cast<Map<String, Object?>>();
    for (final tc in cases) {
      final id = tc['id'] as String;
      final out = classifyTestToolCall(tc['tool'] as String, tc['args']);
      expect(out.isTest, tc['expectIsTest'], reason: '$id: ${tc['expectReason'] ?? ''}');
      if (tc['expectSuiteKey'] != null) {
        expect(out.suiteKey, tc['expectSuiteKey'], reason: '$id: suiteKey mismatch');
      }
    }
  });

  test('shared fixture: ALL verification timeline & concurrency cases match', () {
    final cases = (fixtures['timelineCases'] as List).cast<Map<String, Object?>>();
    for (final tc in cases) {
      final id = tc['id'] as String;
      final rawEvents = (tc['events'] as List).cast<Map<String, Object?>>();
      final records = rawEvents.map((e) {
        final name = e['name'] as String;
        final info = classifyTestToolCall(name, e['args'] ?? const {});
        return VerificationToolRecord(
          isFileEdit: isFileEditTool(name),
          isTest: info.isTest,
          suiteKey: info.suiteKey,
          status: _parseStatus(e['status'] as String),
          startSeq: e['startSeq'] as int?,
          endSeq: e['endSeq'] as int?,
          meta: e['meta'],
        );
      }).toList();
      final out = evaluateVerificationTimeline(records);
      expect(
        out.verification,
        _parseVerification(tc['expectVerification'] as String),
        reason: 'timeline case failed: $id',
      );
    }
  });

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
      items: [_tool(name: 'read_file', callSeq: 10, status: ToolStatus.running)],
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

  test('duplicate event seq dedups even when callId repeats; distinct seq kept', () {
    final s = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [
        _tool(name: 'read_file', callSeq: 10, callId: 'reused-id'),
        _tool(name: 'read_file', callSeq: 10, callId: 'reused-id'),
        _tool(name: 'edit_file', callSeq: 11, callId: 'reused-id'),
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

  test('Issue 4: single cancelled tool does NOT cancel the whole running turn', () {
    final s = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [
        _tool(name: 'read_file', callSeq: 5, callId: 'c1', status: ToolStatus.cancelled),
        _tool(name: 'edit_file', callSeq: 6, callId: 'c2', status: ToolStatus.running),
      ],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: true,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(s!.execution, TaskExecutionState.running);
    expect(s.executionLabel, '进行中');
  });

  test('Issue 4: stopping while running is distinct from confirmed whole-turn cancel', () {
    final stoppingState = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'edit_file', callSeq: 5, callId: 'c1', status: ToolStatus.running)],
      todos: null,
      turns: [_turn(1, startSeq: 1)],
      running: true,
      stopping: true,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(stoppingState!.execution, TaskExecutionState.stopping);
    expect(stoppingState.executionLabel, '正在停止');

    final cancelledState = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'edit_file', callSeq: 5, callId: 'c1', status: ToolStatus.cancelled)],
      todos: null,
      turns: [
        _turn(
          1,
          startSeq: 1,
          end: DateTime(2027, 1, 2, 12, 0, 5),
          endReason: const TurnEndReason('aborted', cancelCause: 'user'),
        ),
      ],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(cancelledState!.execution, TaskExecutionState.cancelled);
    expect(cancelledState.executionLabel, '已取消');
  });

  test('Issue 4: offline disconnect transitions cleanly back after reconnect', () {
    final offline = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'read_file', callSeq: 5, status: ToolStatus.running)],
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

    final recovered = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'read_file', callSeq: 5, status: ToolStatus.succeeded)],
      todos: null,
      turns: [_turn(1, startSeq: 1, end: DateTime(2027, 1, 2, 12, 0, 8))],
      running: false,
      stopping: false,
      streamLost: false,
      resyncing: false,
      hasOpenApproval: false,
    );
    expect(recovered!.execution, TaskExecutionState.completed);
  });

  test('previous turn retained only inside same host and session; remote stays isolated', () {
    final prev = deriveTaskProgress(
      hostKey: 'local',
      sessionId: 's1',
      items: [_tool(name: 'edit_file', callSeq: 10)],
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
      previous: prev,
    );
    expect(remoteSwitch, isNull);
  });

  test('taskProgressCardEnabled defaults on and toggles cleanly off for rollback', () {
    const defaults = AppSettings();
    expect(defaults.taskProgressCardEnabled, isTrue);
    expect(defaults.copyWith(taskProgressCardEnabled: false).taskProgressCardEnabled, isFalse);
  });
}
