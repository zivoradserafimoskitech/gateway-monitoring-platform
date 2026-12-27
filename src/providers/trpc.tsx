import { createTRPCReact, getQueryKey } from "@trpc/react-query";
import { httpBatchLink, TRPCClientError, type TRPCLink } from "@trpc/client";
import type { inferRouterOutputs } from "@trpc/server";
import { observable } from "@trpc/server/observable";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import superjson from "superjson";
import type { AppRouter } from "../../api/router";
import type { ReactNode } from "react";
import { dictionaryOfPage } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { answered, notAnswered } from "@/lib/connection";

export const trpc = createTRPCReact<AppRouter>();
/** What the API answers: Outputs["ems"]["batteries"]. */
export type Outputs = inferRouterOutputs<AppRouter>;

// ─── The session ─────────────────────────────────────────────────────────────
// A cookie that scripts cannot read. Only a page shown inside somebody else's
// page gets none from the browser: there the server hands the token to us and
// we send it in a header.
export const EMBEDDED = window.self !== window.top;
const TOKEN_KEY = "et_session_token";
let token: string | null = null;
try {
  if (EMBEDDED) token = localStorage.getItem(TOKEN_KEY);
  else localStorage.removeItem(TOKEN_KEY); // versions before 0046 kept it here for every page
} catch {
  /* a sandboxed frame has no storage: the session lasts as long as the page */
}

export function setSessionToken(next: string | null): void {
  token = EMBEDDED ? next : null;
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* as above */
  }
}

// ─── Errors ──────────────────────────────────────────────────────────────────
const statusOf = (e: unknown): number | undefined =>
  e instanceof TRPCClientError ? (e.data as { httpStatus?: number } | null)?.httpStatus : undefined;

/** The server is to blame, or not there: not something it says no to. */
export const serverFailed = (e: unknown): boolean => (statusOf(e) ?? 500) >= 500;

/** The session ended, or something has to be settled first (a new password, a
 *  second factor): asking again who we are brings up the right page. */
const whoAreWe = (e: unknown) => {
  const status = statusOf(e);
  if (status === 401 || status === 403) void queryClient.invalidateQueries({ queryKey: getQueryKey(trpc.auth.me) });
};

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: whoAreWe }),
  mutationCache: new MutationCache({
    onError: (e, _input, _context, mutation) => {
      // Nothing that was asked for may fail without a word.
      if (!mutation.options.onError) toast.error(e.message);
      whoAreWe(e);
    },
  }),
  defaultOptions: {
    // "always": without a connection a request fails, and says so. The default
    // keeps what is asked for in the meantime and sends it when the connection
    // is back: a setpoint given to a battery now would reach it an hour later.
    mutations: { networkMode: "always" },
    queries: {
      networkMode: "always",
      // Asking again helps against a hiccup, not against a "no".
      retry: (failures, e) => failures < 3 && serverFailed(e),
    },
  },
});

/** Somebody else is here now: nothing the one before has seen may stay. */
export const forgetEverything = () => queryClient.resetQueries();

/** The proxy in front of the server answers in its own way. Of that, only "too
 *  many requests" is worth telling apart from no answer at all. */
class TooManyRequests extends Error {}

/** Back after a silence: everything on the screen is from before it. */
const heard = () => {
  if (answered()) void queryClient.invalidateQueries();
};

/** Notes whether the server answers at all. Its answers are in English; the
 *  screen shows them in the language of the page. */
const answers: TRPCLink<AppRouter> =
  () =>
  ({ op, next }) =>
    observable((observer) =>
      next(op).subscribe({
        next: (value) => {
          heard();
          observer.next(value);
        },
        error: (e) => {
          if (e.cause instanceof TooManyRequests) {
            e.message = dictionaryOfPage().connection.tooMany;
          } else if (statusOf(e) === undefined) {
            // No answer, or one that is not ours (a proxy's error page).
            notAnswered();
            e.message = dictionaryOfPage().connection.noAnswer;
          } else {
            heard();
            e.message = inLanguageOfPage(e.message);
          }
          observer.error(e);
        },
        complete: () => observer.complete(),
      }),
    );

const trpcClient = trpc.createClient({
  links: [
    answers,
    httpBatchLink({
      url: "/api/trpc",
      transformer: superjson,
      maxItems: 50, // the server refuses more than 100
      fetch: async (url, options) => {
        const res = await fetch(url, options as RequestInit);
        if (res.status === 429 && !res.headers.get("content-type")?.includes("json")) throw new TooManyRequests();
        return res;
      },
      // Optional API token guard (server: API_TOKEN). Build the frontend with
      // VITE_API_TOKEN set for protected deployments; unset = open demo mode.
      headers() {
        const apiToken = import.meta.env.VITE_API_TOKEN as string | undefined;
        return {
          ...(apiToken ? { authorization: `Bearer ${apiToken}` } : {}),
          ...(token ? { "x-session-token": token } : {}),
        };
      },
    }),
  ],
});

export function TRPCProvider({ children }: { children: ReactNode }) {
  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        {children}
      </QueryClientProvider>
    </trpc.Provider>
  );
}
