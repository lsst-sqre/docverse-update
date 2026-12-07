import * as core from '@actions/core';
import { context, getOctokit } from '@actions/github';
import { detectGithubActionsAnnotations } from './annotations.js';
import { AuthError, TokenSource } from './auth.js';
import type { Build, QueueJob } from './client.js';
import { ApiError, DocverseClient, NetworkError, uploadTarball } from './client.js';
import { commentMarker, renderCommentBody } from './comment.js';
import { postOrUpdateComment, resolveTargetPrs } from './github.js';
import { type ActionInputs, InputError, parseInputs } from './inputs.js';
import {
  emitOutputs,
  extractPublishJobs,
  extractUpdatedEditions,
  type PublishWaitStatus,
  type ResolvedEdition,
  selectPrimaryEdition,
  toEditionEntry,
  type UpdatedEditionRef,
  type UploadOutcome,
  writeStepSummary,
} from './outputs.js';
import { PollTimeoutError, pollPublishJobs, pollQueueJob } from './poll.js';
import { createTarball } from './tarball.js';

export async function run(): Promise<void> {
  let cleanup: (() => Promise<void>) | null = null;
  try {
    const inputs = parseInputs();
    core.info(`Uploading docs for ${inputs.org}/${inputs.project} on ref ${inputs.gitRef}`);

    // Authenticate first so an unregistered repository fails before any work.
    // The source renews the token if the run outlasts its lifetime.
    const tokens = new TokenSource({ baseUrl: inputs.baseUrl });
    await tokens.get();
    core.info('Obtained a Docverse token from Gafaelfawr via GitHub Actions OIDC.');

    const tarball = await createTarball(inputs.dir);
    cleanup = tarball.cleanup;
    if (tarball.excludedCount > 0) {
      core.info(`Excluded ${tarball.excludedCount} build-cache/VCS path(s) from the upload`);
    }
    core.info(`Built tarball at ${tarball.path} (${tarball.sizeBytes} bytes)`);

    const annotations = detectGithubActionsAnnotations();
    const client = new DocverseClient(inputs.baseUrl, tokens.get, inputs.org, inputs.project);

    const build = await client.createBuild({
      org: inputs.org,
      project: inputs.project,
      gitRef: inputs.gitRef,
      alternateName: inputs.alternateName,
      annotations,
    });
    core.info(`Created build ${build.id}`);

    if (!build.upload_url) {
      throw new Error(`Server did not return an upload_url for build ${build.id}; cannot proceed.`);
    }
    await uploadTarball(build.upload_url, tarball.path);
    core.info('Tarball upload complete.');

    const patched = await client.completeUpload(build.id);
    core.info(`Build ${patched.id} marked uploaded; job url=${patched.job_url ?? '<none>'}`);

    // Shared budget for build polling and the subsequent publish wait.
    const deadline = Date.now() + inputs.waitTimeoutMs;

    let finalJob: QueueJob | null = null;
    if (inputs.wait) {
      if (!patched.job_url) {
        throw new Error(`Server did not return a job_url for build ${patched.id}; cannot wait.`);
      }
      finalJob = await pollQueueJob(client, patched.job_url, {
        timeoutMs: inputs.waitTimeoutMs,
      });
      core.info(`Queue job ${finalJob.id} reached terminal status ${finalJob.status}`);
    }

    let publishStatus: PublishWaitStatus = 'skipped';
    if (inputs.wait && inputs.waitForPublish && finalJob) {
      publishStatus = await waitForPublish(client, finalJob, Math.max(deadline - Date.now(), 0));
    } else if (!inputs.wait && inputs.waitForPublish) {
      core.info('Skipping wait-for-publish because `wait` is off.');
    }

    await reportOutcome(client, inputs, patched, finalJob, publishStatus);
  } catch (err) {
    handleFailure(err);
  } finally {
    if (cleanup) {
      await cleanup();
    }
  }
}

async function reportOutcome(
  client: DocverseClient,
  inputs: ActionInputs,
  build: Build,
  job: QueueJob | null,
  publishStatus: PublishWaitStatus,
): Promise<void> {
  const resolved = await resolveEditions(
    client,
    inputs.org,
    inputs.project,
    extractUpdatedEditions(job),
  );
  const outcome: UploadOutcome = {
    build,
    job,
    editions: resolved.map((r) => r.entry),
    primaryEdition: selectPrimaryEdition(resolved, build),
    publishStatus,
  };
  emitOutputs(outcome);
  await writeStepSummary(outcome);

  // Post the PR comment before the wait/status guard below so failure and
  // partial-failure builds still get a comment (SQR-112 reports those too).
  await maybePostPrComment(inputs, outcome);

  if (!inputs.wait || !job) {
    return;
  }

  switch (job.status) {
    case 'completed':
      return;
    case 'completed_with_errors':
      core.warning(
        `Build processing completed with errors (phase=${job.phase ?? 'unknown'}): ${formatJobError(job)}`,
      );
      return;
    case 'failed':
      core.setFailed(
        `Build processing failed (phase=${job.phase ?? 'unknown'}): ${formatJobError(job)}`,
      );
      return;
    case 'cancelled':
      core.setFailed('Build processing was cancelled.');
      return;
    default:
      core.setFailed(`Unexpected terminal job status: ${job.status}`);
  }
}

/**
 * Post (or update in place) a comment on the associated pull request(s)
 * linking to the editions this build updated. Gated on a `github-token`,
 * `comment-on-pr`, `wait` being on (so there is a job outcome to report), and a
 * resolvable PR. Every failure degrades to a `core.warning` so a GitHub hiccup
 * never fails the step — the upload has already succeeded by this point.
 */
async function maybePostPrComment(inputs: ActionInputs, outcome: UploadOutcome): Promise<void> {
  if (inputs.githubToken === null || !inputs.commentOnPr) {
    core.info(
      'PR commenting disabled (no `github-token` or `comment-on-pr: false`); skipping comment.',
    );
    return;
  }
  if (!inputs.wait) {
    core.info('PR commenting skipped because `wait: false` (no job outcome to report).');
    return;
  }

  try {
    const octokit = getOctokit(inputs.githubToken);
    const { owner, repo, prNumbers } = await resolveTargetPrs(octokit, context);
    if (prNumbers.length === 0) {
      core.info(`No pull request to comment on for event \`${context.eventName}\`; skipping.`);
      return;
    }

    const marker = commentMarker(inputs.baseUrl, inputs.org, inputs.project);
    const body = renderCommentBody(marker, outcome, inputs);
    for (const prNumber of prNumbers) {
      await postOrUpdateComment(octokit, owner, repo, prNumber, marker, body);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    core.warning(`Failed to post PR comment: ${message}`);
  }
}

/**
 * Wait for the `publish_edition` jobs referenced by the completed build job so
 * the edition is guaranteed live. Publish failures and timeouts are downgraded
 * to warnings (reflected in the returned status) rather than failing the step;
 * downstream workflows gate on the `publish-status` output.
 */
async function waitForPublish(
  client: DocverseClient,
  job: QueueJob,
  timeoutMs: number,
): Promise<PublishWaitStatus> {
  const refs = extractPublishJobs(job);
  if (refs.length === 0) {
    return 'skipped';
  }
  core.info(`Waiting for ${refs.length} publish job(s) to finish…`);

  let results: Awaited<ReturnType<typeof pollPublishJobs>>;
  try {
    results = await pollPublishJobs(client, refs, { timeoutMs });
  } catch (err) {
    if (err instanceof PollTimeoutError) {
      core.warning(`Timed out waiting for editions to publish: ${err.message}`);
      return 'timed-out';
    }
    throw err;
  }

  const failed = results.filter((r) => r.job.status !== 'completed');
  for (const { editionSlug, job: publishJob } of failed) {
    core.warning(
      `Edition \`${editionSlug}\` did not publish cleanly (status \`${publishJob.status}\`).`,
    );
  }
  return failed.length ? 'failed' : 'published';
}

/**
 * Resolve each updated edition's resource. The queue-job progress names the
 * updated slugs and (when available) an `edition_url` HATEOAS link; the
 * published URL, kind, and publish status live only on the edition resource,
 * so we still fetch each one — following `edition_url` when it is present and
 * same-origin, otherwise reconstructing the path from `org`/`project`/`slug`.
 * A failed lookup degrades to a slug-only entry (with no edition resource)
 * rather than failing the whole action.
 */
async function resolveEditions(
  client: DocverseClient,
  org: string,
  project: string,
  refs: UpdatedEditionRef[],
): Promise<ResolvedEdition[]> {
  const resolved: ResolvedEdition[] = [];
  for (const ref of refs) {
    try {
      const edition =
        ref.editionUrl && client.isSameOrigin(ref.editionUrl)
          ? await client.getEditionByUrl(ref.editionUrl)
          : await client.getEdition(org, project, ref.slug);
      resolved.push({ entry: toEditionEntry(edition), edition });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      core.warning(`Could not resolve published URL for edition \`${ref.slug}\`: ${message}`);
      resolved.push({ entry: { slug: ref.slug }, edition: null });
    }
  }
  return resolved;
}

function formatJobError(job: QueueJob): string {
  if (job.errors && typeof job.errors === 'object') {
    try {
      return JSON.stringify(job.errors);
    } catch {
      return '<unserializable errors>';
    }
  }
  return '<no error details>';
}

function handleFailure(err: unknown): void {
  if (err instanceof InputError || err instanceof AuthError) {
    core.setFailed(err.message);
    return;
  }
  if (err instanceof PollTimeoutError) {
    core.setFailed(err.message);
    return;
  }
  if (err instanceof ApiError || err instanceof NetworkError) {
    core.setFailed(err.message);
    return;
  }
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
  core.setFailed(message);
}

run();
