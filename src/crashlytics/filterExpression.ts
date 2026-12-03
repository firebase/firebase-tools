import { FirebaseError } from "../error";
import { AppPlatform } from "../management/apps";
import { parseAppPlatform } from "./utils";

// Client-side validation for Crashlytics `filter_expression` (AIP-160) values.
//
// The Crashlytics API accepts a small subset of AIP-160, but rejects everything else with an
// opaque "HTTP 400: Request contains an invalid argument". This validator mirrors the API's
// accepted subset so that callers get an actionable reason before any request is sent:
//
//   - Fields: `custom_keys.<key>` (quote keys with special characters, e.g. custom_keys."a.b"),
//     plus `crashlytics_session_id` when listing events for Android and Apple apps.
//   - Comparators: `=` and `:` only. `custom_keys.<key>:*` matches events that set the key.
//   - `AND` combines different fields; `OR` combines values of the same field. `OR` binds tighter
//     than `AND`, and parentheses are allowed (e.g. `a = "1" AND (b = "2" OR b = "3")`).
//   - Not supported: negation (`NOT`, `-`), other comparators, wildcards in values, functions,
//     implicit AND (terms separated only by whitespace), AND nested inside OR, and repeating a
//     field in an AND.
//
// The validator only rejects expressions the API is known to reject. Anything it cannot classify
// is passed through so that the API stays the source of truth.

/** A short description of the supported syntax, suitable for appending to error messages. */
export const FILTER_EXPRESSION_SYNTAX_HINT =
  `Supported syntax: 'custom_keys.<key> = "value"', 'custom_keys.<key>:*' (key is set), ` +
  `AND between different keys, and OR between values of the same key ` +
  `(e.g. 'custom_keys.env = "prod" AND (custom_keys.tier = "a" OR custom_keys.tier = "b")').`;

const CUSTOM_KEYS_FIELD = "custom_keys";
const SESSION_ID_FIELD = "crashlytics_session_id";
const SUPPORTED_COMPARATORS = new Set(["=", ":"]);
const KEYWORDS = new Set(["AND", "OR", "NOT"]);

/** Options for {@link validateFilterExpression}. */
export interface FilterExpressionOptions {
  /** The Firebase App ID the expression is sent for, used for platform-specific rules. */
  appId?: string;
  /** The report name, when validating a GetReport filter. Omit for ListEvents. */
  report?: string;
  /** How the expression is referred to in error messages, e.g. "--filter". */
  name?: string;
  /** Extra guidance appended to error messages on a new line. */
  hint?: string;
}

/**
 * Validates a Crashlytics custom key filter expression before it is sent to the API.
 * @param expression the AIP-160 filter expression; blank values are treated as no filter
 * @param options platform, report, and error message options
 * @return the trimmed expression, or undefined if it was blank
 * @throws FirebaseError with an actionable reason if the API would reject the expression
 */
export function validateFilterExpression(
  expression: string | undefined,
  options: FilterExpressionOptions = {},
): string | undefined {
  const trimmed = expression?.trim();
  if (!trimmed) {
    return undefined;
  }
  const name = options.name || "filter expression";
  const fail = (reason: string): never => {
    throw new FirebaseError(
      `Invalid ${name}: ${reason}` + (options.hint ? `\n${options.hint}` : ""),
      { exit: 1 },
    );
  };

  const platform = parseAppPlatform(options.appId);
  if (options.report !== undefined) {
    if (platform && platform !== AppPlatform.WEB) {
      throw new FirebaseError(
        `${name} is only supported for web apps, but ${options.appId ?? "the app"} is an Android or Apple app.`,
        { exit: 1 },
      );
    }
    if (options.report === "topIssues") {
      throw new FirebaseError(`${name} is not supported for the topIssues report.`, { exit: 1 });
    }
  }

  let ast: Node;
  try {
    ast = new Parser(tokenize(trimmed)).parse();
  } catch (err: unknown) {
    if (err instanceof FilterSyntaxError) {
      return fail(err.message);
    }
    throw err;
  }
  const issue = checkSupported(ast, {
    // Reports only support custom keys; web events do not support session IDs.
    sessionIdUnsupportedReason:
      options.report !== undefined
        ? `reports only support custom key filters ('${CUSTOM_KEYS_FIELD}.<key>').`
        : platform === AppPlatform.WEB
          ? `'${SESSION_ID_FIELD}' is not supported for web apps.`
          : undefined,
  });
  if (issue) {
    fail(issue);
  }
  return trimmed;
}

// --- Tokenizer -------------------------------------------------------------------------------

type TokenType = "text" | "string" | "(" | ")" | "," | "." | "-" | "comparator" | "keyword";

interface Token {
  type: TokenType;
  /** Raw text for `text`, `comparator`, and `keyword`; unescaped content for `string`. */
  value: string;
  /** Whether the content contains a `*` that is not escaped with a backslash. */
  hasWildcard?: boolean;
}

class FilterSyntaxError extends Error {}

const COMPARATORS = ["<=", ">=", "!=", "=~", "!~", "<", ">", "=", ":", "~"];
// Characters that end a bare (unquoted) text token, per the AIP-160 lexer.
const TEXT_TERMINATORS = new Set([...'()",.:=<>~']);
const WHITESPACE = /\s/;

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let spaceBefore = false;
  while (i < input.length) {
    const c = input[i];
    if (WHITESPACE.test(c)) {
      spaceBefore = true;
      i++;
      continue;
    }
    const previous = spaceBefore ? undefined : tokens[tokens.length - 1];
    spaceBefore = false;
    if (input.startsWith("--", i)) {
      // Comment until the end of the line.
      while (i < input.length && input[i] !== "\n") {
        i++;
      }
      continue;
    }
    if (c === '"') {
      let value = "";
      let hasWildcard = false;
      let j = i + 1;
      for (; j < input.length && input[j] !== '"'; j++) {
        if (input[j] === "\\" && j + 1 < input.length) {
          value += input[++j];
          continue;
        }
        hasWildcard ||= input[j] === "*";
        value += input[j];
      }
      if (j >= input.length) {
        throw new FilterSyntaxError(
          `unterminated string ${input.slice(i)}; add a closing double quote (").`,
        );
      }
      tokens.push({ type: "string", value, hasWildcard });
      i = j + 1;
      continue;
    }
    // A leading '.' followed by a digit starts a number (e.g. .5) unless it follows text.
    const isNumber = c === "." && /[0-9]/.test(input[i + 1] ?? "") && previous?.type !== "text";
    if (c === "(" || c === ")" || c === "," || (c === "." && !isNumber)) {
      tokens.push({ type: c, value: c });
      i++;
      continue;
    }
    const comparator = COMPARATORS.find((op) => input.startsWith(op, i));
    if (comparator) {
      tokens.push({ type: "comparator", value: comparator });
      i += comparator.length;
      continue;
    }
    if (c === "-" && !/[0-9]/.test(input[i + 1] ?? "")) {
      tokens.push({ type: "-", value: c });
      i++;
      continue;
    }
    let j = isNumber ? i + 1 : i;
    let hasWildcard = false;
    while (
      j < input.length &&
      !WHITESPACE.test(input[j]) &&
      !TEXT_TERMINATORS.has(input[j]) &&
      !(input[j] === "!" && (input[j + 1] === "=" || input[j + 1] === "~"))
    ) {
      if (input[j] === "\\" && j + 1 < input.length) {
        j += 2;
        continue;
      }
      hasWildcard ||= input[j] === "*";
      j++;
    }
    const value = input.slice(i, j);
    tokens.push({ type: KEYWORDS.has(value) ? "keyword" : "text", value, hasWildcard });
    i = j;
  }
  return tokens;
}

// --- Parser ----------------------------------------------------------------------------------

/** A path element, e.g. `custom_keys` or `"my key"`. */
interface PathElement {
  value: string;
  quoted: boolean;
  hasWildcard?: boolean;
}

type Operand =
  | { kind: "path"; elements: PathElement[] }
  | { kind: "function"; name: string }
  | { kind: "composite" };

type Node =
  | { kind: "and"; items: Node[] }
  | { kind: "or"; items: Node[] }
  | { kind: "sequence"; items: Node[] }
  | { kind: "not" }
  | { kind: "restriction"; lhs: Operand; comparator?: string; rhs?: Operand };

// Recursive descent parser for the AIP-160 grammar with the API's legacy operator precedence,
// where OR binds tighter than AND (`a AND b OR c` means `a AND (b OR c)`).
class Parser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): Node {
    const node = this.expression();
    const extra = this.peek();
    if (extra) {
      throw new FilterSyntaxError(
        extra.type === ")" ? "unbalanced parentheses." : `unexpected '${extra.value}'.`,
      );
    }
    return node;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token | undefined {
    return this.tokens[this.pos++];
  }

  private isKeyword(value: string): boolean {
    const token = this.peek();
    return token?.type === "keyword" && token.value === value;
  }

  private expression(): Node {
    const items = [this.sequence()];
    while (this.isKeyword("AND")) {
      this.next();
      items.push(this.sequence());
    }
    return items.length === 1 ? items[0] : { kind: "and", items };
  }

  private sequence(): Node {
    const items = [this.factor()];
    for (let t = this.peek(); t && t.type !== ")" && t.type !== ","; t = this.peek()) {
      if (t.type === "keyword" && t.value !== "NOT") {
        break;
      }
      items.push(this.factor());
    }
    return items.length === 1 ? items[0] : { kind: "sequence", items };
  }

  private factor(): Node {
    const items = [this.term()];
    while (this.isKeyword("OR")) {
      this.next();
      items.push(this.term());
    }
    return items.length === 1 ? items[0] : { kind: "or", items };
  }

  private term(): Node {
    const token = this.peek();
    if (token?.type === "-" || (token?.type === "keyword" && token.value === "NOT")) {
      this.next();
      this.primitive();
      return { kind: "not" };
    }
    return this.primitive();
  }

  private primitive(): Node {
    if (this.peek()?.type === "(") {
      this.next();
      const node = this.expression();
      this.expect(")");
      return node;
    }
    const lhs = this.comparable();
    const token = this.peek();
    if (token?.type !== "comparator") {
      return { kind: "restriction", lhs };
    }
    this.next();
    return { kind: "restriction", lhs, comparator: token.value, rhs: this.arg() };
  }

  private arg(): Operand {
    if (this.peek()?.type === "(") {
      this.next();
      this.expression();
      this.expect(")");
      return { kind: "composite" };
    }
    return this.comparable();
  }

  private comparable(): Operand {
    const elements = [this.pathElement(/* allowKeyword= */ false)];
    if (this.peek()?.type === "(" && !elements[0].quoted) {
      this.next();
      for (let depth = 1; depth > 0; ) {
        const token = this.next();
        if (!token) {
          throw new FilterSyntaxError("unbalanced parentheses.");
        }
        depth += token.type === "(" ? 1 : token.type === ")" ? -1 : 0;
      }
      return { kind: "function", name: elements[0].value };
    }
    while (this.peek()?.type === ".") {
      this.next();
      elements.push(this.pathElement(/* allowKeyword= */ true));
    }
    return { kind: "path", elements };
  }

  private pathElement(allowKeyword: boolean): PathElement {
    const token = this.next();
    if (token?.type === "text" || (allowKeyword && token?.type === "keyword")) {
      return { value: token.value, quoted: false, hasWildcard: token.hasWildcard };
    }
    if (token?.type === "string") {
      return { value: token.value, quoted: true, hasWildcard: token.hasWildcard };
    }
    if (!token) {
      throw new FilterSyntaxError("the expression ends unexpectedly.");
    }
    if (token.type === ")") {
      throw new FilterSyntaxError("unbalanced parentheses.");
    }
    throw new FilterSyntaxError(`unexpected '${token.value}'.`);
  }

  private expect(type: TokenType): void {
    const token = this.next();
    if (token?.type !== type) {
      throw new FilterSyntaxError(type === ")" ? "unbalanced parentheses." : `expected '${type}'.`);
    }
  }
}

// --- Semantic checks (mirroring the API's FilterExpressionParser) ----------------------------

interface CheckOptions {
  /** Why `crashlytics_session_id` is rejected, or undefined if it is supported. */
  sessionIdUnsupportedReason?: string;
}

/** A parsed restriction on a single field. */
interface Clause {
  /** `custom_keys.<key>` or `crashlytics_session_id`. */
  field: string;
}

const COMPARATOR_HINTS: Record<string, string> = {
  "!=": "negation is not supported",
  "<": "range comparisons are not supported",
  "<=": "range comparisons are not supported",
  ">": "range comparisons are not supported",
  ">=": "range comparisons are not supported",
  "=~": "regular expressions are not supported",
  "!~": "regular expressions are not supported",
  "~": "regular expressions are not supported",
};

function checkSupported(node: Node, options: CheckOptions): string | undefined {
  try {
    if (node.kind === "and") {
      checkConjunction(flatten(node, "and"), options);
    } else if (node.kind === "or") {
      checkDisjunction(flatten(node, "or"), options);
    } else {
      checkTerm(node, options);
    }
    return undefined;
  } catch (err: unknown) {
    if (err instanceof FilterSyntaxError) {
      return err.message;
    }
    throw err;
  }
}

// The API may reject redundant nesting such as `(a AND b) AND c`. Flatten it rather than risk
// rejecting an expression the API accepts.
function flatten(node: Node, kind: "and" | "or"): Node[] {
  return node.kind === kind ? node.items.flatMap((item) => flatten(item, kind)) : [node];
}

function checkConjunction(items: Node[], options: CheckOptions): void {
  const seen = new Set<string>();
  for (const item of items) {
    const clause =
      item.kind === "or"
        ? checkDisjunction(flatten(item, "or"), options)
        : checkTerm(item, options);
    if (seen.has(clause.field)) {
      throw new FilterSyntaxError(
        `'${clause.field}' appears more than once in an AND expression. Use OR to match several ` +
          `values of the same field, e.g. '${clause.field} = "a" OR ${clause.field} = "b"'.`,
      );
    }
    seen.add(clause.field);
  }
}

function checkDisjunction(items: Node[], options: CheckOptions): Clause {
  let first: Clause | undefined;
  for (const item of items) {
    if (item.kind === "and") {
      throw new FilterSyntaxError(
        "AND cannot be nested inside OR. OR is only supported between values of the same field, " +
          "and AND combines different fields, e.g. " +
          `'custom_keys.a = "1" AND (custom_keys.b = "2" OR custom_keys.b = "3")'.`,
      );
    }
    const clause = checkTerm(item, options);
    if (first && first.field !== clause.field) {
      throw new FilterSyntaxError(
        `OR cannot combine different fields ('${first.field}' and '${clause.field}'). ` +
          `OR is only supported between values of the same field; use AND to combine different ` +
          `fields, e.g. '${first.field} = "a" AND ${clause.field} = "b"'.`,
      );
    }
    first ??= clause;
  }
  return first as Clause;
}

function checkTerm(node: Node, options: CheckOptions): Clause {
  switch (node.kind) {
    case "not":
      throw new FilterSyntaxError(
        "negation (NOT or '-') is not supported. Filter on the values you want to include instead.",
      );
    case "sequence":
      throw new FilterSyntaxError(
        "terms must be joined with an uppercase AND or OR" +
          (node.items.some(isSingleQuotedText)
            ? `, and values must use double quotes (e.g. custom_keys.env = "prod").`
            : ` (e.g. 'custom_keys.a = "1" AND custom_keys.b = "2"').`),
      );
    case "and":
    case "or":
      // Parenthesized groups are flattened by the caller; anything left here is nested.
      throw new FilterSyntaxError(
        "AND cannot be nested inside OR. OR is only supported between values of the same field.",
      );
    case "restriction":
      return checkRestriction(node, options);
  }
}

function isSingleQuotedText(node: Node): boolean {
  if (node.kind !== "restriction") {
    return false;
  }
  return [node.lhs, node.rhs].some(
    (operand) =>
      operand?.kind === "path" && operand.elements.some((e) => !e.quoted && e.value.includes("'")),
  );
}

function checkRestriction(
  node: Extract<Node, { kind: "restriction" }>,
  options: CheckOptions,
): Clause {
  const field = checkField(node.lhs, options);
  const { comparator, rhs } = node;
  if (!comparator || !rhs) {
    throw new FilterSyntaxError(
      `'${field}' is missing a comparator and value, e.g. '${field} = "value"'` +
        (field === SESSION_ID_FIELD ? "." : ` or '${field}:*'.`),
    );
  }
  if (!SUPPORTED_COMPARATORS.has(comparator)) {
    const hint = COMPARATOR_HINTS[comparator] ?? "it is not supported";
    throw new FilterSyntaxError(
      `unsupported comparator '${comparator}' in '${field} ${comparator} ...' (${hint}). ` +
        `Only '=' (equals) and ':' (has) are supported.`,
    );
  }
  if (rhs.kind !== "path") {
    throw new FilterSyntaxError(
      `the value for '${field}' must be a literal such as "value". To match several values, ` +
        `use OR, e.g. '${field} = "a" OR ${field} = "b"'.`,
    );
  }
  if (rhs.elements.length !== 1) {
    // An unquoted value containing dots, e.g. 1.2.3; leave it to the API.
    return { field };
  }
  const value = rhs.elements[0];
  if (field === SESSION_ID_FIELD) {
    if (!value.value) {
      throw new FilterSyntaxError(`the '${SESSION_ID_FIELD}' value must not be empty.`);
    }
    if (value.hasWildcard) {
      throw new FilterSyntaxError(`wildcards are not supported for '${SESSION_ID_FIELD}'.`);
    }
    return { field };
  }
  const isPresenceCheck = comparator === ":" && value.value === "*";
  if (!isPresenceCheck && value.hasWildcard) {
    throw new FilterSyntaxError(
      `wildcards are not supported in custom key values. Use '${field}:*' to match events ` +
        `that set the key to any value.`,
    );
  }
  return { field };
}

function checkField(lhs: Operand, options: CheckOptions): string {
  const describe = (): string =>
    lhs.kind === "path"
      ? lhs.elements.map((e) => (e.quoted ? `"${e.value}"` : e.value)).join(".")
      : lhs.kind === "function"
        ? `${lhs.name}(...)`
        : "(...)";
  const supported = options.sessionIdUnsupportedReason
    ? `Only '${CUSTOM_KEYS_FIELD}.<key>' is supported`
    : `Supported fields are '${CUSTOM_KEYS_FIELD}.<key>' and '${SESSION_ID_FIELD}'`;
  if (lhs.kind !== "path") {
    throw new FilterSyntaxError(`unsupported field '${describe()}'. ${supported}.`);
  }
  const [head, ...rest] = lhs.elements;
  if (rest.length === 0) {
    if (!head.quoted && head.value === SESSION_ID_FIELD) {
      if (options.sessionIdUnsupportedReason) {
        throw new FilterSyntaxError(options.sessionIdUnsupportedReason);
      }
      return SESSION_ID_FIELD;
    }
    if (head.value === CUSTOM_KEYS_FIELD) {
      throw new FilterSyntaxError(
        `'${CUSTOM_KEYS_FIELD}' must be followed by a key name, e.g. '${CUSTOM_KEYS_FIELD}.env'.`,
      );
    }
    const suggestion =
      head.quoted || head.value.includes("'")
        ? ""
        : ` Did you mean '${CUSTOM_KEYS_FIELD}.${head.value}'?`;
    throw new FilterSyntaxError(`unsupported field '${describe()}'. ${supported}.${suggestion}`);
  }
  if (head.value !== CUSTOM_KEYS_FIELD) {
    throw new FilterSyntaxError(`unsupported field '${describe()}'. ${supported}.`);
  }
  if (rest.length > 1) {
    const key = rest.map((e) => e.value).join(".");
    throw new FilterSyntaxError(
      `custom key names containing '.' must be quoted, e.g. '${CUSTOM_KEYS_FIELD}."${key}"'.`,
    );
  }
  if (!rest[0].value) {
    throw new FilterSyntaxError("the custom key name must not be empty.");
  }
  // Identify the key by its unquoted name, as the API does: custom_keys."env" is custom_keys.env.
  return `${CUSTOM_KEYS_FIELD}.${rest[0].value}`;
}
