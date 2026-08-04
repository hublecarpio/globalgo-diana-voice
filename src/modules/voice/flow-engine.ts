// Motor de flujo determinístico (Fase 2: flow mode).
// La IA solo clasifica intents (FlowIntent); este motor —lógica pura, sin IO— decide
// qué bloque pre-renderizado suena, qué tool de negocio se dispara y a qué estado pasar.
//
// Estados: GANCHO → VALIDACION → SITUACION → (ESCUCHA) → SABES_PAGAR → PAGO_VIVO → CIERRE → FIN.
// ESCUCHA es un estado transitorio conceptual: la "escucha" ocurre mientras el cliente habla
// y su resultado llega ya clasificado como intent, así que el motor lo trata como alias de
// SITUACION (mismo handler) y transiciona directo al estado destino en el mismo turno.
//
// ─── Protocolo con el integrador (routers/orquestador) ─────────────────────────────
// 1. validate_identity: en VALIDACION, FECHA_NACIMIENTO emite [tool validate_identity
//    {birth_date}]. El integrador ejecuta la tool (handleRealtimeTool) y REINYECTA el
//    resultado como intent: ACEPTA si la fecha valida, RECHAZA si no valida.
// 2. PREGUNTA_LIBRE: el router IA trae en slots.respuestaSugerida la respuesta que él
//    mismo generó; el motor solo la deja pasar como speakText en estados seguros.
//    Antes de validar identidad (GANCHO/VALIDACION), si la pregunta toca deuda/montos
//    o no hay respuesta sugerida, se sustituye por un speakText que no revela nada +
//    re-pregunta de identidad. Toda PREGUNTA_LIBRE pre-validación termina re-preguntando
//    la identidad (estado VALIDACION).
// 3. Fechas/horarios: las fechas de PROMESA que el motor puede parsear van normalizadas
//    a ISO; las no parseables se RECHAZAN pidiendo una fecha concreta dentro de 48h
//    (nunca llegan crudas a register_promise). slots.horario de agendamiento pasa tal
//    cual: el integrador (router) lo normaliza a ISO antes de schedule_callback.
// 3b. onToolFailure(tool): si register_promise/schedule_callback devuelven ok:false, el
//    integrador corta la cadena de acciones y reinyecta aquí; el motor retrocede a un
//    estado recuperable y pide el dato de nuevo (jamás se celebra un registro fallido).
// 4. El opener suena UNA sola vez como regla dura. onCallStart lo reproduce; un primer
//    ALO_REPITE inmediato se interpreta como "no llegó a completarse" y permite UN único
//    replay. Cualquier otro intent (o un segundo ALO_REPITE) lo marca como completado.
// ────────────────────────────────────────────────────────────────────────────────────

import type {
  FlowAction,
  FlowCustomerContext,
  FlowEngineApi,
  FlowIntent,
  FlowResult,
  FlowStage
} from "./flow.types.js";
import { stageBlockKey } from "../scripts/script-keys.js";

const play = (key: string): FlowAction => ({ type: "play", key });
const speak = (text: string): FlowAction => ({ type: "speakText", text });
const tool = (name: string, args: Record<string, unknown> = {}): FlowAction => ({ type: "tool", name, args });
const HANGUP: FlowAction = { type: "hangup" };
const NONE: FlowAction = { type: "none" };

const MAX_PROMISE_DAYS = 2; // 48 horas (brief §10)
const DEBT_QUESTION_RE = /deud|cuot|mora|monto|cu[aá]nto|debo|debe|pag|vencid|cr[eé]dit|saldo|veh[ií]culo|retenci/i;

/** Dias de semana hablados (sin tildes; el texto se des-acentua antes de comparar). */
const WEEKDAYS: Record<string, number> = {
  domingo: 0,
  lunes: 1,
  martes: 2,
  miercoles: 3,
  jueves: 4,
  viernes: 5,
  sabado: 6
};

const TEXTS = {
  soyDiana: "Soy Diana, del equipo de Global Go.",
  noRevelo: "Es un tema personal de tu cuenta y solo puedo darte el detalle contigo mismo, primero necesito confirmar que hablo con la persona correcta.",
  redirijo: "Buena pregunta, con gusto te lo aclaro, pero primero terminemos de coordinar esto para que quede resuelto hoy.",
  seguimos: "Perfecto, entonces sigamos.",
  promesa48h: "Te entiendo, pero solo puedo registrar compromisos dentro de las próximas cuarenta y ocho horas, máximo pasado mañana. ¿Qué día dentro de ese plazo puedes pagar?",
  fechaConcreta: "Para dejarlo bien registrado necesito una fecha concreta dentro de las próximas cuarenta y ocho horas. ¿Puedes pagar hoy, mañana o pasado mañana?",
  promesaNoRegistrada: "Disculpa, tuve un problema registrando tu compromiso. Para dejarlo anotado, ¿me repites qué día exacto puedes pagar?",
  agendaNoRegistrada: "Disculpa, no logré agendar la llamada. ¿Me repites qué día y en qué horario te queda mejor?",
  agendaConfirmada: "Sin problema, te vuelvo a llamar en el horario coordinado. Cualquier cosa nos escribes por WhatsApp. Que estés bien.",
  frecuenciaPreValidacion: "Con gusto lo coordinamos, pero primero necesito confirmar que hablo con la persona correcta.",
  noLlamarPreValidacion: "Entendido, queda registrado; no volveremos a llamar a este número. Que estés bien.",
  enfermoPreValidacion: "Lamento mucho lo que estás pasando. Voy a coordinar para que una persona del equipo te contacte y pueda ayudarte. Cuídate mucho.",
  votoGenerico: "Mira, te voy a ser honesta. En el sistema veo que en otras ocasiones hemos coordinado pagos que no se han concretado. No me hagas quedar mal con mi jefa, te estoy dando un voto de confianza. ¿Me prometes que esta vez sí vas a cumplir?",
  votoGastado: "Mira, la vez pasada ya coordinamos un pago con un voto de confianza y no se concretó. Esta vez no puedo registrar otro compromiso por teléfono, voy a coordinar para que un asesor del equipo te contacte y lo vean juntos.",
  hostilCierre: "Entiendo, no te quito más tiempo. Que tengas buen día.",
  // Cobranza: ante hostilidad NO se cuelga; se de-escala y se sigue conversando.
  hostilInsiste: "Te entiendo, y de verdad no quiero incomodarte. Estoy para ayudarte a resolver esto de la mejor manera. Veámoslo juntos: ¿qué día podrías ponerte al día con tu cuota?",
  hostilPreValidacion: "Te entiendo, y no busco incomodarte. Solo necesito confirmar que hablo con la persona correcta para poder ayudarte. ¿Me confirmas tu fecha de nacimiento, por favor?",
  humanoDerivo: "Claro, sin problema. Voy a coordinar para que un asesor del equipo te llame.",
  cierreSinAcuerdo: "Te entiendo, pero necesito que dejemos algo concreto hoy para que esto no siga creciendo. ¿Qué día y qué monto puedes pagar?",
  agendaJefe: "Perfecto. Dime, ¿qué día y a qué hora te acomoda? ¿Y prefieres que sea en tu casa, en nuestras oficinas o por teléfono?",
  transferAsesor: "Perfecto, gracias. Dame un momentito que te comunico con un asesor del equipo. No cuelgues, ya te conecto."
} as const;

type PendingPromise = { fecha?: string; monto?: number };

function addDays(base: Date, days: number): Date {
  const d = new Date(base);
  d.setDate(d.getDate() + days);
  return d;
}

/** yyyy-mm-dd con componentes LOCALES (toISOString corre el día según el huso). */
function localIsoDate(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** Días calendario entre hoy y la fecha (medianoche a medianoche). */
function diffCalendarDays(now: Date, target: Date): number {
  const a = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const b = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  return Math.round((b - a) / 86_400_000);
}

/** Parseo tolerante de la fecha de promesa. Devuelve null si no se puede interpretar. */
export function parsePromiseDate(said: string, now: Date): Date | null {
  const t = said.trim().toLowerCase();
  if (!t) return null;
  if (/pasado\s*ma[ñn]ana/.test(t)) return addDays(now, 2);
  if (/ma[ñn]ana/.test(t)) return addDays(now, 1);
  if (/\bhoy\b/.test(t) || /ahorita|al toque|ahora/.test(t)) return now;
  const iso = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  const dmy = t.match(/(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (dmy) {
    const year = Number(dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3]);
    return new Date(year, Number(dmy[2]) - 1, Number(dmy[1]));
  }
  // Dias de semana ("el viernes", "sábado"): proxima ocurrencia; si hoy es ese dia -> +7.
  const plain = t.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  for (const [name, weekday] of Object.entries(WEEKDAYS)) {
    if (!new RegExp(`\\b${name}\\b`).test(plain)) continue;
    let delta = (weekday - now.getDay() + 7) % 7;
    if (delta === 0) delta = 7;
    return addDays(now, delta);
  }
  return null;
}

export class FlowEngine implements FlowEngineApi {
  private _state: FlowStage = "GANCHO";

  // Contadores/banderas internas
  private openerCompletado = false;      // regla dura: opener suena una sola vez (un replay tolerado si no se completó)
  private terceroAvisado = false;
  private inaudibles = 0;                // se reinicia al cambiar de estado
  private votoOfrecido = false;
  private esperandoVoto = false;         // voto ofrecido, esperando ACEPTA
  private esperandoAgendaRobot = false;  // g.robot sonó, esperando horario/aceptación
  private ocupadoPreguntado = false;     // g.ocupado sonó, esperando horario
  private rechazosPagoVivo = 0;
  private rechazosCierre = 0;
  private promesaPendiente: PendingPromise = {};
  private lastPromptKey: string;
  private prevState: FlowStage = "GANCHO"; // estado anterior a la última transición (para recuperar tras un tool fallido)

  private readonly now: () => Date;

  constructor(private readonly ctx: FlowCustomerContext, now?: () => Date) {
    this.now = now ?? (() => new Date());
    this.lastPromptKey = this.k("opener");
  }

  get state(): FlowStage {
    return this._state;
  }

  onCallStart(): FlowResult {
    this._state = "GANCHO";
    return this.stay([play(this.k("opener"))]);
  }

  onSilence(occurrence: 1 | 2): FlowResult {
    if (this._state === "FIN") return { actions: [NONE], state: "FIN" };
    if (occurrence === 1) return this.stay([play("g.sigues_ahi")]);
    return this.go([play("g.corte_llamada"), HANGUP], "FIN");
  }

  /**
   * Protocolo con el integrador (hallazgo 1c): si register_promise o
   * schedule_callback devolvieron ok:false, el router NO ejecuta el resto de la
   * cadena (cierre/finalizar/hangup) y llama aquí. El motor sale de FIN, vuelve a
   * un estado donde puede recibir la nueva fecha/horario y pide el dato de nuevo.
   * NUNCA se celebra un registro fallido.
   */
  onToolFailure(toolName: string): FlowResult {
    if (toolName === "register_promise") {
      // La promesa NO quedó registrada: se descarta la fecha pendiente (podía ser el
      // dato inválido) y se vuelve a CIERRE, que sabe manejar PROMESA/ACEPTA/RECHAZA.
      this.promesaPendiente = {};
      this.esperandoVoto = false;
      return this.go([speak(TEXTS.promesaNoRegistrada)], "CIERRE");
    }
    if (toolName === "schedule_callback") {
      // El agendamiento falló: se vuelve al estado previo a FIN y se re-arma la
      // espera de horario (ACEPTA/OCUPADO_LUEGO con horario reintentan la tool).
      const back = this._state === "FIN" && this.prevState !== "FIN" ? this.prevState : this._state;
      this.esperandoAgendaRobot = true;
      this.ocupadoPreguntado = true;
      return this.go([speak(TEXTS.agendaNoRegistrada)], back === "FIN" ? "CIERRE" : back);
    }
    return { actions: [NONE], state: this._state };
  }

  onIntent(intent: FlowIntent): FlowResult {
    if (this._state === "FIN") return { actions: [NONE], state: "FIN" };
    if (this._state === "GANCHO" && intent.name !== "ALO_REPITE") this.openerCompletado = true;

    return (
      this.handleAwaiting(intent) ??
      this.handleGlobal(intent) ??
      this.handlers[this._state](intent) ??
      this.handleDefaults(intent)
    );
  }

  // ── Tabla de transiciones: estado → handler ─────────────────────────────────
  private readonly handlers: Record<FlowStage, (i: FlowIntent) => FlowResult | null> = {
    GANCHO: (i) => this.enGancho(i),
    VALIDACION: (i) => this.enValidacion(i),
    SITUACION: (i) => this.enSituacion(i),
    ESCUCHA: (i) => this.enSituacion(i), // alias transitorio (ver cabecera)
    SABES_PAGAR: (i) => this.enSabesPagar(i),
    PAGO_VIVO: (i) => this.enPagoVivo(i),
    CIERRE: (i) => this.enCierre(i),
    FIN: () => ({ actions: [NONE], state: "FIN" })
  };

  // ── Estados ─────────────────────────────────────────────────────────────────

  private enGancho(intent: FlowIntent): FlowResult | null {
    switch (intent.name) {
      case "TITULAR_SI":
      case "ACEPTA":
        return this.go([play(this.k("identidad"))], "VALIDACION");
      case "QUIEN_ERES":
        // Decisión: nunca se repite el opener aquí; presentación breve + pasar a identidad.
        return this.go([speak(TEXTS.soyDiana), play(this.k("identidad"))], "VALIDACION");
      case "ALO_REPITE":
        if (!this.openerCompletado) {
          this.openerCompletado = true; // único replay tolerado
          return this.stay([play("g.te_escucho"), play(this.k("opener"))]);
        }
        return this.go([play("g.te_escucho"), play(this.k("identidad"))], "VALIDACION");
      case "TITULAR_NO":
        return this.tercero();
      default:
        return null;
    }
  }

  private enValidacion(intent: FlowIntent): FlowResult | null {
    switch (intent.name) {
      case "FECHA_NACIMIENTO":
        // El integrador ejecuta la tool y reinyecta ACEPTA (valida) / RECHAZA (no valida).
        return this.stay([tool("validate_identity", { birth_date: String(intent.slots?.fecha ?? "") })]);
      case "ACEPTA":
        // Warm transfer: identidad validada -> te comunico con un asesor de una.
        if (this.ctx.mode === "screen_transfer") {
          return this.go(
            [speak(TEXTS.transferAsesor), tool("transferir_humano", { motivo: "Warm transfer tras validar identidad" })],
            "FIN"
          );
        }
        return this.go([play(this.k("situacion"))], "SITUACION");
      case "RECHAZA":
        return this.go([play("g.datos_cruzados"), HANGUP], "FIN");
      case "TITULAR_NO":
        return this.tercero();
      default:
        return null;
    }
  }

  private enSituacion(intent: FlowIntent): FlowResult | null {
    switch (intent.name) {
      case "NO_PUEDE":
      case "RECHAZA":
        return this.avanceTrasSituacion(true, intent.slots);
      case "ACEPTA":
        return this.avanceTrasSituacion(false, intent.slots);
      case "YA_PAGO":
        return this.yaPago();
      case "PAGA_AHORA":
        return this.go([play(this.k("pago_vivo"))], "PAGO_VIVO");
      case "PAGO_CONFIRMADO":
        return this.pagoConfirmado(intent.slots);
      case "PROMESA":
        return this.promesa(intent.slots);
      case "SABE_PAGAR_NO":
        return this.ctx.stage <= 2
          ? this.go([play(this.k("pregunta_pago"))], "SABES_PAGAR")
          : this.avanceTrasSituacion(false, intent.slots);
      case "SABE_PAGAR_SI":
        return this.go([play(this.k("pago_vivo"))], "PAGO_VIVO");
      default:
        return null;
    }
  }

  private enSabesPagar(intent: FlowIntent): FlowResult | null {
    switch (intent.name) {
      case "SABE_PAGAR_SI":
      case "SABE_PAGAR_NO":
      case "ACEPTA":
      case "PAGA_AHORA":
        return this.go([play(this.k("pago_vivo"))], "PAGO_VIVO");
      case "RECHAZA":
        // En S1, si rechaza pagar hoy, se educa sobre la mora antes de insistir con el pago en vivo.
        return this.ctx.stage === 1
          ? this.go([play(this.k("educacion")), play(this.k("pago_vivo"))], "PAGO_VIVO")
          : this.go([play(this.k("pago_vivo"))], "PAGO_VIVO");
      case "NO_PUEDE": {
        const acts: FlowAction[] = [];
        const motivo = intent.slots?.motivo;
        if (typeof motivo === "string" && motivo) acts.push(this.registrarMotivo(intent.slots));
        acts.push(play(this.k("pago_vivo")));
        return this.go(acts, "PAGO_VIVO");
      }
      case "YA_PAGO":
        return this.yaPago();
      case "PAGO_CONFIRMADO":
        return this.pagoConfirmado(intent.slots);
      case "PROMESA":
        return this.promesa(intent.slots);
      default:
        return null;
    }
  }

  private enPagoVivo(intent: FlowIntent): FlowResult | null {
    const stage = this.ctx.stage;
    switch (intent.name) {
      case "PAGO_CONFIRMADO":
        return this.pagoConfirmado(intent.slots);
      case "PROMESA":
        return this.promesa(intent.slots);
      case "YA_PAGO":
        return this.yaPago();
      case "ACEPTA":
        // S1/S2: el cliente está pagando; se espera PAGO_CONFIRMADO. S3/S4: aceptó ver al jefe.
        return stage <= 2 ? this.stay([NONE]) : this.go([speak(TEXTS.agendaJefe)], "CIERRE");
      case "SABE_PAGAR_NO":
        return this.go([play(this.k("pregunta_pago"))], "SABES_PAGAR");
      case "RECHAZA": {
        this.rechazosPagoVivo += 1;
        if (this.rechazosPagoVivo >= 2) {
          return this.go(
            [
              tool("register_non_payment_reason", { reason: "Rechaza coordinar pago en vivo", profile: "EVASIVO" }),
              tool("escalate_human", { reason: "Sin acuerdo tras insistir en pago en vivo" }),
              HANGUP
            ],
            "FIN"
          );
        }
        if (stage === 1) return this.stay([play(this.k("educacion"))]);
        if (stage === 2) return this.stay([play(this.k("gestor"))]);
        if (stage === 3) return this.stay([play(this.k("historial"))]);
        return this.go([play(this.k("agenda_jefe"))], "CIERRE");
      }
      case "NO_PUEDE": {
        const acts: FlowAction[] = [];
        const motivo = intent.slots?.motivo;
        if (typeof motivo === "string" && motivo) acts.push(this.registrarMotivo(intent.slots));
        const perfil = String(intent.slots?.perfil ?? "");
        if (stage === 1) return this.stay([...acts, play(this.k("educacion"))]);
        if (stage === 2) {
          // Empatía recíproca solo con perfiles cooperativos/negociadores (brief §6.2 y §19).
          const empatiaOk = perfil !== "HOSTIL" && perfil !== "EVASIVO";
          return this.stay([...acts, play(this.k(empatiaOk ? "empatia" : "gestor"))]);
        }
        if (stage === 3) return this.stay([...acts, play(this.k("historial"))]);
        return this.go([...acts, play(this.k("agenda_jefe"))], "CIERRE");
      }
      default:
        return null;
    }
  }

  private enCierre(intent: FlowIntent): FlowResult | null {
    switch (intent.name) {
      case "ACEPTA":
        return this.go([...this.cierreHablado(), tool("finalizar_llamada", { motivo: "Acuerdo confirmado" })], "FIN");
      case "PROMESA":
        return this.promesa(intent.slots);
      case "PAGO_CONFIRMADO":
        return this.pagoConfirmado(intent.slots);
      case "YA_PAGO":
        return this.yaPago();
      case "RECHAZA": {
        // CIERRE nunca termina sin acuerdo: primero re-engancha; a la segunda deriva a humano.
        this.rechazosCierre += 1;
        if (this.rechazosCierre >= 2) {
          return this.go(
            [tool("escalate_human", { reason: "Sin acuerdo concreto al cierre" }), HANGUP],
            "FIN"
          );
        }
        return this.stay([speak(TEXTS.cierreSinAcuerdo)]);
      }
      default:
        return null;
    }
  }

  // ── Interrupciones globales (cualquier estado, antes del handler) ───────────

  private handleAwaiting(intent: FlowIntent): FlowResult | null {
    if (this.esperandoAgendaRobot) {
      if (intent.name === "ACEPTA" || intent.name === "OCUPADO_LUEGO") {
        return this.go(
          [
            tool("schedule_callback", {
              scheduled_at: String(intent.slots?.horario ?? ""),
              reason: "Cliente pregunto si es robot; agendar llamada humana"
            }),
            HANGUP
          ],
          "FIN"
        );
      }
      this.esperandoAgendaRobot = false;
      if (intent.name === "RECHAZA") return this.stay([speak(TEXTS.seguimos)]);
      // Cualquier otro intent: se retoma el flujo normal.
    }
    if (this.esperandoVoto) {
      if (intent.name === "ACEPTA") return this.registrarPromesaYFinalizar(true);
      if (intent.name === "RECHAZA") {
        return this.go(
          [
            tool("register_non_payment_reason", { reason: "No acepta compromiso tras voto de confianza", profile: "EVASIVO" }),
            tool("escalate_human", { reason: "Voto de confianza ofrecido sin compromiso", priority: "ALTA" }),
            HANGUP
          ],
          "FIN"
        );
      }
      // PROMESA u otros intents siguen su curso normal (promesa() sabe que hay voto en curso).
    }
    return null;
  }

  private handleGlobal(intent: FlowIntent): FlowResult | null {
    // Pre-validación (GANCHO/VALIDACION) el interlocutor NO está validado: los bloques
    // g.frecuencia / g.no_llamar / g.enfermo mencionan deuda, mora o gestor y NO deben
    // sonar. Se responde neutro sin revelar nada; el registro legal (do-not-call,
    // escalamiento) sí se honra.
    const preValidacion = this._state === "GANCHO" || this._state === "VALIDACION";
    if (preValidacion) {
      switch (intent.name) {
        case "FRECUENCIA_OTRA":
          return this.go([speak(TEXTS.frecuenciaPreValidacion), play(this.k("identidad"))], "VALIDACION");
        case "NO_LLAMAR":
          return this.go(
            [
              speak(TEXTS.noLlamarPreValidacion),
              tool("mark_do_not_call", { reason: "Cliente solicito no recibir llamadas" }),
              HANGUP
            ],
            "FIN"
          );
        case "ENFERMO_SIN_TRABAJO":
          return this.go(
            [
              speak(TEXTS.enfermoPreValidacion),
              tool("escalate_human", { reason: "Cliente enfermo o sin trabajo (sin validar identidad)", priority: "ALTA" }),
              HANGUP
            ],
            "FIN"
          );
        case "HOSTIL":
          // Cobranza: NO se cuelga. Pre-validación: de-escala SIN revelar deuda y
          // vuelve a pedir identidad. El cliente cuelga solo si no quiere seguir.
          return this.go([speak(TEXTS.hostilPreValidacion)], "VALIDACION");
        default:
          break;
      }
    }
    switch (intent.name) {
      case "ROBOT":
        // g.robot ya incluye la honestidad funcional + oferta de agendar humano; el sistema
        // (integrador) marca pregunto_si_es_robot. Aquí solo se espera el horario.
        this.esperandoAgendaRobot = true;
        return this.stay([play("g.robot")]);
      case "NO_LLAMAR":
        return this.go(
          [play("g.no_llamar"), tool("mark_do_not_call", { reason: "Cliente solicito no recibir llamadas" }), HANGUP],
          "FIN"
        );
      case "HUMANO":
        return this.go(
          [speak(TEXTS.humanoDerivo), tool("escalate_human", { reason: "Cliente pide hablar con una persona" }), HANGUP],
          "FIN"
        );
      case "ENFERMO_SIN_TRABAJO":
        return this.go(
          [play("g.enfermo"), tool("escalate_human", { reason: "Cliente enfermo o sin trabajo", priority: "ALTA" }), HANGUP],
          "FIN"
        );
      case "HOSTIL":
        // Cobranza: DIANA NO cuelga ante hostilidad. De-escala, registra el perfil
        // (auditoría) y sigue intentando resolver el pago; si el cliente no quiere
        // seguir, cuelga él mismo. Los cierres legítimos se conservan aparte
        // (NO_LLAMAR → do_not_call, HUMANO → derivar, éxito → finalizar).
        return this.go(
          [
            speak(TEXTS.hostilInsiste),
            tool("register_non_payment_reason", { reason: "Cliente hostil/molesto (se sigue gestionando)", profile: "HOSTIL" })
          ],
          "SABES_PAGAR"
        );
      case "FRECUENCIA_OTRA":
        return this.stay([play("g.frecuencia")]);
      case "OCUPADO_LUEGO": {
        const horario = intent.slots?.horario;
        const telefono = intent.slots?.telefonoWhatsapp;
        if (horario || this.ocupadoPreguntado) {
          const acts: FlowAction[] = [
            tool("schedule_callback", { scheduled_at: String(horario ?? ""), reason: "Cliente ocupado, pidio ser llamado luego" }),
            // Nunca colgar en silencio: confirmar el acuerdo en voz alta.
            speak(TEXTS.agendaConfirmada)
          ];
          if (typeof telefono === "string" && telefono) acts.push(tool("update_whatsapp_phone", { phone: telefono }));
          acts.push(HANGUP);
          return this.go(acts, "FIN");
        }
        this.ocupadoPreguntado = true;
        return this.stay([play("g.ocupado")]);
      }
      case "BUZON":
        return this.go([play("g.buzon"), tool("finalizar_llamada", { motivo: "Buzon de voz" })], "FIN");
      case "PREGUNTA_LIBRE":
        return this.preguntaLibre(intent.slots);
      default:
        return null;
    }
  }

  private handleDefaults(intent: FlowIntent): FlowResult {
    switch (intent.name) {
      case "INAUDIBLE": {
        this.inaudibles += 1;
        if (this._state === "VALIDACION") {
          if (this.inaudibles === 1) return this.stay([play("g.no_entiendo")]);
          if (this.inaudibles === 2) return this.stay([play(this.k("identidad"))]);
          return this.go([play("g.datos_cruzados"), HANGUP], "FIN");
        }
        if (this.inaudibles <= 2) return this.stay([play("g.no_entiendo")]);
        return this.go([play("g.corte_llamada"), HANGUP], "FIN");
      }
      case "ALO_REPITE":
        // Fuera de GANCHO: confirmar que escucha y repetir el último bloque principal.
        return this.stay([play("g.te_escucho"), play(this.lastPromptKey)]);
      case "QUIEN_ERES":
        return this.stay([speak(TEXTS.soyDiana)]);
      default:
        return this.stay([NONE]);
    }
  }

  // ── Sub-flujos compartidos ──────────────────────────────────────────────────

  private tercero(): FlowResult {
    if (!this.terceroAvisado) {
      this.terceroAvisado = true;
      return this.stay([play("g.tercero")]);
    }
    return this.go([play("g.tercero"), HANGUP], "FIN");
  }

  private avanceTrasSituacion(registrar: boolean, slots?: Record<string, unknown>): FlowResult {
    const acts: FlowAction[] = registrar ? [this.registrarMotivo(slots)] : [];
    switch (this.ctx.stage) {
      case 1:
      case 2:
        return this.go([...acts, play(this.k("pregunta_pago"))], "SABES_PAGAR");
      case 3:
        return this.go([...acts, play(this.k("refinanciamiento"))], "PAGO_VIVO");
      default:
        return this.go([...acts, play(this.k("agenda_jefe"))], "CIERRE");
    }
  }

  private registrarMotivo(slots?: Record<string, unknown>): FlowAction {
    return tool("register_non_payment_reason", {
      reason: String(slots?.motivo ?? "No especificado"),
      profile: String(slots?.perfil ?? "COOPERATIVO")
    });
  }

  private yaPago(): FlowResult {
    return this.go(
      [play("g.ya_pago"), tool("register_payment_claim", { reason: "Cliente afirma haber pagado antes de la llamada" })],
      "CIERRE"
    );
  }

  private pagoConfirmado(slots?: Record<string, unknown>): FlowResult {
    const acts: FlowAction[] = [];
    const canal = String(slots?.canal ?? slots?.channel ?? "").toUpperCase();
    if (canal.includes("WEB") || canal.includes("LINK") || slots?.pidioLink === true) {
      acts.push(tool("send_payment_link", { channel: "WHATSAPP" }));
    } else {
      acts.push(tool("register_payment_claim", { reason: "Cliente confirma pago realizado durante la llamada" }));
    }
    if (this.ctx.stage === 2) acts.push(play(this.k("comprobante")));
    acts.push(...this.cierreHablado(), tool("finalizar_llamada", { motivo: "Pago confirmado en llamada" }));
    return this.go(acts, "FIN");
  }

  /** Bloque de despedida: t{S}.cierre solo existe hablado en S1/S2; en S3/S4 se usa g.despedida_validada. */
  private cierreHablado(): FlowAction[] {
    return this.ctx.stage <= 2 ? [play(this.k("cierre"))] : [play("g.despedida_validada")];
  }

  private promesa(slots?: Record<string, unknown>): FlowResult {
    const fecha = typeof slots?.fecha === "string" ? slots.fecha : undefined;
    const monto = typeof slots?.monto === "number" ? slots.monto : undefined;

    if (fecha) {
      const parsed = parsePromiseDate(fecha, this.now());
      if (!parsed) {
        // Fecha no interpretable ("el otro mes", "cuando cobre"): NO se deja pasar al
        // registro; se pide una fecha concreta dentro de la política de 48h y se queda
        // esperando una nueva PROMESA.
        if (monto !== undefined) this.promesaPendiente.monto = monto;
        return this.stay([speak(TEXTS.fechaConcreta)]);
      }
      if (diffCalendarDays(this.now(), parsed) > MAX_PROMISE_DAYS) {
        // Promesa fuera de las 48h: se rechaza y se queda esperando una nueva PROMESA.
        return this.stay([speak(TEXTS.promesa48h)]);
      }
      this.promesaPendiente.fecha = localIsoDate(parsed);
    }
    if (monto !== undefined) this.promesaPendiente.monto = monto;

    if (this.ctx.trustVoteUsed) {
      // Voto gastado: no se acepta nueva promesa por teléfono; recordar y derivar.
      return this.go(
        [
          speak(TEXTS.votoGastado),
          tool("escalate_human", { reason: "Voto de confianza ya usado; promesa no aceptada por telefono", priority: "ALTA" }),
          ...this.cierreHablado(),
          HANGUP
        ],
        "FIN"
      );
    }

    if (this.esperandoVoto) return this.registrarPromesaYFinalizar(true);

    if (this.ctx.brokenPromisesCount >= 2 && !this.votoOfrecido) {
      this.votoOfrecido = true;
      this.esperandoVoto = true;
      // t2.voto solo existe como bloque en S2; en otros tramos se usa el equivalente sintetizado.
      return this.stay(this.ctx.stage === 2 ? [play(this.k("voto"))] : [speak(TEXTS.votoGenerico)]);
    }

    return this.registrarPromesaYFinalizar(false);
  }

  private registrarPromesaYFinalizar(conVoto: boolean): FlowResult {
    this.esperandoVoto = false;
    const args: Record<string, unknown> = {
      reason: conVoto ? "Compromiso con voto de confianza" : "Compromiso de pago tomado en llamada"
    };
    if (this.promesaPendiente.fecha) args.promised_date = this.promesaPendiente.fecha;
    if (this.promesaPendiente.monto !== undefined) args.amount = this.promesaPendiente.monto;
    if (conVoto) args.trust_vote = true;
    return this.go(
      [tool("register_promise", args), ...this.cierreHablado(), tool("finalizar_llamada", { motivo: "Promesa registrada" })],
      "FIN"
    );
  }

  private preguntaLibre(slots?: Record<string, unknown>): FlowResult {
    const texto = String(slots?.texto ?? "");
    const sugerida = typeof slots?.respuestaSugerida === "string" ? slots.respuestaSugerida.trim() : "";
    const preValidacion = this._state === "GANCHO" || this._state === "VALIDACION";
    if (preValidacion) {
      // Nunca revelar deuda antes de validar identidad; siempre se re-pregunta identidad.
      if (DEBT_QUESTION_RE.test(texto) || !sugerida) {
        return this.go([speak(TEXTS.noRevelo), play(this.k("identidad"))], "VALIDACION");
      }
      return this.go([speak(sugerida), play(this.k("identidad"))], "VALIDACION");
    }
    return this.stay([speak(sugerida || TEXTS.redirijo)]);
  }

  // ── Utilitarios ─────────────────────────────────────────────────────────────

  private k(name: Parameters<typeof stageBlockKey>[1]): string {
    return stageBlockKey(this.ctx.stage, name);
  }

  private go(actions: FlowAction[], state: FlowStage): FlowResult {
    if (state !== this._state) {
      this.inaudibles = 0;
      this.prevState = this._state;
    }
    this._state = state;
    for (const a of actions) {
      if (a.type === "play" && /^t[1-4]\./.test(a.key)) this.lastPromptKey = a.key;
    }
    return { actions, state };
  }

  private stay(actions: FlowAction[]): FlowResult {
    return this.go(actions, this._state);
  }
}

// ── Tabla descriptiva del flujo (debugging / API) ─────────────────────────────

const FLOW_TABLE = {
  eventos: {
    onCallStart: "play t{S}.opener → GANCHO (el opener suena UNA sola vez; un ALO_REPITE inmediato tolera un único replay)",
    "onSilence(1)": "play g.sigues_ahi (mismo estado)",
    "onSilence(2)": "play g.corte_llamada + hangup → FIN"
  },
  GANCHO: {
    "TITULAR_SI|ACEPTA": "play t{S}.identidad → VALIDACION",
    QUIEN_ERES: "speakText 'Soy Diana, del equipo de Global Go.' + play t{S}.identidad → VALIDACION (no se repite el opener)",
    ALO_REPITE: "si opener no completado: g.te_escucho + t{S}.opener (único replay); si ya sonó: g.te_escucho + t{S}.identidad → VALIDACION",
    TITULAR_NO: "1ra: play g.tercero (queda en GANCHO); 2da: g.tercero + hangup → FIN",
    INAUDIBLE: "g.no_entiendo (máx 2); 3ra: g.corte_llamada + hangup → FIN"
  },
  VALIDACION: {
    FECHA_NACIMIENTO: "tool validate_identity {birth_date}; el integrador reinyecta ACEPTA (valida) / RECHAZA (no valida)",
    ACEPTA: "play t{S}.situacion → SITUACION",
    RECHAZA: "play g.datos_cruzados + hangup → FIN",
    PREGUNTA_LIBRE: "si toca deuda o no hay respuestaSugerida: speakText sin revelar + re-pregunta identidad; nunca se revela deuda pre-validación",
    INAUDIBLE: "1ra: g.no_entiendo; 2da: repite t{S}.identidad; 3ra: g.datos_cruzados + hangup → FIN"
  },
  "SITUACION (alias ESCUCHA)": {
    "NO_PUEDE|RECHAZA": "tool register_non_payment_reason + [S1/S2: t{S}.pregunta_pago → SABES_PAGAR | S3: t3.refinanciamiento → PAGO_VIVO | S4: t4.agenda_jefe → CIERRE]",
    ACEPTA: "misma ruta por tramo sin registrar motivo",
    YA_PAGO: "g.ya_pago + tool register_payment_claim → CIERRE",
    PAGA_AHORA: "play t{S}.pago_vivo → PAGO_VIVO",
    PROMESA: "política de promesas (§10)"
  },
  SABES_PAGAR: {
    "SABE_PAGAR_SI|SABE_PAGAR_NO|ACEPTA|PAGA_AHORA": "play t{S}.pago_vivo → PAGO_VIVO",
    RECHAZA: "S1: t1.educacion + t1.pago_vivo → PAGO_VIVO; otros: t{S}.pago_vivo → PAGO_VIVO",
    PROMESA: "política de promesas"
  },
  PAGO_VIVO: {
    PAGO_CONFIRMADO: "tool register_payment_claim (o send_payment_link si slots.canal WEB/LINK) + [S2: t2.comprobante] + cierre hablado + finalizar_llamada → FIN",
    PROMESA: "política de promesas",
    ACEPTA: "S1/S2: none (espera PAGO_CONFIRMADO); S3/S4: speakText agenda jefe → CIERRE",
    RECHAZA: "1ra: S1 t1.educacion | S2 t2.gestor | S3 t3.historial | S4 t4.agenda_jefe→CIERRE; 2da: register EVASIVO + escalate_human + hangup → FIN",
    NO_PUEDE: "S1 t1.educacion | S2 t2.empatia (t2.gestor si perfil HOSTIL/EVASIVO) | S3 t3.historial | S4 t4.agenda_jefe→CIERRE"
  },
  CIERRE: {
    ACEPTA: "cierre hablado (t{S}.cierre en S1/S2, g.despedida_validada en S3/S4) + finalizar_llamada → FIN",
    RECHAZA: "1ra: speakText re-enganche (nunca cerrar sin acuerdo); 2da: escalate_human + hangup → FIN",
    "PROMESA|PAGO_CONFIRMADO|YA_PAGO": "mismos sub-flujos que PAGO_VIVO"
  },
  "políticaPromesas(§10)": {
    "fecha > 48h": "speakText pidiendo fecha dentro de 48h; queda en el mismo estado esperando nueva PROMESA",
    "fecha no parseable": "speakText pidiendo fecha concreta (hoy/mañana/pasado mañana); queda en el mismo estado esperando nueva PROMESA",
    "brokenPromisesCount>=2 y voto disponible": "S2: play t2.voto; otros tramos: speakText equivalente; al ACEPTA/PROMESA: register_promise {trust_vote} + cierre + finalizar → FIN; al RECHAZA: register EVASIVO + escalate + hangup",
    "trustVoteUsed": "speakText recordatorio de incumplimiento + escalate_human ALTA + cierre + hangup → FIN",
    normal: "tool register_promise {promised_date, amount} + cierre hablado + finalizar_llamada → FIN"
  },
  globales: {
    ROBOT: "play g.robot; luego ACEPTA/OCUPADO_LUEGO → schedule_callback + hangup → FIN; RECHAZA → sigue el flujo",
    NO_LLAMAR: "post-validación: g.no_llamar + mark_do_not_call + hangup → FIN; pre-validación (GANCHO/VALIDACION): acuse breve SIN detalles + mark_do_not_call + hangup → FIN",
    HUMANO: "speakText breve + escalate_human + hangup → FIN",
    ENFERMO_SIN_TRABAJO: "post-validación: g.enfermo + escalate_human ALTA + hangup → FIN; pre-validación: speakText empático neutro + escalate_human ALTA + hangup → FIN",
    HOSTIL: "speakText cierre respetuoso + register_non_payment_reason HOSTIL + hangup → FIN",
    FRECUENCIA_OTRA: "post-validación: play g.frecuencia (mismo estado); pre-validación: speakText neutro + re-pregunta identidad → VALIDACION",
    OCUPADO_LUEGO: "sin horario: g.ocupado (pregunta); con horario o 2da vez: schedule_callback [+ update_whatsapp_phone] + hangup → FIN",
    BUZON: "g.buzon + finalizar_llamada → FIN",
    PREGUNTA_LIBRE: "speakText slots.respuestaSugerida (generada por el router IA); pre-validación se bloquea si toca deuda",
    ALO_REPITE: "fuera de GANCHO: g.te_escucho + repite el último bloque t{S}.* reproducido"
  }
} as const;

/** Tabla de estados/transiciones legible, para debugging y exposición vía API. */
export function describeFlow(): typeof FLOW_TABLE {
  return FLOW_TABLE;
}
