const { appendLifecycleError, throwLifecycleErrors } = require("./lifecycle-errors");

function completeCleanup(actions, message, initialFailures = []) {
  const failures = [];
  const collectError = (error) => appendLifecycleError(failures, error);
  for (const error of initialFailures) collectError(error);
  for (const action of actions) {
    try {
      action(collectError);
    } catch (error) {
      collectError(error);
    }
  }
  throwLifecycleErrors(failures, message);
}

module.exports = completeCleanup;
