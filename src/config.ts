import { z } from 'zod';

const schema = z
  .object({
    PORT: z.coerce.number().int().positive().default(8080),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    GRAPH_API_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v23.0'),
    WHATSAPP_PHONE_NUMBER_ID: z.string().min(1),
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

    APPLICATIONINSIGHTS_CONNECTION_STRING: z.string().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.STORE_DRIVER === 'cosmos' && !c.COSMOS_ENDPOINT) {
      ctx.addIssue({ code: 'custom', path: ['COSMOS_ENDPOINT'], message: 'required when STORE_DRIVER=cosmos' });
    }
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${details}`);
  }
  return result.data;
}
