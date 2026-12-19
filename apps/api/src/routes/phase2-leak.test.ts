import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DEV_LOGIN ??= "1";
  process.env.SESSION_SECRET ??= "test-secret";
  process.env.NODE_ENV ??= "test";
});

const hasDb = Boolean(process.env.DATABASE_URL);
const dbDescribe = hasDb ? describe : describe.skip;

import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { closePool, query, queryOne } from "../db.js";
import { compactThread } from "../chat/compaction.js";

interface Session {
  cookie: string;
  userId: string;
}

/** Unique per run so reruns against a shared database never collide. */
const RUN = Date.now().toString(36);
const NAMES = {
  alice: `LeakAlice${RUN}`,
  bob: `LeakBob${RUN}`,
  carol: `LeakCarol${RUN}`,
  owner: `LeakOwner${RUN}`,
};

dbDescribe("Phase 2 cross-user leak + gating (T2.6)", () => {
  let app: FastifyInstance;
  const created: Session[] = [];
  let alice: Session;
  let bob: Session;
  let carol: Session;
  let owner: Session;
  let aliceThreadId: string;

  const login = async (name: string, role: "operator" | "admin"): Promise<Session> => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { name, role },
    });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === "ai_session");
    expect(cookie).toBeTruthy();
    const cookieHeader = `ai_session=${cookie!.value}`;
    // dev-login sets the cookie on the reply; the identity comes back on the
    // next authenticated request, same as the console does it.
    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieHeader },
    });
    expect(me.statusCode).toBe(200);
    const user = me.json() as { user: { userId: string } };
    const session = { cookie: cookieHeader, userId: user.user.userId };
    created.push(session);
    return session;
  };

  beforeAll(async () => {
    app = await buildApp();
    alice = await login(NAMES.alice, "operator");
    bob = await login(NAMES.bob, "operator");
    carol = await login(NAMES.carol, "admin");
    owner = await login(NAMES.owner, "operator");
    // Owner flag is not part of dev-login; grant it directly like the seed does.
    await query("UPDATE users SET is_owner = TRUE WHERE id = $1", [owner.userId]);

    const threads = await app.inject({
      method: "GET",
      url: "/api/threads",
      headers: { cookie: alice.cookie },
    });
    aliceThreadId = (threads.json() as { personal_thread_id: string }).personal_thread_id;
    // A message Alice expects nobody else can find.
    await query(
      `INSERT INTO messages (thread_id, role, content) VALUES ($1, 'user', $2)`,
      [aliceThreadId, "zebra confidential merger plan for alice"],
    );
  });

  afterAll(async () => {
    const ids = created.map((s) => s.userId);
    if (ids.length) {
      await query("DELETE FROM audit_log WHERE actor_id = ANY($1::uuid[])", [ids]);
      await query(
        `DELETE FROM platform_knowledge WHERE source = 'test' AND title LIKE 'LeakKnowledge%'`,
      );
      await query("DELETE FROM users WHERE id = ANY($1::uuid[])", [ids]);
    }
    await app.close();
    await closePool();
  });

  it("memory notes never cross users (recall + isolation)", async () => {
    const add = await app.inject({
      method: "POST",
      url: "/api/memory",
      headers: { cookie: alice.cookie },
      payload: { kind: "fact", content: "alice private memory token" },
    });
    expect(add.statusCode).toBe(200);
    const aliceMemoryId = (add.json() as { memory: { id: string } }).memory.id;

    // Alice sees hers + the privacy notice (T2.5).
    const mine = await app.inject({
      method: "GET",
      url: "/api/memory",
      headers: { cookie: alice.cookie },
    });
    const body = mine.json() as { memory: Array<{ id: string; content: string }>; privacy_notice: string };
    expect(body.memory.some((m) => m.id === aliceMemoryId)).toBe(true);
    expect(body.privacy_notice).toMatch(/owner/i);

    // Bob's list does not contain it.
    const bobs = await app.inject({
      method: "GET",
      url: "/api/memory",
      headers: { cookie: bob.cookie },
    });
    const bobBody = bobs.json() as { memory: Array<{ content: string }> };
    expect(bobBody.memory.some((m) => m.content.includes("alice private"))).toBe(false);

    // Bob cannot edit or forget Alice's note.
    const edit = await app.inject({
      method: "PATCH",
      url: `/api/memory/${aliceMemoryId}`,
      headers: { cookie: bob.cookie },
      payload: { content: "hijacked" },
    });
    expect(edit.statusCode).toBe(404);
    const forget = await app.inject({
      method: "POST",
      url: `/api/memory/${aliceMemoryId}/forget`,
      headers: { cookie: bob.cookie },
      payload: {},
    });
    expect(forget.statusCode).toBe(404);

    // Forget works for the owner of the note and drops it from recall.
    await app.inject({
      method: "POST",
      url: `/api/memory/${aliceMemoryId}/forget`,
      headers: { cookie: alice.cookie },
      payload: {},
    });
    const { userMemoryContext } = await import("../chat/context.js");
    expect(await userMemoryContext(alice.userId)).not.toContain("alice private memory token");
  });

  it("personal threads are invisible to other users, in list and search", async () => {
    const bobsThreads = await app.inject({
      method: "GET",
      url: "/api/threads",
      headers: { cookie: bob.cookie },
    });
    const list = bobsThreads.json() as { threads: Array<{ id: string }> };
    expect(list.threads.some((t) => t.id === aliceThreadId)).toBe(false);

    const direct = await app.inject({
      method: "GET",
      url: `/api/threads/${aliceThreadId}`,
      headers: { cookie: bob.cookie },
    });
    expect(direct.statusCode).toBe(403);

    const search = await app.inject({
      method: "GET",
      url: "/api/search?q=zebra+confidential",
      headers: { cookie: bob.cookie },
    });
    const hits = search.json() as { results: Array<{ thread_id: string }> };
    expect(hits.results.every((h) => h.thread_id !== aliceThreadId)).toBe(true);

    // Alice does find it (T2.1 recall).
    const hers = await app.inject({
      method: "GET",
      url: "/api/search?q=zebra+confidential",
      headers: { cookie: alice.cookie },
    });
    const herHits = hers.json() as { results: Array<{ thread_id: string }> };
    expect(herHits.results.some((h) => h.thread_id === aliceThreadId)).toBe(true);

    const msgs = await app.inject({
      method: "GET",
      url: `/api/threads/${aliceThreadId}/messages?q=zebra`,
      headers: { cookie: alice.cookie },
    });
    expect((msgs.json() as { messages: unknown[] }).messages.length).toBeGreaterThan(0);
  });

  it("Ops thread is admin-only; Overseer is owner-only", async () => {
    const bobs = await app.inject({
      method: "GET",
      url: "/api/threads",
      headers: { cookie: bob.cookie },
    });
    const bobKinds = (bobs.json() as { threads: Array<{ kind: string }> }).threads.map((t) => t.kind);
    expect(bobKinds).not.toContain("ops");
    expect(bobKinds).not.toContain("overseer");

    const carols = await app.inject({
      method: "GET",
      url: "/api/threads",
      headers: { cookie: carol.cookie },
    });
    const carolKinds = (carols.json() as { threads: Array<{ kind: string }> }).threads.map((t) => t.kind);
    expect(carolKinds).toContain("ops");
    expect(carolKinds).not.toContain("overseer"); // admin but not owner

    const owners = await app.inject({
      method: "GET",
      url: "/api/threads",
      headers: { cookie: owner.cookie },
    });
    const ownerKinds = (owners.json() as { threads: Array<{ kind: string }> }).threads.map((t) => t.kind);
    expect(ownerKinds).toContain("overseer");

    // Ops thread itself rejects an operator.
    const opsId = carolKinds.includes("ops")
      ? (carols.json() as { threads: Array<{ id: string; kind: string }> }).threads.find((t) => t.kind === "ops")!.id
      : null;
    if (opsId) {
      const denied = await app.inject({
        method: "GET",
        url: `/api/threads/${opsId}`,
        headers: { cookie: bob.cookie },
      });
      expect(denied.statusCode).toBe(403);
    }
  });

  it("platform knowledge is readable by all, writable by admins only", async () => {
    const write = await app.inject({
      method: "POST",
      url: "/api/knowledge",
      headers: { cookie: bob.cookie },
      payload: { kind: "doc", title: `LeakKnowledge${RUN}`, content: "operator should not write" },
    });
    expect(write.statusCode).toBe(403);

    const adminWrite = await app.inject({
      method: "POST",
      url: "/api/knowledge",
      headers: { cookie: carol.cookie },
      payload: { kind: "runbook", title: `LeakKnowledge${RUN}`, content: "how to restart the worker" },
    });
    expect(adminWrite.statusCode).toBe(200);
    const knowledgeId = (adminWrite.json() as { knowledge: { id: string } }).knowledge.id;

    const read = await app.inject({
      method: "GET",
      url: `/api/knowledge?q=restarting+worker`,
      headers: { cookie: bob.cookie },
    });
    const rows = (read.json() as { knowledge: Array<{ id: string }> }).knowledge;
    expect(rows.some((k) => k.id === knowledgeId)).toBe(true);

    // Recall path: knowledgeContext surfaces it for anyone's turn.
    const { knowledgeContext } = await import("../chat/context.js");
    const ctx = await knowledgeContext("how do I restart the worker");
    expect(ctx).toContain("how to restart the worker");

    const deniedDelete = await app.inject({
      method: "DELETE",
      url: `/api/knowledge/${knowledgeId}`,
      headers: { cookie: bob.cookie },
    });
    expect(deniedDelete.statusCode).toBe(403);
    await app.inject({
      method: "DELETE",
      url: `/api/knowledge/${knowledgeId}`,
      headers: { cookie: carol.cookie },
    });
  });

  it("summary versions are visible only to the thread owner and roll back safely", async () => {
    // Compaction needs turns beyond the recent window — pad the thread first.
    for (let i = 1; i <= 15; i++) {
      await query(
        `INSERT INTO messages (thread_id, role, content) VALUES ($1, 'user', $2)`,
        [aliceThreadId, `summary fixture turn ${i}`],
      );
    }
    const summarizer = async () => "recall test summary v1";
    await compactThread(aliceThreadId, { summarizer });

    const hers = await app.inject({
      method: "GET",
      url: `/api/threads/${aliceThreadId}/summaries`,
      headers: { cookie: alice.cookie },
    });
    expect(hers.statusCode).toBe(200);
    const body = hers.json() as { summaries: Array<{ version: number }> };
    expect(body.summaries[0]?.version).toBe(1);

    const denied = await app.inject({
      method: "GET",
      url: `/api/threads/${aliceThreadId}/summaries`,
      headers: { cookie: bob.cookie },
    });
    expect(denied.statusCode).toBe(403);

    const bad = await app.inject({
      method: "POST",
      url: `/api/threads/${aliceThreadId}/summaries/rollback`,
      headers: { cookie: alice.cookie },
      payload: { version: 42 },
    });
    expect(bad.statusCode).toBe(404);

    const ok = await app.inject({
      method: "POST",
      url: `/api/threads/${aliceThreadId}/summaries/rollback`,
      headers: { cookie: alice.cookie },
      payload: { version: 0 },
    });
    expect(ok.statusCode).toBe(200);
    const thread = await queryOne<{ summary: string | null }>(
      "SELECT summary FROM threads WHERE id = $1",
      [aliceThreadId],
    );
    expect(thread!.summary).toBeNull();
  });
});
