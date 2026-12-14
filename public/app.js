const $ = (s) => document.querySelector(s);
const feed = $("#feed"),
  box = $("textarea");
let session = JSON.parse(sessionStorage.getItem("session")),
  socket,
  channel = "#general",
  directory = { rooms: [], users: [] },
  online = [],
  cursor,
  version = 0,
  typingTimer,
  lastTyping = 0;
const messages = new Map(),
  receipts = new Map(),
  typing = new Map(),
  unread = new Set();
function logout() {
  sessionStorage.removeItem("session");
  location.reload();
}
function notice(error) {
  $("#notice").textContent = error.message || error;
}
async function api(path, data) {
  const r = await fetch(path, {
    method: data ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      authorization: "Bearer " + session?.token,
    },
    body: JSON.stringify(data),
  });
  if (r.status === 401 && session) logout();
  if (!r.ok)
    throw Error(
      {
        400: "Check the name and password format.",
        401: "Incorrect username or password.",
        409: "Name already taken.",
        429: "Too many requests. Try again shortly.",
      }[r.status] || "Unable to complete request",
    );
  if (r.status !== 201) return r.json();
}
$("#auth").onsubmit = async (e) => {
  e.preventDefault();
  try {
    session = await api(
      "/" + e.submitter.value,
      Object.fromEntries(new FormData(e.target)),
    );
    sessionStorage.setItem("session", JSON.stringify(session));
    start();
  } catch (err) {
    $("#auth [role=alert]").textContent = err.message;
  }
};
function start() {
  $("#auth").hidden = true;
  $("#chat").hidden = false;
  $("#self").textContent = session.user;
  connect();
}
function send(e) {
  if (socket?.readyState !== 1) return false;
  socket.send(JSON.stringify({ ...e, channel }));
  return true;
}
function label(key) {
  return key.startsWith("#")
    ? key
    : key.split(":").find((u) => u !== session.user);
}
function nav() {
  for (const [selector, keys] of [
    ["#rooms", directory.rooms.map((r) => "#" + r)],
    [
      "#people",
      directory.users
        .filter((u) => u !== session.user)
        .map((u) => [session.user, u].sort().join(":")),
    ],
  ]) {
    const target = $(selector);
    target.replaceChildren();
    for (const key of keys) {
      const b = document.createElement("button");
      if (!key.startsWith("#")) {
        const dot = document.createElement("span");
        dot.className = online.includes(label(key)) ? "online" : "";
        dot.textContent = dot.className ? "● " : "○ ";
        b.append(dot);
      }
      b.append(label(key));
      b.className =
        key === channel ? "active" : unread.has(key) ? "unread" : "";
      b.onclick = () => select(key);
      target.append(b);
    }
  }
}
async function refresh() {
  directory = await api("/directory");
  nav();
}
function receipt(user, id) {
  if (BigInt(id) > BigInt(receipts.get(user) || 0)) receipts.set(user, id);
}
function draw() {
  const log = $("#messages");
  log.replaceChildren();
  const sorted = [...messages.values()].sort((a, b) =>
    Number(BigInt(a.id) - BigInt(b.id)),
  );
  if (!sorted.length) {
    const p = document.createElement("p");
    p.textContent = "No messages yet. Start the conversation.";
    log.append(p);
  }
  for (const m of sorted) {
    const article = document.createElement("article"),
      meta = document.createElement("small"),
      body = document.createElement("div");
    const mine = m.sender === session.user;
    if (mine) article.className = "mine";
    const seen = mine
      ? [...receipts]
          .filter(
            ([user, id]) => user !== session.user && BigInt(id) >= BigInt(m.id),
          )
          .map(([u]) => u)
      : [];
    meta.textContent =
      m.sender +
      " · " +
      new Date(m.sent).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }) +
      (seen.length ? " · Seen by " + seen.join(", ") : "");
    body.textContent = m.body;
    article.append(meta, body);
    log.append(article);
  }
}
function mark() {
  if (
    document.hidden ||
    feed.scrollHeight - feed.scrollTop - feed.clientHeight > 30
  )
    return;
  const id = [...messages.keys()].reduce(
    (a, b) => (BigInt(a) > BigInt(b) ? a : b),
    "0",
  );
  if (
    BigInt(id) > BigInt(receipts.get(session.user) || 0) &&
    send({ type: "read", id })
  )
    receipt(session.user, id);
}
async function load(older = false) {
  const v = version;
  $("#older").disabled = true;
  try {
    const page = await api(
      "/history?channel=" +
        encodeURIComponent(channel) +
        (older ? "&before=" + cursor : ""),
    );
    if (v !== version) return;
    const height = feed.scrollHeight;
    for (const m of page.messages) messages.set(m.id, m);
    for (const r of page.receipts) receipt(r.reader, r.through);
    cursor = page.next;
    $("#older").hidden = !cursor;
    draw();
    feed.scrollTop = older ? feed.scrollHeight - height : feed.scrollHeight;
    mark();
  } catch (e) {
    notice(e);
  } finally {
    $("#older").disabled = false;
  }
}
function select(key) {
  if (lastTyping) stopTyping();
  version++;
  channel = key;
  messages.clear();
  receipts.clear();
  unread.delete(key);
  for (const timer of typing.values()) clearTimeout(timer);
  typing.clear();
  $("#typing").textContent = "";
  box.value = "";
  notice("");
  $("aside").classList.remove("open");
  $("#title").textContent = label(key);
  $("#messages").replaceChildren();
  $("#older").hidden = true;
  nav();
  load();
}
function indicator(user, active) {
  clearTimeout(typing.get(user));
  typing.delete(user);
  if (active)
    typing.set(
      user,
      setTimeout(() => indicator(user, false), 3500),
    );
  $("#typing").textContent = typing.size
    ? [...typing.keys()].join(", ") + " typing…"
    : "";
}
function connect() {
  $("#status").textContent = "Connecting";
  $("#composer button").disabled = true;
  socket = new WebSocket(location.origin.replace(/^http/, "ws") + "/ws");
  socket.onopen = () => send({ token: session.token });
  socket.onclose = (e) => {
    if (e.code === 4001) return logout();
    $("#status").textContent = "Reconnecting";
    $("#composer button").disabled = true;
    setTimeout(connect, 2000);
  };
  socket.onmessage = ({ data }) => {
    const e = JSON.parse(data);
    if (e.type === "ready") {
      $("#status").textContent = "Connected";
      $("#composer button").disabled = false;
      refresh().catch(notice);
      const draft = box.value;
      select(channel);
      box.value = draft;
    } else if (e.type === "presence") {
      online = e.users;
      nav();
    } else if (e.type === "directory") refresh().catch(notice);
    else if (e.type === "error") notice(e.error);
    else if (e.channel !== channel) {
      if (e.type === "message") {
        unread.add(e.channel);
        nav();
      }
    } else if (e.type === "typing" && e.user !== session.user)
      indicator(e.user, e.active);
    else if (e.type === "read") {
      receipt(e.user, e.id);
      draw();
    } else if (e.type === "message") {
      const follow =
        feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60 ||
        e.message.sender === session.user;
      indicator(e.message.sender, false);
      messages.set(e.message.id, e.message);
      draw();
      if (follow) feed.scrollTop = feed.scrollHeight;
      mark();
    }
  };
}
function stopTyping() {
  clearTimeout(typingTimer);
  lastTyping = 0;
  send({ type: "typing", active: false });
}
box.oninput = () => {
  clearTimeout(typingTimer);
  if (Date.now() - lastTyping > 1200) {
    send({ type: "typing", active: true });
    lastTyping = Date.now();
  }
  typingTimer = setTimeout(stopTyping, 1600);
};
$("#composer").onsubmit = (e) => {
  e.preventDefault();
  if (box.value.trim() && send({ type: "send", body: box.value })) {
    box.value = "";
    stopTyping();
    notice("");
  }
};
box.onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("#composer").requestSubmit();
  }
};
$("#menu").onclick = () => $("aside").classList.add("open");
$("#logout").onclick = logout;
$("#older").onclick = () => load(true);
$("#add").onclick = () => $("dialog").showModal();
$("#create button[type=button]").onclick = () => $("dialog").close();
$("#create").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("#create input").value;
  try {
    await api("/rooms", { name });
    select("#" + name);
    await refresh();
  } catch (err) {
    notice(err);
  }
  $("dialog").close();
};
feed.onscroll = mark;
document.onvisibilitychange = mark;
if (session) start();
