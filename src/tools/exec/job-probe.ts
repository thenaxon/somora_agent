// How a background job is doing now, wherever it runs; its end is
// written down. For a local job: probeLocalJob (job-store.ts).

import { releaseRemoteSlot } from './concurrency.ts';
import { completeJob, failJob, probeLocalJob, readJobLog, readMeta, type JobMeta } from './job-store.ts';
import { pollRemoteJob, tailRemoteJobLog } from './remote.ts';

/** Throws when the machine cannot be asked. */
export async function probeRemoteJob(meta: JobMeta, session: string | undefined, pid: number): Promise<JobMeta> {
  const probe = await pollRemoteJob(meta.agent, meta.target, pid, meta.job_id, session);
  if (probe.alive) return meta;
  if (probe.exit_code === null) await failJob(meta.agent, meta.job_id, 'remote process gone without exit-file');
  else await completeJob(meta.agent, meta.job_id, probe.exit_code, Date.now() - (probe.endedAgoMs ?? 0));
  // Free the concurrency slot — remote jobs have no local close-handler
  // equivalent.
  releaseRemoteSlot(meta.job_id);
  return (await readMeta(meta.agent, meta.job_id)) ?? meta;
}

export async function probeJob(meta: JobMeta, session: string | undefined = meta.session): Promise<JobMeta> {
  if (meta.state !== 'running') return meta;
  if (meta.target === 'local') return probeLocalJob(meta.agent, meta);
  return meta.pid === null ? meta : probeRemoteJob(meta, session, meta.pid);
}

/** The end of a job's output, as a reader wants it. */
export async function jobOutputEnd(meta: JobMeta): Promise<{ stdout: string; stderr: string }> {
  const bytes = 16 * 1024;
  if (meta.target !== 'local') {
    const r = await tailRemoteJobLog(meta.agent, meta.target, meta.job_id, meta.session, bytes);
    return { stdout: lastLines(r.stdout), stderr: lastLines(r.stderr) };
  }
  const r = await readJobLog(meta.agent, meta.job_id, { maxBytesPerStream: bytes });
  return { stdout: lastLines(r?.stdout_tail ?? ''), stderr: lastLines(r?.stderr_tail ?? '') };
}

const LINES = 15;
const CHARS = 1_500;

/** Without colours and control characters; of a progress bar that
 *  redraws its line only what it last showed. */
export function lastLines(raw: string): string {
  const lines = raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .split('\n')
    .map((l) => l.replace(/\r+$/, '').split('\r').pop()!.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const text = lines.slice(-LINES).join('\n');
  return text.length > CHARS ? `…${text.slice(-CHARS)}` : text;
}
