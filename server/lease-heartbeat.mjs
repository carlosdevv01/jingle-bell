export function createLeaseHeartbeat({ renew, interval = 10000, onError = () => {} }) {
  let stopped = false;
  let lost = false;
  let renewal = null;

  async function renewLease() {
    if (stopped || lost) return false;
    if (!renewal) {
      renewal = (async () => {
        try {
          if (!await renew()) lost = true;
        } catch (error) {
          lost = true;
          onError(error);
        }
      })().finally(() => {
        renewal = null;
      });
    }
    await renewal;
    return !lost;
  }

  const timer = setInterval(() => {
    void renewLease();
  }, interval);
  timer.unref?.();

  return {
    assertOwned: renewLease,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await renewal;
    }
  };
}
