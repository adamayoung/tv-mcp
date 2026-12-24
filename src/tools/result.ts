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

/** What one result should stay under, as compact JSON (CLAUDE.md rule 4). */
export const PAGE_BUDGET = 10_000;
/** The free text in results: the only fields that can give way without losing a fact. */
const PROSE = new Set(['overview', 'description', 'bio']);
/** Prose lengths tried, longest first, until the result fits. */
const PROSE_CAPS = [180, 160, 140, 120, 100, 80, 60];

/** `value` with every prose field cut to `max` characters on a word boundary, with an ellipsis. */
function shorten(value: unknown, max: number): unknown {
  if (Array.isArray(value)) return value.map((item) => shorten(item, max));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === 'string' && PROSE.has(key) && field.length > max) {
      const cut = field.slice(0, max - 1);
      const space = cut.lastIndexOf(' ');
      out[key] = `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:…]+$/, '')}…`;
    } else {
      out[key] = shorten(field, max);
    }
  }
  return out;
}

/**
 * `data` as it is when it fits the page budget; otherwise with its overviews, descriptions and
 * bio shortened step by step until it does (or as far as they go). Ids, titles, times and image
 * fields are never dropped: a page of many rows gets shorter blurbs, not fewer facts.
 */
export function fitToBudget(data: Record<string, unknown>): Record<string, unknown> {
  let fitted = data;
  for (const max of PROSE_CAPS) {
    if (JSON.stringify(fitted).length <= PAGE_BUDGET) break;
    fitted = shorten(data, max) as Record<string, unknown>;
  }
  return fitted;
}

/**
 * A successful tool result carrying JSON: compact text plus structured content, kept to the page
 * budget. Compact, because clients get both copies and indenting adds a third again to the text.
 */
export function jsonResult(data: Record<string, unknown>, details?: AuditDetails): CallToolResult {
  const fitted = fitToBudget(data);
  const result: CallToolResult = {
    content: [{ type: 'text', text: JSON.stringify(fitted) }],
    structuredContent: fitted,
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
