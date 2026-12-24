import { client } from "@taskdesk/libs";

async function clearNotifications(filter: "all" | "read" = "all") {
  const response =
    filter === "read"
      ? await client.notification["clear-read"].$post()
      : await client.notification["clear-all"].$delete({
          query: { filter: "all" },
        });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(error);
  }

  const data = await response.json();
  return data;
}

export default clearNotifications;
