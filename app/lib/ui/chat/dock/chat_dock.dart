// The dock above the composer (DSH's `conversation.input.dock`): the todo
// bar, then the goal bar, stacked over the activity strip in the composer
// column (on the chat page, cards of one deck: dock_stack.dart).

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../state/chat_state.dart';
import '../../../state/goal_dock_state.dart';
import '../../../state/hosts_state.dart' show activeHostProvider;
import '../../../state/settings_state.dart' show settingsProvider;
import '../../../state/task_progress_state.dart';
import '../../../ui_config/ui_config.dart' show UiHideItem, uiHiddenProvider;
import 'dock_pill.dart';
import 'goal_bar.dart';
import 'goal_sheet.dart';
import 'task_progress_card.dart';
import 'timeline_bar.dart';
import 'todo_bar.dart';

/// 输入条上方的停靠区:待办在上、目标在下(官方的顺序:Todo、Goal),再往下
/// 是思考胶囊和输入条。两根条各自长出 / 收回;都没有时零高。
///
/// 放在输入条那一列里(和横幅、思考胶囊同一列),列表的下沿、底色遮罩
/// 跟着整列的高度走,不需要另外的插槽。聊天页把两根条分开交给
/// `DockStack`(dock_stack.dart,可以叠成一摞),这里是不叠的那一列。
class ChatDock extends StatelessWidget {
  const ChatDock({super.key, required this.sessionId});

  final String sessionId;

  @override
  Widget build(BuildContext context) {
    // Both bars blur the same backdrop and never overlap: one sample.
    return BackdropGroup(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          TimelineDockSlot(sessionId: sessionId),
          TodoDockSlot(sessionId: sessionId),
          GoalDockSlot(sessionId: sessionId),
        ],
      ),
    );
  }
}

/// The todo / task-progress slot: 0 high when idle without todos or tools.
/// Turning `taskProgressCardEnabled` off cleanly restores the legacy [TodoBar].
class TodoDockSlot extends ConsumerStatefulWidget {
  const TodoDockSlot({super.key, required this.sessionId});

  final String sessionId;

  @override
  ConsumerState<TodoDockSlot> createState() => _TodoDockSlotState();
}

class _TodoDockSlotState extends ConsumerState<TodoDockSlot> {
  TaskProgressSnapshot? _lastSnapshot;

  @override
  Widget build(BuildContext context) {
    final hidden = ref.watch(uiHiddenProvider(UiHideItem.todoPill));
    final useEnhanced = ref.watch(settingsProvider.select((s) => s.taskProgressCardEnabled));
    final sessionId = widget.sessionId;

    if (!useEnhanced) {
      _lastSnapshot = null;
      final (items, running) = ref.watch(chatProvider(sessionId).select((s) => (s.todos, s.running)));
      final todos = hidden ? null : TodoDockSummary.of(items, running: running);
      return DockSlot(
        key: const ValueKey('todo'),
        child: todos == null ? null : TodoBar(key: ValueKey(sessionId), summary: todos),
      );
    }

    final host = ref.watch(activeHostProvider);
    final hostKey = host.id;
    final snapshot = ref.watch(
      chatProvider(sessionId).select(
        (s) => deriveTaskProgress(
          hostKey: hostKey,
          sessionId: sessionId,
          items: s.items,
          todos: s.todos,
          turns: s.turns,
          running: s.running,
          stopping: s.stopping,
          streamLost: s.streamLost,
          resyncing: s.resyncing,
          hasOpenApproval: s.openApproval != null,
          events: ref.read(chatProvider(sessionId).notifier).events,
          clockSkew: s.clockSkew,
          previous: _lastSnapshot,
        ),
      ),
    );
    if (snapshot != null && !snapshot.isFromPreviousTurn) {
      _lastSnapshot = snapshot;
    } else if (_lastSnapshot != null &&
        (_lastSnapshot!.hostKey != hostKey || _lastSnapshot!.sessionId != sessionId)) {
      _lastSnapshot = null;
    }
    return DockSlot(
      key: const ValueKey('todo'),
      child: hidden || snapshot == null
          ? null
          : TaskProgressCard(key: ValueKey('$hostKey|$sessionId'), snapshot: snapshot),
    );
  }
}

/// The goal bar's slot: 0 high without a goal.
class GoalDockSlot extends ConsumerWidget {
  const GoalDockSlot({super.key, required this.sessionId});

  final String sessionId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final hidden = ref.watch(uiHiddenProvider(UiHideItem.goalBar));
    final goal = ref.watch(goalDockProvider(sessionId));
    return DockSlot(
      key: const ValueKey('goal'),
      child: hidden || goal == null ? null : GoalBar(goal: goal, onTap: () => runGoalActions(context, ref, sessionId)),
    );
  }
}
