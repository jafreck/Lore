import { describe, it, expect, afterEach } from 'vitest';
import { LspClient } from '../../src/lsp/client.js';

// Track clients to clean up after tests
const clients: LspClient[] = [];
afterEach(async () => {
  for (const client of clients) {
    try { await client.close(); } catch { /* ignore */ }
  }
  clients.length = 0;
});

describe('LspClient', () => {
  describe('constructor', () => {
    it('creates an instance with server command', () => {
      const client = new LspClient({ command: 'typescript-language-server', args: ['--stdio'] });
      expect(client).toBeInstanceOf(LspClient);
    });

    it('creates an instance with default options', () => {
      const client = new LspClient({ command: 'some-lsp' });
      expect(client).toBeDefined();
    });

    it('creates an instance with all options', () => {
      const client = new LspClient(
        { command: 'test-lsp', args: ['--flag'] },
        {
          rootUri: 'file:///workspace',
          processCwd: '/tmp',
          processEnv: { PATH: '/usr/bin' },
          requestTimeoutMs: 10_000,
          clientName: 'test-client',
          clientVersion: '1.0.0',
        },
      );
      expect(client).toBeDefined();
    });
  });

  describe('pre-start method calls', () => {
    it('throws when calling didOpen before start', () => {
      const client = new LspClient({ command: 'fake-lsp' });
      expect(() =>
        client.didOpen({ uri: 'file:///test.ts', languageId: 'typescript', version: 1, text: '' }),
      ).toThrow('not active');
    });

    it('throws when calling hover before start', async () => {
      const client = new LspClient({ command: 'fake-lsp' });
      await expect(
        client.hover({ uri: 'file:///test.ts' }, { line: 0, character: 0 }),
      ).rejects.toThrow('not active');
    });

    it('throws when calling definition before start', async () => {
      const client = new LspClient({ command: 'fake-lsp' });
      await expect(
        client.definition({ uri: 'file:///test.ts' }, { line: 0, character: 0 }),
      ).rejects.toThrow('not active');
    });

    it('throws when calling didChange before start', () => {
      const client = new LspClient({ command: 'fake-lsp' });
      expect(() =>
        client.didChange({ uri: 'file:///test.ts', version: 2 }, [{ text: 'new content' }]),
      ).toThrow('not active');
    });

    it('throws when calling didClose before start', () => {
      const client = new LspClient({ command: 'fake-lsp' });
      expect(() => client.didClose({ uri: 'file:///test.ts' })).toThrow('not active');
    });
  });

  describe('close before start', () => {
    it('close is a no-op when not started', async () => {
      const client = new LspClient({ command: 'fake-lsp' });
      await expect(client.close()).resolves.not.toThrow();
    });
  });

  describe('start with invalid command', () => {
    it('rejects when server command does not exist', async () => {
      const client = new LspClient(
        { command: 'definitely-not-a-real-lsp-binary-xzy-999' },
        { requestTimeoutMs: 500 },
      );
      clients.push(client);
      await expect(client.start()).rejects.toThrow();
    });
  });

  describe('start with empty command', () => {
    it('rejects when server command is empty', async () => {
      const client = new LspClient(
        { command: '' },
        { requestTimeoutMs: 500 },
      );
      clients.push(client);
      await expect(client.start()).rejects.toThrow('LSP server command is required');
    });
  });

  describe('start with non-LSP process', () => {
    it('start rejects when server does not speak LSP', async () => {
      // 'cat' echoes stdin back but doesn't speak LSP protocol properly
      const client = new LspClient(
        { command: 'cat' },
        { requestTimeoutMs: 300 },
      );
      clients.push(client);
      // cat will echo back the initialize request, which gets parsed as a
      // server-initiated request rather than a response, so it fails
      await expect(client.start()).rejects.toThrow();
    });

    it('close after failed start is safe', async () => {
      const client = new LspClient(
        { command: 'cat' },
        { requestTimeoutMs: 300 },
      );
      clients.push(client);
      try { await client.start(); } catch { /* expected */ }
      // Should not throw
      await expect(client.close()).resolves.not.toThrow();
    });
  });

  describe('double close and double start', () => {
    it('double close is safe', async () => {
      const client = new LspClient({ command: 'fake-lsp' });
      await client.close();
      await expect(client.close()).resolves.not.toThrow();
    });
  });

  describe('SIGKILL fallback', () => {
    it('kills process via SIGKILL if SIGTERM is ignored', async () => {
      // Use a script that traps SIGTERM and ignores it
      const client = new LspClient(
        { command: 'bash', args: ['-c', 'trap "" TERM; read'] },
        { requestTimeoutMs: 200 },
      );
      clients.push(client);
      // start will fail because bash doesn't speak LSP, but the process will be spawned
      try { await client.start(); } catch { /* expected */ }
      // close should still complete (via SIGKILL fallback)
      await expect(client.close()).resolves.not.toThrow();
    });
  });

  describe('live JSON-RPC protocol over stdio', () => {
    const FAKE_LSP_SCRIPT = `
      let buf = Buffer.alloc(0);
      function send(msg) {
        const body = Buffer.from(JSON.stringify(msg), 'utf8');
        process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
        process.stdout.write(body);
      }
      process.stdin.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const sep = buf.indexOf('\\r\\n\\r\\n');
          if (sep === -1) break;
          const m = buf.slice(0, sep).toString('ascii').match(/Content-Length:\\s*(\\d+)/i);
          if (!m) break;
          const len = Number(m[1]);
          if (buf.length < sep + 4 + len) break;
          const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString('utf8'));
          buf = buf.slice(sep + 4 + len);
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', method: 'window/logMessage', params: { type: 3, message: 'hi' } });
            send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
          } else if (msg.method === 'textDocument/documentSymbol') {
            const uri = msg.params.textDocument.uri;
            send({ jsonrpc: '2.0', id: msg.id, result: uri.includes('null') ? null : [{ name: 'fn', kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } } }] });
          } else if (msg.method === 'textDocument/hover') {
            if (msg.params.position.line === 99) {
              send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'hover boom' } });
            } else {
              send({ jsonrpc: '2.0', id: msg.id, result: { contents: '() => void' } });
            }
          } else if (msg.method === 'textDocument/definition') {
            send({ jsonrpc: '2.0', id: msg.id, result: { uri: 'file:///def.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } } });
          } else if (msg.method === 'textDocument/prepareCallHierarchy') {
            send({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'fn', kind: 12, uri: 'file:///a.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } } }] });
          } else if (msg.method === 'callHierarchy/outgoingCalls') {
            send({ jsonrpc: '2.0', id: msg.id, result: [{ to: msg.params.item, fromRanges: [] }] });
          } else if (msg.method === 'callHierarchy/incomingCalls') {
            send({ jsonrpc: '2.0', id: msg.id, result: [{ from: msg.params.item, fromRanges: [] }] });
          } else if (msg.method === 'shutdown') {
            send({ jsonrpc: '2.0', id: msg.id, result: null });
          } else if (msg.method === 'exit') {
            process.exit(0);
          }
        }
      });
    `;

    it('handles full LSP session: start, document sync, symbols, hover, definition, call hierarchy, errors, and clean close', async () => {
      const client = new LspClient(
        { command: process.execPath, args: ['-e', FAKE_LSP_SCRIPT] },
        { rootUri: 'file:///workspace', requestTimeoutMs: 2000 },
      );
      clients.push(client);
      await client.start();
      await client.start(); // idempotent second start

      const doc = { uri: 'file:///a.ts' };
      client.didOpen({ uri: doc.uri, languageId: 'typescript', version: 1, text: 'function fn() {}' });
      client.didChange({ uri: doc.uri, version: 2 }, [{ text: 'function fn() { return 1; }' }]);

      const syms = await client.documentSymbol(doc);
      expect(syms).toHaveLength(1);
      expect(syms[0]!.name).toBe('fn');
      expect(await client.documentSymbol({ uri: 'file:///null.ts' })).toEqual([]);

      expect(await client.hover(doc, { line: 0, character: 0 })).toEqual({ contents: '() => void' });
      await expect(client.hover(doc, { line: 99, character: 0 })).rejects.toThrow(/hover boom/);
      expect(await client.definition(doc, { line: 0, character: 0 })).toMatchObject({ uri: 'file:///def.ts' });

      const items = await client.prepareCallHierarchy(doc, { line: 0, character: 0 });
      expect(items).toHaveLength(1);
      expect(await client.callHierarchyOutgoing(items[0]!)).toHaveLength(1);
      expect(await client.callHierarchyIncoming(items[0]!)).toHaveLength(1);

      client.didClose(doc);
      await client.close();
    });

    it('rejects in-flight requests when server exits unexpectedly', async () => {
      const crashScript = `
        let buf = Buffer.alloc(0);
        process.stdin.on('data', (c) => {
          buf = Buffer.concat([buf, c]);
          const sep = buf.indexOf('\\r\\n\\r\\n');
          if (sep === -1) return;
          const m = buf.slice(0, sep).toString('ascii').match(/Content-Length:\\s*(\\d+)/i);
          if (!m || buf.length < sep + 4 + Number(m[1])) return;
          const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + Number(m[1])).toString('utf8'));
          buf = buf.slice(sep + 4 + Number(m[1]));
          if (msg.method === 'initialize') {
            const b = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
            process.stdout.write('Content-Length: ' + b.length + '\\r\\n\\r\\n');
            process.stdout.write(b);
          } else if (msg.method === 'textDocument/hover') {
            process.exit(1);
          }
        });
      `;
      const client = new LspClient(
        { command: process.execPath, args: ['-e', crashScript] },
        { requestTimeoutMs: 2000 },
      );
      clients.push(client);
      await client.start();
      await expect(client.hover({ uri: 'file:///a.ts' }, { line: 0, character: 0 })).rejects.toThrow();
    });
  });
});
