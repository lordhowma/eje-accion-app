import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL_ALLOWLIST = new Set(['gemini-3.8-flash']);
const ALLOWED_BODY_KEYS = new Set(['contents', 'systemInstruction', 'generationConfig', 'tools']);
const WINDOW_MS = 60_000;
const MAX_REQUESTS = 30;
const MAX_BODY = 12 * 1024 * 1024;
const requests = new Map();

function send(res, status, data, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(self), microphone=(self)'
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
}

function pruneRateMap(now) {
  for (const [ip, entry] of requests) {
    if (now - entry.start > WINDOW_MS) requests.delete(ip);
  }
}

function rateAllowed(ip) {
  const now = Date.now();
  if (requests.size > 500) pruneRateMap(now);
  const entry = requests.get(ip) || { start: now, count: 0 };
  if (now - entry.start > WINDOW_MS) {
    entry.start = now;
    entry.count = 0;
  }
  entry.count++;
  requests.set(ip, entry);
  return entry.count <= MAX_REQUESTS;
}

async function readJson(req) {
  let raw = '';
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) {
      const err = new Error('BODY_TOO_LARGE');
      err.code = 'BODY_TOO_LARGE';
      throw err;
    }
    raw += chunk.toString('utf8');
  }
  return JSON.parse(raw || '{}');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/api/health') {
    send(res, 200, { ok: true, apiKeyConfigured: Boolean(API_KEY), models: Array.from(MODEL_ALLOWLIST) });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/gemini') {
    if (!API_KEY) {
      send(res, 503, { error: { message: 'Falta configurar GEMINI_API_KEY en el servidor.' } });
      return;
    }
    if (!rateAllowed(req.socket.remoteAddress || 'unknown')) {
      send(res, 429, { error: { message: 'Demasiadas solicitudes. Esperá un minuto e intentá de nuevo.' } });
      return;
    }

    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      const status = err.code === 'BODY_TOO_LARGE' ? 413 : 400;
      send(res, status, {
        error: {
          message: status === 413
            ? 'La solicitud supera el tamaño permitido.'
            : 'JSON inválido en la solicitud.'
        }
      });
      return;
    }

    const model = String(body.model || 'gemini-3.8-flash').trim();
    if (!MODEL_ALLOWLIST.has(model)) {
      send(res, 400, { error: { message: 'Modelo no permitido por el servidor.' } });
      return;
    }
    if (!Array.isArray(body.contents) || body.contents.length === 0 || body.contents.length > 20) {
      send(res, 400, { error: { message: 'Historial inválido o demasiado largo.' } });
      return;
    }

    const sanitizedBody = {};
    for (const key of ALLOWED_BODY_KEYS) {
      if (body[key] !== undefined) sanitizedBody[key] = body[key];
    }

    try {
      const upstream = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': API_KEY
          },
          body: JSON.stringify(sanitizedBody),
          signal: AbortSignal.timeout(60_000)
        }
      );
      const payload = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      });
      res.end(payload);
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        send(res, 504, { error: { message: 'La respuesta de Gemini tardó demasiado.' } });
      } else {
        send(res, 502, { error: { message: 'No se pudo conectar con la API de Gemini.' } });
      }
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, { error: { message: 'Método no permitido.' } });
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    send(res, 400, { error: { message: 'Ruta inválida.' } });
    return;
  }

  if (pathname !== '/' && pathname !== '/index.html') {
    send(res, 404, { error: { message: 'No encontrado.' } });
    return;
  }

  const file = join(ROOT, 'index.html');
  try {
    const data = await readFile(file);
    const type = extname(file) === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(self), microphone=(self)'
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    send(res, 404, { error: { message: 'No encontrado.' } });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Entrenador de Eje y Acción disponible en http://${HOST}:${PORT}`);
  if (!API_KEY) {
    console.log('Aviso: GEMINI_API_KEY no está configurada. Configurala antes de enviar mensajes desde el servidor.');
  }
});
