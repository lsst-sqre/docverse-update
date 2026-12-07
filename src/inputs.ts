import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import * as core from '@actions/core';

const DEFAULT_BASE_URL = 'https://roundtable.lsst.cloud/docverse/api';
const DEFAULT_WAIT_TIMEOUT_SECONDS = 1800;

export interface ActionInputs {
  org: string;
  project: string;
  dir: string;
  baseUrl: string;
  gitRef: string;
  alternateName: string | null;
  wait: boolean;
  waitForPublish: boolean;
  waitTimeoutMs: number;
  githubToken: string | null;
  commentOnPr: boolean;
}

export class InputError extends Error {}

export function resolveGitRef(env: NodeJS.ProcessEnv = process.env): string {
  const head = env.GITHUB_HEAD_REF?.trim();
  if (head) return head;
  const refName = env.GITHUB_REF_NAME?.trim();
  if (refName) return refName;
  return '';
}

function requiredString(name: string): string {
  const raw = core.getInput(name, { required: true });
  const value = raw.trim();
  if (!value) {
    throw new InputError(`Input \`${name}\` is required.`);
  }
  return value;
}

function optionalString(name: string): string | null {
  const raw = core.getInput(name);
  const value = raw.trim();
  return value === '' ? null : value;
}

function parseBoolean(name: string, fallback: boolean): boolean {
  const raw = core.getInput(name);
  if (!raw) return fallback;
  const lowered = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(lowered)) return true;
  if (['false', '0', 'no', 'n'].includes(lowered)) return false;
  throw new InputError(`Input \`${name}\` must be a boolean (got "${raw}").`);
}

function parsePositiveNumber(name: string, fallback: number): number {
  const raw = core.getInput(name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new InputError(`Input \`${name}\` must be a positive number (got "${raw}").`);
  }
  return value;
}

/**
 * Validate `base-url` and strip its trailing slashes. Its origin becomes the
 * audience of the GitHub ID token, so a value that is not an HTTP(S) URL must
 * be rejected here rather than surface later as a confusing failure.
 */
function parseBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InputError(
      `Input \`base-url\` must be the URL of a Docverse API, such as \`${DEFAULT_BASE_URL}\` (got "${raw}").`,
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new InputError(
      `Input \`base-url\` must be an HTTP(S) URL, such as \`${DEFAULT_BASE_URL}\` (got "${raw}").`,
    );
  }
  return raw.replace(/\/+$/, '');
}

export function parseInputs(env: NodeJS.ProcessEnv = process.env): ActionInputs {
  const org = requiredString('org');
  const project = requiredString('project');
  const dir = resolve(requiredString('dir'));

  const baseUrl = parseBaseUrl(optionalString('base-url') ?? DEFAULT_BASE_URL);

  let gitRef = optionalString('git-ref') ?? '';
  if (!gitRef) {
    gitRef = resolveGitRef(env);
  }
  if (!gitRef) {
    throw new InputError(
      'Could not determine `git-ref`. Set the `git-ref` input or run inside a GitHub Actions context that provides `GITHUB_HEAD_REF` or `GITHUB_REF_NAME`.',
    );
  }

  const alternateName = optionalString('alternate-name');
  const wait = parseBoolean('wait', true);
  const waitForPublish = parseBoolean('wait-for-publish', true);
  const waitTimeoutSeconds = parsePositiveNumber('wait-timeout', DEFAULT_WAIT_TIMEOUT_SECONDS);
  const waitTimeoutMs = Math.round(waitTimeoutSeconds * 1000);

  // v1 took a long-lived Gafaelfawr token here. GitHub only logs a generic
  // "unexpected input" warning for it, so say what actually changed.
  if (env.INPUT_TOKEN) {
    core.warning(
      'The `token` input is no longer used and is ignored: the action now authenticates with GitHub Actions OIDC. Remove `token` from the step, give the job the `id-token: write` permission, and delete the `DOCVERSE_TOKEN` secret once nothing else uses it.',
    );
  }

  const githubToken = optionalString('github-token');
  const commentOnPr = parseBoolean('comment-on-pr', true);

  validateDir(dir);

  return {
    org,
    project,
    dir,
    baseUrl,
    gitRef,
    alternateName,
    wait,
    waitForPublish,
    waitTimeoutMs,
    githubToken,
    commentOnPr,
  };
}

function validateDir(dir: string): void {
  if (!existsSync(dir)) {
    throw new InputError(`Input \`dir\` does not exist: ${dir}`);
  }
  const stat = statSync(dir);
  if (!stat.isDirectory()) {
    throw new InputError(`Input \`dir\` is not a directory: ${dir}`);
  }
}
