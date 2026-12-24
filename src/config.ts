import { z } from 'zod';

const schema = z
  .object({
    PORT: z.coerce.number().int().positive().default(8080),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    GRAPH_API_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v23.0'),
    WHATSAPP_PHONE_NUMBER_ID: z.string().min(1),
    // The second number, for the daily to-do list (README 1.3). Empty = the to-do line is off.
    WHATSAPP_TODO_PHONE_NUMBER_ID: z
      .string()
      .trim()
      .optional()
      .transform((v) => v || undefined),
    WHATSAPP_ACCESS_TOKEN: z.string().min(1),
    WHATSAPP_APP_SECRET: z.string().min(1),
    WHATSAPP_VERIFY_TOKEN: z.string().min(1),
    API_KEY: z.string().min(16, 'API_KEY must be at least 16 characters'),

    STORE_DRIVER: z.enum(['memory', 'cosmos']).default('memory'),
    COSMOS_ENDPOINT: z.string().url().optional(),
    COSMOS_DATABASE: z.string().default('whatsapp'),

    // Azure OpenAI writes the weekly workout plans. Empty = plans are written by hand.
    // e.g. https://oai-xxxx.openai.azure.com/ ; the app signs in with its Azure identity (no key).
    AZURE_OPENAI_ENDPOINT: z.string().trim().optional(),
    // Deployment that writes the weekly plan.
    PLANNER_MODEL: z.string().trim().default('gpt-5.5'),
    // Deployment that reads each free-text chat message and picks the feature it's for (src/chat/router.ts).
    // Empty = PLANNER_MODEL. Point it at a cheaper deployment to make routing cheaper.
    ROUTER_MODEL: z.string().trim().optional(),

    // The morning card template, as named and approved in WhatsApp Manager (README 1.1).
    MORNING_CARD_TEMPLATE: z.string().trim().min(1).default('workout_card_v2'),
    // Whether that template has the Show me how URL button first (workout_card_v2 does, workout_card doesn't).
    CARD_LINK_BUTTON: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    // Templates for messages the app starts outside the 24-hour window (README 1.2). Inside it, plain text is sent.
    PARTNER_UPDATE_TEMPLATE: z.string().trim().min(1).default('partner_update'),
    EVENING_REMINDER_TEMPLATE: z.string().trim().min(1).default('evening_reminder'),
    WEEKLY_SUMMARY_TEMPLATE: z.string().trim().min(1).default('weekly_summary_v2'),
    // Whether that template has the "See your record" link button (weekly_summary_v2 does, weekly_summary doesn't).
    // Set it to false only together with WEEKLY_SUMMARY_TEMPLATE=weekly_summary: otherwise Meta refuses the template.
    SUMMARY_LINK_BUTTON: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    // Weekly goals' morning focus, evening check-in and (planner-only people) Sunday summary as templates (README 1.2),
    // so they reach people who haven't written in the last 24 hours. Which ones are approved in WhatsApp Manager:
    // false (default, none), true (all three) or a comma list of focus, checkin, summary. One not listed goes out as text,
    // and only inside the 24-hour window.
    GOALS_TEMPLATES: z
      .string()
      .trim()
      .toLowerCase()
      .default('false')
      .transform((v, ctx) => parseGoalTemplates(v, ctx)),
    GOALS_FOCUS_TEMPLATE: z.string().trim().min(1).default('goals_focus'),
    GOALS_CHECKIN_TEMPLATE: z.string().trim().min(1).default('goals_checkin'),
    GOALS_SUMMARY_TEMPLATE: z.string().trim().min(1).default('goals_summary'),
    // The language the templates were approved in: "en" is English, "en_US" is English (US).
    TEMPLATE_LANGUAGE: z.string().trim().min(1).default('en'),

    APPLICATIONINSIGHTS_CONNECTION_STRING: z.string().optional(),

    // The app's own address, for links it sends in chat (the track-record page). Usually left empty: in Azure it
    // comes from CONTAINER_APP_NAME and CONTAINER_APP_ENV_DNS_SUFFIX, which Container Apps sets on every app.
    PUBLIC_URL: z.string().trim().url().optional().or(z.literal('').transform(() => undefined)),
    CONTAINER_APP_NAME: z.string().trim().optional(),
    CONTAINER_APP_ENV_DNS_SUFFIX: z.string().trim().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.STORE_DRIVER === 'cosmos' && !c.COSMOS_ENDPOINT) {
      ctx.addIssue({ code: 'custom', path: ['COSMOS_ENDPOINT'], message: 'required when STORE_DRIVER=cosmos' });
    }
  });


const GOAL_TEMPLATE_KINDS = ['focus', 'checkin', 'summary'] as const;
export type GoalTemplateKind = (typeof GOAL_TEMPLATE_KINDS)[number];

/** GOALS_TEMPLATES: "false", "true" or a comma list such as "focus,checkin". */
export function parseGoalTemplates(value: string, ctx?: z.RefinementCtx): GoalTemplateKind[] {
  if (value === '' || value === 'false') return [];
  if (value === 'true') return [...GOAL_TEMPLATE_KINDS];
  const kinds = value.split(',').map((w) => w.trim()).filter(Boolean);
  const bad = kinds.filter((w) => !(GOAL_TEMPLATE_KINDS as readonly string[]).includes(w));
  if (bad.length) {
    const message = `GOALS_TEMPLATES: unknown ${bad.join(', ')} (use false, true, or a comma list of ${GOAL_TEMPLATE_KINDS.join(', ')})`;
    if (ctx) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      return z.NEVER;
    }
    throw new Error(message);
  }
  return [...new Set(kinds)] as GoalTemplateKind[];
}

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${details}`);
  }
  return result.data;
}

/** The app's public address, without a trailing slash: PUBLIC_URL, else the Container App's, else localhost. */
export function publicUrl(c: Pick<Config, 'PUBLIC_URL' | 'CONTAINER_APP_NAME' | 'CONTAINER_APP_ENV_DNS_SUFFIX' | 'PORT'>): string {
  if (c.PUBLIC_URL) return c.PUBLIC_URL.replace(/\/+$/, '');
  if (c.CONTAINER_APP_NAME && c.CONTAINER_APP_ENV_DNS_SUFFIX) return `https://${c.CONTAINER_APP_NAME}.${c.CONTAINER_APP_ENV_DNS_SUFFIX}`;
  return `http://localhost:${c.PORT}`;
}
