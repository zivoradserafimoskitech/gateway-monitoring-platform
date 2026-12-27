/**
 * Now, as a column holds it. Our timestamps keep whole seconds, rounded: "now"
 * as it is could be stored as a moment that is yet to come, and what is due, has
 * ended or has begun with it would not be so for up to half a second.
 */
export const thisSecond = (now = Date.now()): Date => new Date(Math.floor(now / 1000) * 1000);
