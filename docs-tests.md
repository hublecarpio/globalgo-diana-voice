# DIANA - Cobertura de pruebas

La suite actual cubre:

- Reglas de dominio:
  - identidad por fecha de nacimiento;
  - tramos de mora;
  - no llamar;
  - horarios, domingos, feriados e intentos;
  - promesa maxima 48h;
  - voto de confianza y escalamiento.
- Conversacion:
  - estrategia por tramo;
  - derivacion humana en tramos 3 y 4;
  - prompt Retell con flujo de 8 pasos;
  - funciones Retell/WhatsApp/SMS;
  - variantes por avance del credito;
  - restricciones legales y de negocio.
- Infraestructura/adapters:
  - Retell event mapping;
  - idempotency key;
  - enmascarado de DNI/telefono;
  - circuit breaker.
- API:
  - auth/login;
  - importacion de clientes;
  - llamada outbound;
  - bloqueo do_not_call/asked_if_robot;
  - webhook Retell idempotente;
  - validate identity;
  - register promise;
  - do-not-call;
  - send-sms mock;
  - payment link;
  - dashboard summary;
  - CSV export;
  - debug trace;
  - readiness.

Comandos:

```bash
npm test
npm run build
cd dashboard
npm run build
```
