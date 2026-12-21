import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../app/api/assistant/speech/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function setup({ status = "completed", pause = false, signedIn = true } = {}) {
  const sockets = [];
  const filters = [];
  class Socket extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.socket = new EventEmitter();
      this.socket.terminate = () => { this.terminated = true; this.socket.emit("close"); };
      sockets.push(this);
      queueMicrotask(() => this.emit("session.created"));
    }
    send(event) {
      this.sent = event;
      if (pause) return;
      queueMicrotask(() => {
        this.emit("response.output_audio.delta", { delta: "AQI=" });
        this.emit("response.output_audio.delta", { delta: "AwQ=" });
        this.emit("response.done", { response: { status } });
      });
    }
  }
  class NextResponse extends Response {
    static json(value, options) { return new Response(JSON.stringify(value), options); }
  }
  const reply = "The total is 142 dollars. Status is pending.";
  const query = {
    from() { return this; },
    select() { return this; },
    eq(...filter) { filters.push(filter); return this; },
    single() { return { data: { content: reply } }; },
  };
  const dependencies = {
    "openai": { default: class {} },
    "openai/realtime/ws": { OpenAIRealtimeWS: Socket },
    "node:crypto": { createHash },
    "next/server": { NextResponse },
    "@/lib/supabase/authenticated": {
      authenticateRequest() {
        if (!signedIn) throw new Error("Authentication required.");
        return { userId: "user", supabase: query };
      },
    },
  };
  const exports = {};
  new Function("exports", "require", compiled)(exports, (name) => dependencies[name]);
  const post = (signal) => exports.POST(new Request("http://localhost/speech", {
    method: "POST", body: JSON.stringify({ conversationId: "c", messageId: "m" }), signal,
  }));
  return { post, sockets, filters, reply };
}

test("spoken reply requests scoped audio and returns playable PCM WAV bytes without caching", async () => {
  const h = setup();
  const response = await h.post();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/wav");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const data = Buffer.from(await response.arrayBuffer());
  assert.equal(data.toString("ascii", 0, 4), "RIFF");
  assert.equal(data.readUInt32LE(24), 24000);
  assert.equal(data.readUInt32LE(40), 4);
  assert.deepEqual([...data.subarray(44)], [1, 2, 3, 4]);
  assert.deepEqual(h.filters, [["id", "m"], ["conversation_id", "c"], ["user_id", "user"], ["role", "assistant"]]);
  assert.equal(h.sockets[0].options.model, "gpt-realtime-2.1-mini");
  assert.equal(h.sockets[0].sent.response.conversation, "none");
  assert.equal(h.sockets[0].sent.response.input[0].content[0].text, h.reply);
  assert.equal(h.sockets[0].terminated, true);
});

test("incomplete audio is rejected rather than played", async () => {
  const h = setup({ status: "incomplete" });
  assert.equal((await h.post()).status, 500);
  assert.equal(h.sockets[0].terminated, true);
});

test("aborting the request closes the speech socket", async () => {
  const h = setup({ pause: true });
  const controller = new AbortController();
  const post = h.post(controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal((await post).status, 500);
  assert.equal(h.sockets[0].terminated, true);
});

test("unauthenticated callers do not start speech", async () => {
  const h = setup({ signedIn: false });
  assert.equal((await h.post()).status, 401);
  assert.equal(h.sockets.length, 0);
});
