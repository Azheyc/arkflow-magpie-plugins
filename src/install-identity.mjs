import { readFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"

const packageNames = new Set(["novaflow-magpie-plugins", "arkflow-magpie-plugins"])

function installedName(spec) {
  if (/^(?:npm:)?(?:novaflow|arkflow)-magpie-plugins(?:@[^/]+)?$/.test(spec)) {
    return spec.replace(/^npm:/, "").split("@")[0]
  }
  const repo = /^(?:github:|(?:git\+)?https:\/\/github\.com\/)azheyc\/((?:novaflow|arkflow)-magpie-plugins)(?:\.git)?(?:#.*)?$/i.exec(spec)
  if (repo) return repo[1].toLowerCase()
  try {
    const target = spec.startsWith("file://") ? fileURLToPath(spec) : spec
    if (!isAbsolute(target)) return ""
    return JSON.parse(readFileSync(join(target, "package.json"), "utf8")).name
  } catch { return "" }
}

export function assertSingleInstallation(directory) {
  let config
  try { config = JSON.parse(readFileSync(join(directory, "plugins.json"), "utf8")) }
  catch (error) {
    if (error?.code === "ENOENT") return
    throw error
  }
  const entries = Array.isArray(config.plugins) ? config.plugins : []
  const registered = entries.filter(entry => typeof entry?.spec === "string" && packageNames.has(installedName(entry.spec)))
  if (registered.length > 1) {
    throw new Error("ArkFlow: 请在 Magpie 插件列表移除旧的或重复的 ArkFlow/NovaFlow 插件，再启用新版，无需退出账户。Remove duplicate plugin entries before using ArkFlow; your account data is kept.")
  }
}
