import type { FastifyReply, FastifyRequest } from 'fastify';
import { safeEqual } from '../whatsapp/signature';

/** preHandler for routes that need the `x-api-key` header to match API_KEY. */
export function requireApiKey(apiKey: string) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!safeEqual(req.headers['x-api-key'] as string | undefined, apiKey)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  };
}
