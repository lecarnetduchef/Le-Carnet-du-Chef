"use strict";

function stripeObjectId(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object" &&
      typeof value.id === "string" && value.id.trim()) {
    return value.id.trim();
  }
  return null;
}

function summarizeRefunds(refunds, paidAmount) {
  const valid = Array.isArray(refunds) ? refunds : [];
  const confirmed = valid
    .filter((refund) => refund?.status === "succeeded")
    .reduce((sum, refund) => sum + Math.max(0, Number(refund.amount || 0)), 0);

  const hasPending = valid.some((refund) =>
    ["pending", "requires_action"].includes(refund?.status)
  );
  const hasFailed = valid.some((refund) =>
    ["failed", "canceled"].includes(refund?.status)
  );
  const amount = Math.max(0, Number(paidAmount || 0));
  const fullyRefunded = amount > 0 && confirmed >= amount;
  const overRefund = amount > 0 && confirmed > amount;

  if (overRefund) {
    return {
      confirmed,
      overRefund: true,
      paymentStatus: "rembourse",
      attemptStatus: "refund_review_required",
      refundStatus: hasPending ? "pending" : "succeeded"
    };
  }

  if (fullyRefunded) {
    return {
      confirmed,
      overRefund,
      paymentStatus: "rembourse",
      attemptStatus: hasPending
        ? "refund_pending"
        : overRefund
          ? "refund_review_required"
          : "refunded",
      refundStatus: hasPending ? "pending" : "succeeded"
    };
  }

  if (hasPending) {
    return {
      confirmed,
      overRefund: false,
      paymentStatus: confirmed > 0 ? "rembourse_partiel" : null,
      attemptStatus: "refund_pending",
      refundStatus: "pending"
    };
  }

  if (confirmed > 0) {
    return {
      confirmed,
      overRefund: false,
      paymentStatus: "rembourse_partiel",
      attemptStatus: "refund_partial",
      refundStatus: hasFailed ? "failed" : "succeeded"
    };
  }

  if (hasFailed) {
    return {
      confirmed,
      overRefund: false,
      paymentStatus: null,
      attemptStatus: "refund_failed",
      refundStatus: "failed"
    };
  }

  return {
    confirmed,
    overRefund: false,
    paymentStatus: null,
    attemptStatus: null,
    refundStatus: null
  };
}
function selectRefundForRetry(refunds, requestId) {
  const valid = Array.isArray(refunds) ? refunds : [];
  const matching = valid.filter((item) =>
    String(item.metadata?.requestId || "") === String(requestId)
  );
  const active = matching.find((item) =>
    !["failed", "canceled"].includes(item.status)
  );
  return active || matching[matching.length - 1] ||
    (valid.length === 1 ? valid[0] : null);
}

async function listAllRefunds(refundsApi, paymentIntentId) {
  const refunds = [];
  let startingAfter = null;

  while (true) {
    const page = await refundsApi.list({
      payment_intent: paymentIntentId,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {})
    });

    const data = Array.isArray(page.data) ? page.data : [];
    refunds.push(...data);

    if (!page.has_more) break;

    const lastRefund = data[data.length - 1];
    if (!lastRefund?.id || lastRefund.id === startingAfter) {
      throw new Error("Pagination Stripe des remboursements incohérente.");
    }

    startingAfter = lastRefund.id;
  }

  return refunds;
}

module.exports = {
  stripeObjectId,
  summarizeRefunds,
  selectRefundForRetry,
  listAllRefunds
};
