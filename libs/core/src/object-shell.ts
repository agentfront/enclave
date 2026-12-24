/**
 * Object shells: the targets of the proxies that the exported membrane puts in front of the host's objects, and the
 * traps of a proxy that stands on one.
 *
 * The handler of such a proxy answers for an object that is not the target, and the language has some answers agree
 * with the target. So the shell takes on what they say: a property that is not configurable, and the keys and the
 * missing prototype of an object that takes no new properties. (The double VM has the same rules in its script's realm:
 * see `shellTraps` in ./double-vm/parent-vm-bootstrap.)
 *
 * @packageDocumentation
 */

const ArrayIsArray = Array.isArray;
const ReflectApply = Reflect.apply;
const ReflectDefineProperty = Reflect.defineProperty;
const ReflectDeleteProperty = Reflect.deleteProperty;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const ReflectGetPrototypeOf = Reflect.getPrototypeOf;
const ReflectIsExtensible = Reflect.isExtensible;
const ReflectOwnKeys = Reflect.ownKeys;
const ReflectPreventExtensions = Reflect.preventExtensions;
const ReflectSetPrototypeOf = Reflect.setPrototypeOf;
const ObjectCreate = Object.create;

/** Whether a value is an array for the language. A revoked Proxy, which it cannot tell about, is none. */
export function isList(value: object): boolean {
  try {
    return ArrayIsArray(value);
  } catch {
    return false;
  }
}

/** The prototype of a value, or null for one that throws when it is asked. */
function prototypeOf(value: object): object | null {
  try {
    return ReflectGetPrototypeOf(value);
  } catch {
    return null;
  }
}

// `console.log` of Node.js prints the target of a proxy, and asks it for this method first
const InspectCustom = Symbol.for('nodejs.util.inspect.custom');

/**
 * A new target for the proxy of `value`: an array for an array, a plain object for any other object. No trap answers
 * with its prototype, which is there for printing: Node.js and the messages of the engine name the type by it.
 */
export function createObjectShell(value: object): object {
  const prototype = prototypeOf(value);
  const shell: object = isList(value) ? [] : ObjectCreate(prototype);
  if (ReflectGetPrototypeOf(shell) !== prototype) ReflectSetPrototypeOf(shell, prototype);
  ReflectDefineProperty(shell, InspectCustom, { value: () => value, enumerable: false, configurable: true });
  return shell;
}

/** The handler the engine calls. Every one has the same traps, which work on these. */
interface AnsweringHandler {
  /** What the traps answer with */
  answers: ProxyHandler<object>;
  /** What the caller may catch in place of what an answer threw */
  thrown: (raised: unknown) => unknown;
  /** The object a proxy on an object shell stands for */
  value: object | undefined;
}

type TrapName = Exclude<keyof ProxyHandler<object>, 'isExtensible'>;
type Trap = (this: AnsweringHandler, target: object, ...args: unknown[]) => unknown;

function trap(name: TrapName): Trap {
  return function (...args) {
    try {
      return ReflectApply(this.answers[name] as (...given: unknown[]) => unknown, this.answers, args);
    } catch (raised) {
      throw this.thrown(raised);
    }
  };
}

// (Without `isExtensible`, which the engine answers for the target then)
const answeringTraps: Record<TrapName, Trap> = {
  get: trap('get'),
  set: trap('set'),
  has: trap('has'),
  deleteProperty: trap('deleteProperty'),
  defineProperty: trap('defineProperty'),
  getOwnPropertyDescriptor: trap('getOwnPropertyDescriptor'),
  ownKeys: trap('ownKeys'),
  getPrototypeOf: trap('getPrototypeOf'),
  setPrototypeOf: trap('setPrototypeOf'),
  preventExtensions: trap('preventExtensions'),
  apply: trap('apply'),
  construct: trap('construct'),
};

const has = trap('has');
const describe = trap('getOwnPropertyDescriptor');
const list = trap('ownKeys');

const PLACEHOLDER = Object.freeze({ value: undefined, writable: true, enumerable: true, configurable: true });

/** A closed shell lists what the handler does: this drops a property that the handler says is not there. */
function dropFromClosed(shell: object, key: string | symbol): void {
  if (!ReflectIsExtensible(shell)) ReflectDeleteProperty(shell, key);
}

const dropUnlisted = (shell: object, keys: readonly (string | symbol)[]): void => {
  const listed = new Set(keys);
  for (const held of ReflectOwnKeys(shell)) {
    if (!listed.has(held)) ReflectDeleteProperty(shell, held);
  }
};

const shellTraps: Record<keyof ProxyHandler<object>, Trap> = {
  ...answeringTraps,
  has(shell, ...args) {
    const answer = ReflectApply(has, this, [shell, ...args]);
    if (!answer) dropFromClosed(shell, args[0] as string | symbol);
    return answer;
  },
  getOwnPropertyDescriptor(shell, ...args) {
    const key = args[0] as string | symbol;
    const described = ReflectApply(describe, this, [shell, key]) as PropertyDescriptor | undefined;
    if (!described) {
      dropFromClosed(shell, key);
    } else if (!described.configurable && !(described.writable && key === 'length' && ArrayIsArray(shell))) {
      // (The length of an array is there already, and agrees while it is writable)
      ReflectDefineProperty(shell, key, described);
    }
    return described;
  },
  ownKeys(shell) {
    const keys = ReflectApply(list, this, [shell]) as (string | symbol)[];
    if (!ReflectIsExtensible(shell)) dropUnlisted(shell, keys);
    return keys;
  },
  isExtensible(shell) {
    let answer: boolean;
    try {
      answer = ReflectIsExtensible(this.value as object);
    } catch (raised) {
      throw this.thrown(raised);
    }
    if (!answer && ReflectIsExtensible(shell)) {
      const keys = ReflectApply(list, this, [shell]) as (string | symbol)[];
      dropUnlisted(shell, keys);
      for (const key of keys) {
        if (!ReflectGetOwnPropertyDescriptor(shell, key)) ReflectDefineProperty(shell, key, PLACEHOLDER);
      }
      ReflectSetPrototypeOf(shell, null);
      ReflectPreventExtensions(shell);
    }
    return answer;
  },
};

/**
 * The handler of a proxy that is handed out as it is: what an answer throws reaches the caller as `thrown` gives it.
 *
 * @param value The object the proxy stands for, when its target is a shell of {@link createObjectShell}
 */
export function createAnsweringHandler<T extends object>(
  answers: ProxyHandler<T>,
  thrown: AnsweringHandler['thrown'],
  value: T | undefined,
): ProxyHandler<T> {
  const handler = ObjectCreate(value ? shellTraps : answeringTraps) as AnsweringHandler;
  handler.answers = answers as ProxyHandler<object>;
  handler.thrown = thrown;
  handler.value = value;
  return handler as ProxyHandler<object>;
}
