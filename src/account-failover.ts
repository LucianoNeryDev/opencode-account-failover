import { Plugin } from "@opencode/plugin"

/**
 * Account failover for OpenCode 2.
 *
 * When a model request fails because the active account hit a rate limit or a
 * usage cap, switch the provider's integration to the next saved account and
 * retry the same request on the same model. Accounts are the credentials you
 * add with `opencode auth login <provider>`. Only providers named in
 * `integrations` are managed, and only with accounts the user owns or is
 * authorized to use under the provider's terms; a provider is never called
 * sooner than its own `retryAfterMs`.
 *
 * The file is self-contained so it can be dropped into
 * ~/.config/opencode/plugins/ as is.
 */

export type ErrorKind = "rate-limit" | "quota"

export interface Credential {
  readonly id: string
  readonly label: string
}

export interface Settings {
  /**
   * Integration IDs whose saved accounts the plugin may switch between. Empty
   * means none: the plugin only acts on providers the user names explicitly.
   */
  readonly integrations: readonly string[]
  /** How long an account is skipped after a rate limit, in milliseconds. */
  readonly rateLimitCooldownMs: number
  /** How long an account is skipped after a usage cap, in milliseconds. */
  readonly quotaCooldownMs: number
  /**
   * Fallback window when a request's active credential was not recorded before
   * sending: a failure landing this soon after a switch is treated as a
   * straggler from the previous account and retried without switching again.
   */
  readonly settleMs: number
  /**
   * Longest wait before retrying a merely rate-limited account when every
   * alternative account is quota-exhausted. The wait is never shorter than the
   * provider's own `retryAfterMs`; when that is longer, the plugin does not retry.
   */
  readonly fallbackRetryDelayMs: number
}

export const DEFAULTS: Settings = {
  integrations: [],
  rateLimitCooldownMs: 5 * 60_000,
  quotaCooldownMs: 60 * 60_000,
  settleMs: 20_000,
  fallbackRetryDelayMs: 2_000,
}

const MAX_QUOTA_COOLDOWN_MS = 35 * 24 * 60 * 60_000
const MAX_RATE_LIMIT_COOLDOWN_MS = 24 * 60 * 60_000

const QUOTA_TYPES = new Set([
  "provider.quota",
  "provider.go-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
  "provider.chatgpt-limit",
])

/**
 * Limits that apply to a person rather than to one paid account. Moving to
 * another account to get past them would evade the limit, so they are left to
 * OpenCode.
 */
const NEVER_SWITCH_TYPES = new Set(["provider.free-limit"])

const NON_RECOVERABLE_TYPES = new Set([
  "aborted",
  "permission.rejected",
  "tool.execution",
  "provider.content-filter",
  "provider.invalid-request",
  "provider.unsupported-operation",
  "provider.no-route",
  "compaction.failed",
  "compaction.interrupted",
  "compaction.unavailable",
  "output-limit",
])

const QUOTA_TEXT =
  /usage limit (has been )?reached|(monthly|weekly|daily) (usage )?limit|quota (exceeded|exhausted)|insufficient (quota|credits?|balance)|out of credits|billing (hard )?limit/
const RATE_LIMIT_TEXT = /rate[ -]?limit|too many requests|\b429\b/

export interface CooldownEntry {
  readonly until: number
  readonly kind: ErrorKind
  /** Earliest time the provider allows another request, from its `retryAfterMs`. */
  readonly retryAt?: number
}

export interface SwitchRecord {
  readonly at: number
  readonly from?: string
  readonly to: string
}

export interface FailoverState {
  cooldowns: Record<string, CooldownEntry>
  lastSwitch?: SwitchRecord
}

export interface RequestRecord {
  readonly credentialID: string
  readonly at: number
}

export interface TurnState {
  switches: number
  stragglers: number
  fallbackUsed: boolean
  awaitingRetry: boolean
  /** This session itself took a switch path since its last request. */
  switched: boolean
  /** This session already used its settle retry since the last switch. */
  settled: boolean
}

export interface FailoverRuntime {
  readonly locks: Map<string, Promise<unknown>>
  readonly inFlight: Map<string, RequestRecord>
  readonly turns: Map<string, TurnState>
  readonly memoryState: Map<string, FailoverState>
}

export interface FailoverStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export interface FailoverDependencies {
  readonly settings: Settings
  readonly integration: {
    get(input: { readonly integrationID: string }): Promise<{
      readonly data: {
        readonly connections: ReadonlyArray<{
          readonly type: string
          readonly id?: string
          readonly label?: string
        }>
      }
    }>
    readonly connection: {
      active(integrationID: string): Promise<{ readonly type: string; readonly id?: string } | undefined>
    }
  }
  readonly credential: {
    activate(input: { readonly credentialID: string }): Promise<unknown>
  }
  readonly provider?: {
    reload(): Promise<void>
  }
  readonly storage?: FailoverStorage
  readonly runtime?: FailoverRuntime
  readonly now?: () => number
  readonly log?: (message: string) => void
}

export interface ModelRequestEvent {
  readonly sessionID: string
  readonly model: { readonly providerID: string }
}

export interface RetryEvent {
  readonly sessionID: string
  readonly model: { readonly providerID: string }
  readonly error: unknown
  readonly attempt: number
  decision: { retry: false } | { retry: true; delay: number }
}

function text(error: unknown): string {
  if (typeof error === "string") return error.toLowerCase()
  if (!error || typeof error !== "object") return ""
  const e = error as {
    type?: unknown
    message?: unknown
    response?: { body?: unknown }
    data?: { message?: unknown; responseBody?: unknown }
  }
  return [e.type, e.message, e.response?.body, e.data?.message, e.data?.responseBody]
    .filter((part): part is string => typeof part === "string")
    .join(" ")
    .toLowerCase()
}

/** Classifies a session error. Only limits tied to the account trigger a switch. */
export function classify(error: unknown): ErrorKind | undefined {
  const type = error && typeof error === "object" ? (error as { type?: unknown }).type : undefined
  const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined
  if (typeof type === "string") {
    if (NEVER_SWITCH_TYPES.has(type)) return undefined
    if (QUOTA_TYPES.has(type)) return "quota"
    if (type === "provider.rate-limit") return "rate-limit"
    // Deterministic failures never improve on another account.
    if (NON_RECOVERABLE_TYPES.has(type)) return undefined
  }
  const message = text(error)
  if (QUOTA_TEXT.test(message)) return "quota"
  if (status === 429 || RATE_LIMIT_TEXT.test(message)) return "rate-limit"
  return undefined
}

/** Reads `retryAfterMs` from an OpenCode provider error when present and positive. */
export function readRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

/** Computes how long a failing credential should be skipped. */
export function cooldownDurationMs(kind: ErrorKind, error: unknown, settings: Settings): number {
  const retryAfter = readRetryAfterMs(error)
  if (kind === "quota") {
    if (retryAfter !== undefined) {
      return Math.min(Math.max(retryAfter, 1_000), MAX_QUOTA_COOLDOWN_MS)
    }
    return settings.quotaCooldownMs
  }
  if (retryAfter !== undefined) {
    return Math.min(Math.max(settings.rateLimitCooldownMs, retryAfter), MAX_RATE_LIMIT_COOLDOWN_MS)
  }
  return settings.rateLimitCooldownMs
}

/**
 * Picks the account to switch to: the first one after the active account, in
 * saved order, that is not cooling down. Returns undefined when every other
 * account is cooling down.
 */
export function nextCredential(
  credentials: readonly Credential[],
  activeID: string | undefined,
  coolingUntil: ReadonlyMap<string, number>,
  now: number,
): Credential | undefined {
  if (credentials.length < 2) return undefined
  const start = credentials.findIndex((c) => c.id === activeID)
  // An unknown active id (no credential or an API key connection) starts
  // before the first saved account, so the first one is tried first.
  const base = start < 0 ? -1 : start
  for (let step = 1; step <= credentials.length; step++) {
    const candidate = credentials[(base + step) % credentials.length]!
    if (candidate.id === activeID) continue
    if ((coolingUntil.get(candidate.id) ?? 0) > now) continue
    return candidate
  }
  return undefined
}

/**
 * Picks the best fallback credential when every alternative is cooling down:
 * prefers a merely rate-limited account (earliest reset first) over a
 * quota-capped one, and otherwise picks the account whose cooldown expires first.
 */
export function pickRecoveryCredential(
  credentials: readonly Credential[],
  activeID: string | undefined,
  cooldowns: Readonly<Record<string, CooldownEntry>>,
  now: number,
): Credential | undefined {
  if (credentials.length < 2) return undefined
  const start = credentials.findIndex((c) => c.id === activeID)
  // An unknown active id starts before the first saved account, as above.
  const base = start < 0 ? -1 : start
  let best: Credential | undefined
  let bestIsQuota = true
  let bestUntil = Infinity

  for (let step = 1; step <= credentials.length; step++) {
    const candidate = credentials[(base + step) % credentials.length]!
    if (candidate.id === activeID) continue
    const entry = cooldowns[candidate.id]
    const until = entry && entry.until > now ? entry.until : 0
    const isQuota = entry?.kind === "quota" && until > now
    if (!best || (bestIsQuota && !isQuota) || (bestIsQuota === isQuota && until < bestUntil)) {
      best = candidate
      bestIsQuota = isQuota
      bestUntil = until
    }
  }
  return best
}

export function readSettings(options: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): Settings {
  const fromEnv = env.OPENCODE_FAILOVER_INTEGRATIONS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const list = Array.isArray(options?.integrations)
    ? options.integrations.filter((s): s is string => typeof s === "string")
    : fromEnv
  const ms = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
  return {
    integrations: list ?? DEFAULTS.integrations,
    rateLimitCooldownMs: ms(options?.rateLimitCooldownMs, DEFAULTS.rateLimitCooldownMs),
    quotaCooldownMs: ms(options?.quotaCooldownMs, DEFAULTS.quotaCooldownMs),
    settleMs: ms(options?.settleMs, DEFAULTS.settleMs),
    fallbackRetryDelayMs: ms(options?.fallbackRetryDelayMs, DEFAULTS.fallbackRetryDelayMs),
  }
}

export function createRuntime(): FailoverRuntime {
  return {
    locks: new Map(),
    inFlight: new Map(),
    turns: new Map(),
    memoryState: new Map(),
  }
}

const SHARED_RUNTIME_KEY = Symbol.for("opencode-account-failover.runtime.v1")

function sharedRuntime(): FailoverRuntime {
  const host = globalThis as Record<symbol, FailoverRuntime | undefined>
  let runtime = host[SHARED_RUNTIME_KEY]
  if (!runtime) {
    runtime = createRuntime()
    host[SHARED_RUNTIME_KEY] = runtime
  }
  return runtime
}

function defaultLog(message: string): void {
  console.error(`[account-failover] ${message}`)
}

function parseState(raw: unknown, now: number): FailoverState {
  const cooldowns: Record<string, CooldownEntry> = {}
  let lastSwitch: SwitchRecord | undefined
  if (raw && typeof raw === "object") {
    const record = raw as { cooldowns?: unknown; lastSwitch?: unknown }
    if (record.cooldowns && typeof record.cooldowns === "object") {
      for (const [id, entry] of Object.entries(record.cooldowns as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object") continue
        const until = (entry as { until?: unknown }).until
        const kind = (entry as { kind?: unknown }).kind
        const retryAt = (entry as { retryAt?: unknown }).retryAt
        if (typeof until === "number" && Number.isFinite(until) && until > now && (kind === "quota" || kind === "rate-limit")) {
          cooldowns[id] = typeof retryAt === "number" && Number.isFinite(retryAt) && retryAt > now ? { until, kind, retryAt } : { until, kind }
        }
      }
    }
    if (record.lastSwitch && typeof record.lastSwitch === "object") {
      const sw = record.lastSwitch as { at?: unknown; from?: unknown; to?: unknown }
      if (typeof sw.at === "number" && Number.isFinite(sw.at) && typeof sw.to === "string") {
        lastSwitch = {
          at: sw.at,
          to: sw.to,
          ...(typeof sw.from === "string" ? { from: sw.from } : {}),
        }
      }
    }
  }
  return lastSwitch ? { cooldowns, lastSwitch } : { cooldowns }
}

function recordCooldown(
  state: FailoverState,
  credentialID: string,
  until: number,
  kind: ErrorKind,
  retryAt?: number,
): void {
  const prev = state.cooldowns[credentialID]
  const latestRetryAt = Math.max(prev?.retryAt ?? 0, retryAt ?? 0) || undefined
  const next = !prev || prev.until < until || (prev.kind !== "quota" && kind === "quota") ? { until, kind } : { until: prev.until, kind: prev.kind }
  state.cooldowns[credentialID] = latestRetryAt ? { ...next, retryAt: latestRetryAt } : next
}

function cooldownUntilMap(cooldowns: Readonly<Record<string, CooldownEntry>>, now: number): Map<string, number> {
  const map = new Map<string, number>()
  for (const [id, entry] of Object.entries(cooldowns)) {
    if (entry.until > now) map.set(id, entry.until)
  }
  return map
}

function isCooling(cooldowns: Readonly<Record<string, CooldownEntry>>, credentialID: string | undefined, now: number): boolean {
  if (!credentialID) return false
  const entry = cooldowns[credentialID]
  return entry !== undefined && entry.until > now
}

export function createFailoverHandlers(deps: FailoverDependencies): {
  onModelRequest(event: ModelRequestEvent): Promise<void>
  onRetry(event: RetryEvent): Promise<void>
} {
  const { settings } = deps
  const runtime = deps.runtime ?? createRuntime()
  const now = deps.now ?? Date.now
  const log = deps.log ?? defaultLog

  const manages = (integrationID: string): boolean =>
    settings.integrations.includes(integrationID)

  const stateKey = (integrationID: string): string => `state:${integrationID}`
  const requestKey = (sessionID: string, integrationID: string): string => `${sessionID}:${integrationID}`

  const loadState = async (integrationID: string, t: number): Promise<FailoverState> => {
    const key = stateKey(integrationID)
    if (deps.storage) {
      try {
        const stored = await deps.storage.get(key)
        if (stored !== undefined) {
          const parsed = parseState(stored, t)
          runtime.memoryState.set(integrationID, parsed)
          return parsed
        }
      } catch {
        // Fall back to in-memory state when plugin storage is unavailable.
      }
    }
    return parseState(runtime.memoryState.get(integrationID), t)
  }

  const saveState = async (integrationID: string, state: FailoverState, t: number): Promise<void> => {
    const pruned = parseState(state, t)
    runtime.memoryState.set(integrationID, pruned)
    if (deps.storage) {
      try {
        await deps.storage.set(stateKey(integrationID), pruned)
      } catch {
        // Keep in-memory state even if persistence fails.
      }
    }
  }

  const credentialsOf = async (integrationID: string): Promise<Credential[]> => {
    const info = await deps.integration.get({ integrationID })
    return info.data.connections
      .filter((c): c is { type: "credential"; id: string; label?: string } => c.type === "credential" && typeof c.id === "string")
      .map((c) => ({ id: String(c.id), label: c.label ?? String(c.id) }))
  }

  const activeCredentialID = async (integrationID: string): Promise<string | undefined> => {
    const connection = await deps.integration.connection.active(integrationID)
    return connection?.type === "credential" && typeof connection.id === "string" ? String(connection.id) : undefined
  }

  const activate = async (credentialID: string): Promise<void> => {
    await deps.credential.activate({ credentialID })
    if (deps.provider) {
      try {
        await deps.provider.reload()
      } catch {
        // Provider reload is best-effort; OpenCode also reloads asynchronously via fp.Switched.
      }
    }
  }

  const getTurn = (key: string): TurnState => {
    let turn = runtime.turns.get(key)
    if (!turn) {
      turn = {
        switches: 0,
        stragglers: 0,
        fallbackUsed: false,
        awaitingRetry: false,
        switched: false,
        settled: false,
      }
      runtime.turns.set(key, turn)
    }
    return turn
  }

  const onModelRequest = async (event: ModelRequestEvent): Promise<void> => {
    const integrationID = String(event.model.providerID)
    if (!manages(integrationID)) return

    const key = requestKey(event.sessionID, integrationID)
    const turn = getTurn(key)
    if (!turn.awaitingRetry) {
      turn.switches = 0
      turn.stragglers = 0
      turn.fallbackUsed = false
      turn.switched = false
      turn.settled = false
    }
    turn.awaitingRetry = false

    try {
      const active = await activeCredentialID(integrationID)
      if (active) {
        runtime.inFlight.set(key, { credentialID: active, at: now() })
      } else {
        runtime.inFlight.delete(key)
      }
    } catch {
      runtime.inFlight.delete(key)
    }
  }

  const handleRetry = async (event: RetryEvent): Promise<void> => {
    const kind = classify(event.error)
    if (!kind) return
    const integrationID = String(event.model.providerID)
    if (!manages(integrationID)) return

    const key = requestKey(event.sessionID, integrationID)
    const request = runtime.inFlight.get(key)
    runtime.inFlight.delete(key)

    let credentials: Credential[]
    let active: string | undefined
    try {
      credentials = await credentialsOf(integrationID)
      if (credentials.length < 2) return
      active = await activeCredentialID(integrationID)
    } catch {
      return // not an integration this plugin can manage
    }

    const t = now()
    const state = await loadState(integrationID, t)
    const turn = getTurn(key)
    const durationMs = cooldownDurationMs(kind, event.error, settings)
    const retryAfter = readRetryAfterMs(event.error)
    const retryAt = retryAfter === undefined ? undefined : t + retryAfter

    const switchWindow =
      Boolean(state.lastSwitch && state.lastSwitch.to === active) && t - state.lastSwitch!.at < settings.settleMs
    // A session that took the switch itself, or already used its settle retry
    // since the last switch, is not a straggler: this failure is on the new account.
    const isStraggler = request
      ? request.credentialID !== active ||
        Boolean(state.lastSwitch && state.lastSwitch.to === active && request.at < state.lastSwitch.at)
      : switchWindow && !turn.switched && !turn.settled

    if (isStraggler) {
      if (request) {
        recordCooldown(state, request.credentialID, t + durationMs, kind, retryAt)
        await saveState(integrationID, state, t)
      }
      if (!isCooling(state.cooldowns, active, t) && turn.stragglers < credentials.length) {
        turn.stragglers++
        turn.settled = true
        turn.awaitingRetry = true
        event.decision = { retry: true, delay: 0 }
        return
      }
    }

    if (active) {
      recordCooldown(state, active, t + durationMs, kind, retryAt)
      await saveState(integrationID, state, t)
    }

    const budgetExhausted = turn.switches >= credentials.length * 2 || event.attempt > credentials.length * 4
    const next = budgetExhausted ? undefined : nextCredential(credentials, active, cooldownUntilMap(state.cooldowns, t), t)
    const from = credentials.find((c) => c.id === active)?.label ?? "unknown account"

    if (next) {
      await activate(next.id)
      state.lastSwitch = { at: now(), ...(active ? { from: active } : {}), to: next.id }
      await saveState(integrationID, state, t)
      turn.switches++
      turn.switched = true
      turn.settled = false
      turn.awaitingRetry = true
      log(`${integrationID}: ${kind} on ${from}; switched to ${next.label}`)
      event.decision = { retry: true, delay: 0 }
      return
    }

    const fallback = pickRecoveryCredential(credentials, active, state.cooldowns, t)
    const fallbackCooldown = fallback ? state.cooldowns[fallback.id] : undefined
    const fallbackIsQuota = fallbackCooldown !== undefined && fallbackCooldown.kind === "quota" && fallbackCooldown.until > t

    // The provider's own retryAfterMs is a floor: never call it sooner than it asked.
    const providerWait = Math.max(0, (fallbackCooldown?.retryAt ?? t) - t)
    if (
      !budgetExhausted &&
      kind === "quota" &&
      fallback &&
      !fallbackIsQuota &&
      !turn.fallbackUsed &&
      providerWait <= settings.fallbackRetryDelayMs
    ) {
      const remaining = Math.max(0, (fallbackCooldown?.until ?? t) - t)
      const delay = Math.max(providerWait, Math.min(Math.max(500, remaining), settings.fallbackRetryDelayMs))
      await activate(fallback.id)
      state.lastSwitch = { at: now(), ...(active ? { from: active } : {}), to: fallback.id }
      await saveState(integrationID, state, t)
      turn.fallbackUsed = true
      turn.switches++
      turn.switched = true
      turn.settled = false
      turn.awaitingRetry = true
      log(`${integrationID}: ${kind} on ${from}; every other account is rate-limited, retrying ${fallback.label} in ${delay}ms`)
      event.decision = { retry: true, delay }
      return
    }

    // Never leave a quota-exhausted account active when another account is merely
    // rate-limited or resets noticeably sooner.
    if (active && state.cooldowns[active]?.kind === "quota" && fallback) {
      const activeUntil = state.cooldowns[active]!.until
      const fallbackUntil = fallbackCooldown && fallbackCooldown.until > t ? fallbackCooldown.until : 0
      if (!fallbackIsQuota || fallbackUntil + 60_000 < activeUntil) {
        await activate(fallback.id)
        state.lastSwitch = { at: now(), from: active, to: fallback.id }
        await saveState(integrationID, state, t)
        turn.switched = true
        turn.settled = false
        log(`${integrationID}: ${kind} on ${from}; every other account is cooling down (restored ${fallback.label} as active)`)
        return
      }
    }

    log(`${integrationID}: ${kind} on ${from}; every other account is cooling down`)
  }

  const onRetry = async (event: RetryEvent): Promise<void> => {
    const integrationID = String(event.model.providerID)
    const previous = runtime.locks.get(integrationID) ?? Promise.resolve()
    const run = previous
      .then(() => handleRetry(event))
      .catch((error) => {
        log(`switch failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    runtime.locks.set(integrationID, run)
    await run
  }

  return { onModelRequest, onRetry }
}

export default Plugin.define({
  id: "account-failover",
  async setup(ctx) {
    const settings = readSettings(ctx.options, process.env)
    if (settings.integrations.length === 0) {
      defaultLog("no providers named; set OPENCODE_FAILOVER_INTEGRATIONS or the integrations option to enable failover")
    }
    const { onModelRequest, onRetry } = createFailoverHandlers({
      settings,
      integration: ctx.integration,
      credential: ctx.credential,
      provider: ctx.provider,
      storage: ctx.storage,
      runtime: sharedRuntime(),
    })

    await ctx.session.hook("model.request", onModelRequest)
    await ctx.session.hook("retry", onRetry)
  },
})
