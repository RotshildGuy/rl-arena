/**
 * The security rules date every claim and every save by the server's clock, and
 * allow a device to be five minutes off. Past that they refuse, which looks
 * like any other refusal - so after one, this asks how far off the clock is.
 */
export class ClockOffError extends Error {
  constructor() {
    super('device clock is off');
    this.name = 'ClockOffError';
  }
}

const SLACK_MS = 5 * 60 * 1000;

/** Whether this device's clock is too far off for the rules, by the date the site's own host answers with. */
export async function clockOff(): Promise<boolean> {
  try {
    const res = await fetch(`/?clock=${Date.now()}`, { method: 'HEAD', cache: 'no-store' });
    const date = Date.parse(res.headers.get('date') ?? '');
    if (!Number.isFinite(date)) return false;
    const age = Number(res.headers.get('age') ?? 0) * 1000 || 0;
    return Math.abs(Date.now() - (date + age)) > SLACK_MS - 15_000;
  } catch {
    return false;
  }
}
