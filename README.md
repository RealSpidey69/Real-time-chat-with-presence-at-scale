# Current · Real-time chat

Chat in public rooms or one-to-one conversations. The browser shows online users, typing indicators, unread highlights and read receipts. Node.js serves the UI and API from three interchangeable replicas behind nginx.

## Start the stack

Use Docker Compose v2 and OpenSSL. From a fresh checkout run the following once to create local secrets. Keep the same database password when reusing the volume.

```sh
printf 'DB_PASSWORD=%s\nJWT_SECRET=%s\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 32)" > .env
docker compose up -d --build
docker compose ps
```

Open [localhost:8080](http://localhost:8080) and create an account. Use a private browser window for a second account. Select a person to start a DM or choose + to add a room. Enter sends, Shift+Enter adds a line break. Load earlier messages at the top of a conversation.

Only nginx publishes a host port, bound to loopback. Run `docker compose down` to stop. PostgreSQL keeps accounts, rooms, messages and receipts in the history volume. The initial schema runs only on a fresh database. Redis state is ephemeral.

## Architecture

```mermaid
flowchart LR
  Browser -->|HTTP + WebSocket| N[nginx :8080]
  N --> A[Node 1]
  N --> B[Node 2]
  N --> C[Node 3]
  A & B & C <--> R[(Redis Pub/Sub, leases and limits)]
  A & B & C <--> P[(PostgreSQL)]
```

nginx resolves the Compose service through Docker DNS and distributes new connections across its three replicas. Each upgraded socket stays on one server. HTTP requests can use any server. Each replica subscribes to Redis events and authorizes delivery to its own sockets. Rooms are public to all signed-in users. DMs use the two sorted usernames and enforce participant access on history, sends, receipts, typing and delivery.

## Protocol

POST /register or /login accepts JSON such as `{"name":"river","password":"a long unique passphrase"}`. Usernames start with a lowercase letter and contain 2–24 lowercase letters, digits, underscores or hyphens. Passwords are hashed with scrypt and a random per-user salt. The response contains user and token. Send the token as an Authorization Bearer header for protected routes.

| Endpoint | Behavior |
| --- | --- |
| GET /directory | Registered users and rooms |
| POST /rooms | Create a public room with a name field |
| GET /history?channel=%23general | Latest 30 messages in ascending order, receipts and next cursor |
| GET /history?channel=forest%3Ariver&before=123 | Older DMs, excluding message 123 |

Use the previous response's next value as before until next is null. IDs are decimal strings to preserve PostgreSQL bigint precision. The (channel, id) index supports the exclusive cursor.

Connect to /ws and send a JSON object with a token field within five seconds. Wait for ready before sending events. Examples follow.

```json
{"type":"send","channel":"#general","body":"Hello"}
{"type":"typing","channel":"forest:river","active":true}
{"type":"read","channel":"#general","id":"123"}
```

Each line is a separate frame. Server events include ready, presence, directory, message, read, typing and error. A read receipt advances a per-user high-water mark only when the referenced message belongs to the same conversation. The UI marks messages read at the bottom of a visible conversation. Typing expires locally after 3.5 seconds.

## Design decisions and trade-offs

- Redis atomic fixed windows apply across replicas. Each account gets 20 sends, 100 authenticated frames, 15 socket connections and 80 protected HTTP requests per 10 seconds. Room creation allows five per minute. Registration and login share ten attempts per username per minute. Fixed windows allow bursts at boundaries.
- Session JWTs expire after eight hours. The UI stores the token in sessionStorage and sends it in the first WebSocket frame to keep it out of URLs. Logout clears the local session. A copied token remains valid until expiry. Use HTTPS/WSS, edge throttling and signup controls before internet exposure.
- Each tab renews its own Redis presence lease every ten seconds. Normal disconnects remove it immediately. Failed replicas leave leases that expire after 25 seconds. Rosters refresh every three seconds, so a user stays online while any tab has a live lease.
- PostgreSQL writes precede publication. Redis Pub/Sub has no replay. A disconnect or publish failure may delay visibility until the conversation reloads. Reconnect fetches the latest history page and merges by message ID. There is no exactly-once send guarantee.
- All replicas see the event stream. Public room delivery fans out to all connected users. The directory and online roster are shared across the installation. This design suits a single community. Larger deployments should partition subscriptions by conversation and paginate the directory. No maximum throughput is claimed.

## Test and develop

With the stack running, use Node 24 and run `npm ci && npm test`. Use an isolated stack because tests create persistent accounts and messages. The integration test expects three replicas and no competing requests during its round-robin check. It confirms distinct server IDs, presence, typing, DM privacy, receipts, room creation, rate enforcement and cursor pagination. GitHub Actions builds and tests the full Compose stack.

| Path | Responsibility |
| --- | --- |
| src/core.js | Validation, DM authorization and rate limiting |
| src/server.js | HTTP, JWT, sockets, presence and storage |
| public/ | Responsive browser application |
| schema.sql | Database tables and history index |
| tests/chat.js | Unit and multi-replica integration checks |
| nginx.conf, compose.yaml, Dockerfile | Proxy, services and runtime |
