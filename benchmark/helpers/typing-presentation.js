"use strict";

const prefix = "lumine-typing-layout-";

// Trace packets can arrive out of order. Presentation feedback for an older
// frame can arrive while a different frame is rendering on the same thread.
function presentationSamples(events, latencies) {
  const marker = events.find((e) => e.name.startsWith(prefix));
  if (!marker) throw new Error("Missing verified typing layouts in Chromium trace");
  const thread = events
    .filter((e) => e.pid === marker.pid && e.tid === marker.tid)
    .sort((a, b) => a.ts - b.ts);
  const presentations = new Map();
  const layouts = [];
  let frame;
  for (const event of thread) {
    const { name, ph, args, ts } = event;
    if (name === "AnimationFrame") {
      if (ph === "b") frame = args.id;
      if (ph === "e") frame = undefined;
    } else if (name === "AnimationFrame::Presentation") {
      // Chromium also emits notifications without a submitted frame.
      if (args.id != null && args.begin_frame_id?.sequence_number > 0)
        presentations.set(args.id, ts);
    } else if (name.startsWith(prefix)) {
      layouts.push({ frame, ts, count: Number(name.slice(prefix.length)) });
    }
  }

  const updated = new Set();
  const layoutToPresentationMs = [];
  const inputToPresentationMs = [];
  const round = (ms) => Math.round(ms * 100) / 100;
  for (const { frame, ts, count } of layouts) {
    if (
      !Number.isInteger(count) ||
      count <= layoutToPresentationMs.length ||
      count > latencies.length
    )
      throw new Error("Unexpected typing layout order");
    const presented = presentations.get(frame);
    const delay = presented >= ts ? (presented - ts) / 1000 : null;
    if (delay != null) updated.add(presented);
    // One verified prefix can include several keys queued for the same paint.
    while (layoutToPresentationMs.length < count) {
      const latency = latencies[layoutToPresentationMs.length];
      layoutToPresentationMs.push(delay == null ? null : round(delay));
      inputToPresentationMs.push(delay == null ? null : round(latency + delay));
    }
  }
  if (layoutToPresentationMs.length !== latencies.length || !updated.size)
    throw new Error("Incomplete typing trace or missing Chromium presentation feedback");
  return { presentedUpdates: updated.size, layoutToPresentationMs, inputToPresentationMs };
}

async function traceTyping(client, run) {
  const events = [];
  const complete = Promise.withResolvers();
  client.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value) {
      const { name } = event;
      if (
        name === "AnimationFrame" ||
        name === "AnimationFrame::Presentation" ||
        name.startsWith(prefix)
      )
        events.push(event);
    }
  });
  client.on("Tracing.tracingComplete", complete.resolve);
  await client.send("Tracing.start", {
    categories:
      "-*,devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline.frame",
    transferMode: "ReportEvents",
  });
  let result;
  try {
    result = await run();
  } finally {
    await client.send("Tracing.end");
    const timeout = setTimeout(() => complete.reject(new Error("Chromium trace timed out")), 15000);
    try {
      await complete.promise;
    } finally {
      clearTimeout(timeout);
    }
  }
  result.presentation = presentationSamples(events, result.samples.inputToLayoutMs);
  return result;
}

module.exports = { presentationSamples, traceTyping, prefix };
