import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { registerEvents } from "../server/http/events.mjs";

function fixture(t) {
  let handle;
  const store = {
    onEvent: new Set(),
    onClose: new Set(),
    sessionByHash: () => ({ expires: Date.now() + 60_000 }),
  };
  const drain = registerEvents(
    {
      get: (_path, fn) => {
        handle = fn;
      },
    },
    { store },
  );
  t.after(drain);
  const open = (method = "GET", write = () => true) => {
    const res = Object.assign(new EventEmitter(), {
      set() {},
      write,
      end() {
        this.writableEnded = true;
      },
      destroy() {
        this.destroyed = true;
      },
    });
    handle(
      {
        method,
        headers: {},
        panelSession: { hash: "test", expires: Date.now() + 1000 },
      },
      res,
    );
    return res;
  };
  return { store, open, drain };
}

test("HEAD ends immediately and disconnected SSE responses release listeners and timers", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const { store, open, drain } = fixture(t);
  assert.ok(open("HEAD").writableEnded);
  assert.equal(store.onEvent.size, 0);
  const res = open();
  assert.equal(store.onEvent.size, 1);
  res.emit("close");
  assert.equal(store.onEvent.size, 0);
  assert.equal(res.listenerCount("error"), 0);
  const sessionReads = t.mock.method(store, "sessionByHash");
  t.mock.timers.tick(60_000);
  assert.equal(sessionReads.mock.callCount(), 0);
  drain();
  assert.equal(store.onClose.size, 0);
});

test("SSE destroys backpressured or failed responses, including a stalled ready frame", (t) => {
  const { store, open } = fixture(t);
  assert.ok(open("GET", () => false).destroyed);
  assert.equal(store.onEvent.size, 0);
  const stalled = open("GET", (message) => message === "data: ready\n\n");
  for (const notify of store.onEvent) notify("audit");
  assert.ok(stalled.destroyed);
  assert.equal(store.onEvent.size, 0);
  const failed = open();
  failed.emit("error", Error("write failed"));
  assert.ok(failed.destroyed);
  assert.equal(store.onEvent.size, 0);
});

test("SSE closes safely if the expiry timer can no longer verify the session", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const { store, open } = fixture(t);
  const res = open();
  store.sessionByHash = () => {
    throw Error("store unavailable");
  };
  t.mock.timers.tick(1000);
  assert.ok(res.writableEnded);
  assert.equal(store.onEvent.size, 0);
});
