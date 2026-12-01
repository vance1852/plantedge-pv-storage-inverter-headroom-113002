import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NdjsonParser,
  loadWireSessions,
  startFixtureReplay,
  connectEnvelopes,
  readEnvelopes,
} from './protocol.mjs';
import { runLiveCommissioning } from './commissioning.mjs';

test('NdjsonParser 在任意分片边界下都能还原全部消息', () => {
  const lines = [
    JSON.stringify({ channel: 'events', session: 'I1', record: { device: 'I1', kind: 'target', at: 5, value: 5 } }),
    JSON.stringify({ channel: 'events', session: 'B', record: { device: 'B', kind: 'rejected', at: 7, value: 4 } }),
    JSON.stringify({ channel: 'feed', session: 'feed', record: { device: 'feed', kind: 'power', span: [7, 8], value: [6, 8] } }),
  ].join('\n') + '\n';

  // 逐字节喂入（极端分片）。
  const p = new NdjsonParser();
  const got = [];
  const bytes = Buffer.from(lines, 'utf8');
  for (const b of bytes) got.push(...p.push(Buffer.from([b])));
  got.push(...p.end());
  assert.equal(got.length, 3);
  assert.equal(got[0].record.device, 'I1');
  assert.equal(got[1].record.kind, 'rejected');
  assert.deepEqual(got[2].record.value, [6, 8]);

  // 整块喂入 + 末尾无换行。
  const p2 = new NdjsonParser();
  const one = [...p2.push(lines.replace(/\n$/, '')), ...p2.end()];
  assert.equal(one.length, 3);
});

test('fixtures/wire.json 解码为两个会话共 8 个信封', async () => {
  const wire = await loadWireSessions();
  assert.equal(wire.sessions.length, 2);
  assert.equal(wire.envelopes.length, 8);
  assert.equal(wire.records[6].device, 'feed');
  assert.deepEqual(wire.records[6].value, [6, 8]);
});

test('经回环 TCP 重放两个会话，消费侧 NDJSON 迭代器拿到 8 条记录', async () => {
  const replay = await startFixtureReplay();
  const all = [];
  try {
    assert.equal(replay.sessionCount, 2);
    for (let i = 0; i < replay.sessionCount; i++) {
      const { socket, envelopes, ready } = connectEnvelopes({ host: '127.0.0.1', port: replay.port });
      await ready;
      for await (const env of envelopes) all.push(env);
      socket.destroy();
    }
    assert.equal(all.length, 8);
    assert.equal(all[0].session, 'I1');
    assert.equal(all[4].record.kind, 'rejected');
  } finally {
    await replay.close();
  }
});

test('实时联调闭环：t=8 保守切换后 I1 生效回读 4，站表回落至 cap6 内', async () => {
  const live = await runLiveCommissioning({ speedMs: 0, runTo: 11 });
  const v = live.verification;

  assert.ok(v.eventCount > 50);
  // 切换前 [7,8] 站表峰值越 cap7（合成设备如实复现拒收+在途爬坡）。
  assert.ok(v.preSwitch.max > 7, `preSwitch max=${v.preSwitch.max}`);
  // 切换并走完斜率后 [9,11] 站表峰值回到 cap6 以内。
  assert.ok(v.postSwitch.max <= 6, `postSwitch max=${v.postSwitch.max}`);

  // t=8 下发的 I1=4 获得 limit-active @8.5 回读。
  const i1New = v.effectiveReadbacks.find((e) => e.device === 'I1' && e.at === 8.5);
  assert.ok(i1New, JSON.stringify(v.effectiveReadbacks));
  assert.equal(i1New.value, 4);

  const i1Trace = v.traces.find((t) => t.device === 'I1');
  assert.equal(i1Trace.status, 'confirmed');
  assert.equal(i1Trace.currentLimitAt, 4);
  assert.equal(i1Trace.stillOnOriginalSlope, false);

  // 决策同时给出维持与保守两套方案，且实际下发保守指令。
  assert.equal(live.decision.hold.result.peakExportHi, 6);
  assert.equal(live.decision.conservative.result.headroomKw, 1);
  assert.deepEqual(live.decision.sent.map((r) => ({ device: r.device, value: r.value, at: r.at })), [
    { device: 'I1', value: 4, at: 8 },
  ]);
  // 电池拒收状态进入最终轨迹。
  assert.equal(v.battery.grantRevoked, true);
  assert.deepEqual(v.battery.provenNextReceivable, [1, 1]);
});
