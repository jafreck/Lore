/**
 * @module @jafreck/lore/mcp
 *
 * MCP server entry point (stdio and minimal loopback Streamable HTTP).
 */

export {
  LoreHttpServer,
  type LoreHttpServerOptions,
  startLoreHttpServer,
} from './server/http-server.js';
export { createLoreMcpServer } from './server/mcp-server.js';
