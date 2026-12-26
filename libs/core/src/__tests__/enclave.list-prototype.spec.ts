/**
 * What a script reads of the prototype of its lists is the same with and without a `memoryLimit`.
 */

import { Enclave } from '../enclave';

const VMS = [
  { vm: 'double VM', enabled: true },
  { vm: 'single VM', enabled: false },
];
const PRESETS = ['standard', 'permissive'] as const;

describe.each(VMS)('the prototype of a list in the $vm', ({ enabled }) => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  describe.each(PRESETS)('preset %s', (preset) => {
    const QUESTIONS = [
      'Object.isFrozen(list)',
      'Object.isSealed(list)',
      'Object.isExtensible(list)',
      'Object.keys({ ...list })',
      'Object.keys(Object.assign({}, list))',
      'Object.getOwnPropertyNames(list)',
      'Object.getOwnPropertySymbols(list).map(String)',
    ];

    it.each(QUESTIONS)('%s', async (question) => {
      const answers: unknown[] = [];
      for (const memoryLimit of [0, 1024 * 1024]) {
        const enclave = new Enclave({ preset, memoryLimit, doubleVm: { enabled } });
        try {
          const result = await enclave.run(`const list = Object.getPrototypeOf([]); return ${question};`);
          expect(result.error).toBeUndefined();
          answers.push(result.value);
        } finally {
          enclave.dispose();
        }
      }
      expect(answers[1]).toEqual(answers[0]);
    });
  });
});
