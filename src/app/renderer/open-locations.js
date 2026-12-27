const classifyPaths = require("../../project/directories/classify-paths");
// Caps how many files one bulk open — a drop of many files, or a command
// line naming them — will add, at `core.maxTextEditors`. The files past the
// cap are never opened, rather than opened and closed again, which would cost
// strictly more than opening them and stopping.
//
// The cap counts the whole workspace rather than the pane the files land in.
// Splitting the same editors across panes was measured to leave the costs
// that actually hurt almost untouched — with 200 editors open, opening one
// more file took 535ms in a single pane against 485ms across four, and the
// heap 242MB against 228MB — because buffers, repository subscriptions and
// long titles all belong to the workspace. Only the tab bar's own work is
// per pane.
//
// Two things are never capped. A single file, because a deliberate open must
// land. And a file the command line is waiting on: `--wait` resolves when the
// item is destroyed, so a file that never opens would leave the caller
// waiting forever.
function limitFileLocationsToOpen(environment, fileLocations) {
  const maxTextEditors = environment.config?.get("core.maxTextEditors") ?? 0;
  if (!maxTextEditors || fileLocations.length <= 1 || !environment.workspace) return fileLocations;

  const waited = fileLocations.filter((location) => location.hasWaitSession);
  const cappable = fileLocations.filter((location) => !location.hasWaitSession);

  const alreadyOpen = environment.workspace.getTextEditors().length;
  const room = Math.max(0, maxTextEditors - alreadyOpen - waited.length);
  if (cappable.length <= room) return fileLocations;

  const opening = waited.concat(cappable.slice(0, room));
  const skippedLocations = cappable.slice(room);
  const skipped = skippedLocations.length;
  const files = skipped === 1 ? "file" : "files";
  environment.notifications.addWarning(
    opening.length > 0
      ? `Opened ${opening.length} of ${fileLocations.length} files`
      : `Opened none of ${fileLocations.length} files`,
    {
      description:
        `${skipped} ${files} ${skipped === 1 ? "was" : "were"} left unopened: the limit of ` +
        `${maxTextEditors} open editors set by \`core.maxTextEditors\` was reached. Raise that ` +
        `setting, or set it to 0 for no limit.`,
      dismissable: true,
      buttons: [
        {
          text: skipped === 1 ? "Open it anyway" : `Open the other ${skipped} anyway`,
          onDidClick: () => openFileLocations(environment, skippedLocations, { bypassLimit: true }),
        },
      ],
    },
  );
  return opening;
}

// Opens each location, activating only the last: activating every one costs a
// full fan-out per file, and a pane keeps every view it has ever shown
// mounted, so a bulk open would otherwise leave the window carrying an editor
// component for each.
function openFileLocations(environment, fileLocations, { bypassLimit = false } = {}) {
  const lastIndex = fileLocations.length - 1;
  return Promise.all(
    fileLocations.map(({ pathToOpen, initialLine, initialColumn, opener, uriFragment }, index) => {
      const activate = index === lastIndex;
      return (
        environment.workspace &&
        environment.workspace.open(pathToOpen, {
          initialLine,
          initialColumn,
          ...(opener == null ? {} : { opener }),
          ...(uriFragment == null ? {} : { uriFragment }),
          activateItem: activate,
          activatePane: activate,
          bypassTextEditorLimit: bypassLimit,
        })
      );
    }),
  );
}

async function openLocations(environment, locations) {
  const needsProjectPaths = environment.project && environment.project.getPaths().length === 0;
  const foldersToAddToProject = new Set();
  const fileLocationsToOpen = [];
  const missingFolders = [];

  // Classification precedes the editor limit because directories, wait
  // sessions and custom openers must all retain their original semantics.
  const pending = locations.slice();
  const kinds = await classifyPaths(pending.map((location) => location.pathToOpen));
  for (const [index, location] of pending.entries()) {
    const kind = kinds[index];
    const { pathToOpen } = location;
    if (!pathToOpen) {
      // Untitled buffer
      fileLocationsToOpen.push(location);
      continue;
    }

    if (kind !== null) {
      // Path exists
      if (kind === "directory") {
        if (location.opener != null && location.opener !== "project-folder") {
          // An explicitly selected directory viewer owns the path.
          fileLocationsToOpen.push(location);
        } else {
          // Directory: add as a project folder
          foldersToAddToProject.add(
            environment.project.getDirectoryForProjectPath(pathToOpen).getPath(),
          );
        }
      } else if (kind === "file") {
        if (location.isDirectory) {
          // File: no longer a directory
          missingFolders.push(location);
        } else {
          // File: add as a file location
          fileLocationsToOpen.push(location);
        }
      }
    } else {
      // Path does not exist
      // Attempt to interpret as a URI from a non-default directory provider
      const directory = environment.project.getProvidedDirectoryForProjectPath(pathToOpen);
      if (directory) {
        // Found: add as a project folder
        foldersToAddToProject.add(directory.getPath());
      } else if (location.isDirectory) {
        // Not found and must be a directory: add to missing list and use to derive state key
        missingFolders.push(location);
      } else {
        // Not found: open as a new file
        fileLocationsToOpen.push(location);
      }
    }

    if (location.hasWaitSession) environment.pathsWithWaitSessions.add(pathToOpen);
  }

  let restoredState = false;
  if (foldersToAddToProject.size > 0 || missingFolders.length > 0) {
    // Include missing folders in the state key so that sessions restored with no-longer-present project root folders
    // don't lose data.
    const foldersForStateKey = Array.from(foldersToAddToProject).concat(
      missingFolders.map((location) => location.pathToOpen),
    );
    const projectPaths = Array.from(foldersForStateKey);
    const loaded = await environment.loadProjectState(projectPaths);
    try {
      // only restore state if this is the first path added to the project
      if (loaded.state && needsProjectPaths) {
        const files = fileLocationsToOpen.map((location) => location.pathToOpen);
        await environment.attemptRestoreProjectStateForPaths(
          loaded.state,
          Array.from(foldersToAddToProject),
          files,
        );
        restoredState = true;
      } else {
        environment.project.addPaths(foldersToAddToProject);
      }
    } finally {
      await environment.releaseUnusedProjectStateReservation(loaded.reservationId, projectPaths);
    }
  }

  if (!restoredState) {
    // These have already been decided against the limit, so opening them must
    // not be refused a second time by the check inside `Workspace.open`.
    await openFileLocations(
      environment,
      limitFileLocationsToOpen(environment, fileLocationsToOpen),
      {
        bypassLimit: true,
      },
    );
  }

  if (missingFolders.length > 0) {
    let message = "Unable to open project folder";
    if (missingFolders.length > 1) {
      message += "s";
    }

    let notification;

    let removeMissingPaths = async () => {
      environment.applicationDelegate.setProjectRoots(environment.project.getPaths());

      if (notification) {
        notification.dismiss();
      }
    };

    let skipRemove = () => {
      if (notification) {
        notification.dismiss();
      }
    };

    notification = environment.notifications.addWarning(message, {
      detail: missingFolders.map((location) => `Path: ${location.pathToOpen}`).join("\n"),
      description:
        missingFolders.length === 1
          ? "The directory does not exist."
          : "The directories do not exist.",
      dismissable: true,
      buttons: [
        { text: "Remove all", onDidClick: removeMissingPaths },
        { text: "Skip for now", onDidClick: skipRemove },
      ],
    });
  }

  void environment.applicationDelegate.invokeWindow("locationsOpened");
}

module.exports = openLocations;
