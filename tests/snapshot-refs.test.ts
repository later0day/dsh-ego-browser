import { describe, it, expect } from 'vitest'
import { SnapshotCache, normalizeSnapshotRefs } from '../src/snapshot-diff.ts'
import { refFromSelectorArg, targetRefsFromArgs } from '../src/index.ts'

const KEY = 's1:default:full_page'

function refs(...items: Array<[number, string, string, string?]>) {
  return items.map(([backendNodeId, role, name, locator]) => ({
    backendNodeId,
    role,
    name,
    ...(locator === undefined ? {} : { locator }),
  }))
}

describe('#141 SnapshotCache keeps earlier refs usable', () => {
  it('accepts an older snapshotId while the target ref is still in the current generation', () => {
    const cache = new SnapshotCache()
    const first = cache.observe(KEY, 'button "计" [ref=20]', { diff: false, refs: refs([20, 'button', '计', 'css:#go']) })
    const second = cache.observe(KEY, 'button "计" [ref=20]\ntextbox "Q" [ref=30]', {
      diff: false,
      refs: refs([20, 'button', '计', 'css:#go'], [30, 'textbox', 'Q', 'placeholder:Q']),
    })
    expect(first.snapshotId).not.toBe(second.snapshotId)
    expect(cache.checkRefGeneration(KEY, first.snapshotId!, ['20'])).toEqual({ ok: true, message: '' })
    // the current id is always accepted
    expect(cache.checkRefGeneration(KEY, second.snapshotId!, ['30'])).toEqual({ ok: true, message: '' })
  })

  it('keeps working with a diff call (same generation, refreshed refs)', () => {
    const cache = new SnapshotCache()
    const first = cache.observe(KEY, 'button "计" [ref=20]', { diff: false, refs: refs([20, 'button', '计', 'css:#go']) })
    const diff = cache.observe(KEY, 'button "计" [ref=20]\ntextbox "Q" [ref=30]', {
      diff: true,
      refs: refs([20, 'button', '计', 'css:#go'], [30, 'textbox', 'Q']),
    })
    expect(diff.snapshotId).toBe(first.snapshotId)
    expect(cache.checkRefGeneration(KEY, first.snapshotId!, ['20', '30'])).toEqual({ ok: true, message: '' })
  })

  it('names the new ref when a re-rendered node has a new backendNodeId (matched by locator)', () => {
    const cache = new SnapshotCache()
    const first = cache.observe(KEY, 'button "计" [ref=20]', { diff: false, refs: refs([20, 'button', '计', 'css:#go']) })
    cache.observe(KEY, 'button "计" [ref=59]', { diff: false, refs: refs([59, 'button', '计', 'css:#go']) })
    const verdict = cache.checkRefGeneration(KEY, first.snapshotId!, ['20'])
    expect(verdict.ok).toBe(false)
    expect(verdict.message).toContain('stale snapshot')
    expect(verdict.message).toContain('ref=20 is now ref=59')
    expect(verdict.message).toContain('call ego_snapshot again')
  })

  it('falls back to a unique role+name match when the runtime sent no locator', () => {
    const cache = new SnapshotCache()
    const first = cache.observe(KEY, 'button "计" [ref=20]', { diff: false, refs: refs([20, 'button', '计']) })
    cache.observe(KEY, 'button "计" [ref=59]', { diff: false, refs: refs([59, 'button', '计']) })
    const verdict = cache.checkRefGeneration(KEY, first.snapshotId!, ['20'])
    expect(verdict.ok).toBe(false)
    expect(verdict.message).toContain('ref=20 is now ref=59')
  })

  it('refuses to guess when two current elements match the old role+name', () => {
    const cache = new SnapshotCache()
    const first = cache.observe(KEY, 'button "计" [ref=20]', { diff: false, refs: refs([20, 'button', '计']) })
    cache.observe(KEY, 'button "计" [ref=59]\nbutton "计" [ref=60]', {
      diff: false,
      refs: refs([59, 'button', '计'], [60, 'button', '计']),
    })
    const verdict = cache.checkRefGeneration(KEY, first.snapshotId!, ['20'])
    expect(verdict.ok).toBe(false)
    expect(verdict.message).toMatch(/2 elements now match role=button name="计"/)
    expect(verdict.message).toMatch(/ambiguous/)
    expect(verdict.message).not.toMatch(/is now ref=/)
  })

  it('refuses when the old element is gone and nothing matches', () => {
    const cache = new SnapshotCache()
    const first = cache.observe(KEY, 'button "计" [ref=20]', { diff: false, refs: refs([20, 'button', '计', 'css:#go']) })
    cache.observe(KEY, 'heading "Done" [ref=1]', { diff: false, refs: refs([1, 'heading', 'Done']) })
    const verdict = cache.checkRefGeneration(KEY, first.snapshotId!, ['20'])
    expect(verdict.ok).toBe(false)
    expect(verdict.message).toMatch(/stale snapshot/)
    expect(verdict.message).toMatch(/ref=20 no longer exists/)
  })

  it('keeps the historical stale error for unknown ids, unknown keys and non-ref targets', () => {
    const cache = new SnapshotCache()
    const first = cache.observe(KEY, 'button "计" [ref=20]', { diff: false, refs: refs([20, 'button', '计']) })
    cache.observe(KEY, 'button "计" [ref=20]', { diff: false, refs: refs([20, 'button', '计']) })
    expect(cache.checkRefGeneration(KEY, 's00000000', ['20']).message).toMatch(/stale snapshot: expected s00000000, current s/)
    expect(cache.checkRefGeneration('other:key', first.snapshotId!, ['20']).message).toMatch(/current none/)
    expect(cache.checkRefGeneration(KEY, first.snapshotId!, []).message).toMatch(/stale snapshot: expected/)
  })

  it('requires every target ref of a two-element action to be current', () => {
    const cache = new SnapshotCache()
    const first = cache.observe(KEY, 'button "A" [ref=1]\nbutton "B" [ref=2]', {
      diff: false,
      refs: refs([1, 'button', 'A', 'css:#a'], [2, 'button', 'B', 'css:#b']),
    })
    cache.observe(KEY, 'button "A" [ref=1]\nbutton "B" [ref=22]', {
      diff: false,
      refs: refs([1, 'button', 'A', 'css:#a'], [22, 'button', 'B', 'css:#b']),
    })
    const verdict = cache.checkRefGeneration(KEY, first.snapshotId!, ['1', '2'])
    expect(verdict.ok).toBe(false)
    expect(verdict.message).toContain('ref=2 is now ref=22')
  })

  it('only remembers a bounded number of superseded generations per key', () => {
    const cache = new SnapshotCache(32, 2)
    const first = cache.observe(KEY, 'button "A" [ref=1]', { diff: false, refs: refs([1, 'button', 'A', 'css:#a']) })
    cache.observe(KEY, 'button "A" [ref=1]', { diff: false, refs: refs([1, 'button', 'A', 'css:#a']) })
    cache.observe(KEY, 'button "A" [ref=1]', { diff: false, refs: refs([1, 'button', 'A', 'css:#a']) })
    // Still within the two remembered superseded generations.
    expect(cache.checkRefGeneration(KEY, first.snapshotId!, ['1'])).toEqual({ ok: true, message: '' })
    cache.observe(KEY, 'button "A" [ref=1]', { diff: false, refs: refs([1, 'button', 'A', 'css:#a']) })
    // Three full snapshots superseded it → forgotten even though the ref lives on.
    const expired = cache.checkRefGeneration(KEY, first.snapshotId!, ['1']).message
    expect(expired).toMatch(/^stale snapshot: expected s00000001, current s[0-9a-f]{8} — call ego_snapshot again$/)
    expect(expired).not.toContain('is now ref=')
    expect(expired).not.toContain('no longer exists')
  })

  it('normalizes malformed refs payloads and tolerates old runtimes without refs', () => {
    expect(
      normalizeSnapshotRefs([
        { backendNodeId: 20, role: 'button', name: '计', locator: 'css:#go' },
        { backendNodeId: '20', role: 'button', name: 'dup' },
        { backendNodeId: 'x1', role: 'button', name: 'bad' },
        null,
        { backendNodeId: 30, role: 7, name: null, locator: 9 },
      ]),
    ).toEqual([
      { ref: '20', role: 'button', name: '计', locator: 'css:#go' },
      { ref: '30', role: '', name: '' },
    ])
    const cache = new SnapshotCache()
    const first = cache.observe(KEY, 'button "计" [ref=20]', { diff: false })
    cache.observe(KEY, 'button "计" [ref=20]', { diff: false })
    // No ref metadata (old runtime): older ids stay rejected as before.
    expect(cache.checkRefGeneration(KEY, first.snapshotId!, ['20']).ok).toBe(false)
  })

  it('keeps set() and currentId()/get() semantics', () => {
    const cache = new SnapshotCache()
    cache.set(KEY, 'one', 's00000001')
    expect(cache.currentId(KEY)).toBe('s00000001')
    expect(cache.get(KEY)).toBe('one')
    cache.set(KEY, 'two', 's00000001')
    expect(cache.get(KEY)).toBe('two')
    expect(cache.currentId(KEY)).toBe('s00000001')
  })
})

describe('#141 ref extraction from guarded action args', () => {
  it.each([
    ['ref=20', '20'],
    ['@20', '20'],
    ['20', '20'],
    ['  ref=20  ', '20'],
    ['ref=abc', undefined],
    ['css:#go', undefined],
    ['loc=testid:go', undefined],
    ['', undefined],
  ])('selector %j → %j', (input, expected) => {
    expect(refFromSelectorArg(input)).toBe(expected)
  })

  it('collects refs from selector, from and to without duplicates', () => {
    expect(targetRefsFromArgs({ selector: 'ref=20' })).toEqual(['20'])
    expect(targetRefsFromArgs({ from: '@20', to: 'ref=21' })).toEqual(['20', '21'])
    expect(targetRefsFromArgs({ from: 'ref=20', to: 'ref=20' })).toEqual(['20'])
    expect(targetRefsFromArgs({ selector: 'css:#go' })).toEqual([])
    expect(targetRefsFromArgs({ selector: 'ref=20', text: 'ref=99' })).toEqual(['20'])
  })
})
