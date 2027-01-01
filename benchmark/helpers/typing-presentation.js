"use strict";

const prefix = "lumine-typing-layout-";
const marks = { layout: prefix, start: "lumine-typing-start" };

// The driver's dispatch and renderer callbacks use the same host's
// monotonic clock. Keep each verified prefix distinct even when a single
// layout catches up with several input events.
function dispatchSamples(sent, arrivals, layouts) {
  if (!sent.length || sent.length !== arrivals.length)
    throw new Error("Unmatched input dispatches");
  const round = (n) => Math.round(n * 100) / 100;
  const elapsed = (end, start) => {
    if (!Number.isFinite(end) || !Number.isFinite(start) || end < start)
      throw new Error("Invalid input clock order");
    return round(end - start);
  };
  const dispatchToLayoutMs = [];
  const layoutPrefixes = [];
  for (let i = 1; i < sent.length; i++) {
    if (sent[i] < sent[i - 1] || arrivals[i] < arrivals[i - 1])
      throw new Error("Unordered input events");
  }
  let previous = -Infinity;
  for (const [prefixLength, timestamp] of layouts) {
    if (
      !Number.isInteger(prefixLength) ||
      prefixLength <= dispatchToLayoutMs.length ||
      prefixLength > sent.length ||
      timestamp < previous
    )
      throw new Error("Invalid sequence of visible prefixes");
    previous = timestamp;
    layoutPrefixes.push(prefixLength);
    while (dispatchToLayoutMs.length < prefixLength) {
      const i = dispatchToLayoutMs.length;
      if (arrivals[i] > timestamp) throw new Error("Layout preceded input");
      dispatchToLayoutMs.push(elapsed(timestamp, sent[i]));
    }
  }
  if (dispatchToLayoutMs.length !== sent.length) throw new Error("Missing final typing layout");
  return {
    dispatchStartMs: sent.map((t) => elapsed(t, sent[0])),
    dispatchToInputMs: arrivals.map((t, i) => elapsed(t, sent[i])),
    dispatchToLayoutMs,
    layoutPrefixes,
  };
}

// Serialized into the editor window to use the original unrounded samples.
function firstTypingWindow(frames, inputs, latency, cadence) {
  const first = inputs[0];
  let missed = 0;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i] < first) continue;
    if (frames[i - 1] >= first + 60) break;
    // Attribute each missing callback to its own slot. A long interval
    // can start before the first input or end beyond the observation window.
    const slots = Math.round((frames[i] - frames[i - 1]) / cadence);
    for (let j = 1; j < slots; j++) {
      const time = frames[i - 1] - first + j * cadence;
      if (time >= 60) break;
      if (time >= 0) missed++;
    }
  }
  return {
    inputs: inputs.filter((ms) => ms < first + 60).length,
    laidOutInputs: inputs.filter((ms, i) => ms + latency[i] < first + 60).length,
    missed,
  };
}

function firstRenderingWork(events) {
  const start = events.find((event) => event.name === marks.start);
  if (!start) throw new Error("Missing first typing input in Chromium trace");
  let styleUs = 0,
    layoutUs = 0,
    stylePasses = 0,
    layouts = 0,
    styledElements = 0;
  for (const { name, ts, dur, tid, pid, args } of events) {
    if (tid !== start.tid || pid !== start.pid || !dur) continue;
    const overlap = Math.min(ts + dur, start.ts + 60000) - Math.max(ts, start.ts);
    if (overlap <= 0) continue;
    if (name === "UpdateLayoutTree") {
      styleUs += overlap;
      stylePasses++;
      styledElements += args?.elementCount ?? 0;
    } else if (name === "Layout") {
      layoutUs += overlap;
      layouts++;
    }
  }
  return {
    stylePasses,
    styledElements,
    styleMs: styleUs / 1000,
    layouts,
    layoutMs: layoutUs / 1000,
  };
}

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
        name === "Layout" ||
        name === "UpdateLayoutTree" ||
        name === marks.start ||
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
  result.first60Ms = { ...result.first60Ms, ...firstRenderingWork(events) };
  return result;
}

module.exports = {
  dispatchSamples,
  presentationSamples,
  traceTyping,
  prefix,
  marks,
  firstTypingWindow,
  firstRenderingWork,
};
