import { existsSync, readdirSync, statSync, readFileSync } from "fs-extra";
import ignorePkg from "ignore";
import * as _ from "lodash";
import * as minimatch from "minimatch";
import { join, relative, resolve, sep } from "path";
import { FirebaseError, getErrMsg, getError } from "./error";

export interface ReaddirRecursiveOpts {
  // The directory to recurse.
  path: string;
  // Array of glob patterns representing files and folders to ignore.
  // Note: The matching behavior changes depending on the supportGitIgnore option.
  ignoreStrings?: string[];
  // When true, ignoreStrings are matched using the GitIgnore spec rules (supporting negations and scope priorities)
  // and local nested .gitignore files are discovered and stacked automatically.
  // When false or undefined, ignoreStrings are matched flatly using simple minimatch wildcard globs.
  supportGitIgnore?: boolean;
  // With supportGitIgnore, also apply the .gitignore files in this directory and in each directory
  // between it and `path`, the way git applies a repository's .gitignore files to its subdirectories.
  // It must be `path` or a directory above it.
  gitIgnoreRoot?: string;
  // Files in the ignore array to include.
  include?: string[];
  // Maximum depth to recurse.
  maxDepth?: number;
  // Ignore symlinked files or directories when traversing.
  ignoreSymlinks?: boolean;
}

export interface ReaddirRecursiveFile {
  name: string;
  mode: number;
}

export interface GitIgnoreState {
  dirPath: string;
  ignore: ReturnType<typeof ignorePkg>;
}

/**
 * Reads the rules in `dirPath`'s .gitignore file. Throws if it can't be read: skipping it could
 * upload files that the user meant to leave out.
 */
function readGitIgnore(dirPath: string): GitIgnoreState {
  const gitIgnorePath = join(dirPath, ".gitignore");
  try {
    const lines = readFileSync(gitIgnorePath)
      .toString()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => !line.startsWith("#") && line !== "");
    return { dirPath, ignore: ignorePkg().add(lines) };
  } catch (err: unknown) {
    throw new FirebaseError(`Could not read ${gitIgnorePath}: ${getErrMsg(err)}`, {
      original: getError(err),
    });
  }
}

/**
 * Returns the .gitignore rules of `root` and of each directory between it and `dir`, outermost
 * first. `dir`'s own .gitignore isn't included, since readdirRecursiveHelper reads it.
 */
function parentGitIgnores(root: string, dir: string): GitIgnoreState[] {
  const folders = relative(root, dir).split(sep).filter(Boolean);
  const states: GitIgnoreState[] = [];
  for (let depth = 0; depth < folders.length; depth++) {
    const ancestor = join(root, ...folders.slice(0, depth));
    const gitIgnorePath = join(ancestor, ".gitignore");
    if (!existsSync(gitIgnorePath) || !statSync(gitIgnorePath).isFile()) {
      continue;
    }
    states.push(readGitIgnore(ancestor));
  }
  return states;
}

async function readdirRecursiveHelper(options: {
  path: string;
  filter: (p: string, isDir: boolean, gitIgnoreStack?: GitIgnoreState[]) => boolean;
  maxDepth: number;
  ignoreSymlinks: boolean;
  supportGitIgnore?: boolean;
  gitIgnoreStack?: GitIgnoreState[];
}): Promise<ReaddirRecursiveFile[]> {
  const dirContents = readdirSync(options.path, { withFileTypes: true });

  let currentGitIgnoreStack = options.gitIgnoreStack || [];
  // Load and stack directory-specific .gitignore rules if supportGitIgnore is enabled
  if (options.supportGitIgnore) {
    if (dirContents.find((n) => n.name === ".gitignore")?.isFile()) {
      currentGitIgnoreStack = [...currentGitIgnoreStack, readGitIgnore(options.path)];
    }
  }
  const filteredPaths = dirContents
    .filter((n) => !options.ignoreSymlinks || !n.isSymbolicLink())
    .filter(
      (n) => !options.filter(join(options.path, n.name), n.isDirectory(), currentGitIgnoreStack),
    )
    .map((n) => join(options.path, n.name));
  const filePromises: Array<Promise<ReaddirRecursiveFile | ReaddirRecursiveFile[]>> = [];
  for (const p of filteredPaths) {
    const fstat = statSync(p);
    if (fstat.isFile()) {
      filePromises.push(Promise.resolve({ name: p, mode: fstat.mode }));
    }
    if (!fstat.isDirectory()) {
      continue;
    }
    if (options.maxDepth > 1) {
      filePromises.push(
        readdirRecursiveHelper({
          path: p,
          filter: options.filter,
          maxDepth: options.maxDepth - 1,
          ignoreSymlinks: options.ignoreSymlinks,
          supportGitIgnore: options.supportGitIgnore,
          gitIgnoreStack: currentGitIgnoreStack,
        }),
      );
    }
  }

  const files = await Promise.all(filePromises);
  let flatFiles = _.flattenDeep(files);
  flatFiles = flatFiles.filter((f) => f !== null);
  return flatFiles;
}

/**
 * Builds a matcher for `functions.ignore` style globs. A path is ignored if a glob
 * matches it relative to `baseDir` or as given, so globs naming folders above
 * `baseDir` keep matching.
 */
export function createIgnoreMatcher(
  baseDir: string,
  globs: string[],
): (p: string, isDir?: boolean) => boolean {
  const mmopts = { matchBase: true, dot: true };
  // @types/minimatch leaves out match's `partial` argument, which minimatch 3 supports.
  const rules = globs.map(
    (glob) =>
      new minimatch.Minimatch(glob, mmopts) as minimatch.IMinimatch & {
        match(f: string, partial?: boolean): boolean;
      },
  );
  return (p: string, isDir?: boolean) => {
    const relPath = relative(resolve(baseDir), resolve(p));
    // chokidar also tests the watched directory itself, which must never be ignored.
    if (!relPath) {
      return false;
    }
    // Callers skip the contents of an ignored directory, so a negated glob only ignores a
    // directory that nothing inside could match (minimatch's partial match).
    return rules.some((rule) =>
      rule.negate
        ? rule.match(relPath, !!isDir) && rule.match(p, !!isDir)
        : rule.match(relPath) || rule.match(p),
    );
  };
}

/**
 * Recursively read a directory.
 * @param options options object.
 * @return array of files that match.
 */
export async function readdirRecursive(
  options: ReaddirRecursiveOpts,
): Promise<ReaddirRecursiveFile[]> {
  const isIgnored = createIgnoreMatcher(options.path, options.ignoreStrings || []);
  const filter = (
    targetPath: string,
    isDir: boolean,
    gitIgnoreStack: GitIgnoreState[] = [],
  ): boolean => {
    if (options.supportGitIgnore) {
      let ignored = false;
      // Loop in reverse (from deepest subdirectory to root) so that local subdirectory
      // rules take precedence and override any parent directory rules.
      for (let i = gitIgnoreStack.length - 1; i >= 0; i--) {
        const state = gitIgnoreStack[i];
        const relPath = relative(state.dirPath, targetPath);
        const result = state.ignore.test(relPath);
        // Check both properties since:
        // - result.ignored = true means the path is explicitly ignored (e.g. matches "*.txt").
        // - result.unignored = true means the path is explicitly un-ignored via a negation rule (e.g. matches "!foo.txt").
        // - both = false means no rules matched in this scope (so we should proceed to check parent directories).
        if (result.ignored || result.unignored) {
          ignored = result.ignored;
          break;
        }
      }
      return ignored;
    }
    return isIgnored(targetPath, isDir);
  };

  const initialGitIgnoreStack: GitIgnoreState[] = [];
  if (options.supportGitIgnore) {
    initialGitIgnoreStack.push({
      dirPath: options.path,
      ignore: ignorePkg().add(options.ignoreStrings || []),
    });
    // Rules from .gitignore files above `path` rank between ignoreStrings and `path`'s own
    // .gitignore, as they would in a walk that started at gitIgnoreRoot.
    if (options.gitIgnoreRoot) {
      initialGitIgnoreStack.push(...parentGitIgnores(options.gitIgnoreRoot, options.path));
    }
  }

  const maxDepth = options.maxDepth && options.maxDepth > 0 ? options.maxDepth : Infinity;
  return await readdirRecursiveHelper({
    path: options.path,
    filter: filter,
    maxDepth,
    ignoreSymlinks: !!options.ignoreSymlinks,
    supportGitIgnore: options.supportGitIgnore,
    gitIgnoreStack: initialGitIgnoreStack,
  });
}
