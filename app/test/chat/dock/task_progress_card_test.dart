import 'package:dsh_app/state/task_progress_state.dart';
import 'package:dsh_app/ui/chat/dock/task_progress_card.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../support/harness.dart';

void main() {
  setUpAll(() async {
    await loadTestFonts();
  });

  testWidgets('renders todo count, verification badge, and expands checklist', (tester) async {
    final snapshot = TaskProgressSnapshot(
      hostKey: 'local',
      sessionId: 's1',
      turnIndex: 1,
      execution: TaskExecutionState.completed,
      verification: TaskVerificationState.needsRetest,
      todos: const [
        TodoItem('复现搜索问题', 'completed'),
        TodoItem('检查空结果页', 'completed'),
      ],
      tools: const [
        TaskToolAction(
          dedupKey: 'local|s1|1|10',
          name: 'edit_file',
          status: ToolStatus.succeeded,
          eventSeq: 10,
          isFileEdit: true,
          isTest: false,
        ),
      ],
      startedAt: DateTime(2027, 1, 2, 12, 0, 0),
      endedAt: DateTime(2027, 1, 2, 12, 0, 12),
      clockSkew: Duration.zero,
      hasFileEdits: true,
      isFromPreviousTurn: false,
    );

    await tester.pumpWidget(
      testApp(Scaffold(body: Center(child: TaskProgressCard(snapshot: snapshot)))),
    );
    expect(find.textContaining('2/2'), findsOneWidget);
    expect(find.text('需复测'), findsOneWidget);

    await tester.tap(find.byType(InkWell).first);
    await tester.pumpAndSettle();
    expect(find.text('复现搜索问题'), findsOneWidget);
    expect(find.textContaining('执行状态：执行结束 ｜ 验证状态：需复测'), findsOneWidget);
  });

  testWidgets('offline state clearly shows disconnect message without fabricating denominator', (tester) async {
    final snapshot = TaskProgressSnapshot(
      hostKey: 'local',
      sessionId: 's1',
      turnIndex: 2,
      execution: TaskExecutionState.offline,
      verification: TaskVerificationState.unverified,
      todos: const [],
      tools: const [
        TaskToolAction(
          dedupKey: 'local|s1|2|5',
          name: 'read_file',
          status: ToolStatus.running,
          eventSeq: 5,
          isFileEdit: false,
          isTest: false,
        ),
      ],
      startedAt: DateTime(2027, 1, 2, 12, 0, 0),
      endedAt: null,
      clockSkew: Duration.zero,
      hasFileEdits: false,
      isFromPreviousTurn: false,
    );

    await tester.pumpWidget(
      testApp(Scaffold(body: Center(child: TaskProgressCard(snapshot: snapshot)))),
    );
    expect(find.textContaining('连接中断，状态待同步'), findsOneWidget);
    expect(find.textContaining('/'), findsNothing);
  });

  testWidgets('stopping state stays distinct from confirmed cancel', (tester) async {
    final snapshot = TaskProgressSnapshot(
      hostKey: 'local',
      sessionId: 's1',
      turnIndex: 3,
      execution: TaskExecutionState.stopping,
      verification: TaskVerificationState.unverified,
      todos: const [],
      tools: const [
        TaskToolAction(
          dedupKey: 'local|s1|3|9',
          name: 'edit_file',
          status: ToolStatus.running,
          eventSeq: 9,
          isFileEdit: true,
          isTest: false,
        ),
      ],
      startedAt: DateTime(2027, 1, 2, 12, 0, 0),
      endedAt: null,
      clockSkew: Duration.zero,
      hasFileEdits: true,
      isFromPreviousTurn: false,
    );

    await tester.pumpWidget(
      testApp(Scaffold(body: Center(child: TaskProgressCard(snapshot: snapshot)))),
    );
    expect(find.text('正在停止…'), findsOneWidget);
    expect(find.text('本轮已取消'), findsNothing);
  });
}
