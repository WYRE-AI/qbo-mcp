import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeEntityDispatcher } from "../entities/generator.js";
import { invoiceConfig } from "../entities/invoice.js";
import { paymentConfig } from "../entities/payment.js";

// Each getClient() call returns a distinct client, as env mode does when
// QBO_CREDENTIALS_FILE changes between calls. A tool call must resolve the
// client once and use it for both its pre-read and its write.
const { getClient, makeClient } = vi.hoisted(() => {
  const makeClient = (realm: string) => ({
    realm,
    get: vi.fn(async (path: string): Promise<unknown> => ({ path })),
    post: vi.fn(async (path: string) => ({ realm, path })),
    query: vi.fn(async () => ({})),
  });
  return { getClient: vi.fn(), makeClient };
});

vi.mock("../utils/client.js", () => ({ getClient }));

describe("one client per tool call", () => {
  let a: ReturnType<typeof makeClient>;
  let b: ReturnType<typeof makeClient>;

  beforeEach(() => {
    a = makeClient("A");
    b = makeClient("B");
    getClient.mockReset();
    getClient.mockReturnValueOnce(a).mockReturnValueOnce(b).mockReturnValue(b);
  });

  it("invoice void reads and posts with the same client", async () => {
    a.get.mockResolvedValueOnce({
      Invoice: { Id: "152", SyncToken: "0", TotalAmt: 120, Balance: 120 },
    });
    const dispatch = makeEntityDispatcher(invoiceConfig);
    const result = await dispatch("qbo_invoices_void", {
      invoiceId: "152",
      SyncToken: "0",
    });
    expect(result).not.toBeNull();
    expect(result!.isError).toBeUndefined();
    expect(getClient).toHaveBeenCalledTimes(1);
    expect(a.get).toHaveBeenCalledWith("invoice/152");
    expect(a.post).toHaveBeenCalledTimes(1);
    expect(b.get).not.toHaveBeenCalled();
    expect(b.post).not.toHaveBeenCalled();
  });

  it("invoice void refused by the guard posts nothing on any client", async () => {
    a.get.mockResolvedValueOnce({
      Invoice: { Id: "152", SyncToken: "0", TotalAmt: 120, Balance: 0 },
    });
    const dispatch = makeEntityDispatcher(invoiceConfig);
    const result = await dispatch("qbo_invoices_void", {
      invoiceId: "152",
      SyncToken: "0",
    });
    expect(result).not.toBeNull();
    expect(result!.isError).toBe(true);
    expect(a.post).not.toHaveBeenCalled();
    expect(b.post).not.toHaveBeenCalled();
  });

  it("payment update reads CustomerRef and posts with the same client", async () => {
    a.get.mockResolvedValueOnce({
      Payment: { Id: "153", CustomerRef: { value: "58" } },
    });
    const dispatch = makeEntityDispatcher(paymentConfig);
    await dispatch("qbo_payments_update", {
      paymentId: "153",
      SyncToken: "1",
      Line: [{ Amount: 10 }],
    });
    expect(getClient).toHaveBeenCalledTimes(1);
    expect(a.get).toHaveBeenCalledWith("payment/153");
    expect(a.post).toHaveBeenCalledWith(
      "payment",
      expect.objectContaining({ CustomerRef: { value: "58" } })
    );
    expect(b.get).not.toHaveBeenCalled();
    expect(b.post).not.toHaveBeenCalled();
  });

  it("re-resolves the client on the next tool call", async () => {
    const dispatch = makeEntityDispatcher(paymentConfig);
    await dispatch("qbo_payments_update", {
      paymentId: "153",
      SyncToken: "1",
      TotalAmt: 1,
    });
    await dispatch("qbo_payments_update", {
      paymentId: "153",
      SyncToken: "2",
      TotalAmt: 2,
    });
    expect(getClient).toHaveBeenCalledTimes(2);
    expect(a.post).toHaveBeenCalledTimes(1);
    expect(b.post).toHaveBeenCalledTimes(1);
  });
});
