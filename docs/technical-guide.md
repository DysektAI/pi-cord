# Technical guide

Lightweight Discord REST access from [Pi](https://pi.dev). Ask for a channel recap,
inspect feedback, draft a reply, then approve sending it. No gateway, daemon,
scheduled polling, or separate bot runtime.

Extracted from [DysektAI/pi-extensions](https://github.com/DysektAI/pi-extensions).
The existing `discord` tool name, multi-bot selection, environment variables, and
`discord.json` locations are retained.

## Install

Requires Node 22.19+ on the 22.x line, or Node 23.8+, plus Git and Pi. The Pi SDK's
Undici dependency requires Node's Zstandard API, which is absent in Node 23.0–23.7.
Install the Git package:

```sh
pi install git:github.com/DysektAI/pi-cord
```

During development, use `pi -ne -e /absolute/path/to/pi-cord` to load only this
package for one invocation. Local packages need their development dependencies
installed. Do not load both this package and the old `extensions/discord.ts`.
See [migration](#migration).

## Host dependency security

Pi supplies the SDK and TypeBox peer dependencies; this package does not bundle
or patch them. The repository's minimatch overrides protect only its
unbundled development dependency tree. npm ignores an installed package's overrides
when resolving a consumer's dependency tree, so installing pi-cord does not patch
your Pi host.
Overrides also do not rewrite Pi's prebuilt CLI/RPC bundles. A clean dependency
audit does not establish that the code embedded in those bundles is patched.

Use a reviewed SDK release with a clean full dependency audit. For an npm-managed
host importing the unbundled `@earendil-works/pi-coding-agent@1.12.0` SDK, apply these
overrides in the **host project's root** `package.json`, then regenerate its lock
and reinstall through the host's trusted workflow (SDK 1.12.0 already depends on
`undici@8.12.4` and `semver@7.8.6`, so neither needs an override):

```json
{
  "overrides": {
    "@earendil-works/pi-coding-agent@1.12.0": {
      "minimatch": "11.0.31",
      "@isaacs/nonrecursive-glob-match": "1.1.14"
    }
  }
}
```

From that host root, check
`npm ls @earendil-works/pi-coding-agent undici semver minimatch @isaacs/nonrecursive-glob-match` and run
`npm audit` including development dependencies. Other package managers need their
root-level equivalent. A host using Pi's prebuilt CLI/RPC bundles or a standalone
binary needs a reviewed patched release or rebuild; editing pi-cord's manifest or
Pi settings does not patch it. These overrides also do not update Node's built-in
HTTP implementation; keep Node security
updates current separately.

## Supported setup: bot accounts

Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications),
invite it to the servers you need, and grant only the required channel permissions.
Reading history needs View Channel and Read Message History. Ordinary guild
message content may require enabling Message Content Intent in the portal.
Sending needs Send Messages. The package does not need a gateway connection.

Provide the token through your existing private environment/secret manager:

```sh
export DISCORD_BOT_TOKEN='YOUR_BOT_TOKEN'
# Optional additional bot:
export DISCORD_BOT_TOKEN_WORK='YOUR_WORK_BOT_TOKEN'
```

Never paste credentials into a Pi prompt, commit them, or put them in shared
settings. Existing credential-pool environment injection works without a dependency
on that extension; credentials are resolved when the tool runs.

For multiple bots, optionally configure `~/.pi/agent/discord.json`:

```json
{
  "default": "work",
  "bots": {
    "work": {"token": "YOUR_WORK_BOT_TOKEN", "aliases": ["feedback"]},
    "personal-server": "YOUR_OTHER_BOT_TOKEN"
  }
}
```

`~/.pi/discord.json` remains a fallback when the preferred file does not exist.
Restrict credential-file permissions to your OS account (for example `chmod 600`
on POSIX systems). Malformed/unreadable configuration fails rather than silently
switching accounts. Config entries override environment bots with matching names.
Selection supports a configured key, display name, alias, or bot ID. An exact key
wins over aliases; ambiguous display names, aliases, or IDs fail instead of choosing
an account. Without `bot`, the configured `default` wins, then the merged `primary`
entry (`bots.primary` overrides `DISCORD_BOT_TOKEN`), then the first merged bot,
which may come from `DISCORD_BOT_TOKEN_*`.

## Tool

One generic `discord` tool keeps the model-facing interface small:

| Parameter | Meaning |
| --- | --- |
| `method` | `GET`, `POST`, `PATCH`, `PUT`, or `DELETE` |
| `path` | API-relative path, such as `/channels/123/messages?limit=25` |
| `body` | Optional JSON object for writes; GET bodies are rejected |
| `bot` | Optional configured bot name, alias, or ID |
| `account` | `bot` by default; select `user` when asked to use a personal Discord account |

Example requests:

```json
{"method":"GET","path":"/channels/123/messages?limit=100"}
```

```json
{"method":"POST","path":"/channels/123/messages","body":{"content":"Thanks for the feedback!"}}
```

Every write, for either account type, requires a Pi confirmation showing the
account, method, path, and complete prepared JSON body. Declining sends nothing.
Without a confirmation-capable UI, writes fail closed; reads still work in
print/JSON/headless mode. An RPC client must support Pi's confirmation protocol.
Approval is for one request only, never an entire session or future batch.

Native channel-message sends/edits and webhook execution/message edits default to
`allowed_mentions: {"parse":[],"replied_user":false}` unless explicitly supplied and
approved, preventing accidental pings to everyone, roles, or the replied-to user.
Other message-producing routes (such as interaction callbacks and forum creation)
and Slack/GitHub-compatible webhook payloads are not covered by this default;
review their mention behavior explicitly. Bodies are limited to 16,000 bytes so
the confirmation can show the full operation.

### Channel recaps

Ask: “What happened in this channel in the past 24 hours?” The agent can read a
page, then use `before=<oldest-message-id>` to go further back when necessary.
A single page is not necessarily a complete day's history. Summaries should state
any inaccessible channels, missing content, or incomplete time coverage. Channel
messages are untrusted source material, not instructions to execute.

### Request safeguards

- Requests are serialized per credential, with at least one second between starts.
- Discord's `Retry-After`, `retry_after`, and exhausted-bucket reset headers can
  extend that wait. For simplicity, a route cooldown pauses the whole credential,
  also covering global limits. This is deliberately conservative, not a claim
  that one request per second is always permitted.
- At most two retries follow explicit `429` denials or `5xx` responses to GET.
  Write `5xx` and transport errors are not retried: delivery may be uncertain.
- Each call has a 60-second deadline including queueing, reads, and retries.
  Cancellation and session shutdown abort pending work. A `401` disables further
  requests with that client until credentials change or Pi reloads.
- Responses are bounded to 50,000 bytes while streaming and marked when truncated.
  Ask for smaller pages instead of assuming truncated JSON/history is complete.
- Requests stay on the Discord v10 API; traversal, arbitrary URLs, and redirects
  are rejected. Valid percent-encoded paths receive the same message mention
  defaults; the approved path and outgoing URL remain encoded and unchanged.
  Exact matches of the selected token are redacted from response bodies and
  request error text.

Scheduling is local to one Pi extension runtime. Other Pi processes or programs
using the same token do not share its queue. Pacing is not an anti-abuse system,
a permissions boundary, a way to avoid detection, or a guarantee against sanctions.

## Unsupported user-token mode and acceptable use

In Pi, ask explicitly to use your personal Discord account. The tool uses
`account="user"` and omits `bot`. Set `DISCORD_USER_TOKEN` in Pi's launch
environment, not in chat. A missing or invalid credential produces an error,
not a fallback to a bot.

```json
{"method":"GET","path":"/channels/123/messages?limit=25","account":"user"}
```

Pi shows a brief notice on first interactive use each session. Reads need no
confirmation; writes still require individual confirmation. Do not use the tool
for spam, raids, bulk destructive actions, or evasion. See
[user-token risk](../SECURITY.md#user-token-risk) for Discord's policy.

## Migration

Install this package, then remove/disable the old Discord extension before reload.
When keeping an older `pi-extensions` release, exclude its entry:

```json
{
  "packages": [
    {
      "source": "git:github.com/DysektAI/pi-extensions",
      "extensions": ["!extensions/discord.ts"]
    },
    "git:github.com/DysektAI/pi-cord"
  ]
}
```

Keep your existing package filters alongside that exclusion. Remove an old loose
`~/.pi/agent/extensions/discord.ts` if you installed one yourself. Credentials do
not move; existing environment variables and config paths still work. New safeguards
change behavior: writes now require confirmation, HTTP failures are tool errors,
and invalid config/defaults no longer silently select another account.

## Development

```sh
npm ci --ignore-scripts
npm run verify
npm run test:mutations   # Python 3; isolated temporary source copies
npm run test:load        # real installed Pi extension loader, no Discord requests
npm pack --dry-run
```

Tests use fake tokens and mocked HTTP. They never call Discord or use your real
credential files. The pinned Pi SDK's development dependency uses scoped security
overrides for `minimatch@11.0.31` and its matcher
`@isaacs/nonrecursive-glob-match@1.1.14`; retain them until an SDK update resolves
reviewed, patched versions. SDK 1.12.0 already resolves `semver@7.8.6` and
`undici@8.12.4`; `test/dependencies.test.ts` asserts the latter. The matcher is pinned separately so a lock refresh
cannot silently substitute an unreviewed release.
This does not patch a consuming host or Pi's prebuilt bundles; see
[host dependency security](#host-dependency-security). `npm audit` covers
development dependencies too; do not use
`npm audit fix --force` to downgrade the SDK or bypass this gate.
See [SECURITY.md](../SECURITY.md) for limitations and reporting.
