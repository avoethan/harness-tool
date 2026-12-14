/**
 * Preload for the reply-mode safety test: the CLI runs as a real process, and GitHub is answered from the fixture
 * the test built (HARNESS_TEST_REPLIES_FX names its JSON). Nothing reaches the network, and a write is refused and
 * noted in HARNESS_TEST_REPLIES_LOG. Loaded with NODE_OPTIONS=--require by that one test only.
 */
import * as fs from 'node:fs';
import { setHttpGet, setHttpPost, setHttpQuery } from '../../src/lib/http';
import { repliesGithub, repliesQuery, threadsJson } from '../unit/investigate/replies-helpers';
import type { PrFixture } from '../unit/investigate/review-helpers';

const file = process.env.HARNESS_TEST_REPLIES_FX;
if (file) {
  const fx = JSON.parse(fs.readFileSync(file, 'utf8')) as PrFixture;
  const note = (line: string): void => {
    try {
      if (process.env.HARNESS_TEST_REPLIES_LOG) fs.appendFileSync(process.env.HARNESS_TEST_REPLIES_LOG, `${line}\n`);
    } catch {
      /* the log is for the test to read */
    }
  };
  const get = repliesGithub(fx, threadsJson(fx));
  setHttpGet(async (url, headers, timeoutMs) => {
    note(`GET ${url}`);
    return get(url, headers, timeoutMs);
  });
  const query = repliesQuery();
  setHttpQuery(async (url, headers, body, timeoutMs) => {
    note(`QUERY ${url}`);
    return query(url, headers, body, timeoutMs);
  });
  setHttpPost(async (url) => {
    note(`WRITE ${url}`);
    throw new Error('nothing may be posted');
  });
}
