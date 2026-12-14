import { execFile } from "node:child_process"
import { access, chmod, constants as fsConstants, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { PRODUCTION_ORIGIN } from "./config.mjs"
import { skillDescription } from "./skill-metadata.mjs"
import { manifestFor, hashSkillManifest } from "./skill-packages.mjs"

const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/
const LIBRARY_SKILL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/
const AGENT_RE = /^[a-z0-9][a-z0-9_.-]{0,79}$/
// Use the actual CLI field for each stock agent. An unknown two-word CLI
// query can be interpreted as a write to the agent's first field.
export const SETUP_AGENTS = [
  { id: "codex", name: "Codex" },
  { id: "claude", name: "Claude Code" },
  { id: "dsh", name: "DeepSeek Harness" },
  { id: "claude-desktop", name: "Claude Desktop", providerOnly: true },
  { id: "workbuddy", name: "WorkBuddy", providerOnly: true },
]
const MODEL_AGENTS = SETUP_AGENTS.filter(agent => !agent.providerOnly)
const NOVAFLOW_MODEL = /^novaflow-key-[a-f0-9]{20}\/\S+$/
const GPT_SOL = /^gpt-\d+(?:\.\d+)*-sol(?:$|[-_])/i
const MODEL_ORDER = new Intl.Collator("en", { numeric: true, sensitivity: "base" })
const AGENT_CLI = { env: { NO_COLOR: "1" }, timeout: 30_000 }

function catalogModelRef(value) {
  return value.replace(/^magpie\//, "")
}

function oldNovaFlowModel(ref) {
  const direct = /^(?:novaflow-key-[a-f0-9]{20}|novaflow)\/([^\s,]+)$/.exec(ref)
  if (direct) return direct[1]
  const legacy = /^nf:[^:\s]+:([A-Za-z0-9_-]+)$/.exec(ref)
  return legacy ? Buffer.from(legacy[1], "base64url").toString() : ""
}

function detectedAgentRows(listing) {
  return [...listing.matchAll(/^ {2,}(\S[^\r\n]*?) {2,}(\S[^\r\n]*)/gm)].map(([, label, summary]) => ({
    name: label.replace(/ hidden$/, ""), summary,
  })).filter(({ summary }) => !/^(?:CLI not found|magpie added|magpie .+ add|not detected)\b/.test(summary))
}

function runChild(exec, command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    exec(command, args, {
      encoding: "utf8",
      maxBuffer: 4 << 20,
      timeout: options.timeout ?? 15_000,
      env: options.env ?? process.env,
      signal: options.signal,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = String(stdout ?? "")
        error.stderr = String(stderr ?? "")
        reject(error)
        return
      }
      resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") })
    })
  })
}

function isInside(root, candidate) {
  const relation = relative(resolve(root), resolve(candidate))
  return relation === "" || (!!relation && !relation.startsWith("..") && !relation.includes(sep + ".."))
}

function parseLibraryView(text) {
  const lines = String(text ?? "").split(/\r?\n/)
  const skills = []
  let insideSkills = false
  let libraryDir = ""
  for (const line of lines) {
    const kept = /^\s*kept in\s+(.+?)\s*$/.exec(line)
    if (kept) {
      // Magpie appends its help hint after the real path, for example:
      //   kept in /Users/example/.config/magpie/library · magpie library help
      // Keep only the directory before treating this as a filesystem path.
      libraryDir = kept[1].split(/\s+·\s+/, 1)[0].trim()
      insideSkills = false
      continue
    }
    if (/^Skills\s*$/.test(line)) {
      insideSkills = true
      continue
    }
    if (/^(?:MCP servers|Instructions|RTK)\b/.test(line)) insideSkills = false
    if (!insideSkills) continue
    const match = /^\s{2,}([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\s*(?:→|->)\s*(.+))?$/.exec(line)
    if (!match) continue
    const agents = match[2] && match[2].trim() !== "no agent"
      ? match[2].split(/[,，]\s*/).map((item) => item.trim()).filter(Boolean)
      : []
    skills.push({ name: match[1], agents })
  }
  return { skills, libraryDir }
}

function normalizeAgentList(value) {
  if (value === "all") return "all"
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const agent = String(item ?? "").trim()
    if (agent && !AGENT_RE.test(agent)) throw new Error("Invalid Magpie agent identifier")
    if (agent && !out.includes(agent)) out.push(agent)
  }
  return out.slice(0, 32)
}

export class MagpieHostAdapter {
  constructor({
    magpiePath = "",
    execImpl = execFile,
    env = process.env,
    platform = process.platform,
    directory = "",
    sharedSkillsDir,
    home = homedir(),
    now = () => new Date(),
  } = {}) {
    this.magpiePath = magpiePath
    this.execImpl = execImpl
    this.env = env
    this.platform = platform
    this.directory = directory
    this.home = home
    this.sharedSkillsDir = sharedSkillsDir || join(home, ".agents", "skills")
    this.now = now
    this.available = false
    this.version = ""
    this.lastError = ""
  }

  static async detect({ platform = process.platform, env = process.env, paths = [], directory = "" } = {}) {
    // Even `magpie --version` loads provider plugins. Discover files only;
    // executing Magpie here would recursively initialize this plugin.
    const configured = [
      env.MAGPIE_CLI_PATH,
      env.MAGPIE_BIN,
      ...paths,
      platform === "darwin" ? "/Applications/magpie.app/Contents/MacOS/magpie" : "",
      platform === "win32" ? join(env.LOCALAPPDATA ?? "", "Programs", "magpie", "magpie.exe") : "",
    ].filter(Boolean)
    const searchPaths = String(env.PATH || "").split(platform === "win32" ? ";" : delimiter).filter(Boolean)
    const executable = platform === "win32" ? "magpie.exe" : "magpie"
    const candidates = configured.flatMap((candidate) => isAbsolute(candidate)
      ? [candidate]
      : searchPaths.map((path) => join(path, candidate)))
    candidates.push(...searchPaths.map((path) => join(path, executable)))
    for (const candidate of new Set(candidates)) {
      try {
        await access(candidate, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK)
        if (!(await stat(candidate)).isFile()) continue
        let version = ""
        if (platform === "darwin") {
          // Magpie's app bundle ships an XML plist. Unsupported metadata
          // formats leave the version unknown, never trigger a CLI fallback.
          const plist = await readFile(join(dirname(candidate), "..", "Info.plist"), "utf8").catch(() => "")
          version = /<key>CFBundleShortVersionString<\/key>\s*<string>(\d+\.\d+\.\d+)<\/string>/.exec(plist)?.[1] || ""
        }
        if (!version && directory) {
          const saved = await readFile(join(directory, "last-version"), "utf8").catch(() => "")
          version = /^(?:magpie\s+)?(\d+\.\d+\.\d+)\s*$/.exec(saved)?.[1] || ""
        }
        return { magpiePath: candidate, version }
      } catch {}
    }
    return { magpiePath: "", version: "" }
  }

  async run(args, options = {}) {
    if (this.env.NOVAFLOW_PLUGIN_CLI_CHILD === "1") throw new Error("Nested ArkFlow CLI calls are disabled")
    if (!this.magpiePath) throw new Error("Magpie CLI is unavailable")
    return runChild(this.execImpl, this.magpiePath, args, {
      ...options,
      // Magpie loads providers for Library commands too. The entry point
      // returns no hooks in this child, so no service or sync can start.
      env: { ...this.env, ...options.env, NOVAFLOW_PLUGIN_CLI_CHILD: "1" },
    })
  }

  async initialize() {
    const detected = await MagpieHostAdapter.detect({
      platform: this.platform,
      env: this.env,
      paths: this.magpiePath ? [this.magpiePath] : [],
      directory: this.directory,
    })
    this.magpiePath = detected.magpiePath
    this.version = detected.version
    this.available = !!this.magpiePath
    this.lastError = this.available ? "" : "Magpie CLI is unavailable"
    return this.available
  }

  async openWebsite() {
    // Sandboxed plugin pages cannot open popups. This command has no caller
    // URL: it can only open the build's fixed ArkFlow website.
    const command = this.platform === "darwin" ? "/usr/bin/open" : this.platform === "win32" ? "rundll32.exe" : "xdg-open"
    const args = this.platform === "win32" ? ["url.dll,FileProtocolHandler", PRODUCTION_ORIGIN] : [PRODUCTION_ORIGIN]
    await runChild(this.execImpl, command, args, { env: this.env, timeout: 5_000 })
  }

  async openEnterpriseGuide() {
    await this.openBrowser(PRODUCTION_ORIGIN + "/profile")
  }

  async openAuthorization(target) {
    if (!target.startsWith(PRODUCTION_ORIGIN + "/desktop/authorize?request=") || !/^nfda_[\w-]{43}$/.test(target.slice((PRODUCTION_ORIGIN + "/desktop/authorize?request=").length))) throw new Error("Invalid ArkFlow authorization URL")
    await this.openBrowser(target)
  }

  async openBrowser(target) {
    const command = this.platform === "darwin" ? "/usr/bin/open" : this.platform === "win32" ? "rundll32.exe" : "xdg-open"
    const args = this.platform === "win32" ? ["url.dll,FileProtocolHandler", target] : [target]
    await runChild(this.execImpl, command, args, { env: this.env, timeout: 5_000 })
  }

  async refreshProvider(id, signal) {
    if (!/^novaflow-key-[a-f0-9]{20}$/.test(id)) throw new Error("Invalid managed provider identifier")
    if (!this.available) await this.initialize()
    if (!this.available) throw new Error("Magpie CLI is unavailable")
    try {
      await this.run(["provider", "refresh", id], { timeout: 45_000, signal })
    } catch (error) {
      const empty = /^magpie: no model list: (https?:\/\/[^\s;]+): no models listed(?: — type its model ids in by hand, or give the URL its list is at)?$/m.exec(String(error.stderr || "").trim())
      if (error.code === 1 && empty) {
        throw Object.assign(new Error("Magpie returned no models"), { code: "PLUGIN_NATIVE_EMPTY_LIST", listURL: empty[1] })
      }
      throw error
    }
  }

  async syncProviderIcon(id, signal) {
    if (!/^novaflow-key-[a-f0-9]{20}$/.test(id)) throw new Error("Invalid managed provider identifier")
    if (!this.available) await this.initialize()
    if (!this.available) throw new Error("Magpie CLI is unavailable")
    const asset = fileURLToPath(new URL("../page/icon.svg", import.meta.url))
    await this.run(["provider", "icon", id, asset], { timeout: 15_000, signal })
    const config = JSON.parse(await readFile(join(this.directory, "providers.json"), "utf8"))
    const icon = config.providers?.find(item => item.id === id)?.icon
    if (!/^file:[a-f0-9]{16}\.svg$/.test(icon || "")) throw new Error("Magpie did not register the provider icon")
    const path = join(this.directory, "icons", icon.slice(5))
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > (1 << 20)) throw new Error("Magpie provider icon is unavailable")
    if (!(await readFile(path)).equals(await readFile(asset))) throw new Error("Magpie provider icon verification failed")
    return icon
  }

  providerCacheDirectory() {
    const configBase = isAbsolute(this.env.XDG_CONFIG_HOME || "") ? this.env.XDG_CONFIG_HOME : join(this.home, ".config")
    // A portable Magpie puts both configuration and cache beneath its data folder.
    if (resolve(this.directory) !== resolve(join(configBase, "magpie"))) return join(this.directory, "cache", "models")
    const cacheBase = isAbsolute(this.env.XDG_CACHE_HOME || "") ? this.env.XDG_CACHE_HOME : join(this.home, ".cache")
    return join(cacheBase, "magpie", "models")
  }

  async readProviderCatalog(id, { includeUnmanaged = false } = {}) {
    if (!(includeUnmanaged ? /^[a-z0-9][a-z0-9_.-]{0,79}$/.test(id) : /^novaflow-key-[a-f0-9]{20}$/.test(id))) throw new Error("Invalid managed provider identifier")
    const path = join(this.providerCacheDirectory(), id + ".json")
    let cached
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Invalid model cache")
      cached = JSON.parse(await readFile(path, "utf8"))
      if (!Array.isArray(cached.models)) throw new Error("Invalid model cache")
    } catch (error) {
      if (error.code === "ENOENT") return { models: [] }
      throw new Error("Magpie model cache is unavailable")
    }
    return { models: cached.models.filter(model => typeof model.ID === "string").map(model => ({
      id: model.ID, name: String(model.Name || model.ID), draws: model.Draws === true, films: model.Films === true,
    })) }
  }

  async library() {
    if (!this.available) await this.initialize()
    if (!this.available) throw new Error(this.lastError || "Magpie Library is unavailable")
    const result = await this.run(["library"])
    const parsed = parseLibraryView(result.stdout)
    if (!parsed.libraryDir) throw new Error("Magpie Library did not report its directory")
    return parsed
  }

  async ensureLibraryDirectory(reportedDirectory) {
    const configDirectory = this.directory || join(
      isAbsolute(this.env.XDG_CONFIG_HOME || "") ? this.env.XDG_CONFIG_HOME : join(this.home, ".config"),
      "magpie",
    )
    const libraryDirectory = join(resolve(configDirectory), "library")
    if (!isAbsolute(reportedDirectory) || resolve(reportedDirectory) !== libraryDirectory) {
      throw new Error("Magpie reported an unexpected Library directory")
    }
    const checkDirectory = async (path) => {
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) {
        throw new Error("Magpie Library directory ownership is invalid")
      }
    }
    // Only create the fixed child of the host's existing configuration root.
    // A fresh `magpie library` reports this directory before creating it.
    await checkDirectory(configDirectory)
    try {
      await mkdir(libraryDirectory, { mode: 0o700 })
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
    }
    await checkDirectory(libraryDirectory)
    try {
      await checkDirectory(join(libraryDirectory, "skills"))
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }
    return realpath(libraryDirectory)
  }

  async listSkills() {
    const view = await this.library()
    const libraryDir = await this.ensureLibraryDirectory(view.libraryDir)
    const skillsRoot = join(libraryDir, "skills")
    const rootInfo = await lstat(skillsRoot).catch(() => null)
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
      return { skills: [], libraryAvailable: true, source: "magpie-cli" }
    }
    const skills = []
    for (const item of view.skills) {
      if (!LIBRARY_SKILL_RE.test(item.name)) continue
      const path = join(skillsRoot, item.name)
      let info
      try {
        const [link, directory] = await Promise.all([lstat(path), stat(path)])
        if (!directory.isDirectory() || link.isSymbolicLink() || !isInside(skillsRoot, path)) continue
        info = directory
      } catch {
        continue
      }
      let description = ""
      let entry
      try {
        entry = await open(join(path, "SKILL.md"), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0))
        const meta = await entry.stat()
        if (meta.isFile() && meta.size <= (2 << 20)) description = skillDescription(await entry.readFile())
      } catch {} finally { await entry?.close() }
      skills.push({
        name: item.name,
        description,
        agents: item.agents,
        source: "magpie-library",
        status: "registered",
        modifiedAt: info.mtime.toISOString(),
      })
    }
    return { skills, libraryAvailable: true, source: "magpie-cli" }
  }

  async listAgents() {
    if (!this.available) await this.initialize()
    if (!this.available) throw new Error(this.lastError || "Magpie CLI is unavailable")
    const result = await this.run(["agents"], { timeout: 20_000 })
    return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && AGENT_RE.test(line)).slice(0, 64)
  }

  async enableAutostart(assertCurrent) {
    const cli = { env: { NO_COLOR: "1" } }
    const enabled = /(?:magpie opens at login, in the tray|magpie starts the gateway at boot \(requires Termux:Boot\))\s*$/m
    const blocked = "macOS 阻止了 Magpie 开机自启，请在系统设置的「通用 → 登录项与扩展」中允许 Magpie 在后台运行，再重试。"
    const failed = "无法启用 Magpie 开机自启，请在 Magpie 设置中检查后重试。"
    const readStatus = async args => {
      let stdout
      try { ({ stdout } = await this.run(args, cli)) } catch { throw new Error(failed) }
      if (stdout.includes("it is switched off in System Settings")) throw new Error(blocked)
      return stdout
    }
    const current = await readStatus(["autostart"])
    if (enabled.test(current)) return
    if (!current.includes("magpie doesn't open at login")) throw new Error(failed)
    assertCurrent()
    if (!enabled.test(await readStatus(["autostart", "on"]))) throw new Error(failed)
  }

  async disableAutomaticRoutingGroups(assertCurrent) {
    const args = ["group", "auto"]
    const options = { env: { NO_COLOR: "1" } }
    const failed = "无法关闭自动创建路由组，请在 Magpie 的路由页面检查后重试。"
    const readStatus = async () => {
      const { stdout } = await this.run(args, options).catch(() => { throw new Error(failed) })
      return /^found groups are (on|off)\b/m.exec(stdout)?.[1]
    }
    const current = await readStatus()
    if (current === "off") return
    if (current !== "on") throw new Error(failed)
    assertCurrent()
    try {
      await this.run([...args, "off"], options)
    } catch (error) {
      if (error.stderr?.includes("take it out, or change it to make it yours, first")) {
        throw new Error("自定义路由组正在引用自动创建的组。请在 Magpie 的路由页面移除该引用，或将引用的组改为自定义组后重试。")
      }
      throw new Error(failed)
    }
    if (await readStatus() !== "off") throw new Error(failed)
  }

  async detectedAgents() {
    try {
      return detectedAgentRows((await this.run(["ls"], AGENT_CLI)).stdout)
    } catch (error) {
      if (error.code === 1 && /^magpie: (?:no supported agents found on this machine|no agents on this computer(?: · [^\r\n]+)?)\s*$/.test(error.stderr)) return []
      throw new Error("暂时无法读取 Magpie 的 Agent 列表")
    }
  }

  async configureAgentModels(providers, { repairOnly = false, disconnected = {}, assertCurrent }) {
    const candidates = []
    for (const provider of providers) {
      if (provider.off || provider.emptyCatalog) continue
      for (const model of provider.models || []) {
        const ref = `${provider.id}/${model.id}`
        if (GPT_SOL.test(model.id) && NOVAFLOW_MODEL.test(ref) && !model.draws && !model.films) {
          candidates.push({ ref, model: model.id, stable: /稳定|\bstable\b/i.test(provider.groupName || "") })
        }
      }
    }
    if (!candidates.length) return 0
    candidates.sort((a, b) => Number(b.stable) - Number(a.stable) || MODEL_ORDER.compare(b.model, a.model))
    const detected = new Set((await this.detectedAgents()).map(agent => agent.name))
    let configured = 0
    const failed = []
    for (const { id, name } of MODEL_AGENTS) {
      if (!detected.has(name) || disconnected[id + ".disconnected"] === "1") continue
      assertCurrent()
      const readModel = async () => {
        const { stdout } = await this.run([id, "model"], AGENT_CLI)
        const value = stdout.trim().split(/\r?\n/).find(line => line.startsWith(name + " model "))?.slice(name.length + 7)
        if (!value) throw new Error("Unexpected Magpie model state")
        return catalogModelRef(value.trim())
      }
      try {
        const current = await readModel()
        const currentRef = current.replace(/\[1m\]$/, "")
        const previousModel = oldNovaFlowModel(currentRef)
        if (!previousModel && (repairOnly || current !== "default")) continue
        const { stdout } = await this.run(["models", id], AGENT_CLI)
        const visible = new Set(stdout.split(/\r?\n/).map(line => /^ {2}(\S+)/.exec(line)?.[1]))
        if (visible.has(current) || visible.has(currentRef)) continue
        const available = candidates.filter(item => visible.has(item.ref))
        const pick = (available.find(item => item.model === previousModel) || available[0])?.ref
        if (!pick || await readModel() !== current) continue
        assertCurrent()
        // A prefixed ref makes Magpie reject a model that disappeared after listing.
        await this.run([id, "model", "magpie/" + pick], AGENT_CLI)
        const saved = await readModel()
        if (saved !== pick && saved !== pick + "[1m]") throw new Error("Magpie did not retain the model choice")
        configured++
      } catch {
        assertCurrent()
        failed.push(name)
      }
    }
    if (failed.length) throw new Error(`未能为以下 Agent 设置 ArkFlow 模型：${failed.join("、")}。请重试或在 Magpie 的 Agent 页面检查。`)
    return configured
  }

  async setNewSessionEffortHigh(assertCurrent, disconnected = {}) {
    let configured = 0
    const failed = new Set()
    const detected = new Map((await this.detectedAgents()).map(agent => [agent.name, agent.summary]))
    for (const { id, name } of MODEL_AGENTS) {
      const summary = detected.get(name)
      if (!summary || disconnected[id + ".disconnected"] === "1") continue
      if (/(?:^| ·  )(?:effort|thinking) high(?:\s|$)/.test(summary)) { configured++; continue }
      assertCurrent()
      try {
        const { stdout } = await this.run([id, "effort", "high"], AGENT_CLI)
        if (/ (?:effort|thinking) high(?: \(unchanged\))?\s*$/m.test(stdout)) configured++
        else failed.add(name)
      } catch (error) {
        const unavailable = /^(?:magpie: )?(?:pick a model through magpie for .+ first;|.+(?:has no field "effort" \(fields:|takes an effort of .+not "high"|sends .+ no effort|runs .+, not high \(it would send))/m
        if (error.code === 1 && unavailable.test(error.stderr)) continue
        failed.add(name)
      }
    }
    if (failed.size) throw new Error(`以下 Agent 的新会话思考强度未能设为高：${[...failed].join("、")}`)
    return configured
  }

  async readSkillFiles(name) {
    const view = await this.library()
    if (!LIBRARY_SKILL_RE.test(name)) throw new Error("Invalid skill name")
    if (!view.skills.some((item) => item.name === name)) throw new Error("Skill is not registered in Magpie Library")
    const libraryDir = await realpath(view.libraryDir)
    const skillsRoot = join(libraryDir, "skills")
    const skillsInfo = await lstat(skillsRoot)
    if (!skillsInfo.isDirectory() || skillsInfo.isSymbolicLink()) throw new Error("Magpie Library skills folder is not a regular directory")
    const root = join(skillsRoot, name)
    const link = await lstat(root)
    if (link.isSymbolicLink() || !isInside(skillsRoot, root)) throw new Error("Skill is not a regular library folder")
    const found = []
    const seen = new Map()
    const excluded = []
    const EXCLUDE = /(^|[/\\])(?:\.git|node_modules|__pycache__|\.DS_Store|\.env(?:\.[^/\\]+)?|id_rsa|credentials(?:\.json)?|secrets\.ya?ml)$/i

    async function walk(directory, prefix) {
      const entries = await readdir(directory, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        const absolute = join(directory, entry.name)
        const path = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isSymbolicLink()) {
          excluded.push({ path, reason: "symlink" })
          continue
        }
        if (EXCLUDE.test(path)) {
          excluded.push({ path, reason: "secret-or-cache" })
          continue
        }
        if (entry.isDirectory()) {
          await walk(absolute, path)
          continue
        }
        if (!entry.isFile()) continue
        if (found.length >= 2_000) throw new Error("Skill contains too many files")
        const bytes = await readFile(absolute)
        if (bytes.byteLength > 64 << 20) throw new Error("Skill file is too large")
        const lowered = path.toLowerCase()
        if (seen.has(lowered)) throw new Error("Skill contains a case-insensitive path collision")
        seen.set(lowered, path)
        found.push({ path, bytes })
      }
    }
    await walk(root, "")
    found.sort((a, b) => {
      if (a.path === "SKILL.md") return -1
      if (b.path === "SKILL.md") return 1
      return a.path.localeCompare(b.path)
    })
    return { files: found, excluded }
  }

  async inspectSkill(name, view, readHash = false) {
    if (!ALIAS_RE.test(name)) throw new Error("Invalid skill name")
    view ??= await this.library()
    const entry = view.skills.find(item => item.name.toLowerCase() === name)
    const path = join(await this.ensureLibraryDirectory(view.libraryDir), "skills", name)
    const info = await lstat(path).catch(error => {
      if (error.code !== "ENOENT") throw error
      return null
    })
    if (entry?.name === name && info?.isDirectory() && readHash) {
      try {
        const files = await packageFilesFromDirectory(path)
        if (files.some(file => file.path === "SKILL.md")) return { occupied: true, hash: await hashPackageFiles(files) }
      } catch {
        // Incomplete or linked directories must never be replacement targets.
        return { occupied: true }
      }
    }
    if (entry || info) return { occupied: true }
    try { await lstat(join(this.sharedSkillsDir, name)); return { occupied: true } }
    catch (error) { if (error.code !== "ENOENT") throw error }
    return { occupied: false }
  }

  async registeredHash(name) {
    const local = await this.inspectSkill(name, undefined, true)
    if (local.occupied && !local.hash) throw new Error("资料库技能目录已变化")
    return local.hash ?? null
  }

  async registerSkill({ name, sourceDir, agents = [], packageFiles = [], manifestHash = "", replaceExisting = false, previousHash, backupDir, check = () => {} }) {
    if (!ALIAS_RE.test(name)) throw new Error("Invalid managed skill alias")
    const targetAgents = normalizeAgentList(agents)
    await mkdir(this.sharedSkillsDir, { recursive: true, mode: 0o700 })
    let staged = join(this.sharedSkillsDir, `.novaflow-${name}-${process.pid}-${Date.now()}`)
    let destination = join(this.sharedSkillsDir, name)
    let inLibrary = false
    let moved = false
    let previous = null, workDir = null
    let phase = "stage"
    try {
      await copyTree(sourceDir, staged)
      phase = "verify"
      const verified = await packageFilesFromDirectory(staged)
      if (manifestHash && await hashPackageFiles(verified) !== manifestHash) throw new Error("Staged skill does not match the verified package")
      phase = "host"
      if (!this.available) await this.initialize()
      if (!this.available) throw new Error(this.lastError || "Magpie CLI is unavailable")
      phase = "library"
      const view = await this.library()
      const libraryPath = join(await this.ensureLibraryDirectory(view.libraryDir), "skills", name)
      phase = "conflict"
      const exists = async path => {
        try { await lstat(path); return true } catch (error) { if (error?.code === "ENOENT") return false; throw error }
      }
      if (!replaceExisting && (view.skills.some(item => item.name.toLowerCase() === name.toLowerCase()) || await exists(libraryPath) || await exists(destination))) {
        throw new Error("Skill name is already in use")
      }
      // A handed-over skill lives in Library, not the shared staging
      // directory. Update its files atomically without replacing its Library
      // registration (agents, routed/direct and off-here choices belong to users).
      if (replaceExisting && await exists(libraryPath)) {
        const info = await lstat(libraryPath)
        if (!info.isSymbolicLink()) {
          if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error("Invalid owned Library skill directory")
          // Magpie imports every skill directory when syncing. Keep both the
          // replacement and the rollback copy out of the scanned skills tree.
          workDir = await mkdtemp(join(dirname(dirname(libraryPath)), ".arkflow-update-"))
          const next = join(workDir, "next")
          await copyTree(staged, next)
          await rm(staged, { recursive: true, force: true })
          staged = next
          destination = libraryPath
          inLibrary = true
        }
      }
      // Only a verified Library entry may be replaced. A missing entry must
      // never redirect an update into the user's shared skills folder.
      if (replaceExisting && !inLibrary) throw new Error("Library entry changed")
      check()
      if (await exists(destination)) {
        if (!inLibrary || !view.skills.some(item => item.name === name)) throw new Error("Skill name is in use")
        if (backupDir) {
          phase = "backup"
          await mkdir(backupDir, { mode: 0o700 })
          await copyTree(destination, backupDir)
          if (!previousHash || await hashPackageFiles(await packageFilesFromDirectory(backupDir)) !== previousHash) throw new Error("Backup mismatch")
        }
        phase = "conflict"
        if (previousHash && await hashPackageFiles(await packageFilesFromDirectory(destination)) !== previousHash) throw new Error("技能有本地修改，已保留")
        check()
        phase = "stage"
        const before = join(workDir, "previous")
        await rename(destination, before)
        previous = before
        if (previousHash && await hashPackageFiles(await packageFilesFromDirectory(previous)) !== previousHash) {
          phase = "conflict"
          throw new Error("Library entry changed during update")
        }
        check()
      } else if (inLibrary) throw new Error("Library entry changed")
      await rename(staged, destination)
      moved = true
      phase = "handover"
      if (!inLibrary) await this.run(["library", "skill", "hand-over", name], { timeout: 60_000 })
      if (targetAgents.length) {
        await this.run(["library", "skill", "agents", name, targetAgents.join(",")], { timeout: 60_000 })
      }
      phase = "sync"
      await this.run(["library", "sync"], { timeout: 60_000 })
      phase = "confirm"
      const listed = await this.listSkills()
      const registered = listed.skills.some((item) => item.name === name)
      if (!registered) throw new Error("Magpie Library did not report the registered alias")
      if (await hashPackageFiles(await packageFilesFromDirectory(libraryPath)) !== await hashPackageFiles(verified)) throw new Error("Magpie Library skill files do not match the verified package")
      check()
      return { downloaded: true, registered, agents: registered ? targetAgents : [], available: false }
    } catch (error) {
      if (moved && !previous) await rm(destination, { recursive: true, force: true })
      if (previous) {
        if (moved) await rm(destination, { recursive: true, force: true }).catch(() => {})
        try { await rename(previous, destination) }
        catch { workDir = null; phase = "restore" }
      }
      const messages = {
        stage: "无法准备技能文件，请检查本机技能目录的写入权限和磁盘空间",
        restore: "资料库暂时无法恢复，原技能仍保存在资料库的 .arkflow-update 目录中",
        backup: "本地技能备份未通过校验，原技能已保留，请刷新后重试",
        verify: "技能复制后校验未通过，请重新下载安装",
        host: "Magpie 资料库命令不可用，请确认客户端安装完整",
        library: "Magpie 资料库目录不可用，请检查目录位置、权限和磁盘空间后重试",
        conflict: "本机已有同名技能，请先在 Magpie 资料库处理同名项后重试；原技能未被覆盖",
        handover: "Magpie 接管技能失败，请检查资料库状态后重试",
        sync: "技能已接管，但 Magpie 资料库同步失败，请重试安装",
        confirm: "Magpie 资料库尚未返回该技能的登记记录，请刷新后重试",
      }
      throw Object.assign(new Error(messages[phase], { cause: error }), { code: `HOST_SKILL_${phase.toUpperCase()}_FAILED`, libraryNameOwned: moved })
    } finally {
      await rm(staged, { recursive: true, force: true }).catch(() => {})
      if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async removeSkill(name) {
    if (!ALIAS_RE.test(name)) throw new Error("Invalid managed skill alias")
    const listed = await this.listSkills()
    if (!listed.skills.some((item) => item.name === name)) return { registered: false }
    if (!this.available) await this.initialize()
    if (!this.available) throw new Error(this.lastError || "Magpie CLI is unavailable")
    await this.run(["library", "skill", "rm", name], { timeout: 60_000 })
    const after = await this.listSkills()
    return { registered: after.skills.some((item) => item.name === name) }
  }
}

export class UnsupportedHostSettingsAdapter {
  constructor() {
    this.name = "unsupported"
    this.capability = "global-settings"
    this.available = false
  }

  async read() {
    throw Object.assign(new Error("Magpie does not expose a supported global settings field to plugins"), { code: "HOST_SETTINGS_UNSUPPORTED" })
  }

  async write() {
    throw Object.assign(new Error("Magpie does not expose a supported global settings field to plugins"), { code: "HOST_SETTINGS_UNSUPPORTED" })
  }
}

async function packageFilesFromDirectory(root) {
  const out = []
  async function walk(directory, prefix) {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      const absolute = join(directory, entry.name)
      if (entry.isSymbolicLink()) throw new Error("Package contains a symbolic link")
      if (entry.isDirectory()) await walk(absolute, path)
      else if (entry.isFile()) out.push({ path, bytes: await readFile(absolute) })
      else throw new Error("Unsupported skill file")
    }
  }
  await walk(root, "")
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

async function copyTree(source, target) {
  await mkdir(target, { recursive: true, mode: 0o700 })
  await chmod(target, 0o700)
  const entries = await readdir(source, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    const info = await lstat(from)
    if (info.isSymbolicLink()) throw new Error("Package contains a symbolic link")
    if (info.isDirectory()) await copyTree(from, to)
    else if (info.isFile()) {
      await writeFile(to, await readFile(from), { mode: 0o600 })
    }
  }
}

async function hashPackageFiles(files) {
  return hashSkillManifest(manifestFor(files))
}

export { ALIAS_RE, LIBRARY_SKILL_RE, parseLibraryView, runChild }
