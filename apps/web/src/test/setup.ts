import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { configureNotifyScheduler } from "@/query-client/notify-scheduler";
import { installJSDOMLayoutStubs } from "./jsdom-layout";
import { installJSDOMLocalStorage } from "./jsdom-local-storage";

const testGlobal = globalThis as typeof globalThis & {
  jsdom: { window: Window };
};

// Vitest skips globals already present on Node, including Node 26's undefined
// localStorage accessor. Restore the actual storage object from its JSDOM window.
installJSDOMLocalStorage(testGlobal.jsdom.window);

installJSDOMLayoutStubs(
  globalThis as unknown as Parameters<typeof installJSDOMLayoutStubs>[0],
);

// jsdom 31 rewrote Blob internals and no longer exposes the `_buffer` property
// that vitest's jsdom-compat `URL.createObjectURL` shim reads, so the shim throws
// for every jsdom File/Blob. Browsers always implement these APIs; replace the
// broken shim with a faithful stub so staged-attachment previews behave like
// they do in a real browser.
let objectUrlSequence = 0;
URL.createObjectURL = () => `blob:jsdom-test-${objectUrlSequence++}`;
URL.revokeObjectURL = () => {};

// Same notification ordering as production (see query-client/notify-scheduler).
configureNotifyScheduler();

// Testing Library registers its automatic cleanup only when test globals are
// enabled, and this suite runs without them. Unmount every rendered tree after
// each test, so no React work is still scheduled when the JSDOM environment is
// torn down ("window is not defined" from the scheduler, reported as an
// unhandled error that fails the run even though every test passed).
afterEach(() => {
  cleanup();
});
