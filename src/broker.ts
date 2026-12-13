import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const VERSION = 1;
const OUTCOME_TIMEOUT_MS = 60_000;
const MAX_REPLY_BYTES = 64 * 1024;
const uuid = Type.String({ pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" });
const endpoint = Type.Object({ cwd: Type.String({ minLength: 1 }), session: Type.String({ minLength: 1 }) });
const base = { version: Type.Literal(VERSION), id: uuid, source: endpoint, target: endpoint };
const recordSchema = Type.Union([
  Type.Object({ ...base, state: Type.Literal("prepared") }),
  Type.Object({ ...base, state: Type.Literal("committed") }),
  Type.Object({ ...base, state: Type.Literal("failed"), error: Type.String({ minLength: 1 }) }),
]);
export type BrokerRecord = Static<typeof recordSchema>;
export type BrokerContext = { socket: string; token: string };
export type BrokerRequest = { op: "restart"; record: string } | { op: "arrived"; record: string; id: string } | { op: "abort"; record: string; id: string; error: string };
export type BrokerRestartReply = { accepted: true } | { accepted: false; error: string };
export type BrokerArrivalReply = { committed: true } | { committed: false; error: string };
const restartReplySchema = Type.Union([Type.Object({ accepted: Type.Literal(true) }), Type.Object({ accepted: Type.Literal(false), error: Type.String({ minLength: 1 }) })]);
const arrivalReplySchema = Type.Union([Type.Object({ committed: Type.Literal(true) }), Type.Object({ committed: Type.Literal(false), error: Type.String({ minLength: 1 }) })]);

/** Only the direct child of the broker may use inherited broker credentials. */
export function brokerContext(env: NodeJS.ProcessEnv = process.env, parentPid = process.ppid): BrokerContext | undefined {
  const socket = env.PI_HERDR_TELEPORT_SOCKET;
  const token = env.PI_HERDR_TELEPORT_TOKEN;
  if (!socket?.trim() || !token?.trim() || env.PI_HERDR_RPC_OWNER !== String(parentPid)) return;
  return { socket, token };
}

function parseRecord(value: unknown): BrokerRecord {
  if (!Value.Check(recordSchema, value) || ![value.source.cwd, value.source.session, value.target.cwd, value.target.session].every(isAbsolute)) {
    throw new Error("Invalid broker operation record; inspect it before continuing.");
  }
  return value;
}

export function syncDirectory(path: string): void {
  // Windows supports flushing file contents, but Node cannot open directories for fsync there.
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Create and sync a private operation record before contacting the broker. */
export function createBrokerRecord(root: string, input: { id: string; source: BrokerRecord["source"]; target: BrokerRecord["target"] }): { path: string; record: BrokerRecord } {
  const record = parseRecord({ version: VERSION, ...input, state: "prepared" });
  if (!isAbsolute(root)) throw new Error("Broker record root must be absolute.");
  root = resolve(root);
  const createdRoot = mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = join(root, record.id);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, "operation.json");
  const fd = openSync(path, "wx", 0o600);
  try { fchmodSync(fd, 0o600); writeFileSync(fd, `${JSON.stringify(record)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(dir);
  syncDirectory(root);
  if (createdRoot) {
    // Persist each newly created ancestor's directory entry too.
    let ancestor = dirname(root);
    const last = dirname(createdRoot);
    while (true) {
      syncDirectory(ancestor);
      if (ancestor === last) break;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new Error("Cannot sync broker record ancestors.");
      ancestor = parent;
    }
  }
  return { path, record };
}

/** Read only a private, regular record; malformed or unsafe records require inspection. */
export function readBrokerRecord(path: string): BrokerRecord {
  if (!isAbsolute(path)) throw new Error("Broker record path must be absolute.");
  const dir = lstatSync(dirname(path));
  if (!dir.isDirectory() || (process.platform !== "win32" && ((dir.mode & 0o077) !== 0 || dir.uid !== process.getuid?.()))) throw new Error("Unsafe broker record directory.");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || (process.platform !== "win32" && ((file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()))) throw new Error("Unsafe broker record file.");
    return parseRecord(JSON.parse(readFileSync(fd, "utf8")) as unknown);
  } finally { closeSync(fd); }
}

/** A missing or malformed reply is an unknown outcome, not a rejection or permission to retry. */
export function brokerRequest(context: BrokerContext, request: Extract<BrokerRequest, { op: "restart" }>, timeoutMs?: number): Promise<BrokerRestartReply>;
export function brokerRequest(context: BrokerContext, request: Exclude<BrokerRequest, { op: "restart" }>, timeoutMs?: number, onSent?: () => void): Promise<BrokerArrivalReply>;
export function brokerRequest(context: BrokerContext, request: BrokerRequest, timeoutMs = OUTCOME_TIMEOUT_MS, onSent?: () => void): Promise<BrokerRestartReply | BrokerArrivalReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(context.socket);
    let buffer = "";
    let done = false;
    const timer = setTimeout(() => finish(new Error("Broker request timed out; outcome is unknown.")), timeoutMs);
    function finish(error?: Error, reply?: BrokerRestartReply | BrokerArrivalReply): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(reply!);
    }
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ version: VERSION, token: context.token, ...request })}\n`, (error) => { if (!error) onSent?.(); }));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_REPLY_BYTES) return finish(new Error("Broker reply exceeds the size limit; outcome is unknown."));
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const value: unknown = JSON.parse(buffer.slice(0, end));
        if (request.op === "restart" && Value.Check(restartReplySchema, value)) return finish(undefined, value);
        if (request.op !== "restart" && Value.Check(arrivalReplySchema, value)) return finish(undefined, value);
        finish(new Error("Invalid broker reply; outcome is unknown."));
      } catch { finish(new Error("Invalid broker reply; outcome is unknown.")); }
    });
    socket.on("error", (error) => finish(new Error(`Broker connection failed; outcome is unknown: ${error.message}`)));
    socket.on("close", () => finish(new Error("Broker disconnected without a reply; outcome is unknown.")));
  });
}
