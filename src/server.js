import express from "express";
import { createServer } from "node:http";
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import jwt from "jsonwebtoken";
import Redis from "ioredis";
import pg from "pg";
import { WebSocketServer, WebSocket } from "ws";
import { name, id, credentials, action, permitted, limit } from "./core.js";
const { JWT_SECRET, REDIS_URL, DATABASE_URL, PORT = 3000 } = process.env;
if (!JWT_SECRET || JWT_SECRET.length < 32)
  throw Error("JWT_SECRET needs 32 characters");
const db = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
db.on("error", console.error);
const sql = async (q, p) => (await db.query(q, p)).rows;
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
const sub = redis.duplicate();
const publish = (e) => redis.publish("chat:events", JSON.stringify(e));
const app = express();
app.use(express.static("public"));
app.use(express.json({ limit: "32kb" }));
function verify(token) {
  const claims = jwt.verify(token, JWT_SECRET, {
    algorithms: ["HS256"],
    issuer: "current",
  });
  return name.parse(claims.sub);
}
const derive = promisify(scrypt);
app.post(["/register", "/login"], async (req, res) => {
  const input = credentials.safeParse(req.body);
  if (!input.success) return res.sendStatus(400);
  const { name: user, password } = input.data;
  if (!(await limit(redis, "login:" + user, 10, 60000)))
    return res.sendStatus(429);
  const register = req.path === "/register";
  const [row] = register
    ? []
    : await sql("SELECT hash FROM users WHERE name=$1", [user]);
  const salt = row?.hash.split(":")[0] || randomBytes(16).toString("hex");
  const hash = await derive(password, salt, 64);
  if (register) {
    const inserted = await sql(
      "INSERT INTO users VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING name",
      [user, salt + ":" + hash.toString("hex")],
    );
    if (!inserted.length) return res.sendStatus(409);
    await publish({ type: "directory" });
  } else if (
    !row ||
    !timingSafeEqual(hash, Buffer.from(row.hash.split(":")[1], "hex"))
  )
    return res.sendStatus(401);
  res.json({
    token: jwt.sign({}, JWT_SECRET, {
      subject: user,
      issuer: "current",
      expiresIn: "8h",
    }),
    user,
  });
});
app.use(async (req, res, next) => {
  try {
    req.user = verify(req.get("authorization")?.match(/^Bearer (.+)$/)?.[1]);
  } catch {
    return res.sendStatus(401);
  }
  if (!(await limit(redis, "http:" + req.user, 80))) return res.sendStatus(429);
  next();
});
app.get("/directory", async (req, res) => {
  const names = async (table) =>
    (await sql("SELECT name FROM " + table + " ORDER BY name")).map(
      (x) => x.name,
    );
  res.json({ users: await names("users"), rooms: await names("rooms") });
});
app.post("/rooms", async (req, res) => {
  const room = name.safeParse(req.body?.name);
  if (!room.success) return res.sendStatus(400);
  if (!(await limit(redis, "rooms:" + req.user, 5, 60000)))
    return res.sendStatus(429);
  if (
    !(
      await sql(
        "INSERT INTO rooms VALUES ($1) ON CONFLICT DO NOTHING RETURNING name",
        [room.data],
      )
    ).length
  )
    return res.sendStatus(409);
  await publish({ type: "directory" });
  res.sendStatus(201);
});
async function access(channel, user) {
  if (!permitted(channel, user)) return false;
  return Boolean(
    (channel.startsWith("#")
      ? await sql("SELECT 1 FROM rooms WHERE name=$1", [channel.slice(1)])
      : await sql("SELECT 1 FROM users WHERE name=$1", [
          channel.split(":").find((x) => x !== user),
        ])
    ).length,
  );
}
app.get("/history", async (req, res) => {
  const { channel, before } = req.query;
  if (before !== undefined && !id.safeParse(before).success)
    return res.sendStatus(400);
  if (!(await access(channel, req.user))) return res.sendStatus(403);
  const rows = await sql(
    "SELECT * FROM messages WHERE channel=$1 AND ($2::bigint IS NULL OR id<$2) ORDER BY id DESC LIMIT 31",
    [channel, before],
  );
  const next = rows.length > 30 ? rows[29].id : null;
  res.json({
    messages: rows.slice(0, 30).reverse(),
    next,
    receipts: await sql(
      "SELECT reader,through FROM receipts WHERE channel=$1",
      [channel],
    ),
  });
});
app.use((err, req, res, next) => {
  console.error(err.message);
  res.sendStatus(err.status || 503);
});
const server = createServer(app);
const sockets = new WebSocketServer({ server, path: "/ws", maxPayload: 32768 });
function send(ws, event) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 512000) return ws.terminate();
  ws.send(JSON.stringify(event));
}
sub.on("message", (_, json) => {
  const e = JSON.parse(json);
  for (const ws of sockets.clients)
    if (ws.user && (!e.channel || permitted(e.channel, ws.user))) send(ws, e);
});
async function handle(ws, raw) {
  let input;
  try {
    input = JSON.parse(raw.toString());
  } catch {
    return ws.close(1007);
  }
  if (!ws.user) {
    let user;
    try {
      user = verify(input.token);
    } catch {
      return ws.close(4001);
    }
    if (!(await limit(redis, "connect:" + user, 15))) return ws.close(4008);
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.user = user;
    ws.session = user + ":" + randomUUID();
    clearTimeout(ws.timer);
    ws.timer = setTimeout(
      () => ws.close(4001),
      Math.max(1, jwt.decode(input.token).exp * 1000 - Date.now()),
    );
    await redis.zadd("chat:online", Date.now() + 25000, ws.session);
    send(ws, { type: "ready", user, instance: process.env.HOSTNAME });
    await presence();
    return;
  }
  const user = ws.user;
  const fail = (error) => send(ws, { type: "error", error });
  if (!(await limit(redis, "frame:" + user, 100))) return fail("Rate limited");
  const parsed = action.safeParse(input);
  if (!parsed.success) return fail("Invalid event");
  const e = parsed.data;
  const { channel } = e;
  if (!(await access(channel, user))) return fail("Access denied");
  if (e.type === "typing") return publish({ ...e, user });
  if (e.type === "read") {
    // Ignore stale reads from another tab and IDs belonging to other channels.
    const [row] = await sql(
      "INSERT INTO receipts SELECT channel,$1,id FROM messages WHERE channel=$2 AND id=$3 ON CONFLICT(channel,reader) DO UPDATE SET through=excluded.through WHERE receipts.through<excluded.through RETURNING through",
      [user, channel, e.id],
    );
    if (row) await publish({ ...e, user });
    return;
  }
  if (!(await limit(redis, "send:" + user, 20))) return fail("Rate limited");
  const [message] = await sql(
    "INSERT INTO messages(channel,sender,body) VALUES ($1,$2,$3) RETURNING *",
    [channel, user, e.body],
  );
  await publish({ type: "message", channel, message });
}
sockets.on("connection", (ws) => {
  ws.timer = setTimeout(() => ws.close(4001), 5000);
  ws.alive = true;
  ws.on("pong", () => (ws.alive = true));
  ws.on("error", () => ws.terminate());
  // Serialize authentication and subsequent frames; cap pending work per socket.
  let chain = Promise.resolve(),
    pending = 0;
  ws.on("message", (raw) => {
    if (++pending > 100) return ws.close(4008);
    chain = chain
      .then(() => ws.readyState === WebSocket.OPEN && handle(ws, raw))
      .catch((err) => {
        console.error(err);
        ws.close(1011);
      })
      .finally(() => pending--);
  });
  ws.on("close", () => {
    clearTimeout(ws.timer);
    if (ws.session) redis.zrem("chat:online", ws.session).catch(console.error);
  });
});
// Each tab owns a lease. A crashed replica cannot leave a permanent online flag.
async function presence() {
  const now = Date.now();
  await redis.zremrangebyscore("chat:online", 0, now);
  const users = [
    ...new Set(
      (await redis.zrange("chat:online", 0, -1)).map((s) => s.split(":")[0]),
    ),
  ].sort();
  // Lease renewals reorder Redis scores. Compare sorted membership to avoid
  // sending identical full rosters every polling interval.
  const snapshot = users.join(",");
  for (const ws of sockets.clients)
    if (ws.user && ws.snapshot !== snapshot) {
      send(ws, { type: "presence", users });
      ws.snapshot = snapshot;
    }
}
setInterval(() => presence().catch(console.error), 3000);
setInterval(() => {
  for (const ws of sockets.clients) {
    if (!ws.alive) return ws.terminate();
    ws.alive = false;
    ws.ping();
    if (ws.session)
      redis
        .zadd("chat:online", Date.now() + 25000, ws.session)
        .catch(console.error);
  }
}, 10000);
await sql("SELECT 1 FROM rooms LIMIT 1");
await sub.subscribe("chat:events");
server.listen(PORT, () => console.log("Listening", PORT));
