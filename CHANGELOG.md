# Changelog

All notable changes to the Enclave monorepo will be documented in this file.

For detailed changes to individual packages, see their respective changelogs:

- [enclave-vm](libs/enclave-vm/CHANGELOG.md)
- [ast-guard](libs/ast-guard/CHANGELOG.md)

## [Unreleased]

## [2.21.10] - 2026-12-27

All changes since 2.21.0, from the patch releases 2.21.1 to 2.21.10.

- `@enclave-vm/ast`: at the analysis level `polynomial`, `analyzeForReDoS` reports two unbounded quantifiers in a row that can match a common character (`overlapping_quantifiers`, score 60): `^Bearer\s+(.+)$` was rated safe, and a long run of tabs that fails at the end takes it quadratic time. A new third argument gives the flags the pattern runs with (`''` for none, as for a JSON Schema `pattern`), and a `RegExp` brings its own; without them a pattern is read in every way the flags can change it (without `u` and with `u`/`v`, each also as `i` would read it). With the default thresholds the STANDARD pre-scanner warns on such a literal, read with its own flags; the `catastrophic` level (STRICT, SECURE) is as it was. The check of `[..]+[..]+` that did not look at the classes is gone: `[a-z]+[0-9]+` is no longer reported (two classes above U+007F can still be, as those characters are kept in two buckets). `libs/ast/CHANGELOG.md` has the details.
- `@enclave-vm/ast`: an empty `allowedToolNames` (`StaticCallTargetRule`, the AgentScript preset) allows no tool. It used to allow every tool. Leave the option out to allow every tool.
- `@enclave-vm/ast`: with the STRICT, SECURE or STANDARD preset used alone, a key that takes many steps to follow reaches the step budget earlier and is reported as `STATIC_KEY_UNRESOLVED`: a constant table of about 3,000 entries that is read more than about a thousand times, or a key that is joined in a loop from seven or more different constants. The AgentScript preset, which `Enclave` uses by default, accepts both.
- `@enclave-vm/ast`: validating a script that reads many keys from a very large table takes longer.
- `@enclave-vm/ast`: with these presets used alone, a key that is read from what `with`, `splice`, `toSpliced`, `copyWithin`, `fill` with a start position, or `flat` on a list with an empty slot gives is computed and checked by its name, and hundreds of such calls with a position known only at run time, on a list of thousands of entries, reach the step budget. `libs/ast/CHANGELOG.md` has the details.
- `@enclave-vm/core`: new run option `replayedCalls` for a host that resumes a run by replaying its recorded tool calls. Those calls skip the rate limit and the suspicious-sequence detectors and stay in their history at their original distances, moved so that the latest one is at now, so a replay is not refused for its speed and the live calls after it are judged against what the first run did. `ENCLAVE_RUN_FEATURES` tells a host at run time that the option is there. The companion option `replayedCallsResumeAtMs` keeps the time between the last replayed call and the call the run resumes at, and `result.refusedCall` tells the host, without reading error text, that the enclave refused a tool call itself. `libs/core/CHANGELOG.md` has the details.
- `@enclave-vm/core`: a tool call that a review hook allows after the deadline is refused with `Execution aborted`, and its handler does not start.
- `@enclave-vm/core`: where a script has a `Proxy`, it is a constructor of the runtime with every setting, and until a script's first `await` host callbacks run in the async resource of the script and, with the transform on, are finished when `timeout` passes. `libs/core/CHANGELOG.md` has the details.
- `@enclave-vm/core`: how `timeout` ends a script. One that can only call tools is ended by Node's `vm`, one that can call host code by its own checks, so that host code is always finished. The built-in functions of a script check the deadline. A run of a small script takes 4 to 5 ms longer than with 2.21.9 on Node.js 22 and 26 and 8 to 11 ms longer on Node.js 24 before 24.22.0, and a tool call up to 0.4 ms longer on every version. With the preset `standard` or `permissive`, a script that can call host code finishes a slow regular expression that is running at the deadline; the worker pool ends it from outside. `libs/core/CHANGELOG.md` lists what a host may notice.
- `@enclave-vm/core`: on Node.js 24.22.0 and later, compiled code of the runtime is shared between sandboxes, as on Node.js 22 and 26. On 24.22.1 a small script takes 8 ms in the double VM (10 ms with 2.21.9) and 6 ms in the single VM (5 ms).
- `@enclave-vm/core`: the interpreter (`InterpreterAdapter`, the browser entry, `PortableEnclave`, `AgentScriptRunner`) gives a script the values, error names and messages, order of `parallel()` calls and, in an `Enclave`, the grace after the deadline that the double VM gives it. `Array.from`, `replace` and `replaceAll` take a function. `libs/core/CHANGELOG.md` lists what a host may notice.
- `@enclave-vm/core`: `dispose()` also ends runs whose script has not started (`EXECUTION_ABORTED`), and further tool calls of a running script are refused. An `Enclave` can be used again afterwards, as before.
- `@enclave-vm/core`: the members set in `doubleVm.parentValidation` apply with every sandbox, also with a `sandboxAdapter` and with `doubleVm: { enabled: false }`. Options of a wrong type are refused with an error that names the option. `libs/core/CHANGELOG.md` has the list.
- `@enclave-vm/core`: a `customAnalyzer` has 5 seconds to answer (`scoringGate.localLlm.timeoutMs`), `scoringGate.scoring` takes precedence over `scorer`, and a `Session` applies the limits it is given.
- `@enclave-vm/browser`: members of `doubleIframe.parentValidation` and `secureProxyConfig` that are `undefined` or `null` keep their defaults. The constructor refuses, by name, patterns that are not a `RegExp`, a rate that is not a finite number, thresholds and overrides that are not an integer of at least 1, and `customSerializablePatterns` entries without a `detectBody`. A custom detector that throws refuses the call, and an entry of `rapidEnumerationOverrides` applies to the operation it names.
- `@enclave-vm/core`: in the interpreter, errors a script catches or gets as data (`throwOnError: false`), members it adds to objects, rest elements, rest parameters and spread arguments, functions with the variables they hold, and calls that have not returned count toward `memoryLimit`. With the default of 1 MB a loop can make one small helper function in each of about 10,900 passes, two in about 7,200, or an object with three methods in about 5,000 (`maxIterations` allows 10,000 passes by default); an arrow function written as the callback of an array method, or called where it is written, is free. Raise `memoryLimit` for a script that needs more room. `libs/core/CHANGELOG.md` has the details.
- `@enclave-vm/core`: more of the ways a script can add to a list or a text count toward `memoryLimit`. A script that did not reach its limit before can end with `MEMORY_LIMIT_EXCEEDED`.
- `@enclave-vm/core` and `@enclave-vm/browser`: `maxConsoleOutputBytes` counts the UTF-8 bytes of the output, so output that is not ASCII reaches the limit up to three times earlier. Results of scripts and of tools carry an error as its name and message, whichever realm made it.
- `@enclave-vm/core`: `@enclave-vm/core/worker` is built like the browser entry, and its build fails on an import of a Node.js built-in.
- `@enclave-vm/broker`: a stream counts toward `maxStreamsPerSession` until its reply was sent or its connection has closed. The adapter of another framework can implement the new optional `BrokerResponse.isOpen()`; without it a stream counts until it is ended.
- `@enclave-vm/broker`: the error of a generated OpenAPI tool carries the first 4,096 characters of the upstream's answer, and the call ends once they are read; an answer that breaks off keeps the text that was read. It shows `[REDACTED]` for the credential and for the values of `loaderOptions.headers`: a value is recognised as a whole or without its scheme, and so are the user name and the password of `Basic`, cookies and the parameters of `Authorization`. The values of `Accept`, `Accept-Language`, `Content-Type` and `User-Agent`, `true`, `false` and texts of less than four characters stay readable.
- `@enclave-vm/broker`: a successful answer with a JSON content type that is not JSON fails the call with `HTTP <status>: the answer is not valid JSON`. A specification that is not JSON has a fixed error text too.
- `@enclave-vm/client`: a request that is answered with a redirect ends with `SESSION_ERROR`, also one from http to https. Set `baseUrl` to the address the server is reached at.
- `@enclave-vm/core`: in both VMs and in the worker, lists made by `toArray` of an iterator, what a script adds to or makes of a list from a tool, `Object.keys` or `globals`, and the text the HTML methods of a text (`link`, `anchor`, `big`, ...) add count toward `memoryLimit`. A copy of an array adds nothing to the limit; it counts in the second total (below). A script close to its limit can now reach it. `libs/core/CHANGELOG.md` has the details.
- `@enclave-vm/core`: with a `memoryLimit` and `validate: false`, or the preset `standard` or `permissive`, some array methods are slower in the whole thread once a script has run: see "Memory Tracking" in the configuration docs.
- `@enclave-vm/core`: both VMs decide by one rule whether a value is the script's, the runtime's or the host's. A callback on a value from `globals` gets the `thisArg` the script passed, and the handler of a tool call gets its arguments as JSON data, with either tool bridge. `libs/core/CHANGELOG.md` lists what a host may notice.
- `@enclave-vm/ast` and `@enclave-vm/core`: a script can write a `for` loop without braces as the body of an `if`, an `else` or another loop, and in a `case` of a `switch`. It is counted against `maxIterations` like any other loop.
- `@enclave-vm/core`: with a `memoryLimit`, the VM adapters check what a single step makes before it is made, and a step that is larger than the whole limit fails with `MEMORY_LIMIT_EXCEEDED`: a list spread into a call, the rest of a pattern in a declaration or an assignment statement, a list in a text given to `JSON.parse`, the items given to `Promise.all`, the pairs of `Object.entries`. With the default of 1 MB that is more than 131,072 items, or 43,690 members. A BigInt has at most 1,048,576 bits. "Memory Tracking" in the configuration docs has the list.
- `@enclave-vm/core`: with a `memoryLimit`, the VM adapters add up in a second total what a script makes along the way (copies, objects, functions, parsed JSON, the answers of built-in methods). It may reach 128 times the limit, and 4 MB at least: 128 MB with the default. Past it the run fails with `MEMORY_LIMIT_EXCEEDED`. `memoryLimit: 0` switches both totals off. A script that copies a list of more than about 5,700 items, or an object of more than about 4,000 keys, for every item it adds can reach it: use `push` or raise the limit. Both totals are estimates, not a limit for the memory of the process. `libs/core/CHANGELOG.md` lists what else a host may notice.
- `@enclave-vm/core`: a value in `globals` may have a name the runtime uses for a function of its own (`set`, `concat`, `times`), in the double VM and in a worker too. A script that declares such a function under its full name (`__safe_concat`, `__ag_tick`) fails with `SECURITY_VIOLATION`.
- `@enclave-vm/core`: with `replayedCalls`, a call the enclave refuses (for its size or its name, by the rate limit or a detector) is not recorded: it does not end the replay, and it does not count toward the rate limit or the detectors. `maxToolCalls` counts every call a script makes, refused ones included, in every runtime.
- `@enclave-vm/ast` and `@enclave-vm/core`: at the level `PERMISSIVE`, a read under a computed key the runtime refuses gives `undefined`, also when the object has a property named `undefined`, and a write under it is a `TypeError`. The helper of `guardComputedMemberKeys` goes after the directives of a program.
- `@enclave-vm/broker`: the slashes at the end of an OpenAPI `baseUrl` are removed by one helper.

## [2.21.0] - 2026-11-24

- `@enclave-vm/ast`: GHSA-jqf3-vx4j-7p22 and what is like it (ATK-PCHAIN, ATK-REFL, ATK-TSTR, ATK-VBOUND). A computed property key that is made of constants is evaluated and compared with the refused names in whatever way it is spelled, and one the validator cannot compute, or whose computed value could differ from the engine's, is refused (`STATIC_KEY_UNRESOLVED`) instead of accepted unread. The STRICT and SECURE presets refuse a listed name as the key of a destructuring pattern and look for it in the variable or parameter a key is read through; they refuse the reflection entry points and the structured stack trace API by property name, and `{ __proto__: x }`. `NoEvalRule` reads a string handed to a timer in every spelling and refuses a timer used as a value. The work done for a key is bounded, and a source too deep to walk is an issue (`SOURCE_TOO_DEEP`), not an exception. A script these presets accepted can be refused now; `libs/ast/CHANGELOG.md` says which. Scripts validated as AgentScript by `@enclave-vm/core` were stopped by the key guard at run time; they are refused by the validator now.
- `@enclave-vm/ast`: what the review of that change found. The evaluation of a key follows the engine in three more places (the arguments `Array.from` gives its mapper, the code units of a string spread into an object, `this` in a computed key of a class member); `NoEvalRule` finds a timer taken as a value through a key a `const` holds; `NoRegexMethodsRule` checks a call as every blocked method its computed name may be; `JSON.stringify` of constants is bounded by the text it would write. `libs/ast/CHANGELOG.md` has the rest.
- `@enclave-vm/ast`: the names a value may be are each listed once (a short script could keep `ResourceExhaustionRule` busy for the better part of a minute); a custom rule that runs out of stack on a source that is not nested deeply throws, instead of being reported as `SOURCE_TOO_DEEP`; a template literal without a substitution is read as it is written, like a string literal.
- `@enclave-vm/ast`: a key that costs too much to follow is refused instead of being left to run time; a `var` named like a parameter, a `var` in a catch block and a rest parameter are followed to their values; a key inside `with` that names a variable is not computed; converting a long text to a number and copying argument lists and joined lists are counted. Four checks refuse less: a replacement that matches nothing, a sealed list changed in place, a function returned by a method named like one that gives a list (`NoEvalRule`), and data read through a written-out member or from a host object (`NoRegexMethodsRule`).
- `@enclave-vm/ast`: what the review of the cherry-pick to `main` found. A parameter and a body `var` of its name are two variables where the parameter list has an expression in it; comparing texts for equality is counted; `NoEvalRule` refuses fewer arguments a timer cannot get as code, and an unreadable computed callee only where the call may get code. Tooling: the stack cherry-pick workflow does not stall a manual run; the run a top PR's merge starts does not publish a stack whose PRs are not all merged (a manual run may, and its PR lists what it left out); it continues from a published branch, with the default branch merged in, instead of deleting it; and it runs its scripts from the revision under review.
- `@enclave-vm/ast`: a variable read again while it is computed keeps what it is known to hold, so a cycle between variables no longer hides the names it builds (STRICT, SECURE, and the rules that follow variables).

## [2.20.0] - 2026-11-21

A follow-up to 2.19.0: two more layers behind the validator, and the dependency and code-scanning alerts of the repository. `libs/core/CHANGELOG.md` has the changes a host of `@enclave-vm/core` will notice.

- `@enclave-vm/browser`: a script validated as AgentScript runs in a realm that cannot run a regular expression (ATK-RXRT in `SECURITY-TESTS.md`). The matcher methods of `RegExp.prototype` throw `TypeError: Regular expressions are not available in this sandbox`, the prototype is frozen, and the names `RegExp` and `URLPattern` are not in the realm. This is what `@enclave-vm/core` does with the realm allowlist; until now the browser had the validator only. With another preset, or with `validate: false`, the realm is as before.
- `@enclave-vm/core`, interpreter adapter: `maxCallDepth` is counted along each chain of calls, and the new `maxPendingCalls` bounds the calls an execution has in progress.
- `@enclave-vm/broker` depends on `minimatch` 11 (`^11.0.1`, was `^10.2.5`) for the glob patterns of its event filter. `minimatch` 11.0.4 and later need Node.js 20 or 22+; its changelog lists the matching edge cases that changed. The glob patterns of the event filter have a test now.
- Tooling: the root `resolutions` move `glob` to 14 (Jest) and the `minimatch` of `@typescript-eslint/typescript-estree` to 11. Nx pins `minimatch` 10.2.5 and uses an API that 11 removed, so that copy stays until Nx moves.

### Security

- `@enclave-vm/broker`: `cancelOnFirstError` also stops later tools when the core bridge refuses a successful handler result. `maxToolResultBytes` measures the sanitized Map or Set copy, so a collection whose raw JSON is small cannot bypass the result limit.
- `@enclave-vm/client`: a deferred stop after a cancelled creation does not delete a newer session with the same ID. `@enclave-vm/react` keeps the current render's configuration in context when an equal new object reuses its client.
- `@enclave-vm/broker`: the kept history and a tool-call event are measured in UTF-8 bytes, as `history.maxBytes` states it; nothing is appended after a session's `final` event; and `sessionTtlMs` (for an HTTP session, its request's `maxExecutionMs`) cancels a session that is still running when it is reached, where it used to wait for the next cleanup (ATK-BRK-16, ATK-BRK-112, ATK-BRK-113, ATK-BRK-115).
- `@enclave-vm/client`: a stop that gets 404 while the request creating the session has not settled is not taken for a confirmation: `onError` gets `CANCEL_FAILED`, and the stop is sent again once the creation request settles (ATK-CLIENT-18).
- `@enclave-vm/react`: the provider compares its configuration with a copy of what it held when the client was built, so a configuration changed in place gets a new client (ATK-REACT-03).
- `@enclave-vm/runtime`: a WebSocket connect in progress fails when the channel is closed or the socket closes before it opened, instead of staying pending (ATK-RUNTIME-12).
- `@enclave-vm/react`: the state of `useEnclaveSession` belongs to the latest `execute` of the current client. When the provider's client changes, the state is reset and a run of the previous client no longer writes to it or calls the hook's callbacks; a run that finishes after a later one started leaves the later run's state and its cancellation alone, so `cancel()` still reaches it. Each `execute` still resolves with its own result (ATK-REACT-01, ATK-REACT-02).
- `@enclave-vm/broker`: a tool result larger than the sandbox's `toolBridge.maxPayloadBytes` is a failed call in the session itself (`TOOL_BRIDGE_RESPONSE_TOO_LARGE`), so `cancelOnFirstError` stops the session at it. The bridge refused it after the session had counted the call as a success, and a later tool could still run (ATK-BRK-114).
- `@enclave-vm/broker`: the periodic poll of an OpenAPI specification sends the source's `headers` to the specification's origin only; a redirect to another origin is followed without them, as for the first load (ATK-BRK-110).
- `@enclave-vm/broker`: the message and code of an exception a tool handler throws reach the script, and the final event when the script does not catch it, with the value of each secret that handler was given replaced by `[REDACTED]` (ATK-BRK-109). Only the value as it is is recognised, not an encoded or partial form: a handler should still not put a secret into an error.

### After 2.19.1: a review of every package

Draft for the maintainer. A security review of 2.19.1 across all nine packages, with a fix and a test for what it found. The invariants are listed by category in `SECURITY-TESTS.md`, which also lists what is still open; `libs/core/CHANGELOG.md` and `libs/ast/CHANGELOG.md` have the changes a host of those packages will notice. The packages without a changelog of their own:

- `@enclave-vm/broker`
  - The limits the embedder gives the broker bound every session, however it is created. The body of `POST /sessions` is validated as a whole; a request may lower `maxToolCalls` and `maxExecutionMs` and cannot raise them; a limit that is not a number is refused when the broker or a session is created; `limits.maxToolResultBytes` and `ToolConfig.timeout` are enforced.
  - A session id names one session (`409 SESSION_EXISTS` for an id in use), is `s_` followed by 1 to 128 characters of `[A-Za-z0-9._:~-]`, and `maxSessions` holds (`503 MAX_SESSIONS_REACHED`).
  - New optional `identify(request)` hook of the session routes: with it a session belongs to the caller that created it, another caller gets the answer of an id that does not exist, and a request without an identity is answered with 401. Without the hook the routes do not tell callers apart, as before. The package does not authenticate; the README says so.
  - `POST /sessions/:sessionId/cancel`, the URL a session announces, ends the session like `DELETE`. A session ends when the caller that holds its stream goes away.
  - Event filters: an evaluation is bounded in time (`regexTimeoutMs` is enforced; new `budgetMs`), a filter in a request is validated against a schema with bounds (`400 INVALID_FILTER`), an event a filter could not evaluate is not sent, and the text of a pattern is not logged.
  - What a session keeps for a replay is bounded (`history: { maxEvents, maxBytes }`, 10,000 events and 4 MB by default; `410 EVENTS_GONE` for a replay below what is kept), as are the streams of a session (`maxStreamsPerSession`, 8; `429 TOO_MANY_STREAMS`) and what a slow reader may leave unread (`maxBufferedBytes`, 8 MB).
  - OpenAPI tools: a path parameter fills its own segment (`INVALID_PATH_PARAMETER` otherwise); the upstream credential and pinned headers go to the upstream's origin only, also across redirects; responses and specifications are bounded in size and time (`maxResponseBytes`, `maxSpecBytes`, `specTimeoutMs`); a source that fails while polling does not end the process and never leaves the registry half changed.
  - Error answers hold a code and a fixed text. `createExpressRouter` is deprecated (it never registered a route): use `registerExpressRoutes`.
  - A cross-origin page may send `Authorization`: the preflight answer lists it next to `Content-Type`, `Accept` and `Last-Event-ID` (a browser client that sent a credential through the client's `headers` option was refused by the browser before). New option `allowedHeaders` of the session routes for further request headers.
- `@enclave-vm/client`
  - The constructor throws a `TypeError` for an option it does not implement (`encryption`, `auth`, `serverUrl`, `reconnect`, any unknown key) and for a value it cannot use.
  - `timeout` is enforced (60 s by default) for every request and for silence on a stream; a stream that ends without `final` is a lost connection.
  - `cancel()`, `cancelSession()` and an aborted `signal` end the session on the server (`DELETE /sessions/:id`); a stop the server did not confirm calls `onError('CANCEL_FAILED', …)`.
  - A reconnect continues after the last delivered event (`fromSeq`): each event is delivered once, nothing after `final`, one stream per session. New option `maxEventLength` (8 MiB).
  - A session id must start with `s_` and is encoded in every path. An encrypted event ends the session with `PARSE_ERROR`: the client does not implement encryption.
- `@enclave-vm/stream`
  - The NDJSON parsers have `maxLineLength` (8 MiB by default) and cost time in proportion to the length of a line, not to the number of chunks it arrives in.
  - An encrypted envelope authenticates its header (protocol version, session id, sequence number, key id): read one with the new `openEncryptedEnvelope` / `openEnvelope`. `decryptJson(payload)` no longer opens an envelope made by `createEncryptedEnvelope` / `createEnvelope`, so peers on mixed versions fail closed. Events of any size can be encrypted; `generateKeyPair` gives a private key that cannot be exported; a nonce counter beyond 32 bits and handshake parameters that are not implemented are refused. The key exchange is not authenticated, and no client or broker of this repository uses these primitives; the README says so.
- `@enclave-vm/react`: `EnclaveProvider` builds a new client when the values of its configuration change, so requests never go to a server or with credentials the current configuration does not name.
- `@enclave-vm/runtime`: the package does not execute scripts yet and now says so: `execute` rejects with `RuntimeNotImplementedError`, the channel gets a `final` event with `NOT_IMPLEMENTED`, no session is left behind, and the CLI exits with 1. `maxSessions` must be a positive integer, the default `host` is `127.0.0.1`, and a disconnected `WebSocketChannel` keeps at most 1,000 events.
- `@enclave-vm/browser`
  - Numeric limits must be finite numbers of 0 or more (`timeout` and `parentTimeoutBuffer` at most 2,147,483,647); `Infinity`, `NaN`, text and negative numbers throw a `TypeError` at construction. For "no limit" use `Number.MAX_SAFE_INTEGER`.
  - A custom global or tool namespace is the host's value under any name, also one that means something in the frame (`location`, `top`, `window`, …); names of the runtime (`__safe_*`, `__ag_*`, `__iter_*`, `__maxIterations`) throw a `TypeError`.
  - The frame documents run the two scripts this package wrote and no other, and open no connection, also with the validator off; with `validate: false` the document of the inner frame cannot be changed.
  - `doubleIframe.parentValidation.suspiciousPatterns` now take effect, evaluated on the host; an entry without `detect` throws. The built-in detectors cost time in proportion to the arguments.
  - The cumulative memory accounting cannot be switched off, and `padStart` / `padEnd` count toward `memoryLimit`.
  - The pre-scanner follows the AST preset, as in `@enclave-vm/core`: `BrowserEnclave` runs it on the script as it was written, with the pre-scanner preset named like `preset` (`agentscript` by default: 100 KB, 1,000 lines of at most 2,000 characters, no regular-expression literal, no bidirectional or invisible control character) and no longer with `standard`. New option `preScan: { preset?, config? }`; `preScan: { preset: 'standard' }` is the behaviour before.
  - The host prints and hands to tools only plain data it copied and measured. A script's own mistake in a tool call (a name over 256 characters, arguments nested over 100 levels) is an ordinary error, not a `PROTOCOL_VIOLATION`. New error code `SANDBOX_SETUP_FAILED`.
- Repository: `yarn test:security`, its CI job and `npx nx test <library>` cover the security specs of `broker`, `client`, `stream`, `react` and `runtime`.

## [2.19.0] - 2026-11-12

Draft for the maintainer. A security release of `@enclave-vm/core`, `@enclave-vm/ast` and `@enclave-vm/browser`: the sandbox boundary, the limits and the host process, each change with the test that pins it. See `SECURITY-TESTS.md` for the catalog and `libs/core/CHANGELOG.md` for the list of behaviour changes a host will notice.

### Repository

- The security tests moved out of this repository. Every suite that holds an attempt (the `ATK-*` suites and the other escape, bypass and exhaustion suites of `libs/ast`, `libs/core` and `libs/browser`), the per-test index and the attack write-ups of `libs/ast/docs` now live in a private repository, mounted here as the git submodule `security-tests`. `SECURITY-TESTS.md` keeps the public catalog of categories and invariants.
- With the submodule checked out, `yarn test`, `npx nx test <library>` and `npx nx test-e2e browser` run the public and the private suites; without it they run the public ones. `yarn test:security` runs the private ones alone.
- CI has a job "Security tests" that fetches the submodule with a read-only token and prints counts only, because its log is public.
- `npx nx test core` builds `core` first: its worker tests and the test of the worker entry point read the built package.
- `@enclave-vm/browser` has no changelog of its own: the host page no longer trusts its sandbox iframes (ATK-IFRAME in `SECURITY-TESTS.md`; see "Security Architecture" in the documentation of the package).
- `@enclave-vm/browser`: the host page refuses a tool call whose arguments hold more than 1,000,000 array items and object keys, and does not relay a console line whose size it cannot measure. A custom global that changes between a string and another kind of value after the enclave was created fails the run (`GLOBALS_CHANGED`): scripts are validated against what each global was then.

## 2026-01-09

Security-focused updates to enclave-vm plus a new AST Guard option for controlled Array.fill usage.

| Package    | Version | Highlights                                                                                    |
| ---------- | ------- | --------------------------------------------------------------------------------------------- |
| enclave-vm | 2.7.0   | Adds the JSON tool bridge, serialized size enforcement, and multiple security hardenings.     |
| ast-guard  | 2.4.0   | Adds the allowDynamicArrayFill option to the resource exhaustion rule and AgentScript preset. |

## 2026-01-08

Security-hardening release with stricter enclave VM sandboxing and new AST guards against JSON callback walkers.

| Package    | Version | Highlights                                                                                                                                      |
| ---------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| enclave-vm | 2.6.0   | Introduced stack-trace sanitization controls, policy-violation reporting, and safer error/memory handling across single and double VM adapters. |
| ast-guard  | 2.3.0   | Added the JSON callback guard and expanded resource-exhaustion detection in the AgentScript preset.                                             |

## 2026-01-07

Security-focused release aligning enclave sandbox globals with AST guard while hardening regex analysis and namespace sanitization.

| Package    | Version | Highlights                                                                                     |
| ---------- | ------- | ---------------------------------------------------------------------------------------------- |
| enclave-vm | 2.5.0   | Sandbox now enforces security-level-specific globals and the double-VM bootstrap was hardened. |
| ast-guard  | 2.2.0   | Introduced security-level-aware AgentScript globals plus safer regex pre-scanning.             |

## 2026-01-06

Sandbox security was hardened in enclave-vm and ast-guard now blocks resource-exhaustion patterns by default.

| Package    | Version | Highlights                                                                                      |
| ---------- | ------- | ----------------------------------------------------------------------------------------------- |
| enclave-vm | 2.4.0   | Blocks Function/eval/Object.\* attacks and adds pre-allocation memory guards for all sandboxes. |
| ast-guard  | 2.1.0   | Ships the new ResourceExhaustionRule and enables it in the AgentScript preset.                  |

## 2026-01-06

Enhanced enclave-vm loop safety and scoring extensibility while ast-guard introduces guarded loop support requiring the new \_\_maxIterations runtime hook.

| Package    | Version | Highlights                                                                                                                                             |
| ---------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| enclave-vm | 2.3.0   | Adds configurable rapid-enumeration thresholds, exposes the loop-iteration runtime hook, and allows custom analyzers in the local LLM scorer.          |
| ast-guard  | 2.0.0   | Transforms loops with iteration counters, requires runtimes to provide `__maxIterations`, and adds an InfiniteLoopRule for obvious endless constructs. |

## 2025-12-12

Transformer-dependent features now load Hugging Face models lazily with optional peer dependency.

| Package    | Version | Highlights                                                       |
| ---------- | ------- | ---------------------------------------------------------------- |
| enclave-vm | 1.0.2   | LocalLlmScorer lazy-loads transformers, optional peer dependency |

## 2025-12-11

Hardened ast-guard AgentScript preset with additional browser primitive blocks.

| Package   | Version | Highlights                                                      |
| --------- | ------- | --------------------------------------------------------------- |
| ast-guard | 1.1.0   | Blocks structuredClone/messaging APIs, queueMicrotask, import() |

## 2025-11-30

Initial release of the Enclave monorepo.

| Package    | Version | Highlights                                         |
| ---------- | ------- | -------------------------------------------------- |
| ast-guard  | 1.0.0   | AST-based JavaScript validator with CVE protection |
| enclave-vm | 1.0.0   | Secure AgentScript execution environment           |
