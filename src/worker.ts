/**
 * Cloudflare Workers entry point for the QuickBooks Online MCP Server.
 *
 * Serves the full MCP server over the Streamable HTTP transport using the SDK's
 * Web Standard transport (Request/Response), which runs natively on Workers.
 * It reuses the exact same `createMcpServer()` factory as the stdio / Node HTTP
 * entrypoints (see `mcp-server.ts`), so there is no second tool implementation
 * to maintain.
 *
 * Every /mcp request except OPTIONS preflight requires X-Gateway-S2S signed
 * with CONDUIT_S2S_SECRET, regardless of AUTH_MODE. For local development only,
 * MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Placeholders always fail.
 *
 * Each request gets a fresh server and transport. QuickBooks credentials are
 * scoped to the request via credentialStore (AsyncLocalStorage with nodejs_compat).
 * 1. Gateway headers (when AUTH_MODE=gateway):
 *    - X-Qbo-Access-Token
 *    - X-Qbo-Realm-Id
 *    - X-Qbo-Environment (optional; production | sandbox, default production)
 * 2. Worker secrets / vars (env mode):
 *    - QBO_ACCESS_TOKEN
 *    - QBO_REALM_ID
 *    - QBO_ENV (optional)
 *
 * In env mode, `tools/list` and `initialize` work without QuickBooks credentials.
 * Gateway mode requires QuickBooks credentials on every signed MCP request.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  createMcpServer,
  resolveGatewayCredentials,
  credentialStore,
  parseEnvironment,
  type QboCredentials,
} from "./mcp-server.js";
import { KNOWN_PLACEHOLDER_SECRETS, S2S_HEADER, verifyS2sHeader } from "./s2s-verify.js";

export interface Env {
  QBO_ACCESS_TOKEN?: string;
  QBO_REALM_ID?: string;
  QBO_ENV?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
}

const MIN_S2S_SECRET_LENGTH = 32;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-Qbo-Access-Token, X-Qbo-Realm-Id, X-Qbo-Environment",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete("Access-Control-Allow-Origin");
  if (env.CORS_ALLOWED_ORIGINS?.trim() &&
      !headers.get("Vary")?.split(",").some((value) => value.trim().toLowerCase() === "origin")) {
    headers.append("Vary", "Origin");
  }
  const origin = request.headers.get("Origin");
  if (
    origin &&
    origin !== "*" &&
    env.CORS_ALLOWED_ORIGINS?.split(",").some((entry) => entry.trim() === origin)
  ) {
    headers.set("Access-Control-Allow-Origin", origin);

  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Keep liveness probes open.
  if (url.pathname === "/health" || url.pathname === "/healthz") {
    return json({ status: "ok" });
  }

  if (url.pathname === "/mcp") {
    const secret = env.CONDUIT_S2S_SECRET?.trim() ?? "";
    if (
      (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
      KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()) ||
      (!secret && env.MCP_ALLOW_INSECURE_DEV !== "1")
    ) {
      return json({ error: "CONDUIT_S2S_SECRET is not configured with a real secret." }, 503);
    }
    if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
      return json(
        {
          error:
            "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
        },
        401,
      );
    }

    if (env.AUTH_MODE && env.AUTH_MODE !== "env" && env.AUTH_MODE !== "gateway") {
      return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
    }

    const isGatewayMode = (env.AUTH_MODE ?? "env") === "gateway";

    let creds: QboCredentials | undefined;
    if (isGatewayMode) {
      const {
        creds: gwCreds,
        error,
        status,
      } = resolveGatewayCredentials(
        (name) => request.headers.get(name) ?? undefined,
      );
      if (error || !gwCreds) {
        return json(
          {
            error: status === 400 ? "Invalid X-Qbo-Environment header" : "Missing credentials",
            message: error,
            required: ["X-Qbo-Access-Token", "X-Qbo-Realm-Id"],
            optional: ["X-Qbo-Environment (production|sandbox, default production)"],
          },
          status ?? 401,
        );
      }
      creds = gwCreds;
    } else if (env.QBO_ACCESS_TOKEN && env.QBO_REALM_ID) {
      // env mode: build credentials from Worker secrets/vars if present.
      // (Absent creds are fine — tools/list still works, tools/call errors.)
      creds = {
        accessToken: env.QBO_ACCESS_TOKEN,
        realmId: env.QBO_REALM_ID,
        environment: parseEnvironment(env.QBO_ENV),
      };
    }

    // Fresh server + transport per request (stateless).
    const server = createMcpServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);

    const run = async (): Promise<Response> => {
      try {
        return await transport.handleRequest(request);
      } finally {
        await transport.close();
        await server.close();
      }
    };

    // Inject per-request credentials via AsyncLocalStorage so getClient()
    // resolves them without mutating any global state.
    if (creds) {
      return credentialStore.run(creds, run);
    }
    return run();
  }

  return json({ error: "Not found", endpoints: ["/mcp", "/health"] }, 404);
}
