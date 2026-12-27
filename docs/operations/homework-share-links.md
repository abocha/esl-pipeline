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
- A first Share stores its token before uploading, and every retry reuses it. Objects are written
  with `If-None-Match: *` and an S3-verified SHA-256 checksum, and never replaced. On 412 the
  publisher calls HeadObject in checksum mode. It accepts the object only if the identity matches
  the assignment and the stored checksum matches the recorded hash. This needs GetObject and, for an
  SSE-KMS bucket, `kms:GenerateDataKey` and `kms:Decrypt` on the key. Any other storage error fails
  the attempt. `index.html` is written last.
- Once a token is stored, changing or removing `ESL_HOMEWORK_SHARE_BUCKET` needs care. Without a
  bucket a retry fails before TTS and any upload. With another private bucket it writes a complete
  set there; objects left in the old bucket stay private but are no longer served.
- Revoke only a succeeded Share: an unfinished one recreates its page on retry. A worker that lost
  its attempt can still have a PUT in flight, and a create-only PUT succeeds again after a delete.
  Therefore:
  1. Stop every `batch-worker`. This also pauses homework email and calendar dispatch. Confirm that
     the containers and their forked children have exited and that no other writer runs elsewhere.
  2. Remove the exact `index.html` object for the URL. Compute the lowercase hex SHA-256 of the
     token locally without placing the token in terminal history.
  3. Verify 404 for the page and its audio. Check again just before restarting the worker.
- The route checks `index.html` before every audio read. Revocation is prospective; it cannot erase
  downloaded copies. Do not invalidate legacy URLs. Keep the reader running for issued URLs during a
  rollback; pause new publication on the worker independently rather than disabling the edge.
- Before broad rollout, use non-student fixture content: check anonymous HTML, an audio range
  request (206), no application or OAuth route on the homework hostname, unknown ID (404), then
  revoke the fixture and verify both HTML and audio return 404. Check a legacy link without changing
  any of its objects. This is intentionally not user authentication.
