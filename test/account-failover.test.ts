import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  classify,
  cooldownDurationMs,
  createFailoverHandlers,
  createRuntime,
  DEFAULTS,
  nextCredential,
  pickRecoveryCredential,
  readSettings,
  type CooldownEntry,
  type Credential,
  type FailoverStorage,
  type RetryEvent,
} from "../src/account-failover.ts"

const accounts: Credential[] = [
  { id: "a", label: "Account A" },
  { id: "b", label: "Account B" },
  { id: "c", label: "Account C" },
]

function createHarness(options: {
  credentials?: Credential[]
  initialActive?: string
  storage?: FailoverStorage
  runtime?: ReturnType<typeof createRuntime>
  clock?: () => number
  settings?: Partial<typeof DEFAULTS>
} = {}) {
  const creds = options.credentials ?? [
    { id: "acct1", label: "OpenCode Go" },
    { id: "acct2", label: "OpenCode Go 2" },
  ]
  let activeID = options.initialActive ?? creds[0]!.id
  const activations: string[] = []
  let reloads = 0
  const logs: string[] = []
  const store = new Map<string, unknown>()
  const storage: FailoverStorage = options.storage ?? {
    async get(key) {
      return store.get(key)
    },
    async set(key, value) {
      store.set(key, structuredClone(value))
    },
  }

  const handlers = createFailoverHandlers({
    settings: { ...DEFAULTS, integrations: ["opencode-go"], ...options.settings },
    integration: {
      async get() {
        return { data: { connections: creds.map((c) => ({ type: "credential", id: c.id, label: c.label })) } }
      },
      connection: {
        async active() {
          return { type: "credential", id: activeID }
        },
      },
    },
    credential: {
      async activate({ credentialID }) {
        activeID = credentialID
        activations.push(credentialID)
      },
    },
    provider: {
      async reload() {
        reloads++
      },
    },
    storage,
    runtime: options.runtime,
    now: options.clock,
    log: (msg) => logs.push(msg),
  })

  return {
    ...handlers,
    storage,
    activations,
    logs,
    getActive: () => activeID,
    getReloads: () => reloads,
  }
}

describe("classify", () => {
  it("reads typed provider errors", () => {
    assert.equal(classify({ type: "provider.quota", message: "x" }), "quota")
    assert.equal(classify({ type: "provider.go-limit", message: "x" }), "quota")
    assert.equal(classify({ type: "provider.budget-limit", message: "x" }), "quota")
    assert.equal(classify({ type: "provider.rate-limit", message: "x" }), "rate-limit")
  })

  it("recognises the OpenCode Go usage cap message and response body", () => {
    const error = {
      type: "provider.unknown",
      message: "OpenCode Go usage limit reached (monthly, resets in 7d 22h). To keep going now, turn on Use balance",
    }
    assert.equal(classify(error), "quota")
    assert.equal(classify(new Error("OpenCode Go monthly usage limit reached. Switch to a free model")), "quota")
    assert.equal(
      classify({ type: "provider.unknown", message: "failed", response: { body: '{"message":"insufficient quota"}' } }),
      "quota",
    )
  })

  it("treats HTTP 429 and rate-limit wording as a rate limit", () => {
    assert.equal(classify({ type: "provider.unknown", message: "upstream", status: 429 }), "rate-limit")
    assert.equal(classify({ message: "Too Many Requests" }), "rate-limit")
  })

  it("never switches accounts on a free-tier limit", () => {
    assert.equal(classify({ type: "provider.free-limit", message: "daily limit reached" }), undefined)
  })

  it("leaves failures another account cannot fix alone", () => {
    assert.equal(classify({ type: "aborted", message: "rate limit" }), undefined)
    assert.equal(classify({ type: "provider.invalid-request", message: "bad schema" }), undefined)
    assert.equal(classify({ type: "provider.unsupported-operation", message: "unsupported" }), undefined)
    assert.equal(classify({ type: "provider.transport", message: "socket hang up" }), undefined)
    // Provider-wide overload and capacity errors are not account rate limits.
    assert.equal(classify({ type: "provider.overloaded", message: "Overloaded", status: 529 }), undefined)
    assert.equal(classify({ message: "The engine is at capacity" }), undefined)
    assert.equal(classify({ type: "provider.overloaded", message: "capacity reached" }), undefined)
    assert.equal(classify(undefined), undefined)
  })
})

describe("cooldownDurationMs", () => {
  it("uses retryAfterMs for quota errors when provided and falls back to settings", () => {
    const threeDays = 255_073_000
    assert.equal(cooldownDurationMs("quota", { retryAfterMs: threeDays }, DEFAULTS), threeDays)
    assert.equal(cooldownDurationMs("quota", {}, DEFAULTS), DEFAULTS.quotaCooldownMs)
  })

  it("respects rateLimitCooldownMs as a floor for rate-limit errors", () => {
    assert.equal(cooldownDurationMs("rate-limit", { retryAfterMs: 2_000 }, DEFAULTS), DEFAULTS.rateLimitCooldownMs)
    assert.equal(cooldownDurationMs("rate-limit", { retryAfterMs: 600_000 }, DEFAULTS), 600_000)
  })
})

describe("nextCredential", () => {
  const none = new Map<string, number>()

  it("moves to the account after the active one and wraps around", () => {
    assert.equal(nextCredential(accounts, "a", none, 0)?.id, "b")
    assert.equal(nextCredential(accounts, "c", none, 0)?.id, "a")
  })

  it("skips accounts that are cooling down", () => {
    assert.equal(nextCredential(accounts, "a", new Map([["b", 100]]), 50)?.id, "c")
    assert.equal(nextCredential(accounts, "a", new Map([["b", 100]]), 150)?.id, "b")
  })

  it("returns nothing when every other account is cooling down", () => {
    assert.equal(nextCredential(accounts, "a", new Map([["b", 100], ["c", 100]]), 50), undefined)
  })

  it("needs at least two accounts", () => {
    assert.equal(nextCredential(accounts.slice(0, 1), "a", none, 0), undefined)
  })

  it("starts from the first account when the active one is unknown", () => {
    assert.equal(nextCredential(accounts, undefined, none, 0)?.id, "a")
    assert.equal(nextCredential(accounts, "gone", none, 0)?.id, "a")
  })

  it("takes the second account when the first is cooling and the active one is unknown", () => {
    assert.equal(nextCredential(accounts, undefined, new Map([["a", 100]]), 50)?.id, "b")
    assert.equal(nextCredential(accounts, "gone", new Map([["a", 100], ["b", 100]]), 50)?.id, "c")
  })
})

describe("pickRecoveryCredential", () => {
  it("prefers a rate-limited credential over a quota-capped one", () => {
    const cooldowns: Record<string, CooldownEntry> = {
      a: { kind: "quota", until: 1_000_000 },
      b: { kind: "rate-limit", until: 500_000 },
      c: { kind: "quota", until: 200_000 },
    }
    assert.equal(pickRecoveryCredential(accounts, "a", cooldowns, 100)?.id, "b")
  })

  it("picks the earliest-resetting quota credential when all others are quota-capped", () => {
    const cooldowns: Record<string, CooldownEntry> = {
      a: { kind: "quota", until: 1_000_000 },
      b: { kind: "quota", until: 900_000 },
      c: { kind: "quota", until: 200_000 },
    }
    assert.equal(pickRecoveryCredential(accounts, "a", cooldowns, 100)?.id, "c")
  })

  it("considers the first saved account when the active one is unknown", () => {
    const cooldowns: Record<string, CooldownEntry> = {
      b: { kind: "quota", until: 200_000 },
    }
    assert.equal(pickRecoveryCredential(accounts, undefined, cooldowns, 100)?.id, "a")
    assert.equal(pickRecoveryCredential(accounts, "gone", cooldowns, 100)?.id, "a")
    const aQuota: Record<string, CooldownEntry> = {
      a: { kind: "quota", until: 200_000 },
      c: { kind: "quota", until: 900_000 },
    }
    assert.equal(pickRecoveryCredential(accounts, undefined, aQuota, 100)?.id, "b")
  })
})

describe("readSettings", () => {
  it("manages no integration until one is named", () => {
    assert.deepEqual(readSettings(undefined, {}), DEFAULTS)
    assert.deepEqual(DEFAULTS.integrations, [])
  })

  it("takes integrations from the environment", () => {
    assert.deepEqual(readSettings(undefined, { OPENCODE_FAILOVER_INTEGRATIONS: "opencode-go, openrouter" }).integrations, [
      "opencode-go",
      "openrouter",
    ])
  })

  it("prefers plugin options and ignores bad values", () => {
    const settings = readSettings(
      { integrations: ["opencode-go"], quotaCooldownMs: 1000, settleMs: -1, fallbackRetryDelayMs: 500 },
      {},
    )
    assert.deepEqual(settings.integrations, ["opencode-go"])
    assert.equal(settings.quotaCooldownMs, 1000)
    assert.equal(settings.settleMs, DEFAULTS.settleMs)
    assert.equal(settings.fallbackRetryDelayMs, 500)
  })
})

describe("createFailoverHandlers", () => {
  it("does not swallow fast quota errors after switching and recovers back to a rate-limited account", async () => {
    let now = 1_000_000
    const h = createHarness({ initialActive: "acct2", clock: () => now })

    // Attempt 1 on acct2 hits a transient 429 -> switches to acct1
    await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    now += 1_000
    const retry1: RetryEvent = {
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: { type: "provider.rate-limit", message: "too many requests", status: 429 },
      attempt: 2,
      decision: { retry: true, delay: 2000 },
    }
    await h.onRetry(retry1)
    assert.equal(h.getActive(), "acct1")
    assert.deepEqual(retry1.decision, { retry: true, delay: 0 })

    // Attempt 2 on acct1 fails 1.7s later (< settleMs!) with monthly quota cap
    now += 100
    await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    now += 1_700
    const retry2: RetryEvent = {
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: {
        type: "provider.go-limit",
        message: "OpenCode Go monthly usage limit reached.",
        status: 429,
        retryAfterMs: 255_073_000,
      },
      attempt: 3,
      decision: { retry: false },
    }
    await h.onRetry(retry2)
    // Must switch back to acct2 (not loop on acct1 via settleMs!) and retry once
    assert.equal(h.getActive(), "acct2")
    assert.deepEqual(retry2.decision, { retry: true, delay: DEFAULTS.fallbackRetryDelayMs })

    // Later transient 429 on acct2 must NOT switch back to monthly-capped acct1
    now += 3_000
    await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    now += 1_000
    const retry3: RetryEvent = {
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: { type: "provider.rate-limit", message: "too many requests", status: 429 },
      attempt: 2,
      decision: { retry: true, delay: 2000 },
    }
    await h.onRetry(retry3)
    assert.equal(h.getActive(), "acct2")
    assert.deepEqual(retry3.decision, { retry: true, delay: 2000 })
  })

  it("switches again when the new account is limited within the settle window", async () => {
    let now = 15_000_000
    const creds = [
      { id: "a", label: "Account A" },
      { id: "b", label: "Account B" },
      { id: "c", label: "Account C" },
    ]
    const h = createHarness({ credentials: creds, initialActive: "a", clock: () => now })
    await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    now += 100
    const first: RetryEvent = {
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: { type: "provider.go-limit", message: "usage limit reached", status: 429 },
      attempt: 2,
      decision: { retry: false },
    }
    await h.onRetry(first)
    assert.equal(h.getActive(), "b")
    assert.deepEqual(first.decision, { retry: true, delay: 0 })

    // The same session fails on b within settleMs: it is not a straggler, switch on to c.
    now += 100
    const second: RetryEvent = {
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: { type: "provider.go-limit", message: "usage limit reached", status: 429 },
      attempt: 3,
      decision: { retry: false },
    }
    await h.onRetry(second)
    assert.equal(h.getActive(), "c")
    assert.deepEqual(h.activations, ["b", "c"])
    assert.deepEqual(second.decision, { retry: true, delay: 0 })
    const state = (await h.storage.get("state:opencode-go")) as {
      cooldowns: Record<string, { kind: string }>
    }
    assert.equal(state.cooldowns["a"]?.kind, "quota")
    assert.equal(state.cooldowns["b"]?.kind, "quota")

    // Another session's straggler within settleMs still gets one retry with no switch.
    now += 100
    const straggler: RetryEvent = {
      sessionID: "s2",
      model: { providerID: "opencode-go" },
      error: { type: "provider.rate-limit", message: "too many requests", status: 429 },
      attempt: 1,
      decision: { retry: false },
    }
    await h.onRetry(straggler)
    assert.equal(h.getActive(), "c")
    assert.deepEqual(h.activations, ["b", "c"])
    assert.deepEqual(straggler.decision, { retry: true, delay: 0 })
  })

  it("coordinates across plugin instances so an in-flight straggler does not cool down the newly activated account", async () => {
    let now = 5_000_000
    const creds = [
      { id: "acct1", label: "OpenCode Go" },
      { id: "acct2", label: "OpenCode Go 2" },
    ]
    let activeID = "acct1"
    const store = new Map<string, unknown>()
    const sharedStorage: FailoverStorage = {
      async get(key) {
        return store.get(key)
      },
      async set(key, value) {
        store.set(key, structuredClone(value))
      },
    }
    const runtime = createRuntime()
    const makeLocation = () =>
      createFailoverHandlers({
        settings: { ...DEFAULTS, integrations: ["opencode-go"] },
        integration: {
          async get() {
            return { data: { connections: creds.map((c) => ({ type: "credential", id: c.id, label: c.label })) } }
          },
          connection: {
            async active() {
              return { type: "credential", id: activeID }
            },
          },
        },
        credential: {
          async activate({ credentialID }) {
            activeID = credentialID
          },
        },
        storage: sharedStorage,
        runtime,
        now: () => now,
        log: () => {},
      })

    const locA = makeLocation()
    const locB = makeLocation()

    // Both locations start requests while acct1 is active
    await locA.onModelRequest({ sessionID: "sA", model: { providerID: "opencode-go" } })
    await locB.onModelRequest({ sessionID: "sB", model: { providerID: "opencode-go" } })

    // Location B fails first and switches acct1 -> acct2
    now += 200
    const retryB: RetryEvent = {
      sessionID: "sB",
      model: { providerID: "opencode-go" },
      error: { type: "provider.go-limit", message: "OpenCode Go monthly usage limit reached.", retryAfterMs: 1_000_000 },
      attempt: 2,
      decision: { retry: false },
    }
    await locB.onRetry(retryB)
    assert.equal(activeID, "acct2")
    assert.deepEqual(retryB.decision, { retry: true, delay: 0 })

    // Location A's straggler from acct1 fails 150ms later; must NOT cool acct2!
    now += 150
    const retryA: RetryEvent = {
      sessionID: "sA",
      model: { providerID: "opencode-go" },
      error: { type: "provider.go-limit", message: "OpenCode Go monthly usage limit reached.", retryAfterMs: 1_000_000 },
      attempt: 2,
      decision: { retry: false },
    }
    await locA.onRetry(retryA)
    assert.equal(activeID, "acct2")
    assert.deepEqual(retryA.decision, { retry: true, delay: 0 })
  })

  it("stops cleanly when all accounts are quota-capped and keeps the earliest-resetting one active", async () => {
    let now = 2_000_000
    const h = createHarness({ initialActive: "acct1", clock: () => now })

    await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    now += 100
    const retry1: RetryEvent = {
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: { type: "provider.go-limit", message: "monthly usage limit reached", retryAfterMs: 3_600_000 },
      attempt: 2,
      decision: { retry: false },
    }
    await h.onRetry(retry1)
    assert.equal(h.getActive(), "acct2")
    assert.deepEqual(retry1.decision, { retry: true, delay: 0 })

    // acct2 also fails immediately (< settleMs) with a longer quota cap (2 days)
    now += 100
    await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    now += 500
    const retry2: RetryEvent = {
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: { type: "provider.go-limit", message: "monthly usage limit reached", retryAfterMs: 172_800_000 },
      attempt: 3,
      decision: { retry: false },
    }
    await h.onRetry(retry2)
    assert.deepEqual(retry2.decision, { retry: false })
    assert.equal(h.getActive(), "acct1")
  })

  it("persists quota cooldowns across server restarts", async () => {
    let now = 3_000_000
    const store = new Map<string, unknown>()
    const sharedStorage: FailoverStorage = {
      async get(key) {
        return store.get(key)
      },
      async set(key, value) {
        store.set(key, structuredClone(value))
      },
    }

    const firstBoot = createHarness({ initialActive: "acct1", storage: sharedStorage, clock: () => now })
    await firstBoot.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    now += 500
    await firstBoot.onRetry({
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: { type: "provider.go-limit", message: "monthly usage limit reached", retryAfterMs: 10_000_000 },
      attempt: 2,
      decision: { retry: false },
    })
    assert.equal(firstBoot.getActive(), "acct2")

    // New boot (fresh runtime, same persisted storage) sees acct2 rate-limited -> must not switch back to capped acct1
    now += 60_000
    const secondBoot = createHarness({ initialActive: "acct2", storage: sharedStorage, clock: () => now })
    await secondBoot.onModelRequest({ sessionID: "s2", model: { providerID: "opencode-go" } })
    const retryAfterRestart: RetryEvent = {
      sessionID: "s2",
      model: { providerID: "opencode-go" },
      error: { type: "provider.rate-limit", message: "rate limit", status: 429 },
      attempt: 2,
      decision: { retry: true, delay: 2000 },
    }
    await secondBoot.onRetry(retryAfterRestart)
    assert.equal(secondBoot.getActive(), "acct2")
    assert.deepEqual(retryAfterRestart.decision, { retry: true, delay: 2000 })
  })

  it("resets per-turn switch budget after a successful request", async () => {
    let now = 4_000_000
    const h = createHarness({ initialActive: "acct1", clock: () => now })

    // Burn 4 switches in turn 1
    for (let i = 0; i < 4; i++) {
      await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
      now += 1_000
      const retry: RetryEvent = {
        sessionID: "s1",
        model: { providerID: "opencode-go" },
        error: { type: "provider.rate-limit", status: 429, message: "429" },
        attempt: i + 2,
        decision: { retry: false },
      }
      await h.onRetry(retry)
      assert.equal(retry.decision.retry, true)
      now += DEFAULTS.rateLimitCooldownMs + 1_000
    }

    // Attempt 5 in the same failing turn hits the budget cap (credentials.length * 2 = 4)
    await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    const capped: RetryEvent = {
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: { type: "provider.rate-limit", status: 429, message: "429" },
      attempt: 6,
      decision: { retry: false },
    }
    await h.onRetry(capped)
    assert.equal(capped.decision.retry, false)

    // A successful request (two consecutive onModelRequest calls without onRetry) resets the turn budget
    now += DEFAULTS.rateLimitCooldownMs + 1_000
    await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    await h.onModelRequest({ sessionID: "s1", model: { providerID: "opencode-go" } })
    const freshTurn: RetryEvent = {
      sessionID: "s1",
      model: { providerID: "opencode-go" },
      error: { type: "provider.rate-limit", status: 429, message: "429" },
      attempt: 2,
      decision: { retry: false },
    }
    await h.onRetry(freshTurn)
    assert.equal(freshTurn.decision.retry, true)
  })
  it("does nothing for a provider the user has not opted in", async () => {
    const h = createHarness({ settings: { integrations: [] } })
    await h.onModelRequest({ sessionID: "s", model: { providerID: "opencode-go" } })
    const event: RetryEvent = {
      sessionID: "s",
      model: { providerID: "opencode-go" },
      error: { type: "provider.quota", message: "quota exceeded" },
      attempt: 1,
      decision: { retry: false },
    }
    await h.onRetry(event)
    assert.deepEqual(h.activations, [])
    assert.deepEqual(event.decision, { retry: false })
  })

  it("never retries an account sooner than its provider's retryAfterMs", async () => {
    let now = 9_000_000
    const h = createHarness({ initialActive: "acct2", clock: () => now })
    await h.onModelRequest({ sessionID: "s", model: { providerID: "opencode-go" } })
    now += 1_000
    const limited: RetryEvent = {
      sessionID: "s",
      model: { providerID: "opencode-go" },
      error: { type: "provider.rate-limit", message: "too many requests", status: 429, retryAfterMs: 60_000 },
      attempt: 1,
      decision: { retry: false },
    }
    await h.onRetry(limited)
    assert.equal(h.getActive(), "acct1")

    await h.onModelRequest({ sessionID: "s", model: { providerID: "opencode-go" } })
    now += 2_000
    const capped: RetryEvent = {
      sessionID: "s",
      model: { providerID: "opencode-go" },
      error: { type: "provider.quota", message: "quota exceeded", retryAfterMs: 3_600_000 },
      attempt: 2,
      decision: { retry: false },
    }
    await h.onRetry(capped)
    // acct2 asked for 60 s and only 2 s have passed: no retry may be scheduled before then.
    if (capped.decision.retry) assert.ok(capped.decision.delay >= 58_000, `retry scheduled after ${capped.decision.delay} ms`)
  })

  it("waits out a short provider retryAfterMs before retrying a rate-limited account", async () => {
    let now = 12_000_000
    const h = createHarness({ initialActive: "acct2", clock: () => now, settings: { fallbackRetryDelayMs: 5_000 } })
    await h.onModelRequest({ sessionID: "s", model: { providerID: "opencode-go" } })
    now += 1_000
    await h.onRetry({
      sessionID: "s",
      model: { providerID: "opencode-go" },
      error: { type: "provider.rate-limit", message: "too many requests", status: 429, retryAfterMs: 4_000 },
      attempt: 1,
      decision: { retry: false },
    })
    await h.onModelRequest({ sessionID: "s", model: { providerID: "opencode-go" } })
    now += 1_000
    const capped: RetryEvent = {
      sessionID: "s",
      model: { providerID: "opencode-go" },
      error: { type: "provider.quota", message: "quota exceeded", retryAfterMs: 3_600_000 },
      attempt: 2,
      decision: { retry: false },
    }
    await h.onRetry(capped)
    assert.equal(h.getActive(), "acct2")
    assert.equal(capped.decision.retry, true)
    // At least the 3 s the provider still asks for, at most the configured 5 s.
    if (capped.decision.retry) assert.ok(capped.decision.delay >= 3_000 && capped.decision.delay <= 5_000, `delay ${capped.decision.delay}`)
  })
})
