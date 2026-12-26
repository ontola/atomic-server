import {
  ACCOUNT_SIGN_IN_COPY,
  type AccountSignInCopy,
} from '@tomic/service-ui';

/**
 * The words of the shared sign-in form, in the language of the app. The form
 * itself comes from `@tomic/service-ui`, which the portal uses too and which
 * only knows English and Dutch. Brand names stay as they are, and so does
 * making a new secret, which the app does not offer here.
 */
export function accountSignInCopy(): AccountSignInCopy {
  const names = ACCOUNT_SIGN_IN_COPY.en;

  return {
    ...names,
    passkey: 'Sign in with passkey',
    secret: 'Sign in with secret',
    secretLabel: 'Your Atomic secret',
    secretSubmit: 'Sign in',
    or: /* @wc-include */ 'or',
    emailLabel: 'Email',
    send: 'Email me a link',
    sending: 'Sending',
    info: {
      open: 'How safe is each option?',
      title: 'How safe is each option?',
      close: 'Close',
      options: [
        {
          name: 'Passkey',
          text: 'The safest. Your fingerprint, face or screen lock proves it is you. The key stays on your device or in your password manager, a fake website cannot use it, and nobody else is involved.',
        },
        {
          name: names.google,
          text: 'Google confirms your email address to us, and that address is all we receive. Google learns that you signed in to Atomic. Whoever controls your Google account can sign in.',
        },
        {
          name: names.apple,
          text: 'The same as Google, with your Apple Account. Apple can hide your real address and give us a private relay address that forwards to you. Whoever controls your Apple Account can sign in.',
        },
        {
          name: names.github,
          text: "GitHub tells us your account number and your verified email addresses, and we use the main one. We ask to read nothing else, and do not keep GitHub's access. Whoever controls your GitHub account can sign in.",
        },
        {
          name: names.microsoft,
          text: 'For a work or school account (Entra ID). Microsoft tells us which organisation you belong to, your name, your account number there and your work address. Your organisation decides whether you may sign in and if you need a second step, and its administrators control your account.',
        },
        {
          name: 'Email link',
          text: 'We send a link that works once, within 24 hours, and a code to type where you asked for the email. The code works once, for 10 minutes, and nowhere else. Whoever can read your inbox can sign in. The email goes out through our mail provider, Postmark.',
        },
        {
          name: 'Secret',
          text: 'The key of your Atomic identity itself. It never leaves your device: it only signs a one-time challenge, and nobody else is involved. Whoever has it is you, so keep it somewhere safe, like a password manager.',
        },
      ],
      unlockTitle: 'What signing in opens',
      unlockAssisted:
        'Any of these is enough to open your Atomic identity on a new device. That works because Atomic keeps a key that, together with our database, can unlock your encrypted identity backup. Our service only hands it to your own account right after you sign in. So this is convenient, but not zero-knowledge: someone who got hold of both that key and our database could open your identity. You can turn this off under account recovery in the app, and rely only on your passkey or recovery code.',
      unlockSeparate:
        'Signing in gives you your account: billing, hosted drives and your encrypted backup. Opening your Atomic identity on a new device also needs your passkey or recovery code, which Atomic cannot read.',
    },
  };
}
