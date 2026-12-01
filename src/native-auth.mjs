import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"

export function browserLogin({ api, config, session, host }) {
  let current, failure = ""
  const state = () => ({ pending: !!current, url: current?.url || "", error: failure })
  function cancel() {
    const attempt = current
    current = undefined
    if (!attempt) return
    clearTimeout(attempt.timer)
    attempt.abort.abort()
    attempt.server.close()
  }
  async function start() {
    if (current) return state()
    failure = ""
    const nonce = () => randomBytes(32).toString("base64url")
    const attempt = { verifier: nonce(), state: nonce(), owner: session.ownership(), abort: new AbortController() }
    current = attempt
    const signal = attempt.abort.signal
    attempt.server = createServer(async (req, res) => {
      res.setHeader("cache-control", "no-store")
      res.setHeader("referrer-policy", "no-referrer")
      res.setHeader("content-type", "text/plain; charset=utf-8")
      let url
      try { url = new URL(req.url, "http://127.0.0.1") } catch { res.writeHead(400).end(); return }
      const params = url.searchParams
      if (req.method !== "GET" || !attempt.uri || req.headers.host !== new URL(attempt.uri).host || url.pathname !== "/novaflow/callback" || current !== attempt || attempt.claimed || [...params].length !== 3 || params.get("iss") !== config.origin || params.get("state") !== attempt.state || !/^nfdc_[\w-]{43}$/.test(params.get("code") || "")) {
        res.writeHead(400).end("授权回调无效，请返回 Magpie。")
        return
      }
      attempt.claimed = true
      let grant
      try {
        grant = await api.exchange({ code: params.get("code"), code_verifier: attempt.verifier, redirect_uri: attempt.uri }, signal)
        signal.throwIfAborted()
        if (!/^nfds_[\w-]{43}$/.test(grant.access_token) || !/^nfdr_[\w-]{43}$/.test(grant.refresh_token) || !/^nfdev_[\w-]{43}$/.test(grant.session_id)) throw new Error("Invalid grant")
        await session.acceptLogin(grant, { owner: attempt.owner, signal })
        res.end("NovaFlow 已连接。请返回 Magpie。")
      } catch {
        if (grant?.access_token) void api.revoke(grant.access_token).catch(() => {})
        if (current === attempt) failure = "授权未完成，请重新登录。"
        res.writeHead(400).end("授权未完成，请返回 Magpie 重试。")
      } finally { if (current === attempt) cancel() }
    })
    try {
      await new Promise((resolve, reject) => attempt.server.once("error", reject).listen(0, "127.0.0.1", resolve))
      signal.throwIfAborted()
      attempt.uri = `http://127.0.0.1:${attempt.server.address().port}/novaflow/callback`
      const result = await api.startLogin({ redirect_uri: attempt.uri, state: attempt.state, device_name: "Magpie", code_challenge_method: "S256", code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url") }, signal)
      signal.throwIfAborted()
      if (!/^nfda_[\w-]{43}$/.test(result.request_id) || result.authorize_url !== `${config.origin}/desktop/authorize?request=${result.request_id}`) throw new Error("平台授权地址无效")
      attempt.url = result.authorize_url
      attempt.timer = setTimeout(() => { failure = "授权已过期，请重新登录。"; cancel() }, 600_000)
      attempt.timer.unref()
      await host.openAuthorization(attempt.url).catch(() => {})
      return state()
    } catch (error) { if (current === attempt) cancel(); throw error }
  }
  return { start, state, cancel }
}
