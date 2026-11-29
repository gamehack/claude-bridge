import test from "node:test";
import assert from "node:assert/strict";
import { Bridge } from "../src/bridge.js";

function fixture(overrides = {}) {
  const calls = { claim: 0, expired: 0, recovered: 0 };
  const callbacks = {};
  const config = { pollIntervalMs: 15000, idlePollIntervalMs: 60000, claimLeaseSeconds: 60,
    bridgeId: "test", maxEventChars: 12000, ...overrides };
  const store = {
    subscribe(wake, status) { callbacks.wake = wake; callbacks.status = status; return {}; },
    async unsubscribe() {},
    async recoverOrphans() { calls.recovered++; return []; },
    async expiredClaims() { calls.expired++; return []; },
    async claim() { calls.claim++; return null; }
  };
  const bridge = new Bridge(config, store, { async health() {} }, { info(){}, warn(){}, error(){} });
  return { bridge, store, calls, callbacks };
}
async function eventually(predicate) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("scheduler condition not reached");
}
async function settled(bridge) { await eventually(() => !bridge.wakeRunning && !bridge.pendingWake); }

test("idle requires subscribed Realtime, a healthy database and no SDK turn", () => {
  const { bridge } = fixture();
  assert.equal(bridge.nextPollInterval(), 15000);
  bridge.lastExpiryScan = Date.now() + 10;
  bridge.realtimeReady = true;
  assert.equal(bridge.nextPollInterval(), 60000);
  bridge.active.set("session", {});
  assert.equal(bridge.nextPollInterval(), 15000);
  bridge.active.clear();
  bridge.dbHealthy = false;
  assert.equal(bridge.nextPollInterval(), 15000);
  bridge.dbHealthy = true;
  bridge.realtimeReady = false;
  assert.equal(bridge.nextPollInterval(), 15000);
});

test("short lease constrains the idle timer", () => {
  const { bridge } = fixture({ claimLeaseSeconds: 30 });
  bridge.realtimeReady = true;
  bridge.lastExpiryScan = Date.now() + 10;
  assert.ok(bridge.nextPollInterval() >= 29000 && bridge.nextPollInterval() <= 31000);
});

test("startup recovers orphans; repeated ticks rate-limit expired-claim PATCH", async t => {
  const { bridge, calls } = fixture();
  t.after(() => bridge.stop());
  await bridge.start();
  await settled(bridge);
  assert.equal(calls.recovered, 1);
  assert.equal(calls.expired, 1);
  await bridge.tick();
  assert.equal(calls.expired, 1);
  bridge.lastExpiryScan = Date.now() - 61000;
  await bridge.tick();
  assert.equal(calls.expired, 2);
});

test("Realtime disconnect and resubscription trigger checks and normal/idle cadence", async t => {
  const { bridge, calls, callbacks } = fixture();
  t.after(() => bridge.stop());
  await bridge.start();
  await settled(bridge);
  let count = calls.claim;
  callbacks.status("SUBSCRIBED");
  await settled(bridge);
  assert.ok(calls.claim > count);
  assert.ok(bridge.nextPollInterval() > 15000);
  count = calls.claim;
  callbacks.status("CHANNEL_ERROR");
  await settled(bridge);
  assert.ok(calls.claim > count);
  assert.equal(bridge.nextPollInterval(), 15000);
  count = calls.claim;
  callbacks.status("SUBSCRIBED");
  await settled(bridge);
  assert.ok(calls.claim > count);
  assert.ok(bridge.nextPollInterval() > 15000);
});

test("busy wake is coalesced and immediately drains after the current tick", async t => {
  const { bridge, store, calls, callbacks } = fixture();
  t.after(() => bridge.stop());
  let release;
  store.claim = async () => {
    calls.claim++;
    if (calls.claim === 1) await new Promise(resolve => { release = resolve; });
    return null;
  };
  await bridge.start();
  await eventually(() => Boolean(release));
  callbacks.wake();
  callbacks.wake();
  assert.equal(bridge.pendingWake, true);
  release();
  await settled(bridge);
  assert.equal(calls.claim, 2);
});

test("a database error falls back to the normal cadence until a successful tick", async t => {
  const { bridge, store, calls, callbacks } = fixture();
  t.after(() => bridge.stop());
  await bridge.start();
  await settled(bridge);
  callbacks.status("SUBSCRIBED");
  await settled(bridge);
  const claim = store.claim;
  store.claim = async () => { throw new Error("transient"); };
  callbacks.wake();
  await settled(bridge);
  assert.equal(bridge.dbHealthy, false);
  assert.equal(bridge.nextPollInterval(), 15000);
  store.claim = claim;
  callbacks.wake();
  await settled(bridge);
  assert.equal(bridge.dbHealthy, true);
  assert.ok(bridge.nextPollInterval() > 15000);
  assert.ok(calls.claim >= 3);
});

test("a full ten-command batch drains the next batch without waiting", async t => {
  const { bridge, store, calls } = fixture();
  t.after(() => bridge.stop());
  let executed = 0;
  store.claim = async () => { calls.claim++; return calls.claim <= 12 ? {id: calls.claim} : null; };
  bridge.execute = async () => { executed++; };
  await bridge.start();
  await settled(bridge);
  assert.equal(executed, 12);
  assert.equal(calls.claim, 13);
  assert.equal(calls.expired, 1);
});
