/**
 * A loop is counted against `maxIterations` wherever a script writes it: in a block, as the body of an
 * `if`, an `else` or another loop, and in a `case`.
 */
import { Enclave } from '../enclave';

const VMS = [
  { name: 'double VM', doubleVm: { enabled: true } },
  { name: 'single VM', doubleVm: { enabled: false } },
];

const PLACES: [place: string, script: (loop: string) => string][] = [
  ['in a block', (loop) => loop],
  ['the body of an if', (loop) => `if (seen.length === 0) ${loop}`],
  ['the body of an else', (loop) => `if (seen.length > 0) seen.push('no'); else ${loop}`],
  ['the body of a for', (loop) => `for (let once = 0; once < 1; once++) ${loop}`],
  ['the body of a for...of', (loop) => `for (const once of [1]) ${loop}`],
  ['in a case', (loop) => `switch (seen.length) { case 0: ${loop} break; default: seen.push('no'); }`],
];

describe.each(VMS)('counted loops, $name', ({ doubleVm }) => {
  const run = async (script: string, maxIterations?: number) => {
    const enclave = new Enclave({ doubleVm, ...(maxIterations === undefined ? {} : { maxIterations }) });
    try {
      return await enclave.run(script);
    } finally {
      enclave.dispose();
    }
  };

  beforeAll(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterAll(() => {
    jest.restoreAllMocks();
  });

  describe.each(PLACES)('a loop that is %s', (_place, script) => {
    const source = `const seen = []; ${script('for (let i = 0; i < 3; i++) seen.push(i);')} return seen;`;

    it('runs', async () => {
      const result = await run(source);

      expect(result).toMatchObject({ success: true, value: [0, 1, 2] });
    });

    it('is counted', async () => {
      const result = await run(source, 2);

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('Maximum iteration limit exceeded');
    });
  });
});
