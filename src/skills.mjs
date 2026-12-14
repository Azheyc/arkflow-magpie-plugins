import { createHash } from "node:crypto"
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { buildShareablePackage, verifyDownloadedPackage, hashSkillManifest as manifestHash } from "./skill-packages.mjs"
import { JsonStore, randomId, stableId } from "./state-store.mjs"
import { LIBRARY_SKILL_RE } from "./host-adapter.mjs"
import { skillDescription } from "./skill-metadata.mjs"
import { PLUGIN_VERSION } from "./config.mjs"

function aliasFor(companyId, slug) {
  const name = String(slug ?? "")
  if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(name)) throw new Error("Skill slug is invalid")
  return name
}

async function directoryHash(root) {
  const rows = []
  async function walk(directory, prefix) {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) await walk(absolute, path)
      else if (entry.isFile()) rows.push([path, createHash("sha256").update(await readFile(absolute)).digest("hex")])
    }
  }
  await walk(root, "")
  return manifestHash(rows.map(([path, sha256]) => ({ path, sha256 })))
}

export class SkillManager {
  constructor({ dataDir, host, api, session, store, now = () => new Date() }) {
    this.host = host
    this.api = api
    this.session = session
    this.now = now
    this.root = join(dataDir, "company-skills")
    this.backups = join(dataDir, "skill-backups")
    this.store = store ?? new JsonStore(join(dataDir, "skill-registry.json"), { entries: {} })
    this.data = this.store.read()
    this.registry = this.data.entries ?? {}
    this.storeCatalog = this.data.store ?? null
    this.storeScope = this.data.storeScope ?? ""
  }

  projection() {
    return {
      entries: Object.entries(this.registry).filter(([, entry]) => ["builtin", "platform"].includes(entry.sourceKind) || String(entry.companyId) === String(this.session.projection?.().company?.id ?? "__none")).map(([skillId, entry]) => ({
        skillId,
        sourceKind: entry.sourceKind || "company",
        slug: entry.slug,
        alias: entry.alias,
        version: entry.version,
        download: entry.download,
        registration: entry.registration,
        registrationError: entry.registrationError,
        availability: entry.availability,
        remoteAvailability: entry.remoteAvailability,
        displayName: entry.displayName,
        description: entry.description,
        publisher: entry.publisher,
        categoryId: entry.categoryId,
        categoryName: entry.categoryName,
        companyId: entry.companyId,
        updatedAt: entry.updatedAt,
      })),
      count: Object.keys(this.registry).length,
      catalog: this.storeScope === this.scope() ? this.catalogProjection ?? [] : [],
      store: this.displayStore(),
    }
  }

  scope() {
    const identity = this.session.projection?.() ?? {}
    return [identity.userId, identity.accountMode, identity.company?.id].map((value) => String(value ?? "")).join(":")
  }

  persist() {
    this.data = { ...this.data, entries: this.registry, store: this.storeCatalog, storeScope: this.storeScope }
    this.store.write(this.data)
  }

  restoreCatalog(catalog) {
    this.catalogProjection = Array.isArray(catalog) ? catalog : []
  }

  restoreStore(store) {
    if (store && typeof store === "object") this.storeCatalog = store
  }

  async refreshStore(signal) {
    if (this.api.catalog) {
      if (this.refreshing) return this.refreshing
      this.refreshing = this.refreshCompany(signal).finally(() => { this.refreshing = null })
      return this.refreshing
    }
    const generation = this.session.generation
    const scope = this.scope()
    if (scope !== this.storeScope) {
      this.storeCatalog = null
      this.catalogProjection = []
    }
    const store = await this.session.withAccess((access) => this.api.skillStore(access, signal), { signal })
    if (!store || store.schema_version !== 1 || !Array.isArray(store.recommended) || !Array.isArray(store.company)) {
      throw Object.assign(new Error("ArkFlow skill store response is invalid"), { code: "SKILL_STORE_INVALID" })
    }
    if (generation !== this.session.generation || scope !== this.scope()) throw new Error("Account changed while loading skills")
    this.storeScope = scope
    this.storeCatalog = { ...store, recommended: [], categories: Array.isArray(store.categories) ? store.categories : [] }
    await this.applyCatalog({ skills: store.company })
    return this.storeCatalog
  }

  async refreshCompany(signal) {
    const owner = this.session.ownership(), scope = this.scope()
    const check = () => { signal?.throwIfAborted(); this.session.assertOwnership(owner); if (this.scope() !== scope) throw new Error("公司身份已变更") }
    const cache = this.data.companyCache
    const hit = cache?.scope === scope && cache.owner === owner && cache.catalog?.skills
    const fetched = await this.session.withAccess(access => this.api.catalog(access, hit ? cache.etag : "", signal))
    const catalog = fetched.notModified && hit ? cache.catalog : fetched.catalog
    const delivery = fetched.response.headers.get("x-novaflow-delivery")
    check()
    if (!delivery || catalog?.scope !== `company:${this.session.projection().company?.id}` || catalog.schema_version !== 1 || !Array.isArray(catalog.skills) || !Array.isArray(catalog.categories) || !/^sha256:[a-f0-9]{64}$/.test(catalog.revision)) throw new Error("公司技能目录无效")
    const ids = new Set()
    for (const item of catalog.skills) {
      if (!/^skl_[a-f0-9]{16}$/.test(item?.skill_id) || ids.has(item.skill_id) || !/^sha256:[a-f0-9]{64}$/.test(item.package_hash) || !Number.isSafeInteger(item.current_version) || item.current_version < 1 || !Number.isSafeInteger(item.size_bytes) || item.size_bytes < 1) throw new Error("公司技能条目无效")
      ids.add(item.skill_id)
    }
    let metadata = hit && fetched.notModified ? cache.metadata : null
    if (!metadata) {
      metadata = {}
      const seen = new Set()
      let cursor = ""
      do {
        const page = await this.session.withAccess(access => this.api.skills(access, cursor, signal))
        for (const item of page.items) metadata[this.validSkillID(item.skill_id)] = { publisher: item.owner_display_name, is_mine: item.is_mine, category_name: item.category_name }
        cursor = page.next || ""
        if (seen.has(cursor)) throw new Error("公司技能分页无效")
        seen.add(cursor)
      } while (cursor)
    }
    check()
    const company = catalog.skills.map(skill => ({ ...metadata[skill.skill_id], ...skill, source_kind: "company" }))
    this.storeScope = scope
    this.storeCatalog = { schema_version: 1, categories: catalog.categories, company, recommended: [] }
    this.data.companyCache = { scope, owner, etag: fetched.response.headers.get("etag"), catalog, metadata }
    await this.applyCatalog({ skills: company, revision: catalog.revision })
    let reason = "", conflictReason = ""
    for (const skill of company) {
      check()
      if (skill.sync_mode === "on_demand") {
        // Revalidate an open prompt after edits or a manual removal. A
        // catalog refresh never installs an on-demand item, even with a rule.
        const pending = this.data.conflicts?.[stableId(scope, skill.skill_id)]
        if (pending && pending.version === skill.current_version && this.host.inspectSkill) {
          try { await this.enqueue(() => this.companyPlan(skill, null, check, true)) }
          catch { check() } // A local preview cannot block other automatic deliveries.
        }
        continue
      }
      if (skill.sync_mode !== "automatic") { reason ||= "unsupported"; continue }
      try {
        const previous = this.registry[skill.skill_id]
        if (!this.host.inspectSkill && previous?.registration === "registered" && previous.packageHash === skill.package_hash && previous.version === skill.current_version && await this.host.registeredHash(previous.alias) === previous.manifestHash) continue
        const installed = await this.installFromStore({ sourceKind: "company", skillId: skill.skill_id, signal, target: skill })
        if (installed.conflict) { conflictReason ||= installed.conflict.reason; continue }
        if (installed.registration !== "registered") throw Object.assign(new Error(), { reason: installed.registrationError?.code?.includes("CONFLICT") ? "name_conflict" : "install_failed" })
      } catch (error) {
        check()
        reason ||= error.reason || (error.code === "SKILL_NAME_CONFLICT" ? "name_conflict" : "download_failed")
      }
    }
    check()
    // A local choice can defer an automatic update. Keep the server receipt
    // truthful without preventing login or unrelated setup from completing.
    const reportReason = reason || conflictReason
    const previous = this.data.companyReceipt, status = reportReason ? "failed" : "success"
    const sequence = previous?.delivery_id === delivery ? previous.sequence + Number(previous.status !== status || (previous.reason || "") !== reportReason || previous.client_version !== PLUGIN_VERSION) : 1
    const receipt = { delivery_id: delivery, revision: catalog.revision, client_version: PLUGIN_VERSION, sequence, status, ...(reportReason ? { reason: reportReason } : {}) }
    this.data.companyReceipt = receipt
    this.persist()
    await this.session.withAccess(access => this.api.skillReceipt(access, receipt, signal))
    if (reason) throw Object.assign(new Error("部分公司技能未完成安装"), { code: reason })
    return this.storeCatalog
  }

  async storeDetail({ sourceKind, skillId, signal } = {}) {
    const source = this.validSourceKind(sourceKind)
    const id = this.validSkillID(skillId)
    if (this.api.catalog) {
      const data = await this.session.withAccess(access => this.api.skill(access, id, signal))
      if (data?.skill_id !== id || !Array.isArray(data.versions)) throw new Error("公司技能详情无效")
      return { skill: { ...data, publisher: data.owner_display_name }, versions: data.versions }
    }
    const detail = await this.session.withAccess(
      (access) => this.api.skillStoreDetail(access, source, id, signal),
      { signal },
    )
    if (!detail || detail.skill?.skill_id !== id || !Array.isArray(detail.versions)) {
      throw Object.assign(new Error("ArkFlow skill detail response is invalid"), { code: "SKILL_STORE_INVALID" })
    }
    return detail
  }

  // Decisions are local to this installation, account, company and skill.
  // A one-off choice is bound to the exact local and remote revisions.
  decisionKey(id) { return stableId(this.scope(), id) }

  displayStore() {
    const scope = this.scope()
    if (this.storeScope !== scope || !this.storeCatalog) return null
    const company = (this.storeCatalog.company || []).map(item => {
      const key = stableId(scope, item.skill_id), conflict = this.data.conflicts?.[key]
      const policy = this.data.policies?.[key]
      return { ...item, conflict: conflict && conflict.version === item.current_version && conflict.packageHash === item.package_hash
        ? { revision: conflict.revision, reason: conflict.reason, alias: conflict.alias, kept: conflict.kept } : null,
        conflictPolicy: policy || "" }
    })
    return { ...this.storeCatalog, company }
  }

  async companyPlan(item, decision, check, previewOnly = false) {
    check()
    const id = item.skill_id, key = this.decisionKey(id), entry = this.registry[id]
    const company = String(this.session.projection().company.id)
    const owned = entry?.companyId === company && entry.sourceKind === "company" && entry.libraryNameOwned && entry.registration !== "removed"
    const base = aliasFor(company, item.slug)
    const view = await this.host.library()
    let alias = owned ? entry.alias : base
    let local = await this.host.inspectSkill(alias, view, owned)
    if (alias !== base && !local.occupied && !entry.separate) {
      alias = base
      local = await this.host.inspectSkill(alias, view)
    }
    check()
    const managed = !!(owned && alias === entry.alias && local.hash && entry.manifestHash &&
      (entry.registration === "registered" || entry.manifestHash === local.hash))
    const reason = !local.occupied ? "" : !managed ? "name_conflict" : local.hash !== entry.manifestHash ? "local_changes" : ""
    const revision = stableId(key, item.current_version, item.package_hash, alias, reason, local.hash)
    const conflicts = this.data.conflicts ??= {}, policies = this.data.policies ??= {}
    const prior = conflicts[key]
    if (decision && (!reason || prior?.revision !== revision || decision.revision !== revision)) {
      throw Object.assign(new Error("本地技能或企业版本已变化，请刷新后重新选择"), { status: 409 })
    }
    if (!reason) {
      if (prior) { delete conflicts[key]; this.persist() }
      return { alias, owned: managed, current: managed && entry.registration === "registered" && entry.packageHash === item.package_hash && entry.version === item.current_version }
    }
    const action = decision?.action || policies[key] || (prior?.revision === revision && prior.kept ? "local" : "")
    if (!["", "local", "company", "both"].includes(action)) throw new Error("请选择冲突处理方式")
    const conflict = { alias, reason, revision, version: item.current_version, packageHash: item.package_hash, kept: action === "local" }
    if (decision?.action === "company" && !managed) throw Object.assign(new Error("同名技能不属于该企业版本，请选择两者共存"), { status: 409 })
    if (previewOnly || !action || action === "local" || (action === "company" && !managed)) {
      if (decision) this.savePolicy(key, decision)
      if (decision || prior?.revision !== revision || prior.kept !== conflict.kept) {
        conflicts[key] = conflict
        this.persist()
      }
      return { conflict }
    }
    if (action === "company" && managed) return { alias, owned: true, backupHash: local.hash }
    // Coexistence never edits or unregisters the existing skill. The new
    // Library name stays attached to the same server ID on later updates.
    for (let i = 1; i <= 100; i++) {
      const suffix = i === 1 ? "-company" : `-company-${i}`
      const candidate = base.slice(0, 80 - suffix.length) + suffix
      if (Object.values(this.registry).some(row => row.registration === "registered" && row.alias === candidate)) continue
      if (!(await this.host.inspectSkill(candidate, view)).occupied) return { alias: candidate, separate: true, owned: false }
    }
    throw new Error("没有可用的企业技能名称，请在资料库清理同名项")
  }

  savePolicy(key, decision) {
    if (decision.remember) this.data.policies[key] = decision.action
    else delete this.data.policies[key]
  }

  forgetPolicy(skillId) {
    const key = this.decisionKey(this.validSkillID(skillId))
    if (this.data.policies) delete this.data.policies[key]
    if (this.data.conflicts?.[key]) this.data.conflicts[key].kept = false
    this.persist()
  }

  installFromStore(options = {}) {
    const scope = this.scope(), generation = this.session.generation
    const check = () => {
      options.signal?.throwIfAborted()
      if (scope !== this.scope() || generation !== this.session.generation) throw new Error("公司身份已变更")
    }
    return this.enqueue(() => this.installStoreVersion(options, check))
  }

  async installStoreVersion({ sourceKind, skillId, targetAgents = [], signal, target, decision }, check) {
    check()
    const source = this.validSourceKind(sourceKind)
    const id = this.validSkillID(skillId)
    const current = this.storeScope === this.scope() && this.storeCatalog?.company?.find(item => item.skill_id === id)
    if (decision && (!current || !this.api.catalog || source !== "company" || !this.host.inspectSkill)) throw new Error("请刷新公司技能目录后重试")
    let plan
    if (target && this.host.inspectSkill) {
      plan = await this.companyPlan(target, null, check)
      check()
      if (plan.conflict) return plan
      if (plan.current) return this.registry[id]
    }
    const detail = await this.storeDetail({ sourceKind: source, skillId: id, signal })
    check()
    const version = detail.versions.find((item) => Number(item.version) === Number(detail.skill.current_version))
    if (!version) throw Object.assign(new Error("The current skill version is unavailable"), { code: "SKILL_VERSION_NOT_FOUND" })
    const expected = target || (this.api.catalog && current)
    if (expected && (version.version !== expected.current_version || version.package_hash !== expected.package_hash || version.size_bytes !== expected.size_bytes || detail.skill.slug !== expected.slug)) throw Object.assign(new Error("企业技能版本已变化，请刷新后重试"), { reason: "hash_mismatch", status: 409 })
    if (!plan && this.api.catalog && this.host.inspectSkill && source === "company") {
      plan = await this.companyPlan({ ...detail.skill, package_hash: version.package_hash }, decision, check)
      check()
      if (plan.conflict) return plan
    }
    const downloaded = await this.session.withAccess(
      (access) => this.api.catalog ? this.api.downloadSkill(access, id, version.version, signal) : this.api.downloadSkillStoreVersion(access, source, id, version.version, signal),
      { signal },
    )
    check()
    if (this.api.catalog && (downloaded.bytes.length !== version.size_bytes || downloaded.response.headers.get("x-novaflow-package-hash") !== version.package_hash)) throw Object.assign(new Error("技能包校验失败"), { reason: "hash_mismatch" })
    if (current && (this.storeCatalog?.company?.find(item => item.skill_id === id)?.package_hash !== current.package_hash)) {
      throw Object.assign(new Error("企业技能已变更或下架，请刷新后重试"), { status: 409 })
    }
    const aliasOwner = source === "platform" ? "platform" : this.session.projection().company?.id
    if (!aliasOwner) throw new Error("Company identity is unavailable")
    return this.installOne({
      skill: { ...detail.skill, company_id: aliasOwner }, version,
      packageBytes: downloaded.bytes, manifest: version.files,
      targetAgents, signal, scope: this.scope(), sourceKind: source, plan, decision, guard: check,
    })
  }

  validSourceKind(value) {
    const source = String(value ?? "").trim().toLowerCase()
    if (source !== "platform" && source !== "company") throw new Error("Invalid skill store source")
    return source
  }

  validSkillID(value) {
    const id = String(value ?? "").trim()
    if (!/^skl_[A-Za-z0-9_-]{8,80}$/.test(id)) throw new Error("Invalid skill id")
    return id
  }

  async ensureDirectories() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await mkdir(this.backups, { recursive: true, mode: 0o700 })
    await chmod(this.root, 0o700)
    await chmod(this.backups, 0o700)
  }

  install(input) { return this.enqueue(() => this.installOne(input)) }

  enqueue(task) {
    const pending = (this.installing || Promise.resolve()).catch(() => {}).then(task)
    this.installing = pending
    return pending
  }

  async installOne({ skill, version, packageBytes, manifest, targetAgents = [], sourceKind = "company", signal, scope, plan, decision, guard }) {
    const check = () => {
      guard?.()
      signal?.throwIfAborted()
      if (scope && scope !== this.scope()) throw new Error("公司身份已变更")
    }
    check()
    await this.ensureDirectories()
    const companyId = String(skill.company_id ?? skill.companyId ?? "")
    const previous = this.registry[skill.skill_id]
    // Existing registrations retain their Agent references until explicitly
    // removed. Only fresh/reinstalled registrations adopt the unprefixed name.
    const owned = previous && (previous.sourceKind || "company") === sourceKind && (!previous.companyId || previous.companyId === companyId)
    const plainName = aliasFor(companyId, skill.slug)
    let alias = plan?.alias || (owned && previous.registration === "registered" ? previous.alias : plainName)
    if (!plan && alias !== plainName && this.host.listSkills) {
      const listed = await this.host.listSkills()
      if (!Array.isArray(listed.skills) || listed.libraryAvailable === false) throw new Error("Magpie 资料库暂不可用，请稍后重试")
      if (!listed.skills.some(item => item.name === alias)) alias = plainName
    }
    if (Object.entries(this.registry).some(([id, entry]) => id !== skill.skill_id && entry.alias === alias && entry.registration === "registered")) {
      const listed = this.host.listSkills ? await this.host.listSkills() : null
      if (!listed || !Array.isArray(listed.skills) || listed.libraryAvailable === false || listed.skills.some(item => item.name.toLowerCase() === alias.toLowerCase())) {
        throw Object.assign(new Error("本机已有同名技能，请先在 Magpie 资料库处理同名项后重试"), { code: "SKILL_NAME_CONFLICT" })
      }
    }
    // Tenant/skill identity belongs in the private cache, never the Library name.
    const cacheName = owned ? previous.cacheName || previous.alias : `pkg-${createHash("sha256").update(JSON.stringify([sourceKind, companyId, skill.skill_id])).digest("hex")}`
    if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(cacheName)) throw new Error("Invalid skill cache name")
    let ownsLibraryName = plan ? plan.owned : !!owned && previous.alias === alias && previous.registration !== "removed" && (previous.registration === "registered" || previous.libraryNameOwned === true)
    if (!plan && ownsLibraryName && this.host.registeredHash) {
      const hash = await this.host.registeredHash(alias)
      if (!hash) ownsLibraryName = false
      if (hash && hash !== previous.manifestHash) throw Object.assign(new Error("技能有本地修改，已保留"), { reason: "local_changes" })
    }
    const final = join(this.root, cacheName)
    const temporary = join(this.root, `.download-${alias}-${randomId(8)}`)
    const verified = await verifyDownloadedPackage(packageBytes, { packageHash: version.package_hash, manifest }).catch(error => { throw Object.assign(error, { reason: "hash_mismatch" }) })
    await mkdir(temporary, { recursive: true, mode: 0o700 })
    await chmod(temporary, 0o700)
    try {
      for (const file of verified.entries) {
        const target = join(temporary, file.path)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        await chmod(dirname(target), 0o700)
        await writeFile(target, file.bytes, { mode: 0o600 })
      }
      let rollback = null
      let localCopyPreserved = false
      try {
        await stat(final)
        const oldHash = await directoryHash(final)
        const expected = this.registry[skill.skill_id]?.manifestHash
        localCopyPreserved = !!expected && oldHash !== expected
        rollback = join(this.root, `.previous-${alias}-${randomId(8)}`)
        await rename(final, rollback)
      } catch (error) {
        if (error?.code !== "ENOENT") throw error
      }
      try {
        await rename(temporary, final)
        if (rollback) {
          if (localCopyPreserved) {
            const backup = join(this.backups, `${alias}-${this.now().toISOString().replace(/[:.]/g, "-")}`)
            await rename(rollback, backup)
          } else {
            await rm(rollback, { recursive: true, force: true })
          }
          rollback = null
        }
      } catch (error) {
        if (rollback) {
          await rm(final, { recursive: true, force: true }).catch(() => {})
          await rename(rollback, final).catch(() => {})
        }
        throw error
      }
      if (localCopyPreserved) this.registry[skill.skill_id] = { ...this.registry[skill.skill_id], localCopyPreserved: true }
      let registration = { registered: false }
      check()
      try {
        registration = await this.host.registerSkill({
          name: alias,
          sourceDir: final,
          agents: targetAgents,
          packageFiles: verified.entries,
          manifestHash: manifestHash(verified.manifest),
          replaceExisting: ownsLibraryName,
          previousHash: plan?.backupHash || previous?.manifestHash, check,
          backupDir: plan?.backupHash ? join(this.backups, `${alias}-${Date.now()}-${randomId(6)}`) : undefined,
        })
      } catch (error) {
        // Host adapters expose bounded, stage-specific messages. Never project
        // a child process's stdout/stderr or arbitrary filesystem exception.
        const code = String(error?.code ?? "")
        registration.libraryNameOwned = error?.libraryNameOwned === true
        registration.error = /^HOST_SKILL_[A-Z_]+_FAILED$/.test(code)
          ? { code, message: error.message }
          : { code: "HOST_SKILL_REGISTRATION_FAILED", message: "Magpie 资料库登记失败，请检查资料库是否可用后重试" }
      }
      check()
      if (!registration.registered && (plan?.separate || plan?.backupHash || owned && previous.registration === "registered")) {
        throw Object.assign(new Error(registration.error?.message || "资料库更新失败，已保留原版本"), { reason: "install_failed" })
      }
      if (plan && registration.registered) {
        const key = this.decisionKey(skill.skill_id)
        delete this.data.conflicts[key]
        if (decision) this.savePolicy(key, decision)
      }
      this.registry[skill.skill_id] = {
        ...this.registry[skill.skill_id],
        separate: plan?.separate || previous?.separate || false,
        slug: skill.slug,
        displayName: skill.display_name,
        description: skill.description,
        publisher: skill.publisher,
        categoryId: skill.category_id,
        categoryName: skill.category_name,
        companyId: sourceKind === "company" ? String(skill.company_id ?? "") : "",
        remoteAvailability: "available",
        alias,
        cacheName,
        libraryNameOwned: registration.registered || ownsLibraryName || registration.libraryNameOwned === true,
        version: Number(version.version),
        manifest: verified.manifest,
        manifestHash: manifestHash(verified.manifest),
        packageHash: verified.hash,
        download: "installed",
        registration: registration.registered ? "registered" : "downloaded",
        registrationError: registration.registered ? null : registration.error || { code: "HOST_SKILL_CONFIRM_FAILED", message: "Magpie 资料库尚未返回该技能的登记记录" },
        availability: "unverified",
        sourceKind,
        targetAgents,
        updatedAt: this.now().toISOString(),
      }
      this.persist()
      return this.registry[skill.skill_id]
    } finally {
      await rm(temporary, { recursive: true, force: true }).catch(() => {})
    }
  }

  async applyCatalog({ skills = [], revision = "" } = {}) {
    this.catalogProjection = skills.map((skill) => ({
      skillId: skill.skill_id,
      slug: skill.slug,
      displayName: skill.display_name,
      description: skill.description,
      status: skill.status,
      currentVersion: skill.current_version,
      categoryId: skill.category_id,
      categoryName: skill.category_name,
      publisher: skill.publisher,
    }))
    // Catalog refresh never downloads packages or changes Magpie registrations.
    const companyId = String(this.session.projection?.().company?.id ?? "")
    for (const [skillId, entry] of Object.entries(this.registry)) {
      const platform = entry.sourceKind === "platform"
      const belongs = !entry.companyId || entry.companyId === companyId
      const remote = !platform && belongs ? skills.find((skill) => skill.skill_id === skillId) : null
      entry.remoteAvailability = remote && (!remote.status || remote.status === "published") ? "available" : "unavailable"
    }
    this.registryRevision = revision
    this.persist()
    return { installed: 0, unchanged: Object.keys(this.registry).length, removed: 0, failed: [] }
  }

  async share({ sourceName, display_name, description, category_id = "", updateSkillId, expectedVersion, idempotencyKey, previewHash }) {
    const scope = this.scope()
    const owner = this.session.ownership?.()
    if (updateSkillId && !/^skl_[A-Za-z0-9_-]+$/.test(updateSkillId)) throw new Error("Invalid skill id")
    if (!LIBRARY_SKILL_RE.test(String(sourceName ?? ""))) throw new Error("Invalid skill name")
    const source = await this.host.readSkillFiles(sourceName)
    const packaged = await buildShareablePackage(source)
    if (this.api.catalog && previewHash !== "sha256:" + createHash("sha256").update(packaged.bytes).digest("hex")) throw new Error("技能文件已变化，请重新预览")
    if (scope !== this.scope()) throw new Error("公司身份已变更")
    this.session.assertOwnership?.(owner)
    const form = new FormData()
    form.set("category_id", String(category_id ?? ""))
    form.set("package", new Blob([packaged.bytes], { type: "application/zip" }), `${sourceName}.zip`)
    form.set("idempotency_key", String(idempotencyKey || randomId(18)))
    if (updateSkillId) {
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new Error("expected_version is required")
      form.set("expected_version", String(expectedVersion))
    }
    const metadataDescription = skillDescription((source.files ?? source).find(file => file.path === "SKILL.md")?.bytes)
    // Identity is generated by ArkFlow, independently of Library folder names.
    for (const [name, value] of Object.entries({ display_name, description: description ?? metadataDescription })) {
      if (value !== undefined && value !== "") form.set(name, String(value))
    }
    if (updateSkillId && this.api.catalog) {
      const { skill } = await this.storeDetail({ sourceKind: "company", skillId: updateSkillId })
      for (const field of ["source", "source_url", "license"]) if (skill[field]) form.set(field, skill[field])
      for (const tag of skill.tags || []) form.append("tags", tag)
      this.session.assertOwnership?.(owner)
    }
    const result = await this.session.withAccess((access) => (
      updateSkillId
        ? this.api.updateSkill(access, updateSkillId, form)
        : this.api.contributeSkill(access, form)
    ))
    return { ...result, excluded: packaged.excluded, manifest: packaged.manifest }
  }

  async previewShare({ sourceName }) {
    if (!LIBRARY_SKILL_RE.test(String(sourceName ?? ""))) throw new Error("Invalid skill name")
    const source = await this.host.readSkillFiles(sourceName)
    const packaged = await buildShareablePackage(source)
    return {
      sourceName,
      description: skillDescription((source.files ?? source).find(file => file.path === "SKILL.md")?.bytes),
      packageHash: "sha256:" + createHash("sha256").update(packaged.bytes).digest("hex"),
      packageBytes: packaged.bytes.byteLength,
      expandedBytes: packaged.manifest.reduce((sum, file) => sum + Number(file.size || 0), 0),
      files: packaged.manifest,
      excluded: packaged.excluded,
    }
  }
}

export { aliasFor }
