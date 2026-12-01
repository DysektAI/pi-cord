import { z } from "zod";
import type { DiscordClient, Request } from "./client.ts";

export const snowflake = z.string().regex(/^\d{16,21}$/);
const viewChannel = 1024n;
const maxLayoutEntries = 100;
const maxGuildResponseBytes = 4_000_000;
const name = z.string().min(1).max(100).refine((value) => value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value), "Use a trimmed, single-line channel name.");
const room = z.strictObject({ name, type: z.enum(["text", "voice"]), private: z.boolean().optional() });
const category = z.strictObject({ name, private: z.boolean().optional(), channels: z.array(room).max(50) });
export const layoutSchema = {
  guildId: snowflake.describe("Destination Discord server ID."),
  uncategorized: z.array(room).max(maxLayoutEntries).optional().describe("Channels outside categories, in display order."),
  categories: z.array(category).max(maxLayoutEntries).describe("Categories and their channels, in display order."),
};

const guild = z.object({ id: snowflake, name: z.string(), permissions: z.string().optional() });
const guildList = z.array(guild);
const botIdentity = z.object({ id: snowflake, bot: z.literal(true) });
const overwrite = z.object({ id: snowflake, type: z.number(), deny: z.string().regex(/^\d+$/) });
const discordChannel = z.object({
  id: snowflake, name: z.string(), type: z.number().int(), position: z.number().int().nonnegative(),
  parent_id: snowflake.nullable().optional(),
  permission_overwrites: z.array(overwrite).optional(),
});
type DiscordChannel = z.infer<typeof discordChannel>;
type Room = z.infer<typeof room>;
type Category = z.infer<typeof category>;
type ChannelType = 0 | 2 | 4;
type Entry = { name: string; type: ChannelType; private: boolean; parent?: string };
type Planned = Entry & { id?: string; position?: number };

async function json<T>(client: DiscordClient, request: Request, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
  const result = await client.request(request, signal);
  if (result.truncated) throw new Error("Discord returned a truncated response. The operation stopped.");
  const parsed = schema.safeParse(JSON.parse(result.text));
  if (!parsed.success) throw new Error("Discord returned an unexpected response. The operation stopped.");
  return parsed.data;
}

export async function getGuild(client: DiscordClient, guildId: string, signal: AbortSignal) {
  const result = await json(client, { method: "GET", path: `/guilds/${guildId}`, maxResponseBytes: maxGuildResponseBytes }, guild, signal);
  if (result.id !== guildId) throw new Error("Discord returned a different destination server ID.");
  return result;
}

export function getGuilds(client: DiscordClient, query: URLSearchParams, signal: AbortSignal) {
  return json(client, {
    method: "GET", path: `/users/@me/guilds?${query}`, maxResponseBytes: maxGuildResponseBytes,
  }, guildList, signal);
}

export async function getBotId(client: DiscordClient, signal: AbortSignal) {
  const { id } = await json(client, { method: "GET", path: "/users/@me" }, botIdentity, signal);
  return id;
}

export function hiddenFromEveryone(channel: DiscordChannel, guildId: string) {
  return channel.permission_overwrites?.some((entry) =>
    entry.type === 0 && entry.id === guildId && (BigInt(entry.deny) & viewChannel) !== 0n) ?? false;
}

export async function getChannels(client: DiscordClient, guildId: string, signal: AbortSignal) {
  return json(client, {
    method: "GET", path: `/guilds/${guildId}/channels`, maxResponseBytes: maxGuildResponseBytes,
  }, z.array(discordChannel), signal);
}

function roomEntry(room: Room, parent?: Category): Entry {
  if (room.type === "text" && (room.name !== room.name.toLowerCase() || /\s/u.test(room.name))) {
    throw new Error(`Use a Discord text channel name with lowercase letters and hyphens: ${JSON.stringify(room.name)}.`);
  }
  return { name: room.name, type: room.type === "text" ? 0 : 2, private: !!(room.private || parent?.private), parent: parent?.name };
}

export function layoutEntries(uncategorized: Room[], categories: Category[]): Entry[] {
  const entries = uncategorized.map((room) => roomEntry(room));
  for (const category of categories) {
    entries.push({ name: category.name, type: 4, private: !!category.private });
    entries.push(...category.channels.map((room) => roomEntry(room, category)));
  }
  if (entries.length === 0 || entries.length > maxLayoutEntries) {
    throw new Error(`Provide between 1 and ${maxLayoutEntries} categories and channels per layout.`);
  }
  const keys = new Set<string>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.type, entry.parent ?? null, entry.name.toLowerCase()]);
    if (keys.has(key)) throw new Error(`Duplicate layout name: ${JSON.stringify(entry.name)}.`);
    keys.add(key);
  }
  return entries;
}

export function planLayout(entries: Entry[], existing: DiscordChannel[], guildId: string): Planned[] {
  const categories = new Map<string, string | undefined>();
  let position = Math.max(-1, ...existing.map((channel) => channel.position)) + 1;
  return entries.map((entry) => {
    const parentId = entry.parent === undefined ? null : categories.get(entry.parent);
    const matches = parentId === undefined ? [] : existing.filter((channel) =>
      channel.type === entry.type && (channel.parent_id ?? null) === parentId &&
      channel.name.toLowerCase() === entry.name.toLowerCase());
    const [match] = matches;
    if (matches.length > 1 || (match && (
      match.name !== entry.name || hiddenFromEveryone(match, guildId) !== entry.private
    ))) {
      throw new Error(`An existing channel conflicts with ${JSON.stringify(entry.name)}. Review the destination before retrying.`);
    }
    if (entry.type === 4) categories.set(entry.name, match?.id);
    return match ? { ...entry, id: match.id } : { ...entry, position: position++ };
  });
}

export async function createLayout(
  client: DiscordClient, guildId: string, botId: string, plan: Planned[], signal: AbortSignal,
) {
  const categories = new Map<string, string>();
  const created: { id: string; name: string }[] = [];
  for (const entry of plan) {
    let id = entry.id;
    if (!id) {
      const parentId = entry.parent === undefined ? undefined : categories.get(entry.parent);
      try {
        if (entry.parent !== undefined && !parentId) throw new Error("The destination category is missing.");
        const result = await json(client, {
          method: "POST", path: `/guilds/${guildId}/channels`,
          body: {
            name: entry.name, type: entry.type, position: entry.position,
            ...(parentId && { parent_id: parentId }),
            ...(entry.private && { permission_overwrites: [
              { id: guildId, type: 0, allow: "0", deny: String(viewChannel) },
              { id: botId, type: 1, allow: String(viewChannel), deny: "0" },
            ] }),
          },
        }, discordChannel, signal);
        id = result.id;
        created.push({ id, name: result.name });
        if (result.name !== entry.name || result.type !== entry.type ||
            (result.parent_id ?? undefined) !== parentId || hiddenFromEveryone(result, guildId) !== entry.private) {
          throw new Error("The new channel differs from the approved layout.");
        }
      } catch (error) {
        const confirmed = created.map(({ name, id }) => `${JSON.stringify(name)} (${id})`).join(", ");
        throw new Error(`Layout stopped at ${JSON.stringify(entry.name)}. Confirmed creations: ${confirmed || "none"}. Inspect the destination before retrying. ${error instanceof Error ? error.message : ""}`);
      }
    }
    if (entry.type === 4) categories.set(entry.name, id);
  }
  return created;
}
