/**
 * What a member said about one of their days: from a morning card button (Done / Swap / Excuse) or by
 * texting the word. One record per member and day; a later answer for the same day replaces it.
 */
export type CheckInStatus = 'done' | 'swapped' | 'excused';

export interface CheckIn {
  /** `${pactId}.${memberId}.${date}` */
  id: string;
  pactId: string;
  memberId: string;
  /** The member's local day it's about, YYYY-MM-DD. */
  date: string;
  /** The Monday of that day's week, for listing a week at once. */
  weekStart: string;
  status: CheckInStatus;
  /** For a swap: the later optional day this week that the workout moved to. That day becomes required. */
  swappedTo?: string;
  /** When it was recorded (ISO). */
  at: string;
  via: 'button' | 'text';
  /** The incoming message that set it: a redelivered message is recognised and answered the same way. */
  messageId: string;
}

export const checkInId = (pactId: string, memberId: string, date: string) => `${pactId}.${memberId}.${date}`;
