import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type Database } from '../../src/db/schema.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import {
  CrossLanguageBridgeStage,
  extractIdlSymbols,
  extractFfiDeclarations,
} from '../../src/indexer/stages/cross-language-bridges.js';
import { ReverseDepsStage } from '../../src/indexer/stages/reverse-deps.js';
import { planBaselineLspSupplementation } from '../../src/indexer/stages/lsp-supplementation.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';

let db: Database.Database;

function makeCtx(overrides?: Partial<PipelineContext>): PipelineContext {
  return {
    db,
    dbPath: ':memory:',
    walkerConfig: { rootDir: '/repo' },
    branch: 'main',
    lsp: null,
    scip: null,
    embedder: null,
    log: initLogger({ level: LogLevel.SILENT }),
    files: [],
    history: false,
    staleSymbolIds: [],
    changedSourcePaths: [],
    sourceCache: new Map(),
    layer: 'baseline',
    generation: 1,
    ...overrides,
  };
}

function insertFile(
  filePath: string,
  language: string,
  source: string,
  layer: 'baseline' | 'overlay' = 'baseline',
  generation = 1,
): number {
  const info = db.prepare(
    `INSERT INTO files (path, language, branch, source, layer, generation)
     VALUES (?, ?, 'main', ?, ?, ?)`,
  ).run(filePath, language, source, layer, generation) as { lastInsertRowid: number | bigint };
  return Number(info.lastInsertRowid);
}

function insertSymbol(params: {
  fileId: number;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  parentSymbolId?: number | null;
  isExported?: number;
  layer?: 'baseline' | 'overlay';
  generation?: number;
}): number {
  const info = db.prepare(
    `INSERT INTO symbols (
       file_id, name, kind, start_line, end_line,
       is_exported, parent_symbol_id, layer, generation
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.fileId,
    params.name,
    params.kind,
    params.startLine,
    params.endLine,
    params.isExported ?? 1,
    params.parentSymbolId ?? null,
    params.layer ?? 'baseline',
    params.generation ?? 1,
  ) as { lastInsertRowid: number | bigint };
  return Number(info.lastInsertRowid);
}

beforeEach(() => {
  resetLogger();
  db = openDb(':memory:');
  db.prepare(
    "INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)",
  ).run();
});

afterEach(() => {
  db.close();
});

// ─── IDL Symbol Extraction ───────────────────────────────────────────────────

describe('extractIdlSymbols', () => {
  it('extracts Protobuf package, services, RPCs with signatures, messages, and enums (comment-safe)', () => {
    const proto = [
      'syntax = "proto3";',
      'package billing.v1;',
      '',
      '// service CommentedOutService { rpc Fake(A) returns (B); }',
      '/* message BlockCommentMessage { string x = 1; } */',
      'service InvoiceService {',
      '  rpc CreateInvoice(CreateInvoiceRequest) returns (CreateInvoiceResponse);',
      '  rpc StreamInvoices(ListRequest) returns (stream Invoice) {',
      '    option deprecated = false;',
      '  }',
      '}',
      '',
      'message CreateInvoiceRequest {',
      '  string customer_id = 1;',
      '  message LineItem {',
      '    string sku = 1;',
      '  }',
      '}',
      '',
      'enum InvoiceStatus {',
      '  INVOICE_STATUS_UNSPECIFIED = 0;',
      '  PAID = 1;',
      '}',
    ].join('\n');

    const symbols = extractIdlSymbols(proto, 'protobuf');
    const byName = new Map(symbols.map((s) => [s.name, s]));

    expect(byName.has('CommentedOutService')).toBe(false);
    expect(byName.has('BlockCommentMessage')).toBe(false);

    const svc = byName.get('InvoiceService');
    expect(svc).toMatchObject({
      kind: 'interface',
      startLine: 5,
      endLine: 10,
      packageName: 'billing.v1',
      parentIndex: null,
      isExported: 1,
    });

    const svcIndex = symbols.indexOf(svc!);
    const createRpc = byName.get('CreateInvoice');
    expect(createRpc).toMatchObject({
      kind: 'method',
      startLine: 6,
      endLine: 6,
      signature: 'rpc CreateInvoice(CreateInvoiceRequest) returns (CreateInvoiceResponse)',
      parentIndex: svcIndex,
      packageName: 'billing.v1',
      isExported: 1,
    });

    const streamRpc = byName.get('StreamInvoices');
    expect(streamRpc).toMatchObject({
      kind: 'method',
      startLine: 7,
      endLine: 9,
      signature: 'rpc StreamInvoices(ListRequest) returns (stream Invoice)',
      parentIndex: svcIndex,
      isExported: 1,
    });

    const req = byName.get('CreateInvoiceRequest');
    expect(req).toMatchObject({
      kind: 'struct',
      startLine: 12,
      endLine: 17,
      parentIndex: null,
      isExported: 1,
    });

    const lineItem = byName.get('LineItem');
    expect(lineItem).toMatchObject({
      kind: 'struct',
      startLine: 14,
      endLine: 16,
      parentIndex: symbols.indexOf(req!),
      isExported: 1,
    });

    expect(byName.get('InvoiceStatus')).toMatchObject({
      kind: 'enum',
      startLine: 19,
      endLine: 22,
      isExported: 1,
    });
  });

  it('extracts GraphQL types, interfaces, inputs, enums, unions, scalars, and root operation fields', () => {
    const graphql = [
      '# type IgnoredCommentType { id: ID! }',
      '"""',
      'type IgnoredDocstringType { id: ID! }',
      '"""',
      'scalar DateTime',
      '',
      'interface Node {',
      '  id: ID!',
      '}',
      '',
      'input CreateInvoiceInput {',
      '  customerId: ID!',
      '}',
      '',
      'type Invoice implements Node {',
      '  id: ID!',
      '}',
      '',
      'enum InvoiceStatus {',
      '  DRAFT',
      '  PAID',
      '}',
      '',
      'union SearchResult =',
      '  | Invoice',
      '  | Customer',
      '',
      'type Query {',
      '  invoice(id: ID!): Invoice',
      '  listInvoices(',
      '    limit: Int',
      '  ): [Invoice!]!',
      '}',
      '',
      'type Mutation {',
      '  createInvoice(input: CreateInvoiceInput!): Invoice!',
      '}',
    ].join('\n');

    const symbols = extractIdlSymbols(graphql, 'graphql');
    const byName = new Map(symbols.map((s) => [s.name, s]));

    expect(byName.has('IgnoredCommentType')).toBe(false);
    expect(byName.has('IgnoredDocstringType')).toBe(false);

    expect(byName.get('DateTime')).toMatchObject({ kind: 'type_alias', startLine: 4, endLine: 4, isExported: 1 });
    expect(byName.get('Node')).toMatchObject({ kind: 'interface', startLine: 6, endLine: 8 });
    expect(byName.get('CreateInvoiceInput')).toMatchObject({ kind: 'struct', startLine: 10, endLine: 12 });
    expect(byName.get('Invoice')).toMatchObject({ kind: 'struct', startLine: 14, endLine: 16 });
    expect(byName.get('InvoiceStatus')).toMatchObject({ kind: 'enum', startLine: 18, endLine: 21 });
    expect(byName.get('SearchResult')).toMatchObject({ kind: 'type_alias', startLine: 23, endLine: 25 });

    const querySym = byName.get('Query')!;
    expect(querySym).toMatchObject({ kind: 'interface', startLine: 27, endLine: 32 });
    const queryIdx = symbols.indexOf(querySym);

    expect(byName.get('invoice')).toMatchObject({
      kind: 'method',
      parentIndex: queryIdx,
      startLine: 28,
      endLine: 28,
      signature: 'invoice(id: ID!): Invoice',
    });
    expect(byName.get('listInvoices')).toMatchObject({
      kind: 'method',
      parentIndex: queryIdx,
      startLine: 29,
      endLine: 31,
      signature: 'listInvoices( limit: Int ): [Invoice!]!',
    });

    const mutationSym = byName.get('Mutation')!;
    expect(byName.get('createInvoice')).toMatchObject({
      kind: 'method',
      parentIndex: symbols.indexOf(mutationSym),
      startLine: 35,
      endLine: 35,
    });
  });

  it('extracts WIT packages, interfaces, worlds, records, enums, variants, resources, and funcs', () => {
    const wit = [
      'package acme:billing@0.1.0;',
      '',
      '// interface commented-out { foo: func(); }',
      'interface invoice-service {',
      '  record line-item {',
      '    sku: string,',
      '    cents: u64,',
      '  }',
      '  enum currency {',
      '    usd,',
      '    eur,',
      '  }',
      '  variant billing-error {',
      '    not-found(string),',
      '    invalid,',
      '  }',
      '  resource session {',
      '    close: func();',
      '  }',
      '  create-invoice: func(item: line-item) -> result<string, billing-error>;',
      '}',
      '',
      'world billing-world {',
      '  export run: func() -> u32;',
      '}',
    ].join('\n');

    const symbols = extractIdlSymbols(wit, 'wit');
    const byName = new Map(symbols.map((s) => [s.name, s]));

    expect(byName.has('commented-out')).toBe(false);
    const iface = byName.get('invoice-service')!;
    expect(iface).toMatchObject({
      kind: 'interface',
      startLine: 3,
      endLine: 20,
      packageName: 'acme:billing@0.1.0',
    });
    const ifaceIdx = symbols.indexOf(iface);

    expect(byName.get('line-item')).toMatchObject({ kind: 'struct', parentIndex: ifaceIdx, startLine: 4, endLine: 7 });
    expect(byName.get('currency')).toMatchObject({ kind: 'enum', parentIndex: ifaceIdx, startLine: 8, endLine: 11 });
    expect(byName.get('billing-error')).toMatchObject({ kind: 'type_alias', parentIndex: ifaceIdx, startLine: 12, endLine: 15 });

    const res = byName.get('session')!;
    expect(res).toMatchObject({ kind: 'class', parentIndex: ifaceIdx, startLine: 16, endLine: 18 });
    expect(byName.get('close')).toMatchObject({ kind: 'method', parentIndex: symbols.indexOf(res) });

    expect(byName.get('create-invoice')).toMatchObject({
      kind: 'method',
      parentIndex: ifaceIdx,
      startLine: 19,
      endLine: 19,
    });

    const world = byName.get('billing-world')!;
    expect(world).toMatchObject({ kind: 'module', startLine: 22, endLine: 24 });
    expect(byName.get('run')).toMatchObject({
      kind: 'function',
      parentIndex: symbols.indexOf(world),
      startLine: 23,
      endLine: 23,
    });
  });
});

// ─── FFI Declaration Extraction ──────────────────────────────────────────────

describe('extractFfiDeclarations', () => {
  it('extracts Rust exports (no_mangle, export_name, pyfunction, napi) and extern "C" imports', () => {
    const rust = [
      '// #[no_mangle] pub extern "C" fn commented_out() {}',
      '#[link(name = "mathlib")]',
      'extern "C" {',
      '    fn c_multiply(a: i32, b: i32) -> i32;',
      '    #[link_name = "c_real_div"]',
      '    fn rust_div(a: i32, b: i32) -> i32;',
      '}',
      '',
      '#[no_mangle]',
      'pub extern "C" fn rust_add(a: i32, b: i32) -> i32 { a + b }',
      '',
      '#[export_name = "abi_sub"]',
      'pub extern "C" fn rust_sub(a: i32, b: i32) -> i32 { a - b }',
      '',
      '#[pyfunction]',
      'fn py_hash(data: &str) -> u64 { 0 }',
      '',
      '#[napi]',
      'pub fn compute_tax(amount: f64) -> f64 { amount * 0.1 }',
    ].join('\n');

    const decls = extractFfiDeclarations(rust, 'rust');
    expect(decls.find((d) => d.abiName === 'commented_out')).toBeUndefined();

    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'c_multiply',
      localName: 'c_multiply',
      direction: 'import',
      mechanism: 'rust_extern_c',
      libraryHint: 'mathlib',
    }));
    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'c_real_div',
      localName: 'rust_div',
      direction: 'import',
      mechanism: 'rust_extern_c',
      libraryHint: 'mathlib',
    }));
    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'rust_add',
      localName: 'rust_add',
      direction: 'export',
      mechanism: 'rust_extern_c',
    }));
    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'abi_sub',
      localName: 'rust_sub',
      direction: 'export',
      mechanism: 'rust_extern_c',
    }));
    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'py_hash',
      localName: 'py_hash',
      direction: 'export',
      mechanism: 'pyo3',
    }));
    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'computeTax',
      localName: 'compute_tax',
      direction: 'export',
      mechanism: 'napi',
    }));
  });

  it('extracts Go cgo //export directives and C.<fn> calls', () => {
    const goSrc = [
      'package main',
      '/* #include "calc.h" */',
      'import "C"',
      '',
      '//export GoCompute',
      'func GoCompute(x C.int) C.int {',
      '    return C.rust_add(x, 1)',
      '}',
    ].join('\n');

    const decls = extractFfiDeclarations(goSrc, 'go');
    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'GoCompute',
      localName: 'GoCompute',
      direction: 'export',
      mechanism: 'cgo',
    }));
    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'rust_add',
      localName: 'rust_add',
      direction: 'import',
      mechanism: 'cgo',
      libraryHint: 'calc.h',
    }));
  });

  it('extracts Python ctypes and cffi imports', () => {
    const py = [
      'import ctypes',
      'from cffi import FFI',
      'lib = ctypes.CDLL("libcalc.so")',
      'lib.rust_add.restype = ctypes.c_int',
      'def run():',
      '    return lib.rust_add(2, 3)',
      'ffi = FFI()',
      'ffi.cdef("""',
      '  int c_fast_hash(int x);',
      '""")',
      'c_lib = ffi.dlopen("libhash.so")',
      'c_lib.c_fast_hash(7)',
    ].join('\n');

    const decls = extractFfiDeclarations(py, 'python');
    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'rust_add',
      direction: 'import',
      mechanism: 'ctypes',
      libraryHint: 'libcalc.so',
    }));
    expect(decls).toContainEqual(expect.objectContaining({
      abiName: 'c_fast_hash',
      direction: 'import',
      mechanism: 'cffi',
      libraryHint: 'libhash.so',
    }));
  });

  it('extracts C# DllImport (with EntryPoint) and Java native JNI declarations', () => {
    const cs = [
      'using System.Runtime.InteropServices;',
      'public static class NativeMethods {',
      '  [DllImport("libcalc.dll", EntryPoint = "rust_add")]',
      '  public static extern int AddNumbers(int a, int b);',
      '}',
    ].join('\n');

    const csDecls = extractFfiDeclarations(cs, 'csharp');
    expect(csDecls).toEqual([
      expect.objectContaining({
        abiName: 'rust_add',
        localName: 'AddNumbers',
        direction: 'import',
        mechanism: 'pinvoke',
        libraryHint: 'libcalc.dll',
      }),
    ]);

    const java = [
      'package com.example.math;',
      'public class NativeMath {',
      '  public static native int fastSum(int a, int b);',
      '}',
    ].join('\n');

    const javaDecls = extractFfiDeclarations(java, 'java');
    expect(javaDecls).toEqual([
      expect.objectContaining({
        abiName: 'Java_com_example_math_NativeMath_fastSum',
        localName: 'fastSum',
        direction: 'import',
        mechanism: 'jni',
        libraryHint: 'NativeMath',
      }),
    ]);
  });
});

// ─── LSP Supplementation Skips IDL Files ─────────────────────────────────────

describe('planBaselineLspSupplementation IDL exclusion', () => {
  it('skips protobuf, graphql, and wit files so LSP servers are never spawned for IDL files', () => {
    insertFile('/repo/api.proto', 'protobuf', 'syntax = "proto3";');
    insertFile('/repo/schema.graphql', 'graphql', 'type Query { ok: Boolean }');
    insertFile('/repo/world.wit', 'wit', 'package acme:app;');
    insertFile('/repo/app.py', 'python', 'def main(): pass');

    const plan = planBaselineLspSupplementation(
      db,
      'main',
      [
        { path: '/repo/api.proto', language: 'protobuf' },
        { path: '/repo/schema.graphql', language: 'graphql' },
        { path: '/repo/world.wit', language: 'wit' },
        { path: '/repo/app.py', language: 'python' },
      ],
      new Set(),
      { maxFiles: 20, fileConcurrency: 2, strict: false },
    );

    expect(plan.files.map((f) => f.path)).toEqual(['/repo/app.py']);
  });
});

// ─── CrossLanguageBridgeStage: Hub-and-Spoke IDL Linking ─────────────────────

describe('CrossLanguageBridgeStage — IDL contracts', () => {
  it('links Go server, TypeScript client, Python servicer, and generated code to a Protobuf hub', async () => {
    const protoSrc = [
      'syntax = "proto3";',
      'package billing.v1;',
      '',
      'service InvoiceService {',
      '  rpc CreateInvoice(CreateInvoiceRequest) returns (CreateInvoiceResponse);',
      '}',
      '',
      'message CreateInvoiceRequest {',
      '  string customer_id = 1;',
      '}',
      '',
      'message CreateInvoiceResponse {',
      '  string invoice_id = 1;',
      '}',
    ].join('\n');

    const protoFileId = insertFile('/repo/proto/invoice.proto', 'protobuf', protoSrc);

    const goFileId = insertFile(
      '/repo/server/invoice.go',
      'go',
      'package server\ntype InvoiceServiceServer struct{}\nfunc (s *InvoiceServiceServer) CreateInvoice() {}\n',
    );
    const goServerSym = insertSymbol({
      fileId: goFileId,
      name: 'InvoiceServiceServer',
      kind: 'struct',
      startLine: 1,
      endLine: 1,
    });
    const goMethodSym = insertSymbol({
      fileId: goFileId,
      name: 'CreateInvoice',
      kind: 'method',
      startLine: 2,
      endLine: 2,
      parentSymbolId: goServerSym,
    });

    const tsFileId = insertFile(
      '/repo/client/invoice.ts',
      'typescript',
      'export interface CreateInvoiceRequest { customerId: string; }\nexport class InvoiceServiceClient { createInvoice() {} }\n',
    );
    const tsReqSym = insertSymbol({
      fileId: tsFileId,
      name: 'CreateInvoiceRequest',
      kind: 'interface',
      startLine: 0,
      endLine: 0,
    });
    const tsClientSym = insertSymbol({
      fileId: tsFileId,
      name: 'InvoiceServiceClient',
      kind: 'class',
      startLine: 1,
      endLine: 1,
    });
    const tsMethodSym = insertSymbol({
      fileId: tsFileId,
      name: 'createInvoice',
      kind: 'method',
      startLine: 1,
      endLine: 1,
      parentSymbolId: tsClientSym,
    });

    const pyFileId = insertFile(
      '/repo/worker/invoice_servicer.py',
      'python',
      'class InvoiceServiceServicer:\n    def create_invoice(self, req, ctx):\n        pass\n',
    );
    const pyServicerSym = insertSymbol({
      fileId: pyFileId,
      name: 'InvoiceServiceServicer',
      kind: 'class',
      startLine: 0,
      endLine: 2,
    });
    const pyMethodSym = insertSymbol({
      fileId: pyFileId,
      name: 'create_invoice',
      kind: 'method',
      startLine: 1,
      endLine: 2,
      parentSymbolId: pyServicerSym,
    });

    const genGoFileId = insertFile(
      '/repo/gen/invoice.pb.go',
      'go',
      '// Code generated by protoc-gen-go. DO NOT EDIT.\npackage billing\ntype CreateInvoiceResponse struct{}\n',
    );
    const genMsgSym = insertSymbol({
      fileId: genGoFileId,
      name: 'CreateInvoiceResponse',
      kind: 'struct',
      startLine: 2,
      endLine: 2,
    });

    const stage = new CrossLanguageBridgeStage();
    await stage.execute(makeCtx(), 'build');

    // Step 1 inserted Protobuf symbols
    const protoSyms = db.prepare(
      'SELECT id, name, kind, parent_symbol_id, is_exported FROM effective_symbols WHERE file_id = ? ORDER BY start_line',
    ).all(protoFileId) as Array<{
      id: number;
      name: string;
      kind: string;
      parent_symbol_id: number | null;
      is_exported: number;
    }>;
    expect(protoSyms.map((s) => s.name)).toEqual([
      'InvoiceService',
      'CreateInvoice',
      'CreateInvoiceRequest',
      'CreateInvoiceResponse',
    ]);
    const protoSvc = protoSyms[0]!;
    const protoRpc = protoSyms[1]!;
    const protoReq = protoSyms[2]!;
    const protoRes = protoSyms[3]!;
    expect(protoRpc.parent_symbol_id).toBe(protoSvc.id);
    expect(protoSvc.is_exported).toBe(1);

    // Step 2 linked Go, TS, Python, and generated code to the Protobuf contract
    const rels = db.prepare(
      `SELECT source_symbol_id, target_symbol_id, relationship_type, resolution_method, definition_path
       FROM effective_symbol_relationships
       WHERE resolution_method = 'idl_contract'`,
    ).all() as Array<{
      source_symbol_id: number;
      target_symbol_id: number;
      relationship_type: string;
      resolution_method: string;
      definition_path: string;
    }>;

    expect(rels).toContainEqual({
      source_symbol_id: goServerSym,
      target_symbol_id: protoSvc.id,
      relationship_type: 'implements_contract',
      resolution_method: 'idl_contract',
      definition_path: '/repo/proto/invoice.proto',
    });
    expect(rels).toContainEqual({
      source_symbol_id: goMethodSym,
      target_symbol_id: protoRpc.id,
      relationship_type: 'implements_contract',
      resolution_method: 'idl_contract',
      definition_path: '/repo/proto/invoice.proto',
    });
    expect(rels).toContainEqual({
      source_symbol_id: tsClientSym,
      target_symbol_id: protoSvc.id,
      relationship_type: 'consumes_contract',
      resolution_method: 'idl_contract',
      definition_path: '/repo/proto/invoice.proto',
    });
    expect(rels).toContainEqual({
      source_symbol_id: tsMethodSym,
      target_symbol_id: protoRpc.id,
      relationship_type: 'consumes_contract',
      resolution_method: 'idl_contract',
      definition_path: '/repo/proto/invoice.proto',
    });
    expect(rels).toContainEqual({
      source_symbol_id: tsReqSym,
      target_symbol_id: protoReq.id,
      relationship_type: 'consumes_contract',
      resolution_method: 'idl_contract',
      definition_path: '/repo/proto/invoice.proto',
    });
    expect(rels).toContainEqual({
      source_symbol_id: pyServicerSym,
      target_symbol_id: protoSvc.id,
      relationship_type: 'implements_contract',
      resolution_method: 'idl_contract',
      definition_path: '/repo/proto/invoice.proto',
    });
    expect(rels).toContainEqual({
      source_symbol_id: pyMethodSym,
      target_symbol_id: protoRpc.id,
      relationship_type: 'implements_contract',
      resolution_method: 'idl_contract',
      definition_path: '/repo/proto/invoice.proto',
    });
    expect(rels).toContainEqual({
      source_symbol_id: genMsgSym,
      target_symbol_id: protoRes.id,
      relationship_type: 'generated_from',
      resolution_method: 'idl_contract',
      definition_path: '/repo/proto/invoice.proto',
    });

    // ReverseDepsStage creates `dep_kind = 'cross_language'` edges from protoFileId -> each code file
    await new ReverseDepsStage().execute(makeCtx(), 'build');
    const crossDeps = db.prepare(
      "SELECT file_id, dependent_id, dep_kind FROM reverse_deps WHERE dep_kind = 'cross_language' ORDER BY dependent_id",
    ).all() as Array<{ file_id: number; dependent_id: number; dep_kind: string }>;

    expect(crossDeps).toEqual([
      { file_id: protoFileId, dependent_id: goFileId, dep_kind: 'cross_language' },
      { file_id: protoFileId, dependent_id: tsFileId, dep_kind: 'cross_language' },
      { file_id: protoFileId, dependent_id: pyFileId, dep_kind: 'cross_language' },
      { file_id: protoFileId, dependent_id: genGoFileId, dep_kind: 'cross_language' },
    ]);
  });
});

// ─── CrossLanguageBridgeStage: FFI Bindings ──────────────────────────────────

describe('CrossLanguageBridgeStage — FFI bindings', () => {
  it('links Rust #[no_mangle] pub extern "C" exports to Python ctypes, Go cgo, and C# DllImport', async () => {
    const rustSrc = [
      '#[no_mangle]',
      'pub extern "C" fn compute_checksum(x: i32) -> i32 {',
      '    x * 31',
      '}',
      '',
      '#[pyfunction]',
      'pub fn py_fast_encode(v: i32) -> i32 { v }',
      '',
      '#[napi]',
      'pub fn format_currency(cents: i64) -> String { cents.to_string() }',
    ].join('\n');
    const rustFileId = insertFile('/repo/native/src/lib.rs', 'rust', rustSrc);
    const rustExportSym = insertSymbol({
      fileId: rustFileId,
      name: 'compute_checksum',
      kind: 'function',
      startLine: 1,
      endLine: 3,
    });
    const rustPyo3Sym = insertSymbol({
      fileId: rustFileId,
      name: 'py_fast_encode',
      kind: 'function',
      startLine: 6,
      endLine: 6,
    });
    const rustNapiSym = insertSymbol({
      fileId: rustFileId,
      name: 'format_currency',
      kind: 'function',
      startLine: 9,
      endLine: 9,
    });

    const pySrc = [
      'import ctypes',
      'lib = ctypes.CDLL("libnative.so")',
      'def verify(x):',
      '    return lib.compute_checksum(x)',
      'def encode(v):',
      '    return py_fast_encode(v)',
    ].join('\n');
    const pyFileId = insertFile('/repo/py/checksum.py', 'python', pySrc);
    const pyVerifySym = insertSymbol({
      fileId: pyFileId,
      name: 'verify',
      kind: 'function',
      startLine: 2,
      endLine: 3,
    });
    const pyEncodeSym = insertSymbol({
      fileId: pyFileId,
      name: 'encode',
      kind: 'function',
      startLine: 4,
      endLine: 5,
    });

    const goSrc = [
      'package bridge',
      '/* #include "native.h" */',
      'import "C"',
      'func Checksum(x int) int {',
      '    return int(C.compute_checksum(C.int(x)))',
      '}',
    ].join('\n');
    const goFileId = insertFile('/repo/go/bridge.go', 'go', goSrc);
    const goChecksumSym = insertSymbol({
      fileId: goFileId,
      name: 'Checksum',
      kind: 'function',
      startLine: 3,
      endLine: 5,
    });

    const csSrc = [
      'using System.Runtime.InteropServices;',
      'public static class Native {',
      '  [DllImport("libnative.dll", EntryPoint = "compute_checksum")]',
      '  public static extern int ComputeChecksum(int x);',
      '}',
    ].join('\n');
    const csFileId = insertFile('/repo/dotnet/Native.cs', 'csharp', csSrc);
    const csExternSym = insertSymbol({
      fileId: csFileId,
      name: 'ComputeChecksum',
      kind: 'method',
      startLine: 3,
      endLine: 3,
    });

    const tsSrc = [
      'import { formatCurrency } from "native-addon";',
      'export function renderPrice(cents: number): string {',
      '  return formatCurrency(cents);',
      '}',
    ].join('\n');
    const tsFileId = insertFile('/repo/web/price.ts', 'typescript', tsSrc);
    const tsRenderSym = insertSymbol({
      fileId: tsFileId,
      name: 'renderPrice',
      kind: 'function',
      startLine: 1,
      endLine: 3,
    });

    await new CrossLanguageBridgeStage().execute(makeCtx(), 'build');

    const ffiRels = db.prepare(
      `SELECT file_id, source_symbol_id, target_symbol_id, relationship_type, resolution_method
       FROM effective_symbol_relationships
       WHERE resolution_method = 'ffi_binding'`,
    ).all() as Array<{
      file_id: number;
      source_symbol_id: number | null;
      target_symbol_id: number;
      relationship_type: string;
      resolution_method: string;
    }>;

    expect(ffiRels).toContainEqual({
      file_id: pyFileId,
      source_symbol_id: pyVerifySym,
      target_symbol_id: rustExportSym,
      relationship_type: 'ffi_binds',
      resolution_method: 'ffi_binding',
    });
    expect(ffiRels).toContainEqual({
      file_id: pyFileId,
      source_symbol_id: pyEncodeSym,
      target_symbol_id: rustPyo3Sym,
      relationship_type: 'ffi_binds',
      resolution_method: 'ffi_binding',
    });
    expect(ffiRels).toContainEqual({
      file_id: goFileId,
      source_symbol_id: goChecksumSym,
      target_symbol_id: rustExportSym,
      relationship_type: 'ffi_binds',
      resolution_method: 'ffi_binding',
    });
    expect(ffiRels).toContainEqual({
      file_id: csFileId,
      source_symbol_id: csExternSym,
      target_symbol_id: rustExportSym,
      relationship_type: 'ffi_binds',
      resolution_method: 'ffi_binding',
    });
    expect(ffiRels).toContainEqual({
      file_id: tsFileId,
      source_symbol_id: tsRenderSym,
      target_symbol_id: rustNapiSym,
      relationship_type: 'ffi_binds',
      resolution_method: 'ffi_binding',
    });

    // Enclosing callers also produce `symbol_refs` with `call_kind = 'ffi'`
    const ffiRefs = db.prepare(
      `SELECT caller_id, callee_id, call_kind, resolution_method
       FROM effective_symbol_refs
       WHERE resolution_method = 'ffi_binding'`,
    ).all() as Array<{
      caller_id: number;
      callee_id: number;
      call_kind: string;
      resolution_method: string;
    }>;

    expect(ffiRefs).toContainEqual({
      caller_id: pyVerifySym,
      callee_id: rustExportSym,
      call_kind: 'ffi',
      resolution_method: 'ffi_binding',
    });
    expect(ffiRefs).toContainEqual({
      caller_id: goChecksumSym,
      callee_id: rustExportSym,
      call_kind: 'ffi',
      resolution_method: 'ffi_binding',
    });
    expect(ffiRefs).toContainEqual({
      caller_id: csExternSym,
      callee_id: rustExportSym,
      call_kind: 'ffi',
      resolution_method: 'ffi_binding',
    });
    expect(ffiRefs).toContainEqual({
      caller_id: tsRenderSym,
      callee_id: rustNapiSym,
      call_kind: 'ffi',
      resolution_method: 'ffi_binding',
    });

    // ReverseDepsStage records `cross_language` edges in build mode and update mode
    await new ReverseDepsStage().execute(makeCtx(), 'build');
    const deps = db.prepare(
      "SELECT file_id, dependent_id FROM reverse_deps WHERE dep_kind = 'cross_language' ORDER BY dependent_id",
    ).all() as Array<{ file_id: number; dependent_id: number }>;

    expect(deps).toEqual([
      { file_id: rustFileId, dependent_id: pyFileId },
      { file_id: rustFileId, dependent_id: goFileId },
      { file_id: rustFileId, dependent_id: csFileId },
      { file_id: rustFileId, dependent_id: tsFileId },
    ]);

    // Update mode refreshes cross-language reverse deps for changed files
    await new ReverseDepsStage().execute(
      makeCtx({ changedFiles: ['/repo/go/bridge.go'] }),
      'update',
    );
    const depsAfterUpdate = db.prepare(
      "SELECT file_id, dependent_id FROM reverse_deps WHERE dep_kind = 'cross_language' AND dependent_id = ?",
    ).all(goFileId) as Array<{ file_id: number; dependent_id: number }>;
    expect(depsAfterUpdate).toEqual([{ file_id: rustFileId, dependent_id: goFileId }]);
  });

  it('links Java native methods to C JNI implementations and Rust extern "C" imports to non-static C functions', async () => {
    const cJniSrc = [
      '#include <jni.h>',
      'JNIEXPORT jint JNICALL Java_com_acme_NativeCrypto_hashBytes(JNIEnv *env, jclass cls, jint x) {',
      '  return x ^ 0x5A;',
      '}',
      'int c_mix_hash(int a, int b) {',
      '  return a ^ b;',
      '}',
      'static int internal_only(int x) {',
      '  return x;',
      '}',
    ].join('\n');
    const cFileId = insertFile('/repo/jni/crypto.c', 'c', cJniSrc);
    const jniExportSym = insertSymbol({
      fileId: cFileId,
      name: 'Java_com_acme_NativeCrypto_hashBytes',
      kind: 'function',
      startLine: 1,
      endLine: 3,
    });
    const cMixSym = insertSymbol({
      fileId: cFileId,
      name: 'c_mix_hash',
      kind: 'function',
      startLine: 4,
      endLine: 6,
    });
    insertSymbol({
      fileId: cFileId,
      name: 'internal_only',
      kind: 'function',
      startLine: 7,
      endLine: 9,
      isExported: 0,
    });

    const javaSrc = [
      'package com.acme;',
      'public class NativeCrypto {',
      '  public static native int hashBytes(int x);',
      '}',
    ].join('\n');
    const javaFileId = insertFile('/repo/java/NativeCrypto.java', 'java', javaSrc);
    const javaNativeSym = insertSymbol({
      fileId: javaFileId,
      name: 'hashBytes',
      kind: 'method',
      startLine: 2,
      endLine: 2,
    });

    const rustConsumerSrc = [
      'extern "C" {',
      '  fn c_mix_hash(a: i32, b: i32) -> i32;',
      '  fn internal_only(x: i32) -> i32;',
      '}',
      'pub fn run_mix(a: i32, b: i32) -> i32 {',
      '  unsafe { c_mix_hash(a, b) }',
      '}',
    ].join('\n');
    const rustConsumerFileId = insertFile('/repo/rust/src/ffi.rs', 'rust', rustConsumerSrc);
    const rustCallerSym = insertSymbol({
      fileId: rustConsumerFileId,
      name: 'run_mix',
      kind: 'function',
      startLine: 4,
      endLine: 6,
    });

    await new CrossLanguageBridgeStage().execute(makeCtx(), 'build');

    const ffiRels = db.prepare(
      `SELECT file_id, source_symbol_id, target_symbol_id, relationship_type
       FROM effective_symbol_relationships
       WHERE resolution_method = 'ffi_binding'`,
    ).all() as Array<{
      file_id: number;
      source_symbol_id: number | null;
      target_symbol_id: number;
      relationship_type: string;
    }>;

    // Java native -> C JNI export
    expect(ffiRels).toContainEqual({
      file_id: javaFileId,
      source_symbol_id: javaNativeSym,
      target_symbol_id: jniExportSym,
      relationship_type: 'ffi_binds',
    });

    // Rust extern "C" -> non-static C function (and NOT static `internal_only`)
    expect(ffiRels).toContainEqual({
      file_id: rustConsumerFileId,
      source_symbol_id: null,
      target_symbol_id: cMixSym,
      relationship_type: 'ffi_binds',
    });
    expect(ffiRels.some((r) => r.file_id === rustConsumerFileId && r.target_symbol_id !== cMixSym)).toBe(false);

    // Enclosing Rust caller `run_mix` gets a `symbol_refs` FFI call edge
    const rustRefs = db.prepare(
      `SELECT caller_id, callee_id, call_kind
       FROM effective_symbol_refs
       WHERE file_id = ? AND resolution_method = 'ffi_binding'`,
    ).all(rustConsumerFileId) as Array<{ caller_id: number; callee_id: number; call_kind: string }>;
    expect(rustRefs).toEqual([
      { caller_id: rustCallerSym, callee_id: cMixSym, call_kind: 'ffi' },
    ]);
  });
});

// ─── Idempotency & Ambiguous-Name Safety ─────────────────────────────────────

describe('CrossLanguageBridgeStage — idempotency and ambiguity safety', () => {
  it('produces zero duplicate symbols, relationships, or refs on repeated executions', async () => {
    insertFile(
      '/repo/proto/auth.proto',
      'protobuf',
      'service AuthService { rpc Login(LoginReq) returns (LoginRes); }\nmessage LoginReq {}',
    );
    const tsFileId = insertFile(
      '/repo/ts/auth.ts',
      'typescript',
      'class AuthServiceClient { login() {} }\n',
    );
    const clientSym = insertSymbol({
      fileId: tsFileId,
      name: 'AuthServiceClient',
      kind: 'class',
      startLine: 0,
      endLine: 0,
    });
    insertSymbol({
      fileId: tsFileId,
      name: 'login',
      kind: 'method',
      startLine: 0,
      endLine: 0,
      parentSymbolId: clientSym,
    });

    const rustFileId = insertFile(
      '/repo/native/auth.rs',
      'rust',
      '#[no_mangle]\npub extern "C" fn verify_token(x: i32) -> i32 { x }\n',
    );
    insertSymbol({
      fileId: rustFileId,
      name: 'verify_token',
      kind: 'function',
      startLine: 1,
      endLine: 1,
    });
    const pyFileId = insertFile(
      '/repo/py/auth.py',
      'python',
      'lib = CDLL("libauth.so")\ndef check(x):\n    return lib.verify_token(x)\n',
    );
    insertSymbol({
      fileId: pyFileId,
      name: 'check',
      kind: 'function',
      startLine: 1,
      endLine: 2,
    });

    const stage = new CrossLanguageBridgeStage();
    await stage.execute(makeCtx(), 'build');

    const snapshot = () => ({
      symbols: (db.prepare('SELECT COUNT(*) AS c FROM effective_symbols').get() as { c: number }).c,
      rels: (db.prepare('SELECT COUNT(*) AS c FROM effective_symbol_relationships').get() as { c: number }).c,
      refs: (db.prepare('SELECT COUNT(*) AS c FROM effective_symbol_refs').get() as { c: number }).c,
    });

    const first = snapshot();
    expect(first.rels).toBeGreaterThan(0);
    expect(first.refs).toBeGreaterThan(0);

    // Re-run in build mode and update mode
    await stage.execute(makeCtx(), 'build');
    expect(snapshot()).toEqual(first);

    await stage.execute(makeCtx(), 'update');
    expect(snapshot()).toEqual(first);
  });

  it('skips ambiguous IDL and FFI targets unless disambiguated by a library hint', async () => {
    // Two different Protobuf files define `message Status` and `message Id` (short 2-char name)
    insertFile('/repo/proto/a.proto', 'protobuf', 'message Status { int32 code = 1; }\nmessage Id { string v = 1; }');
    insertFile('/repo/proto/b.proto', 'protobuf', 'message Status { string text = 1; }');

    const tsFileId = insertFile('/repo/src/models.ts', 'typescript', 'export interface Status {}\nexport interface Id {}\n');
    insertSymbol({ fileId: tsFileId, name: 'Status', kind: 'interface', startLine: 0, endLine: 0 });
    insertSymbol({ fileId: tsFileId, name: 'Id', kind: 'interface', startLine: 1, endLine: 1 });

    // Two Rust crates export `compute`
    const alphaFileId = insertFile(
      '/repo/crates/alpha/lib.rs',
      'rust',
      '#[no_mangle]\npub extern "C" fn compute(x: i32) -> i32 { x }\n',
    );
    const alphaSym = insertSymbol({
      fileId: alphaFileId,
      name: 'compute',
      kind: 'function',
      startLine: 1,
      endLine: 1,
    });
    const betaFileId = insertFile(
      '/repo/crates/beta/lib.rs',
      'rust',
      '#[no_mangle]\npub extern "C" fn compute(x: i32) -> i32 { x + 1 }\n',
    );
    insertSymbol({
      fileId: betaFileId,
      name: 'compute',
      kind: 'function',
      startLine: 1,
      endLine: 1,
    });

    // Unhinted Rust import of `compute` is ambiguous -> must NOT guess
    const unhintedFileId = insertFile(
      '/repo/consumer/unhinted.rs',
      'rust',
      'extern "C" { fn compute(x: i32) -> i32; }\npub fn run() { unsafe { compute(1); } }\n',
    );
    insertSymbol({ fileId: unhintedFileId, name: 'run', kind: 'function', startLine: 1, endLine: 1 });

    // Hinted Python import with `libalpha.so` disambiguates to `crates/alpha/lib.rs`
    const hintedFileId = insertFile(
      '/repo/consumer/hinted.py',
      'python',
      'lib = CDLL("libalpha.so")\ndef call_alpha():\n    return lib.compute(1)\n',
    );
    const callAlphaSym = insertSymbol({
      fileId: hintedFileId,
      name: 'call_alpha',
      kind: 'function',
      startLine: 1,
      endLine: 2,
    });

    await new CrossLanguageBridgeStage().execute(makeCtx(), 'build');

    // Ambiguous `Status` and short `Id` must produce zero IDL links
    const idlRels = db.prepare(
      "SELECT * FROM effective_symbol_relationships WHERE resolution_method = 'idl_contract'",
    ).all();
    expect(idlRels).toEqual([]);

    // Unhinted `compute` must produce zero FFI links; hinted `libalpha.so` links uniquely to `alphaSym`
    const ffiRels = db.prepare(
      `SELECT file_id, source_symbol_id, target_symbol_id
       FROM effective_symbol_relationships
       WHERE resolution_method = 'ffi_binding'`,
    ).all() as Array<{ file_id: number; source_symbol_id: number | null; target_symbol_id: number }>;
    expect(ffiRels).toEqual([
      { file_id: hintedFileId, source_symbol_id: callAlphaSym, target_symbol_id: alphaSym },
    ]);
  });
});
