import { create } from '@bufbuild/protobuf';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { collectVirtualDispatchMappings } from '../../src/indexer/stages/scip-helpers/dispatch.js';
import { SymbolInformationSchema, type SymbolInformation } from '../../src/scip/scip_pb.js';

const interfaceType = 'scip-ts npm pkg 1.0 IReader#';
const concreteType = 'scip-ts npm pkg 1.0 FileReader#';
const method = (type: string, descriptor: string): string => `${type}${descriptor}.`;

function implementation(type: string, target: string): SymbolInformation {
  return create(SymbolInformationSchema, { symbol: type, relationships: [{ symbol: target, isImplementation: true }] });
}

describe('SCIP dispatch mapping', () => {
  it('reports implementation relationships without inventing missing methods', () => {
    const ids = new Map([[interfaceType, 1], [concreteType, 2]]);
    const info = new Map([[concreteType, implementation(concreteType, interfaceType)]]);
    expect(collectVirtualDispatchMappings(ids, info, new Map())).toEqual({ implementsPairs: 1, mappings: [] });
    expect(collectVirtualDispatchMappings(ids, new Map(), new Map())).toEqual({ implementsPairs: 0, mappings: [] });
  });

  it('matches exact method descriptors and retains concrete definition metadata', () => {
    const interfaceRead = method(interfaceType, 'read()');
    const concreteRead = method(concreteType, 'read()');
    const interfaceWrite = method(interfaceType, 'write(+1)');
    const concreteWrite = method(concreteType, 'write(+2)');
    const ids = new Map([
      [interfaceType, 1], [concreteType, 2], [interfaceRead, 10], [concreteRead, 11],
      [interfaceWrite, 12], [concreteWrite, 13],
    ]);
    const info = new Map([[concreteType, implementation(concreteType, interfaceType)]]);
    const definition = { filePath: '/src/reader.ts', line: 10, character: 2 };
    const result = collectVirtualDispatchMappings(ids, info, new Map([[concreteRead, definition]]));
    expect(result).toEqual({ implementsPairs: 1, mappings: [{
      interfaceMethodId: 10, concreteMethodId: 11, concreteName: 'read',
      concreteDefUri: pathToFileURL(definition.filePath).toString(), concreteDefPath: definition.filePath,
      concreteDefLine: 10, concreteDefChar: 2,
    }] });
  });

  it('keeps missing definition metadata null', () => {
    const interfaceRead = method(interfaceType, 'read()');
    const concreteRead = method(concreteType, 'read()');
    const result = collectVirtualDispatchMappings(
      new Map([[interfaceRead, 10], [concreteRead, 11]]),
      new Map([[concreteType, implementation(concreteType, interfaceType)]]),
      new Map(),
    );
    expect(result.mappings).toEqual([{
      interfaceMethodId: 10, concreteMethodId: 11, concreteName: 'read',
      concreteDefUri: null, concreteDefPath: null, concreteDefLine: null, concreteDefChar: null,
    }]);
  });
});
