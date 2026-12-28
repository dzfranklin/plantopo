import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";

import { db } from "../db.js";
import { env } from "../env.js";
import { TEST_SESSION, TEST_USER } from "../test/setup-db.js";
import { auth } from "./auth.js";
import { account, session, user } from "./auth.schema.js";
import { exchangeNativeSessionInitToken } from "./auth.service.js";

const GITHUB_EMAIL = "github-user@example.com";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("signs up with a social provider", async () => {
  const res = await signInWithGithub("/map");
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("/map");

  const current = await auth.api.getSession({
    headers: new Headers({ cookie: cookiesFrom(res) }),
  });
  expect(current?.user).toMatchObject({
    email: GITHUB_EMAIL,
    tileKey: expect.stringMatching(/^[0-9a-f]{32}$/),
    eduAccess: false,
  });
});

it("signs in to the same user the second time", async () => {
  await signInWithGithub("/map");
  await signInWithGithub("/map");
  const users = await db
    .select()
    .from(user)
    .where(eq(user.email, GITHUB_EMAIL));
  expect(users).toHaveLength(1);
});

it("redirects to the native app with an init token for the new session", async () => {
  const res = await signInWithGithub("plantopo://oauth-callback");
  expect(res.status).toBe(302);

  const location = new URL(res.headers.get("location")!);
  expect(location.href).toMatch(/^plantopo:\/\/oauth-callback/);

  const token = await exchangeNativeSessionInitToken(
    location.searchParams.get("token")!,
  );
  const current = await auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}` }),
  });
  expect(current?.user.email).toBe(GITHUB_EMAIL);
});

it("gets the session for a bearer token", async () => {
  const current = await auth.api.getSession({ headers: bearerHeaders() });
  expect(current?.user.id).toBe(TEST_USER.id);
});

it("returns no session for an unknown bearer token", async () => {
  const current = await auth.api.getSession({
    headers: new Headers({ authorization: "Bearer unknown" }),
  });
  expect(current).toBeNull();
});

it("updates user prefs", async () => {
  const prefs = { distanceUnit: "mi" };
  const res = await authRequest("/update-user", {
    method: "POST",
    headers: bearerHeaders(),
    body: { prefs },
  });
  expect(res.status).toBe(200);

  const current = await auth.api.getSession({ headers: bearerHeaders() });
  expect(current?.user.prefs).toEqual(prefs);
});

it("does not allow users to grant themselves edu access", async () => {
  const res = await authRequest("/update-user", {
    method: "POST",
    headers: bearerHeaders(),
    body: { eduAccess: true },
  });
  expect(res.status).toBe(400);
  const [row] = await db.select().from(user).where(eq(user.id, TEST_USER.id));
  expect(row!.eduAccess).toBe(false);
});

it("unlinks an account by its listed id", async () => {
  // Unlinking requires a recently created session
  await db
    .update(session)
    .set({ createdAt: new Date() })
    .where(eq(session.id, TEST_SESSION.session.id));
  await db.insert(account).values(
    ["github", "google"].map(providerId => ({
      id: `row-${providerId}`,
      accountId: `external-${providerId}`,
      providerId,
      userId: TEST_USER.id,
      updatedAt: new Date(),
    })),
  );

  const accounts = await auth.api.listUserAccounts({
    headers: bearerHeaders(),
  });
  const github = accounts.find(a => a.providerId === "github")!;

  const res = await authRequest("/unlink-account", {
    method: "POST",
    headers: bearerHeaders(),
    body: { accountId: github.id },
  });
  expect(res.status).toBe(200);

  const remaining = await db
    .select({ providerId: account.providerId })
    .from(account)
    .where(eq(account.userId, TEST_USER.id));
  expect(remaining).toEqual([{ providerId: "google" }]);
});

/** Runs the OAuth flow with a fake GitHub, returning the callback response */
async function signInWithGithub(callbackURL: string): Promise<Response> {
  vi.stubGlobal("fetch", fakeGithubFetch);

  const start = await authRequest("/sign-in/social", {
    method: "POST",
    body: { provider: "github", callbackURL },
  });
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state")!;

  return authRequest(
    `/callback/github?code=fake-code&state=${encodeURIComponent(state)}`,
    { headers: { cookie: cookiesFrom(start) } },
  );
}

async function fakeGithubFetch(input: string | URL | Request) {
  const url = input instanceof Request ? input.url : input.toString();
  switch (url) {
    case "https://github.com/login/oauth/access_token":
      return Response.json({
        access_token: "fake-access-token",
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    case "https://api.github.com/user":
      return Response.json({
        id: 123,
        login: "github-user",
        name: "GitHub User",
        email: GITHUB_EMAIL,
        avatar_url: "https://example.com/avatar.png",
      });
    case "https://api.github.com/user/emails":
      return Response.json([
        { email: GITHUB_EMAIL, primary: true, verified: true },
      ]);
    default:
      throw new Error(`Unexpected fetch: ${url}`);
  }
}

function authRequest(
  path: string,
  {
    method = "GET",
    headers,
    body,
  }: {
    method?: string;
    headers?: Headers | Record<string, string>;
    body?: unknown;
  } = {},
): Promise<Response> {
  const allHeaders = new Headers(headers);
  allHeaders.set("origin", env.APP_URL);
  if (body) allHeaders.set("content-type", "application/json");
  return auth.handler(
    new Request(`${env.APP_URL}/api/v1/auth${path}`, {
      method,
      headers: allHeaders,
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
}

function bearerHeaders(): Headers {
  return new Headers({
    authorization: `Bearer ${TEST_SESSION.session.token}`,
  });
}

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map(c => c.split(";")[0])
    .join("; ");
}
