// Registro de guiones pre-renderizados (Fase 2 flow mode).
//
// Decisiones de diseño:
// - Los audios base se guardan como WAV (PCM16 LE mono 8 kHz + cabecera canonica de
//   44 bytes) en <SCRIPT_AUDIO_DIR>/<key>/<variant>.wav: el archivo queda audible para
//   QA con cualquier reproductor. Al servirlo se salta la cabecera (44 bytes) y se
//   devuelve PCM crudo listo para PacedPlayer.enqueue.
// - Bloques SIN placeholders: pre-render directo (Cartesia forzado si esta configurado).
// - Bloques CON placeholders ([Nombre], [N], [Monto], ...): se guardan como plantilla.
//   renderScriptBlock NO llama a TTS para ellos (no tiene sentido pronunciar el
//   placeholder literal); los marca RENDERED con audioPath null, que significa
//   "plantilla lista, se materializa por cliente". getActiveBlock(key, { vars })
//   sustituye los placeholders, y cachea el render final por hash(voz|texto-final) en
//   <SCRIPT_AUDIO_DIR>/_materialized/<hash>.wav. prematerializeForCustomer(customerId)
//   pre-calienta ese cache durante el ring del originate.
// - Cache en memoria del PCM por (key#variant) y por hash materializado, con
//   invalidacion al re-render / cambio de texto.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { env } from "../../config/env.js";
import { prisma } from "../../config/database.js";
import { synthesizeSpeech } from "../voice/openai-audio.service.js";
import { spokenCount, spokenSoles } from "../conversation/spoken-money.js";
import type { ResolvedScriptAudio, ScriptAudioStatus, ScriptBlockDTO, ScriptRepository } from "./script.types.js";

const WAV_HEADER_BYTES = 44;
const SAMPLE_RATE = 8000;
const MAX_MEMORY_CACHE_ENTRIES = 256;

type ScriptBlockRow = {
  id: string;
  key: string;
  stage: number | null;
  etapa: string;
  variant: number;
  text: string;
  audioPath: string | null;
  audioStatus: string;
  voiceId: string | null;
  active: boolean;
};

const basePcmCache = new Map<string, Buffer>();
const materializedPcmCache = new Map<string, Buffer>();

function cacheSet(cache: Map<string, Buffer>, key: string, value: Buffer) {
  if (cache.size >= MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function baseCacheKey(key: string, variant: number) {
  return `${key}#${variant}`;
}

function toDto(row: ScriptBlockRow): ScriptBlockDTO {
  return {
    id: row.id,
    key: row.key,
    stage: row.stage,
    etapa: row.etapa,
    variant: row.variant,
    text: row.text,
    audioPath: row.audioPath,
    audioStatus: row.audioStatus as ScriptAudioStatus,
    active: row.active
  };
}

/** true si el texto todavia contiene placeholders tipo [Nombre]. */
export function hasScriptVars(text: string): boolean {
  return /\[[^\][]+\]/.test(text);
}

/** Sustituye placeholders [Clave] por los valores provistos. Las claves no provistas quedan intactas. */
export function applyScriptVars(text: string, vars: Record<string, string>): string {
  let result = text;
  for (const [key, value] of Object.entries(vars)) {
    result = result.split(`[${key}]`).join(value);
  }
  return result;
}

/** Hash estable del render materializado: depende de la voz y del texto final. */
export function materializationHash(finalText: string, voiceId?: string | null): string {
  const voice = voiceId ?? env.CARTESIA_TTS_VOICE_ID ?? "default";
  return createHash("sha256").update(`${voice}|${finalText}`, "utf8").digest("hex").slice(0, 40);
}

/** Cabecera WAV canonica (PCM16 LE mono) + datos. */
export function pcm16ToWav(pcm: Buffer, sampleRate = SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  const byteRate = sampleRate * 2;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Quita la cabecera WAV de 44 bytes (formato canonico propio). PCM crudo pasa tal cual. */
export function wavToPcm16(buffer: Buffer): Buffer {
  if (buffer.length >= WAV_HEADER_BYTES && buffer.subarray(0, 4).toString("ascii") === "RIFF") {
    return buffer.subarray(WAV_HEADER_BYTES);
  }
  return buffer;
}

/** Decimacion simple para ratios enteros (p.ej. OpenAI TTS pcm 24k -> 8k). */
function downsamplePcm16(pcm: Buffer, fromRate: number, toRate = SAMPLE_RATE): Buffer {
  if (fromRate === toRate) return pcm;
  const ratio = Math.round(fromRate / toRate);
  if (ratio <= 1) return pcm;
  const samples = Math.floor(pcm.length / 2 / ratio);
  const out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    out.writeInt16LE(pcm.readInt16LE(i * ratio * 2), i * 2);
  }
  return out;
}

/**
 * Proveedor TTS preferido para audio de guiones: Cartesia (voz clonada) SIEMPRE que
 * este configurado, aunque TTS_PROVIDER sea edge/openai (los bloques pre-renderizados
 * son Cartesia y la contingencia debe sonar con la misma voz). Sin Cartesia se
 * resuelve por env como siempre.
 */
function preferredProvider(): "cartesia" | undefined {
  return env.CARTESIA_API_KEY && env.CARTESIA_TTS_VOICE_ID ? "cartesia" : undefined;
}

/**
 * Sintetiza texto final a PCM16 LE mono 8k (forzando Cartesia si esta configurado y
 * decimando 24k->8k cuando el proveedor no entrega 8k). Exportada para que el flow
 * router la use como sintesis de contingencia (misma voz y mismo sample rate que los
 * bloques pre-renderizados).
 */
export async function renderTextToPcm(text: string, voiceId?: string | null): Promise<{ pcm: Buffer; voice: string | null }> {
  const result = await synthesizeSpeech({
    text,
    responseFormat: "pcm",
    provider: preferredProvider(),
    ...(voiceId ? { voice: voiceId } : {})
  });
  let pcm: Buffer = Buffer.from(result.audioBase64, "base64");
  const sampleRate = "sampleRate" in result && typeof result.sampleRate === "number" ? result.sampleRate : 24000;
  pcm = downsamplePcm16(pcm, sampleRate);
  return { pcm, voice: typeof result.voice === "string" ? result.voice : null };
}

function baseAudioPath(key: string, variant: number) {
  return join(env.SCRIPT_AUDIO_DIR, key, `${variant}.wav`);
}

function materializedAudioPath(hash: string) {
  return join(env.SCRIPT_AUDIO_DIR, "_materialized", `${hash}.wav`);
}

/**
 * Renderiza el audio base de un bloque. Bloques plantilla (con placeholders) no
 * llaman a TTS: quedan RENDERED con audioPath null (se materializan por cliente).
 */
export async function renderScriptBlock(blockId: string): Promise<ScriptBlockDTO> {
  const block = (await prisma.scriptBlock.findUniqueOrThrow({ where: { id: blockId } })) as ScriptBlockRow;
  basePcmCache.delete(baseCacheKey(block.key, block.variant));

  if (hasScriptVars(block.text)) {
    const updated = (await prisma.scriptBlock.update({
      where: { id: block.id },
      data: { audioStatus: "RENDERED", audioPath: null }
    })) as ScriptBlockRow;
    return toDto(updated);
  }

  try {
    const { pcm, voice } = await renderTextToPcm(block.text, block.voiceId);
    const audioPath = baseAudioPath(block.key, block.variant);
    await mkdir(dirname(audioPath), { recursive: true });
    await writeFile(audioPath, pcm16ToWav(pcm));
    cacheSet(basePcmCache, baseCacheKey(block.key, block.variant), pcm);
    const updated = (await prisma.scriptBlock.update({
      where: { id: block.id },
      data: { audioPath, audioStatus: "RENDERED", voiceId: block.voiceId ?? voice }
    })) as ScriptBlockRow;
    return toDto(updated);
  } catch (error) {
    await prisma.scriptBlock
      .update({ where: { id: block.id }, data: { audioStatus: "FAILED" } })
      .catch(() => undefined);
    throw error;
  }
}

export type UpsertScriptBlockInput = {
  key: string;
  stage?: number | null;
  etapa: string;
  variant?: number;
  text: string;
  active?: boolean;
  voiceId?: string | null;
};

/**
 * Crea/actualiza un bloque por (key, variant). Si el texto cambio se marca PENDING,
 * se invalida el cache y se re-renderiza (await).
 */
export async function upsertScriptBlock(input: UpsertScriptBlockInput): Promise<ScriptBlockDTO> {
  const variant = input.variant ?? 1;
  const existing = (await prisma.scriptBlock.findUnique({
    where: { key_variant: { key: input.key, variant } }
  })) as ScriptBlockRow | null;
  const textChanged = !existing || existing.text !== input.text;

  const saved = (await prisma.scriptBlock.upsert({
    where: { key_variant: { key: input.key, variant } },
    create: {
      key: input.key,
      stage: input.stage ?? null,
      etapa: input.etapa,
      variant,
      text: input.text,
      active: input.active ?? true,
      voiceId: input.voiceId ?? null,
      audioStatus: "PENDING"
    },
    update: {
      stage: input.stage ?? null,
      etapa: input.etapa,
      text: input.text,
      ...(input.active === undefined ? {} : { active: input.active }),
      ...(input.voiceId === undefined ? {} : { voiceId: input.voiceId }),
      ...(textChanged ? { audioStatus: "PENDING", audioPath: null } : {})
    }
  })) as ScriptBlockRow;

  if (textChanged) {
    basePcmCache.delete(baseCacheKey(saved.key, saved.variant));
    return renderScriptBlock(saved.id);
  }
  return toDto(saved);
}

export type ListScriptBlocksFilter = {
  key?: string;
  stage?: number | null;
  active?: boolean;
};

export async function listScriptBlocks(filter: ListScriptBlocksFilter = {}): Promise<ScriptBlockDTO[]> {
  const rows = (await prisma.scriptBlock.findMany({
    where: {
      ...(filter.key === undefined ? {} : { key: filter.key }),
      ...(filter.stage === undefined ? {} : { stage: filter.stage }),
      ...(filter.active === undefined ? {} : { active: filter.active })
    },
    orderBy: [{ key: "asc" }, { variant: "asc" }]
  })) as ScriptBlockRow[];
  return rows.map(toDto);
}

export async function getScriptBlock(id: string): Promise<ScriptBlockDTO | null> {
  const row = (await prisma.scriptBlock.findUnique({ where: { id } })) as ScriptBlockRow | null;
  return row ? toDto(row) : null;
}

async function loadBasePcm(block: ScriptBlockRow): Promise<Buffer | null> {
  const cached = basePcmCache.get(baseCacheKey(block.key, block.variant));
  if (cached) return cached;
  if (!block.audioPath) return null;
  try {
    const pcm = wavToPcm16(await readFile(block.audioPath));
    cacheSet(basePcmCache, baseCacheKey(block.key, block.variant), pcm);
    return pcm;
  } catch {
    return null;
  }
}

/** Materializa (o recupera de cache) el audio de una plantilla con sus vars ya resueltas. */
async function materializePcm(block: ScriptBlockRow, vars?: Record<string, string>): Promise<Buffer | null> {
  const finalText = applyScriptVars(block.text, vars ?? {});
  if (hasScriptVars(finalText)) return null; // faltan vars: que el flujo caiga a speakText
  const hash = materializationHash(finalText, block.voiceId);
  const cached = materializedPcmCache.get(hash);
  if (cached) return cached;

  const filePath = materializedAudioPath(hash);
  try {
    const pcm = wavToPcm16(await readFile(filePath));
    cacheSet(materializedPcmCache, hash, pcm);
    return pcm;
  } catch {
    // no existe: primer render con estas vars
  }

  const { pcm } = await renderTextToPcm(finalText, block.voiceId);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, pcm16ToWav(pcm));
  cacheSet(materializedPcmCache, hash, pcm);
  return pcm;
}

export type RenderAllPendingResult = {
  /** Bloques sin placeholders renderizados a audio via TTS. */
  rendered: string[];
  /** Bloques que fallaron al renderizar (quedan FAILED). */
  failed: string[];
  /** Plantillas con placeholders: sin TTS, quedan RENDERED con audioPath null (se materializan por cliente). */
  skippedTemplates: string[];
};

/**
 * Renderiza TODOS los bloques PENDING (p.ej. sembrados por seed sin pasar por
 * upsertScriptBlock). Secuencial a proposito: evita rafagas contra el TTS.
 */
export async function renderAllPendingBlocks(): Promise<RenderAllPendingResult> {
  const blocks = (await prisma.scriptBlock.findMany({
    where: { audioStatus: "PENDING" },
    orderBy: [{ key: "asc" }, { variant: "asc" }]
  })) as ScriptBlockRow[];
  const result: RenderAllPendingResult = { rendered: [], failed: [], skippedTemplates: [] };
  for (const block of blocks) {
    const label = baseCacheKey(block.key, block.variant);
    const isTemplate = hasScriptVars(block.text);
    try {
      await renderScriptBlock(block.id);
      (isTemplate ? result.skippedTemplates : result.rendered).push(label);
    } catch {
      result.failed.push(label);
    }
  }
  return result;
}

// Render lazy anti-estampida (hallazgo 6c): un solo render en vuelo por key; las
// llamadas concurrentes esperan el mismo trabajo. Un render fallido marca FAILED en
// DB, asi que no se reintenta en cada llamada ("una vez").
const lazyRenderInFlight = new Map<string, Promise<void>>();

async function lazyRenderPendingForKey(key: string): Promise<void> {
  const inFlight = lazyRenderInFlight.get(key);
  if (inFlight) return inFlight;
  const job = (async () => {
    const pending = (await prisma.scriptBlock.findMany({
      where: { key, active: true, audioStatus: "PENDING" },
      orderBy: { variant: "asc" }
    })) as ScriptBlockRow[];
    for (const block of pending) {
      // renderScriptBlock tambien resuelve plantillas (las marca RENDERED sin TTS).
      await renderScriptBlock(block.id).catch(() => undefined);
    }
  })();
  lazyRenderInFlight.set(key, job);
  try {
    await job;
  } finally {
    lazyRenderInFlight.delete(key);
  }
}

async function pickVariant(key: string, customerId: string | null | undefined): Promise<ScriptBlockRow | null> {
  const blocks = (await prisma.scriptBlock.findMany({
    where: { key, active: true, audioStatus: "RENDERED" },
    orderBy: { variant: "asc" }
  })) as ScriptBlockRow[];
  if (!blocks.length) return null;
  if (blocks.length === 1) return blocks[0];

  const lastUsed = await prisma.scriptUsage.findFirst({
    where: { blockKey: key, customerId: customerId ?? null },
    orderBy: { usedAt: "desc" }
  });
  if (!lastUsed) return blocks[0];
  // Round-robin: la siguiente variante despues de la ultima usada; wrap al inicio.
  const next = blocks.find((block) => block.variant > lastUsed.variant) ?? blocks[0];
  if (next.variant !== lastUsed.variant) return next;
  return blocks.find((block) => block.variant !== lastUsed.variant) ?? next;
}

export const prismaScriptRepository: ScriptRepository = {
  async getActiveBlock(key, opts): Promise<ResolvedScriptAudio | null> {
    let block = await pickVariant(key, opts?.customerId);
    if (!block) {
      // Render lazy: bloques seed que nunca pasaron por /render quedan PENDING y el
      // flujo caeria siempre al fallback sintetizado. Se intenta renderizarlos al
      // vuelo (una vez, con lock anti-estampida) antes de rendirse.
      await lazyRenderPendingForKey(key).catch(() => undefined);
      block = await pickVariant(key, opts?.customerId);
      if (!block) return null;
    }
    const pcm = hasScriptVars(block.text)
      ? await materializePcm(block, opts?.vars).catch(() => null)
      : await loadBasePcm(block);
    if (!pcm) return null;
    return { block: toDto(block), pcm };
  },

  async markUsed(customerId, key, variant) {
    await prisma.scriptUsage.create({
      data: { customerId: customerId ?? null, blockKey: key, variant }
    });
  }
};

type CustomerVarsSource = {
  fullName: string;
  currentOverdueInstallments: number | null;
  weeklyInstallmentAmount: unknown;
  totalOverdueAmount: unknown;
  delinquencyStage: number;
};

function effectiveStage(customer: CustomerVarsSource): 1 | 2 | 3 | 4 {
  const overdue = Number(customer.currentOverdueInstallments);
  if (Number.isFinite(overdue)) {
    if (overdue <= 1) return 1;
    if (overdue <= 4) return 2;
    if (overdue <= 7) return 3;
    return 4;
  }
  const stage = customer.delinquencyStage;
  return stage === 1 || stage === 2 || stage === 3 || stage === 4 ? stage : 2;
}

/** Vars habladas del cliente para las plantillas (mismo criterio que stage.strategy). */
export function buildCustomerScriptVars(customer: CustomerVarsSource): Record<string, string> {
  const nameParts = customer.fullName.trim().split(/\s+/).filter(Boolean);
  const firstName = nameParts[0] || customer.fullName;
  const name = /^iam$/i.test(firstName) && nameParts.length > 1 ? `señor ${nameParts.at(-1)}` : firstName;
  return {
    Nombre: name,
    N: spokenCount(customer.currentOverdueInstallments ?? 1),
    Monto: spokenSoles(customer.weeklyInstallmentAmount as never, 250),
    MontoTotal: spokenSoles(customer.totalOverdueAmount as never, 0)
  };
}

export type PrematerializeResult = {
  customerId: string;
  stage: 1 | 2 | 3 | 4;
  materialized: string[];
  skipped: string[];
  failed: string[];
};

/**
 * Pre-materializa (durante el ring del originate) todos los bloques plantilla del
 * tramo del cliente + globales con sus datos. Bloques que requieren vars de
 * negociacion aun desconocidas ([fecha], [hora], ...) quedan en `skipped` y se
 * materializan bajo demanda en la llamada.
 */
export async function prematerializeForCustomer(customerId: string): Promise<PrematerializeResult> {
  const customer = (await prisma.customer.findUnique({ where: { id: customerId } })) as CustomerVarsSource | null;
  if (!customer) throw new Error(`Cliente ${customerId} no encontrado para pre-materializar guiones`);
  const stage = effectiveStage(customer);
  const vars = buildCustomerScriptVars(customer);

  const blocks = (await prisma.scriptBlock.findMany({
    where: {
      active: true,
      audioStatus: "RENDERED",
      OR: [{ key: { startsWith: `t${stage}.` } }, { stage: null }]
    },
    orderBy: [{ key: "asc" }, { variant: "asc" }]
  })) as ScriptBlockRow[];

  const result: PrematerializeResult = { customerId, stage, materialized: [], skipped: [], failed: [] };
  for (const block of blocks) {
    if (!hasScriptVars(block.text)) continue;
    const label = baseCacheKey(block.key, block.variant);
    try {
      const pcm = await materializePcm(block, vars);
      if (pcm) result.materialized.push(label);
      else result.skipped.push(label);
    } catch {
      result.failed.push(label);
    }
  }
  return result;
}

/** Solo para tests: limpia los caches en memoria. */
export function clearScriptAudioCaches() {
  basePcmCache.clear();
  materializedPcmCache.clear();
}
