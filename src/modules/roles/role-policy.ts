import { UserRole } from "../../shared/domain/enums.js";

export const permissions = {
  dashboardRead: "dashboard:read",
  customersRead: "customers:read",
  customersWrite: "customers:write",
  campaignsManage: "campaigns:manage",
  callsStart: "calls:start",
  callsRead: "calls:read",
  promisesManage: "promises:manage",
  escalationsManage: "escalations:manage",
  qaReview: "qa:review",
  debugRead: "debug:read",
  settingsManage: "settings:manage",
  voiceOperate: "voice:operate",
  voiceConfigure: "voice:configure",
  rolesRead: "roles:read",
  operatorsManage: "operators:manage",
  usersManage: "users:manage",
  auditRead: "audit:read"
} as const;

export type Permission = (typeof permissions)[keyof typeof permissions];

const descriptions: Record<Permission, string> = {
  [permissions.dashboardRead]: "Ver KPIs, panel operativo y resumen ejecutivo.",
  [permissions.customersRead]: "Consultar clientes, deudas, estados y timeline.",
  [permissions.customersWrite]: "Importar o modificar datos de clientes.",
  [permissions.campaignsManage]: "Crear, activar, pausar y detener campanas.",
  [permissions.callsStart]: "Iniciar llamadas salientes o escenarios de prueba.",
  [permissions.callsRead]: "Consultar llamadas, transcripciones, eventos y trazas.",
  [permissions.promisesManage]: "Registrar y actualizar promesas de pago.",
  [permissions.escalationsManage]: "Crear, asignar y cerrar derivaciones humanas.",
  [permissions.qaReview]: "Auditar calidad, legalidad e identidad.",
  [permissions.debugRead]: "Ver logs, outbox, eventos y trazas tecnicas.",
  [permissions.settingsManage]: "Administrar feriados, canales y reglas operativas.",
  [permissions.voiceOperate]: "Operar sesiones de voz, AudioSocket y simulador DIANA.",
  [permissions.voiceConfigure]: "Configurar Asterisk, proveedores STT/LLM/TTS y secretos.",
  [permissions.rolesRead]: "Consultar matriz de roles y permisos.",
  [permissions.operatorsManage]: "Crear, activar y administrar operadores del call center.",
  [permissions.usersManage]: "Crear y administrar usuarios del sistema (cualquier rol).",
  [permissions.auditRead]: "Consultar el registro de auditoria (quien hizo que)."
};

export const rolePermissionMatrix: Record<UserRole, Permission[]> = {
  [UserRole.ADMIN]: Object.values(permissions),
  [UserRole.SUPERVISOR]: [
    permissions.dashboardRead,
    permissions.customersRead,
    permissions.campaignsManage,
    permissions.callsStart,
    permissions.callsRead,
    permissions.promisesManage,
    permissions.escalationsManage,
    permissions.qaReview,
    permissions.debugRead,
    permissions.voiceOperate,
    permissions.rolesRead,
    permissions.auditRead
  ],
  [UserRole.COBRANZA]: [
    permissions.dashboardRead,
    permissions.customersRead,
    permissions.callsStart,
    permissions.callsRead,
    permissions.promisesManage,
    permissions.escalationsManage,
    permissions.voiceOperate
  ],
  [UserRole.QA]: [
    permissions.dashboardRead,
    permissions.customersRead,
    permissions.callsRead,
    permissions.qaReview,
    permissions.debugRead,
    permissions.rolesRead
  ],
  [UserRole.SOLO_LECTURA]: [
    permissions.dashboardRead,
    permissions.customersRead,
    permissions.callsRead,
    permissions.rolesRead
  ],
  // Operador de call center: atiende llamadas de la cola. Ve el panel y su propio
  // estado; gestiona su presencia (login/pausa). No administra nada mas.
  [UserRole.OPERADOR]: [
    permissions.dashboardRead,
    permissions.callsRead,
    permissions.voiceOperate
  ]
};

export function listRolePermissions() {
  return Object.entries(rolePermissionMatrix).flatMap(([role, rolePermissions]) =>
    rolePermissions.map((permission) => ({
      role,
      permission,
      description: descriptions[permission]
    }))
  );
}

export function can(role: UserRole, permission: Permission) {
  return rolePermissionMatrix[role].includes(permission);
}
