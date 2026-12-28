import { fetchManagedInfo } from '../helpers/managedServer';
import { inviteSignInUrl, inviteSignupUrl } from '../helpers/inviteSignup';
import { hasProfile } from '../components/Share/profileReviewed';
import { TeamProfileStep } from '../components/TeamProfileStep';
import { SecretStep } from '../components/NewIdentitySection';
import {
  useBoolean,
  useNumber,
  useResourceSnapshot,
  useTitle,
  useString,
  Agent,
  generateKeyPair,
  server,
  core,
  dataBrowser,
  useStore,
  type Server,
  SubtleCryptoProvider,
  JSCryptoProvider,
  type KeyPair,
  Resource,
  SaveQueuedError,
  agentSubject as mintAgentSubject,
} from '@tomic/react';

import { constructOpenURL } from '../helpers/navigation';
import { useSettings } from '../helpers/AppSettings';
import { ResourcePageProps } from './ResourcePage';
import { claimInvitedTask } from '../helpers/tasks/inviteTask';
import { useWelcomeLayoutEffect } from '../hooks/useWelcomeLayoutEffect';
import {
  ButtonStack,
  Page,
  PillButton,
  Shell,
  Subtitle,
  Title,
} from './getting-started/chrome';
import { Logo } from '../components/Logo';

import { useEffect, useEffectEvent, useRef, useState, type JSX } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { fetchPrivateDriveSubject } from '@helpers/privateDrive';
import { inviteHostDrive } from '@helpers/inviteHostDrive';
import { restoreOnAccountList } from '@hooks/useAccountDriveCatalog';
import { saveAgentToIDB } from '@helpers/agentStorage';

/** A View that opens an invite */
function InvitePage({ resource }: ResourcePageProps): JSX.Element {
  const store = useStore();
  const [signupTarget, setSignupTarget] = useState<string | null>();
  useEffect(() => {
    let active = true;
    void fetchManagedInfo(store.getServerUrl()).then(info => {
      const token = new URL(resource.subject).searchParams.get('token');
      if (active)
        setSignupTarget(token ? (inviteSignupUrl(info, token) ?? null) : null);
    });

    return () => {
      active = false;
    };
  }, [store, resource.subject]);
  const [usagesLeft] = useNumber(resource, server.properties.usagesLeft);
  const [write] = useBoolean(resource, server.properties.write);
  const [description] = useString(resource, core.properties.description);
  // Use plain `useNavigate` rather than `useNavigateWithTransition`. The
  // transition wrapper chains navigations through
  // `document.startViewTransition` whose `finished` promise never resolves
  // in headless test contexts (no compositor), wedging the next
  // post-invite navigate. The invite redirect runs once on accept; not
  // animating it is fine.
  const baseNavigate = useNavigate();
  const navigate = (to: string) => baseNavigate({ to });
  const { agent, setAgent, setDrive } = useSettings();
  const { resource: agentResource, ready: agentReady } = useResourceSnapshot(
    agent?.subject,
  );
  const [agentTitle] = useTitle(agentResource, 15);
  const [redirectURL, setRedirectURL] = useState<string | undefined>(undefined);
  const [agentSecret, setAgentSecret] = useState<string | undefined>();
  const [hasCopiedSecret, setHasCopiedSecret] = useState(false);
  const [reviewProfile, setReviewProfile] = useState(false);
  const [pendingKeys, setPendingKeys] = useState<{
    crypto?: CryptoKeyPair;
    real: KeyPair;
  }>();

  const getRedirectDestination = async (
    redirect: Resource<Server.Redirect>,
  ): Promise<string | undefined> => {
    const destinationValue = (await redirect.get(
      server.properties.destination,
    )) as unknown;
    const redirectProps = redirect.props as Record<string, unknown>;

    return (
      (typeof destinationValue === 'string' ? destinationValue : undefined) ??
      (redirectProps[server.properties.destination] as string | undefined) ??
      (redirectProps.destination as string | undefined)
    );
  };

  const goToRedirect = (destination?: string, activated?: boolean) => {
    const url = destination ?? redirectURL;
    if (!url) return;
    queueMicrotask(() => {
      navigate(constructOpenURL(url));
      void store.fetchResourceFromServer(url).finally(() => {
        // The invite's own drive is already the active one — leave it alone.
        // Falling through here is what used to send an invitee straight back
        // to their private drive: they'd land on the shared resource with a
        // sidebar showing their own drive, and no live subscription to the
        // one they were invited to.
        if (activated) {
          return;
        }

        const signedIn = store.getAgent();

        if (!signedIn?.subject) {
          return;
        }

        void fetchPrivateDriveSubject(store, signedIn).then(home => {
          if (home) {
            setDrive(home);
          }
        });
      });
    });
  };

  /**
   * Persist everything needed after accepting an invite.
   *
   * The Agent keeps only IDENTITY: name, isA, and the `privateDrive` pointer.
   * The per-user index lists (`sharedWithMe`, `drives`) live on the PRIVATE
   * DRIVE — the home index — not on the Agent. So this writes two resources:
   *  1. the Agent (identity + pointer), then
   *  2. the personal drive (the lists).
   * Order matters: the Agent's `privateDrive` must be saved before the drive's
   * lists, so the sidebar can resolve agent → privateDrive → lists.
   *
   * Returns both drives the caller has to choose between: the invitee's own
   * `privateDrive`, and `hostDrive` — the drive the invited resource lives on,
   * which is the one they should land in.
   */
  const persistAgentAfterInvite = async (
    subject: string,
    destination: string | undefined,
  ): Promise<{ privateDrive?: string; hostDrive?: string }> => {
    store.getResourceLoading(subject);
    let privateDriveSubject: string | undefined;
    let hostDriveSubject: string | undefined;

    try {
      // Keep the name saved in the shared profile step.
      const name = agentResource.get(core.properties.name);

      const currentIsA =
        (await agentResource.get(core.properties.isA)) ?? ([] as string[]);

      if (!currentIsA.includes(core.classes.agent)) {
        await agentResource.set(core.properties.isA, [
          ...currentIsA,
          core.classes.agent,
        ]);
      }

      await agentResource.save();

      // The home is DERIVED from the agent's key, so it is the one drive this
      // flow must not invent. Minting a fresh one here and pointing the Agent
      // at it wrote the lists below to a drive nothing reads: the sidebar
      // resolves the home from the key (`usePrivateDrive`), not from the
      // pointer, so "Shared with me" stayed empty after accepting an invite.
      //
      // `ensurePrivateDrive` also seeds the switcher list and writes the
      // pointer for older clients, which is why neither happens here anymore.
      // Saved first, so it links against a complete Agent rather than a
      // half-written one.
      // No literal for the unnamed case: `ensurePrivateDrive` already
      // defaults it, inside the library, where the i18n extractor cannot turn
      // a plain string into an injected hook in this non-component function.
      const driveResource = name?.trim()
        ? await store.ensurePrivateDrive(`${name.trim()}'s Drive`)
        : await store.ensurePrivateDrive();
      privateDriveSubject = driveResource.subject;

      // --- 2. Home-index lists, stored on the PRIVATE DRIVE ---
      if (destination) {
        // sharedWithMe is what the sidebar's "Shared with me" panel reads.
        // Set it first so a failure in the drive-bookmark code below doesn't
        // bubble to the outer catch and skip the drive `save()`.
        driveResource.push(core.properties.sharedWithMe, [destination], true);

        // Bookmark the drive the invited resource is stamped with, even when
        // its root is unreadable: an invite to a folder must lead back to
        // that folder's drive. This shares nothing; the sidebar lists only
        // what the invitee can read (#2992).
        try {
          const hostDrive = await inviteHostDrive(store, destination);

          if (hostDrive && hostDrive !== privateDriveSubject) {
            hostDriveSubject = hostDrive;
            driveResource.push(server.properties.drives, [hostDrive], true);
            void restoreOnAccountList(hostDrive);
          }
        } catch (e) {
          console.warn(
            '[invite] could not bookmark host drive (sharedWithMe still set):',
            e,
          );
        }
      }

      try {
        await driveResource.save();
      } catch (e) {
        // A private drive this server does not host waits for the app to
        // keep it on this device; the lists are written and come along.
        if (!(e instanceof SaveQueuedError)) throw e;
      }
    } catch (e) {
      store.notifyError(
        e instanceof Error
          ? e
          : new Error('Failed to persist agent after accepting invite'),
      );
    }

    return { privateDrive: privateDriveSubject, hostDrive: hostDriveSubject };
  };

  /**
   * Make the invite's drive the active one, so the sidebar shows what the
   * invitee was actually invited to. Falls back to their own drive when the
   * destination's drive can't be resolved (an unreadable or unstamped
   * resource) — which is also the new-agent case, where `drive` would
   * otherwise still be `baseURL`. Reports whether it set anything, so
   * `goToRedirect` knows not to overwrite it.
   */
  const activateDrive = (drives: {
    privateDrive?: string;
    hostDrive?: string;
  }): boolean => {
    const target = drives.hostDrive ?? drives.privateDrive;

    if (!target) {
      return false;
    }

    setDrive(target);

    return true;
  };

  /** The new account's secret is saved: finish accepting and open the drive. */
  const handleSecretSaved = async () => {
    // Takes the step off the screen, so a second tap finds nothing to press.
    setAgentSecret(undefined);
    const newAgentSubject = agent?.subject;

    if (!newAgentSubject) {
      goToRedirect();

      return;
    }

    const drives = await persistAgentAfterInvite(newAgentSubject, redirectURL);

    goToRedirect(undefined, activateDrive(drives));
  };

  // When the Invite is accepted, a new Agent might be created client-side.
  const [creating, setCreating] = useState(false);
  const [accepted, setAccepted] = useState(false);

  async function handleNew() {
    if (creating || signupTarget === undefined) return;

    if (signupTarget) {
      window.location.assign(signupTarget);

      return;
    }

    setCreating(true);

    try {
      const keypair = await generateKeyPair();

      let cryptoKeyPair: CryptoKeyPair | undefined;

      try {
        cryptoKeyPair =
          await SubtleCryptoProvider.createKeysFromKeyPair(keypair);
      } catch {
        // SubtleCrypto doesn't support Ed25519 in this environment.
        // We'll use JSCryptoProvider as a fallback below.
      }

      const provider = cryptoKeyPair
        ? new SubtleCryptoProvider(cryptoKeyPair)
        : new JSCryptoProvider(keypair.privateKey);

      const subject = mintAgentSubject(keypair.publicKey);
      const newAgent = new Agent(provider, subject);

      // Same reason as in `handleAccept`: a WebCrypto key cannot reproduce
      // this later, and this agent goes into the store before that runs.
      newAgent.privateDrive = await Agent.privateDriveSubjectFromSecret(
        Agent.buildSecret(keypair.privateKey, subject),
      );
      store.setAgent(newAgent);

      // Create the initial Agent resource using the Store instance,
      // otherwise it won't have a store bound (and `.save()` will fail).
      const newAgentResource = store.getResourceLoading(subject, {
        newResource: true,
      });
      await newAgentResource.set(core.properties.publicKey, keypair.publicKey);
      await newAgentResource.set(core.properties.isA, [core.classes.agent]);
      await newAgentResource.save();

      setAgent(newAgent);
      setPendingKeys({ crypto: cryptoKeyPair, real: keypair });
      setReviewProfile(true);
    } catch (error) {
      store.notifyError(error);
    } finally {
      setCreating(false);
    }
  }

  const handleAccept = async (keys?: {
    crypto?: CryptoKeyPair;
    real: KeyPair;
  }) => {
    const inviteURL = new URL(resource.subject);
    const redirect = await store.postToServer<Server.Redirect>(inviteURL.href);

    if (redirect.error) {
      throw redirect.error;
    }

    const destination = await getRedirectDestination(redirect);

    if (!destination) {
      store.notifyError(
        new Error('Invite accepted, but no destination was returned.'),
      );

      return;
    }

    // Someone invited for a task gets it now, before anything navigates away.
    // They have the access either way, so a failure does not stop them.
    const token = inviteURL.searchParams.get('token');

    if (token)
      await claimInvitedTask(store, token, { peer: false }).catch(error =>
        store.notifyError(error as Error),
      );

    if (keys) {
      const newAgentSubject = mintAgentSubject(keys.real.publicKey);
      const secret = Agent.buildSecret(
        keys.real.privateKey,
        newAgentSubject,
        destination,
      );

      const provider = keys.crypto
        ? new SubtleCryptoProvider(keys.crypto)
        : new JSCryptoProvider(keys.real.privateKey);
      const newAgent = new Agent(provider, newAgentSubject, destination);

      // The home drive is the signature this key makes over its genesis cert,
      // and a WebCrypto key signs differently every time — so it can only be
      // computed here, while the raw key is still in hand, and must then be
      // carried. Skipping it left the agent permanently unable to name its own
      // home: the sidebar's home-index panels resolve the drive from the key,
      // found nothing, and rendered as though nothing had ever been shared.
      newAgent.privateDrive = await Agent.privateDriveSubjectFromSecret(secret);

      // Stored as the secret, not as the keypair. The keypair overload has
      // nothing to derive the above from and writes it as undefined, which is
      // what threw it away a line after it was computed. This path still
      // prefers the non-extractable keypair, and it also covers the JS-crypto
      // fallback, which previously persisted no agent at all.
      // `adoptOnDevice: false` keeps this to storage. Signing in is the moment
      // a device takes on an identity; opening an invite link is not — this
      // runs on a desktop that may already hold its owner's agent, and the
      // embedded node should not start signing as whoever accepted an invite.
      await saveAgentToIDB(secret, { adoptOnDevice: false });

      setAgentSecret(secret);
      setAgent(newAgent);
    } else {
      setAccepted(true);
      setRedirectURL(destination);

      void (async () => {
        const drives = await persistAgentAfterInvite(
          agentSubject!,
          destination,
        );

        goToRedirect(destination, activateDrive(drives));
      })();

      return;
    }

    setAccepted(true);
    // New agent: the page now hands over the secret; `handleSecretSaved`
    // persists and redirects.
    setRedirectURL(destination);
  };

  const agentSubject = agent?.subject;

  const resumeAcceptance =
    new URLSearchParams(window.location.search).get('accept') === 'true';
  const resumed = useRef(false);
  const [resumeError, setResumeError] = useState(false);
  const acceptAfterSignup = useEffectEvent(() => {
    void handleAccept().catch(error => {
      setResumeError(true);
      store.notifyError(error);
    });
  });
  useEffect(() => {
    if (!resumeAcceptance || !agentSubject || !agentReady || resumed.current)
      return;
    resumed.current = true;
    acceptAfterSignup();
  }, [resumeAcceptance, agentSubject, agentReady]);

  useWelcomeLayoutEffect();

  // Extract the resource name from the server-generated description
  // Format: "Stateless invite to edit/view the resource: ResourceName"
  const resourceName = description?.split(': ').pop();

  const askingProfile =
    reviewProfile && !!agentSubject && !creating && !accepted;

  // The invitation is accepted at this point, so the page is about one thing:
  // the secret.
  if (agentSecret) {
    return (
      <Shell>
        <Page>
          <Logo style={{ width: 180, maxWidth: '100%' }} />
          <SecretStep
            secret={agentSecret}
            name={agentResource.get(core.properties.name)}
            secretBackedUp={hasCopiedSecret}
            onCopy={() => setHasCopiedSecret(true)}
            onDownloadBackup={() => setHasCopiedSecret(true)}
            onConfirm={() => void handleSecretSaved()}
            verifySecret={false}
          />
        </Page>
      </Shell>
    );
  }

  return (
    <Shell>
      <Page $centred={!askingProfile}>
        <Logo style={{ width: 180, maxWidth: '100%' }} />
        <InviteTitle write={!!write} name={resourceName} />
        {creating ? (
          <p role='status'>Creating your account…</p>
        ) : accepted ? (
          <p role='status'>Invite accepted. Finishing setup…</p>
        ) : resumeAcceptance && agentSubject && !resumeError ? (
          <p role='status'>Accepting your invitation…</p>
        ) : reviewProfile && agentSubject ? (
          <TeamProfileStep
            subject={agentSubject}
            onContinue={async () => {
              await handleAccept(pendingKeys);
            }}
          />
        ) : usagesLeft === 0 ? (
          <Subtitle>
            Sorry, this invite has no usages left. Ask for a new one.
          </Subtitle>
        ) : (
          <ButtonStack>
            {agentSubject ? (
              <PillButton
                data-test='accept-existing'
                disabled={!agentReady}
                onClick={() => {
                  if (
                    hasProfile(
                      agentResource.get(dataBrowser.properties.icon),
                      agentResource.get(core.properties.name),
                    )
                  ) {
                    void handleAccept().catch(error =>
                      store.notifyError(error),
                    );
                  } else {
                    setReviewProfile(true);
                  }
                }}
              >
                Accept as {agentTitle}
              </PillButton>
            ) : (
              <>
                <PillButton
                  data-test='accept-new'
                  disabled={signupTarget === undefined}
                  onClick={handleNew}
                >
                  Create account and accept
                </PillButton>
                <PillButton
                  data-test='accept-sign-in'
                  disabled={signupTarget === undefined}
                  onClick={() => {
                    if (signupTarget) {
                      window.location.assign(signupTarget);

                      return;
                    }

                    // Sign in with the invitation in hand: the welcome flow
                    // comes back here (`accept=true`) afterwards. Account
                    // settings dropped it (#3163).
                    const token = new URL(resource.subject).searchParams.get(
                      'token',
                    );
                    if (token) navigate(inviteSignInUrl(token));
                  }}
                  subtle
                >
                  I already have an account
                </PillButton>
              </>
            )}
          </ButtonStack>
        )}
      </Page>
    </Shell>
  );
}

/** Whole sentences per case, so each can be translated in its own word order. */
function InviteTitle({ write, name }: { write: boolean; name?: string }) {
  if (name) {
    return write ? (
      <Title>You&apos;ve been invited to edit &quot;{name}&quot;</Title>
    ) : (
      <Title>You&apos;ve been invited to view &quot;{name}&quot;</Title>
    );
  }

  return write ? (
    <Title>You&apos;ve been invited to edit</Title>
  ) : (
    <Title>You&apos;ve been invited to view</Title>
  );
}

export default InvitePage;
