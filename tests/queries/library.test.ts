import { describe, expect, it } from 'vitest';
import {
  getArchitecture, getBlame, getCohesion, getDependents, diffSymbols, queryGraph, getHistory,
  lookup, getMetrics, searchSymbols, getSnippet, getStructure, traceCalls,
} from '../../src/index.js';
import * as core from '../../src/queries/index.js';
import * as tools from '../../src/server/tool-registry.js';

describe('transport-independent query API', () => {
  it('exposes every operation from the package root and query entry point', () => {
    expect([
      getArchitecture, getBlame, getCohesion, getDependents, diffSymbols, queryGraph, getHistory,
      lookup, getMetrics, searchSymbols, getSnippet, getStructure, traceCalls,
    ]).toEqual([
      core.getArchitecture, core.getBlame, core.getCohesion, core.getDependents, core.diffSymbols,
      core.queryGraph, core.getHistory, core.lookup, core.getMetrics, core.searchSymbols,
      core.getSnippet, core.getStructure, core.traceCalls,
    ]);
    expect(tools.buildToolModules()).toHaveLength(13);
  });

  it('does not expose MCP factories or registration through the package root', async () => {
    const library = await import('../../src/index.js');
    expect(library).not.toHaveProperty('createLoreMcpServer');
    expect(library).not.toHaveProperty('LoreHttpServer');
    expect(library).not.toHaveProperty('registerTools');
    const mcp = await import('../../src/server/mcp.js');
    expect(mcp.createLoreMcpServer).toBeTypeOf('function');
    expect(mcp.LoreHttpServer).toBeTypeOf('function');
    expect(mcp.registerTools).toBeTypeOf('function');
  });
});
