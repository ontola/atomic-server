import 'account/client.dart' show AtomicNoAssistedRecovery;
import 'error_snack.dart' show cleanError;
import 'strings.dart';

/// [error] as text for a person, in the language of [t]: without Dart's
/// exception prefixes, and translated when it is one of [errorTexts]. Also
/// finds such a sentence before a detail in brackets ("The backup failed
/// (SocketException)") and on either side of a colon ("Could not save: …").
/// Anything else, such as a server's own words, stays as it came.
String shownError(Translate t, Object error) => _shown(t,
    cleanError('$error'.replaceFirst(RegExp('^FormatException: '), '')));

String _shown(Translate t, String text) {
  final whole = t(text);
  if (whole != text) return whole;
  final detail = RegExp(r'^(.+) (\([^()]*\))$', dotAll: true).firstMatch(text);
  if (detail != null) return '${_shown(t, detail[1]!)} ${detail[2]}';
  final silent = RegExp(r'^(\S+) does not answer\.$').firstMatch(text);
  if (silent != null) {
    return t('{host} does not answer.', {'host': silent[1]});
  }
  const advice = AtomicNoAssistedRecovery.advice;
  if (text.endsWith(' $advice')) {
    final reason = text.substring(0, text.length - advice.length - 1);
    return '${t(reason)} ${t(advice)}';
  }
  final colon = text.indexOf(': ');
  if (colon < 0) return text;
  return '${t(text.substring(0, colon))}: '
      '${_shown(t, text.substring(colon + 2))}';
}

/// The sentences that are thrown or kept as English text, where no language is
/// at hand, and shown later through [shownError]. They are listed here so that
/// the catalogs have them; `error_texts_test.dart` checks that each one is
/// still in the source.
List<String> errorTexts(Translate t) => [
      // The account provider (account/client.dart).
      t('Sign in again to continue'),
      t('Sign in first'),
      t('This sign-in link has expired or was already used'),
      t('Could not sign in with the link'),
      t('That code is not right. Check the email and try again.'),
      t('This code no longer works. Ask for a new email.'),
      t('Could not sign in with the code'),
      t('Could not send the email'),
      t('Could not start the sign-up'),
      t('Could not create the account'),
      t('The account provider took too long to answer'),
      t('Could not reach the account provider'),
      t('Too many attempts. Try again shortly'),
      t('Account request failed'),
      t('Invalid account response'),
      t('This account has no backup yet.'),
      t('This account has an older backup the app cannot open.'),
      t("This account's backup was made with a key that is no longer in use."),
      t("This account's backup can't be opened in the app yet."),
      t('Paste your Atomic secret, or open your identity once in the web app of your account and try again.'),
      t('Account backup belongs to another account'),
      t('Sign in again in the browser to unlock this device'),
      t('Your account could not unlock this backup'),
      t('Included AI is unavailable'),
      t('Included AI failed'),
      // An identity from the browser.
      t('The identity from the browser could not be opened'),
      t('The identity from the browser is incomplete'),
      t('The identity from the browser does not match'),
      // Cloud Vault.
      t('Cloud Vault request failed'),
      t('Cloud Vault is not available on this account'),
      t('The stored vault key is malformed'),
      t('The vault key was not stored'),
      t('Cloud Vault gave no place for a part of this backup'),
      t('Cloud Vault answered with an invalid address'),
      t('This part of the backup does not fit its place'),
      t('Uploading the backup took too long'),
      t('Uploading the backup failed'),
      t('Downloading the backup took too long'),
      t('Downloading the backup failed'),
      t('atomic.place limits how often an account is checked. It allows it again within an hour'),
      t('The account could not be checked'),
      t('This account belongs to another identity'),
      t('The backup of this drive was switched off elsewhere'),
      t('This account cannot back this drive up'),
      t('The backup of this drive belongs to another identity'),
      t('A part of the backup of another device could not be read'),
      t('The key of this backup is missing from the account'),
      t('The key of this backup was just replaced'),
      t('There is nothing in this backup yet'),
      t('This drive is larger than Cloud Vault takes'),
      t('Another device is backing up at the same time'),
      t('This account has no backup of this drive'),
      t('The backup of this drive could not be read'),
      t('Someone else signed in in the meantime'),
      t('Cloud Vault is paused for this account'),
      t('The backup failed'),
      // Devices, invitations and identities.
      t('Could not start pairing'),
      t('Could not open the drive of that code'),
      t('This is not an Atomic pairing code'),
      t('That is not an invite link. Paste the whole link you were sent.'),
      t('This is not a valid invite. Check the link and try again.'),
      t('This invite has expired. Ask for a new one.'),
      t('The device that made this invite is offline. Ask them to open the app, then try again.'),
      t('The drive did not arrive. Check that the person who invited you has the app open, or ask them for a new invite.'),
      t('This app cannot open this invite. Open the link in a browser.'),
      t('This account is not kept on this device.'),
      t('Sign in with an account, or with the secret key of a device.'),
      t('A browser keeps no other accounts.'),
      t('Signed out.'),
      t('A name is needed.'),
      t('Connect to a server to invite someone from a browser.'),
      t('A browser cannot sync with a device directly. Use the app for that.'),
      // The app in flutter/.
      t('This device has no identity yet'),
      t('Another account is signed in now'),
      t('This account is no longer on this device'),
      t('This is not a secret key'),
      t('Sign out of this account to remove it'),
      t('Secure storage holds other accounts'),
      t('The portal could not identify the account for this link'),
      t('Another drive was opened in the meantime.'),
      t('This drive is not on a server, so you can only share the whole drive with a link. Open the drive and share it from there.'),
      t('A link to a drive that is not on a server cannot have a limit.'),
      t('This app does not know that server.'),
      t('The server did not answer in time.'),
      t('The server does not have the drive.'),
      t('Choose an image (JPEG, PNG, GIF or WebP)'),
      t('That picture is larger than 16 MB'),
      t('Feedback is not set up in this build'),
      t('Couldn\u2019t access the Keychain'),
      t('Couldn\u2019t access secure storage'),
      t('Couldn’t reach your devices'),
      t('No other device answered. Open the app on a device that has your drive and keep it on the same network.'),
      t('Could not look for your devices. Check your internet connection and try again.'),
      t('Could not reach your other devices.'),
      t('Something went wrong while syncing. Try again in a moment.'),
      t('Couldn’t connect. Check your internet connection and try again.'),
      t('You can still only read this drive. Check that the person who invited you has the app open, or ask them for a new invite.'),
      t('You can only read this, so nothing was changed.'),
      t('Sync timed out after 25s. Keep both devices open on Wi-Fi and try again.'),
      // Voice and the included AI (atomic_chat).
      t('Link your atomic.place account to use this.'),
      t('Your account does not include AI.'),
      t('Turn on AI in a chat first.'),
      t('Could not reach your account.'),
      t('Voice is not on for your account.'),
      t('No credits left.'),
      t('No credits left for voice input.'),
      t('No internet connection for voice input.'),
      t('The account could not transcribe that. Try again.'),
      t('Voice input failed.'),
      t('The account is not available.'),
      t('Voice input is not available. Allow the microphone in system settings.'),
      t('No internet connection for speech recognition.'),
      t('Microphone permission is needed.'),
      t('Voice input is busy, try again.'),
      t('OpenRouter failed'),
      t('OpenRouter rejected the key'),
      t('OpenRouter returned no transcript.'),
      t('Web tools and search are unavailable for this answer.'),
      t('Some tools are unavailable for this answer.'),
      t('Something went wrong.'),
      t('Stopped'),
      t('The welcome drive came back without a document to open'),
    ];
