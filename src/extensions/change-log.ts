import { marked } from "marked";
import * as path from "path";
import { markedTerminal } from "marked-terminal";

import { readFile } from "./localHelper";

marked.use(markedTerminal() as any);

const EXTENSIONS_CHANGELOG = "CHANGELOG.md";
// Simplifed version of https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string
const VERSION_LINE_REGEX =
  /##.+?(\d+\.\d+\.\d+(?:-((\d+|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(\d+|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?).*/;

/**
 * getLocalChangelog checks directory for a CHANGELOG.md, and parses it into a map of
 * version to release notes for that version.
 * @param directory The directory to check for
 * @returns
 */
export function getLocalChangelog(directory: string): Record<string, string> {
  const rawChangelog = readFile(path.resolve(directory, EXTENSIONS_CHANGELOG));
  return parseChangelog(rawChangelog);
}

// Exported for testing.
export function parseChangelog(rawChangelog: string): Record<string, string> {
  const changelog: Record<string, string> = {};
  let currentVersion = "";
  for (const line of rawChangelog.split("\n")) {
    const matches = line.match(VERSION_LINE_REGEX);
    if (matches) {
      currentVersion = matches[1]; // The first capture group is the SemVer.
    } else if (currentVersion) {
      // Throw away lines that aren't under a specific version.
      if (!changelog[currentVersion]) {
        changelog[currentVersion] = line;
      } else {
        changelog[currentVersion] += `\n${line}`;
      }
    }
  }
  return changelog;
}
