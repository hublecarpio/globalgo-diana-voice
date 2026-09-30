import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// env.ts parsea al importar la app: la base de grabaciones se fija ANTES.
const BASE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "diana-v1-rec-"));
process.env.VOICE_RECORDING_DIR = BASE_DIR;
process.env.API_AUTH_ENFORCED = "false";

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  apiCall: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  apiAgent: { findUnique: vi.fn() },
  voiceTurn: { findMany: vi.fn() },
  systemLog: { create: vi.fn() },
  rolePermission: { findMany: vi.fn() }
}));
vi.mock("../../src/config/database.js", () => ({ prisma: prismaMock }));

const CALL_ID = "77777777-7777-4777-8777-777777777777";
const SESSION_ID = "88888888-8888-4888-8888-888888888888";
const DAY = "2026-07-29";

/** WAV PCM16 mono 8kHz minimo (mismo fixture que tests/unit/recordings.test.ts). */
function tinyWav(samples = 400): Buffer {
  const dataBytes = samples * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}

function escribirGrabaciones() {
  const dianaDir = path.join(BASE_DIR, DAY, SESSION_ID);
  fs.mkdirSync(dianaDir, { recursive: true });
  fs.writeFileSync(path.join(dianaDir, "outbound.wav"), tinyWav());
  const bridgeDir = path.join(BASE_DIR, "bridge", DAY);
  fs.mkdirSync(bridgeDir, { recursive: true });
  fs.writeFileSync(path.join(bridgeDir, `${SESSION_ID}.wav`), tinyWav());
}

let app: any = null;

async function buildAppOnce() {
  const { buildApp } = await import("../../src/app.js");
  return buildApp();
}

beforeEach(() => {
  vi.clearAllMocks();
  fs.rmSync(BASE_DIR, { recursive: true, force: true });
  fs.mkdirSync(BASE_DIR, { recursive: true });
  escribirGrabaciones();
  prismaMock.systemLog.create.mockResolvedValue({ id: "log-1" });
  prismaMock.rolePermission.findMany.mockResolvedValue([]);
  prismaMock.apiCall.findFirst.mockResolvedValue({ id: CALL_ID, agentId: "a1", sessionId: SESSION_ID, status: "ended" });
});

afterAll(async () => {
  if (app) await app.close();
  fs.rmSync(BASE_DIR, { recursive: true, force: true });
});

describe("GET /v1/calls/:id/recording", () => {
  it("sin kind sirve bridge y anuncia la pista en X-Recording-Kind", async () => {
    app = app ?? (await buildAppOnce());
    const res = await app.inject({ method: "GET", url: `/v1/calls/${CALL_ID}/recording` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("audio/wav");
    expect(res.headers["x-recording-kind"]).toBe("bridge");
    expect(res.headers["content-disposition"]).toContain(`${CALL_ID}-bridge.wav`);
    expect(res.rawPayload.subarray(0, 4).toString("ascii")).toBe("RIFF");
  });

  it("kind explicito, kind invalido y call inexistente", async () => {
    app = app ?? (await buildAppOnce());
    const outbound = await app.inject({ method: "GET", url: `/v1/calls/${CALL_ID}/recording?kind=outbound` });
    expect(outbound.statusCode).toBe(200);
    expect(outbound.headers["x-recording-kind"]).toBe("outbound");

    // kind fuera del enum: zod corta. El repo no mapea ZodError a 400 (defecto
    // preexistente), lo relevante es que no sirve audio.
    const basura = await app.inject({ method: "GET", url: `/v1/calls/${CALL_ID}/recording?kind=basura` });
    expect(basura.statusCode).toBeGreaterThanOrEqual(400);
    expect(basura.headers["x-recording-kind"]).toBeUndefined();

    prismaMock.apiCall.findFirst.mockResolvedValue(null);
    const inexistente = await app.inject({ method: "GET", url: `/v1/calls/${CALL_ID}/recording` });
    expect(inexistente.statusCode).toBe(404);
  });

  it("llamada sin archivos en disco -> 404; call sin sessionId -> 404", async () => {
    app = app ?? (await buildAppOnce());
    fs.rmSync(BASE_DIR, { recursive: true, force: true });
    fs.mkdirSync(BASE_DIR, { recursive: true });
    const sinArchivos = await app.inject({ method: "GET", url: `/v1/calls/${CALL_ID}/recording` });
    expect(sinArchivos.statusCode).toBe(404);

    prismaMock.apiCall.findFirst.mockResolvedValue({ id: CALL_ID, agentId: "a1", sessionId: null, status: "ended" });
    const sinSesion = await app.inject({ method: "GET", url: `/v1/calls/${CALL_ID}/recording` });
    expect(sinSesion.statusCode).toBe(404);
  });

  it("GET /v1/calls/:id/recordings lista kinds y bytes; sin sessionId lista vacia (no 404)", async () => {
    app = app ?? (await buildAppOnce());
    const res = await app.inject({ method: "GET", url: `/v1/calls/${CALL_ID}/recordings` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.call_id).toBe(CALL_ID);
    expect(body.recordings.map((r: any) => r.kind).sort()).toEqual(["bridge", "outbound"]);
    for (const r of body.recordings) expect(r.bytes).toBeGreaterThan(44);

    prismaMock.apiCall.findFirst.mockResolvedValue({ id: CALL_ID, agentId: "a1", sessionId: null, status: "ended" });
    const vacio = await app.inject({ method: "GET", url: `/v1/calls/${CALL_ID}/recordings` });
    expect(vacio.statusCode).toBe(200);
    expect(vacio.json().recordings).toEqual([]);
  });

  it("GET /v1/calls/:id incluye recording_url; la lista NO lo trae (coste de I/O)", async () => {
    app = app ?? (await buildAppOnce());
    prismaMock.voiceTurn.findMany.mockResolvedValue([]);
    const detalle = await app.inject({ method: "GET", url: `/v1/calls/${CALL_ID}` });
    expect(detalle.statusCode).toBe(200);
    expect(detalle.json().recording_url).toBe(`/v1/calls/${CALL_ID}/recording`);

    prismaMock.apiCall.findMany.mockResolvedValue([{ id: CALL_ID, agentId: "a1", sessionId: SESSION_ID, status: "ended" }]);
    const lista = await app.inject({ method: "GET", url: "/v1/calls" });
    expect(lista.statusCode).toBe(200);
    expect("recording_url" in lista.json().calls[0]).toBe(false);
  });
});
