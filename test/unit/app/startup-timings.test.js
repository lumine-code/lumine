"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const StartupTime = require("../../../src/app/startup-time");
const WindowService = require("../../../src/app/renderer/window-service");

test("reports the renderer timeline even on reload without main-process markers", (t) => {
  t.after(() => StartupTime.deleteData());
  const packages = { initialPackageDiscoveryTime: null, initialPackagesActivationTime: null };
  const env = { loadTime: null, packages, runtime: { getShellLoadTime: () => null } };
  const service = new WindowService({}, env);
  StartupTime.setStartTime(100);
  StartupTime.addMarker("window:setup-window:start", 105);
  assert.equal(service.getStartupTimings().coreLoad, null);
  StartupTime.addMarker("window:initialize:start", 201);
  const add = (name, time) =>
    StartupTime.addMarker("window:environment:start-editor-window:" + name, time);
  add("load-packages", 220);
  packages.initialPackageDiscoveryTime = 23;
  add("load-packages:end", 300);
  add("activate-packages", 310);
  add("activate-packages:end", 327);
  add("deserialize-state", 330);
  add("restore:end", 380);
  const incomplete = service.getStartupTimings();
  assert.equal(incomplete.packageActivation, null);
  packages.initialPackagesActivationTime = 90;
  env.loadTime = 280;
  service.getStartupMarkers()[0].time = 999;
  assert.deepEqual(service.getStartupTimings(), {
    shellLoadTime: null,
    windowLoadTime: 280,
    coreLoad: 96,
    packageLoad: 80,
    packageDiscovery: 23,
    packageActivationSync: 17,
    packageActivation: 90,
    restore: 50,
  });
  assert.equal(incomplete.packageActivation, null);
});
