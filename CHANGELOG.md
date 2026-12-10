# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-10

### Added

- Switch to the next saved account when the active one hits a rate limit or a
  usage cap, and retry the same request on the same model.
- Per-account cooldowns (60 minutes after a usage cap, 5 minutes after a rate
  limit), serialized switches per provider, and a limit of two passes through
  the accounts per session.
- `OPENCODE_FAILOVER_INTEGRATIONS` and package options to limit the providers
  and tune the timings.

[Unreleased]: https://github.com/LucianoNeryDev/opencode-account-failover/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/LucianoNeryDev/opencode-account-failover/releases/tag/v0.1.0
