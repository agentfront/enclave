import type * as ESTree from 'estree';

const MAX_QUOTED_LENGTH = 1000;
const INTERMEDIATE_VALUE = '(intermediate value)';

/** Where the value of a pattern comes from: an expression, the head of a loop, or a pattern around it. */
export type PatternSource = ESTree.Expression | 'loop' | 'nested' | undefined;

function shortened(text: string): string {
  return text.length > MAX_QUOTED_LENGTH ? text.slice(0, MAX_QUOTED_LENGTH) : text;
}

/** The text of a primitive; a large BigInt is not written out, as that is work nothing counts. */
function primitiveText(value: unknown): string {
  if (typeof value === 'bigint' && BigInt.asIntN(64, value) !== value) return 'a large BigInt';
  return shortened(String(value));
}

function memberText(node: ESTree.MemberExpression): string {
  const object = expressionText(node.object);
  const property = node.property;
  if (!node.computed && property.type === 'Identifier') {
    return `${object}${node.optional ? '?.' : '.'}${property.name}`;
  }
  if (property.type === 'Literal' && typeof property.value === 'string') {
    return `${object}${node.optional ? '?.' : '.'}${property.value}`;
  }
  return `${object}${node.optional ? '?.' : ''}[${expressionText(property)}]`;
}

/** An expression as the engine names it in a message: `order.items[0]`, `load(...)`. */
export function expressionText(node: ESTree.Node): string {
  switch (node.type) {
    case 'Identifier':
      return node.name;
    case 'Literal':
      return typeof node.value === 'string' ? `"${shortened(node.value)}"` : primitiveText(node.value);
    case 'MemberExpression':
      return shortened(memberText(node));
    case 'CallExpression':
      return `${expressionText(node.callee)}(...)`;
    case 'LogicalExpression':
      return shortened(`(${expressionText(node.left)} ${node.operator} ${expressionText(node.right)})`);
    default:
      return INTERMEDIATE_VALUE;
  }
}

/** A value as the engine names it in a message: `number 5`, `object null`. */
export function valueText(value: unknown): string {
  const isNamedByType = value === undefined || typeof value === 'function' || typeof value === 'object';
  if (isNamedByType && value !== null) return typeof value;
  return `${typeof value} ${typeof value === 'string' ? `"${shortened(value)}"` : primitiveText(value)}`;
}

export function notReadableText(value: null | undefined, key: string): string {
  return `Cannot read properties of ${value} (reading '${shortened(key)}')`;
}

export function notWritableText(value: unknown, key: string): string {
  const name = shortened(key);
  if (value === null || value === undefined) return `Cannot set properties of ${value} (setting '${name}')`;
  const target = `${typeof value} '${primitiveText(value)}'`;
  return Object.prototype.hasOwnProperty.call(Object(value), key)
    ? `Cannot assign to read only property '${name}' of ${target}`
    : `Cannot create property '${name}' on ${target}`;
}

export function notSearchableText(value: unknown, key: string): string {
  return `Cannot use 'in' operator to search for '${shortened(key)}' in ${primitiveText(value)}`;
}

export function notAnEntryText(value: unknown): string {
  return `Iterator value ${typeof value === 'function' ? typeof value : primitiveText(value)} is not an entry object`;
}

export function notIterableText(value: unknown, source?: PatternSource): string {
  if (source === 'loop') return '.for is not iterable';
  if (source !== undefined && source !== 'nested') {
    if (source.type === 'CallExpression') {
      return `${expressionText(source.callee)} is not a function or its return value is not iterable`;
    }
    if (source.type !== 'MemberExpression') return `${expressionText(source)} is not iterable`;
  }
  return `${valueText(value)} is not iterable (cannot read property Symbol(Symbol.iterator))`;
}

function patternSourceText(value: null | undefined, source: PatternSource): string {
  if (source === 'loop') return '.for';
  if (source === undefined || source === 'nested') return valueText(value);
  return expressionText(source);
}

export function notDestructurableText(
  pattern: ESTree.ObjectPattern,
  value: null | undefined,
  source: PatternSource,
): string {
  const first = pattern.properties[0];
  const origin = patternSourceText(value, source);
  if (first?.type !== 'Property') return `Cannot destructure '${origin}' as it is ${value}.`;
  const key = first.key.type === 'Identifier' ? first.key.name : String((first.key as ESTree.Literal).value);
  if (source === 'nested' || first.value.type !== 'Identifier') return notReadableText(value, key);
  return `Cannot destructure property '${key}' of '${origin}' as it is ${value}.`;
}
