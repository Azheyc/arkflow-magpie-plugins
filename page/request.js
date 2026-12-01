// Classic script: Magpie's opaque sandbox cannot import cross-origin modules.
globalThis.createNovaFlowPageRequest = ({ token, fetch: send = globalThis.fetch, location: page = globalThis.location, now = Date.now, timeoutMs = 10_000, writeTimeoutMs = 120_000 }) => {
  let reconnecting = false
  const recoveryParam = "nf_page_recovered_at"
  return async function request(path, body, { signal } = {}) {
    if (reconnecting) throw new Error("本机服务已更新，正在重新连接…")
    const controller = new AbortController()
    const abort = () => controller.abort(signal.reason)
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    let timer
    try {
      const deadline = new Promise((_, reject) => {
        const cancel = () => reject(controller.signal.reason || new Error("请求已取消"))
        controller.signal.addEventListener("abort", cancel, { once: true })
        if (controller.signal.aborted) cancel()
        timer = setTimeout(() => {
          controller.abort(Object.assign(new Error(body === undefined ? "读取 NovaFlow 超时，请重新连接" : "操作等待超时，结果可能已保存，请刷新状态后再确认"), { code: "PAGE_REQUEST_TIMEOUT" }))
        }, body === undefined ? timeoutMs : writeTimeoutMs)
      })
      const work = async () => {
        const response = await send(path, {
          method: body === undefined ? "GET" : "POST",
          signal: controller.signal,
          headers: { "x-novaflow-page-token": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        let result
        try { result = await response.json() }
        catch { throw Object.assign(new Error("NovaFlow 返回内容异常，请重新连接"), { code: "PAGE_RESPONSE_INVALID" }) }
        if (!result || typeof result !== "object") throw Object.assign(new Error("NovaFlow 返回内容异常，请重新连接"), { code: "PAGE_RESPONSE_INVALID" })
        if (!response.ok) {
          if (response.status === 403 && (result.code === "PAGE_TOKEN_INVALID" || result.error === "Missing page command token")) {
            if (reconnecting) throw new Error("本机服务已更新，正在重新连接…")
            const url = new URL(page.href)
            const last = Number(url.searchParams.get(recoveryParam))
            const count = Number(url.searchParams.get("nf_page_recoveries")) || 0
            const timestamp = now()
            // Only counters are persisted. No credential ever enters a URL.
            if ((!last || timestamp - last >= 60_000) && count < 2) {
              reconnecting = true
              url.searchParams.set(recoveryParam, String(timestamp))
              url.searchParams.set("nf_page_recoveries", String(count + 1))
              page.replace(url.href)
              throw new Error("本机服务已更新，正在重新连接…")
            }
            throw new Error("页面连接未恢复，请关闭并重新打开 NovaFlow 插件页。无需退出账户。")
          }
          throw Object.assign(new Error(result.error || "操作失败，请重试"), { code: result.code || "", requestId: result.requestId || "" })
        }
        return result
      }
      return await Promise.race([work(), deadline])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
    }
  }
}

// One visible/online polling chain, with bounded read-only retries. Stopping
// aborts both pending reads and backoff; mutations never enter this scheduler.
globalThis.createNovaFlowStatePolling = ({ read, active, onError, setTimer = setTimeout, clearTimer = clearTimeout, interval = 15_000, backoffs = [1000, 2000, 4000] }) => {
  let timer, current, stopped = true, rerun = false
  const clear = () => { clearTimer(timer); timer = undefined }
  const tick = async () => {
    if (stopped || !active()) return
    clear()
    if (current) { rerun = true; return }
    const controller = new AbortController()
    current = controller
    let failed = false
    try {
      for (let attempt = 0; attempt <= backoffs.length; attempt++) {
        if (controller.signal.aborted || stopped || !active()) return
        try { await read(controller.signal); failed = false; break }
        catch (error) {
          if (controller.signal.aborted) return
          failed = true
          if (attempt === backoffs.length) { onError(error); break }
          await new Promise(resolve => {
            const finish = () => { clear(); controller.signal.removeEventListener("abort", finish); resolve() }
            controller.signal.addEventListener("abort", finish, { once: true })
            timer = setTimer(finish, backoffs[attempt])
          })
        }
      }
    } finally {
      current = null
      if (!stopped && active()) {
        if (rerun) { rerun = false; void tick() }
        else if (!failed) timer = setTimer(tick, typeof interval === "function" ? interval() : interval)
      }
    }
  }
  return {
    start() { stopped = false; void tick() },
    retry() { stopped = false; rerun = !!current; current?.abort(); void tick() },
    stop() { stopped = true; rerun = false; clear(); current?.abort() },
  }
}
