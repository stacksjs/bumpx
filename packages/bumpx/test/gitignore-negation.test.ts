import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findAllPackageFiles, getWorkspacePackages } from '../src/utils'

/**
 * A negated ignore entry re-includes what it names, and nothing else.
 *
 * Negations used to reach Bun.Glob with their `!` still on, which Bun reads as
 * "anything that does not match", so a single `!fixtures/*.gz` ignored every
 * other path in the repository. stacksjs/ts-maps v0.5.13 bumped only its root
 * package.json and published none of its eight packages.
 */

let dir: string

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), content)
}

const manifest = (name: string): string => JSON.stringify({ name, version: '1.0.0' })

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bumpx-negation-'))
  write('package.json', JSON.stringify({ name: 'root', version: '1.0.0', workspaces: ['packages/**'] }))
  write('packages/core/package.json', manifest('core'))
  write('packages/react/package.json', manifest('react'))
  write('packages/core/test/fixtures/tile.gz', '')
  // An ignored directory with a negation under it: git keeps it ignored.
  write('vendor/package.json', manifest('vendor'))
  write('vendor/keep/package.json', manifest('keep'))
  // A negation that re-includes one manifest an earlier pattern ignored.
  write('packages/generated/package.json', manifest('generated'))
  write('packages/generated/sub/package.json', manifest('generated-sub'))
  write('.gitignore', [
    '*.gz',
    '!packages/core/test/fixtures/*.gz',
    'vendor',
    '!vendor/keep/package.json',
    'packages/generated/**',
    '!packages/generated/package.json',
    '',
  ].join('\n'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('negated .gitignore entries', () => {
  it('do not hide every workspace package', async () => {
    const found = (await getWorkspacePackages(dir)).map(file => path.relative(dir, file))
    expect(found).toContain(path.join('packages', 'core', 'package.json'))
    expect(found).toContain(path.join('packages', 'react', 'package.json'))
  })

  it('re-include what they name but not paths under an ignored directory', async () => {
    const found = (await findAllPackageFiles(dir, true, true)).map(file => path.relative(dir, file))
    expect(found).toContain(path.join('packages', 'generated', 'package.json'))
    expect(found).not.toContain(path.join('packages', 'generated', 'sub', 'package.json'))
    expect(found).not.toContain(path.join('vendor', 'package.json'))
    expect(found).not.toContain(path.join('vendor', 'keep', 'package.json'))
  })

  it('agree with git on every manifest', async () => {
    const found = new Set((await findAllPackageFiles(dir, true, true)).map(file => path.relative(dir, file).split(path.sep).join('/')))
    spawnSync('git', ['init', '-q'], { cwd: dir })
    const all = ['package.json', 'packages/core/package.json', 'packages/react/package.json', 'packages/generated/package.json', 'packages/generated/sub/package.json', 'vendor/package.json', 'vendor/keep/package.json']
    const ignoredByGit = new Set(spawnSync('git', ['check-ignore', ...all], { cwd: dir, encoding: 'utf8' }).stdout.split('\n').filter(Boolean))
    for (const file of all)
      expect({ file, found: found.has(file) }).toEqual({ file, found: !ignoredByGit.has(file) })
  })
})
