// Jobs on an SSH resource: nohup/setsid there, output and exit code in
// files under its /tmp. Each question opens a short command; no stream is
// held, so a network drop does not touch the job. See
// private/exec-design.md for the full story and DECISION-trail.

import { logger } from '../server/logger.ts';
import type { JobStatus, Machine, MachineJobs } from './types.ts';

export const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const file = (jobId: string, end: string) => `/tmp/somora-exec-${jobId}.${end}`;

export function sshJobs(name: string, run: Machine['run']): MachineJobs {
  return {
    start: (jobId, command, cwd) => start(name, run, jobId, command, cwd),
    status: (jobId, pid) => status(name, run, jobId, pid),
    log: (jobId, maxBytes) => log(run, jobId, maxBytes),
    kill: (_jobId, pid, signal) => kill(run, pid, signal),
  };
}

async function start(name: string, run: Machine['run'], jobId: string, command: string, cwd: string | undefined) {
  const remoteOutFile = file(jobId, 'out');
  const remoteErrFile = file(jobId, 'err');
  const remotePidFile = file(jobId, 'pid');
  const remoteExitFile = file(jobId, 'exit');

  // Build the wrap-and-launch script:
  //
  //   setsid nohup sh -c '<inner>' </dev/null >/dev/null 2>&1 &   (Linux)
  //   nohup sh -c '<inner>' </dev/null >/dev/null 2>&1 &          (fallback)
  //   echo $! > pidfile
  //
  // The OUTER `&` puts the chain in the background of the SSH-driven
  // shell. nohup ignores SIGHUP so the wrapped sh keeps running when
  // we close the SSH connection. `setsid` (used when the remote has
  // it — standard on Linux, absent on macOS) makes the inner sh a
  // session/process-group LEADER, so killRemoteJob's `kill -SIG -pid`
  // takes down the whole tree: sh + the (command) subshell +
  // grandchildren. Without it (macOS fallback) only the inner sh is
  // addressable and a kill leaves the workload running — the
  // pre-2026-07-21 behavior on all targets (Juni-Audit 2026-06).
  //
  // The inner sh script writes its OWN PID to pidfile via $$ (= more
  // reliable than $! which captures nohup's PID, not the long-lived
  // sh's), redirects its stdio to the log files, runs the command,
  // and writes the exit code to exitfile.
  //
  // We capture the inner PID via the second-to-last write — small
  // sleep gives the inner sh enough time to actually fork and write
  // its $$ before we read it.
  // `|| exit 97` — a failed cd must ABORT the inner script. The old
  // `cd X && ` prefix only bound the cd to the pidfile-write; the
  // script then carried on and ran the command in $HOME while the
  // launcher reported failure — an untracked double-execution
  // (Juni-Audit 2026-06).
  const cwdPrefix = cwd ? `cd ${shellQuote(cwd)} || exit 97; ` : '';
  const innerScript =
    `${cwdPrefix}` +
    // Write our own PID first so the outer caller can grab it.
    `echo $$ > ${remotePidFile}; ` +
    // Run the command with stdio redirected to the log files. The
    // exec redirection persists for the rest of the script which is
    // exactly the command + exit write.
    `exec > ${remoteOutFile} 2> ${remoteErrFile} < /dev/null; ` +
    `(${command}); ` +
    `echo $? > ${remoteExitFile}`;
  const quotedInner = `sh -c '${innerScript.replace(/'/g, `'\\''`)}' </dev/null >/dev/null 2>&1`;
  const launcher =
    `if command -v setsid >/dev/null 2>&1; then setsid nohup ${quotedInner} & ` +
    `else nohup ${quotedInner} & fi; ` +
    // Tiny sleep so inner sh has time to write its $$ before we read
    // pidfile. 100ms is enough on any machine that's responsive
    // enough to run somora at all.
    `sleep 0.1; ` +
    `cat ${remotePidFile}`;

  const launchResult = await run(launcher, { timeoutMs: 10_000 });

  if (launchResult.code !== 0) {
    throw new Error(
      `exec: remote-background launcher failed on ${name} (exit ${launchResult.code}): ` +
        `${launchResult.stderr.slice(0, 300)}`,
    );
  }
  const pidStr = launchResult.stdout.trim();
  const pid = parseInt(pidStr, 10);
  if (!Number.isFinite(pid) || pid <= 0) {
    throw new Error(
      `exec: remote-background launcher returned non-numeric PID: ${JSON.stringify(pidStr)}`,
    );
  }

  return { pid, outFile: remoteOutFile, errFile: remoteErrFile };
}

async function status(name: string, run: Machine['run'], jobId: string, pid: number): Promise<JobStatus> {
  const exitFile = file(jobId, 'exit');
  // kill -0 returns 0 if the pid exists and we have permission to
  // signal it, non-zero otherwise (with stderr 'No such process'
  // when the pid is gone). We chain it with a probe of the exit
  // file so we can resolve "alive vs cleanly-ended-with-code-X" in
  // one round-trip.
  const probe = `if kill -0 ${pid} 2>/dev/null; then echo ALIVE; else if [ -r ${exitFile} ]; then echo ENDED:$(cat ${exitFile}):$(( $(date +%s) - $(stat -c %Y ${exitFile} 2>/dev/null || stat -f %m ${exitFile}) )); else echo GONE; fi; fi`;
  const r = await run(probe, { timeoutMs: 5_000 });
  const out = r.stdout.trim();
  if (out === 'ALIVE') {
    return { alive: true, exit_code: null };
  }
  if (out === 'GONE') {
    // Process not running and no exit-file — likely killed externally
    // or never wrote the exit marker (e.g. SIGKILL'd before reaching
    // the exit-write line). Treat as failed without exit code.
    return { alive: false, exit_code: null };
  }
  if (out.startsWith('ENDED:')) {
    const [code, ago] = out.slice('ENDED:'.length).split(':').map((n) => parseInt(n, 10));
    return { alive: false, exit_code: Number.isFinite(code) ? code! : null, ...(Number.isFinite(ago) && ago! >= 0 ? { endedAgoMs: ago! * 1000 } : {}) };
  }
  // Something we didn't expect — log and treat as still running so
  // we don't false-finish a job. Next poll will retry.
  logger.warn({
    msg: 'exec.remote.poll_unrecognized',
    job_id: jobId,
    target: name,
    output: out.slice(0, 100),
  });
  return { alive: true, exit_code: null };
}

async function log(run: Machine['run'], jobId: string, maxBytesPerStream: number) {
  const outFile = file(jobId, 'out');
  const errFile = file(jobId, 'err');
  // Run both tails in parallel via a single shell so we save a
  // round-trip. Marker lines bracket each stream so we can split
  // the combined output even if one stream is empty.
  // `printf '\n'` before each END marker: when the log doesn't end in
  // a newline (live mid-line output, `printf` without \n), the marker
  // would glue onto the last line and the split-regex below — which
  // requires `\n---…END---` — silently matched nothing, so live
  // output read as "no output" (Juni-Audit 2026-06). The extra \n is
  // absorbed by the non-greedy capture when the log DID end cleanly.
  const cmd =
    `echo '---SOMORA_STDOUT_BEGIN---'; ` +
    `tail -c -${maxBytesPerStream} ${outFile} 2>/dev/null || true; ` +
    `printf '\\n---SOMORA_STDOUT_END---\\n'; ` +
    `echo '---SOMORA_STDERR_BEGIN---'; ` +
    `tail -c -${maxBytesPerStream} ${errFile} 2>/dev/null || true; ` +
    `printf '\\n---SOMORA_STDERR_END---\\n'`;
  const r = await run(cmd, {
    timeoutMs: 10_000,
    maxOutputBytes: maxBytesPerStream * 2 + 1024,
  });
  const out = r.stdout;
  const stdoutMatch = /---SOMORA_STDOUT_BEGIN---\n([\s\S]*?)\n---SOMORA_STDOUT_END---/.exec(out);
  const stderrMatch = /---SOMORA_STDERR_BEGIN---\n([\s\S]*?)\n---SOMORA_STDERR_END---/.exec(out);
  return {
    stdout: stdoutMatch?.[1] ?? '',
    stderr: stderrMatch?.[1] ?? '',
    truncated: r.truncated,
    outFile,
    errFile,
  };
}

async function kill(run: Machine['run'], pid: number, signal: string): Promise<{ delivered: boolean }> {
  // Group kill first: on hosts with `setsid` (Linux) the launcher made
  // the inner sh a session/group leader, so `-PID` reaches the whole
  // tree (sh + workload subshell + grandchildren). The plain-PID kill
  // after it covers the no-setsid fallback (macOS) and pre-setsid
  // jobs — there it only reaches the wrapper sh, which is the best a
  // remote signal can do without a group.
  const r = await run(`kill -${signal} -- -${pid} 2>/dev/null; kill -${signal} ${pid} 2>/dev/null; echo DONE`, {
    timeoutMs: 5_000,
  });
  return { delivered: r.stdout.trim().endsWith('DONE') };
}
