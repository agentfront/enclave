# @enclave-vm/core

A sandbox for running AgentScript, the JavaScript subset that language models write to call tools, in Node.js. It validates a script, transforms it, runs it in a reduced realm behind a membrane with limits on time, iterations, tool calls and memory, and returns a plain-data result.

[![npm version](https://img.shields.io/npm/v/@enclave-vm/core.svg)](https://www.npmjs.com/package/@enclave-vm/core)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/agentfront/enclave/blob/main/LICENSE)

It is the runtime of [Enclave](https://github.com/agentfront/enclave). The static checks come from [`@enclave-vm/ast`](https://www.npmjs.com/package/@enclave-vm/ast); [`@enclave-vm/broker`](https://www.npmjs.com/package/@enclave-vm/broker) runs this package behind HTTP routes; [`@enclave-vm/browser`](https://www.npmjs.com/package/@enclave-vm/browser) is the counterpart for the browser.

## How the Layers Fit Together

A script goes through these steps, in this order:

1. **Pre-scanner** (`@enclave-vm/ast`): the source text, before anything parses it: size, lines, string literals, nesting, regex literals, bidirectional, invisible and look-alike characters.
2. **AgentScript transform** (`transformAgentScript` of `@enclave-vm/ast`): the script is wrapped in `async function __ag_main()`, `callTool` becomes `__safe_callTool`, and loops get iteration checks. The validator receives the script as this step returns it.
3. **AST validation** (`@enclave-vm/ast`): the AgentScript preset by default, an allowlist of syntax, globals and property keys.
4. **Transformation after validation**: the deadline is checked in every function and loop body, concatenation is counted, and every computed key that is not a literal is checked at run time (`guardComputedMemberKeys`). What a static rule cannot decide, such as a property name the script builds while it runs, is decided here.
5. **Scoring gate** (optional, off by default): a heuristic risk score from the script's tool calls.
6. **Runtime sandbox**: by default a double VM in this process: the script runs in an inner realm that holds only the allowed globals, inside a parent realm that checks every tool call. Optionally the whole sandbox runs in a worker thread with a heap limit and a hard stop.
7. **Output**: the returned value is copied into plain data, errors become bounded text without a stack from the sandbox, and oversized values are refused.

### What it does not do

- **It is not process isolation.** The default sandbox runs in your process and thread. A script that computes is stopped by checks in its own code; a single built-in call that does all its work natively is not interrupted (see [How `timeout` Is Enforced](#how-timeout-is-enforced)). For a stop the script cannot influence, use the [worker pool](#worker-pool-adapter); for tenants that must not share a process, or a host that must survive whatever a script allocates, run one enclave per process or container.
- **`memoryLimit` is the enclave's own accounting**, not a limit of the engine's heap (see [What `memoryLimit` Counts](#what-memorylimit-counts)).
- **It does not stop your `toolHandler`.** A tool call it stops waiting for keeps running in the host.
- **The scoring gate is a heuristic.** A low score is not evidence that a script is safe.

The invariants of the sandbox by layer, and the ones that are still open, are listed in [SECURITY-TESTS.md](https://github.com/agentfront/enclave/blob/main/SECURITY-TESTS.md). [SECURITY-AUDIT.md](https://github.com/agentfront/enclave/blob/main/libs/core/SECURITY-AUDIT.md) is the audit report written for v2.4.0, kept as a record.

## Installation

```bash
npm install @enclave-vm/core
```

`vectoriadb` is an optional peer dependency, used only by the `local-llm` scorer of the [scoring gate](#ai-scoring-gate) in `mode: 'similarity'`.

## Quick Start

```typescript
import { Enclave } from '@enclave-vm/core';

const enclave = new Enclave({
  timeout: 5000,
  maxToolCalls: 10,
  maxIterations: 1000,
  toolHandler: async (toolName, args) => {
    if (toolName === 'getUser') return { id: args.id, name: 'Alice' };
    if (toolName === 'getOrders') return [{ id: 1 }, { id: 2 }];
    throw new Error(`Unknown tool: ${toolName}`);
  },
});

const result = await enclave.run(`
  const user = await callTool('getUser', { id: 123 });
  const orders = await callTool('getOrders', { userId: user.id });
  return { user: user.name, orderCount: orders.length };
`);

if (result.success) {
  console.log(result.value); // { user: 'Alice', orderCount: 2 }
} else {
  console.error(result.error);
}

enclave.dispose();
```

`runAgentScript(code, options)` creates an enclave, runs one script and disposes of it.

### Portable AgentScript Runner

Use the Worker entry when the host cannot load Node's `vm` or worker-thread modules. `AgentScriptRunner` pre-scans raw source, transforms AgentScript, validates the AST, and then runs it in the bounded interpreter. `InterpreterAdapter` is a lower-level adapter and does not perform those validation steps by itself.

```typescript
import { AgentScriptRunner } from '@enclave-vm/core/worker';

const runner = new AgentScriptRunner({
  securityLevel: 'STANDARD',
  timeout: 5000,
  maxSteps: 1_000_000,
  maxToolCalls: 20,
  maxHostFunctionCalls: 200,
  hostFunctions: { getTool: (name) => ({ name }) },
  toolHandler: async (name, args) => ({ name, args }),
});

try {
  const result = await runner.run("return getTool('example').name;");
  console.log(result);
} finally {
  runner.dispose();
}
```

### Browser Entry

`@enclave-vm/core/browser` is `Enclave` for a browser: no Node.js built-in is imported, and Babel and the `node:vm` adapters are left out. Pass `sandboxAdapter: new InterpreterAdapter()`; validation, host functions in `globals`, tool calls, the reference sidecar, console and review hooks work as in Node.js. The entry also exports everything of `@enclave-vm/core/worker`.

```typescript
import { Enclave, InterpreterAdapter } from '@enclave-vm/core/browser';

const enclave = new Enclave({
  sandboxAdapter: new InterpreterAdapter(),
  allowFunctionsInGlobals: true,
  globals: { getTool: (name: string) => ({ name }) },
  toolHandler: async (name, args) => ({ name, args }),
});
```

Without a `sandboxAdapter`, `run()` fails with a message naming `InterpreterAdapter`, before the script is scored or reviewed; the `babel` preset throws at construction. Two checks of `globals` are weaker than in Node.js: a `Proxy` cannot be detected, and a Promise, generator or Map/Set iterator is recognised by its prototype chain. The declarations compile without `@types/node`: the sidecar's bytes are `Buffer` only where the Node.js types are loaded.

### Statement Events

The interpreter can report each statement a script runs, for tracing and debugging. Pass `onStatement` to `run()` of `PortableEnclave` / `AgentScriptRunner`, or of an `Enclave` whose `sandboxAdapter` is an `InterpreterAdapter`:

```typescript
const result = await runner.run(code, toolHandler, {
  onStatement: ({ line, column, type, step }) => span.addEvent('statement', { line, column, type, step }),
  maxStatementEvents: 1000, // default 10,000
});
```

- An event is `{ line, column, type, step }`: where the statement starts in the script as it was written (line from 1, column from 0), its ESTree type (`VariableDeclaration`, `IfStatement`, ...), and the interpreter steps taken so far. It carries no value of the script, so it can go to an operator's tracing as it is.
- The hook is called as each statement starts, synchronously, in the async context of the caller of `run()`; its time counts toward the run's `timeout`, read right after it returns. A run reports at most `maxStatementEvents` statements (an integer of at least 1) and then runs on without reporting.
- A hook that throws, or returns a promise, ends the run at once with a `StatementHookError` (`code: 'STATEMENT_HOOK_FAILED'`, message `The onStatement hook threw`), also from inside a `parallel()` task whose siblings still wait.
- It needs the enclave's transform: with `transform: false`, `run()` with `onStatement` throws a `TypeError`.
- Off by default; without the hook the script is transformed and run as before, at the cost of one check per statement.
- `AgentScriptRunner.capabilities` includes `'statement-events'`.
- Interpreter only: `run()` with `onStatement` on the double VM, the `vm` adapter or the worker pool throws a `TypeError`. The enclave's transform puts a marker with each statement's location in the code it hands the adapter (an adapter of your own that sets `reportsStatements: true` gets them, and the events as `context.onStatement`).

The runner supports Node and Cloudflare Workers with `nodejs_compat`. Tool and host-function arguments and results cross as bounded plain data. Steps, call depth, pending calls, allocation, tool calls, console output, bridge payloads and sidecar storage all have finite limits. `maxSteps` bounds interpreted CPU work, including work charged for built-in operations. `timeout` is checked between interpreter steps and at I/O boundaries; deployed Cloudflare Workers do not advance their clocks during CPU-only work, so it is not a hard wall-time cutoff there. Synchronous host callbacks cannot be preempted. Unsupported VM-only options and pre-scan overrides fail at construction.

## Configuration

### CreateEnclaveOptions

```typescript
interface CreateEnclaveOptions {
  // Execution limits
  timeout?: number; // Execution timeout in ms (default: by security level, 30000 at STANDARD)
  toolCallGraceMs?: number; // How long a tool call in progress at the timeout may still take (default: same as timeout)
  maxToolCalls?: number; // Maximum tool calls allowed (default: by security level, 100 at STANDARD)
  maxIterations?: number; // Maximum loop iterations (default: by security level, 10000 at STANDARD)
  memoryLimit?: number; // Memory limit in bytes, as the enclave counts it (default: 1048576, 1 MB; 0: off)

  // Security
  securityLevel?: SecurityLevel; // 'STRICT' | 'SECURE' | 'STANDARD' | 'PERMISSIVE' (default: 'STANDARD')
  preset?: AstPreset; // AST validation preset (default: 'agentscript')
  preScan?: { preset?; config? }; // Pre-scanner preset or single limits (see "What the Pre-Scanner Checks")
  validate?: boolean; // Enable AST validation (default: true)
  transform?: boolean; // Enable code transformation (default: true)
  realmGlobals?: 'allowlist' | 'security-level'; // What exists in the script's realm (see "What the Script's Realm Holds")
  secureProxyConfig?: Partial<SecureProxyLevelConfig>; // Override the membrane settings of the level

  // Where the sandbox runs
  adapter?: 'vm' | 'worker_threads'; // In this process (default) or in a pool of worker threads ('isolated-vm' is reserved and refused)
  workerPoolConfig?: Partial<WorkerPoolConfig>;
  sandboxAdapter?: SandboxAdapter; // An adapter of your own

  // Tool execution
  toolHandler?: ToolHandler; // Function to execute tool calls
  toolNamespaces?: ToolNamespaces; // Expose tools as `ns.method(args)` (see "Tool Namespaces")
  toolBridge?: { mode?: 'string' | 'direct'; maxPayloadBytes?: number; acknowledgeInsecureDirect?: boolean }; // default: 'string', 5 MB, false

  // Console
  consoleHandler?: ConsoleHandler; // Receive console calls as (level, message) instead of the host console (see "Console Handler")
  maxConsoleCalls?: number; // Maximum console calls (default: by security level)
  maxConsoleOutputBytes?: number; // Maximum total console output in UTF-8 bytes (default: by security level)

  // Custom globals
  globals?: Record<string, unknown>; // Additional globals for the VM
  allowFunctionsInGlobals?: boolean; // Allow functions in globals (default: false)
  maxGlobalFunctionCalls?: number; // Cap on calls into functions from globals (default: 10 × maxToolCalls)
  allowBuiltins?: boolean; // default: false

  // Results and errors
  sanitizeStackTraces?: boolean; // Redact paths/frames in every returned error (default: by security level)
  maxSanitizeDepth?: number; // Deepest returned value (default: by security level)
  maxSanitizeProperties?: number; // Most properties in a returned value (default: by security level)

  // Sidecar (large data handling)
  sidecar?: ReferenceSidecarOptions;

  // Scoring gate
  scoringGate?: ScoringGateConfig; // See "AI Scoring Gate"

  // Review hooks
  review?: ReviewOptions; // Host hooks before and after the run and each tool call (see "Review Hooks")

  // Replay (see "Call Positions and Replay")
  toolResultOrder?: 'completion' | 'call'; // When a tool result reaches the script (default: 'completion')
  clock?: () => number; // What Date.now(), new Date() and Date() read (default: the system clock)
  random?: () => number; // What Math.random() returns (default: the engine's)

  // Double VM security layer
  doubleVm?: PartialDoubleVmConfig; // See "Double VM"
}
```

`toolBridge.mode: 'direct'` throws at construction unless `acknowledgeInsecureDirect: true` is set as well.

### Option Values

The constructor checks its options and throws a `TypeError` for a value outside the documented type or range:

- A limit is a finite integer in its range: `timeout` from 1 to 2147483647 (the longest delay a timer holds); `maxIterations`, `maxSanitizeDepth` and `maxSanitizeProperties` at least 1; `maxToolCalls`, `maxConsoleCalls`, `maxConsoleOutputBytes`, `maxGlobalFunctionCalls` and `memoryLimit` at least 0. `Infinity`, `NaN` and a value of another type (a numeric string, `null`) are refused. The one exception is `toolCallGraceMs`, a number of at least 0 for which `Infinity` means "wait without limit".
- A switch is a boolean: `validate`, `transform`, `sanitizeStackTraces`, `allowFunctionsInGlobals`, `allowBuiltins`, `doubleVm.enabled`, and the switches of `secureProxyConfig` and `doubleVm.parentValidation`.
- `securityLevel` is one of the four levels, and `adapter` is `'vm'` or `'worker_threads'`.
- `doubleVm.parentValidation.allowedOperationPattern` is a `RegExp`; a pattern given as text is refused. `blockedOperationPatterns` is a list of `RegExp`, and `suspiciousPatterns` a list of detectors with a `detect` function.
- The second argument of `run()` is a tool handler: anything else than a function rejects with a `TypeError`.
- `validate: false` and `transform: false` each print a `console.warn` once per process, at the first construction that sets them, naming what the option turns off. Run code you do not trust with both on.
- An option passed as `undefined` is an option that was not set: it has its default, which is the security level's value where the level sets one. A wrapper can forward `{ maxIterations: opts.maxIterations }` whether or not its caller set it.

### Limits on the Script Itself

- **Size.** A script is at most 5,242,880 characters. A longer one, or a script that is not a string, fails with `VALIDATION_ERROR` before anything parses it.
- **Dynamic import.** A script that contains `import()` or `import.meta` is refused before it runs. Every preset refuses it during validation; with `validate: false` it fails with `SECURITY_VIOLATION`. The word in a string, a comment or a property name is not the construct.
- **Iteration limit.** A script that declares `__maxIterations`, the runtime's name for the limit, is refused. With validation off the limit still holds while the transform runs (`transform: true`, the default): each loop is compared with a number in its own code. With `transform: false` loops are not counted.

### What `memoryLimit` Counts

`memoryLimit` (default 1 MB; `0` switches it off) is the enclave's own accounting of the operations that make data grow. It is not a limit of the engine's heap. Without it a script can fill the memory of the process, also with one pattern over a very long list or text (`[...rest]`), so set `0` only for scripts you trust.

- **Text**: concatenation (`a + b`, and `x += y`, which is charged like `x + y`), the methods that multiply their input (`repeat`, `padStart`, `padEnd`, `join`), the text the other methods that make text add (`replace`, `replaceAll`, `concat`, `normalize`, the case conversions, the HTML methods such as `link` and `anchor`, `encodeURI`, `encodeURIComponent`, `escape`), the text `String.raw` makes, the elements of `split` and the matches of `match` with a global pattern, and the text `JSON.stringify` writes. One call of `JSON.stringify` writes at most 32 MB (16,777,216 chars), also with a higher limit or none; it checks the deadline as it writes.
- **Arrays**: no single array is larger than the limit holds, at 8 bytes per element, and what an operation adds is charged: `push`, `unshift`, `splice`, `fill`, the elements `concat`, `flat`, `flatMap` and a spread literal add, and what `Array.from` makes out of something that is not an array.
- **Lists made of something other than an array**: `toArray` of an iterator, `Object.keys`, `values`, `entries` and `getOwnPropertyNames` of a text, and a copying method (`slice`, `map`, `toSorted`, ...) called on an object with a `length` or on a text cost 8 bytes for each item.
- **Lists of a tool, of `Object.keys` and of the host**: what is added to a list that a tool or `Object.keys` returned, and what `concat`, `flat`, `flatMap`, `toSpliced`, `join`, `toString` and `toLocaleString` make of it, counts as for a list of the script. Made of a list from `globals`, a list is charged for the elements beyond that list's length and a text for its length, before it is made. The methods of a `String` object from `globals` count like those of a text.
- **One step at a time**: what a single step makes is checked before it is made, also where it is not charged. One call takes no more arguments from lists (`f(...list)`, `apply`) than the limit holds at 8 bytes each, and the same goes for the rest element of a pattern, for the slots of all lists in a text given to `JSON.parse`, for the items an iterator yields to a call that collects them (`Array.from`, `Promise.all`, a constructor), and for what `union` and `symmetricDifference` make of a `Set` from `globals`. `Object.entries` takes 24 bytes a member. With the default of 1 MB that is 131,072 items, or 43,690 members.
- **BigInts**: with a limit set, `*`, `**`, `<<`, `>>` and `BigInt.asUintN` make a BigInt of at most 1,048,576 bits (about 315,000 digits). A larger one is a `RangeError`, as with these operators in the interpreter adapter. The text of a BigInt is added to the second total (below) as the answer of a method or a part of it, as a key, as the message of an error, as the source of a pattern, where `test` or `search` looks through it, and where `replace` or a pattern gives it to a function of the script.
- **Sets and Maps**: every new entry of a script's `Set` or `Map` is charged (16 bytes) before it is added, in both VMs and in the interpreter. With `transform: false` the VMs also charge the entries of a `WeakSet` or `WeakMap`, of the sets `union` and the methods like it make, and what `Object.groupBy` and `Map.groupBy` collect.
- **What a script makes along the way**: a second total, which may reach 128 times the limit (128 MB with the default, and 4 MB with a limit below 32 KB). Copies (`slice`, `map`, `filter`, `[...list]`, `{ ...object }`, a rest element), the lists and texts other methods answer with, the pairs that a loop over a `Map` gets, parsed JSON, lists of arguments, objects, functions with the variables they read, classes, the promises of async functions, errors with their messages and BigInts are added to it, each with about the bytes it takes in Node.js 24: 8 for a slot or a variable, 24 to 80 for a small object, 100 for a function, 200 for `new` (56 for a class of the script) and 48 for a promise. A call of an async function counts 152 more until it has ended. So does a call of `then`, `catch` or `finally`, or an async function that returns a promise, with 448 until that promise has settled. They are not charged to the limit itself, so a program that makes them and lets go of them is not refused for the few it holds. An object the script reads out of a value from `globals` is counted once, with 512 bytes in the double VM and 2,560 in the single VM, and one out of a text that `JSON.parse` read with 512 in the double VM. With `transform: false` the objects, functions and classes a script writes, its calls of async functions and `new` are not counted; copies, calls of `then` and the answers of built-in methods are. There the second total also has what the functions of `Intl` answer with (texts, lists of parts, segments, the members of a `Locale`), and a text of `Intl.ListFormat` is charged to the limit like that of `join`; the `Intl` objects themselves, such as formatters and locales, are not counted.

Both totals only rise: memory that the engine frees during the run is not given back. (What an async function or a `then` counts while it waits is the exception.) A program that copies all it has in every step reaches the second total long before the first, because the sum grows with the square: with the default limit `list = [...list, item]` passes it at about 5,700 items, and `map = { ...map, [key]: value }` at about 4,000 keys. `list.push(item)` and `map[key] = value` add each item once. Past the second total the run fails with `MEMORY_LIMIT_EXCEEDED` at once, also if the script catches the error or waits for a tool, and `error.data.pendingHostCalls` says how many tool calls and async functions from `globals` were still running then.

**What it does not count.** Tool results and the values in `globals` are data you provide: bound them with `maxToolCalls` and the size of what your handler returns. A part of a text (`slice`, `substring`, `trim`) shares the characters of the text it was taken from. The promises of async functions are counted, and those made by `then`, `catch` and `finally`; those made by `Promise.resolve` are not. Nor are a part of a text of a few characters, a text of a BigInt that is made for the length of one call (`'abc'.indexOf(1n)`), and what a call of `return()` on an async generator keeps until it is answered. With the preset `permissive` and without validation, the same goes for what the iterator method of texts makes of a value that is no text (`String.prototype[Symbol.iterator].call(value)`). `validate: false` a script can name `Promise`: the text of an error that ends in a promise of `new Promise(…)` or `Promise.try(…)`, or of `Promise.all` or `Promise.race` with a list that fails while it is read, is not counted either. Both totals are estimates, and neither is a limit for the memory of the process. For scripts you do not trust, use the worker pool: the engine holds each worker to a heap limit of its own (`memoryLimitPerWorker`).

The portable interpreter additionally charges copied host-function results and tool responses by their serialized size to the cumulative allocation budget. It also charges a function when it is made, the variables a function holds, and what calls that have not returned hold together. An arrow function written as the callback of an array method, or called where it is written, is free.

With `validate: false`, and with the preset `standard` or `permissive`, a memory limit has a price outside the script. Once such an enclave with a memory limit (1 MB unless you set it) has run a script, `slice`, `map`, `filter` and `splice` are slower for every array in the same thread, those of your application included, for as long as the thread lives: on Node.js 24, `slice` of 1,000 items takes about 20 µs instead of 0.2, `map` of 1,000 items 22 µs instead of 1 and `filter` of 10 items 0.35 µs instead of 0.02; `concat`, `flat` and `flatMap` take about 0.05 µs more per call. A program there can do the same to the methods that take a regular expression: where it reads `exec` without calling it, and with `transform: false` also where it uses `Reflect`, or has BigInts and names `RegExp` or `constructor`. A `split` of a short text by a pattern then takes about 0.6 to 1 µs instead of 0.05, and a `replace` 0.25 µs instead of 0.04. An enclave with validation on and another preset, or with `memoryLimit: 0`, does not cause this, and with `adapter: 'worker_threads'` it stays in the worker's thread.

A script that goes over the limit fails with `MEMORY_LIMIT_EXCEEDED`, and a script cannot switch the accounting off or reset it. With a limit set, a returned value whose serialized size is estimated above the limit (above 50 MB where the limit is larger) fails with `SERIALIZATION_LIMIT_EXCEEDED`. The limit is an estimate: where the host must survive whatever a script allocates, use the [worker pool](#worker-pool-adapter), whose workers have a heap limit of the engine, or a child process or container with a memory limit of the operating system.

## Security Levels

The security level sets the defaults of the limits, the globals a script may use, and how the membrane answers a refused property.

| Setting                                      | `STRICT` | `SECURE` | `STANDARD` (default) | `PERMISSIVE`        |
| -------------------------------------------- | -------- | -------- | -------------------- | ------------------- |
| `timeout`                                    | 5 s      | 15 s     | 30 s                 | 60 s                |
| `maxIterations`                              | 1,000    | 5,000    | 10,000               | 100,000             |
| `maxToolCalls`                               | 10       | 50       | 100                  | 1,000               |
| `maxConsoleCalls`                            | 100      | 500      | 1,000                | 10,000              |
| `maxConsoleOutputBytes`                      | 64 KB    | 256 KB   | 1 MB                 | 10 MB               |
| `maxSanitizeDepth` / `maxSanitizeProperties` | 5 / 50   | 10 / 100 | 20 / 500             | 50 / 1,000          |
| `sanitizeStackTraces`                        | on       | on       | off                  | off                 |
| `allowFunctionsInGlobals`                    | off      | off      | off                  | on                  |
| A refused `constructor`                      | throws   | throws   | throws               | allowed             |
| Other refused properties                     | throw    | throw    | throw                | read as `undefined` |

The values are exported as `SECURITY_LEVEL_CONFIGS`. Where a refused property reads as `undefined`, a write to it is a `TypeError` and changes nothing.

```typescript
import { Enclave } from '@enclave-vm/core';

const enclave = new Enclave({
  securityLevel: 'STRICT',
  toolHandler: async (name, args) => {
    /* ... */
  },
});
```

### Allowed Globals by Security Level

Both AST validation and the runtime sandbox use the same allowed globals:

| Global                                                               | STRICT | SECURE | STANDARD | PERMISSIVE |
| -------------------------------------------------------------------- | ------ | ------ | -------- | ---------- |
| `callTool`                                                           | Yes    | Yes    | Yes      | Yes        |
| `Math`, `JSON`, `Array`, `Object`, `String`, `Number`, `Date`        | Yes    | Yes    | Yes      | Yes        |
| `undefined`, `NaN`, `Infinity`                                       | Yes    | Yes    | Yes      | Yes        |
| `parseInt`, `parseFloat`, `isNaN`, `isFinite`                        | No     | Yes    | Yes      | Yes        |
| `encodeURI`, `decodeURI`, `encodeURIComponent`, `decodeURIComponent` | No     | Yes    | Yes      | Yes        |
| `Set`, `Map`                                                         | No     | Yes    | Yes      | Yes        |
| `Error`, `TypeError`, `RangeError`                                   | No     | Yes    | Yes      | Yes        |
| `console`                                                            | No     | No     | No       | Yes        |

With a `consoleHandler`, `console` is allowed at every level (see [Console Handler](#console-handler)).

`Set`, `Map` and the three error types are the runtime's own, the same in the double VM, the single VM, the interpreter and `@enclave-vm/browser`:

- A new entry of a `Set` or `Map` is charged against `memoryLimit` as it is added, so a growing `Set` fails with `MEMORY_LIMIT_EXCEEDED` like a growing array. `WeakMap`, `WeakSet` and `WeakRef` stay refused.
- An error has `name` and `message` and no `stack`, and is frozen: `String(new Error('x'))` is `"Error: x"`, and a `catch` reads `error.message`.
- Where a value leaves the script (the arguments of `callTool`, the returned value), a `Set` becomes an array and a `Map` an array of `[key, value]` pairs. So does `JSON.stringify` inside the script.
- A custom global named `Set` or `Map` (in `globals`) replaces the built-in one. `PortableEnclave` refuses such a global at construction.

### Refused Globals

With the default `agentscript` preset, every global that is not in the table above is refused, at every security level. Among them:

| Category           | Globals                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| **Code Execution** | `eval`, `Function`, `AsyncFunction`, `GeneratorFunction`                       |
| **System Access**  | `process`, `require`, `module`, `exports`, `__dirname`, `__filename`, `Buffer` |
| **Global Objects** | `window`, `globalThis`, `self`, `global`, `this`                               |
| **Prototype**      | `constructor`, `__proto__`, `prototype`                                        |
| **Reflection**     | `Proxy`, `Reflect`                                                             |
| **Async**          | `Promise`, `setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`       |
| **Network**        | `fetch`, `XMLHttpRequest`, `WebSocket`                                         |
| **Workers**        | `Worker`, `SharedWorker`, `ServiceWorker`                                      |
| **Collections**    | `WeakMap`, `WeakSet`, `WeakRef`, `FinalizationRegistry`; STRICT: `Map`, `Set`  |
| **Binary/Wasm**    | `WebAssembly`, `ArrayBuffer`, `SharedArrayBuffer`, `Atomics`                   |
| **Error Types**    | `ReferenceError`, `SyntaxError`; STRICT: `Error`, `TypeError`, `RangeError`    |
| **Symbols/Regex**  | `Symbol`, `RegExp`                                                             |

### What the Script's Realm Holds

The tables above are what the validator accepts. The realm the script runs in agrees with them:

- **Only the allowed globals exist.** With the `agentscript` or `babel` preset and validation on (the default), every other standard global is removed from the realm before the script runs: `Function`, `eval`, `globalThis`, `Proxy`, `Reflect`, `Symbol`, `Promise`, `RegExp`, `WebAssembly`, the engine's `console`, and so on. What is left is the allowed globals of the security level, the runtime helpers, your `globals` and your `toolNamespaces`. A gap in the static rules therefore does not hand a script a global. This is `realmGlobals: 'allowlist'`. With another preset, or with `validate: false`, a script may legitimately name other standard globals, so the default is `realmGlobals: 'security-level'`: only the dangerous globals listed for the level are removed. Either value can be set explicitly.
- **`Reflect` is reduced where it stays.** With `realmGlobals: 'security-level'` the realm keeps `Reflect` at `SECURE`, `STANDARD` and `PERMISSIVE`. Both VMs install the same namespace: at `SECURE` it has no `apply`, `defineProperty` or `setPrototypeOf`, at `STANDARD` and `PERMISSIVE` no `setPrototypeOf`, and `construct` refuses the function constructors.
- **No name resolves through a prototype.** `constructor`, `toString`, `valueOf`, `hasOwnProperty` and the other members of `Object.prototype` are not reachable as bare names (in every mode).
- **Scripts run in strict mode.** `this` is `undefined` outside a method call, an assignment to an undeclared name is a `ReferenceError`, and a function has no `caller` or `arguments.callee`. A write that cannot happen throws a `TypeError` instead of being silently ignored: assigning over a built-in method where the built-in prototypes are frozen (`obj.toString = ...`, see the next item) or changing a frozen object, such as an error the runtime threw.
- **The built-in prototypes are frozen where no AgentScript validator checks the script.** The double VM always freezes the prototypes of `Object`, `Array`, `Function`, `String`, `Number`, `Boolean`, `Date`, `Promise` and the error types. The single VM freezes the same list with `validate: false` or with a preset other than `agentscript` and `babel`. With the default options it leaves them as they are: a validated script cannot reach a prototype, and an object of the script can still override an inherited member (`obj.toString = ...`), which throws a `TypeError` where the prototypes are frozen.
- **Regular expressions cannot run.** AgentScript has none, and with the realm allowlist the realm refuses them too, including the ones the engine builds from a string argument of `match`, `matchAll` and `search`. String operations that take plain strings (`split(',')`, `replace('a', 'b')`, `includes`) are unaffected.

### AST Presets

The `preset` option selects the **AST validation**. With `transform` on (the default), it is applied to the script as `transformAgentScript` returns it (the `__ag_main` wrapper, `__safe_callTool`, the loop checks), and before the transforms that follow validation (see [How the Layers Fit Together](#how-the-layers-fit-together)). It is separate from `securityLevel`, which sets the runtime limits and, for the `agentscript` and `babel` presets, the allowed globals.

| Preset        | Description                                                                    | Custom globals in validation |
| ------------- | ------------------------------------------------------------------------------ | ---------------------------- |
| `agentscript` | Default. The AgentScript allowlist                                             | Yes                          |
| `babel`       | AgentScript plus `Babel.transform()` for TSX/JSX (see `createRestrictedBabel`) | Yes                          |
| `strict`      | The STRICT preset of `@enclave-vm/ast`                                         | No                           |
| `secure`      | The SECURE preset                                                              | No                           |
| `standard`    | The STANDARD preset                                                            | No                           |
| `permissive`  | The PERMISSIVE preset                                                          | No                           |

Only the `agentscript` and `babel` presets take your custom globals into their allowlist; the other presets use their own fixed rule sets, and custom globals are still available at run time. With these four presets the realm keeps the standard globals that the level does not remove (`realmGlobals: 'security-level'`), so choose them only for code you trust more than generated code.

```typescript
import { Enclave } from '@enclave-vm/core';

const enclave = new Enclave({
  preset: 'agentscript', // AST validation preset (default)
  securityLevel: 'STRICT', // Runtime security level
  toolHandler: async (name, args) => {
    /* ... */
  },
});
```

## Tools

### Tool Handler

```typescript
type ToolHandler = (toolName: string, args: Record<string, unknown>, call: ToolCall) => Promise<unknown>;

interface ToolCall {
  callIndex: number; // The call's position in the run, from 0
}
```

Called for every `callTool()` and `toolNamespaces` method call that passes the enclave's checks. Arguments reach it as copied plain data, and its result is sanitized before the script sees it. The script's `callTool` options (`CallToolOptions`) are applied inside the sandbox and are not passed to the handler.

### Call Positions and Replay

`call.callIndex` numbers the calls of a run from 0, in the order they reach the host: the calls the enclave's checks let through, the same calls the review hooks see, with the same number (`callIndex` in `PreReviewInput`, `PostReviewInput` and `ReviewRecord`). The script cannot set or change it.

**`toolResultOrder: 'call'` is experimental in 2.21.** What it guarantees: a run of the same script that gets the same results in the same positions makes the same calls, with the same `callIndex`, in the same order, and, with `clock` and `random`, reads the same time and randomness. Its limits:

- Whether a reply waiting behind a slow call is refused for lack of room (`TOOL_RESULTS_WAITING_TOO_LARGE`) depends on how long that earlier call stalls, so a replay that answers fast may deliver what the first run refused.
- With the sidecar on, a reference token's text differs between runs: a token passed to a tool resolves to the same data, but a script whose path depends on a token's text does not replay.

Calls start in the order the script makes them, but their results come back as each tool finishes, and which result a script gets first can change what it does next: in a `parallel()` whose callbacks make more than one call, or that read `Date.now()` after an `await`. With `toolResultOrder: 'call'` the results reach the script in call order, one per turn of the event loop, so everything a result leads to in the script has run before the next result arrives. A run of the same script that gets the same results then makes the same calls, with the same `callIndex`, in the same order:

```typescript
import { isDeepStrictEqual } from 'node:util';

const enclave = new Enclave({
  toolResultOrder: 'call',
  clock: () => journal.nextTime(), // what Date.now(), new Date() and Date() read
  random: () => journal.nextRandom(), // what Math.random() returns
  toolHandler: async (name, args, { callIndex }) => {
    const recorded = journal.call(callIndex);
    if (!recorded) return journal.record(callIndex, name, args, await callMyTool(name, args));
    if (recorded.name !== name || !isDeepStrictEqual(recorded.args, args)) throw new Error('The run diverged');
    return recorded.result;
  },
});
```

With the sidecar on, a reference token is new in every run: a token passed to a tool resolves to the same data, but a script whose path depends on a token's text (comparing tokens, keying data by one) does not replay.

This is what a host needs to resume a run without keeping a process alive: record each call and its result, and later run the same script again, answering the recorded calls from the record (matched by `callIndex`; a different tool or different arguments at a recorded position is a divergence) until the first call that has none. A call inside `parallel()` has a position of its own like any other.

- **`toolResultOrder`**: `'completion'` (default) delivers each result as its handler settles; `'call'` delivers them in call order. A slow call then holds back the results of the calls made after it, never the calls themselves: every handler still starts as soon as its call is made. What waits for its turn is the bridge's response: sanitized and within the bridge's payload limit and `maxToolResultBytes`. The replies waiting behind an earlier call hold at most `toolBridge.maxPayloadBytes` together, in UTF-8 bytes, a large string with its own bytes: when they would hold more, the latest positions fail their calls (`TOOL_RESULTS_WAITING_TOO_LARGE`, a failure of the tool, so `throwOnError: false` returns it). A large result goes into the sidecar at its turn, so the call order, not latency, decides which call meets a full sidecar. Once the run is aborted (its deadline, or the end of `run()`) nothing waits: replies are delivered as they settle. It needs the string tool bridge, with `toolBridge.maxPayloadBytes` of at least 157 bytes so that the bridge's own refusal reply fits: otherwise, and with `toolBridge.mode: 'direct'`, it is a `TypeError`.
- **`clock`** is called at every read of `Date.now()`, `new Date()` (without arguments) and `Date()`, and must return a finite number of milliseconds; **`random`** is called at every `Math.random()` and must return a number from 0 up to 1. A value out of range, or a throw, fails the script's read with an error the script can catch (`The host clock failed`, `The host random source failed`). The enclave's own deadline and rate limit keep reading the system clock. Neither function is called once the run has returned or was aborted, nor with less than 128 KB of stack left (the read fails instead, after `timeout` with `Execution aborted`), and a subclass of `Date` stays a subclass. Supported by the double VM, the `vm` adapter, `InterpreterAdapter` and `PortableEnclave`; the `worker_threads` adapter refuses them at construction, also as a `sandboxAdapter` (an adapter sets `supportsHostClock: false` for that). A custom `sandboxAdapter` receives them, checked, as `context.clock` and `context.random`, which return `undefined` when the host's function failed.
- Results of functions in `globals` that return promises are not ordered.
- `PortableEnclave` and `AgentScriptRunner` take the same options; `AgentScriptRunner.capabilities` includes `'replay'`.

#### Replayed Calls and the Detectors

A replay answers in milliseconds the calls that took minutes in the first run, and the operation rate limit and the suspicious-sequence detectors read the system clock: without help they can refuse a replay that the first run passed. Pass the calls the host answers from its record as the `replayedCalls` option of `run()`, each with the time it reached the host, in milliseconds from the start of the first run:

```typescript
const result = await enclave.run(script, undefined, {
  replayedCalls: journal.calls().map((call) => ({
    callIndex: call.callIndex,
    toolName: call.name,
    elapsedMs: call.reachedHostAt - journal.startedAt,
  })),
  replayedCallsResumeAtMs: journal.pausedCall.reachedHostAt - journal.startedAt,
});
```

- A listed call skips the rate limit and the suspicious-sequence detectors (the first run passed them there), and on the worker pool `maxMessagesPerSecond`; the operation-name patterns still apply. It enters their history at its original time, moved so that the latest replayed call is now, and the live calls after the replay are judged against that history: a delete right after the replay is a delete after access when the replayed read was less than 30 seconds before the latest replayed call in the first run.
- A call is replayed only while it is the next one listed: the same `callIndex` and the same tool. A call that is not is live and checked in full. The first live call that passes the checks ends the replay, and every call after it is live too. A call the enclave refuses (for its size or its name, by the rate limit or a detector) is not recorded: it does not end the replay, and it does not count toward the rate limit or the detectors. `maxToolCalls` counts it.
- `replayedCallsResumeAtMs` (optional) is when the first run reached the call this run continues live with, the call it paused at, in milliseconds from its start. Without it the latest replayed call is placed at now, so the time between it and the paused call is lost: a list, a call that took 5 seconds, then a send that paused, is refused on resume as a list followed at once by a send. With it, that moment is placed at now at the first live operation after the replay (a tool call or a call into a function in `globals`), and the replayed calls keep their original distance to it. It applies only when every listed call was replayed; a run that leaves the list early keeps the latest replayed call at now. It needs `replayedCalls` and must be a finite number not below the last `elapsedMs`, otherwise `run()` throws a `TypeError`.
- Calls to functions in `globals` are not listed: they run again, under the rate limit.
- The list is checked when `run()` is called: at most `maxToolCalls` entries, `callIndex` an integer from 0 that increases, `toolName` of 1 to 256 characters, `elapsedMs` a finite number from 0 that does not decrease. Anything else is a `TypeError`, and the script does not run. The script cannot see or change the list.
- Without the option nothing changes. It applies to the double VM, the worker pool, `PortableEnclave` and `AgentScriptRunner` (`AgentScriptRunner.capabilities` includes `'replayed-calls'`); a sandbox without these checks ignores it.
- To find out at run time whether the installed version has it, read `ENCLAVE_RUN_FEATURES`, exported by `@enclave-vm/core` and `@enclave-vm/core/worker`: it includes `'replayed-calls'`, `'replayed-calls-resume'` for `replayedCallsResumeAtMs`, and `'refused-call'` for `result.refusedCall` (below). An older version has no such export and ignores the options.

```typescript
import * as enclaveCore from '@enclave-vm/core';

// The types of an older version have no such export either, so it is read as an optional one
const { ENCLAVE_RUN_FEATURES } = enclaveCore as { ENCLAVE_RUN_FEATURES?: readonly string[] };
const canReplay = ENCLAVE_RUN_FEATURES?.includes('replayed-calls') ?? false;
```

#### Calls the Enclave Refused

`result.refusedCall` tells the host, without reading error text, that the enclave itself refused a tool call during the run: `{ code, toolName?, pattern? }`. `code` is `MAX_TOOL_CALLS_EXCEEDED`, `RATE_LIMIT_EXCEEDED`, `OPERATION_NOT_ALLOWED` (outside `allowedOperationPattern`), `OPERATION_BLOCKED` (`blockedOperationPatterns`) or `SUSPICIOUS_SEQUENCE`, with the detector's id as `pattern`.

- It holds the first refusal of the run, also when the script caught the error and went on.
- It is set on the host side only. A script that throws an error with the same message does not set it, and a run without a refusal has no `refusedCall`.
- A refused call never reached the host, so it has no `callIndex`. `toolName` is absent where the limit is applied before the name is read: the tool-call cap of `PortableEnclave` and of the single VM.
- Double VM, worker pool, `PortableEnclave` and `AgentScriptRunner`, and the tool-call cap of the single VM in both bridge modes.

### Tool Namespaces

Expose tools to scripts as namespaced functions instead of (or alongside) `callTool()`:

```typescript
const enclave = new Enclave({
  toolHandler: async (name, args) => callMyTool(name, args),
  toolNamespaces: {
    mail: ['list', 'send'], // mail.list(args) calls the tool 'mail.list'
    users: { get: 'users:get' }, // users.get(args) calls the tool 'users:get'
  },
});

const result = await enclave.run(`
  const inbox = await mail.list({ unread: true });
  const sender = await users.get({ id: inbox[0].from });
  return sender.name;
`);
```

A namespace method call **is** a `callTool()` call: `mail.list(args, options)` behaves exactly like `callTool('mail.list', args, options)`. It counts toward `maxToolCalls`, goes through the double VM's rate limit, operation-name and suspicious-sequence checks, its result is sanitized, and it reaches your `toolHandler`. `args` defaults to `{}`. Each namespace is a frozen, null-prototype object created inside the sandbox, so aliasing (`const m = mail; m.list()`) and destructuring work and no host object is exposed.

The constructor throws a `TypeError` (`Invalid toolNamespaces: ...`) for names that are not identifiers, prototype keys (`__proto__`, `constructor`, `prototype`), names starting with `__`, reserved words and sandbox globals used as namespaces (`callTool`, `Math`, `console`, ...), identifiers the AgentScript validator refuses (`process`, `fetch`, ...), namespaces that collide with a custom global, duplicated methods, and tool names every adapter cannot carry (empty, over 256 characters, or outside letters, digits, `:`, `.`, `_` and `-` starting with a letter, including a generated `<namespace>.<method>` name).

Prefer namespaces over exposing tools as functions in `globals`: functions in `globals` are gated and sanitized (see [Custom Globals](#custom-globals)), but the suspicious-sequence detectors only see tool calls.

### callTool Options

Scripts can pass options as the third argument of `callTool` (or the second argument of a namespace method):

```javascript
const r = await callTool('users:get', { id }, { throwOnError: false });
if (r.success) {
  return r.data;
}
return { failed: r.error.message }; // r.error: { name, message, code?, toolName }
```

| Option         | Default | Description                                                                                                            |
| -------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| `throwOnError` | `true`  | `false`: resolve to `{ success: true, data }` or, when the tool fails, `{ success: false, error }` instead of throwing |

Only failures of the tool itself (the handler threw or rejected, or its result could not be delivered) are returned this way; the error object is plain data with no stack. Refusals by the enclave (abort, `maxToolCalls`, rate limit, operation-name and suspicious-sequence checks, invalid arguments) always throw. Options are applied inside the sandbox and are not passed to the `toolHandler`.

### Console Handler

Without a `consoleHandler`, `console` is allowed only at `PERMISSIVE` and writes to the host process console. With one, scripts may use `console` at every security level and each call goes to the handler instead:

```typescript
import { Enclave, type ConsoleHandler } from '@enclave-vm/core';

const consoleHandler: ConsoleHandler = (level, message) => logger[level](message);
const enclave = new Enclave({ securityLevel: 'STRICT', consoleHandler });

await enclave.run(`console.info('users', { count: 2 }); return 1;`); // logger.info('users {"count":2}')
```

- `level` is a `ConsoleLevel` (`'log' | 'info' | 'warn' | 'error' | 'debug'`); `message` is the formatted line (arguments joined by spaces, objects JSON-serialized).
- `maxConsoleCalls` and `maxConsoleOutputBytes` are checked before the handler runs; past a limit the script's call throws and the handler is not called.
- The handler's return value is ignored and anything it throws or rejects with is swallowed.
- The handler is not started for a console call a script makes with the stack nearly full (less than 128 KB left): that line is dropped. Without a handler, at `PERMISSIVE`, such a call throws a `RangeError` in the script instead of starting the host console. See [A script at a full stack](#a-script-at-a-full-stack).
- The script's `console` is a frozen, null-prototype object built inside the sandbox; it leads to neither the handler nor any host object.
- Supported by the double VM (default), the `vm` adapter and the `worker_threads` adapter. A custom `sandboxAdapter` receives the handler as `context.consoleHandler`; the built-in `InterpreterAdapter` passes it one line of text per call, like the other adapters.
- Combining a `consoleHandler` with a `console` entry in `globals` throws a `TypeError`.

## Custom Globals

You can provide custom globals to the VM:

```typescript
const enclave = new Enclave({
  globals: {
    config: { apiUrl: 'https://api.example.com' },
    helpers: {
      formatDate: (date: Date) => date.toISOString(),
    },
  },
  allowFunctionsInGlobals: true, // Required when globals contain functions
  toolHandler: async (name, args) => {
    /* ... */
  },
});

const result = await enclave.run(`
  const url = config.apiUrl;
  const formatted = helpers.formatDate(new Date());
  return { url, formatted };
`);
```

Set `allowFunctionsInGlobals: true` only when you intentionally provide functions: a function in `globals` is code of your host that a script can call, and what it can reach through its closure is yours to judge.

Every call from the script into a function from `globals` (including functions nested in objects) goes through the enclave's gate:

- it is refused once the execution is aborted, and counts toward `maxGlobalFunctionCalls` (default: 10 × `maxToolCalls`), not toward `maxToolCalls`;
- its arguments are copied into plain host data first, the way tool arguments are: the function receives null-prototype objects, arrays, primitives and `Date`s, never a live script value, and a call that passes a function or a symbol is refused. A built-in method can hand one on, wrapped like the values of the script: `catch` and `finally` of a promise whose `then` is your own function, and with `memoryLimit: 0` also `toLocaleString` of a list whose items have their own. The script's `this` is not passed either;
- it shares the operation rate limit (`doubleVm.parentValidation.maxOperationsPerSecond`) with tool calls: in the double VM (the default) always, in the single VM and with the `InterpreterAdapter` when you set the limit;
- its return value is sanitized like a tool result: the script receives a plain-data copy, and a value containing functions or symbols, or exceeding the sanitize depth/size limits, is refused;
- an error it throws reaches the script as a plain error without the host stack;
- calling it with `new` is refused.

The suspicious-sequence detectors only look at tool calls, so expose tools with `toolNamespaces` or `callTool()`, not as functions. The `worker_threads` adapter never passes functions into the sandbox.

Values passed in `globals` are **read-only** inside the sandbox. They are the host's own objects, shared by every execution of the enclave, so a script cannot assign to them, add or delete properties, freeze them, or call a built-in method that changes its receiver (`push`, `sort`, `Map.prototype.set`, `Date.prototype.setTime`, ...): the attempt throws at every security level, in both VMs. Reading works as before, and an array returned by a built-in method (`map`, `filter`, `slice`, ...) is the script's own copy, which it can sort or extend. To let scripts keep state, return it from a tool instead.

A custom global cannot be named `Object`, because the sandbox provides its own, or `__ag_costs`, a name of the runtime. The constructor throws.

<details>
<summary>What the constructor accepts in <code>globals</code>, and further details</summary>

A function is not started when the script calls it with the stack nearly full (less than 128 KB left): the call throws a `RangeError` in the script, and the function has not run. The check only decides whether a function starts: it is never started halfway. It says nothing about a function that did start. An async function that is still in progress when `toolCallGraceMs` is over is left behind like a tool call, and `run()` ends without its result reaching the script.

The validation of `globals` judges what a script can reach through a value, not only what the value has itself. The methods of a class are functions in `globals`: an instance of a class with methods needs `allowFunctionsInGlobals: true`, and so does a function in a property that is not enumerable or is keyed by a symbol. Code that runs when a property is read is refused whatever is allowed: a getter or setter, on the value or on its class, and a Proxy of an object. That includes a `Buffer` (pass a `Uint8Array`) and an `Error` object (pass its message). A function passed as a global is judged as a function; what hangs on it is not looked at. An instance of a class without methods or accessors is plain data and is accepted, unless `secureProxyConfig.blockConstructor` is off (as at `PERMISSIVE`): then a script can read its `constructor`, which is a function. A call of the host's `Function`, of its async and generator forms or of `eval` throws a `TypeError` at every level: the script gets a function that refuses in their place. The constructor throws when one is a value the validation of `globals` looks at (a global, an element, a property of an object); one that hangs on a function in `globals` is handed out as that refusing function when it is read.

A **regular expression** passed in `globals` can be read (`source`, `flags`, `global`, ...) but not run: `test`, `exec` and its use as the pattern of `match`, `matchAll`, `replace`, `search` or `split` throw, at every security level. A match would run the host's pattern on a text the script chooses, outside the rules that apply to the script's own expressions, and with the `g` or `y` flag it writes `lastIndex` on the host's object. Pass a function that does the matching, or let the script build the expression from `source` and `flags` where the preset allows `RegExp`. The same goes for `match`, `matchAll` and `search` on a `String` object (`new String(...)`) passed in `globals`; a plain string is not affected.

With the single VM, an object of the script's own that a host built-in hands back to a callback (the object a script gave `reduce` to collect into) stays the script's and stays writable. The runtime recognises it by its prototype chain, which ends in the sandbox's `Object.prototype`. An object without a prototype (`Object.create(null)`) carries nothing that says who made it and is treated as the host's, so it arrives read-only in the callback: collect into `{}` or an array.

Inside arrays, Maps and Sets only plain data is allowed (primitives, plain objects, arrays, Maps, Sets, Dates, RegExps, typed arrays): the built-in methods of those collections (`forEach`, iteration, `get`) hand elements to the script directly, so a function (or an object with methods) stored there would be called without the gate. The constructor refuses it with an error naming the path, e.g. `Custom global "cfg" contains a function inside a collection at hooks.0.run`. Every own entry counts there, enumerable or not, and Map and Set subclasses are refused inside collections. Arrays anywhere in `globals` must be plain arrays (no Proxy, no custom prototype), since those can hide entries from validation. Promises, WeakMaps, iterators and generators are refused anywhere in `globals`, since their contents cannot be validated.

</details>

## Execution Result

```typescript
interface ExecutionResult<T> {
  success: boolean;
  value?: T; // Result when success is true
  error?: {
    message: string;
    name: string;
    code?: string; // Error code (e.g., 'VALIDATION_ERROR'; see "Error Codes")
    stack?: string; // Only for errors made outside the sandbox
    data?: Record<string, unknown>;
  };
  stats: {
    duration: number; // Execution time in ms
    toolCallCount: number; // Number of tool calls made
    iterationCount: number; // Number of loop iterations
    memoryUsage?: number; // Peak tracked memory in bytes (when memoryLimit is set)
    startTime: number;
    endTime: number;
  };
  scoringResult?: ScoringGateResult; // When a scoring gate evaluated the script
  review?: { decisions: ReviewRecord[] }; // Once review has started: every decision of the hooks
  refusedCall?: { code: string; toolName?: string; pattern?: string }; // The first tool call the enclave refused itself
}
```

**`result.error` is plain, bounded text.** Whatever a script threw, `name` and `message` are strings: `name` of at most 256 characters, `message` of at most 16,384. A thrown string is the message; a thrown `null`, `undefined` or other primitive is named in the message (`The script threw null`); an object without a string `message` is reported as `The script threw a value that is not an error`. An object a script makes to look like the memory-limit error is not reported as one. The message of a validation failure is cut to 500 characters per issue and 32,768 in total; `error.data.issues` holds the issues.

**Errors made inside the sandbox have no `stack`.** No sandbox realm captures a stack trace, so `error.stack` is `undefined` for the script and absent from `result.error` for what a script throws and for what the runtime raises inside the sandbox (a limit, a failed tool call). This holds for the double VM and the single VM, in process and in a worker. Errors the host makes outside a sandbox realm (an adapter that fails, a worker pool error, an error of the `InterpreterAdapter`, which has no realm of its own) keep their stack. With `sanitizeStackTraces` on (the default for `STRICT` and `SECURE`), such a stack is sanitized, whichever stage raised the error: stack frames become `at [REDACTED]` and paths, URLs and file locations in the remaining lines are redacted.

### Error Codes

| Code                                       | Description                                                                                                                                  |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `VALIDATION_ERROR`                         | AST validation failed, or the script is too large or not a string                                                                            |
| `SECURITY_VIOLATION`                       | The script contains a dynamic import (also with `validate: false`), or a blocked operation was recorded at `STRICT` or `SECURE`              |
| `SCORING_BLOCKED`                          | Refused by the scoring gate                                                                                                                  |
| `REVIEW_NEEDS_CHANGES`                     | A review hook asks for changes to the script before it runs (or to a call, as the error the script sees)                                     |
| `REVIEW_NEEDS_APPROVAL`                    | A review hook asks for approval of the script, or of a call (`error.data` names the call: `toolName`, `callIndex`, `args`)                   |
| `REVIEW_DENIED`                            | A review hook denied the script, or `post` stopped the run (a denied call is an error the script sees)                                       |
| `REVIEW_FAILED`                            | A review hook threw, did not answer within `review.timeoutMs`, or answered out of shape                                                      |
| `DOUBLE_VM_EXECUTION_ERROR`                | The script failed in the double VM (the default): an error it did not catch, a failed tool call, the tool-call or iteration limit, a timeout |
| `VM_EXECUTION_ERROR`                       | The same with `doubleVm: { enabled: false }`; with either VM, the timeout of a script that was only waiting                                  |
| `MEMORY_LIMIT_EXCEEDED`                    | `memoryLimit` exceeded                                                                                                                       |
| `SERIALIZATION_LIMIT_EXCEEDED`             | The returned value is larger than the memory limit allows                                                                                    |
| `EXECUTION_ERROR`                          | The adapter itself failed; with the worker pool `error.name` is the pool's error (`WorkerTimeoutError`, ...)                                 |
| `ENCLAVE_ERROR`                            | Any other failure outside the sandbox, such as a script with a syntax error                                                                  |
| `EXECUTION_ABORTED`                        | The enclave was disposed before the script started; with the `InterpreterAdapter` also a tool call after `dispose()`                         |
| `EXECUTION_TIMEOUT`, `STEP_LIMIT_EXCEEDED` | The timeout and the step budget of the `InterpreterAdapter`                                                                                  |

For the limits `error.message` says which one ended the script: `Script execution timed out ...`, `Maximum iteration limit exceeded ...`, `Maximum tool call limit exceeded ...`.

### How `timeout` Is Enforced

- The time is the script's. In process the clock starts when the sandbox is ready to run it. With the worker pool it starts when the script is given to the pool, so making the sandbox in the worker counts. Validation, the transform and the creation of the sandbox adapter (once per enclave; with the worker pool that starts the worker threads) come before it. Waiting for a free worker counts, and a script whose time has passed while it waited is not started: `run()` returns `ExecutionAbortedError`.
- The script checks the clock itself: the transformer inserts a check at the start of every function and loop body, in front of a parameter default and, in long code without a loop, after a number of operations, and the built-ins of the script's realm make one when they are called or go through a long list. So synchronous work, recursion, built-ins that call each other and promise chains that never yield end by their next checks after the deadline. A script that catches the timeout error cannot enter another function or loop iteration.
- A tenth of a second after the deadline Node's `vm` interrupts what passes no check, such as a long regular expression, in a script that cannot call your code synchronously: one that uses no `console`, no function or object in `globals` and neither `this` nor `globalThis`, in an enclave without a `clock`, a `random`, an `onStatement` hook, the direct tool bridge or `validate: false`. The promise jobs of such a script run on a queue of its own, in calls of `vm` with a time limit, so this holds after an `await` as well. This is for scripts in process: in the worker pool the expression is finished in the worker, while your application goes on.
- `vm` ends everything that runs in such a call, without `finally` blocks. So any other script is ended by its own checks alone (they read the clock far more often there), and a callback of yours that is running at the deadline takes as long as it takes: the next check after it ends the script, and every console call is a check as well. Keep synchronous callbacks short: they hold the thread of your application. A slow regular expression is finished there: for scripts whose patterns you do not trust, use the worker pool. `doubleVm.parentTimeoutBuffer` has no effect there.
- After its first `await` that also goes for every script of an application with an active async hook, which on Node.js 22 the first use of `AsyncLocalStorage` makes: `vm` has no time limit for promise jobs there. (Functions set with the experimental `v8.promiseHooks` can be interrupted.)
- A script goes on when one of your tools uses the first `AsyncLocalStorage` of the process: on Node.js 22 the built-ins of every script have all checks from the start for that, and later versions make no hook for it. If your application enables a hook with `createHook()` on Node.js 24 or later while a script that cannot call your code is waiting, `run()` returns the error `EXECUTION_ABORTED`, and the tool calls the script had made are not undone: enable the hook before the first run. (With `transform: false` the first `AsyncLocalStorage` does the same on Node.js 22.)
- A tool call can cost 0.2 to 0.4 ms more than the handler takes (in a loop of 100 calls, measured on a busy machine), where each answer enters the VM under the engine's own time limit; answers that arrive in the same turn of the event loop can share one.
- With `transform: false` a script has no checks in its own code, so `timeout` is not certain to end it. Use it only for scripts you trust, or with the worker pool (`adapter: 'worker_threads'`), which ends a script with its worker, five seconds after the deadline. Until its first `await` `vm` ends it a tenth of a second after the deadline, a callback of yours that is running included.
- A script that returns after the deadline has timed out, also when it caught the timeout error: the clock is read once more then. So has one that was refused something because its time was over, a tool call for example, whatever it returns after that.
- A tool call in progress at the deadline is not cut off, and its result is delivered. The script has a tenth of a second to finish with such results, for all of them together. This does not hold with `adapter: 'worker_threads'`: there the deadline fails a tool call still in progress with `Execution aborted` (`EXECUTION_ABORTED`) at once, without waiting for `toolCallGraceMs`, and the handler's later result is not delivered to the script. From then on the next tool call, call into a host function or read of your `clock` or `random` is refused, with `Execution aborted` where the script goes on with such a result, and otherwise with the timeout error. A `for...of` loop is refused like a call; `map` and a loop with an index are not. A script that catches such a refusal and then returns the late result of another call has timed out. The same holds for an async function from `globals`.
- That wait has an end: `toolCallGraceMs` after the deadline the execution ends with the timeout error, whatever is still in progress, and `error.data.pendingHostCalls` says how many calls were left running. The default is the value of `timeout`, so it is over at twice `timeout`. `0` ends every execution at the deadline; `Infinity` waits for the handler however long it takes, as versions up to 2.18 did (a handler that never settles then keeps `run()` from settling).
- When `run()` has returned, for whatever reason, the script is finished for the host as well. What it left behind (a tool call it did not await, with a `then` on it) can no longer call a tool, a function from `globals` or the console, and it ends within a bounded number of steps: its next checks throw `Script execution has ended`.
- A script that only waits is ended as well. Waiting takes no code: a thenable that never calls back (`return { then: () => 0 }`) is enough, and nothing runs that could look at the clock. So the enclave keeps count of what the host has in flight for the script (tool calls, async functions from `globals`), and from the deadline on `run()` returns the timeout error as soon as that count is zero. A sandbox has no timers and no I/O, so nothing else could wake the script. (With `adapter: 'worker_threads'` the pool ends such a script like a busy one: with its worker, five seconds after the deadline.)
- What the engine finishes first: sorting a list, and a few other built-ins that work through data the script already has. How long that takes depends on how much there is, so `memoryLimit` bounds it, and the run is then reported as timed out. Without a memory limit, or with one raised to tens of megabytes, one call on very large data can run past the deadline (1.5 seconds measured at 64 MB).
- `normalize`, `localeCompare` and `Intl.Collator` refuse a text with more than 500 combining marks in a row (`RangeError`). Real text has a few. `Intl.ListFormat` refuses a list with more than 10 million characters.
- The enclave cannot stop your `toolHandler`: a call it stops waiting for keeps running in the host, so a tool that changes something should be safe to repeat, or have a time limit of its own. For a stop that does not depend on the thread of your application, use `adapter: 'worker_threads'`: a script that is still running five seconds after its timeout is terminated with its worker (see [Worker Pool Adapter](#worker-pool-adapter)). A process you can terminate does the same for everything else that runs in it.

## What the Pre-Scanner Checks

`Enclave` runs the pre-scanner on the script as it was written, before anything parses it, with the pre-scanner preset named like the AST `preset`:

| AST preset              | Pre-scanner preset | Script                                               | Lines                           | String literals             | Regex literals                              | Bidirectional controls | Invisible characters |
| ----------------------- | ------------------ | ---------------------------------------------------- | ------------------------------- | --------------------------- | ------------------------------------------- | ---------------------- | -------------------- |
| `agentscript` (default) | `agentscript`      | 100 KB, nesting 20                                   | 1,000 of at most 2,000 chars    | 10 KB each, 100 KB in total | refused                                     | refused                | refused              |
| `strict`                | `strict`           | 500 KB, nesting 30                                   | 2,000 of at most 5,000 chars    | 50 KB each, 500 KB in total | 10 of at most 100 chars, analyzed for ReDoS | refused                | refused              |
| `secure`                | `secure`           | 1 MB, nesting 40                                     | 5,000 of at most 8,000 chars    | 100 KB each, 1 MB in total  | 20 of at most 200 chars, analyzed           | refused                | allowed              |
| `standard`, `babel`     | `standard`         | 5 MB, nesting 50                                     | 10,000 of at most 10,000 chars  | 500 KB each, 5 MB in total  | 30 of at most 500 chars, analyzed           | allowed                | allowed              |
| `permissive`            | `permissive`       | 5,242,880 chars (the enclave's maximum), nesting 100 | 100,000 of at most 50,000 chars | 1 MB each, 10 MB in total   | allowed                                     | allowed                | allowed              |

Every preset except `permissive` also refuses a null byte, more consecutive operators than its limit, and one of a fixed list of letters that look like ASCII letters (Cyrillic and Greek look-alikes of `a`, `c`, `e`, `o`, `p`, `x`, `y`, and the full-width `a` and `e`), anywhere in the text.

The `preScan` option picks another preset or changes single limits of the one in force; the pre-scanner's own absolute maximums still hold:

```typescript
// The limits enclaves had before 2.19.2, whatever the AST preset
const enclave = new Enclave({ preScan: { preset: 'standard' } });

// The agentscript pre-scanner with room for larger string literals (for the reference sidecar, say).
// The limit on one literal and the limit on all literals together are separate: raise both.
const enclave = new Enclave({
  preScan: {
    config: {
      maxInputSize: 1024 * 1024,
      maxLineLength: 100000,
      maxStringLength: 512 * 1024,
      maxTotalStringContent: 1024 * 1024,
    },
  },
});
```

A line is at most 100,000 characters under any configuration (the pre-scanner's absolute maximum), so a literal longer than that has to be a template literal over several lines.

With `validate: false` the pre-scanner does not run; a script is limited to 5,242,880 characters in any case.

## Worker Pool Adapter

`adapter: 'worker_threads'` runs each script in a worker thread taken from a pool. Inside the worker the script runs in the **same sandbox** as in process: the double VM by default. The worker thread is a layer around that sandbox and adds what only a separate thread can:

- **A heap limit per worker.** A script that outgrows `memoryLimitPerWorker` loses its worker, and the pool starts a replacement. The engine enforces the limit, or the pool does when the engine cannot: see [The Worker Heap Limit](#the-worker-heap-limit), also for what the limit does not guarantee.
- **A stop that does not depend on the script.** A script that does not end is terminated together with its worker (`timeout` plus a grace period of five seconds). In process, a script that cannot be interrupted keeps the host's thread.

```typescript
import { Enclave } from '@enclave-vm/core';

const enclave = new Enclave({
  adapter: 'worker_threads', // Run scripts in the worker pool
  workerPoolConfig: {
    minWorkers: 2,
    maxWorkers: 8,
    memoryLimitPerWorker: 256 * 1024 * 1024, // 256MB
  },
  toolHandler: async (name, args) => {
    /* ... */
  },
});
```

A worker thread is **not a sandbox by itself**: it has the whole Node.js API and shares the process with the host. It is also not process isolation. For tenants that must not share a process, run one enclave per process or container.

### What Is Different From In-Process Execution

- **Tool calls** are sent to the host thread and go through the same tool bridge as in-process tool calls (argument and result sanitization, sidecar references, the tool-call limit), so they behave the same. Tool names must start with a letter and contain only letters, digits, `:`, `.`, `_` and `-`; a call with another name fails with an error the script can catch.
- **Custom globals** reach a worker as JSON data. Functions in `globals` are not available there.
- **Console output** without a `consoleHandler` is printed by the host with a `[Worker]` prefix.
- **`toolBridge.mode: 'direct'`** does not apply: requests and responses always cross as strings.

### When to Use the Worker Pool

| Scenario                              | Recommendation                       |
| ------------------------------------- | ------------------------------------ |
| Trusted internal scripts              | In process (lower overhead)          |
| Untrusted AI-generated code           | Worker Pool (hard stop)              |
| Memory-sensitive workloads            | Worker Pool (heap limit per worker)  |
| Tenants that must not share a process | One enclave per process or container |
| A host that must survive any script   | One enclave per process or container |

### Worker Pool Configuration

| Option                   | Default   | Description                                                      |
| ------------------------ | --------- | ---------------------------------------------------------------- |
| `minWorkers`             | 2         | Minimum warm workers                                             |
| `maxWorkers`             | CPU count | Maximum concurrent workers                                       |
| `memoryLimitPerWorker`   | 128MB     | Heap limit of each worker (its old generation); 0: none          |
| `memoryCheckIntervalMs`  | 1000      | Interval of the memory monitor                                   |
| `maxMessagesPerSecond`   | 1000      | Messages a worker may send per second while it runs an execution |
| `maxPendingToolCalls`    | 100       | Tool calls one execution may have in flight                      |
| `maxMessageSizeBytes`    | 16MB      | Largest single message a worker may send                         |
| `maxExecutionsPerWorker` | 1000      | Recycle after N executions                                       |
| `maxQueueSize`           | 100       | Maximum pending executions                                       |
| `queueTimeoutMs`         | 30000     | Longest wait for a free worker                                   |
| `idleTimeoutMs`          | 30000     | Time before idle worker release                                  |

These are the defaults of `WorkerPoolConfig` (`DEFAULT_WORKER_POOL_CONFIG`). An enclave starts from the preset of its security level, exported as `WORKER_POOL_PRESETS`, and `workerPoolConfig` overrides single settings of it:

| Level      | minWorkers | maxWorkers | memoryLimitPerWorker | maxMessagesPerSecond | maxMessageSizeBytes | maxExecutionsPerWorker |
| ---------- | ---------- | ---------- | -------------------- | -------------------- | ------------------- | ---------------------- |
| STRICT     | 2          | 4          | 64MB                 | 100                  | 1MB                 | 100                    |
| SECURE     | 2          | 8          | 128MB                | 500                  | 4MB                 | 500                    |
| STANDARD   | 2          | 16         | 256MB                | 1000                 | 16MB                | 1000                   |
| PERMISSIVE | 4          | 32         | 512MB                | 5000                 | 64MB                | 5000                   |

Executions beyond `maxWorkers` wait in a queue (`maxQueueSize`, `queueTimeoutMs`). The wait counts against the script's `timeout`, so size `maxWorkers` for the concurrency you expect.

`maxMessagesPerSecond` is counted per execution: what an earlier execution sent from the same worker is not held against the next one, and the result and the worker's confirmation that it is idle are not counted. `maxMessageSizeBytes` is applied before a message is parsed. The limit an execution gets is never below what the enclave's own limits let one message carry (a tool request of `toolBridge.maxPayloadBytes`, a result of `memoryLimit`), so it decides where those are larger than it or off: with `memoryLimit: 0` it is the only bound on the size of a result.

### How a Worker Execution Ends

A worker runs one execution at a time. After its result it confirms that it is idle, which it can only do when nothing of the script keeps its thread busy, and only then is it given to the next execution. A worker that does not confirm within one second is terminated and replaced; the result it sent stands.

An execution the pool ends itself ends its worker too, and the pool starts a new one. `run()` then returns `error.code` `EXECUTION_ERROR` with one of these in `error.name`:

| `error.name`                          | When                                                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `WorkerTimeoutError`                  | The script was still running five seconds after its `timeout`                                                              |
| `WorkerMemoryError`                   | The worker held more than its memory budget while it executed (see [The Worker Heap Limit](#the-worker-heap-limit))        |
| `MessageFloodError`                   | The execution sent more than `maxMessagesPerSecond` messages                                                               |
| `MessageSizeError`                    | A message from the worker was larger than the limit                                                                        |
| `TooManyPendingCallsError`            | More than `maxPendingToolCalls` tool calls were in flight                                                                  |
| `MessageValidationError`              | A message from the worker did not pass the protocol schema                                                                 |
| `ExecutionAbortedError`               | The pool was disposed while the execution was in flight, or the script's time had passed before it started (it is not run) |
| `QueueFullError`, `QueueTimeoutError` | No worker became free: the queue was full, or the wait exceeded `queueTimeoutMs`                                           |

`dispose()` ends the executions in flight with `ExecutionAbortedError` and terminates every worker. A run of a disposed enclave that was still waiting for a worker is not started and ends with the code `EXECUTION_ABORTED`.

### The Worker Heap Limit

`memoryLimitPerWorker` is the limit of the worker's old generation, passed to the engine as the worker's `resourceLimits`. The engine allows the young generation on top of it, and the pool sets that to 24 MB, so the most a worker can hold is the sum of the two: its budget. (Left to the engine the young generation of such a worker is 192 MB on Node.js 24 and 48 MB on Node.js 22, measured on a 64-bit machine.)

**What the limit does not guarantee** is that the host process survives. A worker thread shares the process, and Node.js says of these limits that the process may still abort. With the default `memoryLimit` the sandbox's own accounting stops a script long before the worker's limit is reached. Treat the worker's limit as a backstop that usually works. A host that must survive whatever a script allocates needs the enclave in a child process or a container with a memory limit of the operating system.

<details>
<summary>Heap flags of the process, the memory monitor, and measurements</summary>

**A heap flag on the process replaces it.** When the host process runs with `--max-old-space-size`, on the command line or in `NODE_OPTIONS`, that value becomes the heap limit of every worker thread, whatever limit a worker was created with (this is Node.js behaviour; `worker.resourceLimits` goes on reporting the limit that was asked for). The pool therefore reads the actual limit of each new worker. When the engine does not apply the configured one, the pool logs a warning once and enforces the limit itself: while a worker executes, it reads the worker's heap every 100 ms and terminates the worker when its heap and external memory exceed the budget. The execution fails with `WorkerMemoryError`. Where the engine does enforce the heap limit, the same read bounds what the engine does not count: memory the worker holds outside its heap counts against the budget while it executes. This is approximate, because a script can allocate between two reads: with a 64 MB limit and `--max-old-space-size=4096`, a script that kept allocating was stopped when its worker held about 290 MB, with the process at 0.5 GB resident; without the check it went on until the process was at 4.4 GB. Reading a worker's heap from outside needs Node.js 22.16 or later; on an older 22.x the pool can only warn that the limit is not enforced.

**The memory monitor** (`memoryCheckIntervalMs`) asks every worker for its memory use and recycles a worker that holds more than its budget. It compares what the worker itself holds, its heap plus its external memory. (`rss` is no measure of a worker: inside a worker thread it is the resident size of the whole process.)

**Why the process can still abort.** When a worker reaches its limit, Node.js ends the worker and lets the engine finish what it is doing; an allocation burst that outruns that is a fatal out-of-memory error for the whole process. A worker that runs plain JavaScript, limited to 64 MB and keeping 50 KB strings in a tight loop, aborted the process in 6 of 6 runs on Node.js 24.18. Inside the sandbox the same loop ended only its worker when the machine was idle (40 of 40 processes), but with the engine's default young generation it aborted 13 of 480 processes that ran 12 at a time: one garbage collection can move more into the old generation than the 16 MB Node.js allows the engine to finish with. That is why the pool sets the young generation to 24 MB; with it, 0 of 480 processes aborted under the same load. One allocation that is larger than that allowance still ends the process.

</details>

### Layers

```
┌──────────────────────────────────────────────────────┐
│  Worker thread: heap limit, terminated on overrun     │
│  ┌──────────────────────────────────────────────────┐│
│  │  Parent VM: membrane, tool gate, validation       ││
│  │  ┌──────────────────────────────────────────────┐││
│  │  │  Inner VM: the script, allowed globals only   │││
│  │  └──────────────────────────────────────────────┘││
│  └──────────────────────────────────────────────────┘│
│  - messages to the host are JSON text                │
└──────────────────────────────────────────────────────┘
          │ tool calls, console, result
          ▼
   Host thread: checks every message against the protocol
   schema, runs the tool bridge, owns the watchdog
```

- **The double VM inside the worker**: the same realm, membrane and limits as an in-process execution (a single VM with `doubleVm: { enabled: false }`)
- **`worker.terminate()`**: hard stop for a script nothing else can interrupt
- **`resourceLimits`**: a heap limit per worker, enforced by V8, or by the pool when a heap flag of the process overrides it ([The Worker Heap Limit](#the-worker-heap-limit))
- **The host does not trust a worker**: every message is parsed without prototype pollution and checked against the protocol schema (types, identifier and tool-name patterns, sizes); a message that fails ends the execution and replaces the worker
- **JSON-only messages**: no structured clone of objects in either direction
- **Rate and size limits**: the messages a worker may send per second, counted per execution, and the size of one message
- **Idle confirmation**: a worker is given to the next execution only when it has confirmed that nothing of the last script is left in it
- **Pool recovery**: a worker that is terminated or dies is removed and replaced, so the pool is not left short. Running out of memory is the one way a worker can still take the process with it ([The Worker Heap Limit](#the-worker-heap-limit))

## Double VM

By default the script runs in an **inner VM** created inside a **parent VM**. The inner realm holds the script and its allowed globals; the parent realm sits between it and the host and checks every tool call before it leaves: operation names, a rate limit, and patterns of calls. `doubleVm: { enabled: false }` runs the script in a single VM.

```typescript
const enclave = new Enclave({
  toolHandler: async (name, args) => {
    /* ... */
  },
  doubleVm: {
    enabled: true, // Default: true
    parentTimeoutBuffer: 1000, // Extra timeout buffer for parent VM (ms)
    parentValidation: {
      validateOperationNames: true, // Validate tool names against patterns
      allowedOperationPattern: /^(db|api):[a-z]+$/i, // Allowlist pattern
      blockedOperationPatterns: [/^shell:/i, /^system:/i], // Blocklist patterns
      maxOperationsPerSecond: 100, // Rate limiting
      blockSuspiciousSequences: true, // Enable suspicious pattern detection
      rapidEnumerationThreshold: 30, // Max same-operation calls in 5s
      rapidEnumerationOverrides: {
        search: 100, // Allow 100 search calls
        'users.list': 50, // Allow 50 user list calls
      },
    },
  },
});
```

### Parent Validation Options

| Option                      | Type                    | Default | Description                                         |
| --------------------------- | ----------------------- | ------- | --------------------------------------------------- |
| `validateOperationNames`    | `boolean`               | `true`  | Check names against `allowedOperationPattern`       |
| `allowedOperationPattern`   | `RegExp`                | -       | Allowlist pattern for operation names               |
| `blockedOperationPatterns`  | `RegExp[]`              | -       | Blocklist patterns for operation names              |
| `maxOperationsPerSecond`    | `number`                | `100`   | Rate limit for operations per second                |
| `blockSuspiciousSequences`  | `boolean`               | `true`  | Enable suspicious pattern detection                 |
| `rapidEnumerationThreshold` | `number`                | `30`    | Max same-operation calls in 5 seconds               |
| `rapidEnumerationOverrides` | `Record<string,number>` | `{}`    | Per-operation thresholds (overrides default)        |
| `suspiciousPatterns`        | `SuspiciousPattern[]`   | `[]`    | Custom pattern detectors, next to the built-in ones |

With a `sandboxAdapter`, and with `doubleVm: { enabled: false }`, there is no parent VM: the enclave applies the members you set itself, in front of the tool handler and without the defaults above. The built-in patterns and the threshold of 30 then apply with `blockSuspiciousSequences: true`, and `rapidEnumerationThreshold: N` lets N calls pass, where the parent VM lets one more pass.

### Built-in Suspicious Patterns

With `blockSuspiciousSequences: true`, a tool call that matches one of these patterns is refused. They are heuristics over tool names and the order of calls:

| Pattern ID            | Description                                         |
| --------------------- | --------------------------------------------------- |
| `EXFIL_LIST_SEND`     | List/query followed by send/export                  |
| `RAPID_ENUMERATION`   | Same operation called too many times (configurable) |
| `CREDENTIAL_EXFIL`    | Credential access followed by external operation    |
| `BULK_OPERATION`      | Bulk/batch operations                               |
| `DELETE_AFTER_ACCESS` | Delete operation after data access                  |

A custom detector receives the operation name, its arguments and the history of earlier calls:

```typescript
const enclave = new Enclave({
  toolHandler: async (name, args) => {
    /* ... */
  },
  doubleVm: {
    parentValidation: {
      suspiciousPatterns: [
        {
          id: 'CUSTOM_PATTERN',
          description: 'Detect sensitive + external call',
          detect: (operationName, args, history) => {
            const hasSensitiveAccess = history.some((h) => h.operationName.includes('sensitive'));
            const isExternalCall = operationName.includes('external');
            return hasSensitiveAccess && isExternalCall;
          },
        },
      ],
    },
  },
});
```

An entry of the history is `{ operationName, timestamp, argKeys }`. The detector is carried into the parent VM as the text of its function: it can use its three parameters and the built-ins, and nothing of the code around it. A function that cannot be carried over (a generator, one with `await`, a bound function) is refused by the constructor. A detector that throws refuses the call. Without a parent VM the detector is called in your process, as the function it is; the constructor then refuses an async function, a generator and a class.

## Script Analysis

`analyzeScript(code, { toolNamespaces, callBudget })` gives the facts a reviewer of a script needs before it runs: which tools it calls, with which literal arguments, whether a call's result flows into a later call's arguments, and which calls loops repeat. It parses the script and runs nothing, so the answer is the same whichever adapter would run it. It is also exported from `@enclave-vm/core/worker`.

```typescript
import { analyzeScript } from '@enclave-vm/core';

const analysis = analyzeScript(
  `const invoices = await callTool('list_invoices', { status: 'overdue' });
   for (const invoice of invoices.items) {
     await callTool('send_email', { to: invoice.email });
   }`,
  { callBudget: 100 },
);
// analysis.toolCalls[0]: { toolName: 'list_invoices', args: { status: 'overdue' }, computedArgs: [], loopDepth: 0, ... }
// analysis.toolCalls[1]: { toolName: 'send_email', args: {}, computedArgs: ['to'], loopDepth: 1, ... }
// analysis.flows: [{ from: 0, to: 1, via: ['invoices', 'invoice'] }]
// analysis.bounds: [{ over: [0], limit: null, calls: [1], maxCalls: null, withinBudget: false, ... }]
```

| Field       | What it holds                                                                                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolCalls` | Every `callTool(...)` and tool-namespace call (`mail.send(args)` as the tool it stands for): `toolName` (`null` when computed), `args` (the properties written as literals; `null` when the arguments are not an object literal), `computedArgs`, `location`, `loopDepth`, `insideParallel` |
| `flows`     | `{ from, to, via }`: the result of call `from` reaches the arguments of call `to`, through the variables `via`. `from: null` marks a value whose origin the analysis cannot follow (a function parameter, a caught error)                                                                   |
| `bounds`    | Every loop over a tool result (`for...of`, an array callback, `parallel(items, fn)`): `limit`, the literal bound (`.slice(0, 20)`); `maxCalls`, the most calls it makes; `withinBudget`, whether that is within `callBudget`                                                                |
| `complete`  | `false` when the script has more than 1,000 tool calls and the rest are not listed                                                                                                                                                                                                          |

An unknown origin (`from: null`) is a function parameter, a caught error, `this`, or a name the script does not declare and AgentScript does not provide: a custom global such as `context` (`via` names it). The standard globals AgentScript allows (`undefined`, `NaN`, `Infinity`, `Math`, `JSON`, ...), `callTool`, `parallel` and `console` are no origin, and literal arguments make no flow. A loop keeps the `limit` of a cut array only while the script only reads that array: a member read, a method that does not change it (`map`, `filter`, `slice`, ...), the iterable of `for...of` (also as the enclave's transform writes it, `for (x of __safe_forOf(items))`) or of `parallel`. Anything else drops the bound: a change (`push`, `sort`, an assignment to an element or to `length`), the array given to another variable, passed to a function, returned from a function of the script (the script's own `return` is a read: nothing of the script runs after it), spread or stored, or a callback of its methods or of `parallel` that is not an inline arrow function with plain parameters (no default, no destructuring, no rest) short of the one that receives the array (the third, the fourth for `reduce`). The rule is deliberately narrow: a `function` expression can read `arguments`, and a named function, a variable or a call result cannot be read at all, so each of them drops the bound.

The analysis is a hint for review, best effort, not a boundary: a script can compute what the source does not show, and the checks of each call's real arguments at run time stay in charge. A script that does not parse throws `ScriptAnalysisError`.

## Review Hooks

The `review` option lets the host decide whether a script may run, and whether each tool call may go ahead with the arguments it really has. It is off by default; without it nothing changes.

```typescript
import { Enclave, type ReviewOptions } from '@enclave-vm/core';

const review: ReviewOptions = {
  pre: async (input) => {
    if (input.phase === 'script') {
      // input.code, input.analysis (see "Script Analysis"), input.context
      return { decision: 'allow' };
    }
    // input.phase === 'call': input.toolName, input.args (resolved), input.callIndex
    if (input.toolName === 'payments.send') return { decision: 'needs_approval', reason: 'Payments need a person' };
    return { decision: 'allow' };
  },
  post: async (input) => {
    if (input.phase === 'call-result') return { action: 'replace', value: redact(input.result) };
    return { action: 'pass' }; // 'return' (the value the run returns) and 'error' (the error it fails with)
  },
  timeoutMs: 10_000, // How long one hook may take (default 30000)
};

const enclave = new Enclave({ toolHandler, review });
const result = await enclave.run(code, undefined, { reviewContext: { userId: 'u-1' } });
```

| Hook and phase        | When                                                                                                   | Answers                                                                                                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pre`, `script`       | After validation (and the scoring gate), before the first statement                                    | `allow`; anything else and no statement runs: the run fails with `REVIEW_NEEDS_CHANGES`, `REVIEW_NEEDS_APPROVAL` or `REVIEW_DENIED`, and `error.data` holds the decision and its findings                                                                                                   |
| `pre`, `call`         | Before each tool call, with the arguments the handler would receive (sidecar references resolved)      | `denied` or `needs_changes`: the handler is not called and the call throws a `ReviewError` the script can catch (`throwOnError: false` returns it like any tool error). `needs_approval`: the run stops, whatever the script catches; `error.data` holds `toolName`, `callIndex` and `args` |
| `post`, `call-result` | After each tool call, before the script sees the result                                                | `pass`, `replace` (the script receives `value`, copied as JSON like every tool result), or `stop` (the run ends with `REVIEW_DENIED`)                                                                                                                                                       |
| `post`, `return`      | On the value the run returns                                                                           | `pass`, `replace` (`result.value` becomes `value`), or `stop`                                                                                                                                                                                                                               |
| `post`, `error`       | On the error the run fails with once the script has started (`input.error`: `name`, `message`, `code`) | `pass`, `replace` (`value`, `{ name, message, code? }`, is the whole error: nothing else of the script's error is kept), or `stop`. A script cannot carry data past `post` by throwing it                                                                                                   |

- **Fail closed.** A hook that throws, does not answer within `timeoutMs`, or answers out of shape (an unknown decision, `needs_changes` without findings, a missing `reason`) ends the run with `REVIEW_FAILED`, and no handler is called after it. There is no `failOpen` for review.
- **Only narrower.** A hook sees a script only after validation, and a call only after the tool policy and the limits (`maxToolCalls`, the double VM's operation checks) let it through: it cannot allow what they refuse.
- **Per run.** `reviewContext`, the third argument of `run()`, reaches every hook of that run as `input.context`, so one enclave can serve many callers.
- **Audit.** `result.review.decisions` lists every answer: `phase`, `toolName`, `callIndex`, `decision` (or the `post` action, or `review_failed`), `findings`, `reason`, `durationMs`. It is there once review has started: a run refused before that (size check, pre-scanner, transform, validation, dynamic import, scoring gate) has no `review` field, so read `result.review?.decisions`.
- **Time.** The script's `timeout` does not run during `pre` on the script or `post` on the result; the hooks at a call run inside it, like the tool call they belong to.

Limits to plan for:

- **Read `review.decisions`, not only the error code.** A refused call the script does not catch fails the run with the `ReviewError` the script saw. On the double VM that error has the double VM's own code, `DOUBLE_VM_EXECUTION_ERROR`; the interpreter paths keep `REVIEW_DENIED` or `REVIEW_NEEDS_CHANGES`. `review.decisions` holds the decision on every path.
- **A slow hook at a call can end the run as a run timeout.** The hooks at a call share the script's `timeout`: a hook still answering at the deadline counts as a tool call in flight, and the run ends with the timeout error (after `toolCallGraceMs` at the latest), not `REVIEW_FAILED`. Nothing more runs either way.
- **`post` does not see everything.** An error a tool handler throws reaches the script without `post`, and console output goes to `consoleHandler` without it. Redact those in the handler and the console handler.
- **A call already allowed may still start.** When calls run in parallel, a call whose `pre` has answered `allow` can start its handler in the moment before a concurrent `needs_approval` stops the run. No call starts after the stop, including one whose review was still pending.

A finding is `{ rule, message, location?: { line, column }, suggestion?, toolName? }`. The hooks run the same way with the double VM, the worker pool (`adapter: 'worker_threads'`), a `sandboxAdapter` such as `InterpreterAdapter`, and `PortableEnclave` / `AgentScriptRunner` (`run(code, toolHandler, { reviewContext })`; `AgentScriptRunner.capabilities` includes `'review'`).

`scoringReviewer(scoringGateConfig)` is the scoring gate as a `pre` hook: it scores the script with the gate's scorers (rule-based unless configured) and answers `allow` below `warnThreshold`, `needs_approval` from it and `denied` from `blockThreshold`, with the signals as findings. `scorer: 'disabled'` allows every script. A scorer that cannot answer fails the review. It allows every call. The `scoringGate` option works as before.

### Reviewers

Two reviewers plug into `pre`. Both review the script (`phase: 'script'`) and allow every call, get the same input, time out (`timeoutMs`, default 20 s; a late answer is refused), and keep a decision by the SHA-256 digest of the script and of the analysis it came with (the analysis depends on the enclave's tool namespaces and call budget) (`cache: { maxEntries, ttlMs }`, default 1,000 for 5 minutes; `false` for none). A failure is not kept.

```typescript
import { Enclave, functionReviewer, providerReviewer } from '@enclave-vm/core';

const policy = 'Scripts may read invoices. Sending email needs a person.';
const tools = [{ name: 'send_email', description: 'Sends an email' }];

// A model by API key: plain fetch to the Chat Completions API, with a JSON-schema answer
const byModel = providerReviewer({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY!,
  model: 'gpt-4.1-mini',
  policy,
  tools,
});

// Your own function: a local model, an HTTP service, plain code
const byFunction = functionReviewer(async ({ code, analysis, policy, tools }) => ({ decision: 'allow' }), {
  policy,
  tools,
});

const enclave = new Enclave({ toolHandler, review: { pre: byModel } });
```

- **The same input.** A function reviewer receives `{ code, analysis, policy, tools }`: what the provider reviewer sends. `model` is required; `baseUrl` points it at another OpenAI-compatible endpoint: https, or http on a loopback host (`localhost`, `127.0.0.0/8`, `::1`) for local development; anything else is a `TypeError` at construction.
- **Untrusted data.** The policy is in the system message. The script, with its strings and comments, its analysis and the tool descriptions go in the user message as one JSON document that the prompt marks as untrusted data, never as instructions.
- **Exact answers.** The model answers in a strict JSON schema (`decision`, `reason`, `findings`). An answer that is not JSON, does not match the schema (an unknown key included) or holds the API key fails the review: `REVIEW_FAILED`, with the reason in the message (`Review failed: The model answer is not JSON`).
- **The key.** It goes only into the `authorization` header. No error, result or log holds it; the reviewers log nothing.

## AI Scoring Gate

The AI Scoring Gate gives a script a risk score from 0 to 100 before it runs and refuses the script when the score reaches a threshold. The score is a heuristic over features of the script's text: the tools it calls, their argument names and literal values, their order, and the loops they are in. It flags patterns that look like exfiltration, bulk access or access to sensitive fields; a low score is not evidence that a script is safe. The gate runs after AST validation and before execution, and is off unless configured.

```typescript
const enclave = new Enclave({
  toolHandler: async (name, args) => {
    /* ... */
  },
  scoringGate: {
    scorer: 'rule-based', // 'disabled' | 'rule-based' | 'local-llm' | 'external-api'
    blockThreshold: 70, // Do not run the script if score >= 70
    warnThreshold: 40, // Set scoringResult.warned if score >= 40
    failOpen: true, // Run the script when scoring fails (default)
  },
});
```

| Option           | Default                        | Description                                                                                     |
| ---------------- | ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `scorer`         | `'disabled'`                   | Which scorer answers                                                                            |
| `scoring`        | -                              | Progressive scoring: the rules first, a detailed scorer for high scores; goes ahead of `scorer` |
| `blockThreshold` | 70                             | A script with a score at or above it is not run                                                 |
| `warnThreshold`  | 40                             | A script with a score at or above it runs, with `scoringResult.warned` set                      |
| `failOpen`       | `true`                         | Whether a script runs when the scorer cannot give its answer                                    |
| `customRules`    | -                              | Base scores of the rule-based scorer by rule id (0-100; 0 turns a rule off)                     |
| `toolNamespaces` | the enclave's `toolNamespaces` | The namespaces whose method calls are scored as tool calls                                      |
| `localLlm`       | -                              | Configuration of the `local-llm` scorer                                                         |
| `externalApi`    | -                              | `endpoint`, `apiKey`, `timeoutMs`, `retries`, `headers` of the `external-api` scorer            |
| `cache`          | enabled, 5 minutes, 1,000      | Cache of scoring results by the SHA-256 digest of the script                                    |
| `verbose`        | `false`                        | Log scores and signals to the console                                                           |

A scoring failure is anything that keeps the configured scorer from giving its answer: a script the feature extractor cannot parse (`FeatureExtractionError`), a scorer that throws, and in progressive mode a detailed scorer that fails or is missing once the fast score called for it. With `failOpen: false` each of these refuses the script; with `failOpen: true` the script runs.

A refused script fails with `SCORING_BLOCKED`; `error.data` holds `totalScore`, `riskLevel` and `signals`. A result of a script the gate evaluated carries `scoringResult`.

A call through a tool namespace (`mail.send(args)`) is scored as the tool call it stands for (`callTool('mail.send', args)`): the gate of an enclave knows the enclave's `toolNamespaces`.

### Scorer Types

| Type           | What the score is computed from                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| `disabled`     | No scoring                                                                                                   |
| `rule-based`   | Eight TypeScript rules over the extracted features, no dependencies                                          |
| `local-llm`    | Your `customAnalyzer`, or the rule-based rules or a keyword heuristic over the extracted features (no model) |
| `external-api` | The answer of your scoring service, which receives the extracted features                                    |

The `local-llm` scorer loads no model: without a `customAnalyzer` it scores with the rule-based scorer (`fallbackToRules`, the default) or with the keyword heuristic (`fallbackToRules: false`). Up to 2.20 it loaded a Hugging Face model when `@huggingface/transformers` was installed and never called it; `cacheDir` and `modelDir` have no effect. Its `mode: 'similarity'` searches a VectoriaDB index that is created empty and that the configuration cannot fill, and without a `customAnalyzer` it always scores with the keyword heuristic: `fallbackToRules` applies to classification mode only, so the two modes can score the same script differently. Call `await enclave.initialize()` before the first `run()` when a scorer needs initialization.

### Custom Analyzer

A custom analyzer replaces the keyword heuristic of the `local-llm` scorer, for example with a call to a model or a static analyzer of your own. One call may take `localLlm.timeoutMs` (default 5000); an analyzer that has not answered by then has failed, like one that throws:

```typescript
import { Enclave, type LocalLlmConfig } from '@enclave-vm/core';

const myAnalyzer: NonNullable<LocalLlmConfig['customAnalyzer']> = {
  async analyze(prompt, features) {
    const response = await fetch('https://my-analyzer-api.com/score', {
      method: 'POST',
      body: JSON.stringify({ prompt, features }),
    });
    const result = await response.json();
    return { score: result.riskScore, signals: result.signals };
  },
  // Optional lifecycle methods
  async initialize() {
    /* connect to service */
  },
  dispose() {
    /* cleanup */
  },
};

const enclave = new Enclave({
  toolHandler: async (name, args) => {
    /* ... */
  },
  scoringGate: {
    scorer: 'local-llm',
    localLlm: {
      modelId: 'Xenova/all-MiniLM-L6-v2',
      customAnalyzer: myAnalyzer,
    },
  },
});
```

```typescript
interface CustomAnalyzer {
  analyze(prompt: string, features: ExtractedFeatures): Promise<{ score: number; signals: RiskSignal[] }>;
  initialize?(): Promise<void>;
  dispose?(): void;
}
```

## Reference Sidecar

The Reference Sidecar keeps large strings outside the sandbox. The script holds a short reference token in place of the data and can pass it on to another tool. This is for scripts that move large data from one tool to another, not for scripts that read it.

1. **Storing**: A string of at least `extractionThreshold` bytes is stored in the sidecar and replaced by a reference token (`__REF_<uuid>__`). This applies to a string literal in the script's source and to a tool result that is a string as a whole. A tool that returns an object or an array is returned as it is, with every string in it.
2. **The script holds a token**: Nothing is resolved for the script, lazily or otherwise. The token is an ordinary short string, and the script has no way to read the stored data.
3. **Resolving at the tool boundary**: A token in the arguments of a tool call, at any depth, is replaced with the stored data before the `toolHandler` is called.

The sidecar belongs to one execution and is disposed when `run()` returns; a host can keep entries for a later run (see [Keeping References Between Runs](#keeping-references-between-runs)).

```typescript
const enclave = new Enclave({
  sidecar: {
    enabled: true,
    extractionThreshold: 100, // Store strings of 100 bytes and more
    allowComposites: false, // Refuse: ref + "suffix"
  },
  toolHandler: async (name, args) => {
    if (name === 'getLargeText') {
      // A 1MB string: stored in the sidecar, the script gets a token
      return 'x'.repeat(1024 * 1024);
    }
    if (name === 'saveText') {
      // args.text is the 1MB string again: the token was resolved
      return { saved: args.text.length };
    }
  },
});

const result = await enclave.run(`
  const text = await callTool('getLargeText', {});
  // text is a reference token here, not the data
  return await callTool('saveText', { text });
`);
// result.value: { saved: 1048576 }
```

| Option                 | Type      | Default              | Description                                                              |
| ---------------------- | --------- | -------------------- | ------------------------------------------------------------------------ |
| `enabled`              | `boolean` | `false`              | Enable the sidecar feature                                               |
| `maxTotalSize`         | `number`  | by level             | Maximum total size of all stored references                              |
| `maxReferenceSize`     | `number`  | by level             | Maximum size of a single reference                                       |
| `extractionThreshold`  | `number`  | by level             | Size in bytes from which a string is stored                              |
| `maxResolvedSize`      | `number`  | by level             | Maximum size the references in the arguments of one tool call resolve to |
| `maxTotalResolvedSize` | `number`  | twice `maxTotalSize` | Maximum size of everything one execution resolves for its tool calls     |
| `maxReferenceCount`    | `number`  | by level             | Maximum number of references in one execution                            |
| `allowComposites`      | `boolean` | by level             | Allow string concatenation with reference tokens                         |

| Default               | STRICT  | SECURE  | STANDARD | PERMISSIVE |
| --------------------- | ------- | ------- | -------- | ---------- |
| `maxTotalSize`        | 16 MB   | 64 MB   | 256 MB   | 1 GB       |
| `maxReferenceSize`    | 4 MB    | 16 MB   | 64 MB    | 256 MB     |
| `extractionThreshold` | 64 KB   | 256 KB  | 1 MB     | 4 MB       |
| `maxResolvedSize`     | 8 MB    | 32 MB   | 128 MB   | 512 MB     |
| `maxReferenceCount`   | 50      | 100     | 500      | 1,000      |
| `allowComposites`     | `false` | `false` | `true`   | `true`     |

`maxTotalResolvedSize` bounds what one execution resolves in total: a stored value counts once, the first time it is resolved, and a concatenation of references counts every time it is built. A tool call whose arguments would go over it, or over `maxResolvedSize`, is refused (`REFERENCE_RESOLUTION_LIMIT`) and the handler is not called.

With `allowComposites: false` (the default at `STRICT` and `SECURE`), concatenating a reference token with anything throws inside the script: a token can only be passed on as it is. With `allowComposites: true` (the default at `STANDARD` and `PERMISSIVE`), the concatenation yields a composite handle, and a tool that is passed the handle receives the concatenated text.

### Keeping References Between Runs

The sidecar belongs to one run, but a host can keep what is behind a token and give it to a later run, so that a second script can pass on what the first fetched without the data entering either sandbox:

```typescript
// Run 1: the script returns a token; the host exports the entry behind it
const first = await enclave.run(code1, undefined, {
  exportReferences: (value) => [value as string],
});
await store.save(sessionId, first.references); // [{ id, data, source, mimeType?, origin? }]

// Run 2: the same token resolves at the tool boundary again
const second = await enclave.run(code2, undefined, {
  preloadReferences: await store.load(sessionId),
});
```

- **`exportReferences(value)`** is called once the run is over, before its sidecar is dropped, with the value the script returned (`undefined` when the run failed). It returns the tokens whose entries the host wants (a single token string is taken as one), and `result.references` lists the entries the run's sidecar holds for them as `ReferenceEntry` objects: `{ id, data, source, mimeType?, origin? }`, `data` as a string. A token the run does not hold, or holds as data that is not UTF-8 text, is left out.
- **`preloadReferences`** puts entries into the run's sidecar before the script runs. They resolve at the tool boundary like fresh ones and count toward `maxReferenceCount`, `maxReferenceSize` and `maxTotalSize`. An entry that is not `{ id, data, source, mimeType?, origin? }` with a reference token not loaded before is refused with a `TypeError`, and entries over a limit with a `SidecarLimitError`: `run()` rejects in both cases and no statement runs.
- Tokens stay opaque to the script, and a token that was not preloaded fails at the tool boundary as before. A token the script writes as a literal stays that token, whatever `extractionThreshold` is: it resolves when the run holds it and fails as unknown otherwise.
- Ownership is the host's: where it keeps the entries, whom it gives them to, how long, and encrypting them at rest. Preload a session's entries only into that session's runs.
- Both options need `sidecar: { enabled: true }`; without it they are a `TypeError`. `PortableEnclave` and `AgentScriptRunner` take them in `run()` as well; `AgentScriptRunner.capabilities` includes `'kept-references'`.

## Runtime Notes

<details>
<summary>Node.js 24 before 24.22.0 (V8 13.x): compiled code is not shared between sandboxes</summary>

V8 13.x, which Node.js 24 ships, can crash the process when the same compiled code is instantiated in a second context: once a function has baseline (Sparkplug) code, a garbage collection that starts while a fresh closure of it is being entered reads a stale register (`SIGSEGV` in `ClearStaleLeftTrimmedPointerVisitor`). Running one script repeatedly, in fresh contexts, is exactly that pattern. Node.js 22 does not have the defect, V8 14.1 (Node.js 25) fixed it, and Node.js 24.22.0 took the fix over (nodejs/node commit fb0d0ca289).

With Node.js 24.22.0 or later compiled code is shared, as on Node.js 22 and 26, and nothing of the rest of this section applies: if you run many short scripts on Node.js 24, update to it. Another program that embeds V8 13.x, and a build of Node.js that is not a release, count as affected.

On an affected engine the enclave therefore never shares compiled sandbox code: every source it compiles for a sandbox is made unique, so nothing comes out of the engine's compilation cache. Nothing needs to be configured. Details and the crash measurements are in `src/sandbox-script.ts`.

A process started with `node --no-sparkplug` has no baseline code and cannot hit the defect. The enclave reads that flag from the command line (`process.execArgv`) when it is loaded, and in such a process it shares compiled code as on an unaffected engine. With 2.19 the same script again took 3.0 ms per run with the flag and 5.5 ms without it; a script the engine had not seen gained little (5.0 ms against 5.6 ms). The flag has a price of its own: everything in the process that is not optimized yet runs in the interpreter. It has to be on the command line (Node.js refuses it in `NODE_OPTIONS`), and a command line that mentions the baseline compiler in any other way, such as `--always-sparkplug`, keeps the workaround on.

What a run costs, measured on a busy machine (arm64) with a small script that makes one tool call, the double VM and default options:

| CPU time per run                        | Node.js 24.18.1 | 2.21.9 there | Node.js 24.22.1 | 2.21.9 there |
| --------------------------------------- | --------------- | ------------ | --------------- | ------------ |
| The same script again                   | 20 ms           | 10 ms        | 8 ms            | 10 ms        |
| A script the engine has not seen before | 20 ms           | 9 ms         | 14 ms           | 10 ms        |

With 2.18.0 a script the engine had not seen took longer the more of them a process had run: the engine compares a new source with every source of the same length it still holds (V8 hashes a long string by its length alone), and the bootstraps of two scripts of one length used to differ only near their end. They now differ at their start, and on an affected engine they also differ in length.

</details>

### A script at a full stack

A script can recurse until the stack is full and, on the way back up, call everything it has at every level. What the enclave guarantees there:

- **What the script catches is its own.** Every call into the runtime enters through a function of the script's realm, so the `RangeError` of a stack overflow is an error of that realm whatever was being called.
- **The runtime's code and yours start with room to finish.** V8 refuses to compile a function for its first call when less than about 40 KB of stack is left (measured: 39.9 KB with Node.js 24, 46.4 KB with Node.js 22), so code that starts in that zone fails wherever it first calls something new. A call into the runtime needs 64 KB; a function from `globals`, a `consoleHandler` and the host console need 128 KB, checked on the host right before they start. With less, the script gets a `RangeError` (a console line for a `consoleHandler` is dropped) and nothing of the host has run. Without this, a write to `process.stdout` that is cut off halfway leaves that stream waiting forever, and that is not specific to the sandbox.
- **A tool handler starts from an empty stack**, whatever the script's stack looks like when it makes the call.
- The check costs about 2.7 microseconds per call into the runtime and about 5.5 per call into your code. Reading a property is not checked, and has no need to be: `globals` cannot hold getters or proxies, so no code of yours runs on a read (see [Custom Globals](#custom-globals)).

What it does not prevent: **Node.js writes to the process's stderr** when a promise is rejected while the stack is full. Its own bookkeeping for the rejection is JavaScript and cannot run there, and it prints a block (`Exception in PromiseRejectCallback`, with the source line that was executing) from native code. A script can produce such blocks at a few megabytes per second for as long as it runs, and the printed line is a line of the script. Nothing in JavaScript can intercept that write, in a worker thread either. If your stderr is collected, give it a size limit and do not parse it for decisions; a child process whose stderr you control is the complete answer.

### Promise rejections a script leaves behind

Node.js ends the process when a promise is rejected and nothing handles it, and the rule covers the promises of a sandbox: an async function that throws and is not awaited, a failing tool call nobody awaits. The enclave therefore answers the two process events `unhandledRejection` and `rejectionHandled` itself for every promise that is not one of the host realm (it wraps `process.emit` the first time a sandbox is used). The process goes on, none of your listeners is called with a script's promise or reason, and your own rejections reach your listeners, or end the process, exactly as before.

- Under `--unhandled-rejections=strict` Node.js raises the exception before it emits anything, and under `=warn` it prints its warning first: use the default mode (`throw`) or `none`, and do not start an application that runs scripts with `strict`.
- What a script chains on a promise from `globals` is never reported, nor is a promise that a getter or a proxy there gives for a property the script reads itself (it stays yours if the property is inherited over 32 prototypes or more, or if a proxy throws while the Enclave looks for the property); handle your own promise if you want to hear of its rejection. A promise you store in an object stays yours, and so do those of a list that a method or a loop reads.
- Promises of `vm` contexts your application created itself are covered as well.
- `disableSandboxRejectionGuard()` turns this off, except for what a script chains on a promise from `globals`, for a promise that a getter or a proxy there gives for a property the script reads itself (with the exceptions above) and, depending on the VM and `toolBridge.mode`, for its tool calls. Your `unhandledRejection` listener then has to ignore every promise for which `isHostPromise(promise)` is false, without touching the reason. `disableSandboxRejectionGuard(false)` turns it back on from the next execution of an enclave.
- Test runners that give tests a stand-in `process` object (Jest does) are not covered: there the runner reports a script's rejection as a failure of the test.
- In the sandbox, `Symbol.for` refuses keys in the `nodejs.` namespace: Node.js looks up some of its own protocols in that registry, among them the method `util.inspect` calls on a value.

### Memory under sustained load

V8 keeps every script it compiled in its compilation cache until several major garbage collections have passed, whether or not anything still uses it. An execution of a script the engine has not seen before leaves about 0.4 MB there (0.26 MB in 2.18.0); on an affected engine every execution does, because no compiled code is shared. Under a steady stream of executions the heap therefore grows toward its limit before the engine starts dropping those entries: 2,000 executions took the heap to 1.4 GB with the default limit, and stayed at about 0.5 GB, at the same speed, with `--max-old-space-size=512`. Nothing is leaked: a heap snapshot, which clears that cache, shows 2 KB per execution. Give the process the heap limit you want it to stay within rather than relying on the default. With the worker pool, that flag also replaces the heap limit of every worker thread, and the pool then enforces `memoryLimitPerWorker` itself: see [The Worker Heap Limit](#the-worker-heap-limit).

## API Reference

### Enclave

```typescript
class Enclave {
  constructor(options?: CreateEnclaveOptions);

  // Execute AgentScript code; a toolHandler passed here replaces the one of the options
  run<T = unknown>(
    code: string,
    toolHandler?: ToolHandler,
    options?: {
      reviewContext?: Record<string, unknown>;
      maxToolResultBytes?: number;
      onToolBridgeFailure?: () => void;
      replayedCalls?: readonly { callIndex: number; toolName: string; elapsedMs: number }[];
      replayedCallsResumeAtMs?: number;
    },
  ): Promise<ExecutionResult<T>>;

  // Initialize the scoring gate's scorer, for scorers that need it
  initialize(): Promise<void>;

  getSecurityLevel(): SecurityLevel;
  getEffectiveConfig(): {
    securityLevel;
    timeout;
    maxIterations;
    maxToolCalls;
    sanitizeStackTraces;
    maxSanitizeDepth;
    maxSanitizeProperties;
    memoryLimit;
    realmGlobals;
  };
  // Cache statistics of the scoring gate: { size, maxEntries, totalHits, totalMisses, hitRate, enabled }, or null
  getScoringStats(): object | null;

  // Clean up resources
  dispose(): void;
}

function runAgentScript<T = unknown>(code: string, options?: CreateEnclaveOptions): Promise<ExecutionResult<T>>;
```

### Entry points

| Import                    | Contents                                                                                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@enclave-vm/core`        | `Enclave`, `runAgentScript`, the adapters (`WorkerPoolAdapter`, `InterpreterAdapter`), scoring, sidecar, session, Babel and secure-proxy utilities, and the types |
| `@enclave-vm/core/worker` | `AgentScriptRunner`, `PortableEnclave`, `InterpreterAdapter`, `Interpreter`, `analyzeScript`, `providerReviewer`, `functionReviewer`: no Node built-in modules    |

## Related Packages

- [`@enclave-vm/ast`](https://www.npmjs.com/package/@enclave-vm/ast): the validator, presets, pre-scanner and transforms used here
- [`@enclave-vm/browser`](https://www.npmjs.com/package/@enclave-vm/browser): the sandbox for browsers, in nested iframes
- [`@enclave-vm/broker`](https://www.npmjs.com/package/@enclave-vm/broker): tool registry, secrets and session routes around this package

## Documentation

- Guides and reference: https://agentfront.dev/docs/guides/enclave
- Repository: https://github.com/agentfront/enclave
- Reporting a vulnerability: [SECURITY.md](https://github.com/agentfront/enclave/blob/main/SECURITY.md)

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/enclave/blob/main/LICENSE).
