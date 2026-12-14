CREATE TABLE users (name text PRIMARY KEY, hash text NOT NULL);
CREATE TABLE rooms (name text PRIMARY KEY);
INSERT INTO rooms VALUES ('general'),('random');
CREATE TABLE messages (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 channel text NOT NULL,
 sender text REFERENCES users(name) NOT NULL,
 body text NOT NULL,
 sent timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX history ON messages(channel,id DESC);
CREATE TABLE receipts (
 channel text NOT NULL,
 reader text REFERENCES users(name) NOT NULL,
 through bigint REFERENCES messages(id) NOT NULL,
 PRIMARY KEY(channel,reader)
);
