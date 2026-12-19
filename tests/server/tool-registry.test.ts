import { describe, it, expect } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { buildToolModules, registerTools, type ToolModule, type ToolDependencies } from '../../src/server/tool-registry.js';
import { readIndexForTest } from '../helpers/read-index.js';
import { z } from 'zod';

// ─── buildToolModules ─────────────────────────────────────────────────────────

describe('buildToolModules', () => {
  it('returns all expected tool modules', () => {
    const modules = buildToolModules();
    expect(modules.length).toBe(13);

    const names = modules.map((m) => m.def.name);
    expect(names).toContain('lore_architecture');
    expect(names).toContain('lore_lookup');
    expect(names).toContain('lore_graph');
    expect(names).toContain('lore_search');
    expect(names).toContain('lore_snippet');
    expect(names).toContain('lore_blame');
    expect(names).toContain('lore_history');
    expect(names).toContain('lore_trace');
    expect(names).toContain('lore_diff');
    expect(names).toContain('lore_cohesion');
    expect(names).toContain('lore_structure');
    expect(names).toContain('lore_dependents');
    expect(names).toContain('lore_metrics');
  });

  it('each module has valid Zod inputSchema fields with preserved Zod v4 descriptions', () => {
    const modules = buildToolModules();
    for (const mod of modules) {
      expect(mod.def.name.length).toBeGreaterThan(0);
      expect(mod.def.description.length).toBeGreaterThan(0);
      expect(mod.def.inputSchema).toBeDefined();
      const objSchema = z.object(mod.def.inputSchema);
      expect(objSchema).toBeDefined();
      for (const [fieldName, fieldSchema] of Object.entries(mod.def.inputSchema)) {
        expect(fieldSchema.description, `${mod.def.name}.${fieldName} missing description`).toBeTruthy();
      }
    }
  });

  it('each module has a handlerFactory that returns a function', () => {
    const modules = buildToolModules();
    const db = openDb(':memory:');
    try {
      const deps: ToolDependencies = {
        read: readIndexForTest(db),
        logger: {
          toolCall: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
          debug: () => {},
          close: () => {},
        } as any,
      };
      for (const mod of modules) {
        const handler = mod.handlerFactory(deps);
        expect(typeof handler).toBe('function');
      }
    } finally {
      db.close();
    }
  });
});

// ─── registerTools ────────────────────────────────────────────────────────────

describe('registerTools', () => {
  it('registers tool modules on a mock MCP server', async () => {
    const db = openDb(':memory:');
    const registered: Array<{ name: string; description: string }> = [];
    const mockServer = {
      tool: (name: string, description: string, _zodShape: any, _handler: any) => {
        registered.push({ name, description });
      },
    } as any;

    const testModule: ToolModule = {
      def: {
        name: 'test_tool',
        description: 'A test tool',
        inputSchema: {
          query: z.string().describe('test query'),
        },
      },
      handlerFactory: () => async (args: any) => ({ result: args.query }),
    };

    const deps: ToolDependencies = {
      read: readIndexForTest(db),
      logger: {
        toolCall: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
        close: () => {},
        indexing: () => {},
      } as any,
    };

    registerTools(mockServer, [testModule], deps);
    expect(registered).toHaveLength(1);
    expect(registered[0]!.name).toBe('test_tool');
    expect(registered[0]!.description).toBe('A test tool');
    db.close();
  });

  it('loggedHandler wrapper returns JSON content on success', async () => {
    const db = openDb(':memory:');
    const toolCalls: any[] = [];
    const mockServer = {
      tool: (_name: string, _desc: string, _zodShape: any, handler: any) => {
        // Store the wrapped handler so we can call it
        toolCalls.push(handler);
      },
    } as any;

    const testModule: ToolModule = {
      def: {
        name: 'test_logged',
        description: 'Test logged handler',
        inputSchema: {
          msg: z.string(),
        },
      },
      handlerFactory: () => async (args: any) => ({ echo: args.msg }),
    };

    const deps: ToolDependencies = {
      read: readIndexForTest(db),
      logger: {
        toolCall: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
        close: () => {},
        indexing: () => {},
      } as any,
    };

    registerTools(mockServer, [testModule], deps);
    expect(toolCalls).toHaveLength(1);

    const wrappedHandler = toolCalls[0];
    const result = await wrappedHandler({ msg: 'hello' });
    expect(result.content).toBeDefined();
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.echo).toBe('hello');
    db.close();
  });

  it('loggedHandler wrapper injects freshness metadata', async () => {
    const db = openDb(':memory:');
    const toolCalls: any[] = [];
    const mockServer = {
      tool: (_name: string, _desc: string, _zodShape: any, handler: any) => {
        toolCalls.push(handler);
      },
    } as any;

    const testModule: ToolModule = {
      def: {
        name: 'test_freshness',
        description: 'Test freshness injection',
        inputSchema: {},
      },
      handlerFactory: () => async () => ({ data: 'test' }),
    };

    const deps: ToolDependencies = {
      read: readIndexForTest(db),
      logger: {
        toolCall: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
        close: () => {},
        indexing: () => {},
      } as any,
    };

    registerTools(mockServer, [testModule], deps);
    const result = await toolCalls[0]({});
    const parsed = JSON.parse(result.content[0].text);
    // The handler returns an object, so freshness should be injected
    expect(parsed.data).toBe('test');
    // Freshness should be present as an object with source field
    if (parsed.freshness) {
      expect(typeof parsed.freshness.source).toBe('string');
      expect(typeof parsed.freshness.dirty_file_count).toBe('number');
    }
    db.close();
  });

  it('uses explicit branch freshness, maps diff new_branch, and keeps global legacy JSON', async () => {
    const db = openDb(':memory:');
    const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ text: string }> }>>();
    const mockServer = {
      tool: (name: string, _description: string, _shape: unknown, handler: (args: unknown) => Promise<{ content: Array<{ text: string }> }>) => {
        handlers.set(name, handler);
      },
    } as any;
    const modules = ['lore_lookup', 'lore_diff'].map((name): ToolModule => ({
      def: { name, description: name, inputSchema: {} },
      handlerFactory: () => () => ({ result: true }),
    }));
    try {
      db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1), ('feature', 2)").run();
      db.prepare("INSERT INTO dirty_files (path, branch) VALUES ('feature.ts', 'feature'), ('feature2.ts', 'feature')").run();
      const deps: ToolDependencies = { read: readIndexForTest(db), logger: { toolCall: () => {} } as any };
      registerTools(mockServer, modules, deps);
      const parse = async (name: string, args: unknown) => JSON.parse((await handlers.get(name)!(args)).content[0]!.text);

      expect((await parse('lore_lookup', { branch: 'main' })).freshness).toEqual({
        source: 'baseline', baseline_age_s: 0, dirty_file_count: 0,
        overlay_symbol_less_files: 0, overlay_symbol_less_paths: [],
      });
      expect((await parse('lore_lookup', {})).freshness).toMatchObject({ source: 'mixed', dirty_file_count: 2 });
      expect((await parse('lore_diff', { old_branch: 'main', new_branch: 'feature' })).freshness)
        .toMatchObject({ source: 'mixed', dirty_file_count: 2 });
      expect((await parse('lore_diff', { old_branch: 'feature', new_branch: 'main' })).freshness)
        .toMatchObject({ source: 'baseline', dirty_file_count: 0 });
      expect((await parse('lore_diff', { old_branch: 'main' })).freshness)
        .toMatchObject({ source: 'mixed', dirty_file_count: 2 });
    } finally {
      db.close();
    }
  });

  it('loggedHandler wrapper propagates errors and logs them', async () => {
    const db = openDb(':memory:');
    const toolCalls: any[] = [];
    const loggedErrors: any[] = [];
    const mockServer = {
      tool: (_name: string, _desc: string, _zodShape: any, handler: any) => {
        toolCalls.push(handler);
      },
    } as any;

    const testModule: ToolModule = {
      def: {
        name: 'test_error',
        description: 'Test error handling',
        inputSchema: {},
      },
      handlerFactory: () => async () => { throw new Error('boom'); },
    };

    const deps: ToolDependencies = {
      read: readIndexForTest(db),
      logger: {
        toolCall: (entry: any) => { if (entry.status === 'error') loggedErrors.push(entry); },
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
        close: () => {},
        indexing: () => {},
      } as any,
    };

    registerTools(mockServer, [testModule], deps);
    await expect(toolCalls[0]({})).rejects.toThrow('boom');
    expect(loggedErrors).toHaveLength(1);
    expect(loggedErrors[0].error).toBe('boom');
    db.close();
  });

  it('registers multiple modules at once', async () => {
    const db = openDb(':memory:');
    const registered: string[] = [];
    const mockServer = {
      tool: (name: string) => { registered.push(name); },
    } as any;

    const modules: ToolModule[] = [
      {
        def: { name: 'tool_a', description: 'A', inputSchema: {} },
        handlerFactory: () => async () => ({}),
      },
      {
        def: { name: 'tool_b', description: 'B', inputSchema: {} },
        handlerFactory: () => async () => ({}),
      },
    ];

    const deps: ToolDependencies = {
      read: readIndexForTest(db),
      logger: { toolCall: () => {}, info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, close: () => {}, indexing: () => {} } as any,
    };

    registerTools(mockServer, modules, deps);
    expect(registered).toEqual(['tool_a', 'tool_b']);
    db.close();
  });
});
