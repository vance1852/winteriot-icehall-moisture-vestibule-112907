import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("两间气闸独立但共享除湿能力，上一轮置换晚到。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.events[1].device,records.events[2].device);
  assert.notEqual(records.events[1].cycle,records.events[2].cycle);
  assert.ok(records.loads[0].load[1]>records.hall.removal-records.hall.trainingReserve);
});
