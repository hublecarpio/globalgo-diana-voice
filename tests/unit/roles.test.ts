import { describe, expect, it } from "vitest";
import { can, permissions, rolePermissionMatrix } from "../../src/modules/roles/role-policy.js";
import { UserRole } from "../../src/shared/domain/enums.js";

describe("role policy", () => {
  it("keeps voice and configuration permissions scoped by role", () => {
    expect(can(UserRole.ADMIN, permissions.voiceConfigure)).toBe(true);
    expect(can(UserRole.SUPERVISOR, permissions.voiceOperate)).toBe(true);
    expect(can(UserRole.COBRANZA, permissions.voiceOperate)).toBe(true);
    expect(can(UserRole.SOLO_LECTURA, permissions.voiceOperate)).toBe(false);
    expect(can(UserRole.SOLO_LECTURA, permissions.voiceConfigure)).toBe(false);
  });

  it("gives ADMIN the complete permission catalog", () => {
    expect(rolePermissionMatrix[UserRole.ADMIN]).toEqual(expect.arrayContaining(Object.values(permissions)));
  });
});
