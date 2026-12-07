import { useEffect, useState } from "react";
import { Navigate, useParams } from "react-router";
import { api, ApiError } from "../api";
import { NotFound } from "./NotFound";

/** Old links (emails, ticket comments) point at /items/:id. Find the item's project and go to its board. */
export function ItemRedirect() {
  const { id = "" } = useParams();
  const [target, setTarget] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.getItem(id).then(
      ({ item }) => {
        if (live) setTarget(`/projects/${item.projectId}/items/${id}`);
      },
      (err) => {
        if (!live) return;
        if (err instanceof ApiError && err.status === 404) setMissing(true);
        else setError(err instanceof Error ? err.message : "could not load the item");
      },
    );
    return () => {
      live = false;
    };
  }, [id]);

  if (target) return <Navigate to={target} replace />;
  if (missing) return <NotFound message="That item doesn't exist." />;
  if (error) return <NotFound alert message={`Couldn't open this item: ${error}`} />;
  return null;
}
