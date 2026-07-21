export type DialingPolicyInput = {
  now: Date;
  holidays?: string[];
  doNotCall: boolean;
  askedIfRobot: boolean;
  attemptsToday: number;
  attemptsThisWeek: number;
  maxAttemptsPerDay: number;
  maxAttemptsPerWeek: number;
};

export function canDial(input: DialingPolicyInput): { allowed: boolean; reason?: string } {
  if (input.doNotCall) return { allowed: false, reason: "DO_NOT_CALL" };
  if (input.askedIfRobot) return { allowed: false, reason: "ASKED_IF_ROBOT_HUMAN_ONLY" };
  if (input.now.getDay() === 0) return { allowed: false, reason: "SUNDAY" };

  const yyyyMmDd = input.now.toISOString().slice(0, 10);
  if (input.holidays?.includes(yyyyMmDd)) return { allowed: false, reason: "HOLIDAY" };

  const hour = input.now.getHours();
  if (hour < 8) return { allowed: false, reason: "BEFORE_ALLOWED_TIME" };
  if (hour >= 21) return { allowed: false, reason: "AFTER_ALLOWED_TIME" };
  if (input.attemptsToday >= input.maxAttemptsPerDay) return { allowed: false, reason: "MAX_ATTEMPTS_DAY" };
  if (input.attemptsThisWeek >= input.maxAttemptsPerWeek) return { allowed: false, reason: "MAX_ATTEMPTS_WEEK" };

  return { allowed: true };
}
