import { expect, mock, onTestFinished, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createMockFetch, jsonResponse } from "../../core/test/helpers.ts";
import { createChatGPTHandler } from "../../server/src/index.ts";
import { useLoginWithChatGPT, type UseLoginWithChatGPTOptions, type UseLoginWithChatGPTResult } from "../src/index.ts";

async function mount(options: UseLoginWithChatGPTOptions) {
  const browser = new Window();
  Object.assign(globalThis, { window: browser, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div");
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(() => root.unmount());
    browser.close();
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  });

  let current: UseLoginWithChatGPTResult;
  let login = Promise.resolve();
  function CustomButton() {
    current = useLoginWithChatGPT({ openPopup: false, autoCopyCode: false, ...options });
    return createElement("button", { onClick: () => { login = current.login(); } }, current.userCode);
  }
  await act(() => root.render(createElement(CustomButton)));
  const button = container.querySelector("button");
  if (!button) throw new Error("Button did not mount");
  return {
    get current() { return current; },
    button,
    click() {
      button.click();
      return login;
    },
  };
}

test("overlapping logins poll the device code shown by the hook", async () => {
  const polled = Promise.withResolvers<unknown>();
  let devices = 0;
  const server = createChatGPTHandler({
    secret: "test-secret",
    fetch: createMockFetch((url, init) => {
      if (url.endsWith("/deviceauth/usercode")) {
        const id = String(++devices);
        return jsonResponse({ device_auth_id: id, user_code: "code-" + id, interval: "1" });
      }
      if (url.endsWith("/deviceauth/token")) {
        polled.resolve(JSON.parse(String(init?.body)));
        return new Response(null, { status: 403 });
      }
      throw new Error("Unexpected provider request");
    }),
  });

  // A browser applies Set-Cookie on arrival even if React ignores the response.
  const firstReady = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  let cookie = "";
  let logins = 0;
  const fetch = createMockFetch(async (url, init) => {
    const first = url.endsWith("/login") && ++logins === 1;
    const response = await server.handler(new Request("https://app.test" + url, {
      ...init, headers: { cookie },
    }));
    if (first) {
      firstReady.resolve();
      await releaseFirst.promise;
    }
    const issued = response.headers.get("set-cookie");
    if (issued) cookie = issued.split(";")[0] ?? "";
    return response;
  });

  const auth = await mount({ fetch, pollIntervalMs: 1 });
  await act(async () => {
    const older = auth.click();
    await firstReady.promise;
    const newer = auth.click();
    // If both requests escaped without a cookie, deliver the newer one first.
    if (logins === 2) await newer;
    releaseFirst.resolve();
    await Promise.all([older, newer]);
  });
  expect(auth.current.status).toBe("pending");
  expect(await polled.promise).toMatchObject({ user_code: auth.button.textContent });
  expect(devices).toBe(1);
});

const pending = () => jsonResponse({ status: "pending", userCode: "ABCD", verificationUrl: "https://example.test" });

test("a new login waits for an outstanding logout to clear its cookie", async () => {
  const order: string[] = [];
  const logout = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const auth = await mount({
    fetch: createMockFetch(async (url) => {
      if (url.endsWith("/logout")) {
        started.resolve();
        await logout.promise;
        order.push("logout finished");
      }
      if (url.endsWith("/login")) {
        order.push("login started");
        return pending();
      }
      return jsonResponse({ status: "unauthenticated" });
    }),
  });
  await act(async () => {
    const leaving = auth.current.logout();
    await started.promise;
    const retry = auth.click();
    logout.resolve();
    await Promise.all([leaving, retry]);
  });
  expect(order).toEqual(["logout finished", "login started"]);
  expect(auth.current.status).toBe("pending");
});

test("late session hydration cannot replace a pending login", async () => {
  const session = Promise.withResolvers<Response>();
  const auth = await mount({
    fetch: createMockFetch((url) => url.endsWith("/session") ? session.promise : pending()),
  });
  await act(() => auth.click());
  await act(async () => session.resolve(jsonResponse({ status: "authenticated" })));
  expect(auth.current.status).toBe("pending");
});

test("a superseded login failure neither reports an error nor blocks a retry", async () => {
  const first = Promise.withResolvers<Response>();
  const onError = mock();
  let logins = 0;
  const auth = await mount({
    onError,
    fetch: createMockFetch((url) => {
      if (url.endsWith("/session")) return jsonResponse({ status: "unauthenticated" });
      return ++logins === 1 ? first.promise : pending();
    }),
  });
  await act(async () => {
    const older = auth.click();
    const newer = auth.click();
    first.reject(new Error("stale"));
    await Promise.all([older, newer]);
  });
  expect(auth.current.status).toBe("pending");
  expect(onError).not.toHaveBeenCalled();
});

for (const autoCopyCode of [true, false]) {
  test(`late ${autoCopyCode ? "automatic" : "manual"} clipboard completion cannot undo logout`, async () => {
    const started = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText() { started.resolve(); return written.promise; } },
    });
    onTestFinished(() => { Reflect.deleteProperty(navigator, "clipboard"); });

    const auth = await mount({
      autoCopyCode,
      fetch: createMockFetch((url) => url.endsWith("/login") ? pending() : jsonResponse({ status: "unauthenticated" })),
    });
    if (!autoCopyCode) await act(() => auth.click());
    await act(async () => {
      const copying = autoCopyCode ? auth.click() : auth.current.copyCode();
      await started.promise;
      await auth.current.logout();
      written.resolve();
      await copying;
    });
    expect(auth.current.status).toBe("unauthenticated");
    expect(auth.current.copied).toBe(false);
  });
}
