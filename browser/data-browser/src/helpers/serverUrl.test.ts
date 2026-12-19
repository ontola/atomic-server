import { describe, expect, it } from 'vitest';
import { driveServerLabel } from './serverUrl';

const did = 'did:ad:bafyexampledrive';

describe('driveServerLabel', () => {
  it('names a domain without scheme or default port', () => {
    expect(driveServerLabel(did, 'https://atomicdata.dev')).toBe(
      'atomicdata.dev',
    );
    expect(driveServerLabel(did, 'https://staging.atomicdata.dev:443/')).toBe(
      'staging.atomicdata.dev',
    );
    expect(driveServerLabel(did, 'http://example.com:80')).toBe('example.com');
  });
  it('keeps the port for an IP address or localhost', () => {
    expect(driveServerLabel(did, 'http://192.168.1.20:9883')).toBe(
      '192.168.1.20:9883',
    );
    expect(driveServerLabel(did, 'http://localhost:9883')).toBe(
      'localhost:9883',
    );
  });
  it('names the origin of an http drive, not the connected server', () => {
    expect(
      driveServerLabel('https://atomicdata.dev/drive', 'http://localhost:9883'),
    ).toBe('atomicdata.dev');
  });
  it('names an IP address or localhost server after its computer', () => {
    expect(driveServerLabel(did, 'http://192.168.1.20:9883', 'IRO')).toBe(
      'IRO',
    );
    expect(driveServerLabel(did, 'http://localhost:9883', 'IRO')).toBe('IRO');
    expect(
      driveServerLabel(
        'http://localhost:9883/drive',
        'http://localhost:9883/',
        'IRO',
      ),
    ).toBe('IRO');
  });
  it('falls back to host:port without a name', () => {
    expect(driveServerLabel(did, 'http://localhost:9883', null)).toBe(
      'localhost:9883',
    );
  });
  it('names only the connected server after its computer', () => {
    expect(
      driveServerLabel(
        'http://192.168.1.30:9883/drive',
        'http://localhost:9883',
        'IRO',
      ),
    ).toBe('192.168.1.30:9883');
  });
  it('keeps a domain, even when the server has a name', () => {
    expect(driveServerLabel(did, 'https://atomicdata.dev', 'IRO')).toBe(
      'atomicdata.dev',
    );
  });
  it('knows no name without a server', () => {
    expect(driveServerLabel(did, '')).toBeUndefined();
    expect(driveServerLabel(did, undefined)).toBeUndefined();
    expect(driveServerLabel(did, 'not a url')).toBeUndefined();
  });
});
