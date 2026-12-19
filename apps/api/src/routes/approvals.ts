import type { FastifyInstance } from "fastify";
import { requireIdentity } from "../auth.js";
import {
  decideApproval,
  getApproval,
  listApprovals,
  verifyApprovalToken,
} from "../approvals/engine.js";

export async function approvalRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { status?: string } }>("/api/approvals", async (req) => {
    const identity = requireIdentity(req);
    const approvals = await listApprovals(identity, { status: req.query.status });
    return { approvals };
  });

  app.get<{ Params: { id: string } }>("/api/approvals/:id", async (req, reply) => {
    const identity = requireIdentity(req);
    const approval = await getApproval(req.params.id, identity);
    if (!approval) return reply.code(404).send({ error: "not_found" });
    return { approval };
  });

  /**
   * Deep-link from an emailed approval: verifies the emailed token and
   * returns the approval. The decision itself always requires a signed-in
   * session with the right permission level (PRD §8).
   */
  app.post<{ Body: { id?: string; token?: string } }>(
    "/api/approvals/resolve-token",
    async (req, reply) => {
      requireIdentity(req);
      const { id, token } = req.body ?? {};
      if (!id || !token) return reply.code(400).send({ error: "missing" });
      const approval = await verifyApprovalToken(id, token);
      if (!approval) return reply.code(404).send({ error: "invalid_or_expired" });
      return { approval };
    },
  );

  app.post<{ Params: { id: string }; Body: { decision?: string; note?: string } }>(
    "/api/approvals/:id/decide",
    async (req, reply) => {
      const identity = requireIdentity(req);
      const decision = req.body?.decision;
      if (decision !== "approved" && decision !== "rejected") {
        return reply.code(400).send({ error: "decision_must_be_approved_or_rejected" });
      }
      const { approval, error } = await decideApproval(
        req.params.id,
        identity,
        decision,
        req.body?.note,
      );
      if (!approval) {
        const code = error === "forbidden" ? 403 : error === "not_found" ? 404 : 409;
        return reply.code(code).send({ error });
      }
      return { approval };
    },
  );
}
