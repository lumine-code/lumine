const { getProjectStateKey, getWindowProjectStateKey } = require("./project-state-keys");

async function saveProjectSession({
  stateStore,
  projectStateIndex,
  windowStateId,
  projectPaths,
  state,
  flushPackages,
  beforeCommit,
  verifySnapshot,
  background,
}) {
  const projectKey = getProjectStateKey(projectPaths);
  const windowProjectKey = getWindowProjectStateKey(windowStateId, projectPaths);
  await flushPackages();
  beforeCommit();
  const commitOptions = {
    promoteRepeatedStrings: true,
    background,
    beforeCommit() {
      beforeCommit();
      if (verifySnapshot) {
        verifySnapshot();
        beforeCommit();
      }
    },
  };

  if (projectKey) {
    await stateStore.saveWithIndex(
      windowProjectKey,
      state,
      projectStateIndex,
      projectKey,
      commitOptions,
    );
  } else {
    const saved = await stateStore.save(windowProjectKey, state, commitOptions);
    if (saved == null) throw new Error("Session storage is unavailable");
  }
}

// Prefer the window's own snapshot. Inherited state requires a reservation
// so another open window can retain ownership of its project session.
async function loadProjectSession({
  stateStore,
  projectStateIndex,
  windowStateId,
  projectPaths,
  applicationDelegate,
}) {
  const projectKey = getProjectStateKey(projectPaths);
  const windowProjectKey = getWindowProjectStateKey(windowStateId, projectKey ? projectPaths : []);
  const privateState = await stateStore.load(windowProjectKey);
  if (!projectKey || privateState != null) return { state: privateState, reservationId: null };

  const access = applicationDelegate.reserveProjectStateAdoption
    ? await applicationDelegate.reserveProjectStateAdoption(projectPaths)
    : { allowed: true, reservationId: null };
  if (!access.allowed) return { state: null, reservationId: null };

  const { reservationId } = access;
  try {
    const indexedStateKey = await projectStateIndex.load(projectKey);
    if (indexedStateKey == null) return { state: null, reservationId };

    const state =
      typeof indexedStateKey === "string" ? await stateStore.load(indexedStateKey) : null;
    if (state == null) await projectStateIndex.delete(projectKey);
    else await stateStore.save(windowProjectKey, state);
    return { state: state ?? null, reservationId };
  } catch (error) {
    let failure = error;
    try {
      if (reservationId && applicationDelegate.releaseProjectStateAdoption) {
        await applicationDelegate.releaseProjectStateAdoption(reservationId);
      }
    } catch (releaseError) {
      failure = new AggregateError(
        [error, releaseError],
        "Unable to load project state and release its reservation",
        { cause: error },
      );
    }
    throw failure;
  }
}

module.exports = { saveProjectSession, loadProjectSession };
