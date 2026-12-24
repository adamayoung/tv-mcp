import type { McpServer } from '@modelcontextprotocol/server';
import type { ToolContext } from '../mcp/context.js';

/**
 * A group of related tools. `register` is called once per request with that request's context.
 * Every tool is read-only: register with `READ_ONLY` from `./result.ts` and wrap the body in
 * `runTool`.
 */
export interface ToolModule {
  readonly name: string;
  register(server: McpServer, context: ToolContext): void;
}
