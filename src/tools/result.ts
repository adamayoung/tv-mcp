import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server';
import { type AuditDetails, annotate, type ErrorClass } from '../audit/audit.js';
import type { ToolContext } from '../mcp/context.js';
import { isEpgError } from '../epg/types.js';
import { isTmdbError } from '../tmdb/errors.js';

/** Annotations for every tool: they read TMDb and the EPG and change nothing. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/** A successful tool result carrying JSON (pretty-printed text plus structured content). */
export function jsonResult(data: Record<string, unknown>, details?: AuditDetails): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
  return details === undefined ? result : annotate(result, { details });
}

/** A tool-level error the model can see and react to (not a protocol error). */
export function errorResult(message: string, errorClass?: ErrorClass): CallToolResult {
  const result: CallToolResult = { content: [{ type: 'text', text: message }], isError: true };
  return errorClass === undefined ? result : annotate(result, { errorClass });
}

/**
 * Runs a tool body and maps TMDb and EPG failures to tool errors in one place. Messages are ours,
 * never upstream text (and never the server's token), and say what the model can do next.
 */
export async function runTool(
  context: ToolContext,
  tool: string,
  body: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    if (isTmdbError(error)) {
      switch (error.kind) {
        case 'auth':
          return errorResult(
            "TMDb refused this server's access token, so streaming data is unavailable. The " +
              "server's operator needs to check TMDB_ACCESS_TOKEN.",
            'auth',
          );
        case 'not_found':
          return errorResult(
            'TMDb has no title or person with that id and type. Use search to find the right ' +
              'id, and check type (movie or tv).',
            'not_found',
          );
        case 'rate_limited':
          return errorResult(
            'TMDb is rate limiting requests right now. Wait a few seconds and try again.',
            'quota',
          );
        case 'invalid':
          return errorResult(error.message, 'invalid');
        case 'upstream':
          break;
      }
    }
    if (isEpgError(error)) {
      switch (error.kind) {
        case 'unavailable':
          return errorResult(
            'Live TV data is unavailable right now (the TV guide could not be loaded). ' +
              'Streaming tools still work; try live TV again later.',
            'upstream',
          );
        case 'invalid':
          return errorResult(error.message, 'invalid');
        case 'not_found':
          return errorResult(error.message, 'not_found');
      }
    }
    context.logger.error('tool failed', { tool, error });
    return errorResult(
      'Could not reach TMDb. Try again in a minute.',
      isTmdbError(error) ? 'upstream' : 'internal',
    );
  }
}
