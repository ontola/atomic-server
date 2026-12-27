import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AppColorsExt, AtomicSpinner, Translate, tOf;
import 'package:flutter/material.dart';

import '../chat_text_styles.dart';
import 'live_audio.dart' show LiveAudioNotice;
import 'live_call.dart';
import 'live_voice.dart';

/// The words of a call's notification.
LiveAudioNotice liveNotice(Translate t) => (
      title: t('Voice call with the assistant'),
      body: t('The microphone is on'),
      end: t('Hang up'),
    );

/// What a call costs and where the voice goes, before it starts.
String liveCostLine(Translate t, LiveVoiceStatus status,
    {required bool ownKey}) {
  final credits = status.creditsPerMinute;
  final cost = ownKey
      ? t('OpenRouter bills the call to your own key.')
      : credits == null
          ? t("A call uses your account's AI credits.")
          : t(
              'A call costs {credits} credits per minute, plus the usual '
              'credits when the assistant looks something up.',
              {
                  'credits': credits == credits.roundToDouble()
                      ? credits.round()
                      : credits
                });
  final where = status.direct
      ? t('Your voice and recent messages of this chat go to OpenAI.')
      : t('Your voice and recent messages of this chat go through OpenRouter to OpenAI.');
  return '$cost $where';
}

/// Why a call ended or did not begin; null when there is nothing to say.
String? liveEndLine(Translate t, LiveEnd end, {required bool ownKey}) =>
    switch (end) {
      LiveEnd.done => null,
      LiveEnd.micDenied =>
        t('Allow the microphone in the system settings to call.'),
      LiveEnd.audioBusy => t('The call ended: another app is using the sound.'),
      LiveEnd.audioFailed =>
        t('The microphone or speaker could not be used for a call.'),
      LiveEnd.signIn => ownKey
          ? t('OpenRouter rejected your key.')
          : t('Sign in to your account again to call.'),
      LiveEnd.credits => ownKey
          ? t('Your OpenRouter balance is too low for a call.')
          : t('Your AI credits are used up, so the call ended.'),
      LiveEnd.notAllowed => noLiveText(t, NoLive.account, ownKey: ownKey),
      LiveEnd.otherCall =>
        t('Another voice call is on with your account. End that one first.'),
      LiveEnd.unavailable =>
        t('Live voice is not available right now. Try again later.'),
      LiveEnd.idle => t('The call ended because nobody said anything.'),
      LiveEnd.limit =>
        t('The call reached its longest time. Start another to go on.'),
      LiveEnd.offline => t('The connection was lost, so the call ended.'),
      LiveEnd.content => t('The voice service ended the call.'),
      LiveEnd.failed => t('The call stopped working. Try again.'),
    };

/// Why no live call can be had at all.
enum NoLive { account, device, unreachable }

String noLiveText(Translate t, NoLive why, {required bool ownKey}) =>
    switch (why) {
      NoLive.account => ownKey
          ? t('Your OpenRouter key has no access to live voice.')
          : t('Live voice is not available for your account yet.'),
      NoLive.device => t('Live voice is not available on this device.'),
      NoLive.unreachable => t('Could not reach the voice service.'),
    };

/// The line under a chat where no live call can be had, in place of the
/// [LiveCallBar].
class NoLiveLine extends StatelessWidget {
  const NoLiveLine(
      {super.key, required this.why, required this.ownKey, this.onRetry});

  final NoLive why;
  final bool ownKey;

  /// Asks again, offered where that can help; null while it is being asked.
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(8, 4, 8, 4),
      child: Row(children: [
        Expanded(
          child: Text(
              '${noLiveText(t, why, ownKey: ownKey)} '
              '${t('You can type or dictate your message.')}',
              key: const Key('no-live'),
              style: TextStyle(
                  color: context.appColors.textSecondary,
                  fontSize: ChatTextStyles.statusSize)),
        ),
        if (why == NoLive.unreachable)
          TextButton(
            key: const Key('no-live-retry'),
            onPressed: onRetry,
            child: Text(t('Try again')),
          ),
      ]),
    );
  }
}

String _clock(Duration d) =>
    '${d.inMinutes}:${(d.inSeconds % 60).toString().padLeft(2, '0')}';

/// The bar under a chat for a live voice call: while one is on what it does,
/// how long it takes, Mute and End; otherwise what it costs, and Start. While
/// it is being found out whether one can be had it connects, as a call does.
class LiveCallBar extends StatelessWidget {
  const LiveCallBar({
    super.key,
    required this.call,
    required this.status,
    required this.ownKey,
    required this.onStart,
    this.credits,
  });

  /// The call that is on, or the last one; null before the first.
  final LiveCall? call;

  /// Null while it is asked.
  final LiveVoiceStatus? status;
  final bool ownKey;

  /// Where to get more credits, shown when a call ended for want of them.
  final Widget? credits;

  /// Null while a call cannot start.
  final VoidCallback? onStart;

  @override
  Widget build(BuildContext context) {
    final call = this.call;
    final status = this.status;
    if (status == null) {
      return _row(context,
          leading: const _Busy(), label: tOf(context)('Connecting…'));
    }
    if (call == null) return _idle(context, status, null);
    return ListenableBuilder(
      listenable: call,
      builder: (context, _) => call.end == null
          ? _active(context, call)
          : _idle(context, status, call.end),
    );
  }

  Widget _idle(BuildContext context, LiveVoiceStatus status, LiveEnd? end) {
    final t = tOf(context);
    final c = context.appColors;
    final why = end == null ? null : liveEndLine(t, end, ownKey: ownKey);
    return Padding(
      padding: const EdgeInsets.fromLTRB(8, 4, 8, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (why != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 4),
              child: Text(why,
                  key: const Key('live-end'),
                  style: TextStyle(
                      color: c.textPrimary,
                      fontSize: ChatTextStyles.statusSize)),
            ),
          if (end == LiveEnd.credits && !ownKey && credits != null) credits!,
          Text(liveCostLine(t, status, ownKey: ownKey),
              key: const Key('live-cost'),
              style: TextStyle(
                  color: c.textSecondary, fontSize: ChatTextStyles.metaSize)),
          const SizedBox(height: 8),
          FilledButton.icon(
            key: const Key('live-start'),
            style: FilledButton.styleFrom(minimumSize: const Size(0, 48)),
            onPressed: onStart,
            icon: const Icon(Icons.call),
            label: Text(t('Call')),
          ),
        ],
      ),
    );
  }

  Widget _active(BuildContext context, LiveCall call) {
    final t = tOf(context);
    final c = context.appColors;
    final state = call.state;
    final muted = call.muted;
    final label = switch (state) {
      LiveState.connecting => t('Connecting…'),
      LiveState.speaking => t('Speaking…'),
      LiveState.working => t('Working on it…'),
      _ => muted ? t('Microphone off') : t('Listening…'),
    };
    return _row(
      context,
      leading: state == LiveState.connecting || state == LiveState.working
          ? const _Busy()
          : _Level(
              level: call.level,
              icon: state == LiveState.speaking
                  ? Icons.graphic_eq
                  : muted
                      ? Icons.mic_off
                      : Icons.mic,
            ),
      label: label,
      time: _clock(call.elapsed),
      actions: [
        IconButton(
          key: const Key('live-mute'),
          tooltip: muted ? t('Turn microphone on') : t('Turn microphone off'),
          isSelected: muted,
          onPressed: state == LiveState.connecting
              ? null
              : () => call.setMuted(!muted),
          icon: const Icon(Icons.mic_none),
          selectedIcon: const Icon(Icons.mic_off),
        ),
        const SizedBox(width: 4),
        IconButton.filled(
          key: const Key('live-stop'),
          tooltip: t('Hang up'),
          style: IconButton.styleFrom(
              backgroundColor: c.alert, foregroundColor: Colors.white),
          onPressed: call.tapHangUp,
          icon: const Icon(Icons.call_end),
        ),
      ],
    );
  }

  Widget _row(BuildContext context,
      {required Widget leading,
      required String label,
      String? time,
      List<Widget> actions = const []}) {
    final c = context.appColors;
    return Padding(
      padding: const EdgeInsets.all(4),
      child: Row(children: [
        SizedBox.square(dimension: 48, child: leading),
        const SizedBox(width: 8),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(label,
                  key: const Key('live-state'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                      color: c.textPrimary,
                      fontSize: ChatTextStyles.statusSize,
                      fontWeight: FontWeight.w600)),
              if (time != null)
                Text(time,
                    key: const Key('live-time'),
                    style: TextStyle(
                        color: c.textSecondary,
                        fontSize: ChatTextStyles.metaSize,
                        fontFeatures: const [FontFeature.tabularFigures()])),
            ],
          ),
        ),
        ...actions,
      ]),
    );
  }
}

class _Busy extends StatelessWidget {
  const _Busy();

  @override
  Widget build(BuildContext context) => const Center(
      child: SizedBox.square(dimension: 22, child: AtomicSpinner()));
}

/// [icon] on a disc that grows with the voice that is heard now.
class _Level extends StatelessWidget {
  const _Level({required this.level, required this.icon});
  final ValueNotifier<double> level;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    return Stack(alignment: Alignment.center, children: [
      ValueListenableBuilder<double>(
        valueListenable: level,
        builder: (context, value, _) => AnimatedContainer(
          key: const Key('live-level'),
          duration: const Duration(milliseconds: 100),
          width: 32 + 16 * value,
          height: 32 + 16 * value,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            color: c.main.withValues(alpha: 0.18),
          ),
        ),
      ),
      Icon(icon, size: 20, color: c.main),
    ]);
  }
}
