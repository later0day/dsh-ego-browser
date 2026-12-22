/**
 * `ego_dsh_open` — automatic loopback sign-in for the host's own DSH Web UI.
 *
 * DSH 0.3 gates its Web UI behind a launch token. A plugin in the same host
 * collects the tokenized entry URL through `webserver/entry-url` (the same
 * event the official Remote Connection panel reads) and uses it as one-off
 * navigation target. These tests pin the boundaries: loopback only, exactly one
 * token entry, and the token is scrubbed from the result and from failures.
 */
import { describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'
import {
  isLoopbackUrl,
  pickDshLoginEntry,
  redactDshToken,
  resolveDshWebLoginUrl,
} from '../src/dsh-web.ts'
import type { EgoContext, SpawnSpec, ToolExec } from '../src/types.ts'

vi.mock('../src/ffmpeg-installation.ts', () => ({
  getSharedFfmpegInstallationManager: () => ({ check: async () => ({}) }),
}))

const TOKEN = 'A'.repeat(43)
const BASE = 'http://127.0.0.1:56140/'
const LOGIN = `${BASE}?token=${TOKEN}`

function reader(text: string) {
  return { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) }
}

type RegisteredTool = {
  name: string
  description: string
  execute(args: Record<string, unknown>, exec: ToolExec): Promise<unknown>
}

/**
 * Minimal host bench. `inject` fires only for our `['webServer', 'webApp']`
 * wait; the injected child context exposes a fake advertised URL and an
 * `emit` that mimics the token-auth plugin's `webserver/entry-url` listener.
 */
function bench(options: {
  advertised?: string
  emitEntry?: boolean
  stdout?: string
  exitCode?: number
  stderr?: string
  inject?: boolean
} = {}) {
  const tools = new Map<string, RegisteredTool>()
  const spawns: SpawnSpec[] = []
  let emitCalls = 0
  const advertised = options.advertised ?? BASE
  const childCtx = {
    webServer: { name: 'fake-web-server' },
    webApp: { getAdvertisedUrl: () => advertised },
    emit: (...args: unknown[]) => {
      emitCalls += 1
      const [subject, event, baseUrl, entries] = args as [unknown, string, string, { url?: string }[]]
      void subject
      if (event === 'webserver/entry-url' && options.emitEntry !== false) {
        entries.push({ url: `${baseUrl}?token=${TOKEN}` })
      }
    },
  }
  const ctx = {
    tools: {
      register: (tool: RegisteredTool) => {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    subprocess: {
      spawn: (spec: SpawnSpec) => {
        spawns.push(spec)
        return {
          done: Promise.resolve({ exitCode: options.exitCode ?? 0, signal: null }),
          collected: {
            stdout: reader(options.stdout ?? `@@DSH_RESULT@@{"ok":true,"reused":"none","navigated":true,"page":{"url":"${BASE}","title":"DeepSeek Harness"}}\n`),
            stderr: reader(options.stderr ?? ''),
          },
        }
      },
    },
    get: () => undefined,
    effect: (factory: () => unknown, label?: string) => {
      if (label === 'ego-browser: idle reaper') { try { factory() } catch { /* constructible is enough */ } }
    },
    inject: (services: readonly string[], fn: (sctx: unknown) => unknown) => {
      if (options.inject === false) return
      if (services.includes('webApp')) fn(childCtx)
    },
    on: () => () => {},
  }
  apply(ctx as unknown as EgoContext, {})
  const exec = { signal: new AbortController().signal, callId: 'test', name: '', arguments: {} } as ToolExec
  return {
    tools,
    spawns,
    emitCalls: () => emitCalls,
    call: (name: string, args: Record<string, unknown> = {}) => tools.get(name)!.execute(args, exec),
  }
}

describe('isLoopbackUrl', () => {
  it('accepts localhost, 127.0.0.0/8 and ::1', () => {
    expect(isLoopbackUrl('http://127.0.0.1:56140/')).toBe(true)
    expect(isLoopbackUrl('http://127.8.9.10/')).toBe(true)
    expect(isLoopbackUrl('https://localhost:56140/app/')).toBe(true)
    expect(isLoopbackUrl('http://[::1]:56140/')).toBe(true)
  })

  it('rejects other hosts, lookalikes, credentials and non-http schemes', () => {
    expect(isLoopbackUrl('http://192.168.1.5:56140/')).toBe(false)
    expect(isLoopbackUrl('http://0.0.0.0:56140/')).toBe(false)
    expect(isLoopbackUrl('http://127.0.0.1.evil.example/')).toBe(false)
    expect(isLoopbackUrl('http://localhost.evil.example/')).toBe(false)
    expect(isLoopbackUrl('http://user:pw@127.0.0.1:56140/')).toBe(false)
    expect(isLoopbackUrl('ftp://127.0.0.1/')).toBe(false)
    expect(isLoopbackUrl('not a url')).toBe(false)
  })
})

describe('pickDshLoginEntry', () => {
  it('picks the same-origin, same-path entry with exactly one token', () => {
    expect(pickDshLoginEntry(BASE, [{ url: LOGIN }])).toBe(LOGIN)
    const dup = `${BASE}?token=${TOKEN}&token=${'B'.repeat(43)}`
    expect(pickDshLoginEntry(BASE, [{ url: dup }])).toBeUndefined()
    expect(pickDshLoginEntry(BASE, [{ url: `${BASE}?token=` }])).toBeUndefined()
  })

  it('ignores entries for other origins or paths, and keeps a subpath', () => {
    expect(pickDshLoginEntry(BASE, [{ url: `http://127.0.0.1:9999/?token=${TOKEN}` }])).toBeUndefined()
    expect(pickDshLoginEntry('http://127.0.0.1:56140/app/', [{ url: `${BASE}?token=${TOKEN}` }])).toBeUndefined()
    expect(pickDshLoginEntry('http://127.0.0.1:56140/app/', [{ url: `${BASE}app/?token=${TOKEN}` }])).toBe(`${BASE}app/?token=${TOKEN}`)
  })
})

describe('resolveDshWebLoginUrl', () => {
  it('collects the tokenized entry through webserver/entry-url', () => {
    let emittedSubject: unknown
    const host = {
      webServer: { tag: 'ws' },
      webApp: { getAdvertisedUrl: () => BASE },
      emit: (subject: unknown, event: string, baseUrl: string, entries: { url?: string }[]) => {
        emittedSubject = subject
        expect(event).toBe('webserver/entry-url')
        expect(baseUrl).toBe(BASE)
        entries.push({ url: `${baseUrl}?token=${TOKEN}` })
      },
    }
    const r = resolveDshWebLoginUrl(host)
    expect(r).toEqual({ ok: true, url: LOGIN, origin: 'http://127.0.0.1:56140', token: TOKEN })
    expect(emittedSubject).toBe(host.webServer)
  })

  it('refuses a non-loopback host before emitting anything', () => {
    let emitted = false
    const r = resolveDshWebLoginUrl({
      webServer: {},
      webApp: { getAdvertisedUrl: () => 'http://192.168.1.5:56140/' },
      emit: () => { emitted = true },
    })
    expect(r.ok).toBe(false)
    expect(emitted).toBe(false)
    if (!r.ok) expect(r.error).toContain('not a loopback')
  })

  it('fails clearly when services, URL or token entry are missing', () => {
    expect(resolveDshWebLoginUrl(undefined).ok).toBe(false)
    expect(resolveDshWebLoginUrl({}).ok).toBe(false)
    expect(resolveDshWebLoginUrl({ webServer: {}, webApp: { getAdvertisedUrl: () => { throw new Error('boom') } }, emit: () => {} }).ok).toBe(false)
    const noEntry = resolveDshWebLoginUrl({ webServer: {}, webApp: { getAdvertisedUrl: () => BASE }, emit: () => {} })
    expect(noEntry.ok).toBe(false)
    if (!noEntry.ok) expect(noEntry.error).toContain('no launch-token login entry')
    const throws = resolveDshWebLoginUrl({ webServer: {}, webApp: { getAdvertisedUrl: () => BASE }, emit: () => { throw new Error('nope') } })
    expect(throws.ok).toBe(false)
  })
})

describe('redactDshToken', () => {
  it('replaces the token in nested strings and leaves numbers untouched', () => {
    const value = { ok: true, page: { url: LOGIN, title: TOKEN }, list: [LOGIN], n: 3 }
    const redacted = redactDshToken(value, TOKEN)
    expect(JSON.stringify(redacted)).not.toContain(TOKEN)
    expect(redacted.page.url).toBe(`${BASE}?token=<redacted>`)
    expect(redacted.page.title).toBe('<redacted>')
    expect(redacted.n).toBe(3)
    expect(redactDshToken(value, '')).toBe(value)
  })
})

describe('ego_dsh_open tool', () => {
  it('navigates to the tokenized entry, keeps the session cookie, and hides the token', async () => {
    const b = bench()
    expect(b.tools.has('ego_dsh_open')).toBe(true)
    const value = (await b.call('ego_dsh_open')) as Record<string, unknown>
    expect(value.ok).toBe(true)
    expect(b.spawns).toHaveLength(1)
    const script = String(b.spawns[0]!.stdio.stdin.data)
    expect(script).toContain('?token=')
    expect(script).toContain(TOKEN)
    expect(JSON.stringify(value)).not.toContain(TOKEN)
    expect((value.page as { url?: string }).url).toBe(BASE)
  })

  it('scrubs the token from a script failure message', async () => {
    const b = bench({ exitCode: 1, stderr: `page.goto failed: ${LOGIN}` })
    const value = (await b.call('ego_dsh_open')) as Record<string, unknown>
    expect(value.ok).toBe(false)
    expect(JSON.stringify(value)).not.toContain(TOKEN)
    expect(String(value.error)).toContain('<redacted>')
  })

  it('returns a clear failure without spawning when the host has no Web UI', async () => {
    const b = bench({ inject: false })
    const value = (await b.call('ego_dsh_open')) as Record<string, unknown>
    expect(value.ok).toBe(false)
    expect(String(value.error)).toContain('expected the host webApp/webServer services')
    expect(b.spawns).toHaveLength(0)
  })

  it('refuses a non-loopback advertised URL and never navigates to it', async () => {
    const b = bench({ advertised: 'http://192.168.1.5:56140/' })
    const value = (await b.call('ego_dsh_open')) as Record<string, unknown>
    expect(value.ok).toBe(false)
    expect(String(value.error)).toContain('not a loopback')
    expect(b.spawns).toHaveLength(0)
    expect(b.emitCalls()).toBe(0)
  })

  it('fails without spawning when the token entry is absent', async () => {
    const b = bench({ emitEntry: false })
    const value = (await b.call('ego_dsh_open')) as Record<string, unknown>
    expect(value.ok).toBe(false)
    expect(String(value.error)).toContain('no launch-token login entry')
    expect(b.spawns).toHaveLength(0)
  })
})
