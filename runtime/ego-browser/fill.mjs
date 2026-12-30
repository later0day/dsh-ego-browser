/** Local maintained fill implementation; the vendored harness only resolves handles. */
export async function fillHandle(cdp, handle, value, clearFirst = true) {
  const { objectId, sessionId } = handle;
  async function send(method, params, stage) {
    try { return await cdp(method, params, sessionId); }
    catch { throw new Error(`fill: ${stage} CDP request failed`); }
  }
  async function call(fn, args, stage) {
    const response = await send("Runtime.callFunctionOn", {
      functionDeclaration: fn.toString(), objectId,
      arguments: args.map(value => ({ value })),
      returnByValue: true, awaitPromise: true,
    }, stage);
    // Do not include page exception text: handlers can embed credentials in it.
    if (response.exceptionDetails || response.result?.subtype === "error") {
      throw new Error(`fill: ${stage} failed in page`);
    }
    return response.result?.value;
  }
  const expected = await call(prepareFill, [String(value), clearFirst], "write");
  if (!expected || typeof expected.value !== "string") throw new Error("fill: invalid write result");
  if (expected.contentEditable) {
    await send("Input.insertText", { text: String(value) }, "insert");
    await call(notifyFill, [], "events");
  }
  if (await call(verifyFill, [expected.value, expected.contentEditable], "readback") !== true) {
    throw new Error("fill: value did not match after input/change events");
  }
}

// These functions execute in the target element realm (including child frames).
function prepareFill(value, clearFirst) {
  const view = this.ownerDocument.defaultView;
  if (this.matches(":disabled") || this.readOnly) throw new Error("not editable");
  const contentEditable = this.isContentEditable;
  if (contentEditable) {
    this.focus();
    const previous = this.innerText ?? this.textContent ?? "";
    if (clearFirst) this.textContent = "";
    const range = this.ownerDocument.createRange();
    range.selectNodeContents(this);
    range.collapse(false);
    const selection = view.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return { value: (clearFirst ? "" : previous) + value, contentEditable: true };
  }
  let prototype;
  if (this instanceof view.HTMLTextAreaElement) prototype = view.HTMLTextAreaElement.prototype;
  else if (this instanceof view.HTMLInputElement && !["file", "checkbox", "radio", "button", "submit", "reset", "image", "hidden", "range", "color"].includes(this.type)) prototype = view.HTMLInputElement.prototype;
  else throw new Error("not an editable text control");
  const expected = (clearFirst ? "" : this.value) + value;
  this.focus();
  // Bypass React's instance value tracker, not the DOM's native value setter.
  Object.getOwnPropertyDescriptor(prototype, "value").set.call(this, expected);
  this.dispatchEvent(new view.InputEvent("input", { bubbles: true, composed: true, inputType: value ? "insertText" : "deleteContentBackward", data: value || null }));
  this.dispatchEvent(new view.Event("change", { bubbles: true }));
  return { value: expected, contentEditable: false };
}
function notifyFill() {
  const view = this.ownerDocument.defaultView;
  this.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new view.Event("change", { bubbles: true }));
}
async function verifyFill(expected, contentEditable) {
  // Two bounded samples catch queued framework restoration without an unbounded wait.
  for (let sample = 0; sample < 2; sample++) {
    await new Promise(resolve => this.ownerDocument.defaultView.setTimeout(resolve, 16));
    if (!this.isConnected) return false;
    if (contentEditable) {
      // Rendered blocks/BRs may encode newlines absent from textContent. No trim.
      const normalize = value => value.replace(/\r\n/g, "\n");
      if (normalize(this.textContent || "") !== normalize(expected) &&
          normalize(this.innerText ?? "") !== normalize(expected)) return false;
    } else if (this.value !== expected) return false;
  }
  return true;
}
