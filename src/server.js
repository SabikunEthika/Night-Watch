'use strict';
// Night Watch: GET /health and POST /decide. No dependencies, Node 20+.

const http = require('http');
const { validateShape, ApiError, MONEY_IN, MONEY_OUT } = require('./validate');
const { Session } = require('./session');
const { Compiler } = require('./compiler');

const compiler = new Compiler();
const sessions = new Map();
const MAX_BODY = 2 * 1024 * 1024;

async function decide(raw) {
  let ev;
  try {
    ev = JSON.parse(raw);
  } catch {
    return { status: 400, body: { error: 'MALFORMED_JSON' } };
  }
  try {
    validateShape(ev);
  } catch (e) {
    if (e instanceof ApiError) return { status: e.status, body: { error: e.code } };
    throw e;
  }

  let s = sessions.get(ev.session_id);
  if (!s && ev.type === 'SESSION_START') {
    s = new Session(ev, compiler);
    sessions.set(ev.session_id, s);
  }
  if (!s) return { status: 400, body: { error: 'UNKNOWN_SESSION' } };

  if (MONEY_IN.has(ev.type) || MONEY_OUT.has(ev.type)) {
    if (!s.accounts.has(ev.account_id)) return { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } };
    if (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' && !s.accounts.has(ev.counterparty.account_id)) {
      return { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } };
    }
  }
  return s.submit(ev);
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];

  if ((req.method === 'GET' || req.method === 'HEAD') && (path === '/health' || path === '/')) {
    return send(res, 200, { status: 'ok' });
  }

  if (req.method === 'POST' && path === '/decide') {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on('end', async () => {
      try {
        const out = await decide(Buffer.concat(chunks).toString('utf8'));
        send(res, out.status, out.body);
      } catch (e) {
        console.error('[decide] unexpected', e);
        send(res, 500, { error: 'INTERNAL' });
      }
    });
    req.on('error', () => send(res, 400, { error: 'MALFORMED_JSON' }));
    return;
  }

  send(res, 404, { error: 'NOT_FOUND' });
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

// forget finished or idle nights after a few hours (memory)
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.lastActivity > 3 * 3600 * 1000) sessions.delete(id);
  }
}, 10 * 60 * 1000).unref();

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  server.listen(port, '0.0.0.0', () => console.log(`Night Watch listening on port ${port}`));
}

module.exports = { server, compiler, sessions, decide };