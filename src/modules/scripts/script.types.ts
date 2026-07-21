// Contrato compartido del registro de guiones pre-renderizados.
// NO cambiar firmas sin coordinar: flow-engine, realtime-session y app.ts dependen de esto.

export type ScriptAudioStatus = "PENDING" | "RENDERED" | "FAILED";

export type ScriptBlockDTO = {
  id: string;
  /** Clave canonica, p.ej. "t2.opener", "g.datos_cruzados". Ver script-keys.ts */
  key: string;
  /** Tramo 1-4 o null para bloques globales */
  stage: number | null;
  etapa: string;
  /** Variante 1..5 para rotacion anti-repeticion */
  variant: number;
  text: string;
  audioPath: string | null;
  audioStatus: ScriptAudioStatus;
  active: boolean;
};

export type ResolvedScriptAudio = {
  block: ScriptBlockDTO;
  /** PCM16 LE mono 8000 Hz listo para PacedPlayer.enqueue */
  pcm: Buffer;
};

export interface ScriptRepository {
  /**
   * Devuelve la variante activa del bloque para este cliente (rotacion: evita
   * la ultima variante usada con el mismo cliente) con su audio decodificado.
   * null si no existe bloque activo renderizado con esa clave.
   */
  getActiveBlock(key: string, opts?: {
    customerId?: string | null;
    /** Valores para placeholders [Nombre], [N], [Monto], etc. de bloques plantilla. */
    vars?: Record<string, string>;
  }): Promise<ResolvedScriptAudio | null>;
  /** Registra la variante usada para la rotacion por cliente. */
  markUsed(customerId: string | null | undefined, key: string, variant: number): Promise<void>;
}
