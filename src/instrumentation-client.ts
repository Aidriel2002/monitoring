// Client polyfills for older Chrome (Chrome 79–109, Windows 7, Android TV WebViews).

if (typeof window !== "undefined") {
  // AbortSignal.timeout (Chrome 103+)
  if (
    typeof AbortSignal !== "undefined" &&
    typeof (AbortSignal as unknown as { timeout?: unknown }).timeout !==
      "function"
  ) {
    (
      AbortSignal as unknown as {
        timeout: (ms: number) => AbortSignal;
      }
    ).timeout = function timeout(ms: number): AbortSignal {
      const controller = new AbortController();
      window.setTimeout(() => controller.abort(), ms);
      return controller.signal;
    };
  }

  // Object.hasOwn (Chrome 93+)
  if (typeof Object.hasOwn !== "function") {
    Object.defineProperty(Object, "hasOwn", {
      value(obj: object, prop: PropertyKey): boolean {
        return Object.prototype.hasOwnProperty.call(obj, prop);
      },
      configurable: true,
      writable: true,
    });
  }

  // String.prototype.replaceAll (Chrome 85+)
  if (typeof String.prototype.replaceAll !== "function") {
    Object.defineProperty(String.prototype, "replaceAll", {
      value(search: string | RegExp, replacement: string): string {
        if (search instanceof RegExp) {
          if (!search.global) {
            throw new TypeError(
              "String.prototype.replaceAll called with a non-global RegExp argument"
            );
          }
          return this.replace(search, replacement);
        }
        return this.split(search).join(replacement);
      },
      configurable: true,
      writable: true,
    });
  }

  // Array.prototype.at & String.prototype.at (Chrome 92+)
  if (typeof Array.prototype.at !== "function") {
    Object.defineProperty(Array.prototype, "at", {
      value<T>(this: T[], index: number): T | undefined {
        const len = this.length;
        const n = Math.trunc(index) || 0;
        const k = n >= 0 ? n : len + n;
        return k >= 0 && k < len ? this[k] : undefined;
      },
      configurable: true,
      writable: true,
    });
  }
  if (typeof String.prototype.at !== "function") {
    Object.defineProperty(String.prototype, "at", {
      value(this: string, index: number): string | undefined {
        const len = this.length;
        const n = Math.trunc(index) || 0;
        const k = n >= 0 ? n : len + n;
        return k >= 0 && k < len ? this.charAt(k) : undefined;
      },
      configurable: true,
      writable: true,
    });
  }

  // crypto.randomUUID (Chrome 92+ and HTTPS only; fallback for HTTP LAN TVs)
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID !== "function"
  ) {
    Object.defineProperty(crypto, "randomUUID", {
      value(): `${string}-${string}-${string}-${string}-${string}` {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
        return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
          .slice(6, 8)
          .join("")}-${hex.slice(8, 10).join("")}-${hex
          .slice(10, 16)
          .join("")}` as `${string}-${string}-${string}-${string}-${string}`;
      },
      configurable: true,
      writable: true,
    });
  }
}
