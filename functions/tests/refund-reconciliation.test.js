const test = require("node:test");
const assert = require("node:assert/strict");
const { stripeObjectId, summarizeRefunds, selectRefundForRetry, listAllRefunds } = require("../refundReconciliation");

test("normalise les identifiants PaymentIntent", () => {
  assert.equal(stripeObjectId("pi_123"), "pi_123");
  assert.equal(stripeObjectId({ id: "pi_456" }), "pi_456");
  assert.equal(stripeObjectId(null), null);
  assert.equal(stripeObjectId({}), null);
});

test("un remboursement pending n'est pas confirmé", () => {
  const result = summarizeRefunds([{ status: "pending", amount: 500 }], 1000);
  assert.equal(result.confirmed, 0);
  assert.equal(result.paymentStatus, null);
  assert.equal(result.attemptStatus, "refund_pending");
});

test("un remboursement réussi intégral est confirmé", () => {
  const result = summarizeRefunds([{ status: "succeeded", amount: 1000 }], 1000);
  assert.equal(result.paymentStatus, "rembourse");
  assert.equal(result.attemptStatus, "refunded");
});

test("un remboursement partiel reste partiel", () => {
  const result = summarizeRefunds([{ status: "succeeded", amount: 400 }], 1000);
  assert.equal(result.confirmed, 400);
  assert.equal(result.paymentStatus, "rembourse_partiel");
  assert.equal(result.attemptStatus, "refund_partial");
});

test("un remboursement partiel avec un remboursement pending reste en attente", () => {
  const result = summarizeRefunds([
    { status: "succeeded", amount: 300 },
    { status: "pending", amount: 200 }
  ], 1000);
  assert.equal(result.confirmed, 300);
  assert.equal(result.paymentStatus, "rembourse_partiel");
  assert.equal(result.attemptStatus, "refund_pending");
});

test("un remboursement échoué ne confirme aucun remboursement", () => {
  const result = summarizeRefunds([{ status: "failed", amount: 1000 }], 1000);
  assert.equal(result.confirmed, 0);
  assert.equal(result.paymentStatus, null);
  assert.equal(result.attemptStatus, "refund_failed");
});

test("plusieurs remboursements réussis sont additionnés", () => {
  const result = summarizeRefunds([
    { status: "succeeded", amount: 350 },
    { status: "succeeded", amount: 650 }
  ], 1000);
  assert.equal(result.confirmed, 1000);
  assert.equal(result.paymentStatus, "rembourse");
});

test("full refund with another pending refund keeps attempt pending", () => {
  const result = summarizeRefunds([
    { status: "succeeded", amount: 1500 },
    { status: "pending", amount: 500 }
  ], 1500);

  assert.equal(result.paymentStatus, "rembourse");
  assert.equal(result.attemptStatus, "refund_pending");
  assert.equal(result.refundStatus, "pending");
});

test("refund exceeding paid amount requires review", () => {
  const result = summarizeRefunds([
    { status: "succeeded", amount: 1600 }
  ], 1500);

  assert.equal(result.overRefund, true);
  assert.equal(result.paymentStatus, "rembourse");
  assert.equal(result.attemptStatus, "refund_review_required");
});


test("un dépassement de remboursement reste en revue même avec un remboursement pending", () => {
  const result = summarizeRefunds([
    { status: "succeeded", amount: 1600 },
    { status: "pending", amount: 100 }
  ], 1500);

  assert.equal(result.overRefund, true);
  assert.equal(result.paymentStatus, "rembourse");
  assert.equal(result.attemptStatus, "refund_review_required");
  assert.equal(result.refundStatus, "pending");
});

test("privilégie un remboursement pending à un remboursement échoué", () => {
  const result = selectRefundForRetry([
    { id: "re_failed", status: "failed", metadata: { requestId: "req_1" } },
    { id: "re_pending", status: "pending", metadata: { requestId: "req_1" } }
  ], "req_1");

  assert.equal(result.id, "re_pending");
});

test("privilégie un remboursement réussi à un remboursement échoué", () => {
  const result = selectRefundForRetry([
    { id: "re_failed", status: "failed", metadata: { requestId: "req_1" } },
    { id: "re_succeeded", status: "succeeded", metadata: { requestId: "req_1" } }
  ], "req_1");

  assert.equal(result.id, "re_succeeded");
});

test("permet une nouvelle tentative lorsque tous les remboursements correspondants ont échoué", () => {
  const result = selectRefundForRetry([
    { id: "re_failed_1", status: "failed", metadata: { requestId: "req_1" } },
    { id: "re_failed_2", status: "canceled", metadata: { requestId: "req_1" } }
  ], "req_1");

  assert.equal(result.id, "re_failed_2");
});

test("ne choisit pas arbitrairement parmi plusieurs remboursements sans correspondance", () => {
  const result = selectRefundForRetry([
    { id: "re_1", status: "failed", metadata: { requestId: "other_1" } },
    { id: "re_2", status: "pending", metadata: { requestId: "other_2" } }
  ], "req_1");

  assert.equal(result, null);
});


test("récupère les remboursements Stripe sur plusieurs pages", async () => {
  const calls = [];
  const refundsApi = {
    async list(args) {
      calls.push(args);
      if (!args.starting_after) {
        return {
          data: [{ id: "re_page_1" }, { id: "re_page_2" }],
          has_more: true
        };
      }
      assert.equal(args.starting_after, "re_page_2");
      return {
        data: [{ id: "re_page_3" }],
        has_more: false
      };
    }
  };

  const result = await listAllRefunds(refundsApi, "pi_test");

  assert.deepEqual(result.map((refund) => refund.id), [
    "re_page_1", "re_page_2", "re_page_3"
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].limit, 100);
  assert.equal(calls[1].limit, 100);
});

test("refuse une pagination Stripe sans curseur exploitable", async () => {
  const refundsApi = {
    async list() {
      return { data: [], has_more: true };
    }
  };

  await assert.rejects(
    () => listAllRefunds(refundsApi, "pi_test"),
    /Pagination Stripe des remboursements incohérente/
  );
});
