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

    // Claude on Microsoft Foundry writes the weekly workout plans. Empty resource = plans are written by hand.
    ANTHROPIC_FOUNDRY_RESOURCE: z.string().trim().optional(),
    // Optional: without a key the app signs in to Foundry with its Azure identity (managed identity in Azure, `az login` locally).
    ANTHROPIC_FOUNDRY_API_KEY: z.string().trim().optional(),
    CLAUDE_MODEL: z.string().trim().default('claude-opus-5-5'),
    // Optional second deployment, tried if CLAUDE_MODEL declines a request.
    CLAUDE_FALLBACK_MODEL: z.string().trim().optional(),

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
