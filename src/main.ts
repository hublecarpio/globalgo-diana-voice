import { buildApp } from "./app.js";
import { env } from "./config/env.js";
import { startAudioSocketServer } from "./modules/asterisk/audiosocket.server.js";
import { startMockAmiServer } from "./modules/asterisk/ami.mock-server.js";
import { startAmiEventListener } from "./modules/asterisk/ami-events.js";
import { startOutboundRetryWorker } from "./modules/voice/voice-orchestrator.service.js";
import { startAnalyticsRollupWorker } from "./modules/analytics/analytics.rollup.worker.js";
import { startOutboxDrainer } from "./modules/outbox/deferred-handlers.js";

const app = await buildApp();
await app.listen({ port: env.PORT, host: env.HOST });
await startMockAmiServer();
await startAudioSocketServer();
startOutboundRetryWorker();
// Fase B0: worker de rollup incremental (gateado por ANALYTICS_ROLLUP_ENABLED; no en tests).
startAnalyticsRollupWorker();
// Listener AMI de auditoria de ciclo de vida (solo con Asterisk real; no en mock).
startAmiEventListener();
// Fase 2B-3: drainer del outbox (gateado por OUTBOX_DRAINER_ENABLED; OFF por defecto).
void startOutboxDrainer();
