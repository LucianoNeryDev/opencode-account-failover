import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { classify, DEFAULTS, nextCredential, readSettings } from "../src/account-failover.ts"

const accounts = [
  { id: "a", label: "Account A" },
  { id: "b", label: "Account B" },
  { id: "c", label: "Account C" },
]

describe("classify", () => {
  it("reads typed provider errors", () => {
    assert.equal(classify({ type: "provider.quota", message: "x" }), "quota")
    assert.equal(classify({ type: "provider.rate-limit", message: "x" }), "rate-limit")
  })

  it("recognises the OpenCode Go usage cap message", () => {
    const error = {
      type: "provider.unknown",
      message: "OpenCode Go usage limit reached (monthly, resets in 7d 22h). To keep going now, turn on Use balance",
    }
    assert.equal(classify(error), "quota")
    assert.equal(classify(new Error("OpenCode Go monthly usage limit reached. Switch to a free model")), "quota")
  })

  it("treats HTTP 429 and rate-limit wording as a rate limit", () => {
    assert.equal(classify({ type: "provider.unknown", message: "upstream", status: 429 }), "rate-limit")
    assert.equal(classify({ message: "Too Many Requests" }), "rate-limit")
  })

  it("leaves failures another account cannot fix alone", () => {
    assert.equal(classify({ type: "aborted", message: "rate limit" }), undefined)
    assert.equal(classify({ type: "provider.invalid-request", message: "bad schema" }), undefined)
    assert.equal(classify({ type: "provider.transport", message: "socket hang up" }), undefined)
    assert.equal(classify(undefined), undefined)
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
    assert.equal(nextCredential(accounts, undefined, none, 0)?.id, "b")
    assert.equal(nextCredential(accounts, "gone", none, 0)?.id, "b")
  })
})

describe("readSettings", () => {
  it("defaults to every integration", () => {
    assert.deepEqual(readSettings(undefined, {}), DEFAULTS)
  })

  it("takes integrations from the environment", () => {
    assert.deepEqual(readSettings(undefined, { OPENCODE_FAILOVER_INTEGRATIONS: "opencode-go, openrouter" }).integrations, [
      "opencode-go",
      "openrouter",
    ])
  })

  it("prefers plugin options and ignores bad values", () => {
    const settings = readSettings({ integrations: ["opencode-go"], quotaCooldownMs: 1000, settleMs: -1 }, {})
    assert.deepEqual(settings.integrations, ["opencode-go"])
    assert.equal(settings.quotaCooldownMs, 1000)
    assert.equal(settings.settleMs, DEFAULTS.settleMs)
  })
})
