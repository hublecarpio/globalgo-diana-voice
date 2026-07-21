import { describe, expect, it } from "vitest";
import { delinquencyStageFor, normalizeExternalPortfolio } from "../../src/modules/portfolio/external-portfolio.service.js";

describe("external n8n portfolio", () => {
  it("normalizes debt, contact phones and collection stage", () => {
    const result = normalizeExternalPortfolio([{
      success: true,
      count: 1,
      filters: { min: 8, max: 100 },
      generated_at: "2026-07-20T13:17:13.898Z",
      data: [{
        code: "F5OQ9RZN",
        subscription_id: "348506",
        subscription_email: "cliente@example.com",
        subscription_phone: "908653717",
        main_phone: "908653717",
        phone_2: "999111222",
        phone_3: null,
        phone_4: null,
        mora_count: "24",
        total_debt: "3881.279999999999",
        max_payment_date: "2026-03-25"
      }]
    }]);

    expect(result.sourceCount).toBe(1);
    expect(result.rows[0]).toEqual({
      id: "348506",
      code: "F5OQ9RZN",
      subscriptionId: "348506",
      email: "cliente@example.com",
      phonePrimary: "908653717",
      phones: ["908653717", "999111222"],
      overdueInstallments: 24,
      totalDebt: 3881.28,
      maxPaymentDate: "2026-03-25",
      delinquencyStage: 2
    });
  });

  it.each([
    [8, 1],
    [12, 1],
    [13, 2],
    [24, 2],
    [25, 3],
    [39, 3],
    [40, 4],
    [100, 4]
  ])("maps %s overdue installments to stage %s", (installments, stage) => {
    expect(delinquencyStageFor(installments)).toBe(stage);
  });

  it("rejects an unexpected webhook contract", () => {
    expect(() => normalizeExternalPortfolio([{ success: true, data: [{ code: "missing-fields" }] }])).toThrow();
  });
});
