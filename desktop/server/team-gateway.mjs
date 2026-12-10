import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const FRAME_LIMIT = 64 * 1024;
const AUDIO_LIMIT = 24_000 * 2;
const AUDIO_PER_MINUTE = 24_000 * 60;
const MAX_WIRE_QUEUE = 512 * 1024;
const DAY = () => new Date().toISOString().slice(0, 10);
const digest = (token) => createHash("sha256").update(token).digest("hex");

export function teamDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=4000;
    CREATE TABLE IF NOT EXISTS teams (name TEXT PRIMARY KEY, daily_samples INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS members (
      team TEXT NOT NULL REFERENCES teams(name), name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      daily_samples INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(team,name)
    );
    CREATE TABLE IF NOT EXISTS member_usage (
      day TEXT NOT NULL, team TEXT NOT NULL, member TEXT NOT NULL, samples INTEGER NOT NULL,
      PRIMARY KEY(day,team,member)
    );
  `);
  const members = db.prepare(`SELECT members.*, teams.daily_samples AS team_limit FROM members
    JOIN teams ON teams.name=members.team WHERE token_hash=? AND revoked=0`);
  const memberUsed = db.prepare("SELECT samples FROM member_usage WHERE day=? AND team=? AND member=?");
  const teamUsed = db.prepare("SELECT COALESCE(SUM(samples),0) AS samples FROM member_usage WHERE day=? AND team=?");
  const charge = db.prepare(`INSERT INTO member_usage VALUES(?,?,?,?)
    ON CONFLICT(day,team,member) DO UPDATE SET samples=samples+excluded.samples`);
  return {
    db,
    auth: (token) => members.get(digest(token)),
    active: (tokenHash) => Boolean(members.get(tokenHash)),
    spend(tokenHash, samples) {
      const day = DAY();
      db.exec("BEGIN IMMEDIATE");
      try {
        const member = members.get(tokenHash);
        if (!member) { db.exec("ROLLBACK"); return "invalid_api_key"; }
        const personal = memberUsed.get(day, member.team, member.name)?.samples ?? 0;
        const team = teamUsed.get(day, member.team).samples;
        if (personal + samples > member.daily_samples || team + samples > member.team_limit) {
          db.exec("ROLLBACK");
          return "team_quota_exhausted";
        }
        charge.run(day, member.team, member.name, samples);
        db.exec("COMMIT");
        return null;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function reply(socket, status) {
  const reason = { 401: "Unauthorized", 404: "Not Found", 429: "Too Many Requests", 503: "Service Unavailable" }[status];
  const retry = status === 429 ? "Retry-After: 2\r\n" : "";
  socket.end(`HTTP/1.1 ${status} ${reason}\r\n${retry}Connection: close\r\nContent-Length: 0\r\n\r\n`);
}

function sendText(socket, message) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount > MAX_WIRE_QUEUE) {
    socket.close(1013, "Connection too slow");
    return false;
  }
  socket.send(message);
  return true;
}

function pcmSamples(audio) {
  if (typeof audio !== "string" || audio.length > AUDIO_LIMIT * 2
      || audio.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) return 0;
  const bytes = Buffer.from(audio, "base64").length;
  return bytes > 0 && bytes <= AUDIO_LIMIT && bytes % 2 === 0 ? bytes / 2 : 0;
}

export function attachGateway(http, accounts, connectUpstream) {
  const server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: FRAME_LIMIT });
  const socketsByMember = new Map();
  http.on("upgrade", (request, socket, head) => {
    if (request.url !== "/realtime") return reply(socket, 404);
    const match = /^Bearer (agb_[A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "");
    let member;
    try { member = match && accounts.auth(match[1]); } catch { return reply(socket, 503); }
    if (!member) return reply(socket, 401);
    const account = JSON.stringify([member.team, member.name]);
    const sessions = socketsByMember.get(account) ?? new Set();
    if (sessions.size >= 2) return reply(socket, 429);
    server.handleUpgrade(request, socket, head, (downstream) => {
      sessions.add(downstream);
      socketsByMember.set(account, sessions);
      let upstream;
      try { upstream = connectUpstream(); }

      catch {
        sessions.delete(downstream);
        if (!sessions.size) socketsByMember.delete(account);
        downstream.close(1011, "Voice service unavailable");
        return;
      }
      const initial = [];
      const readyItems = new Set();
      let configured = false;
      let responseActive = false;
      let opened = false;
      const deadline = setTimeout(() => downstream.close(1000, "Session duration limit"), 60 * 60 * 1000);
      let alive = true;
      downstream.on("pong", () => { alive = true; });
      const heartbeat = setInterval(() => {
        if (!alive) { downstream.terminate(); return; }
        let active = false;
        try { active = accounts.active(member.token_hash); } catch { /* fail closed */ }
        if (!opened || !active) { downstream.close(1008, "Account unavailable"); return; }
        alive = false;
        downstream.ping();
        if (upstream.readyState === WebSocket.OPEN) upstream.ping();
      }, 30_000);
      function terminate(code, reason = "Request rejected") {
        sendText(downstream, JSON.stringify({ type: "error", error: { code, message: reason } }));
        downstream.close(1008, reason);
      }
      downstream.once("close", () => {
        clearTimeout(deadline);
        clearInterval(heartbeat);
        sessions.delete(downstream);
        if (!sessions.size) socketsByMember.delete(account);
        upstream.terminate();
      });
      downstream.on("error", () => downstream.terminate());
      upstream.once("open", () => {
        opened = true;
        for (const message of initial) sendText(upstream, message);
        initial.length = 0;
      });
      upstream.on("unexpected-response", (request, response) => {
        if (response.statusCode === 429) {
          const hint = String(response.headers["retry-after"] ?? "").trim();
          const millis = /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
          const error = { code: "rate_limit_exceeded", message: "Voice service rate limit" };
          if (Number.isSafeInteger(millis) && millis >= 0) error.retry_after_ms = millis;
          sendText(downstream, JSON.stringify({ type: "error", error }));
          downstream.close(1013, "Voice service rate limit");
        } else {
          downstream.close(1011, "Voice service unavailable");
        }
        response.resume();
        request.destroy();
      });
      upstream.on("error", () => downstream.close(1011, "Voice service unavailable"));
      upstream.once("close", () => downstream.close(1011, "Voice service ended"));
      upstream.on("message", (message, binary) => {
        if (binary) return;
        const wire = message.toString();
        let event;
        try { event = JSON.parse(wire); } catch { return terminate("invalid_event"); }
        if (event.type === "input_audio_buffer.committed") {
          readyItems.add(event.item_id);
          if (readyItems.size > 64) readyItems.delete(readyItems.values().next().value);
        }
        if (event.type === "response.done") responseActive = false;
        sendText(downstream, wire);
      });
      downstream.on("message", (message, binary) => {
        let event;
        try { event = binary ? null : JSON.parse(message.toString()); } catch { return terminate("invalid_event"); }
        if (!event || typeof event !== "object") return terminate("invalid_event");
        let outgoing;
        switch (event.type) {
          case "session.update": {
            const session = event.session;
            const input = session?.audio?.input;
            if (configured || input?.format?.type !== "audio/pcm" || input.format.rate !== 24000
                || session.output_modalities?.length !== 1 || session.output_modalities[0] !== "text"
                || (input.turn_detection !== null && (input.turn_detection?.type !== "semantic_vad"
                    || input.turn_detection.create_response !== false || input.turn_detection.interrupt_response !== false))) {
              return terminate("invalid_event");
            }
            configured = true;
            outgoing = { type: event.type, session: { type: "realtime", output_modalities: ["text"],
              instructions: String(session.instructions ?? "").slice(0, 8000),
              audio: { input: { format: input.format, turn_detection: input.turn_detection } } } };
            break;
          }
          case "input_audio_buffer.append": {
            const samples = pcmSamples(event.audio);
            if (!configured || !samples) return terminate("invalid_event");
            let error;
            try { error = accounts.spend(member.token_hash, samples); } catch { error = "server_error"; }
            if (error) return terminate(error, error === "team_quota_exhausted" ? "Daily audio quota exhausted" : "Account unavailable");
            outgoing = { type: event.type, audio: event.audio };
            break;
          }
          case "input_audio_buffer.commit":
            if (!configured) return terminate("invalid_event");
            outgoing = { type: event.type };
            break;
          case "conversation.item.delete":
            if (typeof event.item_id !== "string" || event.item_id.length > 120) return terminate("invalid_event");
            outgoing = { type: event.type, item_id: event.item_id };
            if (typeof event.event_id === "string" && event.event_id.length <= 120) outgoing.event_id = event.event_id;
            break;
          case "response.create": {
            const response = event.response;
            const entry = response?.input?.[0];
            const sequence = response?.metadata?.sequence;
            if (responseActive || !/^\d{1,16}$/.test(sequence) || response?.input?.length !== 1
                || entry?.type !== "item_reference" || !readyItems.delete(entry.id)) {
              return terminate("invalid_event");
            }
            responseActive = true;
            outgoing = { type: event.type, response: {
              conversation: "none", output_modalities: ["text"], input: [{ type: entry.type, id: entry.id }],
              instructions: String(response.instructions ?? "").slice(0, 8000), metadata: { sequence },
            } };
            break;
          }
          default:
            return terminate("invalid_event");
        }
        const wire = JSON.stringify(outgoing);
        if (!opened) {
          if (initial.length >= 2 || event.type !== "session.update") return terminate("invalid_event");
          initial.push(wire);
        } else {
          sendText(upstream, wire);
        }
      });
    });
  });
  return server;
}

function admin(accounts, [command, team, member, budget]) {
  const db = accounts.db;
  const validName = (name) => typeof name === "string" && /^[\w.-]{1,64}$/.test(name);
  const samples = (minutes) => {
    const count = Number(minutes);
    if (!Number.isSafeInteger(count) || count < 1 || count > 1440) throw new Error("Daily minutes must be from 1 to 1440.");
    return count * AUDIO_PER_MINUTE;
  };
  if (!validName(team)) throw new Error("A team name is required.");
  if (command === "team") {
    db.prepare(`INSERT INTO teams VALUES(?,?) ON CONFLICT(name) DO UPDATE SET daily_samples=excluded.daily_samples`)
      .run(team, samples(member));
  } else if (command === "usage") {
    console.log(JSON.stringify(db.prepare(`SELECT day, member, samples / ${AUDIO_PER_MINUTE}.0 AS audio_minutes
      FROM member_usage WHERE team=? ORDER BY day DESC, member LIMIT 150`).all(team), null, 2));
  } else if (!validName(member)) {
    throw new Error("A member name is required.");
  } else if (command === "issue") {
    const token = "agb_" + randomBytes(32).toString("base64url");
    db.prepare(`INSERT INTO members(team,name,token_hash,daily_samples) VALUES(?,?,?,?)
      ON CONFLICT(team,name) DO UPDATE SET token_hash=excluded.token_hash, daily_samples=excluded.daily_samples, revoked=0`)
      .run(team, member, digest(token), samples(budget));
    console.log(token);
  } else if (command === "revoke") {
    db.prepare("UPDATE members SET revoked=1 WHERE team=? AND name=?").run(team, member);
  } else {
    throw new Error("Use team, issue, revoke, usage, or serve.");
  }
}

function start() {
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  if (!command) throw new Error("Use team, issue, revoke, usage, or serve.");
  const accounts = teamDatabase(process.env.AGROBRIDGE_TEAM_DB ?? "./team-workspace.sqlite3");
  if (command !== "serve") {
    try { admin(accounts, [command, ...args]); } finally { accounts.db.close(); }
    return;
  }
  const { OPENAI_API_KEY, AGROBRIDGE_TEAM_CERT, AGROBRIDGE_TEAM_KEY } = process.env;
  const model = process.env.AGROBRIDGE_REALTIME_MODEL ?? "gpt-realtime-2.1-mini";
  if (!OPENAI_API_KEY || !AGROBRIDGE_TEAM_CERT || !AGROBRIDGE_TEAM_KEY || !/^[\w.-]+$/.test(model)) {
    throw new Error("The server needs a project API key, TLS certificate, TLS private key and a valid model ID.");
  }
  const server = createServer({
    cert: readFileSync(AGROBRIDGE_TEAM_CERT), key: readFileSync(AGROBRIDGE_TEAM_KEY), minVersion: "TLSv1.2",
  }, (_request, response) => response.writeHead(404).end());
  attachGateway(server, accounts, () => new WebSocket(
    `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`,
    { headers: { Authorization: `Bearer ${OPENAI_API_KEY}` }, perMessageDeflate: false, handshakeTimeout: 10_000 },
  ));
  server.listen(Number(process.env.AGROBRIDGE_TEAM_PORT ?? 8443), process.env.AGROBRIDGE_TEAM_HOST ?? "127.0.0.1");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { start(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
