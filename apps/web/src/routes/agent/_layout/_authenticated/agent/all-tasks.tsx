import { createFileRoute } from "@tanstack/react-router";
import MyWork from "@/components/work-item/my-work";

export const Route = createFileRoute("/_layout/_authenticated/agent/all-tasks")(
  {
    component: AllTasksRoute,
  },
);

function AllTasksRoute() {
  return (
    <MyWork
      scope="all"
      lens="assigned"
      item={undefined}
      onLensChange={() => {}}
      onItemChange={() => {}}
    />
  );
}
