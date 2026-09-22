import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { RetryScheduler } from "../src/rtc.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("RetryScheduler", () => {
  it("retries a lost peer after the first backoff delay", () => {
    const reconnect = vi.fn();
    const s = new RetryScheduler(reconnect);
    s.lost("peer-1");
    expect(reconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(reconnect).toHaveBeenCalledWith("peer-1");
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying with increasing backoff while the peer stays lost", () => {
    const reconnect = vi.fn();
    const s = new RetryScheduler(reconnect);
    s.lost("peer-1");
    vi.advanceTimersByTime(1000);
    expect(reconnect).toHaveBeenCalledTimes(1);

    // The failed retry's onState handler reports "lost" again.
    s.lost("peer-1");
    vi.advanceTimersByTime(1999);
    expect(reconnect).toHaveBeenCalledTimes(1); // not yet -- second delay is 2000ms
    vi.advanceTimersByTime(1);
    expect(reconnect).toHaveBeenCalledTimes(2);
  });

  it("does not schedule a second retry while one is already pending", () => {
    const reconnect = vi.fn();
    const s = new RetryScheduler(reconnect);
    s.lost("peer-1");
    s.lost("peer-1"); // e.g. duplicate onState calls before the timer fires
    vi.advanceTimersByTime(1000);
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it("resets backoff to the first delay once a peer recovers", () => {
    const reconnect = vi.fn();
    const s = new RetryScheduler(reconnect);
    s.lost("peer-1");
    vi.advanceTimersByTime(1000); // attempt 1 (1000ms delay)
    s.recovered("peer-1");

    s.lost("peer-1");
    vi.advanceTimersByTime(999);
    expect(reconnect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(reconnect).toHaveBeenCalledTimes(2); // back to the 1000ms delay, not 2000ms
  });

  it("stops retrying a peer that has left for good", () => {
    const reconnect = vi.fn();
    const s = new RetryScheduler(reconnect);
    s.lost("peer-1");
    s.stop("peer-1");
    vi.advanceTimersByTime(60_000);
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("clear() cancels every pending retry across peers", () => {
    const reconnect = vi.fn();
    const s = new RetryScheduler(reconnect);
    s.lost("peer-1");
    s.lost("peer-2");
    s.clear();
    vi.advanceTimersByTime(60_000);
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("caps backoff at the longest configured delay instead of growing forever", () => {
    const reconnect = vi.fn();
    const s = new RetryScheduler(reconnect);
    for (let i = 0; i < 6; i++) {
      s.lost("peer-1");
      vi.advanceTimersByTime(15_000);
    }
    expect(reconnect).toHaveBeenCalledTimes(6);
  });
});
