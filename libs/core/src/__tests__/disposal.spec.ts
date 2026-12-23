/** The parts of `dispose()` a run asks: the error of a run that did not start, and its tool calls. */

import { disposedBeforeStart, DisposedBeforeStartError, refuseWhenDisposed } from '../disposal';

describe('disposal', () => {
  it('has one error for a run that did not start, thrown by an adapter or not', () => {
    const { name, message, code } = new DisposedBeforeStartError();

    expect({ name, message, code }).toEqual(disposedBeforeStart());
    expect(code).toBe('EXECUTION_ABORTED');
  });

  it('refuses the tool calls that come after dispose(), and lets one in progress finish', async () => {
    let disposed = false;
    let answer: (value: string) => void = () => undefined;
    const handler = jest.fn(
      (_name: string, _args: object, _call: object) => new Promise<unknown>((resolve) => (answer = resolve)),
    );
    const guarded = refuseWhenDisposed(handler, () => disposed);

    const inProgress = guarded('notes.read', { id: 1 }, { callIndex: 0 });
    disposed = true;
    await expect(guarded('notes.write', {}, { callIndex: 1 })).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Execution aborted: the enclave was disposed',
    });
    answer('a note');

    await expect(inProgress).resolves.toBe('a note');
    expect(handler.mock.calls).toEqual([['notes.read', { id: 1 }, { callIndex: 0 }]]);
  });
});
