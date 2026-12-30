# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-30

### Changed

- The plugin manages only the providers named in `integrations` or
  `OPENCODE_FAILOVER_INTEGRATIONS`. When none is named it does nothing and logs
  a reminder; 0.1.0 managed every provider with two or more accounts.
- Free-tier limits (`provider.free-limit`) never trigger a switch.
- The README states who the plugin is for and what it must not be used for:
  only accounts the user owns or is authorized to use, within the provider's
  terms, and never to share accounts or get past a provider's limits.

### Fixed

- Provider-wide overload errors (Anthropic 529 "Overloaded", "at capacity",
  "capacity reached") no longer count as an account rate limit: the plugin
  cooled healthy accounts and rotated for nothing. Only `provider.rate-limit`,
  HTTP 429 and rate-limit or "too many requests" wording trigger a switch.
- After a session itself switched accounts, a failure on the new account
  within `settleMs` was taken for a straggler retry, so it cooled nothing and
  tried no further account until the retry budget ran out. A session that
  took the switch, or already used its settle retry since the last switch, is
  no longer treated as a straggler and moves on to the next account;
  stragglers from other sessions still get one retry without a switch.
- When the active connection had no matching saved account (no active
  credential, or an API key connection), failover skipped the first saved
  account and tried the second first, in both the next-account choice and the
  recovery choice. It now starts from the first saved account.
- When every other account was cooling down, the recovery retry on a
  rate-limited account fired after at most `fallbackRetryDelayMs` (2 s) even
  if that account's provider had asked for a longer `retryAfterMs`. The
  provider's wait is now a floor, and no retry is made when it exceeds
  `fallbackRetryDelayMs`.
- Stop treating post-switch failures on the newly activated account as
  stragglers from the previous account by recording the active credential on
  `model.request` and comparing it on `retry`.
- Persist account cooldowns and last-switch state via plugin storage and
  serialize switches process-wide across OpenCode locations so concurrent
  worktrees and restarts respect existing quota caps and never cool down a
  healthy replacement from an in-flight straggler.
- Respect `retryAfterMs` on provider quota and rate-limit errors, recognize
  `provider.go-limit` and `error.response.body`, and recover back to a merely
  rate-limited account (after `fallbackRetryDelayMs`) instead of stranding
  sessions on a quota-exhausted account.

## [0.1.0] - 2026-12-10

### Added

- Switch to the next saved account when the active one hits a rate limit or a
  usage cap, and retry the same request on the same model.
- Per-account cooldowns (60 minutes after a usage cap, 5 minutes after a rate
  limit), serialized switches per provider, and a limit of two passes through
  the accounts per session.
- `OPENCODE_FAILOVER_INTEGRATIONS` and package options to limit the providers
  and tune the timings.

[0.2.0]: https://github.com/LucianoNeryDev/opencode-account-failover/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/LucianoNeryDev/opencode-account-failover/releases/tag/v0.1.0
