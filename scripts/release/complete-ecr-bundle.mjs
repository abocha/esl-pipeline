import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const manifestTypes = [
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
];

export function completeBundle(mode, env, run = execFileSync) {
  const { RELEASE_SHA: sha, RELEASE_TAG: version, PREVIOUS_TAG: previous } = env;
  const targets = [
    ['batch-backend', false, env.BACKEND_DIGEST],
    ['batch-frontend', env.REUSE_BATCH_FRONTEND === 'true', env.FRONTEND_DIGEST],
    ['telegram-ops-bot', env.REUSE_TELEGRAM_OPS_BOT === 'true', env.BOT_DIGEST],
  ];
  if (mode !== 'publish' && mode !== 'recover') throw new Error('Expected publish or recover');

  function lookup(repo, tag, optional = false) {
    const { images = [], failures } = JSON.parse(
      run(
        'aws',
        [
          'ecr',
          'batch-get-image',
          '--repository-name',
          repo,
          '--image-ids',
          `imageTag=${tag}`,
          '--accepted-media-types',
          ...manifestTypes,
          '--output',
          'json',
        ],
        { encoding: 'utf8' },
      ),
    );
    if (
      optional &&
      failures?.length === 1 &&
      failures[0]?.failureCode === 'ImageNotFound' &&
      Array.isArray(images) &&
      images.length === 0
    ) {
      return;
    }
    const image = images?.[0];
    if (
      failures?.length ||
      !Array.isArray(images) ||
      images.length !== 1 ||
      !image?.imageId?.imageDigest
    ) {
      throw new Error(
        `Cannot resolve ECR ${repo}:${tag} (${failures?.[0]?.failureCode ?? 'invalid image'})`,
      );
    }
    // Tag lookups may negotiate a format. Only reuse the exact stored manifest bytes.
    const { imageManifest: manifest, imageManifestMediaType: type } = image;
    if (
      typeof manifest !== 'string' ||
      !manifest.trim() ||
      (type !== undefined && !manifestTypes.includes(type)) ||
      `sha256:${createHash('sha256').update(manifest).digest('hex')}` !== image.imageId.imageDigest
    ) {
      throw new Error(`Invalid ECR manifest or digest for ${repo}:${tag}`);
    }
    return image;
  }

  // Check every source and existing immutable tag before filling any gaps.
  let previousSha;
  if (targets.some(([, reuse]) => reuse)) {
    previousSha = run('git', ['rev-parse', `refs/tags/${previous}^{commit}`], {
      encoding: 'utf8',
    }).trim();
    if (previousSha === sha) throw new Error('Previous release must precede the target');
    run('git', ['merge-base', '--is-ancestor', previousSha, sha]);
  }
  const missing = [];
  const expected = new Map();
  for (const [name, reuse, built] of targets) {
    const repo = `esl-pipeline/${name}`;
    if (reuse) {
      const source = lookup(repo, previous);
      const digest = source.imageId.imageDigest;
      if (lookup(repo, previousSha).imageId.imageDigest !== digest) {
        throw new Error(`ECR digest mismatch for ${repo}:${previous} and ${previousSha}`);
      }
      expected.set(repo, digest);
      for (const tag of [sha, version]) {
        const existing = lookup(repo, tag, true);
        if (!existing) missing.push({ repo, tag, source });
        else if (existing.imageId.imageDigest !== digest) {
          throw new Error(`ECR ${repo}:${tag} conflicts with ${previous}`);
        }
      }
    } else {
      const digest = lookup(repo, sha).imageId.imageDigest;
      if (
        (mode === 'publish' && digest !== built) ||
        lookup(repo, version).imageId.imageDigest !== digest
      ) {
        throw new Error(`ECR digest mismatch for ${repo}:${sha} and ${version}`);
      }
      expected.set(repo, digest);
    }
  }

  for (const { repo, tag, source } of missing) {
    run('aws', [
      'ecr',
      'put-image',
      '--repository-name',
      repo,
      '--image-tag',
      tag,
      '--image-digest',
      source.imageId.imageDigest,
      '--image-manifest',
      source.imageManifest,
      ...(source.imageManifestMediaType
        ? ['--image-manifest-media-type', source.imageManifestMediaType]
        : []),
    ]);
  }
  for (const [repo, digest] of expected) {
    if (missing.length) {
      for (const tag of [sha, version]) {
        if (lookup(repo, tag).imageId.imageDigest !== digest) {
          throw new Error(`ECR digest mismatch for ${repo}:${tag}`);
        }
      }
    }
    console.log(`Verified ${repo} ${sha} and ${version} at ${digest}`);
  }
}

if (import.meta.main) completeBundle(process.argv[2], process.env);
