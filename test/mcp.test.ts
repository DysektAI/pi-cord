import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createDiscordMcpServer } from "../src/mcp.ts";

const channelId = "123456789012345678";
const replyToMessageId = "234567890123456789";
const token = "test-bot-token";
const content = "Thanks!\n@everyone";

async function connect(t: TestContext, interactive = true) {
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = createInterface({ input: output });
  const lines = reader[Symbol.asyncIterator]();
  const server = createDiscordMcpServer((name) => {
    assert.equal(name, "support");
    return { name: "Support", aliases: [], token };
  });
  const requests = t.mock.method(globalThis, "fetch", async () => new Response("[]", { status: 200 }));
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
    id, method: "tools/call", params: { name, arguments: { channelId, bot: "support", ...args } },
  });
  return { send, next, call, requests };
}

test("MCP lists read and send tools, and history fetches a page without prompting", { timeout: 5_000 }, async (t) => {
  const { send, next, call, requests } = await connect(t);
  send({ id: 1, method: "tools/list" });
  const catalog = await next();
  assert.deepEqual(catalog.result.tools.map((tool: { name: string; annotations: { readOnlyHint: boolean } }) =>
    [tool.name, tool.annotations.readOnlyHint]), [["read_messages", true], ["send_message", false]]);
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
      `Send as bot "Support" to channel ${channelId}, replying to message ${replyToMessageId}? Mentions are disabled.\n\n${content}`);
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
