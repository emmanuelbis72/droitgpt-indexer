import { enqueueGenerationJob } from "./generationQueue.js";
import { paymentInfo } from "./aiUsage.js";
import { claimPaymentForGeneration, cancelPaymentReservation, consumePaymentForGeneration } from "./flexpayPayments.js";

export async function enqueuePaidGenerationJob(options) {
  const documentType = options.paymentDocumentType || options.meta?.documentType;
  const type = documentType === "licence_memoire" ? "memoire" : documentType === "businessplan_rewrite" ? "businessplan" : documentType;
  const check = await claimPaymentForGeneration(options.req, type, options.jobId);
  if (!check.ok) return { accepted: false, statusCode: check.statusCode, body: check.body };
  // Exceptions may occur after dispatch: retain the reservation rather than risk a second generation.
  const queued = await enqueueGenerationJob({
    ...options,
    meta: { ...options.meta, ...paymentInfo(check), paymentOrderNumber: check.orderNumber, paymentUserKey: check.claim?.userKey },
  });
  if (!queued.accepted) {
    await cancelPaymentReservation(check.orderNumber, options.jobId);
    return queued;
  }
  await consumePaymentForGeneration(check.orderNumber, { documentType: type, jobId: options.jobId });
  return queued;
}
