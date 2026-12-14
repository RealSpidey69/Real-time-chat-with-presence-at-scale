import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { permitted } from "../src/core.js";
const base = process.env.BASE_URL || "http://127.0.0.1:8080";
const suffix = randomBytes(5).toString("hex");
async function api(path, token, data) {
  return fetch(base + path, {
    method: data ? "POST" : "GET",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify(data),
  });
}
test("canonical DM authorization", () => {
  assert(permitted("ann:bob", "bob"));
  assert(!permitted("ann:bob", "eve"));
  assert(!permitted("bob:ann", "bob"));
  assert(!permitted("ann:bob:eve", "ann"));
});
test(
  "nginx, cross-replica events, privacy, rate limits and cursor history",
  { timeout: 40000 },
  async (t) => {
    assert.equal((await api("/directory", "invalid")).status, 401);
    const clients = [];
    for (const prefix of ["aa", "bb", "cc"]) {
      const name = prefix + suffix;
      const data = { name, password: randomBytes(12).toString("hex") };
      const r = await api("/register", "", data);
      assert.equal(r.status, 200);
      const { token } = await r.json();
      assert.equal((await api("/login", "", data)).status, 200);
      clients.push({ name, token });
    }
    async function open(user) {
      const ws = new WebSocket(base.replace("http", "ws") + "/ws");
      t.after(() => ws.terminate());
      const events = [];
      const send = (e) => ws.send(JSON.stringify(e));
      ws.on("open", () => send({ token: user.token }));
      ws.on("message", (buf) => events.push(JSON.parse(buf)));
      async function wait(fn) {
        for (let i = 0; i < 400; i++) {
          const event = events.find(fn);
          if (event) return event;
          await sleep(15);
        }
        throw Error("Missing event " + fn);
      }
      const ready = await wait((e) => e.type === "ready");
      return { ...user, events, wait, send, instance: ready.instance };
    }
    const [a, b, c] = await Promise.all(clients.map(open));
    assert.equal(new Set([a.instance, b.instance, c.instance]).size, 3);
    await a.wait((e) => e.type === "presence" && e.users.includes(b.name));
    const channel = a.name + ":" + b.name;
    a.send({ type: "typing", channel, active: true });
    await b.wait((e) => e.type === "typing" && e.user === a.name);
    a.send({ type: "send", channel, body: "private" });
    const { message } = await b.wait((e) => e.type === "message");
    b.send({ type: "read", channel, id: message.id });
    await a.wait((e) => e.type === "read" && e.id === message.id);
    assert.equal(
      (await api("/history?channel=" + channel, c.token)).status,
      403,
    );
    c.send({ type: "send", channel, body: "forbidden" });
    await c.wait((e) => e.error === "Access denied");
    assert(!c.events.some((e) => e.channel === channel));
    const room = "room" + suffix;
    assert.equal((await api("/rooms", a.token, { name: room })).status, 201);
    const target = "#" + room;
    for (let i = 0; i < 21; i++)
      a.send({ type: "send", channel: target, body: String(i) });
    await a.wait((e) => e.error === "Rate limited");
    for (let i = 0; i < 14; i++)
      b.send({ type: "send", channel: target, body: "b" + i });
    await c.wait((e) => e.message?.body === "b13");
    const path = "/history?channel=" + encodeURIComponent(target);
    const page = await (await api(path, c.token)).json();
    assert.equal(page.messages.length, 30);
    const older = await (
      await api(path + "&before=" + page.next, c.token)
    ).json();
    assert.equal(older.next, null);
    assert.equal(
      new Set([...older.messages, ...page.messages].map((m) => m.id)).size,
      33,
    );
  },
);
