import { afterEach, describe, expect, it } from "vitest"
import { fillHandle } from "../runtime/ego-browser/fill.mjs"
import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
import { createRequire } from "node:module"
const { JSDOM } = createRequire(import.meta.url)("jsdom")
const dom = new JSDOM("", { runScripts: "outside-only", url: "https://fixture.test/" })
const { window } = dom
const { document } = window
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true })

const runtimeUrl = pathToFileURL(resolve("runtime/ego-browser/dist/out/index.js")).href
const runtime = await import(/* @vite-ignore */ runtimeUrl)
let restore: (() => void) | undefined
let unmount: (() => void) | undefined
afterEach(() => { restore?.(); restore = undefined; unmount?.(); unmount = undefined; document.body.innerHTML = ""; delete (globalThis as any).ego })

function fixture(html = '<input value="old">') {
  document.body.innerHTML = html
  const element = document.body.firstElementChild as HTMLInputElement
  const calls: string[] = []
  const cdp = async (method: string, params: Record<string, any>, sessionId?: string): Promise<any> => {
    calls.push(method)
    if (method === "Runtime.callFunctionOn") {
      try {
        const fn = window.eval("(" + params.functionDeclaration + ")")
        return { result: { value: await fn.apply(element, (params.arguments || []).map((x: any) => x.value)) } }
      } catch { return { exceptionDetails: { text: "secret page exception" } } }
    }
    if (method === "Input.insertText") {
      element.textContent = (element.textContent || "") + params.text
      return {}
    }
    if (method === "DOM.resolveNode") return { object: { objectId: "control" } }
    if (method === "Runtime.evaluate") return { result: { objectId: "control" } }
    if (method === "Runtime.releaseObject") return {}
    throw new Error(`unexpected CDP ${method} ${sessionId}`)
  }
  return { element, cdp, calls, fill: (value: string, clearFirst = true) => fillHandle(cdp, { objectId: "control", sessionId: "child-frame" }, value, clearFirst) }
}

describe("runtime fill postcondition", () => {
  it.each(["", "replacement", "空 格\n"]) ("sets plain input to %j without trimming", async value => {
    const { element, fill } = fixture()
    if (value.includes("\n")) await expect(fill(value)).rejects.toThrow("value did not match")
    else { await fill(value); expect(element.value).toBe(value) }
  })
  it("preserves textarea newlines and append semantics", async () => {
    const { element, fill } = fixture("<textarea>old</textarea>")
    await fill("\nnew", false); expect(element.value).toBe("old\nnew")
    await fill(""); expect(element.value).toBe("")
  })
  it("fills password controls and never includes expected or actual secrets in failure", async () => {
    const { element, fill } = fixture('<input type="password" value="synthetic-old-secret">')
    await fill(""); expect(element.value).toBe("")
    await fill("synthetic-request-secret"); expect(element.value).toBe("synthetic-request-secret")
    element.oninput = () => { element.value = "synthetic-restored-secret" }
    const error = await fill("synthetic-rejected-secret").then(() => undefined, cause => cause as Error)
    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toBe("fill: value did not match after input/change events")
    for (const secret of ["synthetic-old-secret", "synthetic-request-secret", "synthetic-restored-secret", "synthetic-rejected-secret"]) {
      expect(String(error)).not.toContain(secret)
      expect(error!.stack).not.toContain(secret)
    }
  })
  it("notifies input and change handlers once with the requested final value", async () => {
    const { element, fill } = fixture()
    const events: string[] = []
    element.oninput = () => events.push("input:" + element.value)
    element.onchange = () => events.push("change:" + element.value)
    await fill(""); expect(events).toEqual(["input:", "change:"])
  })
  it.each(["readonly", "disabled", 'type="checkbox"', 'type="file"']) ("rejects non-editable target %s without mutation", async attr => {
    const { element, fill } = fixture(`<input ${attr} value="old">`)
    await expect(fill("new")).rejects.toThrow("write failed in page")
    expect(element.getAttribute("value")).toBe("old")
  })
  it("rejects application restoration after events and never reveals values", async () => {
    const { element, fill } = fixture()
    element.oninput = () => { queueMicrotask(() => { element.value = "private-original" }) }
    await expect(fill("private-new")).rejects.toThrow("fill: value did not match after input/change events")
  })
  it("detects a detached target on readback", async () => {
    const { element, fill } = fixture()
    element.onchange = () => element.remove()
    await expect(fill("new")).rejects.toThrow("value did not match")
  })
  it("catches restoration queued after the first readback sample", async () => {
    const { element, fill } = fixture()
    element.oninput = () => { window.setTimeout(() => { element.value = "restored" }, 22) }
    await expect(fill("new")).rejects.toThrow("value did not match")
  })
  it("uses the target realm native setter and passes its frame session", async () => {
    const { element, cdp } = fixture()
    const frame = document.createElement("iframe"); document.body.append(frame)
    const view = frame.contentWindow!
    const control = view.document.createElement("textarea"); view.document.body.append(control)
    const sessions: Array<string | undefined> = []
    const framed = async (method: string, params: Record<string, any>, session?: string) => {
      sessions.push(session)
      if (method !== "Runtime.callFunctionOn") return cdp(method, params, session)
      try { return { result: { value: await window.eval("(" + params.functionDeclaration + ")").apply(control, params.arguments.map((x: any) => x.value)) } } }
      catch { return { exceptionDetails: {} } }
    }
    await fillHandle(framed, { objectId: "framed", sessionId: "iframe-session" }, "空 格")
    expect(control.value).toBe("空 格"); expect(sessions.every(s => s === "iframe-session")).toBe(true)
    expect(element.value).toBe("old")
  })
  it("rejects error-subtype replies and contenteditable event exceptions", async () => {
    await expect(fillHandle(async () => ({ result: { subtype: "error" } }), { objectId: "x" }, "new")).rejects.toThrow("write failed in page")
    const { element, cdp } = fixture('<div contenteditable="true">old</div>')
    Object.defineProperty(element, "isContentEditable", { value: true })
    let calls = 0
    const failing = async (method: string, params: Record<string, unknown>, session?: string) => {
      if (method === "Runtime.callFunctionOn" && ++calls === 2) return { exceptionDetails: {} }
      return cdp(method, params, session)
    }
    await expect(fillHandle(failing, { objectId: "x" }, "new")).rejects.toThrow("events failed in page")
  })
  it("redacts thrown transport errors and rejects native input sanitization", async () => {
    await expect(fillHandle(async () => { throw new Error("private-secret") }, { objectId: "x" }, "private-input")).rejects.toThrow("fill: write CDP request failed")
    const { fill } = fixture('<input type="number" value="42">')
    await expect(fill("invalid-number")).rejects.toThrow("value did not match")
  })
  it("checks raw CDP exceptions at each browser-side stage", async () => {
    for (const stage of [1, 2]) {
      const { cdp } = fixture(); let count = 0
      const failing = async (method: string, params: Record<string, unknown>, session?: string) => {
        if (++count === stage) return { exceptionDetails: { text: "private-secret" } }
        return cdp(method, params, session)
      }
      await expect(fillHandle(failing, { objectId: "control" }, "new")).rejects.toThrow(stage === 1 ? "write failed in page" : "readback failed in page")
    }
  })
  it("keeps contenteditable on the CDP insertion path, not value comparison", async () => {
    const { element, fill, calls } = fixture('<div contenteditable="true">old</div>')
    // jsdom lacks isContentEditable; model only that missing platform property.
    Object.defineProperty(element, "isContentEditable", { value: true })
    await fill("new"); expect(element.textContent).toBe("new")
    await fill("more", false); expect(element.textContent).toBe("newmore")
    await fill(""); expect(element.textContent).toBe("")
    expect(calls.filter(x => x === "Input.insertText")).toHaveLength(3)
  })
  it("moves contenteditable selection from another editor into the actual target before insertion", async () => {
    const { element, cdp } = fixture('<div contenteditable="true">target</div><div contenteditable="true">other</div>')
    Object.defineProperty(element, "isContentEditable", { value: true })
    const other = document.body.lastElementChild!
    const selection = window.getSelection()!
    for (const clearFirst of [false, true]) {
      const range = document.createRange(); range.selectNodeContents(other); range.collapse(false)
      selection.removeAllRanges(); selection.addRange(range)
      expect(other.contains(selection.anchorNode)).toBe(true)
      const observed: boolean[] = []
      const checking = async (method: string, params: Record<string, unknown>, session?: string) => {
        if (method === "Input.insertText") {
          observed.push(element.contains(selection.anchorNode) && element.contains(selection.focusNode) && selection.isCollapsed)
          expect(other.contains(selection.anchorNode)).toBe(false)
        }
        return cdp(method, params, session)
      }
      await fillHandle(checking, { objectId: "target" }, "new", clearFirst)
      expect(observed).toEqual([true])
      expect(other.textContent).toBe("other")
    }
  })
  it.each(["#target", "ref=105"]) ("routes real harness fill through %s and releases its handle", async selector => {
    const { element, cdp, calls } = fixture()
    ;(globalThis as any).ego = { snapshot: async () => ({ url: "https://fixture.test/", content: "", refs: [{ backendNodeId: 105, role: "textbox", name: "target" }] }) }
    await runtime.snapshotRaw()
    restore = runtime.__testing.setOverrides({ cdpOverride: cdp })
    await runtime.fill(selector, "", { timeout: 0 })
    expect(element.value).toBe(""); expect(calls.at(-1)).toBe("Runtime.releaseObject")
  })
  it.each(["input", "textarea"])("fills a real React controlled %s using the native setter", async tag => {
    const React = await import("react")
    const domUrl = pathToFileURL(resolve("node_modules/react-dom/client.js")).href
    const { createRoot } = await import(/* @vite-ignore */ domUrl)
    const { element } = fixture("<div></div>")
    const root = createRoot(element); unmount = () => { React.act(() => root.unmount()) }
    let state = "old"
    function Controlled() {
      const [value, setValue] = React.useState("old")
      return React.createElement(tag, { value, onChange: (event: any) => { state = event.target.value; setValue(state) } })
    }
    await React.act(async () => { root.render(React.createElement(Controlled)) })
    const input = element.firstElementChild as HTMLInputElement
    const cdp = async (_method: string, params: Record<string, any>) => {
      try { return { result: { value: await window.eval("(" + params.functionDeclaration + ")").apply(input, params.arguments.map((x: any) => x.value)) } } }
      catch { return { exceptionDetails: {} } }
    }
    await React.act(async () => { await fillHandle(cdp, { objectId: "react-input" }, "") })
    expect(input.value).toBe(""); expect(state).toBe("")
    await React.act(async () => { await fillHandle(cdp, { objectId: "react-input" }, "new") })
    expect(input.value).toBe("new"); expect(state).toBe("new")
    await React.act(async () => { await fillHandle(cdp, { objectId: "react-input" }, "空 格", false) })
    expect(input.value).toBe("new空 格"); expect(state).toBe("new空 格")
  })
})
