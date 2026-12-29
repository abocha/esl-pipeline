import type { ComponentType } from 'react';
import type { RouteObject } from 'react-router-dom';

import { isFrontendSandboxEnabled, readFrontendSandboxScenario } from '../frontend-sandbox';
import { settleCalendar } from './calendar';
import { answerLearner, type LearnerReply } from './learner-api';
import { uploadSample } from './sample-files';
import {
  addEffect,
  loadOffline,
  OFFLINE_STORAGE_KEY,
  readClockOffset,
  setClockOffset,
  settlePublications,
  withOffline,
} from './state';

const materialFile = /^\/api\/student\/materials\/[^/]+\/file$/;

/** Shifts "now" for the whole page, so lessons can end without waiting for them. */
function installClock() {
  const RealDate = Date;
  const now = () => RealDate.now() + readClockOffset();
  window.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length ? args : [now()], newTarget) as object,
    apply: (target) => new target(now()).toString(),
    get: (target, key) => (key === 'now' ? now : Reflect.get(target, key)),
  });
  setClockOffset(loadOffline().clockOffset);
  window.addEventListener('storage', (event) => {
    if (event.key === OFFLINE_STORAGE_KEY && event.newValue)
      setClockOffset(loadOffline().clockOffset);
  });
}

function note(summary: string) {
  void withOffline((state) => addEffect(state, 'blocked', summary));
}

async function askLearner(url: URL, method: string, rawBody: unknown): Promise<LearnerReply> {
  let body: Record<string, unknown> = {};
  if (typeof rawBody === 'string' && rawBody) body = JSON.parse(rawBody);
  const { slow } = loadOffline().faults;
  await new Promise((resolve) => setTimeout(resolve, slow ? 2500 : 180));
  const { reply, lost } = await withOffline((state) => {
    settleCalendar(state);
    settlePublications(state);
    const reply = answerLearner(
      state,
      method,
      url.pathname.replace('/api/student', ''),
      url.searchParams,
      body,
    );
    const lost = method !== 'GET' && reply.status < 300 && state.faults.loseNextReply;
    if (lost) {
      state.faults.loseNextReply = false;
      addEffect(state, 'blocked', `Reply lost after it was stored: ${url.pathname}`);
    }
    return { reply, lost };
  });
  if (lost) throw new TypeError('Failed to fetch');
  return reply;
}

function installNetwork() {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const source = input instanceof Request ? input.url : String(input);
    const url = new URL(source, window.location.href);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (url.protocol === 'data:' || url.protocol === 'blob:') return realFetch(input, init);
    if (url.origin !== window.location.origin) {
      note(`Request stopped: ${method} ${url.origin}`);
      throw new TypeError('The offline sandbox does not call other sites.');
    }
    if (url.pathname.startsWith('/api/student/')) {
      const reply = await askLearner(url, method, init?.body);
      init?.signal?.throwIfAborted();
      if (reply.file)
        return new Response(reply.file, { headers: { 'Content-Type': reply.file.type } });
      return new Response(reply.status === 204 ? null : JSON.stringify(reply.data ?? {}), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname.startsWith('/api/')) {
      note(`Request stopped: ${method} ${url.pathname}`);
      return new Response('{"error":"sandbox_endpoint_not_implemented"}', { status: 404 });
    }
    return realFetch(input, init);
  };

  const openRequest = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function open(
    this: XMLHttpRequest,
    method: string,
    target: string | URL,
    ...rest: unknown[]
  ) {
    const url = new URL(String(target), window.location.href);
    if (url.origin !== window.location.origin || url.pathname.startsWith('/api/')) {
      note(`Request stopped: ${method} ${url.origin}${url.pathname}`);
      throw new Error('The offline sandbox does not send this request.');
    }
    return (openRequest as (...args: unknown[]) => void).call(this, method, target, ...rest);
  } as typeof openRequest;
  navigator.sendBeacon = () => false;

  // Live job events have no server here. The app falls back to polling the sandbox instead.
  window.EventSource = class extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSED = 2;
    readyState = 0;
    withCredentials = false;
    onopen = null;
    onmessage = null;
    onerror = null;
    constructor(readonly url: string) {
      super();
      setTimeout(() => {
        if (this.readyState === 2) return;
        this.readyState = 2;
        this.dispatchEvent(new Event('error'));
      });
    }
    close() {
      this.readyState = 2;
    }
  } as unknown as typeof EventSource;
}

function installLinks() {
  const realOpen = window.open.bind(window);
  window.open = (target, ...rest) => {
    const url = new URL(String(target ?? ''), window.location.href);
    if (url.origin === window.location.origin) return realOpen(target, ...rest);
    note(`Link not opened: ${url.href}`);
    return null;
  };
  const intercept = (event: MouseEvent) => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(link instanceof HTMLAnchorElement)) return;
    const url = new URL(link.href);
    if (url.protocol === 'blob:') return;
    if (url.origin !== window.location.origin) {
      event.preventDefault();
      event.stopPropagation();
      note(`Link not opened: ${url.href}`);
    } else if (url.pathname === '/api/student/auth/google') {
      event.preventDefault();
      window.location.assign('/sandbox/google-sign-in');
    } else if (materialFile.test(url.pathname)) {
      event.preventDefault();
      void download(url, link.download);
    }
  };
  document.addEventListener('click', intercept, true);
  document.addEventListener('click', giveSample, true);
  document.addEventListener('auxclick', intercept, true);

  // The learner's audio player points at a server file. Give it the same bytes from memory.
  const setAttribute = Element.prototype.setAttribute;
  HTMLMediaElement.prototype.setAttribute = function set(name: string, value: string) {
    const url = name === 'src' ? new URL(value, window.location.href) : null;
    if (!url || !materialFile.test(url.pathname)) {
      setAttribute.call(this, name, value);
      return;
    }
    void askLearner(url, 'GET', null).then(({ file }) => {
      if (file) setAttribute.call(this, name, URL.createObjectURL(file));
      else this.dispatchEvent(new Event('error'));
    });
  };
}

function giveSample(event: MouseEvent) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.type !== 'file') return;
  if (!loadOffline().faults.sampleFiles) return;
  event.preventDefault();
  const choice = new DataTransfer();
  choice.items.add(uploadSample(/pdf/.test(input.accept) ? 'pdf' : 'audio'));
  input.files = choice.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function download(url: URL, name: string) {
  const { file } = await askLearner(url, 'GET', null);
  if (!file) return;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

/**
 * Turns this page into a closed system before any app code runs: the learner portal is answered
 * from the shared fictional business and nothing else leaves the browser.
 */
export async function installSandbox(): Promise<{
  routes: RouteObject[];
  Panel: ComponentType | null;
} | null> {
  if (!isFrontendSandboxEnabled()) return null;
  installClock();
  installNetwork();
  installLinks();
  const { SandboxPages } = await import('./SandboxPages');
  const { SandboxPanel } = await import('./SandboxPanel');
  return {
    routes: [
      { path: '/sandbox/*', Component: SandboxPages },
      { path: '/api/student/auth/google', Component: SandboxPages },
    ],
    Panel: readFrontendSandboxScenario(window.location.search) === 'offline' ? SandboxPanel : null,
  };
}
