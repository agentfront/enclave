import * as vm from 'node:vm';
import { createScriptJobs, START_OF_MAIN } from '../script-jobs';

describe('the jobs of a script', () => {
  it('reads an error from before the script has a realm as it is', () => {
    // As where the time is over while the sandbox is made
    const jobs = createScriptJobs(100, { runsAlone: true, checksItself: true });
    const failure: unknown = vm.runInNewContext("new Error('the time is over')");

    expect(jobs.readFailure(failure, (error) => (error as Error).message)).toBe('the time is over');
    expect(() => jobs.close()).not.toThrow();
  });

  describe('the text that starts it', () => {
    const start = (main: string): unknown => vm.runInNewContext(`${START_OF_MAIN}${main})`);

    it('has the promise of the script as its value', async () => {
      await expect(start('async function () { return await 1; }')).resolves.toBe(1);
      await expect(start("async function () { throw 'an error'; }")).rejects.toBe('an error');
      await expect(start("async function () { await 1; throw 'an error'; }")).rejects.toBe('an error');
    });

    it('handles that promise, also where nobody gets it', async () => {
      // As where the time of the call is over just then: `vm` throws, and does not hand on the value
      start("async function () { throw 'the first one'; }");
      start("async function () { await 1; throw 'the second one'; }");
      // (Jest fails the test that is running when a rejection is reported)
      await new Promise((done) => setTimeout(done, 50));
    });
  });
});
