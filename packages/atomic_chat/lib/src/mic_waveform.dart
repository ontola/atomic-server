import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AppColorsExt;
import 'package:flutter/material.dart';

/// A compact strip of thin rounded bars, one per recent input level.
class MicWaveform extends StatelessWidget {
  static const count = 24;
  final List<double> levels;

  const MicWaveform({super.key, required this.levels});

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    const maxH = 28.0;
    const minH = 3.0;
    // Pad on the left so the newest bar is always at the right.
    final shown = [
      for (var i = 0; i < count - levels.length; i++) 0.0,
      ...levels,
    ];
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: SizedBox(
        key: const Key('mic-waveform'),
        height: maxH,
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            for (final l in shown)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 1.5),
                child: AnimatedContainer(
                  duration: reduceMotion
                      ? Duration.zero
                      : const Duration(milliseconds: 100),
                  width: 3,
                  height: minH + (maxH - minH) * l.clamp(0.0, 1.0),
                  decoration: BoxDecoration(
                    color: c.main,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
