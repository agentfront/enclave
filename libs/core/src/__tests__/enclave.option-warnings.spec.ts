/**
 * Creating an enclave with `validate: false` or `transform: false` prints a warning naming what
 * that turns off, once per process for each option.
 */

import type { Enclave as EnclaveClass } from '../enclave';
import type { CreateEnclaveOptions } from '../types';

function freshEnclaveClass(): typeof EnclaveClass {
  let loaded: typeof EnclaveClass | undefined;
  jest.isolateModules(() => {
    loaded = (require('../enclave') as { Enclave: typeof EnclaveClass }).Enclave;
  });
  if (!loaded) throw new Error('enclave module did not load');
  return loaded;
}

function warningsWhileCreating(Enclave: typeof EnclaveClass, optionSets: CreateEnclaveOptions[]): string[] {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    for (const options of optionSets) new Enclave(options).dispose();
    return warn.mock.calls.map((call) => String(call[0]));
  } finally {
    warn.mockRestore();
  }
}

describe('warnings for validate: false and transform: false', () => {
  it('validate: false warns once, naming validation', () => {
    const Enclave = freshEnclaveClass();

    const warnings = warningsWhileCreating(Enclave, [{ validate: false }, { validate: false }]);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('validate: false');
    expect(warnings[0]).toContain('not validated or pre-scanned');
  });

  it('transform: false warns once, naming the iteration, memory and timeout checks', () => {
    const Enclave = freshEnclaveClass();

    const warnings = warningsWhileCreating(Enclave, [{ transform: false }, { transform: false }]);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('transform: false');
    expect(warnings[0]).toContain('maxIterations');
    expect(warnings[0]).toContain('memoryLimit');
    expect(warnings[0]).toContain('timeout');
  });

  it('both options off give one warning each', () => {
    const Enclave = freshEnclaveClass();

    const warnings = warningsWhileCreating(Enclave, [{ validate: false, transform: false }]);

    expect(warnings).toHaveLength(2);
  });

  it('a console.warn that throws does not stop the enclave from being created, and the next one warns', () => {
    const Enclave = freshEnclaveClass();
    const failingWarn = jest.spyOn(console, 'warn').mockImplementation(() => {
      throw new Error('the console is closed');
    });
    try {
      expect(() => new Enclave({ validate: false }).dispose()).not.toThrow();
    } finally {
      failingWarn.mockRestore();
    }

    const warnings = warningsWhileCreating(Enclave, [{ validate: false }]);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('validate: false');
  });

  it('the default options print nothing', () => {
    const Enclave = freshEnclaveClass();

    const warnings = warningsWhileCreating(Enclave, [{}, { validate: true, transform: true }]);

    expect(warnings).toEqual([]);
  });
});
