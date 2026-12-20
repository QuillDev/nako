/** Lightweight CDP driver scoped to a single desktop Chrome sign-in run. */

const BITWARDEN_ORIGIN = "chrome-extension://nngceckbapebfimnlniiiahkandclblb";

type Target = { id: string; type: string; url: string; title: string; webSocketDebuggerUrl?: string };

export type PageSnapshot = {
  url: string;
  origin: string;
  title: string;
  readyState: string;
  bodyText: string;
};

export class SignInCdp {
  readonly #endpoint: string;
  readonly #signal?: AbortSignal;
  #ws: WebSocket | null = null;
  #seq = 0;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly #waiters = new Map<string, Set<() => void>>();

  constructor(endpoint: string, signal?: AbortSignal) {
    this.#endpoint = endpoint.replace(/\/$/, "");
    this.#signal = signal;
  }

  async #http<T>(path: string, method = "GET"): Promise<T> {
    const timeout = AbortSignal.timeout(5000);
    const signal = this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout;
    const res = await fetch(`${this.#endpoint}${path}`, { method, signal });
    if (!res.ok) throw new Error(`CDP ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async waitUntilReachable(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.#signal?.throwIfAborted();
      try {
        await this.#http("/json/version");
        return;
      } catch {
        await Bun.sleep(100);
      }
    }
    throw new Error("Desktop Chrome is not reachable. Open the desktop first.");
  }

  async connect(preferredUrl?: string): Promise<void> {
    if (this.#ws?.readyState === WebSocket.OPEN) return;
    const pages = (await this.#http<Target[]>("/json/list")).filter(
      (t) => t.type === "page" && t.webSocketDebuggerUrl && !t.url.startsWith("chrome-extension://") && !t.url.startsWith("devtools://"),
    );
    let target: Target | undefined;
    if (preferredUrl) {
      const wantOrigin = URL.parse(preferredUrl)?.origin;
      if (wantOrigin) target = pages.find((t) => URL.parse(t.url)?.origin === wantOrigin);
    }
    target ??= pages.find((t) => t.url !== "about:blank" && !t.url.startsWith("chrome://")) ?? pages[0];
    if (!target) {
      target = await this.#http<Target>("/json/new?about:blank", "PUT");
    }
    if (!target.webSocketDebuggerUrl) throw new Error("Desktop Chrome target has no debugger socket");
    await this.#attach(target.webSocketDebuggerUrl);
    await this.cdp("Page.enable").catch(() => undefined);
    await this.cdp("Page.bringToFront").catch(() => undefined);
    await this.cdp("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
  }

  async #attach(wsUrl: string): Promise<void> {
    this.close();
    this.#signal?.throwIfAborted();
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        ws.close();
        reject(new Error("Sign-in cancelled"));
      };
      this.#signal?.addEventListener("abort", abort, { once: true });
      ws.addEventListener("open", () => {
        this.#signal?.removeEventListener("abort", abort);
        resolve();
      }, { once: true });
      ws.addEventListener("close", () => {
        this.#signal?.removeEventListener("abort", abort);
        reject(new Error("CDP connection closed"));
      }, { once: true });
      ws.addEventListener("error", () => {
        this.#signal?.removeEventListener("abort", abort);
        reject(new Error("CDP websocket failed to open"));
      }, { once: true });
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; result?: unknown; error?: { message: string } };
      if (msg.method) {
        const set = this.#waiters.get(msg.method);
        if (set) {
          for (const fire of set) fire();
          this.#waiters.delete(msg.method);
        }
      }
      if (msg.id === undefined) return;
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message));
      else pending.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const pending of this.#pending.values()) pending.reject(new Error("CDP connection closed"));
      this.#pending.clear();
      if (this.#ws === ws) this.#ws = null;
    });
    this.#ws = ws;
  }

  async cdp(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.#signal?.throwIfAborted();
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("CDP connection closed");
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.#pending.delete(id);
        reject(new Error("Sign-in cancelled"));
      };
      const timer = setTimeout(() => {
        this.#signal?.removeEventListener("abort", abort);
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 15_000);
      this.#signal?.addEventListener("abort", abort, { once: true });
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          this.#signal?.removeEventListener("abort", abort);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          this.#signal?.removeEventListener("abort", abort);
          reject(err);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  #nextEvent(method: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiters.get(method)?.delete(fire);
        resolve(false);
      }, timeoutMs);
      const fire = () => {
        clearTimeout(timer);
        resolve(true);
      };
      let set = this.#waiters.get(method);
      if (!set) {
        set = new Set();
        this.#waiters.set(method, set);
      }
      set.add(fire);
    });
  }

  async navigate(url: string, timeoutMs = 15_000): Promise<void> {
    const loaded = this.#nextEvent("Page.loadEventFired", timeoutMs);
    const res = (await this.cdp("Page.navigate", { url })) as { errorText?: string };
    if (res.errorText) throw new Error(`Navigation failed: ${res.errorText}`);
    await loaded;
  }

  async eval<T>(expression: string): Promise<T> {
    const res = (await this.cdp("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    }
    return res.result?.value as T;
  }

  // A sleeping extension worker won't appear in /json/list. Look for the official
  // content script on this page, without reading or driving the extension itself.
  async hasBitwardenExtension(): Promise<boolean> {
    const { frameTree } = await this.cdp("Page.getFrameTree") as { frameTree: { frame: { id: string } } };
    const ws = this.#ws;
    if (!ws) return false;
    let found = false;
    const onMessage = (event: MessageEvent) => {
      const msg = JSON.parse(String(event.data));
      if (msg.method !== "Runtime.executionContextCreated") return;
      const { origin, auxData } = msg.params.context;
      if (origin === BITWARDEN_ORIGIN && auxData?.type === "isolated" && auxData.frameId === frameTree.frame.id) found = true;
    };
    ws.addEventListener("message", onMessage);
    try {
      await this.cdp("Runtime.enable");
      return found;
    } finally {
      ws.removeEventListener("message", onMessage);
      await this.cdp("Runtime.disable");
    }
  }

  async currentUrl(): Promise<string> {
    return (await this.eval<string>("location.href")) ?? "";
  }

  /**
   * Focus and clear a visible input via DOM, then inject text via CDP Input.insertText
   * so credentials never appear inside evaluated JavaScript source.
   */
  async fillSelector(selector: string, value: string, options: { passwordOnly?: boolean } = {}): Promise<boolean> {
    const focused = await this.eval<boolean>(`(() => {
      const list = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      const visible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        if (el.disabled || el.readOnly) return false;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const el = list.find((candidate) => {
        if (!visible(candidate)) return false;
        if (${Boolean(options.passwordOnly)} && candidate instanceof HTMLInputElement && candidate.type !== 'password') return false;
        return true;
      });
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.focus();
      if ('select' in el && typeof el.select === 'function') el.select();
      if ('value' in el) el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return document.activeElement === el;
    })()`);
    if (!focused) return false;
    await this.cdp("Input.insertText", { text: value });
    return true;
  }

  async pressEnter(): Promise<void> {
    await this.cdp("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await this.cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
  }

  async pressEscape(): Promise<void> {
    await this.cdp("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await this.cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }

  close(): void {
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    for (const pending of this.#pending.values()) pending.reject(new Error("CDP connection closed"));
    this.#pending.clear();
    this.#waiters.clear();
  }
}
