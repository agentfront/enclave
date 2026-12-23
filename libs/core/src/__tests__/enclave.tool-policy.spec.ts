/**
 * The options that decide about tool calls and about where scripts run: each is applied, or the
 * constructor (for the handler of one run: `run()`) refuses it with an error that names it.
 */

import { InterpreterAdapter } from '../adapters/interpreter-adapter';
import { WorkerPoolAdapter } from '../adapters/worker-pool';
import type { SuspiciousPattern } from '../double-vm/types';
import { Enclave } from '../enclave';
import { PortableEnclave } from '../portable-enclave';
import { DEFAULT_DOUBLE_VM_CONFIG, type CreateEnclaveOptions, type ToolHandler } from '../types';

type Policy = NonNullable<NonNullable<CreateEnclaveOptions['doubleVm']>['parentValidation']>;

const NOT_A_PATTERN: Array<[string, unknown]> = [
  ['text', '^notes:'],
  ['what JSON leaves of a RegExp', JSON.parse(JSON.stringify(/^notes:/))],
  ['a number', 1],
];

/** The names that reach the handler when a script calls `names` in turn */
async function reached(enclave: Pick<Enclave, 'run' | 'dispose'>, names: string[]): Promise<string[]> {
  const called: string[] = [];
  const calls = names.map((name) => `try { await callTool('${name}', { id: 1 }); } catch (error) {}`).join('\n');
  try {
    await enclave.run(`${calls}\nreturn 1;`, async (name) => {
      called.push(name);
      return 1;
    });
    return called;
  } finally {
    enclave.dispose();
  }
}

describe('doubleVm.parentValidation.allowedOperationPattern', () => {
  it.each(NOT_A_PATTERN)('is refused as %s', (_form, pattern) => {
    const parentValidation = { allowedOperationPattern: pattern as RegExp };

    expect(() => new Enclave({ doubleVm: { parentValidation } })).toThrow(/allowedOperationPattern must be a RegExp/);
    expect(
      () =>
        new WorkerPoolAdapter({}, 'STANDARD', {
          ...DEFAULT_DOUBLE_VM_CONFIG,
          parentValidation: { ...DEFAULT_DOUBLE_VM_CONFIG.parentValidation, ...parentValidation },
        }),
    ).toThrow(/allowedOperationPattern must be a RegExp/);
  });

  it('is no pattern when it is undefined', async () => {
    const enclave = new Enclave({ doubleVm: { parentValidation: { allowedOperationPattern: undefined } } });

    expect(await reached(enclave, ['notes:read'])).toEqual(['notes:read']);
  });
});

describe('doubleVm.parentValidation.blockedOperationPatterns', () => {
  const LISTS: Array<[string, unknown, RegExp]> = [
    [
      'a RegExp without a list',
      /^admin:/,
      /blockedOperationPatterns must be a list of RegExp, got a value of type object/,
    ],
    ['text', '^admin:', /blockedOperationPatterns must be a list of RegExp, got a string/],
    ['a list with text', [/^a:/, '^admin:'], /blockedOperationPatterns\[1\] must be a RegExp, got a string/],
    ['a list with a hole', [, /^a:/], /blockedOperationPatterns\[0\] must be a RegExp, got a value of type undefined/], // eslint-disable-line no-sparse-arrays
  ];

  it.each(LISTS)('is refused as %s', (_form, given, message) => {
    const parentValidation = { blockedOperationPatterns: given as RegExp[] };

    expect(() => new Enclave({ doubleVm: { parentValidation } })).toThrow(message);
    expect(() => new PortableEnclave({ doubleVm: { parentValidation } })).toThrow(message);
    expect(
      () =>
        new WorkerPoolAdapter({}, 'STANDARD', {
          ...DEFAULT_DOUBLE_VM_CONFIG,
          parentValidation: { ...DEFAULT_DOUBLE_VM_CONFIG.parentValidation, ...parentValidation },
        }),
    ).toThrow(message);
  });
});

describe('a tool policy where the double VM does not run the scripts', () => {
  const CREATE: Array<[string, (parentValidation: Policy) => Enclave]> = [
    [
      'sandboxAdapter',
      (parentValidation) => new Enclave({ sandboxAdapter: new InterpreterAdapter(), doubleVm: { parentValidation } }),
    ],
    ['doubleVm.enabled: false', (parentValidation) => new Enclave({ doubleVm: { enabled: false, parentValidation } })],
  ];
  const POLICIES: Array<[string, Policy]> = [
    ['nothing', {}],
    ['allowedOperationPattern', { allowedOperationPattern: /^notes:/ }],
    ['blockedOperationPatterns', { blockedOperationPatterns: [/^admin:/] }],
    ['maxOperationsPerSecond', { maxOperationsPerSecond: 5 }],
    ['blockSuspiciousSequences', { blockSuspiciousSequences: true }],
    ['rapidEnumerationThreshold', { rapidEnumerationThreshold: 5 }],
    ['rapidEnumerationOverrides', { rapidEnumerationOverrides: { 'notes:read': 5 } }],
    ['suspiciousPatterns', { suspiciousPatterns: [{ id: 'A', description: 'a', detect: () => false }] }],
  ];

  it.each(
    CREATE.flatMap(([where, create]) => POLICIES.map(([what, policy]) => [what, where, create, policy] as const)),
  )(
    'with %s is accepted next to %s, and a call it allows reaches the handler',
    async (_what, _where, create, policy) => {
      expect(await reached(create(policy), ['notes:read'])).toEqual(['notes:read']);
    },
  );

  it.each(CREATE)('counts every call towards maxToolCalls, with %s', async (_where, create) => {
    const enclave = create({ blockedOperationPatterns: [/^admin:/] });
    const result = await enclave.run(
      `try { await callTool('admin:reset', {}); } catch (error) {}
      return await callTool('notes:read', {});`,
      async () => 1,
    );
    enclave.dispose();

    expect(result).toMatchObject({ success: true, value: 1, stats: { toolCallCount: 2 } });
  });

  it.each<[string, unknown]>([
    ['is async', async () => false],
    ['is a generator', function* () {}],
    ['is a class', class Detector {}],
  ])('a detector that %s is refused by the constructor', (_what, detect) => {
    const suspiciousPatterns = [{ id: 'NO_DRAFTS', description: 'a draft', detect: detect as never }];

    for (const [, create] of CREATE) {
      expect(() => create({ suspiciousPatterns })).toThrow(TypeError);
      expect(() => create({ suspiciousPatterns })).toThrow(/suspiciousPatterns: the detector "NO_DRAFTS" must return/);
    }
  });
});

describe('custom detectors', () => {
  const withDetector = (detect: unknown) =>
    new Enclave({
      doubleVm: {
        parentValidation: {
          suspiciousPatterns: [
            { id: 'NO_DRAFTS', description: 'a draft', detect: detect as SuspiciousPattern['detect'] },
          ],
        },
      },
    });

  it.each<[string, unknown]>([
    ['an arrow function', (tool: string) => tool === 'drafts:open'],
    [
      'a function with a function inside',
      function (tool: string) {
        const matches = (name: string): boolean => name === 'drafts:open';
        return matches(tool);
      },
    ],
    [
      'a method',
      {
        detect(tool: string): boolean {
          return tool === 'drafts:open';
        },
      }.detect,
    ],
  ])('can be written as %s, and a call they do not detect passes', async (_form, detect) => {
    expect(await reached(withDetector(detect), ['notes:open'])).toEqual(['notes:open']);
  });

  it.each<[string, unknown]>([
    ['waits', async (tool: string) => (await Promise.resolve(tool)) === 'drafts:open'],
    ['is a generator', function* () {}],
    ['has no source text', Array.isArray],
  ])('one that %s is refused by the constructor', (_what, detect) => {
    expect(() => withDetector(detect)).toThrow(TypeError);
    expect(() => withDetector(detect)).toThrow(
      /doubleVm\.parentValidation\.suspiciousPatterns: the detector "NO_DRAFTS" cannot be carried/,
    );
  });

  it.each<[string, unknown, RegExp]>([
    [
      'a detector without a list',
      { id: 'A' },
      /suspiciousPatterns must be a list of detectors, got a value of type object/,
    ],
    ['a list without functions', [{ id: 'A', detect: 'x' }], /suspiciousPatterns\[0\] must have a detect function/],
  ])('given as %s are refused by name', (_form, suspiciousPatterns, message) => {
    const parentValidation = { suspiciousPatterns: suspiciousPatterns as SuspiciousPattern[] };

    expect(() => new Enclave({ doubleVm: { parentValidation } })).toThrow(message);
  });
});

describe('adapter', () => {
  it.each([['isolated-vm'], ['worker_thread'], [''], [null]])('%p is refused by the constructor', (adapter) => {
    expect(() => new Enclave({ adapter: adapter as 'vm' })).toThrow(/adapter/);
  });

  it.each([['vm'], [undefined]] as const)('%p runs the script', async (adapter) => {
    const enclave = new Enclave({ adapter });
    expect(await enclave.run('return 1;')).toMatchObject({ success: true, value: 1 });
    enclave.dispose();
  });
});

describe('the second argument of run()', () => {
  it.each([
    ['Enclave', () => new Enclave()],
    ['PortableEnclave', () => new PortableEnclave()],
  ])('is a function, or %s rejects', async (_name, create) => {
    const enclave = create();
    await expect(enclave.run('return 1;', {} as unknown as ToolHandler)).rejects.toThrow(
      /tool handler and must be a function/,
    );
    expect(await enclave.run('return 1;', undefined)).toMatchObject({ success: true, value: 1 });
    enclave.dispose();
  });
});
