import { expect } from "chai";

import { FirebaseError } from "../error";
import {
  FILTER_EXPRESSION_SYNTAX_HINT,
  FilterExpressionOptions,
  validateFilterExpression,
} from "./filterExpression";

const ANDROID_APP_ID = "1:1234567890:android:abcdef1234567890";
const IOS_APP_ID = "1:1234567890:ios:abcdef1234567890";
const WEB_APP_ID = "1:1234567890:web:abcdef1234567890";

function errorFor(expression: string, options: FilterExpressionOptions = {}): string {
  try {
    validateFilterExpression(expression, options);
  } catch (err: unknown) {
    expect(err).to.be.instanceOf(FirebaseError);
    return (err as FirebaseError).message;
  }
  throw new Error(`Expected '${expression}' to be rejected`);
}

describe("validateFilterExpression", () => {
  it("should treat undefined and blank expressions as no filter", () => {
    expect(validateFilterExpression(undefined)).to.be.undefined;
    expect(validateFilterExpression("")).to.be.undefined;
    expect(validateFilterExpression("   ")).to.be.undefined;
  });

  it("should return the trimmed expression when it is valid", () => {
    expect(validateFilterExpression('  custom_keys.env = "prod"  ')).to.equal(
      'custom_keys.env = "prod"',
    );
  });

  describe("expressions accepted by the API", () => {
    const valid: Array<[string, FilterExpressionOptions?]> = [
      ['custom_keys.env = "prod"'],
      ['custom_keys.env="prod"'],
      ["custom_keys.env = prod"],
      ['custom_keys.env:"prod"'],
      ["custom_keys.env:prod"],
      ["custom_keys.experiment_id:*"],
      ['custom_keys.experiment_id:"*"'],
      ['custom_keys.user-tier = "gold"'],
      ['custom_keys."my key" = "a b"'],
      ['custom_keys."a.b" = "1"'],
      ['"custom_keys".env = "prod"'],
      ['custom_keys.env = "prod" AND custom_keys.role = "admin"'],
      ['custom_keys.env = "prod" OR custom_keys.env = "staging"'],
      ['custom_keys.env = "prod" OR custom_keys.env:*'],
      ['custom_keys.env = "prod" OR custom_keys."env" = "staging"'],
      ['custom_keys.role = "admin" AND (custom_keys.env = "prod" OR custom_keys.env = "staging")'],
      // OR binds tighter than AND: this is a AND (b OR b).
      ['custom_keys.a = "1" AND custom_keys.b = "2" OR custom_keys.b = "3"'],
      ['(custom_keys.env = "prod")'],
      ["custom_keys.version = 3.14"],
      ["custom_keys.version = 1.2.3"],
      ["custom_keys.ratio = .5"],
      ["custom_keys.count = -1"],
      ['custom_keys.msg = "say \\"hi\\""'],
      ['custom_keys.glob = "a\\*b"'],
      ["custom_keys.env = 'prod'"],
      ['custom_keys.env = "prod" -- trailing comment'],
      ['custom_keys.AND = "1"'],
      ['crashlytics_session_id = "session-123"', { appId: ANDROID_APP_ID }],
      ["crashlytics_session_id:session_123", { appId: IOS_APP_ID }],
      [
        'crashlytics_session_id = "sid-1" OR crashlytics_session_id:"sid-2"',
        { appId: ANDROID_APP_ID },
      ],
      [
        '(crashlytics_session_id = "sid-1" OR crashlytics_session_id = "sid-2") AND ' +
          '(custom_keys.level = "vip" OR custom_keys.level = "enterprise")',
        { appId: ANDROID_APP_ID },
      ],
      [
        'crashlytics_session_id = "sid-1" AND custom_keys.level = "vip" AND custom_keys.region:*',
        { appId: ANDROID_APP_ID },
      ],
      ['custom_keys.env = "prod"', { appId: WEB_APP_ID, report: "topVersions" }],
      ['custom_keys.env = "prod"', { appId: WEB_APP_ID, report: "appSummary" }],
      ['custom_keys.env = "prod"', { appId: "1:1234567890:unknown:abc", report: "topVersions" }],
    ];
    for (const [expression, options] of valid) {
      it(`should accept ${expression}${options?.appId ? ` for ${options.appId}` : ""}`, () => {
        expect(() => validateFilterExpression(expression, options)).to.not.throw();
      });
    }
  });

  describe("expressions rejected by the API", () => {
    const invalid: Array<[string, string, FilterExpressionOptions?]> = [
      ['custom_keys.env != "x"', "unsupported comparator '!=' in 'custom_keys.env != ...'"],
      ['custom_keys.count > "1"', "unsupported comparator '>'"],
      ['custom_keys.count >= "1"', "unsupported comparator '>='"],
      ['custom_keys.count < "1"', "unsupported comparator '<'"],
      ['custom_keys.count <= "1"', "unsupported comparator '<='"],
      ['custom_keys.env =~ "p.*"', "unsupported comparator '=~'"],
      ['custom_keys.env !~ "p.*"', "unsupported comparator '!~'"],
      ['custom_keys.env ~ "p"', "unsupported comparator '~'"],
      [
        'custom_keys.a = "1" OR custom_keys.b = "2"',
        "OR cannot combine different fields ('custom_keys.a' and 'custom_keys.b')",
      ],
      [
        'crashlytics_session_id = "sid-1" OR custom_keys.level = "vip"',
        "OR cannot combine different fields ('crashlytics_session_id' and 'custom_keys.level')",
        { appId: ANDROID_APP_ID },
      ],
      [
        '(custom_keys.a = "1" AND custom_keys.b = "2") OR custom_keys.a = "3"',
        "AND cannot be nested inside OR",
      ],
      [
        'custom_keys.a = "1" AND custom_keys.a = "2"',
        "'custom_keys.a' appears more than once in an AND expression",
      ],
      [
        'custom_keys.a:* AND (custom_keys.a = "1" OR custom_keys.a = "2")',
        "'custom_keys.a' appears more than once in an AND expression",
      ],
      [
        'crashlytics_session_id = "sid-1" AND crashlytics_session_id = "sid-2"',
        "'crashlytics_session_id' appears more than once in an AND expression",
        { appId: ANDROID_APP_ID },
      ],
      ['NOT custom_keys.a = "1"', "negation (NOT or '-') is not supported"],
      ["-custom_keys.a:*", "negation (NOT or '-') is not supported"],
      ['custom_keys.a = "1" AND NOT custom_keys.b = "2"', "negation (NOT or '-') is not supported"],
      [
        'custom_keys.a = "1" and custom_keys.b = "2"',
        "terms must be joined with an uppercase AND or OR",
      ],
      [
        'custom_keys.a = "1" custom_keys.b = "2"',
        "terms must be joined with an uppercase AND or OR",
      ],
      ["custom_keys.env = 'two words'", "values must use double quotes"],
      ['custom_keys.env = "prod*"', "wildcards are not supported in custom key values"],
      ["custom_keys.env = *", "wildcards are not supported in custom key values"],
      ['custom_keys.env:"pr*d"', "wildcards are not supported in custom key values"],
      ["custom_keys.env:(prod OR staging)", "the value for 'custom_keys.env' must be a literal"],
      ["custom_keys.env = lower(prod)", "the value for 'custom_keys.env' must be a literal"],
      ['env = "prod"', "Did you mean 'custom_keys.env'?"],
      ['platform = "ANDROID"', "unsupported field 'platform'"],
      ['session_id = "sid-1"', "unsupported field 'session_id'"],
      ['"custom_keys.env" = "prod"', "unsupported field '\"custom_keys.env\"'"],
      ['customkeys.env = "prod"', "unsupported field 'customkeys.env'"],
      ['lower(custom_keys.env) = "prod"', "unsupported field 'lower(...)'"],
      ['custom_keys = "prod"', "'custom_keys' must be followed by a key name"],
      [
        'custom_keys.a.b = "1"',
        `custom key names containing '.' must be quoted, e.g. 'custom_keys."a.b"'`,
      ],
      ['custom_keys."" = "1"', "the custom key name must not be empty"],
      ["custom_keys.env", "'custom_keys.env' is missing a comparator and value"],
      ["prod", "unsupported field 'prod'"],
      ['custom_keys.env = "prod', 'unterminated string "prod; add a closing double quote (").'],
      ['(custom_keys.env = "prod"', "unbalanced parentheses"],
      ['custom_keys.env = "prod")', "unbalanced parentheses"],
      ['custom_keys.env = "prod" AND', "the expression ends unexpectedly"],
      ['AND custom_keys.env = "prod"', "unexpected 'AND'"],
      ['custom_keys.env = "prod", custom_keys.role = "x"', "unexpected ','"],
      [
        'crashlytics_session_id = ""',
        "the 'crashlytics_session_id' value must not be empty",
        { appId: ANDROID_APP_ID },
      ],
      [
        "crashlytics_session_id:*",
        "wildcards are not supported for 'crashlytics_session_id'",
        { appId: ANDROID_APP_ID },
      ],
      [
        'crashlytics_session_id != "sid-1"',
        "unsupported comparator '!='",
        { appId: ANDROID_APP_ID },
      ],
      [
        'crashlytics_session_id = "sid-1"',
        "'crashlytics_session_id' is not supported for web apps",
        { appId: WEB_APP_ID },
      ],
      [
        'crashlytics_session_id = "sid-1"',
        "reports only support custom key filters",
        { appId: WEB_APP_ID, report: "topVersions" },
      ],
    ];
    for (const [expression, expected, options] of invalid) {
      it(`should reject ${expression}${options?.appId ? ` for ${options.appId}` : ""}`, () => {
        expect(errorFor(expression, options)).to.include(expected);
      });
    }
  });

  it("should name the flag and append the hint in error messages", () => {
    expect(errorFor('custom_keys.env != "x"', { name: "--filter", hint: "See --help." })).to.equal(
      "Invalid --filter: unsupported comparator '!=' in 'custom_keys.env != ...' (negation is not " +
        "supported). Only '=' (equals) and ':' (has) are supported.\nSee --help.",
    );
    expect(
      errorFor('custom_keys.a = "1" OR custom_keys.b = "2"', {
        name: "filterExpression",
        hint: FILTER_EXPRESSION_SYNTAX_HINT,
      }),
    ).to.equal(
      "Invalid filterExpression: OR cannot combine different fields ('custom_keys.a' and " +
        "'custom_keys.b'). OR is only supported between values of the same field; use AND to " +
        `combine different fields, e.g. 'custom_keys.a = "a" AND custom_keys.b = "b"'.\n` +
        FILTER_EXPRESSION_SYNTAX_HINT,
    );
  });

  describe("report filters", () => {
    it("should reject filters for reports on Android and Apple apps", () => {
      for (const appId of [ANDROID_APP_ID, IOS_APP_ID]) {
        expect(
          errorFor('custom_keys.env = "prod"', { appId, report: "topVersions", name: "--filter" }),
        ).to.equal(
          `--filter is only supported for web apps, but ${appId} is an Android or Apple app.`,
        );
      }
    });

    it("should reject filters for the topIssues report", () => {
      expect(
        errorFor('custom_keys.env = "prod"', {
          appId: WEB_APP_ID,
          report: "topIssues",
          name: "--filter",
        }),
      ).to.equal("--filter is not supported for the topIssues report.");
    });

    it("should not check platform or report when the filter is blank", () => {
      expect(validateFilterExpression(" ", { appId: ANDROID_APP_ID, report: "topIssues" })).to.be
        .undefined;
    });
  });
});
