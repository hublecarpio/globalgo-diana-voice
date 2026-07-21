import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LISTEN_HEADER,
  closeSession,
  hasListeners,
  mixSaturated,
  subscribe,
  tapInbound,
  tapOutbound
} from "../../src/modules/voice/live-listen.js";

function pcm(...samples: number[]): Buffer {
  const buffer = Buffer.alloc(samples.length * 2);
  samples.forEach((value, index) => buffer.writeInt16LE(value, index * 2));
  return buffer;
}

describe("mixSaturated", () => {
  it("suma las dos pistas con clamp int16", () => {
    const mixed = mixSaturated(pcm(20000, -20000), pcm(20000, -20000));
    expect(mixed.readInt16LE(0)).toBe(32767);
    expect(mixed.readInt16LE(2)).toBe(-32768);
  });

  it("suma normal cuando no satura", () => {
    const mixed = mixSaturated(pcm(1000), pcm(500));
    expect(mixed.readInt16LE(0)).toBe(1500);
  });

  it("si una pista falta emite la otra intacta", () => {
    expect(mixSaturated(pcm(1234), Buffer.alloc(0)).readInt16LE(0)).toBe(1234);
    expect(mixSaturated(Buffer.alloc(0), pcm(-777)).readInt16LE(0)).toBe(-777);
  });
});

describe("live-listen taps", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("expone el header exacto del contrato", () => {
    expect(LISTEN_HEADER).toEqual({ sampleRate: 8000, channels: 1, format: "pcm16" });
  });

  it("el tap es no-op cuando nadie escucha", () => {
    expect(hasListeners("sin-oyentes")).toBe(false);
    expect(() => tapInbound("sin-oyentes", pcm(1000, 2000))).not.toThrow();
    expect(() => tapOutbound("sin-oyentes", pcm(1000, 2000))).not.toThrow();
    expect(hasListeners("sin-oyentes")).toBe(false);
  });

  it("emite la mezcla a los suscriptores cada ~100ms", () => {
    vi.useFakeTimers();
    const frames: Buffer[] = [];
    const unsubscribe = subscribe("s1", (chunk) => frames.push(chunk));
    expect(hasListeners("s1")).toBe(true);

    tapInbound("s1", pcm(1000));
    tapOutbound("s1", pcm(500));
    vi.advanceTimersByTime(100);

    expect(frames).toHaveLength(1);
    expect(frames[0].readInt16LE(0)).toBe(1500);

    unsubscribe();
    expect(hasListeners("s1")).toBe(false);
  });

  it("closeSession descarga el residual, notifia onClose y limpia", () => {
    vi.useFakeTimers();
    const frames: Buffer[] = [];
    let closed = false;
    subscribe("s2", (chunk) => frames.push(chunk), () => { closed = true; });

    tapInbound("s2", pcm(300));
    closeSession("s2");

    expect(frames).toHaveLength(1); // flush del residual antes de cerrar
    expect(frames[0].readInt16LE(0)).toBe(300);
    expect(closed).toBe(true);
    expect(hasListeners("s2")).toBe(false);
  });
});
