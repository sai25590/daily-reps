import { DAY_CLOSES, formatMoney, payee } from '../checkin/model';
import { CHECKIN_TIME, FOCUS_UNTIL } from '../goals/service';
import { DAYS, type Day, type Member, type Pact } from '../pact/model';
import { REMINDER_TIME, SUMMARY_TIME } from '../routine/service';

/**
 * What "help" says. Daily Reps does two things, the workout pact and the weekly planner, and help shows each
 * person the ones they use: a pact member gets both, someone on the planner only (src/planner) gets the planner.
 * The short help leads to two longer ones: "help pact" (the deal and the commands) and "help planner".
 */

export type HelpTopic = 'main' | 'pact' | 'planner';

const clean = (text: string) => text.trim().toLowerCase().replace(/[.!?]+$/, '').trim();

/** Which help a message asks for, or undefined when it isn't asking for help. Not "start": that's START (opt back in). */
export function helpTopic(text: string): HelpTopic | undefined {
  if (text.trim() === '?') return 'main';
  const t = clean(text);
  if (/^(help|\?|menu|commands|hi|hii|hello|hey|hola|namaste|what can you do|how does this work|get started)$/.test(t)) return 'main';
  if (/^(help (pact|workouts?|the pact)|rules|pact rules|how does the pact work)$/.test(t)) return 'pact';
  if (/^(help (planner|goals?|plan|weekly planner)|how does the planner work)$/.test(t)) return 'planner';
  return undefined;
}

/** What the person has going on right now, for the first lines of help. */
export interface HelpState {
  /** "Thursday, a workout day: not done yet". Pact members only. */
  today?: string;
  /** "This week: 2 of 5 goals finished" or "No goals for this week yet". */
  goals: string;
}

const WEEKDAY: Record<Day, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
const STOP = 'Send STOP to pause all messages from this number, START to resume.';

/** The short help: both products for a pact member, the planner alone for a planner person (`pact` unset). */
export function mainHelp(member: Member, state: HelpState, pact?: Pact): string {
  if (!pact) {
    return [
      `👋 Hi ${member.name}, this is your *weekly planner*. Text me in your own words.`,
      '',
      plannerLines(member, state, true),
      '',
      'More, with examples: send *help planner*',
      '',
      STOP,
    ].join('\n');
  }
  return [
    `👋 Hi ${member.name}. Daily Reps helps you with two things. Text me in your own words.`,
    '',
    `🏋️ *Your workout pact* (${pact.name})`,
    '- Each morning you get the day\'s workout. Tap *Done* when you finish, or send "done".',
    '- Can\'t make it? *Swap* moves it to a later free day; *Excuse* if you\'re sick or travelling.',
    ...(state.today ? [`- Today: ${state.today}.`] : []),
    'More: send *help pact*',
    '',
    plannerLines(member, state, false),
    'More: send *help planner*',
    '',
    'Ask me anything, like "how did my week go?". ' + STOP,
  ].join('\n');
}

function plannerLines(member: Member, state: HelpState, only: boolean): string {
  return [
    '🎯 *Your weekly planner*' + (only ? '' : ' (private: your partners never see it)'),
    '- Send *plan my week* to set goals with me: habits, to-dos, time to put in.',
    '- Then tell me what you did, like "did 4 puzzles, studied 1h". Send *goals* to see where you stand, with a link to a page where you can change anything.',
    '- Send *my resolutions* to set your New Year resolutions: I\'ll plan your weeks toward them.',
    ...(only ? [`- Each morning a focus for the day (from ${member.morningCard}), at ${CHECKIN_TIME} what's still open, on Sunday how the week went.`] : []),
    `- ${state.goals}.`,
  ].join('\n');
}

/** "help pact": the deal for this member's pact, from its data, and every command. */
export function pactHelp(pact: Pact, member: Member, today: string): string {
  const by = (pred: (d: Day) => boolean) => DAYS.filter(pred).map((d) => WEEKDAY[d]);
  const kinds = (['workout', 'light', 'challenge'] as const)
    .map((k) => ({ k, days: by((d) => pact.week[d].slot === k) }))
    .filter((x) => x.days.length)
    .map((x) => `${x.days.join(', ')} (${x.k})`);
  const optional = by((d) => pact.week[d].slot === 'optional');
  const to = payee(pact, member);
  const owes = `${formatMoney(member.stake.amount, member.stake.currency)} to ${to.charity.name}${to.id === member.id ? '' : ` (picked by ${to.name})`}`;
  const start = !pact.startsOn ? 'It hasn\'t started yet: nothing counts until it has a start date.' : pact.startsOn > today ? `It starts on ${pact.startsOn}.` : '';
  return [
    `🏋️ *How ${pact.name} works*`,
    ...(start ? [start] : []),
    '',
    '*Your week*',
    `- Required: ${kinds.join(', ') || 'none'}.`,
    ...(optional.length ? [`- Optional: ${optional.join(', ')}. They never cost anything; a workout there is a bonus.`] : []),
    `- About ${pact.training.minutes} minutes a day. Your workout comes at ${member.morningCard}, your time.`,
    '',
    '*Checking in*',
    '- Tap *Done* on the card, or send "done". Walked 10,000 steps instead? Send "steps": it counts as done.',
    '- *Swap* moves today\'s workout to the next free optional day this week.',
    '- *Excuse*: sick or travelling. Nothing owed; your partners see it.',
    `- A day stays open until ${DAY_CLOSES} the next morning.`,
    '',
    '*If you miss a required day*',
    `- You owe ${owes}. Donate, then send "paid". The app never handles money.`,
    '',
    '*Also*',
    '- Challenge day: send your result, like "score 142" or "score plank 1:35".',
    '- "cheer" cheers your partners on; "stats" sends your track record; "usage" shows what your AI replies cost this month.',
    `- At ${REMINDER_TIME} a reminder if a required day isn't checked in yet; on Sunday at ${SUMMARY_TIME} the week's summary.`,
  ].join('\n');
}

/** "help planner": how planning, logging and checking work, the kinds of goal, and when messages come. */
export function plannerHelp(member: Member, inPact: boolean): string {
  return [
    '🎯 *How the weekly planner works*',
    '',
    '*1. Plan.* Send "plan my week" and tell me your goals in your own words, like "10 chess puzzles, study 3 hours, call my parents every other day, finish the project by Thu, sleep well, stay calm". I ask what I need, then lay the week out by day. Reply "ok" to save it. Monday to Saturday plans the rest of this week; Sunday plans next week.',
    '',
    '*2. Log.* Tell me what you did, any time: "did 4 puzzles", "studied 1.5h", "slept well", "calm 4". Change things any day: "add task: send slides by Fri", "move tennis to Sunday".',
    '',
    '*3. Check.* "goals" shows where you stand, with a link to your goals page: change goals or the plan, fix a log, look at past weeks. "usage" shows what your AI replies cost this month.',
    '',
    '*4. Resolutions.* Send "my resolutions" to set the year\'s (from December 15, next year\'s), like "read 24 books, run a half marathon, sleep well". "plan my week" then suggests goals that move them forward, logging those goals counts toward the year, and on the 1st of each month I tell you how they\'re going. "change resolutions" changes them.',
    '',
    `*Kinds of goal:* a number (10 puzzles), time (3 hours), days (call parents every other day), daily yes or no (good sleep), a task (finish the project by Thu), a feeling 1–5 (stay calm)${inPact ? ', and your workouts, counted from the pact' : ''}.`,
    '',
    `*When I message you:* a focus for the day from ${member.morningCard} until ${FOCUS_UNTIL}, what's still open at ${CHECKIN_TIME}, and on Sunday ${inPact ? 'your goals in the weekly summary' : `at ${SUMMARY_TIME} how your week went`}.`,
    '',
    inPact ? 'Your goals are private: your partners never see them.' : 'Your goals are private.',
  ].join('\n');
}
