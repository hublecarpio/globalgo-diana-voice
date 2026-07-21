import fs from "node:fs";
import path from "node:path";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";

const WAV_HEADER_BYTES = 44;
const RECORDING_SAMPLE_RATE = 8000;
const RECORDING_CHANNELS = 1;
const RECORDING_BITS_PER_SAMPLE = 16;

/** Cabecera WAV PCM16 mono 8 kHz. Con dataBytes=0 sirve de placeholder que `close()` corrige. */
export function buildWavHeader(dataBytes: number): Buffer {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  const byteRate = RECORDING_SAMPLE_RATE * RECORDING_CHANNELS * (RECORDING_BITS_PER_SAMPLE / 8);
  const blockAlign = RECORDING_CHANNELS * (RECORDING_BITS_PER_SAMPLE / 8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // tamano del subchunk fmt
  header.writeUInt16LE(1, 20); // PCM lineal
  header.writeUInt16LE(RECORDING_CHANNELS, 22);
  header.writeUInt32LE(RECORDING_SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(RECORDING_BITS_PER_SAMPLE, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * Escritor WAV en streaming: abre el archivo en la primera escritura (los
 * canales sin audio no dejan archivos vacios), escribe una cabecera
 * placeholder y al cerrar corrige RIFF/data con writes posicionales en los
 * offsets 4 y 40. Cualquier error deshabilita el escritor sin tumbar la llamada.
 */
class WavStreamWriter {
  private stream: fs.WriteStream | null = null;
  private dataBytes = 0;
  private opened = false;
  private failed = false;

  constructor(
    readonly filePath: string,
    private readonly log: ReturnType<typeof logger.child>
  ) {}

  write(pcm16: Buffer): void {
    if (this.failed || pcm16.length === 0) return;
    try {
      if (!this.opened) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        this.stream = fs.createWriteStream(this.filePath);
        this.stream.on("error", (error) => {
          this.failed = true;
          this.log.warn({ error: (error as Error).message, file: this.filePath }, "Fallo escribiendo grabacion WAV");
        });
        this.stream.write(buildWavHeader(0));
        this.opened = true;
      }
      // Copia defensiva: el write al stream es asincrono y el buffer del caller
      // no debe quedar retenido ni depender de su ciclo de vida.
      this.stream?.write(Buffer.from(pcm16));
      this.dataBytes += pcm16.length;
    } catch (error) {
      this.failed = true;
      this.log.warn({ error: (error as Error).message, file: this.filePath }, "Fallo escribiendo grabacion WAV");
    }
  }

  /** Cierra el stream y corrige los tamanos de la cabecera. null si nunca se abrio. */
  async close(): Promise<{ filePath: string; dataBytes: number } | null> {
    if (!this.opened || !this.stream) return null;
    try {
      await new Promise<void>((resolve) => this.stream?.end(() => resolve()));
      const handle = await fs.promises.open(this.filePath, "r+");
      try {
        const riffSize = Buffer.alloc(4);
        riffSize.writeUInt32LE(36 + this.dataBytes, 0);
        await handle.write(riffSize, 0, 4, 4);
        const dataSize = Buffer.alloc(4);
        dataSize.writeUInt32LE(this.dataBytes, 0);
        await handle.write(dataSize, 0, 4, 40);
      } finally {
        await handle.close();
      }
      return { filePath: this.filePath, dataBytes: this.dataBytes };
    } catch (error) {
      this.log.warn({ error: (error as Error).message, file: this.filePath }, "Fallo cerrando grabacion WAV");
      return null;
    }
  }
}

export interface SessionRecorderOptions {
  /** Override de VOICE_RECORDING_ENABLED (tests). */
  enabled?: boolean;
  /** Override de VOICE_RECORDING_DIR (tests). */
  baseDir?: string;
  /** Reloj inyectable para la carpeta yyyy-mm-dd (tests). */
  now?: () => Date;
}

/**
 * Grabacion dual de auditoria por llamada, en WAV PCM16 mono 8 kHz streaming:
 * - inbound-raw.wav: lo que llega del telefono, antes de cualquier filtro.
 * - inbound-fed.wav: exactamente lo que se envio a OpenAI (igual al raw en modo
 *   signal; post-gate con silencios sinteticos en modo feed).
 * - outbound.wav: lo que DIANA reproduce al cliente (post-smooth).
 * Con VOICE_RECORDING_ENABLED=false es un no-op total. Ningun error de disco
 * tumba la llamada: se degrada a warn y sigue.
 */
export class SessionRecorder {
  private readonly enabled: boolean;
  private readonly dir: string;
  private readonly log: ReturnType<typeof logger.child>;
  private readonly raw: WavStreamWriter;
  private readonly fed: WavStreamWriter;
  private readonly outbound: WavStreamWriter;
  private closed = false;

  constructor(sessionId: string, options: SessionRecorderOptions = {}) {
    this.enabled = options.enabled ?? env.VOICE_RECORDING_ENABLED;
    this.log = logger.child({ sessionId, component: "SessionRecorder" });
    const day = (options.now?.() ?? new Date()).toISOString().slice(0, 10);
    this.dir = path.resolve(options.baseDir ?? env.VOICE_RECORDING_DIR, day, sessionId);
    this.raw = new WavStreamWriter(path.join(this.dir, "inbound-raw.wav"), this.log);
    this.fed = new WavStreamWriter(path.join(this.dir, "inbound-fed.wav"), this.log);
    this.outbound = new WavStreamWriter(path.join(this.dir, "outbound.wav"), this.log);
  }

  get directory(): string {
    return this.dir;
  }

  writeInboundRaw(pcm16slin8k: Buffer): void {
    if (this.enabled && !this.closed) this.raw.write(pcm16slin8k);
  }

  writeInboundFed(pcm16slin8k: Buffer): void {
    if (this.enabled && !this.closed) this.fed.write(pcm16slin8k);
  }

  writeOutbound(pcm16slin8k: Buffer): void {
    if (this.enabled && !this.closed) this.outbound.write(pcm16slin8k);
  }

  /**
   * Cierra los tres archivos y devuelve rutas y bytes totales en disco
   * (audio + cabeceras). Nunca rechaza.
   */
  async close(): Promise<{ files: string[]; bytes: number }> {
    if (!this.enabled || this.closed) return { files: [], bytes: 0 };
    this.closed = true;
    const files: string[] = [];
    let bytes = 0;
    for (const writer of [this.raw, this.fed, this.outbound]) {
      const result = await writer.close();
      if (result) {
        files.push(result.filePath);
        bytes += result.dataBytes + WAV_HEADER_BYTES;
      }
    }
    return { files, bytes };
  }
}
