/**
 * Validation of persona files and request bodies.
 *
 * Accepts what the Python server accepts (for example `"900"` for a number) and reports the same
 * field paths and messages, so one persona file and one browser work with both servers.
 */

type Path = readonly (string | number)[];

/** The first problem found, with the path of the value it is about. */
export class ValidationIssue extends Error {
  override readonly name = 'ValidationIssue';
  constructor(
    readonly path: Path,
    message: string,
  ) {
    super(message);
  }
}

/** Reads a value of unknown shape, or throws a {@link ValidationIssue}. */
export type Parser<T> = (value: unknown, path: Path) => T;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A JSON object or other plain mapping: not an instance of a class, such as a date. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/** `maxSessionSeconds` as it is written in files and on the wire: `max_session_seconds`. */
export function snakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/** Number of characters, counting an emoji as one, as the Python server does. */
export function textLength(text: string): number {
  return Array.from(text).length;
}

/** The first `count` characters, never cutting one in half. */
export function firstCharacters(text: string, count: number): string {
  return text.length <= count ? text : Array.from(text).slice(0, count).join('');
}

/** A copy of an object without one key. */
export function without(value: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
}

interface TextRules {
  min?: number;
  max?: number;
  pattern?: RegExp;
}

export function text(rules: TextRules = {}): Parser<string> {
  return (value, path) => {
    if (typeof value !== 'string')
      throw new ValidationIssue(path, 'Input should be a valid string');
    const { min, max, pattern } = rules;
    const length = textLength(value);
    if (min !== undefined && length < min)
      throw new ValidationIssue(
        path,
        `String should have at least ${min} character${min === 1 ? '' : 's'}`,
      );
    if (max !== undefined && length > max)
      throw new ValidationIssue(path, `String should have at most ${max} characters`);
    if (pattern && !pattern.test(value))
      throw new ValidationIssue(path, `String should match pattern '${pattern.source}'`);
    return value;
  };
}

export function oneOf<const T extends string>(...allowed: readonly T[]): Parser<T> {
  const quoted = allowed.map((item) => `'${item}'`);
  const last = quoted.pop() ?? '';
  const expected = quoted.length ? `${quoted.join(', ')} or ${last}` : last;
  return (value, path) => {
    const found = allowed.find((item) => item === value);
    if (found === undefined) throw new ValidationIssue(path, `Input should be ${expected}`);
    return found;
  };
}

interface NumberRules {
  min?: number;
  max?: number;
}

function inRange(value: number, path: Path, { min, max }: NumberRules): number {
  if (min !== undefined && !(value >= min))
    throw new ValidationIssue(path, `Input should be greater than or equal to ${min}`);
  if (max !== undefined && !(value <= max))
    throw new ValidationIssue(path, `Input should be less than or equal to ${max}`);
  return value;
}

const NUMERIC = /^[+-]?(\d+(_\d+)*\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

export function decimal(rules: NumberRules = {}): Parser<number> {
  return (value, path) => {
    if (typeof value === 'number') return inRange(value, path, rules);
    if (typeof value === 'boolean') return inRange(Number(value), path, rules);
    if (typeof value !== 'string')
      throw new ValidationIssue(path, 'Input should be a valid number');
    const given = value.trim();
    if (!NUMERIC.test(given))
      throw new ValidationIssue(
        path,
        'Input should be a valid number, unable to parse string as a number',
      );
    return inRange(Number(given.replaceAll('_', '')), path, rules);
  };
}

export function integer(rules: NumberRules & { strict?: boolean } = {}): Parser<number> {
  return (value, path) => {
    const invalid = (detail = ''): ValidationIssue =>
      new ValidationIssue(path, `Input should be a valid integer${detail}`);
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw invalid(', got infinity or NaN');
      if (!Number.isInteger(value)) throw invalid(', got a number with a fractional part');
      return inRange(value, path, rules);
    }
    if (rules.strict) throw invalid();
    if (typeof value === 'boolean') return inRange(Number(value), path, rules);
    if (typeof value !== 'string') throw invalid();
    if (!/^[+-]?\d+(_\d+)*(\.0*)?$/.test(value.trim()))
      throw invalid(', unable to parse string as an integer');
    return inRange(Number(value.trim().replaceAll('_', '')), path, rules);
  };
}

const TRUE = new Set(['1', 'true', 't', 'yes', 'y', 'on']);
const FALSE = new Set(['0', 'false', 'f', 'no', 'n', 'off']);

export const flag: Parser<boolean> = (value, path) => {
  if (typeof value === 'boolean') return value;
  const given =
    typeof value === 'string' || typeof value === 'number' ? String(value).toLowerCase() : '';
  if (TRUE.has(given)) return true;
  if (FALSE.has(given)) return false;
  throw new ValidationIssue(
    path,
    given
      ? 'Input should be a valid boolean, unable to interpret input'
      : 'Input should be a valid boolean',
  );
};

export function list<T>(item: Parser<T>, rules: NumberRules = {}): Parser<T[]> {
  return (value, path) => {
    if (!Array.isArray(value)) throw new ValidationIssue(path, 'Input should be a valid list');
    const { min, max } = rules;
    const count = `not ${value.length}`;
    if (min !== undefined && value.length < min)
      throw new ValidationIssue(
        path,
        `List should have at least ${min} item${min === 1 ? '' : 's'} after validation, ${count}`,
      );
    if (max !== undefined && value.length > max)
      throw new ValidationIssue(
        path,
        `List should have at most ${max} items after validation, ${count}`,
      );
    return value.map((entry, index) => item(entry, [...path, index]));
  };
}

export const mapping: Parser<Record<string, unknown>> = (value, path) => {
  if (!isPlainObject(value)) throw new ValidationIssue(path, 'Input should be a valid dictionary');
  return { ...value };
};

export function nullable<T>(parser: Parser<T>): Parser<T | null> {
  return (value, path) => (value === null ? null : parser(value, path));
}

/** Change a value before it is read, for example a YAML `off` that became `false`. */
export function before<T>(change: (value: unknown) => unknown, parser: Parser<T>): Parser<T> {
  return (value, path) => parser(change(value), path);
}

/** One field of an object. Without a `fallback` the field is required. */
export interface Field<T> {
  parse: Parser<T>;
  fallback?: () => T;
  /** Other names the field may have in a file. */
  aliases?: readonly string[];
}

export function required<T>(parse: Parser<T>, aliases?: readonly string[]): Field<T> {
  return aliases ? { parse, aliases } : { parse };
}

export function optional<T>(parse: Parser<T>): Field<T | null> {
  return { parse: nullable(parse), fallback: () => null };
}

export function withDefault<T>(parse: Parser<T>, fallback: NoInfer<T>): Field<T> {
  return { parse, fallback: () => structuredClone(fallback) };
}

interface ObjectRules {
  /** Reject fields that are not part of the shape. */
  closed?: boolean;
  /** Accept `snake_case` names only, as on the wire. Otherwise `camelCase` works too. */
  wire?: boolean;
}

type Shape = Record<string, Field<unknown>>;
type Read<S extends Shape> = { [K in keyof S]: S[K] extends Field<infer T> ? T : never };

/** Read an object. Fields are named in `camelCase` here and in `snake_case` in files. */
export function object<S extends Shape>(
  name: string,
  shape: S,
  rules: ObjectRules = {},
): Parser<Read<S>> {
  const fields = Object.entries(shape).map(([key, field]) => {
    const written = snakeCase(key);
    const names = [written, ...(field.aliases ?? []), ...(rules.wire ? [] : [key])];
    return { key, written, names, field };
  });
  const known = new Set(fields.flatMap(({ names }) => names));
  return (value, path) => {
    if (!isRecord(value))
      throw new ValidationIssue(path, `Input should be a valid dictionary or instance of ${name}`);
    const result: Record<string, unknown> = {};
    for (const { key, written, names, field } of fields) {
      const given = names.find((candidate) => value[candidate] !== undefined);
      if (given !== undefined) result[key] = field.parse(value[given], [...path, written]);
      else if (field.fallback) result[key] = field.fallback();
      else throw new ValidationIssue([...path, written], 'Field required');
    }
    if (rules.closed)
      for (const key of Object.keys(value))
        if (!known.has(key) && value[key] !== undefined)
          throw new ValidationIssue([...path, key], 'Extra inputs are not permitted');
    return result as Read<S>;
  };
}
