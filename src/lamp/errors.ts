import { scrub } from '../util/scrub';

/** The lamp answered with a non-2xx status. `message` is the firmware's text (JSON `message`/`error` unwrapped), scrubbed. */
export class LampHttpError extends Error {
  readonly body: string;
  constructor(readonly status: number, body: string) {
    const clean = scrub(body);
    super(clean);
    this.name = 'LampHttpError';
    this.body = clean;
  }
}

/** What to tell the user when a save did not fit (the lamp answers 507 when
 *  its storage is full or it holds its most scenes); undefined otherwise. */
export function storageFullMessage(status: number, body: string): string | undefined {
  if (status !== 507) return undefined;
  return body.includes('scene limit')
    ? 'The lamp holds as many scenes as it can. Delete a scene on it, then try again.'
    : "The lamp's storage is full. Delete an effect, scene or image on it, then try again.";
}

/** No (timely) answer: refused, unreachable, reset, or timed out. */
export class LampUnreachable extends Error {
  constructor(message: string) {
    super(scrub(message));
    this.name = 'LampUnreachable';
  }
}
