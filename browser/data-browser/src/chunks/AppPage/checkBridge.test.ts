// @wc-ignore-file
import { describe, expect, it } from 'vitest';
import { CHECK_NO_DATA_MESSAGE, answerWithoutData } from './checkBridge';
import { verdictOfFailure } from './AppVerifierContext';
import type { HostRequest } from './hostStore';

const where = { app: 'did:ad:app' };
const ask = (op: string, extra: Partial<HostRequest> = {}) =>
  answerWithoutData({ __atomic: true, id: 7, op, ...extra }, where);

describe('answerWithoutData', () => {
  it('refuses to read a resource or a file', () => {
    expect(ask('get', { subject: 'did:ad:secret' })).toEqual({
      id: 7,
      error: CHECK_NO_DATA_MESSAGE,
    });
    expect(ask('readFile', { subject: 'did:ad:file' }).error).toBe(
      CHECK_NO_DATA_MESSAGE,
    );
  });

  it('finds nothing when asked to search or query', () => {
    expect(ask('search', { value: 'salary' })).toEqual({ id: 7, result: [] });
    expect(ask('query', { property: 'p', value: 'v' })).toEqual({
      id: 7,
      result: [],
    });
    expect(ask('getMany', { subjects: ['did:ad:a'] }).result).toEqual([
      { subject: 'did:ad:a', error: CHECK_NO_DATA_MESSAGE },
    ]);
  });

  it('refuses writes, other services and host dialogs', () => {
    for (const op of [
      'create',
      'save',
      'destroy',
      'apply',
      'undo',
      'uploadFile',
      'proxyFetch',
      'proxyCapability',
      'proxyConnect',
      'call',
      'collection',
      'openExternal',
      'fetchPublicDocument',
      'download',
      'openResource',
      'setPreference',
      'something-new',
    ]) {
      expect(ask(op), op).toEqual({ id: 7, error: CHECK_NO_DATA_MESSAGE });
    }
  });

  it('still tells the app where it is, so it can draw its first screen', () => {
    expect(ask('app').result).toBe('did:ad:app');
    expect(ask('data').result).toEqual({ table: 'did:ad:app' });
    expect(ask('context').result).toEqual({ subject: 'did:ad:app' });
    expect(ask('subscribe', { subject: 'did:ad:a' }).result).toBe(true);
  });
});

describe('verdictOfFailure', () => {
  it('does not call an app broken for wanting data', () => {
    expect(verdictOfFailure(`Uncaught: ${CHECK_NO_DATA_MESSAGE}`).verdict).toBe(
      'unknown',
    );
  });

  it('reports a real error as broken', () => {
    expect(verdictOfFailure('x is not defined', 'at view')).toEqual({
      verdict: 'broken',
      message: 'x is not defined',
      stack: 'at view',
    });
  });
});
