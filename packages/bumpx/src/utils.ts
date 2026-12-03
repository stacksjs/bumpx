/* eslint-disable no-console */
import type { FileInfo, PackageJson, ReleaseType } from './types'
import { execSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
// Default import, not `* as`: process's EventEmitter methods (on,
// listeners, removeListener) live on its prototype, so an ESM namespace
// drops them under Node — which the bin's shebang selects.
import process from 'node:process'
import * as readline from 'node:readline'

import { SemVer } from './semver'
export { SemVer, nextBuildNumber } from './semver'

/**
 * Load gitignore patterns from .gitignore file
 */
async function loadGitignorePatterns(dir: string): Promise<string[]> {
  const gitignorePath = join(dir, '.gitignore')
  if (!existsSync(gitignorePath)) {
    return []
  }

  try {
    const content = await readFile(gitignorePath, 'utf-8')
    return content
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'))
  }
  catch {
    return []
  }
}

/**
 * Check if a path should be ignored based on gitignore patterns
 */
function hasGlob(pattern: string): boolean {
  return /[*?[]/.test(pattern)
}

/**
 * Match a gitignore wildcard the way git does, through Bun.Glob.
 *
 * This used to compile the pattern by replacing every asterisk with dot-star
 * and testing the result against the whole relative path. That is wrong twice
 * over: the pattern's own regex metacharacters were never escaped, and the
 * regex was never anchored. The pattern for log files therefore became the
 * regex dot-star-dot-log, whose middle dot matches ANY character, so it
 * matched every path merely CONTAINING "log" - packages/logger,
 * packages/catalog, packages/blog, packages/dialog.
 *
 * It cost stacksjs/stx two published packages. The icon collections
 * iconify-logos and iconify-streamline-logos were dropped from discovery by
 * the root ignore entry for log files and sat 334 releases behind, at 0.2.461
 * while every sibling reached 0.2.795. Nothing failed and nothing was
 * reported: the files were never offered to the version bump, so they were not
 * even counted as skipped.
 *
 * Bun.Glob is already how the rooted branch above matches, and its asterisk
 * stops at a path separator, so a pattern matches a NAME and not a substring
 * of one.
 */
function matchesIgnoreGlob(pattern: string, relativePath: string, isDirectory: boolean, directoryOnly: boolean): boolean {
  const matcher = new Bun.Glob(pattern)
  const segments = relativePath.split('/')

  // A slashless pattern applies to a name at any depth. Matching an ancestor
  // directory ignores everything beneath it, so testing each candidate segment
  // covers the path itself and its parents alike.
  if (!pattern.includes('/')) {
    const candidates = directoryOnly ? segments.slice(0, isDirectory ? undefined : -1) : segments
    return candidates.some(segment => matcher.match(segment))
  }

  // A pattern carrying a slash is relative to the directory whose .gitignore
  // declared it, so test the path and each of its ancestor prefixes.
  const last = segments.length - (directoryOnly && !isDirectory ? 1 : 0)
  for (let length = 1; length <= last; length++) {
    if (matcher.match(segments.slice(0, length).join('/')))
      return true
  }

  return false
}

/**
 * Whether git would ignore the path under these patterns.
 *
 * Git reads an ignore file top to bottom and the LAST pattern that matches a
 * path decides it; a pattern starting with `!` re-includes what an earlier
 * one ignored. This used to hand a negation straight to the matcher with its
 * `!` still on, and Bun.Glob reads a leading `!` as "anything that does NOT
 * match". So `!packages/ts-maps/test/fixtures/*.gz` - one re-included fixture -
 * ignored every other path in the repository, including every workspace
 * manifest. stacksjs/ts-maps v0.5.13 bumped only its root package.json and
 * published nothing: each package was "already published" at the old version.
 *
 * Git also never re-includes a path whose parent directory is ignored, and
 * neither does this: a negation re-includes only the path it names, and only
 * when no directory above it is ignored.
 */
function shouldIgnorePath(fullPath: string, rootDir: string, patterns: string[], isDirectory = false): boolean {
  const relativePath = relative(rootDir, fullPath).split(sep).join('/')

  let ignored = false
  for (const line of patterns) {
    const negated = line.startsWith('!')
    // `\!` and `\#` escape a literal leading character.
    const pattern = negated ? line.slice(1) : line.replace(/^\\([!#])/, '$1')
    if (!pattern)
      continue
    if (negated) {
      if (ignored && matchesIgnorePattern(pattern, relativePath, isDirectory, true) && !ancestorIgnored(relativePath, rootDir, patterns))
        ignored = false
    }
    else if (!ignored && matchesIgnorePattern(pattern, relativePath, isDirectory, false)) {
      ignored = true
    }
  }
  return ignored
}

/** Whether any directory above the path is itself ignored. */
function ancestorIgnored(relativePath: string, rootDir: string, patterns: string[]): boolean {
  const segments = relativePath.split('/')
  for (let length = 1; length < segments.length; length++) {
    if (shouldIgnorePath(join(rootDir, ...segments.slice(0, length)), rootDir, patterns, true))
      return true
  }
  return false
}

/**
 * Whether one (non-negated) ignore pattern matches the path. With `exact`, the
 * pattern must name the path itself rather than one of its ancestors, which is
 * how git applies a negation.
 */
function matchesIgnorePattern(pattern: string, relativePath: string, isDirectory: boolean, exact: boolean): boolean {
  if (exact) {
    const body = pattern.replace(/^\//, '').replace(/\/$/, '')
    if (pattern.endsWith('/') && !isDirectory)
      return false
    const matcher = new Bun.Glob(body)
    if (body.includes('/') || pattern.startsWith('/'))
      return matcher.match(relativePath)
    return matcher.match(relativePath.split('/').pop()!)
  }

  if (pattern.startsWith('/')) {
    const matcher = new Bun.Glob(pattern.slice(1).replace(/\/$/, ''))
    const segments = relativePath.split('/')
    const last = segments.length - (pattern.endsWith('/') && !isDirectory ? 1 : 0)
    for (let length = 1; length <= last; length++) {
      if (matcher.match(segments.slice(0, length).join('/')))
        return true
    }
    return false
  }
  if (pattern.endsWith('/')) {
    // Directory pattern
    const dirPattern = pattern.slice(0, -1)
    if ((isDirectory && relativePath === dirPattern) || relativePath.startsWith(`${dirPattern}/`)) {
      return true
    }
    // Git matches a slashless directory pattern at every depth, including
    // dependency caches such as packages/zig/zig-pkg/.
    const directoryNames = relativePath.split('/').slice(0, isDirectory ? undefined : -1)
    if (!dirPattern.includes('/') && directoryNames.includes(dirPattern))
      return true
    if (hasGlob(dirPattern) && matchesIgnoreGlob(dirPattern, relativePath, isDirectory, true))
      return true
  }
  else {
    // File or directory pattern
    const matchesLiteral = pattern.includes('/')
      ? relativePath === pattern || relativePath.startsWith(`${pattern}/`)
      : relativePath.split('/').includes(pattern)
    if (matchesLiteral) {
      return true
    }
    if (hasGlob(pattern) && matchesIgnoreGlob(pattern, relativePath, isDirectory, false))
      return true
  }

  return false
}

interface IgnoreContext {
  rootDir: string
  patterns: string[]
}

/**
 * Whether the environment announces itself as CI.
 *
 * Every provider sets CI, and the convention every tool follows is that its
 * presence means nobody is watching. `CI=false` and `CI=0` are honoured as
 * opt-outs, since some images set the variable unconditionally.
 */
export function isCiEnvironment(): boolean {
  const ci = process.env.CI
  if (ci === undefined || ci === '')
    return false
  return ci !== 'false' && ci !== '0'
}

/**
 * Check if a string is a valid release type
 */
export function isReleaseType(value: string): value is ReleaseType {
  return ['major', 'minor', 'patch', 'premajor', 'preminor', 'prepatch', 'prerelease', 'pre', 'release', 'build'].includes(value)
}

/**
 * Check if a string is a valid semver version
 */
export function isValidVersion(version: string): boolean {
  try {
    const _ = new SemVer(version)
    return true
  }
  catch {
    return false
  }
}

/**
 * Increment version based on release type or specific version
 */
export function incrementVersion(currentVersion: string, release: string | ReleaseType, preid?: string): string {
  if (isValidVersion(release)) {
    return new SemVer(release).toString()
  }

  if (isReleaseType(release)) {
    const semver = new SemVer(currentVersion)
    return semver.inc(release, preid).toString()
  }

  throw new Error(`Invalid release type or version: ${release}`)
}

/**
 * Find package.json files in the current directory and subdirectories
 */
export async function findPackageJsonFiles(dir: string = process.cwd(), recursive: boolean = false, respectGitignore: boolean = true, inheritedIgnores: readonly IgnoreContext[] = []): Promise<string[]> {
  const packageFiles: string[] = []

  const packageJsonPath = join(dir, 'package.json')
  if (existsSync(packageJsonPath)) {
    packageFiles.push(packageJsonPath)
  }

  if (recursive) {
    try {
      const entries = await readdir(dir)
      const excludedDirs = new Set([
        'node_modules',
        'dist',
        'coverage',
        'lib',
        'out',
        'target',
        '.git',
        '.svn',
        '.hg',
        '.next',
        '.nuxt',
        '.output',
        '.vercel',
        '.netlify',
      ])

      const localPatterns = respectGitignore ? await loadGitignorePatterns(dir) : []
      const ignoreContexts = localPatterns.length ? [...inheritedIgnores, { rootDir: dir, patterns: localPatterns }] : inheritedIgnores

      for (const entry of entries) {
        // Skip hidden directories and common build/output directories
        if (entry.startsWith('.') || excludedDirs.has(entry))
          continue

        const fullPath = join(dir, entry)
        const stats = await stat(fullPath)

        // Check if this path should be ignored by gitignore
        if (respectGitignore && ignoreContexts.some(context => shouldIgnorePath(fullPath, context.rootDir, context.patterns, stats.isDirectory()))) {
          continue
        }

        if (stats.isDirectory()) {
          const subPackages = await findPackageJsonFiles(fullPath, true, respectGitignore, ignoreContexts)
          packageFiles.push(...subPackages)
        }
      }
    }
    catch {
      // Ignore errors when reading directories
    }
  }

  return packageFiles
}

/**
 * Get workspace packages from package.json workspaces field
 */
export async function getWorkspacePackages(rootDir: string = process.cwd(), respectGitignore: boolean = true): Promise<string[]> {
  try {
    const rootPackageJsonPath = join(rootDir, 'package.json')
    if (!existsSync(rootPackageJsonPath)) {
      return []
    }

    const rootPackageJson = readPackageJson(rootPackageJsonPath)
    if (!rootPackageJson.workspaces) {
      return []
    }

    // Handle both array format and object format
    const workspacePatterns = Array.isArray(rootPackageJson.workspaces)
      ? rootPackageJson.workspaces
      : rootPackageJson.workspaces.packages || []

    const workspacePackages = new Set<string>()
    const manifestPattern = (pattern: string) => {
      const directory = pattern.replace(/^\.\//, '').replace(/\/+$/, '')
      return directory === '.' ? 'package.json' : `${directory}/package.json`
    }
    const exclusions = workspacePatterns.filter(pattern => pattern.startsWith('!'))
      .map(pattern => new Bun.Glob(manifestPattern(pattern.slice(1))))
    const gitignorePatterns = respectGitignore ? await loadGitignorePatterns(rootDir) : []

    for (const pattern of workspacePatterns.filter(pattern => !pattern.startsWith('!'))) {
      const glob = new Bun.Glob(manifestPattern(pattern))
      for await (const manifest of glob.scan({ cwd: rootDir, onlyFiles: true, followSymlinks: false, dot: false })) {
        if (manifest.split('/').some(part => part === 'node_modules' || part.startsWith('.')))
          continue
        if (exclusions.some(exclusion => exclusion.match(manifest)))
          continue
        const fullPath = join(rootDir, manifest)
        if (respectGitignore && shouldIgnorePath(fullPath, rootDir, gitignorePatterns))
          continue
        workspacePackages.add(fullPath)
      }
    }

    return [...workspacePackages].sort()
  }
  catch (error) {
    console.warn(`Warning: Failed to get workspace packages: ${error}`)
    return []
  }
}

/**
 * Recursively find additional package files (pantry.json, pantry.jsonc, package.jsonc, build.zig.zon)
 */
async function findAdditionalPackageFiles(
  dir: string,
  respectGitignore: boolean = true,
  inheritedIgnores: readonly IgnoreContext[] = [],
): Promise<string[]> {
  const files: string[] = []

  try {
    const entries = await readdir(dir, { withFileTypes: true })

    // Keep each ignore file's base directory while descending, including the
    // repository's root rules and any more local ignore files.
    const localPatterns = respectGitignore ? await loadGitignorePatterns(dir) : []
    const ignoreContexts = localPatterns.length ? [...inheritedIgnores, { rootDir: dir, patterns: localPatterns }] : inheritedIgnores

    for (const entry of entries) {
      const fullPath = join(dir, entry.name)

      // Skip common directories that should be ignored
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.')) {
          continue
        }

        // The package.json walk beside this one has always honoured
        // .gitignore; this one did not, so `--recursive` reached into ignored
        // trees. In a repo whose .gitignore hides a package cache, that meant
        // bumping the version of every vendored manifest inside it and then
        // handing those paths to `git add`, which refuses ignored paths and
        // failed the entire release.
        if (respectGitignore && ignoreContexts.some(context => shouldIgnorePath(fullPath, context.rootDir, context.patterns, true))) {
          continue
        }

        // Recursively search subdirectories
        const nestedFiles = await findAdditionalPackageFiles(fullPath, respectGitignore, ignoreContexts)
        files.push(...nestedFiles)
      }
      else if (entry.isFile()) {
        // Check for pantry.json, pantry.jsonc, package.jsonc, or build.zig.zon
        if (entry.name === 'pantry.json' || entry.name === 'pantry.jsonc'
          || entry.name === 'package.jsonc' || entry.name === 'build.zig.zon') {
          if (respectGitignore && ignoreContexts.some(context => shouldIgnorePath(fullPath, context.rootDir, context.patterns)))
            continue
          files.push(fullPath)
        }
      }
    }
  }
  catch {
    // Ignore errors reading directory (permission issues, etc.)
  }

  return files
}

/**
 * Find all package.json files, prioritizing workspace-aware discovery
 */
export async function findAllPackageFiles(dir: string = process.cwd(), recursive: boolean = false, respectGitignore: boolean = true): Promise<string[]> {
  const packageFiles: string[] = []

  // Always include the root package.json
  const rootPackageJsonPath = join(dir, 'package.json')
  if (existsSync(rootPackageJsonPath)) {
    packageFiles.push(rootPackageJsonPath)
  }

  // Also check for pantry.json/pantry.jsonc in root
  const rootPantryJsonPath = join(dir, 'pantry.json')
  if (existsSync(rootPantryJsonPath)) {
    packageFiles.push(rootPantryJsonPath)
  }
  const rootPantryJsoncPath = join(dir, 'pantry.jsonc')
  if (existsSync(rootPantryJsoncPath)) {
    packageFiles.push(rootPantryJsoncPath)
  }

  // Also check for package.jsonc in root
  const rootPackageJsoncPath = join(dir, 'package.jsonc')
  if (existsSync(rootPackageJsoncPath)) {
    packageFiles.push(rootPackageJsoncPath)
  }

  // Also check for build.zig.zon in root
  const rootZigZonPath = join(dir, 'build.zig.zon')
  if (existsSync(rootZigZonPath)) {
    packageFiles.push(rootZigZonPath)
  }

  if (recursive) {
    // First try workspace-aware discovery
    const workspacePackages = await getWorkspacePackages(dir, respectGitignore)
    const hasWorkspaces = existsSync(rootPackageJsonPath) && readPackageJson(rootPackageJsonPath).workspaces !== undefined
    if (hasWorkspaces) {
      // Use workspace-defined packages
      for (const packagePath of workspacePackages) {
        if (!packageFiles.includes(packagePath)) {
          packageFiles.push(packagePath)
        }
      }
    }
    else {
      // Fallback to recursive directory search
      const recursivePackages = await findPackageJsonFiles(dir, true, respectGitignore)
      for (const packagePath of recursivePackages) {
        if (!packageFiles.includes(packagePath)) {
          packageFiles.push(packagePath)
        }
      }
    }

    // Also find pantry.json, pantry.jsonc, package.jsonc, and build.zig.zon files recursively
    const additionalFiles = await findAdditionalPackageFiles(dir, respectGitignore)
    for (const filePath of additionalFiles) {
      if (!packageFiles.includes(filePath)) {
        packageFiles.push(filePath)
      }
    }
  }

  return packageFiles
}

/**
 * Read and parse package.json file
 */
export function readPackageJson(filePath: string): PackageJson {
  try {
    const content = readFileSync(filePath, 'utf-8')
    return JSON.parse(content)
  }
  catch (error) {
    throw new Error(`Failed to read package.json at ${filePath}: ${error}`)
  }
}

/**
 * Write package.json file
 */
export function writePackageJson(filePath: string, packageJson: PackageJson): void {
  try {
    const content = `${JSON.stringify(packageJson, null, 2)}\n`
    writeFileSync(filePath, content, 'utf-8')
  }
  catch (error) {
    throw new Error(`Failed to write package.json at ${filePath}: ${error}`)
  }
}

/**
 * Update version in a file (supports various file types)
 */
const SEMVER = String.raw`(\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?)`

/**
 * Patterns that name a version in a file that is not JSON, most specific first.
 *
 * The first allows a TypeScript annotation between the name and the `=`:
 * `export const TRACKER_VERSION: string = '0.1.15'` read as no version at
 * all, so bumpx skipped the file and a release shipped with package.json and
 * the constant disagreeing. It is case-insensitive, which also covers
 * `VERSION = '1.2.3'`, so the separate VERSION pattern is gone. Build
 * metadata is `[a-z0-9.-]`; the old `[a-z0.9\-]` was a typo for it.
 */
const VERSION_PATTERNS: RegExp[] = [
  new RegExp(String.raw`version\s*(?::\s*[A-Za-z_$][\w$.<>[\]| ]*?)?\s*[:=]\s*['"]?${SEMVER}['"]?`, 'i'),
  new RegExp(String.raw`^${SEMVER}$`, 'm'),
]

/** The version a non-JSON file declares, or undefined when it names none. */
export function detectVersionInText(content: string): string | undefined {
  for (const pattern of VERSION_PATTERNS) {
    const match = content.match(pattern)
    if (match)
      return match[1]
  }
  return undefined
}

export function updateVersionInFile(filePath: string, oldVersion: string, newVersion: string, forceUpdate: boolean = false, dryRun: boolean = false): FileInfo {
  try {
    const content = readFileSync(filePath, 'utf-8')
    const isPackageJson = filePath.endsWith('package.json') || filePath.endsWith('package.jsonc')
    const isPantryJson = filePath.endsWith('pantry.json') || filePath.endsWith('pantry.jsonc')
    const isJsonc = filePath.endsWith('.jsonc')
    const isZigZon = filePath.endsWith('build.zig.zon')

    let newContent: string = content
    let updated = false

    if (isZigZon) {
      // Handle Zig build.zig.zon files
      // Format: .version = "0.0.0",
      const declaredVersion = forceUpdate
        ? content.match(/\.version\s*=\s*"([^"]+)"/)?.[1] ?? oldVersion
        : oldVersion
      const versionRegex = new RegExp(
        `(\\.version\\s*=\\s*")${declaredVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}("\\s*,)`,
        'g',
      )
      if (content.match(versionRegex) || forceUpdate) {
        newContent = content.replace(versionRegex, `$1${newVersion}$2`)
        updated = true
      }
    }
    else if (isPackageJson || isPantryJson) {
      // For JSONC files, we need to strip comments before parsing
      let jsonContent = content
      if (isJsonc) {
        // Simple comment removal (handles // and /* */ comments)
        jsonContent = content
          .replace(/\/\*[\s\S]*?\*\//g, '') // Remove /* */ comments
          .replace(/\/\/.*/g, '') // Remove // comments
      }

      const packageJson = JSON.parse(jsonContent)
      const declaredVersion = forceUpdate ? String(packageJson.version) : oldVersion
      if (packageJson.version === oldVersion || forceUpdate) {
        packageJson.version = newVersion

        // For JSONC files, preserve the original formatting with comments
        if (isJsonc) {
          // Replace the version value while preserving comments and formatting
          const versionRegex = new RegExp(
            `(["']version["']\\s*:\\s*)["']${declaredVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`,
            'g',
          )
          newContent = content.replace(versionRegex, `$1"${newVersion}"`)
          updated = true
        }
        else {
          // For regular JSON, use standard formatting
          newContent = `${JSON.stringify(packageJson, null, 2)}\n`
          updated = true
        }
      }
    }
    else {
      // For non-package.json files, replace version strings in content
      if (process.env.BUMPX_DEBUG_README) {
        console.log('[bumpx][debug] File path check:', { filePath, isReadme: filePath.toLowerCase().includes('readme') })
      }
      if (filePath.toLowerCase().includes('readme')) {
        // Be careful with README files
        let result = content
        let changed = false

        // 1) Replace all occurrences of the old version first (this handles most cases)
        if (content.includes(oldVersion) || forceUpdate) {
          result = result.replace(new RegExp(`\\b${escapeRegExp(oldVersion)}\\b`, 'g'), newVersion)
          if (process.env.BUMPX_DEBUG_README) {
            console.log('[bumpx][debug] Global replacement done:', { oldVersion, newVersion, hasOldVersion: content.includes(oldVersion) })
          }
        }

        // 2) Restore changelog headers (### vX.Y.Z) to keep history intact
        const restoreChangelogHeader = new RegExp(`^###\\s+v${escapeRegExp(newVersion)}(.*)$`, 'gm')
        const beforeRestore = result
        result = result.replace(restoreChangelogHeader, `### v${oldVersion}$1`)
        if (process.env.BUMPX_DEBUG_README && beforeRestore !== result) {
          console.log('[bumpx][debug] Changelog header restored')
        }

        changed = result !== content
        newContent = result
        updated = changed || forceUpdate

        if (process.env.BUMPX_DEBUG_README) {
          // Emit minimal diff-like info for debugging in tests
          console.log('[bumpx][debug] README update:', {
            file: filePath,
            changed,
            oldLen: content.length,
            newLen: newContent.length,
          })
          // Show the specific install lines before/after for clarity
          const beforeInstall = content.split('\n').filter(l => /npm\s+(?:install|i)\s+/.test(l)).join('\n')
          const afterInstall = newContent.split('\n').filter(l => /npm\s+(?:install|i)\s+/.test(l)).join('\n')
          if (beforeInstall || afterInstall) {
            console.log(`[bumpx][debug] install lines before:\n${beforeInstall}`)
            console.log(`[bumpx][debug] install lines after:\n${afterInstall}`)
          }
        }
      }
      else if (content.includes(oldVersion) || forceUpdate) {
        // For other non-JSON files, replace with word boundaries to avoid partial matches
        newContent = content.replace(new RegExp(`\\b${escapeRegExp(oldVersion)}\\b`, 'g'), newVersion)
        updated = newContent !== content || forceUpdate
      }
    }

    if (updated && !dryRun) {
      writeFileSync(filePath, newContent, 'utf-8')
    }

    return {
      path: filePath,
      content: newContent,
      updated,
      oldVersion: updated ? oldVersion : undefined,
      newVersion: updated ? newVersion : undefined,
    }
  }
  catch (error) {
    throw new Error(`Failed to update version in ${filePath}: ${error}`)
  }
}

/**
 * Escape special regex characters
 */
function escapeRegExp(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Execute git command
 */
export function executeGit(args: string[], cwd?: string): string {
  try {
    // Use spawnSync for proper argument handling
    const result = spawnSync('git', args, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: cwd ?? process.cwd(),
    })

    if (result.error) {
      throw result.error
    }

    if (result.status !== 0) {
      throw new Error(result.stderr || 'Git command failed')
    }

    return result.stdout.trim()
  }
  catch (error: any) {
    throw new Error(`Git command failed: git ${args.join(' ')}\n${error.message}`)
  }
}

/**
 * Resolve `onlyChangedSince` to a concrete git ref.
 *
 * `true` → most recent annotated/lightweight `v*.*.*` tag (semver
 * release tags). String values pass through unchanged. Returns `null`
 * when no suitable tag exists (first release / unreleased repo) so
 * callers can skip the filter entirely instead of erroring out.
 */
export function resolveChangedSinceRef(value: boolean | string, cwd?: string): string | null {
  if (typeof value === 'string')
    return value
  try {
    return executeGit(['describe', '--tags', '--abbrev=0', '--match=v*.*.*'], cwd)
  }
  catch {
    return null
  }
}

/**
 * Expand a set of "changed" workspace packages forward through their
 * dependency edges. If A is in `changed` and B depends on A
 * (dependencies / peerDependencies / optionalDependencies /
 * devDependencies), B gets pulled in too — repeated until the set
 * stabilizes.
 *
 * `files` is the full list of workspace package.json paths considered
 * for bumping. The returned set is always a superset of `changed`.
 */
export function expandToTransitiveDependents(changed: Set<string>, files: string[]): Set<string> {
  const result = new Set<string>(changed)

  // Build name → file map across all known workspace packages.
  const nameToFile = new Map<string, string>()
  for (const f of files) {
    try {
      const pkg = JSON.parse(readFileSync(f, 'utf8'))
      if (typeof pkg?.name === 'string')
        nameToFile.set(pkg.name, f)
    }
    catch {}
  }

  const depFields = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies'] as const

  let added = true
  while (added) {
    added = false
    for (const f of files) {
      if (result.has(f)) continue
      try {
        const pkg = JSON.parse(readFileSync(f, 'utf8'))
        for (const field of depFields) {
          const deps = pkg[field]
          if (!deps || typeof deps !== 'object') continue
          for (const depName of Object.keys(deps)) {
            const depFile = nameToFile.get(depName)
            if (depFile && result.has(depFile)) {
              result.add(f)
              added = true
              break
            }
          }
          if (result.has(f)) break
        }
      }
      catch {}
    }
  }

  return result
}

/**
 * Whether the working tree under `dir` differs from `ref`.
 *
 * Treats *anything* committed under the directory as a change, including
 * deletions, renames, and mode changes. Files outside the directory
 * (root README, lockfile, etc.) don't count toward a leaf package's
 * "changed" status, so a release that only updates the root README
 * doesn't accidentally re-bump every leaf.
 *
 * On any git error we conservatively return `true` (treat as changed)
 * so the worst case is "we bumped something we didn't strictly need to"
 * rather than "we silently skipped a real change".
 */
export function hasChangedSince(ref: string, dir: string, cwd?: string): boolean {
  try {
    const result = spawnSync('git', ['diff', '--quiet', ref, '--', dir], {
      cwd: cwd ?? process.cwd(),
      stdio: 'ignore',
    })
    // Exit 0 = no changes, 1 = changes, anything else = error → assume changed.
    if (result.status === 0)
      return false
    if (result.status === 1)
      return true
    return true
  }
  catch {
    return true
  }
}

/**
 * Check git status
 */
export function checkGitStatus(cwd?: string): void {
  // Release-owned files are staged explicitly, so unrelated untracked files
  // can safely remain in the worktree. Tracked or staged changes are still a
  // hard error because they could be overwritten or mixed into the release.
  const status = executeGit(['status', '--porcelain', '--untracked-files=no'], cwd)
  if (status.trim()) {
    // Say what to do about it. This fires in the middle of a release script,
    // often on someone else's machine, and "not clean" alone leaves the reader
    // guessing whether the tool is about to commit their changes (it will not
    // — release files are staged by path) or refusing for some other reason.
    throw new Error(
      `Git working tree is not clean, so this release would tag a commit whose contents `
      + `are not what is on disk:\n${status}\n`
      + `Commit or stash these changes first, or pass --no-git-check to release anyway.`,
    )
  }
}

/**
 * Get current git branch
 */
export function getCurrentBranch(cwd?: string): string {
  return executeGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
}

/**
 * Check if the current directory is a Git repository
 */
export function isGitRepository(cwd?: string): boolean {
  try {
    const result = executeGit(['rev-parse', '--is-inside-work-tree'], cwd)
    return result.trim() === 'true'
  }
  catch {
    return false
  }
}

/**
 * Create git commit
 */
export function createGitCommit(message: string, sign: boolean = false, noVerify: boolean = false, cwd?: string): void {
  const args = ['commit', '-m', message]
  if (sign)
    args.push('--signoff')
  if (noVerify)
    args.push('--no-verify')

  executeGit(args, cwd)
}

/**
 * Check if git tag exists
 */
export function gitTagExists(tag: string, cwd?: string): boolean {
  try {
    // Use show-ref to check if tag exists
    executeGit(['show-ref', '--tags', '--quiet', '--verify', `refs/tags/${tag}`], cwd)
    return true
  }
  catch {
    return false
  }
}

/**
 * Create git tag
 */
export function createGitTag(tag: string, sign: boolean = false, message?: string, cwd?: string): void {
  // Check if tag already exists
  if (gitTagExists(tag, cwd)) {
    throw new Error(`Git tag '${tag}' already exists. Use a different version.`)
  }

  // git reads a line starting with # as a comment and drops it, which took every
  // "## Features" heading out of release notes carried in a tag message.
  // whitespace cleanup keeps those lines and still trims blank edges.
  const args = ['tag']
  // Always create an annotated tag with -a flag
  // This ensures GitHub will use the tag message for release notes
  if (message) {
    args.push('-a', tag, '-m', message)
  }
  else {
    // Use a default message if none provided, to ensure an annotated tag
    args.push('-a', tag, '-m', `Release ${tag}`)
  }
  args.push('--cleanup=whitespace')
  if (sign)
    args.push('--sign')

  executeGit(args, cwd)
}

/**
 * Check if current branch has an upstream and is safe to pull
 */
export function canSafelyPull(cwd?: string): boolean {
  try {
    // Check if we're in a detached HEAD state
    const currentBranch = getCurrentBranch(cwd)

    // Explicitly check for HEAD which indicates detached state
    if (currentBranch === 'HEAD') {
      return false
    }

    // Check if branch has upstream
    try {
      executeGit(['rev-parse', '--abbrev-ref', '@{upstream}'], cwd)
      return true
    }
    catch {
      // No upstream branch
      return false
    }
  }
  catch {
    // Any error in getting the current branch means we can't safely pull
    return false
  }
}

/**
 * Synchronize the current branch with its configured upstream before a release.
 *
 * This must run before release files, commits, or tags are created. Pulling after
 * tag creation can rebase the release commit while leaving an annotated tag on
 * the abandoned pre-rebase commit.
 */
export function syncWithRemote(cwd?: string): void {
  if (canSafelyPull(cwd)) {
    try {
      executeGit(['pull', '--ff-only'], cwd)
    }
    catch (error: any) {
      const errorMessage = error.message.toLowerCase()

      if (errorMessage.includes('conflict') || errorMessage.includes('merge')) {
        throw new Error(`Pull failed due to conflicts. Please resolve conflicts manually and try again.\n${error.message}`)
      }
      else {
        throw new Error(`Failed to pull from remote: ${error.message}`)
      }
    }
  }
  else {
    console.warn('⚠️ No upstream branch configured or in detached HEAD. Skipping pull...')
  }
}

/**
 * Push the current branch and optional release tag.
 *
 * The exact release tag is sent with the branch in one atomic transaction. A
 * concurrent upstream update therefore rejects both refs instead of publishing
 * a tag that does not identify the remote release commit.
 */
export function pushToRemote(tags: boolean = true, cwd?: string, tagName?: string): void {
  if (!tags) {
    executeGit(['push'], cwd)
    return
  }

  if (!tagName) {
    // Preserve the public helper's previous behavior for callers that do not
    // know the release tag. The release workflow itself always passes the exact
    // tag so it cannot publish an unrelated annotated tag.
    executeGit(['push', '--atomic', '--follow-tags'], cwd)
    return
  }

  const currentBranch = getCurrentBranch(cwd)
  if (currentBranch === 'HEAD')
    throw new Error('Cannot atomically publish a release from a detached HEAD')

  let remote = 'origin'
  let remoteBranchRef = `refs/heads/${currentBranch}`

  try {
    const configuredRemote = executeGit(['config', '--get', `branch.${currentBranch}.remote`], cwd).trim()
    const configuredMergeRef = executeGit(['config', '--get', `branch.${currentBranch}.merge`], cwd).trim()
    if (configuredRemote)
      remote = configuredRemote
    if (configuredMergeRef)
      remoteBranchRef = configuredMergeRef
  }
  catch {
    // Fall back to origin and the same branch name for repositories without an upstream.
  }

  executeGit([
    'push',
    '--atomic',
    remote,
    `HEAD:${remoteBranchRef}`,
    `refs/tags/${tagName}:refs/tags/${tagName}`,
  ], cwd)
}

/**
 * Get recent commits for display
 */
export function getRecentCommits(count: number = 10, cwd?: string): string[] {
  const output = executeGit(['log', `--oneline`, `-${count}`], cwd)
  return output.split('\n').filter(line => line.trim())
}

/**
 * Execute shell command
 */
export function executeCommand(command: string, cwd?: string): string {
  try {
    // Add a safe timeout in CI to prevent long-hanging commands (e.g., npm install)
    // Can be overridden via BUMPX_CMD_TIMEOUT_MS env var
    const timeoutMs = process.env.BUMPX_CMD_TIMEOUT_MS
      ? Number.parseInt(process.env.BUMPX_CMD_TIMEOUT_MS, 10)
      : (process.env.CI ? 4000 : undefined)

    return execSync(command, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: cwd || process.cwd(),
      // Only set timeout when defined (Node rejects undefined)
      ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    }).trim()
  }
  catch (error: any) {
    throw new Error(`Command failed: ${command}\n${error.message}`)
  }
}

/**
 * Execute shell command with visible output
 */
export function executeCommandWithOutput(command: string, cwd?: string): void {
  try {
    // Add a safe timeout in CI to prevent long-hanging commands (e.g., npm install)
    // Can be overridden via BUMPX_CMD_TIMEOUT_MS env var
    const timeoutMs = process.env.BUMPX_CMD_TIMEOUT_MS
      ? Number.parseInt(process.env.BUMPX_CMD_TIMEOUT_MS, 10)
      : (process.env.CI ? 4000 : undefined)

    execSync(command, {
      encoding: 'utf-8',
      stdio: 'inherit', // This allows output to be visible
      cwd: cwd || process.cwd(),
      // Only set timeout when defined (Node rejects undefined)
      ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    })
  }
  catch (error: any) {
    throw new Error(`Command failed: ${command}\n${error.message}`)
  }
}

/**
 * Simple prompting utility (since we're avoiding dependencies)
 */
export function prompt(question: string): Promise<string> {
  // Prevent prompting during tests to avoid hanging
  if (process.env.NODE_ENV === 'test' || process.env.BUN_ENV === 'test' || process.argv.includes('test')) {
    return Promise.resolve('test-answer')
  }

  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    })

    rl.question(`${question} `, (answer: string) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

/**
 * Console symbols for better output
 */
export const symbols = {
  success: '✓',
  error: '✗',
  warning: '⚠',
  info: 'ℹ',
  question: '?',
  // New animated step symbols
  search: '🔍',
  package: '📦',
  rocket: '🚀',
  checkmark: '✅',
  memo: '📝',
  tag: '🏷',
  cloud: '⬆️',
  inbox: '📥',
  party: '🎉',
}

/**
 * Colorize console output (simple ANSI colors)
 */
export const colors = {
  green: (text: string) => `\x1B[32m${text}\x1B[0m`,
  red: (text: string) => `\x1B[31m${text}\x1B[0m`,
  yellow: (text: string) => `\x1B[33m${text}\x1B[0m`,
  blue: (text: string) => `\x1B[34m${text}\x1B[0m`,
  gray: (text: string) => `\x1B[90m${text}\x1B[0m`,
  bold: (text: string) => `\x1B[1m${text}\x1B[0m`,
  italic: (text: string) => `\x1B[3m${text}\x1B[0m`,
}

/**
 * Animated step logger for better UX
 */
export function logStep(emoji: string, message: string, isDryRun = false): void {
  const prefix = isDryRun ? '[DRY RUN] ' : ''
  console.log(`${emoji} ${prefix}${message}`)
}

/**
 * Sleep function for animation delays
 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
