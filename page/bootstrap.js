(() => {
  const status = document.getElementById("status")
  const fallback = document.getElementById("fallback")
  let waiting = false
  fallback.textContent = "重新连接"
  fallback.onclick = event => { event.preventDefault(); location.reload() }
  async function connect() {
    if (waiting) return
    waiting = true
    fallback.hidden = true
    status.textContent = "正在连接 Magpie…"
    let timer, bridge, loaded, failed
    try {
      const ready = globalThis.magpie?.ready || new Promise((resolve, reject) => {
        bridge = document.querySelector?.('script[src="_magpie/bridge.js"]')
        if (!bridge) { reject(new Error("bridge unavailable")); return }
        loaded = () => globalThis.magpie?.ready ? resolve(globalThis.magpie.ready) : reject(new Error("bridge unavailable"))
        failed = () => reject(new Error("bridge unavailable"))
        bridge.addEventListener("load", loaded, { once: true })
        bridge.addEventListener("error", failed, { once: true })
      })
      await Promise.race([ready, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("bridge timeout")), 10_000)
      })])
      let options = {}
      if (!globalThis.magpie.service && globalThis.magpie.options?.get) {
        clearTimeout(timer)
        options = await Promise.race([globalThis.magpie.options.get(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("options timeout")), 3000)
        })])
      }
      const port = globalThis.NovaFlowConnection.port(options?.servicePort)
      const target = new URL(globalThis.magpie.service || `http://127.0.0.1:${port}/`, location.href)
      if (!/^https?:$/.test(target.protocol) || target.username || target.password || (!globalThis.magpie.service && target.origin !== `http://127.0.0.1:${port}`)) throw new Error("unexpected service")
      // Keep the official entry immediately behind this service document.
      // Returning there asks Magpie to warm a replacement plugin host.
      const entry = new URL(location.href)
      const hash = new URLSearchParams(entry.hash.slice(1))
      const attempts = Math.min(3, Math.max(0, Number(hash.get("nf_host_attempt")) || 0) + 1)
      hash.set("nf_host_attempt", String(attempts))
      entry.hash = hash.toString()
      try { history.replaceState(null, "", entry.href) } catch { location.replace(entry.href) }
      target.searchParams.set("nf_host_entry", "1")
      target.searchParams.set("nf_host_attempt", String(attempts))
      status.textContent = "正在读取 NovaFlow…"
      location.assign(target.href)
    } catch {
      status.textContent = "连接 Magpie 超时，请重新连接；若仍无法打开，请关闭并重新进入 NovaFlow 插件页。"
      fallback.hidden = false
    } finally {
      clearTimeout(timer)
      bridge?.removeEventListener("load", loaded)
      bridge?.removeEventListener("error", failed)
      waiting = false
    }
  }
  addEventListener("pageshow", event => { if (event.persisted) location.reload() })
  void connect()
})()
