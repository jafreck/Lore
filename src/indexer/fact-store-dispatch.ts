import type { Database } from '../db/schema.js';
import type { EdgeFact, SymbolKey } from '../services/contracts.js';
import type { VirtualDispatchMapping } from './fact-writer.js';
import { symbolDependencyTokens, symbolToken } from './fact-store-keys.js';

export type DispatchEdge = Extract<EdgeFact, { kind: 'dispatch' }>;
type SymbolResolver = (key: SymbolKey) => number | undefined;
interface Dispatch { edge: DispatchEdge; interfaceId?: number; concreteId?: number }

/** Run-local dependency index for dispatch rules; completed rules stay active for future calls. */
export class DispatchFacts {
  private readonly rules = new Map<string, Dispatch>();
  private readonly dependencies = new Map<string, Set<Dispatch>>();
  private readonly byId = new Map<number, Set<Dispatch>>();
  private readonly materialized = new Map<Dispatch, { interfaceId: number; concreteId: number }>();
  private readonly exists;

  constructor(
    private readonly db: Database.Database,
    private readonly layer: string,
    private readonly generation: number,
  ) {
    this.exists = db.prepare('SELECT 1 FROM symbols WHERE id = ?');
  }

  add(edge: DispatchEdge, resolve: SymbolResolver): { mapping?: VirtualDispatchMapping; unresolved: SymbolKey[] } {
    const token = JSON.stringify([symbolToken(edge.interfaceMethod), symbolToken(edge.concreteMethod)]);
    let work = this.rules.get(token);
    if (!work) {
      work = { edge };
      this.rules.set(token, work);
      for (const dependency of new Set([...symbolDependencyTokens(edge.interfaceMethod), ...symbolDependencyTokens(edge.concreteMethod)])) {
        const rules = this.dependencies.get(dependency) ?? new Set<Dispatch>();
        rules.add(work);
        this.dependencies.set(dependency, rules);
      }
    } else work.edge = edge;
    const interfaceId = this.cache(work, 'interfaceId', resolve(edge.interfaceMethod));
    const concreteId = this.cache(work, 'concreteId', resolve(edge.concreteMethod));
    return {
      ...(this.mapping(work, interfaceId, concreteId) && {
        mapping: { ...edge.data, interfaceMethodId: interfaceId!, concreteMethodId: concreteId! },
      }),
      unresolved: [...(interfaceId === undefined ? [edge.interfaceMethod] : []), ...(concreteId === undefined ? [edge.concreteMethod] : [])],
    };
  }

  invalidate(id: number): SymbolKey[] {
    const changed: SymbolKey[] = [];
    for (const work of [...(this.byId.get(id) ?? [])]) {
      const previous = this.materialized.get(work);
      if (previous && (previous.interfaceId === id || previous.concreteId === id)) {
        this.retract(work);
      }
      if (work.interfaceId === id) { this.cache(work, 'interfaceId', undefined); changed.push(work.edge.interfaceMethod); }
      if (work.concreteId === id) { this.cache(work, 'concreteId', undefined); changed.push(work.edge.concreteMethod); }
    }
    return changed;
  }

  notify(tokens: readonly string[]): string[] {
    return tokens.filter((token) => [...(this.dependencies.get(token) ?? [])]
      .some((work) => symbolToken(work.edge.interfaceMethod) === token && work.concreteId !== undefined));
  }

  flush(changed: readonly string[], resolve: SymbolResolver): {
    mappings: VirtualDispatchMapping[]; unresolved: SymbolKey[]; resolved: SymbolKey[];
  } {
    const changedSet = new Set(changed);
    const seen = new Set<Dispatch>();
    const mappings: VirtualDispatchMapping[] = [];
    const unresolved: SymbolKey[] = [];
    const resolved: SymbolKey[] = [];
    for (const token of changed) {
      for (const work of this.dependencies.get(token) ?? []) {
        if (seen.has(work)) continue;
        seen.add(work);
        const get = (key: SymbolKey, field: 'interfaceId' | 'concreteId'): number | undefined => {
          const cached = work[field];
          if (cached !== undefined && !symbolDependencyTokens(key).some((dependency) => changedSet.has(dependency))) {
            if (this.exists.get(cached)) return cached;
            this.cache(work, field, undefined);
          }
          const id = this.cache(work, field, resolve(key));
          if (id === undefined) unresolved.push(key); else resolved.push(key);
          return id;
        };
        const interfaceId = get(work.edge.interfaceMethod, 'interfaceId');
        const concreteId = get(work.edge.concreteMethod, 'concreteId');
        if (this.mapping(work, interfaceId, concreteId)) {
          mappings.push({ ...work.edge.data, interfaceMethodId: interfaceId!, concreteMethodId: concreteId! });
        }
      }
    }
    return { mappings, unresolved, resolved };
  }

  get size(): number { return this.dependencies.size; }

  private cache(work: Dispatch, field: 'interfaceId' | 'concreteId', id: number | undefined): number | undefined {
    const previous = work[field];
    if (previous === id) return id;
    work[field] = id;
    if (previous !== undefined && work.interfaceId !== previous && work.concreteId !== previous) {
      const works = this.byId.get(previous);
      works?.delete(work);
      if (works?.size === 0) this.byId.delete(previous);
    }
    if (id !== undefined) {
      const works = this.byId.get(id) ?? new Set<Dispatch>();
      works.add(work);
      this.byId.set(id, works);
    }
    return id;
  }

  private mapping(work: Dispatch, interfaceId: number | undefined, concreteId: number | undefined): boolean {
    const previous = this.materialized.get(work);
    if (interfaceId !== undefined && concreteId !== undefined) {
      if (!previous || previous.interfaceId !== interfaceId || previous.concreteId !== concreteId) {
        if (previous) this.deleteMapping(previous);
        this.materialized.set(work, { interfaceId, concreteId });
      }
      return true;
    }
    if (previous) this.retract(work);
    return false;
  }

  private retract(work: Dispatch): void {
    const previous = this.materialized.get(work);
    if (!previous) return;
    this.deleteMapping(previous);
    this.materialized.delete(work);
  }

  private deleteMapping(mapping: { interfaceId: number; concreteId: number }): void {
    this.db.prepare(`
      DELETE FROM symbol_refs
      WHERE call_kind = 'virtual_dispatch' AND layer = ? AND generation = ?
        AND callee_id = ?
        AND EXISTS (
          SELECT 1 FROM symbol_refs direct
          WHERE direct.caller_id = symbol_refs.caller_id
            AND direct.file_id = symbol_refs.file_id
            AND direct.call_line = symbol_refs.call_line
            AND direct.call_character IS symbol_refs.call_character
            AND direct.callee_id = ?
        )
    `).run(this.layer, this.generation, mapping.concreteId, mapping.interfaceId);
  }
}
