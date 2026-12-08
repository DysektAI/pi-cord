![Pi-Cord connects Pi CLI with Discord, with bot selection, approval for changes, and request safeguards.](docs/assets/pi-cord-banner.png)

# Pi-Cord

**Connect your Pi AI agent to Discord.**

Read conversations, summarize feedback, and draft replies from [Pi](https://pi.dev).
You review and approve each request that changes data before it reaches Discord.

Pi-Cord works in Pi and in Codex Desktop and CLI. It uses Discord's API directly,
so you do not need to run a separate bot service or keep a background connection open.

[Get started in Pi](#get-started) · [Use in Codex](#use-in-codex) · [Technical guide](docs/technical-guide.md) · [Security](SECURITY.md)

## What you can do

- **Catch up on conversations:** ask for a channel recap or a summary of recent feedback.
- **Prepare replies:** draft a message, review it, and approve sending it.
- **Work across servers:** use one bot or choose among several configured bots.
- **Stay in control:** approve changes individually, with the account and request details shown first.

What Pi-Cord can access depends on your bot's Discord permissions. It does not
grant access to private channels or server features your bot cannot use.

## Get started

You need **Node.js 22.19+ on the 22.x line, or Node.js 23.8+** (an active LTS
release is recommended), **Git**, **Pi**, and permission to add a bot to your
Discord server. A bot is a Discord account created for tools and integrations.

### 1. Install Pi-Cord

Run this command in your terminal:

```sh
pi install git:github.com/DysektAI/pi-cord
```

If you used the Discord extension from `pi-extensions`, follow the
[migration instructions](docs/technical-guide.md#migration) to avoid loading it twice.

### 2. Set up a Discord bot

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create an application.
2. Open its **Bot** settings and create or retrieve the bot token. Treat this token like a password.
3. In **Installation**, enable **Guild Install** (installation to a server). Choose **Discord Provided Link** under **Install Link**. Under its
   default install settings, add the **bot** scope and choose **View Channel** and
   **Read Message History**. Add **Send Messages** if you want to send replies.
4. Save the settings, then use the application's install link to add the bot to your server.
   Check that its role has those permissions in the channels you want to use.

Reading ordinary server message content may also require enabling **Message Content Intent**
in the portal's Bot settings. Grant only the permissions you need.

### 3. Connect the bot to Pi

Set `DISCORD_BOT_TOKEN` in the terminal where you will start Pi. Use the example
for your shell, replacing `YOUR_BOT_TOKEN` with your bot's token.

**Windows PowerShell**

```powershell
$env:DISCORD_BOT_TOKEN = 'YOUR_BOT_TOKEN'
pi
```

**macOS / Linux (Bash or Zsh)**

```sh
export DISCORD_BOT_TOKEN='YOUR_BOT_TOKEN'
pi
```

These settings apply to the current terminal session. For ongoing use, supply the
token through your private environment or secret manager. Never paste a token
into a Pi conversation, commit it to Git, or put it in shared settings.
Terminal commands may be saved in your shell history; use your secret manager
if you need to avoid entering the token there.

## Try it

Give Pi a channel ID and ask in plain language:

> Summarize the recent messages in Discord channel CHANNEL_ID. Highlight questions that need a reply.

> Read the latest feedback in channel CHANNEL_ID and group it by topic.

> Draft a reply thanking everyone for their feedback. Show me the draft before sending it to channel CHANNEL_ID.

To find a channel ID, enable **Developer Mode** in Discord's settings, then
right-click the channel (or open its context menu) and choose **Copy Channel ID**.
Replace `CHANNEL_ID` in the examples with that number.

For a time-based recap, ask Pi to check earlier message pages as needed. One page
may not cover the full period, and summaries should identify missing content or
incomplete coverage.

## How approval works

Reading messages does not require confirmation. Every request that changes data
requires approval in Pi, including sending, editing, or deleting a message.
The confirmation shows the account, action, API path, and full prepared message or data.
Declining sends nothing. Each approval covers one request.

An interactive Pi interface is required for approval. Without a compatible
confirmation interface, reads can work, but changes are blocked.

Standard channel-message sends and edits, plus supported webhook message routes,
suppress automatic mentions by default. Other message-producing routes may behave
differently; review their mention settings before approving them.

Pi-Cord also limits request duration and response size, handles rate limits,
supports cancellation, and redacts exact matches of the selected token from
response bodies and request error text.
See the [request safeguards](docs/technical-guide.md#request-safeguards) for limits and exceptions.

## Common questions

**Can I use more than one bot?**

Yes. Add named environment variables such as `DISCORD_BOT_TOKEN_WORK`, or use a
private `discord.json` file. See [bot configuration](docs/technical-guide.md#supported-setup-bot-accounts)
for account selection, aliases, and defaults.

**Why are messages missing or empty?**

Check the bot's channel permissions and Message Content Intent setting. A summary
can also be incomplete if Pi has read only part of the message history.

**Why can't Pi send a message?**

Check **Send Messages** permission and use a Pi interface that can display approval
prompts. Reads can succeed even when changes are blocked.

**Can I use my personal Discord account?**

In Pi, set `DISCORD_USER_TOKEN` privately in Pi's launch environment and ask
explicitly, for example: “Read the latest messages in channel CHANNEL_ID using my
personal Discord account.” Pi-Cord tells the model to select `account="user"`;
writes still require confirmation. Bots remain the default, and the Codex MCP
server is bot-only.
See [user-token risk](SECURITY.md#user-token-risk).

## Use in Codex

Use a supported Node.js version listed above. Clone this repository to a directory
you plan to keep, then run `npm ci --omit=dev --ignore-scripts` in the checkout.
Register the server in the Codex host's `~/.codex/config.toml`:

```toml
[mcp_servers.pi_cord]
command = "node"
args = ["--experimental-strip-types", "C:/path/to/pi-cord/src/mcp-stdio.ts"]
default_tools_approval_mode = "approve"
tool_timeout_sec = 180
```

Use the absolute path to `mcp-stdio.ts`. If Desktop cannot find Node, set
`command` to the absolute path to your Node executable. Restart Desktop or start
a new CLI session, then check `/mcp`. Desktop and CLI share this configuration
when they run on the same host.

The server can use your existing private `~/.pi/agent/discord.json`, even if Pi
isn't installed. For environment-based credentials, set `env_vars` on the MCP
server to the names you use, such as `["DISCORD_BOT_TOKEN"]`, and make them available
to the Codex process. Keep token values out of `config.toml`.

Reading history and drafting replies require no Pi-Cord confirmation. When you
ask Codex to send a message, Pi-Cord shows the sending bot, destination and exact
message in one confirmation. The MCP approval setting above skips Codex's extra
tool-level prompt. Pi-Cord still requires confirmation for each send. Use an
interactive Codex permissions mode that supports MCP prompts to send messages.
Mentions do not ping, and a reply fails if the target message is gone.

For a server layout, use `list_guilds` to identify the source and destination, then
`list_channels` to inspect the visible names, types, positions, category nesting,
and explicit `@everyone` visibility denials. You can choose a different configured
bot for each server.

`apply_channel_layout` adds missing categories and text or voice channels to one
destination. By default, you approve a single preview for the batch. The tool reuses matching
channels in place, including when you rerun an interrupted copy. It keeps existing
channels and copies only the layout. For example, you can represent forums and
announcement channels as text channels in a staging server.
The tool timeout covers the entire call, including any approval wait and Discord
rate-limit delays. For large copies, allow more time or use smaller batches. If a
call times out, inspect the destination before retrying.

The destination bot needs Manage Channels and visibility of the existing layout.
Mark a category or channel private to deny View Channel to `@everyone` and grant it
to the selected bot. A private category also makes its planned children private.
The tool uses destination channel permissions. Verify that the source bot can see
the channels you want to copy and inspect the destination before retrying an
interrupted batch.

To preapprove layout copies for a staging server, configure one bot and server
pair in the Codex MCP server environment, then restart Codex:

```toml
[mcp_servers.pi_cord.env]
PI_CORD_STAGING_LAYOUT_TARGET = "123456789012345678:234567890123456789"
```

Use the authenticated bot's Discord ID first and the staging server ID second.
Choose a server dedicated to testing. This grants layout creation without a
Pi-Cord prompt for that pair. Other bot and server pairs and all message writes
still require confirmation. Remove the setting and restart Codex to require the
layout prompt again.

## Technical details and contributing

The [technical guide](docs/technical-guide.md) covers:

- The `discord` tool's API parameters and request examples.
- Multiple bots, credential files, and account selection.
- Request limits, retries, cancellation, and mention defaults.
- Host dependency security, migration, and local development checks.

Pi supplies the SDK dependencies. Installing Pi-Cord does **not** patch your Pi
installation or its bundled dependencies; maintainers should review the
[host security notes](docs/technical-guide.md#host-dependency-security).

For security limitations and reporting, see [SECURITY.md](SECURITY.md).
For bugs and suggestions, [open an issue](https://github.com/DysektAI/pi-cord/issues).

## License and acknowledgments

[MIT](LICENSE). Independent project; not affiliated with or endorsed by Discord.
Originally extracted from [DysektAI/pi-extensions](https://github.com/DysektAI/pi-extensions).
