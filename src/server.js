import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, stringify } from './domain.js';
import { createDecider } from './sessions.js';

function reply(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(stringify(body));
}

async function readEvent(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return parse(Buffer.concat(chunks).toString('utf8'));
}

export function buildServer(options) {
  const decide = createDecider(options);
  const server = createServer(async (request, response) => {
    const path = request.url?.split('?')[0];
    if (request.method === 'GET' && path === '/health') return reply(response, 200, { status: 'ok' });
    if (request.method !== 'POST' || path !== '/decide') return reply(response, 404, { error: 'NOT_FOUND' });
    let event;
    try {
      event = await readEvent(request);
    } catch {
      if (!response.destroyed) reply(response, 400, { error: 'MALFORMED_JSON' });
      return;
    }
    try {
      const { status, body } = await decide(event);
      if (!response.destroyed) reply(response, status, body);
    } catch (error) {
      console.error('Unexpected request failure:', error.message);
      if (!response.destroyed) reply(response, 500, { error: 'INTERNAL_ERROR' });
    }
  });
  server.once('close', decide.close);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  const dbPath = process.env.NIGHT_WATCH_DB_PATH || join('data', 'night-watch.sqlite');
  const server = buildServer({ dbPath });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
  server.listen(port, '0.0.0.0', () => console.log('Night Watch listening on port ' + server.address().port));
}
