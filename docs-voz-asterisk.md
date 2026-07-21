# DIANA voz, Asterisk y proveedores

## Estado funcional actual

- API Fastify + Prisma + PostgreSQL con clientes, campanas, llamadas, promesas, QA, logs, roles y sesiones de voz.
- Dashboard React con modulo `Voz/Asterisk` para ver cuenta SIP, proveedores, permisos, sesiones y probar turnos de DIANA.
- Gateway TCP AudioSocket escuchando en `ASTERISK_AUDIOSOCKET_HOST:ASTERISK_AUDIOSOCKET_PORT` (`0.0.0.0:9092` por defecto).
- Asterisk Docker con PJSIP, registro SIP, AMI y `AudioSocket`.
- Modo `VOICE_MODE=mock` listo para pruebas sin consumir proveedor externo.
- Modo `VOICE_MODE=openai` preparado para usar OpenAI cuando se configure una API key con cuota activa.
- Endpoints reales para OpenAI:
  - `GET /voice/openai/status`
  - `POST /voice/transcribe`
  - `POST /voice/synthesize`
  - `POST /voice/calls/originate`

## Variables necesarias para produccion

No guardar secretos reales en el repo. Ponerlos en `.env` o en el gestor de secretos del hosting:

```env
OPENAI_API_KEY=
VOICE_MODE=openai
ASTERISK_AUDIOSOCKET_ENABLED=true
ASTERISK_AUDIOSOCKET_HOST=0.0.0.0
ASTERISK_AUDIOSOCKET_PORT=9092
ASTERISK_AUDIOSOCKET_TARGET=api:9092
ASTERISK_ALIAS=GINA2
ASTERISK_ACCOUNT=51904341408
ASTERISK_URI=ia.conecta-bit.com
ASTERISK_CALLER_ID=51904341408
ASTERISK_TRUNK_ENDPOINT=globalgo-trunk
ASTERISK_PASSWORD_SECRET=ASTERISK_SIP_PASSWORD
ASTERISK_SIP_PASSWORD=
ASTERISK_AMI_HOST=asterisk
ASTERISK_AMI_PORT=5038
ASTERISK_AMI_USERNAME=diana
ASTERISK_AMI_PASSWORD=
CHATWOOT_BASE_URL=
CHATWOOT_ACCESS_TOKEN=
CHATWOOT_ACCOUNT_ID=
CHATWOOT_INBOX_ID=
```

La API key compartida por chat debe rotarse antes de usar produccion. Si `/voice/openai/status` devuelve `insufficient_quota`, falta habilitar billing/cuota en la cuenta de OpenAI o reemplazar la key.

## Pruebas rapidas

```powershell
npm run db:start
npm run prisma:deploy
npm run prisma:seed
npm run dev
```

En otra terminal:

```powershell
cd dashboard
npm run dev -- --port 5173
```

URLs:

- Dashboard: `http://localhost:5173`
- API: `http://127.0.0.1:3000`
- Docs API: `http://127.0.0.1:3000/docs`
- AudioSocket: `127.0.0.1:9092`

## Llamadas reales

Con Docker en un servidor publico:

```powershell
docker compose up --build
```

Abrir/permitir estos puertos:

- `3000/TCP` API
- `5173/TCP` dashboard
- `9092/TCP` AudioSocket si Asterisk corre fuera del compose
- `5060/UDP` y `5060/TCP` SIP
- `10000-10100/UDP` RTP

Para originar una llamada:

```powershell
Invoke-RestMethod -Method Post `
  -Uri http://localhost:3000/voice/calls/originate `
  -ContentType application/json `
  -Body '{"customerId":"UUID_DEL_CLIENTE"}'
```

Tambien se puede desde el dashboard en `Voz/Asterisk` con el boton `Llamar por Asterisk`.

Login demo:

- `admin@globalgo.local` / `admin123`
- `supervisor@globalgo.local` / `supervisor123`
- `qa@globalgo.local` / `qa123`
- `cobranza@globalgo.local` / `cobranza123`
- `lectura@globalgo.local` / `lectura123`
