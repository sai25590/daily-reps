import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

// web/icons sits at the project root, next to src/ and dist/ (the Dockerfile copies web/).
const ICON_DIR = join(__dirname, '..', '..', 'web', 'icons');

// Only these files are served: a fixed list, so a request can never reach anything else on disk.
const ICONS: Record<string, string> = {
  'icon.svg': 'image/svg+xml',
  'favicon.ico': 'image/x-icon',
  'apple-touch-icon.png': 'image/png',
  'app-icon-1024.png': 'image/png',
};

export function registerIconRoutes(app: FastifyInstance) {
  const cache = new Map<string, Buffer>();
  const send = (file: string) => {
    let body = cache.get(file);
    if (!body) cache.set(file, (body = readFileSync(join(ICON_DIR, file))));
    return body;
  };

  app.get<{ Params: { file: string } }>('/icons/:file', { logLevel: 'silent' }, async (req, reply) => {
    const type = Object.hasOwn(ICONS, req.params.file) ? ICONS[req.params.file] : undefined;
    if (!type) return reply.code(404).send({ error: 'not found' });
    return reply
      .type(type)
      .header('Cache-Control', 'public, max-age=86400')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'")
      .send(send(req.params.file));
  });

  // Browsers ask for /favicon.ico on their own, whatever the page links.
  app.get('/favicon.ico', { logLevel: 'silent' }, async (_req, reply) =>
    reply.type('image/x-icon').header('Cache-Control', 'public, max-age=86400').send(send('favicon.ico')),
  );
}
