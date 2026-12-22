import { describe, it, expect, vi } from 'vitest'
import {
  closeBrowserGracefully,
  flushAuthCookies,
  summarizeCookieJar,
  type FlushBrowser,
} from '../src/worker/auth-flush.ts'

/** Minimal DevTools socket: records listeners and lets a test fire `close`. */
class FakeSocket {
  private listeners = new Map<string, Set<() => void>>()
  added = 0
  removed = 0
  addEventListener(type: string, listener: () => void): void {
    if (type === 'close') this.added += 1
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(listener)
  }
  removeEventListener(type: string, listener: () => void): void {
    if (type === 'close') this.removed += 1
    this.listeners.get(type)?.delete(listener)
  }
  emit(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener()
  }
}

interface FakeBrowser extends FlushBrowser {
  ws: FakeSocket & FlushBrowser['ws']
  calls: Array<{ method: string; params: unknown }>
}

/**
 * A browser double. `behaviour` decides what `Browser.close` does:
 *  - 'closes': emits socket close, then rejects like a dropped connection
 *  - 'answers-then-closes': resolves, then closes the socket
 *  - 'refuses': rejects with a CDP protocol error and stays open
 *  - 'hangs': never answers and never closes
 */
function fakeBrowser(
  behaviour: 'closes' | 'answers-then-closes' | 'refuses' | 'hangs',
  cookies: unknown[] = [
    { name: 'probe', value: '1', session: false },
    { name: 'sid', value: 'x', session: true },
    { name: 'legacy', value: 'y' },
  ],
): FakeBrowser {
  const ws = new FakeSocket()
  const calls: Array<{ method: string; params: unknown }> = []
  const browser: FakeBrowser = {
    ws: ws as unknown as FakeSocket & FlushBrowser['ws'],
    calls,
    cdp: {
      call: async (method: string, params?: unknown) => {
        calls.push({ method, params })
        if (method === 'Storage.getCookies') return { cookies }
        if (method === 'Browser.close') {
          if (behaviour === 'closes') {
            ws.emit('close')
            throw new Error('CDP connection closed')
          }
          if (behaviour === 'answers-then-closes') {
            setTimeout(() => ws.emit('close'), 10)
            return {}
          }
          if (behaviour === 'refuses') {
            const error = new Error("'Browser.close' wasn't found") as Error & { code: number }
            error.code = -32601
            throw error
          }
          return new Promise(() => { /* hangs forever */ })
        }
        throw new Error(`unexpected CDP call: ${method}`)
      },
    },
  }
  return browser
}

describe('#139 auth flush via graceful Browser.close', () => {
  it('counts the jar and separates persistent from session cookies', () => {
    expect(summarizeCookieJar({ cookies: [{ session: false }, { session: true }, {}, { session: 'yes' }] })).toEqual({
      total: 4,
      persistent: 3,
    })
    expect(summarizeCookieJar({ cookies: [] })).toEqual({ total: 0, persistent: 0 })
    expect(summarizeCookieJar(null)).toEqual({ total: 0, persistent: 0 })
    expect(summarizeCookieJar({ cookies: 'nope' })).toEqual({ total: 0, persistent: 0 })
  })

  it('reads the jar then asks the browser to close — never calls the nonexistent Storage.flushCookies', async () => {
    const browser = fakeBrowser('closes')
    const outcome = await flushAuthCookies(browser, { closeTimeoutMs: 200 })
    expect(outcome).toEqual({ ok: true, total: 3, persistent: 2 })
    expect(browser.calls.map((c) => c.method)).toEqual(['Storage.getCookies', 'Browser.close'])
    expect(browser.calls.some((c) => c.method === 'Storage.flushCookies')).toBe(false)
    expect(browser.ws.added).toBe(1)
    expect(browser.ws.removed).toBe(1)
  })

  it('treats a socket that drops before Browser.close answers as a successful exit', async () => {
    const outcome = await flushAuthCookies(fakeBrowser('closes'), { closeTimeoutMs: 200 })
    expect(outcome.ok).toBe(true)
    expect(outcome.persistent).toBe(2)
  })

  it('waits for the socket close even when Browser.close answers first', async () => {
    const started = Date.now()
    const outcome = await flushAuthCookies(fakeBrowser('answers-then-closes'), { closeTimeoutMs: 500 })
    expect(outcome.ok).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(5)
  })

  it('reports failure when the browser never exits (no false success)', async () => {
    const outcome = await flushAuthCookies(fakeBrowser('hangs'), { closeTimeoutMs: 30 })
    expect(outcome.ok).toBe(false)
    expect(outcome.total).toBe(3)
    expect(outcome.persistent).toBe(2)
    expect(outcome.error).toMatch(/did not exit within 30ms/)
  })

  it('reports a CDP protocol refusal immediately instead of swallowing it', async () => {
    const started = Date.now()
    const outcome = await flushAuthCookies(fakeBrowser('refuses'), { closeTimeoutMs: 5000 })
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toMatch(/Browser\.close failed: 'Browser\.close' wasn't found/)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('fails without closing anything when the cookie jar cannot be read', async () => {
    const ws = new FakeSocket()
    const call = vi.fn(async (_method: string, _params?: unknown) => { throw new Error('no target') })
    const outcome = await flushAuthCookies({ ws: ws as unknown as FlushBrowser['ws'], cdp: { call } }, { closeTimeoutMs: 30 })
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toMatch(/could not read the cookie jar: no target/)
    expect(outcome.total).toBe(0)
    expect(call.mock.calls.map((c) => c[0])).toEqual(['Storage.getCookies'])
    expect(ws.added).toBe(0)
  })

  it('closeBrowserGracefully resolves only after the close event and cleans up its listener', async () => {
    const ws = new FakeSocket()
    const browser: FlushBrowser = {
      ws: ws as unknown as FlushBrowser['ws'],
      cdp: { call: async () => ({}) },
    }
    const pending = closeBrowserGracefully(browser, 500)
    setTimeout(() => ws.emit('close'), 15)
    await expect(pending).resolves.toEqual({ ok: true })
    expect(ws.removed).toBe(1)
  })
})
