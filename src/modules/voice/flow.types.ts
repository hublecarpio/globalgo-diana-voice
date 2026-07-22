// Contrato compartido del motor de flujo determinístico (Fase 2: flow mode).
// La IA solo clasifica (emite FlowIntent); el motor decide la accion; los bloques
// suenan pre-renderizados. NO cambiar firmas sin coordinar.

export type IntentName =
  | "TITULAR_SI"          // "si", "soy yo", "dime"
  | "TITULAR_NO"          // niega ser el titular / tercero
  | "ALO_REPITE"          // alo / no te escucho / repite
  | "QUIEN_ERES"          // quien habla / de donde llamas
  | "FECHA_NACIMIENTO"    // slots: { fecha: string tal como la dijo }
  | "SABE_PAGAR_SI"
  | "SABE_PAGAR_NO"
  | "PAGA_AHORA"          // va a pagar en este momento
  | "PAGO_CONFIRMADO"     // dice que acaba de pagar en linea
  | "YA_PAGO"             // afirma haber pagado antes de la llamada
  | "PROMESA"             // slots: { fecha?: string; monto?: number }
  | "NO_PUEDE"            // slots: { motivo?: string; perfil?: "COOPERATIVO"|"YA_PAGO"|"NEGOCIADOR"|"EVASIVO"|"HOSTIL" }
  | "FRECUENCIA_OTRA"     // quiere pagar quincenal/mensual
  | "ROBOT"
  | "NO_LLAMAR"
  | "HUMANO"              // pide persona/asesor
  | "HOSTIL"
  | "ENFERMO_SIN_TRABAJO"
  | "OCUPADO_LUEGO"       // slots: { horario?: string; telefonoWhatsapp?: string }
  | "ACEPTA"              // confirmacion generica a la ultima pregunta
  | "RECHAZA"             // negativa generica
  | "PREGUNTA_LIBRE"      // slots: { texto: string } pregunta fuera de guion
  | "BUZON"
  | "INAUDIBLE";          // no se entendio

export type FlowIntent = { name: IntentName; slots?: Record<string, unknown> };

export type FlowAction =
  /** Reproducir bloque pre-renderizado (ScriptRepository.getActiveBlock(key)). */
  | { type: "play"; key: string }
  /** Contingencia: sintetizar este texto con Cartesia (voz clonada) y reproducirlo. */
  | { type: "speakText"; text: string }
  /** Ejecutar tool de negocio existente (handleRealtimeTool): validate_identity, register_promise, etc. */
  | { type: "tool"; name: string; args: Record<string, unknown> }
  | { type: "hangup" }
  | { type: "transfer" }
  | { type: "none" };

export type FlowStage =
  | "GANCHO" | "VALIDACION" | "SITUACION" | "ESCUCHA"
  | "SABES_PAGAR" | "PAGO_VIVO" | "CIERRE" | "FIN";

export type FlowCustomerContext = {
  customerId: string | null;
  firstName: string;
  stage: 1 | 2 | 3 | 4;
  birthDate: string | null;            // ISO yyyy-mm-dd
  weeklyInstallmentAmount: number;
  totalOverdueAmount: number;
  currentOverdueInstallments: number;
  brokenPromisesCount: number;
  trustVoteUsed: boolean;
  /**
   * "collections" (default): guion completo de cobranza.
   * "screen_transfer": saludar → validar identidad por fecha → transferir al
   * operador humano de inmediato (warm transfer, sin guion de cobranza).
   */
  mode?: "collections" | "screen_transfer";
};

export type FlowResult = { actions: FlowAction[]; state: FlowStage };

export interface FlowEngineApi {
  /** Acciones iniciales al contestar (tipicamente play t{S}.opener). */
  onCallStart(): FlowResult;
  /** El router IA clasifico el ultimo turno del cliente. */
  onIntent(intent: FlowIntent): FlowResult;
  /** Silencio prolongado (5s / 10s acumulados). */
  onSilence(occurrence: 1 | 2): FlowResult;
  readonly state: FlowStage;
}
