/**
 * Callbacks passed through `.call`, `.apply` and `.bind` of a forwarded method receive the same
 * proxies as a direct call.
 *
 * A tool result is a value of the parent realm that a script reads through the membrane, and a
 * method read off it (`map`, `forEach`, ...) is a forwarder that calls the built-in. However the
 * script calls that forwarder, its callback receives the collection and the elements as the very
 * values the script holds, and the call returns what a direct call returns.
 */

import { Enclave } from '../enclave';
import type { SecurityLevel, ToolHandler } from '../types';

jest.setTimeout(30000);

const toolHandler: ToolHandler = async (name) => {
  if (name === 'list') return [{ id: 1 }, { id: 2 }];
  if (name === 'nested') return [[{ id: 1 }], [{ id: 2 }]];
  if (name === 'object') return { rows: [{ id: 1 }, { id: 2 }] };
  throw new Error('unknown tool');
};

async function run<T>(script: string, options: { validate?: boolean; securityLevel?: SecurityLevel } = {}): Promise<T> {
  const unvalidated = options.validate === false;
  const enclave = new Enclave({
    securityLevel: options.securityLevel ?? 'SECURE',
    timeout: 5000,
    toolHandler,
    ...(unvalidated ? { validate: false, transform: false } : {}),
  });
  try {
    const result = await enclave.run<T>(unvalidated ? `async function __ag_main() { ${script} }` : script);
    if (!result.success) {
      throw new Error(result.error?.message ?? 'script failed');
    }
    return result.value as T;
  } finally {
    enclave.dispose();
  }
}

describe('a forwarded method hands its callback the collection the script holds', () => {
  it.each([
    ['a direct call', `arr.map(cb)`],
    ['call', `arr.map.call(arr, cb)`],
    ['apply', `arr.map.apply(arr, [cb])`],
    ['bind, then a call', `arr.map.bind(arr)(cb)`],
    ['call.call', `arr.map.call.call(arr.map, arr, cb)`],
    ['the call of another function', `(() => 0).call.call(arr.map, arr, cb)`],
  ])('through %s', async (_name, call) => {
    const same = await run<boolean>(`
      const arr = await callTool('list', {});
      let self;
      const cb = (value, index, all) => { if (index === 0) self = all; return value; };
      ${call};
      return self === arr;
    `);
    expect(same).toBe(true);
  });

  it('through Reflect.apply (where validation is off, at STANDARD)', async () => {
    const same = await run<boolean>(
      `const arr = await callTool('list', {});
       let self;
       Reflect.apply(arr.map, arr, [(value, index, all) => { if (index === 0) self = all; return value; }]);
       return self === arr;`,
      { validate: false, securityLevel: 'STANDARD' },
    );
    expect(same).toBe(true);
  });

  it('for an array nested in a tool result or read off a tool result object', async () => {
    const same = await run<{ nested: boolean; property: boolean }>(`
      const nested = await callTool('nested', {});
      let element;
      nested.map.call(nested, (value) => { if (!element) element = value; return value; });
      const rows = (await callTool('object', {})).rows;
      let self;
      rows.map.call(rows, (value, index, all) => { if (index === 0) self = all; return value; });
      return { nested: element === nested[0], property: self === rows };
    `);
    expect(same).toEqual({ nested: true, property: true });
  });
});

describe('a forwarded method hands its callback the elements the script holds', () => {
  it.each([
    ['sort', `arr.sort.call(arr, (a, b) => { seen.push(a, b); return 0; })`],
    ['reduce', `arr.reduce.call(arr, (acc, value) => { seen.push(value); return acc; }, 0)`],
    ['find', `arr.find.call(arr, (value) => { seen.push(value); return false; })`],
    ['flatMap', `arr.flatMap.call(arr, (value) => { seen.push(value); return [value]; })`],
    ['forEach', `arr.forEach.call(arr, (value) => { seen.push(value); })`],
    ['Array.from', `Array.from.call(Array, arr, (value) => { seen.push(value); return value; })`],
  ])('%s through call', async (_name, call) => {
    const allHeld = await run<boolean>(`
      const arr = await callTool('list', {});
      const first = arr[0];
      const second = arr[1];
      const seen = [];
      ${call};
      return seen.length > 0 && seen.every((value) => value === first || value === second);
    `);
    expect(allHeld).toBe(true);
  });

  it('then through call', async () => {
    const same = await run<boolean>(`
      const promise = callTool('list', {});
      let settled;
      await promise.then.call(promise, (value) => { settled = value; return value; });
      return settled === (await promise);
    `);
    expect(same).toBe(true);
  });

  it('a JSON.stringify replacer over a tool result (where validation is off)', async () => {
    const same = await run<boolean>(
      `const arr = await callTool('list', {});
       let element;
       JSON.stringify(arr, (key, value) => { if (key === '0') element = value; return value; });
       return element === arr[0];`,
      { validate: false },
    );
    expect(same).toBe(true);
  });
});

describe('a forwarded method returns the same results however it is called', () => {
  it('map, reduce, find and sort', async () => {
    const values = await run(`
      const arr = await callTool('list', {});
      const direct = arr.map((row) => row.id);
      const viaCall = arr.map.call(arr, (row) => row.id * 10);
      const viaApply = arr.map.apply(arr, [(row) => row.id + 1]);
      const viaBind = arr.map.bind(arr)((row) => row.id - 1);
      const total = arr.reduce.call(arr, (sum, row) => sum + row.id, 0);
      const found = arr.find.call(arr, (row) => row.id === 2);
      const ids = arr.map((row) => row.id);
      const sorted = ids.sort.call(ids, (a, b) => b - a);
      return { direct, viaCall, viaApply, viaBind, total, foundId: found.id, sorted };
    `);
    expect(values).toEqual({
      direct: [1, 2],
      viaCall: [10, 20],
      viaApply: [2, 3],
      viaBind: [0, 1],
      total: 3,
      foundId: 2,
      sorted: [2, 1],
    });
  });

  it('Map and Set forEach of the script through call', async () => {
    const values = await run(`
      const map = new Map([['a', 1], ['b', 2]]);
      const set = new Set([3, 4]);
      const mapSeen = [];
      map.forEach.call(map, (value, key) => { mapSeen.push(key + ':' + value); });
      const setSeen = [];
      set.forEach.call(set, (value) => { setSeen.push(value); });
      return { mapSeen, setSeen };
    `);
    expect(values).toEqual({ mapSeen: ['a:1', 'b:2'], setSeen: [3, 4] });
  });
});

describe('a function passed to a forwarded method keeps its identity', () => {
  const forms: Array<[string, (method: string, args: string) => string]> = [
    ['directly', (method, args) => `arr.${method}(${args})`],
    ['through call', (method, args) => `arr.${method}.call(arr, ${args})`],
    ['through apply', (method, args) => `arr.${method}.apply(arr, [${args}])`],
  ];

  it.each(forms)('stored and searched %s', async (_name, form) => {
    const found = await run(`
      const arr = await callTool('list', {});
      const f = () => 1;
      ${form('push', 'f')};
      return {
        includes: ${form('includes', 'f')},
        indexOf: ${form('indexOf', 'f')},
        lastIndexOf: ${form('lastIndexOf', 'f')},
        read: arr[2] === f,
        find: ${form('find', '(value) => value === f')} === f,
      };
    `);
    expect(found).toEqual({ includes: true, indexOf: 2, lastIndexOf: 2, read: true, find: true });
  });

  it('a callback passed more than once still receives the held values', async () => {
    const seen = await run(`
      const arr = await callTool('list', {});
      const checks = [];
      const cb = (value, index, all) => { checks.push(all === arr && value === arr[index]); return value; };
      arr.map(cb);
      arr.map.call(arr, cb);
      arr.push.call(arr, cb);
      arr.forEach.apply(arr, [cb]);
      return { count: checks.length, all: checks.every((ok) => ok), stored: arr.includes(cb) };
    `);
    expect(seen).toEqual({ count: 7, all: true, stored: true });
  });
});
