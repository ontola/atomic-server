// The web platform APIs a bundled module expects and QuickJS does not have.
//
// A plugin's background entry is the same bundle as its view, and bundles
// reach for `URL`, `TextEncoder` or `structuredClone` without thinking. What
// has a standard to follow byte for byte is done by the runtime in Rust (the
// `url` and `sha2` crates, the standard library's UTF-8) and only given its
// web shape here; the rest is plain JavaScript. Each one is defined only when
// missing, and throws for what it does not cover rather than answering wrong.
// No I/O: nothing here can reach anything.
//
// Evaluated after the prelude, which provides the entropy (`__atomicEntropy`).
(function () {
  const g = globalThis;
  const native = g.__atomicNative;
  delete g.__atomicNative;
  const define = (name, value) => {
    if (g[name] === undefined) g[name] = value;
  };

  // ---- console: a plugin's logging goes nowhere ----
  const quiet = () => undefined;
  define('console', { log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet, trace: quiet });

  class DOMException extends Error {
    constructor(message = '', name = 'Error') {
      super(message);
      this.name = name;
    }
  }
  define('DOMException', DOMException);

  // ---- Text: UTF-8 only ----
  const bytesOf = input => {
    if (input === undefined) return new Uint8Array(0);
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input))
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new TypeError('Expected an ArrayBuffer or a view on one');
  };
  define('TextEncoder', class TextEncoder {
    get encoding() {
      return 'utf-8';
    }
    encode(input = '') {
      return new Uint8Array(native.utf8Encode(String(input)));
    }
  });
  define('TextDecoder', class TextDecoder {
    constructor(label = 'utf-8', options = {}) {
      if (!/^utf-?8$/i.test(String(label)))
        throw new RangeError(`The encoding ${label} is not supported`);
      this.fatal = options.fatal === true;
      this.ignoreBOM = options.ignoreBOM === true;
    }
    get encoding() {
      return 'utf-8';
    }
    decode(input, options = {}) {
      if (options.stream) throw new DOMException('Decoding in parts is not supported here', 'NotSupportedError');
      const text = native.utf8Decode(Array.from(bytesOf(input)), this.fatal);
      if (text === undefined) throw new TypeError('The encoded data was not valid UTF-8');
      return !this.ignoreBOM && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    }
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

  // ---- URL: the `url` crate, in the shape of the web's ----
  class URLSearchParams {
    constructor(init = '', url) {
      this._url = url;
      if (typeof init === 'string') this._list = native.queryParse(init.replace(/^\?/, ''));
      else if (init && typeof init[Symbol.iterator] === 'function')
        this._list = Array.from(init, ([name, value]) => [String(name), String(value)]);
      else this._list = Object.entries(init ?? {}).map(([name, value]) => [name, String(value)]);
    }
    _changed() {
      if (this._url) this._url._set('search', this.toString());
    }
    get size() {
      return this._list.length;
    }
    append(name, value) {
      this._list.push([String(name), String(value)]);
      this._changed();
    }
    delete(name, value) {
      this._list = this._list.filter(
        ([key, held]) => key !== String(name) || (value !== undefined && held !== String(value)),
      );
      this._changed();
    }
    get(name) {
      const found = this._list.find(([key]) => key === String(name));
      return found ? found[1] : null;
    }
    getAll(name) {
      return this._list.filter(([key]) => key === String(name)).map(([, value]) => value);
    }
    has(name, value) {
      return this._list.some(
        ([key, held]) => key === String(name) && (value === undefined || held === String(value)),
      );
    }
    set(name, value) {
      const at = this._list.findIndex(([key]) => key === String(name));
      if (at < 0) return this.append(name, value);
      this._list = this._list.filter(([key], i) => i <= at || key !== String(name));
      this._list[at] = [String(name), String(value)];
      this._changed();
    }
    sort() {
      this._list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      this._changed();
    }
    forEach(callback, thisArg) {
      for (const [name, value] of this._list) callback.call(thisArg, value, name, this);
    }
    keys() {
      return this._list.map(([name]) => name)[Symbol.iterator]();
    }
    values() {
      return this._list.map(([, value]) => value)[Symbol.iterator]();
    }
    entries() {
      return this._list.map(pair => [...pair])[Symbol.iterator]();
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toString() {
      return native.querySerialize(this._list);
    }
  }

  // What `native.urlParse` answers, in this order.
  const PARTS = ['href', 'origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'];
  const invalid = input => new TypeError(`Invalid URL: ${input}`);
  class URL {
    constructor(input, base) {
      this._r = native.urlParse(String(input), base === undefined ? undefined : String(base));
      if (!this._r) throw invalid(input);
    }
    static canParse(input, base) {
      return URL.parse(input, base) !== null;
    }
    static parse(input, base) {
      try {
        return new URL(input, base);
      } catch {
        return null;
      }
    }
    // As the standard has it: a value a part cannot take leaves the URL as it
    // was, except for `href`, which throws.
    _set(part, value) {
      const next = native.urlSet(this._r[0], part, String(value));
      if (next) this._r = next;
      else if (part === 'href') throw invalid(value);
      if (this._params) this._params._list = native.queryParse(this._r[9].slice(1));
    }
    get searchParams() {
      return (this._params ??= new URLSearchParams(this._r[9], this));
    }
    toString() {
      return this._r[0];
    }
    toJSON() {
      return this._r[0];
    }
  }
  PARTS.forEach((part, at) =>
    Object.defineProperty(URL.prototype, part, {
      get() {
        return this._r[at];
      },
      set(value) {
        this._set(part, value);
      },
      enumerable: true,
      configurable: true,
    }),
  );
  define('URL', URL);
  define('URLSearchParams', URLSearchParams);

  // ---- crypto ----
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
        return new Uint8Array(native.sha256(Array.from(bytesOf(data)))).buffer;
      },
    },
  });
})();
