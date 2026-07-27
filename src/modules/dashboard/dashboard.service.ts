import { dashboardSummary as analyticsDashboardSummary } from "../analytics/analytics.service.js";

/**
 * dashboardSummary ahora se sirve desde el modulo de analitica (Fase B0):
 * rollups + cache Redis (degradable a memoria), MANTENIENDO EXACTO el shape de
 * respuesta que consumen los clientes del dashboard. Se conserva este export para
 * no tocar las rutas de app.ts.
 */
export async function dashboardSummary() {
  return analyticsDashboardSummary();
}
