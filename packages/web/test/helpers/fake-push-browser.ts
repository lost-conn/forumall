/**
 * The browser side of Web Push, for tests outside one: `localStorage`,
 * `Notification` permission, a service worker registration and its push manager,
 * which holds one subscription, as a browser does for an origin. Plus what its
 * tabs share: Web Locks and, if asked for, the `storage` events of what is written
 * (sent to the writing tab as well, which a browser does not and must not matter).
 */

/** A push subscription this browser made. */
export class FakeSubscription {
  readonly endpoint: string;
  readonly options: { applicationServerKey: ArrayBuffer };
  /** As a browser's: an uncompressed P-256 point and 16 random bytes. */
  readonly keys = {
    p256dh: new Uint8Array([4, ...crypto.getRandomValues(new Uint8Array(64))]).buffer,
    auth: crypto.getRandomValues(new Uint8Array(16)).buffer,
  };

  constructor(
    private readonly browser: FakePushBrowser,
    key: Uint8Array<ArrayBuffer>,
    n: number,
  ) {
    this.endpoint = `https://push.example.net/${browser.name}/${n}`;
    this.options = { applicationServerKey: key.slice().buffer };
  }

  getKey(name: "p256dh" | "auth"): ArrayBuffer {
    return this.keys[name];
  }

  async unsubscribe(): Promise<boolean> {
    if (this.browser.refusesUnsubscribe) throw new Error("unsubscribe refused");
    await this.browser.unsubscribing();
    // As browsers do: whichever subscription the registration has by now.
    this.browser.subscription = null;
    return true;
  }
}

export class FakePushBrowser {
  /** The browser's subscription, whichever account it was made for. */
  subscription: FakeSubscription | null = null;
  permission: NotificationPermission = "granted";
  /** What the user answers when asked for permission. */
  answer: NotificationPermission = "granted";
  /** How often the user was asked. */
  prompts = 0;
  refusesUnsubscribe = false;
  /** Awaited before a subscription is found, ends, and after one was made. */
  finding: () => Promise<void> = async () => {};
  unsubscribing: () => Promise<void> = async () => {};
  subscribed: () => Promise<void> = async () => {};
  /** The browser blocks `localStorage`. */
  blocksStorage = false;
  sendsStorageEvents = false;
  /** Whether it has Web Locks, or refuses them when asked. */
  locks: "yes" | "no" | "refused" = "yes";
  /** The end of what holds the lock or waits for it. */
  private lockTail: Promise<unknown> = Promise.resolve();
  readonly storage = new Map<string, string>();
  private made = 0;
  private readonly restore: (() => void)[] = [];

  constructor(readonly name: string) {}

  readonly pushManager = {
    getSubscription: async () => {
      await this.finding();
      return this.subscription;
    },
    subscribe: async (options: { applicationServerKey: Uint8Array<ArrayBuffer> }) => {
      this.made += 1;
      const made = new FakeSubscription(this, options.applicationServerKey, this.made);
      this.subscription = made;
      await this.subscribed();
      return made;
    },
  };

  private readonly lockManager = {
    request: <T>(_name: string, operation: () => Promise<T>): Promise<T> => {
      if (this.locks === "refused") {
        return Promise.reject(new DOMException("denied", "SecurityError"));
      }
      const result = this.lockTail.then(operation);
      this.lockTail = result.catch(() => undefined);
      return result;
    },
  };

  /** Until nothing holds the lock or waits for it. */
  async idle(): Promise<void> {
    for (let tail: unknown; tail !== this.lockTail; ) {
      tail = this.lockTail;
      await tail;
    }
  }

  private store(key: string, value: string | null): void {
    this.refuseIfBlocked();
    const before = this.storage.get(key) ?? null;
    if (value === null) this.storage.delete(key);
    else this.storage.set(key, value);
    if (this.sendsStorageEvents && before !== value) queueMicrotask(() => this.announce(key));
  }

  /** The `storage` event of a change of `key`. */
  announce(key: string | null): void {
    dispatchEvent(Object.assign(new Event("storage"), { key }));
  }

  private refuseIfBlocked(): void {
    if (this.blocksStorage) throw new DOMException("blocked", "SecurityError");
  }

  /** Make this the browser the code under test runs in, until {@link uninstall}. */
  install(): void {
    const registration = { pushManager: this.pushManager };
    const browser = this;
    this.define("window", globalThis);
    this.define("PushManager", class {});
    this.define("Notification", {
      get permission(): NotificationPermission {
        return browser.permission;
      },
      async requestPermission(): Promise<NotificationPermission> {
        browser.prompts += 1;
        if (browser.permission === "default") browser.permission = browser.answer;
        return browser.permission;
      },
    });
    this.define("navigator", {
      get locks() {
        return browser.locks === "no" ? undefined : browser.lockManager;
      },
      serviceWorker: {
        ready: Promise.resolve(registration),
        getRegistration: async () => registration,
      },
    });
    this.define("localStorage", {
      getItem: (key: string) => {
        this.refuseIfBlocked();
        return this.storage.get(key) ?? null;
      },
      setItem: (key: string, value: string) => this.store(key, value),
      removeItem: (key: string) => this.store(key, null),
    });
  }

  uninstall(): void {
    for (const restore of this.restore.splice(0).reverse()) restore();
  }

  private define(name: string, value: unknown): void {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    this.restore.push(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
}
