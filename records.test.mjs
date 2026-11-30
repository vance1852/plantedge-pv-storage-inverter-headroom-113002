import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("储能充电许可后来不可兑现，馈线范围跨上限。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(records.events[6].value[1]>records.feedMax);
  assert.equal(records.events[2].value,records.events[4].value);
  assert.ok(records.events[0].at<records.events[3].at);
});
