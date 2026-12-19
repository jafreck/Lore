import { pathToFileURL } from 'node:url';
import type { SymbolInformation } from '../../../scip/scip_pb.js';
import type { EdgeFact } from '../../../services/contracts.js';
import { extractMethodDescriptor, extractNameFromScipSymbol, extractParentTypeSymbol } from './symbol-kinds.js';

type VirtualDispatchMapping = Extract<EdgeFact, { kind: 'dispatch' }>['data'] & { interfaceMethodId: number; concreteMethodId: number };

/** Collect stable method mappings; storage decides how to materialize their edges. */
export function collectVirtualDispatchMappings(
  scipToLoreId: ReadonlyMap<string, number>,
  symbolInfoMap: ReadonlyMap<string, SymbolInformation>,
  symbolDefinitions: ReadonlyMap<string, { filePath: string; line: number; character: number }>,
): { implementsPairs: number; mappings: VirtualDispatchMapping[] } {
  const typeToMethods = new Map<string, string[]>();
  for (const scipSymbol of scipToLoreId.keys()) {
    if (!/\(\+?\d*\)\.$/.test(scipSymbol)) continue;
    const parentType = extractParentTypeSymbol(scipSymbol);
    if (!parentType) continue;
    const methods = typeToMethods.get(parentType) ?? [];
    methods.push(scipSymbol);
    typeToMethods.set(parentType, methods);
  }

  const implementsPairs: Array<{ concreteTypeScip: string; interfaceTypeScip: string }> = [];
  for (const [scipSymbol, info] of symbolInfoMap) {
    for (const rel of info.relationships) {
      if (rel.isImplementation && rel.symbol) {
        implementsPairs.push({ concreteTypeScip: scipSymbol, interfaceTypeScip: rel.symbol });
      }
    }
  }
  const mappings: VirtualDispatchMapping[] = [];
  for (const { concreteTypeScip, interfaceTypeScip } of implementsPairs) {
    const interfaceMethods = typeToMethods.get(interfaceTypeScip);
    const concreteMethods = typeToMethods.get(concreteTypeScip);
    if (!interfaceMethods || !concreteMethods) continue;
    const concreteByDescriptor = new Map<string, string>();
    for (const method of concreteMethods) {
      const descriptor = extractMethodDescriptor(method);
      if (descriptor) concreteByDescriptor.set(descriptor, method);
    }
    for (const method of interfaceMethods) {
      const descriptor = extractMethodDescriptor(method);
      if (!descriptor) continue;
      const concrete = concreteByDescriptor.get(descriptor);
      if (!concrete) continue;
      const interfaceMethodId = scipToLoreId.get(method);
      const concreteMethodId = scipToLoreId.get(concrete);
      if (interfaceMethodId === undefined || concreteMethodId === undefined) continue;
      const definition = symbolDefinitions.get(concrete);
      mappings.push({
        interfaceMethodId, concreteMethodId, concreteName: extractNameFromScipSymbol(concrete),
        concreteDefUri: definition ? pathToFileURL(definition.filePath).toString() : null,
        concreteDefPath: definition?.filePath ?? null,
        concreteDefLine: definition?.line ?? null,
        concreteDefChar: definition?.character ?? null,
      });
    }
  }
  return { implementsPairs: implementsPairs.length, mappings };
}
