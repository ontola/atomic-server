import { configure } from '@testing-library/react';
import '../../resource-ui/test/setup';

// `waitFor` gives up after one second by default. In CI this suite shares the
// host with every other package's tests, and hook tests that wait for a store
// fetch or a query to settle missed that second without anything being wrong
// (different ones on each run). Wait longer; a real hang still fails.
configure({ asyncUtilTimeout: 5_000 });

// A Store with a `serverUrl` opens a WebSocket. There is no server in unit
// tests, so a real one fails and logs that, often after the last test of the
// file. Vitest then reports `Closing rpc while "onUserConsoleLog" was pending`
// and fails the run although every test passed. This socket never connects. A
// test about connections stubs its own over it.
class IdleWebSocket extends EventTarget {
  public static readonly CONNECTING = 0;
  public static readonly OPEN = 1;
  public static readonly CLOSING = 2;
  public static readonly CLOSED = 3;

  public binaryType = 'blob';
  public readyState = IdleWebSocket.CONNECTING;

  public send() {}

  public close() {
    this.readyState = IdleWebSocket.CLOSED;
  }
}

Object.defineProperty(globalThis, 'WebSocket', {
  configurable: true,
  writable: true,
  value: IdleWebSocket,
});
