/**
 * The app answers on two WhatsApp numbers ("lines") of the same business account: workouts (`reps`) and the
 * daily to-do list (`todo`). Each has its own chat, so opt-outs, the 24-hour window and chat history are kept
 * per line.
 */
export type Line = 'reps' | 'todo';

/** Meta's phone number ids for each line. `todo` is unset until the second number is added. */
export interface LineNumbers {
  reps: string;
  todo?: string;
}

/**
 * The contacts id for a person on a line. Workouts keep the bare phone number, as before the second line
 * existed, so stored contacts need no migration.
 */
export function contactId(line: Line, phone: string): string {
  return line === 'reps' ? phone : `${line}:${phone}`;
}

/** Which line a webhook came in on. Anything that isn't the to-do number is workouts, as before. */
export function lineOf(numbers: LineNumbers, phoneNumberId: string | undefined): Line {
  return numbers.todo && phoneNumberId === numbers.todo ? 'todo' : 'reps';
}
