// Real-event task progress card docked above the composer (Codex Phase 1 P2).
// Reuses DSH Go's native dock geometry, GlassSurface, ExpandReveal, and TodoDockRow.
// Zero model requests, zero fabricated progress percentages, and clean fallback
// to the legacy [TodoBar] when `taskProgressCardEnabled` is turned off.

import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';

import '../../../feel/feel.dart';
import '../../../state/task_progress_state.dart';
import '../../common/expand_reveal.dart';
import '../../common/scroll_edge_fade.dart';
import '../../theme/app_icons.dart';
import '../../theme/theme.dart';
import 'dock_pill.dart';
import 'todo_bar.dart';

class TaskProgressCard extends StatefulWidget {
  const TaskProgressCard({
    super.key,
    required this.snapshot,
    this.initiallyOpen = false,
  });

  final TaskProgressSnapshot snapshot;
  final bool initiallyOpen;

  static const maxListShare = 0.3;
  static const maxList = 196.0;

  @override
  State<TaskProgressCard> createState() => _TaskProgressCardState();
}

class _TaskProgressCardState extends State<TaskProgressCard> {
  late bool _open = widget.initiallyOpen;
  final _currentRow = GlobalKey();
  Timer? _ticker;
  DateTime _now = DateTime.now();

  @override
  void initState() {
    super.initState();
    _syncTicker();
  }

  @override
  void didUpdateWidget(TaskProgressCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.snapshot.execution != widget.snapshot.execution ||
        oldWidget.snapshot.startedAt != widget.snapshot.startedAt) {
      _now = DateTime.now();
      _syncTicker();
    }
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  /// Local elapsed clock only; never fabricates steps or triggers model calls.
  void _syncTicker() {
    final active = widget.snapshot.execution == TaskExecutionState.running &&
        widget.snapshot.startedAt != null;
    if (active && _ticker == null) {
      _ticker = Timer.periodic(const Duration(seconds: 1), (_) {
        if (!mounted) return;
        setState(() => _now = DateTime.now());
      });
    } else if (!active && _ticker != null) {
      _ticker?.cancel();
      _ticker = null;
    }
  }

  void _toggle() {
    Feel.tick();
    setState(() => _open = !_open);
    if (_open) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        final row = _currentRow.currentContext;
        if (row != null && row.mounted) {
          Scrollable.ensureVisible(row, alignment: 0.5);
        }
      });
    }
  }

  String _formatElapsed(Duration d) {
    final total = d.inSeconds;
    final m = total ~/ 60;
    final s = (total % 60).toString().padLeft(2, '0');
    return '$m:$s';
  }

  Color _verificationColor(BuildContext context, TaskVerificationState v) {
    final cs = Theme.of(context).colorScheme;
    return switch (v) {
      TaskVerificationState.verifiedPassed => const Color(0xFF16A34A),
      TaskVerificationState.verifiedFailed => cs.error,
      TaskVerificationState.needsRetest => const Color(0xFFD97706),
      TaskVerificationState.unverified => DshColors.of(context).textTertiary,
    };
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dsh = DshColors.of(context);
    final s = widget.snapshot;
    final elapsed = s.elapsedAt(_now);
    final count = s.countLabel;
    final leadingColor = s.execution == TaskExecutionState.offline
        ? colors.error
        : (s.execution == TaskExecutionState.awaitingApproval || s.execution == TaskExecutionState.stopping)
        ? const Color(0xFFD97706)
        : colors.onSurfaceVariant;

    final header = Semantics(
      button: true,
      expanded: _open,
      label: [
        ?count,
        s.headline,
        if (s.shouldShowVerificationBadge) s.verificationLabel,
        if (elapsed != null) _formatElapsed(elapsed),
      ].join(' · '),
      excludeSemantics: true,
      child: InkWell(
        onTap: _toggle,
        customBorder: const RoundedSuperellipseBorder(borderRadius: DockMetrics.shape),
        child: DockRow(
          leading: DockGlyph.icon(
            s.execution == TaskExecutionState.offline
                ? Icons.cloud_off_rounded
                : s.hasTodos
                ? AppIcons.todo
                : Icons.build_circle_outlined,
            color: leadingColor,
          ),
          content: Text.rich(
            TextSpan(
              children: [
                if (count != null) ...[
                  TextSpan(text: count, style: AppType.tabular(DockText.title(context))),
                  TextSpan(text: ' · ', style: DockText.detail(context)),
                ],
                TextSpan(text: s.headline, style: DockText.detail(context)),
                if (s.isFromPreviousTurn)
                  TextSpan(text: '（上一轮）', style: DockText.detail(context, color: dsh.textTertiary)),
              ],
            ),
            maxLines: 1,
            softWrap: false,
            overflow: TextOverflow.ellipsis,
          ),
          accessory: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (s.shouldShowVerificationBadge)
                Padding(
                  padding: const EdgeInsets.only(right: 6),
                  child: Text(
                    s.verificationLabel,
                    style: DockText.detail(context, color: _verificationColor(context, s.verification)),
                  ),
                ),
              if (elapsed != null)
                Text(
                  _formatElapsed(elapsed),
                  style: AppType.tabular(DockText.detail(context, color: dsh.textTertiary)),
                ),
              if (s.hasTodos) ...[
                const SizedBox(width: 6),
                DockProgressLine(fraction: s.todoFraction),
              ],
            ],
          ),
          trailing: DockGlyph(
            child: AnimatedRotation(
              turns: _open ? 0.5 : 0,
              duration: AppMotion.of(context, AppMotion.standard),
              curve: AppMotion.std,
              child: Icon(AppIcons.collapse, size: DockGlyph.iconSize, color: dsh.textTertiary),
            ),
          ),
        ),
      ),
    );

    final maxList = (MediaQuery.sizeOf(context).height * TaskProgressCard.maxListShare)
        .clamp(0.0, TaskProgressCard.maxList);
    final current = s.currentTodo;

    return GlassSurface(
      tier: GlassTier.chrome,
      borderRadius: DockMetrics.shape,
      grouped: true,
      child: Material(
        type: MaterialType.transparency,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            header,
            ExpandReveal(
              open: _open,
              duration: AppMotion.standard,
              curve: AppMotion.std,
              child: ConstrainedBox(
                constraints: BoxConstraints(maxHeight: maxList),
                child: ScrollEdgeFade(
                  child: SingleChildScrollView(
                    padding: const EdgeInsets.fromLTRB(DockMetrics.edge, 0, DockMetrics.edge, DockMetrics.edge),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        for (final todo in s.todos)
                          TodoDockRow(key: identical(todo, current) ? _currentRow : null, todo: todo),
                        if (!s.hasTodos)
                          for (final tool in s.tools) _ToolActionRow(action: tool),
                        if (s.shouldShowVerificationBadge)
                          Padding(
                            padding: const EdgeInsets.only(top: 4),
                            child: Text(
                              '执行状态：${s.executionLabel} ｜ 验证状态：${s.verificationLabel}'
                              '${s.failedSuites.isEmpty ? '' : '（失败套件：${s.failedSuites.join('、')}）'}',
                              style: DockText.detail(context, color: _verificationColor(context, s.verification)),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _ToolActionRow extends StatelessWidget {
  const _ToolActionRow({required this.action});

  final TaskToolAction action;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final dsh = DshColors.of(context);
    final (icon, color, label) = switch (action.status) {
      ToolStatus.succeeded => (Icons.check_circle_outline_rounded, const Color(0xFF16A34A), '已执行'),
      ToolStatus.failed => (Icons.error_outline_rounded, cs.error, '失败'),
      ToolStatus.denied => (Icons.block_rounded, cs.error, '已拒绝'),
      ToolStatus.cancelled => (Icons.cancel_outlined, dsh.textTertiary, '已取消'),
      ToolStatus.awaitingApproval => (Icons.hourglass_top_rounded, const Color(0xFFD97706), '待审批'),
      ToolStatus.running || ToolStatus.streaming => (Icons.autorenew_rounded, cs.primary, '执行中'),
    };
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        children: [
          Icon(icon, size: 14, color: color),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              action.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: DockText.detail(context),
            ),
          ),
          Text(label, style: DockText.detail(context, color: color)),
        ],
      ),
    );
  }
}
