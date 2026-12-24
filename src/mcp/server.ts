import { McpServer } from '@modelcontextprotocol/server';
import { annotationOf, auditToolCall } from '../audit/audit.js';
import { callRefusalMessage, type ToolCallLimiter } from '../auth/callLimiter.js';
import { errorResult } from '../tools/result.js';
import { defaultToolModules, type ToolModule } from '../tools/index.js';
import { SERVER_NAME, SERVER_VERSION } from '../version.js';
import type { ToolContext } from './context.js';

export const SERVER_INSTRUCTIONS =
  'Explore movies and TV and find where to watch them: UK streaming services (from TMDb, with ' +
  'JustWatch data) and live UK TV (the Sky TV guide, next 7 days). Use search to turn a name ' +
  'into an id, then title_details or where_to_watch. browse_provider answers "what is on ' +
  'Netflix", whats_on answers "what is on TV tonight". Streaming answers are for the UK (GB) ' +
  'unless a region is given; times are Europe/London. For "what can I actually watch" questions, ' +
  'set my_services on trending, recommendations and search (UK streaming apps and free-to-air ' +
  'TV), and free_to_air on whats_on and find_on_tv for viewers without Sky. Read-only: nothing ' +
  'here changes anything.';

export interface McpServerOptions {
  /** Per-account tool call limits. Every tool call is counted when set. */
  limiter?: ToolCallLimiter;
}

/** Build an MCP server bound to one request's context, with every tool module registered. */
export function createMcpServer(
  context: ToolContext,
  modules: readonly ToolModule[] = defaultToolModules,
  options: McpServerOptions = {},
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: SERVER_INSTRUCTIONS,
      // The tools never change while we run. Saying so also means a client's
      // `subscriptions/listen` ends at once, instead of holding a connection open for nothing.
      capabilities: { tools: { listChanged: false } },
    },
  );
  wrapToolCalls(server, context, options.limiter);
  for (const module of modules) {
    module.register(server, context);
  }
  return server;
}

/**
 * Wrap `registerTool` so every tool, however it's registered, is counted against the caller's
 * limits before its handler runs and writes one audit line when it finishes. Arguments are
 * validated before this runs, so malformed calls are neither counted nor audited.
 */
function wrapToolCalls(server: McpServer, context: ToolContext, limiter?: ToolCallLimiter): void {
  type Handler = (...params: unknown[]) => unknown;
  const register = server.registerTool.bind(server);
  const wrapped = (name: string, config: unknown, handler: Handler) => {
    const guarded: Handler = async (...params) => {
      const started = Date.now();
      let result: unknown;
      const refusal = limiter?.take(context.session.accountKey);
      if (refusal !== undefined) {
        context.logger.warn('tool call rate limited', {
          tool: name,
          limit: refusal.limit,
          windowSeconds: refusal.windowMs / 1000,
        });
        result = errorResult(callRefusalMessage(name, refusal), 'rate_limited');
      } else {
        try {
          result = await handler(...params);
        } catch (error) {
          audit(name, started, { isError: true }, 'internal');
          throw error;
        }
      }
      audit(name, started, result);
      return result;
    };
    return register(name, config as never, guarded as never);
  };
  server.registerTool = wrapped as typeof server.registerTool;

  const audit = (tool: string, started: number, result: unknown, forced?: 'internal') => {
    const { errorClass, details } = annotationOf(result);
    const isError =
      typeof result === 'object' && result !== null && 'isError' in result && result.isError;
    auditToolCall(context.logger, {
      tool,
      outcome: isError === true ? 'error' : 'ok',
      errorClass: forced ?? errorClass ?? (isError === true ? 'internal' : undefined),
      ms: Date.now() - started,
      client: context.client,
      details,
    });
  };
}
