import { useSearchParams } from "react-router";

/** The open tab, in the address: it survives a reload and can be linked to. */
export function useTab(first: string) {
  const [params, setParams] = useSearchParams();
  return {
    value: params.get("tab") ?? first,
    onValueChange: (tab: string) =>
      setParams(
        (p) => {
          p.set("tab", tab);
          return p;
        },
        { replace: true },
      ),
  };
}
