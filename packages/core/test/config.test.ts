import { expect, test } from "bun:test";
import {
  createChatGPTRealtimeCall,
  exchangeAuthorizationCode,
  exchangeChatGPTRealtimeWebSession,
  pollDeviceCode,
  refreshTokens,
  requestDeviceCode,
  resolveConfig,
} from "../src/index.ts";
import { createNativeLikeFetch, jsonResponse, makeAccessToken } from "./helpers.ts";

test("a native fetch passed in the config works for every direct request", async () => {
  const fetch = createNativeLikeFetch((url) => {
    if (url.endsWith("/usercode")) return jsonResponse({ device_auth_id: "dev_1", user_code: "ABCD-1234", interval: "5" });
    if (url.endsWith("/deviceauth/token")) return new Response("", { status: 403 });
    if (url.endsWith("/oauth/token")) return jsonResponse({ access_token: makeAccessToken(3600), refresh_token: "rt" });
    if (url.includes("/realtime/")) return new Response("v=0\r\no=- answer");
    return new Response("", { status: 403 });
  });
  const config = resolveConfig({ fetch });

  expect((await requestDeviceCode(config)).userCode).toBe("ABCD-1234");
  expect(await pollDeviceCode(config, { deviceAuthId: "dev_1", userCode: "ABCD-1234" })).toEqual({ status: "pending" });
  const code = { code: "c", codeVerifier: "v", redirectUri: "https://app.test/callback" };
  expect((await exchangeAuthorizationCode(config, code)).refreshToken).toBe("rt");
  expect((await refreshTokens(config, "rt")).refreshToken).toBe("rt");
  const getAuth = () => ({ accessToken: "at", accountId: "acct_1" });
  expect(await createChatGPTRealtimeCall({ config, getAuth, sdp: "v=0\r\no=- offer" })).toStartWith("v=0");
  await expect(exchangeChatGPTRealtimeWebSession({ config, sessionToken: "s" })).rejects.toMatchObject({
    code: "realtime_web_edge_rejected",
  });
  expect(fetch.calls).toHaveLength(6);
});
