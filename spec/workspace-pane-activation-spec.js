describe("Workspace pane activation captures", () => {
  let workspace, pane, source;

  beforeEach(() => {
    workspace = lumine.workspace;
    pane = workspace.getCenter().getActivePane();
    source = workspace.buildTextEditor();
    pane.activateItem(source);
  });

  it("allows an expected result and expires after selecting a different tab", () => {
    const expected = workspace.buildTextEditor();
    const unrelated = workspace.buildTextEditor();
    const activation = workspace.capturePaneActivation(pane, {
      acceptsItem: (item) => item === expected,
    });
    try {
      expect(activation.isCurrent()).toBeTrue();
      pane.activateItem(expected);
      expect(activation.isCurrent()).toBeTrue();
      pane.activateItem(unrelated);
      pane.activateItem(source);
      expect(activation.isCurrent()).toBeFalse();
    } finally {
      activation.dispose();
    }
  });

  it("expires after a pane switch even if the source is selected again", () => {
    const sibling = pane.splitRight({ activate: false });
    const activation = workspace.capturePaneActivation(pane);
    try {
      expect(activation.isCurrent()).toBeTrue();
      sibling.activate();
      pane.activate();
      expect(activation.isCurrent()).toBeFalse();
    } finally {
      activation.dispose();
    }
  });

  it("detects a change in the focused window and expires on disposal", () => {
    const initialWindow = pane.getContainer().getWindow();
    const focus = spyOn(workspace, "getFocusedWindow").and.returnValue(initialWindow);
    const activation = workspace.capturePaneActivation(pane);
    try {
      expect(activation.isCurrent()).toBeTrue();
      focus.and.returnValue(null);
      expect(activation.isCurrent()).toBeFalse();
      focus.and.returnValue(initialWindow);
    } finally {
      activation.dispose();
    }
    expect(activation.isCurrent()).toBeFalse();
  });
});
