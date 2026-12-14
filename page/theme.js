// Magpie 0.1.2058 pagebridge.js / assets/pluginpages.js theme protocol.
// The local-service navigation keeps the same sandbox WindowProxy, so its
// document must say hello again to receive the official theme and updates.
// The service also supports Magpie's user-initiated text.copy call (0.1.6285+).
(() => {
  const tokens = ["bg", "card", "fg", "fg-2", "muted", "faint", "line", "accent", "accent-soft", "accent-fg", "green", "red", "amber", "font", "code"]
  const root = document.documentElement
  const listeners = []
  const lifecycle = globalThis.NovaFlowHost = {
    visible: true,
    onVisibility(fn) { listeners.push(fn) },
  }
  function visibility(visible) {
    if (typeof visible !== "boolean") return
    lifecycle.visible = visible
    for (const fn of listeners) fn(visible)
  }
  function paint(theme) {
    if (!theme || typeof theme.dark !== "boolean" || !theme.tokens || typeof theme.tokens !== "object" || Array.isArray(theme.tokens)) return
    root.dataset.theme = theme.dark ? "dark" : "light"
    root.style.colorScheme = theme.dark ? "dark" : "light"
    for (const name of tokens) {
      const value = theme.tokens[name]
      if (typeof value === "string" && value.trim() && value.length <= 1024) root.style.setProperty("--magpie-" + name, value)
      else root.style.removeProperty("--magpie-" + name)
    }
  }
  // On the initial package page the official bridge is already available.
  if (window.magpie?.ready && typeof window.magpie.onTheme === "function") {
    window.magpie.onTheme(paint)
    window.magpie.onVisibility?.(visibility)
    Promise.resolve(window.magpie.ready).then(() => visibility(window.magpie.visible !== false)).catch(() => {})
    Promise.resolve(window.magpie.ready).then(paint).catch(() => {})
    return
  }
  // A separately opened local page uses the stylesheet's system fallback.
  if (window.parent === window) return
  const helloId = "novaflow-theme-hello"
  let parentOrigin = "", pendingCopy, sequence = 0
  // The hello handshake is public. Send an authorization link only to the
  // desktop host or to the same loopback origin serving Magpie Web.
  lifecycle.copyLogin = text => new Promise(resolve => {
    if (!parentOrigin || pendingCopy || !lifecycle.visible) return resolve(false)
    const id = "arkflow-login-copy-" + ++sequence
    const finish = ok => { clearTimeout(timer); pendingCopy = null; resolve(ok) }
    const timer = setTimeout(() => finish(false), 2000)
    pendingCopy = { id, finish }
    try { window.parent.postMessage({ magpie: 1, id, method: "text.copy", params: { text } }, parentOrigin) }
    catch { finish(false) }
  })
  addEventListener("message", (event) => {
    if (event.source !== window.parent) return
    const message = event.data
    if (!message || message.magpie !== 1) return
    if (pendingCopy && message.id === pendingCopy.id && event.origin === parentOrigin) {
      pendingCopy.finish(!message.error && message.result?.ok === true)
    } else if (message.event === "visibility") visibility(message.data?.visible)
    else if (message.event === "theme") paint(message.data)
    else if (message.id === helloId && !message.error) {
      const origin = event.origin
      if (origin === "wails://localhost" || origin === "http://wails.localhost" ||
          (/^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin) && origin === window.location.origin)) parentOrigin = origin
      paint(message.result)
      visibility(message.result?.visible !== false)
    }
  })
  window.parent.postMessage({ magpie: 1, id: helloId, method: "hello" }, "*")
})()
