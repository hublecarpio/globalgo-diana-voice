# DIANA App

Bot de cobranza por voz para Global Go con Node.js, TypeScript, Fastify, PostgreSQL, Prisma, dashboard React, Asterisk AudioSocket y proveedores OpenAI.

## Levantar local

```powershell
cd C:\Users\luis.delcarpio\Desktop\DIANA_app
npm install
npm run db:start
npm run prisma:deploy
npm run prisma:seed
npm run dev
```

En otra terminal:

```powershell
cd C:\Users\luis.delcarpio\Desktop\DIANA_app\dashboard
npm install
npm run dev -- --port 5173
```

URLs:

- Dashboard: `http://localhost:5173`
- API: `http://127.0.0.1:3000`
- Swagger: `http://127.0.0.1:3000/docs`
- AudioSocket: `127.0.0.1:9092`

## Docker

```powershell
copy .env.example .env
docker compose up --build
```

El compose levanta PostgreSQL, Redis, API, dashboard y expone:

- Dashboard: `http://localhost:5173`
- API: `http://localhost:3000`
- AudioSocket: `localhost:9092`
- SIP: `5060/UDP`
- RTP: `10000-10100/UDP`

En `docker-compose.yml`, `SEED_ON_START=true` carga datos demo para pruebas. En produccion cambiarlo a `false`.

## Usuarios demo

- `admin@globalgo.local` / `admin123`
- `supervisor@globalgo.local` / `supervisor123`
- `qa@globalgo.local` / `qa123`
- `cobranza@globalgo.local` / `cobranza123`
- `lectura@globalgo.local` / `lectura123`

## Entregado

- Dashboard con secciones operativas y modulo `Voz/Asterisk`.
- BD PostgreSQL con clientes, campanas, llamadas, promesas, QA, logs, roles/permisos, cuenta Asterisk, proveedores y sesiones de voz.
- Gateway AudioSocket en puerto `9092`.
- Asterisk Docker con registro SIP, AMI y originacion de llamadas reales.
- Orquestador DIANA con deteccion de intenciones y acciones: promesa, ya pago, derivacion humana, no llamar y link de pago.
- OpenAI configurado por `.env` para LLM, STT y TTS.
- Endpoints: `/voice/openai/status`, `/voice/transcribe`, `/voice/synthesize`, `/voice/sessions/demo`.
- Endpoint de llamada real: `POST /voice/calls/originate`.
- Demo estatica Netlify con mini BD localStorage.
- Tests unitarios e integracion.

## OpenAI

La key va solo en `.env`, que esta ignorado por Git.

```env
OPENAI_API_KEY=...
VOICE_MODE=openai
```

Validar estado:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/voice/openai/status
```

Si devuelve `insufficient_quota`, el codigo esta listo pero la cuenta/key necesita billing o cuota activa.

## Verificacion

```powershell
npm run build
npm test
cd dashboard
npm run build
```

Estado validado: backend compila, dashboard compila y 30 pruebas pasan.

## Produccion

Para produccion publicar el stack Docker en un servidor con puertos SIP/RTP abiertos, `ASTERISK_SIP_PASSWORD` configurado y cuota OpenAI activa.
