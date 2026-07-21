import { prisma } from "../../config/database.js";

type CountByResult = { callResult: string | null; _count: number };
type CountByIntent = { detectedIntent: string | null; _count: number };
type CountByProfile = { detectedProfile: string | null; _count: number };
type CountByStage = { delinquencyStage: number; _count: number };
type CountByPromiseStatus = { status: string; _count: number };

export async function dashboardSummary() {
  const [totalCalls, answeredCalls, validatedCalls, avgDuration, livePayments, promiseTotal, promisedAmount, proofRequested, paymentClaims, escalations, doNotCall, askedRobot, hostiles, earlyHangups, midHangups, lateHangups, auditedCalls, qualityAvg, whatsapp, outboxRetries, errors] = await Promise.all([
    prisma.call.count(),
    prisma.call.count({ where: { status: { notIn: ["NO_ANSWER", "BUSY", "VOICEMAIL", "CANCELLED"] } } }),
    prisma.call.count({ where: { identityValidationStatus: "VALIDATED" } }),
    prisma.call.aggregate({ _avg: { durationSeconds: true } }),
    prisma.call.aggregate({ where: { livePaymentDone: true }, _sum: { livePaymentAmount: true }, _count: true }),
    prisma.paymentPromise.count(),
    prisma.paymentPromise.aggregate({ _sum: { amount: true } }),
    prisma.call.count({ where: { proofRequested: true } }),
    prisma.paymentClaim.count(),
    prisma.humanEscalation.count(),
    prisma.call.count({ where: { doNotCallRequested: true } }),
    prisma.call.count({ where: { askedIfRobot: true } }),
    prisma.call.count({ where: { detectedProfile: "HOSTIL" } }),
    prisma.call.count({ where: { durationSeconds: { gt: 0, lt: 10 } } }),
    prisma.call.count({ where: { durationSeconds: { gte: 10, lte: 60 } } }),
    prisma.call.count({ where: { durationSeconds: { gt: 60 } } }),
    prisma.qualityReview.count(),
    prisma.qualityReview.aggregate({ _avg: { score: true } }),
    prisma.whatsappMessage.count(),
    prisma.outboxEvent.aggregate({ _sum: { retries: true } }),
    prisma.systemLog.count({ where: { level: { in: ["error", "fatal"] } } })
  ]);
  const [promises, byResult, byIntent, byProfile, byStage, callsForHour] = await Promise.all([
    prisma.paymentPromise.groupBy({ by: ["status"], _count: true }),
    prisma.call.groupBy({ by: ["callResult"], _count: true }),
    prisma.call.groupBy({ by: ["detectedIntent"], _count: true }),
    prisma.call.groupBy({ by: ["detectedProfile"], _count: true }),
    prisma.customer.groupBy({ by: ["delinquencyStage"], _count: true }),
    prisma.call.findMany({ where: { startedAt: { not: null } }, select: { startedAt: true }, take: 1000 })
  ]);
  const byResultCounts = byResult as CountByResult[];
  const promiseCounts = promises as CountByPromiseStatus[];
  const byHour = Array.from(
    callsForHour.reduce((map: Map<number, number>, call: { startedAt: Date | null }) => {
      const hour = call.startedAt?.getHours() ?? 0;
      map.set(hour, (map.get(hour) ?? 0) + 1);
      return map;
    }, new Map<number, number>())
  ).map(([hour, count]: [number, number]) => ({ hour, _count: count }));

  const impact = {
    botVsManualBaseline: "PENDING_BASELINE",
    timeFromCallToPayment: "PENDING_PAYMENT_INTEGRATION",
    customersRecoveredFromDelinquency: "PENDING_CORE_SYNC"
  };

  return {
    operations: {
      totalCalls,
      answeredCalls,
      noAnswerCalls: byResultCounts.find((item) => item.callResult === "NO_ANSWER")?._count ?? 0,
      voicemailCalls: byResultCounts.find((item) => item.callResult === "VOICEMAIL")?._count ?? 0,
      wrongNumberCalls: byResultCounts.find((item) => item.callResult === "WRONG_NUMBER")?._count ?? 0,
      effectiveContact: validatedCalls,
      identityValidated: validatedCalls,
      averageDurationSeconds: Math.round(avgDuration._avg.durationSeconds ?? 0),
      byResult: byResultCounts,
      byIntent: byIntent as CountByIntent[],
      byProfile: byProfile as CountByProfile[],
      byStage: byStage as CountByStage[],
      byHour
    },
    collections: {
      promises: promiseCounts,
      livePayments: livePayments._count,
      recoveredAmount: livePayments._sum.livePaymentAmount ?? 0,
      promisesRegistered: promiseTotal,
      promisedAmount: promisedAmount._sum.amount ?? 0,
      promisesFulfilled: promiseCounts.find((item) => item.status === "CUMPLIDA")?._count ?? 0,
      promisesBroken: promiseCounts.find((item) => item.status === "INCUMPLIDA")?._count ?? 0,
      proofRequested,
      paymentClaims
    },
    quality: {
      escalations,
      doNotCall,
      askedRobot,
      hostiles,
      earlyHangups,
      midHangups,
      lateHangups,
      auditedCalls,
      qualityScore: Number(qualityAvg._avg.score ?? 0)
    },
    technical: { whatsappMessages: whatsapp, errors, outboxRetries: outboxRetries._sum.retries ?? 0, failedWebhooks: errors, failedJobs: 0, deadLetterQueue: 0 },
    impact
  };
}
