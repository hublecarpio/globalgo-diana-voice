# GlobalGo DIANA Voice — contexto para Claude Code

> Léeme entero antes de tocar nada. Este archivo lo carga Claude Code al abrir el repo.
> Idioma de trabajo: español. Última actualización: 2026-06-15.

## Qué es este proyecto

Bot de **cobranza por voz IA** para la financiera **Global Go** (créditos vehiculares,
cuotas semanales). Es la **fusión de dos proyectos**:

1. **DIANA** (base) — sistema de cobranzas hecho por el dev: Fastify + Prisma + PostgreSQL +
   Redis + BullMQ. Aporta el cerebro de negocio: tramos de mora 1-4, validación de identidad
   por fecha de nacimiento, promesas de pago, WhatsApp/SMS/Chatwoot, RBAC (5 roles), auditoría.
2. **Motor de voz realtime** (integrado) — OpenAI Realtime speech-to-speech. Es la pieza que
   le faltaba a DIANA: el AudioSocket original **solo procesaba texto** y caía a WhatsApp/SMS;
   ahora **conversa en vivo de verdad** (barge-in, VAD semántico, reducción de ruido).

Detalle de la integración: ver **`INTEGRACION_VOZ.md`**.

## Arquitectura / estructura

- `src/app.ts` — API Fastify, rutas, webhooks, custom functions. Clean/hexagonal.
- `src/config/` — `env.ts` (zod, todas las variables), database (Prisma), redis, logger (pino).
- `src/modules/`
  - `voice/` — **núcleo de voz**:
    - `realtime-session.ts` — puente OpenAI Realtime ↔ AudioSocket (barge-in, paced player, tools).
    - `realtime-tools.ts` — instrucciones (usa `buildRetellPrompt`), defs de tools y ejecución
      contra la lógica de DIANA; valida identidad por fecha de nacimiento; persiste turnos.
    - `ulaw.ts` — codec G.711 μ-law ↔ slin 8kHz.
    - `voice-orchestrator.service.ts` — sesiones de voz, `executeToolAction` (acciones BD + multicanal).
    - `openai-audio.service.ts` — STT/TTS por turnos (modo legacy), Edge TTS (voz peruana gratis).
    - `voice-provider.ts` — proveedor mock/openai por turnos (modo legacy).
  - `asterisk/` — `audiosocket.server.ts` (server TCP 9092: enruta a realtime o legacy),
    `ami.client.ts` (Originate por AMI con `Application: AudioSocket`).
  - `conversation/` — `prompt.factory.ts` (`buildRetellPrompt`, flujo 8 pasos),
    `stage.strategy.ts` (guiones por tramo 1-4).
  - `campaigns/dialing.rules.ts` — horarios, domingos, feriados, máx intentos.
  - `promises/`, `customers/`, `whatsapp/`, `sms/`, `chatwoot/`, `roles/`, `outbox/`, `logs/`.
- `prisma/schema.prisma` — modelo de datos completo (customers, calls, voice_sessions, promises,
  whatsapp_messages, human_escalations, audit/system logs, etc.).
- `asterisk/` — imagen propia (compila Asterisk 20 con app_audiosocket); `templates/*.template`
  renderizados por `entrypoint.sh`.
- `dashboard/` — React + Vite (panel operativo).
- `docker-compose.yml` — desarrollo local. `docker-stack.yml` — **despliegue Swarm**.

## Comandos

```bash
npm install
npx prisma generate
npm run build        # tsc -> dist/  (debe quedar EXIT 0)
npm test             # vitest (deben pasar 33 tests)
npm run dev          # API en :3000 (Swagger en /docs), AudioSocket en :9092
# Docker local:
docker compose up --build
```

## Reglas del proyecto

1. La voz en vivo usa **OpenAI Realtime** (`VOICE_REALTIME_ENABLED=true`). El modo legacy
   (texto + WhatsApp/SMS) queda como fallback con `VOICE_REALTIME_ENABLED=false`.
2. **No editar prompts de cobranza sueltos**: el prompt sale de `buildRetellPrompt` + `stage.strategy`.
3. **Compliance crítico**: NUNCA revelar deuda/cuotas antes de validar identidad (fecha de nacimiento).
4. No amenazar; no decir que es humano; si preguntan si es robot → derivar a humano; respetar `do_not_call`.
5. Secretos solo en `.env` (ignorado por git). El repo solo trae `.env.example`.
6. Tras tocar código de un servicio en Docker: `docker compose build <svc> && docker compose up -d --force-recreate <svc>`
   (un `up -d` NO reconstruye). Verifica el código dentro del contenedor con grep.
7. Llamadas a números reales = acción del mundo real: que las pida el usuario explícitamente.

## Estado actual (2026-12-14)

- ✅ **Carpeta única**: `/root/globalgo-diana-voice` es el repo de trabajo y la fuente de los deploys.
  `/root/APP_DIANA` es solo un symlink hacia aquí (lo usan los scripts `/root/deploy-*.sh`).
  La carpeta vieja quedó archivada en `/root/_archivo/`.
- ✅ Remoto: `git@github.com:hublecarpio/globalgo-diana-voice.git`, push con la llave
  `/root/.ssh/id_ed25519_diana` (ya configurada en `core.sshCommand` del repo).
- ✅ **Desplegado en Swarm** (stack `diana`: api, asterisk, dashboard, postgres, redis) detrás de
  Traefik: API `https://dianaapi.globalgo.site`, panel `https://diana.globalgo.site`.
  Trunk SIP `conecta-bit.3nx.co` registrado. Volúmenes con nombre (`diana-storage`, etc.).
- ✅ **Voice API** (`/v1/agents`, `/v1/calls`, auth `Bearer sk_diana_*`, keys vía `POST /apikeys`):
  agentes custom con prompt `{{variables}}`, voz propia y webhook. Solo tienen la tool `end_call`.
- ⚠️ **Allowlist de destinos NO activo**: el servicio define `VOICE_API_DESTINATION_ALLOWLIST` /
  `VOICE_API_DISPATCH_ENABLED`, pero el código lee `VOICEAPI_ALLOWED_DESTINATIONS` /
  `VOICEAPI_DIALING_ENABLED` → hoy la Voice API puede marcar a cualquier número.

## Despliegue en servidor 24/7 (Swarm) — referencia (ya hecho una vez)

1. Completar `.env` en el servidor (copiar de `.env.example`): `OPENAI_API_KEY`, `ASTERISK_SIP_PASSWORD`,
   `ASTERISK_AMI_PASSWORD`, `JWT_SECRET`, `POSTGRES_PASSWORD`, y revisar `ASTERISK_*` del trunk
   (proveedor `conecta-bit.3nx.co`).
2. Build + push de 3 imágenes al registry **Docker Hub `iamhuble`**:
   `iamhuble/diana-api`, `iamhuble/diana-asterisk`, `iamhuble/diana-dashboard` (comandos en la cabecera
   de `docker-stack.yml`).
3. Etiquetar nodo de telefonía: `docker node update --label-add asterisk=true <NODO>`.
4. `set -a; . ./.env; set +a && docker stack deploy -c docker-stack.yml --with-registry-auth diana`.
5. Primera vez: `npx prisma migrate deploy` + `npm run prisma:seed`.
6. Abrir puertos en el nodo Asterisk: 5060/udp (SIP) y 10000-10100/udp (RTP). NO exponer 5038 (AMI).

## Gotchas heredados (no volver a tropezar)

- OpenAI Realtime API **GA** (no la beta): `session.type=realtime`, `audio.input/output` con
  `audio/pcmu`, eventos `response.output_audio.*`, sin header `OpenAI-Beta`.
- AudioSocket entrega **slin 8kHz** (PCM16); se convierte a μ-law para OpenAI (`ulaw.ts`), sin resampleo.
- El UUID que manda Asterisk por AudioSocket = el `sessionId` de la `VoiceSession` (así se enlaza la llamada).
- DNS en contenedores Alpine puede fallar para `api.openai.com`: usar `dns: [8.8.8.8, 1.1.1.1]` si pasa.
- Node 20 no trae `WebSocket` global → se usa el paquete `ws` (ya en dependencias).
