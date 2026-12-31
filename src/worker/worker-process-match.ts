/**
 * Match a command line that launches the capture worker DIRECTLY:
 * `<executable> "<...>/ego-cast-worker.mjs" ...`.
 *
 * The desktop host is an Electron app, so the executable may be
 * `DeepSeek Harness.exe` (or another Electron binary) rather than
 * `node.exe`; matching on the image name misses every sibling worker.
 *
 * The DSH subprocess runner also *mentions* ego-cast-worker.mjs in its
 * command line, but its own script argument is runner.js. Requiring the script
 * as the executable's direct argument keeps that runner out of the match
 * (issues #34 defect 2 / #40; a loose substring match plus `taskkill /T` killed
 * the runner and with it the worker's own tree).
 */
export const DIRECT_WORKER_COMMAND = String.raw`^\s*(?:"[^"]*"|[^\s"]+)\s+(?:"[^"]*ego-cast-worker\.mjs"|[^\s"]*ego-cast-worker\.mjs)(?:\s|$)`

export function isDirectWorkerCommand(commandLine: string): boolean {
  return new RegExp(DIRECT_WORKER_COMMAND, 'i').test(commandLine)
}
