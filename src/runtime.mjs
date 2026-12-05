import { ApiClient } from "./api-client.mjs"
import { AccountManager } from "./accounts.mjs"
import { PRODUCTION_CONFIG, servicePort, assertSupportedHost, compareVersions } from "./config.mjs"
import { CredentialLoader } from "./credentials.mjs"
import { MagpieHostAdapter } from "./host-adapter.mjs"
import { ManualInitialization } from "./manual-initialization.mjs"
import { createPageServer } from "./page-service.mjs"
import { createNovaFlowProvider } from "./provider.mjs"
import { SessionManager } from "./session.mjs"
import { SkillManager } from "./skills.mjs"
import { JsonStore, defaultDataDir, randomId, secureMkdir } from "./state-store.mjs"
import { SyncEngine } from "./sync-engine.mjs"
import { createNativeControl } from "./native-control.mjs"
import { NativeProviderSync } from "./native-providers.mjs"
import { readFile } from "node:fs/promises"
import { assertSingleInstallation } from "./install-identity.mjs"

let singleton = null
let initializing = null

function hostDirectory(input) {
  const directory = input?.directory
  if (typeof directory !== "string" || !directory) {
    throw new Error("Magpie did not provide input.directory; refusing to write private ArkFlow state")
  }
  return directory
}

export async function getRuntime(input, options = {}) {
  if (initializing) {
    const runtime = await initializing
    runtime.attachInput(input)
    return runtime
  }
  if (singleton) {
    singleton.attachInput(input)
    if (process.env.NOVAFLOW_PLUGIN_DISABLE_SERVICE !== "1") void singleton.start()
    return singleton
  }
  initializing = initializeRuntime(input, options)
  try { return await initializing }
  catch (error) {
    const failed = singleton
    singleton = null
    if (failed) await failed.stop()
    throw error
  } finally { initializing = null }
}

async function initializeRuntime(input, options = {}) {
  if (process.env.NOVAFLOW_PLUGIN_CLI_CHILD === "1") throw new Error("ArkFlow runtime is disabled in CLI children")
  if (singleton) {
    singleton.attachInput(input)
    return singleton
  }
  const port = servicePort(options.servicePort)
  const temporaryService = port !== PRODUCTION_CONFIG.servicePort
  const config = Object.freeze({ ...PRODUCTION_CONFIG, servicePort: port })
  const directory = hostDirectory(input)
  assertSingleInstallation(directory)
  const dataDir = defaultDataDir(directory)
  secureMkdir(dataDir)

  const api = new ApiClient(config)
  const accounts = new AccountManager({
    store: new JsonStore(`${dataDir}/keys.json`, { revision: "", ownedKeyIds: [], rows: [], updatedAt: "" }),
  })
  const session = new SessionManager({
    api,
    store: new JsonStore(`${dataDir}/session.json`, {
      status: "signed_out",
      accountId: "",
      access: "",
      refresh: "",
      expiresAt: 0,
      generation: 0,
    }),
  })
  const credentials = new CredentialLoader({ api, session, accounts, config })
  const host = new MagpieHostAdapter({
    magpiePath: options.magpiePath || process.env.MAGPIE_CLI_PATH || process.env.MAGPIE_BIN || "",
    directory: input.directory,
  })
  const hostAvailable = await host.initialize()
  const hostVersion = host.version || config.hostMinVersion
  if (hostAvailable && compareVersions(hostVersion, config.hostMinVersion) < 0) {
    assertSupportedHost(hostVersion)
  }
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const nativeProviders = new NativeProviderSync({
    directory: input.directory, config, host, accounts, session, api,
    icon: pkg.magpie?.icon || "",
    store: new JsonStore(`${dataDir}/native-providers.json`, { entries: {} }),
  })
  const preferencesStore = new JsonStore(`${dataDir}/preferences.json`, {
    targetAgents: [],
    autoSyncSkills: false,
  })
  const preferences = preferencesStore.read()
  const instanceStore = new JsonStore(`${dataDir}/instance.json`, { instanceId: "" })
  const instance = instanceStore.read()
  if (!instance.instanceId) {
    instance.instanceId = randomId(24)
    instanceStore.write(instance)
  }
  const defaults = new ManualInitialization({
    host, accounts, directory: input.directory,
    markerStore: new JsonStore(`${dataDir}/install-defaults-marker.json`, {
      status: "wait_config",
      reason: "wait_config",
      instanceId: instance.instanceId,
      fields: {},
    }),
    backupStore: new JsonStore(`${dataDir}/install-defaults-backup.json`, {}),
  })
  const skillManager = new SkillManager({
    dataDir,
    host,
    api,
    session,
    store: new JsonStore(`${dataDir}/skill-registry.json`, { entries: {} }),
  })
  const sync = new SyncEngine({
    config,
    api,
    session,
    credentials,
    accounts,
    nativeProviders,
    skills: skillManager,
    defaults,
    preferences,
    hostVersion,
    instanceId: instance.instanceId,
    snapshotStore: new JsonStore(`${dataDir}/sync-state.json`, { state: null }),
  })
  const diagnostics = { phase: "starting", lastSuccessAt: "", recoveryCount: 0, errorCode: "" }
  const control = createNativeControl({
    diagnostics,
    config,
    session,
    sync,
    accounts,
    nativeProviders,
    skills: skillManager,
    host,
    api,
    preferencesStore,
    defaults,
    hostVersion,
  })
  const page = createPageServer({
    config,
    session,
    sync,
    accounts,
    skills: skillManager,
    control,
    skillManager,
    api,
    host,
    defaults,
    preferencesStore,
    hostVersion,
  })

  let hooks = null, starting = null, retryTimer = null, stopped = false
  const runtime = {
    config,
    dataDir,
    api,
    accounts,
    nativeProviders,
    session,
    credentials,
    host,
    sync,
    skillManager,
    defaults,
    page,
    hooks,
    control,
    attachInput(nextInput) {
      const directory = hostDirectory(nextInput)
      if (directory !== input.directory) throw new Error("Magpie changed input.directory while the plugin host was running")
      if (nextInput.client) runtime.client = nextInput.client
    },
    diagnostics,
    start() {
      if (stopped || page.server.listening) return Promise.resolve()
      if (starting) return starting
      clearTimeout(retryTimer)
      diagnostics.phase = "starting"
      starting = page.start().then(() => {
        diagnostics.phase = "ready"
        diagnostics.lastSuccessAt = new Date().toISOString()
        diagnostics.errorCode = ""
        runtime.serviceError = ""
      }).catch(error => {
        diagnostics.phase = "waiting"
        diagnostics.errorCode = String(error?.code || "SERVICE_START_FAILED")
        runtime.serviceError = diagnostics.errorCode
        diagnostics.recoveryCount++
        console.error("ArkFlow for Magpie: page service unavailable: " + diagnostics.errorCode)
        if (!stopped) {
          retryTimer = setTimeout(() => void runtime.start(), Math.min(30_000, 2000 * diagnostics.recoveryCount))
          retryTimer.unref?.()
        }
      }).finally(() => { starting = null })
      return starting
    },
    async stop() {
      control.stop()
      stopped = true
      clearTimeout(retryTimer)
      sync.stop()
      if (starting) await starting
      await page.stop()
    },
  }
  singleton = runtime
  // Bind the page before migrations, Library work or remote synchronization.
  if (process.env.NOVAFLOW_PLUGIN_DISABLE_SERVICE !== "1") void runtime.start()
  runtime.client = input.client
  hooks = createNovaFlowProvider({
    client: input.client,
    config,
    api,
    session,
    accounts,
    control,
    credentials,
    sync,
    hostVersion,
    report: (event, details) => {
      if (process.env.NOVAFLOW_PLUGIN_DIAGNOSTICS === "1") {
        console.error("ArkFlow for Magpie: " + JSON.stringify({ event, ...details }))
      }
    },
  })
  runtime.hooks = hooks
  session.onChange((projection, reason) => {
    if (projection.status !== "authenticated" || reason === "account-switch" || reason === "login" || reason === "credentials-cleared") {
      accounts.disposeOwnedOnly()
      skillManager.storeCatalog = null
      skillManager.catalogProjection = []
      skillManager.persist()
      sync.resetSession()
    }
    if (projection.status === "authenticated") {
      if (reason === "account-switch" || reason === "login") {
        void nativeProviders.clearForeign().catch(() => { runtime.nativeCleanupFailed = true })
      }
      sync.start()
      return
    }
    sync.stop("ArkFlow session is no longer usable")
    void nativeProviders.clear().catch(() => { runtime.nativeCleanupFailed = true })
  })
  // Page startup and the host hook return must not wait for filesystem
  // migration, host auth cleanup or remote model discovery.
  runtime.ready = (async () => {
    // Non-page CLI hosts receive a private temporary port from Magpie. They
    // must not run background account migrations or mutate native connections.
    if (temporaryService) return
    // Retire only the old account placeholder, never per-Key connections.
    const legacyEntryRemoved = await nativeProviders.retireLegacyEntry()
    // Resume the current account before optional legacy auth cleanup, which
    // may depend on a host bridge that is not answering.
    if (session.internalAuth()?.access?.startsWith("nfpc_")) {
      accounts.disposeOwnedOnly()
      sync.resetSession()
      session.state.status = "reauthorize"
      session.state.access = session.state.refresh = ""
      session.persist()
    } else if (session.internalAuth()) {
      await nativeProviders.clearForeign()
      if (!stopped) sync.start()
    } else if (session.projection().status !== "reauthorize" && Object.keys(nativeProviders.store.read().entries || {}).length) {
      await nativeProviders.clear()
    }
    const migrationStore = new JsonStore(`${dataDir}/page-login-migration.json`, {})
    if (!migrationStore.read().hostAuthRetired && (legacyEntryRemoved || session.internalAuth()) && input.client?.auth?.remove) {
      try {
        await input.client.auth.remove({ path: { id: "novaflow" } })
        migrationStore.write({ hostAuthRetired: true })
      } catch { runtime.legacyAuthCleanupPending = true }
    }
  })().catch(error => {
    runtime.initializationError = String(error?.code || "INITIALIZATION_PENDING")
    if (!stopped && !temporaryService && session.internalAuth()) sync.start()
  })

  return runtime
}

export async function resetRuntimeForTest() {
  if (initializing) await initializing.catch(() => {})
  if (!singleton) return
  await singleton.stop()
  singleton = null
}
