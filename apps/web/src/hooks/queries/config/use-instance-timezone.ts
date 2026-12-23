import useGetConfig from "./use-get-config";

/** Instance IANA timezone from the already-cached public config query; UTC until it arrives. */
export default function useInstanceTimezone(): string {
  return useGetConfig().data?.timezone ?? "UTC";
}
