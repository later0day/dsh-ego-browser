/**
 * DSH Web loopback sign-in for `ego_dsh_open`.
 *
 * DSH 0.3 puts the Web UI behind a process-lifetime launch token (`?token=…`)
 * or a device pairing; the desktop window itself uses a private in-memory
 * credential that another browser can never present. A plugin running in the
 * same host process can still collect the same tokenized entry URL the official
 * Remote Connection panel copies: the token-auth plugin contributes it during
 * the `webserver/entry-url` event.
 *
 * This module only picks that entry for the host's own advertised URL and only
 * when that URL is a loopback address. It never persists the token; callers
 * must scrub it from anything they return, log or record.
 */

/** One entry of the host `webserver/entry-url` event (structural subset). */
export interface DshWebEntryLike {
  url?: unknown
}

/** Structural subset of the injected host context used to collect the entry. */
export interface DshWebHostLike {
  webServer?: unknown
  webApp?: { getAdvertisedUrl?: () => unknown }
  emit?: (...args: unknown[]) => unknown
}

export type DshWebLoginResolution =
  | { ok: true; url: string; origin: string; token: string }
  | { ok: false; error: string }

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * True for a loopback http(s) URL: `localhost`, `[::1]` or an IPv4 address in
 * 127.0.0.0/8. Credentials in the URL and other schemes are rejected.
 */
export function isLoopbackUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username !== '' || url.password !== '') return false
  return isLoopbackHostname(url.hostname)
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true
  const parts = host.split('.')
  if (parts.length !== 4 || parts[0] !== '127') return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/**
 * The login entry URL for `baseUrl`: same origin, same path, exactly one
 * non-empty `token` query parameter (the shape the token-auth plugin appends).
 * Mirrors `tokenLoginUrl()` in `@deepseek-ai/dsh-client-remote-connection`.
 */
export function pickDshLoginEntry(baseUrl: string, entries: readonly DshWebEntryLike[]): string | undefined {
  let root: URL
  try {
    root = new URL(baseUrl)
  } catch {
    return undefined
  }
  for (const entry of entries) {
    const raw = typeof entry?.url === 'string' ? entry.url : ''
    if (raw === '') continue
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (url.origin !== root.origin || url.pathname !== root.pathname) continue
    const tokens = url.searchParams.getAll('token')
    if (tokens.length === 1 && tokens[0]) return raw
  }
  return undefined
}

/**
 * Collect the host's own login entry URL through the official plugin event.
 *
 * `host` is the context returned by `ctx.inject(['webServer', 'webApp'], …)`.
 * Synthetic/mock hosts in tests may implement `emit` to push entries.
 */
export function resolveDshWebLoginUrl(host: unknown): DshWebLoginResolution {
  const h = (host ?? {}) as DshWebHostLike
  if (!h.webServer || !h.webApp || typeof h.webApp.getAdvertisedUrl !== 'function' || typeof h.emit !== 'function') {
    return { ok: false, error: 'expected the host webApp/webServer services — this host has no DSH Web UI' }
  }
  let base: string
  try {
    base = String(h.webApp.getAdvertisedUrl())
  } catch (error) {
    return { ok: false, error: `could not read the advertised DSH Web URL: ${messageOf(error)}` }
  }
  if (!isLoopbackUrl(base)) {
    return {
      ok: false,
      error: 'refusing automatic sign-in: the advertised DSH Web URL is not a loopback address — only the local host is supported',
    }
  }
  const entries: DshWebEntryLike[] = []
  try {
    h.emit(h.webServer, 'webserver/entry-url', base, entries)
  } catch (error) {
    return { ok: false, error: `could not collect the DSH Web entry URL: ${messageOf(error)}` }
  }
  const url = pickDshLoginEntry(base, entries)
  if (url === undefined) {
    return {
      ok: false,
      error: 'no launch-token login entry is available for this DSH Web host (token login disabled or unsupported by this DSH version)',
    }
  }
  let token = ''
  try {
    token = new URL(url).searchParams.get('token') ?? ''
  } catch {
    token = ''
  }
  return { ok: true, url, origin: new URL(base).origin, token }
}

/**
 * Deep-copy a JSON-like value, replacing the login token in every string.
 * Used on the tool result and its error message so the token never reaches the
 * model, the trajectory log or any rendered presentation.
 */
export function redactDshToken<T>(value: T, token: string): T {
  if (typeof token !== 'string' || token === '') return value
  if (typeof value === 'string') return value.split(token).join('<redacted>') as unknown as T
  if (Array.isArray(value)) return value.map((item) => redactDshToken(item, token)) as unknown as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactDshToken(item, token)
    }
    return out as T
  }
  return value
}
