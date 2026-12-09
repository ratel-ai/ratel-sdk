// Compile-only assertions on fake(tool, fn): `tsc -p tsconfig.type-tests.json` fails when a fake
// of the wrong shape compiles (each `@ts-expect-error` must meet an error).
import { fakeFor, type ToolTyping } from "./hook.js";

interface Refund {
  readonly input: { orderId: string };
  readonly output: { status: string };
}

interface RefundTyping extends ToolTyping {
  readonly input: this["tool"] extends Refund ? Refund["input"] : unknown;
  readonly output: this["tool"] extends Refund ? Refund["output"] : unknown;
}

const fake = fakeFor<RefundTyping>();
declare const refundOrder: Refund;

fake(refundOrder, ({ orderId }) => ({ status: orderId }));
fake(refundOrder, async ({ orderId }) => ({ status: orderId }));
fake(refundOrder, { status: "refunded" });
fake(refundOrder, (_input, call) => ({ status: call.name }));
// A tool by its name is untyped.
fake("search_docs", []);
fake("search_docs", ({ query }) => ({ hits: [query] }));

// @ts-expect-error: the output's status is a string.
fake(refundOrder, () => ({ status: 1 }));
// @ts-expect-error: the input has no orderNumber.
fake(refundOrder, ({ orderNumber }) => ({ status: orderNumber }));
// @ts-expect-error: a fixed output of the wrong shape.
fake(refundOrder, { state: "refunded" });
