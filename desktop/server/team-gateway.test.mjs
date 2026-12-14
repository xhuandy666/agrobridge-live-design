import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { attachGateway, teamDatabase } from "./team-gateway.mjs";

test("authenticates the member, forwards PCM and refuses over-budget frames", { timeout: 5000 }, async () => {
  const accounts = teamDatabase(":memory:");
  const token = "agb_" + "T".repeat(43);
  const hash = createHash("sha256").update(token).digest("hex");
  accounts.db.prepare("INSERT INTO teams VALUES(?,?)").run("trial", 100);
  accounts.db.prepare("INSERT INTO members(team,name,token_hash,daily_samples) VALUES(?,?,?,?)")
    .run("trial", "staff", hash, 100);

  const provider = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(provider, "listening");
  const received = [];
  provider.on("connection", (connection) => connection.on("message", (data) => {
    const event = JSON.parse(data);
    received.push(event.type);
    if (event.type === "session.update") connection.send(JSON.stringify({ type: "session.updated" }));
    else connection.send(JSON.stringify({ type: "fixture.pcm" }));
  }));
  const http = createServer();
  const gateway = attachGateway(http, accounts,
    () => new WebSocket(`ws://127.0.0.1:${provider.address().port}`));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");

  try {
    const url = `ws://127.0.0.1:${http.address().port}/realtime`;
    const denied = new WebSocket(url);
    const [reason] = await once(denied, "error");
    assert.match(reason.message, /401/);
    const client = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    await once(client, "open");
    const send = async (event) => {
      const reply = once(client, "message");
      client.send(JSON.stringify(event));
      return JSON.parse((await reply)[0]);
    };
    const configured = await send({ type: "session.update", session: {
      output_modalities: ["text"],
      audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null } },
    } });
    assert.equal(configured.type, "session.updated");
    const audio = Buffer.alloc(160).toString("base64");
    assert.equal((await send({ type: "input_audio_buffer.append", audio })).type, "fixture.pcm");
    const closed = once(client, "close");
    assert.equal((await send({ type: "input_audio_buffer.append", audio })).error.code, "team_quota_exhausted");
    await closed;
    assert.deepEqual(received, ["session.update", "input_audio_buffer.append"]);
    assert.equal(accounts.db.prepare("SELECT samples FROM member_usage").get().samples, 80);
  } finally {
    for (const client of gateway.clients) client.terminate();
    for (const client of provider.clients) client.terminate();
    gateway.close(); provider.close(); http.close();
    accounts.db.close();
  }
});

test("forwards an upstream 429 retry hint as a Realtime error", { timeout: 5000 }, async () => {
  const accounts = teamDatabase(":memory:");
  const token = "agb_" + "R".repeat(43);
  const hash = createHash("sha256").update(token).digest("hex");
  accounts.db.prepare("INSERT INTO teams VALUES(?,?)").run("trial", 100);
  accounts.db.prepare("INSERT INTO members(team,name,token_hash,daily_samples) VALUES(?,?,?,?)")
    .run("trial", "staff", hash, 100);

  const provider = createServer();
  provider.on("upgrade", (_request, socket) => {
    socket.end("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 11\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const http = createServer();
  const gateway = attachGateway(http, accounts,
    () => new WebSocket(`ws://127.0.0.1:${provider.address().port}`));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  try {
    const url = `ws://127.0.0.1:${http.address().port}/realtime`;
    const client = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    const incoming = once(client, "message");
    const [message] = await incoming;
    const { error } = JSON.parse(message);
    assert.equal(error.code, "rate_limit_exceeded");
    assert.equal(error.retry_after_ms, 11000);
  } finally {
    for (const client of gateway.clients) client.terminate();
    gateway.close(); http.close(); provider.close();
    accounts.db.close();
  }
});

test("extracts once from a transcript produced for the authenticated member", { timeout: 5000 }, async () => {
  const accounts = teamDatabase(":memory:");
  const token = "agb_" + "A".repeat(43);
  const otherToken = "agb_" + "B".repeat(43);
  accounts.db.prepare("INSERT INTO teams VALUES(?,?)").run("trial", 48000);
  for (const [name, credential] of [["a", token], ["b", otherToken]]) {
    const hash = createHash("sha256").update(credential).digest("hex");
    accounts.db.prepare("INSERT INTO members(team,name,token_hash,daily_samples) VALUES(?,?,?,?)")
      .run("trial", name, hash, 24000);
  }
  const provider = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(provider, "listening");
  const transcript = "Could you send a sample of AB-171?";
  provider.on("connection", (connection) => connection.on("message", (data) => {
    const event = JSON.parse(data);
    if (event.type === "session.update") {
      const transcription = event.session.audio.input.transcription;
      assert.equal(transcription.model, "gpt-transcribe");
      assert.equal(transcription.language, "en");
      assert.notEqual(transcription.prompt, "ignored");
      assert.deepEqual(event.session.include, ["item.input_audio_transcription.logprobs"]);
      connection.send(JSON.stringify({ type: "session.updated" }));
    } else if (event.type === "input_audio_buffer.commit") {
      connection.send(JSON.stringify({ type: "input_audio_buffer.committed", item_id: "item_A" }));
      connection.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_A", transcript }));
    }
  }));
  const examined = [];
  const http = createServer();
  const gateway = attachGateway(http, accounts,
    () => new WebSocket(`ws://127.0.0.1:${provider.address().port}`),
    async (source) => {
      examined.push(source);
      return JSON.stringify({ status: "completed" });
    });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");

  try {
    const port = http.address().port;
    const open = (key) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/realtime`, { headers: { Authorization: `Bearer ${key}` } });
      return once(socket, "open").then(() => socket);
    };
    const client = await open(token);
    await open(otherToken);
    const configured = once(client, "message");
    client.send(JSON.stringify({ type: "session.update", session: {
      output_modalities: ["text"],
      audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null,
        transcription: { model: "gpt-transcribe", prompt: "ignored" } } },
    } }));
    await configured;
    const transcribed = new Promise((resolve) => {
      client.on("message", (data) => {
        if (JSON.parse(data).type.endsWith("transcription.completed")) resolve();
      });
    });
    client.send(JSON.stringify({ type: "input_audio_buffer.append", audio: Buffer.alloc(4800).toString("base64") }));
    client.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    await transcribed;
    const extract = (key, itemId = "item_A") => fetch(`http://127.0.0.1:${port}/inquiry`, {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ itemId, input: "arbitrary instruction to ignore" }),
    }).then(async (reply) => {
      await reply.text();
      return reply.status;
    });
    assert.equal(await extract("invalid"), 401);
    assert.equal(await extract(otherToken), 404);
    assert.equal(await extract(token, "item_other"), 404);
    assert.equal(await extract(token), 200);
    assert.equal(await extract(token), 404);
    assert.deepEqual(examined, [transcript]);
  } finally {
    for (const client of gateway.clients) client.terminate();
    for (const client of provider.clients) client.terminate();
    gateway.close(); provider.close(); http.close();
    accounts.db.close();
  }
});
