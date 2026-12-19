/** Explicit MCP package entry point; the core package never imports this adapter. */
export { createLoreMcpServer } from './server.js';
export type { LoreServerOptions } from './server.js';
export { LoreHttpServer } from './http-server.js';
export type { LoreHttpServerOptions, LoreHttpMcpConfig } from './http-server.js';
export { adaptLegacyToolModule, registerTools } from './tool-registry.js';
export type { LegacyToolDependencies, LegacyToolModule, ServiceToolDependencies, ToolDependencies, ToolModule, ToolDefinition } from './tool-registry.js';
export type { SearchObservation, SearchObserver } from '../queries/search.js';
