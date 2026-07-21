# Voz personalizada OpenAI para DIANA

DIANA ya soporta una voz personalizada de OpenAI Realtime mediante `OPENAI_REALTIME_VOICE_ID`. Si esa variable esta vacia, usa la voz built-in definida en `OPENAI_REALTIME_VOICE` (`shimmer` por defecto).

## Grabaciones necesarias

OpenAI pide dos audios de la misma persona, cada uno de 30 segundos o menos:

- Consentimiento: la persona debe leer exactamente esta frase:
  `Soy el propietario de esta voz y doy mi consentimiento para que OpenAI la utilice para crear un modelo de voz sintética.`
- Muestra: voz natural peruana/latina, energia de asesora de cobranza amable, sin eco, sin musica y sin ruido.

Formatos aceptados: `mpeg`, `wav`, `ogg`, `aac`, `flac`, `webm` o `mp4`.

## Crear la voz

Con `OPENAI_API_KEY` configurada:

```powershell
$env:OPENAI_API_KEY="sk-proj-..."
npm run voice:create -- --name diana_peru --consent .\audio\consent.wav --sample .\audio\sample.wav
```

El script devuelve algo como:

```text
Voice created: voice_123abc
Set OPENAI_REALTIME_VOICE_ID=voice_123abc
```

## Activar en produccion

Configurar en el stack/entorno:

```env
OPENAI_REALTIME_VOICE_ID=voice_123abc
```

Luego actualizar el servicio API. Si la variable queda vacia o OpenAI no tiene la feature habilitada, DIANA sigue funcionando con `OPENAI_REALTIME_VOICE=shimmer`.

Fuente oficial: https://developers.openai.com/api/docs/guides/text-to-speech#creating-a-voice
