# opencode-account-failover

An [OpenCode](https://opencode.ai) 2 plugin for people who hold more than one
account with the same provider, each of which they own or are authorized to
use: for example a personal account and one paid for by an employer or a
client. When the active account is rate-limited or reaches its usage cap, the
plugin makes the next of those accounts active and retries the same request on
the same model, so the session continues on an account that still has quota.

## Acceptable use

Use it only with accounts that belong to you or that you are explicitly
authorized to use, and only where the provider's terms allow you to hold and
switch between them. Many subscription plans allow one account per person;
holding several to get past a per-person limit breaks those terms. Do not use
the plugin to share or pool accounts between people, to rotate accounts in
order to avoid a provider's limits, or with free tiers. Read your provider's
terms before you add a second account.

The plugin is built to stay inside provider limits. The items marked
*unreleased* are on the `dev` branch and not yet in version 0.1.0.

- It does nothing until you name the providers it may manage (*unreleased*).
- It never switches accounts on a free-tier limit (`provider.free-limit`,
  *unreleased*).
- An account that failed is not used again until its cooldown ends, and never
  sooner than the provider's own `retryAfterMs` (*unreleased*).
- Retries are bounded: a session stops after two full passes through your
  accounts, and every other failure is left to OpenCode.

## How it works

OpenCode 2 can save several accounts for one provider (`opencode auth login`
adds one, `opencode auth switch` picks the active one). The plugin hooks the
session retry step:

1. A request fails on a provider you named. The plugin acts only on account
   limits: errors typed `provider.quota` or `provider.rate-limit`, HTTP 429, or
   a provider message such as "usage limit reached". Free-tier limits and every
   other failure are left to OpenCode.
2. The failing account is put on a cooldown: 60 minutes after a usage cap,
   5 minutes after a rate limit, or longer when the provider's `retryAfterMs`
   asks for more.
3. The next saved account that is not cooling down becomes active, and the
   request is retried at once. The switch is global, so every session moves to
   the fresh account together.
4. When every account is cooling down, the plugin steps aside and you see the
   provider's own error. The one exception: if the request hit a usage cap and
   another account is only rate-limited, it retries that account once, after
   at least the wait its provider asked for and at most `fallbackRetryDelayMs`;
   if the provider asked for longer, it does not retry.

Switches are serialized per provider, so sessions that fail at the same moment
advance the account once instead of skipping one. A session stops being
retried after two full passes through your accounts.

Each switch is logged to OpenCode's log:

```text
[account-failover] <provider>: quota on Personal; switched to Work
```

## Install

Requires OpenCode 2.2 or later.

1. Check that the provider's terms allow you to hold the accounts you intend to
   use, then save the second one:

   ```bash
   opencode auth login <provider>
   opencode auth list          # both accounts should be listed
   ```

2. Copy the plugin into your global plugin folder:

   ```bash
   curl -fsSL -o ~/.config/opencode/plugins/account-failover.ts \
     https://raw.githubusercontent.com/LucianoNeryDev/opencode-account-failover/main/src/account-failover.ts
   ```

3. Name the providers the plugin may manage (see [Configure](#configure)), for
   example in the environment of the OpenCode server:

   ```bash
   export OPENCODE_FAILOVER_INTEGRATIONS=<provider>
   ```

4. Restart the background server so it loads the plugin:

   ```bash
   opencode service restart
   ```

   Any other OpenCode server you run, such as one started by an editor, loads
   it the next time it starts.

## Configure

- `OPENCODE_FAILOVER_INTEGRATIONS=<provider>,<provider>` names the providers
  whose saved accounts the plugin may switch between. Unset, it manages none
  and logs a reminder at startup. (Unreleased: version 0.1.0 managed every
  provider with two or more accounts when this was unset.)
- Loaded as a package with options, it also reads `integrations`,
  `quotaCooldownMs`, `rateLimitCooldownMs`, `settleMs` (fallback straggler
  window when a request's active credential was not captured before sending;
  a session that just switched accounts is not a straggler; default
  20 seconds), and `fallbackRetryDelayMs` (the longest wait before
  retrying a merely rate-limited account when every alternative is
  quota-exhausted; never shorter than that provider's `retryAfterMs`, and no
  retry when the provider asks for longer; default 2 seconds).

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
