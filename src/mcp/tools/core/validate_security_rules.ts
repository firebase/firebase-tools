import { z } from "zod";
import { tool } from "../../tool";
import { checkFeatureActive, mcpError, toContent } from "../../util";
import { testRuleset } from "../../../gcp/rules";
import { isAbsolute, relative, resolve, sep } from "path";
import { updateRules } from "../../../rtdb";
import { getErrMsg } from "../../../error";
import { getDefaultDatabaseInstance } from "../../../getDefaultDatabaseInstance";
import { McpContext } from "../../types";

interface SourcePosition {
  fileName?: string;
  line?: number;
  column?: number;
  currentOffset?: number;
  endOffset?: number;
}

interface Issue {
  sourcePosition: SourcePosition;
  description: string;
  severity: string;
}

function formatRulesetIssues(issues: Issue[], rulesSource: string): string {
  const sourceLines = rulesSource.split("\n");
  const formattedOutput: string[] = [];

  for (const issue of issues) {
    const { sourcePosition, description, severity } = issue;

    let issueString = `${severity}: ${description} [Ln ${sourcePosition.line}, Col ${sourcePosition.column}]`;

    if (sourcePosition.line) {
      const lineIndex = sourcePosition.line - 1;
      if (lineIndex >= 0 && lineIndex < sourceLines.length) {
        const errorLine = sourceLines[lineIndex];
        issueString += `\n\`\`\`\n${errorLine}`;

        if (
          sourcePosition.column &&
          sourcePosition.currentOffset &&
          sourcePosition.endOffset &&
          sourcePosition.column > 0 &&
          sourcePosition.endOffset > sourcePosition.currentOffset
        ) {
          const startColumnOnLine = sourcePosition.column - 1;
          const errorTokenLength = sourcePosition.endOffset - sourcePosition.currentOffset;

          if (
            startColumnOnLine >= 0 &&
            errorTokenLength > 0 &&
            startColumnOnLine <= errorLine.length
          ) {
            const padding = " ".repeat(startColumnOnLine);
            const carets = "^".repeat(errorTokenLength);
            issueString += `\n${padding}${carets}\n\`\`\``;
          }
        }
      }
    }
    formattedOutput.push(issueString);
  }
  return formattedOutput.join("\n\n");
}

export const validate_security_rules = tool(
  "core",
  {
    name: "validate_security_rules",
    description:
      "Use this to check Firebase Security Rules for Firestore, Storage, or Realtime Database for syntax and validation errors.",
    humanReadableDescription:
      "Validate syntax and check for errors in Firestore, Storage, or Realtime Database security rules.",
    inputSchema: z.object({
      type: z.enum(["firestore", "storage", "rtdb"]),
      source: z
        .string()
        .optional()
        .describe("The rules source code to check. Provide either this or a path."),
      source_file: z
        .string()
        .optional()
        .describe(
          "A file path, relative to the project root, to a file containing the rules source you want to validate. Provide this or source, not both.",
        ),
    }),
    annotations: {
      title: "Validate Firebase Security Rules",
      readOnlyHint: true,
    },
    _meta: {
      requiresProject: true,
      requiresAuth: true,
    },
    isAvailable: async (ctx: McpContext): Promise<boolean> => {
      const [rtdbActive, storageActive, firestoreActive] = await Promise.all([
        checkFeatureActive("database", ctx.projectId, {
          config: ctx.config,
        }),
        checkFeatureActive("storage", ctx.projectId, {
          config: ctx.config,
        }),
        checkFeatureActive("firestore", ctx.projectId, {
          config: ctx.config,
        }),
      ]);
      return rtdbActive || storageActive || firestoreActive;
    },
  },
  async ({ type, source, source_file }, { projectId, config, host }) => {
    let rulesSourceContent: string;
    if (source && source_file) {
      return mcpError("Must supply `source` or `source_file`, not both.");
    } else if (source_file) {
      try {
        // `source_file` is untrusted input (it can reach this tool from a
        // remote MCP client), so confirm it stays within the project directory
        // before reading it. The previous check passed the arguments to
        // `resolve` in the wrong order and only looked for "../", which never
        // matches a resolved path: an absolute path, or one that escapes the
        // project root via "..", would otherwise be read -- and
        // config.readProjectFile() returns an absolute path verbatim.
        // Resolve against the same base `config.readProjectFile` uses, so the
        // guard matches what will actually be read.
        const projectDir = config.projectDir;
        const relativePath = relative(projectDir, resolve(projectDir, source_file));
        if (
          isAbsolute(source_file) ||
          // A Windows drive-relative path (e.g. `C:rules`) is not absolute but
          // can resolve onto another drive; `relative` then returns an absolute
          // path, which means the target is outside the project directory.
          isAbsolute(relativePath) ||
          relativePath === ".." ||
          relativePath.startsWith(".." + sep)
        ) {
          return mcpError("Cannot read files outside of the project directory.");
        }
        rulesSourceContent = config.readProjectFile(source_file);
      } catch (e: any) {
        return mcpError(`Failed to read source_file '${source_file}': ${e.message}`);
      }
    } else if (source) {
      rulesSourceContent = source;
    } else {
      return mcpError("Must supply at least one of `source` or `source_file`.");
    }

    if (type === "rtdb") {
      let instance: string;
      try {
        instance = await getDefaultDatabaseInstance(projectId);
      } catch (e: unknown) {
        return mcpError(
          `Failed to look up the default Realtime Database instance: ${getErrMsg(e)}`,
        );
      }
      if (!instance) {
        return mcpError(`No default Realtime Database instance found for project ${projectId}`);
      }
      try {
        await updateRules(projectId, instance, rulesSourceContent, { dryRun: true });
      } catch (e: unknown) {
        host.logger.debug(`failed to validate rules for instance ${instance}`);
        // TODO: This really should only return an MCP error if we couldn't validate
        // If the rules are invalid, we should return that as content
        return mcpError(getErrMsg(e));
      }
      return toContent("The inputted rules are valid!");
    }

    // Firestore and Storage
    const result = await testRuleset(projectId, [
      { name: "test.rules", content: rulesSourceContent },
    ]);

    if (result.body?.issues?.length) {
      const issues = result.body.issues as unknown as Issue[];
      let out = `Found ${issues.length} issues in rules source:\n\n`;
      out += formatRulesetIssues(issues, rulesSourceContent);
      return toContent(out);
    }

    return toContent("OK: No errors detected.");
  },
);
