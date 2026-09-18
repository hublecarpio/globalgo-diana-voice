import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// La API key SOLO desde env (stub); nunca hardcodeada. Se fija antes de importar env.
vi.hoisted(() => {
  vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
  vi.stubEnv("ELEVENLABS_VOICE_ID", "voice-x");
});

import {
  isElevenLabsConfigured,
  splitSpeakableChunks,
  streamElevenLabs,
  synthesizeElevenLabs
} from "../../src/modules/voice/elevenlabs.service.js";

afterEach(() => vi.unstubAllGlobals());
afterAll(() => vi.unstubAllEnvs());

describe("elevenlabs.service", () => {
  it("configurada cuando hay API key", () => {
    expect(isElevenLabsConfigured()).toBe(true);
  });

  it("sintetiza: ulaw_8000 -> PCM16 8kHz (2 bytes por muestra)", async () => {
    const ulaw = Buffer.from([0x00, 0xff, 0x7f, 0x80]); // 4 muestras u-law
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => ulaw })) as any);
    const pcm = await synthesizeElevenLabs("hola");
    expect(pcm).toBeInstanceOf(Buffer);
    expect(pcm!.length).toBe(ulaw.length * 2); // PCM16 = 2 bytes/muestra
  });

  it("4xx del proveedor -> null (no rompe la llamada)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, text: async () => "unauthorized" })) as any);
    expect(await synthesizeElevenLabs("hola")).toBeNull();
  });

  it("abort (barge-in) -> null silencioso", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; }) as any);
    expect(await synthesizeElevenLabs("hola")).toBeNull();
  });

  it("texto vacio -> null (no llama al proveedor)", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f as any);
    expect(await synthesizeElevenLabs("   ")).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});

describe("splitSpeakableChunks (trocear por frases para no esperar al texto completo)", () => {
  it("emite la frase cerrada y conserva el resto sin cerrar", () => {
    const [ready, rest] = splitSpeakableChunks(
      "Hola, soy Gonzalo de Global Go y te llamo por tu solicitud. Ahora te hago unas preg"
    );
    expect(ready).toEqual(["Hola, soy Gonzalo de Global Go y te llamo por tu solicitud."]);
    expect(rest.trim()).toBe("Ahora te hago unas preg");
  });

  it("no trocea frases demasiado cortas (evita audio entrecortado)", () => {
    const [ready, rest] = splitSpeakableChunks("Si. Ya. Claro.");
    expect(ready).toEqual([]);
    expect(rest).toBe("Si. Ya. Claro.");
  });

  it("corta con ? y ! ademas del punto", () => {
    const [ready] = splitSpeakableChunks("Buenos dias, le llamo de Financiera Global Go, como esta usted hoy? Bien");
    expect(ready[0].endsWith("?")).toBe(true);
  });

  it("varias frases largas seguidas salen en orden", () => {
    const a = "Primera frase suficientemente larga para superar el minimo exigido.";
    const b = "Segunda frase tambien larga para superar el minimo exigido aqui.";
    const [ready, rest] = splitSpeakableChunks(`${a} ${b} cola`);
    expect(ready).toEqual([a, b]);
    expect(rest.trim()).toBe("cola");
  });
});

describe("streamElevenLabs (audio por trozos: baja el TTFB)", () => {
  function bodyFrom(chunks: number[][]) {
    return { [Symbol.asyncIterator]: async function* () { for (const c of chunks) yield new Uint8Array(c); } };
  }

  it("entrega cada trozo conforme llega, convertido a PCM16", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, body: bodyFrom([[0x00, 0xff], [0x7f]]) })) as any);
    const recibidos: Buffer[] = [];
    const ok = await streamElevenLabs("hola que tal", (pcm) => recibidos.push(pcm));
    expect(ok).toBe(true);
    expect(recibidos).toHaveLength(2);           // 2 trozos, no un bloque unico
    expect(recibidos[0].length).toBe(2 * 2);     // u-law 1 byte -> PCM16 2 bytes
    expect(recibidos[1].length).toBe(1 * 2);
  });

  it("usa el endpoint /stream con el voice_id y modelo indicados", async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, body: bodyFrom([[0x00]]) }));
    vi.stubGlobal("fetch", f as any);
    await streamElevenLabs("hola", () => {}, undefined, { voiceId: "voz-x", model: "modelo-y" });
    const url = String((f as any).mock.calls[0][0]);
    expect(url).toContain("/voz-x/stream");
    expect(url).toContain("output_format=ulaw_8000");
    expect(JSON.parse((f as any).mock.calls[0][1].body).model_id).toBe("modelo-y");
  });

  it("abort (barge-in) corta la entrega y no propaga error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; }) as any);
    const recibidos: Buffer[] = [];
    expect(await streamElevenLabs("hola", (p) => recibidos.push(p))).toBe(false);
    expect(recibidos).toHaveLength(0);
  });

  it("error del proveedor -> false, sin romper la llamada", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500, text: async () => "boom" })) as any);
    expect(await streamElevenLabs("hola", () => {})).toBe(false);
  });
});
