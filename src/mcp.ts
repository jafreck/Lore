/**
 * @module @jafreck/lore/mcp
 *
 * MCP server entry point (stdio and minimal loopback Streamable HTTP).
 */

export { createLoreMcpServer } from './server/mcp-server.js';
export {
  LoreHttpServer,
  startLoreHttpServer,
  type LoreHttpServerOptions,
} from './server/http-server.js';
