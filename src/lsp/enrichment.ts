import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  LspClient,
  type LspClientOptions,
  type LspPosition,
  type LspServerCommand,
  type DocumentSymbol,
  type CallHierarchyItem,
  type CallHierarchyOutgoingCall,
  type CallHierarchyIncomingCall,
  type SemanticTokensResult,
  type ServerCapabilities,
} from './client.js';
import type { EffectiveLspSettings } from './config.js';
import { resolveLspServerRegistry, type ResolvedLspServerCommand } from './registry.js';
import { extractReturnType, type ResolvedTypeMetadata } from '../enrichment-types.js';
import { resolveApprovedCommandCwd } from '../execution-policy.js';

export type { ResolvedTypeMetadata } from '../enrichment-types.js';
export type {
  DocumentSymbol,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  CallHierarchyIncomingCall,
  SemanticTokensResult,
  ServerCapabilities,
} from './client.js';

export interface LspEnrichmentTarget {
  line: number;
  character: number;
}

export interface LspEnrichmentRequest {
  filePath: string;
  language: string;
  source: string;
  targets: readonly LspEnrichmentTarget[];
  unitRoot?: string;
  unitKey?: string;
}

export interface LspClientLike {
  start(): Promise<void>;
  close(): Promise<void>;
  didOpen(document: { uri: string; languageId: string; version: number; text: string }): void;
  didChange?(document: { uri: string; version: number }, changes: Array<{ text: string }>): void;
  didClose(document: { uri: string }): void;
  hover(document: { uri: string }, position: LspPosition): Promise<unknown>;
  definition(document: { uri: string }, position: LspPosition): Promise<unknown>;
  documentSymbol?(document: { uri: string }): Promise<DocumentSymbol[]>;
  prepareCallHierarchy?(document: { uri: string }, position: LspPosition): Promise<CallHierarchyItem[]>;
  callHierarchyOutgoing?(item: CallHierarchyItem): Promise<CallHierarchyOutgoingCall[]>;
  callHierarchyIncoming?(item: CallHierarchyItem): Promise<CallHierarchyIncomingCall[]>;
  semanticTokensFull?(document: { uri: string }): Promise<SemanticTokensResult | null>;
  readonly serverCapabilities?: ServerCapabilities;
}

export type LspClientFactory = (server: LspServerCommand, options: LspClientOptions) => LspClientLike;

export interface LspServerRunDiagnostic {
  language: string;
  command: string;
  status: 'succeeded' | 'failed' | 'unavailable';
  attempted: boolean;
  message?: string;
  unitKey?: string;
  unitRoot?: string;
}

const defaultClientFactory: LspClientFactory = (server, options) => new LspClient(server, options);

/**
 * Maximum number of LSP hover+definition request pairs to keep in-flight
 * concurrently.  The LSP JSON-RPC protocol supports pipelining, so the
 * server can process many requests in parallel.  A moderate cap avoids
 * flooding servers that serialize internally.
 */
const LSP_CONCURRENCY_LIMIT = 30;

interface OpenDocumentState {
  languageId: string;
  source: string;
  references: number;
  released: Promise<void>;
  resolveReleased: () => void;
}

interface ClientStartOutcome {
  command: string;
  status: 'succeeded' | 'failed' | 'unavailable';
  attempted: boolean;
  message?: string;
}

export class LspEnrichmentCoordinator {
  private readonly rootDir: string;
  private readonly resolvedServers: Record<string, ResolvedLspServerCommand>;
  private readonly clientFactory: LspClientFactory;
  private readonly processEnv: NodeJS.ProcessEnv;
  private readonly clients = new Map<string, Promise<LspClientLike | null>>();
  private readonly clientOutcomes = new Map<string, Promise<ClientStartOutcome>>();
  private readonly startedClients = new Set<LspClientLike>();
  private readonly diagnostics = new Map<string, LspServerRunDiagnostic>();
  private readonly openDocuments = new WeakMap<LspClientLike, Map<string, OpenDocumentState>>();

  constructor(
    private readonly settings: EffectiveLspSettings,
    rootDir: string,
    clientFactory: LspClientFactory = defaultClientFactory,
    processEnv: NodeJS.ProcessEnv = process.env,
  ) {
    this.rootDir = resolve(rootDir);
    this.clientFactory = clientFactory;
    this.processEnv = processEnv;
    this.resolvedServers = resolveLspServerRegistry(settings.servers, processEnv);
  }

  /**
   * Deterministic server-process grouping key for a language within a unit.
   * Languages backed by the same command/args/cwd inside the same unit root
   * share a single LSP server process (e.g., TS+JS or C+C++).
   */
  getServerGroupKey(language: string, unitRoot?: string): string {
    const effectiveUnitRoot = this.resolveUnitRoot(unitRoot);
    const server = this.resolvedServers[language];
    const serverCommandKey = server
      ? JSON.stringify([server.resolvedPath ?? server.command, server.args, server.cwd ?? ''])
      : JSON.stringify(['(unconfigured)', language]);
    return JSON.stringify([serverCommandKey, effectiveUnitRoot]);
  }

  async start(languages: Iterable<string>, unitRoot?: string, unitKey?: string): Promise<void> {
    if (!this.settings.enabled) return;
    const uniqueLanguages = new Set(languages);
    for (const language of uniqueLanguages) {
      await this.getClient(language, unitRoot, unitKey);
    }
  }

  /**
   * Close and remove the active LSP client for a `(serverCommand, unitRoot)`
   * group while retaining its startup diagnostics for run provenance.
   */
  async disposeUnitServer(language: string, unitRoot?: string): Promise<void> {
    const effectiveUnitRoot = this.resolveUnitRoot(unitRoot);
    const clientKey = this.getServerGroupKey(language, effectiveUnitRoot);
    const clientPromise = this.clients.get(clientKey);
    this.clients.delete(clientKey);
    this.clientOutcomes.delete(clientKey);
    if (!clientPromise) return;

    let client: LspClientLike | null = null;
    try {
      client = await clientPromise;
    } catch {
      client = null;
    }
    if (!client) return;
    this.startedClients.delete(client);
    try {
      await client.close();
    } catch {
      // Ignore close failures so pooled disposal does not abort other units.
    }
  }

  async dispose(): Promise<void> {
    const closeTasks = [...this.startedClients].map((client) => client.close());
    await Promise.allSettled(closeTasks);
    this.startedClients.clear();
    this.clients.clear();
    this.clientOutcomes.clear();
  }

  /** Snapshot language-server availability/startup outcomes for provenance. */
  getDiagnostics(): LspServerRunDiagnostic[] {
    return [...this.diagnostics.values()]
      .map((diagnostic) => ({ ...diagnostic }))
      .sort((left, right) =>
        left.language.localeCompare(right.language)
        || (left.unitRoot ?? '').localeCompare(right.unitRoot ?? '')
        || (left.unitKey ?? '').localeCompare(right.unitKey ?? ''),
      );
  }

  async enrich(request: LspEnrichmentRequest): Promise<Array<ResolvedTypeMetadata | null>> {
    const empty = request.targets.map(() => null);
    if (!this.settings.enabled || request.targets.length === 0) {
      return empty;
    }

    const client = await this.getClient(request.language, request.unitRoot, request.unitKey);
    if (!client) {
      return empty;
    }

    const uri = pathToFileURL(request.filePath).toString();
    const document = { uri };
    try {
      return await this.withOpenDocument(
        client,
        { uri, languageId: request.language, source: request.source },
        async () => {
          // Batch-pipeline all targets: fire hover+definition for each target
          // concurrently (up to LSP_CONCURRENCY_LIMIT in-flight requests) to
          // maximise throughput instead of waiting for each round-trip serially.
          const enrichOne = async (target: LspEnrichmentTarget): Promise<ResolvedTypeMetadata | null> => {
            const position = {
              line: Math.max(0, target.line),
              character: Math.max(0, target.character),
            };
            // Fire hover and definition in parallel for the same position.
            const [hoverSettled, defSettled] = await Promise.allSettled([
              client.hover(document, position),
              client.definition(document, position),
            ]);
            const hoverResult = hoverSettled.status === 'fulfilled' ? hoverSettled.value : undefined;
            const definitionResult = defSettled.status === 'fulfilled' ? defSettled.value : undefined;
            const metadata = toResolvedTypeMetadata(hoverResult, definitionResult);
            return hasResolvedTypeMetadata(metadata) ? metadata : null;
          };

          // Process targets in concurrent batches to avoid overwhelming the server.
          const results: Array<ResolvedTypeMetadata | null> = new Array(request.targets.length).fill(null);
          for (let start = 0; start < request.targets.length; start += LSP_CONCURRENCY_LIMIT) {
            const end = Math.min(start + LSP_CONCURRENCY_LIMIT, request.targets.length);
            const batch = request.targets.slice(start, end);
            const batchResults = await Promise.all(batch.map(enrichOne));
            for (let j = 0; j < batchResults.length; j++) {
              results[start + j] = batchResults[j]!;
            }
          }
          return results;
        },
      );
    } catch {
      return empty;
    }
  }

  private resolveUnitRoot(unitRoot?: string): string {
    return unitRoot ? resolve(unitRoot) : this.rootDir;
  }

  private recordDiagnostic(
    language: string,
    effectiveUnitRoot: string,
    unitKey: string | undefined,
    outcome: ClientStartOutcome,
  ): void {
    const diagKey = `${language}\0${effectiveUnitRoot}`;
    const existing = this.diagnostics.get(diagKey);
    const resolvedUnitKey = unitKey ?? existing?.unitKey;
    this.diagnostics.set(diagKey, {
      language,
      command: outcome.command,
      status: outcome.status,
      attempted: outcome.attempted,
      ...(outcome.message !== undefined && { message: outcome.message }),
      ...(resolvedUnitKey !== undefined && { unitKey: resolvedUnitKey }),
      unitRoot: effectiveUnitRoot,
    });
  }

  private async getClient(
    language: string,
    unitRoot?: string,
    unitKey?: string,
  ): Promise<LspClientLike | null> {
    const effectiveUnitRoot = this.resolveUnitRoot(unitRoot);
    const clientKey = this.getServerGroupKey(language, effectiveUnitRoot);
    const existing = this.clients.get(clientKey);
    if (existing) {
      const outcomePromise = this.clientOutcomes.get(clientKey);
      if (outcomePromise) {
        const [client, outcome] = await Promise.all([existing, outcomePromise]);
        this.recordDiagnostic(language, effectiveUnitRoot, unitKey, outcome);
        return client;
      }
      return existing;
    }

    const server = this.resolvedServers[language];
    if (this.settings.allowServerExecution !== true) {
      const outcome: ClientStartOutcome = {
        command: server?.command ?? '(not configured)',
        status: 'unavailable',
        attempted: false,
        message: 'language-server execution is disabled by host policy',
      };
      this.recordDiagnostic(language, effectiveUnitRoot, unitKey, outcome);
      this.clients.set(clientKey, Promise.resolve(null));
      this.clientOutcomes.set(clientKey, Promise.resolve(outcome));
      return null;
    }
    if (!server || !server.available) {
      const outcome: ClientStartOutcome = {
        command: server?.command ?? '(not configured)',
        status: 'unavailable',
        attempted: false,
        message: 'language-server executable is unavailable',
      };
      this.recordDiagnostic(language, effectiveUnitRoot, unitKey, outcome);
      this.clients.set(clientKey, Promise.resolve(null));
      this.clientOutcomes.set(clientKey, Promise.resolve(outcome));
      return null;
    }

    let resolveOutcome!: (outcome: ClientStartOutcome) => void;
    const outcomePromise = new Promise<ClientStartOutcome>((resolveFn) => {
      resolveOutcome = resolveFn;
    });
    const clientPromise = this.createAndStartClient(server, effectiveUnitRoot)
      .then((client) => {
        const outcome: ClientStartOutcome = {
          command: server.command,
          status: 'succeeded',
          attempted: true,
        };
        this.recordDiagnostic(language, effectiveUnitRoot, unitKey, outcome);
        resolveOutcome(outcome);
        return client;
      })
      .catch((error: unknown) => {
        const outcome: ClientStartOutcome = {
          command: server.command,
          status: 'failed',
          attempted: true,
          message: error instanceof Error ? error.message : String(error),
        };
        this.recordDiagnostic(language, effectiveUnitRoot, unitKey, outcome);
        resolveOutcome(outcome);
        return null;
      });
    this.clients.set(clientKey, clientPromise);
    this.clientOutcomes.set(clientKey, outcomePromise);
    return clientPromise;
  }

  /**
   * Get the symbol tree for a file via `textDocument/documentSymbol`.
   * Returns empty array if the server doesn't support documentSymbol.
   */
  async documentSymbol(
    filePath: string,
    language: string,
    source: string,
    unitRoot?: string,
    unitKey?: string,
  ): Promise<DocumentSymbol[]> {
    if (!this.settings.enabled) return [];
    const client = await this.getClient(language, unitRoot, unitKey);
    if (!client?.documentSymbol) return [];

    const uri = pathToFileURL(filePath).toString();
    try {
      return await this.withOpenDocument(
        client,
        { uri, languageId: language, source },
        () => client.documentSymbol!({ uri }),
      );
    } catch {
      return [];
    }
  }

  /**
   * Get outgoing calls from a symbol at a given position.
   * Two-step: prepareCallHierarchy → callHierarchyOutgoing.
   */
  async outgoingCalls(
    filePath: string,
    language: string,
    source: string,
    position: LspPosition,
    unitRoot?: string,
    unitKey?: string,
  ): Promise<CallHierarchyOutgoingCall[]> {
    if (!this.settings.enabled) return [];
    const client = await this.getClient(language, unitRoot, unitKey);
    if (!client?.prepareCallHierarchy || !client?.callHierarchyOutgoing) return [];

    const uri = pathToFileURL(filePath).toString();
    try {
      return await this.withOpenDocument(
        client,
        { uri, languageId: language, source },
        async () => {
          const items = await client.prepareCallHierarchy!({ uri }, position);
          if (items.length === 0) return [];
          // Get outgoing calls from the first (primary) item
          return client.callHierarchyOutgoing!(items[0]!);
        },
      );
    } catch {
      return [];
    }
  }

  /**
   * Get full semantic tokens for a file.
   */
  async semanticTokens(
    filePath: string,
    language: string,
    source: string,
    unitRoot?: string,
    unitKey?: string,
  ): Promise<SemanticTokensResult | null> {
    if (!this.settings.enabled) return null;
    const client = await this.getClient(language, unitRoot, unitKey);
    if (!client?.semanticTokensFull) return null;

    const uri = pathToFileURL(filePath).toString();
    try {
      return await this.withOpenDocument(
        client,
        { uri, languageId: language, source },
        () => client.semanticTokensFull!({ uri }),
      );
    } catch {
      return null;
    }
  }

  /**
   * Get the server capabilities for a language.
   * Returns null if no client is available for the language.
   */
  async getServerCapabilities(
    language: string,
    unitRoot?: string,
    unitKey?: string,
  ): Promise<ServerCapabilities | null> {
    const client = await this.getClient(language, unitRoot, unitKey);
    return client?.serverCapabilities ?? null;
  }

  private async createAndStartClient(
    server: ResolvedLspServerCommand,
    effectiveUnitRoot: string,
  ): Promise<LspClientLike> {
    const processCwd = server.cwd
      ? resolveApprovedCommandCwd(this.rootDir, server.cwd, this.settings.allowedCwdRoots)
      : resolveApprovedCommandCwd(this.rootDir, effectiveUnitRoot, this.settings.allowedCwdRoots);
    const rootUri = pathToFileURL(effectiveUnitRoot).toString();
    const client = this.clientFactory(
      {
        command: server.resolvedPath ?? server.command,
        args: [...server.args],
      },
      {
        rootUri,
        processCwd,
        requestTimeoutMs: this.settings.requestTimeoutMs,
        processEnv: this.processEnv,
      },
    );
    await client.start();
    this.startedClients.add(client);
    return client;
  }

  private async withOpenDocument<T>(
    client: LspClientLike,
    document: { uri: string; languageId: string; source: string },
    operation: () => Promise<T>,
  ): Promise<T> {
    const release = await this.acquireDocument(client, document);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async acquireDocument(
    client: LspClientLike,
    document: { uri: string; languageId: string; source: string },
  ): Promise<() => void> {
    let documents = this.openDocuments.get(client);
    if (!documents) {
      documents = new Map();
      this.openDocuments.set(client, documents);
    }

    while (true) {
      const existing = documents.get(document.uri);
      if (!existing) {
        let resolveReleased!: () => void;
        const released = new Promise<void>((resolve) => { resolveReleased = resolve; });
        client.didOpen({
          uri: document.uri,
          languageId: document.languageId,
          version: 1,
          text: document.source,
        });
        const state: OpenDocumentState = {
          languageId: document.languageId,
          source: document.source,
          references: 1,
          released,
          resolveReleased,
        };
        documents.set(document.uri, state);
        return this.createDocumentRelease(client, documents, document.uri, state);
      }

      if (existing.languageId === document.languageId && existing.source === document.source) {
        existing.references++;
        return this.createDocumentRelease(client, documents, document.uri, existing);
      }

      // Different snapshots for one URI must not race. Wait for all users of
      // the current snapshot to close it, then open the requested snapshot.
      await existing.released;
    }
  }

  private createDocumentRelease(
    client: LspClientLike,
    documents: Map<string, OpenDocumentState>,
    uri: string,
    state: OpenDocumentState,
  ): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.references--;
      if (state.references > 0) return;
      try {
        client.didClose({ uri });
      } catch {
        // Ignore didClose transport failures so indexing can continue.
      } finally {
        if (documents.get(uri) === state) documents.delete(uri);
        state.resolveReleased();
      }
    };
  }
}

export function hasResolvedTypeMetadata(metadata: ResolvedTypeMetadata): boolean {
  return Boolean(
    metadata.resolvedTypeSignature
      || metadata.resolvedReturnType
      || metadata.definitionUri
      || metadata.definitionPath
      || metadata.definitionLine !== null,
  );
}

interface DefinitionLocation {
  uri: string | null;
  line: number | null;
  character: number | null;
}

function toResolvedTypeMetadata(hoverResult: unknown, definitionResult: unknown): ResolvedTypeMetadata {
  const resolvedTypeSignature = extractHoverText(hoverResult);
  const resolvedReturnType = extractReturnType(resolvedTypeSignature);
  const location = extractDefinitionLocation(definitionResult);
  return {
    resolvedTypeSignature,
    resolvedReturnType,
    definitionUri: location.uri,
    definitionPath: definitionUriToPath(location.uri),
    definitionLine: location.line,
    definitionCharacter: location.character,
  };
}

function extractHoverText(hoverResult: unknown): string | null {
  if (!isRecord(hoverResult)) return null;
  const contents = hoverResult.contents;
  const collected = extractHoverContentValue(contents);
  if (!collected) return null;
  const normalized = collected.replace(/```[a-z0-9_+-]*\n/giu, '').replace(/```/gu, '').trim();
  return normalized.length > 0 ? normalized : null;
}

function extractHoverContentValue(contents: unknown): string | null {
  if (typeof contents === 'string') {
    return contents;
  }
  if (Array.isArray(contents)) {
    const entries = contents
      .map((entry) => extractHoverContentValue(entry))
      .filter((entry): entry is string => Boolean(entry && entry.trim().length > 0));
    return entries.length > 0 ? entries.join('\n') : null;
  }
  if (isRecord(contents) && typeof contents.value === 'string') {
    return contents.value;
  }
  return null;
}

function extractDefinitionLocation(definitionResult: unknown): DefinitionLocation {
  const empty: DefinitionLocation = { uri: null, line: null, character: null };
  if (!definitionResult) return empty;

  if (Array.isArray(definitionResult)) {
    for (const entry of definitionResult) {
      const loc = extractDefinitionLocation(entry);
      if (loc.uri) return loc;
    }
    return empty;
  }

  if (!isRecord(definitionResult)) return empty;

  // LSP Location: { uri, range: { start: { line, character } } }
  if (typeof definitionResult.uri === 'string') {
    const pos = extractRangeStart(definitionResult.range);
    return { uri: definitionResult.uri, line: pos.line, character: pos.character };
  }

  // LSP LocationLink: { targetUri, targetRange / targetSelectionRange }
  if (typeof definitionResult.targetUri === 'string') {
    const range = definitionResult.targetSelectionRange ?? definitionResult.targetRange;
    const pos = extractRangeStart(range);
    return { uri: definitionResult.targetUri, line: pos.line, character: pos.character };
  }

  return empty;
}

function extractRangeStart(range: unknown): { line: number | null; character: number | null } {
  if (!isRecord(range)) return { line: null, character: null };
  const start = range.start;
  if (!isRecord(start)) return { line: null, character: null };
  return {
    line: typeof start.line === 'number' ? start.line : null,
    character: typeof start.character === 'number' ? start.character : null,
  };
}

function definitionUriToPath(uri: string | null): string | null {
  if (!uri || !uri.startsWith('file://')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
