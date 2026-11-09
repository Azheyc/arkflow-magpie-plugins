// Shared by the package entry and its loopback document. No credentials or
// host page URLs are persisted in service URLs or browser storage.
globalThis.NovaFlowConnection = {
  recovering: false,
  port(value = 3488) {
    if (!Number.isSafeInteger(value) || value < 1024 || value > 65535) throw new Error("Magpie 服务端口无效，请重新打开插件")
    return value
  },
  recover({ manual = false, location = globalThis.location, history = globalThis.history, framed = globalThis.parent !== globalThis.window, onStalled = () => {}, setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout } = {}) {
    const url = new URL(location.href)
    const attempts = Number(url.searchParams.get("nf_host_attempt")) || 0
    if (!framed || url.searchParams.get("nf_host_entry") !== "1" || !history || history.length < 2 || (!manual && attempts >= 3)) return false
    if (this.recovering) return true
    try {
      this.recovering = true
      history.back()
      // Some WebViews refuse history navigation silently. Always return to
      // an actionable state instead of leaving another infinite spinner.
      const timer = setTimer?.(() => { this.recovering = false; onStalled() }, 3000)
      globalThis.addEventListener?.("pagehide", () => { clearTimer?.(timer); this.recovering = false }, { once: true })
      return true
    } catch { this.recovering = false; return false }
  },
}
