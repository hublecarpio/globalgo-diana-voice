import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---- estado en memoria del mock de prisma ----------------------------------
const db = vi.hoisted(() => ({
  blocks: [] as any[],
  usages: [] as any[],
  customer: null as any,
  usageClock: 0,
  nextId: 1
}));

function matchBlock(block: any, where: any): boolean {
  if (!where) return true;
  if (where.key !== undefined) {
    if (typeof where.key === "string") {
      if (block.key !== where.key) return false;
    } else if (where.key.startsWith !== undefined && !block.key.startsWith(where.key.startsWith)) {
      return false;
    }
  }
  if (where.active !== undefined && block.active !== where.active) return false;
  if (where.audioStatus !== undefined && block.audioStatus !== where.audioStatus) return false;
  if (where.stage !== undefined && block.stage !== where.stage) return false;
  if (where.OR && !where.OR.some((sub: any) => matchBlock(block, sub))) return false;
  return true;
}

vi.mock("../../src/config/database.js", () => ({
  prisma: {
    scriptBlock: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.id) return db.blocks.find((b) => b.id === where.id) ?? null;
        const kv = where.key_variant;
        return db.blocks.find((b) => b.key === kv.key && b.variant === kv.variant) ?? null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: any) => {
        const found = db.blocks.find((b) => b.id === where.id);
        if (!found) throw new Error(`ScriptBlock ${where.id} no existe`);
        return { ...found };
      }),
      findMany: vi.fn(async ({ where }: any = {}) => {
        return db.blocks
          .filter((b) => matchBlock(b, where))
          .sort((a, b) => (a.key === b.key ? a.variant - b.variant : a.key < b.key ? -1 : 1))
          .map((b) => ({ ...b }));
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const block = db.blocks.find((b) => b.id === where.id);
        if (!block) throw new Error("update: no existe");
        Object.assign(block, data);
        return { ...block };
      }),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const kv = where.key_variant;
        const existing = db.blocks.find((b) => b.key === kv.key && b.variant === kv.variant);
        if (existing) {
          Object.assign(existing, update);
          return { ...existing };
        }
        const created = {
          id: `blk-${db.nextId++}`,
          stage: null,
          audioPath: null,
          voiceId: null,
          active: true,
          ...create
        };
        db.blocks.push(created);
        return { ...created };
      })
    },
    scriptUsage: {
      findFirst: vi.fn(async ({ where }: any) => {
        const rows = db.usages
          .filter((u) => u.blockKey === where.blockKey && (u.customerId ?? null) === (where.customerId ?? null))
          .sort((a, b) => b.usedAt - a.usedAt);
        return rows[0] ?? null;
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `use-${db.nextId++}`, usedAt: ++db.usageClock, ...data };
        db.usages.push(row);
        return row;
      })
    },
    customer: {
      findUnique: vi.fn(async () => db.customer)
    }
  }
}));

// ---- mock de TTS: devuelve PCM deterministico "pcm:<texto>" -----------------
const defaultTtsImpl = vi.hoisted(() => async (input: any) => {
  const pcm = Buffer.from(`pcm:${input.text}`, "utf8");
  return {
    provider: input.provider ?? "cartesia",
    model: "sonic-2",
    voice: input.voice ?? "voz-clonada-test",
    mimeType: "audio/pcm",
    audioBase64: pcm.toString("base64"),
    bytes: pcm.length,
    sampleRate: 8000
  };
});
const synthesizeSpeechMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/modules/voice/openai-audio.service.js", () => ({
  synthesizeSpeech: synthesizeSpeechMock
}));

type ScriptService = typeof import("../../src/modules/scripts/script.service.js");

let svc: ScriptService;
let audioDir: string;

beforeEach(async () => {
  db.blocks = [];
  db.usages = [];
  db.customer = null;
  db.usageClock = 0;
  db.nextId = 1;
  synthesizeSpeechMock.mockReset();
  synthesizeSpeechMock.mockImplementation(defaultTtsImpl);
  vi.resetModules();
  vi.unstubAllEnvs();
  audioDir = mkdtempSync(join(tmpdir(), "diana-scripts-"));
  vi.stubEnv("SCRIPT_AUDIO_DIR", audioDir);
  vi.stubEnv("CARTESIA_API_KEY", "test-cartesia-key");
  vi.stubEnv("CARTESIA_TTS_VOICE_ID", "voz-clonada-test");
  svc = await import("../../src/modules/scripts/script.service.js");
});

describe("placeholders", () => {
  it("sustituye [Nombre]/[N]/[Monto] y deja intactos los no provistos", () => {
    expect(svc.applyScriptVars("Hola [Nombre], tienes [N] cuotas de [Monto].", {
      Nombre: "Rosa",
      N: "tres",
      Monto: "doscientos treinta soles"
    })).toBe("Hola Rosa, tienes tres cuotas de doscientos treinta soles.");
    expect(svc.applyScriptVars("Cumplir el [fecha]", { Nombre: "Rosa" })).toBe("Cumplir el [fecha]");
    expect(svc.hasScriptVars("sin variables")).toBe(false);
    expect(svc.hasScriptVars("con [Nombre]")).toBe(true);
  });

  it("construye vars habladas del cliente", () => {
    const vars = svc.buildCustomerScriptVars({
      fullName: "Maria Fernanda Torres",
      currentOverdueInstallments: 3,
      weeklyInstallmentAmount: "320.00",
      totalOverdueAmount: "960.00",
      delinquencyStage: 2
    });
    expect(vars.Nombre).toBe("Maria");
    expect(vars.N).toBe("tres");
    expect(vars.Monto).toBe("trescientos veinte soles");
    expect(vars.MontoTotal).toBe("novecientos sesenta soles");
  });
});

describe("hash de materializacion", () => {
  it("es estable para el mismo texto y voz, y distinto si cambian", () => {
    const a = svc.materializationHash("Hola Rosa", "voz-1");
    expect(svc.materializationHash("Hola Rosa", "voz-1")).toBe(a);
    expect(svc.materializationHash("Hola Ana", "voz-1")).not.toBe(a);
    expect(svc.materializationHash("Hola Rosa", "voz-2")).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("WAV / PCM", () => {
  it("agrega cabecera canonica de 44 bytes y la quita sin perder muestras", () => {
    const pcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const wav = svc.pcm16ToWav(pcm);
    expect(wav.length).toBe(44 + pcm.length);
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(8000);
    expect(svc.wavToPcm16(wav).equals(pcm)).toBe(true);
    // PCM crudo sin cabecera pasa tal cual
    expect(svc.wavToPcm16(pcm).equals(pcm)).toBe(true);
  });

  it("guarda WAV en disco pero el repositorio devuelve PCM sin cabecera", async () => {
    const dto = await svc.upsertScriptBlock({ key: "g.test", etapa: "GLOBAL", text: "Si, te escucho." });
    expect(dto.audioStatus).toBe("RENDERED");
    expect(dto.audioPath).toBe(join(audioDir, "g.test", "1.wav"));
    const stored = readFileSync(dto.audioPath as string);
    expect(stored.subarray(0, 4).toString("ascii")).toBe("RIFF");

    const resolved = await svc.prismaScriptRepository.getActiveBlock("g.test");
    expect(resolved).not.toBeNull();
    expect(resolved!.pcm.equals(Buffer.from("pcm:Si, te escucho.", "utf8"))).toBe(true);
    expect(synthesizeSpeechMock).toHaveBeenCalledWith(expect.objectContaining({ provider: "cartesia", responseFormat: "pcm" }));
  });
});

describe("upsertScriptBlock", () => {
  it("marca PENDING y re-renderiza solo cuando cambia el texto", async () => {
    const { prisma } = await import("../../src/config/database.js");
    await svc.upsertScriptBlock({ key: "g.saludo", etapa: "GLOBAL", text: "Hola." });
    expect(synthesizeSpeechMock).toHaveBeenCalledTimes(1);

    // mismo texto: no re-renderiza ni pasa por PENDING
    const same = await svc.upsertScriptBlock({ key: "g.saludo", etapa: "GLOBAL", text: "Hola." });
    expect(same.audioStatus).toBe("RENDERED");
    expect(synthesizeSpeechMock).toHaveBeenCalledTimes(1);

    // texto nuevo: upsert marca PENDING y luego re-renderiza
    const changed = await svc.upsertScriptBlock({ key: "g.saludo", etapa: "GLOBAL", text: "Hola, buenas." });
    const upsertCalls = (prisma.scriptBlock.upsert as any).mock.calls;
    expect(upsertCalls.at(-1)[0].update).toEqual(expect.objectContaining({ audioStatus: "PENDING", audioPath: null }));
    expect(changed.audioStatus).toBe("RENDERED");
    expect(synthesizeSpeechMock).toHaveBeenCalledTimes(2);

    const resolved = await svc.prismaScriptRepository.getActiveBlock("g.saludo");
    expect(resolved!.pcm.equals(Buffer.from("pcm:Hola, buenas.", "utf8"))).toBe(true);
  });

  it("las plantillas quedan RENDERED sin llamar a TTS ni escribir audio base", async () => {
    const dto = await svc.upsertScriptBlock({ key: "t2.situacion", stage: 2, etapa: "SITUACION", text: "Mira [Nombre], cuentas con [N] cuotas vencidas." });
    expect(dto.audioStatus).toBe("RENDERED");
    expect(dto.audioPath).toBeNull();
    expect(synthesizeSpeechMock).not.toHaveBeenCalled();
  });
});

describe("rotacion de variantes", () => {
  it("evita la ultima variante usada por cliente (round-robin)", async () => {
    await svc.upsertScriptBlock({ key: "t1.opener", stage: 1, etapa: "GANCHO", variant: 1, text: "Gancho uno." });
    await svc.upsertScriptBlock({ key: "t1.opener", stage: 1, etapa: "GANCHO", variant: 2, text: "Gancho dos." });
    const repo = svc.prismaScriptRepository;

    let resolved = await repo.getActiveBlock("t1.opener", { customerId: "cust-1" });
    expect(resolved!.block.variant).toBe(1);
    await repo.markUsed("cust-1", "t1.opener", 1);

    resolved = await repo.getActiveBlock("t1.opener", { customerId: "cust-1" });
    expect(resolved!.block.variant).toBe(2);
    await repo.markUsed("cust-1", "t1.opener", 2);

    // wrap: tras usar la ultima vuelve a la primera
    resolved = await repo.getActiveBlock("t1.opener", { customerId: "cust-1" });
    expect(resolved!.block.variant).toBe(1);

    // el uso de un cliente no afecta a otro
    resolved = await repo.getActiveBlock("t1.opener", { customerId: "cust-2" });
    expect(resolved!.block.variant).toBe(1);
  });

  it("si solo hay una variante la repite y devuelve null sin bloques renderizados", async () => {
    await svc.upsertScriptBlock({ key: "g.unico", etapa: "GLOBAL", text: "Unica frase." });
    const repo = svc.prismaScriptRepository;
    await repo.markUsed("cust-1", "g.unico", 1);
    const resolved = await repo.getActiveBlock("g.unico", { customerId: "cust-1" });
    expect(resolved!.block.variant).toBe(1);
    expect(await repo.getActiveBlock("g.inexistente")).toBeNull();
  });
});

describe("renderTextToPcm (hallazgo 3)", () => {
  it("fuerza cartesia cuando esta configurada y entrega PCM 8k tal cual", async () => {
    const { pcm } = await svc.renderTextToPcm("hola prueba");
    expect(pcm.equals(Buffer.from("pcm:hola prueba", "utf8"))).toBe(true);
    expect(synthesizeSpeechMock).toHaveBeenCalledWith(expect.objectContaining({ provider: "cartesia", responseFormat: "pcm" }));
  });

  it("decima a 8k cuando el proveedor devuelve 24k (openai sin sampleRate declarado)", async () => {
    // 6 muestras int16 a 24k -> ratio 3 -> quedan las muestras 0 y 3.
    const pcm24 = Buffer.alloc(12);
    [100, 200, 300, 400, 500, 600].forEach((v, i) => pcm24.writeInt16LE(v, i * 2));
    synthesizeSpeechMock.mockResolvedValueOnce({
      provider: "openai",
      model: "tts",
      voice: "alloy",
      mimeType: "audio/pcm",
      audioBase64: pcm24.toString("base64"),
      bytes: pcm24.length
      // sin sampleRate: se asume 24000
    });
    const { pcm } = await svc.renderTextToPcm("texto largo");
    expect(pcm.length).toBe(4);
    expect(pcm.readInt16LE(0)).toBe(100);
    expect(pcm.readInt16LE(2)).toBe(400);
  });
});

describe("renderAllPendingBlocks y render lazy (hallazgo 6)", () => {
  function seedPending(key: string, text: string, extra: Record<string, unknown> = {}) {
    const row = {
      id: `blk-${db.nextId++}`,
      key,
      stage: null,
      etapa: "GLOBAL",
      variant: 1,
      text,
      audioPath: null,
      audioStatus: "PENDING",
      voiceId: null,
      active: true,
      ...extra
    };
    db.blocks.push(row);
    return row;
  }

  it("renderAllPendingBlocks: audio para textos planos, plantillas marcadas, fallos reportados", async () => {
    seedPending("g.uno", "Frase plana uno.");
    seedPending("t2.situacion", "Mira [Nombre], tienes [N] cuotas.", { stage: 2, etapa: "SITUACION" });
    seedPending("g.roto", "Frase que revienta.");
    synthesizeSpeechMock.mockImplementation(async (input: any) => {
      if (input.text === "Frase que revienta.") throw new Error("tts caido");
      const pcm = Buffer.from(`pcm:${input.text}`, "utf8");
      return { provider: "cartesia", model: "sonic-2", voice: "v", mimeType: "audio/pcm", audioBase64: pcm.toString("base64"), bytes: pcm.length, sampleRate: 8000 };
    });

    const result = await svc.renderAllPendingBlocks();
    expect(result.rendered).toEqual(["g.uno#1"]);
    expect(result.skippedTemplates).toEqual(["t2.situacion#1"]);
    expect(result.failed).toEqual(["g.roto#1"]);
    expect(db.blocks.find((b) => b.key === "g.uno")!.audioStatus).toBe("RENDERED");
    expect(db.blocks.find((b) => b.key === "t2.situacion")!.audioStatus).toBe("RENDERED"); // plantilla lista sin TTS
    expect(db.blocks.find((b) => b.key === "t2.situacion")!.audioPath).toBeNull();
    expect(db.blocks.find((b) => b.key === "g.roto")!.audioStatus).toBe("FAILED");
  });

  it("getActiveBlock renderiza al vuelo un bloque seed PENDING sin placeholders", async () => {
    seedPending("g.lazy", "Frase seed sin render.");
    const resolved = await svc.prismaScriptRepository.getActiveBlock("g.lazy");
    expect(resolved).not.toBeNull();
    expect(resolved!.pcm.equals(Buffer.from("pcm:Frase seed sin render.", "utf8"))).toBe(true);
    expect(db.blocks.find((b) => b.key === "g.lazy")!.audioStatus).toBe("RENDERED");
  });

  it("render lazy anti-estampida: llamadas concurrentes comparten un solo render", async () => {
    seedPending("g.estampida", "Frase concurrente.");
    const [a, b, c] = await Promise.all([
      svc.prismaScriptRepository.getActiveBlock("g.estampida"),
      svc.prismaScriptRepository.getActiveBlock("g.estampida"),
      svc.prismaScriptRepository.getActiveBlock("g.estampida")
    ]);
    expect(a && b && c).toBeTruthy();
    expect(synthesizeSpeechMock).toHaveBeenCalledTimes(1);
  });

  it("un bloque FAILED no se reintenta en cada getActiveBlock (render 'una vez')", async () => {
    seedPending("g.fallido", "Frase imposible.");
    synthesizeSpeechMock.mockRejectedValueOnce(new Error("tts caido"));
    expect(await svc.prismaScriptRepository.getActiveBlock("g.fallido")).toBeNull();
    expect(db.blocks.find((b) => b.key === "g.fallido")!.audioStatus).toBe("FAILED");
    synthesizeSpeechMock.mockClear();
    expect(await svc.prismaScriptRepository.getActiveBlock("g.fallido")).toBeNull();
    expect(synthesizeSpeechMock).not.toHaveBeenCalled();
  });
});

describe("materializacion de plantillas", () => {
  it("renderiza la primera vez con vars, cachea por hash y exige vars completas", async () => {
    await svc.upsertScriptBlock({ key: "t2.situacion", stage: 2, etapa: "SITUACION", text: "Mira [Nombre], cuentas con [N] cuotas vencidas." });
    const repo = svc.prismaScriptRepository;
    const vars = { Nombre: "Rosa", N: "tres" };

    const first = await repo.getActiveBlock("t2.situacion", { vars });
    expect(first!.pcm.equals(Buffer.from("pcm:Mira Rosa, cuentas con tres cuotas vencidas.", "utf8"))).toBe(true);
    expect(synthesizeSpeechMock).toHaveBeenCalledTimes(1);

    // segunda llamada con las mismas vars: sale del cache (no hay nueva sintesis)
    await repo.getActiveBlock("t2.situacion", { vars });
    expect(synthesizeSpeechMock).toHaveBeenCalledTimes(1);

    // vars incompletas o ausentes: null (el flujo cae a speakText)
    expect(await repo.getActiveBlock("t2.situacion")).toBeNull();
    expect(await repo.getActiveBlock("t2.situacion", { vars: { Nombre: "Rosa" } })).toBeNull();
  });

  it("prematerializeForCustomer materializa tramo + globales y omite las que requieren vars de negociacion", async () => {
    db.customer = {
      fullName: "Maria Fernanda Torres",
      currentOverdueInstallments: 3,
      weeklyInstallmentAmount: "320.00",
      totalOverdueAmount: "960.00",
      delinquencyStage: 2
    };
    await svc.upsertScriptBlock({ key: "t2.situacion", stage: 2, etapa: "SITUACION", text: "Mira [Nombre], cuentas con [N] cuotas vencidas." });
    await svc.upsertScriptBlock({ key: "t2.voto", stage: 2, etapa: "ESCUCHA", text: "¿Cumples el [fecha], [Nombre]?" });
    await svc.upsertScriptBlock({ key: "t2.gestor", stage: 2, etapa: "ESCUCHA", text: "Vamos a enviar un gestor." });
    await svc.upsertScriptBlock({ key: "t3.situacion", stage: 3, etapa: "SITUACION", text: "[Nombre], registras [N] cuotas." });
    await svc.upsertScriptBlock({ key: "g.enfermo", stage: null, etapa: "GLOBAL", text: "[Nombre], lamento mucho lo que estás pasando." });
    synthesizeSpeechMock.mockClear();

    const result = await svc.prematerializeForCustomer("cust-1");
    expect(result.stage).toBe(2);
    expect(result.materialized).toEqual(["g.enfermo#1", "t2.situacion#1"]);
    expect(result.skipped).toEqual(["t2.voto#1"]);
    expect(result.failed).toEqual([]);
    const texts = synthesizeSpeechMock.mock.calls.map((call) => call[0].text);
    expect(texts).toContain("Mira Maria, cuentas con tres cuotas vencidas.");
    expect(texts).toContain("Maria, lamento mucho lo que estás pasando.");

    // la llamada real luego reutiliza el cache pre-materializado
    synthesizeSpeechMock.mockClear();
    const resolved = await svc.prismaScriptRepository.getActiveBlock("t2.situacion", {
      customerId: "cust-1",
      vars: svc.buildCustomerScriptVars(db.customer)
    });
    expect(resolved!.pcm.equals(Buffer.from("pcm:Mira Maria, cuentas con tres cuotas vencidas.", "utf8"))).toBe(true);
    expect(synthesizeSpeechMock).not.toHaveBeenCalled();
  });
});
