import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Agent } from './agent.js';
import { generateKeyPair, normalizeSecret } from './CryptoProvider.js';

// ---- Agent secrets, shared with Rust ----
//
// `agent_secret_vectors.json` is read here and by `lib/src/agents.rs`
// (`shared_secret_vectors_parse_like_the_browser`). A secret is made on one
// platform (the web app, the desktop app, Flutter through `atomic_lib`) and
// pasted on another, so both parsers must agree on every spelling: padded or
// not, URL-safe or standard alphabet, `did:ad:agent` or `atomic:agent`,
// legacy http subjects, paste whitespace, wrapped lines, quotes.
//
// The file holds a recipe, never an encoded secret: the key is generated
// here at test time and each case says how to build, encode and paste it.

type PrivateKeySpelling = 'urlSafe' | 'standardPadded';
type SubjectSpelling = 'did' | 'atomic' | 'http';
type Encoding = 'standardPadded' | 'urlSafeUnpadded';
type PasteStep =
  | 'surroundingWhitespace'
  | 'wrapLF'
  | 'wrapCRLF'
  | 'quotes'
  | 'zeroWidth'
  | 'truncateHalf';

interface Recipe {
  privateKey: PrivateKeySpelling;
  subject: SubjectSpelling;
  initialDrive?: string;
}

interface Case {
  name: string;
  secret: Recipe;
  encode: Encoding;
  paste: PasteStep[];
  expectUrlSafeChars?: boolean;
}

type Invalid =
  | (Case & { make?: undefined })
  | { name: string; make: 'privateKey31Bytes' }
  | { name: string; make: 'literal'; literal: string };

const vectors = JSON.parse(
  readFileSync(new URL('./agent_secret_vectors.json', import.meta.url), 'utf8'),
) as { cases: Case[]; invalid: Invalid[] };

const toBytes = (s: string) => new TextEncoder().encode(s);
const standardPadded = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString('base64');
const urlSafeUnpadded = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString('base64url');
const fromUrlSafe = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

const chunks = (s: string, size = 20) =>
  s.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) ?? [];

const pasteSteps: Record<PasteStep, (s: string) => string> = {
  surroundingWhitespace: s => `  ${s}\n`,
  wrapLF: s => chunks(s).join('\n'),
  wrapCRLF: s => chunks(s).join('\r\n'),
  quotes: s => `"${s}"`,
  zeroWidth: s => `﻿${chunks(s).join('​')}`,
  truncateHalf: s => s.slice(0, Math.floor(s.length / 2)),
};

interface Key {
  privateKey: string;
  publicKey: string;
}

const subjectFor = (spelling: SubjectSpelling, publicKey: string) =>
  ({
    did: `did:ad:agent:${publicKey}`,
    atomic: `atomic:agent:${publicKey}`,
    http: `http://localhost:9883/agents/${publicKey}`,
  })[spelling];

/** Builds, encodes and pastes a secret for `key` as the case says. */
const makeSecret = (key: Key, c: Omit<Case, 'name'>): string => {
  const privateKey =
    c.secret.privateKey === 'urlSafe'
      ? key.privateKey
      : standardPadded(fromUrlSafe(key.privateKey));
  const json = JSON.stringify({
    privateKey,
    subject: subjectFor(c.secret.subject, key.publicKey),
    initialDrive: c.secret.initialDrive,
  });
  const encoded =
    c.encode === 'standardPadded'
      ? standardPadded(toBytes(json))
      : urlSafeUnpadded(toBytes(json));

  return c.paste.reduce((s, step) => pasteSteps[step](s), encoded);
};

/** `atomic:agent:` and `did:ad:agent:` name the same agent. */
const canonical = (subject: string) => subject.replace(/^atomic:/, 'did:ad:');

/** Either parser may refuse; neither may return an agent. */
const expectRefused = async (secret: string) => {
  let agent: Agent | undefined;

  try {
    agent = Agent.fromSecret(secret, 'js');
    await agent.getPublicKey();
  } catch {
    agent = undefined;
  }

  expect(agent).toBeUndefined();
};

describe('agent secret vectors shared with Rust', () => {
  it('has vectors to check', () => {
    expect(vectors.cases.length).toBeGreaterThanOrEqual(11);
    expect(vectors.invalid.length).toBeGreaterThanOrEqual(3);
  });

  for (const vector of vectors.cases) {
    for (const type of ['js', 'subtle'] as const) {
      it(`${vector.name} (${type})`, async () => {
        const key = await generateKeyPair();
        const secret = makeSecret(key, vector);

        if (vector.expectUrlSafeChars) {
          // The case must stay meaningful.
          if (!/[-_]/.test(secret)) {
            throw new Error('the recipe no longer yields - or _');
          }
        }

        const agent =
          type === 'js'
            ? Agent.fromSecret(secret, 'js')
            : await Agent.fromSecret(secret);

        expect(await agent.getPublicKey()).toBe(key.publicKey);
        expect(canonical(agent.subject!)).toBe(`did:ad:agent:${key.publicKey}`);
        expect(agent.initialDrive).toBe(vector.secret.initialDrive);
      });
    }
  }

  it('normalizeSecret writes what Agent.buildSecret writes', async () => {
    const key = await generateKeyPair();
    const subject = `did:ad:agent:${key.publicKey}`;
    const built = Agent.buildSecret(key.privateKey, subject, 'did:ad:drive');

    for (const vector of vectors.cases) {
      if (vector.secret.privateKey !== 'urlSafe') continue;
      if (vector.secret.subject !== 'did') continue;

      const pasted = makeSecret(key, {
        ...vector,
        secret: { ...vector.secret, initialDrive: 'did:ad:drive' },
      });
      expect(normalizeSecret(pasted), vector.name).toBe(built);
    }

    const json = new TextDecoder().decode(Buffer.from(built, 'base64'));
    expect(normalizeSecret(`  ${json}\n`)).toBe(built);
    expect(normalizeSecret(built)).toBe(built);
  });

  it('normalizeSecret refuses what cannot be base64', () => {
    expect(() => normalizeSecret('not a secret!')).toThrow();
    expect(() => normalizeSecret('')).toThrow();
    expect(() => normalizeSecret('"  "')).toThrow();
  });

  it('the URL-safe case really holds - or _', async () => {
    const vector = vectors.cases.find(c => c.expectUrlSafeChars)!;
    const secret = makeSecret(await generateKeyPair(), vector);

    expect(secret).toMatch(/[-_]/);
  });

  for (const vector of vectors.invalid) {
    it(`refuses: ${vector.name}`, async () => {
      const key = await generateKeyPair();
      let secret: string;

      if (vector.make === 'literal') {
        secret = vector.literal;
      } else if (vector.make === 'privateKey31Bytes') {
        const short = urlSafeUnpadded(fromUrlSafe(key.privateKey).slice(0, 31));
        secret = makeSecret(
          { privateKey: short, publicKey: key.publicKey },
          {
            secret: { privateKey: 'urlSafe', subject: 'did' },
            encode: 'standardPadded',
            paste: [],
          },
        );
      } else {
        secret = makeSecret(key, vector);
      }

      await expectRefused(secret);
    });
  }
});
