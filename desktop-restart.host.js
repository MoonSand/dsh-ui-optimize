/**
 * Restart endpoint for the DeepSeek Harness desktop application.
 *
 * The renderer exposes no restart channel: `app.relaunch()` lives in the Electron main
 * process, and the production shell wires it only to crash recovery. The Host, however,
 * runs as the application binary itself in Electron's Node mode, so it can end every
 * process of this executable and start it again from the same path.
 *
 * Three platform facts shape the implementation, all measured on this machine:
 *
 * 1. A detached `powershell.exe` starts but never runs its `-EncodedCommand` script, so
 *    the helper is spawned as a plain child.
 * 2. Every process the Host starts inherits Chromium's job object, whose kill-on-close
 *    flag ends the helper the moment the application's main process dies. A helper that
 *    kills first and starts afterwards therefore dies between those two steps.
 * 3. The Scheduled Task service and the shell resolve launches in their own processes,
 *    outside that job, which is the only way to leave something behind that outlives
 *    the kill.
 *
 * So the order is inverted: the helper first arms a *watchdog* through the Task
 * Scheduler, falls back to the shell (`explorer.exe` running a script-host watchdog),
 * and only kills the application once the watchdog has proven it is alive by touching a
 * marker file. Without that proof it refuses to kill anything. The watchdog waits for the
 * application to disappear and starts it again, so the timing of the kill does not matter.
 *
 * Every step is appended to a temporary log, which is the only evidence available after
 * such a restart.
 *
 * @module @moonsand/dsh-desktop-restart
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export const name = 'desktop-restart'

/** The web carrier is the only Host service this plugin needs. */
export const inject = ['webServer']

/** Route prefix owned by this plugin; the page calls `POST <prefix>/restart`.
 *  Deliberately not `/desktop-restart`: that path belongs to the standalone
 *  `@moonsand/dsh-desktop-restart`, and two registrations of one path throw. */
const PREFIX = '/ui-optimize/desktop'

/** The one path that performs a restart. */
const RESTART_PATH = `${PREFIX}/restart`

/** Read-only path the button polls before arming, so it can warn about running tasks. */
const STATUS_PATH = `${PREFIX}/status`

/** Arming self-test: arms a watchdog without killing anything, and reports the outcome. */
const DIAGNOSE_PATH = `${PREFIX}/diagnose`

/** Install the packages the running host refuses to replace. The child process
 *  does the pnpm run *after* this reply flushes, then asks the fnOS gateway to
 *  restart DSH so the new versions are what actually loads. */
const APPLY_PATH = `${PREFIX}/apply`
const APPLY_LOG_PATH = `${PREFIX}/apply/log`

/** Where the detached apply run keeps its log and backups. */
const APPLY_DIR = join(process.env.DSH_HOME || tmpdir(), '.ui-optimize')

/** Held by the detached apply child while a batch runs; the Host itself guards the
 *  start with `applyChild` so two clicks cannot overlap between spawn calls. */
const APPLY_LOCK_PATH = join(APPLY_DIR, 'apply.lock')

/** The apply child this Host spawned, until it exits. */
let applyChild = null

/** True between passing the busy check and assigning `applyChild` (same tick). */
let applyDispatching = false

/** Registry pinned to the public one: the machine default is a read-only mirror. */
const APPLY_REGISTRY = 'https://registry.npmjs.org/'

/** Milliseconds the helper waits before arming, so the reply can flush. */
const RESTART_LEAD_MS = 300

/** How long the helper waits for the armed watchdog to prove it started. */
const ARM_POLLS = 25

/** After this long an unfinished restart no longer blocks a new attempt. */
const RETRY_WINDOW_MS = 45_000

/**
 * How recently a profile manifest must have changed to look like an install that
 * *just finished*.
 *
 * Deliberately short: an install that completed more than this many seconds ago is
 * over, and refusing a restart for longer only gets in the way. The "still running"
 * case does not rely on this window — the plugin manager's install-state reports and
 * the process probe cover it — so there is no reason to be generous here.
 */
const INSTALL_WINDOW_MS = 10_000

/**
 * How long a reported install phase stays believable without a follow-up.
 *
 * The plugin manager announces `installing`, `cancelling` and `applying`, but it
 * never announces completion, so a phase that is never superseded has to expire
 * on its own.
 *
 * The two limits differ by two orders of magnitude on purpose. `installing` covers
 * the download, which can legitimately take minutes, so a long limit only risks
 * refusing a restart that a little patience would allow. `applying` is the last,
 * short stage — once it is over the install is done, and holding the guard for
 * minutes afterwards would block every restart right after a successful install.
 */
const INSTALL_PHASE_STALE_MS = 10 * 60_000
const APPLYING_STALE_MS = 15_000

/**
 * How long the phase reported last still counts, given which phase it is.
 *
 * @returns Milliseconds the reported phase stays believable.
 */
function phaseStaleMs() {
  return installPhase === 'applying' ? APPLYING_STALE_MS : INSTALL_PHASE_STALE_MS
}

/** Last install phase the plugin manager reported, and when it reported it. */
let installPhase = ''
let installPhaseSince = 0

/**
 * Record an install phase announced by the plugin manager.
 *
 * Exported so a test can drive the decision without a live plugin manager.
 *
 * @param phase - `installing`, `cancelling`, `applying`, or empty to clear.
 */
export function noteInstallPhase(phase) {
  installPhase = typeof phase === 'string' ? phase : ''
  installPhaseSince = Date.now()
}

/** Scheduled-task name used to escape the application's job object; deleted after the run. */
const TASK_NAME = 'DSH-Desktop-Restart-Watchdog'

/** Directory holding the log and the watchdog scripts. */
const HELPER_DIR = tmpdir()

/** Where the helper and the watchdog record what they did. */
const HELPER_LOG_PATH = join(HELPER_DIR, 'dsh-desktop-restart.log')

/** Watchdog script armed through the Task Scheduler. */
const WATCHDOG_PS1_PATH = join(HELPER_DIR, 'dsh-desktop-restart-watchdog.ps1')

/** Console-free launcher: the script host starts the watchdog with window style 0. */
const WATCHDOG_LAUNCHER_PATH = join(HELPER_DIR, 'dsh-desktop-restart-launch.vbs')

/** Touched by a watchdog as its first act; the helper kills nothing without it. */
const WATCHDOG_MARKER_PATH = join(HELPER_DIR, 'dsh-desktop-restart-watchdog.armed')

/** Written by a probe helper with which mechanism armed a watchdog, for diagnosis. */
const ARM_STATUS_PATH = join(HELPER_DIR, 'dsh-desktop-restart-armed.json')

/** Start time of the attempt in progress; 0 when nothing is in flight. */
let restartingSince = 0

/**
 * Whether an attempt is recent enough to still count as in flight.
 *
 * A handler that crashed midway can never clear the marker, so the marker expires
 * instead of blocking every later click.
 *
 * @returns true while a restart started less than the retry window ago.
 */
function restartInFlight() {
  return restartingSince !== 0 && Date.now() - restartingSince < RETRY_WINDOW_MS
}

/**
 * Best-effort check for a package manager writing this profile right now.
 *
 * Killing the application mid-install can leave a half-written node_modules, so
 * a restart is refused while an install is in flight. Three independent signals
 * cover three different windows, and none of them alone is enough:
 *
 * 1. The plugin manager's own `plugin-manager/install-state` reports (`installing`,
 *    `cancelling`, `applying`). This is the only signal that sees an install while
 *    it is running, and it is authoritative — but it never reports completion, so
 *    a stale phase has to expire.
 * 2. A freshly written manifest catches the moment an install *finishes*, because
 *    a package manager writes the lockfile last.
 * 3. A live package-manager process is the fallback for when neither the event nor
 *    the lockfile is available (older host, or a plain `pnpm add` by hand).
 *
 * The profile location is not something a plugin is told about, so this stays
 * deliberately fail-open: nothing visible plus no report means "not busy" rather
 * than "block every restart".
 *
 * @param processCheck - Package-manager probe; injectable so tests stay hermetic.
 * @returns true when an install looks in flight.
 */
export async function installInProgress(processCheck = packageManagerRunning) {
  if (installPhase !== '' && Date.now() - installPhaseSince < phaseStaleMs()) return true
  const cwd = process.cwd()
  const profile = process.env.DSH_PROFILE_DIR ?? (existsSync(join(cwd, 'pnpm-lock.yaml')) ? cwd : undefined)
  if (profile !== undefined) {
    const now = Date.now()
    for (const manifest of [join(profile, 'pnpm-lock.yaml'), join(profile, 'node_modules', '.modules.yaml')]) {
      try {
        if (now - statSync(manifest).mtimeMs < INSTALL_WINDOW_MS) return true
      } catch {
        // A missing manifest simply does not vote.
      }
    }
  }
  return processCheck()
}

/**
 * The desktop application's executable, or `undefined` on any other Host.
 *
 * Electron's Node mode sets `ELECTRON_RUN_AS_NODE` for the Host child it spawns from
 * the application binary, so both markers together identify a desktop-managed Host.
 *
 * @returns Absolute executable path, or undefined when this is not the desktop shell.
 */
function desktopExecutable() {
  if (process.env.ELECTRON_RUN_AS_NODE !== '1') return undefined
  if (typeof process.versions.electron !== 'string') return undefined
  const executable = process.execPath
  if (typeof executable !== 'string' || executable === '') return undefined
  return executable
}

/**
 * Count the Agent turns this restart would interrupt.
 *
 * @param ctx - Host context owning the composed services.
 * @returns Number of running or queued Agents, or 0 when those services are absent.
 */
function activeAgentCount(ctx) {
  let count = 0
  try {
    const agents = ctx.get('agents')
    for (const agent of agents?.list?.() ?? []) {
      const queued = (agent.inbox?.nextTurn?.length ?? 0) + (agent.inbox?.nextStep?.length ?? 0)
      if (agent.status === 'running' || queued > 0) count += 1
    }
  } catch {
    return 0
  }
  return count
}

/**
 * Quote one PowerShell single-quoted string literal.
 *
 * @param value - Raw text.
 * @returns Literal with embedded quotes doubled.
 */
function psQuote(value) {
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * Quote one VBScript string literal.
 *
 * @param value - Raw text.
 * @returns Literal with embedded quotes doubled.
 */
function vbsQuote(value) {
  return `"${value.replaceAll('"', '""')}"`
}

/**
 * Build the PowerShell watchdog the Task Scheduler runs outside the application's job.
 *
 * Exported as a pure builder: it reads nothing but its arguments, so a test can generate a
 * script and hand it to the Windows PowerShell parser without ever arming a task.
 *
 * It touches the marker as its first act — that is what proves to the helper that
 * something outside the job is running — and in `restart` mode it does the killing
 * itself. That placement is the whole point: a killer inside the job dies as soon as it
 * touches the process that owns the job, which left the application half dead with a
 * recovery dialog and no relaunch. Out here, killing main simply ends the application.
 *
 * @param executable - Absolute path of the application executable.
 * @param logPath - File the watchdog appends its progress to.
 * @param markerPath - File whose existence proves the watchdog is running.
 * @param mode - `'restart'` to kill and relaunch, `'probe'` to leave the app alone.
 * @returns PowerShell source for the watchdog.
 */
export function watchdogSource(executable, logPath, markerPath, mode) {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$exe = ${psQuote(executable)}`,
    `$log = ${psQuote(logPath)}`,
    `$marker = ${psQuote(markerPath)}`,
    `$mode = ${psQuote(mode)}`,
    // Enumerating every process and reading each one's Path is the slow half of the wait
    // loops below: `.Path` opens a handle per process. Filtering by image name first drops
    // that to the handful that could match, measured on this host at 2.2 ms versus 9.5 ms
    // median for the full sweep, and the gap grows with the process count.
    //
    // `tasklist /FI` was tried first and thrown away: in this context it answers
    // "Access denied" with exit 1 after 47 ms, so a watchdog built on it would report the
    // application as gone in every poll — which is how a relaunch loop starts three copies
    // of the app. Get-Process is the channel that actually works here.
    //
    // The path check stays either way, so a same-named executable in another folder is
    // never mistaken for this one.
    '$name = [System.Management.Automation.WildcardPattern]::Escape([IO.Path]::GetFileNameWithoutExtension($exe))',
    'function Note($line) { "$([DateTime]::Now.ToString(\'o\')) $line" | Out-File -FilePath $log -Encoding utf8 -Append }',
    'function Candidates() {',
    '  $found = @()',
    '  foreach ($p in (Get-Process -Name $name -ErrorAction SilentlyContinue)) {',
    '    try { if ($p.Path -eq $exe) { $found += $p.Id } } catch {}',
    '  }',
    '  return $found',
    '}',
    'function Running() {',
    '  foreach ($procId in (Candidates)) { return $true }',
    '  return $false',
    '}',
    '"$([DateTime]::Now.ToString(\'o\')) armed pid=$PID mode=$mode" | Out-File -FilePath $marker -Encoding utf8 -Append',
    'Note "watchdog start pid=$PID mode=$mode detect=name-filter"',
    'if ($mode -ne "restart") {',
    '  Note "probe mode: leaving the application alone"',
    '  [Threading.Thread]::Sleep(3000)',
    '  Note "watchdog end"',
    '  return',
    '}',
    '# Let the helper record that the watchdog is alive before anything dies.',
    '[Threading.Thread]::Sleep(1200)',
    '$procs = @(Candidates)',
    'Note ("matched pids: " + ($procs -join \',\'))',
    'foreach ($procId in $procs) {',
    '  $killed = $false',
    '  try { (Get-Process -Id $procId -ErrorAction Stop).Kill(); $killed = $true } catch { }',
    '  if (-not $killed) { & taskkill.exe /F /PID $procId | Out-Null }',
    '  Note "kill pid=$procId direct=$killed"',
    '}',
    'for ($i = 0; $i -lt 60; $i++) {',
    '  [Threading.Thread]::Sleep(200)',
    '  if (-not (Running)) { break }',
    '}',
    'Note "application gone=$(-not (Running))"',
    '[Threading.Thread]::Sleep(600)',
    '$attempt = 0',
    '$back = $false',
    'while ($attempt -lt 3) {',
    '  $attempt++',
    '  try {',
    '    Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)',
    '    Note "relaunch issued attempt=$attempt"',
    '  } catch {',
    '    Note "relaunch failed attempt=${attempt}: $_"',
    '  }',
    '  for ($j = 0; $j -lt 30; $j++) {',
    '    [Threading.Thread]::Sleep(200)',
    '    if (Running) { $back = $true; break }',
    '  }',
    '  Note "running again=$back attempt=$attempt"',
    '  if ($back) { break }',
    '  [Threading.Thread]::Sleep(800)',
    '}',
    'Note "watchdog end"',
  ].join('\n')
}

/**
 * Windows PowerShell 5.1 executable under the system root.
 *
 * @returns Absolute path of powershell.exe.
 */
function systemPowerShellPath() {
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** Exit code the package-manager probe uses to report "an install is running". */
const PROBE_BUSY_EXIT = 3

/** How long the package-manager probe may take before it is treated as "not busy". */
const PROBE_TIMEOUT_MS = 4000

/**
 * Whether a package manager is installing right now.
 *
 * The lockfile is written at the *end* of an install, so freshness alone cannot
 * see an install that is still running — exactly the window where killing the
 * app does the most damage. This asks the OS instead: a node process whose
 * command line mentions pnpm is taken as an install in flight.
 *
 * The answer travels through the exit code rather than stdout on purpose: this
 * sandbox refuses to spawn a child with piped stdio, and a probe that cannot
 * run must read as "not busy" rather than as an error.
 *
 * @returns true when a package manager process is alive.
 */
function packageManagerRunning() {
  return new Promise((resolve) => {
    const query = [
      "$busy = (Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" |",
      "  Where-Object { $_.CommandLine -match 'pnpm' } | Measure-Object).Count",
      `if ($busy -gt 0) { exit ${PROBE_BUSY_EXIT} } else { exit 0 }`,
    ].join('\n')
    let settled = false
    const finish = (busy) => {
      if (settled) return
      settled = true
      resolve(busy)
    }
    let child
    try {
      child = spawn(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', query], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {
      finish(false)
      return
    }
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === PROBE_BUSY_EXIT))
    setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Already gone.
      }
      finish(false)
    }, PROBE_TIMEOUT_MS)
  })
}

/**
 * Build the console-free launcher the Task Scheduler starts instead of a console program.
 *
 * The script host is a GUI-subsystem executable, so the task creates no console at all,
 * and window style `0` starts the watchdog fully hidden. Launching PowerShell straight
 * from the task instead races with the console the task creates for it, which is the
 * window that stayed on screen after a restart.
 *
 * Exported as a pure builder, like its watchdog counterpart.
 *
 * @param powershellPath - Absolute path of powershell.exe.
 * @param watchdogPath - The watchdog script to start.
 * @returns VBScript source for the launcher.
 */
export function watchdogLauncherSource(powershellPath, watchdogPath) {
  const command = `"${powershellPath}" -NoProfile -NoLogo -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${watchdogPath}"`
  return [
    'Option Explicit',
    'Dim shell',
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Run ${vbsQuote(command)}, 0, False`,
  ].join('\r\n')
}

/**
 * Build the helper that arms a watchdog and then ends the application.
 *
 * Killing by executable path — not by process tree — keeps this process alive through its
 * own kill for as long as the job object allows, and the watchdog does not depend on this
 * process surviving at all.
 *
 * Exported as a pure builder. Every path it writes is an argument, with the module's own
 * status path as the default, so a test can generate a helper into a scratch directory.
 *
 * @param executable - Absolute path of the application executable.
 * @param logPath - File the helper appends its progress to.
 * @param watchdogPath - The PowerShell watchdog to arm through the Task Scheduler.
 * @param launcherPath - Script-host launcher that starts the watchdog without a console.
 * @param markerPath - File whose existence proves a watchdog is running.
 * @param taskName - Scheduled-task name that runs the watchdog outside the job.
 * @param mode - `'restart'` to kill after arming, `'probe'` to report and stop.
 * @param statusPath - File the helper publishes its arming result to.
 * @returns PowerShell source for the helper.
 */
export function restartHelperScript(
  executable,
  logPath,
  watchdogPath,
  launcherPath,
  markerPath,
  taskName,
  mode,
  statusPath = ARM_STATUS_PATH,
) {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$exe = ${psQuote(executable)}`,
    `$log = ${psQuote(logPath)}`,
    `$watchdog = ${psQuote(watchdogPath)}`,
    `$launcher = ${psQuote(launcherPath)}`,
    `$marker = ${psQuote(markerPath)}`,
    `$status = ${psQuote(statusPath)}`,
    `$task = ${psQuote(taskName)}`,
    `$mode = ${psQuote(mode)}`,
    '$scriptHost = Join-Path $env:SystemRoot \'System32\\WindowsPowerShell\\v1.0\\powershell.exe\'',
    'function Note($line) { "$([DateTime]::Now.ToString(\'o\')) $line" | Out-File -FilePath $log -Encoding utf8 -Append }',
    'function WaitMarker() {',
    `  for ($i = 0; $i -lt ${String(ARM_POLLS)}; $i++) {`,
    '    if (Test-Path -LiteralPath $marker) { return $true }',
    '    [Threading.Thread]::Sleep(200)',
    '  }',
    '  return $false',
    '}',
    'Note "helper start pid=$PID exe=$exe"',
    `[Threading.Thread]::Sleep(${String(RESTART_LEAD_MS)})`,
    'Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue',
    '$method = "none"',
    '$armed = $false',
    '',
    '# Arm the watchdog outside this process tree: the Scheduled Task service is not the',
    '# application, so its child neither inherits the job object nor dies with the kill.',
    '$startAt = (Get-Date).AddMinutes(5).ToString(\'HH:mm\')',
    '$taskHost = Join-Path $env:SystemRoot \'System32\\wscript.exe\'',
    '',
    '# Attempt 1: let the script host start the watchdog with window style 0. A console',
    '# program launched straight from the Task Scheduler gets a bidirectional console, and',
    '# -WindowStyle Hidden races with it; wscript is a GUI-subsystem host, so no console is',
    '# created at all.',
    '$action = "`"$taskHost`" `"$launcher`""',
    '& schtasks.exe /Create /TN $task /TR $action /SC ONCE /ST $startAt /F | Out-Null',
    '$created = $LASTEXITCODE',
    'Note "schtasks create exit=$created (hidden launcher)"',
    'if ($created -eq 0) {',
    '  & schtasks.exe /Run /TN $task | Out-Null',
    '  Note "schtasks run exit=$LASTEXITCODE (hidden launcher)"',
    '  $armed = WaitMarker',
    '  Note "task watchdog alive=$armed (hidden launcher)"',
    '  if ($armed) { $method = "task-hidden" }',
    '  & schtasks.exe /Delete /TN $task /F | Out-Null',
    '  Note "schtasks delete exit=$LASTEXITCODE (hidden launcher)"',
    '}',
    '',
    '# Attempt 2: the same task running PowerShell directly. This is the shape that may',
    '# flash a console window, kept only so a machine without Windows Script Host still',
    '# restarts instead of doing nothing.',
    'if (-not $armed) {',
    '  $action = "`"$scriptHost`" -NoProfile -NoLogo -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$watchdog`""',
    '  & schtasks.exe /Create /TN $task /TR $action /SC ONCE /ST $startAt /F | Out-Null',
    '  $created = $LASTEXITCODE',
    '  Note "schtasks create exit=$created (direct powershell)"',
    '  if ($created -eq 0) {',
    '    & schtasks.exe /Run /TN $task | Out-Null',
    '    Note "schtasks run exit=$LASTEXITCODE (direct powershell)"',
    '    $armed = WaitMarker',
    '    Note "task watchdog alive=$armed (direct powershell)"',
    '    if ($armed) { $method = "task-visible" }',
    '    & schtasks.exe /Delete /TN $task /F | Out-Null',
    '    Note "schtasks delete exit=$LASTEXITCODE (direct powershell)"',
    '  }',
    '}',
    '',
    '# Nothing else is attempted on purpose. Launching explorer.exe from here produced a',
    '# 0xC0000142 "application could not start" dialog instead of a hidden helper: the shell',
    '# is a singleton GUI process and does not survive being started from this context.',
    '',
    '# Refuse to kill the application without a live watchdog: a restart that closes the',
    '# window and never comes back is worse than no restart at all.',
    'if (-not $armed) {',
    '  Note "abort: no watchdog came alive, application left running"',
    "  ('{{\"armed\":false,\"mode\":\"{0}\"}}' -f $mode) | Out-File -FilePath $status -Encoding utf8",
    '  Note "helper done"',
    '  return',
    '}',
    'Note "watchdog armed via $method"',
    "('{{\"armed\":true,\"method\":\"{0}\",\"mode\":\"{1}\"}}' -f $method, $mode) | Out-File -FilePath $status -Encoding utf8",
    '',
    '# The helper never kills anything. It lives inside the application job, so any kill it',
    '# performed could end the job and take the helper with it — that is exactly how an',
    '# earlier version left the window dead with a recovery dialog. The watchdog owns the',
    '# kill from outside, so this process has finished its work here.',
    'Note "helper done: watchdog owns the kill"',
  ].join('\n')
}

/**
 * Start the helper that arms a watchdog and kills the application.
 *
 * @param executable - Absolute path of the application executable.
 * @param mode - `'restart'` to kill after arming, `'probe'` to report and stop.
 * @returns The helper's process id, or undefined when the platform reports none.
 */
function launchRestartHelper(executable, mode = 'restart') {
  const script = restartHelperScript(
    executable,
    HELPER_LOG_PATH,
    WATCHDOG_PS1_PATH,
    WATCHDOG_LAUNCHER_PATH,
    WATCHDOG_MARKER_PATH,
    TASK_NAME,
    mode,
  )
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  // No `detached` here on purpose: a detached powershell.exe never runs its
  // -EncodedCommand script on this platform. See the module doc.
  const helper = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    { stdio: 'ignore', windowsHide: true },
  )
  helper.on('error', () => {
    // Reported through the route's answer and the helper log; nothing to recover here.
  })
  helper.unref()
  return helper.pid
}

/**
 * Whether the caller may restart this application.
 *
 * Two shapes are accepted. A page served by this Host sends the header below; without a
 * preflight no cross-origin page can set it, and this route answers no CORS headers, so a
 * third-party site cannot reach the rest. The desktop shell forwards page requests to the
 * Host with `Host`, `Origin`, and cookies stripped, so on a loopback peer that absence is
 * the trusted desktop shape rather than a missing signal.
 *
 * @param request - Node request.
 * @returns true when the caller is this application's own page.
 */
function trustedHostName(host) {
  const name = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split(':')[0]
  if (name === '' || name === undefined) return false
  if (name === '127.0.0.1' || name === 'localhost' || name === '::1') return true
  const configured = String(process.env.DSH_TRUSTED_HOSTS || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  return configured.includes(name)
}

/**
 * Whether the caller may restart this application.
 *
 * Three shapes are accepted.
 *  1. The desktop shell's own marker header.
 *  2. The page's apply header: a cross-origin page cannot set it without a preflight, and
 *     none of these routes answer CORS headers.
 *  3. A page served by this Host (or by the NAS gateway in front of it): `Origin` and
 *     `Host` name the same trusted host. Browsers always send both, so the old
 *     "no Host and no Origin" loopback rule never matched a real page — a gateway that
 *     strips the custom header left the button dead.
 *
 * @param request - Node request.
 * @returns true when the caller is this application's own page.
 */
function sameOriginCaller(request) {
  if (request.headers['x-dsh-desktop-restart'] === '1') return true
  /* The page's own apply call carries this header. A cross-origin page cannot set
   * it without a preflight, and this route answers no CORS headers. */
  if (request.headers['x-ui-optimize-apply'] === '1') return true
  const origin = request.headers.origin
  const host = request.headers.host
  if (typeof origin === 'string' && typeof host === 'string') {
    try {
      if (new URL(origin).host === host && trustedHostName(host)) return true
    } catch (error) {
      /* An unparsable Origin is treated as foreign. */
    }
  }
  if (request.headers.host !== undefined || request.headers.origin !== undefined) return false
  if (request.headers.forwarded !== undefined) return false
  const address = request.socket.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * Write both watchdog scripts for the current executable.
 *
 * @param executable - Absolute path of the application executable.
 */
function writeWatchdogs(executable, mode) {
  writeFileSync(WATCHDOG_PS1_PATH, watchdogSource(executable, HELPER_LOG_PATH, WATCHDOG_MARKER_PATH, mode), 'ascii')
  writeFileSync(WATCHDOG_LAUNCHER_PATH, watchdogLauncherSource(systemPowerShellPath(), WATCHDOG_PS1_PATH), 'ascii')
}

/**
 * Wait for a probe helper to publish its arming result.
 *
 * @param deadlineMs - Upper bound in milliseconds.
 * @returns Parsed status, or undefined when the helper never published one.
 */
async function waitForArmStatus(deadlineMs) {
  const limit = Date.now() + deadlineMs
  while (Date.now() < limit) {
    if (existsSync(ARM_STATUS_PATH)) {
      try {
        // Windows PowerShell 5.1 writes UTF-8 *with* a BOM for `-Encoding utf8`, and
        // JSON.parse rejects a leading BOM as an unexpected token. Strip it first.
        return JSON.parse(readFileSync(ARM_STATUS_PATH, 'utf8').replace(/^\uFEFF/, ''))
      } catch {
        // The helper creates the file before writing it, so a parse failure here may just
        // mean half a file. Keep polling until the deadline instead of giving up.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return undefined
}

/**
 * Answer one HTTP request on this plugin's route.
 *
 * @param ctx - Host context owning the composed services.
 * @param request - Node request.
 * @param response - Node response.
 */
const SPEC_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const SPEC_VERSION = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i

/** Read `{ packages: [{ name, version }] }` and turn it into `name@version` specs.
 *  Everything is validated here: the values end up in a shell script. */
function parseApplyBody(body) {
  let parsed
  try {
    parsed = JSON.parse(body || '{}')
  } catch {
    throw new Error('body is not JSON')
  }
  const list = Array.isArray(parsed.packages) ? parsed.packages : []
  if (list.length === 0) throw new Error('packages is empty')
  if (list.length > 40) throw new Error('too many packages')
  const seen = new Set()
  const specs = []
  for (const item of list) {
    const name = typeof item?.name === 'string' ? item.name.trim() : ''
    const version = typeof item?.version === 'string' ? item.version.trim() : ''
    if (!SPEC_NAME.test(name)) throw new Error('bad package name: ' + name)
    if (!SPEC_VERSION.test(version)) throw new Error('bad version: ' + version)
    const spec = name + '@' + version
    if (seen.has(spec)) continue
    seen.add(spec)
    specs.push(spec)
  }
  if (specs.length === 0) throw new Error('packages is empty')
  return specs
}

/**
 * The profile directory that owns this Host.
 *
 * `profileContext.dir` is the only authoritative source. Deriving it from
 * `DSH_HOME` plus a guessed profile name is wrong on every install whose profile is
 * not literally called `web`: the desktop application uses `desktop`, so the batch
 * script looked for a `package.json` that was never there, failed at the first
 * `copyFileSync`, and the button did nothing while the UI reported progress.
 *
 * The env var and the lockfile probe stay as fallbacks for Hosts that compose this
 * bundle without a profile service.
 *
 * @param ctx - Host context owning the composed services.
 * @returns Absolute profile directory, possibly one that does not exist.
 */
export function resolveProfileDir(ctx) {
  try {
    const profile = ctx.get('profileContext')
    const dir = profile === undefined || profile === null ? '' : profile.dir
    if (typeof dir === 'string' && dir !== '') return dir
  } catch {
    /* No profile service on this Host: fall through to the environment. */
  }
  const fromEnv = process.env.DSH_PROFILE_DIR
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  const cwd = process.cwd()
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return cwd
  return join(process.env.DSH_HOME || '', 'profiles', 'web')
}

/**
 * The port the staged Windows helper must call back on.
 *
 * The web server binds an OS-assigned port by default and the desktop app therefore
 * has a different one on every launch, so a constant (or `DSH_UPSTREAM_PORT`, which
 * fnOS sets and the desktop app does not) would make the post-install restart call a
 * closed port. Ask the live server first.
 *
 * @param ctx - Host context owning the composed services.
 * @returns Listening port as a string, or the environment fallback.
 */
export function resolveRestartPort(ctx) {
  try {
    const server = ctx.get('webServer')
    const port = server === undefined || server === null ? undefined : server.port
    if (typeof port === 'number' && port > 0) return String(port)
  } catch {
    /* Fall through to the environment: an older Host may not expose the getter. */
  }
  return process.env.DSH_UPSTREAM_PORT || '3080'
}

/** The bash helper used on fnOS (every non-Windows host): one pnpm add per package,
 *  with the same `pkg ...` markers as the Node helper so the page can judge each row
 *  on its own. A failed package restores only its own manifests; the batch asks the
 *  fnOS gateway to restart DSH only when at least one package landed. */
export function renderApplyScript(specs, profile) {
  const log = join(APPLY_DIR, 'apply.log')
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const lines = [
    '#!/bin/bash',
    'set -u',
    'exec >>' + JSON.stringify(log) + ' 2>&1',
    'echo "== $(date -Is) apply start =="',
    'cd ' + JSON.stringify(profile) + ' || { echo "no profile dir"; exit 1; }',
    'sleep 1',
    'applied=0',
    'index=0',
    'specs=(' + specs.map((spec) => JSON.stringify(spec)).join(' ') + ')',
    'for spec in "${specs[@]}"; do',
    '  pkg_backup="package.json.bak-' + stamp + '-${index}"',
    '  lock_backup="pnpm-lock.yaml.bak-' + stamp + '-${index}"',
    '  cp -p package.json "$pkg_backup"',
    '  cp -p pnpm-lock.yaml "$lock_backup" 2>/dev/null || true',
    '  echo "pkg start $spec"',
    '  /vol1/@apphome/fn-deepseek-harness/.npm-global/bin/pnpm add "$spec" --registry=' + APPLY_REGISTRY,
    '  rc=$?',
    '  if [ $rc -ne 0 ]; then',
    '    echo "pnpm failed rc=$rc for $spec"',
    '    cp -p "$pkg_backup" package.json',
    '    cp -p "$lock_backup" pnpm-lock.yaml 2>/dev/null || true',
    '    echo "pkg failed $spec (restored)"',
    '  else',
    '    applied=$((applied + 1))',
    '    echo "pkg ok $spec"',
    '  fi',
    '  index=$((index + 1))',
    'done',
    'echo "apply summary $applied/${#specs[@]} updated"',
    'if [ $applied -eq 0 ]; then',
    '  echo "== $(date -Is) apply done (rc=1) =="',
    '  exit 1',
    'fi',
    'echo "pnpm ok — asking the gateway to restart DSH"',
    /* Fire and forget: the gateway answers only after it has stopped this process, so
     * waiting for the response here can only ever end in a timeout — and a timeout that
     * leaves DSH running, which is exactly what happened on 2026-11-23 01:00. */
    '  ( curl -sS -m 3 --unix-socket ' + JSON.stringify(process.env.DSH_GATEWAY_SOCK || '/vol1/@appcenter/fn-deepseek-harness/app.sock') +
      ' -X POST -H "x-requested-with: fetch" -H "x-trim-isadmin: true" http://localhost/__fnos-gateway/control/web/restart >/dev/null 2>&1 & )',
    'echo "restart requested — not waiting, the gateway is about to stop this process"',
    'echo "== $(date -Is) apply done (rc=0) =="',
  ]
  return lines.join('\n') + '\n'
}

function writeApplyScript(specs, profile) {
  mkdirSync(APPLY_DIR, { recursive: true })
  const script = join(APPLY_DIR, 'apply.sh')
  writeFileSync(script, renderApplyScript(specs, profile), { mode: 0o700 })
  return script
}

/**
 * Windows (the desktop app) has no POSIX shell, so the staged helper is written as a
 * plain Node script instead and started with this very executable. Same contract:
 * back up the manifests, `pnpm add` the batch, roll back on failure, restart only on
 * success — the difference is that the restart goes through our own HTTP route, since
 * the fnOS gateway socket does not exist here.
 */
/**
 * Every way this machine might reach pnpm, most reliable first.
 *
 * `pnpm` is not on PATH for a desktop install: the application ships its own runtime
 * under `$DSH_HOME/dsh-runtimes/<runtime>/dependencies/pnpm/bin/pnpm.cjs`, and the
 * helper used to spawn a bare `pnpm.cmd`, which Windows answers with
 * "'pnpm.cmd' is not recognized" — exit 1, rollback, and a progress log that said
 * nothing useful. Running the bundled CLI through `process.execPath` needs no PATH at
 * all, so it goes first; the PATH forms stay as fallbacks for other installs.
 *
 * @returns Candidate commands, each `{ file, node, shell }`.
 */
export function resolvePnpmCandidates(ctx) {
  const candidates = []
  const push = (entry) => {
    if (candidates.some((item) => item.file === entry.file && item.node === entry.node)) return
    candidates.push(entry)
  }
  const fromEnv = process.env.DSH_PNPM
  if (typeof fromEnv === 'string' && fromEnv !== '') {
    push({ file: fromEnv, node: /\.(?:c|m)js$/i.test(fromEnv), shell: false })
  }
  /* `DSH_HOME` is often absent inside the packaged application even though the home
   * clearly exists on disk: the Host then looked in a relative `dsh-runtimes`, found
   * nothing, fell through to `pnpm.cmd`, and the batch failed with the same "not
   * recognized" line as before. Derive the home from the profile service first — that
   * is the one directory the Host is guaranteed to know — then the env var, then the
   * default location. */
  const homes = []
  try {
    const dir = ctx === undefined || ctx === null ? '' : ctx.get('profileContext').dir
    if (typeof dir === 'string' && dir !== '') homes.push(resolve(dir, '..', '..'))
  } catch {
    /* No profile service: rely on the other sources. */
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '') homes.push(process.env.DSH_HOME)
  homes.push(join(homedir(), '.dsh'))
  for (const home of homes) {
    let entries = []
    try {
      entries = readdirSync(join(home, 'dsh-runtimes'))
    } catch {
      entries = []
    }
    for (const entry of entries) {
      for (const name of ['pnpm.cjs', 'pnpm.mjs']) {
        const file = join(home, 'dsh-runtimes', entry, 'dependencies', 'pnpm', 'bin', name)
        if (existsSync(file)) push({ file, node: true, shell: false })
      }
    }
  }
  if (process.platform === 'win32') push({ file: 'pnpm.cmd', node: false, shell: true })
  else push({ file: 'pnpm', node: false, shell: false })
  return candidates
}

/** True when a PID refers to a live process (EPERM still means "it exists"). */
function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !!error && error.code === 'EPERM'
  }
}

/**
 * One apply batch at a time. Without this guard every click (or every retry after a
 * page reload) starts another pnpm process against the same node_modules: pnpm then
 * fails with `ERR_PNPM_ENOENT ... rename ... node_modules\<pkg>` while the other run is
 * mid-import, and one batch's rollback can overwrite the other's installed version.
 */
function applyBatchActive() {
  if (applyDispatching || applyChild !== null) return true
  try {
    const holder = JSON.parse(readFileSync(APPLY_LOCK_PATH, 'utf8'))
    if (holder && holder.pid !== process.pid && processIsAlive(holder.pid)) return true
  } catch {
    /* No lock, or a torn one from a dead child: nothing is running. */
  }
  return false
}

export function renderApplyNodeScript(specs, port, profile, ctx, runId) {
  const log = join(APPLY_DIR, 'apply.log')
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const run = typeof runId === 'string' && runId.length > 0
    ? runId
    : stamp + '-' + Math.random().toString(36).slice(2, 8)
  const lock = join(APPLY_DIR, 'apply.lock')
  const body = `import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const log = ${JSON.stringify(log)}
const profile = ${JSON.stringify(profile)}
const specs = ${JSON.stringify(specs)}
const stamp = ${JSON.stringify(stamp)}
const runId = ${JSON.stringify(run)}
const lockFile = ${JSON.stringify(lock)}
const port = ${JSON.stringify(String(port))}
const say = (line) => appendFileSync(log, line + '\\n')

const releaseLock = () => { try { rmSync(lockFile, { force: true }) } catch {} }
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return !!error && error.code === 'EPERM' }
}
const lockText = JSON.stringify({ pid: process.pid, runId: runId, startedAt: new Date().toISOString() })
try {
  writeFileSync(lockFile, lockText, { flag: 'wx' })
} catch (error) {
  if (!error || error.code !== 'EEXIST') throw error
  let holder = null
  try { holder = JSON.parse(readFileSync(lockFile, 'utf8').replace(/^\\uFEFF/, '')) } catch {}
  if (holder && alive(holder.pid)) {
    /* Another Host process already owns this batch; do not touch node_modules. */
    say('== ' + new Date().toISOString() + ' apply refused run=' + runId + ': another batch is running (pid ' + String(holder.pid) + ') ==')
    process.exit(3)
  }
  /* The former owner died without cleaning up: take the stale lock over. */
  writeFileSync(lockFile, lockText)
}
say('== ' + new Date().toISOString() + ' apply start (node) run=' + runId + ' ==')
const pkg = join(profile, 'package.json')
const lock = join(profile, 'pnpm-lock.yaml')
const registry = ${JSON.stringify('https://registry.npmjs.org/')}
const candidates = ${JSON.stringify(resolvePnpmCandidates(ctx))}

/* Windows shells answer in the OEM code page: decoding those bytes as UTF-8 turned
 * every error into question marks. Fall back to GBK only when the UTF-8 reading is
 * visibly broken, so normal pnpm output stays as it is. */
const decode = (chunk) => {
  if (!chunk || chunk.length === 0) return ''
  const utf8 = chunk.toString('utf8')
  if (!utf8.includes(String.fromCharCode(0xFFFD))) return utf8
  try { return new TextDecoder('gbk').decode(chunk) } catch { return utf8 }
}
let applied = 0

/* One pnpm call per package. A single bad version used to roll the whole batch back,
 * so one 404 took every other plugin down with it; now each spec gets its own run and
 * its own backup, and a failure only restores the files of that one package. */
for (let index = 0; index < specs.length; index += 1) {
  const spec = specs[index]
  const pkgBackup = pkg + '.bak-' + stamp + '-' + String(index)
  const lockBackup = lock + '.bak-' + stamp + '-' + String(index)
  copyFileSync(pkg, pkgBackup)
  if (existsSync(lock)) copyFileSync(lock, lockBackup)
  say('pkg start ' + spec)
  let ok = false
  for (const candidate of candidates) {
    const file = candidate.node === true ? process.execPath : candidate.file
    const args = candidate.node === true
      ? [candidate.file, 'add', spec, '--registry=' + registry]
      : ['add', spec, '--registry=' + registry]
    say('running ' + candidate.file + ' for ' + spec)
    const attempt = spawnSync(file, args, {
      cwd: profile,
      shell: candidate.shell === true,
      encoding: 'buffer',
    })
    if (attempt.error) {
      say('cannot run ' + candidate.file + ': ' + String(attempt.error.message || attempt.error))
      continue
    }
    say(decode(attempt.stdout) + decode(attempt.stderr))
    if (attempt.status === 0) { ok = true; break }
    say('pnpm failed rc=' + String(attempt.status) + ' via ' + candidate.file)
  }
  if (ok) { applied += 1; say('pkg ok ' + spec); continue }
  copyFileSync(pkgBackup, pkg)
  if (existsSync(lockBackup)) copyFileSync(lockBackup, lock)
  say('pkg failed ' + spec + ' (restored)')
}

say('apply summary ' + String(applied) + '/' + String(specs.length) + ' updated')
if (applied === 0) {
  say('== ' + new Date().toISOString() + ' apply done ==')
  releaseLock()
  process.exit(1)
}

/* Restarting is the Host's job: this detached child carries no browser session, and the
 * gateway answered its loopback POST with 401 after every successful batch. The Host
 * watches this process exit with code 0 and launches the restart helper itself. */
say('pnpm ok - asking DSH to restart')
say('== ' + new Date().toISOString() + ' apply done ==')
releaseLock()
`
  return body
}

function writeApplyNodeScript(specs, port, profile, ctx, runId) {
  mkdirSync(APPLY_DIR, { recursive: true })
  const script = join(APPLY_DIR, 'apply.mjs')
  writeFileSync(script, renderApplyNodeScript(specs, port, profile, ctx, runId), { mode: 0o700 })
  return script
}

/**
 * The page judges each row from the log's `pkg ...` markers, but pnpm's progress
 * output runs to dozens of lines per package. A plain tail of 60 lines would drop
 * every marker except the last package's and the page would call the earlier ones
 * failed. Keep the raw tail for display and every verdict marker of this run, in
 * log order.
 */
export function applyLogWindow(current) {
  const tailStart = Math.max(0, current.length - 60)
  const isMarker = function (line) {
    return line.indexOf('pkg start ') === 0
      || line.indexOf('pkg ok ') === 0
      || line.indexOf('pkg failed ') === 0
      || line.indexOf('apply summary ') === 0
      || line.indexOf('apply queued') !== -1
      || line.indexOf('apply start') !== -1
      || line.indexOf('apply done') !== -1
      || line.indexOf('rolling back') !== -1
      || line.indexOf('rolled back') !== -1
      || line.indexOf('ERR_') !== -1
      || line.indexOf('spawn failed') !== -1
  }
  return current.filter(function (line, index) {
    return index >= tailStart || isMarker(line)
  })
}

async function handleRequest(ctx, request, response) {
  const reply = (status, body) => {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    response.end(JSON.stringify(body))
  }
  let pathname = RESTART_PATH
  try {
    pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    return reply(400, { ok: false, reason: 'bad-url' })
  }
  if (pathname === STATUS_PATH) {
    if (request.method !== 'GET') return reply(405, { ok: false, reason: 'method-not-allowed' })
    return reply(200, {
      ok: true,
      desktop: desktopExecutable() !== undefined,
      restarting: restartInFlight(),
      activeAgents: activeAgentCount(ctx),
      logPath: HELPER_LOG_PATH,
    })
  }
  if (pathname === DIAGNOSE_PATH) {
    if (request.method !== 'POST') return reply(405, { ok: false, reason: 'method-not-allowed' })
    if (!sameOriginCaller(request)) return reply(403, { ok: false, reason: 'cross-origin' })
    const executable = desktopExecutable()
    if (executable === undefined) return reply(409, { ok: false, reason: 'not-desktop' })
    try {
      rmSync(ARM_STATUS_PATH, { force: true })
      writeWatchdogs(executable, 'probe')
      launchRestartHelper(executable, 'probe')
    } catch (error) {
      return reply(500, {
        ok: false,
        reason: 'spawn-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    const status = await waitForArmStatus(15_000)
    return reply(200, {
      ok: status?.armed === true,
      diagnostic: status ?? { armed: false, reason: 'helper did not report in time' },
      logPath: HELPER_LOG_PATH,
    })
  }
  if (pathname === APPLY_LOG_PATH) {
    // Progress for the restart batch: the child does all its work in one pnpm run, so the
    // only honest progress report is its own log. Reading it costs one small file read.
    if (request.method !== 'GET') return reply(405, { ok: false, reason: 'method-not-allowed' })
    const logPath = join(APPLY_DIR, 'apply.log')
    if (!existsSync(logPath)) return reply(200, { ok: true, lines: [], running: false, runId: null, mtime: null })
    let text = ''
    try {
      text = readFileSync(logPath, 'utf8')
    } catch {
      text = ''
    }
    const all = text.split('\n').filter(function (line) { return line.trim().length > 0 })
    let mtime = null
    try {
      mtime = statSync(logPath).mtime.toISOString()
    } catch {
      mtime = null
    }
    let lastStart = -1
    for (let i = all.length - 1; i >= 0; i -= 1) {
      /* 'apply queued' is written by the Host before it spawns the child, so a page
       * polling right after the click never mistakes the previous finished run for
       * the new one. */
      if (all[i].indexOf('apply start') !== -1 || all[i].indexOf('apply queued') !== -1) {
        lastStart = i
        break
      }
    }
    const running = lastStart >= 0 && !all.slice(lastStart).some(function (line) {
      return line.indexOf('apply done') !== -1
    })
    /* Only the current run: older runs are history, and showing them made a finished
     * batch look like it was still installing. */
    const current = lastStart >= 0 ? all.slice(lastStart) : []
    const runMatch = lastStart >= 0 ? /run=([A-Za-z0-9._-]+)/.exec(all[lastStart]) : null
    return reply(200, { ok: true, lines: applyLogWindow(current), running, runId: runMatch ? runMatch[1] : null, mtime })
  }
  if (pathname === APPLY_PATH) {
    if (request.method !== 'POST') return reply(405, { ok: false, reason: 'method-not-allowed' })
    if (!sameOriginCaller(request)) return reply(403, { ok: false, reason: 'cross-origin' })
    let body = ''
    for await (const chunk of request) {
      body += chunk
      if (body.length > 64 * 1024) return reply(413, { ok: false, reason: 'too-large' })
    }
    let specs
    try {
      specs = parseApplyBody(body)
    } catch (error) {
      return reply(400, {
        ok: false,
        reason: 'bad-request',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    /* Refuse a second batch outright. The page disables its button, but a remount, a
     * second tab, or a retry right after a refresh can still fire another POST; two
     * pnpm processes writing the same node_modules produced ERR_PNPM_ENOENT renames
     * and rolled back half-installed packages. */
    if (applyBatchActive()) {
      return reply(409, {
        ok: false,
        reason: 'busy',
        message: 'An update batch is already running; wait for it to finish before starting another.',
      })
    }
    applyDispatching = true
    const logPath = join(APPLY_DIR, 'apply.log')
    let queuedLogged = false
    try {
      // Two shapes, one contract: Linux stages a bash script and asks the fnOS gateway
      // socket to restart; Windows (the desktop app) stages a Node script and restarts
      // through our own HTTP route. Anything else refuses instead of guessing.
      const windows = process.platform === 'win32'
      const profile = resolveProfileDir(ctx)
      /* Fail loudly here rather than letting the staged script discover it. A wrong
       * profile used to surface only as an empty batch: the helper died on its first
       * copyFileSync and the UI showed progress for work that never started. */
      if (!existsSync(join(profile, 'package.json'))) {
        return reply(500, {
          ok: false,
          reason: 'profile-missing',
          message: 'No package.json under the profile directory: ' + profile,
        })
      }
      const runId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
      mkdirSync(APPLY_DIR, { recursive: true })
      /* The marker is what a polling page sees first: it names this run, so the previous
       * run's finished log cannot be mistaken for this batch's verdict. */
      appendFileSync(logPath, '== ' + new Date().toISOString() + ' apply queued (node) run=' + runId + ' ==\n')
      queuedLogged = true
      const script = windows
        ? writeApplyNodeScript(specs, resolveRestartPort(ctx), profile, ctx, runId)
        : writeApplyScript(specs, profile)
      const child = windows
        ? spawn(process.execPath, [script], {
            detached: true,
            stdio: 'ignore',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          })
        : spawn('/bin/bash', [script], { detached: true, stdio: 'ignore' })
      applyChild = child
      // Never let a failed exec kill the host: without this listener Node rethrows.
      child.on('error', function (error) {
        if (applyChild === child) applyChild = null
        try {
          appendFileSync(
            logPath,
            '== ' + new Date().toISOString() + ' spawn failed: ' + (error && error.message ? error.message : String(error)) + ' ==\n'
              + '== ' + new Date().toISOString() + ' apply done ==\n',
          )
        } catch {
          /* logging must never be the thing that breaks the request */
        }
      })
      child.once('exit', function (code) {
        if (applyChild === child) applyChild = null
        if (!windows || code !== 0) return
        /* The child has no browser session: its authenticated POST to the restart route
         * came back 401, so the batch finished installed while the old Host kept
         * running. The Host itself owns the restart helper; schedule it here. */
        try {
          const executable = desktopExecutable()
          if (executable === undefined || !existsSync(executable) || restartInFlight()) return
          writeWatchdogs(executable, 'restart')
          const helperPid = launchRestartHelper(executable, 'restart')
          if (helperPid !== undefined) restartingSince = Date.now()
        } catch (error) {
          try {
            appendFileSync(
              logPath,
              '== ' + new Date().toISOString() + ' restart launch failed: ' + (error && error.message ? error.message : String(error)) + ' ==\n',
            )
          } catch {
            /* logging must never break the host */
          }
        }
      })
      child.unref()
      return reply(202, { ok: true, specs: specs.length, runId, logPath })
    } catch (error) {
      if (queuedLogged) {
        try {
          appendFileSync(
            logPath,
            '== ' + new Date().toISOString() + ' spawn failed: ' + (error && error.message ? error.message : String(error)) + ' ==\n'
              + '== ' + new Date().toISOString() + ' apply done ==\n',
          )
        } catch {
          /* logging must never be the thing that breaks the request */
        }
      }
      return reply(500, {
        ok: false,
        reason: 'spawn-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      applyDispatching = false
    }
  }
  if (pathname !== RESTART_PATH) return reply(404, { ok: false, reason: 'not-found' })
  if (request.method !== 'POST') return reply(405, { ok: false, reason: 'method-not-allowed' })
  if (!sameOriginCaller(request)) {
    return reply(403, { ok: false, reason: 'cross-origin' })
  }

  const executable = desktopExecutable()
  if (executable === undefined) {
    return reply(409, {
      ok: false,
      reason: 'not-desktop',
      message: 'This Host is not the desktop application, so there is no application to restart.',
    })
  }
  if (!existsSync(executable)) {
    return reply(500, { ok: false, reason: 'missing-executable', message: executable })
  }
  if (await installInProgress()) {
    return reply(409, {
      ok: false,
      reason: 'installing',
      message: 'A package manager is writing this profile right now; try again once the install finishes.',
    })
  }
  if (restartInFlight()) {
    return reply(202, {
      ok: true,
      restarting: true,
      duplicate: true,
      executable,
      logPath: HELPER_LOG_PATH,
    })
  }

  const activeAgents = activeAgentCount(ctx)
  let helperPid
  try {
    writeWatchdogs(executable, 'restart')
    helperPid = launchRestartHelper(executable, 'restart')
  } catch (error) {
    return reply(500, {
      ok: false,
      reason: 'spawn-failed',
      message: error instanceof Error ? error.message : String(error),
    })
  }
  if (helperPid === undefined) {
    return reply(500, {
      ok: false,
      reason: 'spawn-failed',
      message: 'The restart helper process could not be started.',
    })
  }
  restartingSince = Date.now()
  try {
    ctx.logger?.('desktop-restart')?.info?.('restart requested', {
      executable,
      activeAgents,
      helperPid,
      logPath: HELPER_LOG_PATH,
    })
  } catch {
    // Logging is best effort; the restart already owns the outcome.
  }
  return reply(202, {
    ok: true,
    restarting: true,
    activeAgents,
    helperPid,
    executable,
    logPath: HELPER_LOG_PATH,
  })
}

/**
 * Register the restart route for this Host's lifetime.
 *
 * @param ctx - Host context.
 */
export function apply(ctx) {
  // The plugin manager announces its own install phases on this event. Subscribing
  // is what lets a restart refuse while an install is *running*, instead of only
  // once it has written the lockfile at the end.
  ctx.on?.('plugin-manager/install-state', (progress) => {
    noteInstallPhase(progress?.phase)
  })
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: (request, response) => {
        const fail = (error) => {
          try {
            response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            response.end(
              JSON.stringify({
                ok: false,
                reason: 'internal',
                message: error instanceof Error ? error.message : String(error),
              }),
            )
          } catch {
            // The response is already gone; nothing else can be reported.
          }
        }
        try {
          const pending = handleRequest(ctx, request, response)
          if (pending !== undefined) pending.catch(fail)
        } catch (error) {
          fail(error)
        }
      },
    }),
  )
}
