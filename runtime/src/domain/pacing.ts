import { DailyLimitReachedError } from "./errors.ts";

const millisecondsPerDay = 86400000;

export interface PacingPolicy
{
  readonly minimumDelayMs: number;
  readonly maximumDelayMs: number;
  readonly dailyMaximum: number;
  readonly sendRateLimit: number;
  readonly sendRatePeriodMs: number;
  readonly firstDayLimit: number;
  readonly growthFactor: number;
  readonly warmUpDays: number;
  readonly inactivityMs: number;
}
export interface PacingRecord
{
  readonly nextSendAt: number;
  readonly startedAt: number;
  readonly lastActiveAt: number;
  readonly dailyDate: string;
  readonly dailyCount: number;
  readonly recentTimes: readonly number[];
}
interface DailyUse
{
  readonly startedAt: number;
  readonly date: string;
  readonly count: number;
  readonly limit: number;
}
export class AccountPacing
{
  constructor(private readonly record: PacingRecord, private readonly policy: PacingPolicy)
  {}
  /** What the account sent on the UTC day of `now`, and how much that day allows. */
  private use(now: number): DailyUse
  {
    const fresh = now - this.record.lastActiveAt >= this.policy.inactivityMs;
    const startedAt = fresh ? now : this.record.startedAt;
    const day = Math.floor(Math.max(0, now - startedAt) / millisecondsPerDay);
    const limit = day >= this.policy.warmUpDays
      ? this.policy.dailyMaximum
      : Math.min(
        this.policy.dailyMaximum,
        Math.floor(this.policy.firstDayLimit * this.policy.growthFactor ** day),
      );
    const date = new Date(now).toISOString().slice(0, 10);
    return { startedAt, date, count: this.record.dailyDate === date ? this.record.dailyCount : 0, limit };
  }
  /** Refuses a message that does not fit in what is left of the day, so none is sent in part. */
  assertFits(now: number, parts: number): void
  {
    const { count, limit } = this.use(now);
    if (count + parts > limit)
    {
      throw new DailyLimitReachedError(
        new Date((Math.floor(now / millisecondsPerDay) + 1) * millisecondsPerDay),
      );
    }
  }
  /** Counts and spaces one part. A message `alreadyStarted` goes on past the day's limit, so it is not left in part. */
  reserve(now: number, random = Math.random(), alreadyStarted = false): PacingRecord
  {
    if (!alreadyStarted) this.assertFits(now, 1);
    const { startedAt, date, count } = this.use(now);
    let scheduled = Math.max(now, this.record.nextSendAt);
    let recent = this.record.recentTimes.filter(time => time > scheduled - this.policy.sendRatePeriodMs);
    if (recent.length >= this.policy.sendRateLimit)
    {
      scheduled = Math.max(
        scheduled,
        recent[recent.length - this.policy.sendRateLimit]! + this.policy.sendRatePeriodMs,
      );
      recent = recent.filter(time => time > scheduled - this.policy.sendRatePeriodMs);
    }
    return {
      nextSendAt: scheduled + this.policy.minimumDelayMs
        + random * (this.policy.maximumDelayMs - this.policy.minimumDelayMs),
      startedAt,
      lastActiveAt: now,
      dailyDate: date,
      dailyCount: count + 1,
      recentTimes: [...recent, scheduled],
    };
  }
}
