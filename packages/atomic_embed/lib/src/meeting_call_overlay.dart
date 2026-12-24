import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AppColors, AtomicSpinner, tOf;
import 'package:flutter/material.dart';

import 'meeting_call.dart';

/// The running call over the whole app: a small tile that can be dragged
/// (tap it to expand), or the whole screen. One [Stack] child that stays where
/// it is in the tree between the two, so the call's web view is moved and
/// resized, never made again.
class MeetingCallOverlay extends StatelessWidget {
  final MeetingCall call;

  const MeetingCallOverlay({super.key, required this.call});

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: call,
    builder: (context, _) => call.active
        ? _CallView(call: call)
        : const Positioned(
            left: 0,
            top: 0,
            width: 0,
            height: 0,
            child: SizedBox(),
          ),
  );
}

const _margin = 12.0;

class _CallView extends StatelessWidget {
  final MeetingCall call;

  const _CallView({required this.call});

  /// The tile: 112 dp wide on a phone, 168 on a tablet, 3:4.
  static Size tileSize(Size room) {
    final width = room.shortestSide >= 600 ? 168.0 : 112.0;
    return Size(width, width * 4 / 3);
  }

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).colorScheme;
    final t = tOf(context);
    // The Atomic app's own colours when the host uses its theme.
    final atomic = Theme.of(context).extension<AppColors>();
    final room = MediaQuery.sizeOf(context);
    final pad = MediaQuery.paddingOf(context);
    final Rect rect;
    final full = call.expanded;
    final dock = call.dock;
    if (full) {
      rect = Offset.zero & room;
    } else if (dock != null) {
      // Above the meeting's chat, on its own screen.
      rect = dock;
    } else {
      final size = tileSize(room);
      // By default under the top bar, on the right.
      final wanted =
          call.tileOffset ??
          Offset(room.width - size.width - _margin - pad.right, pad.top + 64.0);
      final left = wanted.dx
          .clamp(
            _margin + pad.left,
            room.width - size.width - _margin - pad.right,
          )
          .toDouble();
      final top = wanted.dy
          .clamp(
            pad.top + _margin,
            room.height - size.height - _margin - pad.bottom,
          )
          .toDouble();
      rect = Offset(left, top) & size;
    }
    final page = call.page;
    return Positioned.fromRect(
      rect: rect,
      child: Material(
        key: const ValueKey('meeting-call'),
        elevation: full || dock != null ? 0 : 8,
        color: atomic?.bgBody ?? c.surface,
        shadowColor: atomic?.panelShadow ?? c.shadow,
        borderRadius: BorderRadius.circular(full || dock != null ? 0 : 12),
        clipBehavior: Clip.antiAlias,
        child: Stack(
          fit: StackFit.expand,
          children: [
            // Full screen, the page stays clear of the status bar and the
            // gesture bar.
            Padding(
              padding: full ? pad : EdgeInsets.zero,
              child: page == null
                  ? const Center(child: AtomicSpinner())
                  : page.build(),
            ),
            if (!call.expanded && dock == null)
              // The tile is not for touching the page: a tap expands it and a
              // drag moves it.
              Positioned.fill(
                child: GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onPanUpdate: (d) => call.moveTile(rect.topLeft + d.delta),
                  // An InkWell, so the keyboard reaches it too and shows where
                  // the focus is.
                  child: Semantics(
                    button: true,
                    label: t('Expand call'),
                    child: Material(
                      type: MaterialType.transparency,
                      child: InkWell(
                        key: const ValueKey('meeting-call-tile'),
                        focusColor: c.primary.withValues(alpha: 0.4),
                        onTap: call.expand,
                      ),
                    ),
                  ),
                ),
              ),
            Positioned(
              top: full ? pad.top + 4 : 0,
              right: full ? pad.right + 4 : 0,
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (call.expanded)
                    _RoundButton(
                      key: const ValueKey('meeting-call-collapse'),
                      tooltip: t('Minimize call'),
                      icon: Icons.close_fullscreen,
                      onPressed: call.collapse,
                    )
                  else if (dock != null)
                    _RoundButton(
                      key: const ValueKey('meeting-call-expand'),
                      tooltip: t('Full screen'),
                      icon: Icons.open_in_full,
                      onPressed: call.expand,
                    ),
                  _RoundButton(
                    key: const ValueKey('meeting-call-leave'),
                    tooltip: t('Leave call'),
                    icon: Icons.call_end,
                    color: atomic?.alert ?? c.error,
                    onPressed: call.leave,
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _RoundButton extends StatelessWidget {
  final String tooltip;
  final IconData icon;
  final Color? color;
  final VoidCallback onPressed;

  const _RoundButton({
    super.key,
    required this.tooltip,
    required this.icon,
    this.color,
    required this.onPressed,
  });

  // 48 dp to touch, around a smaller circle.
  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: tooltip,
    onPressed: onPressed,
    padding: const EdgeInsets.all(10),
    constraints: const BoxConstraints.tightFor(width: 48, height: 48),
    icon: Container(
      padding: const EdgeInsets.all(6),
      decoration: BoxDecoration(
        color: color ?? Colors.black87,
        shape: BoxShape.circle,
      ),
      child: Icon(icon, size: 16, color: Colors.white),
    ),
  );
}
