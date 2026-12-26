# Acoustic Cloud Run Job

## Meta

- Audience: operators and maintainers.
- Authority Level: runbook.
- Last Verified Against: ESL-147 source and two supervised pilot runs. Production has not used this
  procedure yet.
- Owner: operations maintainers.
- Review Cadence: after a change of the worker image, Job, bucket or caller identity.
- Status: `draft` until the first production rollout.

The behaviour is specified in
[Cloud Run Job acoustic profile](../design/TRANSCRIPTION_PIPELINE_SPEC.md#cloud-run-job-acoustic-profile).

**Scope.** The Job is used only for new mixed ElevenLabs recordings, and only while
`ESL_STT_ACOUSTIC_BACKEND=cloud_run_job` is set. Unset is the default and keeps the previous profile.
Trusted split-channel recordings, other providers and existing runs do not change. It is a Job, not a
Service: a GPU exists only while an execution runs, for at most 300 seconds. There are no warm
instances.

## Prerequisites

1. **Migration.** Apply `0094_acoustic_attempts` through the normal migration flow before starting
   this release. It adds `acoustic_attempts` and `transcription_run_checkpoints` and changes no
   existing table.
2. **Job.** One task, parallelism 1, `maxRetries` 0, timeout 300 s, Gen2, one `nvidia-l4` without
   zonal redundancy, 4 CPU, 16 GiB, the reviewed image by digest, and only `ACOUSTIC_BUCKET` in its
   environment. The worker compares all of this before every upload, and any unreviewed setting
   stops new launches.
3. **Bucket.** In the Job's region: public access prevention enforced, uniform access, no versioning,
   soft delete 0, no other policy, and exactly one lifecycle rule: delete at age 1 day.
4. **Google caller identity.** A dedicated service account, impersonated through AWS workload
   identity federation. Do not create a key. It needs, on this Job only, `run.jobs.get`,
   `run.jobs.run`, `run.jobs.runWithOverrides`, `run.executions.get`, `run.executions.list` and
   `run.executions.cancel`; `run.operations.get`; and on this bucket only `storage.buckets.get` and
   `storage.objects.create`, `get`, `list` and `delete`. Without `list`, storage answers 403 instead
   of 404 for a missing object, and attempts cannot be settled.
5. **AWS caller identity.** Lightsail gives the host no instance role of ours, and the `AWS_*`
   variables in the production environment file reach every backend container. Do not admit that
   shared principal to the identity pool. Create a separate AWS principal for this caller. It needs
   no AWS permissions, because federation only signs `sts:GetCallerIdentity`. The identity pool must
   admit exactly its ARN, and only it may impersonate the service account from step 4.
6. **Identity files.** Put them in `/opt/esl-pipeline/.secrets-acoustic`, which only the transcribe
   worker mounts, at `/app/secrets-acoustic`. Do not use `.secrets`: every backend container mounts
   it, and the deployment guard rejects other files there.

   ```bash
   sudo install -d -o root -g 1000 -m 0750 /opt/esl-pipeline/.secrets-acoustic
   ```

   Both files are root:1000 `0640`. The deployment guard accepts no other names or permissions.
   - `google-federation.json` is the generated `external_account` file with two added settings. It
     contains no secret. Set `ESL_STT_ACOUSTIC_JOB_CREDENTIALS_FILE` to its container path.

     ```json
     "credential_source": {
       "environment_id": "aws1",
       "aws_credentials_file": "/app/secrets-acoustic/aws-credentials.json",
       "aws_region": "<region of the STS endpoint>"
     }
     ```

   - `aws-credentials.json` holds the AWS principal of step 5 in the `credential_process` format:
     `Version`, `AccessKeyId`, `SecretAccessKey` and, for temporary credentials, `SessionToken`. It
     is read for every token exchange. See [Rotate the identity](#rotate-the-identity).

   With `NODE_ENV=production` the worker accepts only these two exact paths and a regional
   `aws_region`. It rejects a generated file without the two added settings before anything is
   signed, because the Google library would otherwise sign with the shared `AWS_*` variables. A
   missing or unreadable key file is an error, never a reason to use another identity.

   Outside production the two settings can be left out together. The library then uses the `AWS_*`
   variables and after them the EC2 role, which is suitable only for a pilot host with its own role.
   Such a host may need `--enable-imdsv2` when the file is generated, and a response hop limit of 2
   behind a Docker bridge.

7. **Database backups.** Restoring an older database loses recent attempts. Before restarting the
   worker after a restore, check that the Job has no running execution.

## Roll out

Stop at any stage whose check fails. Before stage 3 nothing uses the Job.

1. **Release without settings.** Deploy with the migration and without any `ESL_STT_ACOUSTIC_*`
   setting. Check: the worker is ready, its `startup_configuration` log shows
   `acousticBackend: null` and `acousticJobConfigured: false`, and an ordinary upload still works.
2. **Configure, not selected.** Provision the identity files. Set all `ESL_STT_ACOUSTIC_JOB_*`
   settings, with a low `_DAILY_LAUNCH_LIMIT`, but not `ESL_STT_ACOUSTIC_BACKEND`. Recreate the API and
   the transcribe worker. The API only parses the settings; it does not read the files. Check:
   - `acousticJobConfigured: true` and `acousticBackend: null`;
   - the transcribe worker logs `acoustic_identity_ready`, not `acoustic_identity_invalid`;
   - `/app/secrets-acoustic` does not exist in the API, batch worker and student-memory worker;
   - new recordings keep the previous profile.

   `acoustic_identity_ready` means that both files are readable and well formed. It does not prove
   that AWS or Google accepts them. Without attempts to settle this stage makes no cloud call, so the
   identity is first used in stage 3.

3. **Select, one lesson.** Set `ESL_STT_ACOUSTIC_BACKEND=cloud_run_job` for both services and recreate
   them. Upload one new lesson in the web UI. Check:
   - the recording becomes ready with two speakers;
   - the attempt list is empty and `metadata_purged_at` is set after the next reconciler pass;
   - Cloud Run shows one finished execution and none running;
   - the bucket has no object other than claim and outcome files.
4. **Normal use.** Raise the daily limit to the expected number of lessons.

## Observe

```bash
pnpm --filter @esl-pipeline/batch-backend acoustic:attempts list
```

In a deployed container use `node dist/tools/acoustic-attempts.js list` from the package directory.
Only open attempts are listed: those that hold the slot, still have an audio copy, or lack a verdict.
An empty list means that nothing is running and that no audio copy is left.

Container readiness does not include the Job. A Job or identity problem does not stop the worker or
other recordings; affected runs wait in `retry_wait` and fail 24 hours after they were created.

| Log event                                | Meaning                                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `acoustic_identity_invalid`              | **Alert.** Logged at worker start. The identity files are missing, malformed or not the required ones. No Job can start.        |
| `acoustic_target_drift`                  | The Job or bucket differs from the reviewed settings. Runs wait; nothing is uploaded.                                           |
| `acoustic_launch_unconfirmed`            | The launch answer was lost or refused. The attempt is not sent again.                                                           |
| `acoustic_slot_unresolved`               | **Alert.** A launch has had no confirmed end for 30 minutes and blocks all other runs.                                          |
| `acoustic_input_cleanup_failed`          | An audio copy was not removed. It is repeated. **Alert** if it continues: check `storage.objects.delete`.                       |
| `acoustic_reconcile_failed`              | One attempt could not be settled in this cycle. It is repeated.                                                                 |
| `recording_acoustic_analysis_unfinished` | A run waits or failed. `acousticReason` names the cause.                                                                        |
| `transcription_paid_step_refused`        | A run was closed because a sent Scribe request has no known answer, or because it is older than 24 hours.                       |
| `transcription_checkpoint_failed`        | A paid Scribe result was not saved. `final: true` is an **alert**: only the current delivery can still finish it.               |
| `transcription_publication_failed`       | **Alert.** A paid result is not stored as a transcript. With `checkpointed: true` it is repeated without another Scribe request. |
| `transcription_result_expired`           | **Alert.** A paid result could not be stored for 72 hours and was discarded.                                                    |

For `transcription_publication_failed`, repair storage or the database within 72 hours. `step` names
the failed write. Do not upload the lesson again: the waiting run finishes by itself, and a new
recording pays again. After the quick queue retries the run is tried about every five minutes, so
allow that time after a repair.

### Remove files of an expired result

Text can be written before a later write or the database commit fails. While the run waits, every
attempt replaces the same files, and the accepted transcript uses them. After
`transcription_result_expired` nothing refers to them any more, and nothing removes them. The same
happens if the recording is deleted while its run waits. They contain lesson text, so remove them by
hand:

1. Take the run ID from the log. Check that the run is `failed` or no longer exists, and that no
   transcript has this ID:

   ```sql
   SELECT (SELECT state FROM transcription_runs WHERE id = '<run-id>') AS run_state,
          (SELECT count(*) FROM transcripts WHERE id = '<run-id>') AS transcripts;
   ```

2. Continue only if `transcripts` is 0 and the last log entry of this run is older than one hour, so
   that no paused worker still writes.
3. In transcript storage, remove `transcripts/<run-id>/`, `transcripts/<run-id>.json`,
   `transcripts/<run-id>-speaker-tracks.json` and every `transcripts/<run-id>-speaker-<n>/`.

## Rotate the identity

- **New AWS key, same principal.** Prepare the new file in a root-only directory on the same file
  system, outside `.secrets-acoustic`, which accepts no other names. Set root:1000 `0640` and rename
  it over `.secrets-acoustic/aws-credentials.json`. The next token exchange reads it;
  no restart is needed. Restart the transcribe worker anyway to test the file at once: it logs
  `acoustic_identity_ready`. Delete the old AWS key only after a later Job run has succeeded.
- **Changed `google-federation.json`, path or region.** The worker reads this file once. Recreate the
  transcribe worker.
- **Withdrawn access.** Google access tokens that were already issued stay valid until they expire,
  normally after one hour, and a running worker keeps its token in memory. Deleting the AWS key does
  not end them. To stop access at once, also remove the caller's roles on the Job and bucket.

## Release a blocked slot

The worker never frees the slot by time, because a request without an answer may still have started
a paid execution. `acoustic_slot_unresolved` is logged as an error in every reconciler cycle until the
slot is free; route it to the operator alert.

1. Take the attempt ID from the log or the list.
2. Stop the worker process that sent this launch, for example by recreating the transcribe worker
   container. A paused process could otherwise still send the request after the release. Do this before
   the next step, so that the execution list is final.
3. In Cloud Run, independently of this tool, list the executions of the Job. Look for one whose
   `ACOUSTIC_REQUEST` contains this attempt ID, and for any execution that is still running.
4. If one is running, cancel it there or wait. If the worker can read it, it settles the attempt.
5. Only when the sender is stopped and no such execution exists or runs:

   ```bash
   pnpm --filter @esl-pipeline/batch-backend acoustic:attempts release <attempt-id> --sender-is-stopped --no-execution-is-running
   ```

   The command refuses while a worker owns the run, and for 30 minutes after a launch permission whose
   send has no recorded end. Wait and repeat the checks; do not change the row by hand.

The attempt is closed and not launched again. To discard an attempt instead, use
`acoustic:attempts cancel <attempt-id>`. The worker then stops its execution, and the slot stays taken
until the end is confirmed.

## Roll back

1. Remove `ESL_STT_ACOUSTIC_BACKEND` and recreate the API and worker. New recordings use the previous
   profile at once. Keep the `ESL_STT_ACOUSTIC_JOB_*` settings and the identity files: the worker still
   needs them to finish waiting runs and to remove audio copies. This step is enough to stop using the
   Job.
2. Before removing the settings or deploying an older release, wait until the attempt list is empty
   and this query returns 0:

   ```sql
   SELECT count(*) FROM transcription_runs
   WHERE request_profile = 'mixed-recording-elevenlabs-auto-dialogue-job-v1'
     AND state NOT IN ('succeeded', 'failed');
   ```

   A run that waits to store a paid result can take up to 72 hours. Then wait until the worker has also
   removed the speech metadata of all attempts:

   ```sql
   SELECT count(*) FROM acoustic_attempts WHERE metadata_purged_at IS NULL;
   ```

3. Then the remaining settings can be removed. A run with the Job profile that is delivered without
   them fails and loses a stored Scribe result; it is never transcribed with another profile. An older
   release does not know the profile either, so finish these steps before deploying one. The migration
   stays: it is marked compatible, and an older release ignores its tables.
