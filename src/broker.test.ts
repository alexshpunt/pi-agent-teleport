import { afterEach, describe, expect, test } from "vitest";
import { createServer, type Server } from "node:net";
import { mkdtempSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { brokerContext, brokerRequest, createBrokerRecord, readBrokerRecord } from "./broker.ts";
import { syncDirectory } from "./core.ts";

const dirs: string[] = [];
const servers: Server[] = [];
function scratch(): string { const dir = mkdtempSync(join(tmpdir(), "teleport-broker-test-")); dirs.push(dir); return dir; }
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const endpoints = { source: { cwd: "/source", session: "/source/session.jsonl" }, target: { cwd: "/target", session: "/target/session.jsonl" } };

describe("managed RPC broker", () => {
  test("does not attempt directory fsync on Windows", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      expect(() => syncDirectory(join(scratch(), "missing-directory"))).not.toThrow();
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  });

  test("requires a socket, token and the current parent owner", () => {
    const env = { PI_HERDR_TELEPORT_SOCKET: "/tmp/broker.sock", PI_HERDR_TELEPORT_TOKEN: "token", PI_HERDR_RPC_OWNER: "42" };
    expect(brokerContext(env, 42)).toEqual({ socket: env.PI_HERDR_TELEPORT_SOCKET, token: "token" });
    expect(brokerContext(env, 43)).toBeUndefined();
    for (const name of Object.keys(env)) expect(brokerContext({ ...env, [name]: "" }, 42)).toBeUndefined();
  });

  test("creates an exclusive private durable record and reads broker outcomes", () => {
    const root = scratch();
    const id = randomUUID();
    const { path, record } = createBrokerRecord(root, { id, ...endpoints });
    expect(record).toEqual({ version: 1, id, ...endpoints, state: "prepared" });
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readBrokerRecord(path)).toEqual(record);
    writeFileSync(path, JSON.stringify({ ...record, state: "failed", error: "fixture failure" }));
    expect(readBrokerRecord(path)).toEqual({ ...record, state: "failed", error: "fixture failure" });
    expect(() => createBrokerRecord(root, { id, ...endpoints })).toThrow();
    chmodSync(path, 0o644);
    expect(() => readBrokerRecord(path)).toThrow();
  });

  test("refuses malformed and inconsistent records", () => {
    const { path, record } = createBrokerRecord(scratch(), { id: randomUUID(), ...endpoints });
    for (const invalid of [{ ...record, state: "unknown" }, { ...record, state: "failed" }, { ...record, target: { ...record.target, cwd: "relative" } }, { ...record, id: "not-uuid" }]) {
      writeFileSync(path, JSON.stringify(invalid));
      expect(() => readBrokerRecord(path)).toThrow();
    }
  });

  test("sends one authenticated JSON line and handles fragmented response", async () => {
    const socket = join(scratch(), "broker.sock");
    const server = createServer((connection) => {
      connection.once("data", (data) => {
        expect(JSON.parse(data.toString())).toEqual({ version: 1, token: "secret", op: "restart", record: "/record" });
        connection.write('{"accepted":');
        connection.end('true}\n');
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    expect(await brokerRequest({ socket, token: "secret" }, { op: "restart", record: "/record" })).toEqual({ accepted: true });
  });

  test("accepts a failed arrival outcome and rejects a malformed reply", async () => {
    const socket = join(scratch(), "broker.sock");
    let requests = 0;
    const server = createServer((connection) => connection.on("data", () => {
      requests += 1;
      connection.end(requests === 1 ? '{"committed":false,"error":"fixture reason"}\n' : '{"committed":false}\n');
    }));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    const request = { op: "arrived" as const, record: "/record", id: randomUUID() };
    expect(await brokerRequest({ socket, token: "secret" }, request)).toEqual({ committed: false, error: "fixture reason" });
    await expect(brokerRequest({ socket, token: "secret" }, request)).rejects.toThrow();
  });

  test("times out without treating silence as a committed outcome", async () => {
    const socket = join(scratch(), "broker.sock");
    const server = createServer((connection) => connection.on("data", () => {}));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    await expect(brokerRequest({ socket, token: "secret" }, { op: "arrived", record: "/record", id: randomUUID() }, 20)).rejects.toThrow();
  });

  test("treats a disconnected or silent broker as unknown, not acceptance", async () => {
    const socket = join(scratch(), "broker.sock");
    const server = createServer((connection) => connection.on("data", () => connection.end()));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    await expect(brokerRequest({ socket, token: "secret" }, { op: "restart", record: "/record" })).rejects.toThrow();
  });
});
