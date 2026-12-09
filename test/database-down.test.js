import { test } from "node:test";
import assert from "node:assert/strict";
import { startFakeClaude, startCuss, client } from "./helpers.js";

test("the site stays up when the database rejects the login", async () => {
  const claude = await startFakeClaude(() => [{ type: "text", text: "Hi." }]);
  // Nothing listens on port 1, so the connection fails right away.
  const cuss = await startCuss({
    DATABASE_URL: "postgres://wrong:wrong@127.0.0.1:1/cuss",
    ANTHROPIC_BASE_URL: claude.url,
  });
  try {
    const res = await fetch(`${cuss.url}/auth/info`);
    assert.equal(res.status, 200);
    const c = client(cuss.url);
    await c.loginDemo("Offline Database Student");
    const saved = await c.json("/api/memory", { method: "POST", json: { text: "Still works without the database." } });
    assert.ok(saved);
  } finally {
    await cuss.stop?.();
    claude.close();
  }
});

test("DATABASE_URL is cleaned of psql, .env and quote wrappers", async () => {
  const { cleanDatabaseUrl, describeDatabaseUrl } = await import("../lib/db.js");
  const url = "postgresql://neondb_owner:npg_abc123@ep-x-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require";
  for (const raw of [url, ` ${url}\n`, `'${url}'`, `psql '${url}'`, `DATABASE_URL='${url}'`, `DATABASE_URL="${url}"`]) {
    assert.equal(cleanDatabaseUrl(raw), url);
  }
  const hint = describeDatabaseUrl("npg_abc123");
  assert.match(hint, /doesn't start with postgresql/);
  assert.doesNotMatch(hint, /npg_abc123/);
});
