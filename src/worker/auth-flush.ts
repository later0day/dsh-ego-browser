/**
 * Persist the browser cookie jar by closing the browser gracefully (#139).
 *
 * Chromium has no CDP command that commits the cookie jar to disk:
 * `Storage.flushCookies` does not exist, and the old handler called it inside a
 * swallowed `catch`, then reported `flushed: total` anyway. The only reliable
 * point at which Chromium writes `<profile>/Default/Network/Cookies` is a
 * clean exit, so flushing means asking the browser to close (`Browser.close`)
 * and waiting for its DevTools socket to go away. The next `ego_*` call
 * cold-starts a fresh browser; the resident executor already treats a closed
 * CDP channel as a recoverable cold-start failure.
 *
 * Kept free of runtime imports so the worker bundle stays self-contained and
 * the behaviour can be unit-tested with a fake socket/CDP pair.
 */

export interface FlushCdp {
  call(method: string, params?: unknown, sessionId?: string, timeoutMs?: number): Promise<unknown>
}

export interface FlushSocket {
  addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: string, listener: () => void): void
}

export interface FlushBrowser {
  cdp: FlushCdp
  ws: FlushSocket
}

export interface CookieJarSummary {
  /** Every cookie the browser reports (session + persistent). */
  total: number
  /** Cookies with an expiry — the ones a restart can keep. */
  persistent: number
}

export interface AuthFlushOutcome extends CookieJarSummary {
  ok: boolean
  error?: string
}

export interface AuthFlushOptions {
  /** How long to wait for the browser to exit after `Browser.close`. */
  closeTimeoutMs?: number
  /** Per-CDP-call timeout for reading the cookie jar. */
  callTimeoutMs?: number
}

/** Count the cookies Chrome reports without trusting a malformed payload. */
export function summarizeCookieJar(jar: unknown): CookieJarSummary {
  const list = (jar as { cookies?: unknown } | null)?.cookies
  const cookies = Array.isArray(list) ? list : []
  let persistent = 0
  for (const cookie of cookies) {
    // Cookie.session is true for a cookie with no expiry; absent means
    // persistent (older protocol versions omit the field).
    if ((cookie as { session?: unknown } | null)?.session !== true) persistent += 1
  }
  return { total: cookies.length, persistent }
}

/**
 * Ask the browser to close itself, then wait until its socket closes.
 *
 * `Browser.close` may answer before the process exits, may never answer, or
 * may reject because the socket went away first — none of those is proof on
 * its own. The socket's `close` event is the signal that Chrome really went
 * away. A CDP *protocol* error (a response carrying an error code) is the one
 * case we can fail fast on: the browser is still up and did not accept the
 * request.
 */
export function closeBrowserGracefully(
  browser: FlushBrowser,
  timeoutMs: number,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (outcome: { ok: boolean; error?: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { browser.ws.removeEventListener('close', onClose) } catch { /* ignore */ }
      resolve(outcome)
    }
    const onClose = (): void => finish({ ok: true })
    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `browser did not exit within ${timeoutMs}ms after Browser.close; cookies were not confirmed on disk`,
      })
    }, timeoutMs)
    timer.unref?.()
    try {
      browser.ws.addEventListener('close', onClose, { once: true })
    } catch {
      finish({ ok: false, error: 'cannot observe the browser connection while flushing' })
      return
    }
    Promise.resolve()
      .then(() => browser.cdp.call('Browser.close', {}, undefined, timeoutMs))
      .then(
        () => { /* accepted; the close event (or the timer) decides */ },
        (error: unknown) => {
          const code = (error as { code?: unknown } | null)?.code
          const message = String((error as Error)?.message || error)
          // A numeric code is a CDP error response: the browser answered and
          // refused. Without one the socket may simply have dropped as Chrome
          // exited — leave that to the close listener / timer.
          if (typeof code === 'number') finish({ ok: false, error: `Browser.close failed: ${message}` })
        },
      )
  })
}

/**
 * Read the cookie jar, then gracefully close the browser so Chromium writes
 * it to the profile. `persistent` is the honest "flushed" count: session
 * cookies cannot survive a restart no matter how clean the exit is.
 */
export async function flushAuthCookies(
  browser: FlushBrowser,
  options: AuthFlushOptions = {},
): Promise<AuthFlushOutcome> {
  const callTimeoutMs = options.callTimeoutMs ?? 4000
  const closeTimeoutMs = options.closeTimeoutMs ?? 5000
  let summary: CookieJarSummary
  try {
    const jar = await browser.cdp.call('Storage.getCookies', {}, undefined, callTimeoutMs)
    summary = summarizeCookieJar(jar)
  } catch (error) {
    return {
      ok: false,
      total: 0,
      persistent: 0,
      error: `could not read the cookie jar: ${String((error as Error)?.message || error)}`,
    }
  }
  const closed = await closeBrowserGracefully(browser, closeTimeoutMs)
  if (!closed.ok) return { ok: false, ...summary, error: closed.error }
  return { ok: true, ...summary }
}
