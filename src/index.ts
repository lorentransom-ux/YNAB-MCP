import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { createMcpServer } from './server.js';
import { oauthProvider, handleApproval, approvalsEnabled } from './oauth.js';
import { initScheduler } from './scheduler.js';
import { initAlerts } from './alerts.js';
import { initConfigStore, seedConfigFromEnv } from './config.js';
import { handleInboundTelegram } from './telegram-chat.js';
import { getTelegramHealth, isTelegramConfigured, registerTelegramWebhook } from './telegram.js';
import { resolveLlmConfig } from './assistant.js';

const PORT = parseInt(process.env.PORT ?? '3000', 10);
const SERVER_URL = process.env.SERVER_URL ?? `http://localhost:${PORT}`;

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// OAuth 2.0 endpoints (/.well-known/oauth-authorization-server, /authorize, /token, /register)
app.use(
  mcpAuthRouter({
    provider: oauthProvider,
    issuerUrl: new URL(SERVER_URL),
    resourceName: 'YNAB MCP Server',
  })
);

// Approval page form handler
app.post('/oauth/approve', (req, res) => {
  const { nonce, action, passphrase } = req.body as { nonce?: string; action?: string | string[]; passphrase?: string };
  // The Deny button submits its own action=deny alongside the form's hidden
  // action=approve, so a repeated field means Deny was clicked.
  const chosen = Array.isArray(action) ? (action.includes('deny') ? 'deny' : action[0]) : action;
  if (!nonce || (chosen !== 'approve' && chosen !== 'deny')) {
    res.status(400).send('Invalid request');
    return;
  }
  const result = handleApproval(nonce, chosen, passphrase);
  if (result.kind === 'redirect') {
    res.redirect(result.url);
  } else if (result.kind === 'page') {
    res.status(result.status).type('html').send(result.html);
  } else {
    res.status(result.status).send(result.message);
  }
});

// Railway gates each deploy on this check and emails on failure, which is the
// one owner alert that doesn't depend on Telegram. So report 503 while webhook
// registration is still running (so the check waits for its outcome) and when
// Telegram has rejected the bot token. A webhook failure with a valid token stays
// 200: the owner is told over Telegram, and the MCP server is still useful.
app.get('/health', (_req, res) => {
  const telegram = getTelegramHealth();
  const unhealthy = telegram.status === 'pending' || telegram.status === 'unauthorized';
  res.status(unhealthy ? 503 : 200).json({ status: unhealthy ? 'degraded' : 'ok', telegram });
});

app.post('/telegram', handleInboundTelegram);

const bearerAuth = requireBearerAuth({ verifier: oauthProvider });

// Stateless MCP transport: every POST gets its own server + transport, which
// are torn down as soon as the response finishes. Nothing is kept between
// requests, so memory stays flat no matter how many clients connect or whether
// they ever send DELETE. Previously each initialize created a session held in a
// Map until the client sent DELETE; clients that never did (e.g. an always-on
// agent reconnecting every few minutes) leaked a full McpServer per connect.
//
// Trade-off: no server-initiated messages (GET SSE stream, notifications,
// sampling/elicitation, resumability). No tool here uses any of them.
app.post('/mcp', bearerAuth, async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  transport.onerror = (err) => {
    // Clients that speak a newer MCP spec than this SDK supports get one 400,
    // then renegotiate an older version and carry on. That's routine, so log a
    // one-line warning instead of a stack trace; anything else is a real error.
    if (/Unsupported protocol version/.test(err.message)) {
      console.warn(`[MCP] Client requested an unsupported protocol version; it should fall back: ${err.message}`);
      return;
    }
    console.error('[MCP] Transport error:', err);
  };

  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[MCP] POST error:', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
});

// Stateless mode has no standalone SSE stream or sessions to terminate. The MCP
// spec has servers answer 405 here, which clients treat as "not supported".
const methodNotAllowed = (_req: express.Request, res: express.Response) => {
  res.status(405).set('Allow', 'POST').json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed' },
    id: null,
  });
};
app.get('/mcp', bearerAuth, methodNotAllowed);
app.delete('/mcp', bearerAuth, methodNotAllowed);

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`[YNAB-MCP] Server listening on port ${PORT}`);
  console.log(`[YNAB-MCP] Server URL: ${SERVER_URL}`);
  if (!approvalsEnabled()) {
    console.error('[YNAB-MCP] APPROVAL_PASSPHRASE is not set: new apps cannot be approved until it is');
  }
  if (!process.env.YNAB_TOKEN) {
    console.warn('[YNAB-MCP] WARNING: YNAB_TOKEN is not set');
  }
  const llmStatus = resolveLlmConfig();
  if ('errors' in llmStatus) {
    console.warn(`[YNAB-MCP] WARNING: LLM chat not configured (${llmStatus.errors.join('; ')}) — Telegram chat will fail on first message`);
  } else {
    const { baseURL, model, apiMode, reasoningEffort, timeoutMs } = llmStatus.config;
    const effort = reasoningEffort ? `, reasoning=${reasoningEffort}` : '';
    console.log(`[YNAB-MCP] LLM configured: model=${model}, mode=${apiMode}, baseURL=${baseURL}${effort}, timeout=${timeoutMs}ms`);
  }
  if (!isTelegramConfigured()) {
    console.warn('[YNAB-MCP] WARNING: TELEGRAM_BOT_TOKEN is not set — Telegram chat disabled');
  } else {
    void registerTelegramWebhook(SERVER_URL);
  }
  // Hydrate config from Postgres (migrating any legacy volume file) before the
  // scheduler and alert engines read it.
  try {
    await initConfigStore();
    await seedConfigFromEnv();
    initScheduler();
    initAlerts();
  } catch (err) {
    console.error('[YNAB-MCP] FATAL: failed to initialize config store:', err instanceof Error ? err.message : err);
    process.exit(1);
  }
});

process.on('SIGTERM', () => {
  // No sessions to drain: each MCP request's transport closes with its response.
  console.log('[YNAB-MCP] SIGTERM received, shutting down...');
  process.exit(0);
});
