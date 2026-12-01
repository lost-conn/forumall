/**
 * The browser side of Web Push, for tests outside one: `localStorage`,
 * `Notification` permission, a service worker registration and its push manager,
 * which holds one subscription, as a browser does for an origin.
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
    if (this.browser.subscription === this) this.browser.subscription = null;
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
  readonly storage = new Map<string, string>();
  private subscribed = 0;
  private readonly restore: (() => void)[] = [];

  constructor(readonly name: string) {}

  readonly pushManager = {
    getSubscription: async () => this.subscription,
    subscribe: async (options: { applicationServerKey: Uint8Array<ArrayBuffer> }) => {
      this.subscribed += 1;
      this.subscription = new FakeSubscription(this, options.applicationServerKey, this.subscribed);
      return this.subscription;
    },
  };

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
      serviceWorker: {
        ready: Promise.resolve(registration),
        getRegistration: async () => registration,
      },
    });
    this.define("localStorage", {
      getItem: (key: string) => this.storage.get(key) ?? null,
      setItem: (key: string, value: string) => void this.storage.set(key, value),
      removeItem: (key: string) => void this.storage.delete(key),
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
