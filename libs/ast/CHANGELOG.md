# Changelog

All notable changes to `ast-guard` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.21.10] - 2026-12-27

All changes since 2.21.0, from the patch releases 2.21.1 to 2.21.10.

### Added

- **`transformLargeResults(ast)`** hands the operations that can make far more than they are given to the runtime: the lists spread into a call, the source of a rest element in a declaration or an assignment statement, and `*`, `**`, `<<`, `>>` where both operands can be a BigInt. `@enclave-vm/core` uses it when `memoryLimit` is set.

### Fixed

- **`analyzeForReDoS` finds adjacent quantifiers that can match the same character** (`overlapping_quantifiers`, at the level `polynomial`). `^Bearer\s+(.+)$` scored 0, yet `\s+` and `.+` both take a tab: a long run of tabs that fails at the end is split between them in every possible way, and the match takes quadratic time (15.6 s at 200,000 tabs). A pattern is reported where two unbounded quantifiers (`+`, `*`, `{n,}`, lazy or not) follow each other with only optional items between them, or required items that both can match, and their character sets share a character: `\s*.*`, `[^<(]+?\s*`, `(a|b)+.+`, `\w+_\w+`. `\s+\S+`, `[ \t]+(\S.*)`, `\d+-\d+` and `[a-z]+[0-9]+` pass. The character sets are worked out from the pattern (literals, `.`, `\s` `\d` `\w` and their negations, classes with ranges and negation, groups and alternatives). The analysis reads the whole pattern in linear time (a 100,000-character pattern in a few milliseconds), and adds no dependency to `@enclave-vm/ast/redos`.
- **`analyzeForReDoS(pattern, level, flags?)` takes the flags the pattern runs with**, and accepts a `RegExp`, whose own `flags` it uses unless others are given. With the flags, the pattern is read as they define it: `i` folds case (with `u` or `v`, `s` and `k` also match U+017F and U+212A), `.` matches a line terminator only with `s`, `\u{...}` and `\p{...}` are escapes only with `u` or `v` (a Unicode property may match anything), a surrogate pair is one character with `u`, and a `v` class with set operations or a nested class may match anything. `''` means no flags, as for a JSON Schema `pattern`. Without flags, for a string, the pattern is read in every way the flags can change it: without `u` (where `\141` is `a`) and with `u`/`v` (where `\u{...}` and `\p{...}` are escapes), each also as `i` would read it, and each reading whole, so that a range reads the same way at both ends. A caller that passes none gets the cautious answer: `^[A-Z]+[a-z]+$` is reported without flags or with `'i'`, and not with `''`. The pre-scanner and `NoRegexLiteralRule` pass each literal's own flags (and a `RegExp` constructor's, where they are a string literal), and `NoRegexMethodsRule` passes `''`, the flags a string pattern is compiled with.
- **Without `u`, a legacy octal escape is one character**: `[\141]` is `a`, `\01` is U+0001 (up to three digits, at most 0o377); `\8` and `\9` are the digits. With `i` and `u`, U+017F and U+212A are kept apart from the other characters above U+007F, so `[^a-z]+[a-z]+` is not reported with `iu`.
- **The score is 60**: a warning, not a refusal, with the default thresholds (`WARN` 50, `BLOCK` 80). The STANDARD pre-scanner and `NoRegexLiteralRule` with `analysisLevel: 'polynomial'` warn on such a literal (`PRESCANNER_REDOS`, `REGEX_REDOS_SUSPICIOUS`) and let the script through; `NoRegexMethodsRule` refuses a string pattern from its `blockThreshold` (80) only, so it lets one through as before. A rule given a lower `blockThreshold` (60 or less) refuses it (`REGEX_REDOS_VULNERABLE`). A pattern that matches a stronger type keeps that type's name (`.*a.*` stays `multiple_greedy`). At the level `catastrophic` (STRICT, SECURE, and AgentScript, which refuses regex literals) nothing changes.
- **`overlapping_classes` is no longer reported.** It matched the text `[..]+[..]+` without looking at the classes, so `[a-z]+[0-9]+` scored 50 (`vulnerable: true`); a pair of classes that share a character is now `overlapping_quantifiers`, and a pair of ASCII classes that does not is not reported. Above U+007F the sets are two buckets (white space, and the rest), so two classes of different characters there can still be reported (`[\u00a0]+[\u1680]+`). `REDOS_PATTERNS.OVERLAPPING_CLASSES` stays exported, deprecated.

- **`guardComputedMemberKeys` with `throwOnBlocked: false`.** A read under a refused key gives `undefined`; it used to give the object's own property named `undefined`, if there was one. A write under it is a `TypeError` and changes nothing; it used to set that property.
- **`guardComputedMemberKeys` keeps the directives of a program first.** The helper goes after them, so a program that begins with `'use strict'` stays strict.

### Changed

- **An empty `allowedToolNames`** (`StaticCallTargetRule`, the AgentScript preset) allows no tool. It used to allow every tool. Leave the option out to allow every tool.
- **The step budget of a computed key counts the elements that are read.** With the STRICT, SECURE or STANDARD preset used alone, a key that takes many steps to follow reaches the budget earlier and is reported as `STATIC_KEY_UNRESOLVED`: a constant table of about 3,000 entries that is read more than about a thousand times, or a key that is joined in a loop from seven or more different constants. The AgentScript preset, which `Enclave` uses by default, accepts both.
- **Computed keys and the methods that change a list.** With the STRICT, SECURE or STANDARD preset used alone, a key that is read from what `with`, `splice`, `toSpliced`, `copyWithin` or `fill` with a start position gives for a list of constants, or `flat` for one with an empty slot, is computed and checked by its name, like one read from what `slice` or `concat` gives. That holds for `slice` and `at` too where a position is not written as a number (`'1'`, `null`), and for lists with an empty slot. Of a list that is too long to be computed, every element counts as a possible key after these methods too, and after a callback whose parameters are patterns or a built-in function such as `Object.assign` or `structuredClone`. Hundreds of calls of `splice`, `with`, `toSpliced` or `copyWithin` on a list of thousands of entries, at a position known only at run time, reach the step budget (`STATIC_KEY_UNRESOLVED`), as with `slice`; before, these four did not count toward it.
- **`guardComputedMemberKeys`**: the injected helper hands a number on as it is, without making a text of it, unless one of `blockedKeys` is the text of a number. The value read is the same.
- **`+=` that is rewritten to a function** (`transformConcatenation`, `guardComputedMemberKeys`): the object and the key of its target are evaluated once, and the key is guarded once, for its read and its write.
- **Validating a script that reads many keys from a very large table takes longer.** Measured with a table of 60,000 words, a script of 500 KB: 0.2 s of CPU time where the keys are read from the table or a copy, as before, and up to 3 s instead of 0.2 s where they are read from texts and objects that are made of it. The time grows with the script, and the pre-scanner's limit on its size (100 KB with the AgentScript preset) comes first.
- **A counted loop needs no braces around it.** `transformAgentScript` accepts a `for`, `while` or `do...while` loop that is the whole body of an `if`, an `else` or another loop, one in a `case` of a `switch`, and one with a label. Its counter is declared right before it, in a block of its own where it needs one.

## [2.21.0] - 2026-11-24

### Security

GHSA-jqf3-vx4j-7p22 and what is like it. The report named two spellings of a computed key the validator did not read, and 2.20.0 closed those two. The class behind them is closed here; the invariants are ATK-PCHAIN, ATK-REFL, ATK-TSTR and ATK-VBOUND in `SECURITY-TESTS.md`.

- **A computed key is evaluated, not matched against spellings.** A key that is made of constants (literals, operators, the built-in functions of the language applied to constants, a function written in place and called there) has one fixed value, and that value is compared with the refused names: `'con' + 'structor'`, `['con', 'structor'].join('', 0)`, `'con'.concat('structor')`, `'CONSTRUCTOR'.toLowerCase()`, `[] + 'constructor'`, `(() => 'constructor')()` and the like are the name. This holds for every rule that reads a key (`DisallowedIdentifierRule`, `NoGlobalAccessRule`, `ResourceExhaustionRule`, `NoRegexMethodsRule`, `ReservedPrefixRule`) and so for every preset.
- **A key made of constants that the validator cannot compute is refused**, with the new issue code `STATIC_KEY_UNRESOLVED`, instead of being accepted unread. That includes every key whose computed value could differ from the one the engine computes: a key in which anything assigns or is not evaluated, a key that depends on the engine or the realm (`typeof Math`, whether a newer method exists), a key that goes through a built-in in a script that can change one (it assigns to a built-in, or hands one on and writes to an object that may be it), and a key that reaches a limit of the evaluation. A key that depends on a run-time value is still not the validator's to decide (`guardComputedMemberKeys`).
- **STRICT and SECURE refuse a listed name as the key of a destructuring pattern** (`const { constructor: c } = obj`, a parameter, an assignment, a catch clause), which reads the same property a member does, and **look for it in the variable or the parameter a key is read through**: a `const` that holds a constant is that constant; for any other variable the constants the script can be seen giving it are compared with the refused names (an assignment, a pattern, a loop, a call that can be seen, a value stored into the list it holds).
- **STRICT and SECURE refuse the reflection entry points by property name**, as the AgentScript preset does (`AGENTSCRIPT_DISALLOWED_PROPERTIES`: the legacy accessor methods and the prototype and descriptor functions of `Object`), on any object, and the `{ __proto__: x }` key of an object literal. SECURE leaves `Object` usable, so `Object.getPrototypeOf(...)` and `Object.getOwnPropertyDescriptor(...)` reached a constructor without a computed key. They also refuse the structured stack trace API of the engine (`prepareStackTrace`, `getThis`, `getFunction`), and SECURE refuses `caller` as STRICT does: SECURE leaves `Error` usable, and a call site, or the caller of a function the host calls, is a live object of a frame that is not the script's.
- **`NoEvalRule` reads the first argument of `setTimeout` / `setInterval` in every spelling**: a template literal, pieces that are joined, a string held in a variable and a list that is spread are refused like a string literal, and so is a timer called as a member (`window.setTimeout(...)`), with `new` or as a template tag. A first argument that can never be a function whatever it holds (a template, a list, an object, `value.toString()`) is refused as well. **A timer used as a value is refused** (stored under another name, passed to a function, called through `.call`, `.apply` or `.bind`), and so are `eval` and `Function` used as a value and `Function(code)` without `new`: what they are then called with is out of the rule's sight.
- **A refused identifier is refused where it is only assigned** (`Function ||= 0`, `[Function] = [1]`), and a computed `__proto__` key of an object literal (`{ ['__proto__']: x }`) is refused like the plain one: copied onto another object, it sets that object's prototype.
- **The work the validator does for a key is bounded**, per key and for a whole script, in steps, depth, alternatives and size, and a bound that is reached refuses the key. A source nested deeper than a rule can walk is refused with the new issue code `SOURCE_TOO_DEEP`; `validate()` used to throw a `RangeError` for it. `JSON.stringify` of constants is bounded by the text it would write, not by how many values it holds. The size a spread may build holds for every list the spread may be, and a spread is checked and paid for before it is copied into those lists. A key that is refused for its cost is charged to the script for what one key may spend, so the keys after it are still read.
- **The evaluation follows the engine where the review of this change found it did not**: the function given to `Array.from` is called with the value and the index only, an object spread of a string copies its code units (not its characters), and `this` in a computed key of a class member is the `this` around the class, so a write through it is not taken for a write to an object of the class. A copy onto a frozen object and a method that changes a frozen list are not computed as writes that succeed, through whichever name the object is reached.
- **`NoEvalRule` finds a timer that is taken as a value through a key a `const` holds** (`timers[name].call(...)`, `const { [name]: later } = timers`), as it found one that is called. A timer taken out under its own name (`const { [name]: setTimeout } = timers`) is accepted like `const { setTimeout } = timers`: it is called by that name, and that call is checked.
- **`NoRegexMethodsRule` checks a call as every blocked method its computed name may be** (`value[flag ? 'replace' : 'exec'](...)`), and no longer only as the first of them. A call that is refused is reported once.
- **The names a value may be are each listed once.** `ResourceExhaustionRule` compared every name a variable's value could be with all the names before it, so a short script whose key could be one of tens of thousands of names kept the host busy for the better part of a minute. The cost now grows with the number of names, which is bounded.
- **A key that costs too much to follow is refused, not left to run time.** Where the variables are followed (STRICT, SECURE, `DisallowedIdentifierRule` with `resolveVariableKeys`), a key whose evaluation reached a limit was read again as it is written, and there a variable is a run-time value: the key was accepted. A key the validator could not follow to its end is now `STATIC_KEY_UNRESOLVED`, and so is a key one of whose constants (stored into a list or an object, added to a variable, assigned to a name that is not declared) reached a limit.
- **More of what a variable can hold is found.** A `var` in a function body that is named like a parameter is that parameter, and holds what the calls that can be seen give it. A `var` in a catch block that is named like the catch parameter gives its value to the catch parameter. A rest parameter is the list of the arguments of each call that can be seen, from where it stands on.
- **Inside `with`, a name is not read as the variable of that name**: the object of `with` may have a property of that name. A key there that names a variable is not computed. (`NoEvalRule` refuses `with` in every preset; this is for a validator built from the key-reading rules alone.)
- **What the validator does for a long text is counted.** A literal is as long as it is written, and converting it to a number (`Number`, `+`, `parseInt`, arithmetic) or comparing it with another long text reads all of it each time; a short script could keep the host busy for seconds. The arguments of a call are charged for the whole list each choice copies, and the lists `concat` joins are measured and paid for before they are copied.
- **A parameter and a `var` of the body under its name are two variables where the parameter list has an expression in it** (a default value, a computed key), as the language has them: the body's variable starts with the parameter's value, and a function written among the parameters reads the parameter. Both are followed to the names they may hold, the body's variable to everything the parameter holds by then, what the parameter list assigns to it included.
- **What the validator does for two texts that are compared for equality is counted** as well, and the text a replacement searches is paid for before it is searched.
- **A variable read again while it is computed keeps what it is known to hold.** Where variables are followed, a cycle between them (`let k = 'a'; let j = k; k = j + 'b'`, through a list, an object or a function too) was cut with "a run-time value" alone, and what was computed from it was kept as complete: the names the cycle builds were not found, and the key was accepted. The variable now gives what it holds so far, is computed again until nothing more is found, and what rests on a variable still being computed, or on what is kept for it while it is built, is not kept. A function given as the default of a parameter is followed to the calls of that parameter.

### Changed

- **`DisallowedIdentifierRule` options `resolveVariableKeys` and `checkDestructuringKeys`**, both on by default, and `disallowedObjectKeys`. A validator built from the rule itself, and the STANDARD preset, therefore refuse a listed name held in a variable and as the key of a destructuring pattern. The AgentScript preset turns the first two off and behaves as before for them: `@enclave-vm/core` checks a key held in a variable at run time, with the answer the security level gives, and `NoComputedDestructuringRule` decides the keys a pattern may read.
- **A script that the STRICT, SECURE or STANDARD preset accepted can be refused now**: one that reads a property named like a refused identifier through a variable, a parameter or a destructuring pattern (`const { process: p } = config`), that reads `getPrototypeOf`, `defineProperty`, another reflection name, `prepareStackTrace`, `getThis`, `getFunction` or (SECURE) `caller` as a property of any object, that writes `{ __proto__: x }`, or that computes a key from constants in a way the validator does not evaluate (`STATIC_KEY_UNRESOLVED`; `docs/enclave/troubleshooting/common-errors.mdx` lists the cases). Under AgentScript only the last can happen.
- **Every preset refuses a timer that is not called where it is named** (`const later = setTimeout`, `promisify(setTimeout)`, `setTimeout.bind(null, fn)`), and a timer whose first argument can never be a function (`setTimeout(name.toString(), 0)`), with `NO_EVAL`. Call `setTimeout` / `setInterval` directly, with a function.
- **A key that several rules cannot read is reported once, at the highest of their severities.** A rule turned down to a warning no longer makes the refusal of another rule a warning: the issue the first rule made is raised, not doubled. A key that is too large to build is `STATIC_KEY_TOO_LONG` whether a rule asked for its value or for its name first; a key that is too large as it is written and not where a variable decides the branch is read through the variable.
- **`NoRegexMethodsRule` reads the key of a member only where the member can be `receiver.method.call`**: on its own it no longer refuses an ordinary `rows[key]` with `STATIC_KEY_UNRESOLVED`.
- **`ResourceExhaustionRule` follows a key held in a variable by the variable, not by the spelling of its name**: the default of a parameter no longer marks another variable of the same name (`CONSTRUCTOR_ACCESS`).
- **`ResourceExhaustionRule` taints the catch parameter where a `var` in its catch block assigns it**, and the variable of the function where another `var` of the name does.
- **`DisallowedIdentifierRule` reports `__proto__` as an object key once** where both `blockProtoInObjectLiterals` and `disallowedObjectKeys` refuse it.
- **A rule does not change `ValidationContext.ast`.** This is now stated: the rules of a validation share the tree and what is worked out about it.
- **A rule that runs out of stack by itself is thrown.** `SOURCE_TOO_DEEP` is the answer where the source nests deeply (more than 256 levels). On a source that does not, the stack error is the rule's own, and `validate()` throws it, as it did before `SOURCE_TOO_DEEP` existed.
- **A template literal without a substitution is read as it is written**, like a string literal, however long it is. `STATIC_KEY_TOO_LONG` is for what an expression builds.
- **A script whose keys cost more to follow than the validator spends is refused by STRICT, SECURE and STANDARD**, where it was accepted without the keys being checked: for example a key built in nested loops over a large table the script holds, or hundreds of keys read through one variable with hundreds of values. 13 of the 1,571 scripts of the corpus the change was checked against are refused for this, none of them by AgentScript, which leaves a key held in a variable to the run-time guard.
- **A replacement where the pattern is not found is not refused as too large**: the size check counts the places the pattern is found, not one for every character.
- **A sealed list can still be reversed, sorted, filled or copied within in place** (`Object.seal`, `Object.preventExtensions`): those write the elements it has, and give the list back still sealed. A frozen list still cannot.
- **`NoEvalRule` no longer takes a computed function for a text by the name of the method that returned it** (`{ map: () => callback }.map()`), and **a list that is spread and written out with an element gives the timer its first argument**, so what follows it is not checked as the callback.
- **`NoRegexMethodsRule` reads the key of `a.b[key]` only where `a.b` may be a blocked method** (`rows[0][key]` is data), and with `requireDirectCall` it leaves what is read from a host object (`hostObjectNames`) alone before it reads the key.
- **`NoEvalRule` refuses less of what a timer cannot get as code**: a branch of a condition, or a side of `&&` / `||` / `??`, that is never what the argument is (`true ? fn : ''`, `[] && fn`); a function a computed call gives, also inside a sequence or a condition; a function a nested spread gives (`...[...[fn]]`); `eval` and `Function` where they are functions of the script (not where a `var` at the top of a script declares them: that leaves the global as it was, and it stays refused, called or as a value; a `var` at the top of a module is the module's). An empty slot of a spread list (`...[,]`) is read as what the list's prototype holds there. A computed key the rule cannot read is refused (`STATIC_KEY_UNRESOLVED`) only where the call may get code: `obj[key]()` with no string is not.
- **A method every engine has (of a text, a number or a list, ES2019 and before) does not stop an optional call** (`'a'.toUpperCase?.() ?? x` is not also `x`), and `isNaN` / `isFinite` of a BigInt is not computed, since it throws.

## [2.20.0] - 2026-11-21

### Changed

- **Computed property keys:** STRICT, SECURE and AgentScript reject `constructor` when a key is assembled from constant concatenation, a constant template substitution or a literal array join.
- **Regex string patterns:** `NoRegexMethodsRule` skips declared host object methods and refuses string patterns longer than the 500 characters its analyzer can inspect.
- **Pre-scanner code walk:** line comments and line numbers handle CR, CRLF and JavaScript line separators; regex pattern text inside template interpolations is not counted as source-code operators.
- **The pre-scanner's string, nesting and operator limits apply inside template interpolations** (`${...}`): a string, a bracket or a run of operators written there is measured like any other. The three checks share one walk of the source.
- **`NoRegexMethodsRule` option `analyzeStringPatterns`**: the string `match`, `matchAll` or `search` compiles into a pattern is analyzed for ReDoS like a regex literal. The STRICT and SECURE presets use it.
- **`RequiredFunctionCallRule` option `directCallsOnly`**, used by the AgentScript preset: a method of the script's own object named `callTool` is not taken for the host's. In `mode: 'any'` the rule applies `maxCalls` to all the required names together.
- **`ResourceExhaustionRule`** reports a BigInt exponent that is not an integer instead of throwing while it reads it.
- **The invisible-character check of the pre-scanner stops at ten.** It kept a record of every invisible character before it decided; it now stops once it has found ten, the most its report lists, and the message says "10 or more". A script with fewer is reported as before.
- **The pre-scanner finds a regular-expression literal in every position** and analyzes it (`PRESCANNER_REDOS`): after the condition of `if`, `while`, `for` and `with`, after `else` and `do`, and inside a template interpolation `${...}`, where it took the literal for a division or for template text (ATK-REDOS-25). A `/` after a property named like a keyword (`o.if(a) / 2`) is still a division.
- **`transformConcatenation` with `arraySpread: true` hands every array literal that has elements to the runtime**, not only one with a spread: `[a, b]` becomes `__safe_array(0, [a, b])`, so that a runtime that accounts for arrays counts it like any other array. The empty literal is left as it is.

### After 2.19.1: a review of every package

Draft for the maintainer. The invariants are listed under "Layer 1: static" in `SECURITY-TESTS.md`.

#### Changed: what a host will notice

- **New transform `guardArrayWrites`** (with `ARRAY_WRITE_SET_FN`, `ARRAY_WRITE_SLOT_FN`). It hands the runtime that accounts for arrays every write that can change the size of an array: `X[K] = V` and `X.length = V` become `__safe_set(X, K, V)`, and in every other write through such a member (a compound or logical assignment, `++`, a target in a destructuring pattern or in the head of a loop) the target becomes `__safe_slot(X, K).v`. `@enclave-vm/core` applies it after the computed-key guard when `memoryLimit` is set. A write to a literal index below 64 is left as it is; the option `unguardedBelow` lowers that number for a limit that holds fewer slots (core passes the number of slots its `memoryLimit` holds). The statement that binds the two runtime functions goes after the directive prologue, so a program that begins with `'use strict'` stays strict.
- **The pre-scanner refuses a configuration that would switch a check off.** A preset name that does not exist threw nothing and scanned without a single limit; it is a `TypeError` now. So is an override that is not a number of at least 0 (`NaN` compared false with every size), a switch that is not a boolean, and a regex mode that does not exist. `Infinity` still stands for the pre-scanner's own maximum, and an override passed as `undefined` is an override that was not given.
- **A blocked regular-expression literal is reported as blocked.** With `regexMode: 'block'` (the `agentscript` preset) the pre-scanner answered `PRESCANNER_REGEX_COUNT` ("exceeds maximum allowed (0)"); it answers `PRESCANNER_REGEX_BLOCKED` with the literal's position.
- **A validation result is bounded.** Without `maxIssues` a validation collects at most `DEFAULT_MAX_ISSUES` (100) issues (`0` still collects all), an unknown-global issue states the list of allowed globals once per validation, and a validation that stopped early is never `valid`: such a result has `incomplete: true` (ATK-VBOUND).
- **`Object` is used directly** under the AgentScript preset (`requireDirectObjectUse`): `Object.name` with a name written in the source, a call, a construction, `typeof`, `instanceof`. An alias, passing or storing it, destructuring from it and a member name computed at run time are refused with `OBJECT_INDIRECT_USE`. A reflection static of `Object` is refused wherever it is read.
- **Syntax allowlist.** `using` and `await using` declarations, `for await` loops and generator functions are constructs of their own (`UsingDeclaration`, `AwaitUsingDeclaration`, `ForAwaitStatement`, `GeneratorFunction`): refused by AgentScript, allowed only when listed under that name. `allowedFunctionNames` allows one declaration with the wrapper's shape.
- **STRICT and SECURE presets** refuse `this` as a value in every position (ATK-GTHIS).
- **Regular-expression methods** (`match`, `matchAll`, `search`) are seen through `call` / `apply` / `bind`, in every static spelling of the name and without an argument. New option `requireDirectCall` (AgentScript preset: `requireDirectRegexMethodCalls`), off by default.
- **Tool namespaces.** `normalizeToolNamespaces` refuses `then`, `toString`, `valueOf`, `toLocaleString` and `toJSON` as method names and as namespace names (ATK-NSHOOK).
- **Reserved names.** `reservedPrefixes` adds to the prefixes of the runtime (`__ag_`, `__safe_`) instead of replacing them; `__maxIterations`, the runtime's name for the iteration limit, is reserved as well.
- **`transformAgentScript`** takes `maxIterations` and writes it as a number into each loop check; without it, a script that uses the runtime's name for the limit is refused. `transformConcatenation` has the options `compoundAssignment` (default true: `x += y` is charged like `x + y`) and `arraySpread`.
- **`rewriteImports`.** A dynamic import of a listed package is rewritten and one of another package refused; a computed specifier is refused; versions with path or URL characters and a base URL with credentials, a query or a fragment are refused (ATK-IMPRW).
- **`UnicodeSecurityRule`** reports the tag characters (U+E0000 to U+E007F) as invisible characters, and locates its matches in linear time.

#### Security

- **`transformComputed`.** A computed key that is rewritten is printed as the string literal of its new value whatever characters it holds (ATK-XFORM).
- **JSON callbacks.** Only the global `undefined` counts as "no replacer or reviver", not a variable of the script with that name.
- **Call targets.** `NoCallTargetAssignmentRule` sees every write and every declaration of a protected name: destructuring, loop heads, `++` / `--`, catch-clause patterns, default values and class names.
- **Preset options hold for transformed code.** `requireCallTool` and `callToolValidation` know the call as `callTool` and as `__safe_callTool`.

## [2.19.0] - 2026-11-12

A security release of the static layer. The invariants behind each item, and the categories of the tests that pin them, are listed under "Layer 1: static" in `SECURITY-TESTS.md`; nothing here says more than that file does.

### Security

- **Syntax allowlist (ATK-SYNTAX).** The AgentScript preset refuses every syntax node that is not part of the language, through the new `AllowedSyntaxRule` and `AGENTSCRIPT_ALLOWED_NODE_TYPES`. `this`, classes, `new.target`, `import.meta`, `debugger`, `with`, generators and dynamic `import()` are refused because they are not on the list, not because a rule names each of them, so syntax nobody thought of is refused too.
- **Globals are resolved by lexical scope (ATK-SCOPE).** `UnknownGlobalRule` and the identifier transform no longer keep one set of declared names for the whole program. A declaration in a block, an arrow function or a catch clause makes a name local only there. Where two readings of the language disagree, the narrower one is used.
- **Writes are checked like reads (ATK-GWRITE).** Assigning to a global or to a reserved runtime name is refused in every target position: a plain assignment, a destructuring pattern, a `for…of` or `for…in` head, `++`/`--` and `delete`. `ReservedPrefixRule` covers bindings and member targets in the same positions.
- **Prototype chain and reflection by property name (ATK-PCHAIN, ATK-REFL).** `constructor`, `prototype` and `__proto__` are refused as property names in every statically resolvable spelling and position. `DisallowedIdentifierRule` also refuses the reflection entry points by property name (`AGENTSCRIPT_DISALLOWED_PROPERTIES`: the prototype and descriptor functions of `Object` and the legacy accessor methods), whatever object they are read from, and the `{ __proto__: x }` literal key. `NoComputedDestructuringRule` refuses the same names as destructuring keys.
- **Direct use only (ATK-CTGT, ATK-JSONCB).** `callTool` and `JSON` may only appear as direct calls. An alias, `.call` / `.apply` / `.bind`, a tagged template, a spread, a sequence callee, a computed method name or passing the function as a value is refused, since each takes the call out of sight of the argument checks.
- **JSON methods (ATK-JSONCB).** Of `JSON`, only `parse` and `stringify` may be called, and the callback check resolves the method name in every static spelling the direct-use check accepts. The direct-use check follows lexical scope: it applies to the global, not to a variable of the script that has the same name.
- **Method names in every static spelling (ATK-RXSTR, ATK-RSRC).** `NoRegexMethodsRule` and the `repeat` / `join` / `fill` checks of `ResourceExhaustionRule` resolve a method name written as `x.name`, `x['name']` or a template literal without substitutions; they read only the first form, or the first two.
- **Regular expressions from strings (ATK-RXSTR).** A string passed to `match`, `matchAll` or `search` is treated as the regular expression it becomes, also in the tagged-template form and when the argument is not a literal. A method of that name on a global the host declared as an object (`hostObjectGlobals` of the preset: a tool namespace, say) and a call with an object literal of data keep the warning. A global that is not declared may be a string, and is treated as one.
- **Loop counters (ATK-LCTR).** The loop transform never hands out a counter name that the script mentions anywhere.

### Added

- `AllowedSyntaxRule` with `AllowedSyntaxOptions`, `AGENTSCRIPT_ALLOWED_NODE_TYPES` and `AGENTSCRIPT_DISALLOWED_PROPERTIES`.
- AgentScript preset option `additionalAllowedSyntax`, which re-enables a node type for a host that does not run untrusted code.
- Rule options, all off by default outside the AgentScript preset: `disallowedProperties` and `blockProtoInObjectLiterals` (`DisallowedIdentifierRule`), `requireDirectCall` (`StaticCallTargetRule`), `requireDirectUse` (`NoJsonCallbacksRule`), `additionalDangerousKeys` (`NoComputedDestructuringRule`) and `allowGlobalAssignment` (`UnknownGlobalRule`).
- `NoComputedDestructuringRule` and `NoJsonCallbacksRule`, with their option types, are exported from the package entry.
- AgentScript preset option `hostObjectGlobals`, and `hostObjectNames` of `NoRegexMethodsRule`: the globals that are objects of the host, on which a method called `match`, `matchAll` or `search` is the host's own.

### Changed

- The AgentScript preset is stricter. A script that used a construct outside the allowlist, assigned to a global, shadowed a global in one scope and used it in another, or reached `callTool` or `JSON` other than through a direct call is now refused, with an issue that names the construct. Ordinary AgentScript is unaffected. The other presets change only where a host switches the new options on.
- With the AgentScript preset, `text.match(pattern)`, `matchAll` and `search` are refused for any argument on a value of the script (they were a warning when the argument was not a literal), and `JSON` methods other than `parse` and `stringify` are refused.

### Fixed

- The identifier transform keeps the property key when it renames a destructuring target that has a default: `({ x = 1 } = source)` reads `x` from `source` as before.

## [2.4.0] - 2026-01-09

### Added

- Resource exhaustion rule and AgentScript preset now accept `allowDynamicArrayFill`, letting environments with runtime memory patches permit computed `Array.fill` sizes.

## [2.3.0] - 2026-01-08

### Added

- AgentScript preset now enables the new NoJsonCallbacksRule that blocks JSON.stringify/parse when replacer or reviver callbacks are supplied to prevent property-enumeration leaks (libs/ast-guard/src/presets/agentscript.preset.ts, libs/ast-guard/src/rules/no-json-callbacks.rule.ts).
- ResourceExhaustionRule gained maxArrayFillSize and detection for Array(n).fill()/Array(n) patterns so large fills or dynamically sized arrays are reported before execution (libs/ast-guard/src/rules/resource-exhaustion.rule.ts).

### Changed

- AgentScript preset documentation comments reflect the new array-fill coverage for Vector 1110 style attacks (libs/ast-guard/src/presets/agentscript.preset.ts).

## [2.2.0] - 2026-01-07

### Added

- AgentScript transformer now whitelists URI encoding helpers (`encodeURI`, `decodeURI`, `encodeURIComponent`, `decodeURIComponent`) so they survive transformation.
- AgentScript preset exports security-level-specific global lists (`AGENTSCRIPT_*`), a `getAgentScriptGlobals` helper, and accepts a new `securityLevel` option; the public index also re-exports the new constants and `SecurityLevel` type.

### Changed

- Default AgentScript allowed globals are derived from the chosen security level (falling back to STANDARD) before merging in user-specified identifiers.

### Fixed

- Regex pre-scanner analyzes user patterns through the new `safePatternTest`/`safePatternMatch` helpers so the detector’s own regular expressions are not exploitable.

### Security

- REDOS detection patterns now use bounded quantifiers and truncate inspected patterns, eliminating analyzer-driven ReDoS vectors.

## [2.1.0] - 2026-01-06

### Added

- Introduced ResourceExhaustionRule to detect BigInt exponentiation with huge exponents, oversized array constructors, string repeat/join bombs, and constructor/property obfuscation attempts (libs/ast-guard/src/rules/resource-exhaustion.rule.ts:1-239).
- AgentScript preset now enables ResourceExhaustionRule with sane defaults so DoS-style scripts are blocked by default and the rule is exported for custom presets (libs/ast-guard/src/presets/agentscript.preset.ts:434-447; libs/ast-guard/src/rules/index.ts:5-23).

## [2.0.0] - 2026-01-06

### Added

- `for`/`while`/`do-while` loops are now transformed with injected iteration counters that enforce the runtime `__maxIterations` limit instead of being rejected outright.
- Agentscript preset now allows the `__maxIterations` global and ships a new `InfiniteLoopRule` that flags obvious infinite-loop syntax.

### Changed

- Loop guards throw a string error when the iteration ceiling is exceeded, so host runtimes must expose `__maxIterations` for transformed scripts to run.

## [1.1.2] - 2026-01-05

### Fixed

- Template literal transforms now skip tagged template expressions so tag functions continue receiving the original raw template strings.

## [1.1.0] - 2025-12-11

### Added

- AgentScript preset now blocks structuredClone, AbortController/AbortSignal, MessageChannel/MessagePort, BroadcastChannel, TextEncoder/TextDecoder, and Intl before code hits runtime (libs/ast-guard/src/presets/agentscript.preset.ts:292).
- AgentScript preset treats queueMicrotask as a disallowed timer primitive to mitigate microtask flooding attacks (libs/ast-guard/src/presets/agentscript.preset.ts:311).

### Security

- NoEvalRule now reports dynamic import() expressions so untrusted code cannot lazy-load modules (libs/ast-guard/src/rules/no-eval.rule.ts:4).

## [1.0.0] - 2025-01-23

### Added

- **Security Presets**: Pre-configured security levels for quick setup
  - `STRICT`: Maximum security - blocks all dangerous patterns, loops, and async
  - `SECURE`: High security - blocks most dangerous patterns with some flexibility
  - `STANDARD`: Medium security - sensible defaults for most use cases
  - `PERMISSIVE`: Low security - minimal restrictions, only blocks eval
- New `Presets` object with factory functions for each security level
- `createPreset()` function to create presets by level
- Individual preset functions: `createStrictPreset()`, `createSecurePreset()`, `createStandardPreset()`, `createPermissivePreset()`
- Comprehensive preset customization via `PresetOptions` interface
- Support for overriding loop restrictions, async settings, and blocked identifiers
- Built-in API enforcement for required functions and argument validation
- 75+ new tests covering all preset configurations and real-world scenarios
- Extensive README documentation with preset usage examples and comparison matrix

### Changed

- Reorganized preset system into separate files in `src/presets/` directory for better maintainability
- Enhanced type safety by importing `FunctionArgumentConfig` from validation rules

### Security

- **STRICT Preset Hardening**: STRICT preset now blocks 90+ dangerous identifiers
  - **Prototype Manipulation**: Blocks `Object`, `Array`, `String`, `Number`, `Boolean`, `Symbol`, `BigInt`, `constructor`, `__proto__`, `prototype`
  - **Error Stack Manipulation**: Blocks all Error types (`Error`, `TypeError`, `ReferenceError`, `SyntaxError`, etc.) to prevent stack trace exploitation
  - **Reflection & Metaprogramming**: Blocks `Proxy` and `Reflect` to prevent property interception and manipulation
  - **Async Primitives**: Blocks `Promise` to prevent timing attacks and race conditions
  - **Pattern Matching**: Blocks `RegExp` to prevent ReDoS (Regular Expression Denial of Service) attacks
  - **Binary Data**: Blocks all TypedArrays, `ArrayBuffer`, `SharedArrayBuffer`, `DataView` to prevent memory manipulation
  - **WebAssembly**: Blocks `WebAssembly` to prevent native code execution
  - **Workers**: Blocks `Worker`, `SharedWorker`, `ServiceWorker` to prevent sandbox escape
  - **Internationalization**: Blocks `Intl` to prevent system information leakage
  - **Atomics**: Blocks `Atomics` to prevent `SharedArrayBuffer` manipulation
  - **Collections**: Blocks `Map`, `Set`, `WeakMap`, `WeakSet`, `WeakRef`, `FinalizationRegistry` to prevent memory leaks and prototype pollution
  - **Dates & JSON**: Blocks `Date` (timing attacks) and `JSON` (circular reference attacks)
  - **Browser APIs**: Blocks `fetch`, `XMLHttpRequest`, `WebSocket`, `localStorage`, `sessionStorage`, `indexedDB`, `crypto`, `performance`
  - **Timers**: Blocks `setTimeout`, `setInterval`, `setImmediate`, `clearTimeout`, `clearInterval`, `clearImmediate`
  - **Dynamic Loading**: Blocks `importScripts` (note: `import` keyword handled by parse errors in script mode)

- **Advanced Attack Detection Tests**: 35 comprehensive tests covering sophisticated attack vectors
  - Property access obfuscation (computed properties, string concatenation, template literals, Unicode escapes)
  - Prototype pollution (Object/Array/Symbol prototype manipulation)
  - Function construction bypasses (AsyncFunction, GeneratorFunction)
  - Sandbox escapes (Error stack manipulation, constructor chains)
  - Promise-based code execution and timing attacks
  - Symbol-based property access attacks
  - Proxy-based interception attacks
  - RegExp DoS (ReDoS) patterns
  - Memory exhaustion attacks
  - WebAssembly exploitation
  - Import/dynamic import detection (parse errors in script mode)
  - Worker-based isolation bypass
  - toString/valueOf manipulation
  - Getter/setter traps
  - Comprehensive lockdown validation
