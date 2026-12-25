import { readFile, lstat, writeFile, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { SETUP_AGENTS } from "./host-adapter.mjs"
import { randomId } from "./state-store.mjs"

async function readObject(path, optional = false) {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("初始化配置文件必须是普通文件")
    const text = await readFile(path, "utf8")
    let value
    try { value = JSON.parse(text) } catch { throw new Error("Magpie 配置格式不正确，请修复后重试") }
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("初始化配置文件格式不正确")
    return { text, value, links: info.nlink }
  } catch (error) {
    if (optional && error.code === "ENOENT") return { text: null, value: {} }
    throw error
  }
}

const DEFAULT_IMAGE_MODEL = "gpt-image-2.6"
const UPDATE_SETTINGS = { updateChannel: "daily", noAutoDownload: false, autoRestart: true, noAutoUpdate: false }
const CODEX_MEMORY_MODEL = "gpt-6.1-terra"
const CONTEXT_CAP = 300_000
// The only agents in SETUP_AGENTS with a native Long conversations window.
const COMPACTION_AGENTS = ["codex", "claude"]

export class ManualInitialization {
  constructor({ host, accounts, markerStore, backupStore, directory }) {
    Object.assign(this, { host, accounts, markerStore, backupStore, directory })
    this.pending = null
  }
  status() {
    const marker = this.markerStore.read()
    const fields = { ...marker.fields }
    delete fields.updateChannel
    delete fields.agentModelNames
    const needsImageCheck = fields.imageGen?.status === "success" && fields.imageGen.hostValidated !== true
    const complete = fields.mcp?.status === "success" && ["success", "skipped"].includes(fields.imageGen?.status) && !needsImageCheck
      && Object.values(fields).every(item => ["success", "skipped"].includes(item.status))
    return {
      status: marker.status === "running" ? this.pending ? "running" : "partial_failure"
        : complete ? "complete" : needsImageCheck ? "partial_failure" : marker.status === "wait_config" || !marker.status ? "pending" : marker.status,
      fields: Object.keys(fields).filter(key => fields[key].status === "success" && !(key === "imageGen" && needsImageCheck)),
      failures: Object.entries(fields).filter(([key, item]) => !["success", "skipped"].includes(item.status) || (key === "imageGen" && needsImageCheck)).map(([key]) => key),
      results: Object.entries(fields).map(([id, item]) => ({ id, status: id === "imageGen" && needsImageCheck ? "pending" : item.status, message: id === "imageGen" && needsImageCheck ? "生图模型将在下次登录时重新确认" : item.message || "" })),
      updatedAt: marker.updatedAt || "",
      currentTask: this.pending ? marker.currentTask || "" : "",
      manual: marker.automatic !== true,
    }
  }
  run(options = {}) {
    if (!this.pending) this.pending = this.apply(options).finally(() => { this.pending = null })
    return this.pending
  }
  async saveSettings(patch, assertCurrent) {
    const path = join(this.directory, "settings.json")
    const before = await readObject(path, true)
    if (before.links > 1) throw new Error("设置文件使用了硬链接，请在 Magpie 设置中手动配置")
    const fields = Object.entries(patch)
    const backup = this.backupStore.read()
    const original = fields.filter(([field]) => !Object.hasOwn(backup, field))
    if (original.length) {
      for (const [field] of original) backup[field] = { present: Object.hasOwn(before.value, field), value: before.value[field] ?? null }
      this.backupStore.write(backup)
    }
    if (fields.every(([field, value]) => before.value[field] === value)) return
    const temporary = path + ".novaflow-" + randomId(8)
    try {
      await writeFile(temporary, JSON.stringify({ ...before.value, ...patch }, null, 2) + "\n", { mode: 0o600, flag: "wx" })
      // Never merge from an old settings snapshot over a concurrent user edit.
      const current = await readObject(path, true)
      if (current.text !== before.text) throw new Error("Magpie 设置正在被修改，请重试初始化")
      assertCurrent()
      await rename(temporary, path)
      const saved = (await readObject(path)).value
      if (fields.some(([field, value]) => saved[field] !== value)) throw new Error("设置保存后校验失败，请重试")
    } finally { await rm(temporary, { force: true }) }
  }
  async imageMCP(assertCurrent) {
    if (!this.host.available) throw new Error("暂时无法连接 Magpie，请重新打开插件页面后重试")
    const applied = (await readObject(join(this.directory, "applied.json"), true)).value
    const disconnected = await this.disconnectedAgents()
    const detected = new Set((await this.host.detectedAgents()).map(agent => agent.name))
    const agents = []
    for (const { id, name, providerOnly } of SETUP_AGENTS) {
      if (!detected.has(name) || disconnected[id + ".disconnected"] === "1") continue
      const field = providerOnly ? "provider" : "model"
      const expected = applied[id]?.fields?.[field]
      if (providerOnly ? expected !== "magpie" : typeof expected !== "string" || !expected || /\s/.test(expected)) continue
      const current = await this.host.run([id, field], { env: { NO_COLOR: "1" } })
      const output = current.stdout.replace(/\x1b\[[0-9;]*m/g, "").trim()
      if (output.endsWith(` ${field} ${expected}`)) agents.push(id)
    }
    const path = join(this.directory, "library.json")
    const library = (await readObject(path, true)).value
    const existing = (library.mcp || []).find(item => item.name === "magpie-image")
    if (existing && (existing.transport !== "stdio" || JSON.stringify(existing.args) !== JSON.stringify(["mcp", "image"]) || existing.command !== this.host.magpiePath)) {
      throw new Error("资料库已有不同的 magpie-image 配置，请先在 Magpie 中核对")
    }
    const backups = this.backupStore.read()
    if (!Object.hasOwn(backups, "mcp")) this.backupStore.write({ ...backups, mcp: existing || null })
    // The CLI replaces the complete list. Never drop earlier user assignments.
    const targets = [...new Set([...(existing?.agents || []), ...agents])].sort()
    assertCurrent()
    if (!existing) {
      await this.host.run(["library", "mcp", "add", "magpie-image", this.host.magpiePath, "mcp", "image", "agents=" + (targets.join(",") || "none")], { timeout: 60_000 })
    } else if (targets.some(id => !existing.agents?.includes(id))) {
      if (targets.some(id => typeof id !== "string" || !/^[a-z0-9][a-z0-9_.-]*(?:@wsl:[^,\s]+)?$/.test(id))) {
        throw new Error("请在 Magpie 资料库中确认 magpie-image 的现有 Agent 关联")
      }
      await this.host.run(["library", "mcp", "agents", "magpie-image", targets.join(",")], { timeout: 60_000 })
    }
    let afterData = (await readObject(path)).value
    const linked = id => afterData.applied?.[id]?.mcp?.includes("magpie-image") || (afterData.MCPHub === true && afterData.applied?.[id]?.mcp?.includes("magpie"))
    if (agents.some(id => !linked(id))) {
      assertCurrent()
      await this.host.run(["library", "sync"], { timeout: 60_000 })
      afterData = (await readObject(path)).value
    }
    const after = afterData.mcp?.find(item => item.name === "magpie-image")
    if (!after || after.command !== this.host.magpiePath || JSON.stringify(after.args) !== JSON.stringify(["mcp", "image"]) || !targets.every(id => after.agents?.includes(id)) || agents.some(id => !linked(id))) throw new Error("MCP 安装或 Agent 关联尚未确认，请重试")
    return agents.length ? `已安装并关联 ${agents.length} 个已接管 Agent` : "已安装，当前没有已接管的 Agent"
  }
  async options() {
    const settings = (await readObject(join(this.directory, "settings.json"), true)).value
    const providers = (await readObject(join(this.directory, "providers.json"), true)).value.providers || []
    const managed = new Map((this.accounts.projection().native?.providers || []).filter(item => !item.off).map(item => [item.id, item]))
    const current = typeof settings.imageGen === "string" ? settings.imageGen : ""
    const images = [], videos = [], preferred = []
    let catalogUnavailable = false
    for (const provider of providers) {
      if (provider.off || typeof provider.id !== "string") continue
      const owned = managed.get(provider.id)
      if (owned?.emptyCatalog) continue
      if (!owned && !current.startsWith(provider.id + "/")) continue
      let catalog
      try { catalog = await this.host.readProviderCatalog(provider.id, { includeUnmanaged: !owned }) }
      catch { catalogUnavailable = true; continue }
      for (const model of catalog.models) {
        const ref = provider.id + "/" + model.id
        if (!owned && ref !== current) continue
        const entry = { reference: ref, name: model.name || model.id, group: owned?.groupName || provider.name || provider.id }
        const kind = settings.modelKinds?.[ref]
        const automatic = !kind || kind === "auto"
        if (kind === "image" || (automatic && model.draws === true && model.films !== true)) {
          images.push(entry)
          if (model.id === DEFAULT_IMAGE_MODEL) preferred.push(ref)
        }
        if (owned && (kind === "video" || (automatic && model.films === true))) videos.push(entry)
      }
    }
    const currentAvailable = images.some(item => item.reference === current)
    return {
      imageModels: images,
      catalogUnavailable,
      selectedImageModel: preferred.includes(current) ? current : preferred[0] || (currentAvailable ? current : images.length === 1 ? images[0].reference : ""),
      currentImageModelMissing: !!current && !currentAvailable,
      videoModelsAvailable: videos.length,
      videoConfigured: !!settings.videoGen,
    }
  }

  async imageReference(imageModel = "", automatic = false) {
    const options = await this.options()
    const reference = imageModel || options.selectedImageModel
    if (reference && options.imageModels.some(item => item.reference === reference)) return reference
    if (automatic && !options.catalogUnavailable) return ""
    if (options.imageModels.length > 1) throw new Error("请选择要使用的生图模型，再确认初始化")
    throw new Error("尚未获取到可用生图模型，请先点击立即同步或在 Magpie 供应商页面获取模型")
  }

  async disconnectedAgents() {
    return (await readObject(join(this.directory, "stash.json"), true)).value
  }

  async configureAgentModels({ repairOnly = false, assertCurrent }) {
    const providers = this.accounts.projection().native?.providers || []
    if (!providers.length) return 0
    const disconnected = await this.disconnectedAgents()
    return this.host.configureAgentModels(providers, { repairOnly, disconnected, assertCurrent })
  }

  async initializeAgentContext(assertCurrent) {
    const settingsPath = join(this.directory, "settings.json")
    const defaultWindow = (settings, id) => settings.agentCompacts?.[id]?.full === true && settings.agentCompacts[id].default === true
    const settings = (await readObject(settingsPath, true)).value
    const pending = COMPACTION_AGENTS.filter(id => !defaultWindow(settings, id))
    if (settings.contextCap !== CONTEXT_CAP || pending.length) {
      const run = async (...args) => {
        assertCurrent()
        try { return await this.host.run(["model", ...args], { env: { NO_COLOR: "1" }, timeout: 30_000 }) }
        catch {
          assertCurrent()
          throw new Error("无法应用最长上下文或长对话压缩设置，请在 Magpie 中检查后重试")
        }
      }
      const { stdout } = await run("--help")
      if (!stdout.includes("magpie model context-cap ") || !stdout.includes("magpie model compact <agent> [every|off|window|")) {
        return { skipped: "当前 Magpie 版本不支持自动设置最长上下文和默认窗口" }
      }
      // The native setters also regenerate the catalogs used by connected Agents.
      if (settings.contextCap !== CONTEXT_CAP) await run("context-cap", String(CONTEXT_CAP))
      for (const id of pending) await run("compact", id, "window")
      const saved = (await readObject(settingsPath)).value
      if (saved.contextCap !== CONTEXT_CAP || COMPACTION_AGENTS.some(id => !defaultWindow(saved, id))) {
        throw new Error("Magpie 未保存最长上下文或长对话压缩设置，请重试")
      }
    }
    return "最长上下文设为 300K，Codex 和 Claude Code 使用默认窗口"
  }

  async initializeCodexMemory(assertCurrent) {
    const disconnected = await this.disconnectedAgents()
    const applied = (await readObject(join(this.directory, "applied.json"), true)).value
    const selected = applied.codex?.fields?.model
    const inactive = { skipped: "Codex 未接入 Magpie，保留原有设置" }
    if (disconnected["codex.disconnected"] === "1" || !selected || selected === "default") return inactive
    if (!(await this.host.detectedAgents()).some(agent => agent.name === "Codex")) return inactive

    const cli = async (...args) => {
      assertCurrent()
      try {
        const { stdout } = await this.host.run(args, { env: { NO_COLOR: "1" }, timeout: 30_000 })
        return stdout.replace(/\x1b\[[0-9;]*m/g, "")
      } catch {
        assertCurrent()
        throw new Error("无法应用 Codex 后台压缩或记忆模型，请在 Magpie 中检查 Codex 接入状态后重试")
      }
    }
    // An unknown two-word query can be interpreted as a new primary model on old hosts.
    const fields = /^fields:\s*(.+)$/m.exec(await cli("codex", "--help"))?.[1].split(/,\s*/) || []
    if (!fields.includes("memories")) return { skipped: "当前 Magpie 版本尚不支持选择 Codex 记忆模型" }
    const readModel = async () => /^Codex model (?:magpie\/)?(\S+)\s*$/m.exec(await cli("codex", "model"))?.[1]
    const current = await readModel()
    if (!current || current !== selected.replace(/^magpie\//, "")) return inactive
    const visible = new Set((await cli("models", "codex")).split(/\r?\n/).map(line => /^ {2}(?:magpie\/)?(\S+)/.exec(line)?.[1]))
    if (!visible.has(current) && !visible.has(current.replace(/\[1m\]$/, ""))) return inactive

    const native = this.accounts.projection().native
    const candidates = (native?.providers || []).filter(provider =>
      /^novaflow-key-[a-f0-9]{20}$/.test(provider.id) && !provider.off && !provider.emptyCatalog
      && !native.failures?.some(item => item.id === provider.id)
      && provider.models?.some(model => model.id === CODEX_MEMORY_MODEL && !model.draws && !model.films)
      && visible.has(provider.id + "/" + CODEX_MEMORY_MODEL))
    const provider = candidates.find(item => current.startsWith(item.id + "/"))
      || candidates.find(item => /稳定|\bstable\b/i.test(item.groupName || "")) || candidates[0]

    // Magpie only propagates its async_compaction setting when wiring Codex.
    // Reapply the same visible model, letting Magpie handle old Codex versions and user overrides.
    const checkModel = async () => {
      if (await readModel() !== current || (await this.disconnectedAgents())["codex.disconnected"] === "1") {
        throw new Error("Codex 接入状态或模型已变化，请重试初始化")
      }
    }
    assertCurrent()
    await this.saveSettings({ codexAsyncCompact: true }, assertCurrent)
    await checkModel()
    await cli("codex", "model", "magpie/" + current)
    await checkModel()
    if (!provider) return { skipped: "已开启后台压缩，未找到可用的 gpt-6.1-terra，保留原有记忆模型" }
    const reference = provider.id + "/" + CODEX_MEMORY_MODEL
    await cli("codex", "memories", "magpie/" + reference)
    if ((await cli("codex", "memories")).trim() !== "Codex memories " + reference) {
      throw new Error("Magpie 未能保存 Codex 记忆整理模型，请重试")
    }
    return "已开启 Codex 后台压缩，记忆整理模型设为 " + CODEX_MEMORY_MODEL
  }

  async apply({ imageModel = "", automatic = false, assertCurrent = () => {} } = {}) {
    const marker = this.markerStore.read()
    marker.fields = {}
    marker.automatic = automatic
    const tasks = [
      ["mcp", () => this.imageMCP(assertCurrent)],
      ["imageGen", async () => {
        const reference = await this.imageReference(imageModel, automatic)
        if (!reference) return ""
        assertCurrent()
        await this.saveSettings({ imageGen: reference }, assertCurrent)
        return "已选择 " + reference.slice(reference.indexOf("/") + 1)
      }],
    ]
    if (automatic) {
      tasks.unshift(["agentContext", () => this.initializeAgentContext(assertCurrent)], ["agentModels", async () => {
        const count = await this.configureAgentModels({ assertCurrent })
        return count ? `已为 ${count} 个 Agent 设置 ArkFlow 模型` : "暂无需要自动设置模型的 Agent"
      }])
      tasks.push(
        ["codexMemory", () => this.initializeCodexMemory(assertCurrent)],
        ["agentEffort", async () => {
          const count = await this.host.setNewSessionEffortHigh(assertCurrent, await this.disconnectedAgents())
          return count ? `已将 ${count} 个 Agent 的新会话默认思考强度设为高` : "暂无支持高思考强度的 Agent"
        }],
        ["automaticRoutingGroups", async () => {
          await this.host.disableAutomaticRoutingGroups(assertCurrent)
          return "已关闭自动创建路由组"
        }],
        ["autostart", async () => {
          await this.host.enableAutostart(assertCurrent)
          return "已开启 Magpie 开机自启"
        }],
        ["hostUpdates", async () => {
          await this.saveSettings(UPDATE_SETTINGS, assertCurrent)
          return "已选择每日版并开启自动更新、下载和重启"
        }],
      )
    }
    marker.status = "running"
    for (const [id, task] of tasks) {
      assertCurrent()
      marker.currentTask = id
      this.markerStore.write(marker)
      try {
        const message = await task()
        if (message && typeof message === "object" && typeof message.skipped === "string") {
          marker.fields[id] = { status: "skipped", message: message.skipped }
        } else {
          marker.fields[id] = message ? { status: "success", message, ...(id === "imageGen" ? { hostValidated: true } : {}) }
            : { status: "skipped", message: "暂无可自动选择的生图模型，可在 Magpie 设置中选择。" }
        }
      }
      catch (error) { marker.fields[id] = { status: "failed", message: error.message } }
      assertCurrent()
      marker.updatedAt = new Date().toISOString()
      this.markerStore.write(marker)
    }
    delete marker.currentTask
    marker.status = tasks.some(([id]) => marker.fields[id]?.status === "failed") ? "partial_failure" : "complete"
    this.markerStore.write(marker)
    return this.status()
  }
}
