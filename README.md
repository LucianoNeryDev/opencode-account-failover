# opencode-account-failover

An [OpenCode](https://opencode.ai) 2 plugin that keeps you working when one
account runs out. When the active account hits a rate limit or a usage cap, it
makes your next saved account the active one and retries the same request on
the same model. Nothing to configure beyond signing in to more than one account.

It was written for OpenCode Go, whose monthly and 5-hour caps stop a session
mid-task, but it works for any provider with two or more saved accounts.

## How it works

OpenCode 2 can save several accounts for one provider (`opencode auth login`
adds one, `opencode auth switch` picks the active one). The plugin hooks the
session retry step:

1. A request fails. The plugin acts only on account limits: errors typed
   `provider.quota` or `provider.rate-limit`, HTTP 429, or a provider message
   such as "usage limit reached". Every other failure is left to OpenCode.
2. The failing account is put on a cooldown: 60 minutes after a usage cap,
   5 minutes after a rate limit.
3. The next saved account that is not cooling down becomes active, and the
   request is retried at once. The switch is global, so every session moves to
   the fresh account together.
4. When every account is cooling down, the plugin steps aside and you see the
   provider's own error.

Switches are serialized per provider, so sessions that fail at the same moment
advance the account once instead of skipping one. A session stops being
retried after two full passes through your accounts.

Each switch is logged to OpenCode's log:

```text
[account-failover] opencode-go: quota on OpenCode Go; switched to OpenCode Go 2
```

## Install

Requires OpenCode 2.2 or later.

1. Save a second account for the provider. For OpenCode Go:

   ```bash
   opencode auth login opencode-go
   opencode auth list          # both accounts should be listed
   ```

2. Copy the plugin into your global plugin folder:

   ```bash
   curl -fsSL -o ~/.config/opencode/plugins/account-failover.ts \
     https://raw.githubusercontent.com/LucianoNeryDev/opencode-account-failover/main/src/account-failover.ts
   ```

3. Restart the background server so it loads the plugin:

   ```bash
   opencode service restart
   ```

   Any other OpenCode server you run, such as one started by an editor, loads
   it the next time it starts.

## Configure

The defaults need no changes. Two ways to adjust them:

- `OPENCODE_FAILOVER_INTEGRATIONS=opencode-go,openrouter` limits the plugin to
  those providers. Unset, it manages every provider with two or more accounts.
- Loaded as a package with options, it also reads `integrations`,
  `quotaCooldownMs`, `rateLimitCooldownMs`, `settleMs` (fallback straggler
  window when a request's active credential was not captured before sending;
  default 20 seconds), and `fallbackRetryDelayMs` (backoff before retrying a
  merely rate-limited account when every alternative is quota-exhausted;
  default 2 seconds).

## Check your provider's terms

Some providers do not allow several accounts to be used to get past their
limits. Read your provider's terms before adding a second account.

## Development

```bash
npm install
npm run check    # typecheck and tests
```

The tests cover the error classifier, the account rotation and the settings,
with Node's built-in test runner. Node 23.6 or later runs the TypeScript
directly.

## License

MIT. If you use it, a credit to [Luciano Nery](https://lucianonery.dev) is
appreciated.
