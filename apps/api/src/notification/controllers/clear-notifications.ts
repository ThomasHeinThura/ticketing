import { deleteReadableNotifications } from "../inbox.repository";

async function clearNotifications(
  userId: string,
  filter: "all" | "read" = "all",
) {
  await deleteReadableNotifications(userId, filter);

  return { success: true };
}

export default clearNotifications;
