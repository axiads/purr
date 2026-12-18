// Local CDP client shared by performance measurements and interaction tests.
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

export async function connectCdpPage(port, child) {
  const deadline = performance.now() + 20000
  while (performance.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Electron exited with ${child.exitCode}`)
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(500) }).then((r) => r.json())
      const target = targets.find((t) => t.type === 'page')
      if (target) {
        const ws = new WebSocket(target.webSocketDebuggerUrl)
        await new Promise((ok, fail) => { ws.addEventListener('open', ok, { once: true }); ws.addEventListener('error', fail, { once: true }) })
        let id = 0
        const pending = new Map()
        ws.addEventListener('message', ({ data }) => {
          const response = JSON.parse(String(data))
          const request = pending.get(response.id)
          if (!request) return
          pending.delete(response.id)
          clearTimeout(request.timer)
          if (response.error) request.reject(new Error(JSON.stringify(response.error)))
          else request.resolve(response.result)
        })
        ws.addEventListener('close', () => {
          for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('CDP connection closed')) }
          pending.clear()
        })
        const call = (method, params = {}) => new Promise((resolveCall, reject) => {
          const current = ++id
          const timer = setTimeout(() => { pending.delete(current); reject(new Error(`${method} timed out`)) }, 30000)
          pending.set(current, { resolve: resolveCall, reject, timer })
          ws.send(JSON.stringify({ id: current, method, params }))
        })
        return { call, close: () => ws.close(), async evaluate(expression) {
          const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
          if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
          return result.result.value
        } }
      }
    } catch (error) { if (performance.now() + 100 >= deadline) throw error }
    await delay(50)
  }
  throw new Error('Electron CDP startup timed out')
}

