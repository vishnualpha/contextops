import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Engine } from './engine.js';
import type { IngestBody } from './types.js';
import { eventsFromOtlpLogs, eventsFromOtlpTraces } from './otel.js';
import { setStatus } from './recs.js';
import { markdownReport } from './report.js';
import { filesForRepo, recsForRepo, repoNames, zip } from './bundle.js';

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');
const MAX_BODY = 50 * 1024 * 1024;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const enc = String(req.headers['content-encoding'] ?? '');
      if (!enc.includes('gzip')) return resolve(buf);
      zlib.gunzip(buf, (err, out) => (err ? reject(new HttpError(400, 'bad gzip body')) : resolve(out)));
    });
    req.on('error', reject);
  });
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  const type = String(req.headers['content-type'] ?? '');
  if (type.includes('protobuf')) {
    throw new HttpError(415, 'ContextOps reads OTLP as JSON. Set OTEL_EXPORTER_OTLP_PROTOCOL=http/json (Codex: protocol = "json").');
  }
  const buf = await readBody(req);
  try {
    return JSON.parse(buf.toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'body is not valid JSON');
  }
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function tokenFrom(req: http.IncomingMessage, url: URL): string {
  const auth = String(req.headers.authorization ?? '');
  if (/^bearer /i.test(auth)) return auth.slice(7).trim();
  const header = req.headers['x-contextops-token'];
  if (typeof header === 'string') return header;
  const cookie = String(req.headers.cookie ?? '').match(/(?:^|;\s*)contextops_token=([^;]+)/);
  if (cookie) return decodeURIComponent(cookie[1]);
  return url.searchParams.get('token') ?? '';
}

export function createServer(engine: Engine): http.Server {
  const send = (res: http.ServerResponse, status: number, body: unknown, type = 'application/json', headers: Record<string, string> = {}) => {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', ...headers });
    res.end(data);
  };

  let polishTimer: NodeJS.Timeout | null = null;
  const afterIngest = () => {
    // Analysis runs on its own shortly after traces arrive: nobody has to ask for it.
    if (polishTimer) clearTimeout(polishTimer);
    polishTimer = setTimeout(() => {
      engine.background().catch((err) => console.error('analysis failed:', err));
    }, 2000);
    polishTimer.unref();
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = url.pathname.replace(/\/+$/, '') || '/';
      const method = req.method ?? 'GET';

      if (route === '/healthz') return send(res, 200, { ok: true });
      // The typeface ships with the server, so the dashboard makes no outside requests.
      const font = route.match(/^\/fonts\/([\w-]+\.woff2)$/);
      if (method === 'GET' && font) {
        const file = path.join(PUBLIC, 'fonts', font[1]);
        if (!fs.existsSync(file)) throw new HttpError(404, 'not found');
        res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'public, max-age=31536000, immutable' });
        return res.end(fs.readFileSync(file));
      }

      const need = engine.cfg.token;
      if (need) {
        const got = tokenFrom(req, url);
        if (!got || !same(got, need)) {
          if (method === 'GET' && route === '/') return send(res, 401, 'This ContextOps server needs the team token. Open it as /?token=YOUR_TOKEN once.', 'text/plain');
          return send(res, 401, { error: 'missing or wrong token' });
        }
        // Opening the dashboard with ?token= once stores it in a cookie, so links keep working.
        if (url.searchParams.has('token') && method === 'GET' && route === '/') {
          res.writeHead(302, { location: '/', 'set-cookie': `contextops_token=${encodeURIComponent(need)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` });
          return res.end();
        }
      }

      if (method === 'GET' && route === '/') {
        return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), 'text/html');
      }
      if (method === 'GET' && route === '/api/state') return send(res, 200, engine.refresh());
      if (method === 'GET' && route === '/report.md') return send(res, 200, markdownReport(engine.refresh()), 'text/markdown');

      if (method === 'POST' && route === '/api/ingest') {
        const body = (await readJson(req)) as IngestBody;
        if (!Array.isArray(body?.events)) throw new HttpError(400, 'expected { dev, events: [...] }');
        const added = engine.ingest(String(body.dev ?? ''), body.events, Array.isArray(body.artifacts) ? body.artifacts : []);
        afterIngest();
        return send(res, 200, { added, received: body.events.length });
      }

      if (method === 'POST' && (route === '/v1/logs' || route === '/v1/traces' || route === '/v1/metrics')) {
        const body = await readJson(req);
        const dev = String(req.headers['x-contextops-dev'] ?? '');
        const events = route === '/v1/logs' ? eventsFromOtlpLogs(body, dev) : route === '/v1/traces' ? eventsFromOtlpTraces(body, dev) : [];
        if (events.length) {
          engine.ingest(dev, events);
          afterIngest();
        }
        return send(res, 200, { partialSuccess: {} });
      }

      const recRoute = route.match(/^\/api\/recs\/([a-f0-9]{12})(\/file|\/status)?$/);
      if (recRoute) {
        const rec = engine.rec(recRoute[1]);
        if (!rec) throw new HttpError(404, 'no such recommendation');
        if (method === 'GET' && recRoute[2] === '/file') {
          // Notes for one repo live together in one file, so any note downloads that whole file.
          const notes = rec.artifactPath === 'CLAUDE.md' ? filesForRepo(engine.store.recs(), rec.repo).find((f) => f.path === 'CONTEXTOPS-NOTES.md') : undefined;
          const name = notes ? notes.path : path.basename(rec.artifactPath) || 'contextops.md';
          engine.downloaded([rec.id]);
          return send(res, 200, notes ? notes.content : rec.artifactLlm ?? rec.artifact, 'text/markdown', { 'content-disposition': `attachment; filename="${name}"` });
        }
        if (method === 'POST' && recRoute[2] === '/status') {
          const body = await readJson(req);
          if (!['open', 'applied', 'dismissed'].includes(body?.status)) throw new HttpError(400, 'status must be open, applied or dismissed');
          setStatus(engine.store, rec.id, body.status, String(body.by ?? ''), Date.now());
          engine.markDirty();
          return send(res, 200, { ok: true });
        }
      }

      // Everything a developer should drop into one repo, for `contextops pull`.
      if (method === 'GET' && route === '/api/files') {
        const repo = url.searchParams.get('repo') ?? '';
        engine.refresh();
        const recs = engine.store.recs();
        engine.downloaded(recsForRepo(recs, repo).map((r) => r.id));
        return send(res, 200, { repo, files: filesForRepo(recs, repo) });
      }

      // The same files as a zip: one repo, or every repo in its own folder.
      if (method === 'GET' && route === '/api/bundle.zip') {
        const repo = url.searchParams.get('repo') ?? '';
        engine.refresh();
        const recs = engine.store.recs();
        const files = repo ? filesForRepo(recs, repo) : repoNames(recs).flatMap((r) => filesForRepo(recs, r).map((f) => ({ ...f, path: `${r}/${f.path}` })));
        if (!files.length) throw new HttpError(404, 'no generated files yet');
        const name = `contextops-${(repo || 'all-repos').replace(/[^\w.-]+/g, '-')}.zip`;
        engine.downloaded((repo ? [repo] : repoNames(recs)).flatMap((r) => recsForRepo(recs, r).map((x) => x.id)));
        res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' });
        return res.end(zip(files));
      }

      throw new HttpError(404, 'not found');
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) send(res, status, { error: err instanceof Error ? err.message : 'error' });
      else res.end();
    }
  });
}
