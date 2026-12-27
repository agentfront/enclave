import { isSharedScriptCodeUnsafe } from '../sandbox-script';

describe('which engines share the compiled code of the runtime between sandboxes', () => {
  it.each([
    ['12.4.254.21-node.33', '22.17.1', true, 'Node.js 22'],
    ['13.6.233.17-node.50', '24.18.1', false, 'Node.js 24 before 24.22.0'],
    ['13.6.233.17-node.53', '24.21.0', false, 'the last release before it'],
    ['13.6.233.17-node.57', '24.22.0', true, 'Node.js 24.22.0'],
    ['13.6.233.17-node.58', '24.22.1', true, 'a later patch release'],
    ['13.6.233.17-node.70', '24.100.0', true, 'a later minor release: numbers are compared, not texts'],
    ['14.6.202.34-node.40', '26.13.0', true, 'Node.js 26'],
  ])('V8 %s in Node.js %s -> %s (%s)', (v8, node, shared) => {
    expect(isSharedScriptCodeUnsafe(v8, node)).toBe(!shared);
  });

  it.each<[v8: string, node: string | undefined, what: string]>([
    ['13.6.233.17-node.58', undefined, 'no version of Node.js'],
    ['13.6.233.17-node.58', '', 'an empty one'],
    ['13.6.233.17-node.58', '24.22', 'a part of one'],
    ['13.6.233.17-node.57', '24.22.0-rc.1', 'a release candidate'],
    ['13.6.233.17-node.57', '24.22.0-nightly20260901abcdef', 'a nightly build'],
    ['13.6.233.17-electron.0', '24.22.1', 'another program with a version of Node.js'],
    ['13.6.233.17', '24.22.1', 'a V8 that is not the one Node.js is built with'],
  ])('V8 %s with %s is not taken for a release of Node.js (%s)', (v8, node) => {
    expect(isSharedScriptCodeUnsafe(v8, node)).toBe(true);
  });
});
