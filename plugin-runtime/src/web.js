// The web platform APIs a bundled module expects and QuickJS does not have.
//
// A plugin's background entry is the same bundle as its view, and bundles
// reach for `URL`, `TextEncoder` or `structuredClone` without thinking. Each
// one here is defined only when missing, does what the standard says for the
// inputs a data plugin gives it, and throws for what it does not cover
// rather than answering wrong. No I/O: nothing here can reach anything.
//
// Evaluated after the prelude, which provides the clock (`__atomicClock`),
// the timer queue and the entropy (`__atomicEntropy`).
(function () {
  const g = globalThis;
  const define = (name, value) => {
    if (g[name] === undefined) g[name] = value;
  };

  // ---- console: a plugin's logging goes nowhere ----
  const quiet = () => undefined;
  define('console', {
    log: quiet,
    info: quiet,
    warn: quiet,
    error: quiet,
    debug: quiet,
    trace: quiet,
  });

  define('queueMicrotask', fn => {
    Promise.resolve().then(fn);
  });
  define('performance', { now: () => g.__atomicClock.monotonic() });

  class DOMException extends Error {
    constructor(message = '', name = 'Error') {
      super(message);
      this.name = name;
    }
  }
  define('DOMException', DOMException);

  // ---- Text ----
  class TextEncoder {
    get encoding() {
      return 'utf-8';
    }
    encode(input = '') {
      const text = String(input);
      const out = [];
      for (let i = 0; i < text.length; i++) {
        let c = text.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
          const low = text.charCodeAt(i + 1);
          if (low >= 0xdc00 && low <= 0xdfff) {
            c = 0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00);
            i++;
          } else c = 0xfffd;
        } else if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000)
          out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else
          out.push(
            0xf0 | (c >> 18),
            0x80 | ((c >> 12) & 63),
            0x80 | ((c >> 6) & 63),
            0x80 | (c & 63),
          );
      }
      return new Uint8Array(out);
    }
  }
  define('TextEncoder', TextEncoder);

  const bytesOf = input => {
    if (input === undefined) return new Uint8Array(0);
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input))
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new TypeError('Expected an ArrayBuffer or a view on one');
  };

  class TextDecoder {
    constructor(label = 'utf-8', options = {}) {
      const name = String(label).toLowerCase();
      if (name !== 'utf-8' && name !== 'utf8')
        throw new RangeError(`The encoding ${label} is not supported`);
      this.fatal = options.fatal === true;
      this.ignoreBOM = options.ignoreBOM === true;
      this._rest = [];
    }
    get encoding() {
      return 'utf-8';
    }
    decode(input, options = {}) {
      const bytes = [...this._rest, ...bytesOf(input)];
      this._rest = [];
      let out = '';
      let i = 0;
      const bad = () => {
        if (this.fatal) throw new TypeError('The encoded data was not valid');
        out += '\ufffd';
      };
      if (!this.ignoreBOM && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
        i = 3;
      while (i < bytes.length) {
        const b = bytes[i];
        let need = 0;
        let code = 0;
        let min = 0;
        if (b < 0x80) {
          out += String.fromCharCode(b);
          i++;
          continue;
        } else if (b >= 0xc2 && b <= 0xdf) {
          need = 1;
          code = b & 0x1f;
          min = 0x80;
        } else if (b >= 0xe0 && b <= 0xef) {
          need = 2;
          code = b & 0x0f;
          min = 0x800;
        } else if (b >= 0xf0 && b <= 0xf4) {
          need = 3;
          code = b & 0x07;
          min = 0x10000;
        } else {
          bad();
          i++;
          continue;
        }
        if (i + need >= bytes.length) {
          // The sequence runs past the end of what is here.
          let plausible = true;
          for (let k = i + 1; k < bytes.length; k++)
            if ((bytes[k] & 0xc0) !== 0x80) plausible = false;
          if (plausible) {
            if (options.stream) {
              this._rest = bytes.slice(i);
              return out;
            }
            bad();
            break;
          }
        }
        let ok = true;
        for (let k = 1; k <= need; k++) {
          const next = bytes[i + k];
          if ((next & 0xc0) !== 0x80) {
            ok = false;
            break;
          }
          code = (code << 6) | (next & 0x3f);
        }
        if (!ok || code < min || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
          bad();
          i++;
          continue;
        }
        out += String.fromCodePoint(code);
        i += need + 1;
      }
      return out;
    }
  }
  define('TextDecoder', TextDecoder);

  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  define('btoa', input => {
    const text = String(input);
    let out = '';
    for (let i = 0; i < text.length; i += 3) {
      const a = text.charCodeAt(i);
      const b = text.charCodeAt(i + 1);
      const c = text.charCodeAt(i + 2);
      if (a > 255 || b > 255 || c > 255)
        throw new DOMException(
          'The string to be encoded contains characters outside of the Latin1 range.',
          'InvalidCharacterError',
        );
      out += B64[a >> 2] + B64[((a & 3) << 4) | ((b || 0) >> 4)];
      out += Number.isNaN(b) ? '=' : B64[((b & 15) << 2) | ((c || 0) >> 6)];
      out += Number.isNaN(c) ? '=' : B64[c & 63];
    }
    return out;
  });
  define('atob', input => {
    let text = String(input).replace(/[\t\n\f\r ]/g, '');
    if (text.length % 4 === 0) text = text.replace(/==?$/, '');
    if (text.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(text))
      throw new DOMException(
        'The string to be decoded is not correctly encoded.',
        'InvalidCharacterError',
      );
    let out = '';
    let bits = 0;
    let acc = 0;
    for (const ch of text) {
      acc = (acc << 6) | B64.indexOf(ch);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out += String.fromCharCode((acc >> bits) & 255);
      }
    }
    return out;
  });

  // ---- structuredClone: data, not behaviour ----
  define('structuredClone', value => {
    const seen = new Map();
    const refuse = what => {
      throw new DOMException(`${what} could not be cloned.`, 'DataCloneError');
    };
    const clone = input => {
      if (typeof input === 'function') refuse('A function');
      if (typeof input === 'symbol') refuse('A symbol');
      if (input === null || typeof input !== 'object') return input;
      if (seen.has(input)) return seen.get(input);
      if (input instanceof Date) return new Date(input.getTime());
      if (input instanceof RegExp) return new RegExp(input.source, input.flags);
      if (input instanceof ArrayBuffer) return input.slice(0);
      if (ArrayBuffer.isView(input)) {
        if (input instanceof DataView)
          return new DataView(input.buffer.slice(0), input.byteOffset, input.byteLength);
        return new input.constructor(input);
      }
      if (input instanceof Boolean || input instanceof Number || input instanceof String)
        return Object(input.valueOf());
      if (input instanceof Error) {
        const copy = new (g[input.name] === input.constructor ? input.constructor : Error)(
          input.message,
        );
        seen.set(input, copy);
        copy.name = input.name;
        if (input.stack !== undefined) copy.stack = input.stack;
        if (input.cause !== undefined) copy.cause = clone(input.cause);
        return copy;
      }
      if (input instanceof Map) {
        const copy = new Map();
        seen.set(input, copy);
        for (const [key, item] of input) copy.set(clone(key), clone(item));
        return copy;
      }
      if (input instanceof Set) {
        const copy = new Set();
        seen.set(input, copy);
        for (const item of input) copy.add(clone(item));
        return copy;
      }
      if (Array.isArray(input)) {
        const copy = new Array(input.length);
        seen.set(input, copy);
        for (const key of Object.keys(input)) copy[key] = clone(input[key]);
        return copy;
      }
      const proto = Object.getPrototypeOf(input);
      if (input instanceof Promise || input instanceof WeakMap || input instanceof WeakSet)
        refuse('This object');
      // A class instance loses its prototype, as the standard has it.
      const copy = {};
      seen.set(input, copy);
      for (const key of Object.keys(input)) copy[key] = clone(input[key]);
      void proto;
      return copy;
    };
    return clone(value);
  });

  // ---- Abort ----
  class Event {
    constructor(type) {
      this.type = String(type);
      this.defaultPrevented = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }
  class EventTarget {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, listener, options) {
      if (!listener) return;
      const list = this._listeners.get(type) ?? [];
      if (list.some(entry => entry.listener === listener)) return;
      list.push({ listener, once: !!(options && options.once) });
      this._listeners.set(type, list);
    }
    removeEventListener(type, listener) {
      const list = this._listeners.get(type);
      if (list)
        this._listeners.set(
          type,
          list.filter(entry => entry.listener !== listener),
        );
    }
    dispatchEvent(event) {
      event.target = this;
      for (const entry of [...(this._listeners.get(event.type) ?? [])]) {
        if (entry.once) this.removeEventListener(event.type, entry.listener);
        if (typeof entry.listener === 'function') entry.listener.call(this, event);
        else entry.listener.handleEvent(event);
      }
      const handler = this['on' + event.type];
      if (typeof handler === 'function') handler.call(this, event);
      return !event.defaultPrevented;
    }
  }
  define('Event', Event);
  define('EventTarget', EventTarget);

  class AbortSignal extends EventTarget {
    constructor() {
      super();
      this.aborted = false;
      this.reason = undefined;
      this.onabort = null;
    }
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    }
    static abort(reason) {
      const signal = new AbortSignal();
      abort(signal, reason);
      return signal;
    }
    static timeout(ms) {
      const signal = new AbortSignal();
      g.setTimeout(
        () => abort(signal, new DOMException('The operation timed out.', 'TimeoutError')),
        ms,
      );
      return signal;
    }
    static any(signals) {
      const signal = new AbortSignal();
      for (const source of signals) {
        if (source.aborted) {
          abort(signal, source.reason);
          break;
        }
        source.addEventListener('abort', () => abort(signal, source.reason), { once: true });
      }
      return signal;
    }
  }
  function abort(signal, reason) {
    if (signal.aborted) return;
    signal.aborted = true;
    signal.reason =
      reason === undefined
        ? new DOMException('This operation was aborted', 'AbortError')
        : reason;
    signal.dispatchEvent(new Event('abort'));
  }
  class AbortController {
    constructor() {
      this.signal = new AbortSignal();
    }
    abort(reason) {
      abort(this.signal, reason);
    }
  }
  define('AbortSignal', AbortSignal);
  define('AbortController', AbortController);

  // ---- URL ----
  const SPECIAL = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443', 'ftp:': '21', 'file:': '' };
  const utf8 = new TextEncoder();
  const percent = (text, keep) => {
    let out = '';
    for (const ch of text) {
      if (keep(ch)) out += ch;
      else for (const b of utf8.encode(ch)) out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
    }
    return out;
  };
  const C0 = ch => ch > '\u001f' && ch < '\u007f';
  const keepPath = ch => C0(ch) && !' "#<>?`{}'.includes(ch);
  const keepQuery = ch => C0(ch) && !' "#<>\''.includes(ch);
  const keepFragment = ch => C0(ch) && !' "<>`'.includes(ch);
  const keepUser = ch => keepPath(ch) && !'/:;=@[\\]^|'.includes(ch);
  const keepForm = ch => /[A-Za-z0-9*\-._]/.test(ch);
  const unescapeBytes = text => {
    const bytes = [];
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
        bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
        i += 2;
      } else for (const b of utf8.encode(text[i])) bytes.push(b);
    }
    return new TextDecoder().decode(new Uint8Array(bytes));
  };

  function parseHost(input, special) {
    if (input.startsWith('[')) {
      if (!input.endsWith(']') || !/^\[[0-9A-Fa-f:.]+\]$/.test(input))
        throw new TypeError('Invalid URL');
      return input.toLowerCase();
    }
    if (!special) return percent(input, ch => C0(ch) || ch > '\u007f');
    const host = unescapeBytes(input).toLowerCase();
    if (!host || /[\u0000-\u0020#/:<>?@[\\\]^|%]/.test(host)) throw new TypeError('Invalid URL');
    if (/[^\u0000-\u007f]/.test(host))
      throw new TypeError('Invalid URL: international domain names must be given in punycode here');
    return host;
  }

  function normalizePath(path, special) {
    const out = [];
    const segments = (special ? path.replace(/\\/g, '/') : path).split('/');
    segments.forEach((segment, index) => {
      const last = index === segments.length - 1;
      const lower = segment.toLowerCase();
      if (lower === '..' || lower === '.%2e' || lower === '%2e.' || lower === '%2e%2e') {
        if (out.length > 1) out.pop();
        if (last) out.push('');
      } else if (lower === '.' || lower === '%2e') {
        if (last) out.push('');
      } else out.push(percent(segment, keepPath));
    });
    return out.join('/');
  }

  function parseUrl(input, base) {
    const text = String(input).replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]/g, '');
    const record = { scheme: '', username: '', password: '', host: null, port: '', path: '', query: null, fragment: null, opaque: false };
    let rest = text;
    const hash = rest.indexOf('#');
    if (hash >= 0) {
      record.fragment = percent(rest.slice(hash + 1), keepFragment);
      rest = rest.slice(0, hash);
    }
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
    if (!scheme) {
      if (!base) throw new TypeError(`Invalid URL: ${text}`);
      if (base.opaque) {
        if (rest !== '') throw new TypeError(`Invalid URL: ${text}`);
        return { ...base, fragment: record.fragment };
      }
      const special = base.scheme in SPECIAL;
      const q = rest.indexOf('?');
      const pathPart = q >= 0 ? rest.slice(0, q) : rest;
      const queryPart = q >= 0 ? rest.slice(q + 1) : null;
      const slashes = special ? pathPart.replace(/\\/g, '/') : pathPart;
      if (slashes.startsWith('//')) return parseUrl(base.scheme + text, undefined);
      const merged = { ...base, fragment: record.fragment };
      if (pathPart === '') {
        merged.query = queryPart === null ? base.query : percent(queryPart, keepQuery);
        return merged;
      }
      merged.query = queryPart === null ? null : percent(queryPart, keepQuery);
      merged.path = slashes.startsWith('/')
        ? normalizePath(pathPart, special)
        : normalizePath(base.path.slice(0, base.path.lastIndexOf('/') + 1) + pathPart, special);
      if (!merged.path.startsWith('/')) merged.path = '/' + merged.path;
      return merged;
    }
    record.scheme = scheme[1].toLowerCase() + ':';
    rest = rest.slice(scheme[0].length);
    const special = record.scheme in SPECIAL;
    const q = rest.indexOf('?');
    if (q >= 0) {
      record.query = percent(rest.slice(q + 1), keepQuery);
      rest = rest.slice(0, q);
    }
    if (special) rest = rest.replace(/\\/g, '/');
    if (special && record.scheme !== 'file:' && !rest.startsWith('//')) {
      if (base && base.scheme === record.scheme) return parseUrl(text.slice(scheme[0].length), base);
      rest = '//' + rest.replace(/^\/+/, '');
    }
    if (rest.startsWith('//')) {
      if (special && record.scheme !== 'file:') rest = '//' + rest.replace(/^\/+/, '');
      let end = rest.indexOf('/', 2);
      if (end < 0) end = rest.length;
      let authority = rest.slice(2, end);
      rest = rest.slice(end);
      const at = authority.lastIndexOf('@');
      if (at >= 0) {
        const credentials = authority.slice(0, at);
        authority = authority.slice(at + 1);
        const colon = credentials.indexOf(':');
        record.username = percent(colon >= 0 ? credentials.slice(0, colon) : credentials, keepUser);
        record.password = colon >= 0 ? percent(credentials.slice(colon + 1), keepUser) : '';
      }
      const port = /:([0-9]*)$/.exec(authority.startsWith('[') ? authority.slice(authority.indexOf(']') + 1) : authority);
      if (port) {
        authority = authority.slice(0, authority.length - port[0].length);
        if (port[1] !== '') {
          const number = Number(port[1]);
          if (number > 65535) throw new TypeError(`Invalid URL: ${text}`);
          record.port = String(number) === SPECIAL[record.scheme] ? '' : String(number);
        }
      } else if (!authority.startsWith('[') && authority.includes(':'))
        throw new TypeError(`Invalid URL: ${text}`);
      if (authority === '' && special && record.scheme !== 'file:') throw new TypeError(`Invalid URL: ${text}`);
      record.host = authority === '' ? '' : parseHost(authority, special);
      record.path = normalizePath(rest, special);
      if (special && record.path === '') record.path = '/';
    } else if (rest.startsWith('/') || special) {
      record.host = special ? '' : null;
      record.path = normalizePath(rest.startsWith('/') ? rest : '/' + rest, special);
    } else {
      record.opaque = true;
      record.path = percent(rest, ch => C0(ch) || ch === ' ');
    }
    return record;
  }

  const serialize = (r, withFragment = true) => {
    let out = r.scheme;
    if (r.host !== null) {
      out += '//';
      if (r.username || r.password) out += r.username + (r.password ? ':' + r.password : '') + '@';
      out += r.host + (r.port ? ':' + r.port : '');
    }
    out += r.path;
    if (r.query !== null) out += '?' + r.query;
    if (withFragment && r.fragment !== null) out += '#' + r.fragment;
    return out;
  };

  const formEncode = text => percent(String(text), keepForm).replace(/%20/g, '+');
  const formDecode = text => unescapeBytes(text.replace(/\+/g, ' '));

  class URLSearchParams {
    constructor(init = '') {
      this._list = [];
      this._url = null;
      if (init instanceof URLSearchParams) this._list = init._list.map(pair => [...pair]);
      else if (init !== null && typeof init === 'object') {
        if (typeof init[Symbol.iterator] === 'function')
          for (const pair of init) {
            const [name, value] = [...pair];
            this._list.push([String(name), String(value)]);
          }
        else for (const name of Object.keys(init)) this._list.push([name, String(init[name])]);
      } else this._parse(String(init).replace(/^\?/, ''));
    }
    _parse(text) {
      this._list = [];
      for (const part of text.split('&')) {
        if (!part) continue;
        const eq = part.indexOf('=');
        this._list.push([
          formDecode(eq >= 0 ? part.slice(0, eq) : part),
          formDecode(eq >= 0 ? part.slice(eq + 1) : ''),
        ]);
      }
    }
    _update() {
      if (!this._url) return;
      const text = this.toString();
      this._url._record.query = text === '' ? null : text;
    }
    get size() {
      return this._list.length;
    }
    append(name, value) {
      this._list.push([String(name), String(value)]);
      this._update();
    }
    delete(name, value) {
      this._list = this._list.filter(
        ([n, v]) => n !== String(name) || (value !== undefined && v !== String(value)),
      );
      this._update();
    }
    get(name) {
      const found = this._list.find(([n]) => n === String(name));
      return found ? found[1] : null;
    }
    getAll(name) {
      return this._list.filter(([n]) => n === String(name)).map(([, v]) => v);
    }
    has(name, value) {
      return this._list.some(
        ([n, v]) => n === String(name) && (value === undefined || v === String(value)),
      );
    }
    set(name, value) {
      const key = String(name);
      const at = this._list.findIndex(([n]) => n === key);
      if (at < 0) this._list.push([key, String(value)]);
      else {
        this._list[at][1] = String(value);
        this._list = this._list.filter(([n], index) => n !== key || index === at);
      }
      this._update();
    }
    sort() {
      this._list = this._list
        .map((pair, index) => [pair, index])
        .sort(([a, i], [b, j]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : i - j))
        .map(([pair]) => pair);
      this._update();
    }
    forEach(callback, thisArg) {
      for (const [name, value] of [...this._list]) callback.call(thisArg, value, name, this);
    }
    keys() {
      return this._list.map(([n]) => n)[Symbol.iterator]();
    }
    values() {
      return this._list.map(([, v]) => v)[Symbol.iterator]();
    }
    entries() {
      return this._list.map(pair => [...pair])[Symbol.iterator]();
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toString() {
      return this._list.map(([n, v]) => formEncode(n) + '=' + formEncode(v)).join('&');
    }
  }

  class URL {
    constructor(input, base) {
      const baseRecord =
        base === undefined ? undefined : base instanceof URL ? base._record : parseUrl(base);
      this._record = input instanceof URL && base === undefined ? { ...input._record } : parseUrl(input, baseRecord);
      this._params = new URLSearchParams(this._record.query ?? '');
      this._params._url = this;
    }
    static canParse(input, base) {
      try {
        new URL(input, base);
        return true;
      } catch {
        return false;
      }
    }
    static parse(input, base) {
      try {
        return new URL(input, base);
      } catch {
        return null;
      }
    }
    get href() {
      return serialize(this._record);
    }
    set href(value) {
      this._record = parseUrl(value);
      this._params._parse(this._record.query ?? '');
    }
    get origin() {
      const r = this._record;
      if (!(r.scheme in SPECIAL) || r.scheme === 'file:') return 'null';
      return r.scheme + '//' + r.host + (r.port ? ':' + r.port : '');
    }
    get protocol() {
      return this._record.scheme;
    }
    get username() {
      return this._record.username;
    }
    get password() {
      return this._record.password;
    }
    get host() {
      const r = this._record;
      return r.host === null ? '' : r.host + (r.port ? ':' + r.port : '');
    }
    get hostname() {
      return this._record.host ?? '';
    }
    get port() {
      return this._record.port;
    }
    get pathname() {
      return this._record.path;
    }
    set pathname(value) {
      if (this._record.opaque) return;
      const path = normalizePath(String(value), this._record.scheme in SPECIAL);
      this._record.path = path.startsWith('/') ? path : '/' + path;
    }
    get search() {
      const q = this._record.query;
      return q === null || q === '' ? '' : '?' + q;
    }
    set search(value) {
      const text = String(value).replace(/^\?/, '');
      this._record.query = text === '' ? null : percent(text, keepQuery);
      this._params._parse(text);
    }
    get searchParams() {
      return this._params;
    }
    get hash() {
      const f = this._record.fragment;
      return f === null || f === '' ? '' : '#' + f;
    }
    set hash(value) {
      const text = String(value).replace(/^#/, '');
      this._record.fragment = text === '' ? null : percent(text, keepFragment);
    }
    toString() {
      return this.href;
    }
    toJSON() {
      return this.href;
    }
  }
  define('URL', URL);
  define('URLSearchParams', URLSearchParams);

  // ---- crypto ----
  function sha256(bytes) {
    const K = new Uint32Array([
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]);
    const h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const length = bytes.length;
    const padded = new Uint8Array((((length + 8) >> 6) + 1) << 6);
    padded.set(bytes);
    padded[length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(length / 0x20000000));
    view.setUint32(padded.length - 4, (length << 3) >>> 0);
    const w = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let offset = 0; offset < padded.length; offset += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, gg, hh] = h;
      for (let i = 0; i < 64; i++) {
        const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const t1 = (hh + s1 + ((e & f) ^ (~e & gg)) + K[i] + w[i]) >>> 0;
        const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
        hh = gg;
        gg = f;
        f = e;
        e = (d + t1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (t1 + t2) >>> 0;
      }
      h[0] += a;
      h[1] += b;
      h[2] += c;
      h[3] += d;
      h[4] += e;
      h[5] += f;
      h[6] += gg;
      h[7] += hh;
    }
    const out = new Uint8Array(32);
    const result = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) result.setUint32(i * 4, h[i]);
    return out;
  }

  const getRandomValues = array => {
    if (!ArrayBuffer.isView(array) || array instanceof Float32Array || array instanceof Float64Array || array instanceof DataView)
      throw new DOMException('Expected an integer typed array', 'TypeMismatchError');
    if (array.byteLength > 65536)
      throw new DOMException('At most 65536 bytes at a time', 'QuotaExceededError');
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    for (let i = 0; i < bytes.length; i += 4) {
      const word = g.__atomicEntropy();
      for (let k = 0; k < 4 && i + k < bytes.length; k++) bytes[i + k] = (word >>> (k * 8)) & 255;
    }
    return array;
  };
  define('crypto', {
    getRandomValues,
    randomUUID() {
      const b = getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const hex = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
    subtle: {
      async digest(algorithm, data) {
        const name = String(typeof algorithm === 'string' ? algorithm : algorithm && algorithm.name).toUpperCase();
        if (name !== 'SHA-256')
          throw new DOMException(`${name} is not supported here; only SHA-256 is`, 'NotSupportedError');
        return sha256(bytesOf(data)).buffer;
      },
    },
  });
})();
