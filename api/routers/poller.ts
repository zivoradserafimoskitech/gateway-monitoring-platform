import { authed, createRouter } from "../middleware";
import { isSuper } from "../lib/org-scope";
import { getPollerStatus } from "../poller/service";

export const pollerRouter = createRouter({
  /** The directly connected devices of the caller's organisation. */
  status: authed.query(({ ctx }) => {
    const { running, devices } = getPollerStatus();
    return { running, devices: isSuper(ctx.user) ? devices : devices.filter((d) => d.orgId === ctx.user!.orgId) };
  }),
});
