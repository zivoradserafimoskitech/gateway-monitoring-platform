/** A deletion or a change that was refused because a device may still be running. */
export const isStillRunning = (error: { data?: { code?: string } | null } | null): boolean => error?.data?.code === "PRECONDITION_FAILED";
