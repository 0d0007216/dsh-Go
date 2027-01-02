// Pure, side-effect-free derivation of real-event task progress and verification
// state for the Codex Phase 1 chat dock card (Rev 2 — hardened per review).
//
// Guarantees:
// - Zero extra model requests and zero fabricated progress steps/percentages.
// - Strict command parsing: inspects ONLY structured `command`/`cmd` and
//   `run_in_background` fields, rejects compound/masked shell operators, and
//   tracks each test suite independently (suite B passing never clears suite A).
// - Strict structured exit verdict: requires explicit integer `meta.exitCode`
//   (no guessing pass from stdout text or bare `ToolStatus.succeeded`).
// - Strict concurrency ordering: derives `startSeq`/`endSeq` from real
//   `SessionLogEvent` when available; overlapping or unknown order stays
//   `unverified` / `needsRetest` rather than falsely claiming `verifiedPassed`.
// - Strict cancel separation: single cancelled tool != whole-turn cancel;
//   `stopping` (requested, unconfirmed) != `cancelled` (confirmed aborted).

import 'dart:convert';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/foundation.dart';

/// Execution lifecycle state derived strictly from host events.
enum TaskExecutionState {
  running,
  stopping,
  awaitingApproval,
  cancelled,
  completed,
  offline,
}

/// Independent verification evidence state. Completion of todos or turn end
/// alone never promotes this state to [verifiedPassed].
enum TaskVerificationState {
  unverified,
  verifiedPassed,
  verifiedFailed,
  needsRetest,
}

/// Classification result for a shell command tool call.
@immutable
class TestCommandClassification {
  const TestCommandClassification({
    required this.isTest,
    required this.reason,
    this.suiteKey,
  });

  final bool isTest;
  final String? suiteKey;
  final String reason;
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
    this.endSeq,
    this.suiteKey,
  });

  final String dedupKey;
  final String name;
  final ToolStatus status;
  final int eventSeq;
  final int? endSeq;
  final bool isFileEdit;
  final bool isTest;
  final String? suiteKey;

  @override
  bool operator ==(Object other) =>
      other is TaskToolAction &&
      other.dedupKey == dedupKey &&
      other.name == name &&
      other.status == status &&
      other.eventSeq == eventSeq &&
      other.endSeq == endSeq &&
      other.isFileEdit == isFileEdit &&
      other.isTest == isTest &&
      other.suiteKey == suiteKey;

  @override
  int get hashCode => Object.hash(dedupKey, name, status, eventSeq, endSeq, isFileEdit, isTest, suiteKey);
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
    this.failedSuites = const [],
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
  final List<String> failedSuites;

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
    TaskExecutionState.stopping => '正在停止',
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
    if (execution == TaskExecutionState.stopping) return '正在停止…';
    if (execution == TaskExecutionState.cancelled) return '本轮已取消';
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
      listEquals(failedSuites, other.failedSuites) &&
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
    Object.hashAll(failedSuites),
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
final _compoundShellRe = RegExp(r'[;&|`\n\r]|\$\(|<<|>\s*/dev/null');
final _envAssignRe = RegExp(r'^[A-Za-z_][A-Za-z0-9_]*=');

bool isFileEditTool(String name) => _fileEditToolRe.hasMatch(name);

/// Quote-aware shell tokenizer. Returns `null` on unclosed quotes or escapes.
List<String>? tokenizeShellCommand(String raw) {
  final s = raw.trim();
  if (s.isEmpty) return null;
  final tokens = <String>[];
  final cur = StringBuffer();
  String? quote;
  var escaped = false;
  for (var i = 0; i < s.length; i++) {
    final ch = s[i];
    if (escaped) {
      cur.write(ch);
      escaped = false;
      continue;
    }
    if (quote == "'") {
      if (ch == "'") {
        quote = null;
      } else {
        cur.write(ch);
      }
      continue;
    }
    if (ch == r'\') {
      escaped = true;
      continue;
    }
    if (quote == '"') {
      if (ch == '"') {
        quote = null;
      } else {
        cur.write(ch);
      }
      continue;
    }
    if (ch == "'" || ch == '"') {
      quote = ch;
      continue;
    }
    if (ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r') {
      if (cur.isNotEmpty) {
        tokens.add(cur.toString());
        cur.clear();
      }
      continue;
    }
    cur.write(ch);
  }
  if (escaped || quote != null) return null;
  if (cur.isNotEmpty) tokens.add(cur.toString());
  return tokens;
}

String _basenamePosix(String p) {
  final idx = p.lastIndexOf('/');
  return idx >= 0 ? p.substring(idx + 1) : p;
}

/// Strictly parse structured `command`/`cmd` and `run_in_background` fields.
/// Never scans raw JSON text, cwd paths, or arbitrary tool outputs.
TestCommandClassification classifyTestToolCall(String name, Object? rawArguments) {
  if (!_shellToolRe.hasMatch(name)) {
    return const TestCommandClassification(isTest: false, reason: 'not-shell-tool');
  }
  Object? obj = rawArguments;
  if (rawArguments is String) {
    try {
      obj = jsonDecode(rawArguments);
    } catch (_) {
      return const TestCommandClassification(isTest: false, reason: 'invalid-json-args');
    }
  }
  if (obj is! Map) {
    return const TestCommandClassification(isTest: false, reason: 'missing-command-field');
  }
  final bg = obj['run_in_background'] == true || obj['background'] == true;
  if (bg) {
    return const TestCommandClassification(isTest: false, reason: 'background-run');
  }
  final rawCmd = obj['command'] is String
      ? obj['command'] as String
      : (obj['cmd'] is String ? obj['cmd'] as String : null);
  if (rawCmd == null) {
    return const TestCommandClassification(isTest: false, reason: 'missing-command-field');
  }
  final cmd = rawCmd.trim();
  if (cmd.isEmpty) {
    return const TestCommandClassification(isTest: false, reason: 'empty-command');
  }
  if (_compoundShellRe.hasMatch(cmd)) {
    return const TestCommandClassification(isTest: false, reason: 'compound-or-masked-shell');
  }
  final rawTokens = tokenizeShellCommand(cmd);
  if (rawTokens == null || rawTokens.isEmpty) {
    return const TestCommandClassification(isTest: false, reason: 'invalid-quoting');
  }
  var idx = 0;
  while (idx < rawTokens.length && _envAssignRe.hasMatch(rawTokens[idx])) {
    idx++;
  }
  final tokens = rawTokens.sublist(idx);
  if (tokens.isEmpty) {
    return const TestCommandClassification(isTest: false, reason: 'env-only');
  }
  final bin = _basenamePosix(tokens[0]).toLowerCase();
  final rest = tokens.sublist(1);
  final normalized = tokens.join(' ');

  if (bin == 'node' && rest.contains('--test')) {
    return TestCommandClassification(isTest: true, suiteKey: normalized, reason: 'node-test');
  }
  if ((bin == 'npm' || bin == 'pnpm' || bin == 'yarn' || bin == 'bun') &&
      rest.isNotEmpty &&
      rest[0] == 'test') {
    return TestCommandClassification(isTest: true, suiteKey: normalized, reason: '$bin-test');
  }
  if ((bin == 'npm' || bin == 'pnpm' || bin == 'yarn') &&
      rest.length >= 2 &&
      rest[0] == 'run' &&
      rest[1] == 'test') {
    return TestCommandClassification(isTest: true, suiteKey: normalized, reason: '$bin-run-test');
  }
  if ((bin == 'flutter' || bin == 'dart' || bin == 'cargo' || bin == 'go') &&
      rest.isNotEmpty &&
      rest[0] == 'test') {
    return TestCommandClassification(isTest: true, suiteKey: normalized, reason: '$bin-test');
  }
  if (bin == 'pytest' || bin == 'vitest' || bin == 'jest') {
    return TestCommandClassification(isTest: true, suiteKey: normalized, reason: bin);
  }
  if ((bin == 'python' || bin == 'python3') &&
      rest.length >= 2 &&
      rest[0] == '-m' &&
      (rest[1] == 'pytest' || rest[1] == 'unittest')) {
    return TestCommandClassification(isTest: true, suiteKey: normalized, reason: 'python-${rest[1]}');
  }
  return const TestCommandClassification(isTest: false, reason: 'not-a-test-runner');
}

/// Structured test outcome strictly from `meta` (matching rc.2 `dsh-tool-bash`).
/// Returns `'passed'`, `'failed'`, or `'unknown'`.
String extractStructuredTestVerdict(ToolStatus status, Object? meta) {
  if (status == ToolStatus.failed || status == ToolStatus.denied) return 'failed';
  if (status != ToolStatus.succeeded) return 'unknown';
  if (meta is! Map) return 'unknown';
  if (meta['timedOut'] == true || meta['aborted'] == true) return 'failed';
  if (meta['run_in_background'] == true || meta['background'] == true) return 'unknown';
  final signal = meta['signal'];
  if (signal is String && signal.isNotEmpty) return 'failed';
  final exitCode = meta['exitCode'];
  if (exitCode is int) return exitCode == 0 ? 'passed' : 'failed';
  return 'unknown';
}

/// Normalized record used by both unit fixtures and live `SessionLogEvent` parsing.
@immutable
class VerificationToolRecord {
  const VerificationToolRecord({
    required this.isFileEdit,
    required this.isTest,
    required this.status,
    this.startSeq,
    this.endSeq,
    this.suiteKey,
    this.meta,
  });

  final bool isFileEdit;
  final bool isTest;
  final ToolStatus status;
  final int? startSeq;
  final int? endSeq;
  final String? suiteKey;
  final Object? meta;
}

class _SuiteOutcome {
  const _SuiteOutcome({
    required this.verdict,
    required this.startSeq,
    required this.endSeq,
    required this.orderSeq,
  });

  final String verdict;
  final int? startSeq;
  final int? endSeq;
  final int orderSeq;
}

/// Evaluates verification state using explicit `(startSeq, endSeq)` ordering
/// and independent per-suite failure retention (suite B passing never clears suite A).
({TaskVerificationState verification, List<String> failedSuites, bool hasFileEdits})
evaluateVerificationTimeline(Iterable<VerificationToolRecord> records) {
  var lastEditEndSeq = -1;
  var hasFileEdits = false;
  var hasUnfinishedEdit = false;
  var hasUnknownEditEnd = false;
  final suites = <String, _SuiteOutcome>{};

  for (final r in records) {
    if (r.isFileEdit) {
      hasFileEdits = true;
      if (r.status == ToolStatus.running ||
          r.status == ToolStatus.streaming ||
          r.status == ToolStatus.awaitingApproval) {
        hasUnfinishedEdit = true;
      } else if (r.status == ToolStatus.succeeded) {
        final end = r.endSeq;
        if (end == null) {
          hasUnknownEditEnd = true;
        } else if (end > lastEditEndSeq) {
          lastEditEndSeq = end;
        }
      }
    }

    if (r.isTest && r.suiteKey != null) {
      final verdict = extractStructuredTestVerdict(r.status, r.meta);
      if (verdict == 'passed' || verdict == 'failed') {
        final orderSeq = r.endSeq ?? r.startSeq ?? -1;
        final prev = suites[r.suiteKey!];
        if (prev == null || orderSeq >= prev.orderSeq) {
          suites[r.suiteKey!] = _SuiteOutcome(
            verdict: verdict,
            startSeq: r.startSeq,
            endSeq: r.endSeq,
            orderSeq: orderSeq,
          );
        }
      }
    }
  }

  final failedSuites = <String>[];
  var anyPassing = false;
  var anyCoveringPass = false;
  var anyPassBeforeLastEdit = false;

  suites.forEach((suiteKey, rec) {
    if (rec.verdict == 'failed') {
      failedSuites.add(suiteKey);
    } else if (rec.verdict == 'passed') {
      anyPassing = true;
      final canProveOrder = !hasUnfinishedEdit && !hasUnknownEditEnd && rec.startSeq != null;
      if (lastEditEndSeq < 0) {
        if (canProveOrder) anyCoveringPass = true;
      } else if (canProveOrder && rec.startSeq! > lastEditEndSeq) {
        anyCoveringPass = true;
      } else if (rec.endSeq != null && rec.endSeq! < lastEditEndSeq) {
        anyPassBeforeLastEdit = true;
      }
    }
  });

  final TaskVerificationState verification;
  if (failedSuites.isNotEmpty) {
    verification = TaskVerificationState.verifiedFailed;
  } else if (hasUnfinishedEdit || hasUnknownEditEnd) {
    verification = TaskVerificationState.unverified;
  } else if (lastEditEndSeq >= 0 && anyPassBeforeLastEdit && !anyCoveringPass) {
    verification = TaskVerificationState.needsRetest;
  } else if (anyCoveringPass) {
    verification = TaskVerificationState.verifiedPassed;
  } else if (anyPassing && lastEditEndSeq >= 0) {
    verification = TaskVerificationState.unverified;
  } else {
    verification = TaskVerificationState.unverified;
  }

  return (verification: verification, failedSuites: failedSuites, hasFileEdits: hasFileEdits);
}

/// Derive a [TaskProgressSnapshot] strictly from real transcript events.
/// Pass [events] (from `ChatController.events`) whenever available so real
/// `tool/result` `endSeq` values are used instead of `callSeq`.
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
  Iterable<SessionLogEvent>? events,
  Duration clockSkew = Duration.zero,
  TaskProgressSnapshot? previous,
}) {
  final activeTurn = turns.isEmpty ? null : turns.last;
  final turnIndex = activeTurn?.turn ?? 0;
  final turnStartSeq = activeTurn?.startSeq ?? -1;

  // Map real `tool/result` endSeq values from durable events when provided.
  final resultEndSeqByCallSeq = <int, int>{};
  final resultEndSeqByCallId = <String, int>{};
  var turnHasAbortedNotice = false;
  if (events != null) {
    for (final ev in events) {
      if (turnStartSeq >= 0 && ev.seq < turnStartSeq) continue;
      if (ev is ToolResultEvent && !ev.isSurfaceReplacement) {
        if (ev.callSeq != null) resultEndSeqByCallSeq[ev.callSeq!] = ev.seq;
        if (ev.callId.isNotEmpty) resultEndSeqByCallId[ev.callId] = ev.seq;
      } else if (ev is TurnEndedEvent && ev.turn == turnIndex && ev.reason.isAborted) {
        turnHasAbortedNotice = true;
      }
    }
  }

  // Deduplicate strictly by `(hostKey, sessionId, turnIndex, eventSeq)`.
  final seen = <String>{};
  final tools = <TaskToolAction>[];
  final timelineRecords = <VerificationToolRecord>[];

  for (final item in items) {
    if (item is NoticeChatItem &&
        item.kind == 'aborted' &&
        (turnStartSeq < 0 || item.seq >= turnStartSeq)) {
      turnHasAbortedNotice = true;
      continue;
    }
    if (item is! ToolChatItem) continue;
    final startSeq = item.callSeq ?? item.seq;
    if (startSeq == null) continue;
    if (turnStartSeq >= 0 && startSeq < turnStartSeq) continue;

    final dedupKey = '$hostKey|$sessionId|$turnIndex|$startSeq';
    if (!seen.add(dedupKey)) continue;

    final endSeq = resultEndSeqByCallSeq[startSeq] ?? resultEndSeqByCallId[item.callId];
    final edit = isFileEditTool(item.name);
    final testInfo = classifyTestToolCall(item.name, item.arguments);

    tools.add(
      TaskToolAction(
        dedupKey: dedupKey,
        name: item.name,
        status: item.status,
        eventSeq: startSeq,
        endSeq: endSeq,
        isFileEdit: edit,
        isTest: testInfo.isTest,
        suiteKey: testInfo.suiteKey,
      ),
    );

    timelineRecords.add(
      VerificationToolRecord(
        isFileEdit: edit,
        isTest: testInfo.isTest,
        status: item.status,
        startSeq: startSeq,
        endSeq: endSeq,
        suiteKey: testInfo.suiteKey,
        meta: item.meta,
      ),
    );
  }

  final hasTodos = todos != null && todos.isNotEmpty;
  final hasTools = tools.isNotEmpty;

  // Retain previous turn's last verifiable snapshot only inside the exact same
  // `(hostKey, sessionId)` while the new turn has not emitted todos/tools yet.
  if (!hasTodos && !hasTools && !turnHasAbortedNotice) {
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
        failedSuites: previous.failedSuites,
      );
    }
    return null;
  }

  // Strict execution lifecycle separation (Issue 4):
  // - single cancelled tool does NOT cancel the whole turn
  // - `stopping` while still running is NOT `cancelled` yet
  // - only confirmed turn abort marks `cancelled`
  final wholeTurnCancelled =
      !running && ((activeTurn?.endReason?.isAborted ?? false) || turnHasAbortedNotice);

  final TaskExecutionState execution;
  if (streamLost || resyncing) {
    execution = TaskExecutionState.offline;
  } else if (hasOpenApproval || tools.any((t) => t.status == ToolStatus.awaitingApproval)) {
    execution = TaskExecutionState.awaitingApproval;
  } else if (stopping && running) {
    execution = TaskExecutionState.stopping;
  } else if (wholeTurnCancelled) {
    execution = TaskExecutionState.cancelled;
  } else if (running) {
    execution = TaskExecutionState.running;
  } else {
    execution = TaskExecutionState.completed;
  }

  final eval = evaluateVerificationTimeline(timelineRecords);

  return TaskProgressSnapshot(
    hostKey: hostKey,
    sessionId: sessionId,
    turnIndex: turnIndex,
    execution: execution,
    verification: eval.verification,
    todos: hasTodos ? List.unmodifiable(todos) : const [],
    tools: List.unmodifiable(tools),
    startedAt: activeTurn?.start,
    endedAt: running ? null : activeTurn?.end,
    clockSkew: clockSkew,
    hasFileEdits: eval.hasFileEdits,
    isFromPreviousTurn: false,
    failedSuites: List.unmodifiable(eval.failedSuites),
  );
}
