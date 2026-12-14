import { z } from "zod";
export const name = z.string().regex(/^[a-z][a-z0-9_-]{1,23}$/);
export const id = z.string().regex(/^[1-9]\d{0,17}$/);
export const credentials = z.object({
  name,
  password: z.string().min(8).max(128),
});
export const action = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("send"),
    channel: z.string(),
    body: z.string().trim().min(1).max(4000),
  }),
  z.object({
    type: z.literal("typing"),
    channel: z.string(),
    active: z.boolean(),
  }),
  z.object({ type: z.literal("read"), channel: z.string(), id }),
]);
// Sorted names give both participants one canonical conversation.
export function permitted(channel, user) {
  if (typeof channel !== "string") return false;
  if (channel.startsWith("#")) return name.safeParse(channel.slice(1)).success;
  const pair = channel.split(":");
  return (
    pair.length === 2 &&
    pair[0] < pair[1] &&
    pair.includes(user) &&
    pair.every((x) => name.safeParse(x).success)
  );
}
export async function limit(redis, key, max, ms = 10000) {
  // Counter and expiry must be atomic even if the caller disconnects.
  return (
    Number(
      await redis.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; return n",
        1,
        "chat:limit:" + key,
        ms,
      ),
    ) <= max
  );
}
