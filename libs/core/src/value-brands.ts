import { types as nodeTypes } from 'util';

export type ValueBrands = Readonly<
  Record<
    | 'isAnyArrayBuffer'
    | 'isArrayBufferView'
    | 'isDate'
    | 'isGeneratorObject'
    | 'isMap'
    | 'isMapIterator'
    | 'isPromise'
    | 'isProxy'
    | 'isRegExp'
    | 'isSet'
    | 'isSetIterator'
    | 'isTypedArray'
    | 'isWeakMap',
    (value: unknown) => boolean
  >
>;

export const types: ValueBrands = nodeTypes;
