# Changelog

All notable changes to `enclave-vm` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.21.10] - 2026-12-27

All changes since 2.21.0, from the patch releases 2.21.1 to 2.21.10.

### Added

- **Browser entry `@enclave-vm/core/browser`.** `Enclave` with `sandboxAdapter: new InterpreterAdapter()` in a browser, with validation, host functions, tool calls, the reference sidecar, console and review hooks. The entry imports no Node.js built-in (the build fails on one) and leaves out Babel and the `node:vm` and worker-thread adapters; a run without a `sandboxAdapter` fails with a message naming `InterpreterAdapter` before the script is scored or reviewed, and the `babel` preset throws. In a browser, `globals` validation cannot detect a `Proxy`, and recognises a Promise, generator or Map/Set iterator by its prototype chain. The declarations compile without `@types/node`: `ReferenceSidecar` takes the new type `SidecarInput`, returns `SidecarBytes` and decodes with `SidecarEncoding`, which are `Buffer`, `Buffer` and `BufferEncoding` where the Node.js types are loaded (otherwise any `Uint8Array`, the bundled `Buffer` and its encodings); `retrieveString` decodes `base64url` in the browser too. An `Enclave` with the sidecar enabled throws at construction where `crypto.randomUUID` is missing (a browser page that is not a secure context), instead of failing on the first large tool result after the tool has run. The Node.js entries are unchanged.
- **Run option `replayedCallsResumeAtMs`.** When the first run reached the call a resumed run continues live with, in milliseconds from its start. With `replayedCalls` alone the latest replayed call was placed at now, which dropped the time between it and the paused call: a list, a call that took 5 seconds, then a send that paused, was refused on resume as a list followed at once by a send (`EXFIL_LIST_SEND`). With this option that moment is placed at now at the first live operation after the replay (a tool call or a call into a function in `globals`), and the replayed calls keep their original distance to it. It applies only when every listed call was replayed, needs `replayedCalls`, and must not be below the last `elapsedMs` (`TypeError` otherwise). Double VM, worker pool and `PortableEnclave`; `ENCLAVE_RUN_FEATURES` and `AgentScriptRunner.capabilities` include `'replayed-calls-resume'`.
- **`result.refusedCall`.** `{ code, toolName?, pattern? }` when the enclave itself refused a tool call in the run: the tool-call cap (`MAX_TOOL_CALLS_EXCEEDED`), the rate limit (`RATE_LIMIT_EXCEEDED`), the operation-name rules (`OPERATION_NOT_ALLOWED`, `OPERATION_BLOCKED`) or a suspicious-sequence detector (`SUSPICIOUS_SEQUENCE`, its id in `pattern`). It holds the first refusal, also one the script caught, and is set on the host side only, so a host no longer has to recognise these refusals by their text, which a script can imitate. Double VM, worker pool, `PortableEnclave`, and the tool-call cap of the single VM in both bridge modes; `ENCLAVE_RUN_FEATURES` and `AgentScriptRunner.capabilities` include `'refused-call'`.

- **Run option `replayedCalls`.** A host that resumes a run by running the script again and answering the recorded tool calls from its record passes those calls as `replayedCalls: [{ callIndex, toolName, elapsedMs }]`, `elapsedMs` being when the call reached the host in the first run. The operation rate limit and the suspicious-sequence detectors read the system clock and could refuse a replay that answers in milliseconds what took minutes. A listed call skips them and enters their history at its original time, moved so that the latest replayed call is now, so the live calls after the replay are judged against what the first run did. The first call that is not the next one listed (the same `callIndex` and tool), and every call after it, is live. A list that is not ordered, holds a value that is not finite, or is longer than `maxToolCalls` is a `TypeError`. On the worker pool listed calls do not count against `maxMessagesPerSecond` either. Double VM, worker pool and `PortableEnclave`; a host detects support with the new export `ENCLAVE_RUN_FEATURES` (from `@enclave-vm/core` and `@enclave-vm/core/worker`), which includes `'replayed-calls'`, as does `AgentScriptRunner.capabilities`. Without the option nothing changes.
- **`scoringGate.localLlm.timeoutMs`** (default 5000): how long one call of `customAnalyzer.analyze` may take. An analyzer that has not answered by then has failed, like one that throws. `customAnalyzer.initialize` has no limit.
- **`ExecutionContext.isDisposed()`.** An adapter of your own that lets a script wait can ask, before it starts the script, whether the enclave was disposed after the run began.

### Changed

- **Review hooks, a call allowed after the deadline.** When `pre` allows a tool call after `timeout`, the call is refused with `Execution aborted`, like every call made after the deadline, and its handler does not start. It is thrown with `throwOnError: false` too. Applies to the VM adapters and the interpreter.
- **`Proxy` in a script.** Where the realm of a script has a `Proxy`, it is a constructor of the runtime with every setting, also with `memoryLimit: 0`. It behaves like the built-in one: every trap, `Proxy.revocable`, a handler that changes later, and the engine's checks of what a trap answers.
- **Host callbacks before the first `await`.** A `consoleHandler`, a function from `globals`, a `clock` or a `random` that a script calls there runs in the async resource of the script, with the `AsyncLocalStorage` stores of the caller of `run()`. When `timeout` passes while it runs, it is finished, its `finally` blocks included, and the script ends at its next deadline check, as after an `await`, or when it returns. With `transform: false` a script has no such checks: `vm` ends it a tenth of a second after the deadline, and a callback that is running with it, without `finally` blocks.
- **How `timeout` is enforced.** The built-in functions of a script's realm check the deadline, as the script's own code does. `Array.fromAsync` runs in the enclave's own code, so that each of its steps is counted and checked, and a promise of a subclass settles in the enclave's own code. A script that cannot call your code synchronously has its promise jobs on a queue of its own, in calls of Node's `vm` with a time limit, so `vm` ends what makes no check, a tenth of a second after `timeout`. A script that can call your code is started without that limit and ended by its checks, which read the clock more often there: with the transform on, a callback of yours is always finished. The README section "How `timeout` Is Enforced" says which scripts these are. "Notes for Hosts" below lists what else a host may notice.
- **Node.js 24.22.0 and later** share the compiled code of the runtime between sandboxes, as Node.js 22 and 26 do: that release has the fix in V8 it takes. A run takes less time there than on earlier versions of Node.js 24. Nothing changes for earlier releases of Node.js 24 and for other programs that embed V8 13.x. See "Runtime Notes" in the README.
- **Console calls and `timeout`.** Every console call is a deadline check, also in `rows.forEach(console.log)`, and the check after one always reads the clock, so a script that writes to a slow `consoleHandler` ends at `timeout`, after its first `await` too once it has written a line before `timeout`. Until the first `await` no line is started after `timeout`. A script that gets a tool result after `timeout` can still go on for a few steps, as before.
- **`clock` and `random` after `timeout`.** A read that is refused because the run is over fails with `Execution aborted`, like a tool call. `The host clock failed` and `The host random source failed` now say only what they mean.
- **`dispose()`.** A run whose script has not started ends with `EXECUTION_ABORTED`, whatever it waits for: validation, a scorer, a review hook, the adapter or a free worker. Further tool calls of a running script, and a call that is waiting for a review hook, are refused with the message `Execution aborted: the enclave was disposed`. A call the handler already has may finish. The script itself is not interrupted, except with `adapter: 'worker_threads'`, where its worker is ended, as before. A `run()` that starts after `dispose()` works, as before.
- **`doubleVm.parentValidation` without the double VM.** With a `sandboxAdapter` or `doubleVm: { enabled: false }`, the enclave applies the members that are set in front of the tool handler. The defaults of the double VM do not apply there. A call the policy refuses counts towards `maxToolCalls`.
- **`validateOperationNames`** switches the allowlist (`allowedOperationPattern`) only, in every runtime. `blockedOperationPatterns` apply either way.
- **Earlier tool calls.** The rules of `doubleVm.parentValidation` keep the names and argument keys of earlier calls only where a detector or a limit for repeated calls looks at them. The rate limit needs only their times.
- **Custom detectors (`suspiciousPatterns`)** may name their parameters freely. One that cannot be carried into the parent VM (a generator, one with `await`, a class, a bound function) is refused by the constructor, and one that throws refuses the call.
- **Options that are refused by name.** The constructor refuses an unknown `adapter` (or the reserved `isolated-vm`), an `allowedOperationPattern` that is not a `RegExp`, `blockedOperationPatterns` that are not a list of `RegExp`, `suspiciousPatterns` that are not a list of detectors with a `detect` function, and a `scoringGate.localLlm.timeoutMs` that is not an integer from 1 to 2147483647. `run()` refuses a second argument that is not a function: limits are options of the constructor.
- **`scoringGate.scoring`** takes precedence over every `scorer`, `'disabled'` included.
- **`Session`** applies `maxToolCalls`, `maxStdoutBytes`, `maxToolResultBytes`, `sessionTtlMs`, `ttlMs` and `limits.heartbeatIntervalMs` when they are given, and has no default for them. A limit that is not a number, and a lifetime after which there is no valid date, are refused by name. In Node.js, the wait for the end of a lifetime does not keep the process alive.
- **Interpreter adapter, what counts toward `memoryLimit`.** The same in the browser entry, `PortableEnclave` and `AgentScriptRunner`. What was charged is not given back.
  - The texts and members of an error a script catches, and a tool error that `throwOnError: false` returns, by its serialized size. A script that catches some thousands of errors in one run can reach a limit of 1 MB.
  - 16 bytes for each member added to an object, 8 bytes for each item of a rest element, a rest parameter or a spread argument and for each key of a `for...in`, and 16 bytes for each `[key, value]` pair that `Object.entries` makes, or that a Map or `entries()` gives to a spread, `Array.from`, a `Set` or a loop variable. `for (const [key, value] of map)` is not charged for pairs.
  - 32 bytes for a function when it is made, and 16 bytes and 16 for each variable of a call or a block when a function first holds them. A name declared with `var` counts for the whole function, once however often it is declared; blocks inside one another that declare the same name hold one each. An arrow function written as the callback of an array method, `Array.from`, `replace`, `replaceAll` or the `forEach` of a `Set` or `Map` is free, and so is one that is called where it is written. A `Date`, a `Set` and a `Map` cost 16 bytes besides their entries. A function takes about a third of the memory it took.
  - Calls that have not returned, by the most they hold together, beyond 16 KB. It is seen in deep recursion and in large `parallel` batches: a batch of 100 calls needs about 100 KB, more with longer callbacks.
  - Literals, templates, sums and the results of `map`, `filter` and `flatMap` are counted as they are made; the totals are the same.

  With the default `memoryLimit` of 1 MB, a loop that makes one small helper in each pass runs about 10,900 passes (`maxIterations` allows 10,000 by default), one with two helpers about 7,200, and one that makes an object with three methods about 5,000. Each other variable of the block costs 16 bytes: one helper next to four variables runs about 6,500 passes. A higher `memoryLimit` gives a script more room, up to the `maxAllocationBytes` of the adapter (64 MB by default).

- **`memoryLimit`, one step at a time.** With a memory limit the VM adapters check what a single step makes before it is made: the lists spread into a call or given to `apply`, the rest of a pattern in a declaration or an assignment statement, the lists in a text given to `JSON.parse`, the items an iterator yields to a call that collects them, `Promise.all` and the functions like it included (8 bytes each), the pairs of `Object.entries` (24 bytes a member), and what `concat`, `flat`, `flatMap`, `toSpliced`, `join`, `toArray`, `union` and `symmetricDifference` make of a list, an iterator or a `Set` from `globals`. A step that is larger than the whole limit fails with `MEMORY_LIMIT_EXCEEDED`: with the default of 1 MB more than 131,072 items or 43,690 members. `Array.of`, and `Array.from` of a list, are not charged to the limit in either VM, like every copy, and the methods of a `String` object from `globals` count like those of a text. `toLocaleString` of a list from `globals` hands its arguments to the elements as copies, as a call of a function in `globals` does.
- **`memoryLimit`, a second total.** With a memory limit the VM adapters add up what a script makes along the way and what the limit does not charge: copies, the lists and texts the built-in methods answer with, parsed JSON, lists of arguments (for a generator, and for a function with a rest element in a pattern among its parameters, also the arguments it has no name for), objects, functions, classes, the promises of async functions and of `then`, `catch` and `finally`, errors, BigInts, and the objects it reads out of a value from `globals`. That total may reach 128 times the limit (128 MB with the default of 1 MB, and 4 MB at least); past it the run fails with `MEMORY_LIMIT_EXCEEDED` at once, also if the script catches the error or waits for something else, and the script makes no further tool call; `error.data.pendingHostCalls` says how many tool calls and async functions from `globals` were still running then. (In the worker pool a call it made before may still start after that, as with a script that throws.) With `transform: false` the objects, functions and classes a script writes are not counted. Programs that copy all they have in every step notice it: with the default limit `list = [...list, item]` ends at about 5,700 items and `map = { ...map, [key]: value }` at about 4,000 keys. Use `push` and `map[key] = value`, or raise the limit. A promise counts 48 bytes, and more while it waits: a call of an async function 152 until it has ended, a call of `then`, `catch` or `finally` and an async function that returns a promise 448 until that promise has settled; promises made by `Promise.resolve` are not counted. Both totals are estimates, not a limit for the memory of the process: for scripts you do not trust, use the worker pool and its heap limit (`memoryLimitPerWorker`). The interpreter counts such values already.
- **`memoryLimit`, a rest element** (`[a, ...rest]`) in a parameter, a nested pattern, a `catch`, the head of a loop or an assignment whose value is used is held to the limit like one in a declaration: its items are counted as they come. With a memory limit, the error of a pattern with a rest element that cannot take its source apart does not name the property or the variable: `Cannot destructure 'null' as it is null.`, `null is not iterable`. The target of an assignment is not evaluated before that error. In `for (const { a, ...rest } of await f(a))` the `a` after `of` is the one outside of the loop, not an error.
- **`memoryLimit`, the text of a BigInt.** With a memory limit the VM adapters add it to the second total as the answer of a method, also of `slice`, `substring`, `substr` and the methods that trim when they are called on a BigInt; as a key; as the message of an error or the description of a symbol; as the source of a pattern; with a match, which keeps the text it was found in; where `test` or `search` looks through it; and where `replace`, `replaceAll` or a pattern gives it to a function of the script. That holds for an object that answers with a BigInt when it is asked for its text, too: it is asked as often as without a limit. With `validate: false` or `transform: false` every program is measured as one that has BigInts; only the source of a pattern is counted just where the text of the program has a BigInt or the name `BigInt`. `slice` and the others take about 1 ns more per call in the script.
- **`memoryLimit` with `transform: false`.** With a memory limit the VM adapters charge the entries of the engine's own `Set`, `Map`, `WeakSet` and `WeakMap` (16 bytes each, before they are added), those of the sets `union`, `intersection`, `difference` and `symmetricDifference` make, and what `Object.groupBy` and `Map.groupBy` collect (8 bytes for an item, 16 for a group). What the functions of `Intl` and the members of a `Locale` answer with is added to the second total, a text of `Intl.ListFormat` is charged to the limit as well (its list is checked with 8 characters more for each item), and segments are counted with the text they are of. The `Intl` objects themselves are not counted. Filling a large `Set` or `Map` takes a little longer there. Without a limit nothing changes.
- **`memoryLimit`, patterns called under their symbols.** With a memory limit and `validate: false`, what `pattern[Symbol.replace](text, by)`, `[Symbol.split]`, `[Symbol.match]` and `[Symbol.matchAll]` answer with counts like the answers of `replace`, `split`, `match` and `matchAll` of a text.
- **Getters of a returned value.** One that a limit refuses while the result is read (`memoryLimit`, `timeout`, `maxIterations`, the console limits, `maxGlobalFunctionCalls`, `maxOperationsPerSecond` of the double VM) fails the run with the error the script gets outside a getter, in both VMs. The double VM runs the getters of a result within the limits of the run, like the single VM. A getter that throws an error of its own still leaves its property out. With a memory limit the result is measured before it is copied, and its getters are called once for both.
- **`memoryLimit`, recursion through a `try`.** With a memory limit, a function with a `try` and a `catch` calls itself about an eighth less deep before the stack is full.
- **BigInts in the VM adapters.** With a memory limit, `*`, `**`, `<<`, `>>` and `BigInt.asUintN` make a BigInt of at most 1,048,576 bits, as these operators do in the interpreter adapter; a larger one is a `RangeError`.
- **Double VM, methods of a list from `globals` by `call` or `apply`.** With a memory limit, `rows.concat.apply(rows, lists)` gives the list that `rows.concat(...lists)` gives: its items are the ones of `rows` and read-only. They were copies, and the call counted toward `maxGlobalFunctionCalls`.
- **Worker pool.** A worker that still holds much memory after a run is replaced.
- **Names of `toolNamespaces`.** A namespace may have a name the runtime uses for a function of its own (`set`, `source`, `concat`), in both VMs and in a worker: the script reads the namespace, and the run no longer fails with `Cannot redefine property`.
- **Double VM and worker, names in `globals`.** A value may have a name the runtime uses for a function of its own (`set`, `concat`, `times`): the script reads the value, and the run no longer fails with `Cannot redefine property`. In the single VM with a `memoryLimit`, a value with the name of a built-in the runtime measures (`Array`, `escape`) is the one the script reads as well. The runtime goes on with its own `Array`, `Error` and `String` then.
- **Names of the runtime.** A script that declares a name that begins with `__safe_`, or one the transforms call (`__ag_tick`), fails with `SECURITY_VIOLATION` before it runs, whatever it was validated with and with `transform: false` too. Other names that begin with `__ag_` are left to the preset.
- **Interpreter adapter, destructuring** reads only the items its pattern takes, and an iterator can be read on afterwards.
- **`maxConsoleOutputBytes`** counts UTF-8 bytes, with and without a `consoleHandler`, in both VMs, in the worker and in the interpreter: output that is not ASCII reaches the limit up to three times earlier.
- **An error in a result** is copied as `{ name, message }` in the double VM, the single VM and the worker, also one of another realm and one the script caught. The interpreter also keeps the `code` of an error the script caught.
- **The size check of a result** reads a `Map`, `Set` or error the way the copy does, and needs less of the stack for nested objects and arrays.
- **`@enclave-vm/core/worker`** is built with the modules of the browser entry; its build fails on an import of a Node.js built-in.
- **`memoryLimit`.** More of the ways a script can add to a list or a text count toward it. A script that did not reach its limit before can end with `MEMORY_LIMIT_EXCEEDED`.
- **`memoryLimit`, lists of a tool, of `Object.keys` and of `globals`.** What `push`, `unshift` and `splice` add to a list that a tool or `Object.keys` returned, and what `concat`, `flat`, `flatMap`, `toSpliced`, `join`, `toString` and `toLocaleString` make of it, is charged as for a list of the script, in both VMs and in the worker. Made of a list from `globals`, a list is charged for the slots beyond that list's length and a text for its length. The script gets the same values from it as before.
- **`memoryLimit`, lists made of something other than an array.** In both VMs and in the worker, `toArray` of an iterator, `Object.keys`, `values`, `entries` and `getOwnPropertyNames` of a text, and a copying method called on an object with a `length` or on a text cost 8 bytes for each item. The items `toSpliced` inserts, the text `String.raw` makes and the matches of `match` with a global pattern are charged too. A copy of an array adds nothing to the limit; it counts in the second total.
- **`memoryLimit`, the HTML methods of a text** (`link`, `anchor`, `fontcolor`, `fontsize`, `big` and the others). What they add to the text is charged, in both VMs and in the worker, and a text larger than the limit is refused. A script close to its `memoryLimit` can reach it with these three: raise the limit where that is intended.
- **Double VM, lists made of a list from a tool or `Object.keys`.** What `concat`, `flat`, `flatMap`, `toSpliced` and `toArray` make of it is an array of the script: `instanceof Array` is true, and an object the script itself added to the list is in the result as that object.
- **Double VM, a method read off a built-in** twice is the same function (`Math.max === Math.max`).
- **Going through a list, a `Map`, a `Set` or a typed array from `globals`** (`for...of`, a spread, `values()`, `entries()`) gives the script an iterator of its own realm, and lists of its own for the entries and for `toArray()`. The values are the same, and as read-only as before.
- **`for...of` in a script** takes no part of the prototype its generators share: with `validate: false`, a method the script puts there is used by its own generators only.
- **The name of a function or class that is the default of a parameter** is the name of the parameter, as in the engine: `((f = () => 1) => f.name)()` is `'f'`.
- **Double VM, `Object('text')`, `Object(5)` and `Object.create(own)`**, where `own` is an object of the script, make an object of the script, as in the single VM. A function stored on it is read back as that function and gets that object as `this`. `Object('text') instanceof String` is true, and `JSON.stringify`, the console and tool arguments give the text or the number.
- **`validate: false`, or the preset `standard` or `permissive`, with a `memoryLimit`** (1 MB by default). Once such an enclave has run a script, `slice`, `map`, `filter` and `splice` are slower for every array of the thread, those of your application included, until the thread ends; `concat`, `flat` and `flatMap` take about 50 ns more per call. With `adapter: 'worker_threads'` that is the worker's thread. In the script, some error messages of the engine name an object `[object Object]` instead of `#<Object>`. With validation on and another preset, or with `memoryLimit: 0`, no array is slower. "Memory Tracking" in the configuration docs has the figures.
- **Values of the script, the runtime and the host.** Both VMs decide by one rule whose a value is. A script reads a value from `globals` and calls the built-in methods that only read it. Such a method, and code of the host that it runs (the `toLocaleString()` of an element, say), is given a script's functions and objects as guards: they are read, called, written and listed like the originals, and are not identical to them. A property that such code defines on one stays writable and configurable; any other definition, and `Object.freeze()`, throws a `TypeError` in that code. A function in `globals`, or a method of an object there, gets a copy of its arguments as before, and a call that passes it a function is refused.
- **Callbacks on values from `globals`** get the `thisArg` the script passed, in both VMs.
- **Promises from `globals`.** What a script chains on one with `then`, `catch` or `finally` is a promise of the script, in both VMs, and so is one that a getter or a proxy gives for a property the script reads itself.
- **Tool arguments.** The handler receives them as JSON data with either `toolBridge.mode`. In the single VM with `mode: 'direct'`, a `Date` arrives as its ISO string now, an object with a `toJSON()` method as what that returns, and functions are left out of objects and are `null` in arrays.
- **Errors in and from `globals`.** An object that code of the host throws while a script reads or converts a value from `globals` reaches the script as an error with its name and message, in both VMs, and so does an object that the `console` of the application throws. Where an error of the host keeps its `code`, a number is kept like a text. The `stack` of an error in `globals` reads as `undefined`.
- **Double VM, frozen, sealed and non-extensible objects from `globals`.** A script can return one with the default options: `return config` failed with `Return value serialization would exceed memory limit`. `value instanceof Array` and a `for...in` loop answer for them as for any other value from `globals`: both were a `TypeError`. All as in the single VM, where a frozen object that holds another object is not returned either.
- **Functions stored on a value of the runtime** (a tool result, a list of `Object.keys`) are read back as they were stored. On a frozen value a class is read as itself and any other function as a proxy of it; such a proxy of a bound function cannot stand on the right of `instanceof`. At `PERMISSIVE`, `constructor` can be defined on a plain object of the runtime, and not on an array or a promise.
- **Double VM, `callTool` with `throwOnError: false`** gives an object of the runtime with either `toolBridge.mode`, so a script can add to it.
- **A tool that throws something other than an `Error`** (`null`, an object without a message) fails like one that throws an `Error`, with either `toolBridge.mode` and also with `throwOnError: false`. A `message` that is an object is not converted to a text.
- **A tool call that a script does not await.** Its failure stays with the script, with either `toolBridge.mode`: the script gets it when it awaits the call, late as well.
- **`createSecureProxy` on its own**: a function of another realm gets the wrapped object as its receiver, unless both prototype chains lead to the same `Object.prototype`. A `callGate` can take `read`. `instanceof`, `Object.getPrototypeOf` and a `for...in` loop answer for a frozen, sealed or non-extensible object as for any other: they were a `TypeError`. An error that `onBlocked` or a `callGate` throws reaches the caller as one of a function does, as a safe error with its name, message and `code`: `instanceof` does not match its class. Reading a list item by item through its proxy is slower, about 1.5 times. After `Object.isFrozen` was asked of the proxy of a frozen, sealed or non-extensible object, `console.log` of that proxy can show `undefined` for values; reading them gives what it did.
- **`createSecureProxy` and `wrapGlobalsWithSecureProxy`: functions that compile text.** Where a proxy would hand out `Function`, its async and generator forms or `eval`, it hands out a function that throws a `TypeError`. No option allows such a function.
- **Interpreter adapter, the same answers as the VM adapters.** A script gets the same values, errors and order of calls from `InterpreterAdapter` (also in the browser entry, `PortableEnclave` and `AgentScriptRunner`) as from the double VM. The conformance suite compares error names as well as messages now. What a host or a script may notice:
  - `Array.from` takes a mapping function, and `replace` / `replaceAll` take a function as the replacement. `apply` takes an object with a `length`.
  - A script's own mistakes have the engine's names and messages: `ReferenceError: total is not defined`, `TypeError: Cannot read properties of undefined (reading 'id')`, `TypeError: order.cancel is not a function`. They were an `InterpreterError` with other texts. `InterpreterError` remains for what the interpreter refuses.
  - A `let` or `const` read before its declaration is a `ReferenceError`. The script used to read an outer variable of the same name, if there was one.
  - `parallel()` throws the first failure as it was thrown, while the other calls go on. It used to wait for all of them and throw `N of M parallel operations failed: ...`. The calls of a batch reach the host in the order they reach it from the double VM, so `callIndex` is the same.
  - In an `Enclave`, a tool call or async host function in progress at the deadline gets `toolCallGraceMs`, and what it returns is delivered; the run used to end at the deadline. `AgentScriptRunner` and `PortableEnclave` still end at the deadline. The message of a timeout is `Script execution timed out after Nms` (was `Execution timed out after Nms`); the code is still `EXECUTION_TIMEOUT`, which an adapter of your own can set with the new `timeoutError` of `SandboxAdapter`.
  - Host functions run in the async context of the caller of `run()`.
  - A thrown value without a name is reported as `DoubleVMExecutionError`, and a `code` that a script puts on an object it throws is not reported as the code of the failure. Too deep recursion is `RangeError: Maximum call stack size exceeded`, and the limits on calls of host functions, `repeat`, `padStart` and `padEnd` have the texts of the VM adapters.

  Not the same on purpose: calls are awaited as they are made (only `parallel()` runs calls side by side), a host function that throws gives `Global function failed`, and a caught error of a tool keeps its `code`. See "The Interpreter Adapter" in the configuration docs.

### Fixed

- **`replayedCalls`: a refused call does not end the replay.** A call the enclave refuses (for its size or its name, by the rate limit or a detector) is not recorded: it does not end the replay, and it does not count toward the rate limit or the detectors. Such a call used to end the replay, so the next recorded call was checked as a live one and could be refused. On the double VM, a request over `toolBridge.maxPayloadBytes` whose arguments alone were within it used to count toward the rate limit and the detectors.
- **`maxToolCalls` counts every call a script makes, refused ones included, in every runtime.** A call over the limit is refused at once, also with `toolResultOrder: 'call'`.
- **`PERMISSIVE`, or `secureProxyConfig.throwOnBlocked: false`: a computed key the runtime refuses.** A read gives `undefined`; it used to give the object's own property named `undefined`, if there was one. A write is a `TypeError` and changes nothing; it used to set that property.
- **`memoryLimit`, a key an object answers with.** With a memory limit, an object that answers with a symbol can be the key of a write, as without a limit.

### Notes for Hosts

What a host may notice of the changes to `timeout` and `memoryLimit` in the VM adapters. Numbers compare with 2.21.9.

**When a script is ended**

- A script that cannot call your code synchronously ends at its next deadline check, or a tenth of a second after `timeout` by Node's `vm`. The README section "How `timeout` Is Enforced" says which scripts these are.
- A script that can call your code ends by its own checks alone, so that with the transform on your code is never stopped half way. With the preset `standard` or `permissive`, or with `validate: false`, it also finishes a slow regular expression that is running at the deadline, before its first `await` as well, and holds the thread until then. (The default preset has no regular expressions.)
- On Node.js 24 and later, a script that is waiting when your application enables its first async hook with `createHook()` ends with `EXECUTION_ABORTED`, unless it can call your code synchronously. The first use of an `AsyncLocalStorage` ends no script.
- In process, the time of a script still starts when its sandbox is ready. `run()` can take longer than `timeout` by the time it takes to make one: 5 to 22 ms in the double VM and 3 to 9 ms in the single VM (medians by version of Node.js, measured on a busy machine), and up to about 40 ms in the first run of a process.
- With the worker pool, `timeout` now always covers making the sandbox as well: about 25 ms of CPU time in a new worker, which is about 10 ms more than before, and 8 to 20 ms in a used one (medians by version of Node.js, measured on a busy machine). A `timeout` below about 500 ms can end a correct script on a busy machine: raise it there. The five seconds after which the pool ends a worker (`WorkerTimeoutError`) begin at the same deadline, so they no longer start later where a script waited for a free worker.
- A script that returns after its `timeout` is reported as timed out, also when it caught the timeout error. With the result of a tool call that arrives later it can still finish, within a tenth of a second for all such results. A script that is refused something because its time is over, such as a tool call, and catches that error ends as timed out too: what it returns is not delivered, the late result of another call included.
- Reading a result may take what is left of `timeout`, or 250 ms.
- What a script left in its queue when it answered is run before `run()` returns, until its next check. What it does with several results that arrive together runs after your own microtasks that are ready.
- A tool call starts when the script waits for the host. One that the script makes right before it passes the memory limit is not started.

**What counts toward `memoryLimit`**

- Promises count toward the second total, 48 bytes each and more while they wait. With the default options, async functions that each return the promise of the next one end with `MEMORY_LIMIT_EXCEEDED` after about 236,000 steps. With a raised `maxIterations`, a loop that awaits a call of an async function in each step ends after about 1,670,000 steps, one with a `finally` in each step after about 410,000, and one with a `then` after about 2,790,000. 2.21.9 finishes 3,000,000 of each.
- A long text that the engine writes into an error counts toward that total where the error ends in a promise as well: thrown by a callback of `then`, `catch` or `finally`, or by a call of an async generator's `next` on another value.
- With and without a limit, a script gets a `RangeError` for `normalize`, `localeCompare` or an `Intl.Collator` on a text with more than 500 combining marks in a row, for `Intl.ListFormat` on a list with more than 10 million characters, and for `Promise.all` or `Promise.allSettled` on an array that grows past 1,000 items while it is read.

**What it costs**

- A run of a small script with one tool call takes this much CPU time in the double VM and in the single VM (medians, measured on a busy machine):
  - Node.js 24.22.1: 8 and 6 ms (2.21.9: 10 and 5 ms).
  - Node.js 26.13.0: 8 and 6 ms (4 and 3 ms).
  - Node.js 22.17.1: 10 and 7 ms (5 and 3 ms).
  - Node.js 24.18.1: 20 and 13 ms (10 and 5 ms). Versions of Node.js 24 before 24.22.0 take longer, because the scripts of the runtime are compiled anew for every run there.
- The first run of a script that the process has not run before takes longer. In the double VM: 15 ms on Node.js 22.17.1 (2.21.9: 7 ms), 14 ms on Node.js 24.22.1 (10 ms), 14 ms on Node.js 26.13.0 (7 ms).
- In a loop of 100 tool calls, each call of a script that cannot call your code synchronously takes 0.2 to 0.4 ms (0.02 to 0.05 ms). A call of `parallel()` with two items takes 0.3 to 0.5 ms there in the double VM (about 0.1 ms). A tool call of a script that can call your code takes as long as before.
- A script that can call your code reads the clock more often. In the double VM a run with a loop of 100,000 short passes takes 31 ms on Node.js 24.18.1 (2.21.9: 20 ms) and 21 ms on Node.js 26.13.0 (15 ms). One with 30,000 passes of a long body takes 37 ms on Node.js 22.17.1 (2.21.9: 27 ms), 46 ms on Node.js 24.18.1 (30 ms) and 36 ms on Node.js 26.13.0 (28 ms). On the other versions the difference was within the noise of the measurement.
- Once a script has run, the promises of your application take a little longer, in the whole thread and until it ends: `then` about 15 ns, `catch` about 20 ns, `finally` about 85 ns, `Promise.all` about 30 ns for each promise, and `await` 2 to 4 ns. That holds on every version of Node.js and with every setting, also with `memoryLimit: 0`; with `adapter: 'worker_threads'` it is the worker's thread. `slice` and `subarray` of a typed array take about 20 ns longer there, those of a `Buffer` do not.
- The engine keeps compiled code for a while: 100 runs of small scripts, each with another text, with or without a tool call, leave about 160 MB on the heap after an ordinary full garbage collection on Node.js 24.18.1 (83 MB with 2.21.9), and about 97 MB on 22.17.1, 24.22.1 and 26.13.0 (62, 83 and 62 MB). It gives nearly all of it back when the heap gets full. On Node.js 24, use 24.22.0 or later to keep it small.

**What needs a setting**

- Raise `memoryLimit` for scripts that make very many promises in one run.
- Use `adapter: 'worker_threads'` for scripts whose regular expressions you do not trust: such a script ends with its worker, five seconds after the deadline.
- If your application uses `createHook()`, enable the hook before the first run.
- Do not start an application that runs scripts with `--unhandled-rejections=strict`, where Node.js ends the process for a promise that a script leaves rejected (README, "Promise rejections a script leaves behind").

**What a script finds different**

- `String(fn)` shows another text for a built-in function.
- One call of `Math.hypot` or `Array.of` takes fewer arguments before the stack is full (about 30,000 and 20,000 in the double VM), and `concat` about 43,000 with the default `memoryLimit` in a script that can call your code synchronously, or in any on Node.js 22. `push`, `unshift` and `splice` take as many as before.
- With `validate: false` the name `FinalizationRegistry` does not exist, unless `globals` has a value of that name.
- Dates have no `toTemporalInstant` (Node.js 26), as `Temporal` is no global of a script. On a date from `globals` it is refused.
- In the double VM `callTool`, `parallel` and `Array.fromAsync` return a promise of the script's realm.
- A script that freezes a promise of a subclass together with that class can no longer wait for it (`TypeError`).
- A function that calls itself through the callback of a built-in (`children.forEach(walk)`) fills the stack earlier and then gets a `RangeError` it can catch: on Node.js 22 the methods of arrays still nest at least 650 levels deep (1,160 with 2.21.9), `Array.from` 380 (590) and `replace` with a function 350 (480), and later versions nest deeper.

## [2.21.0] - 2026-11-24

### Changed

- **Interpreter adapter, call depth.** `maxCallDepth` (default 256) is counted along each chain of calls, not over the whole execution. The tasks of a `parallel` batch each continue the chain that started the batch, so a batch whose tasks call helper functions no longer adds up to the limit. A callback counts as a call of the function that invokes it (an array method, `parallel`, a bound function), and a chain keeps its depth across what it awaits.
- **Interpreter adapter, calls in progress.** New option `maxPendingCalls` (default 4096): how many calls of an execution may be unfinished at once, running or waiting, over all its chains. A script that goes over it gets `Too many calls in progress at once (4096)`. Before, the call depth was that bound too, at 256.

### Security

- **Tool result boundary:** a per-run result cap measures the sanitized value before sidecar storage, and a host can observe a result that the bridge refuses. The broker uses both so a refused result triggers `cancelOnFirstError` and a Map cannot bypass its result size limit.
- **Sanitizer, Map and Set entries.** Every entry of a Map or Set counts against `maxSanitizeProperties` as it is walked, also a Map entry whose key is not a string (it is not copied, and was not counted) (ATK-MAPBOUND-01, ATK-MAPBOUND-02).
- **Single VM, regular expressions.** With a realm allowlist that does not name `RegExp` (the default for validated AgentScript), the single VM's realm cannot run a regular expression, as the double VM's cannot: the matcher methods of `RegExp.prototype` throw `TypeError: Regular expressions are not available in this sandbox`. A string method that compiles its argument into a pattern, reached in a way the validator does not see, is stopped there (ATK-REGEX-ALIAS-01).
- **Scoring gate, first evaluations.** Evaluations that arrive together before the scorer is set up wait for one setup: one scorer is made and initialized (a model loaded once), not one per evaluation. A setup that fails is tried again by the next evaluation (ATK-SCORING-01).
- **`toolBridge.mode: 'direct'`.** The limits of the bridge hold in direct mode, as documented: `maxPayloadBytes` bounds the request (measured as the JSON request it would be, and written within the limit) and the response, in both VMs; in the single VM a tool result is copied within `maxSanitizeDepth` and `maxSanitizeProperties` (it used fixed values of 20 and 10,000); and a result the sidecar refuses to store fails the call with `TOOL_RESULT_NOT_STORED` instead of reaching the script as text. In the single VM's direct mode, arguments that cannot be written as JSON (a cycle, a BigInt) are now refused, as in the double VM (ATK-BRIDGE-09 to 11, ATK-SIDECAR-09).
- **Scoring gate with the sidecar.** The gate scores the script before the sidecar replaces its large literals with references, so a script is scored on the text its tools will receive. With a low `sidecar.extractionThreshold` a literal was scored as its reference (ATK-SCORE-12).
- **Interpreter adapter, `Object.assign`.** Every write is checked before any is made, so a source that is refused leaves the target as it was. A refused source used to leave the writes before it in place, and the growth they made was never charged (ATK-INTERP-49).
- **Double VM, rapid-enumeration detector.** `rapidEnumerationOverrides` applies to a name only when it lists a number for that name itself. A tool named like a member every object inherits (`toString`, `valueOf`, `constructor`, ...) read that member as its threshold, and the detector never stopped it (ATK-OPNAME-02).
- **Double VM, operation-name patterns.** `allowedOperationPattern` and `blockedOperationPatterns` decide the same name the same way on every call when a pattern has the `g` or `y` flag: each test starts at the beginning of the name. A blocked name was let through on every other call (ATK-OPNAME-01).
- **Single VM, array built-ins that compare.** `includes`, `indexOf` and `lastIndexOf` of arrays and typed arrays, called on host data, receive the script's values as they are: they compare them and call nothing on them. A guard in their place made `list.concat([mine]).includes(mine)` false (ATK-HVAL-11). The lookups of a Map or Set keep the guard, as their `set` and `add` do.
- **Single VM, returned value.** `maxSanitizeDepth` and `maxSanitizeProperties` below 5 and 50 apply to the value a script returns; the single VM raised them to those floors (ATK-SANBOUND-02, ATK-SANBOUND-03). The caps of 50 and 1,000 stay.
- **Interpreter adapter, `parallel` failures.** The error of a `parallel` batch with failed tasks lists their messages while they fit in 16 KB (the bound of `result.error`) and counts the rest, instead of joining every message (ATK-INTERP-48).
- **Sidecar, references in tool arguments.** A reference or a composite handle anywhere in the arguments of a tool call is found, however deep, in every adapter (both VMs and the interpreter). One past the sidecar's resolution depth makes the call fail before the handler runs (through the string bridge with `REFERENCE_RESOLUTION_LIMIT`, in direct mode with the error that the arguments would exceed the maximum resolved size); it reached the handler unresolved (ATK-REFDEPTH-03 to 05). Arguments without a reference are unchanged at any depth `maxSanitizeDepth` allows.
- **Size of a returned value.** Where a returned array or object repeats one of its ancestors, the size check counts the 12 bytes of the `"[Circular]"` text the copy has there, not 4, so a value made of many such repeats is measured at its size against `memoryLimit` (ATK-SIZE-30).
- **Sidecar, tool results.** A string tool result at or above `sidecar.extractionThreshold` reaches the script as a reference or not at all: when the sidecar refuses to store it (a quota such as `maxReferenceSize`), the tool call fails with `TOOL_RESULT_NOT_STORED` instead of handing the script the text (ATK-SIDECAR-09).
- **`consoleHandler`, output limit.** A console call measures its line against `maxConsoleOutputBytes` as it builds it: an object argument is written as JSON only when the line has room left, and within that room, so the work on a line that does not fit is in proportion to the limit (a value referenced many times is written as many times). The line is refused with the same `Console output size limit exceeded` error. In the double VM, `maxConsoleOutputBytes: 0` and `maxConsoleCalls: 0` are limits of zero inside the sandbox as well; they were read there as the defaults (ATK-IOFL-18, ATK-IOFL-19).
- **`memoryLimit`, array literals.** An array literal without a spread is counted like any other array, in both VMs: one with more slots than `memoryLimit` holds (8 bytes each, holes included) ends the run with `MEMORY_LIMIT_EXCEEDED`, and the slots of each literal a script makes are charged, so literals that are each small enough cannot be held past the limit (ATK-MEMACC-34, ATK-MEMACC-35). With `memoryLimit: 0` nothing changes.
- **Double VM, tool calls through the string bridge.** The arguments of a tool call are written as JSON within `toolBridge.maxPayloadBytes`, as in the single VM: the work on an argument whose text would be longer is in proportion to the limit, and the call is refused with `Tool request exceeds maximum size` (ATK-BRIDGE-07).
- **Single VM, tool calls.** A tool call is counted against `maxToolCalls` before anything is done with its arguments, as in the double VM: a call over the limit costs nothing, and a call refused for its arguments counts as made. The arguments are written as JSON within `toolBridge.maxPayloadBytes`: the work on an argument whose text would be longer is in proportion to the limit, not to the length of the text (a value referenced many times is written as many times), and the call is refused with the same `Tool request exceeds maximum size` error (ATK-BRIDGE-06, ATK-BRIDGE-07).
- **Membrane, array arguments.** An array a script passes to a built-in method of host data is seen through a guard, as an object already was, in the double VM and in the single VM: a method of its own that the built-in calls receives values behind the membrane (ATK-HVAL-09). It is still an array to the built-in, which reads its elements and its length as they are.
- **Interpreter adapter, property keys.** A property is read under a key of the script through one function that checks the key where the read happens, a write and a delete check it again, and `Object.prototype` and `Array.prototype` are never data a script may change (ATK-INTERP). These keys were refused before; nothing changes for a script. It closes the two code-scanning alerts on the interpreter.

### After 2.19.1: a review of every package

Draft for the maintainer. The invariants each item restores, and the tests that pin them, are listed by category in `SECURITY-TESTS.md`, which also lists what is still open.

#### Changed: what a host will notice

- **Options are checked.** A limit that is not a finite integer in its range (`Infinity` and `NaN` included), a switch that is not a boolean and an unknown security level throw a `TypeError` at construction. An option passed as `undefined` has the security level's value (ATK-CONFIG).
- **Errors made inside the sandbox have no `stack`.** No sandbox realm captures a stack trace, for the script and in `result.error` (ATK-MERR, ATK-STACK).
- **`result.error` is plain, bounded text.** `name` and `message` are strings whatever a script threw; a thrown `null`, `undefined` or primitive is reported as such; an object a script makes to look like the memory-limit error is not reported as one (ATK-THROWN).
- **`timeout` is at most 2,147,483,647 ms**, as is `doubleVm.parentTimeoutBuffer`: the longest delay a timer holds. A larger value was accepted and made the timer fire after 1 ms, so the script was ended at once; it is a `TypeError` at construction now. The worker pool's own stop, five seconds after the timeout, stays within the same range.
- **No array has more slots than `memoryLimit` holds, and no array built-in works through more.** An array with a large length and almost no elements cost nothing to make, and every consumer that goes by the length paid for it: a built-in works through the empty slots, and one call into a built-in is not interrupted at the deadline. Now:
  - A write that would give an array more slots than the limit holds (8 bytes each) ends the run with `MEMORY_LIMIT_EXCEEDED`: an element far beyond the end, an assignment to `length`, `Array(n)` and `new Array(n)` under any name, `Object.assign`, and in the single VM `Object.defineProperty` and `Reflect.set`. The slots a write adds are charged, the empty ones included. **An array used as a sparse map** (`seen[id] = true` with large ids) is charged for its whole length and refused above the limit: use an object or a `Map`.
  - Every `Array.prototype` method that works through its receiver refuses an object that states a `length` above that (`[].indexOf.call({ length: 1e15 }, x)`). Of an object the length is read once, and a method that reads works on a plain copy of it; a method that moves the slots of its receiver (`reverse`, `sort`, `shift`, `unshift`, `splice`, `copyWithin`) works on the object itself when its `length` is a number of its own, and through a copy that is written back otherwise. An array is worked through as it is.
  - Where a realm leaves a script the `Proxy` constructor (the double VM at `STANDARD` and `PERMISSIVE`), a proxy the script makes of an array is read once like such an object, by every built-in the accounting covers. `Proxy` there is a stand-in that makes the same proxies.
  - What an array literal spreads from something that is iterated is counted as it comes; a text is counted by its length before it is spread.
  - `fill` on an array is no longer charged: its slots were charged when it got them. `Array(n)` is.
  - The global `Array` is a guarded stand-in for the built-in. `Array.prototype.constructor` is still the built-in, so `value.constructor === Array` is false where a script can read `constructor`: use `Array.isArray(value)`.
  - The rule holds at every limit: with a `memoryLimit` below 512 bytes, which holds fewer than 64 slots, a write to a small literal index is checked like any other.
  - The accounting is installed in full or the realm is not set up: where a global or a method it has to replace cannot be replaced, setting up the realm fails, and no script runs with a part of the checks off (ATK-MEMACC-32). No configuration of an enclave leads there.
  - With `memoryLimit: 0` none of this applies (ATK-MEMACC-25 to 30, ATK-TIME-39 to 42).
- **The pre-scanner follows the AST preset.** `Enclave` ran every script through the `standard` pre-scanner preset, whatever `preset` was. It now uses the pre-scanner preset named like the AST preset (`babel` keeps `standard`), and runs it on the script as it was written, before the first parse. With the default `agentscript` preset that means: a script of at most 100 KB in at most 1,000 lines of at most 2,000 characters, brackets nested at most 20 deep, string literals of at most 10 KB each and 100 KB in total, no regular-expression literal (`PRESCANNER_REGEX_BLOCKED`), and no bidirectional or invisible control character (`PRESCANNER_BIDI_ATTACK`, `PRESCANNER_UNICODE_SUSPICIOUS`). New option `preScan: { preset?, config? }` picks another preset or changes single limits: `preScan: { preset: 'standard' }` is the behaviour before this release. A host that embeds large string literals for the reference sidecar raises `maxInputSize`, `maxLineLength`, `maxStringLength` and `maxTotalStringContent` there.
- **A script has a maximum size** (5,242,880 characters; `VALIDATION_ERROR`, "too large"), checked before anything parses it, and the message of a validation failure is cut per issue and in total (ATK-RSRC).
- **`memoryLimit` counts arrays that grow.** No single array is larger than the limit holds (8 bytes per element), and what `push`, `unshift`, `splice`, `concat`, `flat`, `flatMap`, a spread literal and `Array.from` add is charged; `x += y` is charged like `x + y`. A copy is not charged, and objects, Maps and Sets are not counted: the limit is an estimate, see "Open invariants" (ATK-MEMACC).
- **`memoryLimit` reads lengths and arguments the way the built-ins do.** A length that is a text or an object, a position beyond 32 bits, and a value that answers differently the second time it is asked are converted once, and the built-in gets the converted value. `Array.from` of an iterable and `flat` at any depth are stopped at the limit instead of being measured afterwards; `fill`, the copying methods, `join` and `toLocaleString` are bounded on something that is not an array; `toLocaleString` of an array is accounted for like `join`. A refusal of `fill` is the memory-limit error of the other array operations. What a receiver holds is read once as well: `flat` builds its result in the pass that counts it, and of something that is not an array the copying methods and `Array.from` work on a plain copy, so an accessor of the source is called once and on the source itself. `concat` builds its result in the pass that counts it as well: each value is asked once whether it is spread like an array, the way the built-in asks, then once for its length and for each slot, and the count is checked before the slots are copied (ATK-MEMACC-31). On arrays of a thousand elements and more that pass takes two to three times as long as the built-in's copy (0.4 ms for two arrays of 100,000 elements); on small arrays the cost is unchanged. `Array.fromAsync` answers a source it cannot read with a promise that is rejected, as the built-in does. `Array.from` and `Array.fromAsync` read a source that has a length slot by slot, as the built-ins do: the length is the one that was checked, and a slot is what the source holds when the built-in gets to it, so a mapping function that changes the source is seen. A text as the receiver of one of these counts as the array of its characters (ATK-MEMACC-13 to 24).
- **Iteration limit.** A script that declares `__maxIterations` is refused; with validation off the limit still holds, because each loop is compared with a number in its own code (ATK-LCTR).
- **Timeout.** The deadline is also checked in front of a parameter default. What a script left behind when `run()` returned ends within a bounded number of steps; its rejection text is "Script execution has ended" (ATK-TIME).
- **Dynamic import.** With `validate: false` a script that contains `import()` or `import.meta` fails with `SECURITY_VIOLATION` before it runs (ATK-IMPORT).
- **A value that is referenced twice is returned twice.** The sanitizer of returned values, tool arguments and tool results took the second reference to any object for a circle and replaced it by the text `[Circular]`. Only an object that contains itself is one. Every copy counts against `maxSanitizeProperties` (ATK-SIZE).
- **Tool-call sequence detectors** see the calls of the window they ask for (up to 60 seconds), so a sequence whose calls are a few seconds apart is refused as documented (ATK-SEQ).
- **Tool namespaces.** A method or namespace named `then`, `toString`, `valueOf`, `toLocaleString` or `toJSON` is refused where the namespaces are declared (ATK-NSHOOK).
- **Single-VM adapter** (`doubleVm: { enabled: false }`). Tool calls work at the `SECURE` level (they failed there). A script function or object that went through host data comes back as itself and is called with its own arguments. A built-in method of a host value is refused with a `TypeError` on a script object and on a host value of another kind. `fn.call(thisArg, …)` on a host function passes `undefined` as `this` for a script value. `bind` on a host function is refused (ATK-SVM). The prototype of the realm's plain objects takes no new property (it was open with `validate: false`): the objects the host's own machinery makes in that realm inherit from it. Its existing members are unchanged, so an object still overrides one for itself; the double VM freezes this prototype outright, as before (ATK-SVM-21).
- **The text of a host function is a fixed form.** Converting a function from `globals` to text (`toString`, `String()`, a template literal, `+ ''`) gives `function name() { [native code] }`, never its source, in both VMs, and does not count against `maxGlobalFunctionCalls` (ATK-FNSRC).
- **`createSecureProxy`: an object passed to a host function is guarded per membrane.** The guard that stands in for such an object was kept once for the whole process; the same object passed to host data of a second configuration, or of a second execution, was seen through the first one's. It is now kept per call gate, otherwise per configuration, as the proxies are (ATK-HVAL).
- **Worker pool.** A worker goes back into the pool only when it has confirmed that nothing of the last script is left in it; an execution the pool ends, ends its worker; the message rate is counted per execution; `maxMessageSizeBytes` is applied (`MessageSizeError`); memory a worker holds outside its heap counts against its budget while it executes (`WorkerMemoryError`; Node.js 22.16 or later); `dispose()` ends the executions in flight with `ExecutionAbortedError` (ATK-WORKER).
- **Interpreter adapter.** A script that computes past its timeout ends with `EXECUTION_TIMEOUT`; the work of a built-in counts as steps (`stats.iterationCount`, `maxSteps`); a function stored under a name the engine calls by itself (`then`, `toString`, `valueOf`, `toJSON`, `toLocaleString`, `toISOString`, and `join` on an array) is refused at the write; of an iterator only `next` can be called; a BigInt is limited to 1,048,576 bits and charged to the allocation budget; a text made by `+` is charged in full; the allocation limit cannot be caught. New: `InterpreterOptions.deadline`, `Interpreter.chargeAllocation`, `Interpreter.countBigInt` (ATK-INTERP-37 to 47).
- **Babel preset.** The message of a failed transform is at most 2,000 characters; `transformMultiple` refuses file names over 255 characters and lists each dependency once; a transform whose output is over the limit is refused before it is rewritten (ATK-BABEL).
- **Sidecar.** New `sidecar.maxTotalResolvedSize` (default twice `maxTotalSize`): what one execution resolves in total; over it a concatenation fails with `REFERENCE_RESOLUTION_LIMIT` (ATK-SIDECAR).
- **Scoring gate.** `FeatureExtractor.extract` throws `FeatureExtractionError` for text it cannot parse, and `failOpen` decides: with `failOpen: false` the gate blocks on every path where the scorer cannot answer. The gate of an enclave knows the enclave's tool namespaces (`toolNamespaces`), `customRules` takes effect, and `codeHash` is the whole SHA-256 digest (ATK-SCORE).
- **Sessions.** A tool result reaches the call it was submitted for; `wait()` returns one shared promise; the object from `pendingToolCall` no longer carries `resolve` / `reject`.

#### Security

- **Membrane, double VM.** An object a script passes to a built-in of host data is seen by that built-in through a guard, so a method of it never receives a host value raw (ATK-HVAL). A function of the script that is called through a value the runtime handed out receives the value the script holds; freezing such a value keeps its nested values behind the membrane; its prototype cannot be replaced (ATK-REACH).
- **Async context.** Nothing a script can reach on its own promises is an object of the host's `AsyncLocalStorage` context (Node.js 22); tool handlers, console handlers and functions from `globals` still run in the caller's context (ATK-ALS).
- **One reading of the script.** The transforms that run after validation parse the script with the goal the validator and the engine use (ATK-GOAL).
- **Computed keys.** The run-time key guard refuses the property names the validator refuses when they are written out (ATK-KGUARD).
- **Rejection guard.** It answers for promises of a sandbox only: a rejection that a promise library of the application reports for a promise type of its own reaches the application's listeners (ATK-REJECT).
- **Host work on script text is linear.** The tool-call detectors and the import scans of the Babel path cost time in proportion to their input (ATK-REDOS, ATK-BABEL).

## [2.19.0] - 2026-11-12

Draft for the maintainer: a security release. The invariants each item restores, and the tests that pin them, are listed by category in `SECURITY-TESTS.md`; nothing here says more than that file does.

### Security

- **Host process.** A promise rejection a script leaves unhandled no longer ends the host process, and is not shown to the application's `unhandledRejection` listeners (ATK-REJECT). The application's own rejections are handled as before.
- **Timeout.** `timeout` now also ends a script that only waits (for a thenable that never calls back, for a promise nobody settles): from the deadline on, `run()` returns the timeout error as soon as nothing the host started for the script is in flight. Before, `run()` did not settle. A tool call or async host function that is in flight is waited for, but no longer for ever: `toolCallGraceMs` after the deadline the execution ends whatever is in flight. Synchronous work after an `await` is stopped at the deadline as well (ATK-TIME).
- **After `run()` has returned.** What a script left behind (a tool call it did not await, with a `then` on it) can no longer call a tool, a function from `globals` or the console (ATK-TIME).
- **Custom globals.** The validation covers what a script reaches through a value: the methods and accessors of a class instance's class, a function in a property that is not enumerable or is keyed by a symbol, and a Proxy of an object. These passed before, whatever `allowFunctionsInGlobals` said.
- **A script at a full stack.** Every call into the runtime enters through a function of the script's own realm, so what a script catches there is never an object of another realm; a tool handler is started from an empty stack; code supplied by the application (functions in `globals`, a `consoleHandler`, the host console) is not started with the stack nearly full, so a host function either runs and returns to the script or is not started, and the host's output streams keep working (ATK-STACK).
- **Membrane.** No callable handed to a script has a host function in its target chain; what a script catches is a frozen safe error; a host function never receives a live script value; values passed in `globals` are read-only in the sandbox (ATK-REALM, ATK-MERR, ATK-GARG, ATK-HOSTW, ATK-HVAL, ATK-HCBK).
- **Single-VM adapter** (`doubleVm: { enabled: false }`). Its runtime is now built inside the sandbox realm: the standard library a script sees is the realm's own, nothing of the host's intrinsics is in the realm, and host values and functions sit behind a proxy of the realm (ATK-SVM).
- **Realm.** With the `agentscript` and `babel` presets only the allowed globals exist in the realm (`realmGlobals: 'allowlist'`); no bare name resolves through a prototype; scripts run in strict mode; regular expressions cannot run with the allowlist; the parent realm's intrinsics are frozen while a script runs (ATK-GLOBALS, ATK-THIS, ATK-RXRT, ATK-PLOCK).
- **Worker pool.** Inside a worker the script runs in the same sandbox as in process; tool calls go through the host's tool bridge and every message from a worker is checked; the worker's memory limit is enforced when a heap flag of the process replaces it; `maxWorkers` holds when executions start together; a disposed pool leaves nothing running; a worker with a memory limit has a bounded young generation, so that reaching the limit ends the worker and not, as it did in a few runs of a hundred under load, the process (ATK-WORKER).
- **Interpreter adapter.** Tool arguments and results are copies, the returned value is sanitized, the standard globals are stand-ins, allocation is bounded, and regular expressions are refused (ATK-INTERP).
- **Result path and sidecar.** The size check of a returned value is an upper bound and never calls into the value; a composite reference handle a script writes by hand is refused when composites are disabled (ATK-SIZE, ATK-SIDECAR).
- **Engine.** On V8 13.x (Node.js 24), compiled sandbox code is never shared between realms, which could crash the process. A process started with `node --no-sparkplug` does not have the code in question and keeps sharing (ATK-ENGINE).
- **Regular expressions of the host.** A regular expression passed in `globals` cannot be run from the sandbox, at any security level: neither `test` / `exec` nor as the pattern of a string method, and a `String` object passed in `globals` cannot be matched against a pattern of the script (`match`, `matchAll`, `search`). Its `lastIndex` is not written. The built-in methods the membrane withholds on host data (the ones that run a regular expression, the ones that change their receiver) are withheld on every read path, a property descriptor included (ATK-RXRT).
- **Tool-call limit, single VM.** A call is counted and checked against `maxToolCalls` where the script makes it, so the limit is exact when several calls are in flight together (ATK-BRIDGE).
- **Interpreter adapter, built-in calls.** A bound on what one built-in call may produce holds however the call is written (`call`, `apply`, `bind`, a method kept in a variable); a built-in method only works on the kind of value it belongs to; converting an array to text, a replacement pattern, `concat`, `flat`, `split` and indented `JSON.stringify` output are bounded, and what `JSON.parse` builds is charged before it is built. A built-in used as the callback of an array method or of `parallel` gets the checks of a direct call; a function of the script used there is called as before (ATK-INTERP).
- **Size check.** A `Map`, a `Set` and a regular expression are measured as what they are copied into (ATK-SIZE).
- **Worker pool.** A script whose execution ended while it waited for a worker is never started; an execution that queued behind a worker that failed to start is told at once. A pool whose warm-up failed leaves no worker running (ATK-WORKER).

### Changed

- Values passed in `globals` are read-only in the sandbox, in the single VM as in the double VM: assignments and mutating built-in methods throw (they are ignored at `PERMISSIVE`).
- A console call a script makes with less than 128 KB of stack left does not reach a `consoleHandler` (the line is dropped) and throws a `RangeError` with the host console; a function from `globals` called there throws a `RangeError` and has not run.
- The enclave wraps `process.emit` the first time a sandbox is used, to answer `unhandledRejection` and `rejectionHandled` for promises that are not of the host realm. `disableSandboxRejectionGuard()` turns this off.
- In the sandbox, `Symbol.for` refuses keys in the `nodejs.` namespace.
- `run()` on a script that is still waiting at the deadline now resolves with `Script execution timed out after <timeout>ms`. A tool call in progress at the deadline still delivers, for `toolCallGraceMs` (default: the value of `timeout`, so `run()` takes at most twice `timeout`); after that `run()` returns the same error with `error.data.pendingHostCalls`, and the handler's promise is left to settle. `toolCallGraceMs: Infinity` restores the previous behaviour, in which a handler that never settles keeps `run()` waiting.
- `globals`: an instance of a class with methods needs `allowFunctionsInGlobals: true`; an instance of a class with getters or setters, a `Buffer`, and a Proxy of an object are refused. An instance of a class without methods or accessors is still accepted (not where `secureProxyConfig.blockConstructor` is off).
- When `run()` returns, the execution is aborted: a tool call the script started and did not await still completes in the host, but nothing the script does afterwards reaches the host.
- With the worker pool, an execution that is still running five seconds after its timeout is ended by terminating its worker (`WorkerTimeoutError`); pool statistics report the workers' memory.
- A worker with `memoryLimitPerWorker` has a young generation of 24 MB (it was the engine's default: 192 MB on Node.js 24, 48 MB on Node.js 22), so the most it can hold is its limit plus 24 MB.
- The interpreter adapter hands tools JSON copies, fails an execution that returns a function, and has an allocation budget. With a `consoleHandler` it gives the script a `console`, under the same `maxConsoleCalls` and `maxConsoleOutputBytes` as the VM adapters.
- A regular expression passed in `globals` can be read (`source`, `flags`) but not run; a custom global cannot be named `Object` (the constructor throws).
- With the AgentScript preset, `match`, `matchAll` and `search` on a custom global that is a string are refused like on any string of the script. On a tool namespace, and on a custom global that is an object or a function, a method of that name is the host's and is accepted with any argument.
- With the single VM, a host built-in called with a callback (`reduce`, `forEach`, ...) hands the script's own objects back as they are: an accumulator the script created stays writable. Host values are behind the membrane as before.
- With the single VM, calls beyond `maxToolCalls` are refused one by one where they are made; the calls within the limit run, also when all of them were made before the first one started.
- Interpreter adapter: array methods need an array and string methods a string as their receiver; one call makes at most 1,000,000 array items and 16,000,000 chars of text from an array; `maxSanitizeDepth` and `maxSanitizeProperties` apply as configured (they were clamped to 5-50 and 50-1000).
- Worker pool metrics: `memoryKills` also counts a worker the engine ended at its heap limit.
- Interpreter adapter used without an `Enclave`: a context that sets no `maxSanitizeDepth` / `maxSanitizeProperties` gets the sanitizer's defaults (20 and 10,000), as with the double VM.
- With the single VM, an object without a prototype that a script passes through a host built-in arrives read-only in the callback (it cannot be told from a host object); collect into `{}` or an array.
- The `timeout` clock starts when the sandbox adapter is ready, not before it is created: the first `run()` of an enclave with the worker pool no longer spends its time starting the workers. With the pool, a script whose time has passed while it waited for a worker is not started (`ExecutionAbortedError`).
- Cost, measured with a small script that makes one tool call (arm64): 5.9 ms per execution with the double VM on Node.js 24 and 2.7 ms on Node.js 22; 2.9 ms and 1.6 ms with the single VM. A call into the runtime checks the stack first (about 2.7 microseconds); a call into a host function or the console about 5.5.

### Added

- `disableSandboxRejectionGuard()` and `isHostPromise()`.
- `toolCallGraceMs`.
- `realmGlobals` (`'allowlist' | 'security-level'`).
- `SECURITY-TESTS.md`: the catalog of security tests by layer and invariant, with the rules for changing the sandbox. The tests themselves are in a private repository (see the root changelog).

### Known limits

- Node.js prints to the process's stderr when a promise is rejected while the stack is full; a script can cause that output, and nothing in JavaScript can intercept it (see "A script at a full stack" in the README).
- The enclave cannot stop a tool handler: a call it stops waiting for at `timeout + toolCallGraceMs` keeps running in the host.
- A script run with `transform: false` is not stopped by the cooperative deadline check.

## [2.7.0] - 2026-01-09

### Added

- Introduced a JSON-based tool bridge with configurable modes and payload limits, exposed via the new `toolBridge` option on `EnclaveConfig`.
- Added serialized size estimators (`estimateSerializedSize`/`checkSerializedSize`) and enforce them before returning sandbox values when a memory limit is configured.

### Changed

- Enclave construction now normalizes `toolBridge` settings and requires explicit acknowledgement before enabling insecure direct bridging.

### Security

- `Array.prototype.fill` is now memory-tracked inside both VM adapters to block sparse-array exhaustion attacks.
- Return paths reject values whose serialized size would exceed the configured memory limit, preventing Vector 340 serialization amplification.
- All host-generated errors now go through centralized `createSafeError`, severing prototype chains and stripping host stack details.
- String-mode tool bridge validates JSON payloads, enforces payload caps, sanitizes arguments/results, and updates tool-call stats before invoking host handlers.

## [2.6.0] - 2026-01-08

### Added

- Stack-trace hardening scripts now run in both the single-VM adapter and worker pool so sandboxed errors only return redacted frames, and a new sanitizeStackTraces option is propagated through the double-VM bootstrap (libs/enclave-vm/src/adapters/vm-adapter.ts, libs/enclave-vm/src/double-vm/parent-vm-bootstrap.ts).
- STRICT/SECURE executions now record code-generation attempts via policy-violation reporters and return SecurityViolationError payloads when user code suppresses the original throw (libs/enclave-vm/src/adapters/vm-adapter.ts, libs/enclave-vm/src/adapters/worker-pool/worker-script.ts, libs/enclave-vm/src/double-vm/double-vm-wrapper.ts).
- Local LLM scoring exposes the DISABLE_MODEL_LOAD_ENV constant, honors ENCLAVE_DISABLE_LOCAL_LLM_MODEL=1, and defaults its cache under ~/.enclave/models for better operator control (libs/enclave-vm/src/scoring/scorers/index.ts, libs/enclave-vm/src/scoring/scorers/local-llm.scorer.ts).

### Changed

- User-provided globals, safe runtime helpers, and console bridges are now installed as non-enumerable, non-configurable descriptors to block Object.assign/Object.values reconnaissance in the sandbox (libs/enclave-vm/src/adapters/vm-adapter.ts, libs/enclave-vm/src/double-vm/parent-vm-bootstrap.ts).
- Safe runtime utilities and tool bridge errors are wrapped with prototype-severing helpers so attacker code cannot reach Function via error.constructor.constructor (libs/enclave-vm/src/double-vm/double-vm-wrapper.ts, libs/enclave-vm/src/safe-runtime.ts).

### Fixed

- DoubleVmWrapper now surfaces MemoryLimitError data emitted from sandbox-side tracking so callers receive accurate used/limit bytes even when the sandbox throws its own payload (libs/enclave-vm/src/double-vm/double-vm-wrapper.ts).

### Security

- MemoryTracker enforcement now tracks cumulative allocations made through patched repeat/join/pad helpers by delegating to a host-side callback, preventing incremental heap exhaustion (libs/enclave-vm/src/adapters/vm-adapter.ts, libs/enclave-vm/src/double-vm/parent-vm-bootstrap.ts).
- Sandbox stack traces have their formatters locked and frames redacted to avoid leaking host file paths or line numbers (libs/enclave-vm/src/adapters/vm-adapter.ts, libs/enclave-vm/src/double-vm/parent-vm-bootstrap.ts).
- STRICT/SECURE modes fail closed whenever the sandbox attempts code generation or other blocked operations, even if user code catches the initial exception (libs/enclave-vm/src/adapters/vm-adapter.ts, libs/enclave-vm/src/adapters/worker-pool/worker-script.ts, libs/enclave-vm/src/double-vm/double-vm-wrapper.ts).

## [2.5.0] - 2026-01-07

### Added

- Serialized worker protocol now carries a `securityLevel` flag so worker-pool executions mirror the AST guard preset in use.
- Worker sandbox utilities now derive security-level-specific global maps and the Enclave validator pulls its base allow list from `getAgentScriptGlobals` before appending custom globals.

### Changed

- `serializeError` now tolerates string throws from transformed loop guards before sanitizing stack traces.

### Security

- Sandbox creation now exposes only the globals permitted for the selected security level, removing constructors like `console`, `Promise`, or `RegExp` under stricter tiers for defense-in-depth.
- Double-VM bootstrap instantiates safe objects using inner-context intrinsics, makes the injected `__host_vm_module__` removable, and nulls `vm.createContext`/`vm.Script` before user code executes.

## [2.4.0] - 2026-01-06

### Added

- When a memoryLimit is configured the VM patches String.repeat/pad\* and Array.join before execution so they enforce quotas and throw MemoryLimitError instead of allocating unbounded buffers (libs/enclave-vm/src/adapters/vm-adapter.ts:547-632; libs/enclave-vm/src/memory-proxy.ts:45-195).
- Double VM hosts now propagate memoryLimit metadata into the parent/inner bootstrap so the same pre-allocation guards run inside nested sandboxes (libs/enclave-vm/src/double-vm/double-vm-wrapper.ts:205-246; libs/enclave-vm/src/double-vm/parent-vm-bootstrap.ts:776-870).

### Changed

- AgentScript validation now happens before the sidecar/memory transforms so constructor obfuscation is caught before \_\_safe_concat instrumentation alters the AST (libs/enclave-vm/src/enclave.ts:304-354).

### Security

- Sandbox contexts install a SafeObject that strips defineProperty/defineProperties/setPrototypeOf/getOwnPropertyDescriptor(s) to block serialization hijacks and prototype pollution attacks (libs/enclave-vm/src/adapters/vm-adapter.ts:275-360).
- All VM entry points disable codeGeneration for strings/wasm and expand the set of removed Node.js 24 globals (Function, eval, Proxy, SharedArrayBuffer, WeakRef, etc.), closing multiple escape vectors (libs/enclave-vm/src/adapters/vm-adapter.ts:549-636; libs/enclave-vm/src/adapters/worker-pool/worker-script.ts:135-161; libs/enclave-vm/src/double-vm/double-vm-wrapper.ts:205-246; libs/enclave-vm/src/double-vm/parent-vm-bootstrap.ts:55-120,776-870).

## [2.3.0] - 2026-01-06

### Added

- Expose configurable rapid-enumeration thresholds and per-operation overrides to the double VM validator so enumeration detection can be tuned per workload.
- Propagate the `__maxIterations` runtime global through the worker pool, safe runtime, and parent VM bootstrap to enforce ast-guard’s loop iteration limits.
- Local LLM scorer now accepts a `customAnalyzer` plug-in, enabling external LLMs or static analyzers to provide risk signals.

### Changed

- Validation failures now deduplicate issues and include line numbers for clearer error reporting.
- Rapid-enumeration suspicious-pattern detection now uses the configurable thresholds/overrides when evaluating tool call history.
- Keyword-based scoring heuristics were refined and the scorer cleanup path now disposes custom analyzers.

### Fixed

- Double VM wrapper now normalizes thrown string errors (e.g., loop limit violations) so sandbox failures return structured execution errors.

## [2.2.0] - 2026-01-05

### Added

- Integrated the new `MemoryTracker` across the VM and double-VM adapters so executions that opt into `memoryLimit` report `stats.memoryUsage` and raise `MemoryLimitError` responses with `MEMORY_LIMIT_EXCEEDED` metadata.
- Re-exported `MemoryTracker`, `MemoryLimitError`, and estimation helpers for host code, and injected memory-aware String/Array proxies plus `__safe_*` console/Error globals into the sandbox for AST transformer compatibility.

### Changed

- STRICT/SECURE/STANDARD security levels now throw a `SecurityError` whenever blocked properties such as `constructor` or `__proto__` are accessed; override `secureProxyConfig.throwOnBlocked` to restore silent `undefined` returns.
- Worker pool slots only set `--max-old-space-size` when a memory budget is configured and resolve the compiled worker script path when running from TS sources, keeping the adapter compatible with Node 24 and ts-jest.
- Safe runtime concatenation and template literal helpers now distinguish numeric addition from string composites, track allocations, and route reference IDs through the resolver for accurate memory accounting.

### Fixed

- Worker scripts automatically invoke the transformed `__ag_main()` entrypoint and expose both `console` and `__safe_console`, ensuring AgentScript-transformed bundles run under the worker adapter.

## [2.1.0] - 2026-01-05

### Added

- Default double VM layer with parent/inner VMs, operation validation, rate limiting, and suspicious-pattern detection (`libs/enclave-vm/src/double-vm/**/*`).
- Configurable `doubleVm` options plus exported `DoubleVmConfig`/`ParentValidationConfig` so callers can tune the parent validation stage (`libs/enclave-vm/src/types.ts`, `libs/enclave-vm/src/enclave.ts`).
- AST validation preset selection via the new `preset` option covering agentscript/strict/secure/standard/permissive modes (`libs/enclave-vm/src/enclave.ts`, `libs/enclave-vm/src/index.ts`).
- Reference helpers such as `BlockedPropertyCategory` and `REF_ID_SUFFIX` are now exported for consumers that integrate with the reference sidecar (`libs/enclave-vm/src/types.ts`, `libs/enclave-vm/src/sidecar/reference-config.ts`).

### Changed

- **Breaking:** `Enclave` now routes execution through the double VM wrapper by default and only falls back to raw adapters when `doubleVm.enabled` is set to false (`libs/enclave-vm/src/enclave.ts`).
- Custom globals injected into the VM are automatically wrapped in secure proxies to block prototype-chain attacks (`libs/enclave-vm/src/adapters/vm-adapter.ts`).
- `clearProxyCache()` now throws to make it clear the API is unsupported and unnecessary (`libs/enclave-vm/src/secure-proxy.ts`).

### Removed

- Removed the unused `allowFunctionBinding` option from `SecureProxyOptions`; function binding is always handled by the proxy rules (`libs/enclave-vm/src/secure-proxy.ts`).

### Fixed

- Pattern serialization and suspicious-pattern plumbing now reject unsafe detector bodies, handle `JSON.stringify` failures, and preserve error causes when bubbling through the parent VM (`libs/enclave-vm/src/double-vm/suspicious-patterns.ts`, `libs/enclave-vm/src/double-vm/double-vm-wrapper.ts`).

### Security

- Parent VM suspicious-pattern detectors block data exfiltration, enumeration, credential leaks, and bulk operations before tool calls reach the host (`libs/enclave-vm/src/double-vm/suspicious-patterns.ts`, `libs/enclave-vm/src/double-vm/parent-vm-bootstrap.ts`).

## [2.0.0] - 2026-01-04

### Added

- Introduced the `DoubleVmWrapper`, parent bootstrap generator, suspicious-pattern serializers, and adapter wrapper so user code now runs inside parent+inner VMs with strict tool-call validation and sanitized host proxies (`libs/enclave-vm/src/double-vm/**/*.ts`).
- Exposed the `doubleVm` configuration plus reusable `DoubleVmConfig`/`ParentValidationConfig` defaults so callers can tune the new layer (`libs/enclave-vm/src/types.ts:842-918`).

### Changed

- **Breaking:** `Enclave` always routes execution through the double VM wrapper unless you explicitly disable it, so adapter selections only apply after opting out of the new layer (`libs/enclave-vm/src/enclave.ts:259-563`).
- Tool calls now flow through the parent VM proxy that resolves reference handles, sanitizes values, and redacts stack traces before returning to the host (`libs/enclave-vm/src/double-vm/double-vm-wrapper.ts:82-224`).

### Removed

- **Breaking:** Removed the unused `allowFunctionBinding` toggle from `SecureProxyOptions`; function binding is now managed entirely inside the secure proxy (`libs/enclave-vm/src/secure-proxy.ts:254-260`).

### Security

- Built-in suspicious-pattern detectors now block common exfiltration, enumeration, and credential-leak sequences before tool calls reach the host (`libs/enclave-vm/src/double-vm/suspicious-patterns.ts:1-304`).

### Added

- **Double VM Layer**: New security layer providing defense-in-depth through nested VM isolation
  - `doubleVm` configuration option in `CreateEnclaveOptions`
  - Operation validation with whitelist/blacklist patterns
  - Rate limiting for enumeration attack prevention
  - Suspicious pattern detection (exfiltration, credential theft, bulk operations)
- **BlockedPropertyCategory**: Type export for categorized property blocking
- **REF_ID_SUFFIX**: New constant for reference ID construction (complements REF_ID_PREFIX)

### Changed

- **BREAKING**: `clearProxyCache()` now throws an error instead of being a silent no-op
  - Migration: Remove calls to this deprecated function - WeakMap/WeakSet entries are automatically garbage collected
- **BREAKING**: Removed `allowFunctionBinding` option from `SecureProxyOptions`
  - Migration: This option was never implemented - remove from any custom configurations
- Sanitization limits (`maxDepth`, `maxProperties`) now respect security level configuration instead of using hardcoded values

### Fixed

- Code injection validation added to `generatePatternDetectorsCode` to detect dangerous patterns in custom detectors
- JSON.stringify circular reference handling in BULK_OPERATION pattern detector
- Error cause preservation in tool call proxy for better debugging
- Console assignment in parent VM now uses Object.defineProperty for consistency

## [1.0.2] - 2025-12-12

### Changed

- Declared @huggingface/transformers as an optional peer dependency so it is only required when local scoring is enabled.

### Fixed

- LocalLlmScorer now imports @huggingface/transformers via a dynamic Function() call, preventing TypeScript and bundler failures when the optional dependency is absent.

### Changed

- Updated the documented cache directory default for `LocalLlmConfig` to `~/.enclave/models`

## [1.0.0] - 2025-11-30

### Added

- Initial release
- Secure AgentScript execution environment
- Sandboxed VM with controlled API exposure
- Built-in scoring system for AI-generated code
- Integration with ast-guard for code validation
- Local LLM support for offline scoring
