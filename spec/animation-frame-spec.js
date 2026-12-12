const { AnimationFrame, CompositeDisposable } = require("lumine");

describe("AnimationFrame", () => {
  // Keep cancelled callbacks callable to simulate work already copied by
  // the browser. Different requests may share the same numeric frame ID.
  function fakeWindow() {
    const callbacks = [];
    return {
      callbacks,
      requestAnimationFrame(fn) {
        this.callbacks.push(fn);
        return 0;
      },
      cancelAnimationFrame: jasmine.createSpy("cancelAnimationFrame"),
    };
  }

  it("uses one native request per window and runs only the latest callback", () => {
    const frame = new AnimationFrame();
    const owner = fakeWindow();
    const delivered = [];
    for (let i = 0; i < 500; i++) frame.schedule(owner, (time) => delivered.push([i, time]));
    expect(frame.pending).toBeTrue();
    expect(owner.callbacks).toHaveSize(1);
    owner.callbacks[0](123);
    expect(delivered).toEqual([[499, 123]]);
    expect(frame.pending).toBeFalse();
    expect(owner.cancelAnimationFrame).not.toHaveBeenCalled();
  });

  it("cancels against the original owner when moving away and back", () => {
    const a = fakeWindow();
    const b = fakeWindow();
    const frame = new AnimationFrame();
    const old = jasmine.createSpy("retired");
    const fresh = jasmine.createSpy("current");
    const cancelA = a.cancelAnimationFrame;
    frame.schedule(a, old);
    a.cancelAnimationFrame = jasmine.createSpy("new cancel");
    frame.schedule(b, old);
    frame.schedule(a, fresh);
    expect(cancelA).toHaveBeenCalledOnceWith(0);
    expect(b.cancelAnimationFrame).toHaveBeenCalledOnceWith(0);
    a.callbacks[0]();
    b.callbacks[0]();
    expect(frame.pending).toBeTrue();
    expect(old).not.toHaveBeenCalled();
    expect(fresh).not.toHaveBeenCalled();
    a.callbacks[1](2);
    expect(fresh).toHaveBeenCalledOnceWith(2);
  });

  it("can request another frame from the callback even if that callback fails", () => {
    const owner = fakeWindow();
    const frame = new AnimationFrame();
    const next = jasmine.createSpy("next");
    frame.schedule(owner, () => {
      expect(frame.pending).toBeFalse();
      frame.schedule(owner, next);
      throw new Error("paint failed");
    });
    expect(() => owner.callbacks[0]()).toThrowError("paint failed");
    expect(frame.pending).toBeTrue();
    owner.callbacks[1](42);
    expect(next).toHaveBeenCalledOnceWith(42);
  });

  it("releases a failed native request and can retry", () => {
    const owner = fakeWindow();
    const frame = new AnimationFrame();
    const callback = jasmine.createSpy("callback");
    const native = spyOn(owner, "requestAnimationFrame").and.throwError("closed");
    expect(() => frame.schedule(owner, callback)).toThrowError("closed");
    expect(frame.pending).toBeFalse();
    native.and.callThrough();
    frame.schedule(owner, callback);
    owner.callbacks[0](5);
    expect(callback).toHaveBeenCalledOnceWith(5);
  });

  it("allows reuse after cancellation but not after disposal", () => {
    const owner = fakeWindow();
    const frame = new AnimationFrame();
    const callback = jasmine.createSpy("callback");
    const subscriptions = new CompositeDisposable(frame);
    frame.schedule(owner, callback);
    frame.schedule(null, callback);
    frame.cancel();
    frame.schedule(owner, callback);
    subscriptions.dispose();
    frame.dispose();
    frame.schedule(owner, callback);
    expect(owner.callbacks).toHaveSize(2);
    expect(owner.cancelAnimationFrame).toHaveBeenCalledTimes(2);
    for (const fn of owner.callbacks) fn(27);
    expect(frame.pending).toBeFalse();
    expect(callback).not.toHaveBeenCalled();
  });
});
