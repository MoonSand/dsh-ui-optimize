/**
 * Assembly-contract smoke test.
 *
 * This checks what can be checked without a running Harness: the three runtime
 * files parse, the theme table is structurally complete, and the published
 * identity is intact. It does NOT tell you whether a theme looks right or
 * whether the restart button actually restarts anything — those need a human.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []

function fail(message) {
  failures.push(message)
}

function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok   ${label}`)
  } else {
    console.log(`  FAIL ${label}${detail ? ' — ' + detail : ''}`)
    fail(label)
  }
}

/* ---------- 1. syntax ---------- */

console.log('syntax')
for (const file of ['index.js', 'client.js', 'desktop-restart.host.js']) {
  const result = spawnSync(process.execPath, ['--check', join(root, file)], { encoding: 'utf8' })
  /* A sandboxed Host can deny the spawn itself (EPERM) even when the file is fine, so a
   * denied spawn must not be reported as broken syntax: that turns a green build red for
   * a reason unrelated to the code. Verify with `node --check <file>` outside the sandbox. */
  if (result.error !== undefined && ['EPERM', 'EACCES', 'ENOENT'].includes(result.error.code)) {
    console.log(`  skip ${file} — cannot spawn node here (${result.error.code}); run node --check by hand`)
    continue
  }
  check(file, result.status === 0, (result.stderr || '').trim().split('\n')[0])
}

/* ---------- 2. published identity ---------- */

console.log('identity')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
check('name is scoped and public-ready', /^@[a-z0-9-]+\/[a-z0-9-]+$/.test(pkg.name), pkg.name)
check('publishConfig.access = public', pkg.publishConfig?.access === 'public')
check('declares engines.dsh', typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.length > 0)
check('not marked private', pkg.private !== true)
check('bundle patch declared', pkg.dsh?.bundle?.patch === './cordis.patch.yml')
check('client half declared', pkg.dsh?.client?.platform === 'web')
for (const file of ['client.js', 'desktop-restart.host.js']) {
  check(`${file} listed in files[]`, (pkg.files || []).includes(file))
}

/* ---------- 3. theme table ---------- */

console.log('themes')
const client = readFileSync(join(root, 'client.js'), 'utf8')
const start = client.indexOf('const THEMES = [')
const end = client.indexOf('const THEME_BY_KEY = {}')
if (start === -1 || end === -1) {
  fail('theme table not found')
  console.log('  FAIL theme table not found')
} else {
  const table = client.slice(start, end)
  const keys = [...table.matchAll(/\bkey: '([a-z0-9-]+)'/g)].map((m) => m[1])
  check('theme count', keys.length > 0, `${keys.length} themes`)
  check('no duplicate theme keys', new Set(keys).size === keys.length)

  for (const key of keys) {
    const at = table.indexOf(`key: '${key}'`)
    const next = table.indexOf(`key: '`, at + 1)
    const block = table.slice(at, next === -1 ? table.length : next)
    const light = block.slice(block.indexOf('light: {'), block.indexOf('dark: {'))
    const dark = block.slice(block.indexOf('dark: {'))
    const tokens = (text) => [...text.matchAll(/'(--dsw-[a-z0-9-]+)':\s*'(#[0-9a-fA-F]{6})'/g)].map((m) => m[1])
    const l = tokens(light)
    const d = tokens(dark)
    check(`${key}: 10 light tokens`, l.length === 10, `${l.length}`)
    check(`${key}: 10 dark tokens`, d.length === 10, `${d.length}`)
    check(`${key}: light/dark token sets match`, l.slice().sort().join('|') === d.slice().sort().join('|'))
  }
}

/* ---------- 4. locale metadata ---------- */

console.log('locale')
for (const lang of ['en', 'zh']) {
  const meta = JSON.parse(readFileSync(join(root, 'locale', `${lang}.json`), 'utf8'))
  check(`${lang}: meta.title`, typeof meta.meta?.title === 'string' && meta.meta.title.length > 0)
  check(`${lang}: meta.description`, typeof meta.meta?.description === 'string' && meta.meta.description.length > 0)
  check(`${lang}: title is the package name minus scope`, meta.meta?.title === pkg.name.replace(/^@[^/]+\//, ''))
}

/* ---------- 5. apply helpers ---------- */

/* The update batch used to hard-code `profiles/web`, so on a profile that is not
 * literally named `web` (the desktop app calls its profile `desktop`) the staged
 * helper died on its first copyFileSync and the button did nothing while the UI
 * showed progress. The restart port had the same problem: it defaulted to 3080,
 * which no desktop launch ever listens on. These checks pin both resolutions. */
console.log('apply helpers')
{
  const { resolveProfileDir, resolveRestartPort } = await import('../desktop-restart.host.js')
  const withProfile = { get: (name) => (name === 'profileContext' ? { dir: 'C:/profiles/desktop' } : undefined) }
  check('profileContext.dir is used', resolveProfileDir(withProfile) === 'C:/profiles/desktop')
  const withoutProfile = { get: () => { throw new Error('service missing') } }
  const fallback = resolveProfileDir(withoutProfile)
  check('profile falls back to a usable path', typeof fallback === 'string' && fallback.length > 0 && fallback !== 'C:/profiles/desktop', fallback)
  const withPort = { get: (name) => (name === 'webServer' ? { port: 51234 } : undefined) }
  check('restart port comes from the live server', resolveRestartPort(withPort) === '51234', resolveRestartPort(withPort))
  /* A desktop install has no `pnpm` on PATH: the helper spawned a bare `pnpm.cmd`,
   * Windows answered "not recognized", the batch rolled back, and the only trace was a
   * mojibake line in the log. The bundled runtime CLI must come first, and it must be
   * reachable through node rather than through PATH. */
  const { resolvePnpmCandidates } = await import('../desktop-restart.host.js')
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  /* The resolver reads DSH_HOME itself; keep the probe and the assertion on the same
   * value even when the caller's shell never exported it. */
  process.env.DSH_HOME = home
  const runtimes = join(home, 'dsh-runtimes')
  const candidates = resolvePnpmCandidates()
  check('pnpm candidates are never empty', Array.isArray(candidates) && candidates.length > 0, JSON.stringify(candidates))
  if (existsSync(runtimes)) {
    check(
      'the bundled runtime CLI is preferred over PATH',
      candidates[0] && candidates[0].node === true && /pnpm\.c[jm]s$/i.test(candidates[0].file),
      candidates[0] ? candidates[0].file : 'none',
    )
  } else {
    check(
      'a PATH fallback exists when no runtime is installed',
      candidates.some((item) => item.node === false),
      JSON.stringify(candidates),
    )
  }
  check(
    'every candidate names a file to run',
    candidates.every((item) => typeof item.file === 'string' && item.file.length > 0),
  )
  /* The generated helper is a template string: a typo inside it parses fine here and
   * explodes only after the user clicks Update. Render it and let node check it. */
  const { renderApplyNodeScript } = await import('../desktop-restart.host.js')
  const rendered = renderApplyNodeScript(['left-pad@1.3.0'], 1234, join(root, 'fake-profile'), undefined)
  const scratch = join(tmpdir(), 'dsh-ui-optimize-smoke-apply.mjs')
  writeFileSync(scratch, rendered)
  const checked = spawnSync(process.execPath, ['--check', scratch], { encoding: 'utf8' })
  if (checked.error !== undefined && ['EPERM', 'EACCES', 'ENOENT'].includes(checked.error.code)) {
    console.log('  skip the generated helper cannot be checked in this sandbox')
  } else {
    check('the generated helper parses', checked.status === 0, String(checked.stderr || '').slice(0, 300))
  }
  check('the helper runs pnpm through node, not through PATH', rendered.includes('candidate.node === true ? process.execPath'), '')
  /* `pnpm.cmd` only exists as the last-resort Windows fallback inside the embedded
   * candidate list; on Linux the same list ends in a plain `pnpm`, so the literal
   * may be absent entirely. Either way it must never precede the candidate list. */
  check('the helper never spawns a bare pnpm.cmd first', rendered.indexOf("'pnpm.cmd'") <= rendered.indexOf('const candidates ='), '')
  /* One pnpm call per package: a single bad version used to roll the whole batch
   * back, so one 404 took fourteen healthy plugins down with it. */
  const many = renderApplyNodeScript(['a@1.0.0', 'b@2.0.0'], 1234, join(root, 'fake-profile'), undefined)
  check('the helper loops over packages', many.includes("say('pkg start ' + spec)"), '')
  check('each package keeps its own backup', many.includes("'.bak-' + stamp + '-' + String(index)"), '')
  check('a failure restores only that package', many.includes("say('pkg failed ' + spec"), '')
  check('the helper reports a summary line', many.includes("'apply summary '"), '')
  /* The detached helper has no browser session; its restart POST got 401. It must not
   * depend on that route, and the Host watches its successful exit instead. */
  check('the helper leaves the restart to the host', many.indexOf("say('pnpm ok - asking DSH to restart')") > many.indexOf('if (applied === 0)') && many.indexOf('/ui-optimize/desktop/restart') === -1, '')
  /* Two clicks used to launch two pnpm installs against the same node_modules and
   * corrupt it. Pin the lock: exclusive create, refusal exit, release on both
   * the early-failure path and the normal path. */
  check('the helper takes an exclusive lock', many.includes("const lockFile = ") && many.includes("flag: 'wx'"), '')
  check('the helper refuses a second live batch', many.includes('process.exit(3)') && many.includes('apply refused run='), '')
  check('the helper releases its lock', many.includes('releaseLock()') && many.indexOf('releaseLock()') > many.indexOf("'apply summary '"), '')
  const withRun = renderApplyNodeScript(['a@1.0.0'], 1234, join(root, 'fake-profile'), undefined, 'probe-run-42')
  check('the helper stamps and echoes its run id', withRun.includes('const runId = "probe-run-42"') && withRun.includes("' apply start (node) run=' + runId"), '')

  /* Non-Windows helper: per-package like the Node one, so the page receives the same
   * `pkg ...` markers and a failed package restores only its own manifests. */
  const { renderApplyScript, applyLogWindow } = await import('../desktop-restart.host.js')
  const bashScript = renderApplyScript(['a@1.0.0', 'b@2.0.0'], join(root, 'fake profile'))
  check('the bash helper loops over packages', bashScript.includes('for spec in "${specs[@]}"; do'), '')
  check('the bash helper emits pkg start', bashScript.includes('echo "pkg start $spec"'), '')
  check('the bash helper emits pkg ok', bashScript.includes('echo "pkg ok $spec"'), '')
  check('the bash helper emits pkg failed', bashScript.includes('echo "pkg failed $spec (restored)"'), '')
  check('the bash helper keeps one backup per package', bashScript.includes('pkg_backup="package.json.bak-') && bashScript.includes('-${index}"'), '')
  check('the bash helper restores only the failed package', bashScript.includes('cp -p "$pkg_backup" package.json') && bashScript.includes('cp -p "$lock_backup" pnpm-lock.yaml'), '')
  check('the bash helper reports a summary line', bashScript.includes('echo "apply summary $applied/${#specs[@]} updated"'), '')
  check('the bash helper needs an applied package to restart', bashScript.includes('if [ $applied -eq 0 ]; then'), '')
  check('the bash helper keeps the restart fire-and-forget', bashScript.includes('__fnos-gateway/control/web/restart') && bashScript.includes('2>&1 & )'), '')
  check('the bash helper never prints rolling back', !/rolling back|rolled back/i.test(bashScript), '')
  const scratchSh = join(tmpdir(), 'dsh-ui-optimize-smoke-apply.sh')
  writeFileSync(scratchSh, bashScript)
  const bashCheck = spawnSync('bash', ['-n', scratchSh], { encoding: 'utf8' })
  if (bashCheck.error !== undefined && ['EPERM', 'EACCES', 'ENOENT'].includes(bashCheck.error.code)) {
    console.log('  skip the generated bash helper cannot be checked in this sandbox')
  } else {
    check('the generated bash helper parses', bashCheck.status === 0, String(bashCheck.stderr || '').slice(0, 300))
  }
  /* The page reads verdicts from the markers; pnpm's progress output must not push
   * earlier packages' markers out of the 60-line tail. */
  const noisy = ['== 2026-01-01T00:00:00Z apply queued run=r1 ==', '== 2026-01-01T00:00:01Z apply start ==', 'pkg start a@1.0.0']
  for (let i = 0; i < 80; i += 1) noisy.push('Progress: resolved ' + i)
  noisy.push('pkg ok a@1.0.0', 'Progress: done', 'pkg start b@2.0.0')
  for (let i = 0; i < 80; i += 1) noisy.push('Progress: resolved b' + i)
  noisy.push('pkg failed b@2.0.0 (restored)', 'apply summary 1/2 updated', '== 2026-01-01T00:00:02Z apply done (rc=0) ==')
  const windowed = applyLogWindow(noisy)
  check('log window keeps markers beyond the 60-line tail', windowed.includes('pkg ok a@1.0.0') && windowed.includes('pkg failed b@2.0.0 (restored)') && windowed.includes('apply summary 1/2 updated'), '')
  check('log window keeps log order', windowed.indexOf('pkg ok a@1.0.0') < windowed.indexOf('pkg failed b@2.0.0 (restored)'), '')
  check('log window still carries the raw tail', windowed[windowed.length - 1].indexOf('apply done') !== -1, '')
  check('the client recognizes a clean legacy batch finish', client.includes("(!sawPackageMarkers && !batchFailed) ? 'ok' : 'fail'"), '')
  check('finished restart rows are not carried over a fresh scan', client.includes("if (row.state === 'applied' && row.applyOutcome === 'ok') return false"), '')
  check('the client rescans after a connection reset', client.includes("ctx.on('connection/reset'"), '')
}

/* ---------- verdict ---------- */

console.log('')
if (failures.length === 0) {
  console.log('smoke: PASS — assembly contract only; behaviour still needs a human')
  process.exitCode = 0
} else {
  console.log(`smoke: FAIL — ${failures.length} problem(s)`)
  for (const f of failures) console.log(`  - ${f}`)
  process.exitCode = 1
}
