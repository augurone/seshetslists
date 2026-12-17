export const mailingTopic = 'seshets-list-mailings';

export function nextBatchDelay({ remaining, notice, retryAfterSeconds }) {
  return retryAfterSeconds ?? (remaining && !notice ? 1 : undefined);
}

export function localMailingQueue(sendBatch) {
  const jobs = new Map();
  let closed = false;

  function enqueue(job, afterSeconds = 0) {
    if (closed || jobs.has(job.jobId)) return;
    const timer = setTimeout(async () => {
      let delay;
      try {
        delay = nextBatchDelay(await sendBatch(job));
      } catch (error) {
        console.error('Background mailing failed', error.code ?? error.name);
        delay = 60;
      } finally {
        jobs.delete(job.jobId);
      }
      if (delay !== undefined) enqueue(job, delay);
    }, afterSeconds * 1000);
    jobs.set(job.jobId, timer);
    timer.unref();
  }

  return {
    enqueue,
    close() {
      closed = true;
      for (const timer of jobs.values()) clearTimeout(timer);
    }
  };
}
