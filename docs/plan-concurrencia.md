# Ampliar la concurrencia de llamadas simultaneas (de ~5 a N=12)

> Documento de EJECUCION MANUAL. Ningun cambio de infraestructura de este plan se
> ha aplicado: `docker-stack.yml`, `asterisk/entrypoint.sh`, las plantillas de
> Asterisk y el `.env` de produccion siguen EXACTAMENTE como estaban.
> Lo unico que ya esta en el codigo es el limitador de la app (apagado por
> defecto) y los tests de coherencia. Ver "Que ya esta hecho".

## 1. Diagnostico

El techo de ~5 llamadas NO lo pone la app: lo pone el rango RTP.

- `docker-stack.yml` declara `ASTERISK_RTP_START=10000` y `ASTERISK_RTP_END=10010`
  (11 puertos) y publica esos 11 puertos uno a uno en `mode: host`.
- Asterisk asigna los puertos RTP en **pares**: puerto par = RTP, par+1 = RTCP.
  Con 10000..10010 solo caben 5 pares alineados (10000/1, 10002/3, 10004/5,
  10006/7, 10008/9). El 10010 queda huerfano porque su RTCP (10011) esta fuera.
- **Techo duro actual = 5 flujos RTP simultaneos.**

Relacion puertos/llamada:

| Escenario | Patas RTP | Puertos |
|---|---|---|
| Llamada 100% IA (la voz de DIANA va por AudioSocket TCP, no por RTP) | 1 | 2 |
| Llamada puenteada a operador (cliente + operador por el troncal) | 2 | 4 |

Formula de dimensionamiento (con margen del 30% porque los puertos no se
reciclan al instante tras el hangup):

```
puertos = 2 x (N_llamadas_IA + N_operadores_puenteados) x 1.3
rtpstart PAR y rtpend IMPAR (si no, se pierde un par)
pares_disponibles = (rtpend - rtpstart + 1) / 2
```

Segundo cuello de botella: `docker-stack.yml` **no inyecta
`CALLCENTER_MAX_CONCURRENT` al servicio `api`**, asi que el bulk dialer corre con
el default 3. Ampliar el rango RTP sin tocar esto no sube nada.

Tercer punto: si se originan mas llamadas que pares disponibles, Asterisk
**contesta pero sin audio** (llamada muda) en lugar de rechazar. Por eso hace
falta un limite explicito en la app.

## 2. Objetivo recomendado

**N = 12 llamadas IA simultaneas** (2.4x lo actual), dimensionando para
12 IA + 6 puentes a operador = 18 flujos x 1.3 ≈ 24 pares → rango
**10000-10049** (50 puertos, 25 pares exactos).

Escalon Fase 2 (solo si se libera capacidad en el host): N=20 → 10000-10079.

## 3. Que ya esta hecho (en el codigo, sin desplegar)

- `src/config/env.ts`: `CALLCENTER_MAX_CONCURRENT` pasa de `.max(20)` a `.max(64)`
  (**el default sigue siendo 3**); nuevas `VOICE_MAX_CONCURRENT_SESSIONS`
  (default **0 = sin limite**, conducta identica a hoy) y
  `VOICE_CONCURRENCY_STALE_MS` (default 900000).
- `src/modules/voice/concurrency.guard.ts`: `hasFreeVoiceSlot` (pura),
  `countActiveVoiceSessions` (usa el `@@index([status])` existente, sin migracion)
  y `assertVoiceSlotAvailable` (lanza `status: 429`). Con el limite en 0 es un
  no-op que ni siquiera consulta la BD.
- `src/modules/voiceapi/voice-api.service.ts`: `createApiCall` llama al guard como
  primera instruccion (solo Voice API /v1).
- Tests: `tests/unit/voice-concurrency.test.ts`, `tests/unit/env-concurrency.test.ts`,
  `tests/unit/bulk-dialer-concurrency.test.ts`, `tests/unit/rtp-capacity.test.ts`.

`tests/unit/rtp-capacity.test.ts` es la red de seguridad: verifica contra
`docker-stack.yml` que **todo** el rango RTP declarado esta publicado en
`mode: host`, que no hay rangos en modo ingress, que 5038 no se publica, y que
la concurrencia configurada en la app **cabe** en los pares disponibles. Si se
sube la concurrencia sin ampliar el rango, ese test se pone en rojo (ese olvido
produce llamadas mudas, no errores visibles).

## 4. Pendiente deliberadamente NO aplicado

`src/modules/voice/voice-orchestrator.service.ts`: el plan original insertaba
`await assertVoiceSlotAvailable("collections")` como primera instruccion de
`originateCustomerAsteriskCall`. **No se hizo**: toca el camino de cobranzas, que
esta fuera del alcance autorizado. Si se quiere, es una linea y el guard ya
existe; hay que pedirlo explicitamente.

## 5. Pasos manuales (en este orden)

### 5.1 ANTES de tocar nada (bloqueantes)

1. **Firewall**: abrir `10011-10049/udp` en el nodo/proveedor. Si el rango se
   amplia y el firewall no, el fallo es el peor posible: la llamada se contesta
   **sin audio** y el cliente cuelga.
2. **Troncal**: confirmar con `ia.conecta-bit.com` el maximo de canales
   simultaneos contratados. Si el troncal permite 5-10, ampliar RTP no sube nada
   (las extra se rechazan con 503).
3. **Cuota de OpenAI Realtime**: 12 sesiones simultaneas = 12x el gasto por
   minuto y pueden chocar con el limite de sesiones concurrentes de la cuenta.
4. **RAM del host**: medido, ~1.6 GB disponibles de 15.9 GB. Cada puerto
   publicado cuesta 2 procesos `docker-proxy` (IPv4 + IPv6) ≈ 4.8 MB/puerto.
   Pasar de 11 a 50 puertos ≈ +190 MB permanentes; con las sesiones, ~350 MB en
   total. Recomendado desplegar por escalones (ver 5.6).

### 5.2 `docker-stack.yml`, servicio `asterisk`

```yaml
      ASTERISK_RTP_START: ${ASTERISK_RTP_START:-10000}
      ASTERISK_RTP_END: ${ASTERISK_RTP_END:-10049}   # antes 10010
```

Y en `ports:` sustituir las 11 entradas udp 10000..10010 por 50 entradas
10000..10049, **todas con sintaxis larga y `mode: host`**:

```yaml
      - target: 10000
        published: 10000
        protocol: udp
        mode: host
```

NO usar la sintaxis corta con rango (`- "10000-10049:10000-10049/udp"`): eso
publica en modo **ingress**, y el routing mesh de Swarm hace SNAT del origen, lo
que rompe `rtp_symmetric=yes` / `rewrite_contact=yes` del endpoint del troncal
(audio unidireccional).

Mantener intactas las entradas 5060/udp y 5060/tcp. **No publicar 5038 (AMI).**

Generador para no cometer erratas (crear si se quiere, no despliega nada):

```bash
#!/usr/bin/env bash
# scripts/gen-rtp-ports.sh 10000 10049  -> bloque YAML listo para pegar
start="${1:?inicio}"; end="${2:?fin}"
for ((p=start; p<=end; p++)); do
  printf '      - target: %s\n        published: %s\n        protocol: udp\n        mode: host\n' "$p" "$p"
done
```

### 5.3 `docker-stack.yml`, servicio `api`

Anadir al bloque `environment` (hoy ninguna de las dos llega al contenedor:
`docker service inspect diana_api` lo confirma):

```yaml
      CALLCENTER_MAX_CONCURRENT: ${CALLCENTER_MAX_CONCURRENT:-12}
      VOICE_MAX_CONCURRENT_SESSIONS: ${VOICE_MAX_CONCURRENT_SESSIONS:-12}
```

Colocarlas junto a `TRANSFER_NUMBER` / `OUTBOUND_*`.

### 5.4 `asterisk/entrypoint.sh`

- Subir el default `: "${ASTERISK_RTP_END:=10100}"` a `:=10049` para que sea
  coherente con el stack.
- Justo antes del `envsubst` de `rtp.conf`, avisar si el rango esta desalineado y
  dejar el techo real en los logs del contenedor:

```sh
[ $((ASTERISK_RTP_START % 2)) -eq 0 ] || echo "AVISO: ASTERISK_RTP_START impar, se pierde un par RTP"
[ $((ASTERISK_RTP_END % 2)) -eq 1 ] || echo "AVISO: ASTERISK_RTP_END par, se pierde un par RTP"
echo "RTP pares disponibles: $(( (ASTERISK_RTP_END - ASTERISK_RTP_START + 1) / 2 ))"
```

Solo logs y defaults: no cambia el arranque.

### 5.5 `.env` de produccion y `.env.example`

`/root/APP_DIANA/.env` trae hoy `ASTERISK_RTP_END=10010`: hay que actualizarlo en
la ventana de despliegue o el valor del stack queda anulado.

```
ASTERISK_RTP_START=10000
ASTERISK_RTP_END=10049
CALLCENTER_MAX_CONCURRENT=12
VOICE_MAX_CONCURRENT_SESSIONS=12
VOICE_CONCURRENCY_STALE_MS=900000
# puertos = 2 x (N_IA + operadores_puenteados) x 1.3 ; start PAR, end IMPAR
```

### 5.6 Despliegue (requiere aprobacion explicita y ventana de mantenimiento)

El servicio `asterisk` tiene 1 replica y publica puertos en `mode: host`: cambiar
la lista obliga a **recrear la tarea** (no hay start-first posible). Son segundos
de caida, pero cortan cualquier llamada en curso — hacerlo **fuera del horario de
cobranza permitido**.

Escalones recomendados:

1. Primero 10000-10023 (12 pares). Medir con `free -m` y `docker stats`.
2. Si hay margen, ampliar a 10000-10049 (25 pares).

### 5.7 Verificacion posterior

```bash
docker stack config -c docker-stack.yml            # renderiza sin desplegar
docker exec diana_asterisk asterisk -rx "rtp show settings"   # Port end = 10049
ss -lun | grep -c 100                              # los 50 puertos bound
docker exec diana_asterisk asterisk -rx "core show channels"  # durante campana
docker service inspect diana_api | grep CONCURRENT # las variables llegaron
```

Y en el repo: `npm run build` y `npm test` (el test de coherencia RTP debe seguir
verde con los nuevos valores).

## 6. Riesgos y observaciones

- **RAM**: ~+190 MB solo en `docker-proxy`. Swarm no permite fijar `host_ip` en
  modo host, asi que el duplicado IPv4/IPv6 es inevitable. Alternativa para N
  altos: `userland-proxy=false` en `/etc/docker/daemon.json` (reinicia dockerd) o
  un nodo dedicado de telefonia con red host.
- **CPU/jitter**: `api` es Node monohilo y cada sesion realtime corre un paced
  player de 20 ms mas la conversion ulaw↔slin. Con load avg 2.2-3.1 sobre 4 vCPU
  compartidas, por encima de N=12-15 el riesgo es audio entrecortado en TODAS las
  llamadas a la vez, no un fallo limpio. Medir la latencia p95 de turno antes de
  subir de 12.
- **Sesiones zombi**: el guard cuenta `VoiceSession` ACTIVE; la ventana
  `VOICE_CONCURRENCY_STALE_MS` (15 min) evita que una sesion colgada consuma cupo
  para siempre. Vigilar el contador en los logs las primeras campanas.
- **Grabaciones**: con N=12 hay hasta 12 MixMonitor escribiendo wav a la vez. Hay
  125 GB libres y el I/O de G.711 es bajo, pero el crecimiento diario se
  multiplica por ~2.4 y **no hay politica de retencion**.
- **Fuera de alcance, detectado al revisar pjsip**: el contenedor tiene
  `local_net=10.0.0.0/8,172.18.0.0/16` en una sola linea, pero pjsip espera una
  directiva `local_net` por red. Puede estar degradando el manejo de NAT y
  agravarse al subir el trafico. Revisar con el usuario ANTES de aumentar la
  concurrencia (afecta al troncal).
- **CLAUDE.md**: el paso 6 de despliegue dice "abrir 10000-10100/udp". Actualizar
  al rango real cuando el cambio se aplique (no se ha tocado para no documentar un
  estado que no esta desplegado).

---

## ADENDA — objetivo revisado: 30-60 simultaneas (2026-09-18)

El objetivo pasa de 12 a **30-60 llamadas IA simultaneas**. Lo aplicado en el
repo (pendiente de desplegar) y lo que sigue bloqueado:

### Ya preparado en el repo (NO desplegado)

| Cambio | Archivo | Efecto |
|---|---|---|
| Rango RTP 10000-10159 (80 pares) | `docker-stack.yml` + `scripts/gen-rtp-ports.sh` | techo 5 -> **80 llamadas IA** (40 puenteadas) |
| `CALLCENTER_MAX_CONCURRENT` y `CALLCENTER_RING_TIMEOUT_MS` inyectados al servicio api | `docker-stack.yml` | antes NO llegaban: el bulk corria con el default 3 |
| `VOICE_MAX_CONCURRENT_SESSIONS` / `VOICE_CONCURRENCY_STALE_MS` | `docker-stack.yml` | limitador de la app (evita llamadas MUDAS al agotar pares) |
| Default de `VOICE_NOISE_REDUCTION` a `near_field` | `docker-stack.yml` | el default era `far_field`, equivocado para telefonia |

### Descartado: red host para Asterisk

Es la solucion habitual en servidores de media, pero **aqui rompe dos cosas**:
Asterisk alcanza la API por `api:9092` (DNS de la red overlay) y la API alcanza
el AMI por `asterisk:5038`. Con red host se pierde ese DNS y, sobre todo, el
**AMI quedaria expuesto en la IP publica**, que es justo lo que prohiben las
notas de despliegue. Se mantiene overlay + `mode: host` por puerto.

### Bloqueantes EXTERNOS (sin esto, ampliar el servidor no sirve)

1. **Compulan**: canales simultaneos reales del contrato. Si son 10, el techo es 10.
2. **OpenAI**: limite de sesiones Realtime concurrentes de la cuenta.
3. **ElevenLabs**: concurrencia del plan. Es el mas probable de fallar: los planes
   normales admiten ~5-15 peticiones TTS simultaneas. Con 60 llamadas usando voz
   custom hace falta plan superior, o caer a voz nativa de OpenAI.

### Pendiente en el servidor (orden recomendado)

1. **RAM**: hoy 1,4 GB libres de 15,6. Chatwoot ocupa ~4,9 GB en 4 replicas +
   1,5 GB de sidekiq. Bajar a 2 replicas libera ~2,4 GB. **Es otro stack en
   produccion: coordinar antes de tocarlo.**
2. **Escalar `diana_api` a 4-6 replicas**. Node es monohilo y cada sesion mantiene
   un temporizador de 20 ms, conversiones ulaw<->PCM, un WebSocket y **3 ficheros
   WAV**. Una sola replica no llega a 60. El estado compartido (grupos, presencia,
   locks) ya vive en Redis; **lo unico que se degrada es la preconexion a OpenAI**,
   que es un mapa en memoria: si el AudioSocket cae en otra replica, esa llamada
   arranca ~0,5 s mas lenta. Arreglable despues moviendo ese mapa a Redis.
3. **Prueba de carga real** antes de prometer 60: medir CPU, latencia y underruns
   con 10, 20 y 40 simultaneas. Los numeros de CPU/RAM por llamada de este
   documento son ESTIMADOS, no medidos.
4. Revisar pool de Postgres (hoy sin tuning explicito) y rotacion de grabaciones:
   60 llamadas = 180 ficheros WAV abiertos y ~3 MB/s a disco.
