/**
 * Read-only SQL: session settings written the way scripts write them, with no `;` before the query
 * (Round 9 review, C10). The rule stays exact: only the listed settings, and every statement is still read.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { classifyReadOnlySql } from '../../../src/guard/sqlreadonly';

const ok = (sql: string) => assert.equal(classifyReadOnlySql(sql).ok, true, sql);
const no = (sql: string) => assert.equal(classifyReadOnlySql(sql).ok, false, sql);

test('a session setting on its own line, without a semicolon, before the query', () => {
  ok('SET NOCOUNT ON\nSELECT * FROM orders');
  ok('set nocount on\nselect top 5 * from orders');
  ok('SET NOCOUNT ON SELECT 1');
  ok('SET ANSI_NULLS ON\nSET QUOTED_IDENTIFIER ON\nGO\nSELECT 1');
  ok('SET NOCOUNT ON\nSET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED\nSELECT id FROM orders');
  ok('SET TRANSACTION ISOLATION LEVEL SNAPSHOT\nWITH x AS (SELECT 1 AS n) SELECT n FROM x');
  ok('SET LOCK_TIMEOUT -1\nSELECT 1');
  ok('SET LOCK_TIMEOUT 5000; SELECT 1');
  ok('SET STATISTICS IO, TIME ON\nSELECT 1');
  ok('SET STATISTICS TIME, IO OFF; SELECT 1');
  ok('SET NOCOUNT ON;\nSELECT 1;\nSET NOCOUNT OFF');
});

test('nothing else gets through with it', () => {
  no('SET NOCOUNT ON\nUPDATE orders SET total = 0');
  no('SET NOCOUNT ON\nDELETE FROM orders');
  no('SET NOCOUNT ON\nSET IDENTITY_INSERT orders ON\nSELECT 1');
  no('SET NOCOUNT ON\nSET @v = 1\nSELECT @v');
  no('SET NOCOUNT ON EXEC sp_who');
  no('SET NOCOUNT ON\nSELECT * INTO backup_orders FROM orders');
  no('SET LOCK_TIMEOUT -2\nSELECT 1');
  no('SET LOCK_TIMEOUT - 1 - 1\nSELECT 1');
  no('SET STATISTICS IO, IO ON\nSELECT 1');
  no('SET STATISTICS IO, XML ON\nSELECT 1');
  no('SET NOCOUNT ON\nSET CONTEXT_INFO 0x01\nSELECT 1');
  no('SET NOCOUNT ON');
  no('SET ROWCOUNT 5 SET NOEXEC ON SELECT 1');
});
