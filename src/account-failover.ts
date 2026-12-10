import { Plugin } from "@opencode/plugin"

/**
 * Account failover for OpenCode 2.
 *
 * When a model request fails because the active account hit a rate limit or a
 * usage cap, switch the provider's integration to the next saved account and
 * retry the same request on the same model. Accounts are the credentials you
 * add with `opencode auth login <provider>`; nothing else is configured.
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
  /** Integration IDs to manage. Empty means every integration with two or more saved accounts. */
  readonly integrations: readonly string[]
  /** How long an account is skipped after a rate limit, in milliseconds. */
  readonly rateLimitCooldownMs: number
  /** How long an account is skipped after a usage cap, in milliseconds. */
  readonly quotaCooldownMs: number
  /**
   * A failure that lands this soon after a switch most likely came from a
   * request still on the previous account, so it is retried without switching
   * again.
   */
  readonly settleMs: number
}

export const DEFAULTS: Settings = {
  integrations: [],
  rateLimitCooldownMs: 5 * 60_000,
  quotaCooldownMs: 60 * 60_000,
  settleMs: 20_000,
}

const QUOTA_TEXT =
  /usage limit (has been )?reached|(monthly|weekly|daily) (usage )?limit|quota (exceeded|exhausted)|insufficient (quota|credits?|balance)|out of credits|billing (hard )?limit/
const RATE_LIMIT_TEXT = /rate[ -]?limit|too many requests|\b429\b|overloaded|capacity (exhausted|reached)|at capacity/

function text(error: unknown): string {
  if (typeof error === "string") return error.toLowerCase()
  if (!error || typeof error !== "object") return ""
  const e = error as { type?: unknown; message?: unknown; data?: { message?: unknown; responseBody?: unknown } }
  return [e.type, e.message, e.data?.message, e.data?.responseBody]
    .filter((part): part is string => typeof part === "string")
    .join(" ")
    .toLowerCase()
}

/** Classifies a session error. Only limits tied to the account trigger a switch. */
export function classify(error: unknown): ErrorKind | undefined {
  const type = error && typeof error === "object" ? (error as { type?: unknown }).type : undefined
  const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined
  if (type === "provider.quota") return "quota"
  if (type === "provider.rate-limit") return "rate-limit"
  // Deterministic failures never improve on another account.
  if (type === "aborted" || type === "permission.rejected" || type === "tool.execution") return undefined
  if (type === "provider.content-filter" || type === "provider.invalid-request") return undefined
  const message = text(error)
  if (QUOTA_TEXT.test(message)) return "quota"
  if (status === 429 || RATE_LIMIT_TEXT.test(message)) return "rate-limit"
  return undefined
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
  for (let step = 1; step <= credentials.length; step++) {
    const candidate = credentials[(Math.max(start, 0) + step) % credentials.length]!
    if (candidate.id === activeID) continue
    if ((coolingUntil.get(candidate.id) ?? 0) > now) continue
    return candidate
  }
  return undefined
}

export function readSettings(options: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): Settings {
  const fromEnv = env.OPENCODE_FAILOVER_INTEGRATIONS?.split(",").map((s) => s.trim()).filter(Boolean)
  const list = Array.isArray(options?.integrations) ? options.integrations.filter((s): s is string => typeof s === "string") : fromEnv
  const ms = (value: unknown, fallback: number) => (typeof value === "number" && value >= 0 ? value : fallback)
  return {
    integrations: list ?? DEFAULTS.integrations,
    rateLimitCooldownMs: ms(options?.rateLimitCooldownMs, DEFAULTS.rateLimitCooldownMs),
    quotaCooldownMs: ms(options?.quotaCooldownMs, DEFAULTS.quotaCooldownMs),
    settleMs: ms(options?.settleMs, DEFAULTS.settleMs),
  }
}

function log(message: string): void {
  console.error(`[account-failover] ${message}`)
}

export default Plugin.define({
  id: "account-failover",
  async setup(ctx) {
    const settings = readSettings(ctx.options, process.env)
    const coolingUntil = new Map<string, number>()
    const lastSwitch = new Map<string, { at: number; to: string }>()
    // One switch at a time per integration, so parallel sessions that fail
    // together advance the account once rather than skipping one.
    const locks = new Map<string, Promise<unknown>>()

    const credentialsOf = async (integrationID: string): Promise<Credential[]> => {
      const info = await ctx.integration.get({ integrationID })
      return info.data.connections
        .filter((c): c is Extract<typeof c, { type: "credential" }> => c.type === "credential")
        .map((c) => ({ id: String(c.id), label: c.label }))
    }

    const handle = async (event: {
      readonly sessionID: string
      readonly model: { readonly providerID: string }
      readonly error: unknown
      readonly attempt: number
      decision: { retry: false } | { retry: true; delay: number }
    }): Promise<void> => {
      const kind = classify(event.error)
      if (!kind) return
      const integrationID = String(event.model.providerID)
      if (settings.integrations.length && !settings.integrations.includes(integrationID)) return

      let credentials: Credential[]
      let active: string | undefined
      try {
        credentials = await credentialsOf(integrationID)
        if (credentials.length < 2) return
        const connection = await ctx.integration.connection.active(integrationID)
        active = connection?.type === "credential" ? String(connection.id) : undefined
      } catch {
        return // not an integration this plugin can manage
      }

      // Each pass through every account counts as one cycle; stop after two so
      // a session never loops on accounts that all keep failing.
      if (event.attempt > credentials.length * 2) return

      const now = Date.now()
      const recent = lastSwitch.get(integrationID)
      if (recent && recent.to === active && now - recent.at < settings.settleMs) {
        event.decision = { retry: true, delay: 0 }
        return
      }

      if (active) coolingUntil.set(active, now + (kind === "quota" ? settings.quotaCooldownMs : settings.rateLimitCooldownMs))
      const next = nextCredential(credentials, active, coolingUntil, now)
      const from = credentials.find((c) => c.id === active)?.label ?? "unknown account"
      if (!next) {
        log(`${integrationID}: ${kind} on ${from}; every other account is cooling down`)
        return
      }
      await ctx.credential.activate({ credentialID: next.id })
      lastSwitch.set(integrationID, { at: Date.now(), to: next.id })
      log(`${integrationID}: ${kind} on ${from}; switched to ${next.label}`)
      event.decision = { retry: true, delay: 0 }
    }

    await ctx.session.hook("retry", async (event) => {
      const integrationID = String(event.model.providerID)
      const previous = locks.get(integrationID) ?? Promise.resolve()
      const run = previous.then(() => handle(event)).catch((error) => {
        log(`switch failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      locks.set(integrationID, run)
      await run
    })
  },
})
