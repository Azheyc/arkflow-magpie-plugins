import { browserLogin } from "./native-auth.mjs"
import { bundledSkills, bundledPackage } from "./bundled-skills.mjs"

const OPERATIONS = new Set([
  "login",
  "cancel-login",
  "initialize-config",
  "finish-setup",
  "retry-setup",
  "status",
  "sync",
  "reset-provider",
  "skill-store",
  "skill-detail",
  "install-store-skill",
  "resolve-skill-conflict",
  "forget-skill-policy",
  "enterprise-guide",
  "local-skills",
  "agents",
  "preview-skill",
  "share-skill",
  "remove-skill",
  "logout",
])

function capability(session, name, message) {
  authenticated(session, "请先连接 ArkFlow")
  if (session.projection().accountMode === "enterprise" && session.projection().capabilities?.[name] === true) return
  throw Object.assign(new Error(message), { code: "PLUGIN_CAPABILITY_DENIED", status: 403 })
}

function authenticated(session, message) {
  if (session.projection().status === "authenticated") return
  throw Object.assign(new Error(message), { code: "PLUGIN_SESSION_REVOKED", status: 401 })
}

export function createNativeControl({
  config,
  session,
  sync,
  accounts,
  nativeProviders,
  skills,
  host,
  api,
  preferencesStore,
  defaults,
  forgetHostAuth,
  diagnostics = {},
  hostVersion = config.hostMinVersion,
}) {
  const login = browserLogin({ api, config, session, host })

  function state() {
    const identity = session.projection()
    const skillState = skills.projection()
    if (identity.accountMode !== "enterprise" || !identity.capabilities?.company_skills) {
      skillState.catalog = []
      skillState.store = null
      skillState.entries = (skillState.entries || []).filter(entry => entry.sourceKind === "builtin")
      skillState.count = skillState.entries.length
    }
    return {
      schema_version: 1,
      service: {
        origin: config.origin,
        pluginVersion: config.pluginVersion,
        hostVersion,
        hostMinVersion: config.hostMinVersion,
        compatible: true,
        diagnostics: { ...diagnostics },
      },
      session: session.projection(),
      login: login.state(),
      sync: { ...sync.projection(), skills: skillState },
      accounts: accounts.projection(),
      skills: skillState,
      bundledSkills,
      defaults: defaults.status(),
      preferences: {},
      hostLibrary: {
        available: host.available === true,
        version: host.version ?? "",
        error: host.lastError ?? "",
      },
    }
  }

  function runSetup(id) {
    // An earlier poll may still be completing. Match the current setup before
    // starting a fresh sync, so a queued action cannot configure another account.
    void Promise.resolve(sync.running).catch(() => {}).then(() => {
      const setup = session.projection().setup
      if (setup?.id === id && setup.stage === "sync") return sync.syncNow("login")
    }).catch(() => session.setSetupStage(id, "sync", "sync_error"))
  }

  async function command({ operation, payload = {}, auth = null } = {}) {
    if (!OPERATIONS.has(operation)) {
      throw Object.assign(new Error("Unknown ArkFlow native command"), {
        code: "PLUGIN_COMMAND_UNKNOWN",
        status: 400,
      })
    }
    if (auth) await session.activateAuth(auth)
    switch (operation) {
      case "login":
        if (Object.keys(payload).length) throw Object.assign(new Error("请使用浏览器登录 ArkFlow"), { code: "PLUGIN_BROWSER_LOGIN_REQUIRED", status: 400 })
        await login.start(); return state()
      case "cancel-login": login.cancel(); return state()
      case "status":
        return state()
      case "initialize-config": {
        authenticated(session, "请先登录 ArkFlow")
        const id = session.startManualSetup()
        if (!id) throw Object.assign(new Error("已有配置初始化任务，请稍后重试"), { status: 409 })
        runSetup(id)
        return state()
      }
      case "finish-setup":
      case "retry-setup": {
        authenticated(session, "请先登录 ArkFlow")
        const setup = session.projection().setup
        const retry = operation === "retry-setup"
        const allowed = retry ? ["sync_error", "config_error"] : ["done", "sync_error", "config_error"]
        if (!allowed.includes(setup?.stage) || !session.setSetupStage(payload.id, setup.stage, retry ? "sync" : null)) {
          throw Object.assign(new Error("同步状态已变化，请刷新后重试"), { status: 409 })
        }
        if (retry) runSetup(setup.id)
        return state()
      }
      case "sync": {
        const before = session.projection()
        const result = await sync.syncNow("native")
        const current = session.projection()
        if (result.status === "ready" && current.status === "authenticated" && !before.setup && !current.setup && before.generation === current.generation) {
          const owner = session.ownership()
          await defaults.configureAgentModels({ repairOnly: true, assertCurrent: () => session.assertOwnership(owner) })
        }
        return state()
      }
      case "reset-provider": {
        authenticated(session, "请先登录 ArkFlow")
        const { providerId: id, revision } = payload
        if (typeof id !== "string" || !/^novaflow-key-[a-f0-9]{20}$/.test(id) || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)) {
          throw Object.assign(new Error("请从同步失败列表重新选择分组"), { status: 400 })
        }
        const result = await sync.syncNow("provider-reset", { id, revision })
        if (!result.resetApplied) throw Object.assign(new Error(result.resetStale ? "分组配置或授权已变化，请重新同步后再确认重置" : "分组重置未完成，请检查连接后重试"), { status: 409 })
        return { state: state(), result: { modelSyncFailed: result.accounts.native.failures.some(item => item.id === id) } }
      }
      case "skill-store":
        authenticated(session, "Sign in to ArkFlow before opening the skill store")
        capability(session, "company_skills", "The company store requires an active enterprise account")
        await skills.refreshStore()
        return state()
      case "skill-detail":
        if (payload.sourceKind === "builtin") {
          const { skill, version } = await bundledPackage(payload.skillId)
          return { skill, versions: [version] }
        }
        authenticated(session, "Sign in to ArkFlow before opening a skill")
        capability(session, "company_skills", "The company store requires an active enterprise account")
        if (String(payload.sourceKind ?? "") !== "company") throw Object.assign(new Error("Platform skill recommendations have been retired"), { code: "PLUGIN_CAPABILITY_DENIED", status: 403 })
        return skills.storeDetail({
          sourceKind: String(payload.sourceKind ?? ""),
          skillId: String(payload.skillId ?? ""),
        })
      case "forget-skill-policy":
        capability(session, "company_skills", "请先连接企业账户")
        skills.forgetPolicy(payload.skillId)
        return state()
      case "resolve-skill-conflict": {
        capability(session, "company_skills", "请先连接企业账户")
        const { skillId, revision, action, remember } = payload
        if (typeof skillId !== "string" || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) ||
            !["local", "company", "both"].includes(action) || typeof remember !== "boolean") {
          throw Object.assign(new Error("请重新选择技能和处理方式"), { status: 400 })
        }
        const result = await skills.installFromStore({ sourceKind: "company", skillId, decision: { revision, action, remember } })
        if (action !== "local" && result.registration !== "registered") throw new Error("企业版本未完成安装，请刷新后重试")
        return state()
      }
      case "install-store-skill": {
        if (payload.sourceKind === "builtin") {
          const entry = await skills.install({ ...await bundledPackage(payload.skillId), sourceKind: "builtin" })
          if (entry.registration !== "registered") throw new Error(entry.registrationError?.message || "技能登记失败")
          return state()
        }
        authenticated(session, "Sign in to ArkFlow before installing a skill")
        const sourceKind = String(payload.sourceKind ?? "")
        capability(session, "company_skills", "Company skills require an active enterprise account")
        if (sourceKind !== "company") throw Object.assign(new Error("Platform skill recommendations have been retired"), { code: "PLUGIN_CAPABILITY_DENIED", status: 403 })
        const installed = await skills.installFromStore({
          sourceKind,
          skillId: String(payload.skillId ?? ""),
          targetAgents: [],
        })
        if (installed?.conflict) return state()
        if (installed?.registration !== "registered") {
          throw Object.assign(new Error(installed?.registrationError?.message || "技能已下载，但尚未登记到 Magpie 资料库，请重试安装"), {
            code: "PLUGIN_SKILL_REGISTRATION_FAILED", status: 409,
          })
        }
        return state()
      }
      case "enterprise-guide":
        authenticated(session, "请先连接 ArkFlow")
        await host.openEnterpriseGuide()
        return { opened: true }
      case "local-skills":
        return { skills: await host.listSkills() }
      case "agents":
        capability(session, "company_skills", "企业用户才可使用技能功能")
        return { agents: await host.listAgents() }
      case "preview-skill":
        capability(session, "contribute_skills", "This account cannot contribute company skills")
        return skills.previewShare({
          sourceName: String(payload.sourceName ?? ""),
        })
      case "share-skill":
        capability(session, "contribute_skills", "This account cannot contribute company skills")
        return skills.share({
          sourceName: String(payload.sourceName ?? ""),
          display_name: String(payload.display_name ?? ""),
          description: payload.description === undefined ? undefined : String(payload.description),
          category_id: String(payload.category_id ?? ""),
          updateSkillId: payload.updateSkillId ? String(payload.updateSkillId) : "",
          expectedVersion: Number(payload.expectedVersion ?? 0),
          idempotencyKey: String(payload.idempotencyKey ?? ""),
          previewHash: String(payload.previewHash || ""),
        })
      case "remove-skill": {
        capability(session, "company_skills", "企业用户才可使用技能功能")
        const skillId = String(payload.skillId ?? "")
        const entry = skills.registry[skillId]
        if (!entry?.alias || !/^nf-[a-f0-9]{8}-[a-z0-9][a-z0-9_-]{0,60}$/.test(entry.alias)) {
          throw Object.assign(new Error("Managed company skill was not found"), {
            code: "PLUGIN_SKILL_NOT_FOUND",
            status: 404,
          })
        }
        const removed = await host.removeSkill(entry.alias)
        entry.registration = removed.registered ? "failed" : "removed"
        skills.persist()
        return state()
      }
      case "logout": {
        login.cancel()
        const result = await session.logout()
        await nativeProviders?.clear()
        if (forgetHostAuth) await forgetHostAuth()
        accounts.disposeOwnedOnly()
        sync.stop("ArkFlow signed out")
        return { result, state: state() }
      }
    }
  }

  return { command, stop: login.cancel }
}

export { OPERATIONS }
