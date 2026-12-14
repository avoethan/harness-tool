/**
 * The harness's one HTTPS layer (Jira, GitHub): a GET, a JSON POST and a JSON
 * PUT over `node:https`, with the company certificate authorities of
 * `./tlsca`, a timeout, and a body cap. A redirect is never followed (node
 * does not follow one, and every caller reports it instead). Each has a test
 * seam (`setHttpGet`, `setHttpPost`, `setHttpPut`, `setHttpQuery`), so the
 * test suite never reaches the network.
 *
 * A read that has to travel as a POST (GitHub's GraphQL API takes a query in
 * a JSON body) goes through `httpQueryOnce`, a seam of its own: what a test
 * or a stand-in sees on `httpPostOnce` is then only ever a write.
 *
 * Callers pin the host themselves (src/intake/jira.ts `jiraGet`,
 * src/github/api.ts `githubGet`); nothing here knows a token from any other
 * header, and nothing here prints or logs.
 *
 * These lived in src/commands/reviews.ts, which still re-exports them.
 */
import * as https from 'node:https';
import { trustedCa } from './tlsca';

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}
export type HttpGet = (url: string, headers: Record<string, string>, timeoutMs: number) => Promise<HttpResponse>;

const MAX_BODY = 20 * 1024 * 1024;

export const defaultHttpGet: HttpGet = (url, headers, timeoutMs) =>
  new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET', headers, timeout: timeoutMs, ca: trustedCa() }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        if (body.length < MAX_BODY) body += c;
      });
      res.on('end', () => {
        const h: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') h[k.toLowerCase()] = v;
        resolve({ status: res.statusCode ?? 0, headers: h, body });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end();
  });

let httpGet: HttpGet = defaultHttpGet;
/** Tests replace the HTTP layer; returns the previous one. */
export function setHttpGet(fn: HttpGet): HttpGet {
  const prev = httpGet;
  httpGet = fn;
  return prev;
}

/** One GET through the current HTTP layer (so every read-only fetcher shares the test mock). */
export function httpGetOnce(url: string, headers: Record<string, string>, timeoutMs: number): Promise<HttpResponse> {
  return httpGet(url, headers, timeoutMs);
}

export type HttpPost = (url: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<HttpResponse>;

/** One JSON POST or PUT (used only by the Jira writes; never by the test suite against the network). */
const jsonSender = (method: 'POST' | 'PUT'): HttpPost => (url, headers, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const h = { ...headers, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) };
    const req = https.request(url, { method, headers: h, timeout: timeoutMs, ca: trustedCa() }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        if (text.length < MAX_BODY) text += c;
      });
      res.on('end', () => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') out[k.toLowerCase()] = v;
        resolve({ status: res.statusCode ?? 0, headers: out, body: text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });

export const defaultHttpPost: HttpPost = jsonSender('POST');
export const defaultHttpPut: HttpPost = jsonSender('PUT');

let httpPost: HttpPost = defaultHttpPost;
let httpPut: HttpPost = defaultHttpPut;
/** Tests replace the HTTP PUT layer; returns the previous one. */
export function setHttpPut(fn: HttpPost): HttpPost {
  const prev = httpPut;
  httpPut = fn;
  return prev;
}
/** One PUT through the current HTTP layer. */
export function httpPutOnce(url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<HttpResponse> {
  return httpPut(url, headers, body, timeoutMs);
}
/** Tests replace the HTTP POST layer; returns the previous one. */
export function setHttpPost(fn: HttpPost): HttpPost {
  const prev = httpPost;
  httpPost = fn;
  return prev;
}

/** One POST through the current HTTP layer. */
export function httpPostOnce(url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<HttpResponse> {
  return httpPost(url, headers, body, timeoutMs);
}

let httpQuery: HttpPost = defaultHttpPost;
/** Tests replace the layer for reads that travel as a POST; returns the previous one. */
export function setHttpQuery(fn: HttpPost): HttpPost {
  const prev = httpQuery;
  httpQuery = fn;
  return prev;
}

/** One read that travels as a JSON POST (a GraphQL query). Never used for a write: see src/github/api.ts `githubGraphqlRead`. */
export function httpQueryOnce(url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<HttpResponse> {
  return httpQuery(url, headers, body, timeoutMs);
}
