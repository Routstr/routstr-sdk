import { REFUND_ALL_USAGE, runRefundAll } from "./refund-all-lib";
export type { RefundClientFactory, RefundClientFactoryContext } from "./refund-all-lib";

runRefundAll(process.argv.slice(2)).catch((error) => {
  console.error("Failed to refund:", error instanceof Error ? error.message : error);
  console.error(REFUND_ALL_USAGE);
  process.exitCode = 1;
});
