/**
 * A loop is counted against `maxIterations` wherever a script writes it: in a block, as the body of an
 * `if`, an `else` or another loop, and in a `case`. The counter changes nothing for `break`, `continue` and labels.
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

/** Loops without braces that are left or continued from inside, and what they leave in `seen` */
const JUMPS: [name: string, script: string, seen: number[]][] = [
  [
    'a loop directly in a loop, both with var',
    'for (var i = 0; i < 2; i++) for (var j = 0; j < 2; j++) seen.push(i * 10 + j);',
    [0, 1, 10, 11],
  ],
  [
    'continue with the label of the outer loop',
    `outer: for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (j === 1) continue outer; else seen.push(i * 10 + j);`,
    [0, 10, 20],
  ],
  [
    'break with the label of the outer loop',
    `outer: for (const i of [0, 1, 2]) for (let j = 0; j < 3; j++) if (i === 1) break outer; else seen.push(i * 10 + j);
     seen.push(99);`,
    [0, 1, 2, 99],
  ],
  [
    'break and continue in a switch in a loop in a case',
    `switch (seen.length) {
       case 0:
         rows: for (let i = 0; i < 4; i++) switch (i) { case 1: continue rows; case 3: break rows; default: seen.push(i); break; }
       case 1: for (let i = 5; i < 9; i++) if (i === 7) break; else seen.push(i);
     }`,
    [0, 2, 5, 6],
  ],
  [
    'a labelled loop as the body of an else',
    `if (seen.length > 0) seen.push(99);
     else here: for (let i = 0; i < 3; i++) for (const j of [1, 2]) if (j === 2) continue here; else seen.push(i);`,
    [0, 1, 2],
  ],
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

  it.each(JUMPS)('%s', async (_name, script, seen) => {
    const result = await run(`const seen = []; ${script} return seen;`);

    expect(result).toMatchObject({ success: true, value: seen });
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
