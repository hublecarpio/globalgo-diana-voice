export const ASTERISK_AUDIO_RATE = 8000;
export const SLIN_FRAME_BYTES = 320;
export const FRAME_DURATION_MS = 20;

export function clampPcm16(sample: number) {
  return Math.max(-32768, Math.min(32767, Math.round(sample)));
}

export function smoothPcm16(input: Buffer, previousSample: number, gain = 1) {
  if (input.length < 2) return input;
  const out = Buffer.allocUnsafe(input.length);
  const samples = Math.floor(input.length / 2);
  const fadeSamples = Math.min(8, samples);
  for (let index = 0; index < samples; index += 1) {
    const raw = input.readInt16LE(index * 2);
    const gained = clampPcm16(raw * gain);
    let sample = gained;
    if (index < fadeSamples) {
      const ratio = (index + 1) / fadeSamples;
      sample = clampPcm16(previousSample * (1 - ratio) + gained * ratio);
    }
    out.writeInt16LE(sample, index * 2);
  }
  return out;
}

export function resamplePcm16(input: Buffer, sourceRate: number, targetRate = ASTERISK_AUDIO_RATE) {
  if (sourceRate === targetRate) return input;
  if (input.length < 2) return input;

  const sourceSamples = Math.floor(input.length / 2);
  const targetSamples = Math.max(1, Math.floor((sourceSamples * targetRate) / sourceRate));
  const out = Buffer.allocUnsafe(targetSamples * 2);
  const ratio = sourceRate / targetRate;

  for (let targetIndex = 0; targetIndex < targetSamples; targetIndex += 1) {
    const start = targetIndex * ratio;
    const end = Math.min((targetIndex + 1) * ratio, sourceSamples);
    const first = Math.floor(start);
    const last = Math.max(first + 1, Math.ceil(end));
    let total = 0;
    let count = 0;
    for (let sourceIndex = first; sourceIndex < last && sourceIndex < sourceSamples; sourceIndex += 1) {
      total += input.readInt16LE(sourceIndex * 2);
      count += 1;
    }
    out.writeInt16LE(clampPcm16(total / Math.max(1, count)), targetIndex * 2);
  }

  return out;
}

export function frameRms(slin: Buffer) {
  if (slin.length < 2) return 0;
  let sumSquares = 0;
  const samples = Math.floor(slin.length / 2);
  for (let offset = 0; offset + 1 < slin.length; offset += 2) {
    const sample = slin.readInt16LE(offset);
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / samples);
}

/**
 * Milisegundos de audio del item actual que el cliente escucho realmente.
 * `writtenBytes` es el total escrito al socket; `itemStartEnqueuedBytes` es el
 * total encolado justo antes del primer delta del item en curso.
 */
export function computeAudioEndMs(
  writtenBytes: number,
  itemStartEnqueuedBytes: number,
  frameBytes = SLIN_FRAME_BYTES,
  frameMs = FRAME_DURATION_MS
) {
  return Math.round((Math.max(0, writtenBytes - itemStartEnqueuedBytes) / frameBytes) * frameMs);
}

/** Bytes minimos en cola antes de arrancar la reproduccion (prebuffer anti-jitter). */
export function computePrebufferBytes(prebufferMs: number, frameBytes = SLIN_FRAME_BYTES, frameMs = FRAME_DURATION_MS) {
  if (!Number.isFinite(prebufferMs) || prebufferMs <= 0) return 0;
  return Math.ceil(prebufferMs / frameMs) * frameBytes;
}

/** Frames que deberian haberse escrito desde `clockStartMs` segun reloj absoluto. */
export function computeFramesDue(clockStartMs: number, nowMs: number, frameMs = FRAME_DURATION_MS) {
  if (nowMs <= clockStartMs) return 0;
  return Math.floor((nowMs - clockStartMs) / frameMs);
}

export interface AudioNoiseGateOptions {
  enabled: boolean;
  minRms: number;
  noiseMultiplier: number;
  speechStartFrames: number;
  hangoverFrames: number;
  lookaheadFrames: number;
}

/**
 * Noise gate con lookahead: retiene los frames dudosos en un FIFO y, al
 * confirmarse el habla, los emite retroactivamente en su forma ORIGINAL para
 * no amputar el arranque de cada intervencion. Los frames que superan el
 * lookahead sin confirmar habla salen como silencio (misma longitud), de modo
 * que la cadencia/byte count global se preserva en regimen estacionario.
 */
export class AudioNoiseGate {
  private noiseFloor: number;
  private candidateFrames = 0;
  private hangoverRemaining = 0;
  private totalFrames = 0;
  private gatedFrames = 0;
  private recoveredFrames = 0;
  private pending: Buffer[] = [];

  constructor(private options: AudioNoiseGateOptions) {
    this.noiseFloor = Math.max(1, options.minRms / 2);
  }

  /** Devuelve 0..n frames a emitir hacia OpenAI para el frame de entrada dado. */
  process(frame: Buffer): Buffer[] {
    if (!this.options.enabled) return [frame];

    this.totalFrames += 1;
    const rms = frameRms(frame);
    const threshold = Math.max(this.options.minRms, this.noiseFloor * this.options.noiseMultiplier);
    const candidate = rms >= threshold;

    if (candidate) {
      this.candidateFrames += 1;
      if (this.candidateFrames >= this.options.speechStartFrames) {
        this.hangoverRemaining = this.options.hangoverFrames;
        return this.flushPendingWith(frame);
      }
      return this.hold(frame);
    }

    this.candidateFrames = 0;
    this.noiseFloor = (this.noiseFloor * 0.96) + (Math.min(rms, this.options.minRms) * 0.04);
    if (this.hangoverRemaining > 0) {
      this.hangoverRemaining -= 1;
      return this.flushPendingWith(frame);
    }
    return this.hold(frame);
  }

  private flushPendingWith(frame: Buffer): Buffer[] {
    const out = [...this.pending, frame];
    this.recoveredFrames += this.pending.length;
    this.pending = [];
    return out;
  }

  private hold(frame: Buffer): Buffer[] {
    this.pending.push(frame);
    if (this.pending.length > Math.max(0, this.options.lookaheadFrames)) {
      const oldest = this.pending.shift() as Buffer;
      this.gatedFrames += 1;
      return [Buffer.alloc(oldest.length)];
    }
    return [];
  }

  stats() {
    return {
      totalFrames: this.totalFrames,
      gatedFrames: this.gatedFrames,
      recoveredFrames: this.recoveredFrames,
      noiseFloor: Math.round(this.noiseFloor)
    };
  }
}
