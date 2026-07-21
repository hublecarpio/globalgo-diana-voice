// Claves canonicas de bloques de guion (contrato). Fuente de textos: stage.strategy.ts
// y docs-brief-funcional.md (secciones 6, 8 y 11.5). {S} = tramo 1..4.

export const STAGE_BLOCK_KEYS = [
  "opener",            // gancho inicial (strategy.opener)
  "identidad",         // strategy.identityPrompt
  "situacion",         // strategy.situationScript
  "pregunta_pago",     // strategy.paymentQuestion
  "pago_vivo",         // strategy.livePaymentScript
  "empatia",           // t2 followUpScript (empatia reciproca)
  "comprobante",       // t2 secondaryFollowUpScript
  "gestor",            // t2 refusalScript
  "voto",              // t2 trustVoteScript
  "educacion",         // t1 educationScript
  "refinanciamiento",  // t3 followUpScript
  "historial",         // t3 secondaryFollowUpScript
  "agenda_jefe",       // t4 followUpScript
  "cierre"             // closeScript (solo t1/t2 son texto hablado)
] as const;

export const GLOBAL_BLOCK_KEYS = [
  "g.datos_cruzados",     // "Disculpa la molestia, parece que tengo los datos cruzados..."
  "g.te_escucho",         // "Si, te escucho."
  "g.no_entiendo",        // "Perdon, no te escuche bien, ¿me puedes repetir?"
  "g.sigues_ahi",         // "¿Sigues ahi?"
  "g.corte_llamada",      // "Parece que se corto la llamada, te voy a marcar de nuevo en un momento."
  "g.robot",              // respuesta validada por legal + agendamiento
  "g.no_llamar",          // objecion 6 completa (brief seccion 8)
  "g.ya_pago",            // objecion 2 (pedir comprobante sin confirmar)
  "g.frecuencia",         // objecion 1 (pago semanal)
  "g.enfermo",            // objecion 3 (empatia + supervisor)
  "g.ocupado",            // objecion 5 (mejor horario + whatsapp)
  "g.buzon",              // mensaje de buzon de voz sin deuda
  "g.despedida_validada", // despedida corta tras acuerdo
  "g.tercero"             // no revelar; preguntar por titular / mejor horario
] as const;

export function stageBlockKey(stage: 1 | 2 | 3 | 4, name: (typeof STAGE_BLOCK_KEYS)[number]): string {
  return `t${stage}.${name}`;
}
