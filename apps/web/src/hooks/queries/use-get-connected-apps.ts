import { useQuery } from "@tanstack/react-query";
import { getConnectedApps } from "@/fetchers/mcp-oauth";

function useGetConnectedApps() {
  return useQuery({
    queryKey: ["connected-apps"],
    queryFn: getConnectedApps,
  });
}

export default useGetConnectedApps;
