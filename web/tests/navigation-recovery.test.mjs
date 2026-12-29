import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function mountHook(name, args, { location, navigation, ...environment }) {
  const window = Object.assign(new EventTarget(), { location, navigation, setTimeout, clearTimeout }, environment);
  const document = new EventTarget();
  let cleanup;
  const react = {
    useEffect(effect) { cleanup = effect(); },
    useRef(current) { return { current }; },
  };
  const source = readFileSync(new URL(`../app/hooks/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    window, location, history: {}, document, URL, exports, ...environment,
    require: module => module === "react" ? react : { workspaceNavigationEvent: "workspace" },
  });
  const action = exports[name](...args);
  return { window, document, action, cleanup };
}

test("portfolio history keeps anchors by entry, restores keyboard focus and respects open editors", () => {
  const location = new URL("https://app.test/?view=watchlist");
  const navigation = { currentEntry: { key: "first" } };
  let frame;
  const { window, document, action, cleanup } = mountHook("usePortfolioTabHistory", [true, "watchlist", next => {
    location.searchParams.set("view", next);
    navigation.currentEntry = { key: "second" };
  }], {
    location, navigation, scrollY: 2200, innerHeight: 800,
    scrollTo({ top }) { this.scrollY = top; },
    requestAnimationFrame(fn) { frame = fn; return 1; },
    cancelAnimationFrame() { frame = undefined; },
  });
  let focused;
  let dialog = false;
  let rowY = 2500;
  document.querySelectorAll = () => location.search.includes("watchlist") ? [{
    dataset: { portfolioKey: "600031" },
    getBoundingClientRect: () => ({ top: rowY - window.scrollY, bottom: rowY + 160 - window.scrollY }),
  }] : [];
  document.getElementById = id => ({ getAttribute: () => "true", closest: () => null, focus() { focused = id; } });
  document.querySelector = () => dialog;
  const pop = (key, view) => {
    navigation.currentEntry = { key };
    location.searchParams.set("view", view);
    window.dispatchEvent(new Event("popstate"));
    frame();
    frame();
  };
  action("earnings");
  window.scrollY = 125;
  rowY += 210;
  pop("first", "watchlist");
  assert.equal(window.scrollY, 2410);
  assert.equal(focused, "portfolio-tab-watchlist");
  pop("second", "earnings");
  assert.equal(window.scrollY, 125);
  assert.equal(focused, "portfolio-tab-earnings");
  dialog = true;
  pop("first", "watchlist");
  assert.equal(window.scrollY, 125);
  assert.equal(focused, "portfolio-tab-earnings");
  cleanup();
  assert.equal(frame, undefined);
});

test("unsaved edits guard cross-route history and reload only, and release listeners on save", () => {
  for (const supported of [true, false]) {
    const location = new URL("https://app.test/account");
    const navigation = supported ? new EventTarget() : undefined;
    let prompts = 0;
    let restored;
    const { window, cleanup } = mountHook("useUnsavedChanges", [true, "确认离开？"], {
      location, navigation, confirm: () => { prompts++; return false; },
      history: { pushState(state, title, href) { restored = href; } },
    });
    const navigate = url => navigation.dispatchEvent(Object.assign(new Event("navigate", { cancelable: true }), {
      navigationType: "traverse", destination: { sameDocument: true, url },
    }));
    if (supported) {
      assert.equal(navigate("https://app.test/account#data"), true);
      assert.equal(navigate("https://app.test/"), false);
    } else {
      location.pathname = "/";
      window.dispatchEvent(new Event("popstate"));
      assert.equal(restored, "https://app.test/account");
    }
    assert.equal(prompts, 1);
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      // Node's Event has a readonly returnValue, unlike BeforeUnloadEvent.
      Object.defineProperty(event, "returnValue", { writable: true, value: false });
      return window.dispatchEvent(event);
    };
    assert.equal(unload(), false);
    cleanup();
    assert.equal(unload(), true);
    if (supported) assert.equal(navigate("https://app.test/"), true);
    assert.equal(prompts, 1);
  }
});
