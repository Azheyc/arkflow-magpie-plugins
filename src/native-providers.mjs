import { createHash } from "node:crypto"
import { closeSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { PRODUCTION_ORIGIN, PRODUCTION_ORIGIN_ALIASES } from "./config.mjs"
import { stableId, randomId } from "./state-store.mjs"

const CONNECTION_FIELDS = ["key", "chat", "responses", "anthropic", "gemini", "decide", "baseAPI"]
const fingerprint = value => stableId(...CONNECTION_FIELDS.map(field => value[field] || ""))
const BALANCE_FIELDS = ["balanceURL", "balancePath", "balanceMethod", "balanceToken"]
const balanceFingerprint = value => stableId(...BALANCE_FIELDS.map(field => value[field] || ""))
const RESET_KEEP_FIELDS = ["name", "off", "icon", "iconFrom", "was", "gave", "models", "noModels", "bestInFamily", "freeOnly", "pickedFrom", "delisted"]
const resetRevision = (owner, provider) => stableId("provider-reset", owner, provider)
const LEGACY_DEFAULT_ICON_HASHES = [
  "e703a72d5d2b18f4c7c4158721d0f6e228cd3c5c8bb07986aefcfd5eca4f27b2", // NovaFlow
  "9e91c6aa3321fe7e9c1e31ac1305877a6707f71ceb6c4df83f75d55a64c2e7e9", // ArkFlow 2.0.15
  "a663423df91e3f3847885b72e825789a885951b08a25158b84b3432bee8d8819", // ArkFlow 2.0.16
  "ebc3d944223f176950fda8395152dddadf5f7db2be74d837d64dc17d2e90cb90", // ArkFlow 2.0.17
]

// Magpie names imported SVG files using the first eight bytes of their hash.
function isLegacyDefaultIcon(icon) {
  if (typeof icon !== "string") return false
  if (LEGACY_DEFAULT_ICON_HASHES.some(hash => icon === `file:${hash.slice(0, 16)}.svg`)) return true
  const prefix = "data:image/svg+xml;base64,"
  if (!icon.startsWith(prefix)) return false
  const hash = createHash("sha256").update(Buffer.from(icon.slice(prefix.length), "base64")).digest("hex")
  return LEGACY_DEFAULT_ICON_HASHES.includes(hash)
}

function accountBalance(config, identity, session) {
  const access = session.internalAuth?.()?.access
  if (!access || access.startsWith("nfds_") || !["personal", "enterprise"].includes(identity.accountMode)) return null
  return {
    balanceURL: config.origin + config.apiPrefix + "/usage",
    balancePath: "¥data." + (identity.accountMode === "enterprise" ? "company" : "personal") + ".available",
    balanceMethod: "GET",
    // Magpie's native account-balance query uses an explicit Authorization
    // scheme for non-JWT tokens. It never uses this token for inference.
    balanceToken: "Bearer " + access,
  }
}
const failure = (code, message) => Object.assign(new Error(message), { code })

function readConfig(path, optional = true) {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error()
    const text = readFileSync(path, "utf8")
    const value = JSON.parse(text)
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error()
    if (value.providers !== undefined && !Array.isArray(value.providers)) throw new Error()
    return { text, value }
  } catch (error) {
    if (optional && error.code === "ENOENT") return { text: null, value: {} }
    throw failure("PLUGIN_NATIVE_CONFIG_INVALID", "Magpie 供应商配置无法安全读取，请先检查配置文件")
  }
}

function writeConfig(path, before, value) {
  const temporary = path + ".novaflow-" + randomId(8)
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    if (readConfig(path).text !== before.text) throw failure("PLUGIN_NATIVE_CONFIG_CONFLICT", "Magpie 供应商配置正在被修改，请重新同步")
    renameSync(temporary, path)
  } finally {
    try { unlinkSync(temporary) } catch (error) { if (error.code !== "ENOENT") throw error }
  }
}

export function nativeProviderId(origin, userId, keyId) {
  return "novaflow-key-" + stableId(origin, String(userId), String(keyId)).slice(0, 20)
}

function connectionFor(config, row) {
  const declared = new URL(String(row.base_url || config.origin))
  const allowed = config.origin === PRODUCTION_ORIGIN ? PRODUCTION_ORIGIN_ALIASES : [config.origin]
  if (!allowed.includes(declared.origin) || declared.username || declared.password) {
    throw failure("PLUGIN_NATIVE_ORIGIN_INVALID", "授权 Key 的地址不是当前 ArkFlow 服务地址")
  }
  const root = config.origin
  const base = { key: row.key, chat: "", responses: "", anthropic: "", gemini: "", decide: "", baseAPI: "" }
  // ArkFlow can report platform=openai for every family, including Claude.
  // Use the server's group name, never the user's editable provider or Key name.
  const group = String(row.group_name || "").normalize("NFKC").toLowerCase()
  const platform = String(row.platform || "").normalize("NFKC").toLowerCase()
  const domesticBrand = /(?:^|[^a-z0-9])(?:deepseek|qwen|tongyi|kimi|moonshot|doubao|volcengine|zhipu|chatglm|glm|baichuan|minimax|abab|hunyuan|yuanbao|stepfun|iflytek|spark|wenxin|ernie|baidu|sensechat|sensetime|pangu|huawei|siliconflow|modelscope|lingyiwanwu|01\.ai)(?:$|[^a-z0-9])/.test(group)
  const domesticChineseBrand = /国产|通义|千问|豆包|月之暗面|智谱|百川|混元|元宝|阶跃|讯飞|星火|文心|商汤|盘古|华为|硅基流动|零一万物|面壁|书生|昆仑|天工|紫东太初/.test(group)
  const domesticPlatform = /^(?:deepseek|qwen|tongyi|kimi|moonshot|doubao|volcengine|zhipu|chatglm|glm|baichuan|minimax|hunyuan|yuanbao|stepfun|iflytek|spark|wenxin|ernie|baidu|sensechat|sensetime|pangu|huawei|siliconflow|modelscope|lingyiwanwu|01\.ai)(?:$|[-_.])/.test(platform)
  if (domesticBrand || domesticChineseBrand || domesticPlatform) return { ...base, chat: root + "/v1", baseAPI: "chat" }
  const claude = /(?:^|[^a-z])claude(?![a-z])/.test(group)
  const gpt = /(?:^|[^a-z])(?:chat)?gpt(?![a-z])/.test(group)
  if (claude && !gpt) return { ...base, anthropic: root, baseAPI: "anthropic" }
  if (gpt && !claude) return { ...base, responses: root + "/v1", baseAPI: "responses" }
  const gemini = String(row.platform || "").toLowerCase() === "gemini" || /(?:^|[^a-z])gemini(?![a-z])/.test(group)
  if (gemini && !gpt && !claude) return { ...base, chat: root + "/v1", responses: root + "/v1", gemini: root + "/v1beta", baseAPI: "gemini" }
  return { ...base, chat: root + "/v1", responses: root + "/v1", baseAPI: "responses" }
}

// The ledger proves ownership by connection fingerprint, never by name alone.
// Native model caches are read only for the page and explicit initialization.
export class NativeProviderSync {
  constructor({ directory, config, host, accounts, session, store, api, icon = "" }) {
    Object.assign(this, { directory, config, host, accounts, session, store, api, icon })
    this.path = join(directory, "providers.json")
    this.lockPath = join(directory, ".novaflow-providers.lock")
    this.tail = Promise.resolve()
  }

  async lock(signal) {
    for (let i = 0; i < 100; i++) {
      signal?.throwIfAborted()
      try {
        const fd = openSync(this.lockPath, "wx", 0o600)
        writeFileSync(fd, String(process.pid))
        return () => { closeSync(fd); unlinkSync(this.lockPath) }
      } catch (error) {
        if (error.code !== "EEXIST") throw error
        try {
          const pid = Number(readFileSync(this.lockPath, "utf8"))
          if (Number.isSafeInteger(pid) && pid > 0) {
            try { process.kill(pid, 0) } catch (dead) { if (dead.code === "ESRCH") unlinkSync(this.lockPath) }
          } else if (Date.now() - lstatSync(this.lockPath).mtimeMs > 30_000) unlinkSync(this.lockPath)
        } catch (readError) { if (readError.code !== "ENOENT") throw readError }
        await delay(25, undefined, { signal })
      }
    }
    throw failure("PLUGIN_NATIVE_CONFIG_BUSY", "另一个 ArkFlow 同步正在保存供应商，请稍后重试")
  }

  reconcile(options = {}) {
    const owner = this.session.ownership()
    const pending = this.tail.catch(() => {}).then(() => {
      this.session.assertOwnership(owner)
      return this.apply(options)
    })
    this.tail = pending
    return pending
  }

  async apply({ signal, refresh = false, clear = false, foreignOnly = false, reset = null } = {}) {
    const owner = this.session.ownership()
    const release = await this.lock(signal)
    let targets, pending, migrationRequired, describeFailure
    try {
      this.session.assertOwnership(owner)
      signal?.throwIfAborted()
      const identity = this.session.projection()
      if (!clear && identity.status !== "authenticated") throw failure("PLUGIN_SESSION_CHANGED", "请先登录 ArkFlow")
      const before = readConfig(this.path)
      const ledger = this.store.read()
      if (foreignOnly && ledger.userId === String(identity.userId) && ledger.origin === this.config.origin) return this.accounts.native
      if (foreignOnly) clear = true
      const entries = ledger.entries || {}
      const ownedScope = ledger.userId === String(identity.userId) && ledger.origin === this.config.origin
      let failureEntries = entries, failureScope = ownedScope
      const desired = new Map()
      const balance = clear ? null : accountBalance(this.config, identity, this.session)
      const names = new Map()
      const previousFailures = this.accounts.native.failures || []
      const failures = reset ? previousFailures.filter(item => item.id !== reset.id) : []
      const currentProviders = new Map((before.value.providers || []).map(item => [item.id, item]))
      if (currentProviders.size !== (before.value.providers || []).length) throw failure("PLUGIN_NATIVE_CONFIG_INVALID", "Magpie 存在重复供应商标识，请先在供应商页面检查")
      describeFailure = (id, code, message, current = currentProviders.get(id), revisionSource = current) => {
        const owned = failureEntries[id], wanted = desired.get(id)
        const groupName = wanted?.groupName || owned?.groupName || current?.name || ""
        const canReset = failureScope && revisionSource && wanted && owned?.keyId === wanted.keyId
        return { id, code, message, groupName, providerName: current?.name || wanted?.name || "", ...(canReset ? { resetRevision: resetRevision(owner, revisionSource) } : {}) }
      }
      for (const row of clear ? [] : this.accounts.rows.values()) {
        const group = String(row.group_name || row.group_id || "未分组")
        names.set(group, (names.get(group) || 0) + 1)
      }
      for (const row of clear ? [] : this.accounts.rows.values()) {
        const id = nativeProviderId(this.config.origin, identity.userId, row.key_id)
        const group = String(row.group_name || row.group_id || "未分组")
        const name = group + "·ArkFlow" + (names.get(group) > 1 ? "·" + String(row.display_name || row.key_id) : "")
        try {
          desired.set(id, { id, name, ...connectionFor(this.config, row), balance, keyId: String(row.key_id), groupName: group })
        } catch (error) {
          if (!reset || reset.id === id) failures.push({ id, code: error.code, message: error.message, groupName: group, providerName: name })
        }
      }
      if (reset) {
        const current = currentProviders.get(reset.id), wanted = desired.get(reset.id), owned = entries[reset.id]
        if (!ownedScope || !current || !wanted || owned?.keyId !== wanted.keyId || reset.revision !== resetRevision(owner, current)
          || !previousFailures.some(item => item.id === reset.id && item.resetRevision === reset.revision)) {
          throw failure("PLUGIN_NATIVE_RESET_STALE", "分组配置或授权已变化，请重新同步后再确认重置")
        }
      }
      const nextEntries = {}, providers = [], queue = [], iconQueue = []
      const remaining = new Map(desired)
      let changed = false
      for (const current of before.value.providers || []) {
        const owned = entries[current.id], wanted = desired.get(current.id)
        if (reset && current.id !== reset.id) {
          providers.push(current)
          if (owned) nextEntries[current.id] = owned
          continue
        }
        if (!owned) {
          providers.push(current)
          if (wanted) {
            failures.push(describeFailure(current.id, "PLUGIN_NATIVE_ID_CONFLICT", "供应商标识与本机配置冲突，请在 Magpie 中确认"))
            remaining.delete(current.id)
          }
          continue
        }
        if (!reset && !(owned.fingerprints || []).includes(fingerprint(current))) {
          let kept = current
          if (!wanted && current.balanceToken && (owned.balanceTokenFingerprints || []).includes(stableId(current.balanceToken))) {
            kept = { ...current }
            // A manually changed model connection stays, but signing out must
            // still forget the account credential we put beside it.
            if ((owned.balanceFingerprints || []).includes(balanceFingerprint(current))) {
              for (const field of BALANCE_FIELDS) delete kept[field]
            } else delete kept.balanceToken
            changed = true
          }
          providers.push(kept)
          nextEntries[current.id] = owned
          failures.push(describeFailure(current.id, "PLUGIN_NATIVE_OWNERSHIP_CONFLICT", "供应商连接已被手动修改"))
          remaining.delete(current.id)
          continue
        }
        if (!wanted) { changed = true; continue }
        remaining.delete(current.id)
        const { keyId, groupName, balance, ...connection } = wanted
        // Magpie omits empty protocol fields when saving an icon. Keep absent
        // empty fields absent so the next poll does not rewrite the config.
        const updates = Object.fromEntries(Object.entries(connection).filter(([field, value]) => value !== "" || Object.hasOwn(current, field)))
        const next = reset
          ? { ...connection, ...(balance || {}), website: this.config.origin + "/#" + current.id,
            ...Object.fromEntries(RESET_KEEP_FIELDS.filter(field => Object.hasOwn(current, field)).map(field => [field, current[field]])) }
          : { ...current, ...updates, name: current.name === owned.name ? wanted.name : current.name }
        if (!balance && owned.balanceFingerprints?.includes(balanceFingerprint(current))) {
          for (const field of BALANCE_FIELDS) delete next[field]
        }
        // Add or update only untouched balance settings. Custom balance queries
        // must never receive a newly synchronized connection credential.
        const managesBalance = !reset && balance && (!BALANCE_FIELDS.some(field => current[field])
          || (owned.balanceFingerprints || []).includes(balanceFingerprint(current)))
        if (managesBalance) Object.assign(next, balance)
        // User choices, aliases, disabled state, routing and extra settings stay native.
        providers.push(next)
        const newFingerprint = fingerprint(next)
        const connectionChanged = fingerprint(current) !== newFingerprint
        const needsIcon = !!this.icon && (isLegacyDefaultIcon(current.icon)
          || !owned.iconInitialized && (!current.icon || current.icon === "generic" || current.icon === this.icon))
        nextEntries[current.id] = {
          ...owned, keyId, groupName, name: wanted.name,
          fingerprints: reset ? [newFingerprint] : [...new Set([fingerprint(current), newFingerprint])],
          pendingRefresh: owned.pendingRefresh || connectionChanged,
          iconInitialized: owned.iconInitialized || !needsIcon,
          ...(reset ? { emptyCatalogAt: 0, balanceFingerprints: balance ? [balanceFingerprint(balance)] : [], balanceTokenFingerprints: balance ? [stableId(balance.balanceToken)] : [] } : {}),
          ...(managesBalance ? {
            balanceFingerprints: [...new Set([balanceFingerprint(current), balanceFingerprint(next)])],
            balanceTokenFingerprints: [...new Set([stableId(current.balanceToken || ""), stableId(next.balanceToken)])],
          } : {}),
        }
        if (needsIcon) iconQueue.push(current.id)
        if (JSON.stringify(current) !== JSON.stringify(next)) changed = true
        const emptyCheckDue = owned.emptyCatalogAt && Date.now() - owned.emptyCatalogAt >= this.config.retryMaxMs
        if (!current.off && (reset || refresh || emptyCheckDue || nextEntries[current.id].pendingRefresh || owned.catalogMetadataVersion !== 1)) queue.push(current.id)
      }
      for (const [id, wanted] of reset ? [] : remaining) {
        const { keyId, groupName, balance, ...connection } = wanted
        // A stable website fragment keeps Magpie's automatic duplicate-provider
        // folding from combining different group Keys with numbered names.
        providers.push({ ...connection, ...(balance || {}), website: this.config.origin + "/#" + id })
        nextEntries[id] = { keyId, groupName, name: wanted.name, fingerprints: [fingerprint(connection)], pendingRefresh: true, iconInitialized: !this.icon, ...(balance ? { balanceFingerprints: [balanceFingerprint(balance)], balanceTokenFingerprints: [stableId(balance.balanceToken)] } : {}) }
        queue.push(id)
        if (this.icon) iconQueue.push(id)
        changed = true
      }
      // Record ownership before installing a connection, so a crash cannot orphan a Key.
      const recoveryEntries = { ...entries }
      for (const [id, entry] of Object.entries(nextEntries)) {
        recoveryEntries[id] = { ...entry, fingerprints: [...new Set([...(entries[id]?.fingerprints || []), ...entry.fingerprints])] }
      }
      const scope = { userId: String(identity.userId || ""), origin: this.config.origin }
      this.store.write({ ...ledger, ...scope, entries: recoveryEntries })
      this.session.assertOwnership(owner)
      if (changed) writeConfig(this.path, before, { ...before.value, providers })
      migrationRequired = ledger.migrationRequired || this.accounts.native.migrationRequired
      this.store.write({ ...ledger, ...scope, entries: nextEntries, migrationRequired })
      failureEntries = nextEntries
      failureScope = !clear
      pending = { failures, migrationRequired, providers: [] }
      const previousProviders = new Map(this.accounts.native.providers.map(provider => [provider.id, provider]))
      // Keep still-authorized counts visible while Magpie refreshes groups in sequence.
      const retained = [...previousProviders.values()].filter(item => desired.has(item.id) && nextEntries[item.id]?.keyId === item.keyId)
      this.accounts.setNativeState({ ...pending, providers: retained })
      targets = { entries: nextEntries, providers, queue, iconQueue, previousProviders }
    } finally { release() }

    const describeHostFailure = (id, code, message) => {
      let current = null
      try { current = readConfig(this.path).value.providers?.find(item => item.id === id) || null } catch {}
      return describeFailure(id, code, message, current || targets.providers.find(item => item.id === id), current)
    }

    for (const id of targets.iconQueue) {
      this.session.assertOwnership(owner)
      signal?.throwIfAborted()
      try {
        // Recheck after saving connections: another process may have removed
        // the provider or the user may have chosen a different icon meanwhile.
        const current = readConfig(this.path).value.providers?.find(item => item.id === id)
        const entry = this.store.read().entries?.[id]
        if (!current || !entry?.fingerprints?.includes(fingerprint(current))) continue
        if (!current.icon || current.icon === "generic" || current.icon === this.icon || isLegacyDefaultIcon(current.icon)) {
          await this.host.syncProviderIcon(id, signal)
        }
        this.session.assertOwnership(owner)
        const unlock = await this.lock(signal)
        try {
          this.session.assertOwnership(owner)
          const ledger = this.store.read()
          if (ledger.entries?.[id]) {
            ledger.entries[id].iconInitialized = true
            this.store.write(ledger)
          }
        } finally { unlock() }
      } catch (error) {
        this.session.assertOwnership(owner)
        signal?.throwIfAborted()
        pending.failures.push(describeHostFailure(id, "PLUGIN_NATIVE_ICON_FAILED", "供应商图标同步未完成"))
      }
    }

    for (const id of targets.queue) {
      this.session.assertOwnership(owner)
      signal?.throwIfAborted()
      const provider = targets.providers.find(item => item.id === id)
      let refreshed = false, emptyCatalogAt = 0
      try {
        try {
          await this.host.refreshProvider(id, signal)
        } catch (error) {
          this.session.assertOwnership(owner)
          signal?.throwIfAborted()
          const emptyListURL = error.listURL === this.config.origin + "/v1/models"
            || (!!provider.gemini && error.listURL === provider.gemini + "/models")
          if (error.code !== "PLUGIN_NATIVE_EMPTY_LIST" || !emptyListURL
            || !await this.api.confirmEmptyModelList(provider.key, signal)) throw error
          emptyCatalogAt = Date.now()
        }
        refreshed = true
      } catch {
        this.session.assertOwnership(owner)
        signal?.throwIfAborted()
        pending.failures.push(describeHostFailure(id, "PLUGIN_NATIVE_REFRESH_FAILED", "模型获取未完成，请重试同步"))
      }
      const unlock = await this.lock(signal)
      try {
        this.session.assertOwnership(owner)
        const ledger = this.store.read(), entry = ledger.entries?.[id]
        if (entry && entry.fingerprints.includes(fingerprint(provider))) {
          entry.pendingRefresh = !refreshed
          if (refreshed) {
            entry.catalogMetadataVersion = 1
            entry.emptyCatalogAt = emptyCatalogAt
            targets.entries[id].emptyCatalogAt = emptyCatalogAt
          }
          this.store.write(ledger)
        }
      } finally { unlock() }
    }
    this.session.assertOwnership(owner)
    for (const [id, entry] of Object.entries(targets.entries)) {
      if (!desiredForCurrent(entry, this.accounts, clear)) continue
      if (reset && reset.id !== id) {
        const previous = targets.previousProviders.get(id)
        if (previous) pending.providers.push(previous)
        continue
      }
      try {
        const catalog = entry.emptyCatalogAt ? { models: [] } : await this.host.readProviderCatalog(id)
        this.session.assertOwnership(owner)
        const provider = targets.providers.find(item => item.id === id)
        pending.providers.push({ id, keyId: entry.keyId, groupName: entry.groupName, name: provider?.name || entry.name, off: provider?.off === true, modelCount: catalog.models.length, models: catalog.models, ...(entry.emptyCatalogAt ? { emptyCatalog: true } : {}) })
      } catch {
        pending.failures.push(describeHostFailure(id, "PLUGIN_NATIVE_CATALOG_UNAVAILABLE", "暂时无法读取模型列表，请重试同步"))
      }
    }
    this.session.assertOwnership(owner)
    const representative = pending.providers.find(item => !item.off && targets.providers.some(provider => provider.id === item.id
      && provider.balanceURL === this.config.origin + this.config.apiPrefix + "/usage"))
    if (!reset && representative) {
      try { this.migrateTraySelection(representative.id) }
      catch { pending.failures.push({ code: "PLUGIN_TRAY_MIGRATION_FAILED", message: "菜单栏额度选项更新未完成，请在 Magpie 设置中重新选择 ArkFlow 分组" }) }
    }
    this.accounts.setNativeState(pending)
    return reset ? { ...pending, resetApplied: true } : pending
  }

  migrateTraySelection(id) {
    const path = join(this.directory, "settings.json")
    const before = readConfig(path)
    const selected = Array.isArray(before.value.trayUsages) ? before.value.trayUsages
      : typeof before.value.trayUsage === "string" && before.value.trayUsage ? [before.value.trayUsage] : []
    const legacy = value => typeof value === "string" && (value === "novaflow" || value.startsWith("novaflow|"))
    if (!selected.some(legacy)) return
    const trayUsages = [...new Set(selected.map(value => legacy(value) ? id : value))]
    writeConfig(path, before, { ...before.value, trayUsages, trayUsage: trayUsages[0] || "" })
  }

  async retireLegacyEntry() {
    const release = await this.lock()
    try {
      const before = readConfig(this.path)
      const providers = (before.value.providers || []).filter(item => item.id !== "novaflow"
        || CONNECTION_FIELDS.some(field => item[field]) || item.keys?.length)
      if (providers.length !== (before.value.providers || []).length) {
        writeConfig(this.path, before, { ...before.value, providers })
        return true
      }
      return false
    } finally { release() }
  }

  clear() { return this.reconcile({ clear: true }) }
  clearForeign() { return this.reconcile({ foreignOnly: true }) }
}

function desiredForCurrent(entry, accounts, clear) {
  return !clear && accounts.rows.has(entry.keyId)
}
