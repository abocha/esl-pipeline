#!/usr/bin/env node
import process from 'node:process';

const imagePattern =
  /^(\d{12}\.dkr\.ecr\.ap-southeast-1\.amazonaws\.com)\/esl-pipeline\/([a-z-]+):([0-9a-f]{40})$/u;

function isTruthy(value) {
  return /^(1|true|yes|on)$/i.test(value ?? '');
}

function opsBotProfileEnabled() {
  if (isTruthy(process.env.DEPLOY_INCLUDE_OPS_BOT)) return true;
  return (process.env.COMPOSE_PROFILES ?? '')
    .split(',')
    .map((value) => value.trim())
    .includes('ops-bot');
}

const required = ['BATCH_BACKEND_IMAGE', 'BATCH_FRONTEND_IMAGE'];
if (opsBotProfileEnabled()) {
  required.push('TELEGRAM_OPS_BOT_IMAGE');
}

const errors = [];
let bundle;
for (const name of required) {
  const value = process.env[name];
  if (!value) {
    errors.push(`${name} is required`);
    continue;
  }
  const match = imagePattern.exec(value);
  const repo = name.slice(0, -'_IMAGE'.length).toLowerCase().replaceAll('_', '-');
  if (!match || match[2] !== repo) {
    errors.push(`${name} must reference esl-pipeline/${repo} in Singapore ECR with a full Git SHA`);
    continue;
  }
  const release = `${match[1]}:${match[3]}`;
  bundle ??= release;
  if (release !== bundle) errors.push(`${name} must use the same ECR registry and release SHA`);
}

if (errors.length > 0) {
  console.error('Production image environment validation failed:');
  for (const error of errors) {
    console.error(`  - ${error}`);
  }
  process.exit(1);
}

console.log('Production image environment is valid.');
