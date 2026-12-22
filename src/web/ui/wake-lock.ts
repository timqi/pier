// Keeps the screen on through the Screen Wake Lock API while something runs
// untouched; a browser without the API is left to dim.

export interface Awake {
  /** Ask again unless held: WebKit refuses a page's first request outside a user activation. */
  request(): void;
  release(): void;
}

/** Asks at once, and again whenever the page is back in view: the browser drops the lock of a hidden one. */
export function keepAwake(): Awake {
  if (!("wakeLock" in navigator)) return { request() {}, release() {} };
  // Several only when requests overlap.
  const locks: WakeLockSentinel[] = [];
  let over = false;
  const drop = (lock: WakeLockSentinel): void =>
    void lock.release().catch((err: unknown) => console.warn("screen wake lock was not released", err));
  const request = (): void => {
    if (over || document.visibilityState !== "visible" || locks.some((l) => !l.released)) return;
    navigator.wakeLock.request("screen").then(
      (lock) => {
        if (over) drop(lock);
        else locks.push(lock);
      },
      (err: unknown) => console.warn("screen wake lock refused", err),
    );
  };
  document.addEventListener("visibilitychange", request);
  request();
  return {
    request,
    release() {
      over = true;
      document.removeEventListener("visibilitychange", request);
      locks.splice(0).forEach(drop);
    },
  };
}
