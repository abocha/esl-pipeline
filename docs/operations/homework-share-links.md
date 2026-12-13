# Unlisted homework links

**ESL-128.** Enabled only when the backend and batch worker have
`ESL_HOMEWORK_SHARE_BUCKET` and the HTTPS edge is configured to serve the homework domain.

- Provision a dedicated S3 bucket in the same region as ESL storage with all four Block Public
  Access settings on. Do not reuse the legacy public bucket. Use bucket-owner-enforced ownership
  and server-side encryption. The deployment principal needs GetBucketPublicAccessBlock on the
  bucket (the publisher verifies it before writing), and GetObject and PutObject on the
  bucket's `homework-shares/*` prefix; reading existing legacy audio remains necessary when
  republishing an old assignment. No public ACLs, CORS rule or public bucket policy are required.
- Add the Cloudflare proxied DNS record and verify TLS to the origin for
  `homework.eslpipeline.com`. Set `CADDY_HOMEWORK_MODE=serve` in the Compose environment and
  enable the backend/worker flag only with the hostname reachable. Avoid cache rules that override
  the route's private/no-store response. Do not capture request URIs from this host in log exports.
- An immutable publication has one 128-bit random unlisted capability. Its S3 prefix is
  `homework-shares/<sha256(token)>/`, not the public token. The stored HTML references only the
  publication's own audio URLs. Normal re-copy uses the saved URL, while a new publication gets
  a new one. The route permits only GET/HEAD for HTML and numbered audio assets.
- To revoke, remove the exact `index.html` object for the URL (compute lowercase hex SHA-256 of the
  token locally without placing the token in terminal history). The route checks that object before
  every audio read. Revocation is prospective; it cannot erase downloaded copies. Do not invalidate
  legacy URLs. Keep the reader running for issued URLs during a rollback; pause new publication on
  the worker independently rather than disabling the edge.
- Before broad rollout, use non-student fixture content: check anonymous HTML, an audio range
  request (206), no application or OAuth route on the homework hostname, unknown ID (404), then
  revoke the fixture and verify both HTML and audio return 404. Check a legacy link without changing
  any of its objects. This is intentionally not user authentication.
