import { EventEmitter } from "node:events";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Grabacion a disco desactivada: el harness no debe escribir WAVs. vi.stubEnv en
// un bloque hoisted corre ANTES de que se evalue env.ts (los imports/mocks se
// elevan al tope), y vi.unstubAllEnvs() en afterAll RESTAURA el entorno para no
// filtrar la variable a otros archivos (no depende de isolate:true).
vi.hoisted(() => {
  vi.stubEnv("VOICE_RECORDING_ENABLED", "false");
});

// Hallazgos H1 / H4 / H5: idempotencia del failover y timers de despedida
// rastreados. Se mockean SOLO las dependencias externas pesadas (seguimiento
// multicanal y cierre de sesion en BD); el resto (PacedPlayer, recorder no-op,
// live-listen) corre real con un socket falso.
const { runFailedOutboundFollowUp, finishVoiceSession } = vi.hoisted(() => ({
  runFailedOutboundFollowUp: vi.fn(async () => undefined),
  finishVoiceSession: vi.fn(async () => undefined)
}));
vi.mock("../../src/modules/voice/voice-orchestrator.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/modules/voice/voice-orchestrator.service.js")>();
  // Solo se sustituyen las dos funciones ejercidas por el ciclo de vida; el resto
  // (p.ej. executeToolAction, del que depende realtime-tools) se conserva real.
  return { ...actual, runFailedOutboundFollowUp, finishVoiceSession };
});

import { RealtimeCallSession } from "../../src/modules/voice/realtime-session.js";

/** Socket falso suficiente para PacedPlayer (destroyed + write) y end(). */
function fakeSocket() {
  const sock = new EventEmitter() as any;
  sock.destroyed = false;
  sock.write = vi.fn(() => true);
  sock.end = vi.fn(() => { sock.destroyed = true; });
  sock.remoteAddress = "127.0.0.1";
  return sock;
}

function makeAttachedSession(sessionId: string) {
  const onClose = vi.fn();
  const socket = fakeSocket();
  // El constructor con socket adjunta la sesion (attached = true).
  const session = new RealtimeCallSession(socket as any, sessionId, onClose);
  return { session: session as any, socket, onClose };
}

beforeEach(() => {
  runFailedOutboundFollowUp.mockClear();
  finishVoiceSession.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

afterAll(() => {
  vi.unstubAllEnvs();
});

describe("failover idempotente (hallazgo H1)", () => {
  it("dos disparos concurrentes ejecutan el seguimiento y el cierre una sola vez", async () => {
    const { session, onClose } = makeAttachedSession("sess-h1a");
    await Promise.all([session.failover("openai_timeout"), session.failover("openai_error")]);
    expect(runFailedOutboundFollowUp).toHaveBeenCalledTimes(1);
    expect(finishVoiceSession).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("un disparo posterior reusa la promesa memoizada (no re-ejecuta)", async () => {
    const { session } = makeAttachedSession("sess-h1b");
    await session.failover("openai_error");
    await session.failover("openai_error_again");
    expect(runFailedOutboundFollowUp).toHaveBeenCalledTimes(1);
    expect(finishVoiceSession).toHaveBeenCalledTimes(1);
  });
});

describe("timers de despedida rastreados (hallazgo H4/H5)", () => {
  it("afterFarewell programa como maximo un ciclo; la segunda llamada se ignora", async () => {
    vi.useFakeTimers();
    const { session } = makeAttachedSession("sess-h4a");
    session.afterFarewell("hangup");
    expect(session.endScheduled).toBe(true);
    const pollHandle = session.farewellPollTimer;
    // Segunda invocacion: no reemplaza el timer ni arranca otro ciclo.
    session.afterFarewell("transfer");
    expect(session.farewellPollTimer).toBe(pollHandle);
    // Sin audio pendiente (pendingMs=0): el poll limpia y programa el corte final.
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(500);
    // end() corrio exactamente una vez.
    expect(finishVoiceSession).toHaveBeenCalledTimes(1);
    expect(session.farewellPollTimer).toBeNull();
    expect(session.farewellFinalTimer).toBeNull();
  });

  it("end() limpia los timers de despedida en vuelo (no queda ninguno huerfano)", async () => {
    vi.useFakeTimers();
    const { session } = makeAttachedSession("sess-h4b");
    session.afterFarewell("hangup");
    expect(session.farewellPollTimer).not.toBeNull();
    // Cierre por otra via ANTES de que el poll dispare.
    await session.end("openai_closed");
    expect(session.farewellPollTimer).toBeNull();
    expect(session.farewellFinalTimer).toBeNull();
    const finishCallsAfterEnd = finishVoiceSession.mock.calls.length;
    // Avanzar el reloj: ningun timer huerfano debe re-disparar end()/finish.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(finishVoiceSession.mock.calls.length).toBe(finishCallsAfterEnd);
  });
});
