import { readFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { buildShareablePackage } from "./skill-packages.mjs"

export const bundledSkills = [{ skill_id: "builtin-meeting-actions", slug: "meeting-actions", display_name: "会议行动清单", description: "从会议纪要提取负责人、截止日期和待确认事项。", source_kind: "builtin", current_version: 1, publisher: "NovaFlow", category_id: "builtin:productivity", category_name: "效率工具", file_count: 1 }]

export async function bundledPackage(id) {
  const skill = bundledSkills.find(item => item.skill_id === id)
  if (!skill) throw new Error("未找到内置技能")
  const bytes = await readFile(new URL(`../bundled/${skill.slug}/SKILL.md`, import.meta.url))
  const pkg = await buildShareablePackage([{ path: "SKILL.md", bytes }])
  return { skill, packageBytes: pkg.bytes, manifest: pkg.manifest, version: { version: skill.current_version, package_hash: "sha256:" + createHash("sha256").update(pkg.bytes).digest("hex"), files: pkg.manifest } }
}
