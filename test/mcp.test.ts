import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createDiscordMcpServer } from "../src/mcp.ts";
import { layoutEntries, planLayout } from "../src/layout.ts";

const channelId = "123456789012345678";
const replyToMessageId = "234567890123456789";
const token = "test-bot-token";
const content = "Thanks!\n@everyone";

async function connect(t: TestContext, interactive = true, fetcher: typeof fetch = async () => new Response("[]", { status: 200 }), stagingTarget?: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = createInterface({ input: output });
  const lines = reader[Symbol.asyncIterator]();
  const server = createDiscordMcpServer((name) => {
    assert.equal(name, "support");
    return { name: "Support", id: channelId, aliases: [], token };
  }, stagingTarget);
  const requests = t.mock.method(globalThis, "fetch", fetcher);
  await server.connect(new StdioServerTransport(input, output));
  t.after(async () => {
    await server.close();
    reader.close();
    input.destroy();
    output.destroy();
  });
  const send = (message: object) => { input.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); };
  const next = async () => {
    const { value, done } = await lines.next();
    assert.equal(done, false);
    return JSON.parse(value);
  };
  send({ id: 0, method: "initialize", params: {
    protocolVersion: "2025-11-25",
    capabilities: interactive ? { elicitation: { form: {} } } : {},
    clientInfo: { name: "test", version: "1.0.0" },
  } });
  assert.equal((await next()).result.serverInfo.name, "pi-cord");
  send({ method: "notifications/initialized" });
  const call = (id: number, name: string, args: object) => send({
    id, method: "tools/call", params: {
      name, arguments: { ...(name.endsWith("_message") || name === "read_messages" ? { channelId } : {}), bot: "support", ...args },
    },
  });
  return { send, next, call, requests };
}

test("MCP lists available tools and history fetches a page without prompting", { timeout: 5_000 }, async (t) => {
  const { send, next, call, requests } = await connect(t);
  send({ id: 1, method: "tools/list" });
  const catalog = await next();
  assert.deepEqual(catalog.result.tools.map((tool: { name: string; annotations: { readOnlyHint: boolean } }) =>
    [tool.name, tool.annotations.readOnlyHint]), [
    ["list_guilds", true], ["list_channels", true], ["apply_channel_layout", false], ["read_messages", true], ["send_message", false],
  ]);
  call(2, "read_messages", { before: replyToMessageId, limit: 40 });
  const result = await next();
  assert.equal(result.id, 2);
  assert.match(result.result.content[0].text, /200 .*\n\[\]/);
  assert.equal(requests.mock.callCount(), 1);
  const [url, options] = requests.mock.calls[0].arguments as Parameters<typeof fetch>;
  assert.equal(url, `https://discord.com/api/v10/channels/${channelId}/messages?limit=40&before=${replyToMessageId}`);
  assert.equal(options?.method, "GET");
});

test("MCP displays one exact send preview per call and only an explicit yes posts", { timeout: 5_000 }, async (t) => {
  const { next, send, call, requests } = await connect(t);
  const decisions = [{ action: "decline" }, { action: "cancel" },
    { action: "accept", content: { confirm: false } }, { action: "accept", content: { confirm: true } }];
  for (const [index, decision] of decisions.entries()) {
    const id = index + 1;
    call(id, "send_message", { content, replyToMessageId });
    const prompt = await next();
    assert.equal(prompt.method, "elicitation/create");
    assert.equal(prompt.params.message,
      `Send as bot "Support" (${channelId}) to channel ${channelId}, replying to message ${replyToMessageId}? Mentions are disabled.\n\n${content}`);
    assert.equal(requests.mock.callCount(), 0);
    send({ id: prompt.id, result: decision });
    const result = await next();
    assert.equal(result.id, id);
    assert.equal(Boolean(result.result.isError), index < decisions.length - 1);
  }
  assert.equal(requests.mock.callCount(), 1);
  const [url, options] = requests.mock.calls[0].arguments as Parameters<typeof fetch>;
  assert.equal(url, `https://discord.com/api/v10/channels/${channelId}/messages`);
  assert.equal(options?.method, "POST");
  assert.deepEqual(options?.headers, { Authorization: `Bot ${token}`, "Content-Type": "application/json" });
  assert.deepEqual(JSON.parse(String(options?.body)), {
    content, allowed_mentions: { parse: [], replied_user: false },
    message_reference: { message_id: replyToMessageId, fail_if_not_exists: true },
  });
});

test("MCP rejects caller-supplied approval and sends nothing without a prompt host", { timeout: 5_000 }, async (t) => {
  const { next, call, requests } = await connect(t, false);
  call(1, "send_message", { content, confirm: true });
  const invalid = await next();
  assert.equal(invalid.id, 1);
  assert.match(invalid.result.content[0].text, /confirm/);
  call(2, "send_message", { content });
  const unavailable = await next();
  assert.equal(unavailable.id, 2);
  assert.equal(unavailable.result.isError, true);
  assert.match(unavailable.result.content[0].text, /elicitation/i);
  assert.equal(requests.mock.callCount(), 0);
});

test("Cancelling the MCP tool call closes its outstanding send prompt", { timeout: 5_000 }, async (t) => {
  const { next, send, call, requests } = await connect(t);
  call(1, "send_message", { content });
  const prompt = await next();
  assert.equal(prompt.method, "elicitation/create");
  send({ method: "notifications/cancelled", params: { requestId: 1 } });
  const cancelled = await next();
  assert.equal(cancelled.method, "notifications/cancelled");
  assert.equal(cancelled.params.requestId, prompt.id);
  assert.equal(requests.mock.callCount(), 0);
});

const guildId = "345678901234567890";
const categoryId = "456789012345678901";
const oldChannel = { id: channelId, name: "test-tickets", type: 0, position: 4 };
const layout = {
  guildId,
  categories: [{ name: "Staff", private: true, channels: [{ name: "staff-chat", type: "text" }] }],
};

test("MCP lists guilds and guild channels as scoped read-only requests", { timeout: 5_000 }, async (t) => {
  const { next, call, requests } = await connect(t, true, async (url) => {
    if (String(url).includes("/users/@me/guilds?")) {
      return Response.json([{ id: guildId, name: "Staging", features: Array(500).fill("X".repeat(120)) }]);
    }
    return Response.json([{ ...oldChannel, parent_id: categoryId, permission_overwrites: [{ id: guildId, type: 0, deny: "1049600" }] }]);
  });
  call(1, "list_guilds", { limit: 1, after: replyToMessageId });
  const guilds = await next();
  assert.deepEqual(JSON.parse(guilds.result.content[0].text), {
    bot: { id: channelId, name: "Support" }, guilds: [{ id: guildId, name: "Staging" }], nextAfter: guildId,
  });
  call(2, "list_channels", { guildId });
  const channels = await next();
  assert.deepEqual(JSON.parse(channels.result.content[0].text), {
    guildId, channels: [{ ...oldChannel, parentId: categoryId, everyoneViewDenied: true }],
  });
  assert.deepEqual(requests.mock.calls.map(({ arguments: [url, options] }: { arguments: Parameters<typeof fetch> }) =>
    [url, options?.method]), [
    [`https://discord.com/api/v10/users/@me/guilds?limit=1&after=${replyToMessageId}`, "GET"],
    [`https://discord.com/api/v10/guilds/${guildId}/channels`, "GET"],
  ]);
});

function layoutFixture() {
  const existing: object[] = [oldChannel];
  const created: object[] = [];
  const fetcher: typeof fetch = async (url, options) => {
    if (String(url).endsWith("/users/@me")) return Response.json({ id: channelId, bot: true });
    if (String(url).endsWith(guildId)) return Response.json({ id: guildId, name: "Staging" });
    assert.ok(String(url).endsWith(`/guilds/${guildId}/channels`));
    if (options?.method === "GET") return Response.json(existing);
    assert.equal(options?.method, "POST");
    const body = JSON.parse(String(options?.body));
    created.push(body);
    const response = { ...body, id: body.type === 4 ? categoryId : replyToMessageId };
    existing.push(response);
    return Response.json(response, { status: 201 });
  };
  return { existing, created, fetcher };
}

test("MCP approves a complete layout once, creates private nested channels, and reuses matches", { timeout: 12_000 }, async (t) => {
  const fixture = layoutFixture();
  const { next, send, call } = await connect(t, true, fixture.fetcher);
  call(1, "apply_channel_layout", layout);
  const prompt = await next();
  assert.equal(prompt.method, "elicitation/create");
  assert.match(prompt.params.message, new RegExp(`"Staging" \\(${guildId}\\)`));
  assert.match(prompt.params.message, /Category "Staff" \(private\)\nText "staff-chat" in "Staff" \(private\)/);
  assert.deepEqual(fixture.created, []);
  send({ id: prompt.id, result: { action: "accept", content: { confirm: true } } });
  const result = await next();
  assert.notEqual(result.result.isError, true, result.result.content[0].text);
  assert.deepEqual(JSON.parse(result.result.content[0].text), {
    guildId, created: [{ id: categoryId, name: "Staff" }, { id: replyToMessageId, name: "staff-chat" }], reused: 0,
  });
  const permission_overwrites = [
    { id: guildId, type: 0, allow: "0", deny: "1024" },
    { id: channelId, type: 1, allow: "1024", deny: "0" },
  ];
  assert.deepEqual(fixture.created, [
    { name: "Staff", type: 4, position: 5, permission_overwrites },
    { name: "staff-chat", type: 0, position: 6, parent_id: categoryId, permission_overwrites },
  ]);
  call(2, "apply_channel_layout", layout);
  const repeated = await next();
  assert.deepEqual(JSON.parse(repeated.result.content[0].text), { guildId, created: [], reused: 2 });
  assert.equal(fixture.created.length, 2);
});

test("MCP stops a layout on refusal, caller-supplied approval, or a changed destination", { timeout: 12_000 }, async (t) => {
  const fixture = layoutFixture();
  const { next, send, call, requests } = await connect(t, true, fixture.fetcher);
  call(1, "apply_channel_layout", { ...layout, confirm: true });
  assert.match((await next()).result.content[0].text, /confirm/);
  assert.equal(requests.mock.callCount(), 0);
  call(2, "apply_channel_layout", layout);
  const firstPrompt = await next();
  call(5, "apply_channel_layout", layout);
  const concurrent = await next();
  assert.equal(concurrent.id, 5, "The same destination must reject a concurrent layout before eliciting approval.");
  assert.match(concurrent.result.content[0].text, /already running/);
  send({ id: firstPrompt.id, result: { action: "decline" } });
  assert.match((await next()).result.content[0].text, /was not approved/);
  call(3, "apply_channel_layout", layout);
  const secondPrompt = await next();
  fixture.existing.push({ id: categoryId, name: "Other category", type: 4, position: 6 });
  send({ id: secondPrompt.id, result: { action: "accept", content: { confirm: true } } });
  assert.match((await next()).result.content[0].text, /changed during approval/);
  assert.deepEqual(fixture.created, []);
});

test("MCP does not create channels without interactive approval support", { timeout: 5_000 }, async (t) => {
  const fixture = layoutFixture();
  const { next, call } = await connect(t, false, fixture.fetcher);
  call(1, "apply_channel_layout", layout);
  assert.match((await next()).result.content[0].text, /elicitation/i);
  assert.deepEqual(fixture.created, []);
});

test("MCP can create a layout without a prompt for the configured staging bot and server", { timeout: 12_000 }, async (t) => {
  const fixture = layoutFixture();
  const { next, call } = await connect(t, false, fixture.fetcher, `${channelId}:${guildId}`);
  call(1, "apply_channel_layout", layout);
  const result = await next();
  assert.notEqual(result.result.isError, true, result.result.content[0].text);
  assert.deepEqual(JSON.parse(result.result.content[0].text), {
    guildId, created: [{ id: categoryId, name: "Staff" }, { id: replyToMessageId, name: "staff-chat" }], reused: 0,
  });
});

for (const [label, target] of [
  ["another bot", `${categoryId}:${guildId}`],
  ["another server", `${channelId}:${categoryId}`],
] as const) {
  test(`MCP still requires approval when the staging setting names ${label}`, { timeout: 6_000 }, async (t) => {
    const fixture = layoutFixture();
    const { next, call } = await connect(t, false, fixture.fetcher, target);
    call(1, "apply_channel_layout", layout);
    assert.match((await next()).result.content[0].text, /elicitation/i);
    assert.deepEqual(fixture.created, []);
  });
}

test("Staging approval settings never preapprove messages", { timeout: 5_000 }, async (t) => {
  const { next, call, requests } = await connect(t, false, undefined, `${channelId}:${guildId}`);
  call(1, "send_message", { content });
  assert.match((await next()).result.content[0].text, /elicitation/i);
  assert.equal(requests.mock.callCount(), 0);
});

test("MCP rejects an invalid staging approval setting", () => {
  assert.throws(() => createDiscordMcpServer(undefined, `${channelId}:*`), /PI_CORD_STAGING_LAYOUT_TARGET/);
});

test("An interrupted layout resumes from the server's saved category without duplicating it", { timeout: 16_000 }, async (t) => {
  const fixture = layoutFixture();
  let failNextChild = true;
  const { next, send, call } = await connect(t, true, async (url, options) => {
    if (options?.method === "POST" && JSON.parse(String(options.body)).type === 0 && failNextChild) {
      failNextChild = false;
      return Response.json({ message: "unavailable" }, { status: 503 });
    }
    return fixture.fetcher(url, options);
  });
  call(1, "apply_channel_layout", layout);
  const firstPrompt = await next();
  send({ id: firstPrompt.id, result: { action: "accept", content: { confirm: true } } });
  const failure = (await next()).result.content[0].text;
  assert.match(failure, /stopped at "staff-chat"/);
  assert.match(failure, new RegExp(`"Staff" \\(${categoryId}\\)`));
  assert.match(failure, /Inspect the destination before retrying/);
  assert.equal(fixture.created.length, 1);
  call(2, "apply_channel_layout", layout);
  const secondPrompt = await next();
  assert.match(secondPrompt.params.message, /Add 1 item to.*\n\nText "staff-chat" in "Staff"/);
  send({ id: secondPrompt.id, result: { action: "accept", content: { confirm: true } } });
  assert.deepEqual(JSON.parse((await next()).result.content[0].text), {
    guildId, created: [{ id: replyToMessageId, name: "staff-chat" }], reused: 1,
  });
  assert.deepEqual(fixture.created.map((entry) => Reflect.get(entry, "name")), ["Staff", "staff-chat"]);
});

test("MCP refuses to grant a private overwrite using a different configured bot ID", { timeout: 6_000 }, async (t) => {
  const fixture = layoutFixture();
  const { next, call } = await connect(t, true, async (url, options) => {
    if (String(url).endsWith("/users/@me")) return Response.json({ id: categoryId, bot: true });
    return fixture.fetcher(url, options);
  });
  call(1, "apply_channel_layout", layout);
  const rejected = await next();
  assert.equal(rejected.id, 1, "An identity mismatch must stop before eliciting approval.");
  assert.match(rejected.result.content[0].text, /configured bot ID differs/);
  assert.deepEqual(fixture.created, []);
});

test("Layout matches text and voice channels with the same name independently", () => {
  const requested = [{ name: "general", type: "text" }, { name: "general", type: "voice" }] as const;
  assert.doesNotThrow(() => layoutEntries([...requested], []));
  const entries = layoutEntries([...requested], []);
  const existing = [
    { id: channelId, name: "general", type: 0, position: 0 },
    { id: categoryId, name: "general", type: 2, position: 0 },
  ];
  assert.doesNotThrow(() => planLayout(entries, existing, guildId));
  assert.deepEqual(planLayout(entries, existing, guildId).map((entry) => entry.id), [channelId, categoryId]);
  assert.throws(() => planLayout(entries, [...existing, { ...existing[0], id: replyToMessageId }], guildId), /conflicts/);
});

test("Layout rejects an existing public channel for a private entry", () => {
  const entries = layoutEntries([{ name: oldChannel.name, type: "text", private: true }], []);
  assert.throws(() => planLayout(entries, [oldChannel], guildId), /conflicts/);
});

for (const field of ["permission_overwrites", "parent_id"] as const) {
  test(`MCP stops when Discord omits the created channel's ${field}`, { timeout: 12_000 }, async (t) => {
    const fixture = layoutFixture();
    const { next, send, call } = await connect(t, true, async (url, options) => {
      const result = await fixture.fetcher(url, options);
      if (options?.method !== "POST" || JSON.parse(String(options.body)).type !== 0) return result;
      const channel = await result.json();
      delete channel[field];
      return Response.json(channel, { status: 201 });
    });
    call(1, "apply_channel_layout", layout);
    const prompt = await next();
    send({ id: prompt.id, result: { action: "accept", content: { confirm: true } } });
    const result = await next();
    assert.equal(result.result.isError, true);
    assert.match(result.result.content[0].text, /differs from the approved layout/);
  });
}
