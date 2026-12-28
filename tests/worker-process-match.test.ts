import { describe, expect, it } from 'vitest'
import { isDirectWorkerCommand } from '../src/worker/worker-process-match.ts'

const WORKER = 'C:\\Users\\me\\.dsh\\profiles\\desktop\\node_modules\\dsh-ego-browser\\bin\\ego-cast-worker.mjs'
const WORKER_UNIX = '/home/me/.dsh/profiles/desktop/node_modules/dsh-ego-browser/bin/ego-cast-worker.mjs'

describe('isDirectWorkerCommand', () => {
  it('matches node launching the worker directly', () => {
    expect(isDirectWorkerCommand(`node ${WORKER} {"cdpFps":20}`)).toBe(true)
    expect(isDirectWorkerCommand(`"C:\\Program Files\\nodejs\\node.exe" "${WORKER}" "{}"`)).toBe(true)
    expect(isDirectWorkerCommand(`node ${WORKER_UNIX} "{}"`)).toBe(true)
  })

  it('matches the desktop Electron host launching the worker directly', () => {
    expect(isDirectWorkerCommand(`"D:\\Download\\deepseek-harness\\DeepSeek Harness.exe" ${WORKER} "{}"`)).toBe(true)
    expect(isDirectWorkerCommand(`"/opt/DeepSeek Harness/deepseek-harness" "${WORKER_UNIX}" "{}"`)).toBe(true)
  })

  it('matches quoted script paths containing spaces', () => {
    const worker = '"C:\\Users\\a b\\.dsh\\profiles\\desktop\\node_modules\\dsh-ego-browser\\bin\\ego-cast-worker.mjs"'
    expect(isDirectWorkerCommand(`"C:\\Program Files\\nodejs\\node.exe" ${worker} "{}"`)).toBe(true)
  })

  it('does not match the DSH subprocess runner that only mentions the worker path', () => {
    const runner = `"D:\\Download\\deepseek-harness\\DeepSeek Harness.exe" D:\\Download\\deepseek-harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-subprocess-local\\lib\\runner.js -- "D:\\Download\\deepseek-harness\\DeepSeek Harness.exe" ${WORKER} "{}"`
    expect(isDirectWorkerCommand(runner)).toBe(false)
  })

  it('does not match the worker path when it is not the direct script argument', () => {
    expect(isDirectWorkerCommand(`node C:\\tmp\\other.js ${WORKER}`)).toBe(false)
    expect(isDirectWorkerCommand(`node --require ./x.js ${WORKER}`)).toBe(false)
    expect(isDirectWorkerCommand(`"C:\\Program Files\\nodejs\\node.exe" --require ./x.js "${WORKER}"`)).toBe(false)
  })

  it('rejects empty and unrelated command lines', () => {
    expect(isDirectWorkerCommand('')).toBe(false)
    expect(isDirectWorkerCommand('node C:\\tmp\\other.js')).toBe(false)
  })
})
