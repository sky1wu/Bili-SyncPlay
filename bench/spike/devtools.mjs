import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { once, EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { bounded, sourceLine, until, validateRestart } from "./runtime.mjs";

// Chromium creates the action popup as "other", outside Playwright's
// Page collection. Attach before its first script and use logpoints only.
export async function observe(profile, dist, origin, clean) {
  const [port, path] = (await readFile(profile + "/DevToolsActivePort", "utf8"))
    .trim()
    .split(/\r?\n/);
  assert.match(port, /^\d+$/);
  assert.match(path, /^\/devtools\/browser\/[\da-f-]+$/i);
  const ws = new WebSocket("ws://127.0.0.1:" + port + path, {
    handshakeTimeout: 4000,
  });
  await once(ws, "open");
  const pending = new Map(),
    events = new EventEmitter();
  let next = 0,
    fatal;
  function fail(error) {
    fatal ??= error;
    for (const finish of pending.values()) finish({ error });
  }
  ws.on("error", fail);
  ws.on("close", () => fail(Error("Inspector closed")));
  clean.push(async () => {
    if (ws.readyState !== WebSocket.CLOSED) {
      const closed = once(ws, "close");
      ws.terminate();
      await closed;
    }
  });
  function send(method, params = {}, sessionId) {
    if (fatal) throw fatal;
    const id = ++next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish({ error: true }), 5000);
      function finish(msg) {
        clearTimeout(timer);
        pending.delete(id);
        if (msg.error) reject(Error("CDP failed: " + method));
        else resolve(msg.result);
      }
      pending.set(id, finish);
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw);
    if (msg.id) pending.get(msg.id)?.(msg);
    else events.emit(msg.method, msg.params, msg.sessionId);
  });
  const attach = async (targetId) =>
    (await send("Target.attachToTarget", { targetId, flatten: true }))
      .sessionId;
  const targets = async () => (await send("Target.getTargets")).targetInfos;
  const worker = async () =>
    (await targets()).find(
      (t) => t.type === "service_worker" && t.url === origin + "/background.js",
    );
  const target = await until(worker, "extension worker");
  const workerSession = await attach(target.targetId);
  const contexts = [],
    disconnections = [],
    popups = new Map();
  let cleared = 0;
  events.on("Runtime.executionContextsCleared", (_, sid) => {
    if (sid === workerSession) cleared++;
  });
  events.on("Runtime.executionContextCreated", ({ context }, sid) => {
    if (sid === workerSession)
      contexts.push({ id: context.uniqueId, at: performance.now() });
  });
  events.on("Runtime.consoleAPICalled", ({ args }, sid) => {
    const label = args[0]?.value;
    if (sid === workerSession && label === "m0:disconnect")
      disconnections.push(args[1]?.value);
    if (typeof label === "string" && label.startsWith("m0:"))
      popups
        .get(sid)
        ?.signals.push({ label, ok: args[1]?.value, at: performance.now() });
  });
  const [bg, popup] = await Promise.all(
    ["background", "popup"].map((name) =>
      readFile(dist + "/" + name + ".js", "utf8"),
    ),
  );
  const point = (sid, name, lineNumber, label, expr = "true") =>
    send(
      "Debugger.setBreakpointByUrl",
      {
        url: origin + "/" + name + ".js",
        lineNumber,
        condition: '(console.debug("m0:' + label + '",' + expr + "), false)",
      },
      sid,
    );
  await send("Runtime.enable", {}, workerSession);
  await until(() => contexts.length, "worker execution context");
  let expected;
  async function prepare({ targetInfo, sessionId, waitingForDebugger }) {
    if (!waitingForDebugger) return;
    try {
      if (targetInfo.type !== "other") return;
      const signals = [];
      popups.set(sessionId, { sessionId, id: targetInfo.targetId, signals });
      await send("Runtime.enable", {}, sessionId);
      await send("Debugger.enable", {}, sessionId);
      const query = sourceLine(popup, 'type: "popup:get-state"');
      const saved = JSON.stringify(expected);
      await Promise.all([
        point(
          sessionId,
          "popup",
          sourceLine(popup, "const port = chrome.runtime.connect"),
          "connect",
          "!document.querySelector('#create-room')",
        ),
        point(sessionId, "popup", query - 1, "query"),
        point(
          sessionId,
          "popup",
          query + 2,
          "response",
          "response?.payload?.serverUrl === " + saved,
        ),
        point(
          sessionId,
          "popup",
          sourceLine(popup, "args.onState(message.payload)"),
          "state",
          "message.payload.serverUrl === " + saved,
        ),
      ]);
    } finally {
      await send("Runtime.runIfWaitingForDebugger", {}, sessionId);
    }
  }
  events.on("Target.attachedToTarget", (event) => prepare(event).catch(fail));
  await send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: "other" }],
  });
  return {
    // Observe just playback fields, never whole WebSocket payloads (tokens).
    // A separate session keeps these points installed across popup closes.
    async watchPlayback(record, clock, advance) {
      const sid = await attach(target.targetId);
      events.on("Runtime.consoleAPICalled", ({ args }, source) => {
        if (
          advance &&
          source === sid &&
          args[0]?.value === "m0:advance" &&
          args[1]?.value
        ) {
          advance({ ...JSON.parse(args[1].value), at: performance.now() });
          return;
        }
        if (
          clock &&
          source === sid &&
          args[0]?.value === "m0:clock" &&
          args[1]?.value
        ) {
          clock({ ...JSON.parse(args[1].value), at: performance.now() });
          return;
        }
        if (
          source !== sid ||
          !["m0:in", "m0:out"].includes(args[0]?.value) ||
          !args[1]?.value
        )
          return;
        record({
          ...JSON.parse(args[1].value),
          direction: args[0].value.slice(3),
          at: performance.now(),
        });
      });
      await send("Runtime.enable", {}, sid);
      await send("Debugger.enable", {}, sid);
      if (advance) {
        const bp = await point(
          sid,
          "background",
          sourceLine(bg, "const advanceMs = Math.max(0, elapsedMs)"),
          "advance",
          "JSON.stringify({seq:state.playback.seq,actorId:state.playback.actorId,serverTime:state.playback.serverTime,elapsedMs})",
        );
        assert.ok(bp.locations.length, "Missing compensation logpoint");
      }
      if (clock) {
        const bp = await point(
          sid,
          "background",
          sourceLine(bg, "args.clockState.clockSamples = result.samples"),
          "clock",
          "JSON.stringify({out:result.sample.outboundMs,in:result.sample.inboundMs,published:result.clockOffsetMs,window:result.samples.length,serverReceiveTime,serverSendTime})",
        );
        assert.ok(bp.locations.length, "Missing clock sample logpoint");
      }
      for (const [label, needle] of [
        ["out", "rememberPendingPlayback(message.payload.playback)"],
        // Shared by full snapshots and v7 playback deltas after baseline checks.
        ["in", "await handleRoomStateMessage("],
      ]) {
        const bp = await point(
          sid,
          "background",
          sourceLine(bg, needle),
          label,
          "message.payload.playback && JSON.stringify((({actorId,seq,currentTime,playState,playbackRate,serverTime})=>({actorId,seq,currentTime,playState,playbackRate,serverTime,age:message.payload.playbackAgeMs}))(message.payload.playback))",
        );
        assert.ok(bp.locations.length, "No playback logpoint: " + label);
      }
    },
    async open(driver, serverUrl) {
      expected = serverUrl;

      await bounded(
        driver.evaluate(() => chrome.action.openPopup()),
        "open popup",
        10000,
      );
      const info = await until(async () => {
        const matches = (await targets()).filter(
          (t) => t.url === origin + "/popup.html",
        );
        assert.ok(matches.length <= 1);
        return Array.from(popups.values()).find(
          (p) => p.id === matches[0]?.targetId,
        );
      }, "action popup target");
      const { sessionId, signals } = info;
      const call = (method, params) => send(method, params, sessionId);
      const read = async (expression) => {
        const { result, exceptionDetails } = await call("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        assert.ok(!exceptionDetails, "popup evaluation failed");
        return result.value;
      };
      await until(
        () =>
          signals.some((e) => e.label === "m0:state") &&
          signals.some((e) => e.label === "m0:response"),
        "restored popup state",
      );
      assert.deepEqual(
        signals.slice(0, 2).map((e) => e.label),
        ["m0:connect", "m0:query"],
      );
      assert.ok(
        signals.every((e) => e.ok),
        "popup showed provisional settings",
      );
      const docs = await driver.evaluate(() =>
        chrome.runtime.getContexts({ contextTypes: ["POPUP"] }),
      );
      assert.equal(docs.length, 1);
      const documentId = docs[0].documentId;
      assert.ok(documentId);
      // The worker debugger is reset when Chrome starts a new execution context.
      await send("Debugger.disable", {}, workerSession);
      await send("Debugger.enable", {}, workerSession);
      const previousDisconnects = disconnections.length;
      const bp = await point(
        workerSession,
        "background",
        sourceLine(bg, "port.onDisconnect.addListener(() => {") + 1,
        "disconnect",
        "popupPorts.has(port) && popupPorts.size===1",
      );
      assert.ok(bp.locations.length);
      async function inspectPopup(click, needle, label, expression) {
        const start = signals.length;
        const bp = await point(
          sessionId,
          "popup",
          sourceLine(popup, needle),
          label,
          expression,
        );
        try {
          assert.ok(bp.locations.length, "Missing popup logpoint: " + label);
          await click();
          const result = await until(
            () => signals.slice(start).find((x) => x.label === "m0:" + label),
            label,
          );
          return result.ok;
        } finally {
          await call("Debugger.removeBreakpoint", {
            breakpointId: bp.breakpointId,
          });
        }
      }
      return {
        async inspectVideo(click) {
          const value = await inspectPopup(
            click,
            "if (!activeVideo.ok || !activeVideo.payload)",
            "m3-video",
            "JSON.stringify(activeVideo.payload?.video ?? null)",
          );
          return JSON.parse(value);
        },
        async inspectAddress(click, expected) {
          // Record only a boolean at the popup send boundary, before background normalization.
          return inspectPopup(
            click,
            "await chrome.runtime.sendMessage(message)",
            "m3-address",
            'message.type==="popup:set-server-url" && message.serverUrl===' +
              JSON.stringify(expected),
          );
        },
        async confirm(click, accept) {
          await call("Page.enable");
          let prompt;
          function onDialog(params, sid) {
            if (sid === sessionId) prompt = params.type;
          }
          events.on("Page.javascriptDialogOpening", onDialog);
          try {
            await Promise.all([
              click(),
              until(() => prompt, "confirmation dialog").then(async (type) => {
                await call("Page.handleJavaScriptDialog", { accept });
                assert.equal(type, "confirm");
              }),
            ]);
          } finally {
            events.off("Page.javascriptDialogOpening", onDialog);
          }
        },
        call,
        read,
        documentId,
        signals,
        async close() {
          await send("Target.closeTarget", { targetId: info.id });
          await until(
            async () =>
              disconnections.length > previousDisconnects &&
              disconnections.at(-1) === true &&
              !(await targets()).some((t) => t.targetId === info.id),
            "popup document and port closed",
          );
          popups.delete(sessionId);
          return {
            closedDocument: documentId,
            portClosed: disconnections[previousDisconnects] === true,
          };
        },
      };
    },
    async stop() {
      const current = await worker();
      assert.equal(current?.targetId, target.targetId);
      const previous = contexts.at(-1);
      const beforeClear = cleared;
      const { success } = await send("Target.closeTarget", {
        targetId: current.targetId,
      });
      assert.ok(success);
      await until(async () => !(await worker()), "worker target gone");
      const stopped = performance.now();
      assert.equal(previous, contexts.at(-1));
      return async (first) => {
        const fresh = await until(
          () => contexts.at(-1) !== previous && contexts.at(-1),
          "new worker context",
        );
        return validateRestart({
          target: current.targetId,
          current: (await worker())?.targetId,
          previous,
          fresh,
          first,
          stopped,
          cleared: cleared > beforeClear,
        });
      };
    },
  };
}
