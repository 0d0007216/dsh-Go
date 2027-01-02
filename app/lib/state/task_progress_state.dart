// Pure, side-effect-free derivation of real-event task progress and verification
// state for the Codex Phase 1 chat dock card.
//
// Design guarantees:
// - Zero extra model requests and zero fabricated progress steps/percentages.
// - Strict separation between execution state (running/approval/cancelled/ended)
//   and verification state (passed/failed/needsRetest/unverified).
// - Event deduplication uses `(hostKey, sessionId, turnIndex, eventSeq)` rather
//   than relying solely on potentially reused tool call IDs.
// - Tool-only turns show confirmed started operations WITHOUT any denominator.
// - Previous turn's last verifiable snapshot is retained only within the same
//   `(hostKey, sessionId)` until the next turn produces real todos or tools.

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/foundation.dart';

/// Execution lifecycle state derived strictly from host events.
enum TaskExecutionState {
  running,
  awaitingApproval,
  cancelled,
  completed,
  offline,
}

/// Independent verification evidence state. Completion of todos or turn end
/// alone never promotes this state to [verifiedPassed].
enum TaskVerificationState {
  /// No confirmed test/check tool result exists yet.
  unverified,

  /// A confirmed test/check tool passed AFTER the latest confirmed file edit.
  verifiedPassed,

  /// The latest confirmed test/check tool failed.
  verifiedFailed,

  /// A confirmed file edit occurred AFTER a previously passing test.
  needsRetest,
}

/// Compact summary of one deduplicated confirmed tool action.
@immutable
class TaskToolAction {
  const TaskToolAction({
    required this.dedupKey,
    required this.name,
    required this.status,
    required this.eventSeq,
    required this.isFileEdit,
    required this.isTest,
  });

  final String dedupKey;
  final String name;
  final ToolStatus status;
  final int eventSeq;
  final bool isFileEdit;
  final bool isTest;

  @override
  bool operator ==(Object other) =>
      other is TaskToolAction &&
      other.dedupKey == dedupKey &&
      other.name == name &&
      other.status == status &&
      other.eventSeq == eventSeq &&
      other.isFileEdit == isFileEdit &&
      other.isTest == isTest;

  @override
  int get hashCode => Object.hash(dedupKey, name, status, eventSeq, isFileEdit, isTest);
}

/// Immutable snapshot rendered by `TaskProgressCard`.
@immutable
class TaskProgressSnapshot {
  const TaskProgressSnapshot({
    required this.hostKey,
    required this.sessionId,
    required this.turnIndex,
    required this.execution,
    required this.verification,
    required this.todos,
    required this.tools,
    required this.startedAt,
    required this.endedAt,
    required this.clockSkew,
    required this.hasFileEdits,
    required this.isFromPreviousTurn,
  });

  final String hostKey;
  final String sessionId;
  final int turnIndex;
  final TaskExecutionState execution;
  final TaskVerificationState verification;
  final List<TodoItem> todos;
  final List<TaskToolAction> tools;
  final DateTime? startedAt;
  final DateTime? endedAt;
  final Duration clockSkew;
  final bool hasFileEdits;
  final bool isFromPreviousTurn;

  bool get hasTodos => todos.isNotEmpty;
  int get todoTotal => todos.length;
  int get todoDone => todos.where((t) => t.status == 'completed').length;
  double get todoFraction => todoTotal == 0 ? 0 : todoDone / todoTotal;

  TodoItem? get currentTodo =>
      todos.where((t) => t.status == 'in_progress').firstOrNull ??
      todos.where((t) => t.status != 'completed').firstOrNull;

  /// Only show a numeric denominator when a real todo list exists.
  String? get countLabel => hasTodos ? '$todoDone/$todoTotal' : null;

  bool get shouldShowVerificationBadge =>
      hasFileEdits || verification != TaskVerificationState.unverified;

  String get executionLabel => switch (execution) {
    TaskExecutionState.offline => '连接中断，状态待同步',
    TaskExecutionState.awaitingApproval => '等待审批',
    TaskExecutionState.cancelled => '已取消',
    TaskExecutionState.running => '进行中',
    TaskExecutionState.completed => '执行结束',
  };

  String get verificationLabel => switch (verification) {
    TaskVerificationState.verifiedPassed => '测试通过',
    TaskVerificationState.verifiedFailed => '测试失败',
    TaskVerificationState.needsRetest => '需复测',
    TaskVerificationState.unverified => '未验证',
  };

  /// Primary one-line summary for the collapsed dock bar.
  String get headline {
    if (execution == TaskExecutionState.offline) return '连接中断，状态待同步';
    if (execution == TaskExecutionState.awaitingApproval) return '等待审批中';
    if (hasTodos) {
      if (todoDone == todoTotal) return '清单已完成';
      final item = currentTodo!;
      final prefix = execution == TaskExecutionState.running && item.status == 'in_progress'
          ? '正在：'
          : '下一步：';
      return '$prefix${item.content}';
    }
    if (tools.isEmpty) return executionLabel;
    final active = tools.where((t) => t.status == ToolStatus.running || t.status == ToolStatus.streaming).lastOrNull;
    if (active != null) return '正在执行：${active.name}';
    return '已执行 ${tools.length} 项操作';
  }

  /// Elapsed duration computed locally from real event timestamps.
  /// Never invents steps or triggers model requests.
  Duration? elapsedAt(DateTime now) {
    final start = startedAt;
    if (start == null) return null;
    final end = endedAt ?? now.subtract(clockSkew);
    final diff = end.difference(start);
    return diff.isNegative ? Duration.zero : diff;
  }

  @override
  bool operator ==(Object other) =>
      other is TaskProgressSnapshot &&
      other.hostKey == hostKey &&
      other.sessionId == sessionId &&
      other.turnIndex == turnIndex &&
      other.execution == execution &&
      other.verification == verification &&
      other.startedAt == startedAt &&
      other.endedAt == endedAt &&
      other.clockSkew == clockSkew &&
      other.hasFileEdits == hasFileEdits &&
      other.isFromPreviousTurn == isFromPreviousTurn &&
      listEquals(_todoKey, other._todoKey) &&
      listEquals(tools, other.tools);

  @override
  int get hashCode => Object.hash(
    hostKey,
    sessionId,
    turnIndex,
    execution,
    verification,
    startedAt,
    endedAt,
    clockSkew,
    hasFileEdits,
    isFromPreviousTurn,
    Object.hashAll(_todoKey),
    Object.hashAll(tools),
  );

  List<String> get _todoKey => [for (final t in todos) '${t.status}\u0000${t.content}'];
}

final _fileEditToolRe = RegExp(
  r'^(?:write|edit|patch|str_replace|apply_patch|create_file|delete_file|fs_write|fs_edit|write_file|edit_file)',
  caseSensitive: false,
);
final _shellToolRe = RegExp(r'^(?:bash|shell|exec|pwsh|run_command|terminal)$', caseSensitive: false);
final _testArgRe = RegExp(
  r'\b(?:test|vitest|jest|pytest|unittest|cargo\s+test|go\s+test|flutter\s+test|node\s+--test|npm\s+test|pnpm\s+test)\b',
  caseSensitive: false,
);
final _nonZeroExitRe = RegExp(r'exit\s*(?:code)?\s*[:=]\s*([1-9]\d*)', caseSensitive: false);

bool isFileEditTool(String name) => _fileEditToolRe.hasMatch(name);

bool isTestToolCall(String name, String rawArguments) =>
    _shellToolRe.hasMatch(name) && _testArgRe.hasMatch(rawArguments);

bool toolSucceededAsTest(ToolChatItem item) {
  if (item.status != ToolStatus.succeeded) return false;
  if (_nonZeroExitRe.hasMatch(item.resultText)) return false;
  return true;
}

/// Derive a [TaskProgressSnapshot] strictly from real transcript events.
/// Returns `null` when the session has no real todos and no confirmed tools
/// (for example casual chat or plan-only replies).
TaskProgressSnapshot? deriveTaskProgress({
  required String hostKey,
  required String sessionId,
  required List<ChatItem> items,
  required List<TodoItem>? todos,
  required List<TurnTrace> turns,
  required bool running,
  required bool stopping,
  required bool streamLost,
  required bool resyncing,
  required bool hasOpenApproval,
  Duration clockSkew = Duration.zero,
  TaskProgressSnapshot? previous,
}) {
  final activeTurn = turns.isEmpty ? null : turns.last;
  final turnIndex = activeTurn?.turn ?? 0;
  final turnStartSeq = activeTurn?.startSeq ?? -1;

  // Deduplicate strictly by `(hostKey, sessionId, turnIndex, eventSeq)`.
  final seen = <String>{};
  final tools = <TaskToolAction>[];
  var lastEditSeq = -1;
  var lastTestPassSeq = -1;
  var lastTestFailSeq = -1;
  var anyToolCancelled = false;

  for (final item in items) {
    if (item is! ToolChatItem) continue;
    final eventSeq = item.callSeq ?? item.seq;
    if (eventSeq == null) continue;
    if (turnStartSeq >= 0 && eventSeq < turnStartSeq) continue;

    final dedupKey = '$hostKey|$sessionId|$turnIndex|$eventSeq';
    if (!seen.add(dedupKey)) continue;

    final edit = isFileEditTool(item.name);
    final isTest = isTestToolCall(item.name, item.arguments);
    tools.add(
      TaskToolAction(
        dedupKey: dedupKey,
        name: item.name,
        status: item.status,
        eventSeq: eventSeq,
        isFileEdit: edit,
        isTest: isTest,
      ),
    );

    if (edit && item.status == ToolStatus.succeeded) {
      if (eventSeq > lastEditSeq) lastEditSeq = eventSeq;
    }
    if (isTest) {
      if (toolSucceededAsTest(item)) {
        if (eventSeq > lastTestPassSeq) lastTestPassSeq = eventSeq;
      } else if (item.status == ToolStatus.failed ||
          (item.status == ToolStatus.succeeded && _nonZeroExitRe.hasMatch(item.resultText))) {
        if (eventSeq > lastTestFailSeq) lastTestFailSeq = eventSeq;
      }
    }
    if (item.status == ToolStatus.cancelled) {
      anyToolCancelled = true;
    }
  }

  final hasTodos = todos != null && todos.isNotEmpty;
  final hasTools = tools.isNotEmpty;

  // Retain previous turn's last verifiable snapshot only inside the exact same
  // `(hostKey, sessionId)` while the new turn has not emitted todos/tools yet.
  if (!hasTodos && !hasTools) {
    if (previous != null &&
        previous.hostKey == hostKey &&
        previous.sessionId == sessionId &&
        previous.turnIndex != turnIndex &&
        running &&
        !streamLost) {
      return TaskProgressSnapshot(
        hostKey: previous.hostKey,
        sessionId: previous.sessionId,
        turnIndex: previous.turnIndex,
        execution: previous.execution,
        verification: previous.verification,
        todos: previous.todos,
        tools: previous.tools,
        startedAt: previous.startedAt,
        endedAt: previous.endedAt,
        clockSkew: clockSkew,
        hasFileEdits: previous.hasFileEdits,
        isFromPreviousTurn: true,
      );
    }
    return null;
  }

  final TaskExecutionState execution;
  if (streamLost || resyncing) {
    execution = TaskExecutionState.offline;
  } else if (hasOpenApproval || tools.any((t) => t.status == ToolStatus.awaitingApproval)) {
    execution = TaskExecutionState.awaitingApproval;
  } else if (stopping || anyToolCancelled) {
    execution = TaskExecutionState.cancelled;
  } else if (running) {
    execution = TaskExecutionState.running;
  } else {
    execution = TaskExecutionState.completed;
  }

  final TaskVerificationState verification;
  final hasFileEdits = lastEditSeq >= 0;
  if (lastTestFailSeq >= 0 && lastTestFailSeq >= lastTestPassSeq && lastTestFailSeq >= lastEditSeq) {
    verification = TaskVerificationState.verifiedFailed;
  } else if (hasFileEdits && lastEditSeq > lastTestPassSeq) {
    verification = lastTestPassSeq >= 0
        ? TaskVerificationState.needsRetest
        : TaskVerificationState.unverified;
  } else if (lastTestPassSeq >= 0 && lastTestPassSeq > lastEditSeq) {
    verification = TaskVerificationState.verifiedPassed;
  } else {
    verification = TaskVerificationState.unverified;
  }

  return TaskProgressSnapshot(
    hostKey: hostKey,
    sessionId: sessionId,
    turnIndex: turnIndex,
    execution: execution,
    verification: verification,
    todos: hasTodos ? List.unmodifiable(todos) : const [],
    tools: List.unmodifiable(tools),
    startedAt: activeTurn?.start,
    endedAt: running ? null : activeTurn?.end,
    clockSkew: clockSkew,
    hasFileEdits: hasFileEdits,
    isFromPreviousTurn: false,
  );
}
