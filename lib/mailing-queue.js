export const mailingTopic = 'seshets-list-mailings';
export const mailingRetryDelay = 60 * 60;
export const mailingDelayNotice = 'Queue delayed by the system. Check back in 1 hour.';

// Earlier builds cannot establish who authorized these jobs.
export const pauseUnattributedMailings = [
  `UPDATE mailings SET notice = 'Sending paused after an update. A list manager can resume the waiting deliveries.'
    WHERE id IN (SELECT mailing_id FROM mailing_jobs)
    AND EXISTS (SELECT 1 FROM deliveries WHERE mailing_id = mailings.id AND status IN ('pending', 'sending'))`,
  'DELETE FROM mailing_jobs'
];

export function nextBatchDelay({ remaining, notice, retryAfterSeconds }) {
  return retryAfterSeconds ?? (remaining && !notice ? 1 : undefined);
}

export async function deliverQueuedBatch(job, messageId, sendBatch, publish) {
  const delaySeconds = nextBatchDelay(await sendBatch(job));
  if (delaySeconds !== undefined) {
    // Give the next delivery attempt its own retention window.
    await publish(mailingTopic, job, { delaySeconds, idempotencyKey: `${job.jobId}:${messageId}` });
  }
}

export function localMailingQueue(sendBatch, noteQueueFailure) {
  const jobs = new Map();
  let closed = false;

  function enqueue(job, afterSeconds = 0, retried = false) {
    if (closed || jobs.has(job.jobId)) return;
    const timer = setTimeout(async () => {
      let delay;
      let failed = false;
      try {
        delay = nextBatchDelay(await sendBatch(job));
      } catch (error) {
        console.error('Background mailing failed', error.code ?? error.name);
        failed = true;
        if (!retried) delay = mailingRetryDelay;
        await noteQueueFailure?.(job, !retried);
      } finally {
        jobs.delete(job.jobId);
      }
      if (delay !== undefined) enqueue(job, delay, failed);
    }, afterSeconds * 1000);
    jobs.set(job.jobId, timer);
    timer.unref();
  }

  return {
    enqueue: job => enqueue(job),
    close() {
      closed = true;
      for (const timer of jobs.values()) clearTimeout(timer);
    }
  };
}
