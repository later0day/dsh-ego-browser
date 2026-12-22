import { describe, it, expect, afterEach } from 'vitest'

/**
 * These tests drive the vendored harness (runtime/ego-browser/dist/out/index.js)
 * directly, with the snapshot runtime faked through globalThis.ego and CDP
 * commands intercepted through __testing.setOverrides. They pin #141's runtime
 * half: refs survive snapshots of the same document, are cleared when the URL
 * changes, are capped, and never fall back to an ambiguous role/name match.
 */

interface RuntimeRef {
  backendNodeId: number
  role: string
  name: string
  locator?: string
}
interface SnapshotResult {
  content: string
  refs: RuntimeRef[]
  url: string
}
interface RuntimeHarness {
  snapshotRaw(options?: unknown): Promise<SnapshotResult>
  elementCenter(ref: string): Promise<{ x: number; y: number }>
  __testing: {
    setOverrides(overrides: { cdpOverride: CdpHandler | null }): () => void
  }
}
type CdpHandler = (method: string, params: Record<string, unknown>, sessionId?: string) => Promise<unknown>

const RUNTIME_URL = new URL('../runtime/ego-browser/dist/out/index.js', import.meta.url).href
const runtime = (await import(/* @vite-ignore */ RUNTIME_URL)) as RuntimeHarness
const g = globalThis as { ego?: unknown }

let restore: (() => void) | undefined
afterEach(() => {
  restore?.()
  restore = undefined
  delete g.ego
})

function point(snapshot: SnapshotResult): void {
  g.ego = { snapshot: async () => snapshot }
}

function cdp(handler: CdpHandler): void {
  restore?.()
  restore = runtime.__testing.setOverrides({ cdpOverride: handler })
}

function snap(url: string, items: Array<[number, string, string, string?]>): SnapshotResult {
  return {
    content: items.map(([id, role, name]) => `${role} "${name}" [ref=${id}]`).join('\n'),
    refs: items.map(([backendNodeId, role, name, locator]) => ({
      backendNodeId,
      role,
      name,
      ...(locator === undefined ? {} : { locator }),
    })),
    url,
  }
}

const BOX = { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } }
const BOX_48 = { model: { content: [1, 1, 11, 1, 11, 11, 1, 11] } }

function ax(role: string, name: string, ids: number[]) {
  return {
    nodes: ids.map((backendDOMNodeId) => ({
      role: { value: role },
      name: { value: name },
      backendDOMNodeId,
    })),
  }
}

describe('#141 runtime RefMap', () => {
  it('keeps a ref resolvable after a newer snapshot of the same document', async () => {
    point(snap('http://same.test/a', [[20, 'button', 'Save', 'css:#save']]))
    await runtime.snapshotRaw()
    // A newer full snapshot of the same URL (refs unchanged, one added).
    point(snap('http://same.test/a', [[20, 'button', 'Save', 'css:#save'], [21, 'textbox', 'Q', 'placeholder:Q']]))
    await runtime.snapshotRaw()

    const boxes: unknown[] = []
    cdp(async (method, params) => {
      if (method === 'DOM.getBoxModel') {
        boxes.push(params.backendNodeId)
        if (params.backendNodeId === 20) return BOX
        throw new Error('No node with given id')
      }
      throw new Error(`unexpected CDP call: ${method}`)
    })
    await expect(runtime.elementCenter('ref=20')).resolves.toEqual({ x: 5, y: 5 })
    expect(boxes).toEqual([20])
  })

  it('resolves a dead backendNodeId by a unique role+name match reached through the new ref', async () => {
    point(snap('http://rebind.test/a', [[20, 'button', '计', 'css:#go']]))
    await runtime.snapshotRaw()
    // The node was re-rendered: the DOM now has the same role+name under a new backendNodeId.
    point(snap('http://rebind.test/a', [[48, 'button', '计', 'css:#go']]))
    await runtime.snapshotRaw()

    const boxes: unknown[] = []
    cdp(async (method, params) => {
      if (method === 'DOM.getBoxModel') {
        boxes.push(params.backendNodeId)
        if (params.backendNodeId === 20) throw new Error('No node with given id')
        if (params.backendNodeId === 48) return BOX_48
        throw new Error('unexpected backendNodeId ' + String(params.backendNodeId))
      }
      if (method === 'Accessibility.getFullAXTree') return ax('button', '计', [48])
      throw new Error(`unexpected CDP call: ${method}`)
    })
    await expect(runtime.elementCenter('ref=20')).resolves.toEqual({ x: 6, y: 6 })
    expect(boxes).toEqual([20, 48])
  })

  it('throws instead of clicking the first of two role+name matches', async () => {
    point(snap('http://ambiguous.test/a', [[20, 'button', '计', 'role:button[name=\'计\']']]))
    await runtime.snapshotRaw()
    point(snap('http://ambiguous.test/a', [[48, 'button', '计'], [60, 'button', '计']]))
    await runtime.snapshotRaw()

    const boxes: unknown[] = []
    cdp(async (method, params) => {
      if (method === 'DOM.getBoxModel') {
        boxes.push(params.backendNodeId)
        if (params.backendNodeId === 20) throw new Error('No node with given id')
        return BOX
      }
      if (method === 'Accessibility.getFullAXTree') return ax('button', '计', [48, 60])
      throw new Error(`unexpected CDP call: ${method}`)
    })
    await expect(runtime.elementCenter('ref=20')).rejects.toThrow(/STALE_REF/)
    await expect(runtime.elementCenter('ref=20')).rejects.toThrow(/2 elements now match role=button name=计; ambiguous/)
    // No click target was ever resolved: only the dead id was looked up, never 48 or 60.
    expect(boxes.every((id) => id === 20)).toBe(true)
  })

  it('throws when the dead ref matches nothing instead of guessing', async () => {
    point(snap('http://gone.test/a', [[20, 'button', '计', 'css:#go']]))
    await runtime.snapshotRaw()
    point(snap('http://gone.test/a', [[99, 'heading', 'Done']]))
    await runtime.snapshotRaw()

    const boxes: unknown[] = []
    cdp(async (method, params) => {
      if (method === 'DOM.getBoxModel') {
        boxes.push(params.backendNodeId)
        if (params.backendNodeId === 20) throw new Error('No node with given id')
        return BOX
      }
      if (method === 'Accessibility.getFullAXTree') return ax('button', '计', [])
      throw new Error(`unexpected CDP call: ${method}`)
    })
    await expect(runtime.elementCenter('ref=20')).rejects.toThrow(/STALE_REF: ref=20 is no longer live \(no element now matches role=button name=计\)/)
    expect(boxes).toEqual([20])
  })

  it('drops the old refs when the document URL changes', async () => {
    point(snap('http://old.test/a', [[20, 'button', 'Save', 'css:#save']]))
    await runtime.snapshotRaw()
    point(snap('http://new.test/b', [[48, 'button', 'Save', 'css:#save']]))
    await runtime.snapshotRaw()

    const calls: string[] = []
    cdp(async (method) => {
      calls.push(method)
      throw new Error('no CDP call expected')
    })
    await expect(runtime.elementCenter('ref=20')).rejects.toThrow(/Unknown ref: 20/)
    expect(calls).toEqual([])
  })

  it('caps the map at 4096 entries, evicting the oldest ref first', async () => {
    const many: Array<[number, string, string]> = []
    for (let id = 1; id <= 4096; id += 1) many.push([id, 'button', `b${id}`])
    point(snap('http://cap.test/a', many))
    await runtime.snapshotRaw()
    point(snap('http://cap.test/a', [[5000, 'button', 'new']]))
    await runtime.snapshotRaw()

    cdp(async (method) => {
      if (method === 'DOM.getBoxModel') return BOX
      throw new Error(`unexpected CDP call: ${method}`)
    })
    await expect(runtime.elementCenter('ref=1')).rejects.toThrow(/Unknown ref: 1/)
    await expect(runtime.elementCenter('ref=4096')).resolves.toEqual({ x: 5, y: 5 })
    await expect(runtime.elementCenter('ref=5000')).resolves.toEqual({ x: 5, y: 5 })
  })
})
