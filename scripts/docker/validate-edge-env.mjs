import { fileURLToPath } from 'node:url';

const LOCAL_EDGE_HOSTNAMES = new Set(['localhost', '127.0.0.1']);

export function validateEdgeEnv(env = process.env) {
  const hostname = readRequiredEnv(env, 'CADDY_PUBLIC_HOSTNAME');
  const email = readRequiredEnv(env, 'CADDY_ACME_EMAIL');
  const transitionHostname = env.CADDY_TRANSITION_HOSTNAME?.trim() || '';
  const transitionMode = env.CADDY_TRANSITION_MODE?.trim() || 'disabled';

  if (!isPlainPublicDnsHostname(hostname)) {
    throw new Error('CADDY_PUBLIC_HOSTNAME must be a plain public DNS hostname.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('CADDY_ACME_EMAIL must be a valid email address.');
  }

  if (!['disabled', 'serve', 'redirect'].includes(transitionMode)) {
    throw new Error('CADDY_TRANSITION_MODE must be disabled, serve, or redirect.');
  }
  if (transitionMode === 'disabled' && transitionHostname) {
    throw new Error('Clear CADDY_TRANSITION_HOSTNAME when CADDY_TRANSITION_MODE=disabled.');
  }
  if (
    transitionMode !== 'disabled' &&
    (!isPlainPublicDnsHostname(transitionHostname) ||
      transitionHostname.toLowerCase() === hostname.toLowerCase())
  ) {
    throw new Error('CADDY_TRANSITION_HOSTNAME must be a distinct plain public DNS hostname.');
  }

  const learnerMode = env.CADDY_LEARNER_MODE?.trim() || 'disabled';
  if (!['disabled', 'serve'].includes(learnerMode))
    throw new Error('CADDY_LEARNER_MODE must be disabled or serve.');
  if (
    [hostname, transitionHostname].some(
      (value) => value.toLowerCase() === 'learner.eslpipeline.com',
    )
  )
    throw new Error('Reserve learner.eslpipeline.com for learner routes only.');
  const homeworkMode = env.CADDY_HOMEWORK_MODE?.trim() || 'disabled';
  if (!['disabled', 'serve'].includes(homeworkMode)) {
    throw new Error('CADDY_HOMEWORK_MODE must be disabled or serve.');
  }
  if (
    homeworkMode === 'serve' &&
    [hostname, transitionHostname].some(
      (value) => value.toLowerCase() === 'homework.eslpipeline.com',
    )
  ) {
    throw new Error('CADDY_HOMEWORK_MODE requires a distinct hostname for the application.');
  }
  return { hostname, email, transitionHostname, transitionMode };
}

function isPlainPublicDnsHostname(value) {
  if (value.length > 253 || LOCAL_EDGE_HOSTNAMES.has(value.toLowerCase())) {
    return false;
  }

  const labels = value.split('.');
  if (labels.length < 2 || labels.some((label) => label.length === 0 || label.length > 63)) {
    return false;
  }

  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    return false;
  }

  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
}

function readRequiredEnv(env, name) {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required for the Caddy edge profile.`);
  }
  return value;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    validateEdgeEnv();
    console.log('Caddy edge environment is valid.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
